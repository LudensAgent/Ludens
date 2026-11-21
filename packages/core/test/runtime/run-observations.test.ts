import assert from "node:assert/strict";
import test from "node:test";

import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
} from "@ludens/core/events/types.ts";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludens/core/reasoning";
import type { ContextSignal } from "@ludens/core/context/types.ts";
import type { MindRuntimeRunObservationSource } from "@ludens/core/runtime/types.ts";
import { createMindRuntimeInst } from "@ludens/core/runtime";
import {
  createFakeProvider,
  textResponse,
} from "../agent/helpers.ts";
import { createRuntimeHarness, waitFor } from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 2 },
  deliberate: {
    ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
    maxModelCalls: 2,
  },
});

function createFakeSource(id = "source_1") {
  const listeners = new Set<(raw: unknown) => void | Promise<void>>();
  return {
    source: {
      id,
      async subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } satisfies GameEventSource,
    normalizer: {
      normalize(raw) {
        return raw as GameSignal;
      },
    } satisfies GameEventNormalizer,
  };
}

function entitySignal(): ContextSignal {
  return {
    id: "minecraft:entities:1",
    kind: "observation",
    summary: "Seen entities: cow",
    source: "minecraft-mineflayer",
    createdAt: 1_000,
  };
}

function soundSignal(): ContextSignal {
  return {
    id: "minecraft:sounds:1",
    kind: "observation",
    summary: "Heard protocol sounds: ghast",
    source: "minecraft-mineflayer",
    createdAt: 1_000,
  };
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function requestText(
  requests: readonly { readonly messages: readonly unknown[] }[],
  index: number
): string {
  return JSON.stringify(requests[index]?.messages);
}

test("dynamic observations reach every manual and wakeup Run once", async (t) => {
  const provider = createFakeProvider([
    textResponse("manual deliberate"),
    textResponse("manual fast"),
    textResponse("wakeup"),
  ]);
  const calls: string[] = [];
  const observations: MindRuntimeRunObservationSource = {
    read(context) {
      calls.push(context.sessionId);
      return [entitySignal(), soundSignal()];
    },
  };
  const bridge = createFakeSource();
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      sourcesForSession: () => [
        { source: bridge.source, normalizer: bridge.normalizer },
      ],
    },
    runObservations: observations,
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_observations",
  });

  // Exercise both reasoning modes explicitly: the default mode is not the
  // behavior under test here.
  await runtime.setNextRunMode(session.id, "deliberate", "test");
  const deliberate = await runtime.run({
    trigger: { type: "user_input", content: "look" },
  });
  assert.equal(deliberate.status, "completed", deliberate.endReason);
  assert.equal(
    provider.requests[0]?.model,
    "deliberate-model",
    "deliberate: model"
  );
  const deliberateText = requestText(provider.requests, 0);
  assert.equal(
    occurrences(deliberateText, "Seen entities: cow"),
    1,
    "deliberate: seen entity once"
  );
  assert.equal(
    occurrences(deliberateText, "Heard protocol sounds: ghast"),
    1,
    "deliberate: sound once"
  );

  await runtime.setNextRunMode(session.id, "fast", "test");
  const fast = await runtime.run({
    trigger: { type: "user_input", content: "look again" },
  });
  assert.equal(fast.status, "completed", fast.endReason);
  assert.equal(provider.requests[1]?.model, "fast-model", "fast: model");
  const fastText = requestText(provider.requests, 1);
  assert.equal(
    occurrences(fastText, "Seen entities: cow"),
    1,
    "fast: seen entity once"
  );
  assert.equal(
    occurrences(fastText, "Heard protocol sounds: ghast"),
    1,
    "fast: sound once"
  );

  const published = await runtime.publishEvent({
    signal: {
      id: "evt_wakeup_observation",
      sessionId: session.id,
      gameId: "minecraft",
      source: "source_1",
      category: "world",
      type: "entity_spotted",
      urgency: "high",
      summary: "A cow moved.",
      timestamp: 1_000,
      payload: {},
    },
  });
  assert.equal(published.wakeup?.started, true, "wakeup: started");
  await waitFor(
    () => provider.requests.length >= 3,
    "the wakeup model request"
  );
  const wakeupText = requestText(provider.requests, 2);
  assert.equal(
    occurrences(wakeupText, "Seen entities: cow"),
    1,
    "wakeup: seen entity once"
  );
  assert.equal(
    occurrences(wakeupText, "Heard protocol sounds: ghast"),
    1,
    "wakeup: sound once"
  );
  // Exactly one read per Run: deliberate, fast, and the P5 wakeup.
  assert.equal(calls.length, 3, "one observation read per Run");

  await runtime.closeSession(session.id);
});

test("observation source failures, invalid entries and duplicate ids are skipped", async () => {
  const cases: readonly {
    readonly name: string;
    readonly source: MindRuntimeRunObservationSource;
    readonly signals?: readonly ContextSignal[];
    check(
      requests: readonly { readonly messages: readonly unknown[] }[],
      errors: readonly unknown[]
    ): void;
  }[] = [
    {
      name: "failing source",
      source: {
        read() {
          throw new Error("perception read failed");
        },
      },
      check(requests, errors) {
        assert.equal(requests.length, 1, "failing source: model requests");
        assert.equal(errors.length, 1, "failing source: reported error");
      },
    },
    {
      name: "invalid and duplicate entries",
      source: {
        read() {
          return [
            entitySignal(),
            entitySignal(),
            soundSignal(),
            { id: "", kind: "observation", summary: "bad", createdAt: 1 },
          ];
        },
      },
      check(requests) {
        const text = requestText(requests, 0);
        assert.equal(
          occurrences(text, "Seen entities: cow"),
          1,
          "invalid/duplicate: seen entity once"
        );
        assert.equal(
          occurrences(text, "Heard protocol sounds: ghast"),
          1,
          "invalid/duplicate: sound once"
        );
        assert.equal(occurrences(text, "bad"), 0, "invalid: skipped");
      },
    },
    {
      name: "caller id wins",
      source: {
        read() {
          return [entitySignal()];
        },
      },
      signals: [
        {
          id: "minecraft:entities:1",
          kind: "observation",
          summary: "Caller-provided entity evidence",
          createdAt: 900,
        },
      ],
      check(requests) {
        const text = requestText(requests, 0);
        assert.equal(
          occurrences(text, "Caller-provided entity evidence"),
          1,
          "caller id wins: caller summary once"
        );
        assert.equal(
          occurrences(text, "Seen entities: cow"),
          0,
          "caller id wins: dynamic duplicate skipped"
        );
      },
    },
  ];

  for (const entry of cases) {
    const provider = createFakeProvider([textResponse("ran")]);
    const errors: unknown[] = [];
    const harness = await createRuntimeHarness(provider, profiles, {
      events: { onError: (error) => errors.push(error) },
      runObservations: entry.source,
    });
    const runtime = createMindRuntimeInst(harness.options);
    try {
      const session = await runtime.createSession({
        worldSessionId: `world_observations_${entry.name}`,
      });
      const result = await runtime.run({
        trigger: { type: "user_input", content: "look" },
        ...(entry.signals === undefined ? {} : { signals: entry.signals }),
      });
      assert.equal(result.status, "completed", `${entry.name}: status`);
      entry.check(provider.requests, errors);
      await runtime.closeSession(session.id);
    } finally {
      await runtime.shutdown();
      await harness.cleanup();
    }
  }
});

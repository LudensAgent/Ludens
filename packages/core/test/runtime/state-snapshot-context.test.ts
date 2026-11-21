import assert from "node:assert/strict";
import test from "node:test";

import type { ContextEntry } from "@ludens/core/context/types.ts";
import type { WorldModelProvider } from "@ludens/core/extensions/types.ts";
import type { ModelRequest } from "@ludens/core/protocol";
import { textResponse, toolResponse } from "../agent/helpers.ts";
import { createLiveComposition } from "../fixtures/live-skill-composition.ts";
import {
  createQueuedProvider,
  createSessionWhenIdle,
  runWhenIdle,
  toolCall,
} from "../fixtures/live-skill-test-helpers.ts";

function runtimeContextOf(request: ModelRequest | undefined): string {
  return (request?.messages ?? [])
    .filter((message) => (message.content ?? "").includes("<runtime_context>"))
    .map((message) => message.content ?? "")
    .join("\n");
}

function worldFact(
  property: string,
  value: string,
  observedAt = 1_000
): ContextEntry {
  const subject = "object minecraft:player";
  return {
    id: `fact-${property}`,
    type: "state",
    source: "world",
    title: `${subject} · ${property}`,
    content: `${subject} · ${property}: ${value}`,
    createdAt: observedAt,
    provenance: "source",
    freshness: "recent",
    metadata: {
      subject: { kind: "object", objectId: "minecraft:player" },
      property: { namespace: "minecraft", name: property },
      freshness: { verifiedAt: observedAt },
    },
  };
}

function worldStateWith(read: () => string): WorldModelProvider {
  return {
    id: "fixture-world",
    kind: "worldState",
    scope: "general",
    async getCurrentState() {
      return {
        entries: [
          worldFact("self.position", read()),
          worldFact("self.health", "20"),
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
  };
}

const worldState = worldStateWith(() => "{x: 1, y: 64, z: 2}");

test("each Model Call carries the declared state snapshot", async () => {
  const provider = createQueuedProvider();
  provider.push(textResponse("done"));
  const composition = await createLiveComposition({
    provider,
    resourceProviders: [worldState],
    stateSnapshot: {
      declaration: {
        selfSubject: { kind: "object", id: "minecraft:player" },
        fields: {
          position: "self.position",
          health: "self.health",
        },
      },
      online: () => true,
    },
  });
  try {
    await createSessionWhenIdle(composition, "world-state-snapshot");
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe the current state" },
    });
    const context = runtimeContextOf(provider.requests[0]);
    assert.match(
      context,
      /Runtime state snapshot \(facts only; online: online\)\./
    );
    assert.match(context, /- position: \{x: 1, y: 64, z: 2\} \(observedAt 1000\)/);
    assert.match(context, /- health: 20 \(observedAt 1000\)/);
    // The snapshot omits undeclared fields instead of fabricating them.
    assert.equal(context.includes("- food:"), false);
  } finally {
    await composition.shutdown();
  }
});

test("consecutive Model Calls read fresh facts", async () => {
  let value = "{x: 1}";
  const provider = createQueuedProvider();
  const generate = provider.generate.bind(provider);
  provider.generate = async (request, signal) => {
    // The first request already captured x:1; the next build must read x:2.
    if (provider.requests.length === 0) {
      value = "{x: 2}";
    }
    return generate(request, signal);
  };
  provider.push(
    toolResponse([
      toolCall("call_state", "resource__query", {
        source: "worldState",
        query: "",
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({
    provider,
    resourceProviders: [worldStateWith(() => value)],
    stateSnapshot: {
      declaration: {
        selfSubject: { kind: "object", id: "minecraft:player" },
        fields: { position: "self.position" },
      },
      online: () => true,
    },
  });
  try {
    await createSessionWhenIdle(composition, "world-state-freshness");
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "read twice" },
    });
    assert.match(runtimeContextOf(provider.requests[0]), /- position: \{x: 1\}/);
    assert.match(runtimeContextOf(provider.requests[1]), /- position: \{x: 2\}/);
  } finally {
    await composition.shutdown();
  }
});

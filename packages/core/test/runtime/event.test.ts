import assert from "node:assert/strict";
import test from "node:test";

import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type { ResourceBinding } from "@ludensagent/core/extensions/types.ts";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
  MindEvent,
} from "@ludensagent/core/events/types.ts";
import { createDefaultModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning/profiles.ts";
import {
  createMindRuntimeInst,
  isMindRuntimeError,
} from "@ludensagent/core/runtime/index.ts";
import type { MindRuntimeErrorCode } from "@ludensagent/core/runtime/errors.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import {
  createFakeProvider,
  delayedResponse,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { createClock } from "../session/helpers.ts";
import {
  createRuntimeHarness,
  expectRuntimeError,
  readSessionRecords,
  runtimePrompts,
  waitFor,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

const binding: ResourceBinding = {
  adapterId: "adapter_a",
  worldKey: "world_1",
  executionBindingKey: "exec_binding_1",
};

function createFakeSource(id = "source_1") {
  const listeners = new Set<
    (raw: unknown) => void | Promise<void>
  >();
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
    async emit(raw: unknown) {
      await Promise.all(
        [...listeners].map((listener) => listener(raw))
      );
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function signal(
  sessionId: string,
  overrides: Partial<GameSignal> = {}
): GameSignal {
  return {
    id: "evt_1",
    sessionId,
    gameId: "game_1",
    source: "adapter_1",
    category: "world",
    type: "entity_spotted",
    urgency: "high",
    summary: "A wolf is visible.",
    timestamp: 1_000,
    payload: { entityId: "wolf_1" },
    evidence: { source: "direct_observation" },
    contextRequirements: { memory: ["wolf"] },
    ...overrides,
  };
}

async function waitForWakeupRun(
  runtime: ReturnType<typeof createMindRuntimeInst>,
  provider: ReturnType<typeof createFakeProvider>,
  storage: SessionStorage,
  sessionId: string,
  requestCount: number,
  turnId?: string
): Promise<void> {
  await waitFor(
    () => provider.requests.length >= requestCount,
    "wakeup model request"
  );
  await waitFor(async () => {
    const records = await readSessionRecords(storage, sessionId);
    const turn =
      turnId === undefined
        ? records.turns[records.turns.length - 1]
        : records.turns.find((item) => item.id === turnId);
    return (
      turn !== undefined &&
      (turn.status === "completed" ||
        turn.status === "interrupted" ||
        turn.status === "failed")
    );
  }, "wakeup run completion");
  // A terminal Turn is persisted before startRun clears runInProgress; wait
  // for the runtime to release the Run so close/suspend cannot race runBusy.
  await waitFor(async () => {
    const status = await runtime.getSessionStatus(sessionId);
    return status.activeRun === undefined;
  }, "wakeup run idle");
}

async function createGatedStorage(): Promise<{
  storage: SessionStorage;
  gate: Promise<void>;
  cleanup: () => Promise<void>;
}> {
  const base = createInMemorySessionStorage();
  await base.init();
  let transactionStarted: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    transactionStarted = resolve;
  });
  let firstTransaction = true;
  const storage: SessionStorage = {
    ...base,
    async transaction(sessionId, fn) {
      if (firstTransaction) {
        firstTransaction = false;
        transactionStarted();
      }
      return base.transaction(sessionId, fn);
    },
  };
  return { storage, gate, cleanup: () => base.close() };
}

test("sourcesForSession binds and detaches a trusted per-Session source", async (t) => {
  const provider = createFakeProvider([textResponse("never")]);
  const created: Array<ReturnType<typeof createFakeSource>> = [];
  let boundSessionId: string | undefined;
  const diagnostics: string[] = [];
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      onEventDiagnostic: (diagnostic) => diagnostics.push(diagnostic.kind),
      sourcesForSession: async (context) => {
        boundSessionId = context.sessionId;
        const fake = createFakeSource("bound_source");
        created.push(fake);
        return [
          {
            source: fake.source,
            normalizer: fake.normalizer,
            environmentBindingId: "binding_1",
          },
        ];
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_bound",
  });
  assert.equal(boundSessionId, session.id);
  assert.equal(created.length, 1);
  assert.equal(created[0]?.listenerCount(), 1);

  await created[0]!.emit(
    signal(session.id, {
      id: "evt_bound",
      source: "bound_source",
      urgency: "low",
      handlingHint: "passive",
      environmentBindingId: "binding_1",
      sourceEpoch: "epoch-1",
      sourceEventId: "evt-bound-1",
      sequence: 1,
    })
  );

  await created[0]!.emit(
    signal(session.id, {
      id: "evt_wrong_binding",
      source: "bound_source",
      urgency: "low",
      handlingHint: "passive",
      environmentBindingId: "binding_other",
      sourceEpoch: "epoch-1",
      sourceEventId: "evt-bound-2",
      sequence: 2,
    })
  );
  assert.ok(diagnostics.includes("stale_binding"));

  await runtime.closeSession(session.id);
  assert.equal(created[0]?.listenerCount(), 0);
});

test("a passive event creates no Run", async (t) => {
  const provider = createFakeProvider([textResponse("never")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_passive_event",
  });
  const processed = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_passive",
      urgency: "low",
      handlingHint: "passive",
      summary: "The wind is quiet.",
    }),
  });

  assert.equal(processed.decision?.wakeup, false);
  assert.equal(processed.decision?.deferred, false);
  assert.equal(processed.wakeup, undefined);
  assert.equal(processed.consumed, true);
  assert.equal(provider.requests.length, 0);
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 0);
  assert.equal(records.runs.length, 0);
  await runtime.closeSession(session.id);
});

test("an event deferred while a Run is active creates no Turn", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow")),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_deferred_event",
  });
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
  });
  await waitFor(
    () => provider.requests.length === 1,
    "model request"
  );

  const processed = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_deferred",
      urgency: "low",
      summary: "The wind is quiet.",
    }),
  });
  assert.equal(processed.decision?.deferred, true);
  assert.equal(processed.wakeup, undefined);
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 1);

  await running;
  await runtime.closeSession(session.id);
});

test("an event wakeup uses the same Run entry and context path", async (t) => {
  const provider = createFakeProvider([textResponse("noted")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_wakeup_event",
  });
  const processed = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_wake" }),
  });

  assert.equal(processed.decision?.wakeup, true);
  assert.equal(processed.wakeup?.started, true);
  assert.equal(processed.observations.length, 1);
  assert.equal(
    processed.observations[0].metadata?.contextRefs?.includes(
      "evt_wake"
    ),
    true
  );
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 1);
  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0]?.model, "fast-model");
  assert.equal(
    provider.requests[0]?.messages.some(
      (message) =>
        message.content?.includes("A wolf is visible.") === true
    ),
    true
  );

  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 1);
  assert.equal(records.turns[0].trigger.type, "game_event");
  assert.equal(records.turns[0].status, "completed");
  assert.equal(records.runs[0].reasoningMode, "fast");
  assert.equal(records.runs[0].status, "completed");
  assert.equal(processed.wakeup?.turnId, records.turns[0].id);
  assert.equal(processed.wakeup?.runId, records.runs[0].id);
  await runtime.closeSession(session.id);
});

test("duplicate wakeup delivery does not create a duplicate Turn", async (t) => {
  const provider = createFakeProvider([textResponse("once")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_duplicate_event",
  });
  const first = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_dup" }),
  });
  assert.equal(first.wakeup?.started, true);
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 1);

  const second = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_dup" }),
  });
  assert.equal(second.wakeup?.started, true);
  assert.equal(second.wakeup?.runId, first.wakeup?.runId);

  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 1);
  assert.equal(records.runs.length, 1);
  assert.equal(provider.requests.length, 1);
  await runtime.closeSession(session.id);
});

test("a critical interrupt targets the active Run and wakes a new Run", async (t) => {
  const basePolicy = createDefaultModePolicy();
  const policy = {
    evaluate(input: Parameters<typeof basePolicy.evaluate>[0]) {
      if (
        input.suggestionSource === "event" &&
        input.suggestedMode !== undefined
      ) {
        return {
          mode: input.suggestedMode,
          previousMode: input.currentMode,
          changed: input.suggestedMode !== input.currentMode,
          reason: "event mode suggestion",
          source: "event_suggestion" as const,
        };
      }
      return basePolicy.evaluate(input);
    },
  };
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow")),
    textResponse("after interrupt"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: { policy },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_interrupt_event",
  });
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
  });
  await waitFor(
    () => provider.requests.length === 1,
    "model request"
  );
  assert.notEqual(
    (await runtime.getSessionStatus(session.id)).activeRun,
    undefined
  );

  const processed = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_interrupt",
      urgency: "critical",
      handlingHint: "interrupt",
      summary: "A creeper is next to you.",
    }),
  });
  assert.equal(processed.decision?.interruptCurrentRun, true);
  assert.equal(processed.wakeup?.started, true);

  const interrupted = await running;
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.endReason, "cancelled");
  await waitForWakeupRun(
    runtime,
    provider,
    harness.storage,
    session.id,
    2,
    processed.wakeup?.turnId
  );
  assert.equal(provider.requests.length, 2);
  assert.equal(provider.requests[1]?.model, "deliberate-model");

  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 2);
  assert.equal(records.runs.length, 2);
  const firstTurn = records.turns.find(
    (turn) => turn.id === interrupted.turnId
  );
  assert.equal(firstTurn?.status, "interrupted");
  const secondTurn = records.turns.find(
    (turn) => turn.id === processed.wakeup?.turnId
  );
  assert.equal(secondTurn?.trigger.type, "game_event");
  assert.equal(secondTurn?.status, "completed");
  const secondRun = records.runs.find(
    (run) => run.id === processed.wakeup?.runId
  );
  assert.equal(secondRun?.reasoningMode, "deliberate");
  assert.equal(secondRun?.status, "completed");
  await runtime.closeSession(session.id);
});

test("an interrupt is processed while a wakeup-started Run is active", async (t) => {
  let releaseSlow: ((value: ReturnType<typeof textResponse>) => void) | undefined;
  const slow = new Promise<ReturnType<typeof textResponse>>((resolve) => {
    releaseSlow = resolve;
  });
  const provider = createFakeProvider([
    () => slow,
    textResponse("after wakeup interrupt"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_wakeup_interrupt",
  });
  const started = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_wakeup_start" }),
  });
  assert.equal(started.wakeup?.started, true);
  await waitFor(
    () => provider.requests.length === 1,
    "wakeup model request"
  );

  const interrupted = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_wakeup_interrupt",
      urgency: "critical",
      handlingHint: "interrupt",
      summary: "A creeper is next to you.",
    }),
  });
  assert.equal(interrupted.decision?.interruptCurrentRun, true);
  assert.equal(interrupted.wakeup?.started, true);
  await waitForWakeupRun(
    runtime,
    provider,
    harness.storage,
    session.id,
    2,
    interrupted.wakeup?.turnId
  );

  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 2);
  assert.equal(records.runs.length, 2);
  assert.equal(
    records.turns.find((turn) => turn.id === started.wakeup?.turnId)
      ?.status,
    "interrupted"
  );
  assert.equal(
    records.turns.find(
      (turn) => turn.id === interrupted.wakeup?.turnId
    )?.status,
    "completed"
  );
  const firstRun = records.runs.find(
    (run) => run.turnId === started.wakeup?.turnId
  );
  const secondRun = records.runs.find(
    (run) => run.turnId === interrupted.wakeup?.turnId
  );
  assert.ok(firstRun?.finishedAt !== undefined);
  assert.ok(secondRun?.createdAt !== undefined);
  assert.ok(
    (firstRun?.finishedAt ?? 0) <= (secondRun?.createdAt ?? 0),
    "the replacement Run must start only after the old Run finished"
  );
  assert.equal(provider.requests.length, 2);

  releaseSlow?.(textResponse("late slow response"));
  await slow;
  await Promise.resolve();
  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  assert.equal(
    transcript.some(
      (entry) => entry.message.content?.includes("late slow") === true
    ),
    false
  );
});

test("concurrent repeated interrupts do not duplicate state transitions", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow direct")),
    textResponse("after repeated interrupt"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_repeated_interrupt",
  });
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
  });
  await waitFor(
    () => provider.requests.length === 1,
    "direct model request"
  );

  const [first, second] = await Promise.all([
    runtime.publishEvent({
      signal: signal(session.id, {
        id: "evt_interrupt_once",
        urgency: "critical",
        handlingHint: "interrupt",
        summary: "A creeper is next to you.",
      }),
    }),
    runtime.publishEvent({
      signal: signal(session.id, {
        id: "evt_interrupt_twice",
        urgency: "critical",
        handlingHint: "interrupt",
        summary: "The creeper is still there.",
      }),
    }),
  ]);
  // The two signals may be coalesced into one decision; either way, both
  // publish calls resolve and the old Run is interrupted exactly once.
  assert.equal(first.decision?.interruptCurrentRun, true);
  assert.equal(second.decision === null || second.decision === undefined, true);
  const interrupted = await running;
  assert.equal(interrupted.status, "interrupted");

  const wakeupTurnId =
    first.wakeup?.started === true
      ? first.wakeup.turnId
      : second.wakeup?.started === true
        ? second.wakeup.turnId
        : undefined;
  if (wakeupTurnId !== undefined) {
    await waitForWakeupRun(
      runtime,
      provider,
      harness.storage,
      session.id,
      provider.requests.length,
      wakeupTurnId
    );
  }
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(
    records.runs.filter(
      (run) => run.turnId === interrupted.turnId
    ).length,
    1,
    "the interrupted Run must not be restarted or duplicated"
  );
  await runtime.closeSession(session.id);
});

test("an ordinary event during a wakeup-started Run is deferred", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow wakeup")),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_wakeup_deferred",
  });
  const started = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_wakeup_deferred" }),
  });
  assert.equal(started.wakeup?.started, true);
  await waitFor(
    () => provider.requests.length === 1,
    "wakeup model request"
  );

  const deferred = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_ordinary_during_wakeup",
      urgency: "low",
      summary: "The wind is quiet.",
    }),
  });
  assert.equal(deferred.decision?.deferred, true);
  assert.equal(deferred.wakeup, undefined);
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 1);

  await waitForWakeupRun(
    runtime,
    provider,
    harness.storage,
    session.id,
    1,
    started.wakeup?.turnId
  );
  await runtime.closeSession(session.id);
});

test("observes wakeup runs and processes deferred events after completion", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow wakeup")),
    textResponse("second wakeup"),
  ]);
  let accepted = 0;
  let finished = 0;
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      onWakeupRunAccepted: () => {
        accepted += 1;
      },
      onWakeupRunFinished: () => {
        finished += 1;
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_wakeup_observer",
  });
  const started = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_wakeup_observed" }),
  });
  assert.equal(started.wakeup?.started, true);
  await waitFor(() => accepted === 1, "wakeup acceptance observer");

  const deferred = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_deferred_high" }),
  });
  assert.equal(deferred.decision?.deferred, true);
  assert.equal(await runtime.getPendingEventCount(session.id), 1);

  await waitFor(() => finished === 1, "wakeup finish observer");
  const processed = await runtime.processPendingEvents(session.id);
  assert.equal(processed.wakeup?.started, true);
  await waitFor(() => finished === 2, "second wakeup finish");
  assert.equal(await runtime.getPendingEventCount(session.id), 0);
  await runtime.closeSession(session.id);
});

test("interrupts an active wakeup run through the runtime API", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(1_000, textResponse("slow wakeup")),
  ]);
  let finishedStatus: string | undefined;
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      onWakeupRunFinished: (observation) => {
        finishedStatus = observation.result?.status;
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_wakeup_interrupt",
  });
  const started = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_wakeup_interrupt" }),
  });
  assert.equal(started.wakeup?.started, true);
  await runtime.interruptRun(
    session.id,
    started.wakeup!.runId!,
    "test interrupt"
  );
  await waitFor(
    () => finishedStatus === "interrupted",
    "interrupted wakeup run"
  );
  await runtime.closeSession(session.id);
});

test("wakeup observer failures are reported without changing the Run", async (t) => {
  const provider = createFakeProvider([
    textResponse("observer failure run"),
  ]);
  const errors: string[] = [];
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      onWakeupRunAccepted: () => {
        throw new Error("observer accepted failed");
      },
      onWakeupRunFinished: () => {
        throw new Error("observer finished failed");
      },
      onError: (error, raw) => {
        const kind =
          typeof raw === "object" && raw !== null
            ? (raw as { kind?: unknown }).kind
            : undefined;
        errors.push(
          `${String(kind)}:${
            error instanceof Error ? error.message : String(error)
          }`
        );
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_wakeup_observer_error",
  });
  const started = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_observer_error" }),
  });
  assert.equal(started.wakeup?.started, true);
  await waitForWakeupRun(
    runtime,
    provider,
    harness.storage,
    session.id,
    1,
    started.wakeup?.turnId
  );
  await waitFor(
    () => errors.length === 2,
    "observer errors are reported"
  );
  assert.ok(errors.every((entry) => entry.startsWith("wakeup_observer:")));
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.at(-1)?.status, "completed");
  await runtime.closeSession(session.id);
});

test("an operator mode selection applies to the next Run", async (t) => {
  const provider = createFakeProvider([textResponse("deliberate run")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_operator_mode",
  });
  await runtime.setNextRunMode(
    session.id,
    "deliberate",
    "operator chose deliberate"
  );
  const status = await runtime.getSessionStatus(session.id);
  assert.equal(status.currentReasoningMode, "deliberate");
  const run = await runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "plan the next step" },
  });
  assert.equal(run.status, "completed");
  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.at(-1)?.reasoningMode, "deliberate");
  await runtime.closeSession(session.id);
});

test("coalesces deferred events into one follow-up wakeup", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("first wakeup")),
    textResponse("coalesced wakeup"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_event_coalesce",
  });
  const first = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_coalesce_first" }),
  });
  assert.equal(first.wakeup?.started, true);
  await waitFor(
    () => provider.requests.length === 1,
    "first coalesce run"
  );
  const one = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_coalesce_one",
      coalesceKey: "t8:coalesce",
      summary: "First queued fact.",
    }),
  });
  const two = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_coalesce_two",
      coalesceKey: "t8:coalesce",
      summary: "Second queued fact.",
    }),
  });
  assert.equal(one.decision?.deferred, true);
  assert.equal(two.decision?.deferred, true);
  assert.equal(await runtime.getPendingEventCount(session.id), 1);
  await waitForWakeupRun(
    runtime,
    provider,
    harness.storage,
    session.id,
    1,
    first.wakeup?.turnId
  );
  const processed = await runtime.processPendingEvents(session.id);
  assert.equal(processed.wakeup?.started, true);
  assert.equal(processed.events.length, 1);
  assert.equal(processed.events[0]?.coalesceCount, 2);
  await waitForWakeupRun(
    runtime,
    provider,
    harness.storage,
    session.id,
    2,
    processed.wakeup?.turnId
  );
  await runtime.closeSession(session.id);
});

test("an explicit operator mode overrides a pending agent request", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_mode_request",
        name: "reasoning__request_mode",
        arguments: { mode: "deliberate", reason: "complex planning" },
      },
    ]),
    textResponse("request recorded"),
    textResponse("operator-selected fast run"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_mode_precedence",
  });
  const first = await runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "request deliberate" },
  });
  assert.equal(first.status, "completed");
  const entries = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const requestResult = entries.find(
    (entry) =>
      entry.message.role === "tool" &&
      entry.message.metadata?.toolName === "reasoning__request_mode"
  );
  assert.equal(
    requestResult?.message.metadata?.toolResultStatus,
    "completed"
  );

  await runtime.setNextRunMode(
    session.id,
    "fast",
    "operator keeps fast mode"
  );
  const second = await runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "continue" },
  });
  assert.equal(second.status, "completed");
  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.at(-1)?.reasoningMode, "fast");
  await runtime.closeSession(session.id);
});

test("event ingress starts, stops on suspend and reconnects on restore", async (t) => {
  const provider = createFakeProvider([
    textResponse("first"),
    textResponse("second"),
  ]);
  const fake = createFakeSource();
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      sources: [{ source: fake.source, normalizer: fake.normalizer }],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ingress_event",
  });
  assert.equal(fake.listenerCount(), 1);

  await fake.emit(signal(session.id, { id: "evt_ingress_1" }));
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 1);
  assert.equal(provider.requests.length, 1);

  await runtime.suspendSession(session.id);
  assert.equal(fake.listenerCount(), 0);
  await fake.emit(signal(session.id, { id: "evt_ingress_2" }));
  assert.equal(provider.requests.length, 1);

  await runtime.restoreSession(session.id);
  assert.equal(fake.listenerCount(), 1);
  await fake.emit(signal(session.id, { id: "evt_ingress_3" }));
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 2);
  assert.equal(provider.requests.length, 2);

  await runtime.closeSession(session.id);
  assert.equal(fake.listenerCount(), 0);
});

test("publishEvent validates its input boundary and accepts raw events", async (t) => {
  const provider = createFakeProvider([textResponse("raw event noted")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_event_boundary",
  });
  const cases: Array<{
    name: string;
    code: MindRuntimeErrorCode;
    input: unknown;
  }> = [
    { name: "null input", code: "invalid_input", input: null },
    {
      name: "empty input",
      code: "invalid_input",
      input: {},
    },
    {
      name: "both event and signal",
      code: "invalid_input",
      input: { event: {}, signal: signal(session.id) },
    },
    {
      name: "event without a session",
      code: "invalid_input",
      input: { event: {} },
    },
    {
      name: "foreign session",
      code: "session_not_active",
      input: { signal: signal("ses_foreign") },
    },
  ];
  for (const item of cases) {
    await assert.rejects(
      runtime.publishEvent(item.input as never),
      expectRuntimeError(item.code, item.name),
      item.name
    );
  }

  const raw: MindEvent = {
    id: "evt_raw",
    sessionId: session.id,
    source: "adapter_1",
    category: "world",
    type: "entity_spotted",
    urgency: "high",
    summary: "A raw event.",
    payload: {},
    createdAt: 1_000,
    evidence: { source: "direct_observation" },
  };
  const processed = await runtime.publishEvent({ event: raw });
  assert.equal(processed.wakeup?.started, true);
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 1);
  assert.equal(provider.requests.length, 1);
  await runtime.closeSession(session.id);
});

test("a wakeup start failure marks the Turn failed without a Run", async (t) => {
  const policy = {
    evaluate() {
      throw new Error("policy failed");
    },
  };
  const provider = createFakeProvider([textResponse("never")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: { policy },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_wakeup_failure",
  });
  const processed = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_policy_fail" }),
  });
  assert.equal(processed.wakeup?.started, false);
  assert.match(processed.wakeup?.reason ?? "", /policy failed/);
  assert.equal(provider.requests.length, 0);

  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 1);
  assert.equal(records.turns[0].status, "failed");
  assert.equal(records.runs.length, 0);
  await runtime.closeSession(session.id);
});

test("an ingress subscription failure is reported and persists no Session", async (t) => {
  const working = createFakeSource("working");
  const failing = {
    source: {
      id: "failing",
      async subscribe() {
        throw new Error("subscribe failed");
      },
    },
    normalizer: {
      normalize(raw: unknown) {
        return raw as GameSignal;
      },
    },
  };
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    {
      events: {
        sources: [
          {
            source: working.source,
            normalizer: working.normalizer,
          },
          failing,
        ],
      },
    }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({
      worldSessionId: "world_ingress_failure",
    }),
    expectRuntimeError("event_ingress_failed", "ingress failure")
  );
  assert.equal(working.listenerCount(), 0);
  const existing = await harness.storage.read((stores) =>
    stores.sessions.findByWorldSession("world_ingress_failure")
  );
  assert.equal(existing, null);
});

test("an event retrieval plan stands in for a profile without one", async (t) => {
  const noPlanProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      retrievalPlan: undefined,
    },
  });
  const provider = createFakeProvider([textResponse("noted")]);
  const harness = await createRuntimeHarness(
    provider,
    noPlanProfiles
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_event_plan",
  });
  const processed = await runtime.publishEvent({
    signal: signal(session.id, { id: "evt_no_profile_plan" }),
  });
  assert.equal(processed.wakeup?.started, true);
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 1);
  assert.equal(provider.requests.length, 1);
  await runtime.closeSession(session.id);
});

test("an event is rejected while Session lifecycle is changing", async (t) => {
  const gated = await createGatedStorage();
  t.after(gated.cleanup);
  const runtime = createMindRuntimeInst({
    model: createFakeProvider([]),
    storage: gated.storage,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_event_close_race",
  });
  const closing = runtime.closeSession(session.id);
  await gated.gate;

  await assert.rejects(
    runtime.publishEvent({
      signal: signal(session.id, { id: "evt_during_close" }),
    }),
    expectRuntimeError("session_busy", "event during close")
  );
  await closing;
});

test("ingress processing is rejected during a lifecycle change", async (t) => {
  const gated = await createGatedStorage();
  t.after(gated.cleanup);
  const fake = createFakeSource();
  const errors: unknown[] = [];
  const runtime = createMindRuntimeInst({
    model: createFakeProvider([]),
    storage: gated.storage,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
    events: {
      sources: [
        { source: fake.source, normalizer: fake.normalizer },
      ],
      onError(error) {
        errors.push(error);
      },
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ingress_lifecycle",
  });
  const closing = runtime.closeSession(session.id);
  await gated.gate;
  await fake.emit(
    signal(session.id, { id: "evt_ingress_close" })
  );
  await closing;

  assert.equal(errors.length, 1);
  const error = errors[0];
  assert.equal(isMindRuntimeError(error), true);
  if (isMindRuntimeError(error)) {
    assert.equal(error.code, "session_busy");
  }
});

test("a restore ingress failure is reported and can be retried", async (t) => {
  const listeners = new Set<(raw: unknown) => void | Promise<void>>();
  let fail = false;
  const source = {
    id: "toggle",
    async subscribe(listener: (raw: unknown) => void | Promise<void>) {
      if (fail) {
        throw new Error("resubscribe failed");
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } satisfies GameEventSource;
  const normalizer = {
    normalize(raw: unknown) {
      return raw as GameSignal;
    },
  } satisfies GameEventNormalizer;
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { events: { sources: [{ source, normalizer }] } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_restore_ingress",
  });
  await runtime.suspendSession(session.id);
  fail = true;
  const degraded = await runtime.restoreSession(session.id);
  assert.equal(degraded.ready, false);
  assert.equal(
    degraded.recovery.stages.find(
      (stage) => stage.name === "adapter"
    )?.status,
    "blocked"
  );
  assert.deepEqual(degraded.issues, [
    "event ingress failed: resubscribe failed",
    "session repair session_activated: suspended session activated",
  ]);
  fail = false;
  const restored = await runtime.restoreSession(session.id);
  assert.equal(restored.ready, true);
  assert.equal(
    restored.recovery.stages.find(
      (stage) => stage.name === "adapter"
    )?.status,
    "completed"
  );
  assert.deepEqual(restored.issues, []);
  assert.equal(listeners.size, 1);
  await runtime.closeSession(session.id);
});

test("delivery state is removed when a Session closes", async (t) => {
  const provider = createFakeProvider([
    textResponse("one"),
    textResponse("two"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const first = await runtime.createSession({
    worldSessionId: "world_delivery_one",
  });
  await runtime.publishEvent({
    signal: signal(first.id, { id: "evt_shared" }),
  });
  await waitForWakeupRun(runtime, provider, harness.storage, first.id, 1);
  const firstRecords = await readSessionRecords(
    harness.storage,
    first.id
  );
  assert.equal(firstRecords.turns.length, 1);
  await runtime.closeSession(first.id);

  const second = await runtime.createSession({
    worldSessionId: "world_delivery_two",
  });
  const processed = await runtime.publishEvent({
    signal: signal(second.id, { id: "evt_shared" }),
  });
  assert.equal(processed.wakeup?.started, true);
  await waitForWakeupRun(runtime, provider, harness.storage, second.id, 2);
  const secondRecords = await readSessionRecords(
    harness.storage,
    second.id
  );
  assert.equal(secondRecords.turns.length, 1);
  assert.equal(secondRecords.runs.length, 1);
  assert.equal(provider.requests.length, 2);
  await runtime.closeSession(second.id);
});

test("an ingress rejects a signal for a foreign Session", async (t) => {
  const fake = createFakeSource();
  const errors: unknown[] = [];
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    {
      events: {
        sources: [
          { source: fake.source, normalizer: fake.normalizer },
        ],
        onError(error) {
          errors.push(error);
        },
      },
    }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_foreign_ingress_owner",
  });

  const other = createMindRuntimeInst({
    model: createFakeProvider([]),
    storage: harness.storage,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
  });
  const foreign = await other.createSession({
    worldSessionId: "world_foreign_ingress",
  });
  await other.shutdown();

  await fake.emit(
    signal(foreign.id, { id: "evt_foreign" })
  );

  assert.equal(errors.length, 1);
  const error = errors[0];
  assert.equal(isMindRuntimeError(error), true);
  if (isMindRuntimeError(error)) {
    assert.equal(error.code, "session_not_active");
  }
  const foreignRecords = await readSessionRecords(
    harness.storage,
    foreign.id
  );
  assert.equal(foreignRecords.turns.length, 0);
  const foreignTranscript = await harness.storage.read((stores) =>
    stores.transcript.read(foreign.id)
  );
  assert.equal(foreignTranscript.length, 0);

  await runtime.closeSession(session.id);
});

test("an adapter event source is subscribed through the same ingress", async (t) => {
  const provider = createFakeProvider([textResponse("adapter event")]);
  const fake = createFakeSource("adapter_source");
  const adapter: GameAdapterPort = {
    manifest: {
      adapterId: "adapter_a",
      gameId: "game_1",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: ["entity_spotted"],
    },
    getResourceProviders: () => [],
    getEventSource: () => fake.source,
    getEventNormalizer: () => fake.normalizer,
  };
  const harness = await createRuntimeHarness(provider, profiles, {
    adapter: {
      adapter,
      binding,
      principalKey: "user_1",
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_adapter_event",
  });
  assert.equal(fake.listenerCount(), 1);

  await fake.emit(
    signal(session.id, {
      id: "evt_adapter_source",
      source: "adapter_source",
    })
  );
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 1);
  assert.equal(provider.requests.length, 1);
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.turns.length, 1);
  assert.equal(records.turns[0].trigger.type, "game_event");

  await runtime.closeSession(session.id);
  assert.equal(fake.listenerCount(), 0);
});

test("an adapter event source enforces per-Session binding identity", async (t) => {
  const provider = createFakeProvider([textResponse("adapter event")]);
  const fake = createFakeSource("adapter_source");
  const diagnostics: string[] = [];
  const adapter: GameAdapterPort = {
    manifest: {
      adapterId: "adapter_a",
      gameId: "game_1",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: ["entity_spotted"],
    },
    getResourceProviders: () => [],
    getEventSource: () => fake.source,
    getEventNormalizer: () => fake.normalizer,
  };
  const harness = await createRuntimeHarness(provider, profiles, {
    adapter: {
      adapter,
      binding,
      principalKey: "user_1",
    },
    events: {
      onEventDiagnostic: (diagnostic) => diagnostics.push(diagnostic.kind),
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_adapter_binding",
  });

  await fake.emit(
    signal("session_foreign", {
      id: "evt_foreign",
      source: "adapter_source",
      sourceEpoch: "epoch-1",
      sourceEventId: "event-1",
      sequence: 1,
    })
  );
  assert.equal(diagnostics.includes("stale_session"), true);
  assert.equal(provider.requests.length, 0);

  const accepted = signal(session.id, {
    id: "evt_bound",
    source: "adapter_source",
    sourceEpoch: "epoch-1",
    sourceEventId: "event-1",
    sequence: 1,
  });
  await fake.emit(accepted);
  await fake.emit(accepted);
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 1);
  assert.equal(diagnostics.includes("duplicate_event"), true);

  await fake.emit(
    signal(session.id, {
      id: "evt_stale_epoch",
      source: "adapter_source",
      sourceEpoch: "epoch-0",
      sourceEventId: "event-0",
      sequence: 0,
    })
  );
  assert.equal(diagnostics.includes("stale_epoch"), true);

  await runtime.closeSession(session.id);
});

test("a shared adapter event source is bound and released per Session", async (t) => {
  const fake = createFakeSource("shared_adapter_source");
  const providerA = createFakeProvider([textResponse("a")]);
  const providerB = createFakeProvider([textResponse("b")]);
  const diagnosticsB: string[] = [];
  const adapterFor = (adapterId: string): GameAdapterPort => ({
    manifest: {
      adapterId,
      gameId: "game_1",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: ["entity_spotted"],
    },
    getResourceProviders: () => [],
    getEventSource: () => fake.source,
    getEventNormalizer: () => fake.normalizer,
  });
  const harnessA = await createRuntimeHarness(providerA, profiles, {
    adapter: {
      adapter: adapterFor("adapter_a"),
      binding,
      principalKey: "user_1",
    },
  });
  const harnessB = await createRuntimeHarness(providerB, profiles, {
    adapter: {
      adapter: adapterFor("adapter_b"),
      binding: { ...binding, adapterId: "adapter_b" },
      principalKey: "user_1",
    },
    events: {
      onEventDiagnostic: (diagnostic) => diagnosticsB.push(diagnostic.kind),
    },
  });
  t.after(harnessA.cleanup);
  t.after(harnessB.cleanup);
  const runtimeA = createMindRuntimeInst(harnessA.options);
  const runtimeB = createMindRuntimeInst(harnessB.options);
  t.after(() => runtimeA.shutdown());
  t.after(() => runtimeB.shutdown());

  const sessionA = await runtimeA.createSession({
    worldSessionId: "world_shared_a",
  });
  const sessionB = await runtimeB.createSession({
    worldSessionId: "world_shared_b",
  });
  assert.equal(fake.listenerCount(), 2);

  await fake.emit(
    signal(sessionA.id, {
      id: "evt_shared_a",
      source: "shared_adapter_source",
      sourceEpoch: "epoch-1",
      sourceEventId: "shared-a-1",
      sequence: 1,
    })
  );
  await waitForWakeupRun(
    runtimeA,
    providerA,
    harnessA.storage,
    sessionA.id,
    1
  );
  assert.equal(providerB.requests.length, 0);
  assert.equal(diagnosticsB.includes("stale_session"), true);

  await runtimeA.closeSession(sessionA.id);
  assert.equal(fake.listenerCount(), 1);

  await fake.emit(
    signal(sessionB.id, {
      id: "evt_shared_b",
      source: "shared_adapter_source",
      sourceEpoch: "epoch-1",
      sourceEventId: "shared-b-1",
      sequence: 1,
    })
  );
  await waitForWakeupRun(
    runtimeB,
    providerB,
    harnessB.storage,
    sessionB.id,
    1
  );

  await runtimeB.closeSession(sessionB.id);
  assert.equal(fake.listenerCount(), 0);
});

test("trigger mode defaults apply before an event suggestion", async (t) => {
  const provider = createFakeProvider([
    textResponse("default run"),
    textResponse("override run"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    reasoning: {
      ...(harness.options.reasoning ?? {}),
      modeDefaults: (trigger) =>
        trigger.type === "scheduled" && trigger.mode !== undefined
          ? { mode: trigger.mode, reason: "trigger mode", source: "agent" }
          : trigger.type === "user_input" && trigger.opening === true
            ? { mode: "deliberate", reason: "opening" }
            : undefined,
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_mode_defaults",
  });
  const first = await runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "plan", opening: true },
  });
  assert.equal(first.status, "completed");
  let records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.at(-1)?.reasoningMode, "deliberate");
  assert.equal(records.runs.at(-1)?.modeDecisionSource, "runtime");

  const second = await runtime.run({
    sessionId: session.id,
    trigger: { type: "scheduled", reason: "agent_wakeup", mode: "fast" },
  });
  assert.equal(second.status, "completed");
  records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.at(-1)?.reasoningMode, "fast");
  assert.equal(
    records.runs.at(-1)?.modeDecisionSource,
    "agent_request"
  );
  await runtime.closeSession(session.id);
});

test("an operator override suppresses the trigger mode default", async (t) => {
  const provider = createFakeProvider([textResponse("run")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    reasoning: {
      ...(harness.options.reasoning ?? {}),
      modeDefaults: () => ({ mode: "deliberate", reason: "default" }),
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_mode_override",
  });
  await runtime.setNextRunMode(session.id, "fast", "operator override");
  const run = await runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "continue" },
  });
  assert.equal(run.status, "completed");
  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.at(-1)?.reasoningMode, "fast");
  await runtime.closeSession(session.id);
});

test("mode defaults reject a non-function option", async (t) => {
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  assert.throws(
    () =>
      createMindRuntimeInst({
        ...harness.options,
        reasoning: {
          ...(harness.options.reasoning ?? {}),
          modeDefaults: 1 as never,
        },
      }),
    /reasoning\.modeDefaults must be a function/
  );
});

test("an event-sourced default cannot force a fast downgrade before the deliberate phase completes", async (t) => {
  const provider = createFakeProvider([
    textResponse("finish deliberate phase"),
    textResponse("de-escalated to fast"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    reasoning: {
      ...(harness.options.reasoning ?? {}),
      modeDefaults: (trigger) => {
        if (trigger.type === "user_input" && trigger.opening === true) {
          return { mode: "deliberate", reason: "opening" };
        }
        if (trigger.type === "execution_failed") {
          return { mode: "fast", reason: "failure", source: "event" };
        }
        return undefined;
      },
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_failure_mode",
  });
  const opening = await runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "start", opening: true },
    signal: AbortSignal.abort(),
  });
  assert.equal(opening.status, "interrupted");

  await runtime.run({
    sessionId: session.id,
    trigger: {
      type: "execution_failed",
      externalExecutionId: "exec-1",
      error: { code: "x" },
    },
  });
  await runtime.run({
    sessionId: session.id,
    trigger: {
      type: "execution_failed",
      externalExecutionId: "exec-2",
      error: { code: "x" },
    },
  });
  const records = await readSessionRecords(harness.storage, session.id);
  assert.deepEqual(
    records.runs.map((run) => [run.reasoningMode, run.status]),
    [
      ["deliberate", "interrupted"],
      ["deliberate", "completed"],
      ["fast", "completed"],
    ]
  );
  await runtime.closeSession(session.id);
});

test("repeated failed runs escalate the event-sourced fast default", async (t) => {
  const failing = {
    id: "failing",
    async generate(): Promise<never> {
      throw new Error("provider failed");
    },
  };
  const harness = await createRuntimeHarness(failing as never, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    reasoning: {
      ...(harness.options.reasoning ?? {}),
      modeDefaults: (trigger) =>
        trigger.type === "execution_failed"
          ? { mode: "fast", reason: "failure", source: "event" }
          : undefined,
    },
  });
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_escalation",
  });
  for (let index = 0; index < 4; index += 1) {
    await runtime
      .run({
        sessionId: session.id,
        trigger: {
          type: "execution_failed",
          externalExecutionId: `exec-${index}`,
          error: { code: "x" },
        },
      })
      .catch(() => undefined);
  }
  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.at(-1)?.reasoningMode, "deliberate");
  await runtime.closeSession(session.id);
});

test("a fast_wakeup event de-escalates from deliberate to fast after a completed deliberate phase", async (t) => {
  const provider = createFakeProvider([
    textResponse("planned"),
    textResponse("fast step"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: {
      modeDefaults: (trigger) =>
        trigger.type === "user_input"
          ? { mode: "deliberate", reason: "user goal" }
          : undefined,
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_deescalate_fast",
  });
  const deliberateRun = await runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "plan" },
  });
  assert.equal(deliberateRun.status, "completed");

  const processed = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_near_end",
      type: "execution_important_event",
      handlingHint: "fast_wakeup",
    }),
  });
  assert.equal(processed.wakeup?.started, true);
  await waitForWakeupRun(runtime, provider, harness.storage, session.id, 2);

  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.length, 2);
  assert.equal(records.runs[0]?.reasoningMode, "deliberate");
  assert.equal(records.runs[1]?.reasoningMode, "fast");
  await runtime.closeSession(session.id);
});

test("high-urgency events deferred during an active multi-step Run surface on the next Model Call and flush once the Run ends", async (t) => {
  let toolStarted!: () => void;
  const onToolStarted = new Promise<void>((resolve) => {
    toolStarted = resolve;
  });
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });

  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_wait_1",
        name: "test__wait_step",
        arguments: {},
      },
    ]),
    textResponse("reacted mid-run"),
    textResponse("post-run follow-up"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    clock: () => 100_000,
    tools: {
      initial: [
        {
          name: "test__wait_step",
          description: "Wait for test gate",
          parameters: { type: "object", properties: {} },
          category: "information",
          executionMode: "immediate",
          sideEffect: "none",
          availability: "available",
          version: "1.0.0",
          permissions: [],
          handler: async () => {
            toolStarted();
            await toolGate;
            return { status: "completed", content: "step done" };
          },
        },
      ],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_mid_run_urgent",
  });
  const activeRunPromise = runtime.run({
    sessionId: session.id,
    trigger: { type: "user_input", content: "start multi-step run" },
  });

  await onToolStarted;

  const cases = [
    { timestamp: 10_000, label: "[deferred high event (90s ago)]" },
    { timestamp: 92_000, label: "[live high event during active run (8s ago)]" },
    { timestamp: 96_000, label: "[live high event during active run]" },
  ];
  for (const { timestamp } of cases) {
    const processed = await runtime.publishEvent({
      signal: signal(session.id, {
        id: `evt_hurt_${timestamp}`,
        timestamp,
        type: "player.hurt",
        urgency: "high",
        handlingHint: "fast_wakeup",
        summary: `player was hurt by skeleton (id=42) at ${timestamp}`,
      }),
    });
    assert.equal(processed.decision?.deferred, true, `event at ${timestamp}`);
    assert.equal(processed.consumed, false, `event at ${timestamp}`);
  }

  // Release the tool so Model Call #2 executes inside the SAME active Run.
  releaseTool();
  await activeRunPromise;

  assert.ok(provider.requests.length >= 2);
  const secondReqText = JSON.stringify(provider.requests[1]?.messages ?? []);
  for (const { timestamp, label } of cases) {
    const expected = `${label} player.hurt: player was hurt by skeleton (id=42) at ${timestamp}`;
    assert.ok(secondReqText.includes(expected), expected);
  }

  // Event remains queued non-destructively until the host/driver processes pending
  // events after the active Run ends, then wakes cleanly once.
  assert.equal(await runtime.getPendingEventCount(session.id), cases.length);
  const flushed = await runtime.processPendingEvents(session.id);
  assert.deepEqual(new Set(flushed.events.map((event) => event.id)),
    new Set(cases.map(({ timestamp }) => `evt_hurt_${timestamp}`)));
  assert.equal(flushed.wakeup?.started, true);
  await waitForWakeupRun(
    runtime,
    provider,
    harness.storage,
    session.id,
    3,
    flushed.wakeup?.turnId
  );
  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.length, 2);
  assert.equal(await runtime.getPendingEventCount(session.id), 0);
  await runtime.closeSession(session.id);
});

test("high-urgency game_event Runs yield on a new high event type or fresh high event after 5s, while keeping brief same-type retries intact", async (t) => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly triggerEventType: string;
    readonly midRunEventType: string;
    readonly elapsedMs: number;
    readonly expectYield: boolean;
  }> = [
    {
      label: "different high event type yields immediately",
      triggerEventType: "entity.approached",
      midRunEventType: "player.hurt",
      elapsedMs: 1_000,
      expectYield: true,
    },
    {
      label: "same high event type after 5s yields",
      triggerEventType: "entity.approached",
      midRunEventType: "entity.approached",
      elapsedMs: 5_000,
      expectYield: true,
    },
    {
      label: "same high event type within 5s does not yield",
      triggerEventType: "player.hurt",
      midRunEventType: "player.hurt",
      elapsedMs: 1_000,
      expectYield: false,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      let nowMs = 200_000;
      let toolStarted!: () => void;
      const onToolStarted = new Promise<void>((resolve) => {
        toolStarted = resolve;
      });
      let releaseTool!: () => void;
      const toolGate = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });

      const provider = createFakeProvider([
        toolResponse([
          {
            id: "call_probe_1",
            name: "test__probe_step",
            arguments: {},
          },
        ]),
        textResponse("continued inside same run"),
      ]);
      const harness = await createRuntimeHarness(provider, profiles, {
        clock: () => nowMs,
        tools: {
          initial: [
            {
              name: "test__probe_step",
              description: "Wait for test gate",
              parameters: { type: "object", properties: {} },
              category: "information",
              executionMode: "immediate",
              sideEffect: "none",
              availability: "available",
              version: "1.0.0",
              permissions: [],
              handler: async () => {
                toolStarted();
                await toolGate;
                return { status: "completed", content: "probe done" };
              },
            },
          ],
        },
      });
      t.after(harness.cleanup);
      const runtime = createMindRuntimeInst(harness.options);
      t.after(() => runtime.shutdown());

      const session = await runtime.createSession({
        worldSessionId: `world_high_yield_${row.elapsedMs}_${row.midRunEventType}`,
      });
      const activeRunPromise = runtime.run({
        sessionId: session.id,
        trigger: {
          type: "game_event",
          event: row.triggerEventType,
          payload: {
            eventIds: ["evt_initial"],
            summary: `${row.triggerEventType} initial`,
            urgency: "high",
          },
        },
      });

      await onToolStarted;
      nowMs += row.elapsedMs;
      await runtime.publishEvent({
        signal: signal(session.id, {
          id: `evt_mid_${row.elapsedMs}`,
          timestamp: nowMs,
          type: row.midRunEventType,
          urgency: "high",
          handlingHint: "fast_wakeup",
          summary: `${row.midRunEventType} mid-run`,
        }),
      });

      releaseTool();
      await activeRunPromise;

      assert.equal(
        provider.requests.length,
        row.expectYield ? 1 : 2,
        row.label
      );
      assert.equal(await runtime.getPendingEventCount(session.id), 1);
      await runtime.closeSession(session.id);
    });
  }
});

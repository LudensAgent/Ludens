import assert from "node:assert/strict";
import test from "node:test";

import type { GameSignal } from "@ludensagent/core/events/types.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import {
  createFakeProvider,
  delayedResponse,
  textResponse,
} from "../agent/helpers.ts";
import {
  createRuntimeHarness,
  readSessionRecords,
  waitFor,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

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
    urgency: "normal",
    summary: "A wolf is visible.",
    timestamp: 1_000,
    payload: { entityId: "wolf_1" },
    evidence: { source: "direct_observation" },
    ...overrides,
  };
}

function executionCompleted(
  sessionId: string,
  overrides: Partial<GameSignal> = {}
): GameSignal {
  return signal(sessionId, {
    id: "evt_execution_completed",
    source: "execution",
    category: "execution",
    type: "execution_completed",
    urgency: "normal",
    handlingHint: "fast_wakeup",
    summary: "Execution exec_1 completed.",
    payload: { executionId: "exec_1" },
    ...overrides,
  });
}

test("a scheduled turn defers non-urgent wakeups, then drains them without loss", async (t) => {
  let defer = true;
  const provider = createFakeProvider([textResponse("handled")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: { shouldDeferNonUrgentWakeup: () => defer },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_defer_non_urgent",
  });
  const hasUrgentPendingEvents = runtime.hasUrgentPendingEvents;
  assert.ok(hasUrgentPendingEvents);

  const deferred = await runtime.publishEvent({
    signal: executionCompleted(session.id),
  });
  assert.equal(deferred.decision?.wakeup, false);
  assert.equal(deferred.decision?.deferred, true);
  assert.equal(deferred.decision?.reason, "deferred for pending scheduled turn");
  assert.equal(deferred.wakeup, undefined);
  assert.equal(provider.requests.length, 0);
  assert.equal(await runtime.getPendingEventCount(session.id), 1);
  assert.equal(await hasUrgentPendingEvents(session.id), false);
  const before = await readSessionRecords(harness.storage, session.id);
  assert.equal(before.turns.length, 0);

  defer = false;
  const drained = await runtime.processPendingEvents(session.id);
  assert.equal(drained.wakeup?.started, true);
  assert.equal(drained.decision?.wakeup, true);
  await waitFor(
    () => provider.requests.length === 1,
    "deferred event wakeup run"
  );
  assert.equal(provider.requests[0]?.model, "fast-model");
  assert.equal(await runtime.getPendingEventCount(session.id), 0);
  await runtime.closeSession(session.id);
});

test("a high urgency event still wakes immediately while a scheduled turn is pending", async (t) => {
  const provider = createFakeProvider([textResponse("handled")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: { shouldDeferNonUrgentWakeup: () => true },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_urgent_bypass",
  });

  const deferred = await runtime.publishEvent({
    signal: executionCompleted(session.id),
  });
  assert.equal(deferred.decision?.deferred, true);
  assert.equal(deferred.wakeup, undefined);

  const urgent = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_urgent",
      urgency: "high",
      summary: "A wolf is attacking.",
    }),
  });
  assert.equal(urgent.decision?.wakeup, true);
  assert.equal(urgent.decision?.deferred, false);
  assert.equal(urgent.wakeup?.started, true);
  await waitFor(
    () => provider.requests.length === 1,
    "urgent wakeup run"
  );
  assert.equal(await runtime.getPendingEventCount(session.id), 0);
  await runtime.closeSession(session.id);
});

test("hasUrgentPendingEvents distinguishes queued urgent and non-urgent events", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow")),
    textResponse("handled"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: { shouldDeferNonUrgentWakeup: () => true },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_urgent_queue_check",
  });
  const hasUrgentPendingEvents = runtime.hasUrgentPendingEvents;
  assert.ok(hasUrgentPendingEvents);
  assert.equal(await hasUrgentPendingEvents(session.id), false);
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
  });
  await waitFor(() => provider.requests.length === 1, "active run request");

  for (let i = 0; i < 10; i += 1) {
    const normal = await runtime.publishEvent({
      signal: executionCompleted(session.id, {
        id: `evt_exec_done_${i}`,
        coalesceKey: `exec_done_${i}`,
      }),
    });
    assert.equal(normal.decision?.deferred, true);
  }
  assert.equal(await runtime.getPendingEventCount(session.id), 10);
  assert.equal(await hasUrgentPendingEvents(session.id), false);

  const urgent = await runtime.publishEvent({
    signal: signal(session.id, {
      id: "evt_urgent",
      urgency: "critical",
      summary: "A critical fact arrived.",
    }),
  });
  assert.equal(urgent.decision?.deferred, true);
  assert.equal(await runtime.getPendingEventCount(session.id), 11);
  assert.equal(await hasUrgentPendingEvents(session.id), true);

  await running;
  const drained = await runtime.processPendingEvents(session.id);
  assert.equal(drained.wakeup?.started, true);
  await waitFor(
    () => provider.requests.length === 2,
    "drained urgent wakeup run"
  );
  assert.equal(await runtime.getPendingEventCount(session.id), 0);
  await runtime.closeSession(session.id);
});

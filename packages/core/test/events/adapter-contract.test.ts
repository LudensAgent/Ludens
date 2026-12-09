import assert from "node:assert/strict";
import test from "node:test";

import {
  EventError,
  isEventError,
} from "@ludensagent/core/events/errors.ts";
import { normalizeGameSignal } from "@ludensagent/core/events/normalize.ts";
import type { GameSignal } from "@ludensagent/core/events/types.ts";
import {
  EVENT_LIMITS,
  validateEventDecision,
  validateGameSignal,
  validateMindEvent,
} from "@ludensagent/core/events/validation.ts";

function signal(overrides: Partial<GameSignal> = {}): GameSignal {
  return {
    id: "evt_1",
    sessionId: "ses_1",
    gameId: "game_1",
    source: "adapter_1",
    category: "world",
    type: "entity_spotted",
    urgency: "normal",
    summary: "A wolf is visible to the north.",
    timestamp: 1000,
    payload: { entityId: "wolf_1" },
    ...overrides,
  };
}

function expectInvalidInput(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof EventError);
    assert.equal(error.code, "invalid_input");
    return true;
  });
}

test("event errors are identifiable with a stable code", () => {
  const error = new EventError("cancelled", "cancelled", {
    details: { consumed: false },
  });
  assert.equal(error.name, "EventError");
  assert.equal(error.code, "cancelled");
  assert.deepEqual(error.details, { consumed: false });
  assert.equal(isEventError(error), true);
  assert.equal(isEventError(new Error("other")), false);
});

test("normalization maps signal fields without inventing queue state", () => {
  const event = normalizeGameSignal(
    signal({
      handlingHint: "fast_wakeup",
      evidence: {
        source: "direct_observation",
        confidence: 0.9,
        observedAt: 999,
      },
      contextRequirements: { worldState: ["nearby entities"] },
      coalesceKey: "wolf:north",
    })
  );

  assert.deepEqual(event, {
    id: "evt_1",
    sessionId: "ses_1",
    source: "adapter_1",
    gameId: "game_1",
    category: "world",
    type: "entity_spotted",
    urgency: "normal",
    summary: "A wolf is visible to the north.",
    payload: { entityId: "wolf_1" },
    createdAt: 1000,
    handlingHint: "fast_wakeup",
    evidence: {
      source: "direct_observation",
      confidence: 0.9,
      observedAt: 999,
    },
    contextRequirements: { worldState: ["nearby entities"] },
    coalesceKey: "wolf:north",
  });
  assert.equal("firstSeenAt" in event, false);
});

test("invalid ingress fields are rejected before normalization", async (t) => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const throwingAccessor = {};
  Object.defineProperty(throwingAccessor, "value", {
    enumerable: true,
    get() {
      throw new Error("accessor failed");
    },
  });
  let tooDeep: unknown = 1;
  for (
    let depth = 0;
    depth <= EVENT_LIMITS.maxPayloadDepth;
    depth += 1
  ) {
    tooDeep = [tooDeep];
  }

  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object signal", input: null },
    { name: "empty id", input: signal({ id: "" }) },
    {
      name: "over-long id",
      input: signal({ id: "x".repeat(EVENT_LIMITS.maxIdLength + 1) }),
    },
    { name: "empty sessionId", input: signal({ sessionId: "" }) },
    { name: "empty gameId", input: signal({ gameId: "" }) },
    { name: "empty source", input: signal({ source: "" }) },
    { name: "empty category", input: signal({ category: "" }) },
    { name: "empty type", input: signal({ type: "" }) },
    { name: "empty summary", input: signal({ summary: "" }) },
    {
      name: "over-long summary",
      input: signal({
        summary: "x".repeat(EVENT_LIMITS.maxSummaryLength + 1),
      }),
    },
    { name: "negative timestamp", input: signal({ timestamp: -1 }) },
    { name: "fractional timestamp", input: signal({ timestamp: 1.5 }) },
    {
      name: "unknown urgency",
      input: signal({ urgency: "urgent" as GameSignal["urgency"] }),
    },
    {
      name: "unknown handling hint",
      input: signal({
        handlingHint: "wake_now" as GameSignal["handlingHint"],
      }),
    },
    { name: "non-object evidence", input: signal({ evidence: null as never }) },
    {
      name: "unknown evidence source",
      input: signal({
        evidence: { source: "guess" as never },
      }),
    },
    {
      name: "confidence below zero",
      input: signal({
        evidence: { source: "game_event", confidence: -0.1 },
      }),
    },
    {
      name: "confidence above one",
      input: signal({
        evidence: { source: "game_event", confidence: 1.1 },
      }),
    },
    {
      name: "non-finite confidence",
      input: signal({
        evidence: { source: "game_event", confidence: Number.NaN },
      }),
    },
    {
      name: "negative observedAt",
      input: signal({
        evidence: { source: "game_event", observedAt: -1 },
      }),
    },
    {
      name: "non-finite observedAt",
      input: signal({
        evidence: { source: "game_event", observedAt: Number.POSITIVE_INFINITY },
      }),
    },
    {
      name: "non-object context requirements",
      input: signal({ contextRequirements: null as never }),
    },
    {
      name: "non-array requirement",
      input: signal({
        contextRequirements: { memory: "nearby" as unknown as string[] },
      }),
    },
    {
      name: "empty requirement entry",
      input: signal({ contextRequirements: { memory: [""] } }),
    },
    {
      name: "over-long requirement entry",
      input: signal({
        contextRequirements: {
          memory: ["x".repeat(EVENT_LIMITS.maxRequirementLength + 1)],
        },
      }),
    },
    {
      name: "too many requirement entries",
      input: signal({
        contextRequirements: {
          memory: Array.from(
            { length: EVENT_LIMITS.maxRequirementItems + 1 },
            (_, index) => `key_${index}`
          ),
        },
      }),
    },
    { name: "empty coalesce key", input: signal({ coalesceKey: "" }) },
    {
      name: "over-long coalesce key",
      input: signal({
        coalesceKey: "x".repeat(EVENT_LIMITS.maxCoalesceKeyLength + 1),
      }),
    },
    { name: "missing payload", input: signal({ payload: undefined }) },
    { name: "function payload", input: signal({ payload: () => 1 }) },
    { name: "non-finite payload number", input: signal({ payload: Number.NaN }) },
    { name: "cyclic payload", input: signal({ payload: cycle }) },
    { name: "throwing payload accessor", input: signal({ payload: throwingAccessor }) },
    { name: "over-deep payload", input: signal({ payload: tooDeep }) },
    {
      name: "over-large payload value count",
      input: signal({
        payload: Array.from(
          { length: EVENT_LIMITS.maxPayloadNodes },
          () => 1
        ),
      }),
    },
    {
      name: "over-large serialized payload",
      input: signal({
        payload: "x".repeat(EVENT_LIMITS.maxPayloadBytes),
      }),
    },
  ];

  for (const { name, input } of cases) {
    await t.test(name, () => {
      expectInvalidInput(() => validateGameSignal(input));
    });
  }
});

test("context requirements are deduplicated hints, not facts", () => {
  const valid = validateGameSignal(
    signal({
      contextRequirements: {
        memory: ["wolf", "wolf", "north"],
        transcript: [],
      },
      evidence: { source: "inference", confidence: 0.4 },
    })
  );

  assert.deepEqual(valid.contextRequirements, {
    memory: ["wolf", "north"],
  });
  assert.deepEqual(valid.evidence, {
    source: "inference",
    confidence: 0.4,
  });

  const empty = validateGameSignal(
    signal({ contextRequirements: { memory: [] } })
  );
  assert.equal("contextRequirements" in empty, false);
});

test("normalization preserves source time and does not judge clock skew", () => {
  assert.equal(
    normalizeGameSignal(signal({ timestamp: 9_999_999 })).createdAt,
    9_999_999
  );
});

test("mind events validate queue bookkeeping", async (t) => {
  const event = {
    id: "evt_1",
    sessionId: "ses_1",
    source: "adapter_1",
    gameId: "game_1",
    category: "world",
    type: "entity_spotted",
    urgency: "normal",
    summary: "A wolf is visible.",
    payload: { entityId: "wolf_1" },
    createdAt: 1000,
    firstSeenAt: 1001,
    coalescedEventIds: ["evt_0", "evt_0"],
    coalesceCount: 2,
  };

  const validated = validateMindEvent({
    ...event,
    handlingHint: "passive",
    coalesceKey: "wolf:north",
  });
  assert.deepEqual(validated.coalescedEventIds, ["evt_0"]);
  assert.equal(validated.handlingHint, "passive");
  assert.equal(validated.coalesceKey, "wolf:north");
  assert.equal(
    "coalescedEventIds" in
      validateMindEvent({ ...event, coalescedEventIds: undefined }),
    false
  );
  assert.deepEqual(
    validateGameSignal(signal({ payload: [1, "two", null, true] })).payload,
    [1, "two", null, true]
  );

  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object event", input: null },
    { name: "missing createdAt", input: { ...event, createdAt: undefined } },
    { name: "negative firstSeenAt", input: { ...event, firstSeenAt: -1 } },
    { name: "zero coalesceCount", input: { ...event, coalesceCount: 0 } },
    {
      name: "non-array coalesced ids",
      input: { ...event, coalescedEventIds: "evt_0" },
    },
    {
      name: "too many coalesced ids",
      input: {
        ...event,
        coalescedEventIds: Array.from(
          { length: EVENT_LIMITS.maxCoalescedEventIds + 1 },
          (_, index) => `evt_${index}`
        ),
      },
    },
    { name: "unbounded payload", input: { ...event, payload: undefined } },
  ];

  for (const { name, input } of cases) {
    await t.test(name, () => {
      expectInvalidInput(() => validateMindEvent(input));
    });
  }
});

test("decisions enforce the deferred/wakeup invariant", async (t) => {
  const decision = {
    wakeup: false,
    handling: "passive",
    urgency: "low",
    interruptCurrentRun: false,
    deferred: false,
    eventIds: ["evt_1", "evt_1"],
    reason: "passive event",
  };

  assert.deepEqual(validateEventDecision(decision).eventIds, ["evt_1"]);
  assert.equal(
    validateEventDecision({
      ...decision,
      wakeup: true,
      handling: "fast_wakeup",
      suggestedMode: "fast",
      eventIds: ["evt_1"],
    }).suggestedMode,
    "fast"
  );

  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object decision", input: null },
    { name: "non-boolean wakeup", input: { ...decision, wakeup: "no" } },
    {
      name: "non-boolean deferred",
      input: { ...decision, deferred: "no" },
    },
    {
      name: "non-boolean interrupt",
      input: { ...decision, interruptCurrentRun: "no" },
    },
    {
      name: "deferred with wakeup",
      input: { ...decision, deferred: true, wakeup: true },
    },
    { name: "non-array event ids", input: { ...decision, eventIds: "evt_1" } },
    {
      name: "too many event ids",
      input: {
        ...decision,
        eventIds: Array.from(
          { length: EVENT_LIMITS.maxDecisionEventIds + 1 },
          (_, index) => `evt_${index}`
        ),
      },
    },
    {
      name: "wakeup without event ids",
      input: {
        ...decision,
        wakeup: true,
        handling: "fast_wakeup",
        eventIds: [],
      },
    },
    {
      name: "passive wakeup",
      input: { ...decision, wakeup: true },
    },
    {
      name: "non-passive consume",
      input: { ...decision, handling: "fast_wakeup" },
    },
    {
      name: "interrupt without wakeup",
      input: { ...decision, interruptCurrentRun: true },
    },
    {
      name: "unknown suggested mode",
      input: { ...decision, suggestedMode: "deep" },
    },
    { name: "unknown handling", input: { ...decision, handling: "wake" } },
    { name: "unknown urgency", input: { ...decision, urgency: "urgent" } },
    { name: "empty reason", input: { ...decision, reason: "" } },
  ];

  for (const { name, input } of cases) {
    await t.test(name, () => {
      expectInvalidInput(() => validateEventDecision(input));
    });
  }
});

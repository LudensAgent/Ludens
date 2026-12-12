import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_CONTEXT_QUERY_LENGTH,
  toContextRetrievalPlan,
} from "@ludensagent/core/events/context-requirements.ts";
import { EventError } from "@ludensagent/core/events/errors.ts";
import {
  createDefaultEventPolicy,
  type DefaultEventPolicyOptions,
} from "@ludensagent/core/events/policy.ts";
import type {
  EventDecision,
  MindEvent,
  MindEventContext,
} from "@ludensagent/core/events/types.ts";
import {
  EVENT_LIMITS,
  validateEventDecision,
} from "@ludensagent/core/events/validation.ts";

function event(overrides: Partial<MindEvent> = {}): MindEvent {
  return {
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
    ...overrides,
  };
}

function context(
  overrides: Partial<MindEventContext> = {}
): MindEventContext {
  return {
    sessionId: "ses_1",
    now: 5_000,
    sessionStatus: "active",
    ...overrides,
  };
}

const directEvidence = {
  source: "direct_observation",
} as const;

test("context requirements map to hints, never required sources", () => {
  assert.equal(toContextRetrievalPlan(undefined), undefined);
  assert.equal(toContextRetrievalPlan({}), undefined);
  assert.equal(
    toContextRetrievalPlan({
      worldState: [],
      memory: [],
    }),
    undefined
  );
  assert.equal(
    toContextRetrievalPlan({}, { query: "wolf" }),
    undefined
  );

  const plan = toContextRetrievalPlan(
    {
      worldState: ["nearby"],
      memory: ["wolf"],
      knowledge: ["entity behavior"],
      cognitive: ["focus"],
      capabilities: ["observe"],
      transcript: ["recent"],
    },
    { query: "wolf spotted", limit: 5 }
  );
  assert.deepEqual(plan, {
    sources: [
      "worldState",
      "memory",
      "knowledge",
      "cognitive",
      "capability",
      "transcript",
    ],
    query: "wolf spotted",
    limit: 5,
  });
  assert.equal(plan?.requiredSources, undefined);

  const partial = toContextRetrievalPlan({
    transcript: ["recent"],
  });
  assert.deepEqual(partial, { sources: ["transcript"] });
});

test("context retrieval options are bounded", () => {
  const requirements = { memory: ["wolf"] };
  assert.throws(
    () => toContextRetrievalPlan(requirements, { query: "" }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      toContextRetrievalPlan(requirements, {
        query: "x".repeat(MAX_CONTEXT_QUERY_LENGTH + 1),
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () => toContextRetrievalPlan(requirements, { limit: 0 }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () => toContextRetrievalPlan(requirements, { limit: 1.5 }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
});

test("default policy decisions follow urgency, evidence, and runtime facts", async (t) => {
  const highEvent = event({ urgency: "high" });
  const inFlightExecution = { runningExecutionIds: ["exec_active"] };
  const recentInFlightWakeup = { ...inFlightExecution, lastWakeupAt: 4_500 };
  const cases: Array<{
    name: string;
    events: MindEvent[];
    context?: Partial<MindEventContext>;
    options?: DefaultEventPolicyOptions;
    expected: Partial<EventDecision>;
  }> = [
    {
      name: "empty batch",
      events: [],
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: false,
        eventIds: [],
        suggestedMode: undefined,
        reason: "no events",
      },
    },
    {
      name: "inference-only batch never wakes",
      events: [
        event({
          urgency: "critical",
          evidence: { source: "inference" },
          contextRequirements: { memory: ["inferred"] },
        }),
      ],
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: false,
        reason: "inference-only batch",
      },
    },
    {
      name: "low urgency without evidence stays passive",
      events: [event({ urgency: "low" })],
      expected: { wakeup: false, handling: "passive" },
    },
    {
      name: "normal event without evidence stays passive",
      events: [event({ urgency: "normal" })],
      expected: { wakeup: false, handling: "passive" },
    },
    {
      name: "high urgency wakes fast",
      events: [event({ urgency: "high" })],
      context: {
        activeTurnId: "turn_1",
        currentMode: "fast",
        lastWakeupAt: 4_000,
      },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        suggestedMode: "fast",
      },
    },
    {
      name: "the strongest handling hint wins",
      events: [
        event({
          id: "evt_1",
          urgency: "low",
          handlingHint: "passive",
          contextRequirements: { memory: ["first"] },
        }),
        event({
          id: "evt_2",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          contextRequirements: { memory: ["second"] },
        }),
      ],
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        suggestedMode: "fast",
      },
    },
    {
      name: "a low passive hint cannot suppress a critical factual event",
      events: [
        event({
          id: "evt_low",
          urgency: "low",
          handlingHint: "passive",
        }),
        event({
          id: "evt_critical",
          urgency: "critical",
          evidence: directEvidence,
        }),
      ],
      expected: {
        wakeup: true,
        handling: "deliberate_wakeup",
        urgency: "critical",
        suggestedMode: "deliberate",
      },
    },
    {
      name: "critical with factual evidence wakes deliberately",
      events: [
        event({ urgency: "critical", evidence: directEvidence }),
      ],
      expected: {
        wakeup: true,
        handling: "deliberate_wakeup",
        suggestedMode: "deliberate",
      },
    },
    {
      name: "critical without evidence does not auto-deliberate",
      events: [event({ urgency: "critical" })],
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        suggestedMode: "fast",
      },
    },
    {
      name: "fast hint wakes a low urgency event",
      events: [event({ urgency: "low", handlingHint: "fast_wakeup" })],
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        suggestedMode: "fast",
      },
    },
    {
      name: "deliberate hint wakes a normal event",
      events: [
        event({ urgency: "normal", handlingHint: "deliberate_wakeup" }),
      ],
      expected: {
        wakeup: true,
        handling: "deliberate_wakeup",
        suggestedMode: "deliberate",
      },
    },
    {
      name: "passive hint stays passive",
      events: [
        event({ urgency: "critical", handlingHint: "passive" }),
      ],
      expected: { wakeup: false, handling: "passive" },
    },
    {
      name: "interrupt hint without an active run downgrades",
      events: [
        event({
          urgency: "critical",
          handlingHint: "interrupt",
          contextRequirements: { memory: ["interrupt"] },
        }),
      ],
      expected: {
        wakeup: true,
        handling: "deliberate_wakeup",
        interruptCurrentRun: false,
        suggestedMode: "deliberate",
      },
    },
    {
      name: "interrupt hint requires an active run and threshold",
      events: [
        event({
          urgency: "critical",
          handlingHint: "interrupt",
          contextRequirements: { transcript: ["interrupt context"] },
        }),
      ],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "running",
      },
      expected: {
        wakeup: true,
        handling: "interrupt",
        interruptCurrentRun: true,
        suggestedMode: "deliberate",
      },
    },
    {
      name: "interrupt hint below the default threshold defers",
      events: [
        event({
          urgency: "high",
          handlingHint: "interrupt",
          contextRequirements: { memory: ["interrupt"] },
        }),
      ],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "running",
      },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        interruptCurrentRun: false,
      },
    },
    {
      name: "configured interrupt threshold authorizes high urgency",
      events: [
        event({ urgency: "high", handlingHint: "interrupt" }),
      ],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "running",
      },
      options: { interruptUrgency: "high" },
      expected: {
        wakeup: true,
        handling: "interrupt",
        interruptCurrentRun: true,
      },
    },
    {
      name: "critical urgency alone never interrupts an active run",
      events: [event({ urgency: "critical", evidence: directEvidence })],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "running",
      },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        interruptCurrentRun: false,
      },
    },
    {
      name: "ordinary events defer while a run is active",
      events: [
        event({
          urgency: "high",
          contextRequirements: { memory: ["deferred"] },
        }),
      ],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "waiting_tool",
      },
      expected: { wakeup: false, handling: "passive", deferred: true },
    },
    {
      name: "a completed run does not defer events",
      events: [event({ urgency: "high" })],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "completed",
      },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "an untyped active run is treated as active",
      events: [event({ urgency: "high" })],
      context: { activeRunId: "run_1" },
      expected: { wakeup: false, deferred: true },
    },
    {
      name: "normal wakeups respect the rate limit",
      events: [
        event({
          urgency: "high",
          contextRequirements: { memory: ["limited"] },
        }),
      ],
      context: {
        wakeupCountInWindow: 4,
        maxWakeupsInWindow: 4,
      },
      expected: { wakeup: false, handling: "passive", deferred: true },
    },
    {
      name: "an unset wakeup count is zero in the window",
      events: [event({ urgency: "high" })],
      context: { maxWakeupsInWindow: 4 },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "critical wakeups bypass the ordinary rate limit",
      events: [
        event({ urgency: "critical", evidence: directEvidence }),
      ],
      context: {
        wakeupCountInWindow: 4,
        maxWakeupsInWindow: 4,
      },
      expected: {
        wakeup: true,
        handling: "deliberate_wakeup",
      },
    },
    {
      name: "budget pressure defers ordinary wakeups",
      events: [
        event({
          urgency: "high",
          contextRequirements: { memory: ["budget"] },
        }),
      ],
      context: { budgetPressure: true },
      expected: { wakeup: false, deferred: true },
    },
    {
      name: "budget pressure allows an explicit fast exception",
      events: [event({ urgency: "low", handlingHint: "fast_wakeup" })],
      context: { budgetPressure: true },
      options: { allowFastWakeupUnderBudgetPressure: true },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "budget pressure defers critical events by default",
      events: [
        event({ urgency: "critical", evidence: directEvidence }),
      ],
      context: { budgetPressure: true },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
      },
    },
    {
      name: "budget pressure never turns deliberate into fast",
      events: [
        event({ urgency: "critical", evidence: directEvidence }),
      ],
      context: { budgetPressure: true },
      options: { allowFastWakeupUnderBudgetPressure: true },
      expected: { wakeup: false, deferred: true },
    },
    {
      name: "budget pressure allows a critical fast candidate when enabled",
      events: [event({ urgency: "critical" })],
      context: { budgetPressure: true },
      options: { allowFastWakeupUnderBudgetPressure: true },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "budget pressure defers authorized interrupts",
      events: [
        event({ urgency: "critical", handlingHint: "interrupt" }),
      ],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "running",
        budgetPressure: true,
      },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        interruptCurrentRun: false,
      },
    },
    {
      name: "fast exceptions are off by default under budget pressure",
      events: [event({ urgency: "low", handlingHint: "fast_wakeup" })],
      context: { budgetPressure: true },
      expected: { wakeup: false, deferred: true },
    },
    {
      name: "inactive sessions never wake",
      events: [
        event({
          urgency: "critical",
          evidence: directEvidence,
          contextRequirements: { memory: ["inactive"] },
        }),
      ],
      context: { sessionStatus: "suspended" },
      expected: { wakeup: false, handling: "passive", deferred: true },
    },
    {
      name: "only the bounded participant set drives the decision",
      events: [
        event({ id: "evt_1", urgency: "high" }),
        event({ id: "evt_2", urgency: "high" }),
        event({
          id: "evt_3",
          urgency: "critical",
          evidence: directEvidence,
        }),
      ],
      options: { maxEventsPerDecision: 2 },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        urgency: "high",
        eventIds: ["evt_1", "evt_2"],
      },
    },
    {
      name: "retrieval hints are merged for the decision",
      events: [
        event({
          id: "evt_1",
          contextRequirements: {
            memory: ["wolf"],
            knowledge: ["entity behavior"],
          },
        }),
        event({
          id: "evt_2",
          contextRequirements: {
            memory: ["wolf", "north"],
            transcript: ["recent"],
          },
        }),
      ],
      expected: {
        contextRequirements: {
          memory: ["wolf", "north"],
          knowledge: ["entity behavior"],
          transcript: ["recent"],
        },
      },
    },
    {
      name: "high urgency within the in-flight cooldown defers with its context and event IDs",
      events: [
        event({
          urgency: "high",
          contextRequirements: { worldState: ["nearby"] },
        }),
      ],
      context: recentInFlightWakeup,
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        contextRequirements: { worldState: ["nearby"] },
        eventIds: ["evt_1"],
        reason: "in-flight execution wakeup cooldown active",
      },
    },
    {
      name: "high urgency wakes at the 2,500 ms cooldown boundary",
      events: [highEvent],
      context: { ...inFlightExecution, lastWakeupAt: 2_500 },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "the first high urgency event during execution wakes immediately",
      events: [highEvent],
      context: inFlightExecution,
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "critical urgency bypasses the in-flight cooldown",
      events: [event({ urgency: "critical", evidence: directEvidence })],
      context: recentInFlightWakeup,
      expected: { wakeup: true, handling: "deliberate_wakeup" },
    },
    ...["execution_completed", "execution_failed", "execution_cancelled"].map(
      (type) => ({
        name: `${type} for the running execution wakes with the queued high urgency event`,
        events: [
          highEvent,
          event({
            id: "evt_terminal",
            source: "execution",
            category: "execution",
            type,
            handlingHint: "fast_wakeup",
            payload: { executionId: "exec_active" },
          }),
        ],
        context: recentInFlightWakeup,
        expected: {
          wakeup: true,
          deferred: false,
          eventIds: ["evt_1", "evt_terminal"],
        },
      })
    ),
    {
      name: "a recent wakeup leaves high urgency eligible without running executions",
      events: [highEvent],
      context: { runningExecutionIds: [], lastWakeupAt: 4_500 },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "zero disables the in-flight cooldown",
      events: [highEvent],
      context: recentInFlightWakeup,
      options: { inFlightWakeupCooldownMs: 0 },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "a configured cooldown can expire before the default boundary",
      events: [highEvent],
      context: recentInFlightWakeup,
      options: { inFlightWakeupCooldownMs: 400 },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "a last wakeup ahead of the current clock leaves high urgency eligible",
      events: [highEvent],
      context: { ...inFlightExecution, lastWakeupAt: 5_500 },
      expected: { wakeup: true, handling: "fast_wakeup" },
    },
    {
      name: "superseded execution_completed defers when another execution is running",
      events: [
        event({
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_old" },
        }),
      ],
      context: { runningExecutionIds: ["exec_active"] },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        reason: "deferred while another game execution is running",
      },
    },
    {
      name: "superseded execution_failed and execution_cancelled defer when another execution is running",
      events: [
        event({
          id: "evt_fail",
          source: "execution",
          category: "execution",
          type: "execution_failed",
          urgency: "high",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_old_1" },
        }),
        event({
          id: "evt_cancel",
          source: "execution",
          category: "execution",
          type: "execution_cancelled",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: {},
        }),
      ],
      context: { runningExecutionIds: ["exec_active"] },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        reason: "deferred while another game execution is running",
      },
    },
    {
      name: "active execution terminal notice wakes even when queued behind an earlier execution notice",
      events: [
        event({
          id: "evt_old",
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_old" },
        }),
        event({
          id: "evt_active",
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_active" },
        }),
      ],
      context: { runningExecutionIds: ["exec_active"] },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        deferred: false,
      },
    },
    {
      name: "superseded execution notice defers while a Run is active",
      events: [
        event({
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_old" },
        }),
      ],
      context: {
        activeRunId: "run_1",
        activeRunStatus: "running",
        runningExecutionIds: ["exec_active"],
      },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
      },
    },
    {
      name: "skill_author completion defers in queue while game execution is running so it is not dropped",
      events: [
        event({
          id: "evt_author_ok",
          source: "ludens.learning",
          category: "learning",
          type: "ludens.skill_author.completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
        }),
        event({
          id: "evt_author_err",
          source: "ludens.learning",
          category: "learning",
          type: "ludens.skill_author.failed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
        }),
      ],
      context: { runningExecutionIds: ["exec_active"] },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        reason: "deferred while another game execution is running",
      },
    },
    {
      name: "skill_author completion wakes fast when no game execution is running",
      events: [
        event({
          source: "ludens.learning",
          category: "learning",
          type: "ludens.skill_author.completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
        }),
      ],
      context: { runningExecutionIds: [] },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        deferred: false,
      },
    },
    {
      name: "reflex_design terminal results defer in queue while game execution is running so they are not wasted mid-execution",
      events: [
        event({
          id: "evt_reflex_design_ok",
          source: "composition:reflex_design",
          category: "cognition",
          type: "ludens.reflex_design.completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
        }),
        event({
          id: "evt_reflex_design_cf",
          source: "composition:reflex_design",
          category: "cognition",
          type: "ludens.reflex_design.cannot_fulfill",
          urgency: "normal",
          handlingHint: "fast_wakeup",
        }),
        event({
          id: "evt_reflex_design_err",
          source: "composition:reflex_design",
          category: "cognition",
          type: "ludens.reflex_design.failed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
        }),
      ],
      context: { runningExecutionIds: ["exec_active"] },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        reason: "deferred while another game execution is running",
      },
    },
    {
      name: "reflex_design failure wakes fast when no game execution is running",
      events: [
        event({
          source: "composition:reflex_design",
          category: "cognition",
          type: "ludens.reflex_design.failed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
        }),
      ],
      context: { runningExecutionIds: [] },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        deferred: false,
      },
    },
    {
      name: "urgent world event in batch with superseded execution notice still wakes",
      events: [
        event({
          id: "evt_superseded",
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_old" },
        }),
        event({
          id: "evt_world",
          urgency: "high",
        }),
      ],
      context: { runningExecutionIds: ["exec_active"] },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        deferred: false,
      },
    },
    {
      name: "a pending scheduled turn defers a normal execution completion without dropping it",
      events: [
        event({
          id: "evt_exec_done",
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_1" },
        }),
      ],
      context: { deferNonUrgentWakeup: true },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        reason: "deferred for pending scheduled turn",
      },
    },
    {
      name: "a pending scheduled turn defers a low urgency wakeup",
      events: [event({ urgency: "low", handlingHint: "fast_wakeup" })],
      context: { deferNonUrgentWakeup: true },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: true,
        reason: "deferred for pending scheduled turn",
      },
    },
    {
      name: "a pending scheduled turn never defers a high urgency event",
      events: [event({ urgency: "high" })],
      context: { deferNonUrgentWakeup: true },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        deferred: false,
      },
    },
    {
      name: "a pending scheduled turn never defers a critical urgency event",
      events: [event({ urgency: "critical", evidence: directEvidence })],
      context: { deferNonUrgentWakeup: true },
      expected: {
        wakeup: true,
        handling: "deliberate_wakeup",
        deferred: false,
      },
    },
    {
      name: "a pending scheduled turn does not defer a batch containing a high urgency event",
      events: [
        event({
          id: "evt_normal",
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "normal",
          handlingHint: "fast_wakeup",
          payload: { executionId: "exec_1" },
        }),
        event({ id: "evt_high", urgency: "high" }),
      ],
      context: { deferNonUrgentWakeup: true },
      expected: {
        wakeup: true,
        handling: "fast_wakeup",
        deferred: false,
      },
    },
    {
      name: "a pending scheduled turn leaves passive events passive",
      events: [event({ urgency: "normal", handlingHint: "passive" })],
      context: { deferNonUrgentWakeup: true },
      expected: {
        wakeup: false,
        handling: "passive",
        deferred: false,
        reason: "passive event",
      },
    },
  ];

  for (const { name, events, context: contextOverrides, options, expected } of cases) {
    await t.test(name, async () => {
      const policy = createDefaultEventPolicy(options);
      const decision = await policy.evaluate(
        events,
        context(contextOverrides)
      );
      validateEventDecision(decision);
      assert.notEqual(decision.reason.length, 0);
      for (const [key, value] of Object.entries(expected)) {
        assert.deepEqual(
          (decision as unknown as Record<string, unknown>)[key],
          value,
          `${name}: ${key}`
        );
      }
      assert.equal(
        decision.deferred && decision.wakeup,
        false,
        `${name}: deferred must not wake`
      );
    });
  }
});

test("policy decisions are deterministic", async () => {
  const policy = createDefaultEventPolicy();
  const events = [
    event({ id: "evt_1", urgency: "high" }),
    event({
      id: "evt_2",
      urgency: "critical",
      evidence: directEvidence,
      contextRequirements: { memory: ["wolf"] },
    }),
  ];
  const first = await policy.evaluate(events, context());
  const second = await policy.evaluate(events, context());
  assert.deepEqual(first, second);
});

test("policy evaluation is pure and selects no goals or actions", async () => {
  const policy = createDefaultEventPolicy({
    allowFastWakeupUnderBudgetPressure: true,
  });
  const events = [
    event({
      urgency: "critical",
      evidence: directEvidence,
      contextRequirements: { memory: ["wolf"] },
    }),
  ];
  const facts = context({
    wakeupCountInWindow: 0,
    maxWakeupsInWindow: 4,
  });
  const eventsBefore = structuredClone(events);
  const factsBefore = structuredClone(facts);

  const decision = await policy.evaluate(events, facts);

  assert.deepEqual(events, eventsBefore);
  assert.deepEqual(facts, factsBefore);
  assert.equal("goal" in decision, false);
  assert.equal("action" in decision, false);
  assert.equal("method" in decision, false);
});

test("policy options and inputs are validated", async (t) => {
  assert.throws(
    () => createDefaultEventPolicy({ maxEventsPerDecision: 0 }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createDefaultEventPolicy({
        maxEventsPerDecision:
          EVENT_LIMITS.maxDecisionEventIds + 1,
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createDefaultEventPolicy({
        interruptUrgency: "urgent" as never,
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createDefaultEventPolicy({
        allowFastWakeupUnderBudgetPressure: "yes" as never,
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );

  const invalidCooldowns = [
    { name: "negative", value: -1 },
    { name: "fractional", value: 1.5 },
    { name: "NaN", value: NaN },
    { name: "infinite", value: Infinity },
  ];
  for (const { name, value } of invalidCooldowns) {
    await t.test(`${name} in-flight cooldown is rejected`, () => {
      assert.throws(
        () => createDefaultEventPolicy({ inFlightWakeupCooldownMs: value }),
        (error: unknown) =>
          error instanceof EventError && error.code === "invalid_input"
      );
    });
  }

  const policy = createDefaultEventPolicy();
  const invalidEvents: Array<{ name: string; events: unknown }> = [
    { name: "events is not an array", events: "evt_1" },
    { name: "invalid event", events: [{ ...event(), summary: "" }] },
  ];
  for (const { name, events } of invalidEvents) {
    await t.test(name, async () => {
      await assert.rejects(
        policy.evaluate(events as MindEvent[], context()),
        (error: unknown) =>
          error instanceof EventError &&
          error.code === "invalid_input"
      );
    });
  }

  const invalidContexts: Array<{
    name: string;
    context: unknown;
  }> = [
    { name: "non-object context", context: null },
    { name: "missing context fields", context: {} },
    {
      name: "unknown session status",
      context: { ...context(), sessionStatus: "open" },
    },
    { name: "negative now", context: { ...context(), now: -1 } },
    {
      name: "non-boolean budget pressure",
      context: { ...context(), budgetPressure: "yes" },
    },
    {
      name: "non-boolean deferred wakeup flag",
      context: { ...context(), deferNonUrgentWakeup: "yes" },
    },
    {
      name: "unknown current mode",
      context: { ...context(), currentMode: "deep" },
    },
    {
      name: "unknown run status",
      context: {
        ...context(),
        activeRunId: "run_1",
        activeRunStatus: "done",
      },
    },
    {
      name: "negative wakeup count",
      context: { ...context(), wakeupCountInWindow: -1 },
    },
    {
      name: "negative wakeup window",
      context: { ...context(), maxWakeupsInWindow: -1 },
    },
    {
      name: "non-array runningExecutionIds",
      context: { ...context(), runningExecutionIds: "exec_1" },
    },
    {
      name: "empty string in runningExecutionIds",
      context: { ...context(), runningExecutionIds: [""] },
    },
  ];
  for (const { name, context: invalid } of invalidContexts) {
    await t.test(name, async () => {
      await assert.rejects(
        policy.evaluate([event()], invalid as never),
        (error: unknown) =>
          error instanceof EventError &&
          error.code === "invalid_input"
      );
    });
  }

  await t.test("cross-session events are rejected", async () => {
    await assert.rejects(
      policy.evaluate(
        [event({ sessionId: "ses_2" })],
        context()
      ),
      (error: unknown) =>
        error instanceof EventError &&
        error.code === "invalid_input"
    );
  });
});

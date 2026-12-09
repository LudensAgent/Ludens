import assert from "node:assert/strict";
import test from "node:test";

import { ReasoningError } from "@ludensagent/core/reasoning/errors.ts";
import {
  createDefaultModePolicy,
  DEFAULT_MODE_POLICY_OPTIONS,
} from "@ludensagent/core/reasoning/policy.ts";
import type { DefaultModePolicyOptions } from "@ludensagent/core/reasoning/policy.ts";
import type {
  ModeDecisionSource,
  ModeEvaluationInput,
} from "@ludensagent/core/reasoning/types.ts";
import type { ReasoningMode } from "@ludensagent/core/session/types.ts";

interface DecisionCase {
  name: string;
  input: ModeEvaluationInput;
  expectedMode: ReasoningMode;
  expectedSource: ModeDecisionSource;
  expectedReason?: string;
  options?: DefaultModePolicyOptions;
}

const cases: DecisionCase[] = [
  {
    name: "progressing fast stays fast",
    input: {
      currentMode: "fast",
      progressStatus: "progressing",
      trigger: { type: "user_input", content: "go" },
    },
    expectedMode: "fast",
    expectedSource: "policy",
  },
  {
    name: "unknown progress stays fast",
    input: { currentMode: "fast", progressStatus: "unknown" },
    expectedMode: "fast",
    expectedSource: "policy",
  },
  {
    name: "stalled progress suggests deliberate",
    input: { currentMode: "fast", progressStatus: "stalled" },
    expectedMode: "deliberate",
    expectedSource: "policy",
  },
  {
    name: "stalled progress under budget pressure stays fast",
    input: {
      currentMode: "fast",
      progressStatus: "stalled",
      budgetPressure: true,
    },
    expectedMode: "fast",
    expectedSource: "policy",
    expectedReason: "budget pressure blocks an upgrade to deliberate mode",
  },
  {
    name: "single failure stays fast",
    input: { currentMode: "fast", recentFailures: 1 },
    expectedMode: "fast",
    expectedSource: "policy",
  },
  {
    name: "deliberate progressing stays deliberate",
    input: { currentMode: "deliberate", progressStatus: "progressing" },
    expectedMode: "deliberate",
    expectedSource: "policy",
  },
  {
    name: "failures at threshold suggest deliberate",
    input: { currentMode: "fast", recentFailures: 3 },
    expectedMode: "deliberate",
    expectedSource: "policy",
  },
  {
    name: "failures at threshold under budget pressure stay fast",
    input: { currentMode: "fast", recentFailures: 3, budgetPressure: true },
    expectedMode: "fast",
    expectedSource: "policy",
  },
  {
    name: "completed decision phase suggests fast",
    input: { currentMode: "deliberate", progressStatus: "completed" },
    expectedMode: "fast",
    expectedSource: "policy",
  },
  {
    name: "failed progress stays deliberate",
    input: { currentMode: "deliberate", progressStatus: "failed" },
    expectedMode: "deliberate",
    expectedSource: "policy",
  },
  {
    name: "agent deliberate request is honored",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "agent",
      suggestionReason: "the task needs more planning",
    },
    expectedMode: "deliberate",
    expectedSource: "agent_request",
    expectedReason: "the task needs more planning",
  },
  {
    name: "agent deliberate request under budget pressure stays fast",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "agent",
      budgetPressure: true,
    },
    expectedMode: "fast",
    expectedSource: "agent_request",
  },
  {
    name: "agent fast request is honored",
    input: {
      currentMode: "deliberate",
      suggestedMode: "fast",
      suggestionSource: "agent",
    },
    expectedMode: "fast",
    expectedSource: "agent_request",
  },
  {
    name: "agent request is ignored when policy disables it",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "agent",
    },
    expectedMode: "fast",
    expectedSource: "policy",
    options: { honorAgentRequest: false },
  },
  {
    name: "manual request is applied",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "manual",
    },
    expectedMode: "deliberate",
    expectedSource: "manual",
  },
  {
    name: "runtime request is applied",
    input: {
      currentMode: "deliberate",
      suggestedMode: "fast",
      suggestionSource: "runtime",
    },
    expectedMode: "fast",
    expectedSource: "runtime",
  },
  {
    name: "event deliberate suggestion needs stalled evidence",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "event",
      progressStatus: "progressing",
    },
    expectedMode: "fast",
    expectedSource: "event_suggestion",
  },
  {
    name: "event deliberate suggestion follows stalled progress",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "event",
      progressStatus: "stalled",
    },
    expectedMode: "deliberate",
    expectedSource: "event_suggestion",
  },
  {
    name: "event deliberate suggestion follows repeated failures",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "event",
      recentFailures: 3,
    },
    expectedMode: "deliberate",
    expectedSource: "event_suggestion",
  },
  {
    name: "event deliberate suggestion respects budget pressure",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "event",
      progressStatus: "stalled",
      budgetPressure: true,
    },
    expectedMode: "fast",
    expectedSource: "event_suggestion",
    expectedReason: "budget pressure blocks an upgrade to deliberate mode",
  },
  {
    name: "event fast suggestion follows completed progress",
    input: {
      currentMode: "deliberate",
      suggestedMode: "fast",
      suggestionSource: "event",
      progressStatus: "completed",
    },
    expectedMode: "fast",
    expectedSource: "event_suggestion",
  },
  {
    name: "event fast suggestion needs completed progress",
    input: {
      currentMode: "deliberate",
      suggestedMode: "fast",
      suggestionSource: "event",
      progressStatus: "progressing",
    },
    expectedMode: "deliberate",
    expectedSource: "event_suggestion",
  },
  {
    name: "event suggestion is ignored when policy disables it",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "event",
      progressStatus: "stalled",
    },
    expectedMode: "fast",
    expectedSource: "event_suggestion",
    options: { honorEventSuggestion: false },
  },
  {
    name: "unattributed suggestion uses general evidence",
    input: {
      currentMode: "fast",
      suggestedMode: "deliberate",
      progressStatus: "stalled",
    },
    expectedMode: "deliberate",
    expectedSource: "policy",
  },
  {
    name: "unattributed suggestion without evidence stays fast",
    input: { currentMode: "fast", suggestedMode: "deliberate" },
    expectedMode: "fast",
    expectedSource: "policy",
  },
  {
    name: "agent same-mode request keeps the mode",
    input: {
      currentMode: "deliberate",
      suggestedMode: "deliberate",
      suggestionSource: "agent",
    },
    expectedMode: "deliberate",
    expectedSource: "agent_request",
  },
  {
    name: "suggestion equal to the current mode keeps the mode",
    input: {
      currentMode: "fast",
      suggestedMode: "fast",
      suggestionSource: "event",
    },
    expectedMode: "fast",
    expectedSource: "event_suggestion",
  },
  {
    name: "event suggestion may not upgrade a deliberate mode",
    input: {
      currentMode: "deliberate",
      suggestedMode: "deliberate",
      suggestionSource: "event",
      progressStatus: "stalled",
    },
    expectedMode: "deliberate",
    expectedSource: "event_suggestion",
  },
];

test("default policy decisions follow the documented rules", () => {
  for (const testCase of cases) {
    const result = createDefaultModePolicy(testCase.options).evaluate(
      testCase.input
    );

    assert.equal(result.mode, testCase.expectedMode, testCase.name);
    assert.equal(result.previousMode, testCase.input.currentMode, testCase.name);
    assert.equal(
      result.changed,
      testCase.expectedMode !== testCase.input.currentMode,
      testCase.name
    );
    assert.equal(result.source, testCase.expectedSource, testCase.name);
    assert.ok(result.reason.length > 0, testCase.name);
    if (testCase.expectedReason !== undefined) {
      assert.equal(result.reason, testCase.expectedReason, testCase.name);
    }
  }

  assert.deepEqual(DEFAULT_MODE_POLICY_OPTIONS, {
    failureThreshold: 3,
    honorAgentRequest: true,
    honorEventSuggestion: true,
    deescalateOnCompletion: true,
  });
});

test("policy options change thresholds and de-escalation", () => {
  const early = createDefaultModePolicy({ failureThreshold: 1 });
  assert.equal(
    early.evaluate({ currentMode: "fast", recentFailures: 1 }).mode,
    "deliberate"
  );

  const noDeescalation = createDefaultModePolicy({
    deescalateOnCompletion: false,
  });
  const completed = noDeescalation.evaluate({
    currentMode: "deliberate",
    progressStatus: "completed",
  });
  assert.equal(completed.mode, "deliberate");
  assert.equal(completed.changed, false);
  assert.equal(completed.reason, "de-escalation on completion is disabled");

  const noEvent = createDefaultModePolicy({ honorEventSuggestion: false });
  assert.equal(
    noEvent.evaluate({
      currentMode: "fast",
      suggestedMode: "deliberate",
      suggestionSource: "event",
      progressStatus: "stalled",
    }).mode,
    "fast"
  );
  const unattributed = noEvent.evaluate({
    currentMode: "fast",
    suggestedMode: "deliberate",
    progressStatus: "stalled",
  });
  assert.equal(unattributed.mode, "fast");
  assert.equal(
    unattributed.reason,
    "unattributed mode suggestions are not honored by policy"
  );

  const eventDowngrade = noDeescalation.evaluate({
    currentMode: "deliberate",
    suggestedMode: "fast",
    suggestionSource: "event",
    progressStatus: "completed",
  });
  assert.equal(eventDowngrade.mode, "deliberate");
  assert.equal(eventDowngrade.source, "event_suggestion");
  assert.equal(eventDowngrade.reason, "de-escalation on completion is disabled");
});

test("policy is a pure function over its input", () => {
  const input: ModeEvaluationInput = {
    currentMode: "fast",
    progressStatus: "stalled",
    recentFailures: 4,
    suggestedMode: "deliberate",
    suggestionSource: "event",
    suggestionReason: "stalled",
    budgetPressure: false,
  };
  const before = JSON.parse(JSON.stringify(input));
  const first = createDefaultModePolicy().evaluate(input);
  const second = createDefaultModePolicy().evaluate(input);

  assert.deepEqual(input, before);
  assert.deepEqual(first, second);
});

test("policy rejects malformed inputs", () => {
  const policy = createDefaultModePolicy();
  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object input", input: null },
    { name: "invalid current mode", input: { currentMode: "turbo" } },
    {
      name: "invalid progress status",
      input: { currentMode: "fast", progressStatus: "done" },
    },
    {
      name: "negative failures",
      input: { currentMode: "fast", recentFailures: -1 },
    },
    {
      name: "fractional failures",
      input: { currentMode: "fast", recentFailures: 1.5 },
    },
    {
      name: "invalid suggested mode",
      input: { currentMode: "fast", suggestedMode: "turbo" },
    },
    {
      name: "invalid suggestion source",
      input: { currentMode: "fast", suggestionSource: "sensor" },
    },
    {
      name: "empty suggestion reason",
      input: { currentMode: "fast", suggestionReason: "" },
    },
    {
      name: "non-boolean budget pressure",
      input: { currentMode: "fast", budgetPressure: "yes" },
    },
    {
      name: "non-object trigger",
      input: { currentMode: "fast", trigger: "user_input" },
    },
    {
      name: "trigger without type",
      input: { currentMode: "fast", trigger: {} },
    },
  ];

  for (const testCase of cases) {
    assert.throws(
      () => policy.evaluate(testCase.input as ModeEvaluationInput),
      (error: unknown) =>
        error instanceof ReasoningError && error.code === "invalid_input",
      testCase.name
    );
  }

  assert.throws(
    () => createDefaultModePolicy(null as never),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createDefaultModePolicy({
        failureThreshold: null as unknown as number,
      }),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createDefaultModePolicy({
        honorAgentRequest: null as unknown as boolean,
      }),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
  assert.throws(
    () => createDefaultModePolicy({ failureThreshold: 0 }),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createDefaultModePolicy({
        honorAgentRequest: "yes" as unknown as boolean,
      }),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
});

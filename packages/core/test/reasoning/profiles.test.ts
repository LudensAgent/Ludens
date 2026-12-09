import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_DELIBERATE_CONTEXT_PROFILE,
  DEFAULT_FAST_CONTEXT_PROFILE,
} from "@ludensagent/core/context/types.ts";
import {
  isReasoningError,
  ReasoningError,
} from "@ludensagent/core/reasoning/errors.ts";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
  MAX_THINKING_GUIDANCE_CHARS,
  toAgentRunBudget,
  validateReasoningProfile,
  validateReasoningProfiles,
} from "@ludensagent/core/reasoning/profiles.ts";
import type {
  BuildReasoningProfilesInput,
  ReasoningProfileTemplate,
} from "@ludensagent/core/reasoning/types.ts";

const fastTemplate: ReasoningProfileTemplate = {
  reasoning: { enabled: false },
  maxModelCalls: 2,
  maxToolCalls: 8,
  maxDurationMs: 30_000,
  maxOutputTokens: 2_000,
  context: { ...DEFAULT_FAST_CONTEXT_PROFILE, mode: "fast" },
  retrievalPlan: { sources: ["memory"], limit: 2 },
};

const deliberateTemplate: ReasoningProfileTemplate = {
  reasoning: { enabled: true },
  maxModelCalls: 6,
  maxToolCalls: 24,
  maxDurationMs: 120_000,
  maxOutputTokens: 8_000,
  context: { ...DEFAULT_DELIBERATE_CONTEXT_PROFILE, mode: "deliberate" },
  retrievalPlan: {
    sources: ["memory", "knowledge", "transcript"],
    limit: 8,
  },
};

const validInput: BuildReasoningProfilesInput = {
  provider: "deepseek",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: fastTemplate,
  deliberate: deliberateTemplate,
};

test("builds immutable fast and deliberate profiles from the documented defaults", () => {
  const profiles = buildReasoningProfiles({
    provider: "deepseek",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
  });

  assert.equal(profiles.fast.mode, "fast");
  assert.equal(profiles.fast.context.mode, "fast");
  assert.equal(profiles.fast.provider, "deepseek");
  assert.equal(profiles.fast.model, "fast-model");
  assert.deepEqual(profiles.fast.reasoning, { enabled: false });
  assert.equal(profiles.fast.maxModelCalls, 2);
  assert.equal(profiles.fast.maxToolCalls, 8);
  assert.equal(profiles.fast.maxDurationMs, 30_000);
  assert.equal(profiles.fast.maxOutputTokens, 2_000);
  assert.equal(
    profiles.fast.maxOutputTokens,
    profiles.fast.context.budget.maxOutputTokens
  );
  assert.deepEqual(profiles.fast.retrievalPlan, {
    sources: ["memory"],
    limit: 2,
  });

  assert.equal(profiles.deliberate.mode, "deliberate");
  assert.equal(profiles.deliberate.context.mode, "deliberate");
  assert.equal(profiles.deliberate.model, "deliberate-model");
  assert.deepEqual(profiles.deliberate.reasoning, { enabled: true });
  assert.equal(profiles.deliberate.maxModelCalls, 6);
  assert.equal(profiles.deliberate.maxToolCalls, 24);
  assert.equal(profiles.deliberate.maxDurationMs, 120_000);
  assert.equal(profiles.deliberate.maxOutputTokens, 8_000);
  assert.equal(
    profiles.deliberate.maxOutputTokens,
    profiles.deliberate.context.budget.maxOutputTokens
  );
  assert.deepEqual(profiles.deliberate.retrievalPlan, {
    sources: ["memory", "cognitive"],
    limit: 4,
  });

  assert.ok(Object.isFrozen(profiles));
  assert.ok(Object.isFrozen(profiles.fast));
  assert.ok(Object.isFrozen(profiles.fast.context));
  assert.ok(Object.isFrozen(profiles.fast.context.budget));
  assert.ok(Object.isFrozen(profiles.fast.retrievalPlan?.sources));
  assert.notEqual(profiles.fast.context, DEFAULT_FAST_CONTEXT_PROFILE);

  assert.deepEqual(toAgentRunBudget(profiles.fast), {
    maxModelCalls: 2,
    maxToolCalls: 8,
    maxDurationMs: 30_000,
    maxOutputTokens: 2_000,
  });
  assert.deepEqual(
    toAgentRunBudget(profiles.fast, {
      maxModelCalls: 1,
      maxToolCalls: 0,
      maxDurationMs: 1_000,
      maxOutputTokens: 500,
    }),
    {
      maxModelCalls: 1,
      maxToolCalls: 0,
      maxDurationMs: 1_000,
      maxOutputTokens: 500,
    }
  );
  assert.deepEqual(
    toAgentRunBudget(profiles.deliberate, {
      maxModelCalls: 99,
      maxToolCalls: 99,
      maxDurationMs: 999_999,
      maxOutputTokens: 99_999,
    }),
    {
      maxModelCalls: 6,
      maxToolCalls: 24,
      maxDurationMs: 120_000,
      maxOutputTokens: 8_000,
    }
  );
});

test("toAgentRunBudget rejects malformed caller caps", () => {
  const profiles = buildReasoningProfiles(validInput);
  const cases: Array<{ name: string; caps: unknown }> = [
    { name: "non-object caps", caps: null },
    { name: "zero model calls", caps: { maxModelCalls: 0 } },
    { name: "negative tool calls", caps: { maxToolCalls: -1 } },
    { name: "zero duration", caps: { maxDurationMs: 0 } },
    { name: "zero output tokens", caps: { maxOutputTokens: 0 } },
  ];
  for (const testCase of cases) {
    assert.throws(
      () => toAgentRunBudget(profiles.fast, testCase.caps as never),
      (error: unknown) =>
        error instanceof ReasoningError && error.code === "invalid_input",
      testCase.name
    );
  }
});

test("uses caller templates without mutating them", () => {
  const fast: ReasoningProfileTemplate = {
    maxModelCalls: 3,
    maxToolCalls: 9,
    maxDurationMs: 45_000,
    maxOutputTokens: 1_500,
    context: {
      ...DEFAULT_FAST_CONTEXT_PROFILE,
      budget: { maxInputTokens: 12_000, maxOutputTokens: 1_500 },
      maxHistoryMessages: 12,
    },
    retrievalPlan: {
      sources: ["memory", "knowledge"],
      requiredSources: ["knowledge"],
      query: "current task",
      limit: 3,
    },
  };
  const before = JSON.parse(JSON.stringify(fast));

  const profiles = buildReasoningProfiles({
    ...validInput,
    fast,
  });

  assert.equal(profiles.fast.maxModelCalls, 3);
  assert.equal(profiles.fast.context.maxHistoryMessages, 12);
  assert.deepEqual(profiles.fast.retrievalPlan, {
    sources: ["memory", "knowledge"],
    requiredSources: ["knowledge"],
    query: "current task",
    limit: 3,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(fast)), before);

  const validated = validateReasoningProfile(profiles.fast, "fast");
  assert.equal(validated.mode, "fast");
  assert.equal(validated.model, "fast-model");
  assert.equal(validated.maxModelCalls, 3);
  assert.ok(Object.isFrozen(validated));
  assert.ok(Object.isFrozen(validated.context.budget));

  const validatedPair = validateReasoningProfiles(profiles);
  assert.equal(validatedPair.fast.mode, "fast");
  assert.equal(validatedPair.deliberate.mode, "deliberate");
  assert.ok(Object.isFrozen(validatedPair.fast));
  assert.ok(Object.isFrozen(validatedPair.fast.context.budget));
  assert.throws(
    () => validateReasoningProfile(profiles.fast, "deliberate"),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
  assert.throws(
    () => validateReasoningProfiles({ fast: profiles.fast }),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
  assert.throws(
    () => validateReasoningProfiles(null),
    (error: unknown) =>
      error instanceof ReasoningError && error.code === "invalid_input"
  );
});

test("accepts reasoning effort and plans without optional fields", () => {
  const profiles = buildReasoningProfiles({
    ...validInput,
    fast: {
      ...fastTemplate,
      reasoning: { enabled: true, effort: "high" },
      context: { ...fastTemplate.context, maxToolDefinitions: 5 },
      retrievalPlan: { sources: ["memory"] },
    },
    deliberate: {
      ...deliberateTemplate,
      retrievalPlan: undefined,
    },
  });

  assert.deepEqual(profiles.fast.reasoning, {
    enabled: true,
    effort: "high",
  });
  assert.equal(profiles.fast.context.maxToolDefinitions, 5);
  assert.deepEqual(profiles.fast.retrievalPlan, { sources: ["memory"] });
  assert.equal(profiles.deliberate.retrievalPlan, undefined);
});

test("rejects profiles that violate the documented invariants", () => {
  const cases: Array<{ name: string; input: unknown }> = [
    {
      name: "empty provider",
      input: { ...validInput, provider: "" },
    },
    {
      name: "missing deliberate model",
      input: { ...validInput, models: { fast: "fast-model", deliberate: "" } },
    },
    {
      name: "missing models object",
      input: { ...validInput, models: null },
    },
    {
      name: "missing fast model",
      input: { ...validInput, models: { deliberate: "model" } },
    },
    {
      name: "non-object fast template",
      input: { ...validInput, fast: 42 },
    },
    {
      name: "null fast template",
      input: { ...validInput, fast: null },
    },
    {
      name: "null deliberate template",
      input: { ...validInput, deliberate: null },
    },
    {
      name: "non-object reasoning request",
      input: {
        ...validInput,
        fast: { ...fastTemplate, reasoning: null },
      },
    },
    {
      name: "non-object context profile",
      input: {
        ...validInput,
        fast: { ...fastTemplate, context: null },
      },
    },
    {
      name: "non-object retrieval plan",
      input: {
        ...validInput,
        fast: { ...fastTemplate, retrievalPlan: null },
      },
    },
    {
      name: "non-array retrieval sources",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: { sources: "memory" },
        },
      },
    },
    {
      name: "non-string retrieval source",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: { sources: [1] },
        },
      },
    },
    {
      name: "non-array required sources",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: {
            sources: ["memory"],
            requiredSources: "memory",
          },
        },
      },
    },
    {
      name: "non-string required source",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: {
            sources: ["memory"],
            requiredSources: [1],
          },
        },
      },
    },
    {
      name: "zero input token budget",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: {
            ...fastTemplate.context,
            budget: { maxInputTokens: 0, maxOutputTokens: 2_000 },
          },
        },
      },
    },
    {
      name: "zero context output token budget",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: {
            ...fastTemplate.context,
            budget: { maxInputTokens: 16_000, maxOutputTokens: 0 },
          },
        },
      },
    },
    {
      name: "non-object input",
      input: null,
    },
    {
      name: "fast template uses deliberate context",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, mode: "deliberate" },
        },
      },
    },
    {
      name: "output budget disagrees with context",
      input: {
        ...validInput,
        fast: { ...fastTemplate, maxOutputTokens: 1_000 },
      },
    },
    {
      name: "zero model call budget",
      input: {
        ...validInput,
        fast: { ...fastTemplate, maxModelCalls: 0 },
      },
    },
    {
      name: "zero tool call budget",
      input: {
        ...validInput,
        fast: { ...fastTemplate, maxToolCalls: 0 },
      },
    },
    {
      name: "negative history limit",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, maxHistoryMessages: -1 },
        },
      },
    },
    {
      name: "retain watermark above high watermark",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: {
            ...fastTemplate.context,
            historyRetainMessages:
              fastTemplate.context.maxHistoryMessages + 1,
          },
        },
      },
    },
    {
      name: "zero tail budget ratio",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, tailBudgetRatio: 0 },
        },
      },
    },
    {
      name: "negative dynamic entry limit",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, maxDynamicEntries: -1 },
        },
      },
    },
    {
      name: "invalid context mode",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, mode: "turbo" },
        },
      },
    },
    {
      name: "invalid retrieval depth",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, retrieval: "all" },
        },
      },
    },
    {
      name: "zero tool definition cap",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, maxToolDefinitions: 0 },
        },
      },
    },
    {
      name: "duplicate retrieval source",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: { sources: ["memory", "memory"] },
        },
      },
    },
    {
      name: "required source outside sources",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: {
            sources: ["memory"],
            requiredSources: ["knowledge"],
          },
        },
      },
    },
    {
      name: "duplicate required source",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: {
            sources: ["memory"],
            requiredSources: ["memory", "memory"],
          },
        },
      },
    },
    {
      name: "unknown retrieval source",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: { sources: ["filesystem"] },
        },
      },
    },
    {
      name: "empty retrieval query",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: { sources: ["memory"], query: "" },
        },
      },
    },
    {
      name: "zero retrieval limit",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          retrievalPlan: { sources: ["memory"], limit: 0 },
        },
      },
    },
    {
      name: "reasoning disabled with effort",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          reasoning: { enabled: false, effort: "high" },
        },
      },
    },
    {
      name: "invalid reasoning effort",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          reasoning: { enabled: true, effort: "huge" },
        },
      },
    },
    {
      name: "invalid reasoning enabled flag",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          reasoning: { enabled: "yes" },
        },
      },
    },
    {
      name: "missing context budget",
      input: {
        ...validInput,
        fast: {
          ...fastTemplate,
          context: { ...fastTemplate.context, budget: null },
        },
      },
    },
  ];

  for (const testCase of cases) {
    assert.throws(
      () =>
        buildReasoningProfiles(testCase.input as BuildReasoningProfilesInput),
      (error: unknown) => {
        assert.ok(
          error instanceof ReasoningError,
          `${testCase.name}: expected ReasoningError, got ${String(error)}`
        );
        assert.equal(error.code, "invalid_input", testCase.name);
        return true;
      },
      testCase.name
    );
  }
});

test("validates hand-built profiles at the manager boundary", () => {
  const valid = buildReasoningProfiles(validInput).fast;
  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object profile", input: null },
    { name: "invalid profile mode", input: { ...valid, mode: "turbo" } },
    { name: "empty provider", input: { ...valid, provider: "" } },
    { name: "empty model", input: { ...valid, model: "" } },
    {
      name: "output budget disagrees with context",
      input: { ...valid, maxOutputTokens: 1 },
    },
    {
      name: "profile and context modes disagree",
      input: {
        ...valid,
        context: { ...valid.context, mode: "deliberate" },
      },
    },
  ];

  for (const testCase of cases) {
    assert.throws(
      () => validateReasoningProfile(testCase.input),
      (error: unknown) =>
        error instanceof ReasoningError && error.code === "invalid_input",
      testCase.name
    );
  }

  assert.ok(isReasoningError(new ReasoningError("invalid_input", "bad")));
  assert.equal(isReasoningError(new Error("bad")), false);
});

test("default templates remain the documented fast and deliberate starting points", () => {
  assert.ok(Object.isFrozen(DEFAULT_FAST_REASONING_TEMPLATE));
  assert.ok(Object.isFrozen(DEFAULT_FAST_REASONING_TEMPLATE.context));
  assert.ok(Object.isFrozen(DEFAULT_FAST_REASONING_TEMPLATE.context.budget));
  assert.ok(
    Object.isFrozen(DEFAULT_FAST_REASONING_TEMPLATE.retrievalPlan?.sources)
  );
  assert.notEqual(
    DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
    DEFAULT_FAST_CONTEXT_PROFILE.budget
  );
  assert.ok(Object.isFrozen(DEFAULT_DELIBERATE_REASONING_TEMPLATE));
  assert.ok(
    Object.isFrozen(DEFAULT_DELIBERATE_REASONING_TEMPLATE.context.budget)
  );
  assert.notEqual(
    DEFAULT_DELIBERATE_REASONING_TEMPLATE.context.budget,
    DEFAULT_DELIBERATE_CONTEXT_PROFILE.budget
  );

  assert.deepEqual(
    {
      modelCalls: DEFAULT_FAST_REASONING_TEMPLATE.maxModelCalls,
      toolCalls: DEFAULT_FAST_REASONING_TEMPLATE.maxToolCalls,
      durationMs: DEFAULT_FAST_REASONING_TEMPLATE.maxDurationMs,
      outputTokens: DEFAULT_FAST_REASONING_TEMPLATE.maxOutputTokens,
      reasoning: DEFAULT_FAST_REASONING_TEMPLATE.reasoning,
      sources: DEFAULT_FAST_REASONING_TEMPLATE.retrievalPlan?.sources,
    },
    {
      modelCalls: 2,
      toolCalls: 8,
      durationMs: 30_000,
      outputTokens: 2_000,
      reasoning: { enabled: false },
      sources: ["memory"],
    }
  );
  assert.deepEqual(
    {
      modelCalls: DEFAULT_DELIBERATE_REASONING_TEMPLATE.maxModelCalls,
      toolCalls: DEFAULT_DELIBERATE_REASONING_TEMPLATE.maxToolCalls,
      durationMs: DEFAULT_DELIBERATE_REASONING_TEMPLATE.maxDurationMs,
      outputTokens: DEFAULT_DELIBERATE_REASONING_TEMPLATE.maxOutputTokens,
      reasoning: DEFAULT_DELIBERATE_REASONING_TEMPLATE.reasoning,
      sources: DEFAULT_DELIBERATE_REASONING_TEMPLATE.retrievalPlan?.sources,
    },
    {
      modelCalls: 6,
      toolCalls: 24,
      durationMs: 120_000,
      outputTokens: 8_000,
      reasoning: { enabled: true },
      sources: ["memory", "cognitive"],
    }
  );
});

test("preserves bounded thinkingGuidance and normalizes blank values", () => {
  const guidance =
    "Keep internal thinking concise (~60-150 words): verify current facts and parameters.";
  const profiles = buildReasoningProfiles({
    ...validInput,
    fast: {
      ...fastTemplate,
      reasoning: { enabled: true, effort: "low" },
      thinkingGuidance: guidance,
    },
    deliberate: {
      ...deliberateTemplate,
      reasoning: { enabled: true, effort: "low" },
      thinkingGuidance: "   ",
    },
  });

  assert.equal(profiles.fast.thinkingGuidance, guidance);
  assert.equal(profiles.deliberate.thinkingGuidance, undefined);
  assert.equal(
    validateReasoningProfile({ ...profiles.fast, thinkingGuidance: "" }, "fast")
      .thinkingGuidance,
    undefined
  );

  const invalidGuidanceCases: Array<{ name: string; value: unknown }> = [
    { name: "non-string", value: 42 },
    { name: "exceeds max length", value: "x".repeat(MAX_THINKING_GUIDANCE_CHARS + 1) },
    { name: "contains NUL", value: `ok\u0000bad` },
    { name: "unpaired high surrogate", value: `bad${String.fromCharCode(0xd800)}x` },
    { name: "unpaired low surrogate", value: `bad${String.fromCharCode(0xdc00)}x` },
  ];
  for (const { name, value } of invalidGuidanceCases) {
    assert.throws(
      () =>
        buildReasoningProfiles({
          ...validInput,
          fast: { ...fastTemplate, thinkingGuidance: value as string },
        }),
      (error: unknown) =>
        error instanceof ReasoningError && error.code === "invalid_input",
      `template ${name}`
    );
    assert.throws(
      () =>
        validateReasoningProfile(
          { ...profiles.fast, thinkingGuidance: value },
          "fast"
        ),
      (error: unknown) =>
        error instanceof ReasoningError && error.code === "invalid_input",
      `profile ${name}`
    );
  }
});

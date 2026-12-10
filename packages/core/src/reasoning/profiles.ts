import type { AgentRunBudget } from "@ludensagent/core/agent/types.ts";
import {
  hasMalformedTextEncoding,
  MAX_THINKING_GUIDANCE_CHARS,
} from "@ludensagent/core/context/guidance.ts";
import { contextProfileFieldIssue } from "@ludensagent/core/context/profile.ts";
import {
  CONTEXT_RETRIEVAL_SOURCES,
  DEFAULT_DELIBERATE_CONTEXT_PROFILE,
  DEFAULT_FAST_CONTEXT_PROFILE,
} from "@ludensagent/core/context/types.ts";
import type {
  ContextProfile,
  ContextRetrievalPlan,
  ContextRetrievalSource,
} from "@ludensagent/core/context/types.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { ReasoningRequest } from "@ludensagent/core/protocol/model.ts";
import { readReasoningRequest } from "@ludensagent/core/protocol/validation.ts";
import { isReasoningMode } from "@ludensagent/core/session/types.ts";
import type { ReasoningMode } from "@ludensagent/core/session/types.ts";
import { invalidReasoningInput } from "@ludensagent/core/reasoning/errors.ts";
import type {
  BuildReasoningProfilesInput,
  ReasoningProfile,
  ReasoningProfiles,
  ReasoningProfileTemplate,
} from "@ludensagent/core/reasoning/types.ts";

const RETRIEVAL_SOURCES: ReadonlySet<string> = new Set(
  CONTEXT_RETRIEVAL_SOURCES
);

function readPositiveInteger(
  input: Record<string, unknown>,
  field: string,
  label: string
): number {
  const value = input[field];
  if (!isPositiveInteger(value)) {
    throw invalidReasoningInput(`${label}.${field} must be a positive integer`);
  }
  return value;
}

function readNonNegativeInteger(
  input: Record<string, unknown>,
  field: string,
  label: string
): number {
  const value = input[field];
  if (!isNonNegativeInteger(value)) {
    throw invalidReasoningInput(`${label}.${field} must be a non-negative integer`);
  }
  return value;
}

export { MAX_THINKING_GUIDANCE_CHARS };

function validateReasoningRequest(
  input: unknown,
  label: string
): ReasoningRequest {
  const result = readReasoningRequest(input, label);
  if (!result.valid) {
    throw invalidReasoningInput(result.issue);
  }
  return result.value;
}

function validateThinkingGuidance(
  input: unknown,
  label: string
): string | undefined {
  if (typeof input !== "string") {
    throw invalidReasoningInput(`${label} must be a string`);
  }
  if (input.length > MAX_THINKING_GUIDANCE_CHARS) {
    throw invalidReasoningInput(
      `${label} must be at most ${MAX_THINKING_GUIDANCE_CHARS} characters`
    );
  }
  if (hasMalformedTextEncoding(input)) {
    throw invalidReasoningInput(
      `${label} must not contain NUL or unpaired surrogates`
    );
  }
  return input.trim().length === 0 ? undefined : input;
}

function validateContextProfile(input: unknown, label: string): ContextProfile {
  if (!isRecord(input)) {
    throw invalidReasoningInput(`${label} must be an object`);
  }
  if (!isReasoningMode(input.mode)) {
    throw invalidReasoningInput(`${label}.mode must be fast or deliberate`);
  }
  const budget = input.budget;
  if (!isRecord(budget)) {
    throw invalidReasoningInput(`${label}.budget must be an object`);
  }
  const maxInputTokens = readPositiveInteger(
    budget,
    "maxInputTokens",
    `${label}.budget`
  );
  const maxOutputTokens = readPositiveInteger(
    budget,
    "maxOutputTokens",
    `${label}.budget`
  );
  if (
    input.maxToolDefinitions !== undefined &&
    !isPositiveInteger(input.maxToolDefinitions)
  ) {
    throw invalidReasoningInput(`${label}.maxToolDefinitions must be a positive integer`);
  }
  if (input.retrieval !== "minimal" && input.retrieval !== "full") {
    throw invalidReasoningInput(`${label}.retrieval must be minimal or full`);
  }

  const maxHistoryMessages = readNonNegativeInteger(
    input,
    "maxHistoryMessages",
    label
  );
  const fieldIssue = contextProfileFieldIssue(input);
  if (fieldIssue !== undefined) {
    throw invalidReasoningInput(`${label}: ${fieldIssue}`);
  }
  const historyRetainMessages =
    input.historyRetainMessages === undefined
      ? undefined
      : readNonNegativeInteger(input, "historyRetainMessages", label);
  const tailBudgetRatio =
    typeof input.tailBudgetRatio === "number"
      ? input.tailBudgetRatio
      : undefined;

  return {
    mode: input.mode,
    budget: { maxInputTokens, maxOutputTokens },
    maxHistoryMessages,
    ...(historyRetainMessages === undefined
      ? {}
      : { historyRetainMessages }),
    maxDynamicEntries: readNonNegativeInteger(
      input,
      "maxDynamicEntries",
      label
    ),
    ...(tailBudgetRatio === undefined ? {} : { tailBudgetRatio }),
    ...(input.maxToolDefinitions === undefined
      ? {}
      : { maxToolDefinitions: input.maxToolDefinitions }),
    retrieval: input.retrieval,
  };
}

function validateRetrievalPlan(
  input: unknown,
  label: string
): ContextRetrievalPlan {
  if (!isRecord(input)) {
    throw invalidReasoningInput(`${label} must be an object`);
  }
  const rawSources = input.sources;
  if (!Array.isArray(rawSources)) {
    throw invalidReasoningInput(`${label}.sources must be an array`);
  }
  const sources: ContextRetrievalSource[] = [];
  for (const source of rawSources) {
    if (typeof source !== "string" || !RETRIEVAL_SOURCES.has(source)) {
      throw invalidReasoningInput(`${label}.sources contains an unknown source`);
    }
    if (sources.includes(source as ContextRetrievalSource)) {
      throw invalidReasoningInput(`${label}.sources must not contain duplicates`);
    }
    sources.push(source as ContextRetrievalSource);
  }

  let requiredSources: ContextRetrievalSource[] | undefined;
  if (input.requiredSources !== undefined) {
    if (!Array.isArray(input.requiredSources)) {
      throw invalidReasoningInput(`${label}.requiredSources must be an array`);
    }
    requiredSources = [];
    for (const source of input.requiredSources) {
      if (typeof source !== "string" || !RETRIEVAL_SOURCES.has(source)) {
        throw invalidReasoningInput(`${label}.requiredSources contains an unknown source`);
      }
      if (!sources.includes(source as ContextRetrievalSource)) {
        throw invalidReasoningInput(
          `${label}.requiredSources must be a subset of sources`
        );
      }
      if (requiredSources.includes(source as ContextRetrievalSource)) {
        throw invalidReasoningInput(`${label}.requiredSources must not contain duplicates`);
      }
      requiredSources.push(source as ContextRetrievalSource);
    }
  }

  if (input.query !== undefined && !isNonEmptyString(input.query)) {
    throw invalidReasoningInput(`${label}.query must be a non-empty string`);
  }
  if (input.limit !== undefined && !isPositiveInteger(input.limit)) {
    throw invalidReasoningInput(`${label}.limit must be a positive integer`);
  }

  return {
    sources,
    ...(input.query === undefined ? {} : { query: input.query }),
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    ...(requiredSources === undefined ? {} : { requiredSources }),
  };
}

interface ProfileBudgetFields {
  maxModelCalls: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxOutputTokens: number;
}

function readBudgetFields(
  input: Record<string, unknown>,
  label: string
): ProfileBudgetFields {
  return {
    maxModelCalls: readPositiveInteger(input, "maxModelCalls", label),
    // A profile is an executable configuration, so every budget is positive.
    // P2's AgentRunBudget separately permits zero tool calls at the run level.
    maxToolCalls: readPositiveInteger(input, "maxToolCalls", label),
    maxDurationMs: readPositiveInteger(input, "maxDurationMs", label),
    maxOutputTokens: readPositiveInteger(input, "maxOutputTokens", label),
  };
}

function validateTemplate(
  input: unknown,
  fallback: ReasoningProfileTemplate,
  mode: ReasoningMode
): ReasoningProfileTemplate {
  const value = input === undefined ? fallback : input;
  if (!isRecord(value)) {
    throw invalidReasoningInput(`${mode} reasoning template must be an object`);
  }
  const context = validateContextProfile(
    value.context,
    `${mode} reasoning template.context`
  );
  if (context.mode !== mode) {
    throw invalidReasoningInput(
      `${mode} reasoning template.context.mode must be ${mode}`
    );
  }

  const thinkingGuidance =
    value.thinkingGuidance === undefined
      ? undefined
      : validateThinkingGuidance(
          value.thinkingGuidance,
          `${mode} reasoning template.thinkingGuidance`
        );

  return {
    ...(value.reasoning === undefined
      ? {}
      : {
          reasoning: validateReasoningRequest(
            value.reasoning,
            `${mode} reasoning template.reasoning`
          ),
        }),
    ...(thinkingGuidance === undefined ? {} : { thinkingGuidance }),
    ...readBudgetFields(value, `${mode} reasoning template`),
    context,
    ...(value.retrievalPlan === undefined
      ? {}
      : {
          retrievalPlan: validateRetrievalPlan(
            value.retrievalPlan,
            `${mode} reasoning template.retrievalPlan`
          ),
        }),
  };
}

/**
 * Validates a complete profile. The manager also uses this to reject
 * hand-built profiles that violate the documented invariants.
 */
export function validateReasoningProfile(
  input: unknown,
  expectedMode?: ReasoningMode
): ReasoningProfile {
  if (!isRecord(input)) {
    throw invalidReasoningInput("reasoning profile must be an object");
  }
  if (!isReasoningMode(input.mode)) {
    throw invalidReasoningInput("reasoning profile.mode must be fast or deliberate");
  }
  if (expectedMode !== undefined && input.mode !== expectedMode) {
    throw invalidReasoningInput(`reasoning profile.mode must be ${expectedMode}`);
  }
  if (!isNonEmptyString(input.provider)) {
    throw invalidReasoningInput("reasoning profile.provider must be a non-empty string");
  }
  if (!isNonEmptyString(input.model)) {
    throw invalidReasoningInput("reasoning profile.model must be a non-empty string");
  }

  const budget = readBudgetFields(input, "reasoning profile");
  const context = validateContextProfile(
    input.context,
    "reasoning profile.context"
  );
  if (context.mode !== input.mode) {
    throw invalidReasoningInput("reasoning profile.mode must match context.mode");
  }
  if (budget.maxOutputTokens !== context.budget.maxOutputTokens) {
    throw invalidReasoningInput(
      "reasoning profile.maxOutputTokens must match context.budget.maxOutputTokens"
    );
  }

  const thinkingGuidance =
    input.thinkingGuidance === undefined
      ? undefined
      : validateThinkingGuidance(
          input.thinkingGuidance,
          "reasoning profile.thinkingGuidance"
        );

  return freezeConfig({
    mode: input.mode,
    provider: input.provider,
    model: input.model,
    ...(input.reasoning === undefined
      ? {}
      : {
          reasoning: validateReasoningRequest(
            input.reasoning,
            "reasoning profile.reasoning"
          ),
        }),
    ...(thinkingGuidance === undefined ? {} : { thinkingGuidance }),
    ...budget,
    context,
    ...(input.retrievalPlan === undefined
      ? {}
      : {
          retrievalPlan: validateRetrievalPlan(
            input.retrievalPlan,
            "reasoning profile.retrievalPlan"
          ),
        }),
  });
}

/** Validates both mode slots and returns a deeply frozen pair. */
export function validateReasoningProfiles(input: unknown): ReasoningProfiles {
  if (!isRecord(input)) {
    throw invalidReasoningInput("reasoning profiles must be an object");
  }
  return Object.freeze({
    fast: validateReasoningProfile(input.fast, "fast"),
    deliberate: validateReasoningProfile(input.deliberate, "deliberate"),
  });
}

function freezeConfig<
  T extends {
    reasoning?: ReasoningRequest;
    context: ContextProfile;
    retrievalPlan?: ContextRetrievalPlan;
  }
>(value: T): T {
  if (value.reasoning !== undefined) {
    Object.freeze(value.reasoning);
  }
  Object.freeze(value.context.budget);
  Object.freeze(value.context);
  if (value.retrievalPlan !== undefined) {
    Object.freeze(value.retrievalPlan.sources);
    if (value.retrievalPlan.requiredSources !== undefined) {
      Object.freeze(value.retrievalPlan.requiredSources);
    }
    Object.freeze(value.retrievalPlan);
  }
  return Object.freeze(value);
}

function buildProfile(
  mode: ReasoningMode,
  provider: string,
  model: string,
  template: ReasoningProfileTemplate
): ReasoningProfile {
  const candidate: ReasoningProfile = {
    mode,
    provider,
    model,
    ...(template.reasoning === undefined
      ? {}
      : { reasoning: template.reasoning }),
    ...(template.thinkingGuidance === undefined
      ? {}
      : { thinkingGuidance: template.thinkingGuidance }),
    maxModelCalls: template.maxModelCalls,
    maxToolCalls: template.maxToolCalls,
    maxDurationMs: template.maxDurationMs,
    maxOutputTokens: template.maxOutputTokens,
    context: template.context,
    ...(template.retrievalPlan === undefined
      ? {}
      : { retrievalPlan: template.retrievalPlan }),
  };
  return validateReasoningProfile(candidate, mode);
}

export const DEFAULT_FAST_REASONING_TEMPLATE: ReasoningProfileTemplate =
  freezeConfig({
    reasoning: { enabled: false },
    maxModelCalls: 2,
    maxToolCalls: 8,
    maxDurationMs: 30_000,
    maxOutputTokens: 2_048,
    context: {
      ...DEFAULT_FAST_CONTEXT_PROFILE,
      budget: { ...DEFAULT_FAST_CONTEXT_PROFILE.budget },
      mode: "fast",
    },
    retrievalPlan: {
      sources: ["memory"],
      limit: 2,
    },
  });

export const DEFAULT_DELIBERATE_REASONING_TEMPLATE: ReasoningProfileTemplate =
  freezeConfig({
    reasoning: { enabled: true },
    maxModelCalls: 6,
    maxToolCalls: 24,
    maxDurationMs: 120_000,
    maxOutputTokens: 4_000,
    context: {
      ...DEFAULT_DELIBERATE_CONTEXT_PROFILE,
      budget: { ...DEFAULT_DELIBERATE_CONTEXT_PROFILE.budget },
      mode: "deliberate",
    },
    retrievalPlan: {
      sources: ["memory", "cognitive"],
      limit: 4,
    },
  });

export function buildReasoningProfiles(
  input: BuildReasoningProfilesInput
): ReasoningProfiles {
  if (!isRecord(input)) {
    throw invalidReasoningInput("profiles input must be an object");
  }
  if (!isNonEmptyString(input.provider)) {
    throw invalidReasoningInput("profiles input.provider must be a non-empty string");
  }
  if (!isRecord(input.models)) {
    throw invalidReasoningInput("profiles input.models must be an object");
  }
  if (!isNonEmptyString(input.models.fast)) {
    throw invalidReasoningInput("profiles input.models.fast must be a non-empty string");
  }
  if (!isNonEmptyString(input.models.deliberate)) {
    throw invalidReasoningInput(
      "profiles input.models.deliberate must be a non-empty string"
    );
  }

  const fastTemplate = validateTemplate(
    input.fast,
    DEFAULT_FAST_REASONING_TEMPLATE,
    "fast"
  );
  const deliberateTemplate = validateTemplate(
    input.deliberate,
    DEFAULT_DELIBERATE_REASONING_TEMPLATE,
    "deliberate"
  );

  return Object.freeze({
    fast: buildProfile("fast", input.provider, input.models.fast, fastTemplate),
    deliberate: buildProfile(
      "deliberate",
      input.provider,
      input.models.deliberate,
      deliberateTemplate
    ),
  });
}

/**
 * Maps a profile to P2's run budget. Optional caller caps are applied as
 * stricter upper bounds; a profile never widens a caller limit.
 */
export function toAgentRunBudget(
  profile: ReasoningProfile,
  caps?: Partial<AgentRunBudget>
): AgentRunBudget {
  if (caps !== undefined && !isRecord(caps)) {
    throw invalidReasoningInput("budget caps must be an object");
  }
  if (caps?.maxModelCalls !== undefined && !isPositiveInteger(caps.maxModelCalls)) {
    throw invalidReasoningInput(
      "budget caps.maxModelCalls must be a positive integer"
    );
  }
  if (caps?.maxToolCalls !== undefined && !isNonNegativeInteger(caps.maxToolCalls)) {
    throw invalidReasoningInput(
      "budget caps.maxToolCalls must be a non-negative integer"
    );
  }
  if (caps?.maxDurationMs !== undefined && !isPositiveInteger(caps.maxDurationMs)) {
    throw invalidReasoningInput(
      "budget caps.maxDurationMs must be a positive integer"
    );
  }
  if (caps?.maxOutputTokens !== undefined && !isPositiveInteger(caps.maxOutputTokens)) {
    throw invalidReasoningInput(
      "budget caps.maxOutputTokens must be a positive integer"
    );
  }
  const stricter = (limit: number, cap: number | undefined): number =>
    cap === undefined ? limit : Math.min(limit, cap);
  return {
    maxModelCalls: stricter(profile.maxModelCalls, caps?.maxModelCalls),
    maxToolCalls: stricter(profile.maxToolCalls, caps?.maxToolCalls),
    maxDurationMs: stricter(profile.maxDurationMs, caps?.maxDurationMs),
    maxOutputTokens: stricter(
      profile.maxOutputTokens,
      caps?.maxOutputTokens
    ),
  };
}

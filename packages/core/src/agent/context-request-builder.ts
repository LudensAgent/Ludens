import { randomUUID } from "node:crypto";

import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type {
  ModelCallId,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type { ReasoningRequest } from "@ludensagent/core/protocol/model.ts";
import { AgentLoopError } from "@ludensagent/core/agent/errors.ts";
import type {
  AgentBuildInput,
  AgentModelResolution,
  AgentRequestBuilder,
  AgentRunResolutionInput,
} from "@ludensagent/core/agent/types.ts";
import { isContextError } from "@ludensagent/core/context/errors.ts";
import type {
  CompactionResult,
  ContextBuildResult,
  ContextEngine,
  ContextFocus,
  ContextProfile,
  ContextProjectionPlan,
  ContextRetrievalPlan,
  ContextSignal,
} from "@ludensagent/core/context/types.ts";
import type { MindTrigger } from "@ludensagent/core/session/types.ts";

type Resolvable<T> = T | ((input: AgentRunResolutionInput) => T);

/** Focus may be read from a versioned store before each build. */
type AsyncResolvable<T> =
  | T
  | Promise<T>
  | ((input: AgentRunResolutionInput) => T | Promise<T>);

export type ContextBuildFailureStage = "build" | "compact" | "rebuild";

/**
 * Lightweight diagnostics for a failed build stage. It never adds request
 * messages; `details` are copied from the engine error.
 */
export interface ContextBuildFailure {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  modelCallId: ModelCallId;
  stage: ContextBuildFailureStage;

  code?: string;
  message: string;
  details?: unknown;
}

export interface ContextAgentRequestBuilderOptions {
  engine: ContextEngine;

  /**
   * Model name, or a resolver evaluated once per build. Resolve from
   * `input.reasoningMode` to give each Run its own model.
   */
  model: AgentModelResolution;

  /**
   * Profile selected by P4/P2. The engine consumes it and never chooses the
   * reasoning mode itself.
   */
  profile: Resolvable<ContextProfile>;

  /**
   * Trigger for the current turn. P2 supplies it explicitly; the engine never
   * infers a trigger from transcript content.
   */
  trigger: Resolvable<MindTrigger>;

  /**
   * Agent-selected focus. It may be resolved asynchronously so a caller can
   * read a versioned workspace snapshot before each Model Call.
   */
  focus?: AsyncResolvable<ContextFocus>;
  /**
   * Dynamic signals may be read per Model Call (for example a bounded state
   * snapshot). The resolver must return facts, not goals or actions.
   */
  signals?: AsyncResolvable<ContextSignal[]>;
  retrievalPlan?: Resolvable<ContextRetrievalPlan>;

  /**
   * Trusted, bounded tool-result projection snapshot for this build. It may
   * be resolved asynchronously from a workspace revision; omitted keeps
   * original tool bodies. P3 verifies source identity/hash before rendering.
   */
  projection?: AsyncResolvable<ContextProjectionPlan | undefined>;

  /** Passed through from P2/P4; omitted means provider default. */
  reasoning?: Resolvable<ReasoningRequest>;

  /**
   * Optional bounded internal thinking guidance for the active reasoning mode.
   * Forwarded to P3, which renders it in the volatile tail only when
   * `reasoning.enabled` is true.
   */
  thinkingGuidance?: Resolvable<string | undefined>;

  /**
   * On `budget_exhausted`, compact once and rebuild with a fresh modelCallId.
   * Disabled by leaving `autoCompact` false. The retry is never repeated.
   */
  autoCompact?: boolean;

  /**
   * Compaction target used by the automatic retry. Defaults to half of the
   * profile input budget. A caller-supplied function receives the resolved
   * profile and the build input.
   */
  compactTargetTokens?:
    | number
    | ((input: AgentRunResolutionInput, profile: ContextProfile) => number);

  generateModelCallId?: () => ModelCallId;

  /**
   * Observability hook for the build result. The trace is never copied into
   * the provider request.
   */
  onBuild?: (result: ContextBuildResult, input: AgentBuildInput) => void;

  /**
   * Reports a failed build stage with structured metadata and no prompt
   * content. Called for the initial budget failure even when the automatic
   * compaction retry succeeds.
   */
  onBuildError?: (failure: ContextBuildFailure) => void;

  /**
   * Reports a completed automatic compaction (removed messages and token
   * change) without putting compaction details into the provider request.
   */
  onCompact?: (result: CompactionResult, input: AgentBuildInput) => void;
}

function invalid(message: string): AgentLoopError {
  return new AgentLoopError("invalid_input", message);
}

function resolve<T>(value: Resolvable<T>, input: AgentRunResolutionInput): T {
  return typeof value === "function"
    ? (value as (input: AgentRunResolutionInput) => T)(input)
    : value;
}

async function resolveAsync<T>(
  value: AsyncResolvable<T>,
  input: AgentRunResolutionInput
): Promise<T> {
  const resolved =
    typeof value === "function"
      ? (value as (
          input: AgentRunResolutionInput
        ) => T | Promise<T>)(input)
      : value;
  return await resolved;
}

/**
 * Compaction can only remove history or optional evidence. Fixed prompt/tool
 * tokens, tool-definition caps, and mandatory focus/current-turn overruns are
 * not recoverable by compaction and must fail directly.
 */
function shouldAutoCompact(error: unknown): boolean {
  if (!isContextError(error) || error.code !== "budget_exhausted") {
    return false;
  }
  const details = error.details ?? {};
  if ("maxToolDefinitions" in details) {
    return false;
  }
  if ("requiredTokens" in details || "pinnedTokens" in details) {
    return false;
  }
  if (
    "breakdown" in details ||
    "dynamicTokens" in details ||
    "historyTokens" in details
  ) {
    return true;
  }
  return !("fixedTokens" in details);
}

function failureOf(
  stage: ContextBuildFailureStage,
  error: unknown,
  ids: { sessionId: SessionId; turnId: TurnId; runId: RunId },
  modelCallId: ModelCallId
): ContextBuildFailure {
  if (isContextError(error)) {
    return {
      ...ids,
      modelCallId,
      stage,
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  return {
    ...ids,
    modelCallId,
    stage,
    message: errorMessage(error),
  };
}

/**
 * Adapts the P3 Context Engine to the P2 AgentRequestBuilder seam.
 *
 * Every build resolves the model, profile, reasoning request, retrieval plan,
 * focus, signals, and trigger from Run-stable input. Each model call also
 * gets a fresh `modelCallId` and the exact tool definition snapshot. The
 * adapter does not choose goals, tools, or reasoning modes, and does not write
 * the transcript.
 */
export function createContextAgentRequestBuilder(
  options: ContextAgentRequestBuilderOptions
): AgentRequestBuilder {
  if (
    typeof options.model !== "string" &&
    typeof options.model !== "function"
  ) {
    throw invalid("model must be a non-empty string or a resolver function");
  }
  if (
    typeof options.model === "string" &&
    !isNonEmptyString(options.model)
  ) {
    throw invalid("model must be a non-empty string");
  }
  if (
    options.engine === undefined ||
    options.engine === null ||
    typeof options.engine.buildRequest !== "function"
  ) {
    throw invalid("engine must provide buildRequest");
  }
  if (options.profile === undefined || options.profile === null) {
    throw invalid("profile is required");
  }
  if (options.trigger === undefined || options.trigger === null) {
    throw invalid("trigger is required");
  }
  if (
    options.generateModelCallId !== undefined &&
    typeof options.generateModelCallId !== "function"
  ) {
    throw invalid("generateModelCallId must be a function");
  }
  if (options.onBuild !== undefined && typeof options.onBuild !== "function") {
    throw invalid("onBuild must be a function");
  }
  if (options.onBuildError !== undefined && typeof options.onBuildError !== "function") {
    throw invalid("onBuildError must be a function");
  }
  if (options.onCompact !== undefined && typeof options.onCompact !== "function") {
    throw invalid("onCompact must be a function");
  }
  if (
    options.autoCompact !== undefined &&
    typeof options.autoCompact !== "boolean"
  ) {
    throw invalid("autoCompact must be a boolean");
  }
  if (
    options.compactTargetTokens !== undefined &&
    typeof options.compactTargetTokens !== "number" &&
    typeof options.compactTargetTokens !== "function"
  ) {
    throw invalid("compactTargetTokens must be a number or function");
  }
  if (
    typeof options.compactTargetTokens === "number" &&
    !isPositiveInteger(options.compactTargetTokens)
  ) {
    throw invalid("compactTargetTokens must be a positive integer");
  }

  const generateModelCallId =
    options.generateModelCallId ?? (() => `mcall_${randomUUID()}`);
  const autoCompact = options.autoCompact ?? true;

  return {
    async build(input, signal?: AbortSignal) {
      // Resolvers observe only Run-stable fields; `signals` may additionally
      // read per-call facts and use the build signal. The tool snapshot
      // changes between Model Calls and must not influence the Run's
      // configuration.
      const resolutionInput: AgentRunResolutionInput = {
        sessionId: input.sessionId,
        turnId: input.turnId,
        runId: input.runId,
        reasoningMode: input.reasoningMode,
        budget: input.budget,
        ...(signal === undefined ? {} : { signal }),
      };
      const profile = resolve(options.profile, resolutionInput);
      if (
        !isRecord(profile) ||
        !isRecord(profile.budget) ||
        !isPositiveInteger(profile.budget.maxOutputTokens)
      ) {
        throw invalid("profile.budget.maxOutputTokens is invalid");
      }
      if (profile.mode !== input.reasoningMode) {
        throw invalid("profile.mode must match reasoningMode");
      }
      const model = resolve(options.model, resolutionInput);
      if (!isNonEmptyString(model)) {
        throw invalid("resolved model must be a non-empty string");
      }
      const runCap = input.budget.maxOutputTokens;
      if (runCap !== undefined && !isPositiveInteger(runCap)) {
        throw invalid("budget.maxOutputTokens must be a positive integer");
      }
      const maxOutputTokens =
        runCap === undefined
          ? profile.budget.maxOutputTokens
          : Math.min(profile.budget.maxOutputTokens, runCap);
      const ids = {
        sessionId: input.sessionId,
        turnId: input.turnId,
        runId: input.runId,
      };
      const signals = await resolveAsync(
        options.signals ?? [],
        resolutionInput
      );
      const focus = await resolveAsync(
        options.focus ?? {},
        resolutionInput
      );
      const projection =
        options.projection === undefined
          ? undefined
          : await resolveAsync(options.projection, resolutionInput);
      const trigger = resolve(options.trigger, resolutionInput);
      const reasoning =
        options.reasoning === undefined
          ? undefined
          : resolve(options.reasoning, resolutionInput);
      const thinkingGuidance =
        options.thinkingGuidance === undefined
          ? undefined
          : resolve(options.thinkingGuidance, resolutionInput);
      if (
        thinkingGuidance !== undefined &&
        typeof thinkingGuidance !== "string"
      ) {
        throw invalid("thinkingGuidance must be a string");
      }
      const retrievalPlan =
        options.retrievalPlan === undefined
          ? undefined
          : resolve(options.retrievalPlan, resolutionInput);
      const nextModelCallId = (): ModelCallId => {
        const id = generateModelCallId();
        if (!isNonEmptyString(id)) {
          throw invalid("generateModelCallId returned an invalid id");
        }
        return id;
      };
      const requestFor = (modelCallId: ModelCallId) => ({
        ...ids,
        modelCallId,
        model,
        profile: {
          ...profile,
          budget: { ...profile.budget, maxOutputTokens },
        },
        trigger,
        focus,
        signals,
        tools: input.tools,
        ...(input.toolGuidance === undefined
          ? {}
          : { runtimeGuidance: input.toolGuidance }),
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(thinkingGuidance === undefined ? {} : { thinkingGuidance }),
        ...(retrievalPlan === undefined ? {} : { retrievalPlan }),
        ...(projection === undefined ? {} : { projection }),
      });

      let modelCallId = nextModelCallId();
      let result: ContextBuildResult;
      try {
        result = await options.engine.buildRequest(
          requestFor(modelCallId),
          signal
        );
      } catch (error) {
        options.onBuildError?.(
          failureOf("build", error, ids, modelCallId)
        );
        if (!autoCompact || !shouldAutoCompact(error)) {
          throw error;
        }

        const configuredTarget =
          typeof options.compactTargetTokens === "function"
            ? options.compactTargetTokens(resolutionInput, profile)
            : options.compactTargetTokens;
        const targetTokens =
          configuredTarget ??
          Math.max(1, Math.floor(profile.budget.maxInputTokens / 2));
        if (!isPositiveInteger(targetTokens)) {
          throw invalid("compactTargetTokens must be a positive integer");
        }

        let compaction: CompactionResult;
        try {
          compaction = await options.engine.compact(
            {
              sessionId: input.sessionId,
              reason: "budget",
              targetTokens,
              focus,
              turnId: input.turnId,
            },
            signal
          );
        } catch (compactError) {
          options.onBuildError?.(
            failureOf("compact", compactError, ids, modelCallId)
          );
          throw compactError;
        }
        options.onCompact?.(compaction, input);

        modelCallId = nextModelCallId();
        try {
          result = await options.engine.buildRequest(
            requestFor(modelCallId),
            signal
          );
        } catch (rebuildError) {
          options.onBuildError?.(
            failureOf("rebuild", rebuildError, ids, modelCallId)
          );
          throw rebuildError;
        }
      }

      options.onBuild?.(result, input);
      return result.request;
    },
  };
}

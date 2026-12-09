import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { invalidReasoningInput } from "@ludensagent/core/reasoning/errors.ts";
import {
  MODE_SUGGESTION_SOURCES,
  PROGRESS_STATUSES,
} from "@ludensagent/core/reasoning/types.ts";
import type {
  ModeDecision,
  ModeDecisionSource,
  ModeEvaluationInput,
  ModeSuggestionSource,
  ProgressStatus,
} from "@ludensagent/core/reasoning/types.ts";
import { isReasoningMode } from "@ludensagent/core/session/types.ts";
import type { ReasoningMode } from "@ludensagent/core/session/types.ts";

export interface ModePolicy {
  /**
   * Evaluates facts only. The manager recomputes `previousMode` and `changed`
   * from the input, so a policy cannot redefine those derived facts.
   */
  evaluate(input: ModeEvaluationInput): ModeDecision;
}

export interface DefaultModePolicyOptions {
  failureThreshold?: number;
  honorAgentRequest?: boolean;
  honorEventSuggestion?: boolean;
  deescalateOnCompletion?: boolean;
}

export const DEFAULT_MODE_POLICY_OPTIONS = {
  failureThreshold: 3,
  honorAgentRequest: true,
  honorEventSuggestion: true,
  deescalateOnCompletion: true,
} as const;

const PROGRESS_STATUS_SET: ReadonlySet<string> = new Set(PROGRESS_STATUSES);
const SUGGESTION_SOURCE_SET: ReadonlySet<string> = new Set(
  MODE_SUGGESTION_SOURCES
);

export function validateModeEvaluationInput(
  input: unknown
): ModeEvaluationInput {
  if (!isRecord(input)) {
    throw invalidReasoningInput("mode evaluation input must be an object");
  }
  if (!isReasoningMode(input.currentMode)) {
    throw invalidReasoningInput("mode evaluation input.currentMode is invalid");
  }
  if (
    input.progressStatus !== undefined &&
    (typeof input.progressStatus !== "string" ||
      !PROGRESS_STATUS_SET.has(input.progressStatus))
  ) {
    throw invalidReasoningInput(
      "mode evaluation input.progressStatus is invalid"
    );
  }
  if (
    input.recentFailures !== undefined &&
    !isNonNegativeInteger(input.recentFailures)
  ) {
    throw invalidReasoningInput(
      "mode evaluation input.recentFailures is invalid"
    );
  }
  if (
    input.suggestedMode !== undefined &&
    !isReasoningMode(input.suggestedMode)
  ) {
    throw invalidReasoningInput(
      "mode evaluation input.suggestedMode is invalid"
    );
  }
  if (
    input.suggestionSource !== undefined &&
    (typeof input.suggestionSource !== "string" ||
      !SUGGESTION_SOURCE_SET.has(input.suggestionSource))
  ) {
    throw invalidReasoningInput(
      "mode evaluation input.suggestionSource is invalid"
    );
  }
  if (
    input.suggestionReason !== undefined &&
    !isNonEmptyString(input.suggestionReason)
  ) {
    throw invalidReasoningInput(
      "mode evaluation input.suggestionReason must be a non-empty string"
    );
  }
  if (
    input.budgetPressure !== undefined &&
    typeof input.budgetPressure !== "boolean"
  ) {
    throw invalidReasoningInput(
      "mode evaluation input.budgetPressure must be a boolean"
    );
  }
  // The trigger is carried for correlation only. P4 intentionally validates
  // its shape without parsing event names or payloads.
  if (
    input.trigger !== undefined &&
    (!isRecord(input.trigger) || !isNonEmptyString(input.trigger.type))
  ) {
    throw invalidReasoningInput("mode evaluation input.trigger is invalid");
  }

  return {
    currentMode: input.currentMode,
    ...(input.trigger === undefined
      ? {}
      : { trigger: input.trigger as ModeEvaluationInput["trigger"] }),
    ...(input.progressStatus === undefined
      ? {}
      : { progressStatus: input.progressStatus as ProgressStatus }),
    ...(input.recentFailures === undefined
      ? {}
      : { recentFailures: input.recentFailures }),
    ...(input.suggestedMode === undefined
      ? {}
      : { suggestedMode: input.suggestedMode }),
    ...(input.suggestionSource === undefined
      ? {}
      : { suggestionSource: input.suggestionSource as ModeSuggestionSource }),
    ...(input.suggestionReason === undefined
      ? {}
      : { suggestionReason: input.suggestionReason }),
    ...(input.budgetPressure === undefined
      ? {}
      : { budgetPressure: input.budgetPressure }),
  };
}

interface UpgradeAttempt {
  allowed: boolean;
  reason: string;
}

const SUGGESTION_METADATA = {
  agent: { decisionSource: "agent_request", description: "agent request" },
  event: {
    decisionSource: "event_suggestion",
    description: "event suggestion",
  },
  runtime: { decisionSource: "runtime", description: "runtime request" },
  manual: { decisionSource: "manual", description: "manual request" },
} as const satisfies Record<
  ModeSuggestionSource,
  { decisionSource: ModeDecisionSource; description: string }
>;

const UNATTRIBUTED_SUGGESTION = {
  decisionSource: "policy",
  description: "unattributed suggestion",
} as const;

export function createDefaultModePolicy(
  options: DefaultModePolicyOptions = {}
): ModePolicy {
  if (!isRecord(options)) {
    throw invalidReasoningInput("policy options must be an object");
  }
  const failureThreshold =
    options.failureThreshold === undefined
      ? DEFAULT_MODE_POLICY_OPTIONS.failureThreshold
      : options.failureThreshold;
  const honorAgentRequest =
    options.honorAgentRequest === undefined
      ? DEFAULT_MODE_POLICY_OPTIONS.honorAgentRequest
      : options.honorAgentRequest;
  const honorEventSuggestion =
    options.honorEventSuggestion === undefined
      ? DEFAULT_MODE_POLICY_OPTIONS.honorEventSuggestion
      : options.honorEventSuggestion;
  const deescalateOnCompletion =
    options.deescalateOnCompletion === undefined
      ? DEFAULT_MODE_POLICY_OPTIONS.deescalateOnCompletion
      : options.deescalateOnCompletion;

  if (!isPositiveInteger(failureThreshold)) {
    throw invalidReasoningInput("failureThreshold must be a positive integer");
  }
  for (const [field, value] of [
    ["honorAgentRequest", honorAgentRequest],
    ["honorEventSuggestion", honorEventSuggestion],
    ["deescalateOnCompletion", deescalateOnCompletion],
  ] as const) {
    if (typeof value !== "boolean") {
      throw invalidReasoningInput(`${field} must be a boolean`);
    }
  }

  return {
    evaluate(rawInput) {
      const input = validateModeEvaluationInput(rawInput);
      const currentMode = input.currentMode;
      const failuresReached =
        input.recentFailures !== undefined &&
        input.recentFailures >= failureThreshold;
      const stalled = input.progressStatus === "stalled";
      const phaseCompleted = input.progressStatus === "completed";

      const keep = (
        reason: string,
        source: ModeDecisionSource = "policy"
      ): ModeDecision => ({
        mode: currentMode,
        previousMode: currentMode,
        changed: false,
        reason,
        source,
      });

      const change = (
        mode: ReasoningMode,
        reason: string,
        source: ModeDecisionSource
      ): ModeDecision => ({
        mode,
        previousMode: currentMode,
        changed: mode !== currentMode,
        reason,
        source,
      });

      const upgradeAttempt = (): UpgradeAttempt => {
        if (input.budgetPressure === true) {
          return {
            allowed: false,
            reason: "budget pressure blocks an upgrade to deliberate mode",
          };
        }
        if (stalled) {
          return {
            allowed: true,
            reason: "current decision phase is stalled",
          };
        }
        if (failuresReached) {
          return {
            allowed: true,
            reason: `${String(input.recentFailures)} consecutive failures reached the threshold`,
          };
        }
        return {
          allowed: false,
          reason: "no stalled progress or repeated failures",
        };
      };

      const suggestedMode = input.suggestedMode;
      if (suggestedMode === undefined) {
        if (currentMode === "fast") {
          const upgrade = upgradeAttempt();
          return upgrade.allowed
            ? change("deliberate", upgrade.reason, "policy")
            : keep(upgrade.reason);
        }
        if (phaseCompleted) {
          return deescalateOnCompletion
            ? change(
                "fast",
                "current decision phase completed",
                "policy"
              )
            : keep("de-escalation on completion is disabled");
        }
        return keep("current decision phase has not completed");
      }

      const suggestionSource = input.suggestionSource;
      const suggestionMeta =
        suggestionSource === undefined
          ? UNATTRIBUTED_SUGGESTION
          : SUGGESTION_METADATA[suggestionSource];
      const decisionSource = suggestionMeta.decisionSource;
      const suggestionDescription = suggestionMeta.description;

      if (suggestedMode === currentMode) {
        return keep(`already in ${currentMode} mode`, decisionSource);
      }

      const reason =
        input.suggestionReason ??
        `${suggestionDescription}: use ${suggestedMode} mode`;

      if (suggestionSource === "manual" || suggestionSource === "runtime") {
        return change(suggestedMode, reason, suggestionSource);
      }

      if (suggestionSource === "agent") {
        if (!honorAgentRequest) {
          return keep("agent mode requests are not honored by policy");
        }
        if (suggestedMode === "deliberate" && input.budgetPressure === true) {
          return keep(
            "agent requested deliberate mode under budget pressure",
            "agent_request"
          );
        }
        return change(suggestedMode, reason, "agent_request");
      }

      // An event suggestion and an unattributed suggestion are both
      // non-explicit; neither may force an upgrade without general evidence.
      if (!honorEventSuggestion) {
        return keep(
          suggestionSource === "event"
            ? "event mode suggestions are not honored by policy"
            : "unattributed mode suggestions are not honored by policy",
          decisionSource
        );
      }

      if (suggestedMode === "deliberate") {
        const upgrade = upgradeAttempt();
        return upgrade.allowed
          ? change("deliberate", upgrade.reason, decisionSource)
          : keep(upgrade.reason, decisionSource);
      }

      if (currentMode === "deliberate" && phaseCompleted) {
        return deescalateOnCompletion
          ? change(
              "fast",
              `${suggestionDescription} after the current decision phase completed`,
              decisionSource
            )
          : keep("de-escalation on completion is disabled", decisionSource);
      }
      return keep(
        "fast mode requires the current decision phase to complete",
        decisionSource
      );
    },
  };
}

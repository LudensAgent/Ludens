import { isNonNegativeInteger } from "@ludensagent/core/protocol/guards.ts";

/**
 * Resolves the transcript portion of the history watermarks after accounting
 * for Active Context items. Both the request build and the projection plan
 * use this rule so they read the same range. Values are clamped: a history
 * budget smaller than the active items still reads at least one message.
 */
export function resolveWatermarks(
  maxHistoryMessages: number,
  historyRetainMessages: number | undefined,
  activeItems = 0
): { high: number; low: number } {
  const requestedHigh = maxHistoryMessages;
  const requestedLow = historyRetainMessages ?? maxHistoryMessages;
  return {
    high: Math.max(1, requestedHigh - activeItems),
    // Keep at least one transcript message readable. A zero low watermark
    // would make the block window point past the last sequence.
    low: Math.max(1, requestedLow - activeItems),
  };
}

/**
 * Validates the C2 profile fields once. Callers map the returned issue into
 * their own error type. Returns undefined when both fields are valid.
 */
export function contextProfileFieldIssue(
  profile: Record<string, unknown>
): string | undefined {
  const maxHistoryMessages = profile.maxHistoryMessages;
  const historyRetainMessages = profile.historyRetainMessages;
  if (historyRetainMessages !== undefined) {
    if (
      !isNonNegativeInteger(historyRetainMessages) ||
      !isNonNegativeInteger(maxHistoryMessages) ||
      historyRetainMessages > maxHistoryMessages
    ) {
      return "historyRetainMessages must be a non-negative integer no greater than maxHistoryMessages";
    }
  }
  const tailBudgetRatio = profile.tailBudgetRatio;
  if (
    tailBudgetRatio !== undefined &&
    (typeof tailBudgetRatio !== "number" ||
      !Number.isFinite(tailBudgetRatio) ||
      tailBudgetRatio <= 0 ||
      tailBudgetRatio > 1)
  ) {
    return "tailBudgetRatio must be a number in (0, 1]";
  }
  return undefined;
}

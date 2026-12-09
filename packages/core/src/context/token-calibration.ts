import type {
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";

/** Per-session correction for the character-class token estimator. */
export interface TokenCalibrator {
  factor(sessionId: SessionId): number;
  observe(input: {
    sessionId: SessionId;
    estimatedInputTokens: number;
    reportedInputTokens: number;
  }): void;
}

export interface TokenCalibratorOptions {
  /** Sessions kept before evicting the least recently used one. */
  maxSessions?: number;
  /** Exponential moving-average weight for new observations. */
  smoothing?: number;
  /** Lower bound; prevents aggressive under-estimation while correcting systematic over-estimation. */
  minFactor?: number;
  /** Upper bound for upward correction. */
  maxFactor?: number;
  /** Ignore observations below this provider-reported input size. */
  minReportedTokens?: number;
  /** Ignore observations below this estimated input size. */
  minEstimatedTokens?: number;
}

const DEFAULT_OPTIONS = {
  maxSessions: 64,
  smoothing: 0.25,
  minFactor: 0.5,
  maxFactor: 4,
  minReportedTokens: 1_000,
  minEstimatedTokens: 500,
} as const;

interface SessionCalibration {
  factor: number;
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

function boundedNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number
): number {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
    ? value
    : fallback;
}

/**
 * Learns how the character-class estimate compares to provider-reported input
 * tokens. The factor starts at 1 and converges within `[minFactor, maxFactor]`
 * so both under-estimation and systematic over-estimation self-correct. Tiny
 * prompts are ignored because fixed overhead dominates their ratio.
 */
export function createTokenCalibrator(
  options: TokenCalibratorOptions = {}
): TokenCalibrator {
  const maxSessions = positiveInteger(
    options.maxSessions,
    DEFAULT_OPTIONS.maxSessions
  );
  const smoothing = boundedNumber(
    options.smoothing,
    DEFAULT_OPTIONS.smoothing,
    0.01,
    1
  );
  const minFactor = boundedNumber(
    options.minFactor,
    DEFAULT_OPTIONS.minFactor,
    0.25,
    1
  );
  const maxFactor = boundedNumber(
    options.maxFactor,
    DEFAULT_OPTIONS.maxFactor,
    1,
    64
  );
  const minReportedTokens = positiveInteger(
    options.minReportedTokens,
    DEFAULT_OPTIONS.minReportedTokens
  );
  const minEstimatedTokens = positiveInteger(
    options.minEstimatedTokens,
    DEFAULT_OPTIONS.minEstimatedTokens
  );
  const sessions = new Map<SessionId, SessionCalibration>();

  const remember = (
    sessionId: SessionId,
    calibration: SessionCalibration
  ): void => {
    if (!sessions.has(sessionId) && sessions.size >= maxSessions) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) {
        sessions.delete(oldest);
      }
    }
    sessions.delete(sessionId);
    sessions.set(sessionId, calibration);
  };

  return {
    factor(sessionId) {
      const calibration = sessions.get(sessionId);
      if (calibration === undefined) {
        return 1;
      }
      remember(sessionId, calibration);
      return calibration.factor;
    },

    observe(input) {
      const { sessionId, estimatedInputTokens, reportedInputTokens } = input;
      if (
        !Number.isFinite(estimatedInputTokens) ||
        !Number.isFinite(reportedInputTokens) ||
        estimatedInputTokens < minEstimatedTokens ||
        reportedInputTokens < minReportedTokens
      ) {
        return;
      }
      const ratio = Math.min(
        maxFactor,
        Math.max(minFactor, reportedInputTokens / estimatedInputTokens)
      );
      const current = sessions.get(sessionId);
      if (current === undefined) {
        remember(sessionId, { factor: ratio });
        return;
      }
      const factor =
        current.factor * (1 - smoothing) + ratio * smoothing;
      remember(sessionId, {
        factor: Math.min(maxFactor, Math.max(minFactor, factor)),
      });
    },
  };
}

/**
 * Wraps an estimator with a positive calibration factor. A factor of 1 (or any
 * non-positive / non-finite value) returns the original instance unchanged.
 */
export function scaleTokenEstimator(
  base: TokenEstimator,
  factor: number
): TokenEstimator {
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) {
    return base;
  }
  const scale = (value: number): number =>
    value <= 0 ? 0 : Math.max(1, Math.ceil(value * factor));
  return {
    estimateText: (text, model) => scale(base.estimateText(text, model)),
    estimateMessage: (message, model) =>
      scale(base.estimateMessage(message, model)),
    estimateTool: (definition, model) =>
      scale(base.estimateTool(definition, model)),
  };
}

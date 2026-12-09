import type { TokenUsage } from "@ludensagent/core/protocol/model.ts";
import type {
  ExternalExecutionId,
  RunId,
  SessionId,
} from "@ludensagent/core/protocol/ids.ts";

export const METRIC_KINDS = [
  "model",
  "tool_batch",
  "tool_handler",
  "context_build",
  "context_state",
  "compaction",
  "research",
] as const;

export type MetricKind = (typeof METRIC_KINDS)[number];

export const METRIC_OUTCOMES = [
  "success",
  "error",
  "cancelled",
  "rejected",
] as const;

export type MetricOutcome = (typeof METRIC_OUTCOMES)[number];

export type MetricScope = "main" | "subagent";

/**
 * One observed runtime operation. A fact is a measurement, never a budget
 * decision or a retry trigger.
 *
 * `counts` is a bounded status/item distribution for tool and context facts.
 * `estimatedInputTokens` and `truncated` are context-build diagnostics; they
 * are estimates and must not be presented as provider-reported usage.
 */
export interface RuntimeMetricFact {
  /**
   * Stable for one logical operation. A genuinely new attempt must use a new
   * operation/attempt pair; re-observing the same pair is treated as a
   * duplicate installation and is not aggregated twice.
   */
  operationId: string;
  attemptId: string;
  kind: MetricKind;
  scope: MetricScope;
  ownerSessionId: SessionId;
  sessionId: SessionId;
  runId?: RunId;
  taskId?: ExternalExecutionId;
  durationMs?: number;
  outcome: MetricOutcome;
  usage?: TokenUsage;
  counts?: Readonly<Record<string, number>>;
  estimatedInputTokens?: number;
  truncated?: boolean;
  /** Context-build provider completeness; absent for other kinds. */
  completeness?: "complete" | "partial";
}

/**
 * Token totals are sums of provider-reported values only. When
 * callsWithoutUsage is non-zero, the totals are incomplete, not zero-cost.
 */
export interface UsageAggregate {
  reportedInputTokens: number;
  reportedOutputTokens: number;
  reportedCacheReadTokens: number;
  reportedCacheMissTokens: number;
  reportedCacheWriteTokens: number;
  callsWithUsage: number;
  callsWithoutUsage: number;
  callsWithCacheUsage: number;
  callsWithCacheMissUsage: number;
  callsWithCacheWriteUsage: number;
  totalCalls: number;
}

export interface OutcomeCounts {
  success: number;
  error: number;
  cancelled: number;
  rejected: number;
}

/**
 * Percentiles are omitted until `minPercentileSamples` observations exist, so
 * a tiny sample cannot look like a precise distribution.
 */
export interface DurationSummary {
  /** Facts that supplied a duration. */
  count: number;
  totalMs: number;
  minMs?: number;
  maxMs?: number;
  p50Ms?: number;
  p95Ms?: number;
  sampleCount: number;
}

export interface KindSummary {
  /** True when at least one fact for this kind was recorded. */
  observed: boolean;
  calls: number;
  outcomes: OutcomeCounts;
  duration: DurationSummary;
  counts?: Record<string, number>;
  /** Sum of per-build estimates; not comparable with provider usage totals. */
  estimatedInputTokensTotal?: number;
  truncatedCount: number;
  partialCount: number;
}

export interface MetricsTotals {
  facts: number;
  invalid: number;
  duplicates: number;
}

export interface MetricsSnapshot {
  generatedAt: number;
  totals: MetricsTotals;
  usage: UsageAggregate;
  byKind: Record<MetricKind, KindSummary>;
}

export type MetricsRecordResult =
  | { accepted: true }
  | { accepted: false; reason: "duplicate" | "invalid" };

export interface MetricsDiagnostic {
  kind: "duplicate" | "invalid_metric" | "count_limit";
  operationId?: string;
  attemptId?: string;
  reason: string;
}

export interface MetricsCollector {
  /** Synchronous, bounded, and never throws for malformed caller data. */
  record(fact: RuntimeMetricFact): MetricsRecordResult;

  /** Defensive copy; repeated calls do not share mutable aggregates. */
  snapshot(): MetricsSnapshot;

  reset(): void;
}

export interface MetricsCollectorOptions {
  /** Bounded dedupe window for operationId/attemptId pairs. */
  maxDedupeKeys?: number;
  /** Bounded duration samples retained per kind. */
  maxDurationSamples?: number;
  /** Below this count, p50/p95 are omitted. */
  minPercentileSamples?: number;
  /** Lifetime cap on distinct count labels retained per kind. */
  maxCountKeys?: number;
  /** Wall clock used for snapshot timestamps only. */
  clock?: () => number;
  /** Diagnostic sink; its own failures never escape. */
  onDiagnostic?: (diagnostic: MetricsDiagnostic) => void;
}

export const DEFAULT_MAX_DEDUPE_KEYS = 4_096;
export const DEFAULT_MAX_DURATION_SAMPLES = 256;
export const DEFAULT_MIN_PERCENTILE_SAMPLES = 20;
export const DEFAULT_MAX_COUNT_KEYS = 32;

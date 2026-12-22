import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import {
  DEFAULT_MAX_COUNT_KEYS,
  DEFAULT_MAX_DEDUPE_KEYS,
  DEFAULT_MAX_DURATION_SAMPLES,
  DEFAULT_MIN_PERCENTILE_SAMPLES,
  METRIC_KINDS,
  METRIC_OUTCOMES,
  type DurationSummary,
  type KindSummary,
  type MetricKind,
  type MetricOutcome,
  type MetricsCollector,
  type MetricsCollectorOptions,
  type MetricsDiagnostic,
  type MetricsRecordResult,
  type MetricsSnapshot,
  type RuntimeMetricFact,
  type UsageAggregate,
} from "@ludensagent/core/metrics/types.ts";
import type { TokenUsage } from "@ludensagent/core/protocol/model.ts";

const MAX_ID_CHARS = 256;
const MAX_CODE_CHARS = 64;
const MAX_COUNT_KEYS = 16;
const CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const METRIC_KIND_SET: ReadonlySet<string> = new Set(METRIC_KINDS);
const METRIC_OUTCOME_SET: ReadonlySet<string> = new Set(METRIC_OUTCOMES);
const TOKEN_KEYS: ReadonlySet<string> = new Set([
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheMissTokens",
  "cacheWriteTokens",
  "reasoningTokens",
]);

interface ResolvedOptions {
  maxDedupeKeys: number;
  maxDurationSamples: number;
  minPercentileSamples: number;
  maxCountKeys: number;
  clock: () => number;
  onDiagnostic?: (diagnostic: MetricsDiagnostic) => void;
}

interface KindState {
  calls: number;
  outcomes: Record<MetricOutcome, number>;
  durationCount: number;
  totalMs: number;
  minMs?: number;
  maxMs?: number;
  samples: number[];
  counts: Map<string, number>;
  estimatedInputTokenFacts: number;
  estimatedInputTokensTotal: number;
  truncatedCount: number;
  partialCount: number;
}

function resolveOptions(input: unknown): ResolvedOptions {
  if (input === undefined) {
    return {
      maxDedupeKeys: DEFAULT_MAX_DEDUPE_KEYS,
      maxDurationSamples: DEFAULT_MAX_DURATION_SAMPLES,
      minPercentileSamples: DEFAULT_MIN_PERCENTILE_SAMPLES,
      maxCountKeys: DEFAULT_MAX_COUNT_KEYS,
      clock: Date.now,
    };
  }
  if (!isRecord(input)) {
    throw new TypeError("metrics collector options must be an object");
  }
  const readPositive = (field: string, fallback: number): number => {
    const value = input[field];
    if (value === undefined) {
      return fallback;
    }
    if (!isPositiveInteger(value)) {
      throw new RangeError(`${field} must be a positive integer`);
    }
    return value;
  };
  const clock = input.clock;
  if (clock !== undefined && typeof clock !== "function") {
    throw new TypeError("clock must be a function");
  }
  const onDiagnostic = input.onDiagnostic as
    | ((diagnostic: MetricsDiagnostic) => void)
    | undefined;
  if (onDiagnostic !== undefined && typeof onDiagnostic !== "function") {
    throw new TypeError("onDiagnostic must be a function");
  }
  return {
    maxDedupeKeys: readPositive(
      "maxDedupeKeys",
      DEFAULT_MAX_DEDUPE_KEYS
    ),
    maxDurationSamples: readPositive(
      "maxDurationSamples",
      DEFAULT_MAX_DURATION_SAMPLES
    ),
    minPercentileSamples: readPositive(
      "minPercentileSamples",
      DEFAULT_MIN_PERCENTILE_SAMPLES
    ),
    maxCountKeys: readPositive(
      "maxCountKeys",
      DEFAULT_MAX_COUNT_KEYS
    ),
    clock: (clock as (() => number) | undefined) ?? Date.now,
    ...(onDiagnostic === undefined ? {} : { onDiagnostic }),
  };
}

function boundedId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_CHARS
  );
}

function validCode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_CODE_CHARS &&
    CODE_PATTERN.test(value)
  );
}

function validDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeUsage(value: unknown): TokenUsage | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!TOKEN_KEYS.has(key)) {
      return undefined;
    }
  }
  if (
    !isNonNegativeInteger(value.inputTokens) ||
    !isNonNegativeInteger(value.outputTokens) ||
    !isNonNegativeInteger(value.totalTokens) ||
    (value.cacheReadTokens !== undefined &&
      !isNonNegativeInteger(value.cacheReadTokens)) ||
    (value.cacheMissTokens !== undefined &&
      !isNonNegativeInteger(value.cacheMissTokens)) ||
    (value.cacheWriteTokens !== undefined &&
      !isNonNegativeInteger(value.cacheWriteTokens)) ||
    (value.reasoningTokens !== undefined &&
      !isNonNegativeInteger(value.reasoningTokens))
  ) {
    return undefined;
  }
  return {
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    totalTokens: value.totalTokens,
    ...(value.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens: value.cacheReadTokens }),
    ...(value.cacheMissTokens === undefined
      ? {}
      : { cacheMissTokens: value.cacheMissTokens }),
    ...(value.cacheWriteTokens === undefined
      ? {}
      : { cacheWriteTokens: value.cacheWriteTokens }),
    ...(value.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: value.reasoningTokens }),
  };
}

function normalizeCounts(
  value: unknown
): Record<string, number> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_COUNT_KEYS) {
    return undefined;
  }
  const copy: Record<string, number> = {};
  for (const [key, count] of entries) {
    if (!validCode(key) || !isNonNegativeInteger(count)) {
      return undefined;
    }
    copy[key] = count;
  }
  return copy;
}

function normalizeFact(input: unknown): RuntimeMetricFact | undefined {
  if (!isRecord(input)) {
    return undefined;
  }
  if (!boundedId(input.operationId) || !boundedId(input.attemptId)) {
    return undefined;
  }
  if (typeof input.kind !== "string" || !METRIC_KIND_SET.has(input.kind)) {
    return undefined;
  }
  if (typeof input.outcome !== "string" || !METRIC_OUTCOME_SET.has(input.outcome)) {
    return undefined;
  }
  if (input.scope !== "main" && input.scope !== "subagent") {
    return undefined;
  }
  if (
    !boundedId(input.ownerSessionId) ||
    !boundedId(input.sessionId)
  ) {
    return undefined;
  }
  if (input.runId !== undefined && !boundedId(input.runId)) {
    return undefined;
  }
  if (input.taskId !== undefined && !boundedId(input.taskId)) {
    return undefined;
  }
  const runId = input.runId as string | undefined;
  const taskId = input.taskId as string | undefined;
  if (input.durationMs !== undefined && !validDuration(input.durationMs)) {
    return undefined;
  }
  const usage =
    input.usage === undefined ? undefined : normalizeUsage(input.usage);
  if (input.usage !== undefined && usage === undefined) {
    return undefined;
  }
  const counts =
    input.counts === undefined ? undefined : normalizeCounts(input.counts);
  if (input.counts !== undefined && counts === undefined) {
    return undefined;
  }
  if (
    input.estimatedInputTokens !== undefined &&
    !isNonNegativeInteger(input.estimatedInputTokens)
  ) {
    return undefined;
  }
  if (input.truncated !== undefined && typeof input.truncated !== "boolean") {
    return undefined;
  }
  if (
    input.completeness !== undefined &&
    input.completeness !== "complete" &&
    input.completeness !== "partial"
  ) {
    return undefined;
  }

  return {
    operationId: input.operationId,
    attemptId: input.attemptId,
    kind: input.kind as MetricKind,
    scope: input.scope,
    ownerSessionId: input.ownerSessionId,
    sessionId: input.sessionId,
    ...(runId === undefined ? {} : { runId }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(input.durationMs === undefined
      ? {}
      : { durationMs: input.durationMs }),
    outcome: input.outcome as MetricOutcome,
    ...(usage === undefined ? {} : { usage }),
    ...(counts === undefined ? {} : { counts }),
    ...(input.estimatedInputTokens === undefined
      ? {}
      : { estimatedInputTokens: input.estimatedInputTokens }),
    ...(input.truncated === undefined
      ? {}
      : { truncated: input.truncated }),
    ...(input.completeness === undefined
      ? {}
      : { completeness: input.completeness }),
  };
}

function emptyOutcomes(): Record<MetricOutcome, number> {
  return { success: 0, error: 0, cancelled: 0, rejected: 0 };
}

function emptyKindState(): KindState {
  return {
    calls: 0,
    outcomes: emptyOutcomes(),
    durationCount: 0,
    totalMs: 0,
    samples: [],
    counts: new Map(),
    estimatedInputTokenFacts: 0,
    estimatedInputTokensTotal: 0,
    truncatedCount: 0,
    partialCount: 0,
  };
}

function emptyUsage(): UsageAggregate {
  return {
    reportedInputTokens: 0,
    reportedOutputTokens: 0,
    reportedCacheReadTokens: 0,
    reportedCacheMissTokens: 0,
    reportedCacheWriteTokens: 0,
    callsWithUsage: 0,
    callsWithoutUsage: 0,
    callsWithCacheUsage: 0,
    callsWithCacheMissUsage: 0,
    callsWithCacheWriteUsage: 0,
    totalCalls: 0,
  };
}

function nearestRank(sorted: readonly number[], percentile: number): number {
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(percentile * sorted.length) - 1)
  );
  return sorted[index];
}

function durationSummary(
  state: KindState,
  minPercentileSamples: number
): DurationSummary {
  if (state.durationCount === 0) {
    return { count: 0, totalMs: 0, sampleCount: 0 };
  }
  const sorted = [...state.samples].sort((left, right) => left - right);
  const enoughSamples = sorted.length >= minPercentileSamples;
  return {
    count: state.durationCount,
    totalMs: state.totalMs,
    ...(state.minMs === undefined ? {} : { minMs: state.minMs }),
    ...(state.maxMs === undefined ? {} : { maxMs: state.maxMs }),
    ...(enoughSamples
      ? {
          p50Ms: nearestRank(sorted, 0.5),
          p95Ms: nearestRank(sorted, 0.95),
        }
      : {}),
    sampleCount: sorted.length,
  };
}

function kindSummary(
  state: KindState,
  minPercentileSamples: number
): KindSummary {
  return {
    observed: state.calls > 0,
    calls: state.calls,
    outcomes: { ...state.outcomes },
    duration: durationSummary(state, minPercentileSamples),
    ...(state.counts.size === 0
      ? {}
      : { counts: Object.fromEntries(state.counts) }),
    ...(state.estimatedInputTokenFacts === 0
      ? {}
      : { estimatedInputTokensTotal: state.estimatedInputTokensTotal }),
    truncatedCount: state.truncatedCount,
    partialCount: state.partialCount,
  };
}

/**
 * Bounded in-memory metrics. It aggregates facts only; it never stores
 * prompts, tool arguments, documents, raw provider responses, or errors.
 * Duplicate operationId/attemptId pairs inside the dedupe window are rejected
 * so a double-installed decorator cannot double-count.
 */
export function createMetricsCollector(
  input?: MetricsCollectorOptions
): MetricsCollector {
  const options = resolveOptions(input);
  const states = new Map<MetricKind, KindState>();
  const dedupe = new Set<string>();
  let usage = emptyUsage();
  let facts = 0;
  let invalid = 0;
  let duplicates = 0;

  const stateOf = (kind: MetricKind): KindState => {
    const existing = states.get(kind);
    if (existing !== undefined) {
      return existing;
    }
    const created = emptyKindState();
    states.set(kind, created);
    return created;
  };

  const diagnose = (diagnostic: MetricsDiagnostic): void => {
    const sink = options.onDiagnostic;
    if (sink === undefined) {
      return;
    }
    try {
      sink(diagnostic);
    } catch {
      // Diagnostics never change a measurement outcome.
    }
  };

  const aggregate = (fact: RuntimeMetricFact): void => {
    const state = stateOf(fact.kind);
    state.calls += 1;
    state.outcomes[fact.outcome] += 1;

    if (fact.durationMs !== undefined) {
      state.durationCount += 1;
      state.totalMs += fact.durationMs;
      state.minMs =
        state.minMs === undefined
          ? fact.durationMs
          : Math.min(state.minMs, fact.durationMs);
      state.maxMs =
        state.maxMs === undefined
          ? fact.durationMs
          : Math.max(state.maxMs, fact.durationMs);
      state.samples.push(fact.durationMs);
      if (state.samples.length > options.maxDurationSamples) {
        state.samples.shift();
      }
    }

    for (const [key, count] of Object.entries(fact.counts ?? {})) {
      if (
        !state.counts.has(key) &&
        state.counts.size >= options.maxCountKeys
      ) {
        diagnose({
          kind: "count_limit",
          operationId: fact.operationId,
          attemptId: fact.attemptId,
          reason: `distinct count keys exceed ${options.maxCountKeys}`,
        });
        continue;
      }
      state.counts.set(key, (state.counts.get(key) ?? 0) + count);
    }
    if (fact.estimatedInputTokens !== undefined) {
      state.estimatedInputTokenFacts += 1;
      state.estimatedInputTokensTotal += fact.estimatedInputTokens;
    }
    if (fact.truncated === true) {
      state.truncatedCount += 1;
    }
    if (fact.completeness === "partial") {
      state.partialCount += 1;
    }

    if (fact.kind === "model") {
      usage.totalCalls += 1;
      if (fact.usage === undefined) {
        usage.callsWithoutUsage += 1;
        return;
      }
      usage.callsWithUsage += 1;
      usage.reportedInputTokens += fact.usage.inputTokens;
      usage.reportedOutputTokens += fact.usage.outputTokens;
      if (fact.usage.cacheReadTokens !== undefined) {
        usage.callsWithCacheUsage += 1;
        usage.reportedCacheReadTokens += fact.usage.cacheReadTokens;
      }
      if (fact.usage.cacheMissTokens !== undefined) {
        usage.callsWithCacheMissUsage += 1;
        usage.reportedCacheMissTokens += fact.usage.cacheMissTokens;
      }
      if (fact.usage.cacheWriteTokens !== undefined) {
        usage.callsWithCacheWriteUsage += 1;
        usage.reportedCacheWriteTokens += fact.usage.cacheWriteTokens;
      }
    }
  };

  return {
    record(fact) {
      let normalized: RuntimeMetricFact | undefined;
      try {
        normalized = normalizeFact(fact);
      } catch {
        normalized = undefined;
      }
      if (normalized === undefined) {
        invalid += 1;
        diagnose({
          kind: "invalid_metric",
          reason: "fact is not a valid bounded metric",
        });
        return { accepted: false, reason: "invalid" };
      }

      const key =
        `${normalized.kind}\u0000` +
        `${normalized.operationId}\u0000${normalized.attemptId}`;
      if (dedupe.has(key)) {
        duplicates += 1;
        diagnose({
          kind: "duplicate",
          operationId: normalized.operationId,
          attemptId: normalized.attemptId,
          reason: "operationId/attemptId already recorded",
        });
        return { accepted: false, reason: "duplicate" };
      }
      if (dedupe.size >= options.maxDedupeKeys) {
        const oldest = dedupe.values().next().value;
        if (oldest !== undefined) {
          dedupe.delete(oldest);
        }
      }
      dedupe.add(key);
      aggregate(normalized);
      facts += 1;
      return { accepted: true };
    },

    snapshot(): MetricsSnapshot {
      const byKind = {} as Record<MetricKind, KindSummary>;
      for (const kind of METRIC_KINDS) {
        byKind[kind] = kindSummary(
          states.get(kind) ?? emptyKindState(),
          options.minPercentileSamples
        );
      }
      return {
        generatedAt: options.clock(),
        totals: { facts, invalid, duplicates },
        usage: { ...usage },
        byKind,
      };
    },

    reset() {
      states.clear();
      dedupe.clear();
      usage = emptyUsage();
      facts = 0;
      invalid = 0;
      duplicates = 0;
    },
  };
}

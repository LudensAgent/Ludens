import type { MetricsSnapshot } from "@ludensagent/core/metrics/types.ts";

export const DEFAULT_ADVISOR_MIN_SAMPLES = 20;

export type OptimizationScope =
  | "context"
  | "tools"
  | "cache"
  | "research";

export interface OptimizationCoverage {
  /** Provider-reported usage coverage across model calls, 0..1. */
  modelUsage: number;
  /** Facts that supplied a duration, 0..1. */
  duration: number;
  /** Whether any context build was observed. */
  contextBuild: number;
  /** Whether any per-handler duration was observed. */
  toolHandler: number;
}

export interface OptimizationAdviceEvidence {
  /** The snapshot is cumulative since the last collector reset. */
  window: { kind: "since_reset"; endedAt: number };
  sampleCount: number;
  coverage: OptimizationCoverage;
  metrics: Record<string, number | string>;
}

/**
 * A hypothesis worth checking. It never changes a Profile, tool, cache, or
 * budget, and it is not a measured causal explanation.
 */
export interface OptimizationAdvice {
  id:
    | "context_build_share"
    | "tool_batch_without_handler"
    | "cache_low_hit"
    | "cache_break_attribution"
    | "research_missing_report";
  scope: OptimizationScope;
  hypothesis: string;
  evidence: OptimizationAdviceEvidence;
  applicability: string;
  verification: string;
}

export interface OptimizationDiagnosis {
  status: "ok" | "insufficient_data";
  window: { kind: "since_reset"; endedAt: number };
  sampleCount: number;
  coverage: OptimizationCoverage;
  advice: OptimizationAdvice[];
  /** Measurements that were absent or incomplete; not advice. */
  dataGaps: string[];
}

export interface OptimizationAdvisorOptions {
  /** Minimum facts before any advice is produced. */
  minSamples?: number;
}

const CONTEXT_SHARE = 0.4;
const TOOL_BATCH_SHARE = 0.3;
const CACHE_HIT_SHARE = 0.1;
const RESEARCH_MISSING_REPORT_SHARE = 0.2;

function coverageOf(snapshot: MetricsSnapshot): OptimizationCoverage {
  const durationCount = Object.values(snapshot.byKind).reduce(
    (total, kind) => total + kind.duration.count,
    0
  );
  const model = snapshot.byKind.model;
  return {
    modelUsage:
      model.calls === 0
        ? 0
        : snapshot.usage.callsWithUsage / model.calls,
    duration:
      snapshot.totals.facts === 0
        ? 0
        : durationCount / snapshot.totals.facts,
    contextBuild: snapshot.byKind.context_build.observed ? 1 : 0,
    toolHandler:
      snapshot.byKind.tool_handler.duration.count > 0 ? 1 : 0,
  };
}

function evidence(
  snapshot: MetricsSnapshot,
  coverage: OptimizationCoverage,
  sampleCount: number,
  metrics: Record<string, number | string>
): OptimizationAdviceEvidence {
  return {
    window: { kind: "since_reset", endedAt: snapshot.generatedAt },
    sampleCount,
    coverage: { ...coverage },
    metrics,
  };
}

/**
 * Produces a small, reproducible diagnosis from one metrics snapshot. It is a
 * hypothesis generator, not a tuning system: callers decide whether to run an
 * experiment.
 */
export function diagnoseOptimization(
  snapshot: MetricsSnapshot,
  options: OptimizationAdvisorOptions = {}
): OptimizationDiagnosis {
  const minSamples = options.minSamples ?? DEFAULT_ADVISOR_MIN_SAMPLES;
  if (!Number.isInteger(minSamples) || minSamples <= 0) {
    throw new TypeError("minSamples must be a positive integer");
  }
  const coverage = coverageOf(snapshot);
  const base = {
    window: { kind: "since_reset" as const, endedAt: snapshot.generatedAt },
    sampleCount: snapshot.totals.facts,
    coverage,
  };
  if (snapshot.totals.facts < minSamples) {
    return {
      ...base,
      status: "insufficient_data",
      advice: [],
      dataGaps: ["sample_count_below_minimum"],
    };
  }

  const advice: OptimizationAdvice[] = [];
  const dataGaps: string[] = [];
  const totalDuration = Object.values(snapshot.byKind).reduce(
    (total, kind) => total + kind.duration.totalMs,
    0
  );

  const context = snapshot.byKind.context_build;
  const contextShare =
    totalDuration === 0 ? 0 : context.duration.totalMs / totalDuration;
  if (
    context.duration.count >= minSamples &&
    contextShare >= CONTEXT_SHARE
  ) {
    advice.push({
      id: "context_build_share",
      scope: "context",
      hypothesis:
        "Context build accounts for a large share of measured operation time.",
      evidence: evidence(snapshot, coverage, context.duration.count, {
        contextBuildCount: context.duration.count,
        contextBuildMs: context.duration.totalMs,
        totalDurationMs: totalDuration,
        share: contextShare,
      }),
      applicability:
        "Applies to measured builds in this snapshot; it does not identify a specific slow layer.",
      verification:
        "Compare request/entry counts and repeated reads before and after a bounded experiment; keep the same profile and budgets.",
    });
  }

  const batch = snapshot.byKind.tool_batch;
  const handler = snapshot.byKind.tool_handler;
  const batchShare =
    totalDuration === 0 ? 0 : batch.duration.totalMs / totalDuration;
  if (batch.duration.count >= minSamples && batchShare >= TOOL_BATCH_SHARE) {
    if (handler.duration.count === 0) {
      dataGaps.push("tool_handler_duration_missing");
    } else {
      advice.push({
        id: "tool_batch_without_handler",
        scope: "tools",
        hypothesis:
          "Tool batch time is high; handler work and queueing time are not separated.",
        evidence: evidence(snapshot, coverage, batch.duration.count, {
          batchCount: batch.duration.count,
          batchMs: batch.duration.totalMs,
          handlerCount: handler.duration.count,
          handlerMs: handler.duration.totalMs,
          share: batchShare,
        }),
        applicability:
          "Applies only when handler durations came from the same scenario and configuration.",
        verification:
          "Collect per-handler or queueing measurements in a repeated run before changing concurrency.",
      });
    }
  }

  const usage = snapshot.usage;
  if (snapshot.byKind.model.calls >= minSamples) {
    if (usage.callsWithCacheUsage < usage.totalCalls) {
      dataGaps.push("cache_coverage_incomplete");
    } else if (
      usage.reportedInputTokens > 0 &&
      usage.reportedCacheReadTokens / usage.reportedInputTokens <
        CACHE_HIT_SHARE
    ) {
      advice.push({
        id: "cache_low_hit",
        scope: "cache",
        hypothesis:
          "Provider-reported cache input is a small share of reported input tokens.",
        evidence: evidence(snapshot, coverage, usage.totalCalls, {
          callsWithCacheUsage: usage.callsWithCacheUsage,
          reportedInputTokens: usage.reportedInputTokens,
          reportedCacheReadTokens: usage.reportedCacheReadTokens,
        }),
        applicability:
          "Applies only when every call reported cache fields; absent fields are not zero usage.",
        verification:
          "Check stable prompt prefixes and provider cache semantics before changing prompt construction.",
      });
    }
  }

  // `none` means the request was identical; it is not a cache break and must
  // not dilute the share of segments that actually diverged.
  const breakEntries = Object.entries(
    snapshot.byKind.context_build.counts ?? {}
  )
    .filter(([key]) => key.startsWith("cacheBreak_"))
    .map(([key, count]) => ({
      break: key.slice("cacheBreak_".length),
      count,
    }))
    .filter((entry) => entry.break !== "none");
  const totalBreaks = breakEntries.reduce(
    (total, entry) => total + entry.count,
    0
  );
  if (totalBreaks >= minSamples) {
    const dominant = breakEntries
      .filter((entry) => entry.break !== "tail")
      .sort((left, right) => right.count - left.count)[0];
    const share =
      dominant === undefined ? 0 : dominant.count / totalBreaks;
    if (dominant !== undefined && share >= 0.5) {
      advice.push({
        id: "cache_break_attribution",
        scope: "cache",
        hypothesis:
          "The first divergent request segment is usually a non-tail segment.",
        evidence: evidence(snapshot, coverage, totalBreaks, {
          dominantBreak: dominant.break,
          dominantCount: dominant.count,
          totalBreaks,
          share,
        }),
        applicability:
          "Applies to builds that had a previous request in the same session; tail-only breaks are excluded from the dominant segment.",
        verification:
          "Inspect those builds' cache traces and correlate with model/mindset, tool, projection, or history changes; change one segment at a time and use provider-reported cache tokens.",
      });
    }
  }

  const research = snapshot.byKind.research;
  const missingReport = research.counts?.missing_report ?? 0;
  if (research.calls >= minSamples) {
    if (
      missingReport > 0 &&
      missingReport / research.calls >= RESEARCH_MISSING_REPORT_SHARE
    ) {
      advice.push({
        id: "research_missing_report",
        scope: "research",
        hypothesis:
          "Research tasks frequently end without a structured report.",
        evidence: evidence(snapshot, coverage, research.calls, {
          researchCalls: research.calls,
          missingReport,
        }),
        applicability:
          "Applies to delegated research facts recorded with a missing_report count.",
        verification:
          "Inspect task scope, report schema, and budget in a repeated scenario; do not silently add model rounds.",
      });
    }
  }

  return {
    ...base,
    status: dataGaps.length > 0 ? "insufficient_data" : "ok",
    advice,
    dataGaps,
  };
}

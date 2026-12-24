/**
 * Operator-only per-Session Skill invocation and failure-rate metrics recorder.
 *
 * Mirrors `llm-trace.ts`: collection is opt-in per Session via
 * `debug.skillMetrics`. Recording appends compact JSONL entries on a background
 * serial queue under `sessions/<sessionKey>/skill-metrics/invocations.jsonl`
 * and swallows every I/O error so metrics collection never blocks, delays, or
 * alters Session execution. Reading aggregates persisted records directly from
 * disk without contending with `ExecutionMaterialStore` or `SessionStorage`.
 */

import { createHash, type Hash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { appendFile, mkdir, open, stat, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { SkillIrNode } from "@ludensagent/capabilities/ir/types";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { ToolCall } from "@ludensagent/core/protocol";
import type { RegisteredTool, ToolCallContext } from "@ludensagent/core/tools";
import type { ExecutionMaterial } from "@ludensagent/execution";

export type SkillMetricStatus =
  | "completed"
  | "failed"
  | "rejected"
  | "unknown"
  | "cancelled";

export type SkillMetricSource =
  | "execute"
  | "sequence"
  | "queued"
  | "standing_order";

export interface SkillMetricRecord {
  readonly id: string;
  readonly atMs: number;
  readonly coreSessionId?: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly executionId?: string;
  readonly stepCallId?: string;
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly kind: "base" | "derived" | "unknown";
  readonly source: SkillMetricSource;
  readonly status: SkillMetricStatus;
  readonly durationMs?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly summary?: string;
}

export interface SkillMetricCounts {
  readonly total: number;
  readonly decided: number;
  readonly completed: number;
  readonly failed: number;
  readonly rejected: number;
  readonly unknown: number;
  readonly cancelled: number;
  readonly failureCount: number;
  readonly failureRate: number | null;
}

export interface SkillMetricErrorCount {
  readonly code: string;
  readonly count: number;
}

export interface SkillMetricSkillSummary extends SkillMetricCounts {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly kind: "base" | "derived" | "unknown";
  readonly topErrors: readonly SkillMetricErrorCount[];
  readonly lastInvokedAt: number | null;
  readonly lastFailedAt: number | null;
}

export interface SkillMetricRunSummary extends SkillMetricCounts {
  readonly runId: string;
  readonly firstAtMs: number;
  readonly lastAtMs: number;
  readonly failedSkills: readonly string[];
}

export interface SkillFailedInvocation {
  readonly id: string;
  readonly atMs: number;
  readonly runId?: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly executionId?: string;
  readonly stepCallId?: string;
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly kind: "base" | "derived" | "unknown";
  readonly source: SkillMetricSource;
  readonly status: "failed" | "rejected" | "unknown";
  readonly durationMs?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly summary?: string;
}

export interface SkillMetricsQueryOptions {
  readonly scope?: "all" | "current";
  readonly coreSessionId?: string;
  readonly runId?: string;
  readonly failureLimit?: number;
}

export interface SkillMetricsSnapshot {
  readonly scope: "all" | "current";
  readonly runId: string | null;
  readonly coreSessionId: string | null;
  readonly totalRecorded: number;
  readonly summary: SkillMetricCounts;
  readonly runs: readonly SkillMetricRunSummary[];
  readonly skills: readonly SkillMetricSkillSummary[];
  readonly failures: readonly SkillFailedInvocation[];
}

export interface MaterialOutcomeContext {
  readonly executionId?: string;
  readonly coreSessionId?: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly source?: SkillMetricSource;
  readonly rejected?: { readonly code: string; readonly reason: string };
  /**
   * True when recording completed intermediate steps of an in-flight
   * multi-step execution (such as a sequence) before root completion.
   */
  readonly incremental?: boolean;
}

export interface SkillMetricsRecorderOptions {
  readonly dataDir: string;
  readonly sessionKey: string;
  readonly clock?: () => number;
  readonly maxReadRecords?: number;
}

export interface SkillMetricsRecorder {
  recordInvalidArguments?(
    call: Readonly<ToolCall>,
    context: ToolCallContext,
    message: string,
    resolveSkill?: (identifier: string) => SkillRef | undefined
  ): void;
  record(entries: SkillMetricRecord | readonly SkillMetricRecord[]): void;
  recordMaterial(
    material: ExecutionMaterial,
    context?: MaterialOutcomeContext
  ): void;
  wrapTools(
    tools: readonly RegisteredTool[],
    resolveSkill?: (identifier: string) => SkillRef | undefined
  ): RegisteredTool[];
  flush(): Promise<void>;
  query(options?: SkillMetricsQueryOptions): Promise<SkillMetricsSnapshot>;
}

const VALID_STATUSES = new Set<SkillMetricStatus>([
  "completed",
  "failed",
  "rejected",
  "unknown",
  "cancelled",
]);

const VALID_SOURCES = new Set<SkillMetricSource>([
  "execute",
  "sequence",
  "queued",
  "standing_order",
]);

const VALID_KINDS = new Set<SkillMetricRecord["kind"]>([
  "base",
  "derived",
  "unknown",
]);

const DEFAULT_MAX_READ_RECORDS = 10_000;
const DEFAULT_FAILURE_LIMIT = 200;
const MAX_FAILURE_LIMIT = 500;
const MAX_TEXT_CHARS = 320;
const TOP_ERROR_LIMIT = 5;
const SEQUENCE_ERROR_MATCH =
  /\(step\s+"([^"]+)",\s*skill:\s*([^/\s]+)\/([^@\s)]+)@([^)\s]+)\)/;
const SINGLE_SKILL_MATCH = /\(skill:\s*([^/\s]+)\/([^@\s)]+)@([^)\s]+)\)/;
// Schema validation reports JSON pointers, while Skill diagnostics use steps[i].
const STEP_INDEX_MATCH = /\bsteps(?:\[|\/)(\d+)\b/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length <= MAX_TEXT_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_TEXT_CHARS - 3)}...`;
}

function metricsDir(dataDir: string, sessionKey: string): string {
  return join(dataDir, "sessions", sessionKey, "skill-metrics");
}

function metricsFilePath(dataDir: string, sessionKey: string): string {
  return join(metricsDir(dataDir, sessionKey), "invocations.jsonl");
}

function sanitizeOriginId(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (
    value.startsWith("agent_standing_order:") ||
    value.startsWith("agent_queued_next:")
  ) {
    return undefined;
  }
  return value;
}

function inferMaterialSource(
  material: ExecutionMaterial,
  executionKey: string
): SkillMetricSource {
  const toolCallId = material.origin?.toolCallId ?? "";
  if (
    executionKey.startsWith("standing_") ||
    toolCallId.startsWith("standing:") ||
    toolCallId.startsWith("agent_standing_order:")
  ) {
    return "standing_order";
  }
  if (
    executionKey.startsWith("queued_") ||
    toolCallId.startsWith("queued:")
  ) {
    return "queued";
  }
  if (material.report.root.namespace === "ludens.sequence") {
    return "sequence";
  }
  return "execute";
}

function firstIrCallTarget(node: SkillIrNode): SkillRef | undefined {
  switch (node.type) {
    case "call":
      return node.target;
    case "sequence":
      for (const step of node.steps) {
        const found = firstIrCallTarget(step);
        if (found !== undefined) return found;
      }
      return undefined;
    case "if":
      return (
        firstIrCallTarget(node.then) ??
        (node.else === undefined ? undefined : firstIrCallTarget(node.else)) ??
        (node.unknown === undefined ? undefined : firstIrCallTarget(node.unknown))
      );
    case "foreach":
    case "repeat":
      return firstIrCallTarget(node.body);
  }
}

function resolveRootTarget(material: ExecutionMaterial): {
  readonly ref: Pick<SkillRef, "namespace" | "skillId" | "version">;
  readonly kind: "base" | "derived";
} {
  const root = material.report.root;
  const rootNode = material.description.nodes.find(
    (node) =>
      node.ref.namespace === root.namespace &&
      node.ref.skillId === root.skillId &&
      node.ref.version === root.version &&
      node.ref.contentHash === root.contentHash
  );
  if (root.namespace === "ludens.sequence" && rootNode?.kind === "derived" && rootNode.derived.kind !== "js") {
    const firstTarget = firstIrCallTarget(rootNode.derived.ir.root);
    if (firstTarget !== undefined) {
      const targetNode = material.description.nodes.find(
        (node) =>
          node.ref.namespace === firstTarget.namespace &&
          node.ref.skillId === firstTarget.skillId &&
          node.ref.version === firstTarget.version
      );
      return {
        ref: firstTarget,
        kind: targetNode?.kind ?? "base",
      };
    }
  }
  return {
    ref: root,
    kind: rootNode?.kind ?? "base",
  };
}

/**
 * Pure decomposition of one terminal, `unknown`, or admission-rejected
 * `ExecutionMaterial` into per-Skill invocation metric records.
 */
export function extractMaterialSkillRecords(
  material: ExecutionMaterial,
  context?: MaterialOutcomeContext
): readonly SkillMetricRecord[] {
  const report = material.report;
  const executionKey =
    context?.executionId ??
    (material.executionId !== null && material.executionId.length > 0
      ? material.executionId
      : material.materialRef);
  const coreSessionId = context?.coreSessionId ?? material.sessionId;
  const runId = context?.runId ?? sanitizeOriginId(material.origin?.runId);
  const turnId = context?.turnId ?? sanitizeOriginId(material.origin?.turnId);
  const toolCallId = material.origin?.toolCallId;
  const source = context?.source ?? inferMaterialSource(material, executionKey);
  const endedAt = report.endedAt ?? material.updatedAt;
  const totalDurationMs =
    report.endedAt !== undefined
      ? Math.max(0, report.endedAt - report.startedAt)
      : undefined;

  const baseEnvelope = {
    coreSessionId,
    ...(runId === undefined ? {} : { runId }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(executionKey.startsWith("mat_") ? {} : { executionId: executionKey }),
    source,
  };

  if (context?.rejected !== undefined) {
    const target = resolveRootTarget(material);
    const reason = clipText(context.rejected.reason);
    return [
      {
        ...baseEnvelope,
        id: `${executionKey}:rejected`,
        atMs: endedAt,
        namespace: target.ref.namespace,
        skillId: target.ref.skillId,
        version: target.ref.version,
        kind: target.kind,
        status: "rejected",
        errorCode: context.rejected.code,
        ...(reason === undefined ? {} : { errorMessage: reason, summary: reason }),
      },
    ];
  }

  const incremental = context?.incremental === true;
  if (incremental) {
    const rootNode = material.description.nodes.find(
      (node) =>
        node.ref.namespace === report.root.namespace &&
        node.ref.skillId === report.root.skillId &&
        node.ref.version === report.root.version &&
        node.ref.contentHash === report.root.contentHash
    );
    const rootIsDerived =
      report.root.namespace === "ludens.sequence" ||
      rootNode?.kind === "derived";
    if (report.status !== "running" || !rootIsDerived || report.calls.length === 0) {
      return [];
    }
  } else if (
    report.status !== "completed" &&
    report.status !== "failed" &&
    report.status !== "cancelled" &&
    report.status !== "unknown"
  ) {
    return [];
  }

  if (report.status !== "running" && report.calls.length === 0) {
    const target = resolveRootTarget(material);
    const status: SkillMetricStatus =
      report.status === "failed" && material.program.phase === "admitted"
        ? "rejected"
        : report.status;
    const isProblem =
      status === "failed" || status === "rejected" || status === "unknown";
    const errorMessage = clipText(report.error?.message ?? report.stopReason);
    return [
      {
        ...baseEnvelope,
        id: `${executionKey}:root`,
        atMs: endedAt,
        ...(totalDurationMs === undefined ? {} : { durationMs: totalDurationMs }),
        namespace: target.ref.namespace,
        skillId: target.ref.skillId,
        version: target.ref.version,
        kind: target.kind,
        status,
        ...(isProblem && report.error?.code !== undefined
          ? { errorCode: report.error.code }
          : {}),
        ...(isProblem && errorMessage !== undefined
          ? { errorMessage, summary: errorMessage }
          : {}),
      },
    ];
  }

  const out: SkillMetricRecord[] = [];
  const rootTarget = resolveRootTarget(material);
  if (
    report.status !== "running" &&
    rootTarget.kind === "derived" &&
    report.root.namespace !== "ludens.sequence"
  ) {
    const rootStatus: SkillMetricStatus = report.status;
    const rootProblem =
      rootStatus === "failed" || rootStatus === "unknown";
    const rootMsg = clipText(report.error?.message ?? report.stopReason);
    out.push({
      ...baseEnvelope,
      id: `${executionKey}:derived-root`,
      atMs: endedAt,
      ...(totalDurationMs === undefined ? {} : { durationMs: totalDurationMs }),
      namespace: report.root.namespace,
      skillId: report.root.skillId,
      version: report.root.version,
      kind: "derived",
      status: rootStatus,
      ...(rootProblem && report.error?.code !== undefined
        ? { errorCode: report.error.code }
        : {}),
      ...(rootProblem && rootMsg !== undefined
        ? { errorMessage: rootMsg, summary: rootMsg }
        : {}),
    });
  }

  const singleCallDuration =
    !incremental && report.calls.length === 1 ? totalDurationMs : undefined;

  for (let index = 0; index < report.calls.length; index += 1) {
    const call = report.calls[index]!;
    if (call.ref.namespace === "ludens.sequence") {
      continue;
    }
    const callOut = material.program.calls[call.path];
    const mapped: SkillMetricStatus =
      call.status === "derived" ? "completed" : call.status;
    const status: SkillMetricStatus =
      mapped === "cancelled" && callOut?.effectsKnown === false
        ? "unknown"
        : mapped;
    const isProblem =
      status === "failed" || status === "rejected" || status === "unknown";
    const isLast = !incremental && index === report.calls.length - 1;
    const errorCode = isProblem
      ? callOut?.error?.code ??
        (isLast ? report.error?.code : undefined) ??
        (status === "unknown" ? "operation_unknown" : undefined)
      : undefined;
    const rawMsg = isProblem
      ? callOut?.error?.message ??
        (isLast ? report.error?.message : undefined) ??
        call.summary
      : call.summary;
    const clippedMsg = clipText(rawMsg);
    out.push({
      ...baseEnvelope,
      id: `${executionKey}:call:${call.path}`,
      atMs: call.observedAt ?? endedAt,
      ...(singleCallDuration === undefined
        ? {}
        : { durationMs: singleCallDuration }),
      ...(call.callId !== "root" ? { stepCallId: call.callId } : {}),
      namespace: call.ref.namespace,
      skillId: call.ref.skillId,
      version: call.ref.version,
      kind: call.kind,
      status,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(isProblem && clippedMsg !== undefined
        ? { errorMessage: clippedMsg }
        : {}),
      ...(clippedMsg === undefined ? {} : { summary: clippedMsg }),
    });
  }

  return out;
}

function parseSkillTargetArg(
  raw: unknown,
  errorContent: string,
  resolveSkill?: (identifier: string) => SkillRef | undefined
): {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
} {
  const inlineMatch = SINGLE_SKILL_MATCH.exec(errorContent);
  if (inlineMatch !== null) {
    return {
      namespace: inlineMatch[1]!,
      skillId: inlineMatch[2]!,
      version: inlineMatch[3]!,
    };
  }
  if (isRecord(raw)) {
    const ns = typeof raw.namespace === "string" ? raw.namespace.trim() : "";
    const id = typeof raw.skillId === "string" ? raw.skillId.trim() : "";
    const ver = typeof raw.version === "string" ? raw.version.trim() : "";
    if (id.length > 0) {
      return {
        namespace: ns.length > 0 ? ns : "unresolved",
        skillId: id,
        version: ver.length > 0 ? ver : "unknown",
      };
    }
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      const resolved = resolveSkill?.(trimmed);
      if (resolved !== undefined) {
        return {
          namespace: resolved.namespace,
          skillId: resolved.skillId,
          version: resolved.version,
        };
      }
      const noHash = trimmed.split("#", 2)[0]!;
      const [qualified, ver] = noHash.split("@", 2);
      const slashIdx = qualified!.indexOf("/");
      if (slashIdx > 0) {
        return {
          namespace: qualified!.slice(0, slashIdx),
          skillId: qualified!.slice(slashIdx + 1) || "unknown",
          version: ver && ver.length > 0 ? ver : "unknown",
        };
      }
      return {
        namespace: "unresolved",
        skillId: qualified || "unknown",
        version: ver && ver.length > 0 ? ver : "unknown",
      };
    }
  }
  return { namespace: "unresolved", skillId: "unknown", version: "unknown" };
}

function parseSequenceFailureTarget(
  args: Readonly<Record<string, unknown>>,
  errorContent: string,
  resolveSkill?: (identifier: string) => SkillRef | undefined
): {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly stepCallId?: string;
} {
  const stepMatch = SEQUENCE_ERROR_MATCH.exec(errorContent);
  if (stepMatch !== null) {
    return {
      stepCallId: stepMatch[1]!,
      namespace: stepMatch[2]!,
      skillId: stepMatch[3]!,
      version: stepMatch[4]!,
    };
  }
  if (Array.isArray(args.steps) && args.steps.length > 0) {
    const idxMatch = STEP_INDEX_MATCH.exec(errorContent);
    const parsedIdx =
      idxMatch !== null ? Number.parseInt(idxMatch[1]!, 10) : 0;
    const candidate =
      args.steps[parsedIdx] !== undefined
        ? args.steps[parsedIdx]
        : args.steps[0];
    if (isRecord(candidate)) {
      const rawStepId =
        typeof candidate.id === "string" && candidate.id.trim().length > 0
          ? candidate.id.trim()
          : typeof candidate.callId === "string" &&
              candidate.callId.trim().length > 0
            ? candidate.callId.trim()
            : undefined;
      const target = parseSkillTargetArg(
        candidate.skill,
        errorContent,
        resolveSkill
      );
      return {
        ...target,
        ...(rawStepId === undefined ? {} : { stepCallId: rawStepId }),
      };
    }
  }
  return { namespace: "unresolved", skillId: "sequence", version: "unknown" };
}

interface MutableBucket {
  total: number;
  completed: number;
  failed: number;
  rejected: number;
  unknown: number;
  cancelled: number;
}

function emptyBucket(): MutableBucket {
  return {
    total: 0,
    completed: 0,
    failed: 0,
    rejected: 0,
    unknown: 0,
    cancelled: 0,
  };
}

function addStatus(bucket: MutableBucket, status: SkillMetricStatus): void {
  bucket.total += 1;
  bucket[status] += 1;
}

function finalizeCounts(bucket: MutableBucket): SkillMetricCounts {
  const decided = bucket.completed + bucket.failed + bucket.rejected;
  const failureCount = bucket.failed + bucket.rejected;
  return {
    total: bucket.total,
    decided,
    completed: bucket.completed,
    failed: bucket.failed,
    rejected: bucket.rejected,
    unknown: bucket.unknown,
    cancelled: bucket.cancelled,
    failureCount,
    failureRate: decided > 0 ? failureCount / decided : null,
  };
}

/**
 * Pure aggregation over deduplicated `SkillMetricRecord`s, supporting `all` vs
 * `current` (`coreSessionId`) scope and optional `runId` drill-down while
 * preserving the full per-Run breakdown across the selected scope.
 */
export function aggregateSkillMetrics(
  rawRecords: readonly SkillMetricRecord[],
  options?: SkillMetricsQueryOptions
): SkillMetricsSnapshot {
  const scope = options?.scope ?? "all";
  const coreSessionId = options?.coreSessionId ?? null;
  const targetRunId =
    options?.runId !== undefined && options.runId.length > 0
      ? options.runId
      : null;
  const failureLimit = Math.min(
    MAX_FAILURE_LIMIT,
    Math.max(1, options?.failureLimit ?? DEFAULT_FAILURE_LIMIT)
  );

  // Deduplicate by stable record id while preserving latest observation order
  // so reconciled terminal outcomes supersede earlier `unknown` snapshots.
  const byId = new Map<string, SkillMetricRecord>();
  for (const record of rawRecords) {
    if (byId.has(record.id)) {
      byId.delete(record.id);
    }
    byId.set(record.id, record);
  }
  const deduped = [...byId.values()];

  const scopedRecords =
    scope === "current"
      ? coreSessionId === null
        ? []
        : deduped.filter((entry) => entry.coreSessionId === coreSessionId)
      : deduped;

  // Build per-Run breakdown across the whole selected scope so the UI always
  // displays all Runs even when inspecting a single Run.
  const runMap = new Map<
    string,
    {
      readonly bucket: MutableBucket;
      firstAtMs: number;
      lastAtMs: number;
      readonly failedSkills: Set<string>;
    }
  >();
  for (const entry of scopedRecords) {
    if (entry.runId === undefined || entry.runId.length === 0) continue;
    let group = runMap.get(entry.runId);
    if (group === undefined) {
      group = {
        bucket: emptyBucket(),
        firstAtMs: entry.atMs,
        lastAtMs: entry.atMs,
        failedSkills: new Set<string>(),
      };
      runMap.set(entry.runId, group);
    }
    addStatus(group.bucket, entry.status);
    if (entry.atMs < group.firstAtMs) group.firstAtMs = entry.atMs;
    if (entry.atMs > group.lastAtMs) group.lastAtMs = entry.atMs;
    if (entry.status === "failed" || entry.status === "rejected") {
      group.failedSkills.add(`${entry.namespace}.${entry.skillId}`);
    }
  }

  const runs: SkillMetricRunSummary[] = [...runMap.entries()]
    .map(([runId, group]) => ({
      runId,
      ...finalizeCounts(group.bucket),
      firstAtMs: group.firstAtMs,
      lastAtMs: group.lastAtMs,
      failedSkills: [...group.failedSkills].sort(),
    }))
    .sort((left, right) =>
      right.lastAtMs !== left.lastAtMs
        ? right.lastAtMs - left.lastAtMs
        : left.runId.localeCompare(right.runId)
    );

  const activeRecords =
    targetRunId === null
      ? scopedRecords
      : scopedRecords.filter((entry) => entry.runId === targetRunId);

  const summaryBucket = emptyBucket();
  const skillMap = new Map<
    string,
    {
      readonly namespace: string;
      readonly skillId: string;
      readonly version: string;
      kind: SkillMetricRecord["kind"];
      readonly bucket: MutableBucket;
      readonly errors: Map<string, number>;
      lastInvokedAt: number | null;
      lastFailedAt: number | null;
    }
  >();
  const failedInvocations: { entry: SkillMetricRecord; status: SkillFailedInvocation["status"] }[] = [];

  for (const entry of activeRecords) {
    addStatus(summaryBucket, entry.status);
    const key = `${entry.namespace}/${entry.skillId}@${entry.version}`;
    let skillGroup = skillMap.get(key);
    if (skillGroup === undefined) {
      skillGroup = {
        namespace: entry.namespace,
        skillId: entry.skillId,
        version: entry.version,
        kind: entry.kind,
        bucket: emptyBucket(),
        errors: new Map<string, number>(),
        lastInvokedAt: null,
        lastFailedAt: null,
      };
      skillMap.set(key, skillGroup);
    } else if (skillGroup.kind === "unknown" && entry.kind !== "unknown") {
      skillGroup.kind = entry.kind;
    }
    addStatus(skillGroup.bucket, entry.status);
    if (skillGroup.lastInvokedAt === null || entry.atMs > skillGroup.lastInvokedAt) {
      skillGroup.lastInvokedAt = entry.atMs;
    }
    const isProblem =
      entry.status === "failed" ||
      entry.status === "rejected" ||
      entry.status === "unknown";
    if (isProblem) {
      const code =
        entry.errorCode !== undefined && entry.errorCode.length > 0
          ? entry.errorCode
          : "unspecified";
      skillGroup.errors.set(code, (skillGroup.errors.get(code) ?? 0) + 1);
      if (entry.status === "failed" || entry.status === "rejected") {
        if (skillGroup.lastFailedAt === null || entry.atMs > skillGroup.lastFailedAt) {
          skillGroup.lastFailedAt = entry.atMs;
        }
      }
      failedInvocations.push({ entry, status: entry.status });
    }
  }

  const skills: SkillMetricSkillSummary[] = [...skillMap.values()]
    .map((group) => {
      const counts = finalizeCounts(group.bucket);
      const topErrors: SkillMetricErrorCount[] = [...group.errors.entries()]
        .map(([code, count]) => ({ code, count }))
        .sort((left, right) =>
          right.count !== left.count
            ? right.count - left.count
            : left.code.localeCompare(right.code)
        )
        .slice(0, TOP_ERROR_LIMIT);
      return {
        namespace: group.namespace,
        skillId: group.skillId,
        version: group.version,
        kind: group.kind,
        ...counts,
        topErrors,
        lastInvokedAt: group.lastInvokedAt,
        lastFailedAt: group.lastFailedAt,
      };
    })
    .sort((left, right) => {
      if (right.failureCount !== left.failureCount) {
        return right.failureCount - left.failureCount;
      }
      const leftRate = left.failureRate ?? -1;
      const rightRate = right.failureRate ?? -1;
      if (rightRate !== leftRate) {
        return rightRate - leftRate;
      }
      if (right.total !== left.total) {
        return right.total - left.total;
      }
      return `${left.namespace}.${left.skillId}@${left.version}`.localeCompare(
        `${right.namespace}.${right.skillId}@${right.version}`
      );
    });

  failedInvocations.sort(({ entry: left }, { entry: right }) =>
    right.atMs !== left.atMs
      ? right.atMs - left.atMs
      : left.id.localeCompare(right.id)
  );

  return {
    scope,
    runId: targetRunId,
    coreSessionId,
    totalRecorded: scopedRecords.length,
    summary: finalizeCounts(summaryBucket),
    runs,
    skills,
    failures: failedInvocations.slice(0, failureLimit).map(({ entry, status }) => ({
      id: entry.id,
      atMs: entry.atMs,
      ...(entry.runId === undefined ? {} : { runId: entry.runId }),
      ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
      ...(entry.toolCallId === undefined ? {} : { toolCallId: entry.toolCallId }),
      ...(entry.executionId === undefined ? {} : { executionId: entry.executionId }),
      ...(entry.stepCallId === undefined ? {} : { stepCallId: entry.stepCallId }),
      namespace: entry.namespace,
      skillId: entry.skillId,
      version: entry.version,
      kind: entry.kind,
      source: entry.source,
      status,
      ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      ...(entry.errorCode === undefined ? {} : { errorCode: entry.errorCode }),
      ...(entry.errorMessage === undefined ? {} : { errorMessage: entry.errorMessage }),
      ...(entry.summary === undefined ? {} : { summary: entry.summary }),
    })),
  };
}

function parsePersistedRecord(line: string): SkillMetricRecord | null {
  if (line.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (
    typeof parsed.id !== "string" ||
    parsed.id.length === 0 ||
    typeof parsed.atMs !== "number" ||
    !Number.isFinite(parsed.atMs) ||
    typeof parsed.namespace !== "string" ||
    parsed.namespace.length === 0 ||
    typeof parsed.skillId !== "string" ||
    parsed.skillId.length === 0 ||
    typeof parsed.version !== "string" ||
    parsed.version.length === 0 ||
    typeof parsed.kind !== "string" ||
    !VALID_KINDS.has(parsed.kind as SkillMetricRecord["kind"]) ||
    typeof parsed.source !== "string" ||
    !VALID_SOURCES.has(parsed.source as SkillMetricSource) ||
    typeof parsed.status !== "string" ||
    !VALID_STATUSES.has(parsed.status as SkillMetricStatus)
  ) {
    return null;
  }
  return {
    id: parsed.id,
    atMs: parsed.atMs,
    ...(typeof parsed.coreSessionId === "string"
      ? { coreSessionId: parsed.coreSessionId }
      : {}),
    ...(typeof parsed.runId === "string" ? { runId: parsed.runId } : {}),
    ...(typeof parsed.turnId === "string" ? { turnId: parsed.turnId } : {}),
    ...(typeof parsed.toolCallId === "string"
      ? { toolCallId: parsed.toolCallId }
      : {}),
    ...(typeof parsed.executionId === "string"
      ? { executionId: parsed.executionId }
      : {}),
    ...(typeof parsed.stepCallId === "string"
      ? { stepCallId: parsed.stepCallId }
      : {}),
    namespace: parsed.namespace,
    skillId: parsed.skillId,
    version: parsed.version,
    kind: parsed.kind as SkillMetricRecord["kind"],
    source: parsed.source as SkillMetricSource,
    status: parsed.status as SkillMetricStatus,
    ...(typeof parsed.durationMs === "number" &&
    Number.isFinite(parsed.durationMs)
      ? { durationMs: parsed.durationMs }
      : {}),
    ...(typeof parsed.errorCode === "string"
      ? { errorCode: parsed.errorCode }
      : {}),
    ...(typeof parsed.errorMessage === "string"
      ? { errorMessage: parsed.errorMessage }
      : {}),
    ...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
  };
}

const METRIC_BLOCK_BYTES = 256 * 1024;
const MAX_CACHED_METRIC_FILES = 8;
const TRUNCATED_METRIC_READ = new Error("metrics file was truncated during read");
// The control plane creates a reader per request. Share only recently queried files.
const metricTails = new Map<string, MetricTail>();

interface MetricTail {
  stamp: BigIntStats;
  appendedThrough: BigIntStats;
  limit: number;
  records: { offset: number; value: SkillMetricRecord }[];
  partialOffset: number;
  partial: SkillMetricRecord | null;
  blocks: Map<number, Hash>;
  snapshot?: { options: SkillMetricsQueryOptions; value: SkillMetricsSnapshot };
}

function cloneSnapshot(value: SkillMetricsSnapshot): SkillMetricsSnapshot {
  return {
    ...value,
    summary: { ...value.summary },
    runs: value.runs.map((run) => ({ ...run, failedSkills: [...run.failedSkills] })),
    skills: value.skills.map((skill) => ({
      ...skill, topErrors: skill.topErrors.map((error) => ({ ...error })),
    })),
    failures: value.failures.map((failure) => ({ ...failure })),
  };
}

function sameMetricFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function readMetricBytes(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await file.read(bytes, filled, length - filled, offset + filled);
    if (!bytesRead) throw TRUNCATED_METRIC_READ;
    filled += bytesRead;
  }
  return bytes;
}

async function scanMetricTail(
  file: FileHandle,
  stamp: BigIntStats,
  limit: number,
  previous?: MetricTail,
): Promise<MetricTail> {
  const size = Number(stamp.size);
  const floor = previous?.partialOffset ?? 0;
  const blocks = new Map(previous?.blocks);
  const newest: MetricTail["records"] = [];
  let partialOffset = size;
  let partial: SkillMetricRecord | null = null;
  let atEof = true;
  let fragments: Buffer[] = [];
  let end = size;
  let closedLimit = limit;
  while (end > floor && newest.length < closedLimit) {
    const block = Math.floor((end - 1) / METRIC_BLOCK_BYTES) * METRIC_BLOCK_BYTES;
    const start = Math.max(block, floor);
    const bytes = await readMetricBytes(file, start, end - start);
    const newStart = Math.max(start, Number(previous?.stamp.size ?? 0));
    if (newStart < end) {
      const hash = newStart === block ? createHash("sha256") : blocks.get(block)!.copy();
      blocks.set(block, hash.update(bytes.subarray(newStart - start)));
    }
    let right = bytes.length;
    while (newest.length < closedLimit) {
      // Decode only whole lines: a block boundary can bisect a UTF-8 character.
      const lf = right === 0 ? -1 : bytes.lastIndexOf(10, right - 1);
      const piece = bytes.subarray(lf + 1, right);
      if (lf < 0 && start > floor) {
        fragments.push(piece);
        break;
      }
      const line = fragments.length ? Buffer.concat([piece, ...fragments.reverse()]) : piece;
      fragments = [];
      const offset = start + lf + 1;
      const value = parsePersistedRecord(line.toString("utf8").trim());
      if (atEof) {
        partialOffset = offset;
        partial = value;
        if (value !== null) closedLimit--;
        atEof = false;
      } else if (value !== null) {
        newest.push({ offset, value });
      }
      if (lf < 0) break;
      right = lf;
    }
    end = start;
  }
  const take = closedLimit - newest.length;
  if (previous && previous.partial !== null && previous.records.length + 1 === limit &&
      take > previous.records.length && (previous.records[0]?.offset ?? previous.partialOffset) > 0) {
    // Appending invalidated a counted final line. Its predecessor was outside the cached window.
    return scanMetricTail(file, stamp, limit);
  }
  const records = (take > 0 ? previous?.records.slice(-take) ?? [] : []).concat(newest.reverse());
  if (records.length >= closedLimit) {
    const first = (records[0]?.offset ?? partialOffset) - 1;
    for (const block of blocks.keys()) {
      if (block + METRIC_BLOCK_BYTES <= first) blocks.delete(block);
    }
  }
  return { stamp, appendedThrough: stamp, limit, records, partialOffset, partial, blocks };
}

async function readMetricTail(path: string, limit: number, retryTruncation = true): Promise<MetricTail> {
  let previous = retryTruncation ? metricTails.get(path) : undefined;
  if (previous?.limit !== limit) previous = undefined;
  if (previous && sameMetricFile(previous.stamp, await stat(path, { bigint: true }))) {
    metricTails.delete(path);
    metricTails.set(path, previous);
    return previous;
  }
  const file = await open(path, "r");
  try {
    const stamp = await file.stat({ bigint: true });
    if (previous && (stamp.dev !== previous.stamp.dev || stamp.ino !== previous.stamp.ino ||
        stamp.size <= previous.stamp.size)) {
      previous = undefined;
    }
    let tail = await scanMetricTail(file, stamp, limit, previous);
    if (previous && !sameMetricFile(previous.appendedThrough, stamp)) {
      // A foreign writer can rewrite and grow the same inode. Validate only the
      // old blocks that still contribute to this window, including its leading LF.
      const full = tail.records.length + Number(tail.partial !== null) === limit;
      const first = full ? (tail.records[0]?.offset ?? tail.partialOffset) - 1 : 0;
      for (const [offset, hash] of previous.blocks) {
        const end = Math.min(offset + METRIC_BLOCK_BYTES, Number(previous.stamp.size));
        if (end <= first) continue;
        const bytes = await readMetricBytes(file, offset, end - offset);
        if (!createHash("sha256").update(bytes).digest().equals(hash.copy().digest())) {
          tail = await scanMetricTail(file, stamp, limit);
          break;
        }
      }
    }
    metricTails.delete(path);
    metricTails.set(path, tail);
    if (metricTails.size > MAX_CACHED_METRIC_FILES) {
      metricTails.delete(metricTails.keys().next().value!);
    }
    return tail;
  } catch (error) {
    if (error === TRUNCATED_METRIC_READ && retryTruncation) return readMetricTail(path, limit, false);
    throw error;
  } finally {
    await file.close();
  }
}

export function createSkillMetricsRecorder(
  options: SkillMetricsRecorderOptions
): SkillMetricsRecorder {
  if (
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0 ||
    typeof options.sessionKey !== "string" ||
    options.sessionKey.length === 0
  ) {
    throw new TypeError("skill metrics requires dataDir and sessionKey");
  }
  const clock = options.clock ?? Date.now;
  const requested = Math.max(
    1,
    options.maxReadRecords ?? DEFAULT_MAX_READ_RECORDS
  );
  // Preserve the former Array.slice window for fractional and unbounded options.
  const maxReadRecords = Number.isNaN(requested) ? Infinity : Math.ceil(requested);
  const directory = metricsDir(options.dataDir, options.sessionKey);
  const filePath = resolve(metricsFilePath(options.dataDir, options.sessionKey));
  let dirCreated = false;
  let writeTail: Promise<void> = Promise.resolve();
  // Remember emitted `(recordId -> status)` so incremental step recording does
  // not duplicate lines on terminal flush while allowing `unknown` updates.
  const MAX_RECORDED_STATES = 4_096;
  const recordedStates = new Map<string, SkillMetricStatus>();
  const selectFreshRecords = (
    entries: readonly SkillMetricRecord[]
  ): SkillMetricRecord[] => {
    const fresh: SkillMetricRecord[] = [];
    for (const entry of entries) {
      if (recordedStates.get(entry.id) === entry.status) {
        continue;
      }
      if (recordedStates.has(entry.id)) {
        recordedStates.delete(entry.id);
      } else if (recordedStates.size >= MAX_RECORDED_STATES) {
        const oldest = recordedStates.keys().next().value;
        if (oldest !== undefined) recordedStates.delete(oldest);
      }
      recordedStates.set(entry.id, entry.status);
      fresh.push(entry);
    }
    return fresh;
  };

  const enqueueLines = (entries: readonly SkillMetricRecord[]): void => {
    if (entries.length === 0) return;
    const payload = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    writeTail = writeTail
      .then(async () => {
        if (!dirCreated) {
          await mkdir(directory, { recursive: true });
          dirCreated = true;
        }
        const cached = metricTails.get(filePath);
        const before = cached && await stat(filePath, { bigint: true }).catch(() => undefined);
        await appendFile(filePath, payload, "utf8");
        if (cached && before && sameMetricFile(cached.appendedThrough, before)) {
          const after = await stat(filePath, { bigint: true });
          if (after.dev === before.dev && after.ino === before.ino &&
              after.size === before.size + BigInt(Buffer.byteLength(payload))) {
            cached.appendedThrough = after;
          }
        }
      })
      .catch(() => {
        dirCreated = false;
      });
  };

  // Both dispatcher validation and pre-admission tool failures lack L4 material.
  const recordRejection = (
    source: "execute" | "sequence" | "queued",
    args: Record<string, unknown>,
    context: ToolCallContext,
    errorCode: string,
    message: string,
    resolveSkill?: (identifier: string) => SkillRef | undefined,
    startedAt?: number
  ): void => {
    try {
      if (source === "queued" && args.operation !== undefined && args.operation !== "set") {
        return;
      }
      const target = source === "sequence"
        ? parseSequenceFailureTarget(args, message, resolveSkill)
        : parseSkillTargetArg(args.skill, message, resolveSkill);
      const clipped = clipText(message);
      const atMs = clock();
      enqueueLines([{
        id: `pre:${context.toolCallId}`,
        atMs,
        ...(startedAt === undefined ? {} : { durationMs: Math.max(0, atMs - startedAt) }),
        coreSessionId: context.sessionId,
        runId: context.runId,
        turnId: context.turnId,
        toolCallId: context.toolCallId,
        ...target,
        kind: "unknown",
        source,
        status: "rejected",
        errorCode,
        ...(clipped === undefined ? {} : { errorMessage: clipped, summary: clipped }),
      }]);
    } catch {
      // Reporting a failure must preserve the original outcome.
    }
  };

  return {
    recordInvalidArguments(call, context, message, resolveSkill) {
      if (
        call.name !== "skill__execute" &&
        call.name !== "skill__sequence" &&
        call.name !== "skill__queue_next"
      ) {
        return;
      }
      const source: "execute" | "sequence" | "queued" =
        call.name === "skill__sequence"
          ? "sequence"
          : call.name === "skill__queue_next"
            ? "queued"
            : "execute";
      recordRejection(
        source,
        call.arguments,
        context,
        "invalid_arguments",
        message,
        resolveSkill
      );
    },
    record(entries) {
      const list = Array.isArray(entries)
        ? entries
        : [entries as SkillMetricRecord];
      enqueueLines(list);
    },

    recordMaterial(material, context) {
      try {
        const extracted = extractMaterialSkillRecords(material, context);
        const fresh = selectFreshRecords(extracted);
        enqueueLines(fresh);
      } catch {
        // Observability never throws into execution flows.
      }
    },

    wrapTools(tools, resolveSkill) {
      return tools.map((tool) => {
        if (
          tool.name !== "skill__execute" &&
          tool.name !== "skill__sequence" &&
          tool.name !== "skill__queue_next"
        ) {
          return tool;
        }
        const source: SkillMetricSource =
          tool.name === "skill__sequence"
            ? "sequence"
            : tool.name === "skill__queue_next"
              ? "queued"
              : "execute";
        return {
          ...tool,
          async handler(args, context) {
            const startedAt = clock();
            let result;
            try {
              result = await tool.handler(args, context);
            } catch (error) {
              const code = isRecord(error) && typeof error.code === "string" && error.code
                ? error.code
                : error instanceof Error ? error.name || "handler_error" : "handler_error";
              const message = error instanceof Error
                ? error.message
                : typeof error === "string" ? error : "Skill handler threw";
              recordRejection(source, args, context, code, message, resolveSkill, startedAt);
              throw error;
            }
            if (
              result?.status === "failed" &&
              result.externalExecutionId === undefined &&
              result.metadata?.continuationExecutionId === undefined &&
              result.metadata?.dispatchedImmediately !== true
            ) {
              const code = result.metadata?.errorCode;
              recordRejection(
                source, args, context,
                typeof code === "string" && code.length > 0 ? code : "invalid_input",
                result.content, resolveSkill, startedAt
              );
            }
            return result;
          },
        };
      });
    },

    async flush() {
      await writeTail;
    },

    async query(queryOptions) {
      let tail: MetricTail;
      try {
        tail = await readMetricTail(filePath, maxReadRecords);
      } catch {
        metricTails.delete(filePath);
        return aggregateSkillMetrics([], queryOptions);
      }
      const cached = tail.snapshot;
      if (cached && cached.options.scope === queryOptions?.scope &&
          cached.options.coreSessionId === queryOptions?.coreSessionId &&
          cached.options.runId === queryOptions?.runId &&
          Object.is(cached.options.failureLimit, queryOptions?.failureLimit)) {
        return cloneSnapshot(cached.value);
      }
      const records = tail.records.map((entry) => entry.value);
      if (tail.partial !== null) records.push(tail.partial);
      const value = aggregateSkillMetrics(records, queryOptions);
      tail.snapshot = { options: { ...queryOptions }, value: cloneSnapshot(value) };
      return value;
    },
  };
}

import { createHash, randomUUID } from "node:crypto";

const RETRIEVAL_SNAPSHOT_COUNTS = {
  fresh: "retrievalFresh",
  reused: "retrievalReused",
} as const satisfies Record<RetrievalSnapshotStatus, string>;

import type {
  ContextEngine,
  RetrievalSnapshotStatus,
} from "@ludensagent/core/context/types.ts";
import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import type {
  EventDecision,
  MindEvent,
  GameSignal,
  MindEventContext,
  PublishResult,
} from "@ludensagent/core/events/types.ts";
import type {
  HookEnvelope,
  HookEventName,
  HookManager,
  HookPayloadMap,
  ToolBatchActionSummary,
} from "@ludensagent/core/hooks/types.ts";
import type {
  MetricsCollector,
  MetricKind,
  MetricScope,
} from "@ludensagent/core/metrics/types.ts";
import type {
  ExternalExecutionId,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type {
  ModelRequest,
  ModelResponse,
  TokenUsage,
} from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import type { MindSession } from "@ludensagent/core/session/types.ts";
import type { ToolCall, ToolResult } from "@ludensagent/core/protocol/message.ts";
import type { ToolContext } from "@ludensagent/core/tools/types.ts";
import type { ToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";

const CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_TOOL_NAMES = 16;
const MAX_EVENT_IDS = 16;

/** Dispatcher-level refusals: no handler ran, so this is not handler time. */
const REJECTION_CODES: ReadonlySet<string> = new Set([
  "unknown_tool",
  "unavailable",
  "permission_denied",
  "invalid_arguments",
]);

export interface WrapperDiagnostic {
  kind: "missing_correlation";
  operationId?: string;
  reason: string;
}

/**
 * Stable operation identity across accidental double wrapping. Two decorators
 * observing the same inputs produce the same key, so the metrics collector
 * rejects the second fact and reports the duplicate installation.
 */
function stableId(prefix: string, parts: readonly unknown[]): string {
  const digest = createHash("sha256")
    .update(parts.map((part) => String(part ?? "")).join("\u0000"))
    .digest("hex")
    .slice(0, 32);
  return `${prefix}_${digest}`;
}

export interface WrapperTelemetryOptions {
  hooks?: HookManager;
  metrics?: MetricsCollector;

  /** Fixed observation scope for this wrapper instance. Defaults to "main". */
  scope?: MetricScope;

  /**
   * Maps a current session to its owning session for cost/audit attribution.
   * Defaults to identity; a subagent wrapper supplies the parent mapping.
   */
  ownerSessionId?: (sessionId: SessionId) => SessionId;

  /** Canonical research task id, when this wrapper is scoped to a subagent. */
  taskId?: ExternalExecutionId;

  /** Wall clock for envelope timestamps. Defaults to Date.now. */
  clock?: () => number;

  /** Monotonic clock for durations. Defaults to performance.now. */
  monotonicNow?: () => number;

  /**
   * Id seam for observation envelope event ids. Operation/attempt identity is
   * derived from the observed inputs, never randomized, so a double-installed
   * decorator collapses to one metric fact.
   */
  generateId?: (prefix: string) => string;

  /** Reports facts that could not be observed, without failing the call. */
  onDiagnostic?: (diagnostic: WrapperDiagnostic) => void;

  /**
   * Receives provider-reported usage after a successful model call. It is a
   * local calibration signal, not a hook or a metric fact.
   */
  onUsage?: (input: { request: ModelRequest; usage: TokenUsage }) => void;
}

interface Telemetry {
  hooks?: HookManager;
  metrics?: MetricsCollector;
  scope: MetricScope;
  owner: (sessionId: SessionId) => SessionId;
  taskId?: ExternalExecutionId;
  clock: () => number;
  now: () => number;
  id: (prefix: string) => string;
  onDiagnostic?: (diagnostic: WrapperDiagnostic) => void;
  onUsage?: (input: { request: ModelRequest; usage: TokenUsage }) => void;
}

interface FactTarget {
  sessionId: SessionId;
  turnId?: TurnId;
  runId?: RunId;
  operationId: string;
}

interface OperationOutcomeCodes {
  outcome: "cancelled" | "error";
  code: string;
}

function createTelemetry(
  input: WrapperTelemetryOptions | undefined
): Telemetry {
  if (input !== undefined && !isRecord(input)) {
    throw new TypeError("wrapper telemetry options must be an object");
  }
  const hooksInput = input?.hooks;
  if (
    hooksInput !== undefined &&
    (!isRecord(hooksInput) || typeof hooksInput.emit !== "function")
  ) {
    throw new TypeError("hooks must provide emit");
  }
  const metricsInput = input?.metrics;
  if (
    metricsInput !== undefined &&
    (!isRecord(metricsInput) || typeof metricsInput.record !== "function")
  ) {
    throw new TypeError("metrics must provide record");
  }
  const scope = (input?.scope as MetricScope | undefined) ?? "main";
  if (scope !== "main" && scope !== "subagent") {
    throw new TypeError("scope must be main or subagent");
  }
  const ownerInput = input?.ownerSessionId;
  if (ownerInput !== undefined && typeof ownerInput !== "function") {
    throw new TypeError("ownerSessionId must be a function");
  }
  const owner =
    (ownerInput as ((sessionId: SessionId) => SessionId) | undefined) ??
    ((sessionId: SessionId) => sessionId);
  const clockInput = input?.clock;
  if (clockInput !== undefined && typeof clockInput !== "function") {
    throw new TypeError("clock must be a function");
  }
  const clock =
    (clockInput as (() => number) | undefined) ?? Date.now;
  const nowInput = input?.monotonicNow;
  if (nowInput !== undefined && typeof nowInput !== "function") {
    throw new TypeError("monotonicNow must be a function");
  }
  const now =
    (nowInput as (() => number) | undefined) ?? (() => performance.now());
  const generateInput = input?.generateId;
  if (generateInput !== undefined && typeof generateInput !== "function") {
    throw new TypeError("generateId must be a function");
  }
  const generate =
    (generateInput as ((prefix: string) => string) | undefined) ??
    ((prefix: string) => `${prefix}_${randomUUID()}`);
  const taskIdInput = input?.taskId;
  if (taskIdInput !== undefined && !isNonEmptyString(taskIdInput)) {
    throw new TypeError("taskId must be a non-empty string");
  }
  const diagnosticInput = input?.onDiagnostic;
  if (
    diagnosticInput !== undefined &&
    typeof diagnosticInput !== "function"
  ) {
    throw new TypeError("onDiagnostic must be a function");
  }
  const usageInput = input?.onUsage;
  if (usageInput !== undefined && typeof usageInput !== "function") {
    throw new TypeError("onUsage must be a function");
  }
  const hooks = hooksInput as HookManager | undefined;
  const metrics = metricsInput as MetricsCollector | undefined;
  const taskId = taskIdInput as string | undefined;
  return {
    ...(hooks === undefined ? {} : { hooks }),
    ...(metrics === undefined ? {} : { metrics }),
    scope,
    owner,
    ...(taskId === undefined ? {} : { taskId }),
    clock,
    now,
    id: generate,
    ...(diagnosticInput === undefined
      ? {}
      : {
          onDiagnostic: diagnosticInput as (
            diagnostic: WrapperDiagnostic
          ) => void,
        }),
    ...(usageInput === undefined
      ? {}
      : {
          onUsage: usageInput as (input: {
            request: ModelRequest;
            usage: TokenUsage;
          }) => void,
        }),
  };
}

function diagnose(
  telemetry: Telemetry,
  diagnostic: WrapperDiagnostic
): void {
  const sink = telemetry.onDiagnostic;
  if (sink === undefined) {
    return;
  }
  try {
    sink(diagnostic);
  } catch {
    // Diagnostics never change the observed operation.
  }
}

/**
 * Observation is best-effort by contract: a telemetry wiring defect must not
 * change a model response, tool result, context build, or event decision.
 */
function emitHook<K extends HookEventName>(
  telemetry: Telemetry,
  event: K,
  target: FactTarget,
  payload: HookPayloadMap[K]
): void {
  if (telemetry.hooks === undefined) {
    return;
  }
  try {
    const envelope: HookEnvelope = {
      eventId: telemetry.id("evt"),
      event,
      operationId: target.operationId,
      scope: telemetry.scope,
      ownerSessionId: telemetry.owner(target.sessionId),
      sessionId: target.sessionId,
      ...(target.turnId === undefined ? {} : { turnId: target.turnId }),
      ...(target.runId === undefined ? {} : { runId: target.runId }),
      ...(telemetry.taskId === undefined
        ? {}
        : { taskId: telemetry.taskId }),
      occurredAt: telemetry.clock(),
      payload: payload as unknown as Readonly<Record<string, unknown>>,
    };
    telemetry.hooks.emit(envelope);
  } catch {
    // Telemetry must never fail the observed operation.
  }
}

function recordFact(
  telemetry: Telemetry,
  target: FactTarget,
  input: {
    kind: MetricKind;
    attemptId: string;
    outcome: "success" | "error" | "cancelled" | "rejected";
    durationMs?: number;
    usage?: TokenUsage;
    counts?: Record<string, number>;
    estimatedInputTokens?: number;
    truncated?: boolean;
    completeness?: "complete" | "partial";
  }
): void {
  if (telemetry.metrics === undefined) {
    return;
  }
  try {
    telemetry.metrics.record({
      operationId: target.operationId,
      attemptId: input.attemptId,
      kind: input.kind,
      scope: telemetry.scope,
      ownerSessionId: telemetry.owner(target.sessionId),
      sessionId: target.sessionId,
      ...(target.runId === undefined ? {} : { runId: target.runId }),
      ...(telemetry.taskId === undefined
        ? {}
        : { taskId: telemetry.taskId }),
      ...(input.durationMs === undefined
        ? {}
        : { durationMs: input.durationMs }),
      outcome: input.outcome,
      ...(input.usage === undefined ? {} : { usage: input.usage }),
      ...(input.counts === undefined ? {} : { counts: input.counts }),
      ...(input.estimatedInputTokens === undefined
        ? {}
        : { estimatedInputTokens: input.estimatedInputTokens }),
      ...(input.truncated === undefined
        ? {}
        : { truncated: input.truncated }),
      ...(input.completeness === undefined
        ? {}
        : { completeness: input.completeness }),
    });
  } catch {
    // Metrics must never fail the observed operation.
  }
}

function hasTelemetry(telemetry: Telemetry): boolean {
  return (
    telemetry.hooks !== undefined ||
    telemetry.metrics !== undefined ||
    telemetry.onDiagnostic !== undefined ||
    telemetry.onUsage !== undefined
  );
}

/** A wiring defect in the clock must not fail the observed operation. */
function safeNow(telemetry: Telemetry): number {
  try {
    return telemetry.now();
  } catch {
    return 0;
  }
}

function safeCode(value: unknown, fallback: string): string {
  return typeof value === "string" && CODE_PATTERN.test(value)
    ? value
    : fallback;
}

function outcomeCodes(
  error: unknown,
  signal: AbortSignal | undefined
): OperationOutcomeCodes {
  if (signal?.aborted === true) {
    return { outcome: "cancelled", code: "aborted" };
  }
  try {
    if (isRecord(error)) {
      const name = error.name;
      if (name === "AbortError") {
        return { outcome: "cancelled", code: "aborted" };
      }
      return { outcome: "error", code: safeCode(error.code, safeCode(name, "error")) };
    }
  } catch {
    return { outcome: "error", code: "error" };
  }
  return { outcome: "error", code: "error" };
}

function copyUsage(usage: TokenUsage | undefined): TokenUsage | undefined {
  if (usage === undefined) {
    return undefined;
  }
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheMissTokens === undefined
      ? {}
      : { cacheMissTokens: usage.cacheMissTokens }),
    ...(usage.cacheWriteTokens === undefined
      ? {}
      : { cacheWriteTokens: usage.cacheWriteTokens }),
    ...(usage.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: usage.reasoningTokens }),
  };
}

function modelMetricOutcome(
  finishReason: ModelResponse["finishReason"]
): "success" | "error" | "rejected" {
  if (finishReason === "content_filter") {
    return "rejected";
  }
  return finishReason === "error" ? "error" : "success";
}

function modelTarget(request: ModelRequest): FactTarget | undefined {
  const metadata = request.metadata;
  if (!isRecord(metadata) || !isNonEmptyString(metadata.sessionId)) {
    return undefined;
  }
  return {
    sessionId: metadata.sessionId,
    ...(isNonEmptyString(metadata.turnId)
      ? { turnId: metadata.turnId }
      : {}),
    ...(isNonEmptyString(metadata.runId) ? { runId: metadata.runId } : {}),
    operationId: request.requestId,
  };
}

/**
 * Delegates one model call and measures the real round trip. The request,
 * retries, cancellation, response, and original error are unchanged. Missing
 * provider usage stays missing rather than becoming a zero-cost estimate.
 */
export function wrapModelProvider(
  provider: ModelProvider,
  options?: WrapperTelemetryOptions
): ModelProvider {
  const telemetry = createTelemetry(options);
  let attempt = 0;
  return {
    get id() {
      return provider.id;
    },
    ...(provider.capabilities === undefined
      ? {}
      : { capabilities: provider.capabilities }),
    async generate(request, signal) {
      if (!hasTelemetry(telemetry)) {
        return provider.generate(request, signal);
      }
      const target = modelTarget(request);
      if (target === undefined) {
        diagnose(telemetry, {
          kind: "missing_correlation",
          operationId: request.requestId,
          reason: "model request metadata has no sessionId",
        });
        return provider.generate(request, signal);
      }
      const attemptId = `attempt_${++attempt}`;
      emitHook(telemetry, "model:before", target, {
        model: request.model,
        messageCount: request.messages.length,
        toolCount: request.tools.length,
        maxOutputTokens: request.maxOutputTokens,
      });
      const startedAt = safeNow(telemetry);

      try {
        const response = await provider.generate(request, signal);
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        const usage = copyUsage(response.usage);
        if (usage !== undefined && telemetry.onUsage !== undefined) {
          try {
            telemetry.onUsage({ request, usage });
          } catch {
            // A calibration observer must never fail an accepted call.
          }
        }
        const providerId = isNonEmptyString(response.metadata.providerId)
          ? response.metadata.providerId
          : isNonEmptyString(provider.id)
            ? provider.id
            : undefined;
        emitHook(telemetry, "model:after", target, {
          ...(providerId === undefined ? {} : { providerId }),
          model: response.metadata.model,
          durationMs,
          outcome: {
            outcome: "success",
            value: {
              finishReason: response.finishReason,
              ...(usage === undefined ? {} : { usage }),
            },
          },
        });
        recordFact(telemetry, target, {
          kind: "model",
          attemptId,
          outcome: modelMetricOutcome(response.finishReason),
          durationMs,
          ...(usage === undefined ? {} : { usage }),
        });
        return response;
      } catch (error) {
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        const codes = outcomeCodes(error, signal);
        emitHook(telemetry, "model:after", target, {
          ...(isNonEmptyString(provider.id) ? { providerId: provider.id } : {}),
          model: request.model,
          durationMs,
          outcome:
            codes.outcome === "cancelled"
              ? { outcome: "cancelled", reasonCode: codes.code }
              : { outcome: "error", errorCode: codes.code },
        });
        recordFact(telemetry, target, {
          kind: "model",
          attemptId,
          outcome: codes.outcome,
          durationMs,
        });
        throw error;
      }
    },
  };
}

function statusCounts(results: readonly ToolResult[]): Record<string, number> {
  const counts: Record<string, number> = {
    completed: 0,
    running: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const result of results) {
    const current = Object.hasOwn(counts, result.status)
      ? counts[result.status]
      : 0;
    counts[result.status] = current + 1;
  }
  return counts;
}

interface ExecutionCounts {
  rejected: number;
  executed: number;
  reasons: Record<string, number>;
}

/**
 * Refusals happen before any handler runs, so they are not handler time. Only
 * dispatcher rejection codes get a reason label. Tool results carry no
 * provenance flag, so a handler that copies a rejection code into its own
 * metadata is indistinguishable and is counted as rejected.
 */
function executionCounts(results: readonly ToolResult[]): ExecutionCounts {
  let rejected = 0;
  let executed = 0;
  const reasons: Record<string, number> = {};
  for (const result of results) {
    const metadata = result.metadata;
    const code =
      isRecord(metadata) && typeof metadata.errorCode === "string"
        ? metadata.errorCode
        : undefined;
    if (code !== undefined && REJECTION_CODES.has(code)) {
      rejected += 1;
      const key = `reason_${code}`;
      reasons[key] = (reasons[key] ?? 0) + 1;
      continue;
    }
    // Cancelled calls may have stopped before the handler ran; they are a
    // lower-bound gap rather than fabricated execution evidence.
    if (
      result.status === "completed" ||
      result.status === "running" ||
      result.status === "failed"
    ) {
      executed += 1;
    }
  }
  return { rejected, executed, reasons };
}

const ACTION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "skill__execute",
  "skill__sequence",
  "skill__queue_next",
]);

function summarizeActionBatch(
  calls: readonly ToolCall[],
  results: readonly ToolResult[]
): ToolBatchActionSummary | undefined {
  const resultByCallId = new Map(
    results.map((result) => [result.callId, result])
  );
  let dispatches = 0;
  let units = 0;
  let rejected = 0;
  for (const call of calls) {
    if (!ACTION_TOOL_NAMES.has(call.name)) {
      continue;
    }
    dispatches += 1;
    const result = resultByCallId.get(call.id);
    if (result?.status === "completed" || result?.status === "running") {
      if (call.name === "skill__sequence") {
        const steps = call.arguments["steps"];
        units += Array.isArray(steps) && steps.length > 0 ? steps.length : 1;
      } else {
        units += 1;
      }
    } else if (result?.status === "failed") {
      rejected += 1;
    }
  }
  return dispatches > 0 ? { dispatches, units, rejected } : undefined;
}

function toolNames(calls: readonly ToolCall[]): string[] {
  return [...new Set(calls.map((call) => call.name))]
    .sort()
    .slice(0, MAX_TOOL_NAMES);
}

/**
 * Measures one whole dispatch. Batch wall time is recorded once; it is not
 * copied into per-call timings, and no per-handler fact is invented. The tool
 * snapshot, call order, results, and thrown errors pass through unchanged.
 */
export function wrapToolDispatcher(
  dispatcher: ToolDispatcher,
  options?: WrapperTelemetryOptions
): ToolDispatcher {
  const telemetry = createTelemetry(options);
  let attempt = 0;
  return {
    async dispatch(
      calls: ToolCall[],
      context: ToolContext,
      tools?: ToolRegistry
    ): Promise<ToolResult[]> {
      if (!hasTelemetry(telemetry)) {
        return dispatcher.dispatch(calls, context, tools);
      }
      const target: FactTarget = {
        sessionId: context.sessionId,
        turnId: context.turnId,
        runId: context.runId,
        operationId: stableId("tb", [
          context.sessionId,
          context.turnId,
          context.runId,
          ...calls.flatMap((call) => [call.id, call.name]),
        ]),
      };
      const attemptId = `attempt_${++attempt}`;
      emitHook(telemetry, "tool:batch_before", target, {
        callCount: calls.length,
        toolNames: toolNames(calls),
      });
      const startedAt = safeNow(telemetry);

      try {
        const results = await dispatcher.dispatch(calls, context, tools);
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        const counts = statusCounts(results);
        const execution = executionCounts(results);
        const actionSummary = summarizeActionBatch(calls, results);
        emitHook(telemetry, "tool:batch_after", target, {
          callCount: calls.length,
          durationMs,
          statusCounts: counts,
          ...(actionSummary === undefined ? {} : { actionSummary }),
        });
        recordFact(telemetry, target, {
          kind: "tool_batch",
          attemptId,
          outcome: "success",
          durationMs,
          counts: {
            ...counts,
            requested: calls.length,
            rejected: execution.rejected,
            executed: execution.executed,
            ...execution.reasons,
          },
        });
        return results;
      } catch (error) {
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        const codes = outcomeCodes(error, context.signal);
        recordFact(telemetry, target, {
          kind: "tool_batch",
          attemptId,
          outcome: codes.outcome,
          durationMs,
          counts: { requested: calls.length },
        });
        throw error;
      }
    },
  };
}

/**
 * Observes context build/compact without changing selection, references,
 * compaction atomicity, or returned results. Percentile-free timing is used;
 * estimates stay separate from provider-reported usage.
 */
export function wrapContextEngine(
  engine: ContextEngine,
  options?: WrapperTelemetryOptions
): ContextEngine {
  const telemetry = createTelemetry(options);
  let attempt = 0;
  return {
    async buildRequest(input, signal) {
      if (!hasTelemetry(telemetry)) {
        return engine.buildRequest(input, signal);
      }
      const target: FactTarget = {
        sessionId: input.sessionId,
        turnId: input.turnId,
        runId: input.runId,
        operationId: input.modelCallId,
      };
      const attemptId = `attempt_${++attempt}`;
      const startedAt = safeNow(telemetry);
      try {
        const result = await engine.buildRequest(input, signal);
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        const truncated =
          result.trimmedMessageIds.length > 0 ||
          result.droppedEntryIds.length > 0 ||
          (result.retrievalDiagnostics ?? []).some(
            (item) => item.truncated
          );
        const partial =
          result.unavailableSources.length > 0 ||
          (result.retrievalDiagnostics ?? []).some(
            (item) => item.completeness === "partial"
          );
        const previousCache = result.trace.cache?.previous;
        emitHook(telemetry, "context:build_after", target, {
          modelCallId: input.modelCallId,
          durationMs,
          outcome: {
            outcome: "success",
            value: {
              modelCallId: input.modelCallId,
              selectedEntryCount: result.selectedEntryIds.length,
              documentRefCount: result.documentRefs.length,
              estimatedInputTokens: result.breakdown.total,
              ...(result.trace.cache === undefined
                ? {}
                : {
                    estimatedCacheablePrefixTokens:
                      result.trace.cache.cacheablePrefixTokens,
                  }),
              ...(result.trace.cache?.previous === undefined
                ? {}
                : { cacheBreak: result.trace.cache.previous.firstDivergent }),
              ...(result.trace.cache?.previous?.firstDivergentHistoryIndex ===
              undefined
                ? {}
                : {
                    cacheBreakIndex:
                      result.trace.cache.previous.firstDivergentHistoryIndex,
                  }),
              ...(result.trace.history === undefined
                ? {}
                : {
                    history: {
                      ...result.trace.history,
                      ...(result.trace.history.trimReasons === undefined
                        ? {}
                        : {
                            trimReasons:
                              result.trace.history.trimReasons.map(
                                ({ reason, messageCount }) => ({
                                  reason,
                                  messageCount,
                                }),
                              ),
                          }),
                    },
                  }),
              truncated,
            },
          },
        });
        recordFact(telemetry, target, {
          kind: "context_build",
          attemptId,
          outcome: "success",
          durationMs,
          estimatedInputTokens: result.breakdown.total,
          truncated,
          completeness: partial ? "partial" : "complete",
          counts: {
            selectedEntries: result.selectedEntryIds.length,
            droppedEntries: result.droppedEntryIds.length,
            documentRefs: result.documentRefs.length,
            unavailableSources: result.unavailableSources.length,
            ...(result.trace.cache === undefined
              ? {}
              : {
                  estimatedCacheablePrefixTokens:
                    result.trace.cache.cacheablePrefixTokens,
                }),
            ...(result.trace.projection === undefined
              ? {}
              : {
                  projectionEntries: result.trace.projection.entries,
                  projectedResults: result.trace.projection.applied,
                  estimatedProjectionSavedTokens: Math.max(
                    0,
                    result.trace.projection.savedTokens
                  ),
                }),
            ...(result.trace.retrievalSnapshotStatus === undefined
              ? {}
              : {
                  [RETRIEVAL_SNAPSHOT_COUNTS[
                    result.trace.retrievalSnapshotStatus
                  ]]: 1,
                }),
            ...(previousCache === undefined
              ? {}
              : { [`cacheBreak_${previousCache.firstDivergent}`]: 1 }),
          },
        });
        return result;
      } catch (error) {
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        const codes = outcomeCodes(error, signal);
        emitHook(telemetry, "context:build_after", target, {
          modelCallId: input.modelCallId,
          durationMs,
          outcome:
            codes.outcome === "cancelled"
              ? { outcome: "cancelled", reasonCode: codes.code }
              : { outcome: "error", errorCode: codes.code },
        });
        recordFact(telemetry, target, {
          kind: "context_build",
          attemptId,
          outcome: codes.outcome,
          durationMs,
        });
        throw error;
      }
    },

    async compact(input, signal) {
      if (!hasTelemetry(telemetry)) {
        return engine.compact(input, signal);
      }
      const target: FactTarget = {
        sessionId: input.sessionId,
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
        operationId: stableId("cmp", [
          input.sessionId,
          input.turnId,
          input.reason,
          input.targetTokens,
        ]),
      };
      const attemptId = `attempt_${++attempt}`;
      emitHook(telemetry, "context:before_compact", target, {
        reason: input.reason,
        targetTokens: input.targetTokens,
      });
      const startedAt = safeNow(telemetry);
      try {
        const result = await engine.compact(input, signal);
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        emitHook(telemetry, "context:after_compact", target, {
          reason: input.reason,
          durationMs,
          outcome: {
            outcome: "success",
            value: {
              checkpointId: result.checkpointId,
              tokensBefore: result.tokensBefore,
              tokensAfter: result.tokensAfter,
            },
          },
        });
        recordFact(telemetry, target, {
          kind: "compaction",
          attemptId,
          outcome: "success",
          durationMs,
          counts: { removedMessages: result.removedMessageIds.length },
        });
        return result;
      } catch (error) {
        const durationMs = Math.max(0, safeNow(telemetry) - startedAt);
        const codes = outcomeCodes(error, signal);
        emitHook(telemetry, "context:after_compact", target, {
          reason: input.reason,
          durationMs,
          outcome:
            codes.outcome === "cancelled"
              ? { outcome: "cancelled", reasonCode: codes.code }
              : { outcome: "error", errorCode: codes.code },
        });
        recordFact(telemetry, target, {
          kind: "compaction",
          attemptId,
          outcome: codes.outcome,
          durationMs,
        });
        throw error;
      }
    },

    validate(input) {
      return engine.validate(input);
    },
  };
}

function decisionPayload(
  decision: EventDecision,
  events: readonly MindEvent[],
  deferred: boolean
): HookPayloadMap["event:decision"] {
  return {
    eventCount: events.length,
    eventIds: events.slice(0, MAX_EVENT_IDS).map((event) => event.id),
    handling: decision.handling,
    urgency: decision.urgency,
    wakeup: decision.wakeup,
    deferred,
  };
}

/**
 * Observes only completed P5 processing decisions. Queueing, observations,
 * wakeup policy, consumption, and thrown errors are unchanged.
 */
export function wrapEventManager(
  manager: EventManager,
  options?: WrapperTelemetryOptions
): EventManager {
  const telemetry = createTelemetry(options);
  return {
    publish(event: MindEvent): Promise<PublishResult> {
      return manager.publish(event);
    },
    publishSignal(signal: GameSignal): Promise<PublishResult> {
      return manager.publishSignal(signal);
    },
    evaluate(
      events: MindEvent[],
      context: MindEventContext
    ): Promise<EventDecision> {
      return manager.evaluate(events, context);
    },
    consume(sessionId: SessionId, limit?: number): Promise<MindEvent[]> {
      return manager.consume(sessionId, limit);
    },
    peekPending(sessionId: SessionId, limit?: number): Promise<MindEvent[]> {
      return manager.peekPending(sessionId, limit);
    },
    pendingCount(sessionId: SessionId): Promise<number> {
      return manager.pendingCount(sessionId);
    },
    async process(sessionId, context, signal, contextFactory) {
      if (telemetry.hooks === undefined) {
        return manager.process(
          sessionId,
          context,
          signal,
          contextFactory
        );
      }
      const result = await manager.process(
        sessionId,
        context,
        signal,
        contextFactory
      );
      if (result.decision !== null) {
        emitHook(
          telemetry,
          "event:decision",
          {
            sessionId,
            ...(context.activeTurnId === undefined
              ? {}
              : { turnId: context.activeTurnId }),
            ...(context.activeRunId === undefined
              ? {}
              : { runId: context.activeRunId }),
            operationId: stableId("evt", [
              sessionId,
              ...result.events.map((event) => event.id),
              ...result.decision.eventIds,
              result.deferred,
            ]),
          },
          decisionPayload(
            result.decision,
            result.events,
            result.deferred
          )
        );
      }
      return result;
    },
    wakeup(sessionId, events, decision, signal) {
      return manager.wakeup(sessionId, events, decision, signal);
    },
    clearRateLimitState(sessionId: SessionId): Promise<void> {
      return manager.clearRateLimitState(sessionId);
    },
    clearSessionState(sessionId: SessionId): Promise<string[]> {
      return manager.clearSessionState(sessionId);
    },
    dispose(): Promise<void> {
      return manager.dispose();
    },
  };
}

export interface SessionReadyObservation {
  session: Pick<MindSession, "id" | "worldSessionId" | "gameAdapterId">;
  restored: boolean;
}

/**
 * Composition-layer fact reporter. Call it only after create/restore has
 * succeeded; it never creates, restores, or initializes a Session.
 */
export function observeSessionReady(
  input: SessionReadyObservation,
  options?: WrapperTelemetryOptions
): void {
  const telemetry = createTelemetry(options);
  if (telemetry.hooks === undefined) {
    return;
  }
  emitHook(
    telemetry,
    "session:ready",
    { sessionId: input.session.id, operationId: input.session.id },
    {
      worldSessionId: input.session.worldSessionId,
      ...(input.session.gameAdapterId === undefined
        ? {}
        : { adapterId: input.session.gameAdapterId }),
      restored: input.restored,
    }
  );
}

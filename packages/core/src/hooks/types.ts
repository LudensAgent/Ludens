import type {
  ExternalExecutionId,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type {
  FinishReason,
  TokenUsage,
} from "@ludensagent/core/protocol/model.ts";
import type {
  ContextCacheSegmentKind,
  ContextHistoryTrace,
} from "@ludensagent/core/context/types.ts";

/**
 * Lifecycle observation points. Hooks only observe; they never approve tools,
 * rewrite arguments, select strategies, or change a Runtime result.
 */
export const HOOK_EVENT_NAMES = [
  "session:ready",
  "model:before",
  "model:after",
  "tool:batch_before",
  "tool:batch_after",
  "context:build_after",
  "context:before_compact",
  "context:after_compact",
  "event:decision",
  "subagent:finished",
] as const;

export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];

const HOOK_EVENT_NAME_SET: ReadonlySet<string> = new Set(HOOK_EVENT_NAMES);

export function isHookEventName(value: unknown): value is HookEventName {
  return typeof value === "string" && HOOK_EVENT_NAME_SET.has(value);
}

export type HookScope = "main" | "subagent";

/** Bounded runtime outcome shared by before/after observation payloads. */
export type OperationOutcome<T> =
  | { outcome: "success"; value: T }
  | { outcome: "error"; errorCode: string }
  | { outcome: "cancelled"; reasonCode?: string };

export interface SessionReadyPayload {
  /** Stable label for diagnostics; adapters may redact it in external sinks. */
  worldSessionId: string;
  adapterId?: string;
  restored: boolean;
}

export interface ModelBeforePayload {
  model: string;
  messageCount: number;
  toolCount: number;
  maxOutputTokens: number;
}

export interface ModelSuccessValue {
  finishReason: FinishReason;
  /** Provider-reported usage only. Absent means the provider did not report. */
  usage?: TokenUsage;
}

export interface ModelAfterPayload {
  /** Provider identifier, when known by the wrapper or response metadata. */
  providerId?: string;
  model: string;
  durationMs: number;
  outcome: OperationOutcome<ModelSuccessValue>;
}

export interface ToolBatchBeforePayload {
  callCount: number;
  /** Bounded, deduplicated snapshot labels; never arguments. */
  toolNames: readonly string[];
}

export interface ToolBatchActionSummary {
  /** Total action-tool calls in the batch (un-deduplicated). */
  dispatches: number;
  /** Accepted/executed skill step units (`skill__sequence` counts its valid steps; rejected/cancelled contribute 0). */
  units: number;
  /** Action-tool calls that failed or were rejected during batch dispatch. */
  rejected: number;
}

export interface ToolBatchAfterPayload {
  callCount: number;
  durationMs: number;
  /** Result status counts for the whole batch, not per-handler timings. */
  statusCounts: Readonly<Record<string, number>>;
  /** Bounded counts for game-agnostic action tools (`skill__execute`, `skill__sequence`, `skill__queue_next`). */
  actionSummary?: ToolBatchActionSummary;
}

export interface ContextBuildValue {
  modelCallId: string;
  selectedEntryCount: number;
  documentRefCount: number;
  estimatedInputTokens?: number;

  /** Estimated tokens that match the previous request's prefix. */
  estimatedCacheablePrefixTokens?: number;

  /** First request segment that differs from the previous request. */
  cacheBreak?: ContextCacheSegmentKind;

  /** History index behind `cacheBreak: "history"`, when known. */
  cacheBreakIndex?: number;

  /** History window and trim evidence, mirrored from the build trace. */
  history?: ContextHistoryTrace;

  truncated: boolean;
}

export interface ContextBuildAfterPayload {
  modelCallId: string;
  durationMs: number;
  outcome: OperationOutcome<ContextBuildValue>;
}

export interface CompactionBeforePayload {
  reason: string;
  targetTokens: number;
}

export interface CompactionValue {
  checkpointId: string;
  tokensBefore: number;
  tokensAfter: number;
}

export interface CompactionAfterPayload {
  reason: string;
  durationMs: number;
  outcome: OperationOutcome<CompactionValue>;
}

export interface EventDecisionPayload {
  eventCount: number;
  eventIds: readonly string[];
  handling: string;
  urgency: string;
  wakeup: boolean;
  deferred: boolean;
}

export interface SubagentFinishedPayload {
  status: string;
  completeness: "complete" | "partial";
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  reportPresent: boolean;
  truncated: boolean;
}

export interface HookPayloadMap {
  "session:ready": SessionReadyPayload;
  "model:before": ModelBeforePayload;
  "model:after": ModelAfterPayload;
  "tool:batch_before": ToolBatchBeforePayload;
  "tool:batch_after": ToolBatchAfterPayload;
  "context:build_after": ContextBuildAfterPayload;
  "context:before_compact": CompactionBeforePayload;
  "context:after_compact": CompactionAfterPayload;
  "event:decision": EventDecisionPayload;
  "subagent:finished": SubagentFinishedPayload;
}

/**
 * Read-only delivery envelope. Every field is correlation or bounded
 * diagnostic data; Prompt text, tool arguments, documents, raw provider
 * responses, and credentials are never part of the contract.
 *
 * `ownerSessionId`, `sessionId`, and `SessionReadyPayload.worldSessionId` are
 * trusted in-process correlation labels. An external sink is responsible for
 * mapping them to stable redacted values; this manager does not guess which
 * identities a deployment considers sensitive.
 */
export interface HookEnvelope<
  K extends HookEventName = HookEventName,
  P = Record<string, unknown>,
> {
  readonly eventId: string;
  readonly event: K;
  readonly operationId: string;
  readonly scope: HookScope;
  readonly ownerSessionId: SessionId;
  readonly sessionId: SessionId;
  readonly turnId?: TurnId;
  readonly runId?: RunId;
  readonly taskId?: ExternalExecutionId;
  readonly occurredAt: number;
  readonly payload: Readonly<P>;
}

export type HookDeliveryResult =
  | { accepted: true }
  | {
      accepted: false;
      reason: "queue_full" | "disposed" | "invalid_event";
    };

export interface HookHandlerContext {
  /** Signals a timeout; it cannot force-terminate a non-cooperative handler. */
  readonly signal: AbortSignal;
}

export type HookHandler = (
  event: Readonly<HookEnvelope>,
  context: HookHandlerContext
) => Promise<void>;

export interface HookRegistration {
  id: string;
  events: readonly HookEventName[];
  handle: HookHandler;
  timeoutMs: number;
}

/**
 * Cumulative counters plus a point-in-time pending count.
 *
 * Completed, failed, and timedOut count handler calls; a call that times out
 * is counted as timedOut only, even if it settles later. Dropped counts events
 * that were never delivered to a handler (invalid, queue_full, disposed,
 * leftover on dispose) and per-handler skips (paused, pending_limit); one
 * event skipped for two handlers contributes two drops.
 */
export interface HookDrainReport {
  completed: number;
  failed: number;
  timedOut: number;
  dropped: number;

  /** Queued events plus in-flight handler calls at report time. */
  pending: number;
}

export interface HookManagerStats extends HookDrainReport {
  queuedEvents: number;
  queuedBytes: number;
  inFlight: number;
  registeredHandlers: number;
  lateSettled: number;
}

export interface HookDiagnostic {
  kind:
    | "hook_error"
    | "hook_timeout"
    | "hook_dropped"
    | "handler_dropped"
    | "late_settled";
  /** Absent for event-level drops that belong to no single handler. */
  hookId?: string;
  event: HookEventName;
  operationId: string;
  errorCode?: string;
}

export type HookErrorCode = "invalid_configuration";

export class HookError extends Error {
  readonly code: HookErrorCode;

  constructor(
    code: HookErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "HookError";
    this.code = code;
  }
}

export interface HookManager {
  register(input: HookRegistration): () => void;

  /** Bounded copy and enqueue only; never awaits a handler. */
  emit(event: HookEnvelope): HookDeliveryResult;

  /** Test/operations only; never on a per-model-request critical path. */
  flush(input: {
    deadlineAt: number;
    signal?: AbortSignal;
  }): Promise<HookDrainReport>;

  /** Diagnostic snapshot with cumulative counters. */
  stats(): HookManagerStats;

  /**
   * Stops accepting events, drains within the configured deadline, then
   * discards leftovers and signals cancellation to in-flight calls. A
   * non-cooperative handler remains pending and may still settle later, so
   * counters observed after this resolves can differ from the returned report.
   */
  dispose(): Promise<HookDrainReport>;
}

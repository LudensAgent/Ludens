import type {
  ExternalExecutionId,
  MessageId,
  RunId,
  SessionId,
  ToolCallId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";

export const EXECUTION_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
] as const;

export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const EXECUTION_TERMINAL_STATUSES = [
  "completed",
  "failed",
  "cancelled",
] as const;

export type ExecutionTerminalStatus =
  (typeof EXECUTION_TERMINAL_STATUSES)[number];

export function isExecutionStatus(
  value: unknown
): value is ExecutionStatus {
  return (
    typeof value === "string" &&
    (EXECUTION_STATUSES as readonly string[]).includes(value)
  );
}

export function isExecutionTerminalStatus(
  value: unknown
): value is ExecutionTerminalStatus {
  return (
    typeof value === "string" &&
    (EXECUTION_TERMINAL_STATUSES as readonly string[]).includes(
      value
    )
  );
}

/**
 * True when an external executor has definitively stopped running an execution
 * whose world-effect outcome remains `unknown`. Distinct from control-plane
 * uncertainty (where the execution may still be running).
 */
export function isSettledUnknownSnapshot(
  snapshot: ExecutionSnapshot | undefined
): snapshot is ExecutionSnapshot & { status: "unknown"; settled: true } {
  return (
    snapshot !== undefined &&
    snapshot.status === "unknown" &&
    snapshot.settled === true
  );
}

/**
 * True when an execution snapshot represents a control-plane closed state:
 * either a confirmed terminal outcome (`completed`, `failed`, `cancelled`) or
 * an executor-settled `unknown` outcome.
 */
export function isExecutionSnapshotSettled(
  snapshot: ExecutionSnapshot | undefined
): boolean {
  return (
    snapshot !== undefined &&
    (isExecutionTerminalStatus(snapshot.status) ||
      isSettledUnknownSnapshot(snapshot))
  );
}

export const EXECUTION_ACTORS = [
  "agent",
  "runtime",
  "operator",
  "adapter",
] as const;

export type ExecutionActor = (typeof EXECUTION_ACTORS)[number];

export interface ExecutionOrigin {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  toolCallId: ToolCallId;
}

export interface ExecutionBinding {
  portId: string;
  /** Adapter-provided environment / actor instance scope. */
  scopeId: string;
}

export interface ExecutionAccessContext {
  sessionId: SessionId;

  /** Audit label only, never an authority token. */
  actor: ExecutionActor;
  authorizationRef?: string;
}

export interface ExecutionValidity {
  decisionVersion?: string;
  worldRevision?: string;

  /** Information time behind the decision, not the start time. */
  observedAt?: number;

  /** Limits the first start only, not the running task lifetime. */
  notAfter?: number;
}

export interface ExecutionStartRequest extends ExecutionOrigin {
  capability: string;
  arguments: Record<string, unknown>;
  validity?: ExecutionValidity;

  /** Stable across retries; defaults from the full origin. */
  idempotencyKey?: string;

  /** Trusted tool / Adapter declaration, never model-supplied. */
  resourceKeys?: readonly string[];
}

export interface ExecutionProgress {
  stage?: string;
  /** Fraction in [0, 1]. */
  fraction?: number;
  summary: string;
}

/** Operation-sequence range that was never individually persisted. */
export interface ExecutionProgressSequenceGap {
  readonly fromSequence: number;
  readonly toSequence: number;
}

/**
 * One durable execution-level progress record. `revision` is P6-owned and
 * monotonic per execution; `operationSequence` and `eventId` remain the
 * Adapter operation's identity.
 */
export interface ExecutionProgressRecord {
  /**
   * L4 execution-level event identity; it embeds the Adapter operation event
   * id (`operationEventId`) and is the P6 idempotence key.
   */
  readonly eventId: string;
  readonly revision: number;
  readonly occurredAt: number;
  readonly operationId: string;
  readonly callId: string;
  readonly path: string;
  readonly operationSequence: number;
  /** Adapter admission environment the progress belongs to. */
  readonly environmentRevision?: string;
  /** First received sequence represented when a record coalesced events. */
  readonly firstOperationSequence?: number;
  /** Number of received events represented; 1 or absent for a single event. */
  readonly coalescedCount?: number;
  /** Bounded exact ranges that were never individually received. */
  readonly gaps?: readonly ExecutionProgressSequenceGap[];
  /** True when more gap ranges existed than the retained bound. */
  readonly gapSummaryTruncated?: boolean;
  /** Legacy single-range form; readers normalize it into `gaps`. */
  readonly gap?: ExecutionProgressSequenceGap;
  readonly stage?: string;
  readonly fraction?: number;
  readonly summary: string;
}

/**
 * Durable per-operation dedupe position. It is independent of the bounded
 * history, so a replayed event is still recognized after its record has been
 * truncated.
 */
export interface ExecutionProgressOperationWatermark {
  readonly operationId: string;
  readonly latestSequence: number;
  readonly latestEventId: string;
  readonly latestOccurredAt: number;
  /**
   * Replay anchors. Optional so pre-GC2-B journals stay readable; they survive
   * history truncation, unlike the retained items.
   */
  readonly callId?: string;
  readonly path?: string;
  readonly environmentRevision?: string;
}

export interface ExecutionProgressHistory {
  readonly items: readonly ExecutionProgressRecord[];
  readonly firstRetainedRevision: number;
  readonly latestRevision: number;
  readonly truncated: boolean;
  /**
   * One watermark per operation in this execution. Optional additive field:
   * journals written before watermarks remain readable and are treated as
   * legacy (watermarks are rebuilt only from retained items and never claim
   * to prove the truncated history).
   */
  readonly operationWatermarks?: readonly ExecutionProgressOperationWatermark[];
  /** `legacy` when watermarks were derived from a pre-watermark journal. */
  readonly watermarkState?: "complete" | "legacy";
}

/**
 * The bounded shutdown outcome of the progress ingress. `incomplete` means a
 * journal writer was still running at the deadline; it is not cancelled, and
 * `whenSettled` resolves after the declared post-shutdown writes finish.
 */
export interface ExecutionProgressIngressShutdownResult {
  readonly status: "drained" | "incomplete";
  readonly undrainedEvents: number;
  readonly activeWriters: number;
  /**
   * True once the writers captured at shutdown have settled. A settled
   * `incomplete` result means the bounded shutdown finished with known drops;
   * a retry may treat the step as complete, but the drops stay recorded.
   */
  readonly settled: boolean;
  readonly whenSettled: Promise<void>;
}

/** One bounded page of durable progress for a single execution. */
export interface ExecutionProgressPage {
  readonly executionId: ExternalExecutionId;
  readonly items: readonly ExecutionProgressRecord[];
  readonly firstRetainedRevision: number;
  readonly latestRevision: number;
  readonly truncated: boolean;
  /**
   * Continuation bound to the execution, the history revision and the last
   * returned revision. A changed history rejects the cursor as stale.
   */
  readonly nextCursor?: string;
}

/**
 * Progress evidence carried on an external execution event. It is not a
 * terminal Notice and must never be delivered through the wakeup path.
 */
export interface ExecutionProgressEvidence {
  readonly eventId: string;
  readonly occurredAt: number;
  readonly operationId: string;
  readonly callId: string;
  readonly path: string;
  readonly operationSequence: number;
  /** Adapter admission environment the evidence belongs to. */
  readonly environmentRevision?: string;
  /** First received sequence represented when ingress coalesced events. */
  readonly firstOperationSequence?: number;
  /** Number of received events represented by this coalesced event. */
  readonly coalescedCount?: number;
  /** Bounded exact ranges inside the record that were never received. */
  readonly gaps?: readonly ExecutionProgressSequenceGap[];
  /** True when more gap ranges existed than the retained bound. */
  readonly gapSummaryTruncated?: boolean;
  /** Legacy single-range form; readers normalize it into `gaps`. */
  readonly gap?: ExecutionProgressSequenceGap;
  readonly stage?: string;
  readonly fraction?: number;
  readonly summary: string;
}

export interface ExecutionSnapshot {
  executionId: ExternalExecutionId;

  status: ExecutionStatus;

  /**
   * True only when the external executor has definitively stopped running an
   * execution whose world-effect outcome remains `unknown`. Must never be set
   * on active (`queued` / `running`) snapshots or when execution liveness is
   * uncertain.
   */
  settled?: boolean;

  /** Known state revision; may be absent when unknown. */
  revision?: number;
  observedAt: number;
  summary: string;

  resultRefs?: readonly string[];
  progress?: ExecutionProgress;
  error?: { code: string; message: string };
}

export const EXTERNAL_EXECUTION_EVENT_TYPES = [
  "progress",
  "completed",
  "failed",
  "cancelled",
  "important_event",
] as const;

export type ExternalExecutionEventType =
  (typeof EXTERNAL_EXECUTION_EVENT_TYPES)[number];

export interface ExternalExecutionEvent {
  eventId: string;
  executionId: ExternalExecutionId;

  /** Ordering against getStatus snapshots for one execution. */
  revision: number;
  occurredAt: number;

  type: ExternalExecutionEventType;
  summary: string;

  /**
   * Authoritative state for progress/terminal events. On `important_event`, a
   * settled `unknown` snapshot closes the execution at the control plane while
   * keeping its outcome `unknown`, an unsettled `unknown` snapshot marks the
   * execution unconfirmed, and known snapshots are ignored (`ignored_snapshot`)
   * so milestone notices cannot mutate state.
   */
  snapshot?: ExecutionSnapshot;
  resultRefs?: readonly string[];

  /** Ordinary progress evidence; it never creates a Notice or wakeup. */
  progress?: ExecutionProgressEvidence;
}

export type ExecutionStartResult =
  | {
      kind: "accepted";
      executionId: ExternalExecutionId;
      snapshot: ExecutionSnapshot;

      /** True when an existing logical start was returned. */
      deduplicated: boolean;

      /** Whether the P1 ExecutionRef projection is already current. */
      refSync: "synced" | "pending";
    }
  | {
      kind: "uncertain";
      executionId: ExternalExecutionId;
      reason: string;
    };

export type ExecutionCancelResult =
  | { kind: "requested"; executionId: ExternalExecutionId }
  | { kind: "already_terminal"; snapshot: ExecutionSnapshot }
  | { kind: "unsupported"; reason: string }
  | {
      kind: "unconfirmed";
      executionId: ExternalExecutionId;
      reason: string;
    };

export interface ExecutionRecoveryReport {
  checked: number;
  reconciled: number;
  unknown: number;
  pendingRefSync: number;
  pendingDelivery: number;
  /** Executions whose progress replay produced at least one page. */
  progressReplayed?: number;
  /** New progress events appended from replay (duplicates excluded). */
  progressEvents?: number;

  nextCursor?: string;
  issues: Array<{
    executionId?: ExternalExecutionId;
    code: string;
    message: string;
  }>;
}

export interface ExecutionRuntime {
  start(
    request: ExecutionStartRequest,
    access: ExecutionAccessContext,
    signal?: AbortSignal
  ): Promise<ExecutionStartResult>;

  getStatus(
    executionId: ExternalExecutionId,
    access: ExecutionAccessContext,
    signal?: AbortSignal
  ): Promise<ExecutionSnapshot>;

  /**
   * Bounded durable progress history for one owned execution. Ordinary
   * progress never creates a Notice and never starts a turn.
   */
  getProgress(
    executionId: ExternalExecutionId,
    access: ExecutionAccessContext,
    input?: { cursor?: string; limit?: number; signal?: AbortSignal }
  ): Promise<ExecutionProgressPage>;

  cancel(
    executionId: ExternalExecutionId,
    request: { requestId: string; reason: string },
    access: ExecutionAccessContext,
    signal?: AbortSignal
  ): Promise<ExecutionCancelResult>;

  /**
   * Session/scoped open or unknown execution summaries. Terminal records are
   * filtered out, so a page may be shorter than `limit`; continue while
   * `nextCursor` is present.
   */
  list(input: {
    access: ExecutionAccessContext;
    cursor?: string;
    limit?: number;
  }): Promise<{
    items: ExecutionSnapshot[];
    nextCursor?: string;
  }>;

  recover(
    input: {
      sessionId?: SessionId;
      cursor?: string;
      limit?: number;
    },
    signal?: AbortSignal
  ): Promise<ExecutionRecoveryReport>;

  /**
   * The latest bounded ingress shutdown result, or null before shutdown.
   * Compositions that release the journal must await `whenSettled` when the
   * status is `incomplete`.
   */
  getProgressIngressShutdown(): ExecutionProgressIngressShutdownResult | null;

  shutdown(): Promise<void>;
}

/** One bound Adapter execution interface; no multi-driver routing. */
export interface ExternalExecutionRequest
  extends ExecutionStartRequest {
  /** Allocated and persisted by P6 before start. */
  executionId: ExternalExecutionId;
  binding: ExecutionBinding;
  idempotencyKey: string;
  requestFingerprint: string;
}

export type ExternalStartReply =
  | { kind: "accepted"; snapshot: ExecutionSnapshot }
  | { kind: "rejected"; code: string; reason: string };

export type ExternalStatusReply =
  | { kind: "known"; snapshot: ExecutionSnapshot }
  | { kind: "unknown"; reason: string };

export type ExternalCancelReply =
  | { kind: "requested" }
  | { kind: "terminal"; snapshot: ExecutionSnapshot }
  | { kind: "unsupported"; reason: string };

/**
 * One bounded, read-only replay page requested from the Adapter for a known
 * operation. Replay never invokes or settles anything and never proves
 * completion.
 */
export interface ExecutionProgressReplayRequest {
  readonly operationId: string;
  readonly afterSequence?: number;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ExecutionProgressReplayEvent {
  readonly operationId: string;
  readonly sequence: number;
  readonly eventId: string;
  readonly occurredAt: number;
  readonly environmentRevision: string;
  readonly stage?: string;
  readonly fraction?: number;
  readonly summary: string;
}

export interface ExecutionProgressReplayPage {
  readonly operationId: string;
  readonly environmentRevision: string;
  readonly latestSequence: number;
  readonly firstRetainedSequence: number | null;
  readonly events: readonly ExecutionProgressReplayEvent[];
  readonly retentionGap: boolean;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export type ExecutionOperationStatusReply =
  | {
      readonly kind: "terminal";
      readonly status: "completed" | "failed" | "cancelled";
      readonly summary: string;
      readonly observedAt: number;
    }
  | { readonly kind: "unknown"; readonly reason: string };

export type ExecutionProgressReplay =
  | { readonly kind: "page"; readonly page: ExecutionProgressReplayPage }
  | {
      readonly kind: "unknown_operation";
      readonly operationId: string;
      readonly reason: string;
    }
  | {
      readonly kind: "unavailable";
      readonly operationId: string;
      readonly reason: string;
    }
  | {
      readonly kind: "invalid_request";
      readonly operationId: string;
      readonly reason: string;
    }
  | {
      readonly kind: "invalid_cursor";
      readonly operationId: string;
      readonly reason: string;
    }
  | {
      readonly kind: "unsupported";
      readonly operationId: string;
      readonly reason: string;
    };

export interface ExecutionPort {
  readonly binding: ExecutionBinding;

  start(
    request: ExternalExecutionRequest,
    signal?: AbortSignal
  ): Promise<ExternalStartReply>;

  getStatus(
    executionId: ExternalExecutionId,
    signal?: AbortSignal
  ): Promise<ExternalStatusReply>;

  cancel(
    executionId: ExternalExecutionId,
    request: { requestId: string; reason: string },
    signal?: AbortSignal
  ): Promise<ExternalCancelReply>;

  subscribe(
    listener: (event: ExternalExecutionEvent) => void
  ): () => void;

  /**
   * Optional bounded progress replay. A port that cannot replay must report
   * that capability honestly; absence is never interpreted as zero progress.
   * Recovery also requires `getOperationStatus`; without it replay is deferred.
   */
  readOperationProgress?(
    request: ExecutionProgressReplayRequest,
    signal?: AbortSignal
  ): Promise<ExecutionProgressReplay>;

  /**
   * Optional authoritative operation status. Recovery uses a confirmed
   * terminal status to skip replay for that operation; an unknown reply never
   * proves that a non-terminal operation is safe or unsafe to replay. Replay
   * is deferred when this method is absent.
   */
  getOperationStatus?(
    operationId: string,
    signal?: AbortSignal
  ): Promise<ExecutionOperationStatusReply>;
}

export interface ExecutionVersionCheckInput {
  binding: ExecutionBinding;
  origin: ExecutionOrigin;
  capability: string;
  arguments: Record<string, unknown>;
  validity?: ExecutionValidity;
}

export type ExecutionVersionCheck =
  | { valid: true; checked: readonly string[] }
  | { valid: false; reason: string };

export interface ExecutionVersionGuard {
  validate(
    input: ExecutionVersionCheckInput,
    signal?: AbortSignal
  ): Promise<ExecutionVersionCheck>;
}

/**
 * Read-only origin validation before any external side effect. The
 * composition layer implements it from P1; the execution core never reads P1
 * storage directly.
 */
export interface ExecutionOriginValidator {
  validate(
    origin: ExecutionOrigin
  ): Promise<{ valid: boolean; reason?: string }>;
}

export const EXECUTION_LAUNCH_PHASES = [
  "prepared",
  "dispatching",
  "accepted",
  "rejected",
  "uncertain",
] as const;

export type ExecutionLaunchPhase =
  (typeof EXECUTION_LAUNCH_PHASES)[number];

export const EXECUTION_KNOWLEDGE_STATES = [
  "known",
  "unknown",
] as const;

export type ExecutionKnowledge =
  (typeof EXECUTION_KNOWLEDGE_STATES)[number];

export const EXECUTION_REF_SYNC_STATES = [
  "none",
  "pending",
  "synced",
] as const;

export type ExecutionRefSync =
  (typeof EXECUTION_REF_SYNC_STATES)[number];

export const NOTICE_DELIVERY_STAGES = [
  "pending_observation",
  "pending_wakeup",
  "settled",
] as const;

export type NoticeDeliveryStage =
  (typeof NOTICE_DELIVERY_STAGES)[number];

export interface ExecutionNotice {
  id: string;
  executionId: ExternalExecutionId;
  origin: ExecutionOrigin;

  /** Absent for runtime uncertainty notices. */
  revision?: number;
  type: "completed" | "failed" | "cancelled" | "important_event";
  occurredAt: number;
  summary: string;
  resultRefs: readonly string[];
}

export type ExecutionNoticeWakeupState =
  | { state: "pending"; reason: string }
  | { state: "not_required"; reason: string }
  | { state: "started"; turnId: TurnId; runId: RunId };

export type ExecutionNoticeDeliveryResult =
  | {
      stage: "pending";
      reason: string;
      retryable: boolean;
    }
  | {
      stage: "observed";
      observationMessageIds: readonly MessageId[];
      wakeup: ExecutionNoticeWakeupState;
    };

/** Composition adapter that delivers one persisted execution notice. */
export interface ExecutionNoticeSink {
  deliver(
    notice: ExecutionNotice,
    signal?: AbortSignal
  ): Promise<ExecutionNoticeDeliveryResult>;
}

export interface NoticeDeliveryRecord {
  notice: ExecutionNotice;
  stage: NoticeDeliveryStage;
  observationMessageIds?: readonly string[];
  turnId?: TurnId;
  runId?: RunId;
  attempts: number;
  nextAttemptAt?: number;
  lastError?: string;

  /** Why delivery settled without a wakeup. */
  settledReason?: string;
}

export interface ExecutionCancelIntent {
  requestId: string;
  reason: string;
  actor: ExecutionActor;
  state: "pending" | "requested" | "confirmed" | "unsupported";
}

export interface ExecutionControlRecord {
  executionId: ExternalExecutionId;
  origin: ExecutionOrigin;
  binding: ExecutionBinding;
  capability: string;
  idempotencyKey: string;
  requestFingerprint: string;
  resourceKeys: readonly string[];
  validity?: ExecutionValidity;

  version: number;
  phase: ExecutionLaunchPhase;
  createdAt: number;
  updatedAt: number;

  knowledge: ExecutionKnowledge;
  lastKnown?: ExecutionSnapshot;

  refSync: ExecutionRefSync;
  cancelIntent?: ExecutionCancelIntent;
  notifications: readonly NoticeDeliveryRecord[];

  /**
   * Bounded ordinary progress history. Optional so journals written before
   * this field remain readable without a format bump.
   */
  progressHistory?: ExecutionProgressHistory;

  lastIssue?: { code: string; message: string };
}

/**
 * A control record is closed for further execution-state changes when the
 * request was rejected or cancelled before dispatch, a terminal snapshot is
 * known, or the external executor settled the execution with an `unknown`
 * outcome. Independent delivery/ref-sync facts may still be pending.
 */
export function isExecutionClosed(
  record: ExecutionControlRecord
): boolean {
  return (
    record.phase === "rejected" ||
    isExecutionSnapshotSettled(record.lastKnown)
  );
}

export type ReservationResult =
  | { kind: "created"; record: ExecutionControlRecord }
  | { kind: "existing"; record: ExecutionControlRecord }
  | {
      kind: "conflict";
      code: "key_mismatch" | "resource_busy";
      executionIds: ExternalExecutionId[];
    };

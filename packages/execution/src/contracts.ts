/**
 * Public L4 contracts: the narrow Adapter Port, trusted grant authority,
 * execution material, bounded reports, and the runtime interface.
 *
 * L4 consumes a FixedExecutionDescription and interprets it inside a trusted
 * Adapter environment. It never resolves `latest`, chooses a goal or method,
 * creates an L7 Run, or re-implements the Core P6 Journal/Notice state
 * machine. Everything here is game-agnostic.
 */

import type {
  GameVersion,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import type {
  FixedExecutionDescription,
  StaticBudgetGrant,
  StaticBudgetRequest,
} from "@ludensagent/capabilities/resolution/fixed-description";

export const EXECUTION_MATERIAL_FORMAT = "ludens.execution-material" as const;
export const EXECUTION_MATERIAL_SCHEMA_VERSION = 1 as const;
export const SUPPORTED_FIXED_EXECUTION_SCHEMA_VERSION = 1 as const;
export const INTERPRETER_VERSION = "l4-ir-schema-1" as const;
export const JS_INTERPRETER_VERSION = "l4-js-schema-1" as const;
export const SUPPORTED_INTERPRETER_VERSIONS = [INTERPRETER_VERSION, JS_INTERPRETER_VERSION] as const;

export interface ExecutionBindingRef {
  readonly portId: string;
  readonly scopeId: string;
}

export interface ExecutionOriginRef {
  readonly sessionId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly toolCallId: string;
}

export interface AdapterEnvironmentSnapshot {
  readonly adapterId: string;
  readonly gameId?: string;
  readonly gameVersion: GameVersion;
  readonly environmentRevision: string;
  readonly capabilities?: readonly string[];
}

export interface BaseImplementationIdentity {
  readonly registrationId: string;
  readonly providerRegistrationRevision: string;
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
}

export interface AdapterEffectDeclaration {
  readonly effectKey: string;
  readonly amount: number;
}

export interface AdapterOperationRequest {
  /** Stable L4 operation identity; retries reuse it. */
  readonly operationId: string;
  /** Enclosing skill execution id shared across operations in the same run/sequence. */
  readonly executionId?: string;
  readonly implementation: BaseImplementationIdentity;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly reservedEffects: readonly AdapterEffectDeclaration[];
  readonly signal?: AbortSignal;
}

export const ADAPTER_OPERATION_STATUSES = [
  "completed",
  "rejected",
  "failed",
  "unknown",
  "cancelled",
] as const;

export type AdapterOperationStatus =
  (typeof ADAPTER_OPERATION_STATUSES)[number];

export interface AdapterOperationEvidence {
  readonly ref: string;
  readonly kind: string;
  readonly observedAt: number;
  readonly hash?: string;
}

export interface AdapterOperationResult {
  readonly operationId: string;
  readonly status: AdapterOperationStatus;
  readonly summary: string;
  readonly observedAt: number;
  readonly evidence: readonly AdapterOperationEvidence[];

  /** Effects the Adapter actually consumed, when it can report them. */
  readonly consumedEffects: readonly AdapterEffectDeclaration[];

  /** False means the Adapter cannot confirm the effect boundary. */
  readonly effectsKnown: boolean;

  /** Base call output used by value references and root outputs. */
  readonly output?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface AdapterOperationLookup {
  readonly status: "known" | "unknown";
  readonly result?: AdapterOperationResult;
  readonly reason?: string;
}

export interface AdapterValidationRequest {
  readonly operationId?: string;
  readonly expected: Readonly<Record<string, unknown>>;
  readonly observed: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

/**
 * Read-only pre-admission input validation. The Adapter checks the same inputs
 * its invoke path would reject, without invoking, allocating an operation,
 * reserving an effect, or changing state.
 */
export interface AdapterInputValidationRequest {
  readonly implementation: BaseImplementationIdentity;
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

export interface AdapterInputValidationIssue {
  /** Field path relative to the Skill inputs, for example `inputs.target`. */
  readonly path: string;
  readonly message: string;
}

export interface AdapterInputValidationResult {
  readonly valid: boolean;
  readonly issues: readonly AdapterInputValidationIssue[];
}

export interface AdapterValidationResult {
  readonly valid: boolean;
  readonly summary: string;
  readonly evidence: readonly AdapterOperationEvidence[];
}

export interface AdapterEffectReserveRequest {
  readonly operationId: string;
  readonly implementation: BaseImplementationIdentity;
  readonly effects: readonly AdapterEffectDeclaration[];
  readonly signal?: AbortSignal;
}

export type AdapterEffectReserveReply =
  | { readonly kind: "reserved" }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "unsupported"; readonly reason: string };

export interface AdapterEffectSettleRequest {
  readonly operationId: string;
  readonly reserved: readonly AdapterEffectDeclaration[];
  readonly consumed: readonly AdapterEffectDeclaration[];
  readonly outcome: AdapterOperationStatus;
}

/**
 * One trusted base implementation. `invoke` performs exactly one bounded
 * Adapter operation; it does not start another Skill or choose a strategy.
 */
export interface BaseSkillImplementation {
  readonly readOnly?: boolean;
  readonly identity: BaseImplementationIdentity;

  /** Trusted effect declaration used for pre-side-effect budgeting. */
  declareEffects?(
    inputs: Readonly<Record<string, unknown>>,
  ): readonly AdapterEffectDeclaration[];

  invoke(request: AdapterOperationRequest): Promise<AdapterOperationResult>;
}

/**
 * Adapter-reported progress for exactly one dispatched operation.
 *
 * The Adapter owns `operationId`, `sequence`, `eventId`, the environment
 * snapshot it was admitted against, and the bounded summary. It never reports
 * completion: the terminal result still comes from `AdapterOperationResult`
 * or `getOperationStatus`.
 */
export interface AdapterOperationProgress {
  readonly operationId: string;
  /** Strictly increasing within one operationId, starting at 1. */
  readonly sequence: number;
  /** Stable within the operation; normally derived from operationId+sequence. */
  readonly eventId: string;
  readonly occurredAt: number;
  readonly environmentRevision: string;
  readonly stage?: string;
  /** Optional; finite and within [0, 1] when present. */
  readonly fraction?: number;
  /**
   * A bounded, factual milestone the Agent may choose to act on before the
   * operation ends (for example a long delegation near its time budget). It
   * is not a completion claim and does not change the operation. L4 routes
   * each marked event as a standalone `important_event` notice; an adapter
   * should report at most one important milestone per operation. The notice
   * carries only the bounded summary: an important event's `stage` and
   * `fraction` remain in the adapter's own record.
   */
  readonly important?: boolean;
  readonly summary: string;
}

/**
 * One bounded, read-only replay page of an operation's persisted progress.
 *
 * `events` are ascending and contain only events the Adapter actually
 * persisted; a retention gap is reported through `firstRetainedSequence` and
 * `retentionGap`, never filled with inferred events. `hasMore` describes only
 * pagination. `environmentRevision` is the
 * admission snapshot of the operation, not the current environment: replay is
 * evidence about the past and stays readable after a reconnect.
 */
export interface AdapterOperationProgressReplayPage {
  readonly operationId: string;
  readonly environmentRevision: string;
  /** Latest persisted sequence; 0 when no progress was retained. */
  readonly latestSequence: number;
  /** Lowest retained sequence, or null when nothing is retained. */
  readonly firstRetainedSequence: number | null;
  readonly events: readonly AdapterOperationProgress[];
  /**
   * True when the requested position predates the retained window, so
   * persisted history before it was dropped by Adapter retention. This is the
   * only field a reconciler may turn into a gap marker; it never means
   * "another page exists".
   */
  readonly retentionGap: boolean;
  /** True when further events follow this page. */
  readonly hasMore: boolean;
  /** Opaque continuation cursor; null when no newer event follows the page. */
  readonly nextCursor: string | null;
}

/**
 * Request exactly one replay page. Use either `afterSequence` or `cursor`, not
 * both. `limit` is bounded by the Adapter and is a request, not a guarantee.
 * Replay never invokes, executes a primitive, changes phase/result/effects, or
 * creates an event.
 */
export interface AdapterOperationProgressReplayRequest {
  readonly operationId: string;
  /** Return events with sequence strictly greater than this value. */
  readonly afterSequence?: number;
  /** Opaque cursor returned by a previous page. */
  readonly cursor?: string;
  /** Requested page size; the Adapter bounds it. */
  readonly limit?: number;
}

/**
 * Replay result. A non-page result never carries events. `invalid_cursor`
 * states why a cursor could not be used (malformed, foreign operation, or
 * stale encoding); it is a fact about the request, not a retention gap.
 */
export type AdapterOperationProgressReplay =
  | {
      readonly kind: "page";
      readonly page: AdapterOperationProgressReplayPage;
    }
  | {
      readonly kind: "unknown_operation";
      readonly operationId: string;
      readonly reason: string;
    }
  | {
      /**
       * The record may exist but cannot be read safely: the store failed, or
       * the record belongs to another binding and must stay hidden. Never
       * treat this as absence or as zero progress.
       */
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

/*
 * L4 may further bound the lifecycle summary (512 UTF-8 bytes) so a runtime
 * event stays small; the Adapter's persisted event keeps its own bound.
 */

/**
 * Narrow L4-facing Adapter port. All inputs and results are structured; no
 * game SDK object, function closure, or world reference crosses this seam.
 */
export interface SkillAdapterPort {
  readonly binding: ExecutionBindingRef;

  getEnvironment(signal?: AbortSignal): Promise<AdapterEnvironmentSnapshot>;

  getBaseImplementation(
    identity: BaseImplementationIdentity,
  ): Promise<BaseSkillImplementation | null>;

  validate?(
    request: AdapterValidationRequest,
  ): Promise<AdapterValidationResult>;

  /**
   * Optional read-only input check before admission. It must not invoke the
   * implementation, allocate an operation, reserve effects or write state;
   * the admitted path still validates again before side effects. Omitting it
   * means L6 contract validation is the only pre-admission check.
   */
  validateInputs?(
    request: AdapterInputValidationRequest,
  ): Promise<AdapterInputValidationResult>;

  /** Reconciliation lookup for an operation whose outcome was unknown. */
  getOperationStatus?(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<AdapterOperationLookup>;

  /**
   * Operation-scoped ordinary progress. Optional: an Adapter without this
   * method still executes normally, L4 simply records no granular progress.
   *
   * L4 subscribes before it invokes, so the operation may not exist yet; an
   * Adapter may treat that id as a pending subscription. Delivery must stay
   * bound to this exact `operationId` and its admission
   * `environmentRevision`. Unsubscribe is idempotent. A subscription failure
   * or a throwing unsubscribe must not block dispatch or change a result.
   * Progress never proves operation completion.
   */
  subscribeOperationProgress?(
    operationId: string,
    listener: (event: AdapterOperationProgress) => void,
  ): () => void;

  /**
   * Read one bounded page of persisted progress for reconciliation. Optional:
   * an Adapter without this method simply cannot be replayed; the caller must
   * report the missing capability instead of assuming zero progress.
   *
   * The read is operation-scoped, read-only, and never proves completion. It
   * must not invoke, execute a primitive, change phase/result/effects, or
   * synthesize events; a retention gap is reported, not filled.
   */
  readOperationProgress?(
    request: AdapterOperationProgressReplayRequest,
    signal?: AbortSignal,
  ): Promise<AdapterOperationProgressReplay>;

  /**
   * Reserve before dispatch. The same operationId may be reserved again after
   * a prepared-checkpoint retry with the same implementation identity, so
   * implementations must be idempotent per operationId. Omitting this method
   * records `estimated` when effects are declared, otherwise `none`.
   */
  reserveEffect?(
    request: AdapterEffectReserveRequest,
  ): Promise<AdapterEffectReserveReply>;

  /**
   * Release the reservation for exactly this operation. A recovery may retry
   * settlement for the same operationId after a failed material write, so
   * implementations must treat settlement as idempotent per operationId.
   */
  settleEffect?(request: AdapterEffectSettleRequest): Promise<void>;
}

export interface SkillGrantOperation {
  readonly implementation: BaseImplementationIdentity;
  readonly namespace: string;
  /** Trusted structured inputs for target/parameter checks. */
  readonly inputs: Readonly<Record<string, unknown>>;
}

export interface SkillGrantCheck {
  readonly sessionId: string;
  readonly grantRef: string;
  readonly root: SkillRef;
  readonly requiredNamespaces: readonly string[];
  readonly operation?: SkillGrantOperation;
}

export type SkillGrantDecision =
  | {
      readonly allowed: true;
      readonly grantRef: string;
      readonly allowedNamespaces: readonly string[];
      readonly effectLimits?: readonly AdapterEffectDeclaration[];
    }
  | {
      readonly allowed: false;
      readonly code: string;
      readonly reason: string;
    };

/** Trusted grant source. Never built from model arguments or manifest text. */
export interface SkillGrantAuthority {
  check(
    request: SkillGrantCheck,
    signal?: AbortSignal,
  ): Promise<SkillGrantDecision>;
}

export const SKILL_EXECUTION_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
] as const;

export type SkillExecutionStatus =
  (typeof SKILL_EXECUTION_STATUSES)[number];

export type SkillExecutionTerminalStatus = Extract<
  SkillExecutionStatus,
  "completed" | "failed" | "cancelled"
>;

export type ExecutionCompleteness = "complete" | "partial" | "unknown";

/**
 * Whether declared effects were strictly reserved before dispatch.
 * `none`: no effects declared; `estimated`: declared but not strictly
 * reserved by the Adapter; `strict`: reserved before dispatch.
 */
export type EffectEnforcement = "none" | "estimated" | "strict";

export interface ExecutionCallReport {
  readonly path: string;
  readonly callId: string;
  readonly ref: SkillRef;
  readonly kind: "base" | "derived";
  /** Resolved inputs at dispatch; evidence of the request, not of the effect. */
  readonly inputs?: Readonly<Record<string, unknown>>;
  readonly effectsKnown?: boolean;
  /** Direct one-shot step result on authorized reads, independent of success. */
  readonly output?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly status: AdapterOperationStatus | "derived";
  readonly operationId?: string;
  readonly summary: string;
  readonly observedAt?: number;
  readonly evidence: readonly AdapterOperationEvidence[];
  readonly consumedEffects: readonly AdapterEffectDeclaration[];
}

export interface ExecutionReport {
  readonly executionId: string;
  readonly materialRef: string;
  readonly root: SkillRef;
  readonly descriptionFingerprint: string;
  readonly interpreterVersion: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly status: SkillExecutionStatus;
  readonly stopReason?: string;
  readonly error?: { readonly code: string; readonly message: string };

  /** Root local result: Adapter output for base roots, outputs for derived. */
  readonly output?: unknown;

  readonly calls: readonly ExecutionCallReport[];

  /** Adapter-observed effects only; never copied from expectations. */
  readonly observedEffects: readonly AdapterEffectDeclaration[];

  /** Declared expectations; kept separate from observations. */
  readonly expectedEffects: readonly AdapterEffectDeclaration[];

  /** Bounded diagnostic messages authored by JS skills during this execution. */
  readonly jsLogs?: readonly string[];
  readonly domainValidations: readonly AdapterValidationResult[];
  readonly budgetRequested: StaticBudgetRequest;
  readonly budgetGranted: StaticBudgetGrant;
  readonly budgetConsumed: ExecutionBudgetState;
  readonly validator: {
    readonly validatorId: string;
    readonly validatorVersion: string;
  };
  readonly effectEnforcement: EffectEnforcement;
  readonly completeness: ExecutionCompleteness;
  readonly evidenceRefs: readonly string[];
  readonly untriedPaths: readonly string[];
  readonly environment: AdapterEnvironmentSnapshot;
  readonly binding: ExecutionBindingRef;
}

export interface EffectLedgerEntry {
  readonly reserved: number;
  readonly consumed: number;
}

export interface ExecutionBudgetState {
  readonly calls: number;
  readonly loopIterations: number;
  readonly maxDepthObserved: number;
  readonly effects: Readonly<Record<string, EffectLedgerEntry>>;
}

export interface PendingOperation {
  readonly path: string;
  readonly operationId: string;
  readonly implementation: BaseImplementationIdentity;
  /**
   * IR call id for this operation. Reconciliation reports it instead of the
   * call path so recovered call evidence keeps its authored identity. Older
   * checkpoints may omit it; recovery then falls back to the path.
   */
  readonly callId?: string;
  /**
   * Exact base Skill ref for this operation. Reconciliation needs it to
   * report a nested call's own identity rather than the root's. Older
   * checkpoints may omit it; recovery then falls back to the root ref.
   */
  readonly ref?: SkillRef;
  readonly status: "prepared" | "dispatching";
  readonly preparedAt: number;
}

export interface CallOutput {
  readonly path: string;
  readonly callId: string;
  readonly ref: SkillRef;
  readonly status: AdapterOperationStatus | "derived";
  readonly output?: unknown;
  readonly summary: string;
  readonly observedAt: number;
  readonly evidence: readonly AdapterOperationEvidence[];
  readonly consumedEffects: readonly AdapterEffectDeclaration[];
  readonly effectsKnown?: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}

export type ExecutionProgramPhase =
  | "admitted"
  | "dispatching"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export interface ExecutionTraceEntry {
  readonly path: string;
  readonly node: string;
}

export interface ExecutionProgramState {
  readonly phase: ExecutionProgramPhase;
  readonly programCounter: readonly string[];
  readonly calls: Readonly<Record<string, CallOutput>>;
  readonly pendingOperation?: PendingOperation;
  readonly cancellationRequested: boolean;
  /** Loop iterations fully traced before resume. */
  readonly completedLoopIterations?: readonly string[];
  /** Bounded node-level trace of visited IR nodes. */
  readonly trace?: readonly ExecutionTraceEntry[];
}

export interface ExecutionMaterial {
  readonly format: typeof EXECUTION_MATERIAL_FORMAT;
  readonly schemaVersion: typeof EXECUTION_MATERIAL_SCHEMA_VERSION;
  readonly materialRef: string;
  readonly executionId: string | null;
  readonly sessionId: string;
  readonly origin: ExecutionOriginRef | null;
  readonly description: FixedExecutionDescription;
  readonly descriptionFingerprint: string;
  readonly binding: ExecutionBindingRef;
  readonly environment: AdapterEnvironmentSnapshot;
  readonly interpreterVersion: string;
  readonly expectedEffects: readonly AdapterEffectDeclaration[];
  readonly program: ExecutionProgramState;
  readonly budget: ExecutionBudgetState;
  readonly report: ExecutionReport;
  readonly version: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type MaterialCreateResult =
  | { readonly kind: "created"; readonly material: ExecutionMaterial }
  | { readonly kind: "existing"; readonly material: ExecutionMaterial }
  | {
      readonly kind: "conflict";
      readonly reason: string;
      readonly executionIds: readonly string[];
    };

export interface ExecutionMaterialStore {
  create(material: ExecutionMaterial): Promise<MaterialCreateResult>;
  get(materialRef: string): Promise<ExecutionMaterial | null>;
  findByExecutionId(executionId: string): Promise<ExecutionMaterial | null>;
  update(
    material: ExecutionMaterial,
    expectedVersion: number,
  ): Promise<void>;
  listPending(limit: number): Promise<ExecutionMaterial[]>;
  delete(materialRef: string): Promise<void>;
}

export interface SkillExecutionStartInput {
  readonly executionId: string;
  readonly materialRef: string;
  readonly adapter: SkillAdapterPort;
  readonly grantAuthority?: SkillGrantAuthority;
  readonly effectLimits?: readonly AdapterEffectDeclaration[];
  readonly signal?: AbortSignal;
}

export type SkillExecutionStartOutcome =
  | {
      readonly kind: "accepted";
      readonly executionId: string;
      readonly status: SkillExecutionStatus;
      readonly summary: string;
      /**
       * True only when L4 has definitively stopped running an execution whose
       * world-effect outcome remains `unknown` (distinct from adapter effect
       * settlement).
       */
      readonly settled?: boolean;
      readonly error?: { readonly code: string; readonly message: string };
    }
  | {
      readonly kind: "rejected";
      readonly executionId: string;
      readonly code: string;
      readonly reason: string;
    };

export interface SkillExecutionStatusRecord {
  readonly executionId: string;
  readonly status: SkillExecutionStatus;
  readonly summary: string;
  readonly updatedAt: number;
  readonly resultRefs: readonly string[];
  readonly completeness: ExecutionCompleteness;
  /**
   * True only when L4 is no longer running an execution whose world-effect
   * outcome remains `unknown` (for example after an unconfirmed operation
   * result or an orphaned restart).
   */
  readonly settled?: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}

export type SkillExecutionCancelOutcome =
  | { readonly kind: "requested"; readonly executionId: string }
  | {
      readonly kind: "terminal";
      readonly executionId: string;
      readonly status: SkillExecutionTerminalStatus;
    }
  | { readonly kind: "not_found"; readonly executionId: string }
  | { readonly kind: "unsupported"; readonly reason: string }
  | { readonly kind: "unconfirmed"; readonly reason: string };

export type SkillExecutionLifecycleEventType =
  | "progress"
  | "completed"
  | "failed"
  | "cancelled"
  | "important_event";

/**
 * L4 association of one Adapter operation progress event with the exact
 * Skill execution path. Operation sequence stays Adapter-owned; `revision` on
 * the lifecycle event is the execution-level order.
 */
export interface SkillExecutionProgress {
  readonly operationId: string;
  readonly callId: string;
  readonly path: string;
  readonly operationSequence: number;
  readonly operationEventId: string;
  /** Adapter admission environment the event belongs to. */
  readonly environmentRevision: string;
  readonly stage?: string;
  readonly fraction?: number;
}

export interface SkillExecutionLifecycleEvent {
  readonly eventId: string;
  readonly executionId: string;
  readonly revision: number;
  readonly occurredAt: number;
  readonly type: SkillExecutionLifecycleEventType;
  readonly summary: string;
  readonly status: SkillExecutionStatus;
  readonly resultRefs: readonly string[];
  /**
   * True only when L4 has stopped running an execution whose world-effect
   * outcome remains `unknown`.
   */
  readonly settled?: boolean;
  readonly error?: { readonly code: string; readonly message: string };
  /** Present only for ordinary `progress` events from a Base operation. */
  readonly progress?: SkillExecutionProgress;
}

export interface SkillResultReadInput {
  readonly executionId: string;
  readonly sessionId: string;
  readonly binding?: ExecutionBindingRef;
  /**
   * Opaque continuation from a previous page. It is bound to the execution
   * identity and report revision: malformed, foreign, or out-of-range cursors
   * fail with `invalid_input`, and a changed report fails with `stale_cursor`.
   */
  readonly cursor?: string;
  /** Soft byte cap; one wide UTF-8 code point may exceed it. */
  readonly maxBytes?: number;
}

export interface SkillResultPage {
  readonly executionId: string;
  readonly status: SkillExecutionStatus;
  readonly completeness: ExecutionCompleteness;
  readonly content: string;
  readonly cursor?: string;
  readonly complete: boolean;
  readonly byteLength: number;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly truncated: boolean;
  readonly resultRefs: readonly string[];
}

export interface SkillExecutionRuntime {
  start(
    input: SkillExecutionStartInput,
    signal?: AbortSignal,
  ): Promise<SkillExecutionStartOutcome>;

  getStatus(
    executionId: string,
  ): Promise<SkillExecutionStatusRecord | null>;

  cancel(
    executionId: string,
    request: { readonly requestId: string; readonly reason: string },
  ): Promise<SkillExecutionCancelOutcome>;

  subscribe(
    listener: (event: SkillExecutionLifecycleEvent) => void,
  ): () => void;

  readResult(input: SkillResultReadInput): Promise<SkillResultPage>;

  shutdown(): Promise<void>;
}

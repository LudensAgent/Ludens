import type { ContextPorts } from "@ludensagent/core/context/types.ts";
import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import type {
  ResourceAccessContext,
  ResourceRef,
} from "@ludensagent/core/extensions/types.ts";
import type {
  ExternalExecutionId,
  RunId,
  SessionId,
  ToolCallId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type { DocumentReference } from "@ludensagent/core/session/types.ts";
import type { ReasoningProfile } from "@ludensagent/core/reasoning/types.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";

export const SUBAGENT_ERROR_CODES = [
  "invalid_grant",
  "invalid_budget",
  "invalid_policy",
  "invalid_admission",
  "admission_busy",
  "delegation_denied",
  "delegation_expired",
  "tool_not_delegable",
  "provider_not_granted",
  "budget_exhausted",
] as const;

export type SubagentErrorCode = (typeof SUBAGENT_ERROR_CODES)[number];

export class SubagentError extends Error {
  readonly code: SubagentErrorCode;

  constructor(
    code: SubagentErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SubagentError";
    this.code = code;
  }
}

export function isSubagentError(error: unknown): error is SubagentError {
  return error instanceof SubagentError;
}

export interface ResearchBudget {
  maxModelCalls: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxInputTokensPerCall: number;
  maxOutputTokensPerCall: number;
  maxTotalInputTokens: number;
  maxTotalOutputTokens: number;
  maxResultBytes: number;
  maxEvidenceItems: number;
}

export interface DelegationAdmissionPolicy {
  maxActivePerOwner: number;
  maxActiveGlobal: number;
  maxStartsPerParentRun: number;
  budgetWindowMs: number;
  maxModelCallsPerOwnerWindow: number;
  maxToolCallsPerOwnerWindow: number;
}

/**
 * Trusted delegation scope created by the composition layer. The model never
 * supplies or edits these fields. An empty providerIds list means no provider,
 * never "all providers".
 */
export interface ResearchGrant {
  delegationId: string;
  ownerSessionId: SessionId;
  principalKey: string;
  binding?: ResourceAccessContext["binding"];
  providerIds: readonly string[];
  toolNames: readonly string[];
  expiresAt: number;
  authorizationVersion: string;
}

export interface DelegatedResourcesOptions {
  childSessionId: SessionId;
  grant: ResearchGrant;

  /** Committed parent view captured once for the whole child Run. */
  view: ResourceView;

  /** Tool snapshot from the parent task, used only for eligibility checks. */
  parentTools: ToolRegistry;

  /** Runtime-approved delegable tool names; never model-supplied. */
  approvedToolNames: readonly string[];

  /** Task/model narrowing. Missing means no additional narrowing. */
  requestedToolNames?: readonly string[];

  /** Composition-owned revocation check. Returning false denies new calls. */
  isGrantActive?: () => boolean;

  /** Optional authorization-version check; mismatch denies new calls. */
  currentAuthorizationVersion?: () => string;

  /** Releases the composition-held read lease when the child Run ends. */
  releaseLease?: () => void;

  clock?: () => number;
}

export interface DelegatedResearchResources {
  childSessionId: SessionId;
  delegationId: string;
  generation: number;
  tools: ToolRegistry;
  ports?: ContextPorts;
  isActive(): boolean;
  release(): Promise<void>;
}

export type DelegationAdmissionResult =
  | {
      kind: "admitted";
      reservation: DelegationReservation;
      reused: boolean;
    }
  | {
      kind: "rejected";
      code: "admission_busy" | "budget_exhausted";
      reason: string;
    }
  | { kind: "conflict"; reason: string };

export interface DelegationReservation {
  reservationId: string;
  taskId: ExternalExecutionId;
  ownerSessionId: SessionId;
  parentRunId: RunId;
  fingerprint: string;
  budget: ResearchBudget;
  admittedAt: number;
}

export interface DelegationAdmissionInput {
  taskId: ExternalExecutionId;
  ownerSessionId: SessionId;
  parentRunId: RunId;
  fingerprint: string;
  budget: ResearchBudget;
}

export interface DelegationLedgerSnapshot {
  active: number;
  byOwner: Record<string, number>;
  reservations: DelegationReservation[];
}

export interface DelegationLedger {
  /** Atomic admission plus shared window/total budget reservation. */
  admit(input: DelegationAdmissionInput): DelegationAdmissionResult;

  /** Releases an active reservation; idempotent for unknown ids. */
  release(
    taskId: ExternalExecutionId,
    reservationId: string
  ): "released" | "not_found";

  get(taskId: ExternalExecutionId): DelegationReservation | undefined;
  snapshot(): DelegationLedgerSnapshot;
}

export type ReadLeaseKind =
  | "run"
  | "query"
  | "subagent"
  | "handoff";

export interface ReadLease {
  id: string;
  ownerSessionId: SessionId;
  kind: ReadLeaseKind;
}

export type AdmissionBlockerKind =
  | "read_lease"
  | "structural_update"
  | "external_execution"
  | "pending_delivery"
  | "blocker_unavailable"
  | "lease_capacity";

export interface AdmissionBlocker {
  kind: AdmissionBlockerKind;
  id: string;
  reason: string;
}

export type AcquireReadLeaseResult =
  | { kind: "acquired"; lease: ReadLease; nested: boolean }
  | { kind: "blocked"; blockers: AdmissionBlocker[] };

export type StructuralChangeResult<T> =
  | { kind: "committed"; value: T }
  | { kind: "blocked"; blockers: AdmissionBlocker[] };

export interface SharedAdmissionSnapshot {
  readLeases: number;
  committing: boolean;
  byOwner: Record<string, number>;
}

/**
 * Single-process admission window. It protects starting new work and
 * committing a structural update; it is not a cross-process lock and does not
 * own P1/P6 state machines.
 */
export interface SharedAdmissionWindow {
  acquireReadLease(input: {
    ownerSessionId: SessionId;
    kind: ReadLeaseKind;
    /** Nested call: inherit an already-acquired lease. */
    lease?: ReadLease;
  }): AcquireReadLeaseResult;

  releaseReadLease(lease: ReadLease): boolean;

  submitStructuralChange<T>(input: {
    id: string;
    commit: () => T | Promise<T>;
    /** Composition-provided P6/execution blockers. */
    blockers?: () => readonly AdmissionBlocker[] | Promise<readonly AdmissionBlocker[]>;
  }): Promise<StructuralChangeResult<T>>;

  snapshot(): SharedAdmissionSnapshot;
}

export interface ResearchTaskInput {
  task: string;
  instructions?: string;
  inputRefs?: readonly ResourceRef[];
  /** Explicitly supplied bounded material; never copied from the parent transcript. */
  contextExcerpt?: string;
  requestedToolNames?: readonly string[];
}

export interface ResearchParent {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  toolCallId: ToolCallId;
}

export interface ResearchRunConfig {
  taskId: ExternalExecutionId;
  parent: ResearchParent;
  profile: ReasoningProfile;
  budget: ResearchBudget;
  grant: ResearchGrant;
  generation: number;
}

export interface ResearchEvidenceReceipt {
  id: string;
  source: "tool_result" | "supplied_context";
  exposure: "snippet" | "section" | "tool_result" | "supplied_excerpt";
  toolCallId?: ToolCallId;
  ref?: ResourceRef;
  observedAt?: number;
  retrievedAt: number;
  contentHash?: string;
  excerpt: string;
}

export interface ResearchConclusionInput {
  statement: string;
  kind: "supported" | "inference" | "insufficient_evidence";
  evidenceIds: readonly string[];
}

export interface ResearchReportInput {
  summary: string;
  conclusions: readonly ResearchConclusionInput[];
  limitations: readonly string[];
}

export interface ResearchUsageSummary {
  reportedInputTokens?: number;
  reportedOutputTokens?: number;
  usageReportedCalls: number;
  usageMissingCalls: number;
  unsettledCalls: number;
}

export type ResearchRunStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "timeout"
  | "budget_exhausted";

export interface ResearchRunOutcome {
  taskId: ExternalExecutionId;
  status: ResearchRunStatus;
  report?: ResearchReportInput;
  evidence: readonly ResearchEvidenceReceipt[];
  references: readonly DocumentReference[];
  completeness: "complete" | "partial";
  truncated: boolean;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  usage: ResearchUsageSummary;
  /** Whole material units removed to satisfy maxResultBytes. */
  omitted?: {
    conclusions: number;
    evidence: number;
    references: number;
    limitations: number;
  };
  /** Non-fatal runtime diagnostics such as lease release failure. */
  diagnostics?: readonly string[];
  failure?: { code: string; message: string };
}

export interface IsolatedResearchRunner {
  run(input: {
    task: ResearchTaskInput;
    config: ResearchRunConfig;
    resources: DelegatedResearchResources;
    signal: AbortSignal;
  }): Promise<ResearchRunOutcome>;
}

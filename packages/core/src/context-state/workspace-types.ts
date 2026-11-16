import type { SessionId } from "@ludens/core/protocol/ids.ts";
import type {
  DistillationEvidenceRef,
  DistillationReceipt,
  StoredDistillationCandidate,
  SubmitDistillationInput,
  SubmitDistillationResult,
} from "@ludens/core/context-state/distillation-types.ts";

export const CONTEXT_MANAGEMENT_PACKAGE_ID = "context-management";

/** Published evidence coverage from the latest distillation commit. */
export interface WorkingContextCoverage {
  /** Verified evidence refs, including their claimed ranges/freshness. */
  reviewedRefs: DistillationEvidenceRef[];
  omittedRefs: string[];
  unresolved: string[];
  partialRefs?: string[];
  unverifiedRefs?: string[];
}

export type WorkingContextLifecycle = "open" | "suspended" | "closed";

export interface WorkingContextFinding {
  id: string;
  statement: string;
  kind: "extracted" | "inferred";

  /** Derived string index for filtering; `evidence` is authoritative. */
  evidenceRefs: string[];

  /** Structured provenance (ranges/freshness) preserved from the commit. */
  evidence?: DistillationEvidenceRef[];
  assumptions?: string[];
  applicability?: string[];
  createdAt: number;
}

export interface WorkingContextConstraint {
  id: string;
  text: string;

  /** Derived string index for filtering; `evidence` is authoritative. */
  evidenceRefs: string[];

  /** Structured provenance (ranges/freshness) preserved from the commit. */
  evidence?: DistillationEvidenceRef[];
}

/**
 * A bounded, versioned task workspace. It is not a Run, not a Session, and
 * not a long-term memory record. Closing it only removes it from the current
 * working set.
 */
export interface WorkingContext {
  workspaceId: string;
  sessionId: SessionId;
  revision: number;
  taskRef?: string;
  lifecycle: WorkingContextLifecycle;
  summary: string;
  findings: WorkingContextFinding[];
  constraints: WorkingContextConstraint[];
  uncertainties: string[];
  conflicts: string[];
  pendingQueries: string[];
  decisionRefs: string[];
  evidenceRefs: string[];
  artifactRefs: string[];

  /** Published coverage from the latest explicit distillation commit. */
  coverage?: WorkingContextCoverage;

  /** Artifact refs eligible for a future request-reduction projection. */
  releaseCandidates?: string[];

  worldBindingKey?: string;
  createdAt: number;
  updatedAt: number;
}

export interface WorkingContextSummary {
  workspaceId: string;
  taskRef?: string;
  lifecycle: WorkingContextLifecycle;
  revision: number;
  summary: string;
  updatedAt: number;
}

export interface WorkingContextFindingInput {
  statement: string;
  kind: "extracted" | "inferred";
  evidenceRefs?: string[];
  assumptions?: string[];
  applicability?: string[];
}

export interface WorkingContextConstraintInput {
  text: string;
  evidenceRefs?: string[];
}

export interface CreateWorkingContextInput {
  sessionId: SessionId;
  taskRef?: string;
  summary?: string;

  /** Defaults to true. A newly created workspace becomes the active one. */
  select?: boolean;
}

export interface UpdateWorkingContextInput {
  sessionId: SessionId;
  workspaceId: string;
  expectedRevision: number;

  /** Derived from the trusted Tool Call id by the tool layer. */
  operationId: string;

  summary?: string;
  lifecycle?: "open" | "suspended";
  addFindings?: WorkingContextFindingInput[];
  addConstraints?: WorkingContextConstraintInput[];
  addUncertainties?: string[];
  addConflicts?: string[];
  addPendingQueries?: string[];
  addDecisionRefs?: string[];
  addEvidenceRefs?: string[];
  addArtifactRefs?: string[];
}

export interface SetWorkingContextLifecycleInput {
  sessionId: SessionId;
  workspaceId: string;
  expectedRevision: number;
  operationId: string;
  lifecycle: "suspended" | "closed";
}

export interface ListWorkingContextsOptions {
  limit?: number;
}

/**
 * The public workspace seam. Mutating methods are wrapped by the runtime's
 * session ownership fence; reads are direct. Revision numbers are
 * compare-and-swap tokens. Repeating an `operationId` returns the already
 * committed result without appending again.
 */
export interface WorkingContextStore {
  create(input: CreateWorkingContextInput): Promise<WorkingContext>;
  get(
    sessionId: SessionId,
    workspaceId: string
  ): Promise<WorkingContext | null>;
  list(
    sessionId: SessionId,
    options?: ListWorkingContextsOptions
  ): Promise<WorkingContextSummary[]>;
  update(input: UpdateWorkingContextInput): Promise<WorkingContext>;
  setLifecycle(
    input: SetWorkingContextLifecycleInput
  ): Promise<WorkingContext>;
  select(
    sessionId: SessionId,
    workspaceId: string
  ): Promise<WorkingContext>;
  getActive(sessionId: SessionId): Promise<WorkingContext | null>;

  /** Persists a candidate without changing the workspace revision. */
  submitCandidate(
    input: SubmitDistillationInput
  ): Promise<SubmitDistillationResult>;

  /**
   * Publishes the candidate for a Tool Call id with workspace CAS and a
   * successful commit receipt that names the same candidate/revision.
   */
  publishCandidate(
    sessionId: SessionId,
    workspaceId: string,
    operationId: string,
    receipt: DistillationReceipt
  ): Promise<WorkingContext>;

  /** Read-only proof that a Tool Call publication reached the operation log. */
  hasPublishedOperation(
    sessionId: SessionId,
    workspaceId: string,
    operationId: string
  ): Promise<boolean>;

  /** Reconciliation/read-only lookup of a pending candidate. */
  getCandidate(
    sessionId: SessionId,
    workspaceId: string,
    operationId: string
  ): Promise<StoredDistillationCandidate | null>;

}

export interface WorkingContextLimits {
  maxWorkspacesPerSession: number;
  maxFindings: number;
  maxConstraints: number;
  maxUncertainties: number;
  maxConflicts: number;
  maxPendingQueries: number;
  maxDecisionRefs: number;
  maxEvidenceRefs: number;
  maxArtifactRefs: number;
  maxSummaryChars: number;
  maxStatementChars: number;
  maxConstraintChars: number;
  maxRefChars: number;
  maxTaskRefChars: number;
  maxOverviewChars: number;
  maxTotalChars: number;
  maxOperations: number;
  maxListItems: number;
  maxCandidates: number;
}

export const DEFAULT_WORKING_CONTEXT_LIMITS: WorkingContextLimits = {
  maxWorkspacesPerSession: 32,
  maxFindings: 64,
  maxConstraints: 32,
  maxUncertainties: 32,
  maxConflicts: 16,
  maxPendingQueries: 16,
  maxDecisionRefs: 32,
  maxEvidenceRefs: 128,
  maxArtifactRefs: 64,
  maxSummaryChars: 2_000,
  maxStatementChars: 1_000,
  maxConstraintChars: 500,
  maxRefChars: 512,
  maxTaskRefChars: 200,
  maxOverviewChars: 4_000,
  maxTotalChars: 32_000,
  maxOperations: 128,
  maxListItems: 32,
  maxCandidates: 8,
};

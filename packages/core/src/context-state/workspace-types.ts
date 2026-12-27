import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import type {
  DistillationEvidenceRef,
  DistillationReceipt,
  StoredDistillationCandidate,
  SubmitDistillationInput,
  SubmitDistillationResult,
} from "@ludensagent/core/context-state/distillation-types.ts";

export const CONTEXT_MANAGEMENT_PACKAGE_ID = "context-management";
export const MAX_PLAN_TEXT_CHARS = 400;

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

export type WorkingContextHorizon = "project" | "stage";

export const WORKING_CONTEXT_GOAL_KINDS = [
  "exploration", "gathering", "construction", "production", "combat", "general",
] as const;
export type WorkingContextGoalKind = (typeof WORKING_CONTEXT_GOAL_KINDS)[number];

export type WorkingContextSwitchKind =
  | "survival_urgent"
  | "prerequisite"
  | "blocked"
  | "reprioritize";

export type WorkingContextChecklistStatus =
  | "pending"
  | "active"
  | "done"
  | "blocked"
  | "dropped";

export type WorkingContextMilestoneStatus =
  | "pending"
  | "active"
  | "done"
  | "deferred"
  | "dropped";

/**
 * One Agent-authored long-horizon milestone inside a project workspace.
 * The framework records milestone transitions chosen by the Agent; it never
 * creates, selects, or completes milestones on the Agent's behalf.
 */
export interface WorkingContextMilestone {
  id: string;
  title: string;
  status: WorkingContextMilestoneStatus;
  successCriterion?: string;
  evidence?: string;
  note?: string;
  updatedAt: number;
}

export interface WorkingContextMilestoneInput {
  title: string;
  successCriterion?: string;
  note?: string;
}

/** An Agent-declared approach to a project. A new declaration gets a new ID. */
export interface WorkingContextApproachInput {
  readonly summary: string;
  /** Must be non-dropped when declared. A later drop preserves the original target. */
  readonly targetMilestoneId?: string;
  readonly expectedStages?: number;
  readonly revisitWhen?: string;
}

export interface WorkingContextApproach extends WorkingContextApproachInput {
  readonly id: string;
  readonly declaredAt: number;
  /** Time of the most recent explicit reaffirmation of this declaration. */
  readonly reaffirmedAt?: number;
}

export type WorkingContextMilestoneOp =
  | { op: "add"; title: string; successCriterion?: string; note?: string }
  | { op: "activate"; id: string; note?: string }
  | { op: "mark_done"; id: string; evidence?: string; note?: string }
  | { op: "defer"; id: string; note?: string }
  | { op: "drop"; id: string; note?: string };

/**
 * One Agent-authored verifiable stage outcome inside a task workspace.
 * The Agent chooses which item to focus on and when to record completion.
 */
export interface WorkingContextChecklistItem {
  id: string;
  text: string;
  status: WorkingContextChecklistStatus;
  evidence?: string;
  note?: string;
  updatedAt: number;
}

export type WorkingContextChecklistOp =
  | { op: "add"; text: string; note?: string }
  | { op: "activate"; id: string; note?: string }
  | { op: "mark_done"; id: string; evidence?: string; note?: string }
  | { op: "mark_blocked"; id: string; note?: string }
  | { op: "reopen"; id: string; note?: string }
  | { op: "drop"; id: string; note?: string };

/**
 * A temporary side-trip (for example resupply, repair, or shelter) recorded
 * without replacing the active goal, checklist, or recorded anchors.
 */
export interface WorkingContextDetour {
  reason: string;
  resumeAnchorId?: string;
  note?: string;
  startedAt: number;
}

export interface WorkingContextDetourInput {
  reason: string;
  resumeAnchorId?: string;
  note?: string;
}

/**
 * A reusable Agent-recorded checkpoint, frontier, route, or landmark anchor
 * that persists across temporary detours and method changes.
 */
export interface WorkingContextAnchor {
  id: string;
  label: string;
  location: string;
  /**
   * Coordinate space, dimension, realm, or map zone for `location` when the
   * world has more than one. Optional so games with a single space omit it.
   */
  space?: string;
  note?: string;
  createdAt: number;
}

export interface WorkingContextAnchorInput {
  label: string;
  location: string;
  /** Coordinate space, dimension, realm, or map zone for `location`. */
  space?: string;
  note?: string;
}

/**
 * An Agent-declared resource budget entry. It is a note of intent, never an
 * inventory claim and never triggers automatic gathering or crafting.
 */
export interface WorkingContextNeed {
  resource: string;
  quantity: number;
  note?: string;
}

export type WorkingContextNeedInput = WorkingContextNeed;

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

export interface WorkingContextConstraint extends WorkingContextConstraintInput {
  id: string;

  /** Derived string index for filtering; `evidence` is authoritative. */
  evidenceRefs: string[];

  /** Structured provenance (ranges/freshness) preserved from the commit. */
  evidence?: DistillationEvidenceRef[];

  /** Optional creation timestamp (ms) used for age reporting and review audits. */
  createdAt?: number;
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
  horizon?: WorkingContextHorizon;
  parentWorkspaceId?: string;
  parentMilestoneId?: string;
  agendaItemId?: string;
  lifecycle: WorkingContextLifecycle;
  summary: string;
  summaryRevision?: number;
  summaryUpdatedAt?: number;
  goal?: string;
  goalKind?: WorkingContextGoalKind;
  /** Verifiable completion/exit condition for a stage workspace. */
  exitCriterion?: string;
  /** Categorized reason when this stage preempted or switched from another stage. */
  switchKind?: WorkingContextSwitchKind;
  switchReason?: string;
  /** Previously active stage workspace auto-suspended when switching into this stage. */
  resumeWorkspaceId?: string;
  milestones?: WorkingContextMilestone[];
  approach?: WorkingContextApproach;
  /** Historical proposal for review. Never selected, replayed, or treated as progress. */
  lastDeferredStage?: { label: string; request: Record<string, unknown>; recordedAt: number };
  checklist?: WorkingContextChecklistItem[];
  currentMethod?: string;
  currentMethodRevision?: number;
  detour?: WorkingContextDetour;
  anchors?: WorkingContextAnchor[];
  needs?: WorkingContextNeed[];
  /** Factual count of unfinished goal/checklist revisions since the last completed item. */
  unfinishedRevisions?: number;
  /** Timestamp of the most recent checklist or milestone completion (or creation). */
  lastProgressAt?: number;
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
  horizon?: WorkingContextHorizon;
  parentWorkspaceId?: string;
  parentMilestoneId?: string;
  agendaItemId?: string;
  goal?: string;
  goalKind?: WorkingContextGoalKind;
  exitCriterion?: string;
  switchKind?: WorkingContextSwitchKind;
  switchReason?: string;
  resumeWorkspaceId?: string;
  checklistDone?: number;
  checklistTotal?: number;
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
  /** Agent-observed or declared condition under which the constraint applies. */
  appliesWhen?: string;
  /** Observable change that warrants reconsideration. Required for new project constraints. */
  revisitWhen?: string;
  evidenceRefs?: string[];
}

export interface CreateWorkingContextInput {
  sessionId: SessionId;
  taskRef?: string;
  horizon?: WorkingContextHorizon;
  parentWorkspaceId?: string;
  parentMilestoneId?: string;
  agendaItemId?: string;
  summary?: string;
  goal?: string;
  goalKind?: WorkingContextGoalKind;
  exitCriterion?: string;
  switchKind?: WorkingContextSwitchKind;
  switchReason?: string;
  milestones?: Array<string | WorkingContextMilestoneInput>;
  approach?: WorkingContextApproachInput;
  checklist?: string[];
  activateFirst?: boolean;
  currentMethod?: string;
  anchors?: WorkingContextAnchorInput[];
  needs?: WorkingContextNeedInput[];
  constraints?: WorkingContextConstraintInput[];

  /** Defaults to true. A newly created workspace becomes the active one. */
  select?: boolean;
}

export interface SelectWorkingContextOptions {
  readonly switchKind?: WorkingContextSwitchKind;
  readonly switchReason?: string;
  /** When true, reopens a suspended target workspace to lifecycle "open" in the same step. */
  readonly reopen?: boolean;
}

export interface UpdateWorkingContextInput {
  sessionId: SessionId;
  workspaceId: string;
  expectedRevision: number;

  /** Derived from the trusted Tool Call id by the tool layer. */
  operationId: string;

  summary?: string;
  lifecycle?: WorkingContextLifecycle;
  parentWorkspaceId?: string | null;
  parentMilestoneId?: string;
  agendaItemId?: string;
  goal?: string;
  goalKind?: WorkingContextGoalKind | null;
  exitCriterion?: string;
  switchKind?: WorkingContextSwitchKind;
  switchReason?: string;
  currentMethod?: string;
  /** Required when changing goal with unfinished checklist items or dropping an unfinished item/milestone. */
  revisionReason?: string;
  milestoneOps?: WorkingContextMilestoneOp[];
  setApproach?: WorkingContextApproachInput | null;
  deferStage?: { label: string; request: Record<string, unknown> } | null;
  reaffirmApproach?: boolean;
  checklistOps?: WorkingContextChecklistOp[];
  setDetour?: WorkingContextDetourInput;
  clearDetour?: boolean;
  addAnchors?: WorkingContextAnchorInput[];
  removeAnchorIds?: string[];
  setNeeds?: WorkingContextNeedInput[];
  addFindings?: WorkingContextFindingInput[];
  removeFindingIds?: readonly string[];
  addConstraints?: WorkingContextConstraintInput[];
  removeConstraintIds?: readonly string[];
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
  switchKind?: WorkingContextSwitchKind;
  switchReason?: string;
  revisionReason?: string;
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
    workspaceId: string,
    options?: SelectWorkingContextOptions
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

  /**
   * Carries open and suspended workspaces (and active selection) forward from
   * a closed prior core Session into a freshly created Session for the same
   * logical Session/world. No-op when the target already has workspaces.
   */
  carryOverSession?(
    fromSessionId: SessionId,
    toSessionId: SessionId
  ): Promise<number>;

}

export interface WorkingContextLimits {
  maxWorkspacesPerSession: number;
  maxStageChecklistItems?: number;
  maxSuspendedStages?: number;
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
  maxStageChecklistItems: 8,
  maxSuspendedStages: 3,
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

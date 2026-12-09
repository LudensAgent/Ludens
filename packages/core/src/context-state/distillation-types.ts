import type { SessionId } from "@ludensagent/core/protocol/ids.ts";

/** One evidence reference claimed by a distillation draft. */
export type DistillationFreshness =
  | "current"
  | "recent"
  | "historical"
  | "unknown";

export interface DistillationEvidenceRef {
  ref: string;
  contentHash?: string;

  /** Claimed code-point ranges. Absent means "some part was read". */
  ranges?: Array<{ offset: number; endOffset: number }>;

  /** Agent-declared source freshness; never upgraded to a verified fact. */
  freshness?: DistillationFreshness;
}

export interface DistillationFinding {
  id: string;
  statement: string;
  kind: "extracted" | "inferred";
  evidenceRefs: DistillationEvidenceRef[];
  assumptions?: string[];
  applicability?: string[];
}

export interface DistillationConstraint {
  text: string;
  appliesWhen?: string;
  revisitWhen?: string;
  evidenceRefs: DistillationEvidenceRef[];
}

export interface DistillationCoverage {
  reviewedRefs: DistillationEvidenceRef[];
  omittedRefs: string[];
  unresolved: string[];

  /** Runtime-computed source completeness markers, not model claims. */
  partialRefs?: string[];

  /** Runtime-computed refs that have no trusted resolver (e.g. P7/P8). */
  unverifiedRefs?: string[];
}

/**
 * Agent-authored structured conclusions. It is a proposal, not proof: the
 * runtime can verify references, ranges, versions, and budgets, but not that
 * the statement is true.
 */
export interface DistillationDraft {
  workspaceId: string;
  expectedRevision: number;
  summary: string;
  findings: DistillationFinding[];
  constraints: DistillationConstraint[];
  uncertainties: string[];
  coverage: DistillationCoverage;

  /** Artifact refs whose full body was read; marks possible F5.4 reduction. */
  releaseCandidates?: string[];
}

export interface SubmitDistillationInput {
  sessionId: SessionId;
  workspaceId: string;
  expectedRevision: number;
  operationId: string;
  draft: DistillationDraft;
}

export interface StoredDistillationCandidate {
  candidateId: string;
  sessionId: SessionId;
  workspaceId: string;
  expectedRevision: number;
  operationId: string;
  draft: DistillationDraft;
  createdAt: number;
}

/** Successful commit receipt persisted on the context__commit Tool Result. */
export interface DistillationReceipt {
  status: "accepted_pending_commit" | "already_published";
  candidateId?: string;
  workspaceId?: string;
  revision?: number;
}

export type SubmitDistillationResult =
  | {
      status: "accepted_pending_commit";
      candidateId: string;
      workspaceId: string;
      expectedRevision: number;
      coverage: DistillationCoverage;
    }
  | {
      status: "already_published";
      workspaceId: string;
      revision: number;
    };

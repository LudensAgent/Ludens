/**
 * L5.6 learning control records.
 *
 * A learning record is a candidate plus the Agent's explicit review and the
 * bounded write intent/receipt. It is not a second long-term memory: evidence
 * stays in its owning provider, and only an approved target write leaves this
 * record. Review, application and truth are separate facts.
 */

import type {
  Confidence,
  Freshness,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";
import type {
  MemoryApplicability,
  MemoryClaimKind,
  MemoryExactRef,
  MemoryRecordKind,
  MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory/contracts";
import type {
  BehavioralTraitRevision,
  StockPolicyRevision,
} from "@ludensagent/cognitive-resources/cognition/economics/types";

export const LEARNING_SOURCE_KINDS = [
  "observation",
  "execution-report",
  "skill-evidence",
  "knowledge",
  "memory",
  "cognitive-asset",
] as const;

export type LearningSourceKind = (typeof LEARNING_SOURCE_KINDS)[number];

export const LEARNING_EVIDENCE_RESOLUTIONS = [
  "resolved",
  "partial",
  "unavailable",
  "stale",
] as const;

export type LearningEvidenceResolution =
  (typeof LEARNING_EVIDENCE_RESOLUTIONS)[number];

export const LEARNING_CLAIM_ORIGINS = [
  "observed",
  "reported",
  "inferred",
  "unknown",
] as const;

export type LearningClaimOrigin = (typeof LEARNING_CLAIM_ORIGINS)[number];

export const LEARNING_EVIDENCE_COMPLETENESS = [
  "complete",
  "partial",
  "unknown",
] as const;

export type LearningEvidenceCompleteness =
  (typeof LEARNING_EVIDENCE_COMPLETENESS)[number];

export const LEARNING_CLAIM_KINDS = [
  "fact",
  "interpretation",
  "summary",
  "hypothesis",
] as const satisfies readonly MemoryClaimKind[];

export type LearningClaimKind = (typeof LEARNING_CLAIM_KINDS)[number];

/**
 * One resolved evidence descriptor. `resolution: resolved` means the exact
 * version was successfully read; it never means the content is objectively
 * correct. A usable approval anchor is `ref.revision` or `ref.contentHash`.
 */
export interface LearningEvidenceDescriptor {
  readonly sourceKind: LearningSourceKind;
  readonly ref: ResourceRef;
  readonly relation: "supports" | "contradicts" | "derived_from" | "observed_at";
  readonly occurredAt?: number;
  readonly recordedAt: number;
  readonly resolution: LearningEvidenceResolution;
  readonly claimOrigin: LearningClaimOrigin;
  readonly completeness: LearningEvidenceCompleteness;
}

export interface LearningClaim {
  readonly kind: LearningClaimKind;
  readonly statement: string;
  readonly confidence?: Confidence;
}

export interface LearningMemoryTargetDraft {
  readonly kind: "memory-write";
  readonly memoryKind: MemoryRecordKind;
  readonly category: string;
  readonly content: string;
  readonly contentMediaType?: "text/plain" | "application/json";
  readonly occurredAt: number;
  readonly confidence?: Confidence;
  readonly freshness?: Freshness;
  readonly applicability?: MemoryApplicability;
  readonly relatedEntityIds?: readonly string[];
  readonly relatedGoalIds?: readonly string[];
  readonly supersedes?: MemoryExactRef;
  readonly derivedFrom?: readonly MemoryExactRef[];
}

export interface LearningStockPolicyTargetDraft {
  readonly kind: "stock-policy-revision";
  readonly policyRef: ResourceRef;
  readonly expectedCurrentRevisionId: string;
  readonly revision: StockPolicyRevision;
}

export interface LearningBehavioralTraitTargetDraft {
  readonly kind: "behavioral-trait-revision";
  readonly traitRef: ResourceRef;
  readonly expectedCurrentRevisionId: string;
  readonly revision: BehavioralTraitRevision;
}

export type LearningTargetDraft =
  | LearningMemoryTargetDraft
  | LearningStockPolicyTargetDraft
  | LearningBehavioralTraitTargetDraft;

export type LearningTargetKind = LearningTargetDraft["kind"];

/**
 * Optional exact associations. They help later analysis find the project,
 * plan or skill an experience relates to; they never grant scope or ownership.
 */
export interface LearningAssociations {
  readonly projectRef?: ResourceRef;
  readonly planRef?: ResourceRef;
  readonly skillRef?: ResourceRef;
  /**
   * New evidence never mutates an existing proposal. A revised candidate points
   * at the earlier learning-record revision it derived from instead.
   */
  readonly derivedFromCandidate?: ResourceRef;
}

/** Model-authored proposal. Trusted identity, scope and time are added later. */
export interface LearningProposalInput {
  readonly summary: string;
  readonly claim: LearningClaim;
  readonly applicability?: MemoryApplicability;
  readonly hypothesis?: string;
  readonly unresolved: readonly string[];
  readonly associations?: LearningAssociations;
  readonly target: LearningTargetDraft;
}

/** Immutable candidate content shared by every record revision. */
export interface LearningProposal {
  /** Stable proposal identity inside the record. */
  readonly revisionId: string;
  readonly revision: number;
  readonly input: LearningProposalInput;
  readonly evidence: readonly LearningEvidenceDescriptor[];
  readonly counterEvidence: readonly LearningEvidenceDescriptor[];
  readonly recordedAt: number;
  /** Digest over the normalized proposal; approval binds this value. */
  readonly digest: string;
}

export const LEARNING_REVIEW_STATUSES = [
  "pending",
  "accepted",
  "rejected",
  "deferred",
] as const;

export type LearningReviewStatus =
  (typeof LEARNING_REVIEW_STATUSES)[number];

export const LEARNING_APPLICATION_STATUSES = [
  "not_applied",
  "applying",
  "applied",
  "unknown",
  "failed",
] as const;

export type LearningApplicationStatus =
  (typeof LEARNING_APPLICATION_STATUSES)[number];

export interface LearningReview {
  readonly status: LearningReviewStatus;
  readonly decidedAt?: number;
  readonly actorId?: string;
  readonly reason?: string;
  /** Candidate record revision the Agent actually approved. */
  readonly approvedRecordRevisionId?: string;
  /** Exact proposal digest the Agent approved. */
  readonly proposalDigest?: string;
}

interface LearningIntentBase {
  readonly approvedRecordId: string;
  readonly approvedRecordRevisionId: string;
  readonly approvedProposalRevisionId: string;
  readonly approvedProposalDigest: string;
  readonly payloadDigest: string;
  readonly idempotencyKey: string;
}

export interface LearningMemoryWriteIntent extends LearningIntentBase {
  readonly kind: "memory-write";
  readonly providerId: string;
  readonly scope: ResourceScope;
  readonly payload: MemoryWriteInput;
}

export interface LearningStockPolicyWriteIntent extends LearningIntentBase {
  readonly kind: "stock-policy-revision";
  readonly policyRef: ResourceRef;
  readonly expectedCurrentRevisionId: string;
  readonly revision: StockPolicyRevision;
}

export interface LearningBehavioralTraitWriteIntent extends LearningIntentBase {
  readonly kind: "behavioral-trait-revision";
  readonly traitRef: ResourceRef;
  readonly expectedCurrentRevisionId: string;
  readonly revision: BehavioralTraitRevision;
}

export type LearningWriteIntent =
  | LearningMemoryWriteIntent
  | LearningStockPolicyWriteIntent
  | LearningBehavioralTraitWriteIntent;

export type LearningApplication =
  | { readonly status: "not_applied" }
  | {
      readonly status: "applying";
      readonly intent: LearningWriteIntent;
    }
  | {
      readonly status: "applied";
      readonly intent: LearningWriteIntent;
      readonly targetRef: ResourceRef;
      readonly appliedAt: number;
    }
  | {
      readonly status: "unknown";
      readonly intent: LearningWriteIntent;
      readonly diagnostic: string;
    }
  | {
      readonly status: "failed";
      readonly intent: LearningWriteIntent;
      readonly errorCode: string;
      readonly message: string;
      readonly retryable: boolean;
      /**
       * True only when the provider/contract proves that no target record was
       * created. A lost response or cancellation is never proven-no-effect.
       */
      readonly noEffectProven: boolean;
    };

export interface LearningRecordRevision {
  readonly id: string;
  readonly revision: number;
  readonly supersedes?: string;
  readonly createdAt: number;
  readonly proposal: LearningProposal;
  readonly review: LearningReview;
  readonly application: LearningApplication;
}

export interface LearningRecord {
  readonly id: string;
  /** Immutable owner scope; never derived from project association. */
  readonly ownerScope: ResourceScope;
  readonly createdAt: number;
  readonly revisions: readonly LearningRecordRevision[];
  readonly currentRevisionId: string;
}

export interface LearningProposalResult {
  readonly recordRef: ResourceRef;
  readonly record: LearningRecord;
  readonly proposalDigest: string;
  readonly approvable: boolean;
  readonly diagnostics: readonly string[];
}

export interface LearningReviewResult {
  readonly recordRef: ResourceRef;
  readonly record: LearningRecord;
  readonly reviewStatus: LearningReviewStatus;
  readonly applicationStatus: LearningApplicationStatus;
  readonly targetRef?: ResourceRef;
  readonly diagnostics: readonly string[];
}

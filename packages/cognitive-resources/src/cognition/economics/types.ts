/**
 * Economic cognition P1–P7 contracts.
 *
 * These records help the Agent understand resources, opportunity cost, reserve
 * intent, project economics, experience, personal projects and behavioral
 * tendencies. They never gather, craft, trade, allocate, execute or change a
 * goal. Unknown never becomes zero; committed is never treated as free.
 */

import type {
  Confidence,
  EvidenceRef,
  Provenance,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type { MemoryWriteInput } from "@ludensagent/cognitive-resources/memory/contracts";
import type {
  CognitiveProject,
  ResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/types";

export const RESOURCE_AMOUNT_SOURCES = [
  "observed",
  "accessible",
  "reserved",
  "committed",
  "estimated",
] as const;

export type ResourceAmountSource = (typeof RESOURCE_AMOUNT_SOURCES)[number];

export type ResourceAmount =
  | {
      readonly status: "known";
      readonly value: number;
      readonly unit: string;
      readonly source: ResourceAmountSource;
      readonly evidence: readonly EvidenceRef[];
    }
  | {
      readonly status: "unknown";
      readonly unit?: string;
      readonly reason?: string;
      readonly evidence: readonly EvidenceRef[];
    };

export interface ResourceAssetSnapshot {
  readonly id: string;
  readonly resource: ResourceRef;
  readonly observed?: ResourceAmount;
  readonly accessible?: ResourceAmount;
  readonly reserved?: ResourceAmount;
  readonly committed?: ResourceAmount;
  readonly estimated?: ResourceAmount;
  /** Explicit description when the snapshot cannot answer availability. */
  readonly unknownReason?: string;
  readonly evidence: readonly EvidenceRef[];
  readonly asOf: number;
  readonly sourceRefs?: readonly ResourceRef[];
}

export interface ResourceAvailability {
  readonly resource: ResourceRef;
  readonly status: "known" | "unknown";
  readonly available?: number;
  readonly unit?: string;
  /** True when reserved+committed exceeds accessible. */
  readonly overCommitted?: boolean;
  readonly asOf?: number;
  readonly stale?: boolean;
  readonly reasons: readonly string[];
  readonly evidence: readonly EvidenceRef[];
}

export interface ResourceUseFact {
  readonly id: string;
  readonly resource: ResourceRef;
  readonly purpose: string;
  readonly transformation?: {
    readonly inputs: readonly ResourceAmount[];
    readonly outputs: readonly ResourceAmount[];
  };
  readonly evidence: readonly EvidenceRef[];
}

export const RESOURCE_COST_FACTOR_KINDS = [
  "acquisition",
  "consumption",
  "scarcity",
] as const;

export type ResourceCostFactorKind =
  (typeof RESOURCE_COST_FACTOR_KINDS)[number];

export interface ResourceCostFactor {
  readonly id: string;
  readonly resource: ResourceRef;
  readonly kind: ResourceCostFactorKind;
  /** Known factor amount; omitted means unknown. */
  readonly amount?: ResourceAmount;
  readonly description?: string;
  readonly confidence: Confidence;
  readonly evidence: readonly EvidenceRef[];
}

export interface ResourceValuationEntry {
  readonly resource: ResourceRef;
  readonly factors: readonly ResourceCostFactor[];
  readonly knownFactorIds: readonly string[];
  readonly unknownFactorIds: readonly string[];
  readonly evidence: readonly EvidenceRef[];
}

export interface ResourceEconomyAssessment {
  readonly availability: readonly ResourceAvailability[];
  readonly unknownResourceIds: readonly string[];
  readonly valuations: readonly ResourceValuationEntry[];
  readonly uses: readonly ResourceUseFact[];
  readonly snapshots: readonly ResourceAssetSnapshot[];
  readonly evidence: readonly EvidenceRef[];
}

export interface EconomicResourceCost {
  readonly resource: ResourceRef;
  readonly amount?: ResourceAmount;
  readonly note?: string;
}

export interface EconomicTimeCost {
  readonly status: "known" | "unknown";
  readonly value?: number;
  readonly unit?: string;
  readonly reason?: string;
}

/** For amortization, declare upfront and per-attempt costs in matching units, including known zeros. */
export interface EconomicCandidate {
  readonly id: string;
  readonly label: string;
  readonly resources: readonly EconomicResourceCost[];
  readonly time?: EconomicTimeCost;
  readonly perAttemptResources?: readonly EconomicResourceCost[];
  readonly perAttemptTime?: EconomicTimeCost;
  readonly risks: readonly string[];
  readonly durability?: string;
  readonly space?: ResourceAmount;
  readonly displaces?: readonly string[];
  readonly benefits: readonly string[];
  readonly assumptions: readonly string[];
  readonly unknowns: readonly string[];
  readonly evidence: readonly EvidenceRef[];
}

export interface CandidateCostBreakdown {
  readonly candidateId: string;
  readonly label: string;
  readonly resources: readonly {
    readonly resource: ResourceRef;
    readonly status: "known" | "unknown";
    readonly value?: number;
    readonly unit?: string;
    readonly reason?: string;
    readonly note?: string;
    readonly evidence: readonly EvidenceRef[];
  }[];
  readonly time?: EconomicTimeCost;
  readonly perAttemptResources?: CandidateCostBreakdown["resources"];
  readonly perAttemptTime?: EconomicTimeCost;
  readonly risks: readonly string[];
  readonly space?: ResourceAmount;
  readonly displaces?: readonly string[];
  readonly durability?: string;
  readonly benefits: readonly string[];
  readonly assumptions: readonly string[];
  readonly unknowns: readonly string[];
}

/** Differences are candidate minus alternative. Breakevens are measured in whole attempts. */
export interface AmortizationEntry {
  readonly timeBreakevenAttempts?: number | "never" | "unknown";
  readonly perAttemptTimeDifference?: number;
  readonly resourceBreakevens: ReadonlyArray<{
    readonly resource: ResourceRef;
    readonly perAttemptDifference?: number;
    readonly breakevenAttempts: number | "never" | "unknown";
    readonly unit?: string;
  }>;
}

export interface OpportunityCostEntry {
  readonly alternativeId: string;
  readonly resourceDifferences: readonly {
    readonly resource: ResourceRef;
    readonly status: "known" | "unknown";
    readonly difference?: number;
    readonly unit?: string;
    readonly reason?: string;
  }[];
  readonly timeDifference?: number;
  readonly amortization?: AmortizationEntry;
  readonly riskDifferences: readonly string[];
}

export interface EconomicCandidateComparison {
  readonly candidates: readonly CandidateCostBreakdown[];
  readonly opportunityCosts: readonly {
    readonly candidateId: string;
    readonly alternatives: readonly OpportunityCostEntry[];
  }[];
}

export interface ObservedExpenditureLossRate {
  readonly resource: string;
  readonly kind: "count" | "durability" | "metric";
  /** Optional display unit for metric-pool losses. */
  readonly unit?: string;
  readonly totalConsumed: number;
  readonly meanPerStage: number;
  readonly verifiedStageRunway?: number;
}

/** Project ledger facts for comparison with Agent-declared candidate estimates. */
export interface ObservedExpenditureBaseline {
  readonly projectWorkspaceId: string;
  readonly targetMilestoneId?: string;
  readonly approachId?: string;
  readonly expectedStages?: number;
  readonly closedStagesWithoutMilestone: number;
  readonly totalOnlineMs: number;
  readonly reworkAndUpkeepOnlineMs: number;
  readonly totalMovementOnlineMs: number;
  readonly totalKnownCommuteM: number;
  readonly detourCount: number;
  readonly setbackCount: number;
  readonly topLosses: readonly ObservedExpenditureLossRate[];
}

export const STOCK_POLICY_STATUSES = [
  "active",
  "paused",
  "cancelled",
] as const;

export type StockPolicyStatus = (typeof STOCK_POLICY_STATUSES)[number];

export interface StockTarget {
  readonly id: string;
  readonly resource: ResourceRef;
  /** Reserve the Agent explicitly wants to keep. */
  readonly reserve: ResourceAmount;
  /** Portion of the reserve that must stay untouched. */
  readonly protected?: ResourceAmount;
  readonly note?: string;
}

export interface StockPolicyRevision {
  readonly id: string;
  readonly revision: string;
  readonly status: StockPolicyStatus;
  readonly targets: readonly StockTarget[];
  readonly evidence: readonly EvidenceRef[];
  readonly createdAt: number;
  readonly supersedes?: string;
}

export interface StockPolicy {
  readonly id: string;
  readonly revisions: readonly StockPolicyRevision[];
  readonly currentRevisionId: string;
}

export interface StockGap {
  readonly targetId: string;
  readonly resource: ResourceRef;
  readonly status: "known" | "unknown" | "satisfied";
  readonly reserve?: number;
  readonly available?: number;
  readonly gap?: number;
  readonly protectedGap?: number;
  readonly unit?: string;
  readonly reason?: string;
  readonly evidence: readonly EvidenceRef[];
}

export interface StockGapAssessment {
  readonly policyStatus: StockPolicyStatus;
  readonly gaps: readonly StockGap[];
  /** Only a reminder; never an acquisition trigger. */
  readonly reminder: boolean;
  readonly evidence: readonly EvidenceRef[];
}

export interface ProjectCommitment {
  readonly id: string;
  readonly resource: ResourceRef;
  readonly amount: ResourceAmount;
  readonly evidence: readonly EvidenceRef[];
}

export interface ProjectEconomyEntry {
  readonly requirementId: string;
  readonly resource: ResourceRef;
  readonly criticality: ResourceRequirement["criticality"];
  readonly status: "covered" | "short" | "unknown";
  readonly required?: number;
  readonly available?: number;
  readonly unit?: string;
  readonly reason?: string;
  readonly evidence: readonly EvidenceRef[];
}

export interface ProjectPolicyConflict {
  readonly resource: ResourceRef;
  readonly commitmentId: string;
  readonly policyTargetId: string;
  readonly reason: string;
  readonly evidence: readonly EvidenceRef[];
}

export interface ProjectEconomyAssessment {
  readonly projectId: string;
  /** The project status is reported, never changed by this analysis. */
  readonly projectStatus: CognitiveProject["status"];
  readonly requirements: readonly ProjectEconomyEntry[];
  readonly conflicts: readonly ProjectPolicyConflict[];
  readonly evidence: readonly EvidenceRef[];
}

export const ECONOMIC_EXPERIENCE_KINDS = [
  "acquisition",
  "consumption",
  "investment",
  "project-outcome",
  "valuation-correction",
] as const;

export type EconomicExperienceKind =
  (typeof ECONOMIC_EXPERIENCE_KINDS)[number];

export interface EconomicExperience {
  readonly id: string;
  readonly kind: EconomicExperienceKind;
  readonly summary: string;
  /** Observed facts only; never the plan or rationale. */
  readonly facts: readonly EvidenceRef[];
  readonly rationale?: string;
  /** Unverified cause/effect; never stored as a fact automatically. */
  readonly hypothesis?: string;
  readonly claim: MemoryWriteInput["claim"];
  readonly provenance: Provenance;
  readonly occurredAt: number;
  readonly scope: ResourceScope;
  readonly confidence?: Confidence;
  readonly relatedEntityIds?: readonly string[];
  readonly relatedGoalIds?: readonly string[];
}

export const PERSONAL_PROJECT_CANDIDATE_STATUSES = [
  "candidate",
  "accepted",
  "dismissed",
  "deferred",
] as const;

export type PersonalProjectCandidateStatus =
  (typeof PERSONAL_PROJECT_CANDIDATE_STATUSES)[number];

export interface PersonalProjectCandidate {
  readonly id: string;
  readonly title: string;
  readonly interest: string;
  readonly rationale: string;
  readonly expectedBenefits: readonly string[];
  readonly traitRefs?: readonly string[];
  readonly context?: string;
  readonly status: PersonalProjectCandidateStatus;
  readonly evidence: readonly EvidenceRef[];
  readonly createdAt: number;
  readonly decidedAt?: number;
  readonly note?: string;
}

export const TRAIT_EVIDENCE_KINDS = ["supports", "counters"] as const;

export type TraitEvidenceKind = (typeof TRAIT_EVIDENCE_KINDS)[number];

export interface TraitEvidence {
  readonly id: string;
  readonly kind: TraitEvidenceKind;
  readonly observation: string;
  readonly context: string;
  readonly externalConstraint?: string;
  readonly evidence: readonly EvidenceRef[];
  readonly at: number;
}

export const BEHAVIORAL_TRAIT_STATUSES = [
  "candidate",
  "active",
  "retired",
] as const;

export type BehavioralTraitStatus =
  (typeof BEHAVIORAL_TRAIT_STATUSES)[number];

export interface BehavioralTraitRevision {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  readonly statement: string;
  readonly status: BehavioralTraitStatus;
  readonly supporting: readonly TraitEvidence[];
  readonly counter: readonly TraitEvidence[];
  readonly contexts: readonly string[];
  readonly confidence: Confidence;
  readonly strength?: number;
  readonly lastReviewedAt: number;
  readonly sourceRefs: readonly ResourceRef[];
  readonly evidence: readonly EvidenceRef[];
  readonly createdAt: number;
  readonly supersedes?: string;
}

export interface BehavioralTrait {
  readonly id: string;
  readonly revisions: readonly BehavioralTraitRevision[];
  readonly currentRevisionId: string;
}

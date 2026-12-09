/**
 * Design alternatives and requirements coverage.
 *
 * A design study records several candidate designs. It never marks one as the
 * chosen or "best" design; that decision belongs to the Agent/L7. Coverage,
 * tradeoffs, risks and resource estimates are evidence-bearing analysis, not
 * authorization to build.
 */

import type {
  Confidence,
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";
import type {
  ProjectConstraint,
  Quantity,
} from "@ludensagent/cognitive-resources/cognition/projects/types";

export const DESIGN_REQUIREMENT_KINDS = [
  "functional",
  "spatial",
  "resource",
  "capability",
  "temporal",
  "aesthetic",
  "other",
] as const;

export type DesignRequirementKind =
  (typeof DESIGN_REQUIREMENT_KINDS)[number];

export const DESIGN_REQUIREMENT_PRIORITIES = [
  "required",
  "preferred",
  "optional",
] as const;

export type DesignRequirementPriority =
  (typeof DESIGN_REQUIREMENT_PRIORITIES)[number];

export const DESIGN_REQUIREMENT_KEYS = [
  "id",
  "statement",
  "kind",
  "priority",
  "evidence",
] as const;

export interface DesignRequirement {
  readonly id: string;
  readonly statement: string;
  readonly kind: DesignRequirementKind;
  readonly priority: DesignRequirementPriority;
  readonly evidence?: readonly EvidenceRef[];
}

export const DESIGN_COVERAGE_STATUSES = [
  "covered",
  "partial",
  "uncovered",
  "unknown",
] as const;

export type DesignCoverageStatus =
  (typeof DESIGN_COVERAGE_STATUSES)[number];

export const DESIGN_COVERAGE_KEYS = [
  "requirementId",
  "status",
  "note",
  "evidence",
] as const;

/**
 * One alternative's coverage of one requirement. Every requirement must have
 * an entry; `unknown`/`uncovered` are explicit, not omissions. `covered` and
 * `partial` require evidence.
 */
export interface DesignCoverage {
  readonly requirementId: string;
  readonly status: DesignCoverageStatus;
  readonly note?: string;
  readonly evidence: readonly EvidenceRef[];
}

export const DESIGN_TRADEOFF_KEYS = [
  "id",
  "dimension",
  "summary",
  "evidence",
] as const;

export interface DesignTradeoff {
  readonly id: string;
  readonly dimension: string;
  readonly summary: string;
  readonly evidence?: readonly EvidenceRef[];
}

export const DESIGN_RISK_KINDS = [
  "spatial",
  "resource",
  "capability",
  "temporal",
  "constraint",
  "other",
  "unknown",
] as const;

export type DesignRiskKind = (typeof DESIGN_RISK_KINDS)[number];

export const DESIGN_RISK_SEVERITIES = [
  "low",
  "medium",
  "high",
  "unknown",
] as const;

export type DesignRiskSeverity =
  (typeof DESIGN_RISK_SEVERITIES)[number];

export const DESIGN_RISK_LIKELIHOODS = [
  "low",
  "medium",
  "high",
  "unknown",
] as const;

export type DesignRiskLikelihood =
  (typeof DESIGN_RISK_LIKELIHOODS)[number];

export const DESIGN_RISK_KEYS = [
  "id",
  "kind",
  "description",
  "severity",
  "likelihood",
  "mitigation",
  "confidence",
  "evidence",
] as const;

/** A risk is an analysis result; it never triggers a mitigation action. */
export interface DesignRisk {
  readonly id: string;
  readonly kind: DesignRiskKind;
  readonly description: string;
  readonly severity: DesignRiskSeverity;
  readonly likelihood: DesignRiskLikelihood;
  readonly mitigation?: string;
  readonly confidence: Confidence;
  readonly evidence?: readonly EvidenceRef[];
}

export const DESIGN_RESOURCE_ESTIMATE_KEYS = [
  "id",
  "resource",
  "amount",
  "confidence",
  "evidence",
] as const;

/** A partial estimate; an absent amount means unknown, not zero. */
export interface DesignResourceEstimate {
  readonly id: string;
  readonly resource: ResourceRef;
  readonly amount?: Quantity;
  readonly confidence: Confidence;
  readonly evidence?: readonly EvidenceRef[];
}

export const DESIGN_ALTERNATIVE_KEYS = [
  "id",
  "title",
  "summary",
  "coverage",
  "constraints",
  "tradeoffs",
  "risks",
  "resourceEstimates",
  "spatialRefs",
  "evidence",
] as const;

export interface DesignAlternative {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly coverage: readonly DesignCoverage[];
  readonly constraints: readonly ProjectConstraint[];
  readonly tradeoffs: readonly DesignTradeoff[];
  readonly risks: readonly DesignRisk[];
  readonly resourceEstimates: readonly DesignResourceEstimate[];
  /** References to the spatial basis; never copied projections or maps. */
  readonly spatialRefs: readonly ResourceRef[];
  readonly evidence: readonly EvidenceRef[];
}

export const DESIGN_STUDY_KEYS = [
  "id",
  "revision",
  "projectId",
  "requirements",
  "alternatives",
  "evidence",
  "createdAt",
] as const;

/**
 * An immutable design snapshot. `revision` is an opaque key used for exact
 * references; revising a design creates a new study snapshot rather than
 * mutating this one.
 */
export interface DesignStudy {
  readonly id: string;
  /** Opaque snapshot revision; never parsed as a number or timestamp. */
  readonly revision: string;
  readonly projectId: string;
  readonly requirements: readonly DesignRequirement[];
  readonly alternatives: readonly DesignAlternative[];
  readonly evidence: readonly EvidenceRef[];
  readonly createdAt: number;
}

export const CREATE_DESIGN_STUDY_INPUT_KEYS = [
  "id",
  "revision",
  "projectId",
  "requirements",
  "alternatives",
  "evidence",
  "at",
] as const;

export interface CreateDesignStudyInput {
  readonly id: string;
  readonly revision: string;
  readonly projectId: string;
  readonly requirements: readonly DesignRequirement[];
  readonly alternatives: readonly DesignAlternative[];
  readonly evidence?: readonly EvidenceRef[];
  readonly at: number;
}

export interface DesignAlternativeComparison {
  readonly alternativeId: string;
  readonly coveredRequired: number;
  readonly partialRequired: number;
  readonly uncoveredRequired: number;
  readonly unknownRequired: number;
  readonly uncoveredRequiredIds: readonly string[];
  readonly unknownRequiredIds: readonly string[];
  readonly riskCount: number;
  readonly highRiskCount: number;
  readonly tradeoffCount: number;
}

/**
 * A side-by-side summary. It deliberately does not rank, score or select a
 * "best" alternative, and carries no presentation text.
 */
export interface DesignComparison {
  readonly alternatives: readonly DesignAlternativeComparison[];
}

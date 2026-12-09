/**
 * Assessment, plan attempts and incremental replanning.
 *
 * Assessment compares an expected target with observed evidence. It never
 * treats a completed action, a saved plan or a missing observation as proof
 * that the target exists. `unknown`, `stale`, `unsupported`, `unavailable` and
 * `budget-truncated` are distinct outcomes and never collapse into success or
 * failure.
 */

import type {
  Confidence,
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";
import type { CognitiveAssessmentStatus } from "@ludensagent/cognitive-resources/cognition/contracts/types";
import {
  PROJECT_BLOCKER_KINDS,
  type ProjectBlockerKind,
  type ProjectProgress,
} from "@ludensagent/cognitive-resources/cognition/projects/types";

export const ASSESSMENT_CHECK_STATUSES = [
  "verified",
  "not-verified",
  "failed",
  "blocked",
  "unknown",
  "stale",
  "unsupported",
  "unavailable",
  "budget-truncated",
] as const;

export type AssessmentCheckStatus =
  (typeof ASSESSMENT_CHECK_STATUSES)[number];

export const ASSESSMENT_KINDS = [
  "plan",
  "blueprint",
  "construction",
  "resource",
  "risk",
] as const;

export type AssessmentKind = (typeof ASSESSMENT_KINDS)[number];

export const ASSESSMENT_CHECK_KEYS = [
  "id",
  "statement",
  "expected",
  "observed",
  "observedAt",
  "difference",
  "status",
  "evidence",
  "confidence",
  "note",
] as const;

export interface AssessmentCheck {
  readonly id: string;
  readonly statement: string;
  readonly expected: string;
  /** Absent when the target could not be observed. */
  readonly observed?: string;
  /** Observation time supplied by the evidence source, if any. */
  readonly observedAt?: number;
  /** Explicit expected/observed difference; never inferred as success. */
  readonly difference?: string;
  readonly status: AssessmentCheckStatus;
  readonly evidence: readonly EvidenceRef[];
  readonly confidence: Confidence;
  readonly note?: string;
}

export const ASSESSMENT_RISK_SEVERITIES = [
  "low",
  "medium",
  "high",
  "unknown",
] as const;

export type AssessmentRiskSeverity =
  (typeof ASSESSMENT_RISK_SEVERITIES)[number];

export const ASSESSMENT_RISK_LIKELIHOODS = [
  "low",
  "medium",
  "high",
  "unknown",
] as const;

export type AssessmentRiskLikelihood =
  (typeof ASSESSMENT_RISK_LIKELIHOODS)[number];

export const ASSESSMENT_RISK_KEYS = [
  "severity",
  "likelihood",
  "mitigation",
  "confidence",
] as const;

export interface AssessmentRisk {
  readonly severity: AssessmentRiskSeverity;
  readonly likelihood: AssessmentRiskLikelihood;
  readonly mitigation?: string;
  readonly confidence: Confidence;
}

export const ASSESSMENT_KEYS = [
  "id",
  "kind",
  "projectId",
  "target",
  "status",
  "summary",
  "checks",
  "progress",
  "risk",
  "affectedTaskIds",
  "evidence",
  "confidence",
  "createdAt",
] as const;

export interface Assessment {
  readonly id: string;
  readonly kind: AssessmentKind;
  /** Optional project association for asset queries. */
  readonly projectId?: string;
  /**
   * Plan/blueprint/construction targets carry an exact revision; resource/risk
   * targets may omit one and are then only as exact as their ref.
   */
  readonly target: ResourceRef;
  /** Aggregate of checks; not supplied independently by the caller. */
  readonly status: CognitiveAssessmentStatus;
  readonly summary: string;
  readonly checks: readonly AssessmentCheck[];
  /** Activity, coverage and outcome are kept separate and optional. */
  readonly progress?: ProjectProgress;
  /** Present exactly for a `risk` assessment. */
  readonly risk?: AssessmentRisk;
  /**
   * Tasks whose plan/revision may need review; ids are scoped to the target
   * kind (plan activities for a plan, construction tasks for construction)
   * and empty for blueprint/resource/risk assessments.
   */
  readonly affectedTaskIds: readonly string[];
  readonly evidence: readonly EvidenceRef[];
  readonly confidence: Confidence;
  readonly createdAt: number;
}

export const CREATE_ASSESSMENT_INPUT_KEYS = [
  "id",
  "kind",
  "projectId",
  "target",
  "summary",
  "checks",
  "progress",
  "risk",
  "affectedTaskIds",
  "evidence",
  "confidence",
  "at",
] as const;

export interface CreateAssessmentInput {
  readonly id: string;
  readonly kind: AssessmentKind;
  readonly projectId?: string;
  readonly target: ResourceRef;
  readonly summary: string;
  readonly checks: readonly AssessmentCheck[];
  readonly progress?: ProjectProgress;
  readonly risk?: AssessmentRisk;
  readonly affectedTaskIds?: readonly string[];
  readonly evidence?: readonly EvidenceRef[];
  readonly confidence: Confidence;
  readonly at: number;
}

export const PLAN_ATTEMPT_STATUSES = [
  "completed",
  "partial",
  "blocked",
  "failed",
  "cancelled",
] as const;

export type PlanAttemptStatus =
  (typeof PLAN_ATTEMPT_STATUSES)[number];

export const ATTEMPT_BLOCKER_KINDS = PROJECT_BLOCKER_KINDS;

export type AttemptBlockerKind = ProjectBlockerKind;

export const ATTEMPT_BLOCKER_KEYS = [
  "id",
  "kind",
  "description",
  "resource",
  "evidence",
] as const;

export interface AttemptBlocker {
  readonly id: string;
  readonly kind: AttemptBlockerKind;
  readonly description: string;
  readonly resource?: ResourceRef;
  readonly evidence: readonly EvidenceRef[];
}

export const PLAN_ATTEMPT_KEYS = [
  "id",
  "projectId",
  "planRef",
  "taskId",
  "status",
  "evidence",
  "outcome",
  "blockers",
  "startedAt",
  "completedAt",
] as const;

/**
 * One attempt against an exact plan revision. `outcome` evidence is what was
 * actually observed; it is never inferred from the plan's own status.
 */
export interface PlanAttempt {
  readonly id: string;
  /** Optional project association for asset queries and scope checks. */
  readonly projectId?: string;
  /** Exact `plan` or `construction-plan` revision. */
  readonly planRef: ResourceRef;
  readonly taskId?: string;
  readonly status: PlanAttemptStatus;
  readonly evidence: readonly EvidenceRef[];
  readonly outcome: readonly EvidenceRef[];
  readonly blockers: readonly AttemptBlocker[];
  readonly startedAt: number;
  /** A plan attempt is a finished attempt and always has an end time. */
  readonly completedAt: number;
}

export type CreatePlanAttemptInput = PlanAttempt;

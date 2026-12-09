/**
 * Candidate plan records.
 *
 * A plan organizes possible work for a project. It is not an execution queue,
 * not an authorization, and not a second project lifecycle. Revisions are
 * immutable: changing a plan appends a new revision and leaves every earlier
 * revision and its `designRef`/`blueprintRef` untouched.
 */

import type {
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";
import type { ValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/types";
import type {
  ProjectConstraint,
  ProjectDependency,
  ResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/types";

export const PLAN_STATUSES = [
  "draft",
  "active",
  "blocked",
  "completed",
  "abandoned",
  "superseded",
] as const;

export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PLAN_ASSUMPTION_STATUSES = [
  "unverified",
  "supported",
  "contradicted",
  "unknown",
] as const;

export type PlanAssumptionStatus =
  (typeof PLAN_ASSUMPTION_STATUSES)[number];

export const PLAN_ASSUMPTION_KEYS = [
  "id",
  "statement",
  "status",
  "evidence",
] as const;

/**
 * A plan assumption. `supported` and `contradicted` require evidence;
 * `unverified` and `unknown` do not. An assumption is never a fact.
 */
export interface PlanAssumption {
  readonly id: string;
  readonly statement: string;
  readonly status: PlanAssumptionStatus;
  readonly evidence: readonly EvidenceRef[];
}

export const PLAN_ACTIVITY_KEYS = [
  "id",
  "objective",
  "dependsOn",
  "prerequisites",
  "resourceRequirements",
  "constraints",
  "validation",
  "evidence",
] as const;

/**
 * One candidate unit of plan work. Dependencies are explicit and acyclic;
 * the plan does not imply a mandatory linear order.
 */
export interface PlanActivity {
  readonly id: string;
  readonly objective: string;
  readonly dependsOn: readonly string[];
  /**
   * Resource/evidence/state prerequisites expressed with the generic project
   * dependency contract. Task refs must name activities in this revision.
   */
  readonly prerequisites?: readonly ProjectDependency[];
  readonly resourceRequirements: readonly ResourceRequirement[];
  readonly constraints: readonly ProjectConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly evidence?: readonly EvidenceRef[];
}

export const PLAN_REVISION_KEYS = [
  "id",
  "revision",
  "status",
  "assumptions",
  "activities",
  "resourceRequirements",
  "constraints",
  "validation",
  "designRef",
  "blueprintRef",
  "evidence",
  "createdAt",
  "supersedes",
] as const;

export interface PlanRevision {
  readonly id: string;
  /** Opaque revision label; never parsed as a number or timestamp. */
  readonly revision: string;
  readonly status: PlanStatus;
  readonly assumptions: readonly PlanAssumption[];
  readonly activities: readonly PlanActivity[];
  readonly resourceRequirements: readonly ResourceRequirement[];
  readonly constraints: readonly ProjectConstraint[];
  readonly validation: readonly ValidationCondition[];
  /** Exact design asset used by this revision, if any. */
  readonly designRef?: ResourceRef;
  /** Exact blueprint revision used by this revision, if any. */
  readonly blueprintRef?: ResourceRef;
  readonly evidence: readonly EvidenceRef[];
  readonly createdAt: number;
  /** Previous revision id; absent on the first revision. */
  readonly supersedes?: string;
}

export const PLAN_KEYS = [
  "id",
  "projectId",
  "revisions",
  "currentRevisionId",
] as const;

/** A plan asset with an append-only linear revision chain. */
export interface Plan {
  readonly id: string;
  readonly projectId: string;
  readonly revisions: readonly PlanRevision[];
  readonly currentRevisionId: string;
}

export const PLAN_REVISION_INPUT_KEYS = [
  "id",
  "revision",
  "status",
  "assumptions",
  "activities",
  "resourceRequirements",
  "constraints",
  "validation",
  "designRef",
  "blueprintRef",
  "evidence",
  "createdAt",
] as const;

export interface PlanRevisionInput {
  readonly id: string;
  readonly revision: string;
  readonly status: PlanStatus;
  readonly assumptions?: readonly PlanAssumption[];
  readonly activities: readonly PlanActivity[];
  readonly resourceRequirements?: readonly ResourceRequirement[];
  readonly constraints?: readonly ProjectConstraint[];
  readonly validation?: readonly ValidationCondition[];
  readonly designRef?: ResourceRef;
  readonly blueprintRef?: ResourceRef;
  readonly evidence?: readonly EvidenceRef[];
  readonly createdAt: number;
}

export const CREATE_PLAN_INPUT_KEYS = [
  "id",
  "projectId",
  "revision",
] as const;

export interface CreatePlanInput {
  readonly id: string;
  readonly projectId: string;
  readonly revision: PlanRevisionInput;
}

export const REVISE_PLAN_OPTIONS_KEYS = [
  "expectedCurrentRevisionId",
] as const;

export interface RevisePlanOptions {
  /**
   * Optimistic concurrency guard. Must equal the plan's current revision id;
   * otherwise the caller is revising a stale view.
   */
  readonly expectedCurrentRevisionId: string;
}

export interface PlanPrerequisiteCounts {
  readonly precedes: number;
  readonly resource: number;
  readonly evidence: number;
  readonly state: number;
}

export interface PlanStatusCounts {
  readonly satisfied: number;
  readonly violated: number;
  readonly unknown: number;
}

export interface PlanAssumptionCounts {
  readonly supported: number;
  readonly contradicted: number;
  readonly unverified: number;
  readonly unknown: number;
}

export interface PlanValidationCounts {
  readonly pending: number;
  readonly satisfied: number;
  readonly violated: number;
  readonly unknown: number;
}

/**
 * Deterministic dependency/constraint analysis. It reports a topological
 * order and counts; it does not schedule, execute or choose a strategy.
 */
export interface PlanAnalysis {
  readonly activityOrder: readonly string[];
  readonly prerequisites: PlanPrerequisiteCounts;
  readonly constraints: PlanStatusCounts;
  readonly assumptions: PlanAssumptionCounts;
  readonly validation: PlanValidationCounts;
  readonly resourceRequirements: number;
}

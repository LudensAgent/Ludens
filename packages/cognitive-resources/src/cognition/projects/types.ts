/**
 * Generic project, milestone, dependency, constraint, blocker and progress
 * records.
 *
 * Projects organize an Agent-confirmed intent. They are not a goal system, not
 * an execution queue and not a second memory store. A `goalRef` points at the
 * L7 goal; it never copies it. Progress is evidence-backed and separates
 * activity from coverage and outcome so busy work cannot masquerade as
 * project advancement.
 */

import type {
  EvidenceRef,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";

export const PROJECT_STATUSES = [
  "draft",
  "active",
  "paused",
  "blocked",
  "completed",
  "abandoned",
] as const;

export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** Only these transitions are legal; everything else is rejected. */
export const PROJECT_STATUS_TRANSITIONS: Readonly<
  Record<ProjectStatus, readonly ProjectStatus[]>
> = Object.freeze({
  draft: Object.freeze(["active", "abandoned"] as const),
  active: Object.freeze([
    "paused",
    "blocked",
    "completed",
    "abandoned",
  ] as const),
  paused: Object.freeze(["active", "abandoned"] as const),
  blocked: Object.freeze(["active", "paused", "abandoned"] as const),
  completed: Object.freeze([] as const),
  abandoned: Object.freeze([] as const),
});

export const MILESTONE_STATUSES = [
  "pending",
  "reached",
  "blocked",
  "abandoned",
] as const;

export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export const PROJECT_NODE_KINDS = ["milestone", "plan", "task"] as const;

export type ProjectNodeKind = (typeof PROJECT_NODE_KINDS)[number];

export const PROJECT_DEPENDENCY_KINDS = [
  "precedes",
  "requires-resource",
  "requires-evidence",
  "requires-state",
] as const;

export type ProjectDependencyKind =
  (typeof PROJECT_DEPENDENCY_KINDS)[number];

export const PROJECT_CONSTRAINT_KINDS = [
  "spatial",
  "resource",
  "capability",
  "temporal",
  "project",
  "other",
] as const;

export type ProjectConstraintKind =
  (typeof PROJECT_CONSTRAINT_KINDS)[number];

export const PROJECT_CONSTRAINT_STATUSES = [
  "satisfied",
  "violated",
  "unknown",
] as const;

export type ProjectConstraintStatus =
  (typeof PROJECT_CONSTRAINT_STATUSES)[number];

export const PROJECT_BLOCKER_KINDS = [
  "resource",
  "capability",
  "spatial",
  "evidence",
  "dependency",
  "external",
  "unknown",
] as const;

export type ProjectBlockerKind = (typeof PROJECT_BLOCKER_KINDS)[number];

export const PROJECT_BLOCKER_STATUSES = ["open", "resolved", "waived"] as const;

export type ProjectBlockerStatus = (typeof PROJECT_BLOCKER_STATUSES)[number];

export const RESOURCE_REQUIREMENT_KINDS = [
  "material",
  "capability",
  "time",
  "service",
  "other",
] as const;

export type ResourceRequirementKind =
  (typeof RESOURCE_REQUIREMENT_KINDS)[number];

export const RESOURCE_REQUIREMENT_CRITICALITIES = [
  "required",
  "optional",
] as const;

export type ResourceRequirementCriticality =
  (typeof RESOURCE_REQUIREMENT_CRITICALITIES)[number];

export const PROJECT_SCOPE_KEYS = ["resourceScope", "tags", "note"] as const;

export interface ProjectScope {
  /** Trusted resource scope supplied by composition. */
  readonly resourceScope: ResourceScope;
  readonly tags?: readonly string[];
  readonly note?: string;
}

export const QUANTITY_KEYS = ["value", "unit"] as const;

/** A non-negative amount with an explicit unit. Zero means zero, not unknown. */
export interface Quantity {
  readonly value: number;
  readonly unit: string;
}

export const RESOURCE_REQUIREMENT_KEYS = [
  "id",
  "resource",
  "kind",
  "criticality",
  "quantity",
  "note",
] as const;

/**
 * A requirement, not an inventory claim. Availability and shortage are
 * computed by the resource analysis; this record only says what is needed.
 */
export interface ResourceRequirement {
  readonly id: string;
  readonly resource: ResourceRef;
  readonly kind: ResourceRequirementKind;
  readonly criticality: ResourceRequirementCriticality;
  readonly quantity?: Quantity;
  readonly note?: string;
}

export const MILESTONE_KEYS = [
  "id",
  "title",
  "description",
  "status",
  "evidence",
  "targetAt",
  "reachedAt",
] as const;

/**
 * A verifiable stage result. `reached` requires at least one evidence ref;
 * a plan or an action count cannot satisfy a milestone by itself.
 */
export interface Milestone {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly status: MilestoneStatus;
  readonly evidence: readonly EvidenceRef[];
  readonly targetAt?: number;
  readonly reachedAt?: number;
}

export const PROJECT_NODE_REF_KEYS = ["kind", "id"] as const;

export interface ProjectNodeRef {
  readonly kind: ProjectNodeKind;
  readonly id: string;
}

export const PROJECT_DEPENDENCY_KEYS = [
  "id",
  "from",
  "to",
  "kind",
  "description",
  "evidence",
  "resource",
  "requiredEvidence",
  "requiredState",
] as const;

/**
 * A directed prerequisite. It does not imply a linear project: several
 * milestones may proceed in parallel when no edge orders them. Non-precedence
 * kinds must name the resource, evidence or state they require; the kind and
 * the named prerequisite cannot disagree.
 */
export interface ProjectDependency {
  readonly id: string;
  readonly from: ProjectNodeRef;
  readonly to: ProjectNodeRef;
  readonly kind: ProjectDependencyKind;
  readonly description?: string;
  readonly evidence?: readonly EvidenceRef[];
  /** Required for `requires-resource`; absent for every other kind. */
  readonly resource?: ResourceRef;
  /** Required for `requires-evidence`; absent for every other kind. */
  readonly requiredEvidence?: EvidenceRef;
  /** Required for `requires-state`; absent for every other kind. */
  readonly requiredState?: ResourceRef;
}

export const PROJECT_CONSTRAINT_KEYS = [
  "id",
  "kind",
  "status",
  "description",
  "evidence",
] as const;

/**
 * A constraint assertion. `satisfied` and `violated` require evidence;
 * `unknown` must not be collapsed into either.
 */
export interface ProjectConstraint {
  readonly id: string;
  readonly kind: ProjectConstraintKind;
  readonly status: ProjectConstraintStatus;
  readonly description: string;
  readonly evidence: readonly EvidenceRef[];
}

export const PROJECT_BLOCKER_KEYS = [
  "id",
  "kind",
  "status",
  "description",
  "evidence",
  "openedAt",
  "resolvedAt",
] as const;

export interface ProjectBlocker {
  readonly id: string;
  readonly kind: ProjectBlockerKind;
  readonly status: ProjectBlockerStatus;
  readonly description: string;
  readonly evidence: readonly EvidenceRef[];
  readonly openedAt: number;
  readonly resolvedAt?: number;
}

export const PROGRESS_METRIC_STATUSES = ["known", "unknown"] as const;

export type ProgressMetricStatus =
  (typeof PROGRESS_METRIC_STATUSES)[number];

export const PROGRESS_METRIC_KEYS = [
  "status",
  "value",
  "total",
  "unit",
  "asOf",
  "evidence",
] as const;

/**
 * One separately reported progress axis. `unknown` is not zero: an unobserved
 * axis stays unknown until evidence arrives. For a known axis, `value` must
 * not exceed `total`; a non-zero value requires evidence, and activity never
 * substitutes for outcome.
 */
export type ProgressMetric =
  | {
      readonly status: "known";
      readonly value: number;
      readonly total: number;
      readonly unit?: string;
      readonly asOf: number;
      readonly evidence: readonly EvidenceRef[];
    }
  | {
      readonly status: "unknown";
      readonly asOf: number;
      readonly evidence: readonly EvidenceRef[];
    };

export const PROJECT_PROGRESS_KEYS = [
  "activity",
  "coverage",
  "outcome",
] as const;

export interface ProjectProgress {
  readonly activity: ProgressMetric;
  readonly coverage: ProgressMetric;
  readonly outcome: ProgressMetric;
}

export const COGNITIVE_PROJECT_KEYS = [
  "id",
  "title",
  "goalRef",
  "status",
  "scope",
  "milestones",
  "dependencies",
  "resourceRequirements",
  "constraints",
  "blockers",
  "progress",
  "evidence",
  "currentPlanRef",
  "currentBlueprintRef",
  "createdAt",
  "updatedAt",
] as const;

export interface CognitiveProject {
  readonly id: string;
  readonly title: string;
  /** Reference to the L7 goal; never a copied goal. */
  readonly goalRef?: ResourceRef;
  readonly status: ProjectStatus;
  readonly scope: ProjectScope;
  readonly milestones: readonly Milestone[];
  readonly dependencies: readonly ProjectDependency[];
  readonly resourceRequirements: readonly ResourceRequirement[];
  readonly constraints: readonly ProjectConstraint[];
  readonly blockers: readonly ProjectBlocker[];
  readonly progress: ProjectProgress;
  /** Project-level evidence, including transition evidence. */
  readonly evidence: readonly EvidenceRef[];
  /** Reference to the current plan version; the plan stays in its own asset. */
  readonly currentPlanRef?: ResourceRef;
  /** Reference to the selected exact Blueprint revision, if any. */
  readonly currentBlueprintRef?: ResourceRef;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateProjectInput {
  readonly id: string;
  readonly title: string;
  readonly goalRef?: ResourceRef;
  readonly scope: ProjectScope;
  readonly milestones?: readonly Milestone[];
  readonly dependencies?: readonly ProjectDependency[];
  readonly resourceRequirements?: readonly ResourceRequirement[];
  readonly constraints?: readonly ProjectConstraint[];
  readonly blockers?: readonly ProjectBlocker[];
  readonly progress?: ProjectProgress;
  readonly evidence?: readonly EvidenceRef[];
  readonly currentPlanRef?: ResourceRef;
  readonly currentBlueprintRef?: ResourceRef;
  /** Creation time; also becomes the initial `updatedAt`. */
  readonly at: number;
}

export const PROJECT_MUTATION_KEYS = ["at"] as const;

export interface ProjectMutationOptions {
  /** Must be greater than or equal to the project's current `updatedAt`. */
  readonly at: number;
}

export const PROJECT_TRANSITION_KEYS = ["at", "evidence"] as const;

export interface ProjectTransitionOptions {
  /** Must be greater than or equal to the project's current `updatedAt`. */
  readonly at: number;
  /**
   * Evidence supplied for this transition. Completion requires at least one
   * ref whose id is not already recorded on the project.
   */
  readonly evidence?: readonly EvidenceRef[];
}

export const MILESTONE_STATUS_KEYS = ["at", "evidence"] as const;

export interface MilestoneStatusOptions {
  /** Must be greater than or equal to the project's current `updatedAt`. */
  readonly at: number;
  /**
   * Evidence supplied for this change. Reaching a milestone requires at least
   * one ref whose id is not already recorded on that milestone.
   */
  readonly evidence?: readonly EvidenceRef[];
}

export const BLOCKER_CLOSE_KEYS = ["at", "status", "evidence"] as const;

export interface BlockerCloseOptions {
  /** Must be greater than or equal to the project's current `updatedAt`. */
  readonly at: number;
  readonly status: "resolved" | "waived";
  /** Closure evidence; at least one ref is required. */
  readonly evidence: readonly EvidenceRef[];
}

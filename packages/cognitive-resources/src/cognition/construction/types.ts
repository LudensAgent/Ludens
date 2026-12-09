/**
 * Construction planning records.
 *
 * A construction plan organizes candidate work from a blueprint revision. It
 * is not an execution queue: it never starts, schedules or cancels an action,
 * never resolves a skill, and never acquires or substitutes a resource.
 *
 * Material/capability requirements and resource estimates are analysis. A
 * shortage marks a candidate task as blocked; an unknown resource stays
 * unknown and does not become a shortage or a success.
 */

import type {
  EvidenceRef,
  ResourceDiagnostics,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";
import type { Blueprint } from "@ludensagent/cognitive-resources/cognition/blueprint/types";
import type {
  ProjectConstraint,
  ProjectDependency,
  Quantity,
  ResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/types";
import type { ValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/types";
import type { PlanAssumption } from "@ludensagent/cognitive-resources/cognition/planning/types";

export const CAPABILITY_CRITICALITIES = ["required", "optional"] as const;

export type CapabilityCriticality =
  (typeof CAPABILITY_CRITICALITIES)[number];

export const CAPABILITY_REQUIREMENT_KEYS = [
  "id",
  "capability",
  "criticality",
  "note",
] as const;

/**
 * A capability requirement. It says what kind of ability is needed; it does
 * not resolve, register or execute a skill.
 */
export interface CapabilityRequirement {
  readonly id: string;
  readonly capability: string;
  readonly criticality: CapabilityCriticality;
  readonly note?: string;
}

export const EXPECTED_EFFECT_KEYS = [
  "id",
  "description",
  "targetComponentId",
  "validationId",
] as const;

/** An outcome a domain planner expects a work item to produce. */
export interface ExpectedEffect {
  readonly id: string;
  readonly description: string;
  readonly targetComponentId?: string;
  readonly validationId?: string;
}

export const PLAN_UNKNOWN_KINDS = [
  "resource",
  "capability",
  "spatial",
  "knowledge",
  "observation",
  "other",
] as const;

export type PlanUnknownKind = (typeof PLAN_UNKNOWN_KINDS)[number];

export const PLAN_UNKNOWN_KEYS = [
  "id",
  "kind",
  "description",
  "requiredObservations",
  "affectedTaskIds",
  "evidence",
] as const;

/** An explicit information gap; it is never treated as zero or satisfied. */
export interface PlanUnknown {
  readonly id: string;
  readonly kind: PlanUnknownKind;
  readonly description: string;
  readonly requiredObservations: readonly string[];
  readonly affectedTaskIds: readonly string[];
  readonly evidence?: readonly EvidenceRef[];
}

export const PLAN_UNSUPPORTED_KEYS = [
  "id",
  "description",
  "reason",
  "evidence",
] as const;

/** A goal part the domain planner has no rule for. */
export interface PlanUnsupported {
  readonly id: string;
  readonly description: string;
  readonly reason: string;
  readonly evidence?: readonly EvidenceRef[];
}

export const CONSTRUCTION_REPLAN_KEYS = [
  "previousRevisionId",
  "affectedTaskIds",
  "dependentTaskIds",
] as const;

/** Records which work items and dependents a replan touched. */
export interface ConstructionReplan {
  readonly previousRevisionId: string;
  readonly affectedTaskIds: readonly string[];
  readonly dependentTaskIds: readonly string[];
}

export type TaskDependency = ProjectDependency;
export type MaterialRequirement = ResourceRequirement;
export type ConstructionConstraint = ProjectConstraint;

export const CONSTRUCTION_PHASE_KEYS = ["id", "title", "order"] as const;

export interface ConstructionPhase {
  readonly id: string;
  readonly title: string;
  /** Non-negative, unique ordering hint; not an execution clock. */
  readonly order: number;
}

export const CONSTRUCTION_TASK_STATUSES = ["planned", "blocked"] as const;

export type ConstructionTaskStatus =
  (typeof CONSTRUCTION_TASK_STATUSES)[number];

export const CONSTRUCTION_BLOCKER_KINDS = [
  "resource",
  "dependency",
] as const;

export type ConstructionBlockerKind =
  (typeof CONSTRUCTION_BLOCKER_KINDS)[number];

export const CONSTRUCTION_BLOCKER_KEYS = [
  "id",
  "taskId",
  "kind",
  "description",
  "resource",
  "evidence",
] as const;

/** An analysis result, not an execution failure or cancellation. */
export interface ConstructionBlocker {
  readonly id: string;
  readonly taskId: string;
  readonly kind: ConstructionBlockerKind;
  readonly description: string;
  readonly resource?: ResourceRef;
  readonly evidence: readonly EvidenceRef[];
}

export const CONSTRUCTION_TASK_KEYS = [
  "id",
  "phaseId",
  "objective",
  "target",
  "prerequisites",
  "inputs",
  "constraints",
  "validation",
  "capabilityRequirements",
  "expectedEffects",
  "status",
  "blockers",
  "evidence",
] as const;

export interface ConstructionTaskTarget {
  readonly componentId: string;
}

export interface ConstructionTask {
  readonly id: string;
  readonly phaseId: string;
  readonly objective: string;
  readonly target?: ConstructionTaskTarget;
  readonly prerequisites: readonly TaskDependency[];
  readonly inputs: readonly MaterialRequirement[];
  readonly constraints: readonly ConstructionConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly capabilityRequirements: readonly CapabilityRequirement[];
  readonly expectedEffects: readonly ExpectedEffect[];
  readonly status: ConstructionTaskStatus;
  readonly blockers: readonly ConstructionBlocker[];
  readonly evidence?: readonly EvidenceRef[];
}

export const RESOURCE_FACT_STATUSES = ["known", "unknown"] as const;

export type ResourceFactStatus =
  (typeof RESOURCE_FACT_STATUSES)[number];

export const RESOURCE_FACT_KEYS = [
  "resource",
  "status",
  "available",
  "committed",
  "evidence",
] as const;

/**
 * A resource fact supplied by composition/World Model. `unknown` is not zero;
 * `available` and `committed` are absent when availability is unknown. A
 * `known` fact must state `committed`, including an explicit zero, so an
 * omitted commitment is never silently treated as zero.
 */
export interface ResourceFact {
  readonly resource: ResourceRef;
  readonly status: ResourceFactStatus;
  readonly available?: Quantity;
  readonly committed?: Quantity;
  readonly evidence?: readonly EvidenceRef[];
}

export const RESOURCE_ESTIMATE_ENTRY_KEYS = [
  "id",
  "resource",
  "criticality",
  "unit",
  "required",
  "available",
  "committed",
  "effectiveAvailable",
  "shortage",
  "unknown",
  "reason",
  "evidence",
] as const;

export interface ResourceEstimateEntry {
  readonly id: string;
  readonly resource: ResourceRef;
  readonly criticality: CapabilityCriticality;
  readonly unit?: string;
  readonly required?: number;
  readonly available?: number;
  readonly committed?: number;
  readonly effectiveAvailable?: number;
  readonly shortage?: number;
  readonly unknown: boolean;
  readonly reason?: string;
  readonly evidence: readonly EvidenceRef[];
}

export const RESOURCE_ESTIMATE_KEYS = [
  "entries",
  "complete",
  "unknownEntryIds",
] as const;

export interface ResourceEstimate {
  readonly entries: readonly ResourceEstimateEntry[];
  /** True only when every entry is known. Unknown is not a shortage. */
  readonly complete: boolean;
  /** Entry ids whose availability/quantity is unknown. */
  readonly unknownEntryIds: readonly string[];
}

export const DROPPED_PREREQUISITE_KEYS = [
  "taskId",
  "prerequisiteId",
  "counterpartTaskId",
] as const;

/** Prerequisite ids are task-scoped, so truncation records the task too. */
export interface DroppedPrerequisite {
  readonly taskId: string;
  readonly prerequisiteId: string;
  /** The dropped task that the severed prerequisite referenced. */
  readonly counterpartTaskId: string;
}

export const CONSTRUCTION_TRUNCATION_KEYS = [
  "maxTasks",
  "droppedTaskIds",
  "droppedPrerequisites",
] as const;

/** Structured budget-truncation evidence retained for S4 replanning. */
export interface ConstructionTruncation {
  readonly maxTasks: number;
  readonly droppedTaskIds: readonly string[];
  readonly droppedPrerequisites: readonly DroppedPrerequisite[];
}

export const CONSTRUCTION_PLAN_REVISION_KEYS = [
  "id",
  "revision",
  "blueprintRef",
  "phases",
  "tasks",
  "candidateOrder",
  "materialRequirements",
  "capabilityRequirements",
  "constraints",
  "validation",
  "assumptions",
  "unknowns",
  "unsupported",
  "resourceEstimate",
  "blockers",
  "evidence",
  "diagnostics",
  "replan",
  "truncation",
  "createdAt",
  "supersedes",
] as const;

/**
 * A candidate construction plan revision. Task dependencies are nested in
 * `tasks[].prerequisites` and also summarized by `blockers`; the revision is
 * not an execution queue.
 */
export interface ConstructionPlanRevision {
  readonly id: string;
  /** Opaque revision label; never parsed as a number or timestamp. */
  readonly revision: string;
  /** Exact blueprint revision this plan was built from. */
  readonly blueprintRef: ResourceRef;
  readonly phases: readonly ConstructionPhase[];
  readonly tasks: readonly ConstructionTask[];
  /** Candidate analysis order; it is not an execution queue. */
  readonly candidateOrder: readonly string[];
  readonly materialRequirements: readonly MaterialRequirement[];
  readonly capabilityRequirements: readonly CapabilityRequirement[];
  readonly constraints: readonly ConstructionConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly assumptions: readonly PlanAssumption[];
  readonly unknowns: readonly PlanUnknown[];
  readonly unsupported: readonly PlanUnsupported[];
  readonly resourceEstimate: ResourceEstimate;
  readonly blockers: readonly ConstructionBlocker[];
  readonly evidence: readonly EvidenceRef[];
  readonly diagnostics: ResourceDiagnostics;
  readonly replan?: ConstructionReplan;
  readonly truncation?: ConstructionTruncation;
  readonly createdAt: number;
  readonly supersedes?: string;
}

export const CONSTRUCTION_PLAN_KEYS = [
  "id",
  "projectId",
  "revisions",
  "currentRevisionId",
] as const;

export interface ConstructionPlan {
  readonly id: string;
  readonly projectId: string;
  readonly revisions: readonly ConstructionPlanRevision[];
  readonly currentRevisionId: string;
}

export const CONSTRUCTION_TASK_INPUT_KEYS = [
  "id",
  "phaseId",
  "objective",
  "target",
  "prerequisites",
  "inputs",
  "constraints",
  "validation",
  "capabilityRequirements",
  "expectedEffects",
  "candidateRank",
  "evidence",
] as const;

export interface ConstructionTaskInput {
  readonly id: string;
  readonly phaseId: string;
  readonly objective: string;
  readonly target?: ConstructionTaskTarget;
  readonly prerequisites?: readonly TaskDependency[];
  readonly inputs?: readonly MaterialRequirement[];
  readonly constraints?: readonly ConstructionConstraint[];
  readonly validation?: readonly ValidationCondition[];
  readonly capabilityRequirements?: readonly CapabilityRequirement[];
  readonly expectedEffects?: readonly ExpectedEffect[];
  /**
   * Stable candidate-order hint supplied by a domain planner. It never starts
   * work; the core stores the resulting order as analysis only.
   */
  readonly candidateRank?: number;
  readonly evidence?: readonly EvidenceRef[];
}

export const CONSTRUCTION_PLAN_REVISION_INPUT_KEYS = [
  "id",
  "revision",
  "blueprint",
  "blueprintRef",
  "phases",
  "tasks",
  "resourceFacts",
  "constraints",
  "validation",
  "assumptions",
  "unknowns",
  "unsupported",
  "evidence",
  "replan",
  "maxTasks",
  "createdAt",
] as const;

export interface ConstructionPlanRevisionInput {
  readonly id: string;
  readonly revision: string;
  /** The blueprint asset used to validate component targets. */
  readonly blueprint: Blueprint;
  /** Exact blueprint revision ref; its revision is the supplied revision id. */
  readonly blueprintRef: ResourceRef;
  readonly phases: readonly ConstructionPhase[];
  readonly tasks: readonly ConstructionTaskInput[];
  readonly resourceFacts: readonly ResourceFact[];
  readonly constraints?: readonly ConstructionConstraint[];
  readonly validation?: readonly ValidationCondition[];
  readonly assumptions?: readonly PlanAssumption[];
  readonly unknowns?: readonly PlanUnknown[];
  readonly unsupported?: readonly PlanUnsupported[];
  readonly evidence?: readonly EvidenceRef[];
  readonly replan?: ConstructionReplan;
  /** Trusted task cap; defaults to the cognitive budget's task limit. */
  readonly maxTasks?: number;
  readonly createdAt: number;
}

export const CREATE_CONSTRUCTION_PLAN_INPUT_KEYS = [
  "id",
  "projectId",
  "revision",
] as const;

export interface CreateConstructionPlanInput {
  readonly id: string;
  readonly projectId: string;
  readonly revision: ConstructionPlanRevisionInput;
}

export const REVISE_CONSTRUCTION_PLAN_OPTIONS_KEYS = [
  "expectedCurrentRevisionId",
] as const;

export interface ReviseConstructionPlanOptions {
  readonly expectedCurrentRevisionId: string;
}

export const CONSTRUCTION_PROPOSAL_KEYS = [
  "blueprint",
  "blueprintRef",
  "phases",
  "workItems",
  "resourceFacts",
  "constraints",
  "validation",
  "assumptions",
  "unknowns",
  "unsupported",
  "evidence",
  "maxTasks",
] as const;

/**
 * A domain planner's proposal. The generic core validates and assembles it;
 * the planner supplies the decomposition, dependencies and domain rules.
 */
export interface ConstructionPlanProposal {
  readonly blueprint: Blueprint;
  readonly blueprintRef: ResourceRef;
  readonly phases: readonly ConstructionPhase[];
  readonly workItems: readonly ConstructionTaskInput[];
  readonly resourceFacts: readonly ResourceFact[];
  readonly constraints: readonly ConstructionConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly assumptions: readonly PlanAssumption[];
  readonly unknowns: readonly PlanUnknown[];
  readonly unsupported: readonly PlanUnsupported[];
  readonly evidence: readonly EvidenceRef[];
  readonly maxTasks: number;
}

export const COMPOSE_CONSTRUCTION_PLAN_INPUT_KEYS = [
  "id",
  "projectId",
  "revisionId",
  "revision",
  "createdAt",
  "proposal",
] as const;

export interface ComposeConstructionPlanInput {
  readonly id: string;
  readonly projectId: string;
  readonly revisionId: string;
  readonly revision: string;
  readonly createdAt: number;
  readonly proposal: ConstructionPlanProposal;
}

export const DOMAIN_PLANNING_REQUEST_KEYS = [
  "blueprint",
  "blueprintRef",
  "currentStateRefs",
  "resourceFacts",
  "constraints",
  "knowledgeRefs",
  "capabilitySnapshotRef",
  "evidence",
  "maxTasks",
] as const;

/** Trusted inputs a domain planner needs to propose candidate work. */
export interface ConstructionDomainPlanningRequest {
  readonly blueprint: Blueprint;
  readonly blueprintRef: ResourceRef;
  readonly currentStateRefs: readonly ResourceRef[];
  readonly resourceFacts: readonly ResourceFact[];
  readonly constraints: readonly ConstructionConstraint[];
  readonly knowledgeRefs: readonly ResourceRef[];
  readonly capabilitySnapshotRef?: ResourceRef;
  readonly evidence: readonly EvidenceRef[];
  readonly maxTasks: number;
}

export const DOMAIN_PLAN_OUTPUT_KEYS = [
  "phases",
  "workItems",
  "validation",
  "assumptions",
  "unknowns",
  "unsupported",
] as const;

/** What a domain planner may propose; the core supplies trusted context. */
export interface ConstructionDomainPlanOutput {
  readonly phases: readonly ConstructionPhase[];
  readonly workItems: readonly ConstructionTaskInput[];
  readonly validation?: readonly ValidationCondition[];
  readonly assumptions?: readonly PlanAssumption[];
  readonly unknowns?: readonly PlanUnknown[];
  readonly unsupported?: readonly PlanUnsupported[];
}

/** Domain value required when a blueprint declares no domain extension. */
export const GENERIC_PLANNER_DOMAIN = "generic";

/**
 * A domain planning extension. It proposes decomposition and domain rules; it
 * never executes, acquires resources or resolves a skill. The generic core
 * validates and assembles the candidate plan.
 */
export interface ConstructionDomainPlanner {
  readonly id: string;
  readonly domain: string;
  propose(
    request: ConstructionDomainPlanningRequest,
  ): ConstructionDomainPlanOutput;
}

export const PLAN_WITH_DOMAIN_PLANNER_INPUT_KEYS = [
  "id",
  "projectId",
  "revisionId",
  "revision",
  "createdAt",
  "request",
] as const;

export interface PlanWithDomainPlannerInput {
  readonly id: string;
  readonly projectId: string;
  readonly revisionId: string;
  readonly revision: string;
  readonly createdAt: number;
  readonly request: ConstructionDomainPlanningRequest;
}

export const REPLAN_CONSTRUCTION_PLAN_INPUT_KEYS = [
  "revisionId",
  "revision",
  "createdAt",
  "blueprint",
  "blueprintRef",
  "affectedTaskIds",
  "workItems",
  "resourceFacts",
  "constraints",
  "validation",
  "assumptions",
  "unknowns",
  "unsupported",
  "evidence",
  "maxTasks",
] as const;

/**
 * A partial replan: unaffected previous tasks are retained, affected tasks are
 * replaced or removed, and dependents are recorded for review.
 */
export interface ConstructionImpact {
  readonly planRevisionId: string;
  readonly previousBlueprintRef: ResourceRef;
  readonly nextBlueprintRef: ResourceRef;
  readonly affectedTaskIds: readonly string[];
  /** Retained tasks that depend on an affected task and need review. */
  readonly dependentTaskIds: readonly string[];
  readonly addedComponentIds: readonly string[];
  readonly removedComponentIds: readonly string[];
  readonly changedComponentIds: readonly string[];
  readonly reasons: readonly string[];
}

export interface ReplanConstructionPlanInput {
  readonly revisionId: string;
  readonly revision: string;
  readonly createdAt: number;
  readonly blueprint: Blueprint;
  readonly blueprintRef: ResourceRef;
  readonly affectedTaskIds: readonly string[];
  readonly workItems: readonly ConstructionTaskInput[];
  readonly resourceFacts: readonly ResourceFact[];
  /** Explicit plan-level content; omission is rejected, never treated as empty. */
  readonly constraints: readonly ConstructionConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly assumptions: readonly PlanAssumption[];
  readonly unknowns: readonly PlanUnknown[];
  readonly unsupported: readonly PlanUnsupported[];
  readonly evidence: readonly EvidenceRef[];
  readonly maxTasks?: number;
}

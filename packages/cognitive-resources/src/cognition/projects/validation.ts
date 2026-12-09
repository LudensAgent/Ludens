/**
 * Runtime validation for generic project records.
 *
 * These parsers enforce structural and evidence invariants at the domain
 * boundary: unique identifiers, acyclic milestone dependencies, evidence for
 * claimed completion/reach/resolution, and no completed project with pending
 * milestones.
 */

import {
  parseEvidenceRef,
  parseResourceRef,
  parseResourceScope,
  type EvidenceRef,
} from "@ludensagent/cognitive-resources/contracts";
import { parseExactRevisionRef } from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readNonNegativeNumber,
  readOneOf,
  readOptionalString,
  readRecord,
  readStringArray,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  BLOCKER_CLOSE_KEYS,
  COGNITIVE_PROJECT_KEYS,
  MILESTONE_KEYS,
  MILESTONE_STATUSES,
  PROGRESS_METRIC_KEYS,
  PROJECT_BLOCKER_KEYS,
  PROJECT_BLOCKER_KINDS,
  PROJECT_BLOCKER_STATUSES,
  PROJECT_CONSTRAINT_KEYS,
  PROJECT_CONSTRAINT_KINDS,
  PROJECT_CONSTRAINT_STATUSES,
  PROJECT_DEPENDENCY_KEYS,
  PROJECT_DEPENDENCY_KINDS,
  PROJECT_MUTATION_KEYS,
  PROJECT_NODE_KINDS,
  PROJECT_NODE_REF_KEYS,
  PROJECT_PROGRESS_KEYS,
  PROJECT_SCOPE_KEYS,
  PROJECT_STATUSES,
  PROJECT_TRANSITION_KEYS,
  QUANTITY_KEYS,
  RESOURCE_REQUIREMENT_CRITICALITIES,
  RESOURCE_REQUIREMENT_KEYS,
  RESOURCE_REQUIREMENT_KINDS,
  MILESTONE_STATUS_KEYS,
  PROGRESS_METRIC_STATUSES,
  type BlockerCloseOptions,
  type CognitiveProject,
  type CreateProjectInput,
  type Milestone,
  type MilestoneStatus,
  type MilestoneStatusOptions,
  type ProjectBlocker,
  type ProjectConstraint,
  type ProjectDependency,
  type ProjectMutationOptions,
  type ProjectNodeRef,
  type ProjectProgress,
  type ProjectScope,
  type ProjectStatus,
  type ProjectTransitionOptions,
  type ProgressMetric,
  type Quantity,
  type ResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/types";

const MAX_ID_CHARS = 200;
const MAX_TITLE_CHARS = 500;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_UNIT_CHARS = 50;
const MAX_TAGS = 32;
const MAX_TAG_CHARS = 100;
const MAX_ARRAY_ENTRIES = 256;

export function parseProjectScope(
  value: unknown,
  path = "scope",
): ProjectScope {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_SCOPE_KEYS, path);
  const tags =
    object.tags === undefined
      ? undefined
      : readStringArray(
          object.tags,
          `${path}.tags`,
          MAX_TAGS,
          MAX_TAG_CHARS,
        );
  const note = readOptionalString(
    object,
    "note",
    path,
    MAX_DESCRIPTION_CHARS,
  );
  return deepFreeze({
    resourceScope: parseResourceScope(
      object.resourceScope,
      `${path}.resourceScope`,
    ),
    ...(tags === undefined ? {} : { tags }),
    ...(note === undefined ? {} : { note }),
  });
}

export function parseQuantity(
  value: unknown,
  path = "quantity",
): Quantity {
  const object = readRecord(value, path);
  assertKnownKeys(object, QUANTITY_KEYS, path);
  return deepFreeze({
    value: readNonNegativeNumber(object.value, `${path}.value`),
    unit: readBoundedString(object.unit, `${path}.unit`, MAX_UNIT_CHARS),
  });
}

function parseEvidenceArray(
  value: unknown,
  path: string,
): readonly EvidenceRef[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) => parseEvidenceRef(entry, `${path}[${index}]`),
  );
}

export function parseResourceRequirement(
  value: unknown,
  path = "resourceRequirement",
): ResourceRequirement {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_REQUIREMENT_KEYS, path);
  const note = readOptionalString(
    object,
    "note",
    path,
    MAX_DESCRIPTION_CHARS,
  );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    kind: readOneOf(
      object.kind,
      RESOURCE_REQUIREMENT_KINDS,
      `${path}.kind`,
    ),
    criticality: readOneOf(
      object.criticality,
      RESOURCE_REQUIREMENT_CRITICALITIES,
      `${path}.criticality`,
    ),
    ...(object.quantity === undefined
      ? {}
      : { quantity: parseQuantity(object.quantity, `${path}.quantity`) }),
    ...(note === undefined ? {} : { note }),
  });
}

export function parseMilestone(
  value: unknown,
  path = "milestone",
): Milestone {
  const object = readRecord(value, path);
  assertKnownKeys(object, MILESTONE_KEYS, path);
  const status = readOneOf(
    object.status,
    MILESTONE_STATUSES,
    `${path}.status`,
  );
  const description = readOptionalString(
    object,
    "description",
    path,
    MAX_DESCRIPTION_CHARS,
  );
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  const targetAt =
    object.targetAt === undefined
      ? undefined
      : readNonNegativeInteger(object.targetAt, `${path}.targetAt`);
  const reachedAt =
    object.reachedAt === undefined
      ? undefined
      : readNonNegativeInteger(object.reachedAt, `${path}.reachedAt`);

  if (status === "reached") {
    if (evidence.length === 0) {
      throw invalid(
        `${path}.evidence`,
        "must contain at least one evidence ref when the milestone is reached",
      );
    }
    if (reachedAt === undefined) {
      throw invalid(
        `${path}.reachedAt`,
        "is required when the milestone is reached",
      );
    }
  } else if (reachedAt !== undefined) {
    throw invalid(
      `${path}.reachedAt`,
      "must be absent unless the milestone is reached",
    );
  }

  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    title: readBoundedString(
      object.title,
      `${path}.title`,
      MAX_TITLE_CHARS,
    ),
    ...(description === undefined ? {} : { description }),
    status,
    evidence,
    ...(targetAt === undefined ? {} : { targetAt }),
    ...(reachedAt === undefined ? {} : { reachedAt }),
  });
}

export function parseProjectNodeRef(
  value: unknown,
  path = "nodeRef",
): ProjectNodeRef {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_NODE_REF_KEYS, path);
  return deepFreeze({
    kind: readOneOf(object.kind, PROJECT_NODE_KINDS, `${path}.kind`),
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
  });
}

function nodeRefKey(ref: ProjectNodeRef): string {
  return `${ref.kind}:${ref.id}`;
}

export function parseProjectDependency(
  value: unknown,
  path = "dependency",
): ProjectDependency {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_DEPENDENCY_KEYS, path);
  const from = parseProjectNodeRef(object.from, `${path}.from`);
  const to = parseProjectNodeRef(object.to, `${path}.to`);
  if (nodeRefKey(from) === nodeRefKey(to)) {
    throw invalid(`${path}.to`, "must not reference the same node as from");
  }
  const kind = readOneOf(
    object.kind,
    PROJECT_DEPENDENCY_KINDS,
    `${path}.kind`,
  );
  const resource =
    object.resource === undefined
      ? undefined
      : parseResourceRef(object.resource, `${path}.resource`);
  const requiredEvidence =
    object.requiredEvidence === undefined
      ? undefined
      : parseEvidenceRef(
          object.requiredEvidence,
          `${path}.requiredEvidence`,
        );
  const requiredState =
    object.requiredState === undefined
      ? undefined
      : parseResourceRef(object.requiredState, `${path}.requiredState`);

  const forbidden = [
    ["resource", resource],
    ["requiredEvidence", requiredEvidence],
    ["requiredState", requiredState],
  ] as const;
  if (kind === "requires-resource") {
    if (resource === undefined) {
      throw invalid(
        `${path}.resource`,
        "is required when the dependency requires a resource",
      );
    }
  } else if (kind === "requires-evidence") {
    if (requiredEvidence === undefined) {
      throw invalid(
        `${path}.requiredEvidence`,
        "is required when the dependency requires evidence",
      );
    }
  } else if (kind === "requires-state") {
    if (requiredState === undefined) {
      throw invalid(
        `${path}.requiredState`,
        "is required when the dependency requires a state",
      );
    }
  }
  for (const [key, parsed] of forbidden) {
    const wanted =
      (kind === "requires-resource" && key === "resource") ||
      (kind === "requires-evidence" && key === "requiredEvidence") ||
      (kind === "requires-state" && key === "requiredState");
    if (!wanted && parsed !== undefined) {
      throw invalid(
        `${path}.${key}`,
        `must be absent for a ${kind} dependency`,
      );
    }
  }

  const description = readOptionalString(
    object,
    "description",
    path,
    MAX_DESCRIPTION_CHARS,
  );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    from,
    to,
    kind,
    ...(description === undefined ? {} : { description }),
    ...(object.evidence === undefined
      ? {}
      : { evidence: parseEvidenceArray(object.evidence, `${path}.evidence`) }),
    ...(resource === undefined ? {} : { resource }),
    ...(requiredEvidence === undefined ? {} : { requiredEvidence }),
    ...(requiredState === undefined ? {} : { requiredState }),
  });
}

export function parseProjectConstraint(
  value: unknown,
  path = "constraint",
): ProjectConstraint {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_CONSTRAINT_KEYS, path);
  const status = readOneOf(
    object.status,
    PROJECT_CONSTRAINT_STATUSES,
    `${path}.status`,
  );
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  if (status !== "unknown" && evidence.length === 0) {
    throw invalid(
      `${path}.evidence`,
      `must contain evidence when the constraint is ${status}`,
    );
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf(
      object.kind,
      PROJECT_CONSTRAINT_KINDS,
      `${path}.kind`,
    ),
    status,
    description: readBoundedString(
      object.description,
      `${path}.description`,
      MAX_DESCRIPTION_CHARS,
    ),
    evidence,
  });
}

export function parseProjectBlocker(
  value: unknown,
  path = "blocker",
): ProjectBlocker {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_BLOCKER_KEYS, path);
  const status = readOneOf(
    object.status,
    PROJECT_BLOCKER_STATUSES,
    `${path}.status`,
  );
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  const openedAt = readNonNegativeInteger(
    object.openedAt,
    `${path}.openedAt`,
  );
  const resolvedAt =
    object.resolvedAt === undefined
      ? undefined
      : readNonNegativeInteger(object.resolvedAt, `${path}.resolvedAt`);

  if (status === "open") {
    if (resolvedAt !== undefined) {
      throw invalid(
        `${path}.resolvedAt`,
        "must be absent while the blocker is open",
      );
    }
  } else {
    if (evidence.length === 0) {
      throw invalid(
        `${path}.evidence`,
        `must contain evidence when the blocker is ${status}`,
      );
    }
    if (resolvedAt === undefined) {
      throw invalid(
        `${path}.resolvedAt`,
        `is required when the blocker is ${status}`,
      );
    }
    if (resolvedAt < openedAt) {
      throw invalid(
        `${path}.resolvedAt`,
        "must not precede openedAt",
      );
    }
  }

  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf(object.kind, PROJECT_BLOCKER_KINDS, `${path}.kind`),
    status,
    description: readBoundedString(
      object.description,
      `${path}.description`,
      MAX_DESCRIPTION_CHARS,
    ),
    evidence,
    openedAt,
    ...(resolvedAt === undefined ? {} : { resolvedAt }),
  });
}

export function parseProgressMetric(
  value: unknown,
  path = "metric",
): ProgressMetric {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROGRESS_METRIC_KEYS, path);
  const status = readOneOf(
    object.status,
    PROGRESS_METRIC_STATUSES,
    `${path}.status`,
  );
  const asOf = readNonNegativeInteger(object.asOf, `${path}.asOf`);
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );

  if (status === "unknown") {
    for (const key of ["value", "total", "unit"] as const) {
      if (object[key] !== undefined) {
        throw invalid(
          `${path}.${key}`,
          "must be absent when progress is unknown",
        );
      }
    }
    return deepFreeze({ status, asOf, evidence });
  }

  const valueNumber = readNonNegativeNumber(
    object.value,
    `${path}.value`,
  );
  const total = readNonNegativeNumber(object.total, `${path}.total`);
  if (valueNumber > total) {
    throw invalid(`${path}.value`, "must not exceed total");
  }
  if (valueNumber > 0 && evidence.length === 0) {
    throw invalid(
      `${path}.evidence`,
      "must contain evidence for non-zero progress",
    );
  }
  const unit = readOptionalString(object, "unit", path, MAX_UNIT_CHARS);
  return deepFreeze({
    status,
    value: valueNumber,
    total,
    ...(unit === undefined ? {} : { unit }),
    asOf,
    evidence,
  });
}

export function parseProjectProgress(
  value: unknown,
  path = "progress",
): ProjectProgress {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_PROGRESS_KEYS, path);
  return deepFreeze({
    activity: parseProgressMetric(object.activity, `${path}.activity`),
    coverage: parseProgressMetric(object.coverage, `${path}.coverage`),
    outcome: parseProgressMetric(object.outcome, `${path}.outcome`),
  });
}

function collectUniqueIds(
  items: readonly { readonly id: string }[],
  path: string,
  label: string,
): Map<string, { readonly id: string }> {
  const byId = new Map<string, { readonly id: string }>();
  items.forEach((item, index) => {
    if (byId.has(item.id)) {
      throw invalid(
        `${path}[${index}].id`,
        `must not repeat another ${label} id`,
      );
    }
    byId.set(item.id, item);
  });
  return byId;
}

interface CycleGraph {
  readonly nodes: ReadonlySet<string>;
  readonly edges: ReadonlyMap<string, readonly string[]>;
}

function buildMilestoneGraph(
  milestones: readonly Milestone[],
  dependencies: readonly ProjectDependency[],
): CycleGraph {
  const nodes = new Set(milestones.map((milestone) => milestone.id));
  const edges = new Map<string, string[]>();
  for (const dependency of dependencies) {
    if (
      dependency.from.kind !== "milestone" ||
      dependency.to.kind !== "milestone"
    ) {
      continue;
    }
    const list = edges.get(dependency.from.id) ?? [];
    list.push(dependency.to.id);
    edges.set(dependency.from.id, list);
  }
  return { nodes, edges };
}

function assertAcyclic(graph: CycleGraph): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(node: string): void {
    if (visited.has(node)) {
      return;
    }
    if (visiting.has(node)) {
      throw invalid(
        "project.dependencies",
        "must not contain a milestone dependency cycle",
      );
    }
    visiting.add(node);
    // Dependency refs are validated against the milestone set before this
    // point, so every edge target is a known graph node.
    for (const next of graph.edges.get(node) ?? []) {
      visit(next);
    }
    visiting.delete(node);
    visited.add(node);
  }

  for (const node of graph.nodes) {
    visit(node);
  }
}

function parseProjectStatus(
  value: unknown,
  path: string,
): ProjectStatus {
  return readOneOf(value, PROJECT_STATUSES, path);
}

export function parseCognitiveProject(
  value: unknown,
  path = "project",
): CognitiveProject {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_PROJECT_KEYS, path);

  const status = parseProjectStatus(object.status, `${path}.status`);
  const milestones = readBoundedArray(
    object.milestones,
    `${path}.milestones`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseMilestone(entry, `${path}.milestones[${index}]`),
  );
  const dependencies = readBoundedArray(
    object.dependencies,
    `${path}.dependencies`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProjectDependency(entry, `${path}.dependencies[${index}]`),
  );
  const resourceRequirements = readBoundedArray(
    object.resourceRequirements,
    `${path}.resourceRequirements`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseResourceRequirement(
      entry,
      `${path}.resourceRequirements[${index}]`,
    ),
  );
  const constraints = readBoundedArray(
    object.constraints,
    `${path}.constraints`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProjectConstraint(entry, `${path}.constraints[${index}]`),
  );
  const blockers = readBoundedArray(
    object.blockers,
    `${path}.blockers`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProjectBlocker(entry, `${path}.blockers[${index}]`),
  );
  const progress = parseProjectProgress(
    object.progress,
    `${path}.progress`,
  );
  const evidence = parseEvidenceArray(object.evidence, `${path}.evidence`);
  const createdAt = readNonNegativeInteger(
    object.createdAt,
    `${path}.createdAt`,
  );
  const updatedAt = readNonNegativeInteger(
    object.updatedAt,
    `${path}.updatedAt`,
  );
  if (updatedAt < createdAt) {
    throw invalid(`${path}.updatedAt`, "must not precede createdAt");
  }

  const milestoneById = collectUniqueIds(
    milestones,
    `${path}.milestones`,
    "milestone",
  );
  collectUniqueIds(
    dependencies,
    `${path}.dependencies`,
    "dependency",
  );
  collectUniqueIds(
    resourceRequirements,
    `${path}.resourceRequirements`,
    "resource requirement",
  );
  collectUniqueIds(constraints, `${path}.constraints`, "constraint");
  collectUniqueIds(blockers, `${path}.blockers`, "blocker");

  for (const [index, dependency] of dependencies.entries()) {
    for (const side of ["from", "to"] as const) {
      const ref = dependency[side];
      if (
        ref.kind === "milestone" &&
        !milestoneById.has(ref.id)
      ) {
        throw invalid(
          `${path}.dependencies[${index}].${side}.id`,
          `references unknown milestone ${ref.id}`,
        );
      }
    }
  }
  assertAcyclic(buildMilestoneGraph(milestones, dependencies));

  const openBlockers = blockers.filter(
    (blocker) => blocker.status === "open",
  );
  // A project may remain `blocked` after its last blocker closes until the
  // Agent explicitly resumes it. Entering `blocked` still requires an open
  // blocker; closing one never auto-activates the project.
  if (status === "completed") {
    if (openBlockers.length > 0) {
      throw invalid(
        `${path}.status`,
        "must not contain open blockers when completed",
      );
    }
    if (evidence.length === 0) {
      throw invalid(
        `${path}.evidence`,
        "must contain completion evidence",
      );
    }
    const unfinished = milestones.find(
      (milestone) =>
        milestone.status === "pending" || milestone.status === "blocked",
    );
    if (unfinished !== undefined) {
      throw invalid(
        `${path}.milestones`,
        `must not contain pending or blocked milestones when completed (${unfinished.id})`,
      );
    }
  }

  const goalRef =
    object.goalRef === undefined
      ? undefined
      : parseResourceRef(object.goalRef, `${path}.goalRef`);
  const currentPlanRef =
    object.currentPlanRef === undefined
      ? undefined
      : parseExactRevisionRef(
          object.currentPlanRef,
          "plan",
          `${path}.currentPlanRef`,
        );
  const currentBlueprintRef =
    object.currentBlueprintRef === undefined
      ? undefined
      : parseExactRevisionRef(
          object.currentBlueprintRef,
          "blueprint",
          `${path}.currentBlueprintRef`,
        );

  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    title: readBoundedString(
      object.title,
      `${path}.title`,
      MAX_TITLE_CHARS,
    ),
    ...(goalRef === undefined ? {} : { goalRef }),
    status,
    scope: parseProjectScope(object.scope, `${path}.scope`),
    milestones,
    dependencies,
    resourceRequirements,
    constraints,
    blockers,
    progress,
    evidence,
    ...(currentPlanRef === undefined ? {} : { currentPlanRef }),
    ...(currentBlueprintRef === undefined ? {} : { currentBlueprintRef }),
    createdAt,
    updatedAt,
  });
}

/**
 * Parses a project creation request into the initial draft project. Creation
 * never accepts `status`, `createdAt` or `updatedAt`; those are owned by the
 * lifecycle.
 */
export function parseProjectDraft(
  value: unknown,
  path = "project",
): CognitiveProject {
  const object = readRecord(value, path);
  assertKnownKeys(object, CREATE_PROJECT_KEYS, path);
  const at = readNonNegativeInteger(object.at, `${path}.at`);
  return parseCognitiveProject(
    {
      id: object.id,
      title: object.title,
      ...(object.goalRef === undefined ? {} : { goalRef: object.goalRef }),
      status: "draft" as const,
      scope: object.scope,
      milestones: object.milestones ?? [],
      dependencies: object.dependencies ?? [],
      resourceRequirements: object.resourceRequirements ?? [],
      constraints: object.constraints ?? [],
      blockers: object.blockers ?? [],
      progress:
        object.progress ??
        {
          activity: unknownMetric(at),
          coverage: unknownMetric(at),
          outcome: unknownMetric(at),
        },
      evidence: object.evidence ?? [],
      ...(object.currentPlanRef === undefined
        ? {}
        : { currentPlanRef: object.currentPlanRef }),
      ...(object.currentBlueprintRef === undefined
        ? {}
        : { currentBlueprintRef: object.currentBlueprintRef }),
      createdAt: at,
      updatedAt: at,
    },
    path,
  );
}

function unknownMetric(at: number): ProgressMetric {
  return { status: "unknown", asOf: at, evidence: [] };
}

const CREATE_PROJECT_KEYS = [
  "id",
  "title",
  "goalRef",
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
  "at",
] as const satisfies readonly (keyof CreateProjectInput)[];

export function parseProjectMutationOptions(
  value: unknown,
  path = "options",
): ProjectMutationOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_MUTATION_KEYS, path);
  return Object.freeze({
    at: readNonNegativeInteger(object.at, `${path}.at`),
  });
}

export function parseProjectTransitionOptions(
  value: unknown,
  path = "options",
): ProjectTransitionOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_TRANSITION_KEYS, path);
  return deepFreeze({
    at: readNonNegativeInteger(object.at, `${path}.at`),
    ...(object.evidence === undefined
      ? {}
      : { evidence: parseEvidenceArray(object.evidence, `${path}.evidence`) }),
  });
}

export function parseMilestoneStatusOptions(
  value: unknown,
  path = "options",
): MilestoneStatusOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, MILESTONE_STATUS_KEYS, path);
  return deepFreeze({
    at: readNonNegativeInteger(object.at, `${path}.at`),
    ...(object.evidence === undefined
      ? {}
      : { evidence: parseEvidenceArray(object.evidence, `${path}.evidence`) }),
  });
}

export function parseMilestoneStatus(
  value: unknown,
  path = "status",
): MilestoneStatus {
  return readOneOf(value, MILESTONE_STATUSES, path);
}

export function parseBlockerCloseOptions(
  value: unknown,
  path = "options",
): BlockerCloseOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, BLOCKER_CLOSE_KEYS, path);
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  if (evidence.length === 0) {
    throw invalid(
      `${path}.evidence`,
      "must contain evidence when closing a blocker",
    );
  }
  return deepFreeze({
    at: readNonNegativeInteger(object.at, `${path}.at`),
    status: readOneOf(
      object.status,
      ["resolved", "waived"] as const,
      `${path}.status`,
    ),
    evidence,
  });
}


/**
 * Construction plan builder and revision lifecycle.
 *
 * The caller supplies the work decomposition (phases, tasks, targets,
 * capabilities) and trusted resource facts. This module validates the
 * decomposition, aggregates material/capability requirements, computes a
 * bounded resource estimate, and reports blockers. It never starts work,
 * resolves a skill, acquires a resource or substitutes one.
 *
 * Required and optional demand stay separate: only a required shortage blocks
 * a candidate task. Unknown availability is not a shortage and never marks a
 * task ready or complete.
 */

import { invalid } from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  parseConstructionPlan,
  parseConstructionPlanRevision,
  parseConstructionPlanRevisionInput,
  parseCreateConstructionPlanInput,
  parseReviseConstructionPlanOptions,
} from "@ludensagent/cognitive-resources/cognition/construction/validation";
import {
  appendRevisionAsset,
  currentRevisionAsset,
  readRevisionAsset,
} from "@ludensagent/cognitive-resources/cognition/revision-chain";
import { resourceKey } from "@ludensagent/cognitive-resources/cognition/record-validation";
import type {
  CapabilityRequirement,
  ConstructionBlocker,
  ConstructionPlan,
  ConstructionPlanRevision,
  ConstructionPlanRevisionInput,
  ConstructionTask,
  ConstructionTaskInput,
  ConstructionTruncation,
  CreateConstructionPlanInput,
  DroppedPrerequisite,
  MaterialRequirement,
  ResourceEstimate,
  ResourceEstimateEntry,
  ResourceFact,
  ReviseConstructionPlanOptions,
} from "@ludensagent/cognitive-resources/cognition/construction/types";
import type {
  ResourceDiagnostics,
  ResourceIssue,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";

const CORE_ID = "core";
const MAX_DERIVED_ENTRIES = 256;

interface MaterialGroup {
  readonly resource: ResourceRef;
  readonly criticality: "required" | "optional";
  readonly unit?: string;
  readonly total: number;
  readonly unknownQuantity: boolean;
  readonly taskIds: readonly string[];
}

interface FilteredTasks {
  readonly tasks: readonly ConstructionTaskInput[];
  readonly droppedPrerequisites: readonly DroppedPrerequisite[];
  readonly affectedTaskIds: readonly string[];
}

function issue(
  code: string,
  message: string,
  retryable = false,
): ResourceIssue {
  return { providerId: CORE_ID, code, retryable, message };
}

function diagnostics(
  truncated: boolean,
  incomplete: boolean,
  issues: readonly ResourceIssue[],
): ResourceDiagnostics {
  return {
    completeness: truncated || incomplete ? "partial" : "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated,
    issues: [...issues],
  };
}

/**
 * Stable topological candidate ordering. Dependencies decide precedence;
 * `candidateRank` then declaration order break ties. The result is analysis
 * order only and never becomes an execution queue.
 */
function orderCandidateTasks(
  tasks: readonly ConstructionTaskInput[],
): readonly ConstructionTaskInput[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const index = new Map(tasks.map((task, position) => [task.id, position]));
  const indegree = new Map(tasks.map((task) => [task.id, 0]));
  const successors = new Map<string, string[]>(
    tasks.map((task) => [task.id, []]),
  );
  for (const task of tasks) {
    for (const prerequisite of task.prerequisites ?? []) {
      const from = prerequisite.from;
      const to = prerequisite.to;
      if (
        from.kind !== "task" ||
        to.kind !== "task" ||
        from.id === to.id ||
        !byId.has(from.id) ||
        !byId.has(to.id)
      ) {
        continue;
      }
      indegree.set(to.id, indegree.get(to.id)! + 1);
      successors.get(from.id)!.push(to.id);
    }
  }
  const ready = tasks.filter((task) => indegree.get(task.id) === 0);
  const order: ConstructionTaskInput[] = [];
  while (ready.length > 0) {
    ready.sort((left, right) => {
      const rank =
        (left.candidateRank ?? 0) - (right.candidateRank ?? 0);
      return rank !== 0 ? rank : index.get(left.id)! - index.get(right.id)!;
    });
    const next = ready.shift()!;
    order.push(next);
    for (const successor of successors.get(next.id)!) {
      const remaining = indegree.get(successor)! - 1;
      indegree.set(successor, remaining);
      if (remaining === 0) {
        ready.push(byId.get(successor)!);
      }
    }
  }
  if (order.length !== tasks.length) {
    // assertTaskGraph rejects cycles first; this guards internal misuse.
    throw invalid("revision.tasks", "must not contain a task dependency cycle");
  }
  return order;
}

function filterDroppedPrerequisites(
  tasks: readonly ConstructionTaskInput[],
  retainedIds: ReadonlySet<string>,
): FilteredTasks {
  const droppedPrerequisites: DroppedPrerequisite[] = [];
  const affectedTaskIds = new Set<string>();
  const filtered = tasks.map((task) => ({
    ...task,
    prerequisites: task.prerequisites!.filter((prerequisite) => {
      let counterpartTaskId: string | undefined;
      for (const side of ["from", "to"] as const) {
        const ref = prerequisite[side];
        if (ref.kind === "task" && !retainedIds.has(ref.id)) {
          counterpartTaskId ??= ref.id;
        }
      }
      if (counterpartTaskId !== undefined) {
        droppedPrerequisites.push({
          taskId: task.id,
          prerequisiteId: prerequisite.id,
          counterpartTaskId,
        });
        affectedTaskIds.add(task.id);
        return false;
      }
      return true;
    }),
  }));
  return {
    tasks: filtered,
    droppedPrerequisites,
    affectedTaskIds: [...affectedTaskIds],
  };
}

function aggregateMaterials(
  tasks: readonly ConstructionTaskInput[],
): {
  readonly requirements: readonly MaterialRequirement[];
  readonly groups: readonly MaterialGroup[];
} {
  const groups = new Map<string, {
    resource: ResourceRef;
    criticality: "required" | "optional";
    unit?: string;
    total: number;
    unknownQuantity: boolean;
    taskIds: string[];
  }>();
  const unknownScopes = new Set<string>();
  for (const task of tasks) {
    for (const input of task.inputs!) {
      const unit = input.quantity?.unit;
      if (input.quantity === undefined) {
        unknownScopes.add(
          `${resourceKey(input.resource)}|${input.criticality}`,
        );
      }
      const key = `${resourceKey(input.resource)}|${unit ?? ""}|${input.criticality}`;
      const existing = groups.get(key);
      if (existing === undefined) {
        groups.set(key, {
          resource: input.resource,
          criticality: input.criticality,
          ...(unit === undefined ? {} : { unit }),
          total: input.quantity?.value ?? 0,
          unknownQuantity: input.quantity === undefined,
          taskIds: [task.id],
        });
        continue;
      }
      const nextTotal = existing.total + (input.quantity?.value ?? 0);
      if (!Number.isFinite(nextTotal)) {
        throw invalid(
          "revision.tasks",
          "material quantity sum exceeds the finite range",
        );
      }
      existing.total = nextTotal;
      existing.unknownQuantity =
        existing.unknownQuantity || input.quantity === undefined;
      if (!existing.taskIds.includes(task.id)) {
        existing.taskIds.push(task.id);
      }
    }
  }

  const merged = new Map<string, {
    resource: ResourceRef;
    criticality: "required" | "optional";
    unit?: string;
    total: number;
    unknownQuantity: boolean;
    taskIds: string[];
    mixedUnits?: boolean;
  }>();
  for (const group of groups.values()) {
    const scopeKey = `${resourceKey(group.resource)}|${group.criticality}`;
    if (!unknownScopes.has(scopeKey)) {
      merged.set(`${scopeKey}|${group.unit ?? ""}`, group);
      continue;
    }
    const existing = merged.get(scopeKey);
    if (existing === undefined) {
      merged.set(scopeKey, { ...group, unknownQuantity: true });
      continue;
    }
    for (const taskId of group.taskIds) {
      if (!existing.taskIds.includes(taskId)) {
        existing.taskIds.push(taskId);
      }
    }
    if (existing.mixedUnits === true) {
      continue;
    }
    const nextTotal = existing.total + group.total;
    if (!Number.isFinite(nextTotal)) {
      throw invalid(
        "revision.tasks",
        "material quantity sum exceeds the finite range",
      );
    }
    existing.total = nextTotal;
    existing.unknownQuantity = true;
    if (group.unit !== undefined) {
      if (existing.unit === undefined) {
        existing.unit = group.unit;
      } else if (existing.unit !== group.unit) {
        // Mixing known units cannot produce a meaningful lower bound.
        existing.unit = undefined;
        existing.total = 0;
        existing.mixedUnits = true;
      }
    }
  }

  const groupList = [...merged.values()];
  const requirements: MaterialRequirement[] = groupList.map(
    (group, index) => ({
      id: `material-${index}`,
      resource: group.resource,
      kind: "material" as const,
      criticality: group.criticality,
      ...(group.unknownQuantity
        ? {}
        : {
            quantity: {
              value: group.total,
              unit: group.unit!,
            },
          }),
      note: group.unknownQuantity && group.total > 0
        ? `${group.taskIds.length} task(s); known minimum ${group.total}${
            group.unit === undefined ? "" : ` ${group.unit}`
          }`
        : `${group.taskIds.length} task(s)`,
    }),
  );
  return {
    requirements,
    groups: groupList.map((group) => ({
      resource: group.resource,
      criticality: group.criticality,
      ...(group.unit === undefined ? {} : { unit: group.unit }),
      total: group.total,
      unknownQuantity: group.unknownQuantity,
      taskIds: [...group.taskIds],
    })),
  };
}

function aggregateCapabilities(
  tasks: readonly ConstructionTaskInput[],
): readonly CapabilityRequirement[] {
  const byCapability = new Map<string, {
    required: boolean;
    note?: string;
  }>();
  for (const task of tasks) {
    for (const requirement of task.capabilityRequirements!) {
      const existing = byCapability.get(requirement.capability);
      if (existing === undefined) {
        byCapability.set(requirement.capability, {
          required: requirement.criticality === "required",
          ...(requirement.note === undefined
            ? {}
            : { note: requirement.note }),
        });
        continue;
      }
      existing.required =
        existing.required || requirement.criticality === "required";
    }
  }
  return [...byCapability.entries()].map(([capability, value], index) => ({
    id: `capability-${index}`,
    capability,
    criticality: value.required ? "required" as const : "optional" as const,
    ...(value.note === undefined ? {} : { note: value.note }),
  }));
}

function buildEstimate(
  groups: readonly MaterialGroup[],
  facts: readonly ResourceFact[],
): {
  readonly estimate: ResourceEstimate;
  readonly issues: readonly ResourceIssue[];
} {
  const factsByResource = new Map(
    facts.map((fact) => [resourceKey(fact.resource), fact]),
  );
  const issues: ResourceIssue[] = [];
  const entries: ResourceEstimateEntry[] = groups.map((group, index) => {
    const fact = factsByResource.get(resourceKey(group.resource));
    const required = group.unknownQuantity ? undefined : group.total;
    if (fact === undefined || fact.status === "unknown") {
      issues.push(
        issue(
          "resource_unknown",
          `resource ${group.resource.resourceId} availability is unknown`,
          true,
        ),
      );
      return {
        id: `estimate-${index}`,
        resource: group.resource,
        criticality: group.criticality,
        ...(group.unit === undefined ? {} : { unit: group.unit }),
        ...(required === undefined ? {} : { required }),
        unknown: true,
        reason: "availability unknown",
        evidence: fact?.evidence ?? [],
      };
    }
    const available = fact.available!;
    const committed = fact.committed!;
    if (required === undefined) {
      issues.push(
        issue(
          "required_unknown",
          `resource ${group.resource.resourceId} required quantity is unknown`,
        ),
      );
      return {
        id: `estimate-${index}`,
        resource: group.resource,
        criticality: group.criticality,
        unknown: true,
        reason: "required quantity unknown",
        evidence: fact.evidence ?? [],
      };
    }
    if (available.unit !== group.unit || committed.unit !== group.unit) {
      issues.push(
        issue(
          "unit_conflict",
          `resource ${group.resource.resourceId} has conflicting units`,
        ),
      );
      return {
        id: `estimate-${index}`,
        resource: group.resource,
        criticality: group.criticality,
        unit: group.unit!,
        required,
        unknown: true,
        reason: "unit conflict",
        evidence: fact.evidence ?? [],
      };
    }
    const effectiveAvailable = Math.max(available.value - committed.value, 0);
    const shortage = Math.max(required - effectiveAvailable, 0);
    return {
      id: `estimate-${index}`,
      resource: group.resource,
      criticality: group.criticality,
      unit: group.unit,
      required,
      available: available.value,
      committed: committed.value,
      effectiveAvailable,
      shortage,
      unknown: false,
      evidence: fact.evidence ?? [],
    };
  });

  return {
    estimate: {
      entries,
      complete: entries.every((entry) => !entry.unknown),
      unknownEntryIds: entries
        .filter((entry) => entry.unknown)
        .map((entry) => entry.id),
    },
    issues,
  };
}

function buildBlockers(
  tasks: readonly ConstructionTaskInput[],
  groups: readonly MaterialGroup[],
  estimate: ResourceEstimate,
  truncatedPrerequisiteTaskIds: readonly string[],
): readonly ConstructionBlocker[] {
  let counter = 0;
  const blockers: ConstructionBlocker[] = [];
  const blockedTasks = new Set<string>();
  const add = (
    taskId: string,
    kind: ConstructionBlocker["kind"],
    description: string,
    resource?: ConstructionBlocker["resource"],
    evidence: ConstructionBlocker["evidence"] = [],
  ): void => {
    blockers.push({
      id: `blocker-${counter++}`,
      taskId,
      kind,
      description,
      ...(resource === undefined ? {} : { resource }),
      evidence,
    });
    blockedTasks.add(taskId);
  };

  for (const [index, entry] of estimate.entries.entries()) {
    // Only a required shortage blocks candidate work. Optional demand and
    // unknown availability are reported but never become blockers.
    if (
      entry.unknown ||
      entry.criticality !== "required" ||
      entry.shortage! <= 0
    ) {
      continue;
    }
    const group = groups[index]!;
    for (const taskId of group.taskIds) {
      add(
        taskId,
        "resource",
        `resource ${entry.resource.resourceId} is short by ${entry.shortage} ${entry.unit}`,
        entry.resource,
        entry.evidence,
      );
    }
  }

  for (const taskId of truncatedPrerequisiteTaskIds) {
    add(
      taskId,
      "dependency",
      "a prerequisite was removed by the task budget",
    );
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (blockedTasks.has(task.id)) {
        continue;
      }
      for (const prerequisite of task.prerequisites!) {
        if (
          prerequisite.from.kind === "task" &&
          prerequisite.to.kind === "task" &&
          blockedTasks.has(prerequisite.from.id)
        ) {
          add(
            task.id,
            "dependency",
            `depends on blocked task ${prerequisite.from.id}`,
            undefined,
            task.evidence ?? [],
          );
          changed = true;
          break;
        }
      }
    }
  }

  return blockers;
}

function buildRevision(
  input: ConstructionPlanRevisionInput,
): ConstructionPlanRevision {
  const maxTasks: number = input.maxTasks!;
  // Budget truncation stays declaration-stable; candidate order is a separate
  // analysis field and never changes which work items survive the budget.
  const truncated = input.tasks.length > maxTasks;
  const retained = truncated ? input.tasks.slice(0, maxTasks) : input.tasks;
  const candidateOrder = orderCandidateTasks(retained).map(
    (task) => task.id,
  );
  const retainedIds = new Set(retained.map((task) => task.id));
  const filtered = filterDroppedPrerequisites(retained, retainedIds);
  if (filtered.droppedPrerequisites.length > MAX_DERIVED_ENTRIES) {
    throw invalid(
      "revision.tasks",
      `decomposition exceeds the ${MAX_DERIVED_ENTRIES} dropped-prerequisite limit; split the plan`,
    );
  }
  const tasks = filtered.tasks;
  const materials = aggregateMaterials(tasks);
  const capabilityRequirements = aggregateCapabilities(tasks);
  if (
    materials.requirements.length > MAX_DERIVED_ENTRIES ||
    capabilityRequirements.length > MAX_DERIVED_ENTRIES
  ) {
    throw invalid(
      "revision.tasks",
      `decomposition exceeds the ${MAX_DERIVED_ENTRIES}-entry derived aggregate limit; split the plan`,
    );
  }
  const estimate = buildEstimate(materials.groups, input.resourceFacts);
  const blockers = buildBlockers(
    tasks,
    materials.groups,
    estimate.estimate,
    filtered.affectedTaskIds,
  );
  if (blockers.length > MAX_DERIVED_ENTRIES) {
    throw invalid(
      "revision.tasks",
      `decomposition exceeds the ${MAX_DERIVED_ENTRIES}-blocker limit; split the plan`,
    );
  }
  const issues: ResourceIssue[] = [...estimate.issues];
  if (truncated) {
    issues.push(
      issue("budget_exhausted", `task budget ${maxTasks} reached`),
    );
  }
  const incomplete =
    (input.unknowns?.length ?? 0) > 0 ||
    (input.unsupported?.length ?? 0) > 0 ||
    !estimate.estimate.complete;
  if (incomplete) {
    issues.push(
      issue(
        "information_incomplete",
        "planner reported unknowns/unsupported conditions or the resource estimate is incomplete",
        true,
      ),
    );
  }
  const tasksWithStatus: ConstructionTask[] = tasks.map((task) => {
    const taskBlockers = blockers.filter(
      (blocker) => blocker.taskId === task.id,
    );
    return {
      id: task.id,
      phaseId: task.phaseId,
      objective: task.objective,
      ...(task.target === undefined ? {} : { target: task.target }),
      prerequisites: task.prerequisites!,
      inputs: task.inputs!,
      constraints: task.constraints!,
      validation: task.validation!,
      capabilityRequirements: task.capabilityRequirements!,
      expectedEffects: task.expectedEffects ?? [],
      status: taskBlockers.length > 0 ? "blocked" : "planned",
      blockers: taskBlockers,
      ...(task.evidence === undefined ? {} : { evidence: task.evidence }),
    };
  });
  const truncation: ConstructionTruncation | undefined = truncated
    ? {
        maxTasks,
        droppedTaskIds: input.tasks
          .slice(maxTasks)
          .map((task) => task.id),
        droppedPrerequisites: filtered.droppedPrerequisites,
      }
    : undefined;

  return parseConstructionPlanRevision({
    id: input.id,
    revision: input.revision,
    blueprintRef: input.blueprintRef,
    phases: input.phases,
    tasks: tasksWithStatus,
    candidateOrder,
    materialRequirements: materials.requirements,
    capabilityRequirements,
    constraints: input.constraints!,
    validation: input.validation!,
    // The revision parser always materializes these arrays.
    assumptions: input.assumptions!,
    unknowns: input.unknowns!,
    unsupported: input.unsupported!,
    resourceEstimate: estimate.estimate,
    blockers,
    evidence: input.evidence!,
    diagnostics: diagnostics(truncated, incomplete, issues),
    ...(input.replan === undefined ? {} : { replan: input.replan }),
    ...(truncation === undefined ? {} : { truncation }),
    createdAt: input.createdAt,
  });
}

export function createConstructionPlan(
  input: CreateConstructionPlanInput,
): ConstructionPlan {
  const parsed = parseCreateConstructionPlanInput(input);
  const revision = buildRevision(parsed.revision);
  return parseConstructionPlan({
    id: parsed.id,
    projectId: parsed.projectId,
    revisions: [revision],
    currentRevisionId: revision.id,
  });
}

export function reviseConstructionPlan(
  plan: ConstructionPlan,
  revision: ConstructionPlanRevisionInput,
  options: ReviseConstructionPlanOptions,
): ConstructionPlan {
  const current = parseConstructionPlan(plan);
  const parsedRevision = parseConstructionPlanRevisionInput(revision);
  const built = buildRevision(parsedRevision);
  const parsedOptions = parseReviseConstructionPlanOptions(options);
  return appendRevisionAsset(
    current,
    built,
    parsedOptions.expectedCurrentRevisionId,
    parseConstructionPlan,
  );
}

export function readConstructionPlanRevision(
  plan: ConstructionPlan,
  revisionId: string,
): ConstructionPlanRevision {
  return readRevisionAsset(
    parseConstructionPlan(plan),
    revisionId,
    "construction plan revision",
  );
}

export function currentConstructionPlanRevision(
  plan: ConstructionPlan,
): ConstructionPlanRevision {
  return currentRevisionAsset(parseConstructionPlan(plan));
}

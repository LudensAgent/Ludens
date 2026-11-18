/**
 * Runtime validation for construction plans.
 *
 * Task dependencies must be acyclic and name existing tasks. Material and
 * capability requirements are unique, and a stored resource estimate must be
 * internally consistent: unknown is never a shortage, and known entries carry
 * derived effective availability/shortage values.
 */

import {
  parseResourceDiagnostics,
  parseResourceRef,
} from "@ludens/cognitive-resources/contracts";
import { DEFAULT_COGNITIVE_BUDGET } from "@ludens/cognitive-resources/cognition/contracts/types";
import { parseValidationCondition } from "@ludens/cognitive-resources/cognition/contracts/validation";
import { parseBlueprint } from "@ludens/cognitive-resources/cognition/blueprint/validation";
import type { Blueprint } from "@ludens/cognitive-resources/cognition/blueprint/types";
import {
  parseProjectConstraint,
  parseProjectDependency,
  parseQuantity,
  parseResourceRequirement,
} from "@ludens/cognitive-resources/cognition/projects/validation";
import { assertLinearRevisionChain } from "@ludens/cognitive-resources/cognition/revision-chain";
import {
  collectIds,
  parseEvidenceArray,
  parseExactRevisionRef,
  parseOptionalEvidence,
  resourceKey,
} from "@ludens/cognitive-resources/cognition/record-validation";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readBoundedArray,
  readBoundedString,
  readBoolean,
  readNonNegativeInteger,
  readNonNegativeNumber,
  readOneOf,
  readOptionalString,
  readRecord,
  readStringArray,
} from "@ludens/cognitive-resources/cognition/validation-support";
import {
  CAPABILITY_CRITICALITIES,
  CAPABILITY_REQUIREMENT_KEYS,
  CONSTRUCTION_BLOCKER_KEYS,
  CONSTRUCTION_BLOCKER_KINDS,
  CONSTRUCTION_PHASE_KEYS,
  CONSTRUCTION_PLAN_KEYS,
  CONSTRUCTION_PLAN_REVISION_INPUT_KEYS,
  CONSTRUCTION_PLAN_REVISION_KEYS,
  CONSTRUCTION_TRUNCATION_KEYS,
  DROPPED_PREREQUISITE_KEYS,
  CONSTRUCTION_TASK_INPUT_KEYS,
  CONSTRUCTION_TASK_KEYS,
  CONSTRUCTION_TASK_STATUSES,
  CREATE_CONSTRUCTION_PLAN_INPUT_KEYS,
  RESOURCE_ESTIMATE_ENTRY_KEYS,
  RESOURCE_ESTIMATE_KEYS,
  RESOURCE_FACT_KEYS,
  RESOURCE_FACT_STATUSES,
  REVISE_CONSTRUCTION_PLAN_OPTIONS_KEYS,
  type CapabilityRequirement,
  type ConstructionBlocker,
  type ConstructionPhase,
  type ConstructionPlan,
  type ConstructionPlanRevision,
  type ConstructionTruncation,
  type DroppedPrerequisite,
  type ConstructionPlanRevisionInput,
  type ConstructionTask,
  type ConstructionTaskInput,
  type ConstructionTaskTarget,
  type CreateConstructionPlanInput,
  type ResourceEstimate,
  type ResourceEstimateEntry,
  type ResourceFact,
  type ReviseConstructionPlanOptions,
} from "@ludens/cognitive-resources/cognition/construction/types";
import type { EvidenceRef, ResourceRef } from "@ludens/cognitive-resources/contracts/types";
import type {
  ProjectConstraint,
  ProjectDependency,
  ResourceRequirement,
} from "@ludens/cognitive-resources/cognition/projects/types";
import type { ValidationCondition } from "@ludens/cognitive-resources/cognition/contracts/types";

const MAX_ID_CHARS = 200;
const MAX_TEXT_CHARS = 2_000;
const MAX_ARRAY_ENTRIES = 256;

function parseArray<T>(
  value: unknown,
  path: string,
  parser: (entry: unknown, path: string) => T,
): readonly T[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) => parser(entry, `${path}[${index}]`),
  );
}

export function parseCapabilityRequirement(
  value: unknown,
  path = "capabilityRequirement",
): CapabilityRequirement {
  const object = readRecord(value, path);
  assertKnownKeys(object, CAPABILITY_REQUIREMENT_KEYS, path);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    capability: readBoundedString(
      object.capability,
      `${path}.capability`,
      MAX_ID_CHARS,
    ),
    criticality: readOneOf(
      object.criticality,
      CAPABILITY_CRITICALITIES,
      `${path}.criticality`,
    ),
    ...(note === undefined ? {} : { note }),
  });
}

export function parseConstructionPhase(
  value: unknown,
  path = "phase",
): ConstructionPhase {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_PHASE_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    title: readBoundedString(
      object.title,
      `${path}.title`,
      MAX_TEXT_CHARS,
    ),
    order: readNonNegativeInteger(object.order, `${path}.order`),
  });
}

export function parseConstructionTaskTarget(
  value: unknown,
  path = "target",
): ConstructionTaskTarget {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["componentId"], path);
  return deepFreeze({
    componentId: readBoundedString(
      object.componentId,
      `${path}.componentId`,
      MAX_ID_CHARS,
    ),
  });
}

function parseTaskDependencies(
  value: unknown,
  path: string,
): readonly ProjectDependency[] {
  return parseArray(value, path, parseProjectDependency);
}

function parseMaterialRequirements(
  value: unknown,
  path: string,
): readonly ResourceRequirement[] {
  return parseArray(value, path, parseResourceRequirement);
}

function parseConstraints(
  value: unknown,
  path: string,
): readonly ProjectConstraint[] {
  return parseArray(value, path, parseProjectConstraint);
}

function parseValidationConditions(
  value: unknown,
  path: string,
): readonly ValidationCondition[] {
  return parseArray(value, path, parseValidationCondition);
}

function parseCapabilities(
  value: unknown,
  path: string,
): readonly CapabilityRequirement[] {
  return parseArray(value, path, parseCapabilityRequirement);
}

export function parseConstructionTaskInput(
  value: unknown,
  path = "task",
): ConstructionTaskInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_TASK_INPUT_KEYS, path);
  const id = readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS);
  const prerequisites = parseTaskDependencies(
    object.prerequisites ?? [],
    `${path}.prerequisites`,
  );
  collectIds(prerequisites, `${path}.prerequisites`, "prerequisite");
  prerequisites.forEach((prerequisite, index) => {
    if (
      prerequisite.to.kind !== "task" ||
      prerequisite.to.id !== id
    ) {
      throw invalid(
        `${path}.prerequisites[${index}].to`,
        "must reference the owning task",
      );
    }
  });
  const inputs = parseMaterialRequirements(
    object.inputs ?? [],
    `${path}.inputs`,
  );
  collectIds(inputs, `${path}.inputs`, "material requirement");
  inputs.forEach((input, index) => {
    if (input.kind !== "material") {
      throw invalid(
        `${path}.inputs[${index}].kind`,
        'must be "material" for construction inputs',
      );
    }
  });
  const constraints = parseConstraints(
    object.constraints ?? [],
    `${path}.constraints`,
  );
  collectIds(constraints, `${path}.constraints`, "constraint");
  const validation = parseValidationConditions(
    object.validation ?? [],
    `${path}.validation`,
  );
  collectIds(validation, `${path}.validation`, "validation condition");
  const capabilityRequirements = parseCapabilities(
    object.capabilityRequirements ?? [],
    `${path}.capabilityRequirements`,
  );
  collectIds(
    capabilityRequirements,
    `${path}.capabilityRequirements`,
    "capability requirement",
  );
  const evidence = parseOptionalEvidence(object, path);
  return deepFreeze({
    id,
    phaseId: readBoundedString(
      object.phaseId,
      `${path}.phaseId`,
      MAX_ID_CHARS,
    ),
    objective: readBoundedString(
      object.objective,
      `${path}.objective`,
      MAX_TEXT_CHARS,
    ),
    ...(object.target === undefined
      ? {}
      : { target: parseConstructionTaskTarget(object.target, `${path}.target`) }),
    prerequisites,
    inputs,
    constraints,
    validation,
    capabilityRequirements,
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseResourceFact(
  value: unknown,
  path = "resourceFact",
): ResourceFact {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_FACT_KEYS, path);
  const status = readOneOf(
    object.status,
    RESOURCE_FACT_STATUSES,
    `${path}.status`,
  );
  const evidence = parseOptionalEvidence(object, path);
  if (status === "known") {
    return deepFreeze({
      resource: parseResourceRef(object.resource, `${path}.resource`),
      status,
      available: parseQuantity(object.available, `${path}.available`),
      committed: parseQuantity(object.committed, `${path}.committed`),
      ...(evidence === undefined ? {} : { evidence }),
    });
  }
  if (object.available !== undefined || object.committed !== undefined) {
    throw invalid(
      `${path}.available`,
      "must be absent when the resource fact is unknown",
    );
  }
  return deepFreeze({
    resource: parseResourceRef(object.resource, `${path}.resource`),
    status,
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseConstructionBlocker(
  value: unknown,
  path = "blocker",
): ConstructionBlocker {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_BLOCKER_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    taskId: readBoundedString(
      object.taskId,
      `${path}.taskId`,
      MAX_ID_CHARS,
    ),
    kind: readOneOf(
      object.kind,
      CONSTRUCTION_BLOCKER_KINDS,
      `${path}.kind`,
    ),
    description: readBoundedString(
      object.description,
      `${path}.description`,
      MAX_TEXT_CHARS,
    ),
    ...(object.resource === undefined
      ? {}
      : {
          resource: parseResourceRef(object.resource, `${path}.resource`),
        }),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

export function parseResourceEstimateEntry(
  value: unknown,
  path = "entry",
): ResourceEstimateEntry {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_ESTIMATE_ENTRY_KEYS, path);
  const unknown = readBoolean(object.unknown, `${path}.unknown`);
  const criticality = readOneOf(
    object.criticality,
    CAPABILITY_CRITICALITIES,
    `${path}.criticality`,
  );
  const unit = readOptionalString(object, "unit", path, 50);
  const evidence = parseEvidenceArray(object.evidence, `${path}.evidence`);
  if (unknown) {
    for (const key of ["shortage"] as const) {
      if (object[key] !== undefined) {
        throw invalid(
          `${path}.${key}`,
          "must be absent when the estimate is unknown",
        );
      }
    }
    return deepFreeze({
      id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
      resource: parseResourceRef(
        object.resource,
        `${path}.resource`,
      ),
      criticality,
      ...(unit === undefined ? {} : { unit }),
      ...(object.required === undefined
        ? {}
        : { required: readNonNegativeNumber(object.required, `${path}.required`) }),
      ...(object.available === undefined
        ? {}
        : { available: readNonNegativeNumber(object.available, `${path}.available`) }),
      ...(object.committed === undefined
        ? {}
        : { committed: readNonNegativeNumber(object.committed, `${path}.committed`) }),
      ...(object.effectiveAvailable === undefined
        ? {}
        : {
            effectiveAvailable: readNonNegativeNumber(
              object.effectiveAvailable,
              `${path}.effectiveAvailable`,
            ),
          }),
      unknown,
      ...(object.reason === undefined
        ? {}
        : {
            reason: readBoundedString(
              object.reason,
              `${path}.reason`,
              MAX_TEXT_CHARS,
            ),
          }),
      evidence,
    });
  }

  if (unit === undefined) {
    throw invalid(
      `${path}.unit`,
      "is required when the estimate is known",
    );
  }
  const required = readNonNegativeNumber(object.required, `${path}.required`);
  const available = readNonNegativeNumber(
    object.available,
    `${path}.available`,
  );
  const committed = readNonNegativeNumber(
    object.committed,
    `${path}.committed`,
  );
  const effectiveAvailable = readNonNegativeNumber(
    object.effectiveAvailable,
    `${path}.effectiveAvailable`,
  );
  const shortage = readNonNegativeNumber(object.shortage, `${path}.shortage`);
  if (effectiveAvailable !== Math.max(available - committed, 0)) {
    throw invalid(
      `${path}.effectiveAvailable`,
      "must equal max(available - committed, 0)",
    );
  }
  if (shortage !== Math.max(required - effectiveAvailable, 0)) {
    throw invalid(
      `${path}.shortage`,
      "must equal max(required - effectiveAvailable, 0)",
    );
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    criticality,
    unit,
    required,
    available,
    committed,
    effectiveAvailable,
    shortage,
    unknown,
    evidence,
  });
}

export function parseDroppedPrerequisite(
  value: unknown,
  path = "droppedPrerequisite",
): DroppedPrerequisite {
  const object = readRecord(value, path);
  assertKnownKeys(object, DROPPED_PREREQUISITE_KEYS, path);
  return deepFreeze({
    taskId: readBoundedString(
      object.taskId,
      `${path}.taskId`,
      MAX_ID_CHARS,
    ),
    prerequisiteId: readBoundedString(
      object.prerequisiteId,
      `${path}.prerequisiteId`,
      MAX_ID_CHARS,
    ),
    counterpartTaskId: readBoundedString(
      object.counterpartTaskId,
      `${path}.counterpartTaskId`,
      MAX_ID_CHARS,
    ),
  });
}

export function parseConstructionTruncation(
  value: unknown,
  path = "truncation",
): ConstructionTruncation {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_TRUNCATION_KEYS, path);
  const droppedPrerequisites = parseArray(
    object.droppedPrerequisites,
    `${path}.droppedPrerequisites`,
    parseDroppedPrerequisite,
  );
  const pairs = new Set<string>();
  droppedPrerequisites.forEach((pair, index) => {
    const key = JSON.stringify([pair.taskId, pair.prerequisiteId]);
    if (pairs.has(key)) {
      throw invalid(
        `${path}.droppedPrerequisites[${index}]`,
        "must not repeat the same task/prerequisite pair",
      );
    }
    pairs.add(key);
  });
  return deepFreeze({
    maxTasks: readNonNegativeInteger(
      object.maxTasks,
      `${path}.maxTasks`,
    ),
    droppedTaskIds: readStringArray(
      object.droppedTaskIds,
      `${path}.droppedTaskIds`,
      MAX_ARRAY_ENTRIES,
      MAX_ID_CHARS,
    ),
    droppedPrerequisites,
  });
}

export function parseResourceEstimate(
  value: unknown,
  path = "resourceEstimate",
): ResourceEstimate {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_ESTIMATE_KEYS, path);
  const entries = parseArray(
    object.entries,
    `${path}.entries`,
    parseResourceEstimateEntry,
  );
  collectIds(entries, `${path}.entries`, "resource estimate");
  const complete = readBoolean(object.complete, `${path}.complete`);
  if (complete !== entries.every((entry) => !entry.unknown)) {
    throw invalid(
      `${path}.complete`,
      "must be true only when every entry is known",
    );
  }
  const unknownEntryIds = readStringArray(
    object.unknownEntryIds,
    `${path}.unknownEntryIds`,
    MAX_ARRAY_ENTRIES,
    MAX_ID_CHARS,
  );
  const expectedUnknown = entries
    .filter((entry) => entry.unknown)
    .map((entry) => entry.id)
    .sort();
  const providedUnknown = [...unknownEntryIds].sort();
  if (
    expectedUnknown.length !== providedUnknown.length ||
    expectedUnknown.some((id, index) => id !== providedUnknown[index])
  ) {
    throw invalid(
      `${path}.unknownEntryIds`,
      "must list exactly the unknown entry ids",
    );
  }
  return deepFreeze({ entries, complete, unknownEntryIds });
}

export function parseConstructionTask(
  value: unknown,
  path = "task",
): ConstructionTask {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_TASK_KEYS, path);
  const input = parseConstructionTaskInput(
    {
      id: object.id,
      phaseId: object.phaseId,
      objective: object.objective,
      ...(object.target === undefined ? {} : { target: object.target }),
      prerequisites: object.prerequisites,
      inputs: object.inputs,
      constraints: object.constraints,
      validation: object.validation,
      capabilityRequirements: object.capabilityRequirements,
      ...(object.evidence === undefined ? {} : { evidence: object.evidence }),
    },
    path,
  );
  const status = readOneOf(
    object.status,
    CONSTRUCTION_TASK_STATUSES,
    `${path}.status`,
  );
  const blockers = parseArray(
    object.blockers,
    `${path}.blockers`,
    parseConstructionBlocker,
  );
  collectIds(blockers, `${path}.blockers`, "blocker");
  blockers.forEach((blocker, index) => {
    if (blocker.taskId !== input.id) {
      throw invalid(
        `${path}.blockers[${index}].taskId`,
        "must match the owning task",
      );
    }
  });
  if ((status === "blocked") !== (blockers.length > 0)) {
    throw invalid(
      `${path}.status`,
      "must be blocked exactly when blockers are present",
    );
  }
  return deepFreeze({
    id: input.id,
    phaseId: input.phaseId,
    objective: input.objective,
    ...(input.target === undefined ? {} : { target: input.target }),
    prerequisites: input.prerequisites ?? [],
    inputs: input.inputs ?? [],
    constraints: input.constraints ?? [],
    validation: input.validation ?? [],
    capabilityRequirements: input.capabilityRequirements ?? [],
    ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    status,
    blockers,
  });
}

function assertTaskGraph(
  tasks: readonly (ConstructionTask | ConstructionTaskInput)[],
  path: string,
): void {
  const byId = collectIds(tasks, path, "task");
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(id: string): void {
    if (visited.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      throw invalid(
        `${path}.prerequisites`,
        "must not contain a task dependency cycle",
      );
    }
    visiting.add(id);
    const task = byId.get(id)!;
    for (const prerequisite of task.prerequisites ?? []) {
      for (const side of ["from", "to"] as const) {
        const ref = prerequisite[side];
        if (ref.kind === "task" && !byId.has(ref.id)) {
          throw invalid(
            `${path}.prerequisites`,
            `references unknown task ${ref.id}`,
          );
        }
      }
      const from = prerequisite.from;
      const to = prerequisite.to;
      if (from.kind === "task" && to.kind === "task") {
        // Follow the prerequisite's predecessor, not the task being visited.
        visit(from.id);
      }
    }
    visiting.delete(id);
    visited.add(id);
  }

  for (const task of tasks) {
    visit(task.id);
  }
}

function parsePhases(value: unknown, path: string): readonly ConstructionPhase[] {
  const phases = parseArray(value, path, parseConstructionPhase);
  collectIds(phases, path, "phase");
  const orders = new Set<number>();
  phases.forEach((phase, index) => {
    if (orders.has(phase.order)) {
      throw invalid(
        `${path}[${index}].order`,
        "must not repeat another phase order",
      );
    }
    orders.add(phase.order);
  });
  return phases;
}

function parseRevisionContent(
  object: Record<string, unknown>,
  path: string,
  tasks: readonly (ConstructionTask | ConstructionTaskInput)[],
  phases: readonly ConstructionPhase[],
): {
  readonly materialRequirements: readonly ResourceRequirement[];
  readonly capabilityRequirements: readonly CapabilityRequirement[];
  readonly constraints: readonly ProjectConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly evidence: readonly EvidenceRef[];
} {
  const phaseIds = new Set(phases.map((phase) => phase.id));
  tasks.forEach((task, index) => {
    if (!phaseIds.has(task.phaseId)) {
      throw invalid(
        `${path}.tasks[${index}].phaseId`,
        `references unknown phase ${task.phaseId}`,
      );
    }
  });
  assertTaskGraph(tasks, `${path}.tasks`);

  const materialRequirements = parseMaterialRequirements(
    object.materialRequirements ?? [],
    `${path}.materialRequirements`,
  );
  collectIds(
    materialRequirements,
    `${path}.materialRequirements`,
    "material requirement",
  );
  const capabilityRequirements = parseCapabilities(
    object.capabilityRequirements ?? [],
    `${path}.capabilityRequirements`,
  );
  collectIds(
    capabilityRequirements,
    `${path}.capabilityRequirements`,
    "capability requirement",
  );
  const constraints = parseConstraints(
    object.constraints ?? [],
    `${path}.constraints`,
  );
  collectIds(constraints, `${path}.constraints`, "constraint");
  const validation = parseValidationConditions(
    object.validation ?? [],
    `${path}.validation`,
  );
  collectIds(validation, `${path}.validation`, "validation condition");
  return {
    materialRequirements,
    capabilityRequirements,
    constraints,
    validation,
    evidence: parseEvidenceArray(object.evidence ?? [], `${path}.evidence`),
  };
}

export function parseConstructionPlanRevision(
  value: unknown,
  path = "revision",
): ConstructionPlanRevision {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_PLAN_REVISION_KEYS, path);
  const phases = parsePhases(object.phases, `${path}.phases`);
  const tasks = parseArray(object.tasks, `${path}.tasks`, parseConstructionTask);
  const content = parseRevisionContent(object, path, tasks, phases);
  const blockers = parseArray(
    object.blockers,
    `${path}.blockers`,
    parseConstructionBlocker,
  );
  collectIds(blockers, `${path}.blockers`, "blocker");
  const taskIds = new Set(tasks.map((task) => task.id));
  blockers.forEach((blocker, index) => {
    if (!taskIds.has(blocker.taskId)) {
      throw invalid(
        `${path}.blockers[${index}].taskId`,
        `references unknown task ${blocker.taskId}`,
      );
    }
  });
  const truncation =
    object.truncation === undefined
      ? undefined
      : parseConstructionTruncation(
          object.truncation,
          `${path}.truncation`,
        );
  const parsedDiagnostics = parseResourceDiagnostics(
    object.diagnostics,
    `${path}.diagnostics`,
  );
  if ((truncation !== undefined) !== parsedDiagnostics.truncated) {
    throw invalid(
      `${path}.truncation`,
      "must be present exactly when diagnostics are truncated",
    );
  }
  if (
    parsedDiagnostics.truncated &&
    parsedDiagnostics.completeness !== "partial"
  ) {
    throw invalid(
      `${path}.diagnostics.completeness`,
      "must be partial when diagnostics are truncated",
    );
  }
  const taskBlockers = tasks.flatMap((task) => task.blockers);
  const taskBlockerById = new Map(
    taskBlockers.map((blocker) => [blocker.id, blocker]),
  );
  if (
    blockers.length !== taskBlockers.length ||
    blockers.some((blocker) => {
      const taskBlocker = taskBlockerById.get(blocker.id);
      return (
        taskBlocker === undefined ||
        JSON.stringify(taskBlocker) !== JSON.stringify(blocker)
      );
    })
  ) {
    throw invalid(
      `${path}.blockers`,
      "must match the blockers stored on tasks",
    );
  }
  if (truncation !== undefined) {
    if (truncation.maxTasks !== tasks.length) {
      throw invalid(
        `${path}.truncation.maxTasks`,
        "must equal the retained task count",
      );
    }
    if (truncation.droppedTaskIds.length === 0) {
      throw invalid(
        `${path}.truncation.droppedTaskIds`,
        "must not be empty when truncation is present",
      );
    }
    const retainedIds = new Set(tasks.map((task) => task.id));
    if (truncation.droppedTaskIds.some((id) => retainedIds.has(id))) {
      throw invalid(
        `${path}.truncation.droppedTaskIds`,
        "must not include retained tasks",
      );
    }
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    truncation.droppedPrerequisites.forEach((pair, index) => {
      const task = taskById.get(pair.taskId);
      if (task === undefined) {
        throw invalid(
          `${path}.truncation.droppedPrerequisites[${index}].taskId`,
          "must reference a retained task",
        );
      }
      if (
        task.prerequisites.some(
          (prerequisite) => prerequisite.id === pair.prerequisiteId,
        )
      ) {
        throw invalid(
          `${path}.truncation.droppedPrerequisites[${index}].prerequisiteId`,
          "must not include a retained prerequisite",
        );
      }
      if (!truncation.droppedTaskIds.includes(pair.counterpartTaskId)) {
        throw invalid(
          `${path}.truncation.droppedPrerequisites[${index}].counterpartTaskId`,
          "must reference a dropped task",
        );
      }
    });
  }
  const supersedes =
    object.supersedes === undefined
      ? undefined
      : readBoundedString(
          object.supersedes,
          `${path}.supersedes`,
          MAX_ID_CHARS,
        );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revision: readBoundedString(
      object.revision,
      `${path}.revision`,
      MAX_ID_CHARS,
    ),
    blueprintRef: parseExactRevisionRef(
      object.blueprintRef,
      "blueprint",
      `${path}.blueprintRef`,
    ),
    phases,
    tasks,
    ...content,
    resourceEstimate: parseResourceEstimate(
      object.resourceEstimate,
      `${path}.resourceEstimate`,
    ),
    blockers,
    diagnostics: parsedDiagnostics,
    ...(truncation === undefined ? {} : { truncation }),
    createdAt: readNonNegativeInteger(
      object.createdAt,
      `${path}.createdAt`,
    ),
    ...(supersedes === undefined ? {} : { supersedes }),
  });
}

export function parseConstructionPlan(
  value: unknown,
  path = "constructionPlan",
): ConstructionPlan {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_PLAN_KEYS, path);
  const revisions = parseArray(
    object.revisions,
    `${path}.revisions`,
    parseConstructionPlanRevision,
  );
  const currentRevisionId = readBoundedString(
    object.currentRevisionId,
    `${path}.currentRevisionId`,
    MAX_ID_CHARS,
  );
  assertLinearRevisionChain(revisions, currentRevisionId, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    projectId: readBoundedString(
      object.projectId,
      `${path}.projectId`,
      MAX_ID_CHARS,
    ),
    revisions,
    currentRevisionId,
  });
}

export function parseConstructionPlanRevisionInput(
  value: unknown,
  path = "revision",
): ConstructionPlanRevisionInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, CONSTRUCTION_PLAN_REVISION_INPUT_KEYS, path);
  const blueprint = parseBlueprint(object.blueprint, `${path}.blueprint`);
  const blueprintRef = parseExactRevisionRef(
    object.blueprintRef,
    "blueprint",
    `${path}.blueprintRef`,
  );
  const blueprintRevisionId = blueprintRef.revision!;
  if (blueprintRef.resourceId !== blueprint.id) {
    throw invalid(
      `${path}.blueprintRef`,
      "must reference the supplied blueprint",
    );
  }
  const blueprintRevision = blueprint.revisions.find(
    (entry) => entry.id === blueprintRevisionId,
  );
  if (blueprintRevision === undefined) {
    throw invalid(
      `${path}.blueprintRef.revision`,
      `references unknown blueprint revision ${blueprintRevisionId}`,
    );
  }
  const componentIds = new Set(
    blueprintRevision.components.map((component) => component.id),
  );
  const phases = parsePhases(object.phases, `${path}.phases`);
  const tasks = parseArray(
    object.tasks,
    `${path}.tasks`,
    parseConstructionTaskInput,
  );
  collectIds(tasks, `${path}.tasks`, "task");
  tasks.forEach((task, index) => {
    if (
      task.target !== undefined &&
      !componentIds.has(task.target.componentId)
    ) {
      throw invalid(
        `${path}.tasks[${index}].target.componentId`,
        `references unknown blueprint component ${task.target.componentId}`,
      );
    }
  });
  const content = parseRevisionContent(object, path, tasks, phases);
  const resourceFacts = parseArray(
    object.resourceFacts,
    `${path}.resourceFacts`,
    parseResourceFact,
  );
  const factKeys = new Set<string>();
  resourceFacts.forEach((fact, index) => {
    const key = resourceKey(fact.resource);
    if (factKeys.has(key)) {
      throw invalid(
        `${path}.resourceFacts[${index}].resource`,
        "must not repeat another resource fact",
      );
    }
    factKeys.add(key);
  });
  const maxTasks =
    object.maxTasks === undefined
      ? DEFAULT_COGNITIVE_BUDGET.maxTasks
      : readNonNegativeInteger(object.maxTasks, `${path}.maxTasks`);
  if (maxTasks > MAX_ARRAY_ENTRIES) {
    throw invalid(
      `${path}.maxTasks`,
      `must be at most ${MAX_ARRAY_ENTRIES}`,
    );
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revision: readBoundedString(
      object.revision,
      `${path}.revision`,
      MAX_ID_CHARS,
    ),
    blueprint,
    blueprintRef,
    phases,
    tasks,
    resourceFacts,
    constraints: content.constraints,
    validation: content.validation,
    evidence: content.evidence,
    maxTasks,
    createdAt: readNonNegativeInteger(
      object.createdAt,
      `${path}.createdAt`,
    ),
  });
}

export function parseCreateConstructionPlanInput(
  value: unknown,
  path = "constructionPlan",
): CreateConstructionPlanInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, CREATE_CONSTRUCTION_PLAN_INPUT_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    projectId: readBoundedString(
      object.projectId,
      `${path}.projectId`,
      MAX_ID_CHARS,
    ),
    revision: parseConstructionPlanRevisionInput(
      object.revision,
      `${path}.revision`,
    ),
  });
}

export function parseReviseConstructionPlanOptions(
  value: unknown,
  path = "options",
): ReviseConstructionPlanOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, REVISE_CONSTRUCTION_PLAN_OPTIONS_KEYS, path);
  return deepFreeze({
    expectedCurrentRevisionId: readBoundedString(
      object.expectedCurrentRevisionId,
      `${path}.expectedCurrentRevisionId`,
      MAX_ID_CHARS,
    ),
  });
}

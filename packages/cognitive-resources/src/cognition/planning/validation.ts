/**
 * Runtime validation for plan records.
 *
 * Plan revisions form a linear, append-only chain. Activities must reference
 * existing activities and be acyclic. Evidence-bearing assumption/validation
 * statuses cannot be claimed without evidence.
 */

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import { parseValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/validation";
import {
  parseProjectConstraint,
  parseProjectDependency,
  parseResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/validation";
import type {
  ProjectConstraint,
  ProjectDependency,
  ResourceRequirement,
} from "@ludensagent/cognitive-resources/cognition/projects/types";
import {
  collectIds,
  parseEvidenceArray,
  parseExactRevisionRef,
  parseTypedResourceRef,
} from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readOneOf,
  readRecord,
  readStringArray,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  PLAN_ACTIVITY_KEYS,
  PLAN_ASSUMPTION_KEYS,
  PLAN_ASSUMPTION_STATUSES,
  PLAN_KEYS,
  PLAN_REVISION_INPUT_KEYS,
  PLAN_REVISION_KEYS,
  PLAN_STATUSES,
  REVISE_PLAN_OPTIONS_KEYS,
  CREATE_PLAN_INPUT_KEYS,
  type CreatePlanInput,
  type Plan,
  type PlanActivity,
  type PlanAssumption,
  type PlanRevision,
  type PlanRevisionInput,
  type RevisePlanOptions,
} from "@ludensagent/cognitive-resources/cognition/planning/types";
import type { ValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/types";
import { assertLinearRevisionChain } from "@ludensagent/cognitive-resources/cognition/revision-chain";

const MAX_ID_CHARS = 200;
const MAX_STATEMENT_CHARS = 2_000;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_ARRAY_ENTRIES = 256;

export function parsePlanAssumption(
  value: unknown,
  path = "assumption",
): PlanAssumption {
  const object = readRecord(value, path);
  assertKnownKeys(object, PLAN_ASSUMPTION_KEYS, path);
  const status = readOneOf(
    object.status,
    PLAN_ASSUMPTION_STATUSES,
    `${path}.status`,
  );
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  if (
    (status === "supported" || status === "contradicted") &&
    evidence.length === 0
  ) {
    throw invalid(
      `${path}.evidence`,
      `must contain evidence when the assumption is ${status}`,
    );
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    statement: readBoundedString(
      object.statement,
      `${path}.statement`,
      MAX_STATEMENT_CHARS,
    ),
    status,
    evidence,
  });
}

function assertActivityGraph(
  activities: readonly PlanActivity[],
  path: string,
): void {
  const byId = collectIds(activities, path, "activity");
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(id: string): void {
    if (visited.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      throw invalid(
        `${path}.dependsOn`,
        "must not contain an activity dependency cycle",
      );
    }
    visiting.add(id);
    const activity = byId.get(id);
    if (activity === undefined) {
      throw invalid(`${path}.dependsOn`, `references unknown activity ${id}`);
    }
    for (const dependency of activity.dependsOn) {
      if (dependency === id) {
        throw invalid(
          `${path}.dependsOn`,
          "must not contain a self dependency",
        );
      }
      visit(dependency);
    }
    visiting.delete(id);
    visited.add(id);
  }

  for (const activity of activities) {
    visit(activity.id);
  }

  activities.forEach((activity, activityIndex) => {
    (activity.prerequisites ?? []).forEach(
      (prerequisite, prerequisiteIndex) => {
        for (const side of ["from", "to"] as const) {
          const ref = prerequisite[side];
          if (ref.kind === "task" && !byId.has(ref.id)) {
            throw invalid(
              `${path}[${activityIndex}].prerequisites[${prerequisiteIndex}].${side}.id`,
              `references unknown activity ${ref.id}`,
            );
          }
        }
      },
    );
  });
}

export function parsePlanActivity(
  value: unknown,
  path = "activity",
): PlanActivity {
  const object = readRecord(value, path);
  assertKnownKeys(object, PLAN_ACTIVITY_KEYS, path);
  const dependsOn = readStringArray(
    object.dependsOn,
    `${path}.dependsOn`,
    MAX_ARRAY_ENTRIES,
    MAX_ID_CHARS,
  );
  const prerequisites: readonly ProjectDependency[] =
    object.prerequisites === undefined
      ? []
      : readBoundedArray(
          object.prerequisites,
          `${path}.prerequisites`,
          MAX_ARRAY_ENTRIES,
        ).map((entry, index) =>
          parseProjectDependency(
            entry,
            `${path}.prerequisites[${index}]`,
          ),
        );
  collectIds(prerequisites, `${path}.prerequisites`, "prerequisite");
  const resourceRequirements: readonly ResourceRequirement[] =
    readBoundedArray(
      object.resourceRequirements,
      `${path}.resourceRequirements`,
      MAX_ARRAY_ENTRIES,
    ).map((entry, index) =>
      parseResourceRequirement(
        entry,
        `${path}.resourceRequirements[${index}]`,
      ),
    );
  const constraints: readonly ProjectConstraint[] = readBoundedArray(
    object.constraints,
    `${path}.constraints`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProjectConstraint(entry, `${path}.constraints[${index}]`),
  );
  const validation: readonly ValidationCondition[] = readBoundedArray(
    object.validation,
    `${path}.validation`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseValidationCondition(entry, `${path}.validation[${index}]`),
  );
  collectIds(
    resourceRequirements,
    `${path}.resourceRequirements`,
    "resource requirement",
  );
  collectIds(constraints, `${path}.constraints`, "constraint");
  collectIds(validation, `${path}.validation`, "validation condition");
  const evidence =
    object.evidence === undefined
      ? undefined
      : parseEvidenceArray(object.evidence, `${path}.evidence`);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    objective: readBoundedString(
      object.objective,
      `${path}.objective`,
      MAX_DESCRIPTION_CHARS,
    ),
    dependsOn,
    prerequisites,
    resourceRequirements,
    constraints,
    validation,
    ...(evidence === undefined ? {} : { evidence }),
  });
}

interface PlanRevisionBody {
  readonly id: string;
  readonly revision: string;
  readonly status: PlanRevision["status"];
  readonly assumptions: readonly PlanAssumption[];
  readonly activities: readonly PlanActivity[];
  readonly resourceRequirements: readonly ResourceRequirement[];
  readonly constraints: readonly ProjectConstraint[];
  readonly validation: readonly ValidationCondition[];
  readonly designRef?: PlanRevision["designRef"];
  readonly blueprintRef?: PlanRevision["blueprintRef"];
  readonly evidence: readonly EvidenceRef[];
  readonly createdAt: number;
}

function parseRevisionBody(
  object: Record<string, unknown>,
  path: string,
): PlanRevisionBody {
  const status = readOneOf(
    object.status,
    PLAN_STATUSES,
    `${path}.status`,
  );
  const assumptions = readBoundedArray(
    object.assumptions ?? [],
    `${path}.assumptions`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parsePlanAssumption(entry, `${path}.assumptions[${index}]`),
  );
  collectIds(assumptions, `${path}.assumptions`, "assumption");
  const activities = readBoundedArray(
    object.activities,
    `${path}.activities`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parsePlanActivity(entry, `${path}.activities[${index}]`),
  );
  assertActivityGraph(activities, `${path}.activities`);

  const resourceRequirements: readonly ResourceRequirement[] =
    readBoundedArray(
      object.resourceRequirements ?? [],
      `${path}.resourceRequirements`,
      MAX_ARRAY_ENTRIES,
    ).map((entry, index) =>
      parseResourceRequirement(
        entry,
        `${path}.resourceRequirements[${index}]`,
      ),
    );
  collectIds(
    resourceRequirements,
    `${path}.resourceRequirements`,
    "resource requirement",
  );
  const constraints: readonly ProjectConstraint[] = readBoundedArray(
    object.constraints ?? [],
    `${path}.constraints`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProjectConstraint(entry, `${path}.constraints[${index}]`),
  );
  collectIds(constraints, `${path}.constraints`, "constraint");
  const validation: readonly ValidationCondition[] = readBoundedArray(
    object.validation ?? [],
    `${path}.validation`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseValidationCondition(entry, `${path}.validation[${index}]`),
  );
  collectIds(validation, `${path}.validation`, "validation condition");
  const evidence = parseEvidenceArray(
    object.evidence ?? [],
    `${path}.evidence`,
  );

  return {
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revision: readBoundedString(
      object.revision,
      `${path}.revision`,
      MAX_ID_CHARS,
    ),
    status,
    assumptions,
    activities,
    resourceRequirements,
    constraints,
    validation,
    ...(object.designRef === undefined
      ? {}
      : {
          designRef: parseTypedResourceRef(
            object.designRef,
            "design",
            `${path}.designRef`,
            true,
          ),
        }),
    ...(object.blueprintRef === undefined
      ? {}
      : {
          blueprintRef: parseExactRevisionRef(
            object.blueprintRef,
            "blueprint",
            `${path}.blueprintRef`,
          ),
        }),
    evidence,
    createdAt: readNonNegativeInteger(
      object.createdAt,
      `${path}.createdAt`,
    ),
  };
}

function parseSupersedes(
  value: unknown,
  path: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readBoundedString(value, path, MAX_ID_CHARS);
}

export function parsePlanRevision(
  value: unknown,
  path = "revision",
): PlanRevision {
  const object = readRecord(value, path);
  assertKnownKeys(object, PLAN_REVISION_KEYS, path);
  const body = parseRevisionBody(object, path);
  const supersedes = parseSupersedes(
    object.supersedes,
    `${path}.supersedes`,
  );
  return deepFreeze({
    ...body,
    ...(supersedes === undefined ? {} : { supersedes }),
  });
}

export function parsePlanRevisionInput(
  value: unknown,
  path = "revision",
): PlanRevisionInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, PLAN_REVISION_INPUT_KEYS, path);
  return deepFreeze(parseRevisionBody(object, path));
}

export function parsePlan(value: unknown, path = "plan"): Plan {
  const object = readRecord(value, path);
  assertKnownKeys(object, PLAN_KEYS, path);
  const revisions = readBoundedArray(
    object.revisions,
    `${path}.revisions`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parsePlanRevision(entry, `${path}.revisions[${index}]`),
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

export function parseCreatePlanInput(
  value: unknown,
  path = "plan",
): CreatePlanInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, CREATE_PLAN_INPUT_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    projectId: readBoundedString(
      object.projectId,
      `${path}.projectId`,
      MAX_ID_CHARS,
    ),
    revision: parsePlanRevisionInput(
      object.revision,
      `${path}.revision`,
    ),
  });
}

export function parseRevisePlanOptions(
  value: unknown,
  path = "options",
): RevisePlanOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, REVISE_PLAN_OPTIONS_KEYS, path);
  return deepFreeze({
    expectedCurrentRevisionId: readBoundedString(
      object.expectedCurrentRevisionId,
      `${path}.expectedCurrentRevisionId`,
      MAX_ID_CHARS,
    ),
  });
}

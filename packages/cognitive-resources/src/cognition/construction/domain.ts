/**
 * Domain planning extension seam.
 *
 * A domain planner proposes candidate work items, dependencies, effects and
 * explicit unknowns. The generic core validates the proposal, computes a
 * bounded candidate order and assembles an immutable plan revision. The core
 * contains no building/agriculture/production rules and never executes work.
 */

import {
  createConstructionPlan,
  currentConstructionPlanRevision,
  reviseConstructionPlan,
} from "@ludensagent/cognitive-resources/cognition/construction/plan";
import type {
  ComposeConstructionPlanInput,
  ConstructionDomainPlanOutput,
  ConstructionDomainPlanner,
  ConstructionDomainPlanningRequest,
  ConstructionPlan,
  ConstructionPlanProposal,
  ConstructionTask,
  ConstructionTaskInput,
  PlanWithDomainPlannerInput,
  ReviseConstructionPlanOptions,
} from "@ludensagent/cognitive-resources/cognition/construction/types";
import {
  COMPOSE_CONSTRUCTION_PLAN_INPUT_KEYS,
  DOMAIN_PLANNING_REQUEST_KEYS,
  DOMAIN_PLAN_OUTPUT_KEYS,
  GENERIC_PLANNER_DOMAIN,
  PLAN_WITH_DOMAIN_PLANNER_INPUT_KEYS,
  REPLAN_CONSTRUCTION_PLAN_INPUT_KEYS,
} from "@ludensagent/cognitive-resources/cognition/construction/types";
import {
  parseConstructionPlan,
  parseConstructionPlanRevisionInput,
  parseConstructionTaskInput,
  parseReviseConstructionPlanOptions,
} from "@ludensagent/cognitive-resources/cognition/construction/validation";
import { parseBlueprint as parseBlueprintAsset } from "@ludensagent/cognitive-resources/cognition/blueprint/validation";
import {
  blueprintExtensionRequirements,
  type BlueprintExtensionRegistry,
  type BlueprintValidationContext,
} from "@ludensagent/cognitive-resources/cognition/blueprint/extensions";
import { parseResourceRef } from "@ludensagent/cognitive-resources/contracts/validation";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import { readBoundedArray } from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readBoundedString,
  readNonNegativeInteger,
  readRecord,
  readStringArray,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  parseEvidenceArray,
  parseExactRevisionRef,
  parseResourceRefArray,
} from "@ludensagent/cognitive-resources/cognition/record-validation";

const MAX_ID_CHARS = 200;
const MAX_ARRAY_ENTRIES = 256;
const EXTENSION_GATE_TICKET = Symbol("construction-extension-gate");

interface ExtensionGateTicket {
  readonly marker: typeof EXTENSION_GATE_TICKET;
}

function issueExtensionGateTicket(): ExtensionGateTicket {
  return { marker: EXTENSION_GATE_TICKET };
}

function hasExtensionGateTicket(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly marker?: unknown }).marker === EXTENSION_GATE_TICKET
  );
}

function proposalRevisionInput(
  object: Record<string, unknown>,
  id: string,
  revision: string,
  createdAt: number,
): Record<string, unknown> {
  return {
    id,
    revision,
    blueprint: object.blueprint,
    blueprintRef: object.blueprintRef,
    phases: object.phases,
    tasks: object.workItems,
    resourceFacts: object.resourceFacts,
    ...(object.constraints === undefined
      ? {}
      : { constraints: object.constraints }),
    ...(object.validation === undefined
      ? {}
      : { validation: object.validation }),
    ...(object.assumptions === undefined
      ? {}
      : { assumptions: object.assumptions }),
    ...(object.unknowns === undefined ? {} : { unknowns: object.unknowns }),
    ...(object.unsupported === undefined
      ? {}
      : { unsupported: object.unsupported }),
    ...(object.evidence === undefined ? {} : { evidence: object.evidence }),
    ...(object.maxTasks === undefined ? {} : { maxTasks: object.maxTasks }),
    createdAt,
  };
}

/**
 * Proposal errors are reported by the shared revision parser, so a work-item
 * path appears as `<path>.tasks[...]` even though the proposal field is named
 * `workItems`. Validation semantics are identical by design.
 */
export function parseConstructionPlanProposal(
  value: unknown,
  path = "proposal",
): ConstructionPlanProposal {
  const object = readRecord(value, path);
  assertKnownKeys(object, [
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
  ] as const, path);
  // Reuse the construction revision parser so proposal work items, targets,
  // resource facts and references use exactly the same contract.
  const parsed = parseConstructionPlanRevisionInput(
    proposalRevisionInput(object, "proposal", "proposal", 0),
    path,
  );
  return deepFreeze({
    blueprint: parsed.blueprint,
    blueprintRef: parsed.blueprintRef,
    phases: parsed.phases,
    workItems: parsed.tasks,
    resourceFacts: parsed.resourceFacts,
    // The revision parser always materializes these arrays.
    constraints: parsed.constraints!,
    validation: parsed.validation!,
    assumptions: parsed.assumptions!,
    unknowns: parsed.unknowns!,
    unsupported: parsed.unsupported!,
    evidence: parsed.evidence!,
    maxTasks: parsed.maxTasks!,
  });
}

/** Builds a new plan revision from a validated domain proposal. */
export function planConstructionFromProposal(
  value: unknown,
  gateTicket?: unknown,
): ConstructionPlan {
  const object = readRecord(value, "planFromProposal");
  assertKnownKeys(object, COMPOSE_CONSTRUCTION_PLAN_INPUT_KEYS,
    "planFromProposal");
  const id = readBoundedString(object.id, "planFromProposal.id", MAX_ID_CHARS);
  const projectId = readBoundedString(
    object.projectId,
    "planFromProposal.projectId",
    MAX_ID_CHARS,
  );
  const revisionId = readBoundedString(
    object.revisionId,
    "planFromProposal.revisionId",
    MAX_ID_CHARS,
  );
  const revision = readBoundedString(
    object.revision,
    "planFromProposal.revision",
    MAX_ID_CHARS,
  );
  const createdAt = readNonNegativeInteger(
    object.createdAt,
    "planFromProposal.createdAt",
  );
  const proposal = parseConstructionPlanProposal(
    object.proposal,
    "planFromProposal.proposal",
  );
  const declaredRevision = proposal.blueprint.revisions.find(
    (entry) => entry.id === proposal.blueprintRef.revision,
  )!;
  if (
    blueprintExtensionRequirements(declaredRevision).length > 0 &&
    !hasExtensionGateTicket(gateTicket)
  ) {
    throw new DomainProviderError(
      "unsupported_operation",
      "blueprint declares extensions; assembly requires the validated Extension Gate path",
      { details: { field: "blueprint.extension" } },
    );
  }
  const input: ComposeConstructionPlanInput = {
    id,
    projectId,
    revisionId,
    revision,
    createdAt,
    proposal,
  };
  return createConstructionPlan({
    id: input.id,
    projectId: input.projectId,
    revision: {
      id: input.revisionId,
      revision: input.revision,
      blueprint: input.proposal.blueprint,
      blueprintRef: input.proposal.blueprintRef,
      phases: input.proposal.phases,
      tasks: input.proposal.workItems,
      resourceFacts: input.proposal.resourceFacts,
      constraints: input.proposal.constraints,
      validation: input.proposal.validation,
      assumptions: input.proposal.assumptions,
      unknowns: input.proposal.unknowns,
      unsupported: input.proposal.unsupported,
      evidence: input.proposal.evidence,
      maxTasks: input.proposal.maxTasks,
      createdAt: input.createdAt,
    },
  });
}

function parseDomainPlanningRequest(
  value: unknown,
  path = "request",
): ConstructionDomainPlanningRequest {
  const object = readRecord(value, path);
  assertKnownKeys(object, DOMAIN_PLANNING_REQUEST_KEYS, path);
  for (const key of [
    "blueprint",
    "blueprintRef",
    "currentStateRefs",
    "resourceFacts",
    "constraints",
    "knowledgeRefs",
    "evidence",
  ] as const) {
    if (object[key] === undefined) {
      throw invalid(`${path}.${key}`, "is required");
    }
  }
  const parsed = parseConstructionPlanRevisionInput(
    {
      id: "request",
      revision: "request",
      blueprint: object.blueprint,
      blueprintRef: object.blueprintRef,
      phases: [],
      tasks: [],
      resourceFacts: object.resourceFacts,
      constraints: object.constraints,
      validation: [],
      evidence: object.evidence,
      ...(object.maxTasks === undefined ? {} : { maxTasks: object.maxTasks }),
      createdAt: 0,
    },
    path,
  );
  return deepFreeze({
    blueprint: parsed.blueprint,
    blueprintRef: parsed.blueprintRef,
    currentStateRefs: parseResourceRefArray(
      object.currentStateRefs,
      `${path}.currentStateRefs`,
    ),
    resourceFacts: parsed.resourceFacts,
    constraints: parsed.constraints!,
    knowledgeRefs: parseResourceRefArray(
      object.knowledgeRefs,
      `${path}.knowledgeRefs`,
    ),
    ...(object.capabilitySnapshotRef === undefined
      ? {}
      : {
          capabilitySnapshotRef: parseResourceRef(
            object.capabilitySnapshotRef,
            `${path}.capabilitySnapshotRef`,
          ),
        }),
    evidence: parsed.evidence!,
    maxTasks: parsed.maxTasks!,
  });
}

function parseDomainPlanOutput(
  value: unknown,
  request: ConstructionDomainPlanningRequest,
): ConstructionDomainPlanOutput {
  const object = readRecord(value, "domainPlan");
  assertKnownKeys(object, DOMAIN_PLAN_OUTPUT_KEYS, "domainPlan");
  const parsed = parseConstructionPlanRevisionInput(
    {
      id: "domain-output",
      revision: "domain-output",
      blueprint: request.blueprint,
      blueprintRef: request.blueprintRef,
      phases: object.phases,
      tasks: object.workItems,
      resourceFacts: request.resourceFacts,
      constraints: request.constraints,
      validation: object.validation ?? [],
      assumptions: object.assumptions ?? [],
      unknowns: object.unknowns ?? [],
      unsupported: object.unsupported ?? [],
      evidence: request.evidence,
      maxTasks: request.maxTasks,
      createdAt: 0,
    },
    "domainPlan",
  );
  return deepFreeze({
    phases: parsed.phases,
    workItems: parsed.tasks,
    validation: parsed.validation!,
    assumptions: parsed.assumptions!,
    unknowns: parsed.unknowns!,
    unsupported: parsed.unsupported!,
  });
}

export interface DomainPlannerOptions {
  /** Required when the referenced blueprint revision declares extensions. */
  readonly extensionRegistry?: BlueprintExtensionRegistry;
  /** Trusted game/rules context for applicability and domain validation. */
  readonly validationContext?: BlueprintValidationContext;
}

/**
 * Calls a domain planner with trusted blueprint/state/resource context and
 * assembles its proposal through the generic core. Before `propose` runs, the
 * referenced blueprint revision must pass the same Blueprint Extension
 * Registry assessment/validation used elsewhere: required descriptors,
 * applicability, schema compatibility and validators. The planner sees no
 * skill registry and cannot execute work.
 */
export function planConstructionWithDomainPlanner(
  value: unknown,
  planner: ConstructionDomainPlanner,
  options: DomainPlannerOptions = {},
): ConstructionPlan {
  const object = readRecord(value, "planWithDomainPlanner");
  assertKnownKeys(
    object,
    PLAN_WITH_DOMAIN_PLANNER_INPUT_KEYS,
    "planWithDomainPlanner",
  );
  const input: PlanWithDomainPlannerInput = {
    id: readBoundedString(
      object.id,
      "planWithDomainPlanner.id",
      MAX_ID_CHARS,
    ),
    projectId: readBoundedString(
      object.projectId,
      "planWithDomainPlanner.projectId",
      MAX_ID_CHARS,
    ),
    revisionId: readBoundedString(
      object.revisionId,
      "planWithDomainPlanner.revisionId",
      MAX_ID_CHARS,
    ),
    revision: readBoundedString(
      object.revision,
      "planWithDomainPlanner.revision",
      MAX_ID_CHARS,
    ),
    createdAt: readNonNegativeInteger(
      object.createdAt,
      "planWithDomainPlanner.createdAt",
    ),
    request: parseDomainPlanningRequest(
      object.request,
      "planWithDomainPlanner.request",
    ),
  };
  readBoundedString(planner.id, "planner.id", MAX_ID_CHARS);
  readBoundedString(planner.domain, "planner.domain", MAX_ID_CHARS);
  const blueprintRevision = input.request.blueprint.revisions.find(
    (revision) => revision.id === input.request.blueprintRef.revision,
  )!;
  const requirements = blueprintExtensionRequirements(blueprintRevision);
  if (requirements.length > 0) {
    if (options.extensionRegistry === undefined) {
      throw new DomainProviderError(
        "unsupported_operation",
        "blueprint declares extensions but no extension registry was supplied for planning",
        { details: { field: "options.extensionRegistry" } },
      );
    }
    const validation = options.extensionRegistry.validate(
      blueprintRevision,
      options.validationContext ?? {},
    );
    if (validation.status !== "supported") {
      throw new DomainProviderError(
        "unsupported_operation",
        `blueprint extension assessment is ${validation.status}: ${validation.findings.join("; ")}`,
        {
          details: {
            field: "blueprint.extension",
            status: validation.status,
            findings: validation.findings,
          },
        },
      );
    }
  }
  const declaredDomain = blueprintRevision.domainExtension?.domainId;
  if (declaredDomain === undefined) {
    if (planner.domain !== GENERIC_PLANNER_DOMAIN) {
      throw new DomainProviderError(
        "unsupported_operation",
        `planner domain ${planner.domain} cannot plan a blueprint without a domain extension; use the ${GENERIC_PLANNER_DOMAIN} planner`,
        { details: { field: "planner.domain", domain: planner.domain } },
      );
    }
  } else if (planner.domain !== declaredDomain) {
    throw new DomainProviderError(
      "unsupported_operation",
      `planner domain ${planner.domain} does not match blueprint domain ${declaredDomain}`,
      {
        details: {
          field: "planner.domain",
          domain: planner.domain,
          blueprintDomain: declaredDomain,
        },
      },
    );
  }
  const output = parseDomainPlanOutput(
    planner.propose(input.request),
    input.request,
  );
  return planConstructionFromProposal({
    id: input.id,
    projectId: input.projectId,
    revisionId: input.revisionId,
    revision: input.revision,
    createdAt: input.createdAt,
    proposal: {
      blueprint: input.request.blueprint,
      blueprintRef: input.request.blueprintRef,
      phases: output.phases,
      workItems: output.workItems,
      resourceFacts: input.request.resourceFacts,
      constraints: input.request.constraints,
      validation: output.validation ?? [],
      assumptions: output.assumptions ?? [],
      unknowns: output.unknowns ?? [],
      unsupported: output.unsupported ?? [],
      evidence: input.request.evidence,
      maxTasks: input.request.maxTasks,
    },
  }, issueExtensionGateTicket());
}

function taskToInput(task: ConstructionTask): ConstructionTaskInput {
  return {
    id: task.id,
    phaseId: task.phaseId,
    objective: task.objective,
    ...(task.target === undefined ? {} : { target: task.target }),
    prerequisites: task.prerequisites,
    inputs: task.inputs,
    constraints: task.constraints,
    validation: task.validation,
    capabilityRequirements: task.capabilityRequirements,
    expectedEffects: task.expectedEffects,
    ...(task.evidence === undefined ? {} : { evidence: task.evidence }),
  };
}

function dependentTaskIds(
  tasks: readonly ConstructionTask[],
  affected: ReadonlySet<string>,
  retained: ReadonlySet<string>,
): readonly string[] {
  return tasks
    .filter(
      (task) =>
        retained.has(task.id) &&
        task.prerequisites.some(
          (prerequisite) =>
            prerequisite.from.kind === "task" &&
            affected.has(prerequisite.from.id),
        ),
    )
    .map((task) => task.id);
}

/**
 * Partial replan. Unaffected tasks are retained; affected tasks are replaced
 * by work items with the same id, or removed only when no retained task still
 * depends on them. The previous revision is never modified.
 *
 * `candidateRank` is an input hint and is not persisted on stored tasks, so a
 * replan re-derives order from the merged declaration order unless replacement
 * work items carry new ranks.
 */
export function replanConstructionPlan(
  planValue: unknown,
  inputValue: unknown,
  options: unknown,
): ConstructionPlan {
  const plan = parseConstructionPlan(planValue);
  const parsedOptions: ReviseConstructionPlanOptions =
    parseReviseConstructionPlanOptions(options);
  const previous = currentConstructionPlanRevision(plan);

  const object = readRecord(inputValue, "replanInput");
  assertKnownKeys(
    object,
    REPLAN_CONSTRUCTION_PLAN_INPUT_KEYS,
    "replanInput",
  );
  const blueprint = parseBlueprintAsset(object.blueprint, "replanInput.blueprint");
  const blueprintRef = parseExactRevisionRef(
    object.blueprintRef,
    "blueprint",
    "replanInput.blueprintRef",
  );
  if (blueprintRef.resourceId !== previous.blueprintRef.resourceId) {
    throw invalid(
      "replanInput.blueprintRef",
      "must reference the same blueprint as the previous revision",
    );
  }
  for (const key of [
    "constraints",
    "validation",
    "assumptions",
    "unknowns",
    "unsupported",
    "evidence",
  ] as const) {
    if (object[key] === undefined) {
      throw invalid(
        `replanInput.${key}`,
        "is required so a partial replan cannot silently erase prior content",
      );
    }
  }
  const affectedTaskIds = readStringArray(
    object.affectedTaskIds,
    "replanInput.affectedTaskIds",
    MAX_ARRAY_ENTRIES,
    MAX_ID_CHARS,
  );
  const workItems = readBoundedArray(
    object.workItems,
    "replanInput.workItems",
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseConstructionTaskInput(entry, `replanInput.workItems[${index}]`),
  );
  const affected = new Set(affectedTaskIds);
  const previousIds = new Set(previous.tasks.map((task) => task.id));
  for (const id of affectedTaskIds) {
    if (!previousIds.has(id)) {
      throw invalid(
        "replanInput.affectedTaskIds",
        `references unknown previous task ${id}`,
      );
    }
  }
  for (const item of workItems) {
    if (previousIds.has(item.id) && !affected.has(item.id)) {
      throw invalid(
        "replanInput.workItems",
        `task ${item.id} must be listed as affected when replaced`,
      );
    }
  }
  const retainedTasks = previous.tasks.filter(
    (task) => !affected.has(task.id),
  );
  const retained = new Set(retainedTasks.map((task) => task.id));
  const mergedTasks = [
    ...retainedTasks.map(taskToInput),
    ...workItems,
  ];
  const revised: Record<string, unknown> = {
    ...proposalRevisionInput(
      {
        blueprint,
        blueprintRef,
        phases: previous.phases,
        workItems: mergedTasks,
        resourceFacts: object.resourceFacts,
        constraints: object.constraints,
        validation: object.validation,
        assumptions: object.assumptions,
        unknowns: object.unknowns,
        unsupported: object.unsupported,
        evidence: object.evidence,
        ...(object.maxTasks === undefined
          ? {}
          : { maxTasks: object.maxTasks }),
      },
      readBoundedString(
        object.revisionId,
        "replanInput.revisionId",
        MAX_ID_CHARS,
      ),
      readBoundedString(
        object.revision,
        "replanInput.revision",
        MAX_ID_CHARS,
      ),
      readNonNegativeInteger(
        object.createdAt,
        "replanInput.createdAt",
      ),
    ),
    replan: {
      previousRevisionId: previous.id,
      affectedTaskIds,
      dependentTaskIds: dependentTaskIds(
        previous.tasks,
        affected,
        retained,
      ),
    },
  };
  const parsed = parseConstructionPlanRevisionInput(
    revised,
    "replanInput",
  );
  return reviseConstructionPlan(plan, parsed, parsedOptions);
}

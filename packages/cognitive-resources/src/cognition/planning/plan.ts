/**
 * Pure plan lifecycle operations.
 *
 * Changing a plan appends an immutable revision. An earlier revision is never
 * edited, so a plan that references blueprint v1 keeps referencing v1 after a
 * newer blueprint exists. The caller must explicitly revise/replan.
 */

import {
  parseCreatePlanInput,
  parsePlan,
  parsePlanRevision,
  parsePlanRevisionInput,
  parseRevisePlanOptions,
} from "@ludensagent/cognitive-resources/cognition/planning/validation";
import {
  appendRevisionAsset,
  currentRevisionAsset,
  readRevisionAsset,
} from "@ludensagent/cognitive-resources/cognition/revision-chain";
import type {
  CreatePlanInput,
  Plan,
  PlanAnalysis,
  PlanRevision,
  PlanRevisionInput,
  RevisePlanOptions,
} from "@ludensagent/cognitive-resources/cognition/planning/types";

export function createPlan(input: CreatePlanInput): Plan {
  const parsed = parseCreatePlanInput(input);
  return parsePlan({
    id: parsed.id,
    projectId: parsed.projectId,
    revisions: [{ ...parsed.revision }],
    currentRevisionId: parsed.revision.id,
  });
}

export function revisePlan(
  plan: Plan,
  revision: PlanRevisionInput,
  options: RevisePlanOptions,
): Plan {
  const current = parsePlan(plan);
  const parsedRevision = parsePlanRevisionInput(revision);
  const parsedOptions = parseRevisePlanOptions(options);
  return appendRevisionAsset(
    current,
    parsedRevision,
    parsedOptions.expectedCurrentRevisionId,
    parsePlan,
  );
}

export function readPlanRevision(
  plan: Plan,
  revisionId: string,
): PlanRevision {
  return readRevisionAsset(parsePlan(plan), revisionId, "plan revision");
}

export function currentPlanRevision(plan: Plan): PlanRevision {
  return currentRevisionAsset(parsePlan(plan));
}

/**
 * Deterministic dependency/constraint analysis. It returns a dependency-first
 * order and counts; it does not schedule, execute or choose a strategy.
 */
export function analyzePlanRevision(revision: PlanRevision): PlanAnalysis {
  const current = parsePlanRevision(revision);
  const byId = new Map(
    current.activities.map((activity) => [activity.id, activity]),
  );
  const order: string[] = [];
  const visited = new Set<string>();

  function visit(id: string): void {
    if (visited.has(id)) {
      return;
    }
    visited.add(id);
    // parsePlanRevision guarantees every visited id names an activity.
    for (const dependency of byId.get(id)!.dependsOn) {
      visit(dependency);
    }
    order.push(id);
  }
  for (const activity of current.activities) {
    visit(activity.id);
  }

  const activityConstraints = current.activities.flatMap(
    (activity) => activity.constraints,
  );
  const activityValidation = current.activities.flatMap(
    (activity) => activity.validation,
  );
  const prerequisites = current.activities.flatMap(
    (activity) => activity.prerequisites ?? [],
  );

  return {
    activityOrder: order,
    prerequisites: {
      precedes: prerequisites.filter((entry) => entry.kind === "precedes")
        .length,
      resource: prerequisites.filter(
        (entry) => entry.kind === "requires-resource",
      ).length,
      evidence: prerequisites.filter(
        (entry) => entry.kind === "requires-evidence",
      ).length,
      state: prerequisites.filter(
        (entry) => entry.kind === "requires-state",
      ).length,
    },
    constraints: {
      satisfied: [...current.constraints, ...activityConstraints].filter(
        (entry) => entry.status === "satisfied",
      ).length,
      violated: [...current.constraints, ...activityConstraints].filter(
        (entry) => entry.status === "violated",
      ).length,
      unknown: [...current.constraints, ...activityConstraints].filter(
        (entry) => entry.status === "unknown",
      ).length,
    },
    assumptions: {
      supported: current.assumptions.filter(
        (entry) => entry.status === "supported",
      ).length,
      contradicted: current.assumptions.filter(
        (entry) => entry.status === "contradicted",
      ).length,
      unverified: current.assumptions.filter(
        (entry) => entry.status === "unverified",
      ).length,
      unknown: current.assumptions.filter(
        (entry) => entry.status === "unknown",
      ).length,
    },
    validation: {
      pending: [...current.validation, ...activityValidation].filter(
        (entry) => entry.status === "pending",
      ).length,
      satisfied: [...current.validation, ...activityValidation].filter(
        (entry) => entry.status === "satisfied",
      ).length,
      violated: [...current.validation, ...activityValidation].filter(
        (entry) => entry.status === "violated",
      ).length,
      unknown: [...current.validation, ...activityValidation].filter(
        (entry) => entry.status === "unknown",
      ).length,
    },
    resourceRequirements:
      current.resourceRequirements.length +
      current.activities.reduce(
        (total, activity) =>
          total + activity.resourceRequirements.length,
        0,
      ),
  };
}

/**
 * Blueprint-change impact analysis for an existing plan revision.
 *
 * The analysis marks work items that target added/removed/changed components
 * and retained dependents. It never edits the plan, switches revisions or
 * starts replanning; L7 decides whether to create a new revision.
 */

import { parseBlueprint } from "@ludensagent/cognitive-resources/cognition/blueprint/validation";
import type { Blueprint } from "@ludensagent/cognitive-resources/cognition/blueprint/types";
import type {
  ConstructionImpact,
  ConstructionPlanRevision,
} from "@ludensagent/cognitive-resources/cognition/construction/types";
import { parseConstructionPlanRevision } from "@ludensagent/cognitive-resources/cognition/construction/validation";
import {
  deepFreeze,
  invalid,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

function componentKey(value: unknown): string {
  return JSON.stringify(value);
}

function sameBlueprint(
  blueprint: Blueprint,
  resourceId: string,
  revisionId: string,
): void {
  if (blueprint.id !== resourceId) {
    throw invalid(
      "blueprint",
      `must have id ${resourceId}`,
    );
  }
  if (!blueprint.revisions.some((entry) => entry.id === revisionId)) {
    throw invalid(
      "blueprint.revision",
      `references unknown revision ${revisionId}`,
    );
  }
}

export function analyzeConstructionImpact(
  revisionValue: unknown,
  previousBlueprintValue: unknown,
  nextBlueprintValue: unknown,
): ConstructionImpact {
  const revision: ConstructionPlanRevision =
    parseConstructionPlanRevision(revisionValue);
  const previousBlueprint = parseBlueprint(
    previousBlueprintValue,
    "previousBlueprint",
  );
  const nextBlueprint = parseBlueprint(nextBlueprintValue, "nextBlueprint");
  const previousRevisionId = revision.blueprintRef.revision!;
  sameBlueprint(
    previousBlueprint,
    revision.blueprintRef.resourceId,
    previousRevisionId,
  );
  if (nextBlueprint.id !== previousBlueprint.id) {
    throw invalid(
      "nextBlueprint.id",
      "must reference the same blueprint",
    );
  }
  if (nextBlueprint.currentRevisionId === previousRevisionId) {
    throw invalid(
      "nextBlueprint.currentRevisionId",
      "must be a different revision",
    );
  }
  const previous = previousBlueprint.revisions.find(
    (entry) => entry.id === previousRevisionId,
  )!;
  const next = nextBlueprint.revisions.find(
    (entry) => entry.id === nextBlueprint.currentRevisionId,
  )!;
  const previousComponents = new Map(
    previous.components.map((component) => [component.id, component]),
  );
  const nextComponents = new Map(
    next.components.map((component) => [component.id, component]),
  );
  const addedComponentIds = [...nextComponents.keys()].filter(
    (id) => !previousComponents.has(id),
  );
  const removedComponentIds = [...previousComponents.keys()].filter(
    (id) => !nextComponents.has(id),
  );
  const changedComponentIds = [...nextComponents.keys()].filter((id) => {
    const before = previousComponents.get(id);
    const after = nextComponents.get(id);
    return (
      before !== undefined &&
      after !== undefined &&
      componentKey(before) !== componentKey(after)
    );
  });
  const changed = new Set([
    ...addedComponentIds,
    ...removedComponentIds,
    ...changedComponentIds,
  ]);
  const affectedTaskIds = revision.tasks
    .filter(
      (task) =>
        (task.target !== undefined &&
          changed.has(task.target.componentId)) ||
        task.expectedEffects.some(
          (effect) =>
            effect.targetComponentId !== undefined &&
            changed.has(effect.targetComponentId),
        ),
    )
    .map((task) => task.id);
  const affected = new Set(affectedTaskIds);
  const dependentTaskIds = revision.tasks
    .filter(
      (task) =>
        !affected.has(task.id) &&
        task.prerequisites.some(
          (prerequisite) =>
            prerequisite.from.kind === "task" &&
            affected.has(prerequisite.from.id),
        ),
    )
    .map((task) => task.id);
  return deepFreeze({
    planRevisionId: revision.id,
    previousBlueprintRef: revision.blueprintRef,
    nextBlueprintRef: {
      providerId: revision.blueprintRef.providerId,
      resourceType: "blueprint",
      resourceId: nextBlueprint.id,
      revision: next.id,
    },
    affectedTaskIds,
    dependentTaskIds,
    addedComponentIds,
    removedComponentIds,
    changedComponentIds,
    reasons: [
      ...addedComponentIds.map((id) => `component ${id} was added`),
      ...removedComponentIds.map((id) => `component ${id} was removed`),
      ...changedComponentIds.map((id) => `component ${id} changed`),
      ...dependentTaskIds.map(
        (id) => `task ${id} depends on an affected task`,
      ),
    ],
  });
}

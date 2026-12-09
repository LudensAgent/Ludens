/**
 * Facility identity/structure construction. Identity is evidence-backed and is
 * never inferred from spatial proximity; components use open domain kinds.
 */

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  FacilityIdentity,
  FacilityStructure,
  FacilityStructureChange,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import {
  parseFacilityIdentity,
  parseFacilityStructure,
} from "@ludensagent/cognitive-resources/cognition/environment/validation";
import {
  deepFreeze,
  invalid,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

export function createFacilityIdentity(value: unknown): FacilityIdentity {
  return parseFacilityIdentity(value);
}

export function createFacilityStructure(value: unknown): FacilityStructure {
  return parseFacilityStructure(value);
}

function evidenceKey(entry: EvidenceRef): string {
  return [
    entry.id,
    entry.source.providerId,
    entry.source.resourceType,
    entry.source.resourceId,
    entry.source.revision ?? "",
    entry.source.contentHash ?? "",
    entry.relation,
    entry.excerpt ?? "",
  ].join("|");
}

/**
 * Compares two observed structures of the same facility. The result is a
 * derived analysis; neither input is modified and no change is executed.
 */
export function compareFacilityStructures(
  previousValue: unknown,
  currentValue: unknown,
): FacilityStructureChange {
  const previous = parseFacilityStructure(previousValue, "previousStructure");
  const current = parseFacilityStructure(currentValue, "currentStructure");
  if (previous.facilityId !== current.facilityId) {
    throw invalid(
      "structure.facilityId",
      "both structures must describe the same facility",
    );
  }
  if (current.asOf < previous.asOf) {
    throw invalid(
      "structure.asOf",
      "current observation must not predate the previous observation",
    );
  }
  const previousComponents = new Map(
    previous.components.map((component) => [component.id, component]),
  );
  const currentComponents = new Map(
    current.components.map((component) => [component.id, component]),
  );
  const previousRelations = new Map(
    previous.relations.map((relation) => [relation.id, relation]),
  );
  const currentRelations = new Map(
    current.relations.map((relation) => [relation.id, relation]),
  );
  const evidence = new Map<string, EvidenceRef>();
  for (const entry of [...previous.evidence, ...current.evidence]) {
    evidence.set(evidenceKey(entry), entry);
  }
  const missingComponentIds = [...previousComponents.keys()].filter(
    (id) => !currentComponents.has(id),
  );
  const missingRelationIds = [...previousRelations.keys()].filter(
    (id) => !currentRelations.has(id),
  );
  // Missing components are proof of removal only when the current observation
  // covered the whole facility. Partial/unknown coverage keeps them
  // unconfirmed instead of inventing an absence.
  const coverageComplete = current.coverage?.status === "complete";
  return deepFreeze({
    facilityId: current.facilityId,
    previousAsOf: previous.asOf,
    currentAsOf: current.asOf,
    addedComponentIds: [...currentComponents.keys()].filter(
      (id) => !previousComponents.has(id),
    ),
    removedComponentIds: coverageComplete ? missingComponentIds : [],
    unconfirmedAbsentComponentIds: coverageComplete
      ? []
      : missingComponentIds,
    stateChanges: [...currentComponents.values()].flatMap((component) => {
      const before = previousComponents.get(component.id);
      if (
        before === undefined ||
        before.observedState === component.observedState
      ) {
        return [];
      }
      return [
        {
          componentId: component.id,
          previous: before.observedState,
          current: component.observedState,
        },
      ];
    }),
    addedRelationIds: [...currentRelations.keys()].filter(
      (id) => !previousRelations.has(id),
    ),
    removedRelationIds: coverageComplete ? missingRelationIds : [],
    unconfirmedAbsentRelationIds: coverageComplete
      ? []
      : missingRelationIds,
    addedUnknownComponentKinds: current.unknownComponentKinds.filter(
      (kind) => !previous.unknownComponentKinds.includes(kind),
    ),
    removedUnknownComponentKinds: previous.unknownComponentKinds.filter(
      (kind) => !current.unknownComponentKinds.includes(kind),
    ),
    evidence: [...evidence.values()],
  });
}

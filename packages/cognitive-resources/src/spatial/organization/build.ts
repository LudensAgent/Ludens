/**
 * Task-driven spatial organization.
 *
 * The builder materialises only scales that the observed facts support:
 * - unit: a connected free region, surface patch or native object;
 * - structure: units that belong to the same declared space;
 * - overview: declared spaces joined by explicit transition links.
 *
 * It never merges units by distance, never promotes a backend partition to a
 * semantic unit, and never invents a scale the representation does not have.
 */

import type {
  SpatialScope,
  SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialGeometryView,
  SpatialOrganizationGroup,
  SpatialOrganizationView,
  SpatialPartialReason,
  SpatialRelationRecord,
  SpatialTopologyView,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";

export interface SpatialOrganizationInput {
  readonly scope: SpatialScope;
  readonly geometry?: SpatialGeometryView;
  readonly topology?: SpatialTopologyView;
  readonly limits: SpatialWorkLimits;
}

export interface SpatialOrganizationResult {
  readonly organization: SpatialOrganizationView;
  readonly partialReasons: readonly SpatialPartialReason[];
}

interface OrganizationUnit {
  readonly id: string;
  readonly spaceId: string;
}

function unitsFrom(
  scope: SpatialScope,
  geometry: SpatialGeometryView | undefined,
  topology: SpatialTopologyView | undefined,
): OrganizationUnit[] {
  const units = new Map<string, OrganizationUnit>();
  for (const region of geometry?.freeRegions ?? []) {
    units.set(region.id, { id: region.id, spaceId: region.spaceId });
  }
  for (const surface of geometry?.surfaces ?? []) {
    units.set(surface.id, { id: surface.id, spaceId: surface.spaceId });
  }
  for (const object of geometry?.objects ?? []) {
    if (object.state !== "present") {
      continue;
    }
    units.set(object.id, { id: object.id, spaceId: object.spaceId });
  }
  for (const node of topology?.nodes ?? []) {
    if (node.kind !== "region" || units.has(node.id)) {
      continue;
    }
    units.set(node.id, { id: node.id, spaceId: node.spaceId });
  }
  if (units.size === 0) {
    return [];
  }
  return [...units.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
}

export function buildOrganization(
  input: SpatialOrganizationInput,
): SpatialOrganizationResult {
  const partialReasons = new Set<SpatialPartialReason>();
  const units = unitsFrom(input.scope, input.geometry, input.topology);
  if (units.length === 0) {
    return {
      organization: { groups: [], relations: [] },
      partialReasons: [],
    };
  }

  const maxGroups = Math.max(0, input.limits.maxGraphNodes);
  const maxMembers = Math.max(0, input.limits.maxElements);
  const maxRelations = Math.max(0, input.limits.maxRelationCandidates);

  const bySpace = new Map<string, OrganizationUnit[]>();
  for (const unit of units) {
    const spaceId = unit.spaceId === "" ? input.scope.spaceId : unit.spaceId;
    const members = bySpace.get(spaceId) ?? [];
    members.push(unit);
    bySpace.set(spaceId, members);
  }

  const groups: SpatialOrganizationGroup[] = [];
  const relations: SpatialRelationRecord[] = [];
  const spaceGroupBySpace = new Map<string, string>();
  const unitSpaceGroup = new Map<string, string>();
  for (const [spaceId, members] of [...bySpace.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0,
  )) {
    if (groups.length >= maxGroups) {
      partialReasons.add("budget");
      break;
    }
    const groupId = `group:space:${spaceId}`;
    spaceGroupBySpace.set(spaceId, groupId);
    const memberIds = members
      .slice(0, maxMembers)
      .map((member) => member.id);
    if (members.length > memberIds.length) {
      partialReasons.add("budget");
    }
    groups.push({
      id: groupId,
      level: "structure",
      memberIds,
      memberCount: memberIds.length,
      note: `declared space ${spaceId}`,
    });
    for (const memberId of memberIds) {
      unitSpaceGroup.set(memberId, groupId);
      if (relations.length >= maxRelations) {
        partialReasons.add("budget");
        break;
      }
      relations.push({
        id: `relation:part_of:${memberId}:${groupId}`,
        kind: "part_of",
        from: memberId,
        to: groupId,
        assessment: "supported",
        version: input.scope.sourceEpoch,
      });
    }
  }

  // Explicit transitions can join declared spaces into a larger structure.
  const spaceAdjacency = new Map<string, Set<string>>();
  for (const groupId of spaceGroupBySpace.values()) {
    spaceAdjacency.set(groupId, new Set());
  }
  for (const edge of input.topology?.edges ?? []) {
    if (edge.relation !== "transition_link") {
      continue;
    }
    const fromGroup = unitSpaceGroup.get(edge.from);
    const toGroup = unitSpaceGroup.get(edge.to);
    if (fromGroup === undefined || toGroup === undefined || fromGroup === toGroup) {
      continue;
    }
    spaceAdjacency.get(fromGroup)?.add(toGroup);
    spaceAdjacency.get(toGroup)?.add(fromGroup);
  }

  const seen = new Set<string>();
  let componentIndex = 0;
  for (const start of [...spaceAdjacency.keys()].sort()) {
    if (seen.has(start) || (spaceAdjacency.get(start)?.size ?? 0) === 0) {
      continue;
    }
    const queue = [start];
    const component: string[] = [];
    seen.add(start);
    while (queue.length > 0) {
      const current = queue.shift()!;
      component.push(current);
      for (const neighbor of spaceAdjacency.get(current) ?? []) {
        if (!seen.has(neighbor)) {
          seen.add(neighbor);
          queue.push(neighbor);
        }
      }
    }
    if (component.length < 2 || groups.length >= maxGroups) {
      if (component.length >= 2) {
        partialReasons.add("budget");
      }
      continue;
    }
    componentIndex += 1;
    const groupId = `group:transition-component:${componentIndex}`;
    const memberIds = component.slice(0, maxMembers);
    if (component.length > memberIds.length) {
      partialReasons.add("budget");
    }
    groups.push({
      id: groupId,
      level: "overview",
      memberIds,
      memberCount: memberIds.length,
      note: "spaces joined by explicit transition links",
    });
    for (const memberId of memberIds) {
      if (relations.length >= maxRelations) {
        partialReasons.add("budget");
        break;
      }
      const spaceGroupIndex = groups.findIndex(
        (group) => group.id === memberId,
      );
      if (spaceGroupIndex >= 0) {
        groups[spaceGroupIndex] = {
          ...groups[spaceGroupIndex]!,
          parentId: groupId,
        };
      }
      relations.push({
        id: `relation:part_of:${memberId}:${groupId}`,
        kind: "part_of",
        from: memberId,
        to: groupId,
        assessment: "supported",
        version: input.scope.sourceEpoch,
      });
    }
  }

  return {
    organization: { groups, relations },
    partialReasons: [...partialReasons],
  };
}

/**
 * Internal bounded grid traversal shared by the Grid2D, Voxel3D and Layered
 * analyzers.
 *
 * This is not a universal spatial entry point: callers must already have
 * selected the representation-specific analyzer. The kernel only walks a
 * bounded cell snapshot. 2D and 3D pass adjacency and dimensions explicitly;
 * a 2D analysis never invents a third axis. Unknown cells are neither free nor
 * walls, and window edges are not walls.
 */

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialDependencyRef,
  SpatialElementState,
  SpatialFrame,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialBounds,
  SpatialCoverageGapReason,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type { SpatialElementFact } from "@ludensagent/cognitive-resources/spatial/contracts/facts";
import type {
  SpatialBoundary,
  SpatialBoundaryDirection,
  SpatialElementSpan,
  SpatialGeometryView,
  SpatialMeasurement,
  SpatialRegionSummary,
  SpatialTopologyEdge,
  SpatialTopologyNode,
  SpatialUnknownArea,
  SpatialUnknownSeam,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialAnalysisInput,
  SpatialAnalysisOutput,
} from "@ludensagent/cognitive-resources/spatial/analysis/types";
import {
  resolveConnectionDirection,
} from "@ludensagent/cognitive-resources/spatial/analysis/direction";
import {
  baseDependencies,
  completionOf,
  coverageDependencies,
  coverageGapReason,
  frameSpacing,
  partitionDependencies,
  unknownDependencies,
} from "@ludensagent/cognitive-resources/spatial/analysis/common";

interface CellFact {
  readonly coords: readonly number[];
  readonly state: SpatialElementState;
  readonly partitionId: string;
}

type Classification = "free" | "blocked" | "unknown";

interface Direction {
  readonly axis: number;
  readonly delta: -1 | 1;
  readonly name: SpatialBoundaryDirection;
}

const DIRECTIONS_BY_DIMENSION: Readonly<Record<number, readonly Direction[]>> = {
  2: [
    { axis: 0, delta: -1, name: "min-x" },
    { axis: 0, delta: 1, name: "max-x" },
    { axis: 1, delta: -1, name: "min-y" },
    { axis: 1, delta: 1, name: "max-y" },
  ],
  3: [
    { axis: 0, delta: -1, name: "min-x" },
    { axis: 0, delta: 1, name: "max-x" },
    { axis: 1, delta: -1, name: "min-y" },
    { axis: 1, delta: 1, name: "max-y" },
    { axis: 2, delta: -1, name: "min-z" },
    { axis: 2, delta: 1, name: "max-z" },
  ],
};

function classify(state: SpatialElementState): Classification {
  if (state === "empty") {
    return "free";
  }
  if (state === "occupied" || state === "present") {
    return "blocked";
  }
  return "unknown";
}

function keyOf(coords: readonly number[]): string {
  return coords.join(",");
}

function compareCoords(
  left: readonly number[],
  right: readonly number[],
): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return left[index]! - right[index]!;
    }
  }
  return 0;
}
// Coords in one analysis always share a dimension; equal coords are merged
// into one map entry, so the fallback above is only a total-order guard.

function neighbor(
  coords: readonly number[],
  direction: Direction,
): number[] {
  const next = [...coords];
  next[direction.axis] = next[direction.axis]! + direction.delta;
  return next;
}

function compressSpans(
  cells: readonly CellFact[],
  dimensions: number,
): SpatialElementSpan[] {
  const axis = dimensions - 1;
  const groups = new Map<string, { fixed: number[]; values: number[] }>();
  for (const cell of cells) {
    const fixed = cell.coords.slice(0, axis);
    const group = groups.get(keyOf(fixed));
    if (group === undefined) {
      groups.set(keyOf(fixed), {
        fixed,
        values: [cell.coords[axis]!],
      });
    } else {
      group.values.push(cell.coords[axis]!);
    }
  }
  const spans: SpatialElementSpan[] = [];
  for (const group of [...groups.values()].sort((left, right) =>
    compareCoords(left.fixed, right.fixed),
  )) {
    group.values.sort((left, right) => left - right);
    let from = group.values[0]!;
    let to = from;
    for (const value of group.values.slice(1)) {
      if (value === to + 1) {
        to = value;
        continue;
      }
      spans.push(spanOf(axis, group.fixed, from, to));
      from = value;
      to = value;
    }
    spans.push(spanOf(axis, group.fixed, from, to));
  }
  return spans;
}

function spanOf(
  axis: number,
  fixed: readonly number[],
  from: number,
  to: number,
): SpatialElementSpan {
  return {
    axis,
    offset: fixed[0] ?? 0,
    from,
    to,
    ...(fixed.length > 1 ? { fixed } : {}),
  };
}

function pointSpan(
  coords: readonly number[],
  axis: number,
): SpatialElementSpan {
  const fixed = coords.filter((_value, index) => index !== axis);
  return {
    axis,
    offset: fixed[0] ?? 0,
    from: coords[axis]!,
    to: coords[axis]!,
    ...(fixed.length > 0 ? { fixed } : {}),
  };
}

function boundsFor(
  cells: readonly CellFact[],
  frame: SpatialFrame,
  scope: SpatialScope,
  dimensions: number,
): SpatialBounds | undefined {
  if (frame.kind === "topology") {
    return undefined;
  }
  const min = Array.from({ length: dimensions }, () => Number.POSITIVE_INFINITY);
  const max = Array.from({ length: dimensions }, () => Number.NEGATIVE_INFINITY);
  for (const cell of cells) {
    for (let axis = 0; axis < dimensions; axis += 1) {
      min[axis] = Math.min(min[axis]!, cell.coords[axis]!);
      max[axis] = Math.max(max[axis]!, cell.coords[axis]!);
    }
  }
  if (dimensions === 2) {
    return {
      kind: "bounds-2d",
      frameRef: scope.frameRef,
      min: [min[0]!, min[1]!],
      max: [max[0]!, max[1]!],
    };
  }
  return {
    kind: "bounds-3d",
    frameRef: scope.frameRef,
    min: [min[0]!, min[1]!, min[2]!],
    max: [max[0]!, max[1]!, max[2]!],
  };
}

function measurementsFor(
  region: SpatialRegionSummary,
  frame: SpatialFrame,
  scope: SpatialScope,
): readonly SpatialMeasurement[] {
  if (region.bounds === undefined) {
    return [];
  }
  const unit = frame.unit ?? "cell";
  const { min, max } = region.bounds;
  return min.map((value, axis) => ({
    id: `${region.id}:extent:${axis}`,
    kind: "extent" as const,
    value: ((max[axis] ?? value) - value + 1) * frameSpacing(frame, axis),
    unit,
    frameRef: scope.frameRef,
    ...(frame.accuracy === undefined ? {} : { accuracy: frame.accuracy }),
  }));
}

export function analyzeGridCells(
  input: SpatialAnalysisInput,
  dimensions: 2 | 3,
  algorithmId: string,
): SpatialAnalysisOutput {
  const cells = new Map<string, CellFact>();
  for (const element of input.snapshot.elements) {
    if (element.coordinates.length !== dimensions) {
      continue;
    }
    cells.set(keyOf(element.coordinates), {
      coords: element.coordinates,
      state: element.state,
      partitionId: element.partitionId,
    });
  }
  const sortedKeys = [...cells.keys()].sort((left, right) =>
    compareCoords(
      cells.get(left)!.coords,
      cells.get(right)!.coords,
    ),
  );
  const directions = DIRECTIONS_BY_DIMENSION[dimensions]!;
  const labels = new Map<string, number>();
  const regionCells = new Map<number, CellFact[]>();
  let nextLabel = 0;
  for (const startKey of sortedKeys) {
    if (labels.has(startKey) || classify(cells.get(startKey)!.state) !== "free") {
      continue;
    }
    const label = nextLabel;
    nextLabel += 1;
    labels.set(startKey, label);
    const queue = [cells.get(startKey)!];
    const members: CellFact[] = [];
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index]!;
      members.push(current);
      for (const direction of directions) {
        const coords = neighbor(current.coords, direction);
        const next = cells.get(keyOf(coords));
        if (
          next === undefined ||
          labels.has(keyOf(next.coords)) ||
          classify(next.state) !== "free"
        ) {
          continue;
        }
        labels.set(keyOf(next.coords), label);
        queue.push(next);
      }
    }
    regionCells.set(label, members);
  }

  const maxRegions = Math.max(0, input.limits.maxGraphNodes);
  const regionEntries = [...regionCells.entries()].sort(
    (left, right) => left[0] - right[0],
  );
  const keptRegions = regionEntries.slice(0, maxRegions);
  const regionBudgetTruncated = regionEntries.length > keptRegions.length;

  const regions: SpatialRegionSummary[] = keptRegions.map(([label, members]) => {
    const bounds = boundsFor(members, input.frame, input.scope, dimensions);
    return {
      id: `region:${label}`,
      label,
      kind: "free",
      spaceId: input.scope.spaceId,
      partitionIds: [...new Set(members.map((cell) => cell.partitionId))].sort(),
      elementCount: members.length,
      spans: compressSpans(members, dimensions),
      ...(bounds === undefined ? {} : { bounds }),
      connectedComponentId: `region:${label}`,
    };
  });

  const partitionRegions = new Map<string, Set<string>>();
  const regionMembers = new Map<string, readonly CellFact[]>();
  for (const [label, members] of keptRegions) {
    const regionId = `region:${label}`;
    regionMembers.set(regionId, members);
    for (const partitionId of new Set(
      members.map((member) => member.partitionId),
    )) {
      const ids = partitionRegions.get(partitionId) ?? new Set<string>();
      ids.add(regionId);
      partitionRegions.set(partitionId, ids);
    }
  }
  function spanCovers(
    span: SpatialBoundary["spans"][number],
    coords: readonly number[],
  ): boolean {
    const value = coords[span.axis];
    if (
      value === undefined ||
      value < span.from ||
      value > span.to
    ) {
      return false;
    }
    // `offset` is the documented 2D convenience copy of the fixed
    // coordinate. Prefer `fixed`; for a 2D span reconstruct the fixed axis
    // from `offset`. A 3D span without `fixed` is not disambiguable.
    const effectiveFixed =
      span.fixed ??
      (coords.length === 2 ? [span.offset] : undefined);
    if (effectiveFixed === undefined) {
      return false;
    }
    const otherAxes = coords.filter(
      (_entry, index) => index !== span.axis,
    );
    return (
      otherAxes.length === effectiveFixed.length &&
      otherAxes.every(
        (other, index) => other === effectiveFixed[index],
      )
    );
  }
  function resolveRegion(
    partitionId: string,
    spans: readonly SpatialBoundary["spans"][number][],
  ): string | undefined {
    const candidates = partitionRegions.get(partitionId);
    if (candidates === undefined) {
      return undefined;
    }
    if (candidates.size === 1) {
      const only = [...candidates][0]!;
      if (spans.length === 0) {
        return only;
      }
      const members = regionMembers.get(only) ?? [];
      return members.some((member) =>
        spans.some((span) => spanCovers(span, member.coords)),
      )
        ? only
        : undefined;
    }
    if (spans.length === 0) {
      return undefined;
    }
    const matched = new Set<string>();
    for (const regionId of candidates) {
      const members = regionMembers.get(regionId) ?? [];
      if (
        members.some((member) =>
          spans.some((span) => spanCovers(span, member.coords)),
        )
      ) {
        matched.add(regionId);
      }
    }
    return matched.size === 1 ? [...matched][0] : undefined;
  }
  const partitionVersions = new Map(
    input.snapshot.partitions.map((partition) => [
      partition.partitionId,
      partition.version,
    ]),
  );

  const boundaryKeys = new Map<string, SpatialBoundary>();
  let boundarySpanCount = 0;
  let windowEdge = false;
  let boundariesTruncated = false;
  outer: for (const cell of cells.values()) {
    if (classify(cell.state) !== "free") {
      continue;
    }
    for (const direction of directions) {
      if (boundarySpanCount >= input.limits.maxElements) {
        boundariesTruncated = true;
        break outer;
      }
      const coords = neighbor(cell.coords, direction);
      const next = cells.get(keyOf(coords));
      if (next === undefined) {
        windowEdge = true;
        continue;
      }
      if (classify(next.state) !== "blocked") {
        // An unknown neighbour is not a wall; it is represented as an
        // unknown seam below, never as a boundary of free space.
        continue;
      }
      const key = `${cell.partitionId}\u0000${direction.name}\u0000${next.partitionId}`;
      const existing = boundaryKeys.get(key);
      const span = pointSpan(cell.coords, direction.axis);
      boundarySpanCount += 1;
      if (existing === undefined) {
        boundaryKeys.set(key, {
          id: `boundary:${boundaryKeys.size}`,
          partitionId: cell.partitionId,
          direction: direction.name,
          spans: [span],
          ...(next.partitionId === cell.partitionId
            ? {}
            : { targetPartitionId: next.partitionId }),
          ...(partitionVersions.get(cell.partitionId) === undefined
            ? {}
            : { version: partitionVersions.get(cell.partitionId)! }),
        });
      } else {
        boundaryKeys.set(key, {
          ...existing,
          spans: [...existing.spans, span],
        });
      }
    }
  }
  const finalBoundaries = [...boundaryKeys.values()];

  const unknownGroups = new Map<
    string,
    { partitionId: string; reason: SpatialCoverageGapReason; count: number }
  >();
  const seamKeys = new Set<string>();
  const unknownSeams: SpatialUnknownSeam[] = [];
  for (const cell of cells.values()) {
    if (classify(cell.state) === "unknown") {
      const reason = coverageGapReason(cell.state);
      const key = `${cell.partitionId}\u0000${reason}`;
      const group = unknownGroups.get(key);
      if (group === undefined) {
        unknownGroups.set(key, {
          partitionId: cell.partitionId,
          reason,
          count: 1,
        });
      } else {
        group.count += 1;
      }
    }
    if (classify(cell.state) !== "free") {
      continue;
    }
    for (const direction of directions) {
      const next = cells.get(keyOf(neighbor(cell.coords, direction)));
      if (next === undefined || classify(next.state) !== "unknown") {
        continue;
      }
      const reason = coverageGapReason(next.state);
      const key = `${cell.partitionId}\u0000${next.partitionId}\u0000${direction.name}\u0000${reason}`;
      if (seamKeys.has(key)) {
        continue;
      }
      seamKeys.add(key);
      unknownSeams.push({
        id: `seam:${unknownSeams.length}`,
        partitionId: cell.partitionId,
        neighborPartitionId: next.partitionId,
        direction: direction.name,
        reason,
      });
    }
  }

  const unknownAreas: SpatialUnknownArea[] = [...unknownGroups.values()].map(
    (group) => ({
      id: `unknown:${group.partitionId}:${group.reason}`,
      partitionIds: [group.partitionId],
      elementCount: group.count,
      reason: group.reason,
      boundary: "unread",
    }),
  );
  if (windowEdge) {
    unknownAreas.push({
      id: `unknown:window:${input.scope.spaceId}`,
      partitionIds: [
        ...new Set([...cells.values()].map((cell) => cell.partitionId)),
      ].sort(),
      elementCount: 0,
      reason: "window-outside",
      boundary: "window",
    });
  }

  const nodes: SpatialTopologyNode[] = regions.map((region) => ({
    id: region.id,
    spaceId: region.spaceId,
    regionId: region.id,
    kind: "region",
  }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const edges: SpatialTopologyEdge[] = [];
  let relationCandidates = 0;
  let edgeBudgetTruncated = false;
  for (const observed of input.snapshot.interfaces) {
    if (relationCandidates >= input.limits.maxRelationCandidates) {
      edgeBudgetTruncated = true;
      break;
    }
    relationCandidates += 1;
    const from = resolveRegion(observed.partitionId, observed.spans);
    if (from === undefined) {
      const neighbor =
        observed.targetPartitionId ?? observed.targetSpaceId;
      if (neighbor !== undefined) {
        unknownSeams.push({
          id: `seam:${observed.id}:source`,
          partitionId: observed.partitionId,
          neighborPartitionId: neighbor,
          direction: "topology",
          reason: "unobserved",
        });
      }
      continue;
    }
    let to: string | undefined;
    const crossesSpace =
      observed.targetSpaceId !== undefined &&
      observed.targetSpaceId !== input.scope.spaceId;
    if (crossesSpace) {
      // A target partition id is local to the other space. Never resolve it
      // against the current space's partition table.
      to = `space:${observed.targetSpaceId}`;
    } else if (observed.targetPartitionId !== undefined) {
      to = resolveRegion(observed.targetPartitionId, []);
    }
    if (to === undefined) {
      if (observed.targetPartitionId !== undefined) {
        unknownSeams.push({
          id: `seam:${observed.id}`,
          partitionId: observed.partitionId,
          neighborPartitionId: observed.targetPartitionId,
          direction: "topology",
          reason: "unobserved",
        });
      }
      continue;
    }
    if (!nodeIds.has(to)) {
      if (nodes.length >= input.limits.maxGraphNodes) {
        edgeBudgetTruncated = true;
        continue;
      }
      nodeIds.add(to);
      nodes.push({
        id: to,
        spaceId:
          observed.targetSpaceId ?? input.scope.spaceId,
        kind: "space",
      });
    }
    if (to === from) {
      continue;
    }
    if (edges.length >= input.limits.maxGraphEdges) {
      edgeBudgetTruncated = true;
      break;
    }
    edges.push({
      id: `edge:${observed.id}`,
      from,
      to,
      relation:
        observed.kind === "transition-link"
          ? "transition_link"
          : "geometrically_connected",
      direction: resolveConnectionDirection(observed),
      candidate: false,
      location: observed.spans.map((span) => ({
        ...span,
      })),
      ...(observed.conditions === undefined
        ? {}
        : { conditions: observed.conditions }),
      ...(observed.evidence === undefined
        ? {}
        : { evidence: observed.evidence }),
    });
  }

  const evidence: EvidenceRef[] = input.snapshot.interfaces.flatMap(
    (observed) => observed.evidence ?? [],
  );
  const budgetTruncated =
    regionBudgetTruncated ||
    boundariesTruncated ||
    edgeBudgetTruncated;
  const { completion, partialReasons } = completionOf(
    input,
    budgetTruncated,
  );
  const assessment =
    completion === "complete" &&
    unknownSeams.length === 0 &&
    unknownAreas.length === 0 &&
    !windowEdge
      ? "supported"
      : "undetermined";

  const geometry: SpatialGeometryView | undefined =
    regions.length === 0 && finalBoundaries.length === 0 && unknownAreas.length === 0
      ? undefined
      : {
          representation: input.scope.representation,
          freeRegions: regions,
          boundaries: finalBoundaries,
          unknowns: unknownAreas,
          measurements: regions.flatMap((region) =>
            measurementsFor(region, input.frame, input.scope),
          ),
        };

  const dependencies: SpatialDependencyRef[] = [
    ...baseDependencies(input, algorithmId),
    ...partitionDependencies(input),
    ...coverageDependencies(input),
    ...unknownDependencies(input, unknownAreas),
  ];
  if (windowEdge) {
    dependencies.push({
      kind: "unknown-range",
      id: `window:${input.scope.spaceId}`,
      version: input.snapshot.revision,
      spaceId: input.scope.spaceId,
    });
  }

  return {
    completion,
    ...(partialReasons.length === 0 ? {} : { partialReasons }),
    ...(geometry === undefined ? {} : { geometry }),
    topology: {
      nodes,
      edges,
      unknownSeams,
    },
    unknowns: unknownAreas,
    dependencies,
    assessment,
    evidence,
    supportedViews: ["geometry", "topology"],
    graphNodes: nodes.length,
    graphEdges: edges.length,
    relationCandidates,
  };
}

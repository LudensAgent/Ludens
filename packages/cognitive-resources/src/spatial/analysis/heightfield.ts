/**
 * Heightfield analyzer.
 *
 * A heightfield describes observed surface samples on a planar coordinate
 * system. A single height per cell never proves that no cave, room or shaft
 * exists below the surface, so this analyzer reports surface regions, height
 * ranges and slopes only. It does not produce free-space regions or walls.
 */

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialBounds,
  SpatialDependencyRef,
  SpatialFrame,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialBoundary,
  SpatialGeometryView,
  SpatialMeasurement,
  SpatialSurfaceSummary,
  SpatialTopologyEdge,
  SpatialTopologyNode,
  SpatialUnknownArea,
  SpatialUnknownSeam,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialElementFact,
} from "@ludensagent/cognitive-resources/spatial/contracts/facts";
import type {
  SpatialAnalysisInput,
  SpatialAnalysisOutput,
} from "@ludensagent/cognitive-resources/spatial/analysis/types";
import {
  baseDependencies,
  completionOf,
  coverageDependencies,
  coverageGapReason,
  frameSpacing,
  partitionDependencies,
  unknownDependencies,
} from "@ludensagent/cognitive-resources/spatial/analysis/common";
import {
  resolveConnectionDirection,
} from "@ludensagent/cognitive-resources/spatial/analysis/direction";

export const HEIGHTFIELD_ALGORITHM_ID = "spatial-heightfield-analysis";

interface SurfaceSample {
  readonly x: number;
  readonly y: number;
  readonly height: number;
  readonly partitionId: string;
}

const NEIGHBORS: readonly (readonly [number, number])[] = [
  [0, -1],
  [0, 1],
  [-1, 0],
  [1, 0],
] as const;

function sampleKey(x: number, y: number): string {
  return `${x},${y}`;
}

function isObservedSurface(element: SpatialElementFact): boolean {
  return (
    element.height !== undefined &&
    element.state !== "unknown" &&
    element.state !== "not-resident" &&
    element.state !== "unreadable" &&
    element.state !== "unscanned" &&
    element.state !== "partial"
  );
}

function boundsFor(
  samples: readonly SurfaceSample[],
  frame: SpatialFrame,
  scope: SpatialScope,
): SpatialBounds | undefined {
  if (frame.kind === "topology") {
    return undefined;
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const sample of samples) {
    minX = Math.min(minX, sample.x);
    minY = Math.min(minY, sample.y);
    maxX = Math.max(maxX, sample.x);
    maxY = Math.max(maxY, sample.y);
  }
  return {
    kind: "bounds-2d",
    frameRef: scope.frameRef,
    min: [minX, minY],
    max: [maxX, maxY],
  };
}

export function analyzeHeightfield(
  input: SpatialAnalysisInput,
): SpatialAnalysisOutput {
  const samples = new Map<string, SurfaceSample>();
  const missing = new Map<
    string,
    { partitionId: string; reason: SpatialUnknownArea["reason"]; count: number }
  >();
  for (const element of input.snapshot.elements) {
    if (element.coordinates.length !== 2) {
      continue;
    }
    const x = element.coordinates[0]!;
    const y = element.coordinates[1]!;
    if (!isObservedSurface(element)) {
      const reason = coverageGapReason(element.state);
      const key = `${element.partitionId}\u0000${reason}`;
      const group = missing.get(key);
      if (group === undefined) {
        missing.set(key, {
          partitionId: element.partitionId,
          reason,
          count: 1,
        });
      } else {
        group.count += 1;
      }
      continue;
    }
    samples.set(sampleKey(x, y), {
      x,
      y,
      height: element.height!,
      partitionId: element.partitionId,
    });
  }

  const labels = new Map<string, number>();
  const components: SurfaceSample[][] = [];
  const keys = [...samples.keys()].sort();
  for (const startKey of keys) {
    if (labels.has(startKey)) {
      continue;
    }
    const label = components.length;
    const queue = [samples.get(startKey)!];
    labels.set(startKey, label);
    const members: SurfaceSample[] = [];
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index]!;
      members.push(current);
      for (const [dx, dy] of NEIGHBORS) {
        const key = sampleKey(current.x + dx, current.y + dy);
        if (labels.has(key)) {
          continue;
        }
        const next = samples.get(key);
        if (next === undefined) {
          continue;
        }
        labels.set(key, label);
        queue.push(next);
      }
    }
    components.push(members);
  }

  const maxSurfaces = Math.max(0, input.limits.maxGraphNodes);
  const kept = components.slice(0, maxSurfaces);
  const budgetTruncated = components.length > kept.length;

  const surfaces: SpatialSurfaceSummary[] = kept.map((members, index) => {
    const heights = members.map((member) => member.height);
    const bounds = boundsFor(members, input.frame, input.scope);
    const partitionIds = [...new Set(members.map((member) => member.partitionId))].sort();
    const localSlopes: number[] = [];
    for (const member of members) {
      for (const [dx, dy] of NEIGHBORS) {
        const next = samples.get(sampleKey(member.x + dx, member.y + dy));
        if (next === undefined) {
          continue;
        }
        const axis = dx !== 0 ? 0 : 1;
        localSlopes.push(
          Math.abs(next.height - member.height) /
            frameSpacing(input.frame, axis),
        );
      }
    }
    const minHeight = heights.reduce(
      (min, height) => Math.min(min, height),
      Number.POSITIVE_INFINITY,
    );
    const maxHeight = heights.reduce(
      (max, height) => Math.max(max, height),
      Number.NEGATIVE_INFINITY,
    );
    const minSlope = localSlopes.reduce(
      (min, slope) => Math.min(min, slope),
      Number.POSITIVE_INFINITY,
    );
    const maxSlope = localSlopes.reduce(
      (max, slope) => Math.max(max, slope),
      Number.NEGATIVE_INFINITY,
    );
    return {
      id: `surface:${index}`,
      spaceId: input.scope.spaceId,
      partitionIds,
      elementCount: members.length,
      minHeight,
      maxHeight,
      meanHeight:
        heights.reduce((sum, height) => sum + height, 0) / heights.length,
      ...(localSlopes.length === 0 ? {} : { minSlope, maxSlope }),
      ...(bounds === undefined ? {} : { bounds }),
    };
  });

  const unknownAreas: SpatialUnknownArea[] = [
    ...[...missing.values()].map((group) => ({
      id: `unknown:${group.partitionId}:${group.reason}`,
      partitionIds: [group.partitionId],
      elementCount: group.count,
      reason: group.reason,
      boundary: "unread" as const,
    })),
  ];
  const unit = input.frame.unit ?? "cell";
  const measurements: SpatialMeasurement[] = [];
  for (const surface of surfaces) {
    if (surface.bounds !== undefined) {
      surface.bounds.min.forEach((value, axis) => {
        measurements.push({
          id: `${surface.id}:extent:${axis}`,
          kind: "extent",
          value:
            (surface.bounds!.max[axis]! - value + 1) *
            frameSpacing(input.frame, axis),
          unit,
          frameRef: input.scope.frameRef,
          ...(input.frame.accuracy === undefined
            ? {}
            : { accuracy: input.frame.accuracy }),
        });
      });
    }
    measurements.push({
      id: `${surface.id}:height-range`,
      kind: "height",
      value: surface.maxHeight - surface.minHeight,
      unit,
      frameRef: input.scope.frameRef,
      ...(input.frame.accuracy === undefined
        ? {}
        : { accuracy: input.frame.accuracy }),
    });
    if (surface.maxSlope !== undefined) {
      measurements.push({
        id: `${surface.id}:slope`,
        kind: "slope",
        value: surface.maxSlope,
        unit: `${unit}/${unit}`,
        frameRef: input.scope.frameRef,
        ...(input.frame.accuracy === undefined
          ? {}
          : { accuracy: input.frame.accuracy }),
      });
    }
  }

  const nodes: SpatialTopologyNode[] = surfaces.map((surface) => ({
    id: surface.id,
    spaceId: surface.spaceId,
    regionId: surface.id,
    kind: "region",
  }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const partitionSurfaces = new Map<string, Set<string>>();
  const surfaceMembers = new Map<string, readonly SurfaceSample[]>();
  kept.forEach((members, index) => {
    const surfaceId = `surface:${index}`;
    surfaceMembers.set(surfaceId, members);
    for (const partitionId of new Set(
      members.map((member) => member.partitionId),
    )) {
      const ids = partitionSurfaces.get(partitionId) ?? new Set<string>();
      ids.add(surfaceId);
      partitionSurfaces.set(partitionId, ids);
    }
  });
  function spanCovers(
    span: SpatialBoundary["spans"][number],
    sample: SurfaceSample,
  ): boolean {
    const coords = [sample.x, sample.y];
    const value = coords[span.axis];
    if (
      value === undefined ||
      value < span.from ||
      value > span.to
    ) {
      return false;
    }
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
  function resolveSurface(
    partitionId: string,
    spans: readonly SpatialBoundary["spans"][number][],
  ): string | undefined {
    const candidates = partitionSurfaces.get(partitionId);
    if (candidates === undefined) {
      return undefined;
    }
    if (candidates.size === 1) {
      const only = [...candidates][0]!;
      if (spans.length === 0) {
        return only;
      }
      const members = surfaceMembers.get(only) ?? [];
      return members.some((member) =>
        spans.some((span) => spanCovers(span, member)),
      )
        ? only
        : undefined;
    }
    if (spans.length === 0) {
      return undefined;
    }
    const matched = new Set<string>();
    for (const surfaceId of candidates) {
      const members = surfaceMembers.get(surfaceId) ?? [];
      if (
        members.some((member) =>
          spans.some((span) => spanCovers(span, member)),
        )
      ) {
        matched.add(surfaceId);
      }
    }
    return matched.size === 1 ? [...matched][0] : undefined;
  }
  const edges: SpatialTopologyEdge[] = [];
  const unknownSeams: SpatialUnknownSeam[] = [];
  let relationCandidates = 0;
  let edgeBudgetTruncated = false;
  for (const observed of input.snapshot.interfaces) {
    if (relationCandidates >= input.limits.maxRelationCandidates) {
      edgeBudgetTruncated = true;
      break;
    }
    relationCandidates += 1;
    const from = resolveSurface(observed.partitionId, observed.spans);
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
      to = `space:${observed.targetSpaceId}`;
    } else if (observed.targetPartitionId !== undefined) {
      to = resolveSurface(observed.targetPartitionId, []);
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
        spaceId: observed.targetSpaceId ?? input.scope.spaceId,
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
      ...(observed.conditions === undefined
        ? {}
        : { conditions: observed.conditions }),
      ...(observed.evidence === undefined
        ? {}
        : { evidence: observed.evidence }),
    });
  }

  const { completion, partialReasons } = completionOf(
    input,
    budgetTruncated || edgeBudgetTruncated,
  );
  const assessment =
    completion === "complete" &&
    unknownAreas.length === 0 &&
    unknownSeams.length === 0
      ? "supported"
      : "undetermined";
  const evidence: EvidenceRef[] = input.snapshot.interfaces.flatMap(
    (observed) => observed.evidence ?? [],
  );
  const dependencies: SpatialDependencyRef[] = [
    ...baseDependencies(input, HEIGHTFIELD_ALGORITHM_ID),
    ...partitionDependencies(input),
    ...coverageDependencies(input),
    ...unknownDependencies(input, unknownAreas),
  ];
  const geometry: SpatialGeometryView | undefined =
    surfaces.length === 0 && unknownAreas.length === 0
      ? undefined
      : {
          representation: input.scope.representation,
          freeRegions: [],
          boundaries: [],
          unknowns: unknownAreas,
          surfaces,
          measurements,
        };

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

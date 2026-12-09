/**
 * Native-geometry / object-based analyzer.
 *
 * It consumes native object references and optional backend-declared bounds.
 * It never rasterises objects into cells, never invents a grid, and never
 * computes a geometric predicate the backend did not expose. Topology comes
 * only from explicit observed interfaces.
 */

import type {
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialBounds,
  SpatialDependencyRef,
  SpatialElementState,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialElementSpan,
  SpatialGeometryView,
  SpatialMeasurement,
  SpatialObjectState,
  SpatialObjectSummary,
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
  baseDependencies,
  completionOf,
  coverageDependencies,
  coverageGapReason,
  partitionDependencies,
  unknownDependencies,
} from "@ludensagent/cognitive-resources/spatial/analysis/common";
import {
  resolveConnectionDirection,
} from "@ludensagent/cognitive-resources/spatial/analysis/direction";

export const NATIVE_GEOMETRY_ALGORITHM_ID = "spatial-native-geometry-analysis";

function objectState(state: SpatialElementState): SpatialObjectState {
  switch (state) {
    case "present":
    case "occupied":
      return "present";
    case "empty":
      return "absent";
    case "unknown":
    case "partial":
      return "unknown";
    default:
      return "unavailable";
  }
}

interface ObjectAccumulator {
  readonly id: string;
  state: "present" | "absent";
  /** Partitions where the object was observed present. */
  readonly presentPartitions: Set<string>;
  /** Partitions where the object was observed absent. */
  readonly absentPartitions: Set<string>;
  nativeRef?: ResourceRef;
  nativeKind?: string;
  bounds?: SpatialBounds;
}

function objectIdOf(element: {
  readonly partitionId: string;
  readonly nativeRef?: ResourceRef;
}): string {
  return element.nativeRef?.resourceId ?? element.partitionId;
}

function boundsCoverSpan(
  bounds: SpatialBounds | undefined,
  span: SpatialElementSpan,
): boolean {
  if (bounds === undefined) {
    return false;
  }
  const min = bounds.min[span.axis];
  const max = bounds.max[span.axis];
  if (min === undefined || max === undefined) {
    return false;
  }
  if (span.to < min || span.from > max) {
    return false;
  }
  const effectiveFixed =
    span.fixed ??
    (bounds.min.length === 2 ? [span.offset] : undefined);
  if (effectiveFixed === undefined) {
    return false;
  }
  const otherAxes = bounds.min
    .map((_value, axis) => axis)
    .filter((axis) => axis !== span.axis);
  if (effectiveFixed.length !== otherAxes.length) {
    return false;
  }
  return effectiveFixed.every((value, index) => {
    const axis = otherAxes[index]!;
    return value >= bounds.min[axis]! && value <= bounds.max[axis]!;
  });
}

export function analyzeNativeGeometry(
  input: SpatialAnalysisInput,
): SpatialAnalysisOutput {
  const grouped = new Map<string, ObjectAccumulator>();
  const unknownGroups = new Map<
    string,
    { partitionId: string; reason: SpatialUnknownArea["reason"]; count: number }
  >();
  for (const element of input.snapshot.elements) {
    const state = objectState(element.state);
    if (state === "unknown" || state === "unavailable") {
      const reason = coverageGapReason(element.state);
      const key = `${element.partitionId}\u0000${reason}`;
      const group = unknownGroups.get(key);
      if (group === undefined) {
        unknownGroups.set(key, {
          partitionId: element.partitionId,
          reason,
          count: 1,
        });
      } else {
        group.count += 1;
      }
      continue;
    }
    const id = objectIdOf(element);
    const existing = grouped.get(id);
    if (existing === undefined) {
      grouped.set(id, {
        id,
        state,
        presentPartitions:
          state === "present"
            ? new Set([element.partitionId])
            : new Set(),
        absentPartitions:
          state === "absent"
            ? new Set([element.partitionId])
            : new Set(),
        ...(element.nativeRef === undefined
          ? {}
          : { nativeRef: element.nativeRef }),
        ...(element.nativeKind === undefined
          ? {}
          : { nativeKind: element.nativeKind }),
        ...(element.bounds === undefined ? {} : { bounds: element.bounds }),
      });
      continue;
    }
    if (state === "present") {
      existing.state = "present";
      existing.presentPartitions.add(element.partitionId);
    } else {
      existing.absentPartitions.add(element.partitionId);
    }
    if (existing.nativeRef === undefined && element.nativeRef !== undefined) {
      existing.nativeRef = element.nativeRef;
    }
    if (existing.nativeKind === undefined && element.nativeKind !== undefined) {
      existing.nativeKind = element.nativeKind;
    }
    if (existing.bounds === undefined && element.bounds !== undefined) {
      existing.bounds = element.bounds;
    }
  }
  const objects = new Map<string, SpatialObjectSummary>();
  for (const accumulated of grouped.values()) {
    objects.set(accumulated.id, {
      id: accumulated.id,
      spaceId: input.scope.spaceId,
      ...(accumulated.nativeRef === undefined
        ? {}
        : { nativeRef: accumulated.nativeRef }),
      ...(accumulated.nativeKind === undefined
        ? {}
        : { nativeKind: accumulated.nativeKind }),
      state: accumulated.state,
      partitionIds: [
        ...(accumulated.state === "present"
          ? accumulated.presentPartitions
          : accumulated.absentPartitions),
      ].sort(),
      ...(accumulated.bounds === undefined
        ? {}
        : { bounds: accumulated.bounds }),
    });
  }

  const maxObjects = Math.max(0, input.limits.maxGraphNodes);
  const kept = [...objects.values()]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .slice(0, maxObjects);
  const objectBudgetTruncated = objects.size > kept.length;

  const unknownAreas: SpatialUnknownArea[] = [
    ...[...unknownGroups.values()].map((group) => ({
      id: `unknown:${group.partitionId}:${group.reason}`,
      partitionIds: [group.partitionId],
      elementCount: group.count,
      reason: group.reason,
      boundary: "unread" as const,
    })),
  ];

  const nodes: SpatialTopologyNode[] = kept
    .filter((object) => object.state === "present")
    .map((object) => ({
      id: object.id,
      spaceId: object.spaceId,
      regionId: object.id,
      kind: "region",
    }));
  const nodeIds = new Set(nodes.map((node) => node.id));
  const partitionObjects = new Map<string, Set<string>>();
  for (const object of kept) {
    if (object.state !== "present") {
      continue;
    }
    for (const partitionId of object.partitionIds) {
      const ids = partitionObjects.get(partitionId) ?? new Set<string>();
      ids.add(object.id);
      partitionObjects.set(partitionId, ids);
    }
  }
  function resolveObject(
    partitionId: string,
    spans: readonly SpatialElementSpan[],
  ): string | undefined {
    const candidates = partitionObjects.get(partitionId);
    if (candidates === undefined) {
      return undefined;
    }
    const present = [...candidates].filter((id) => nodeIds.has(id));
    if (present.length === 0) {
      return undefined;
    }
    if (present.length === 1) {
      if (spans.length === 0) {
        return present[0];
      }
      const bounds = objects.get(present[0]!)?.bounds;
      return spans.some((span) => boundsCoverSpan(bounds, span))
        ? present[0]
        : undefined;
    }
    if (spans.length === 0) {
      return undefined;
    }
    const matched = present.filter((id) => {
      const bounds = objects.get(id)?.bounds;
      return spans.some((span) => boundsCoverSpan(bounds, span));
    });
    return matched.length === 1 ? matched[0] : undefined;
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
    const from = resolveObject(observed.partitionId, observed.spans);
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
      // A target partition id is local to the other space; never resolve it
      // against the current space's partition table.
      to = `space:${observed.targetSpaceId}`;
    } else if (observed.targetPartitionId !== undefined) {
      to = resolveObject(observed.targetPartitionId, []);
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
      if (nodes.length >= maxObjects) {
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

  const unit = input.frame.unit ?? "unit";
  const measurements: SpatialMeasurement[] = [];
  if (input.frame.kind !== "topology") {
    for (const object of kept) {
      if (object.state !== "present" || object.bounds === undefined) {
        continue;
      }
      object.bounds.min.forEach((min, axis) => {
        measurements.push({
          id: `${object.id}:extent:${axis}`,
          kind: "extent",
          value: (object.bounds!.max[axis] ?? min) - min,
          unit,
          frameRef: input.scope.frameRef,
          ...(input.frame.accuracy === undefined
            ? {}
            : { accuracy: input.frame.accuracy }),
        });
      });
    }
  }

  const { completion, partialReasons } = completionOf(
    input,
    objectBudgetTruncated || edgeBudgetTruncated,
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
    ...baseDependencies(input, NATIVE_GEOMETRY_ALGORITHM_ID),
    ...partitionDependencies(input),
    ...coverageDependencies(input),
    ...unknownDependencies(input, unknownAreas),
  ];
  const geometry: SpatialGeometryView | undefined =
    kept.length === 0 && unknownAreas.length === 0
      ? undefined
      : {
          representation: input.scope.representation,
          freeRegions: [],
          boundaries: [],
          unknowns: unknownAreas,
          objects: kept,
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

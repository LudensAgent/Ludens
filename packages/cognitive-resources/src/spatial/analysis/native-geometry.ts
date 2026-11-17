/**
 * Native-geometry / object-based analyzer.
 *
 * It consumes native object references and optional backend-declared bounds.
 * It never rasterises objects into cells, never invents a grid, and never
 * computes a geometric predicate the backend did not expose. Topology comes
 * only from explicit observed interfaces.
 */

import type { EvidenceRef } from "@ludens/cognitive-resources/contracts";
import type {
  SpatialDependencyRef,
  SpatialElementState,
} from "@ludens/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialGeometryView,
  SpatialMeasurement,
  SpatialObjectState,
  SpatialObjectSummary,
  SpatialTopologyEdge,
  SpatialTopologyNode,
  SpatialUnknownArea,
  SpatialUnknownSeam,
} from "@ludens/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialAnalysisInput,
  SpatialAnalysisOutput,
} from "@ludens/cognitive-resources/spatial/analysis/types";
import {
  baseDependencies,
  completionOf,
  coverageGapReason,
  partitionDependencies,
  unknownDependencies,
} from "@ludens/cognitive-resources/spatial/analysis/common";
import {
  resolveConnectionDirection,
} from "@ludens/cognitive-resources/spatial/analysis/direction";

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

export function analyzeNativeGeometry(
  input: SpatialAnalysisInput,
): SpatialAnalysisOutput {
  const objects = new Map<string, SpatialObjectSummary>();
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
    objects.set(element.partitionId, {
      id: element.partitionId,
      spaceId: input.scope.spaceId,
      ...(element.nativeRef === undefined
        ? {}
        : { nativeRef: element.nativeRef }),
      ...(element.nativeKind === undefined
        ? {}
        : { nativeKind: element.nativeKind }),
      state,
      partitionIds: [element.partitionId],
      ...(element.bounds === undefined ? {} : { bounds: element.bounds }),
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
    if (!nodeIds.has(observed.partitionId)) {
      continue;
    }
    let to: string | undefined;
    if (
      observed.targetPartitionId !== undefined &&
      nodeIds.has(observed.targetPartitionId)
    ) {
      to = observed.targetPartitionId;
    } else if (
      observed.targetSpaceId !== undefined &&
      observed.targetSpaceId !== input.scope.spaceId
    ) {
      to = `space:${observed.targetSpaceId}`;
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
    if (edges.length >= input.limits.maxGraphEdges) {
      edgeBudgetTruncated = true;
      break;
    }
    edges.push({
      id: `edge:${observed.id}`,
      from: observed.partitionId,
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

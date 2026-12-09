/**
 * Layered analyzer: one layer of a layered/2.5D space.
 *
 * Layer-local geometry uses the same bounded 2D traversal, but a connection to
 * another layer is accepted only when the backend declares an explicit
 * transition-link. A cross-layer opening or proximity is preserved as an
 * unsupported seam, never auto-merged by equal planar coordinates.
 */

import type {
  SpatialAnalysisInput,
  SpatialAnalysisOutput,
} from "@ludensagent/cognitive-resources/spatial/analysis/types";
import type { SpatialTopologyEdge } from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import {
  GRID_2D_ALGORITHM_ID,
} from "@ludensagent/cognitive-resources/spatial/analysis/grid";
import {
  VOXEL_3D_ALGORITHM_ID,
} from "@ludensagent/cognitive-resources/spatial/analysis/voxel-3d";
import {
  analyzeGridCells,
} from "@ludensagent/cognitive-resources/spatial/analysis/grid-kernel";
import {
  analyzeTopology,
} from "@ludensagent/cognitive-resources/spatial/analysis/topology";
import type { SpatialUnknownArea } from "@ludensagent/cognitive-resources/spatial/contracts/projection";

export const LAYERED_ALGORITHM_ID = "spatial-layered-analysis";

export function analyzeLayered(
  input: SpatialAnalysisInput,
): SpatialAnalysisOutput {
  const dimensions = input.snapshot.elements.reduce(
    (max, element) => Math.max(max, element.coordinates.length),
    0,
  );
  const local =
    input.frame.kind === "topology"
      ? analyzeTopology(input)
      : analyzeGridCells(
          input,
          dimensions === 3 ? 3 : 2,
          dimensions === 3 ? VOXEL_3D_ALGORITHM_ID : GRID_2D_ALGORITHM_ID,
        );
  const topology = local.topology!;
  const rejected: SpatialUnknownArea[] = [];
  const edges: SpatialTopologyEdge[] = [];
  for (const edge of topology.edges) {
    const observed = input.snapshot.interfaces.find(
      (entry) => `edge:${entry.id}` === edge.id,
    );
    const crossesSpace =
      observed?.targetSpaceId !== undefined &&
      observed.targetSpaceId !== input.scope.spaceId;
    if (crossesSpace && observed?.kind !== "transition-link") {
      rejected.push({
        id: `unknown:implicit-layer:${observed.id}`,
        partitionIds: [observed.partitionId],
        elementCount: 0,
        reason: "unsupported",
        boundary: "seam",
      });
      continue;
    }
    edges.push(edge);
  }
  const unknowns = [...local.unknowns, ...rejected];
  const partialReasons = new Set(local.partialReasons ?? []);
  if (rejected.length > 0) {
    partialReasons.add("capability");
  }
  const assessment =
    rejected.length === 0 ? local.assessment : "undetermined";
  return {
    ...local,
    completion: partialReasons.size === 0 ? "complete" : "partial",
    ...(partialReasons.size === 0
      ? {}
      : { partialReasons: [...partialReasons] }),
    topology: { ...topology, edges },
    graphEdges: edges.length,
    unknowns,
    assessment,
    dependencies: [
      ...local.dependencies.filter(
        (dependency) => dependency.kind !== "algorithm",
      ),
      {
        kind: "algorithm",
        id: LAYERED_ALGORITHM_ID,
        version: input.algorithmVersion,
      },
    ],
  };
}

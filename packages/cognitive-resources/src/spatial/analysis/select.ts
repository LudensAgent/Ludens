/**
 * Representation + query selection.
 *
 * The selector returns `undefined` for an incompatible representation/query
 * pair so the provider can report an explicit capability gap. There is no
 * grid/voxel fallback: heightfield, layered, native-geometry and topology
 * inputs never pass through another representation's analyzer.
 */

import type {
  SpatialAnalyzer,
} from "@ludensagent/cognitive-resources/spatial/analysis/types";
import {
  GRID_2D_ALGORITHM_ID,
  analyzeGrid2D,
} from "@ludensagent/cognitive-resources/spatial/analysis/grid";
import {
  LAYERED_ALGORITHM_ID,
  analyzeLayered,
} from "@ludensagent/cognitive-resources/spatial/analysis/layered";
import {
  HEIGHTFIELD_ALGORITHM_ID,
  analyzeHeightfield,
} from "@ludensagent/cognitive-resources/spatial/analysis/heightfield";
import {
  VOXEL_3D_ALGORITHM_ID,
  analyzeVoxel3D,
} from "@ludensagent/cognitive-resources/spatial/analysis/voxel-3d";
import {
  NATIVE_GEOMETRY_ALGORITHM_ID,
  analyzeNativeGeometry,
} from "@ludensagent/cognitive-resources/spatial/analysis/native-geometry";
import {
  analyzeTopology,
} from "@ludensagent/cognitive-resources/spatial/analysis/topology";
import type {
  SpatialReadTarget,
  SpatialRepresentationKind,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";

export const TOPOLOGY_ALGORITHM_ID = "spatial-topology-analysis";

export interface SpatialAnalysisSelection {
  readonly analyzer: SpatialAnalyzer;
  readonly algorithmId: string;
}

interface AnalyzerEntry extends SpatialAnalysisSelection {
  readonly accepts: (target: SpatialReadTarget) => boolean;
}

function isMetricWindow(
  target: SpatialReadTarget,
): target is Extract<SpatialReadTarget, { kind: "metric-window" }> {
  return target.kind === "metric-window";
}

const ANALYZERS: Readonly<
  Record<SpatialRepresentationKind, AnalyzerEntry>
> = {
  "grid-2d": {
    analyzer: analyzeGrid2D,
    algorithmId: GRID_2D_ALGORITHM_ID,
    accepts: (target) =>
      isMetricWindow(target) && target.bounds.kind === "bounds-2d",
  },
  layered: {
    analyzer: analyzeLayered,
    algorithmId: LAYERED_ALGORITHM_ID,
    accepts: (target) =>
      (isMetricWindow(target) &&
        (target.bounds.kind === "bounds-2d" ||
          target.bounds.kind === "bounds-3d")) ||
      target.kind === "topology-neighborhood",
  },
  heightfield: {
    analyzer: analyzeHeightfield,
    algorithmId: HEIGHTFIELD_ALGORITHM_ID,
    accepts: (target) =>
      isMetricWindow(target) && target.bounds.kind === "bounds-2d",
  },
  "voxel-3d": {
    analyzer: analyzeVoxel3D,
    algorithmId: VOXEL_3D_ALGORITHM_ID,
    accepts: (target) =>
      isMetricWindow(target) && target.bounds.kind === "bounds-3d",
  },
  "native-geometry": {
    analyzer: analyzeNativeGeometry,
    algorithmId: NATIVE_GEOMETRY_ALGORITHM_ID,
    accepts: (target) => target.kind === "object",
  },
  topology: {
    analyzer: analyzeTopology,
    algorithmId: TOPOLOGY_ALGORITHM_ID,
    accepts: (target) => target.kind === "topology-neighborhood",
  },
};

export function selectSpatialAnalysis(
  representation: SpatialRepresentationKind,
  target: SpatialReadTarget,
): SpatialAnalysisSelection | undefined {
  const entry = ANALYZERS[representation];
  return entry.accepts(target)
    ? { analyzer: entry.analyzer, algorithmId: entry.algorithmId }
    : undefined;
}

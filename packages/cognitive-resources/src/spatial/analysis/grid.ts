/**
 * Grid2D analyzer: a regular two-axis cell representation.
 *
 * It never invents a third axis, and it is not a fallback for other
 * representations. Layered, heightfield, voxel and native-geometry inputs
 * have their own analyzers.
 */

import type { SpatialAnalysisInput, SpatialAnalysisOutput } from "@ludensagent/cognitive-resources/spatial/analysis/types";
import { analyzeGridCells } from "@ludensagent/cognitive-resources/spatial/analysis/grid-kernel";

export const GRID_2D_ALGORITHM_ID = "spatial-grid-2d-analysis";

export function analyzeGrid2D(
  input: SpatialAnalysisInput,
): SpatialAnalysisOutput {
  return analyzeGridCells(input, 2, GRID_2D_ALGORITHM_ID);
}

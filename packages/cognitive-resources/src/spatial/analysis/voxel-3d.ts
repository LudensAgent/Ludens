/**
 * Voxel3D analyzer: three-axis discrete occupancy.
 *
 * Voxel facts are handled here, not in a universal conversion entry. Other
 * representations are never converted into voxels to reuse this analyzer.
 */

import type { SpatialAnalysisInput, SpatialAnalysisOutput } from "@ludensagent/cognitive-resources/spatial/analysis/types";
import { analyzeGridCells } from "@ludensagent/cognitive-resources/spatial/analysis/grid-kernel";

export const VOXEL_3D_ALGORITHM_ID = "spatial-voxel-3d-analysis";

export function analyzeVoxel3D(
  input: SpatialAnalysisInput,
): SpatialAnalysisOutput {
  return analyzeGridCells(input, 3, VOXEL_3D_ALGORITHM_ID);
}

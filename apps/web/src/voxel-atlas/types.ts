/**
 * Voxel Atlas domain types aligned directly with the control-plane wire contract.
 */

import type {
  VoxelBoundsView,
  VoxelCellEvidenceView,
  VoxelCellView,
  VoxelChunkTileView,
  VoxelDatabaseSummaryView,
  VoxelFactMarkerView,
  VoxelPathHeatCellView,
  VoxelRegionDataView,
  VoxelRegionQueryView,
  VoxelScopeSummaryView,
  VoxelVec3View,
} from "@ludensagent/control-plane/api-types";

export type VoxelCellEvidenceSnapshot = VoxelCellEvidenceView;
export type Vec3 = VoxelVec3View;
export type Bounds = VoxelBoundsView;
export type ViewerCell = VoxelCellView;
export type FactMarker = VoxelFactMarkerView;
export type PathHeatCell = VoxelPathHeatCellView;
export type ChunkTile = VoxelChunkTileView;
export type ScopeSummary = VoxelScopeSummaryView;
export type DatabaseSummary = VoxelDatabaseSummaryView;
export type RegionQuery = VoxelRegionQueryView;
export type RegionData = VoxelRegionDataView;

export type ViewerSelection =
  | { readonly type: "cell"; readonly cell: ViewerCell }
  | { readonly type: "fact"; readonly fact: FactMarker }
  | { readonly type: "heat"; readonly cell: PathHeatCell }
  | null;

import {
  extractWorkspaceAnchorLocations,
  type WorkingContext,
} from "@ludensagent/core/context-state";
import type { VoxelFactMarkerView } from "@ludensagent/control-plane/api-types";

export interface WorkspaceAnchorMarkerOptions {
  readonly worldId: string;
  readonly dimension: string;
  /** All coordinate spaces known to the viewer, used to resolve ambiguous prefixes. */
  readonly knownSpaces?: readonly string[];
}

function workspaceForAnchor(
  workspaces: readonly (WorkingContext | undefined)[],
  anchorId: string
): WorkingContext | undefined {
  return workspaces.find((workspace) =>
    workspace?.anchors?.some((anchor) => anchor.id === anchorId)
  );
}

/**
 * Projects Agent-authored workspace anchors into voxel fact markers for one
 * dimension. Coordinates come from `extractWorkspaceAnchorLocations`, so
 * anchors belonging to another first-class space are omitted; anchors with no
 * declared space remain valid for the requested dimension. The function only
 * reports recorded positions and never creates gameplay behavior.
 */
export function workspaceAnchorMarkers(
  workspaces: readonly (WorkingContext | undefined)[],
  options: WorkspaceAnchorMarkerOptions
): readonly VoxelFactMarkerView[] {
  const anchors = extractWorkspaceAnchorLocations(workspaces, {
    currentSpace: options.dimension,
    ...(options.knownSpaces === undefined
      ? {}
      : { knownSpaces: options.knownSpaces }),
  });
  return anchors.flatMap((anchor) => {
    const workspace = workspaceForAnchor(workspaces, anchor.id);
    const stored = workspace?.anchors?.find((entry) => entry.id === anchor.id);
    if (workspace === undefined || stored === undefined) return [];
    return [
      {
        id: `workspace:${workspace.workspaceId}:${anchor.id}`,
        type: "anchor",
        kind: "workspace_anchor",
        label: anchor.label,
        worldId: options.worldId,
        dimension: options.dimension,
        pos: { x: anchor.coord[0], y: anchor.coord[1], z: anchor.coord[2] },
        locationKind: "exact",
        observedAt: stored.createdAt,
        source: "workspace",
        gone: false,
        data: {
          anchorId: anchor.id,
          workspaceId: workspace.workspaceId,
          horizon: workspace.horizon,
          location: anchor.location,
          ...(anchor.space === undefined ? {} : { space: anchor.space }),
          ...(stored.note === undefined ? {} : { note: stored.note }),
        },
      },
    ];
  });
}

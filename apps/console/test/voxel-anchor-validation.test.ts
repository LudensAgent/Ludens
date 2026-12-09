import { describe, expect, it } from "vitest";
import {
  parseVoxelDatabaseSummary,
  parseVoxelRegionData,
} from "@ludensagent/console/api/validate";
import { voxelRegionSample, voxelSummarySample } from "./api-samples";

const anchorMarker = {
  id: "workspace:ws-project:anchor-1",
  type: "anchor",
  kind: "workspace_anchor",
  label: "Base camp",
  worldId: "world",
  dimension: "overworld",
  pos: { x: 2, y: 64, z: 3 },
  locationKind: "exact",
  observedAt: 1_700_000_000_000,
  source: "workspace",
  gone: false,
  data: {
    anchorId: "anchor-1",
    workspaceId: "ws-project",
    horizon: "project",
    location: "2, 64, 3",
    space: "overworld",
    note: "Shelter",
  },
};

describe("voxel workspace anchor validation", () => {
  it("accepts anchor markers inside a region payload", () => {
    const parsed = parseVoxelRegionData({
      ...voxelRegionSample,
      markers: [...voxelRegionSample.markers, anchorMarker],
    });
    expect(parsed.markers.map((marker) => marker.type)).toEqual([
      "resource",
      "anchor",
    ]);
    expect(parsed.markers[1]?.data["anchorId"]).toBe("anchor-1");
  });

  it("accepts optional scope markers in a summary payload", () => {
    const parsed = parseVoxelDatabaseSummary({
      ...voxelSummarySample,
      scopes: [
        { ...voxelSummarySample.scopes[0]!, markers: [anchorMarker] },
      ],
    });
    expect(parsed.scopes[0]?.markers?.map((marker) => marker.type)).toEqual([
      "anchor",
    ]);
  });

  it("leaves scope markers undefined when the field is absent", () => {
    const parsed = parseVoxelDatabaseSummary(voxelSummarySample);
    expect(parsed.scopes[0]?.markers).toBeUndefined();
  });

  it("rejects unknown marker types", () => {
    expect(() =>
      parseVoxelRegionData({
        ...voxelRegionSample,
        markers: [{ ...anchorMarker, type: "beacon" }],
      })
    ).toThrow();
  });
});

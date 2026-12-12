import { describe, expect, it } from "vitest";
import {
  parseVoxelDatabaseSummary,
  parseVoxelRegionData,
} from "@ludensagent/web/api/validate";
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

const entityMarker = {
  id: "mob:overworld:11111111-1111-1111-1111-111111111111",
  type: "entity",
  kind: "tracked_mob",
  label: "villager",
  worldId: "world",
  dimension: "overworld",
  pos: { x: 4, y: 65, z: 5 },
  locationKind: "exact",
  observedAt: 1_700_000_010_000,
  source: "vision",
  gone: false,
  data: {
    id: "mob:overworld:11111111-1111-1111-1111-111111111111",
    label: "villager",
    hostData: {
      kind: "tracked_mob",
      uuid: "11111111-1111-1111-1111-111111111111",
    },
  },
};

describe("voxel workspace anchor validation", () => {
  it("accepts anchor and entity markers inside a region payload", () => {
    const parsed = parseVoxelRegionData({
      ...voxelRegionSample,
      markers: [...voxelRegionSample.markers, anchorMarker, entityMarker],
    });
    expect(parsed.markers.map((marker) => marker.type)).toEqual([
      "resource",
      "anchor",
      "entity",
    ]);
    expect(parsed.markers[1]?.data["anchorId"]).toBe("anchor-1");
    expect(parsed.markers[2]?.label).toBe("villager");
  });

  it("accepts optional scope markers (anchors and entities) in a summary payload", () => {
    const parsed = parseVoxelDatabaseSummary({
      ...voxelSummarySample,
      scopes: [
        {
          ...voxelSummarySample.scopes[0]!,
          markers: [anchorMarker, entityMarker],
        },
      ],
    });
    expect(parsed.scopes[0]?.markers?.map((marker) => marker.type)).toEqual([
      "anchor",
      "entity",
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

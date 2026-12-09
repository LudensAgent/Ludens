import test from "node:test";
import assert from "node:assert/strict";

import {
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_DEFAULT_LIMITS,
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  type SpatialFactsPort,
  type SpatialOverviewQuery,
  type SpatialScope,
} from "@ludensagent/cognitive-resources/spatial";
import {
  makeBinding,
  makeContext,
  makeScope,
  metricFrame2D,
  metricFrame3D,
  resourceRef,
} from "./spatial-fake-providers.ts";
import {
  createFakeHeightfieldProvider,
  createFakeNativeGeometryProvider,
} from "./spatial-fake-representations.ts";
import { createFakeVoxelProvider } from "./spatial-fake-voxel.ts";
import {
  createFakeGridProvider,
  createFakeLayeredProvider,
  createFakeTopologyProvider,
} from "./spatial-fake-providers.ts";

function metricTarget(
  min: readonly [number, number],
  max: readonly [number, number],
  frameRef: ResourceRef,
) {
  return {
    kind: "metric-window" as const,
    bounds: { kind: "bounds-2d" as const, frameRef, min, max },
  };
}

function overviewQuery(
  scope: SpatialScope,
  target: SpatialOverviewQuery["target"],
  views: SpatialOverviewQuery["views"] = ["geometry", "topology"],
): SpatialOverviewQuery {
  return {
    operation: "overview",
    scope,
    limits: SPATIAL_DEFAULT_LIMITS,
    evidenceUse: "current-assessment",
    detail: "summary",
    target,
    views,
  };
}

test("heightfield overview reports surfaces, heights and slopes without inventing free space", async () => {
  const providerId = "spatial:heightfield";
  const frameRef = resourceRef(providerId, "spatial-frame", "height-frame", "f1");
  const port = createFakeHeightfieldProvider({
    providerId,
    heights: {
      "0,0": 1,
      "1,0": 2,
      "0,1": 2,
      "1,1": 3,
    },
    bounds: { minX: 0, minY: 0, maxX: 2, maxY: 1 },
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "heightfield",
    frameRef,
  });
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({ facts: bridge });

  const result = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
    makeContext(scope),
  );
  assert.equal(result.completion, "complete");
  assert.equal(result.assessment, "supported");
  assert.equal(result.projection?.geometry?.surfaces?.length, 1);
  assert.equal(result.projection?.geometry?.freeRegions.length, 0);
  assert.equal(result.projection?.geometry?.boundaries.length, 0);
  const surface = result.projection?.geometry?.surfaces?.[0]!;
  assert.equal(surface.minHeight, 1);
  assert.equal(surface.maxHeight, 3);
  assert.equal(surface.meanHeight, 2);
  assert.equal(surface.maxSlope, 1);
  assert.ok(
    result.projection?.geometry?.measurements?.some(
      (measurement) => measurement.kind === "height",
    ),
  );
  assert.ok(
    result.projection?.geometry?.measurements?.some(
      (measurement) => measurement.kind === "slope",
    ),
  );
  assert.equal(result.projection?.geometry?.representation, "heightfield");

  const unknown = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [2, 1], frameRef)),
    makeContext(scope),
  );
  assert.equal(unknown.completion, "complete");
  assert.equal(unknown.assessment, "undetermined");
  assert.ok(
    unknown.projection?.geometry?.unknowns?.some(
      (area) => area.reason === "unobserved",
    ),
  );
});

test("native geometry objects are read by reference and never rasterised", async () => {
  const providerId = "spatial:native";
  const frameRef = resourceRef(providerId, "spatial-frame", "object-frame", "f1");
  const port = createFakeNativeGeometryProvider({
    providerId,
    objects: [
      {
        id: "obj-a",
        kind: "platform",
        bounds: { kind: "bounds-2d", min: [0, 0], max: [2, 1] },
      },
      {
        id: "obj-b",
        kind: "door",
        bounds: { kind: "bounds-2d", min: [2, 1], max: [3, 1] },
      },
    ],
    relations: [
      {
        id: "a-to-b",
        from: "obj-a",
        to: "obj-b",
        connectionDirection: "forward",
      },
    ],
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "native-geometry",
    frameRef,
  });
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const objects = [
    resourceRef(providerId, "spatial-object", "obj-a"),
    resourceRef(providerId, "spatial-object", "obj-b"),
  ];

  const result = await provider.query(
    overviewQuery(scope, {
      kind: "object",
      objects,
      geometryDetail: "coarse",
    }),
    makeContext(scope),
  );
  assert.equal(result.completion, "complete");
  assert.equal(result.assessment, "supported");
  assert.equal(result.projection?.geometry?.objects?.length, 2);
  assert.equal(result.projection?.geometry?.freeRegions.length, 0);
  assert.equal(result.projection?.geometry?.surfaces, undefined);
  assert.equal(result.projection?.topology?.edges.length, 1);
  assert.equal(result.projection?.topology?.edges[0]?.direction, "forward");
  assert.ok(
    result.projection?.geometry?.measurements?.some(
      (measurement) => measurement.kind === "extent" && measurement.value === 2,
    ),
  );
  assert.equal(result.projection?.geometry?.objects?.[0]?.nativeRef?.resourceId, "obj-a");

  const missing = await provider.query(
    overviewQuery(scope, {
      kind: "object",
      objects: [resourceRef(providerId, "spatial-object", "obj-missing")],
      geometryDetail: "coarse",
    }),
    makeContext(scope),
  );
  assert.equal(missing.completion, "partial");
  assert.equal(missing.validity, "unverifiable");
  assert.equal(missing.assessment, "undetermined");
  assert.equal(missing.projection?.geometry?.objects?.length, 0);
  assert.ok(
    missing.projection?.geometry?.unknowns?.some(
      (area) => area.reason === "unobserved",
    ),
  );
});

test("native objects sharing a backend partition stay distinct", async () => {
  const providerId = "spatial:native-shared-partition";
  const frameRef = resourceRef(providerId, "spatial-frame", "object-frame", "f1");
  const port = createFakeNativeGeometryProvider({
    providerId,
    objects: [
      {
        id: "door-A",
        kind: "door",
        partitionId: "scene-page-1",
        bounds: { kind: "bounds-2d", min: [0, 0], max: [1, 1] },
      },
      {
        id: "table-B",
        kind: "table",
        partitionId: "scene-page-1",
        bounds: { kind: "bounds-2d", min: [2, 0], max: [3, 1] },
      },
    ],
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "native-geometry",
    frameRef,
  });
  const provider = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port,
      binding: makeBinding({ providerId }),
    }),
  });
  const result = await provider.query(
    overviewQuery(scope, {
      kind: "object",
      objects: [
        resourceRef(providerId, "spatial-object", "door-A"),
        resourceRef(providerId, "spatial-object", "table-B"),
      ],
      geometryDetail: "coarse",
    }),
    makeContext(scope),
  );
  assert.equal(result.completion, "complete");
  assert.equal(result.projection?.geometry?.objects?.length, 2);
  assert.deepEqual(
    result.projection?.geometry?.objects?.map((object) => object.id).sort(),
    ["door-A", "table-B"],
  );
  for (const object of result.projection?.geometry?.objects ?? []) {
    assert.deepEqual(object.partitionIds, ["scene-page-1"]);
  }
  assert.equal(result.projection?.topology?.nodes.length, 2);
});

test("the same provider consumes six different representations without a grid fallback", async () => {
  async function run(
    providerId: string,
    port: SpatialFactsPort,
    scope: SpatialScope,
    target: SpatialOverviewQuery["target"],
  ) {
    const bridge = createSpatialFactsBridge({
      port,
      binding: makeBinding({ providerId }),
    });
    const provider = createSpatialCognitionProvider({ facts: bridge });
    const result = await provider.query(
      overviewQuery(scope, target),
      makeContext(scope),
    );
    assert.equal(result.work.modelCalls, 0);
    return result;
  }

  const gridId = "spatial:accept-grid";
  const gridFrame = resourceRef(gridId, "spatial-frame", "frame-1", "f1");
  const grid = createFakeGridProvider({
    providerId: gridId,
    cells: { "0,0": "empty", "1,0": "empty" },
    bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  });
  const gridScope = makeScope({
    providerId: gridId,
    spaceId: grid.spaceId,
    representation: "grid-2d",
    frameRef: gridFrame,
  });
  const gridResult = await run(
    gridId,
    grid,
    gridScope,
    metricTarget([0, 0], [1, 1], gridFrame),
  );
  assert.ok((gridResult.projection?.geometry?.freeRegions.length ?? 0) > 0);
  assert.equal(
    gridResult.projection?.geometry?.freeRegions[0]?.bounds?.kind,
    "bounds-2d",
  );
  assert.equal(gridResult.projection?.geometry?.surfaces, undefined);
  assert.equal(gridResult.projection?.geometry?.objects, undefined);

  const layeredId = "spatial:accept-layered";
  const layeredFrame = resourceRef(
    layeredId,
    "spatial-frame",
    "floor-frame",
    "f1",
  );
  const layered = createFakeLayeredProvider({
    providerId: layeredId,
    floors: [{ spaceId: "floor-1", cells: { "0,0": "empty" } }],
    transitions: [
      {
        id: "stairs",
        fromSpaceId: "floor-1",
        fromCell: "0,0",
        toSpaceId: "floor-2",
        toCell: "0,0",
      },
    ],
  });
  const layeredScope = makeScope({
    providerId: layeredId,
    spaceId: "floor-1",
    representation: "layered",
    frameRef: layeredFrame,
  });
  const layeredResult = await run(
    layeredId,
    layered,
    layeredScope,
    metricTarget([0, 0], [0, 0], layeredFrame),
  );
  assert.equal(
    layeredResult.projection?.topology?.edges[0]?.relation,
    "transition_link",
  );
  assert.equal(
    layeredResult.projection?.topology?.edges[0]?.to,
    "space:floor-2",
  );

  const heightId = "spatial:accept-height";
  const heightFrame = resourceRef(
    heightId,
    "spatial-frame",
    "height-frame",
    "f1",
  );
  const height = createFakeHeightfieldProvider({
    providerId: heightId,
    heights: { "0,0": 1, "1,0": 2 },
    bounds: { minX: 0, minY: 0, maxX: 1, maxY: 0 },
  });
  const heightScope = makeScope({
    providerId: heightId,
    spaceId: height.spaceId,
    representation: "heightfield",
    frameRef: heightFrame,
  });
  const heightResult = await run(
    heightId,
    height,
    heightScope,
    metricTarget([0, 0], [1, 0], heightFrame),
  );
  assert.ok((heightResult.projection?.geometry?.surfaces?.length ?? 0) > 0);
  assert.equal(heightResult.projection?.geometry?.freeRegions.length, 0);
  assert.equal(
    heightResult.projection?.geometry?.surfaces?.[0]?.bounds?.kind,
    "bounds-2d",
  );

  const voxelId = "spatial:accept-voxel";
  const voxelFrame = resourceRef(
    voxelId,
    "spatial-frame",
    "voxel-frame",
    "f1",
  );
  const voxel = createFakeVoxelProvider({
    providerId: voxelId,
    cells: { "0,0,0": "empty", "0,1,0": "occupied", "0,2,0": "empty" },
    bounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 2, maxZ: 0 },
  });
  const voxelScope = makeScope({
    providerId: voxelId,
    spaceId: voxel.spaceId,
    representation: "voxel-3d",
    frameRef: voxelFrame,
  });
  const voxelResult = await run(voxelId, voxel, voxelScope, {
    kind: "metric-window",
    bounds: {
      kind: "bounds-3d",
      frameRef: voxelFrame,
      min: [0, 0, 0],
      max: [0, 2, 0],
    },
  });
  assert.equal(voxelResult.projection?.geometry?.freeRegions.length, 2);
  assert.equal(
    voxelResult.projection?.geometry?.freeRegions[0]?.bounds?.kind,
    "bounds-3d",
  );

  const nativeId = "spatial:accept-native";
  const nativeFrame = resourceRef(
    nativeId,
    "spatial-frame",
    "object-frame",
    "f1",
  );
  const native = createFakeNativeGeometryProvider({
    providerId: nativeId,
    objects: [
      { id: "obj-a", kind: "platform" },
      { id: "obj-b", kind: "door" },
    ],
    relations: [{ id: "ab", from: "obj-a", to: "obj-b" }],
  });
  const nativeScope = makeScope({
    providerId: nativeId,
    spaceId: native.spaceId,
    representation: "native-geometry",
    frameRef: nativeFrame,
  });
  const nativeResult = await run(nativeId, native, nativeScope, {
    kind: "object",
    objects: [
      resourceRef(nativeId, "spatial-object", "obj-a"),
      resourceRef(nativeId, "spatial-object", "obj-b"),
    ],
    geometryDetail: "coarse",
  });
  assert.equal(nativeResult.projection?.geometry?.objects?.length, 2);
  assert.equal(nativeResult.projection?.geometry?.freeRegions.length, 0);
  assert.equal(nativeResult.projection?.geometry?.surfaces, undefined);

  const topologyId = "spatial:accept-topology";
  const topologyFrame = resourceRef(
    topologyId,
    "spatial-frame",
    "graph-frame",
    "f1",
  );
  const topology = createFakeTopologyProvider({
    providerId: topologyId,
    nodes: ["A", "B"],
    edges: [{ id: "ab", from: "A", to: "B" }],
  });
  const topologyScope = makeScope({
    providerId: topologyId,
    spaceId: topology.spaceId,
    representation: "topology",
    frameRef: topologyFrame,
  });
  const topologyResult = await run(topologyId, topology, topologyScope, {
    kind: "topology-neighborhood",
    seeds: ["A"],
    maxHops: 1,
  });
  assert.equal(topologyResult.projection?.geometry, undefined);
  assert.equal(topologyResult.projection?.topology?.nodes.length, 2);
});

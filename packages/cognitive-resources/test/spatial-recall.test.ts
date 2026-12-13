import test from "node:test";
import assert from "node:assert/strict";

import {
  isDomainProviderError,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_DEFAULT_LIMITS,
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  evaluateSpatialRecall,
  parseSpatialRecallConcept,
  parseSpatialRecallPredicate,
  type SpatialFactsPort,
  type SpatialPartitionSummary,
  type SpatialRecallPredicate,
  type SpatialRecallQuery,
  type SpatialScope,
} from "@ludensagent/cognitive-resources/spatial";
import {
  createFakeGridProvider,
  createFakeTopologyProvider,
  emptyDiagnostics,
  makeBinding,
  makeContext,
  makeScope,
  resourceRef,
} from "./spatial-fake-providers.ts";
import { createFakeVoxelProvider } from "./spatial-fake-voxel.ts";

function recallQuery(
  scope: SpatialScope,
  predicate: SpatialRecallPredicate,
  evidenceUse: SpatialRecallQuery["evidenceUse"] = "last-known",
): SpatialRecallQuery {
  return {
    operation: "recall",
    scope,
    limits: SPATIAL_DEFAULT_LIMITS,
    evidenceUse,
    detail: "summary",
    predicate,
  };
}

function box3(
  frameRef: ResourceRef,
  cx: number,
  sy: number,
  cz: number,
) {
  return {
    kind: "bounds-3d" as const,
    frameRef,
    min: [cx * 16, sy * 16, cz * 16] as const,
    max: [cx * 16 + 15, sy * 16 + 15, cz * 16 + 15] as const,
  };
}

function box2(
  frameRef: ResourceRef,
  cx: number,
  cy: number,
) {
  return {
    kind: "bounds-2d" as const,
    frameRef,
    min: [cx * 16, cy * 16] as const,
    max: [cx * 16 + 15, cy * 16 + 15] as const,
  };
}

test("recall returns explicit unsupported when backend does not implement readPartitionSummaries", async () => {
  const providerId = "spatial:no-recall";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const port = createFakeGridProvider({
    providerId,
    partitionSize: 4,
    bounds: { minX: 0, minY: 0, maxX: 3, maxY: 3 },
    cells: { "0,0": "empty" },
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "grid-2d",
    frameRef,
  });
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({ facts: bridge });

  const result = await provider.query(
    recallQuery(scope, { enclosure: "enclosed" }),
    makeContext(scope),
  );
  assert.equal(result.completion, "unsupported");
  assert.equal(result.recalledRegions, undefined);
});

test("recall filters, clusters adjacent partitions, and ranks coarse regions across 3D, 2D, and topology spaces", async (t) => {
  const voxelId = "spatial:recall-3d";
  const voxelFrame = resourceRef(voxelId, "spatial-frame", "frame-3d", "f1");
  const voxelBase = createFakeVoxelProvider({ providerId: voxelId, frameRef: voxelFrame });
  const voxelScope = makeScope({
    providerId: voxelId,
    spaceId: voxelBase.spaceId,
    representation: "voxel-3d",
    frameRef: voxelFrame,
  });
  const voxelSummaries: readonly SpatialPartitionSummary[] = [
    // Contiguous two-section dark underground chamber (cx=8..9, sy=1, cz=5)
    {
      partitionId: "sec:8,5,1",
      bounds: box3(voxelFrame, 8, 1, 5),
      center: [136, 22, 88],
      observedAt: 2_000,
      stale: true,
      observedRatio: 0.45,
      openCount: 320,
      enclosedRatio: 0.92,
      maxHorizontalSpan: 6,
      verticalClearanceRange: [2, 9],
      walkableCount: 74,
      elevationRange: [16, 29],
      terrainRelief: 4,
      tags: { rock: 410, mineral_a: 24 },
      traversedRatio: 0.08,
      modifiedRatio: 0,
      frontierRatio: 0.3,
    },
    {
      partitionId: "sec:9,5,1",
      bounds: box3(voxelFrame, 9, 1, 5),
      center: [152, 20, 88],
      observedAt: 2_500,
      stale: false,
      observedRatio: 0.5,
      openCount: 410,
      enclosedRatio: 0.88,
      maxHorizontalSpan: 7,
      verticalClearanceRange: [3, 11],
      walkableCount: 96,
      elevationRange: [16, 30],
      terrainRelief: 5,
      tags: { rock: 500, crystal: 40 },
      traversedRatio: 0.05,
      modifiedRatio: 0,
      frontierRatio: 0.4,
    },
    // Narrow 1-wide hand-dug tunnel nearby (must be rejected by minHorizontalSpan >= 3)
    {
      partitionId: "sec:5,4,4",
      bounds: box3(voxelFrame, 5, 4, 4),
      center: [88, 66, 72],
      observedAt: 3_000,
      stale: false,
      openCount: 42,
      enclosedRatio: 1,
      maxHorizontalSpan: 1,
      verticalClearanceRange: [2, 3],
      walkableCount: 14,
      elevationRange: [64, 68],
      terrainRelief: 2,
      tags: { rock: 120 },
      traversedRatio: 0.3,
      modifiedRatio: 0.25,
      frontierRatio: 0.02,
    },
    // Lit underground chamber (excluded when excluding light:*)
    {
      partitionId: "sec:12,5,0",
      bounds: box3(voxelFrame, 12, 0, 5),
      center: [200, 8, 88],
      observedAt: 2_200,
      stale: false,
      openCount: 300,
      enclosedRatio: 0.9,
      maxHorizontalSpan: 5,
      verticalClearanceRange: [2, 8],
      walkableCount: 60,
      elevationRange: [2, 14],
      terrainRelief: 3,
      tags: { rock: 300, "light:artificial": 3 },
      traversedRatio: 0.1,
      modifiedRatio: 0.02,
      frontierRatio: 0.15,
    },
    // Open flat surface clearing with liquid nearby
    {
      partitionId: "sec:2,1,4",
      bounds: box3(voxelFrame, 2, 4, 1),
      center: [40, 70, 24],
      observedAt: 2_900,
      stale: false,
      openCount: 900,
      enclosedRatio: 0.05,
      maxHorizontalSpan: 12,
      verticalClearanceRange: [10, 16],
      walkableCount: 180,
      elevationRange: [68, 79],
      terrainRelief: 1,
      tags: { turf: 180, liquid_a: 64 },
      traversedRatio: 0.15,
      modifiedRatio: 0,
      frontierRatio: 0.04,
      hazardTags: ["steep_drop"],
    },
  ];
  const voxelPort: SpatialFactsPort = {
    ...voxelBase,
    async readPartitionSummaries() {
      return {
        summaries: voxelSummaries,
        truncated: false,
        totalPartitions: voxelSummaries.length,
        diagnostics: emptyDiagnostics(),
      };
    },
  };
  const voxelProvider = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({ port: voxelPort, binding: makeBinding({ providerId: voxelId }) }),
  });

  const cases: readonly {
    readonly name: string;
    readonly predicate: SpatialRecallPredicate;
    readonly expectCount: number;
    readonly expectFirstId?: string;
    readonly expectPartitions?: number;
    readonly expectStale?: boolean;
  }[] = [
    {
      name: "enclosed unlit wide chamber clusters 2 adjacent sections and rejects narrow tunnel & lit chamber",
      predicate: {
        enclosure: "enclosed",
        minHorizontalSpan: 3,
        minVerticalClearance: 2,
        excludeTags: ["light:*"],
        activity: "natural",
        reference: [85, 72, 66],
      },
      expectCount: 1,
      expectFirstId: "recall:sec:8,5,1#2",
      expectPartitions: 2,
      expectStale: false,
    },
    {
      name: "open flat clearing excludes enclosed spaces and steep relief",
      predicate: {
        enclosure: "open",
        maxTerrainRelief: 1,
        minWalkableCount: 50,
      },
      expectCount: 1,
      expectFirstId: "recall:sec:2,1,4#1",
      expectPartitions: 1,
    },
    {
      name: "modified activity isolates agent-modified tunnel only",
      predicate: { activity: "modified" },
      expectCount: 1,
      expectFirstId: "recall:sec:5,4,4#1",
      expectPartitions: 1,
    },
    {
      name: "tagMatch=all with minTagCount matches only partitions carrying all required tags",
      predicate: { includeTags: ["turf", "liquid_a"], tagMatch: "all", minTagCount: 100 },
      expectCount: 1,
      expectFirstId: "recall:sec:2,1,4#1",
    },
    {
      name: "hazardTags and elevationRange filter accurately",
      predicate: { hazardTags: ["steep_drop"], elevationRange: [65, 75] },
      expectCount: 1,
      expectFirstId: "recall:sec:2,1,4#1",
    },
    {
      name: "maxDistance excludes regions beyond range",
      predicate: { enclosure: "enclosed", minHorizontalSpan: 3, reference: [0, 70, 0], maxDistance: 50 },
      expectCount: 0,
    },
  ];

  for (const row of cases) {
    await t.test(row.name, async () => {
      const result = await voxelProvider.query(
        recallQuery(voxelScope, row.predicate),
        makeContext(voxelScope),
      );
      assert.equal(result.completion, "complete", row.name);
      assert.equal(result.recalledRegions?.length, row.expectCount, row.name);
      if (row.expectCount > 0) {
        const first = result.recalledRegions![0]!;
        assert.equal(first.provenance, "spatial_memory_recall", row.name);
        if (row.expectFirstId !== undefined) assert.equal(first.regionId, row.expectFirstId, row.name);
        if (row.expectPartitions !== undefined) assert.equal(first.partitionCount, row.expectPartitions, row.name);
        if (row.expectStale !== undefined) assert.equal(first.stale, row.expectStale, row.name);
      } else {
        assert.equal(result.assessment, "undetermined", row.name);
      }
    });
  }

  await t.test("2D grid-2d backend clusters adjacent 2D ore/water sectors identically", async () => {
    const gridId = "spatial:recall-2d";
    const gridFrame = resourceRef(gridId, "spatial-frame", "frame-2d", "f1");
    const gridBase = createFakeGridProvider({
      providerId: gridId,
      partitionSize: 16,
      bounds: { minX: 0, minY: 0, maxX: 63, maxY: 63 },
      cells: { "0,0": "empty" },
    });
    const gridScope = makeScope({
      providerId: gridId,
      spaceId: gridBase.spaceId,
      representation: "grid-2d",
      frameRef: gridFrame,
    });
    const summaries: readonly SpatialPartitionSummary[] = [
      {
        partitionId: "chunk:1,1",
        bounds: box2(gridFrame, 1, 1),
        center: [24, 24],
        observedAt: 500,
        openCount: 180,
        enclosedRatio: 0,
        tags: { ore_patch: 32, coolant: 18 },
        frontierRatio: 0.25,
      },
      {
        partitionId: "chunk:2,1",
        bounds: box2(gridFrame, 2, 1),
        center: [40, 24],
        observedAt: 600,
        openCount: 200,
        enclosedRatio: 0,
        tags: { ore_patch: 48 },
        frontierRatio: 0.35,
      },
    ];
    const gridPort: SpatialFactsPort = {
      ...gridBase,
      async readPartitionSummaries() {
        return { summaries, truncated: false, totalPartitions: 2, diagnostics: emptyDiagnostics() };
      },
    };
    const gridProvider = createSpatialCognitionProvider({
      facts: createSpatialFactsBridge({ port: gridPort, binding: makeBinding({ providerId: gridId }) }),
    });
    const res = await gridProvider.query(
      recallQuery(gridScope, { includeTags: ["ore_patch"], activity: "frontier", reference: [0, 0] }),
      makeContext(gridScope),
    );
    assert.equal(res.recalledRegions?.length, 1);
    assert.equal(res.recalledRegions![0]!.partitionCount, 2);
    assert.deepEqual(res.recalledRegions![0]!.bounds, {
      kind: "bounds-2d",
      frameRef: gridFrame,
      min: [16, 16],
      max: [47, 31],
    });
  });

  await t.test("non-metric topology backend clusters point-center summaries without bounds", async () => {
    const topoId = "spatial:recall-topo";
    const topoFrame = resourceRef(topoId, "spatial-frame", "frame-topo", "f1");
    const topoBase = createFakeTopologyProvider({
      providerId: topoId,
      nodes: ["room-a"],
      edges: [],
    });
    const topoScope = makeScope({
      providerId: topoId,
      spaceId: topoBase.spaceId,
      representation: "topology",
      frameRef: topoFrame,
    });
    const summaries: readonly SpatialPartitionSummary[] = [
      {
        partitionId: "room-a",
        center: [10, 10],
        observedAt: 900,
        stale: true,
        enclosedRatio: 1,
        frontierRatio: 0.5,
        tags: { vault: 1 },
      },
      {
        partitionId: "room-b",
        center: [20, 12],
        observedAt: 950,
        stale: true,
        enclosedRatio: 1,
        frontierRatio: 0.4,
        tags: { vault: 1 },
      },
      {
        partitionId: "room-far",
        center: [200, 200],
        observedAt: 990,
        stale: true,
        enclosedRatio: 1,
        frontierRatio: 0.6,
        tags: { vault: 1 },
      },
    ];
    const topoPort: SpatialFactsPort = {
      ...topoBase,
      async readPartitionSummaries() {
        return { summaries, truncated: false, totalPartitions: 3, diagnostics: emptyDiagnostics() };
      },
    };
    const topoProvider = createSpatialCognitionProvider({
      facts: createSpatialFactsBridge({ port: topoPort, binding: makeBinding({ providerId: topoId }) }),
    });
    const res = await topoProvider.query(
      recallQuery(topoScope, { activity: "frontier", includeTags: ["vault"] }, "current-assessment"),
      makeContext(topoScope),
    );
    assert.equal(res.recalledRegions?.length, 2);
    assert.equal(res.validity, "unverifiable");
    const clustered = res.recalledRegions!.find((r) => r.partitionCount === 2);
    assert.ok(clustered !== undefined, "nearby topology rooms within radius should cluster");
  });
});

test("recall validation and bridge enforce strict schema bounds and reject malformed output", async () => {
  assert.throws(
    () => parseSpatialRecallPredicate({ minDistance: 50, maxDistance: 10 }),
    (err: unknown) => isDomainProviderError(err) && err.code === "invalid_input",
  );
  assert.throws(
    () => parseSpatialRecallPredicate({ unknownField: true }),
    (err: unknown) => isDomainProviderError(err) && err.code === "invalid_input",
  );
  assert.throws(
    () => parseSpatialRecallConcept({ concept: "x", aliases: [], predicate: {} }),
    (err: unknown) => isDomainProviderError(err) && err.code === "invalid_input",
  );

  const providerId = "spatial:bad-summary";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const base = createFakeGridProvider({
    providerId,
    partitionSize: 4,
    bounds: { minX: 0, minY: 0, maxX: 3, maxY: 3 },
    cells: { "0,0": "empty" },
  });
  const scope = makeScope({
    providerId,
    spaceId: base.spaceId,
    representation: "grid-2d",
    frameRef,
  });
  const bridge = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...base,
      async readPartitionSummaries() {
        return {
          summaries: [
            {
              partitionId: "bad",
              center: [0, 0],
              observedAt: 1,
              enclosedRatio: 1.5, // invalid > 1
            },
          ],
          truncated: false,
          diagnostics: emptyDiagnostics(),
        };
      },
    },
  });
  await assert.rejects(
    bridge.readPartitionSummaries!({ scope }, makeContext(scope)),
    (err: unknown) => isDomainProviderError(err) && err.code === "provider_degraded",
  );
});

test("recall supports leading-* suffix wildcards and surfaces requested tags first in dominantTags", () => {
  const frameRef = resourceRef("spatial:recall-tags", "spatial-frame", "f", "1");
  const summaries: readonly SpatialPartitionSummary[] = [
    {
      partitionId: "sec:0,0,0",
      bounds: box3(frameRef, 0, 0, 0),
      center: [8, 8, 8],
      observedAt: 100,
      tags: {
        stone: 900,
        dirt: 500,
        gravel: 400,
        slate: 300,
        clay: 250,
        sand: 200,
        rare_crystal: 12,
      },
    },
  ];
  const res = evaluateSpatialRecall(summaries, {
    includeTags: ["*_crystal"],
    minTagCount: 8,
  });
  assert.equal(res.regions.length, 1);
  assert.equal(res.regions[0]!.dominantTags[0]?.tag, "rare_crystal");
  assert.equal(res.regions[0]!.dominantTags[0]?.count, 12);
});

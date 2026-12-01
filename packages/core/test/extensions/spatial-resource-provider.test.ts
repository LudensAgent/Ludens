import assert from "node:assert/strict";
import test from "node:test";

import {
  SPATIAL_DEFAULT_LIMITS, createSpatialCognitionProvider, createSpatialFactsBridge,
  type SpatialAnchorFact, type SpatialAnchorSearchQuery, type SpatialElementFact,
} from "@ludens/cognitive-resources/spatial";
import { createResourceService } from "@ludens/core/extensions/resources.ts";
import { createSectionedVoxelSpatialFactsPort } from "@ludens/core/extensions/spatial-facts-bridge.ts";
import { createSpatialResourceProvider } from "@ludens/core/extensions/spatial-resource-provider.ts";
import {
  createFakeGridProvider, emptyDiagnostics, makeBinding, makeScope, metricFrame3D, resourceRef,
} from "../../../cognitive-resources/test/spatial-fake-providers.ts";
import { createFakeVoxelProvider } from "../../../cognitive-resources/test/spatial-fake-voxel.ts";
import { TEST_ACCESS } from "./helpers.ts";
import { resourceView } from "./resource-helpers.ts";

test("spatial queries show location precision and how many units were observed", async () => {
  const providerId = "spatial:survey";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
  const anchor = { category: "place", coordinates: [0, 3, 4], observedAt: 1 } as const;
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...voxel,
      async searchAnchors() {
        return {
          anchors: [
            { ...anchor, id: "a1", label: "survey datum", observedCount: 1, origin: "self_placed", stale: true },
            { ...anchor, id: "a2", label: "survey area", approximateRadius: 6, observedCount: 1 },
            { ...anchor, id: "a3", label: "survey region", approximateRadius: 16, observedCount: 248, note: "Estimated from a distance." },
            { ...anchor, id: "a4", label: "survey zone", approximateRadius: 4, observedCount: 248, note: "" },
            { ...anchor, id: "a5", label: "survey patch", approximateRadius: 8 },
            { ...anchor, id: "a6", label: "survey north", note: "North reading; estimated area" },
            { ...anchor, id: "a7", label: "survey south", note: "South reading; estimated area" },
            { ...anchor, id: "a8", label: "survey east", note: "East reading; separate estimate" },
            { ...anchor, id: "a9", label: "survey west", approximateRadius: 4, note: "; estimated area" },
          ],
          truncated: false,
          diagnostics: emptyDiagnostics(),
        };
      },
    },
  });
  const spatial = createSpatialResourceProvider({
    provider: createSpatialCognitionProvider({ facts }),
    facts, scope, resourceScope: { type: "world", worldId: scope.worldId },
    target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [0, 0, 0] } },
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
  const result = await service.query({ source: "spatial", query: "survey" }, service.createCallContext());
  const lines = result.entries[0]?.content.split("\n") ?? [];

  assert.deepEqual(lines.filter(line => line.startsWith("- [place] survey ")), [
    "- [place] survey datum @(0,3,4) 5m[1 observed][self-placed][stale]",
    "- [place] survey area ~near(0,3,4)±6m 5m[1 observed] (approximate ±6m area, only 1 isolated unit observed so far, not exact coordinate)",
    "- [place] survey region ~near(0,3,4)±16m 5m[248 observed] (Estimated from a distance.)",
    "- [place] survey zone ~near(0,3,4)±4m 5m[248 observed] (approximate ±4m area, ~248 observed, not exact coordinate)",
    "- [place] survey patch ~near(0,3,4)±8m 5m (approximate ±8m area only, not exact coordinate)",
    "- [place] survey north @(0,3,4) 5m (North reading; estimated area)",
    "- [place] survey south @(0,3,4) 5m (South reading)",
    "- [place] survey east @(0,3,4) 5m (East reading; separate estimate)",
    "- [place] survey west ~near(0,3,4)±4m 5m",
  ]);
});

test("spatial queries identify self-placed routes within the returned anchor sample", async () => {
  const providerId = "spatial:survey";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const grid = createFakeGridProvider({ providerId, frameRef, cells: { "0,0": "empty" } });
  const scope = makeScope({ providerId, spaceId: grid.spaceId, representation: "grid-2d", frameRef });
  const anchors: SpatialAnchorFact[] = Array.from({ length: 12 }, (_, x) => ({
    id: `a${x}`, category: "place", coordinates: [x, 0], observedAt: 1,
    label: x < 7 ? `outcrop-${x}` : `route-${x}`, origin: x < 7 ? "observed" : "self_placed",
    note: x < 7 ? "A detailed survey of the corridor. ".repeat(5) : "Return marker.",
  }));
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...grid,
      async searchAnchors({ query, limit }) {
        const matches = anchors.filter(anchor => !query || anchor.label.includes(query));
        const sample = matches.slice(0, limit);
        return { anchors: sample, totalMatched: matches.length, truncated: sample.length < matches.length, diagnostics: emptyDiagnostics() };
      },
    },
  });
  const provider = createSpatialCognitionProvider({ facts });
  for (const [query, maxContentChars, header, routes] of [
    ["outcrop", undefined, "remembered anchors (cross-distance, observed only, 7):", []],
    ["route", undefined, "remembered anchors (cross-distance, observed only, 5, 5 self-placed):", ["route-7", "route-8", "route-9", "route-10", "route-11"]],
    ["unseen region", undefined, 'no anchors matched "unseen region"; other remembered anchors (cross-distance, observed only, showing 10 of 12, 3 self-placed):', ["route-7", "route-8", "route-9"]],
    ["unseen region", 700, 'no anchors matched "unseen region"; other remembered anchors (cross-distance, observed only, showing 6 of 12, 3 self-placed):', ["route-7", "route-8", "route-9"]],
    ["unseen region", 1_200, 'no anchors matched "unseen region"; other remembered anchors (cross-distance, observed only, showing 6 of 12, 3 self-placed):', ["route-7", "route-8", "route-9"]],
  ] as const) {
    const spatial = createSpatialResourceProvider({
      provider, facts, scope, resourceScope: { type: "world", worldId: scope.worldId },
      target: { kind: "metric-window", bounds: { kind: "bounds-2d", frameRef, min: [0, 0], max: [0, 0] } },
      limits: SPATIAL_DEFAULT_LIMITS, maxContentChars,
    });
    const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
    const result = await service.query({ source: "spatial", query }, service.createCallContext());
    if (maxContentChars !== undefined) assert.equal(result.truncated, true, query);
    const lines = result.entries[0]?.content.split("\n") ?? [];
    assert.equal(lines.find(line => line.includes("remembered anchors (")), header, query);
    assert.deepEqual(lines.filter(line => line.includes("[self-placed]")).map(line => line.split(" ")[2]), routes, query);
  }
});

test("spatial queries center and filter remembered anchors", async (t) => {
  const providerId = "spatial:survey";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const sourceIdentity = { worldKey: "test-world", sourceId: "test-voxel-source" };
  const gridBinding = makeBinding({ providerId });
  const voxelBinding = { ...gridBinding, ...sourceIdentity };
  const grid = createFakeGridProvider({ providerId, frameRef });
  const voxel = createSectionedVoxelSpatialFactsPort({
    source: {
      ...voxelBinding,
      providerId,
      describeSpace: () => ({ frame: metricFrame3D(), maxSectionWindow: 64 }),
      async acquireWindow() {
        return {
          read: () => ({ sections: [] }),
          release: async () => {},
        };
      },
    },
  });
  const windowQueries = [
    "y=2",
    "x=-5..5 y=10..20",
    "y=2 10 20",
    "y = 2 10 20",
    "z: 1..4 10 20",
    "x=-5 .. 5 10 20",
    "x: -5 ~ 5 10 20",
    "near 31 10 -195.5",
    "near 31 10 -195:tag",
    "near 31 10 -195~196",
    "near 31 10 -195 .. -190",
    "near site_31 10 -195",
    "near 31 10 -195tag",
    "near 31 9007199254740992 -195",
    "near (31, 10, -9007199254740992)",
    "surface  around  outcrop",
  ];
  for (const [query, center, filter, coordinates, distance, mode] of [
    ["resource_node near (75, 67, -240)", [75, 67, -240], "resource_node", [78, 67, -236], 5],
    ["(80, 47, -195)", [80, 47, -195], undefined, [80, 53, -195], 6],
    ["resource_node near -99 69 -48 passages", [-99, 69, -48], "resource_node passages", [-99, 69, -45], 3],
    ["station_alpha 31 10 -195", [31, 10, -195], "station_alpha", [34, 14, -195], 5],
    ["near 96 67 -239", [96, 67, -239], undefined, [96, 63, -239], 4],
    ["At 96 67 -239", [96, 67, -239], undefined, [96, 63, -239], 4, "empty"],
    ["resource_node AT 31 10 -195  passages AROUND (75, 67, -240)", [31, 10, -195], "resource_node passages", [34, 14, -195], 5],
    ["9007199254740992 10 -195 station_at (75, 67, -240)", [75, 67, -240], "9007199254740992 10 -195 station_at", [78, 67, -236], 5],
    ["unknown_tag near 96 67 -239", [96, 67, -239], "unknown_tag", [96, 67, -247], 8, "unmatched"],
    ["resource_node near 96 67 -239", [2, 2], "resource_node near 96 67 -239", [5, 6], 5, "grid"],
    ["", [2, 2, 2], undefined, [2, 2, 4], 2],
    ...windowQueries.map((query) => [query, [2, 2, 2], query, [2, 2, 4], 2] as const),
  ] as const) {
    await t.test(query || "empty query", async () => {
      const isGrid = mode === "grid";
      const scope = {
        ...makeScope({ providerId, spaceId: grid.spaceId, representation: isGrid ? "grid-2d" : "voxel-3d", frameRef }),
        ...(isGrid ? {} : sourceIdentity),
      };
      const searches: SpatialAnchorSearchQuery[] = [];
      const facts = createSpatialFactsBridge({
        binding: isGrid ? gridBinding : voxelBinding,
        port: {
          ...(isGrid ? grid : voxel),
          async searchAnchors(search) {
            searches.push(search);
            const found = mode !== "empty" && (mode !== "unmatched" || search.query === undefined);
            return {
              anchors: found ? [{ id: "a1", category: "place", coordinates, label: "resource_node", observedAt: 1 }] : [],
              truncated: false,
              diagnostics: emptyDiagnostics(),
            };
          },
        },
      });
      const spatial = createSpatialResourceProvider({
        provider: createSpatialCognitionProvider({ facts }),
        facts, scope, resourceScope: { type: "world", worldId: scope.worldId },
        target: {
          kind: "metric-window",
          bounds: isGrid
            ? { kind: "bounds-2d", frameRef, min: [0, 0], max: [4, 4] }
            : { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [4, 4, 4] },
        },
        limits: SPATIAL_DEFAULT_LIMITS,
      });
      const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
      const result = await service.query({ source: "spatial", query }, service.createCallContext());
      const expectedSearches = mode === "unmatched" ? [[center, filter], [center, undefined]] : [[center, filter]];
      assert.deepEqual(searches.map(search => [search.center, search.query]), expectedSearches);
      const lines = result.entries[0]?.content.split("\n") ?? [];
      const header = lines.find(line => line.includes("remembered anchors ("));
      const unmatched = mode === "unmatched" ? 'no anchors matched "unknown_tag"; other ' : "";
      assert.equal(header, mode === "empty" ? undefined : `${unmatched}remembered anchors (cross-distance, observed only, 1):`);
      if (mode !== "empty") {
        assert.ok(lines.includes(`- [place] resource_node @(${coordinates.join(",")}) ${distance}m`));
      }
    });
  }
});

test("spatial query budgets prioritize matched anchors over local detail", async (t) => {
  const providerId = "spatial:survey";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
  const elements = [-8, -4, 0, 4, 8].flatMap(x =>
    Array.from({ length: 4 }, (_, z): SpatialElementFact[] => [
      { partitionId: "p0", coordinates: [x, 0, z], state: "empty" },
      { partitionId: "p0", coordinates: [x, 2, z], state: "occupied", material: "survey_roof" },
      { partitionId: "p0", coordinates: [x, -1, z], state: "occupied", material: "survey_floor" },
      { partitionId: "p0", coordinates: [x + 1, 0, z], state: "occupied", material: "survey_wall" },
    ]).flat());
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...voxel,
      async readWindow(request, context) {
        const result = await voxel.readWindow(request, context);
        return { ...result, snapshot: { ...result.snapshot, elements } };
      },
      async searchAnchors() {
        return {
          anchors: ["north", "south", "east", "west"].map(label => ({
            id: label, category: "place", label, coordinates: [0, 0, 4], observedAt: 1,
            note: "Survey marker with a recorded reference point.",
          })),
          truncated: false,
          diagnostics: emptyDiagnostics(),
        };
      },
    },
  });
  const provider = createSpatialCognitionProvider({ facts });
  for (const [label, maxContentChars] of [["full detail", 5_500], ["tight budget", 1_000]] as const) {
    await t.test(label, async () => {
      const spatial = createSpatialResourceProvider({
        provider, facts, scope, resourceScope: { type: "world", worldId: scope.worldId },
        target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, min: [-10, -2, 0], max: [10, 2, 4] } },
        limits: SPATIAL_DEFAULT_LIMITS, maxContentChars,
      });
      const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
      const result = await service.query({ source: "spatial", query: "survey" }, service.createCallContext());
      const content = result.entries[0]?.content ?? "";
      assert.ok(content.length <= maxContentChars);
      if (label === "full detail") {
        assert.match(content, /observed roofed cavities:[\s\S]*matching materials:[\s\S]*remembered anchors/);
      } else {
        assert.equal(result.truncated, true);
      }
      assert.deepEqual(content.split("\n").filter(line => line.startsWith("- [place]")), [
        "- [place] north @(0,0,4) 2m (Survey marker with a recorded reference point.)",
        "- [place] south @(0,0,4) 2m (Survey marker with a recorded reference point.)",
        "- [place] east @(0,0,4) 2m (Survey marker with a recorded reference point.)",
        "- [place] west @(0,0,4) 2m (Survey marker with a recorded reference point.)",
      ]);
    });
  }
});

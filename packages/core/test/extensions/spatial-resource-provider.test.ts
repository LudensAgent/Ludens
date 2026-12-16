import assert from "node:assert/strict";
import test from "node:test";

import {
  SPATIAL_DEFAULT_LIMITS, createSpatialCognitionProvider, createSpatialFactsBridge,
  type SpatialAnchorFact, type SpatialAnchorSearchQuery, type SpatialBounds3, type SpatialElementFact,
  type SpatialPartitionSummary, type SpatialRecallConcept,
} from "@ludensagent/cognitive-resources/spatial";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import { createSectionedVoxelSpatialFactsPort } from "@ludensagent/core/extensions/spatial-facts-bridge.ts";
import { createSpatialResourceProvider } from "@ludensagent/core/extensions/spatial-resource-provider.ts";
import {
  createFakeGridProvider, emptyDiagnostics, makeBinding, makeScope, metricFrame3D, resourceRef,
} from "../../../cognitive-resources/test/spatial-fake-providers.ts";
import { createFakeVoxelProvider } from "../../../cognitive-resources/test/spatial-fake-voxel.ts";
import { TEST_ACCESS } from "./helpers.ts";
import { resourceView } from "./resource-helpers.ts";

function voxelCell(coordinates: readonly number[], state: SpatialElementFact["state"]): SpatialElementFact {
  return { partitionId: "p0", coordinates, state };
}

function standableColumn([x, y, z]: readonly [number, number, number]) {
  return [
    voxelCell([x, y - 1, z], "occupied"),
    voxelCell([x, y, z], "empty"),
    voxelCell([x, y + 1, z], "empty"),
  ];
}

function observedVoxelWindow(
  { min, max }: Pick<SpatialBounds3, "min" | "max">,
  feet: ReadonlyArray<readonly [number, number, number]>,
) {
  const cells = new Map<string, SpatialElementFact>();
  for (let x = min[0]; x <= max[0]; x += 1) {
    for (let y = min[1]; y <= max[1]; y += 1) {
      for (let z = min[2]; z <= max[2]; z += 1) {
        cells.set(`${x},${y},${z}`, voxelCell([x, y, z], "occupied"));
      }
    }
  }
  for (const cell of feet.flatMap(standableColumn)) cells.set(cell.coordinates.join(","), cell);
  return cells;
}

async function voxelSummary(
  elements: readonly SpatialElementFact[],
  bounds: Pick<SpatialBounds3, "min" | "max">,
  visitedCells?: ReadonlyArray<readonly number[]>,
  liveVisitedCells?: ReadonlyArray<readonly number[]>,
) {
  const providerId = "spatial:survey";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...voxel,
      async readWindow(request, context) {
        const result = await voxel.readWindow(request, context);
        return { ...result, snapshot: { ...result.snapshot, elements } };
      },
    },
  });
  const context = { provider: createSpatialCognitionProvider({ facts }), facts, scope, visitedCells };
  const spatial = createSpatialResourceProvider({
    ...context,
    resourceScope: { type: "world", worldId: scope.worldId },
    target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, ...bounds } },
    limits: SPATIAL_DEFAULT_LIMITS,
    resolveContext: liveVisitedCells === undefined ? undefined : () => ({ ...context, visitedCells: liveVisitedCells }),
  });
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
  const result = await service.query({ source: "spatial", query: "overview" }, service.createCallContext());
  assert.ok(result.entries[0]);
  return result.entries[0].content.split("\n");
}

test("walkable frontiers require observed support and clearance beside an in-window unknown step", async (t) => {
  const bounds = { min: [-2, -1, -2], max: [2, 2, 2] } as const;
  for (const { label, feet, missing = [], unknown = [], blocked = [], materials = {}, visitedCells, expected } of [
    {
      label: "potential step down from the horizontal center", feet: [[0, 0, 0]], missing: ["1,-1,0"],
      expected: "E(1 cell, y=0, near (0,0,0))",
    },
    {
      label: "explicitly unknown level neighbor", feet: [[0, 0, 0]], unknown: ["0,0,-1"],
      expected: "N(1 cell, y=0, near (0,0,0))",
    },
    {
      label: "supplied empty trail labels the frontier unvisited",
      feet: [[0, 0, 0]], missing: ["1,0,0"], visitedCells: [],
      expected: "E(1 cell, y=0, near (0,0,0)[unvisited])",
    },
    {
      label: "mixed visited and unvisited cells prefer the nearest unvisited frontier sample",
      feet: [[1, 0, 0], [2, 1, 0], [0, 0, -1]], missing: ["1,1,1", "2,2,1", "0,-1,-2"],
      visitedCells: [[3.25, 0.8, 0.25], [0, 1, -1]],
      expected: "E(2 cells, y=0..1, near (2,1,0)[1/2 unvisited]); N(1 cell, y=0, near (0,0,-1)[unvisited])",
    },
    {
      label: "unvisited bearings rank ahead of fully visited bearings and include observed floor materials",
      feet: [[1, 0, 0], [2, 0, 0], [0, 0, -1]], missing: ["1,1,1", "2,1,1", "0,-1,-2"],
      materials: { "1,-1,0": "basalt", "2,-1,0": "basalt", "0,-1,-1": "masonry_brick" },
      visitedCells: [[2, 0, 0]],
      expected: "N(1 cell, y=0, near (0,0,-1)[unvisited, on masonry_brick]); E(2 cells, y=0, near (1,0,0)[visited, on basalt])",
    },
    {
      label: "floor material appears even without a visited trail",
      feet: [[0, 0, 0]], missing: ["1,0,0"],
      materials: { "0,-1,0": "masonry_brick" },
      expected: "E(1 cell, y=0, near (0,0,0)[on masonry_brick])",
    },
    {
      label: "eight bearings capped to six by distance and bearing",
      feet: [[1, 0, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, -1], [-1, 0, -1], [1, 0, 1], [-1, 0, 1]],
      missing: ["2,1,0", "0,1,-2", "0,1,2", "-2,1,0", "1,1,-2", "-1,1,-2", "1,1,2", "-1,1,2"],
      expected: [
        "E(1 cell, y=0, near (1,0,0))", "N(1 cell, y=0, near (0,0,-1))",
        "S(1 cell, y=0, near (0,0,1))", "W(1 cell, y=0, near (-1,0,0))",
        "NE(1 cell, y=0, near (1,0,-1))", "NW(1 cell, y=0, near (-1,0,-1))",
      ].join("; "),
    },
    { label: "unknown floor", feet: [[0, 0, 0]], missing: ["0,-1,0", "1,0,0"] },
    { label: "blocked headroom", feet: [[0, 0, 0]], blocked: ["0,1,0"], missing: ["1,0,0"] },
    { label: "diagonal gap only", feet: [[0, 0, 0]], missing: ["1,0,1"] },
    { label: "window edge alone", feet: [[2, 0, 0]] },
    { label: "clearance extends above window", feet: [[2, 2, 0]], missing: ["1,2,0"] },
  ] satisfies ReadonlyArray<{
    label: string;
    feet: ReadonlyArray<readonly [number, number, number]>;
    missing?: readonly string[];
    unknown?: readonly string[];
    blocked?: readonly string[];
    materials?: Readonly<Record<string, string>>;
    visitedCells?: ReadonlyArray<readonly number[]>;
    expected?: string;
  }>) {
    await t.test(label, async () => {
      const floorMaterials: Readonly<Record<string, string | undefined>> = materials;
      const cells = observedVoxelWindow(bounds, feet);
      const elements = [...cells].flatMap(([key, cell]) => {
        if (missing.includes(key)) return [];
        const material = floorMaterials[key];
        const withMaterial = material === undefined ? cell : { ...cell, material };
        if (unknown.includes(key)) return [{ ...withMaterial, state: "unknown" as const }];
        if (blocked.includes(key)) return [{ ...withMaterial, state: "occupied" as const }];
        return [withMaterial];
      });
      const lines = await voxelSummary(elements, bounds, visitedCells);
      assert.equal(
        lines.find(line => line.startsWith("walkable frontiers ")),
        expected === undefined ? undefined : `walkable frontiers (standable adjacent to unknown): ${expected}`,
      );
    });
  }
});

test("walkable passages describe connected steps, junctions, narrow spans, and observed tips", async (t) => {
  const bounds = { min: [-4, -2, -4], max: [4, 3, 4] } as const;
  const branch = [
    [0, 0, -3], [0, 0, -2], [0, 0, -1], [0, 0, 0], [0, 0, 1], [0, 0, 2],
    [1, 1, 0], [2, 2, 0], [3, 2, 0],
  ] as const;
  const passage = "- 9 cells, y=0..2 x=0..3 z=-3..2 | steps y=0..2 | junctions=(0,0,0)"
    + " | narrow spans=8 cells (1-wide) | dead-ends=(0,0,2), (3,2,0)";
  for (const { label, feet, missing, visitedCells, liveVisitedCells, expected } of [
    {
      label: "stair branch and two observed dead-ends beside an unresolved tip",
      feet: branch, missing: "1,-1,-3", expected: [passage],
    },
    {
      label: "live fractional trail matches standable cells within one voxel per axis",
      feet: branch, missing: "1,-1,-3", visitedCells: [[0, 0, -3]],
      liveVisitedCells: [[0.3, 0.8, 2.2], [2.2, 2.6, 0.9], [2.3, 2.8, 0.1], [Infinity, 0, 0], [0, -3]],
      expected: [`${passage} | visited=5/9 cells | armsFromCenter: N=unvisited, E=visited, S=visited`],
    },
    {
      label: "wide surface reports the two nearest junctions",
      feet: [-1, 0, 1].flatMap(x => [-1, 0, 1].map(z => [x, 0, z] as const)),
      expected: ["- 9 cells, y=0 x=-1..1 z=-1..1 | junctions=(0,0,0), (-1,0,0)"],
    },
    {
      label: "clipped tips remain unresolved",
      feet: [...branch, [4, 2, 0]], missing: "1,-1,-3",
      expected: [
        "- 10 cells, y=0..2 x=0..4 z=-3..2 | steps y=0..2 | junctions=(0,0,0)"
          + " | narrow spans=9 cells (1-wide) | dead-ends=(0,0,2)",
      ],
    },
    {
      label: "near-center cap and separation across diagonal and tall steps",
      feet: [[0, 0, 0], [1, 2, 0], [1, 0, 1], [-1, 0, 1], [3, 0, 3]],
      expected: [
        "- 1 cell, y=0 x=0..0 z=0..0",
        "- 1 cell, y=0 x=-1..-1 z=1..1",
        "- 1 cell, y=0 x=1..1 z=1..1",
        "- 1 cell, y=2 x=1..1 z=0..0",
      ],
    },
    { label: "fewer than four standable cells", feet: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], expected: [] },
  ] satisfies ReadonlyArray<{
    label: string;
    feet: ReadonlyArray<readonly [number, number, number]>;
    missing?: string;
    visitedCells?: ReadonlyArray<readonly number[]>;
    liveVisitedCells?: ReadonlyArray<readonly number[]>;
    expected: readonly string[];
  }>) {
    await t.test(label, async () => {
      const cells = observedVoxelWindow(bounds, feet);
      if (missing !== undefined) cells.delete(missing);
      const lines = await voxelSummary([...cells.values()], bounds, visitedCells, liveVisitedCells);
      const header = lines.indexOf("walkable passages:");
      if (expected.length === 0) {
        assert.equal(header, -1);
      } else {
        assert.ok(header >= 0);
        const nextSection = lines.findIndex((line, index) => index > header && !line.startsWith("- "));
        const summaries = lines.slice(header + 1, nextSection < 0 ? undefined : nextSection)
          .map(line => line.split(" | ").filter(detail => !/^(?:verticalLinks|unvisitedBranches)=/.test(detail)).join(" | "));
        assert.deepEqual(summaries, expected);
      }
    });
  }
});

test("local junctions and passages report the trail beyond the center and across elevations", async (t) => {
  const bounds = { min: [-15, -9, -15], max: [15, 9, 15] } as const;
  const steps = Array.from({ length: 14 }, (_, index) => index + 1);
  const feet = [
    [0, 0, 0] as const,
    ...steps.flatMap(distance => [
      [distance, 0, 0], [-distance, 0, 0], [0, 0, distance], [0, Math.min(distance, 7), -distance],
    ] as const),
  ];
  const elements = observedVoxelWindow(bounds, feet);
  elements.set("1,7,-8", voxelCell([1, 7, -8], "unknown"));
  elements.delete("2,0,1");
  elements.delete("15,0,0");
  const localSummary = "local room/junction (R<=12m): 41 walkable cells, y=0..4";
  const vertical = "(0,0,0)->(0,7,-7)";
  for (const { label, trail, floorMaterial, arms, tag, branches } of [
    {
      label: "inner trail leaves outer corridors and the upper landing unvisited",
      trail: [
        ...feet.filter(([x, , z]) => Math.abs(x) + Math.abs(z) <= 3),
        [10, 0, 0],
      ],
      arms: "N=partial(10/12 unvisited), E=partial(7/12 unvisited), S=partial(10/12 unvisited), W=partial(10/12 unvisited)",
      tag: "unvisited",
      branches: "unvisitedBranches=(0,7,-8)[N,+7y], (14,0,0)[E], (-5,0,0)[W], (0,0,5)[S]",
    },
    {
      label: "inner trail with observed floor materials tags unvisited branches with their support material",
      trail: [
        ...feet.filter(([x, , z]) => Math.abs(x) + Math.abs(z) <= 3),
        [10, 0, 0],
      ],
      floorMaterial: "masonry_brick",
      arms: "N=partial(10/12 unvisited), E=partial(7/12 unvisited), S=partial(10/12 unvisited), W=partial(10/12 unvisited)",
      tag: "unvisited",
      branches: "unvisitedBranches=(0,7,-8)[N,+7y, on masonry_brick], (14,0,0)[E, on masonry_brick], (-5,0,0)[W, on masonry_brick], (0,0,5)[S, on masonry_brick]",
    },
    {
      label: "fully visited component omits unvisited branch samples",
      trail: feet,
      arms: "N=visited, E=visited, S=visited, W=visited",
      tag: "visited",
      branches: undefined,
    },
  ] satisfies ReadonlyArray<{
    label: string;
    trail: ReadonlyArray<readonly number[]>;
    floorMaterial?: string;
    arms: string;
    tag: string;
    branches?: string;
  }>) {
    await t.test(label, async () => {
      const testElements = [...elements.values()].map(cell =>
        floorMaterial !== undefined && cell.state === "occupied" ? { ...cell, material: floorMaterial } : cell);
      const lines = await voxelSummary(testElements, bounds, trail);
      const header = lines.indexOf("walkable passages:");
      assert.ok(header >= 0, lines.join("\n"));
      const passage = lines[header + 1]!;
      const details = passage.split(" | ");
      assert.ok(details.includes(`armsFromCenter: ${arms}`), passage);
      assert.equal(details[details.indexOf("steps y=0..7") + 1], `verticalLinks=${vertical}`);
      assert.equal(details.find(detail => detail.startsWith("unvisitedBranches=")), branches);
      const local = lines[header - 1]!;
      assert.ok(local.startsWith(`${localSummary} | exits: `), local);
      for (const exit of ["E@(12,0,0)", "S@(0,0,12)", "W@(-12,0,0)"]) {
        assert.ok(local.includes(`${exit}[${tag}]`), local);
      }
      assert.ok(local.endsWith(` | vertical: ${vertical}[${tag}]`), local);
    });
  }
});

test("local summaries distinguish unknown exits, separate stair runs, and single-step bumps", async (t) => {
  const bounds = { min: [-11, -4, -3], max: [11, 4, 3] } as const;
  const floor = Array.from({ length: 21 }, (_, index) => [index - 10, 0, 0] as const);
  for (const { label, feet, gaps, trail, local, links } of [
    {
      label: "level gap wins its bearing over a nearer elevation-only gap",
      feet: [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]],
      gaps: [[0, 1, -1], [1, 1, -1], [2, 0, -1]],
      trail: [[3, 1, 0]],
      local: "local room/junction (R<=12m): 4 walkable cells, y=0 | exits: E@(2,0,0)[visited], N@(0,0,0)[unvisited]",
    },
    {
      label: "separate one-step rises and drops on a level floor do not form a stair run",
      feet: [[-4, -1, 0], [-3, 0, 0], [-2, 0, 0], [-1, 0, 0], [0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 1, 0]],
    },
    {
      label: "a component outside the seed radius only appears in the passage summary",
      feet: [[5, 0, 0], [6, 0, 0], [7, 0, 0], [8, 0, 0]],
      gaps: [[9, 0, 0]],
    },
    {
      label: "local and passage stair runs use their own spacing, and descent tags the lower endpoint",
      feet: [
        ...floor, [0, -1, 1], [0, -2, 2],
        ...[-10, -5, 5, 10].flatMap(x => [[x, 1, 1], [x, 2, 2]] as const),
      ],
      trail: [[0, 0, 0], [5, 1, 1]],
      local: "local room/junction (R<=12m): 31 walkable cells, y=-2..2"
        + " | vertical: (0,-2,2)->(0,0,0)[unvisited], (-5,0,0)->(-5,2,2)[unvisited], (5,0,0)->(5,2,2)[visited]",
      links: "verticalLinks=(0,-2,2)->(0,0,0), (-10,0,0)->(-10,2,2), (10,0,0)->(10,2,2)",
    },
  ] satisfies ReadonlyArray<{
    label: string;
    feet: ReadonlyArray<readonly [number, number, number]>;
    gaps?: ReadonlyArray<readonly [number, number, number]>;
    trail?: ReadonlyArray<readonly number[]>;
    local?: string;
    links?: string;
  }>) {
    await t.test(label, async () => {
      const elements = observedVoxelWindow(bounds, feet);
      for (const gap of gaps ?? []) elements.set(gap.join(","), voxelCell(gap, "unknown"));
      const lines = await voxelSummary([...elements.values()], bounds, trail);
      assert.equal(lines.find(line => line.startsWith("local room/junction ")), local);
      const header = lines.indexOf("walkable passages:");
      assert.ok(header >= 0, lines.join("\n"));
      assert.equal(lines[header + 1]?.split(" | ").find(detail => detail.startsWith("verticalLinks=")), links);
    });
  }
});

test("roofed cavities separate local ceilings from distant overhead observations", async (t) => {
  const bounds = { min: [0, 0, 0], max: [15, 12, 0] } as const;
  for (const [label, roofLevels, expected] of [
    ["adjacent interior and larger high-ceiling void", [8, 5, 5, 5, 9, 9, 9, 9, 9, 9], [
      "- 4 cells x=0..3 y=0..0 z=0..0 (4x1x1, center Y offset=-6) | enclosure=enclosed",
      "- 6 cells x=4..9 y=0..0 z=0..0 (6x1x1, center Y offset=-6) | enclosure=high-ceiling",
    ]],
    ["high-ceiling only beside open sky", [9, 9, 9, 9, 0, 0], [
      "- 4 cells x=0..3 y=0..0 z=0..0 (4x1x1, center Y offset=-6) | enclosure=high-ceiling",
    ]],
    ["local ceilings only", [8, 8, 8, 8], [
      "- 4 cells x=0..3 y=0..0 z=0..0 (4x1x1, center Y offset=-6)",
    ]],
    ["near-center corridor precedes larger enclosed and high-ceiling cavities", [
      8, 8, 8, 8, 8, 0, 8, 8, 8, 8, 9, 9, 9, 9, 9, 9,
    ], [
      "- 4 cells x=6..9 y=0..0 z=0..0 (4x1x1, center Y offset=-6) | enclosure=enclosed",
      "- 5 cells x=0..4 y=0..0 z=0..0 (5x1x1, center Y offset=-6) | enclosure=enclosed",
      "- 6 cells x=10..15 y=0..0 z=0..0 (6x1x1, center Y offset=-6) | enclosure=high-ceiling",
    ]],
  ] as const) {
    await t.test(label, async () => {
      const elements = roofLevels.flatMap((roof, x) => [
        voxelCell([x, 0, 0], "empty"),
        ...(roof === 0 ? [] : [voxelCell([x, roof, 0], "occupied"), voxelCell([x, 12, 0], "occupied")]),
      ]);
      const lines = await voxelSummary(elements, bounds);
      const header = lines.indexOf("observed roofed cavities:");
      assert.ok(header >= 0);
      const nextSection = lines.findIndex((line, index) => index > header && !line.startsWith("- "));
      assert.deepEqual(
        lines.slice(header + 1, nextSection < 0 ? undefined : nextSection)
          .map(line => line.replace(/ \| frontiers=.*$/, "")),
        expected,
      );
    });
  }
});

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
    "- [place] survey datum @(0,3,4) 5m S +3y[1 observed][self-placed][stale]",
    "- [place] survey area ~near(0,3,4)±6m 5m S +3y[1 observed] (approximate ±6m area, only 1 isolated unit observed so far, not exact coordinate)",
    "- [place] survey region ~near(0,3,4)±16m 5m S +3y[248 observed] (Estimated from a distance.)",
    "- [place] survey zone ~near(0,3,4)±4m 5m S +3y[248 observed] (approximate ±4m area, ~248 observed, not exact coordinate)",
    "- [place] survey patch ~near(0,3,4)±8m 5m S +3y (approximate ±8m area only, not exact coordinate)",
    "- [place] survey north @(0,3,4) 5m S +3y (North reading; estimated area)",
    "- [place] survey south @(0,3,4) 5m S +3y (South reading)",
    "- [place] survey east @(0,3,4) 5m S +3y (East reading; separate estimate)",
    "- [place] survey west ~near(0,3,4)±4m 5m S +3y",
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
    "near 52, 35, -9007199254740992",
    "x=-10..10 y=0..20 z=9007199254740992",
    "surface  around  outcrop",
  ];
  for (const [query, center, filter, coordinates, distanceTag, mode] of [
    ["resource_node near (75, 67, -240)", [75, 67, -240], "resource_node", [78, 67, -236], "5m SE"],
    ["resource_node near 52,35,-235", [52, 35, -235], "resource_node", [52, 35, -232], "3m S"],
    ["52, 35, -235", [52, 35, -235], undefined, [52, 39, -235], "4m +4y"],
    ["resource_node cluster near y 30-50 around x 20..70 z -230..-190", [45, 40, -210], "resource_node cluster", [45, 40, -206], "4m S"],
    ["x=-10..10 y=0..20 z=30~50", [0, 10, 40], undefined, [0, 15, 40], "5m +5y"],
    ["x=10 y=-20 z=30 resource_node", [10, -20, 30], "resource_node", [13, -16, 30], "5m E +4y"],
    ["(80, 47, -195)", [80, 47, -195], undefined, [80, 53, -195], "6m +6y"],
    ["resource_node near -99 69 -48 passages", [-99, 69, -48], "resource_node passages", [-99, 69, -45], "3m S"],
    ["station_alpha 31 10 -195", [31, 10, -195], "station_alpha", [34, 14, -195], "5m E +4y"],
    ["near 96 67 -239", [96, 67, -239], undefined, [96, 63, -239], "4m -4y"],
    ["At 96 67 -239", [96, 67, -239], undefined, [96, 63, -239], undefined, "empty"],
    ["resource_node AT 31 10 -195  passages AROUND (75, 67, -240)", [31, 10, -195], "resource_node passages", [34, 14, -195], "5m E +4y"],
    ["9007199254740992 10 -195 station_at (75, 67, -240)", [75, 67, -240], "9007199254740992 10 -195 station_at", [78, 67, -236], "5m SE"],
    ["unknown_tag near 96 67 -239", [96, 67, -239], "unknown_tag", [96, 67, -247], "8m N", "unmatched"],
    ["resource_node near 96 67 -239", [2, 2], "resource_node near 96 67 -239", [5, 6], "5m", "grid"],
    ["resource_node near (2,2,2)", [2, 2, 2], "resource_node", [2.25, 4.6, 2.25], "3m +3y"],
    ["", [2, 2, 2], undefined, [2, 2, 4], "2m S"],
    ...windowQueries.map((query) => [query, [2, 2, 2], query, [2, 2, 4], "2m S"] as const),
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
        assert.equal(
          lines.find(line => line.startsWith("- [place] resource_node ")),
          `- [place] resource_node @(${coordinates.join(",")}) ${distanceTag}`,
        );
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
      { partitionId: "p0", coordinates: [x, 1, z], state: "empty" },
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
  for (const [label, maxContentChars, frontierLines] of [
    ["full detail", 5_500, 2],
    ["tight budget", 1_000, 2],
    ["nearest frontier groups only", 850, 2],
    ["anchors fit without frontiers", 700, 0],
  ] as const) {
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
      const frontiers = content.split("\n").filter(line => /^(?:open|walkable) frontiers /.test(line));
      assert.equal(frontiers.length, frontierLines, content);
      if (label === "nearest frontier groups only") {
        assert.deepEqual(frontiers.map(line => line.split("; ").length), [1, 1]);
      }
      if (label === "full detail") {
        assert.equal(content.split("\n").filter(line => line.includes("(1-wide)")).length, 4);
        assert.match(content, /\nwalkable passages:/);
        assert.match(content, /observed roofed cavities:[\s\S]*matching materials:[\s\S]*remembered anchors/);
      } else {
        assert.equal(result.truncated, true);
        assert.doesNotMatch(content, /\nwalkable passages:/);
      }
      assert.deepEqual(content.split("\n").filter(line => line.startsWith("- [place]")), [
        "- [place] north @(0,0,4) 2m S (Survey marker with a recorded reference point.)",
        "- [place] south @(0,0,4) 2m S (Survey marker with a recorded reference point.)",
        "- [place] east @(0,0,4) 2m S (Survey marker with a recorded reference point.)",
        "- [place] west @(0,0,4) 2m S (Survey marker with a recorded reference point.)",
      ]);
    });
  }
});

test("spatial anchor summaries rank multi-unit approximate patches, retain nearest label anchor, and honor explicit larger limits", async () => {
  const providerId = "spatial:survey";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
  const anchors: SpatialAnchorFact[] = [
    { id: "near-single", category: "resource", label: "ore_node", coordinates: [8, 0, 0], observedAt: 1, approximateRadius: 6, observedCount: 1 },
    ...Array.from({ length: 5 }, (_, index) => ({
      id: `scatter-${index}`, category: "resource" as const, label: "ore_node",
      coordinates: [20 + index * 10, 0, 0], observedAt: 1, approximateRadius: 6, observedCount: 1,
    })),
    ...Array.from({ length: 11 }, (_, index) => ({
      id: `pair-${index}`, category: "resource" as const, label: "ore_node",
      coordinates: [90 + index * 10, 0, 0], observedAt: 1, approximateRadius: 6, observedCount: 2,
    })),
    { id: "rich-vein", category: "resource", label: "ore_node", coordinates: [240, 0, 0], observedAt: 1, approximateRadius: 6, observedCount: 5 },
  ];
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...voxel,
      async searchAnchors({ limit }) {
        return { anchors: anchors.slice(0, limit), totalMatched: anchors.length, truncated: false, diagnostics: emptyDiagnostics() };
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

  for (const [label, limit, expectedCount, leadingCoords] of [
    ["default entry page limit keeps 12-anchor cap with richest + nearest + multi-unit veins", 4, 12, ["(240,0,0)", "(8,0,0)", "(90,0,0)", "(100,0,0)"]],
    ["explicit larger provider limit expands displayed anchors", 15, 15, ["(240,0,0)", "(8,0,0)", "(90,0,0)", "(100,0,0)"]],
  ] as const) {
    const res = await spatial.query({ query: "ore_node", limit }, service.createCallContext());
    const entries = (res.entries[0]?.content.split("\n") ?? []).filter(line => line.startsWith("- [resource] ore_node "));
    assert.equal(entries.length, expectedCount, label);
    assert.deepEqual(
      entries.slice(0, leadingCoords.length).map(line => line.match(/~near(\([^)]+\))/)?.[1]),
      leadingCoords,
      label,
    );
    assert.ok(!entries.slice(0, 12).some(line => line.includes("(20,0,0)")), label);
  }
});

test("unmatched query fallback prioritizes semantic places and containers ahead of raw resource patches", async () => {
  const providerId = "spatial:fallback-priority";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
  const anchors: SpatialAnchorFact[] = [
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `res-${index}`, category: "resource" as const, label: `timber_patch_${index}`,
      coordinates: [10 + index * 5, 0, 0], observedAt: 1, approximateRadius: 8, observedCount: 10,
      note: "Verbose timber patch note that should not crowd out landmarks.",
    })),
    { id: "place-1", category: "place", label: "base_camp", coordinates: [40, 0, 0], observedAt: 2 },
    { id: "container-1", category: "container", label: "supply_chest", coordinates: [42, 0, 0], observedAt: 2 },
    { id: "self-1", category: "place", label: "mine_shaft", origin: "self_placed", coordinates: [50, 0, 0], observedAt: 2 },
  ];
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...voxel,
      async searchAnchors({ query, limit }) {
        const filtered = query ? anchors.filter(a => a.label.includes(query)) : anchors;
        return { anchors: filtered.slice(0, limit), totalMatched: filtered.length, truncated: false, diagnostics: emptyDiagnostics() };
      },
    },
  });
  const spatial = createSpatialResourceProvider({
    provider: createSpatialCognitionProvider({ facts }),
    facts, scope, resourceScope: { type: "world", worldId: scope.worldId },
    target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [0, 0, 0] } },
    limits: SPATIAL_DEFAULT_LIMITS,
    maxContentChars: 1_200,
  });
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
  const res = await spatial.query({ query: "village" }, service.createCallContext());
  const content = res.entries[0]?.content ?? "";
  assert.match(content, /no anchors matched "village"/);
  assert.match(content, /mine_shaft/);
  assert.match(content, /base_camp/);
  assert.match(content, /supply_chest/);
  assert.ok(content.indexOf("mine_shaft") < content.indexOf("base_camp"));
  assert.ok(content.indexOf("base_camp") < content.indexOf("timber_patch_0"));
});

test("broad spatial recall surfaces coarse remembered regions ahead of local slices using adapter vocabulary, core concepts, and tag fallback", async (t) => {
  const providerId = "spatial:broad-recall";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
  const summaries: readonly SpatialPartitionSummary[] = [
    {
      partitionId: "sec:9,5,1",
      bounds: { kind: "bounds-3d", frameRef, min: [144, 16, 80], max: [159, 31, 95] },
      center: [152, 22, 88],
      observedAt: 1_000,
      stale: false,
      openCount: 380,
      enclosedRatio: 0.91,
      maxHorizontalSpan: 6,
      verticalClearanceRange: [2, 10],
      walkableCount: 84,
      elevationRange: [16, 30],
      terrainRelief: 4,
      tags: { rock: 300, crystal_vein: 42 },
      modifiedRatio: 0,
      frontierRatio: 0.35,
    },
    {
      partitionId: "sec:10,5,1",
      bounds: { kind: "bounds-3d", frameRef, min: [160, 16, 80], max: [175, 31, 95] },
      center: [168, 22, 88],
      observedAt: 1_100,
      stale: false,
      openCount: 240,
      enclosedRatio: 0.85,
      maxHorizontalSpan: 5,
      verticalClearanceRange: [2, 8],
      walkableCount: 60,
      elevationRange: [16, 28],
      terrainRelief: 3,
      tags: { rock: 200, "light:artificial": 2 },
      modifiedRatio: 0,
      frontierRatio: 0.1,
    },
    {
      partitionId: "sec:2,1,4",
      bounds: { kind: "bounds-3d", frameRef, min: [32, 64, 16], max: [47, 79, 31] },
      center: [40, 70, 24],
      observedAt: 1_200,
      stale: false,
      openCount: 850,
      enclosedRatio: 0.04,
      maxHorizontalSpan: 12,
      verticalClearanceRange: [12, 16],
      walkableCount: 160,
      elevationRange: [68, 79],
      terrainRelief: 1,
      tags: { turf: 160, fluid_basin: 55 },
      modifiedRatio: 0,
      frontierRatio: 0.02,
    },
  ];
  const vocabulary: readonly SpatialRecallConcept[] = [
    {
      concept: "cavern",
      aliases: ["cavern", "洞穴"],
      predicate: { enclosure: "enclosed", minHorizontalSpan: 4, minVerticalClearance: 2, activity: "natural" },
    },
    {
      concept: "unlit",
      aliases: ["dark", "unlit", "暗"],
      predicate: { excludeTags: ["light:*"] },
    },
    {
      concept: "fluid",
      aliases: ["water", "水"],
      predicate: { includeTags: ["fluid_basin"], minTagCount: 10 },
    },
    {
      concept: "crystal_formation",
      aliases: ["crystal", "水晶岩"],
      predicate: { includeTags: ["crystal_vein"], minTagCount: 4 },
    },
  ];
  let observedMaxPartitions: number | undefined;
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...voxel,
      async searchAnchors() {
        return { anchors: [], totalMatched: 0, truncated: false, diagnostics: emptyDiagnostics() };
      },
      async readPartitionSummaries(query) {
        observedMaxPartitions = query.maxPartitions;
        return { summaries, truncated: false, totalPartitions: summaries.length, diagnostics: emptyDiagnostics() };
      },
    },
  });
  const spatial = createSpatialResourceProvider({
    provider: createSpatialCognitionProvider({ facts }),
    facts,
    scope,
    resourceScope: { type: "world", worldId: scope.worldId },
    target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, min: [70, 64, 50], max: [100, 80, 80] } },
    limits: SPATIAL_DEFAULT_LIMITS,
    recallVocabulary: vocabulary,
    maxContentChars: 900,
  });
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });

  for (const row of [
    {
      label: "composed adapter concepts (dark + cavern) exclude lit section and lead output",
      query: "暗洞穴",
      expectCenter: "~near(152,22,88)",
      rejectSubstring: "light:artificial",
    },
    {
      label: "longer alias suppresses contained shorter alias (水晶岩 does not merge 水)",
      query: "水晶岩",
      expectCenter: "~near(152,22,88)",
      rejectSubstring: "fluid_basin",
    },
    {
      label: "universal core concept (flat) recalls open flat terrain without adapter entry",
      query: "flat",
      expectCenter: "~near(40,70,24)",
      rejectSubstring: "crystal_vein",
    },
    {
      label: "unmatched query falls back to direct tag recall",
      query: "fluid_basin",
      expectCenter: "~near(40,70,24)",
      rejectSubstring: "crystal_vein",
    },
  ] as const) {
    await t.test(row.label, async () => {
      const res = await spatial.query({ query: row.query }, service.createCallContext());
      const content = res.entries[0]?.content ?? "";
      assert.match(content, /Recalled spatial regions for .*\(memory only, not live; verify on arrival\):/, row.label);
      assert.ok(content.includes(row.expectCenter), `${row.label}: expected ${row.expectCenter} in:\n${content}`);
      assert.ok(!content.includes(row.rejectSubstring), `${row.label}: unexpected ${row.rejectSubstring}`);
      assert.equal(observedMaxPartitions, 4096, `${row.label}: broad recall should use summary partition cap`);
    });
  }

  for (const row of [
    {
      label: "declared concept recall with zero matching regions reports factual absence",
      query: "crystal_vein_missing",
      vocabularyExtra: [
        {
          concept: "rare_biome",
          aliases: ["crystal_vein_missing", "absent_region"],
          predicate: { includeTags: ["biome:absent_region"], minTagCount: 1 },
        },
      ] as readonly SpatialRecallConcept[],
      expectEmptyRecallLine: true,
    },
    {
      label: "unmatched non-concept tag fallback with zero hits omits empty recall header",
      query: "nonexistent_tag_xyz",
      vocabularyExtra: [] as readonly SpatialRecallConcept[],
      expectEmptyRecallLine: false,
    },
  ] as const) {
    await t.test(row.label, async () => {
      const providerForCase = createSpatialResourceProvider({
        provider: createSpatialCognitionProvider({ facts }),
        facts,
        scope,
        resourceScope: { type: "world", worldId: scope.worldId },
        target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, min: [70, 64, 50], max: [100, 80, 80] } },
        limits: SPATIAL_DEFAULT_LIMITS,
        recallVocabulary: [...vocabulary, ...row.vocabularyExtra],
        maxContentChars: 900,
      });
      const res = await providerForCase.query({ query: row.query }, service.createCallContext());
      const content = res.entries[0]?.content ?? "";
      const expectedLine = `Recalled spatial regions for "${row.query}": none in observed spatial memory (0 matching regions).`;
      assert.equal(content.includes(expectedLine), row.expectEmptyRecallLine, `${row.label}:\n${content}`);
    });
  }
});

test("multi-label and non-resource spatial anchor queries prioritize nearest per label ahead of distant richer clusters", async (t) => {
  const providerId = "spatial:nearest-first-anchors";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });

  const cases = [
    {
      label: "multi-label mob places put all nearest clusters ascending before any distant larger clusters",
      query: "pig chicken sheep cow",
      anchors: [
        { id: "pig-far", category: "place" as const, label: "pig", coordinates: [415, 0, 0], observedAt: 10, approximateRadius: 8, observedCount: 6 },
        { id: "pig-near", category: "place" as const, label: "pig", coordinates: [134, 0, 0], observedAt: 10, approximateRadius: 4, observedCount: 1 },
        { id: "chicken-far", category: "place" as const, label: "chicken", coordinates: [510, 0, 0], observedAt: 10, approximateRadius: 8, observedCount: 5 },
        { id: "chicken-near", category: "place" as const, label: "chicken", coordinates: [142, 0, 0], observedAt: 10, approximateRadius: 4, observedCount: 1 },
        { id: "sheep-far", category: "place" as const, label: "sheep", coordinates: [751, 0, 0], observedAt: 10, approximateRadius: 8, observedCount: 8 },
        { id: "sheep-near", category: "place" as const, label: "sheep", coordinates: [161, 0, 0], observedAt: 10, approximateRadius: 4, observedCount: 1 },
        { id: "cow-far", category: "place" as const, label: "cow", coordinates: [620, 0, 0], observedAt: 10, approximateRadius: 8, observedCount: 4 },
        { id: "cow-near", category: "place" as const, label: "cow", coordinates: [180, 0, 0], observedAt: 10, approximateRadius: 4, observedCount: 1 },
        // Extra distant richer clusters for additional labels that would crowd out nearest anchors under richest-first
        ...Array.from({ length: 8 }, (_, idx) => ({
          id: `extra-far-${idx}`,
          category: "place" as const,
          label: `fauna_${idx}`,
          coordinates: [450 + idx * 50, 0, 0],
          observedAt: 10,
          approximateRadius: 8,
          observedCount: 9,
        })),
      ] satisfies readonly SpatialAnchorFact[],
      expectedLeadingCoords: ["(134,0,0)", "(142,0,0)", "(161,0,0)", "(180,0,0)"],
      expectedLeadingLabels: ["pig", "chicken", "sheep", "cow"],
    },
    {
      label: "single-label non-resource place ranks nearest ahead of distant richer cluster when capped",
      query: "sheep",
      anchors: [
        { id: "sheep-far", category: "place" as const, label: "sheep", coordinates: [751, 0, 0], observedAt: 10, approximateRadius: 8, observedCount: 8 },
        { id: "sheep-near", category: "place" as const, label: "sheep", coordinates: [161, 0, 0], observedAt: 10, approximateRadius: 4, observedCount: 1 },
        ...Array.from({ length: 12 }, (_, idx) => ({
          id: `sheep-mid-${idx}`,
          category: "place" as const,
          label: "sheep",
          coordinates: [300 + idx * 20, 0, 0],
          observedAt: 10,
          approximateRadius: 4,
          observedCount: 2,
        })),
      ] satisfies readonly SpatialAnchorFact[],
      expectedLeadingCoords: ["(161,0,0)", "(751,0,0)"],
      expectedLeadingLabels: ["sheep", "sheep"],
    },
    {
      label: "single-label resource keeps richest cluster ahead of smaller nearest cluster when capped",
      query: "ore_node",
      anchors: [
        { id: "ore-near", category: "resource" as const, label: "ore_node", coordinates: [8, 0, 0], observedAt: 10, approximateRadius: 2, observedCount: 1 },
        { id: "ore-rich", category: "resource" as const, label: "ore_node", coordinates: [240, 0, 0], observedAt: 10, approximateRadius: 8, observedCount: 20 },
        ...Array.from({ length: 12 }, (_, idx) => ({
          id: `ore-mid-${idx}`,
          category: "resource" as const,
          label: "ore_node",
          coordinates: [40 + idx * 10, 0, 0],
          observedAt: 10,
          approximateRadius: 2,
          observedCount: 3,
        })),
      ] satisfies readonly SpatialAnchorFact[],
      expectedLeadingCoords: ["(240,0,0)", "(8,0,0)"],
      expectedLeadingLabels: ["ore_node", "ore_node"],
    },
  ];

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const facts = createSpatialFactsBridge({
        binding: makeBinding({ providerId }),
        port: {
          ...voxel,
          async searchAnchors({ limit }) {
            return {
              anchors: tc.anchors.slice(0, limit),
              totalMatched: tc.anchors.length,
              truncated: false,
              diagnostics: emptyDiagnostics(),
            };
          },
        },
      });
      const spatial = createSpatialResourceProvider({
        provider: createSpatialCognitionProvider({ facts }),
        facts,
        scope,
        resourceScope: { type: "world", worldId: scope.worldId },
        target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [0, 0, 0] } },
        limits: SPATIAL_DEFAULT_LIMITS,
      });
      const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
      const res = await spatial.query({ query: tc.query, limit: 4 }, service.createCallContext());
      const lines = (res.entries[0]?.content.split("\n") ?? []).filter((line) => line.startsWith("- ["));
      assert.deepEqual(
        lines.slice(0, tc.expectedLeadingCoords.length).map((line) => line.match(/~near(\([^)]+\))/)?.[1]),
        tc.expectedLeadingCoords,
        `${tc.label}:\n${lines.join("\n")}`
      );
      assert.deepEqual(
        lines.slice(0, tc.expectedLeadingLabels.length).map((line) => line.match(/^- \[[^\]]+\] ([^\s]+)/)?.[1]),
        tc.expectedLeadingLabels,
        `${tc.label}:\n${lines.join("\n")}`
      );
    });
  }
});

test("nonStandableMaterials excludes non-standable floors from walkable frontiers, room exits, and passages", async (t) => {
  const bounds = { min: [-3, -1, -3], max: [3, 2, 3] } as const;
  const cases = [
    {
      label: "non-standable fluid floor is excluded from walkable frontiers while solid stone stays standable",
      feet: [[1, 0, 0], [0, 0, -1]] as const,
      missing: ["2,0,0", "0,0,-2"],
      materials: { "1,-1,0": "domain:liquid_hazard", "0,-1,-1": "stone_slab" },
      nonStandableMaterials: ["liquid_hazard"],
      expectedWalkable: "walkable frontiers (standable adjacent to unknown): N(1 cell, y=0, near (0,0,-1)[on stone_slab])",
    },
    {
      label: "all non-standable floors produce no walkable frontiers or walkable passages",
      feet: [[1, 0, 0], [2, 0, 0], [3, 0, 0], [0, 0, 0]] as const,
      missing: ["0,0,-1"],
      materials: {
        "0,-1,0": "liquid_hazard",
        "1,-1,0": "liquid_hazard",
        "2,-1,0": "liquid_hazard",
        "3,-1,0": "liquid_hazard",
      },
      nonStandableMaterials: ["liquid_hazard"],
      expectedWalkable: undefined,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const cells = observedVoxelWindow(bounds, tc.feet);
      const materials: Readonly<Record<string, string | undefined>> = tc.materials;
      const missing: readonly string[] = tc.missing;
      const elements = [...cells].flatMap(([key, cell]) => {
        if (missing.includes(key)) return [];
        const material = materials[key];
        return [material === undefined ? cell : { ...cell, material }];
      });
      const providerId = "spatial:standability";
      const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
      const voxel = createFakeVoxelProvider({ providerId, frameRef });
      const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
      const facts = createSpatialFactsBridge({
        binding: makeBinding({ providerId }),
        port: {
          ...voxel,
          async readWindow(request, context) {
            const result = await voxel.readWindow(request, context);
            return { ...result, snapshot: { ...result.snapshot, elements } };
          },
        },
      });
      const spatial = createSpatialResourceProvider({
        provider: createSpatialCognitionProvider({ facts }),
        facts,
        scope,
        resourceScope: { type: "world", worldId: scope.worldId },
        target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, ...bounds } },
        limits: SPATIAL_DEFAULT_LIMITS,
        nonStandableMaterials: tc.nonStandableMaterials,
      });
      const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
      const result = await service.query({ source: "spatial", query: "overview" }, service.createCallContext());
      const lines = result.entries[0]?.content.split("\n") ?? [];
      assert.equal(lines.find((line) => line.startsWith("walkable frontiers ")), tc.expectedWalkable);
      assert.equal(
        lines.some((line) => line.includes("on domain:liquid_hazard") || line.includes("on liquid_hazard")),
        false,
        lines.join("\n"),
      );
      if (tc.expectedWalkable === undefined) {
        assert.equal(lines.some((line) => line.startsWith("local room/junction")), false, lines.join("\n"));
      }
    });
  }
});

test("macro coverage queries surface a game-agnostic local-window scope note and optional adapter note", async (t) => {
  const bounds = { min: [-12, -4, -12], max: [12, 4, 12] } as const;
  const providerId = "spatial:scope-note";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const voxel = createFakeVoxelProvider({ providerId, frameRef });
  const scope = makeScope({ providerId, spaceId: voxel.spaceId, representation: "voxel-3d", frameRef });
  const facts = createSpatialFactsBridge({ binding: makeBinding({ providerId }), port: voxel });

  const cases = [
    {
      label: "English coverage query emits scope note with window radius and adapter note",
      query: "unvisited coverage map",
      coverageQueryNote: "Use macro coverage tool for global gaps.",
      withFacts: true,
      expectNote: "Scope note: this spatial query only inspects the local spatial window (R<=12m around center) and remembered anchors, not global unexplored-region coverage. Use macro coverage tool for global gaps.",
    },
    {
      label: "CJK blank-region query emits base scope note without adapter note",
      query: "查询未探区域空白覆盖",
      coverageQueryNote: undefined,
      withFacts: true,
      expectNote: "Scope note: this spatial query only inspects the local spatial window (R<=12m around center) and remembered anchors, not global unexplored-region coverage.",
    },
    {
      label: "ordinary landmark query omits coverage scope note",
      query: "storage vault",
      coverageQueryNote: "Use macro coverage tool for global gaps.",
      withFacts: true,
      expectNote: undefined,
    },
    {
      label: "coverage query without facts port still emits local-window scope note",
      query: "blank gaps",
      coverageQueryNote: "Use macro coverage tool for global gaps.",
      withFacts: false,
      expectNote: "Scope note: this spatial query only inspects the local spatial window (R<=12m around center) and remembered anchors, not global unexplored-region coverage. Use macro coverage tool for global gaps.",
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const spatial = createSpatialResourceProvider({
        provider: createSpatialCognitionProvider({ facts }),
        ...(tc.withFacts ? { facts } : {}),
        scope,
        resourceScope: { type: "world", worldId: scope.worldId },
        target: { kind: "metric-window", bounds: { kind: "bounds-3d", frameRef, ...bounds } },
        limits: SPATIAL_DEFAULT_LIMITS,
        ...(tc.coverageQueryNote === undefined ? {} : { coverageQueryNote: tc.coverageQueryNote }),
      });
      const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
      const result = await service.query({ source: "spatial", query: tc.query }, service.createCallContext());
      const lines = result.entries[0]?.content.split("\n") ?? [];
      const found = lines.find((line) => line.startsWith("Scope note:"));
      assert.equal(found, tc.expectNote, lines.join("\n"));
    });
  }
});

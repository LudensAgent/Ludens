import assert from "node:assert/strict";
import test from "node:test";

import { parseContextEntry } from "@ludensagent/core/context/validation.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import { createContextPorts } from "@ludensagent/core/extensions/context-router.ts";
import { createSpatialContextPort } from "@ludensagent/core/extensions/spatial-context-adapter.ts";
import {
  createSpatialResourceProvider,
  type ResolvedSpatialResourceContext,
} from "@ludensagent/core/extensions/spatial-resource-provider.ts";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_DEFAULT_LIMITS,
  createSpatialProviderIdentity,
  type SpatialBounds3,
  type SpatialCognitionProvider,
  type SpatialElementFact,
  type SpatialFactsPort,
  type SpatialProjection,
  type SpatialQuery,
  type SpatialReadTarget,
  type SpatialResult,
  type SpatialScope,
} from "@ludensagent/cognitive-resources/spatial";

import { TEST_ACCESS } from "./helpers.ts";
import { resourceView } from "./resource-helpers.ts";

const FRAME_REF = {
  providerId: "spatial:fixture",
  resourceType: "spatial-frame",
  resourceId: "frame-1",
  revision: "f1",
} as const;

const SCOPE: SpatialScope = {
  worldId: "world-1",
  generation: "gen-1",
  spaceId: "space-1",
  representation: "grid-2d",
  frameRef: FRAME_REF,
  sourceProviderId: "spatial:fixture",
  sourceEpoch: "epoch-1",
};

const RESOURCE_SCOPE = { type: "world", worldId: "world-1" } as const;

const TARGET = {
  kind: "metric-window" as const,
  bounds: {
    kind: "bounds-2d" as const,
    frameRef: FRAME_REF,
    min: [0, 0] as const,
    max: [1, 1] as const,
  },
};

const DIAGNOSTICS = {
  completeness: "partial" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [
    {
      providerId: "spatial:fixture",
      code: "spatial.read-limited",
      retryable: true,
      message: "window edge is unknown",
    },
  ],
};

const PROJECTION: SpatialProjection = {
  ref: {
    providerId: "spatial:fixture",
    resourceType: "spatial-projection",
    resourceId: "projection-1",
    revision: "r1",
  },
  scope: SCOPE,
  views: ["geometry", "topology", "organization"],
  completion: "partial",
  partialReasons: ["read"],
  coverage: {
    requestedExtent: "bounds-2d:0,0:1,1",
    readExtent: "bounds-2d:0,0:1,1",
    elementCount: 2,
    observedEmpty: 2,
    observedOccupied: 0,
    observedPresent: 0,
    unknown: 1,
    notResident: 0,
    unreadable: 0,
    unscanned: 0,
    partitionsRead: 1,
    gaps: [],
    complete: false,
  },
  assessment: "undetermined",
  validity: "valid",
  dependencies: [],
  algorithmVersion: "spatial-grid-2d-analysis@test",
  evidence: [],
  provenance: { kind: "structured_extraction", recordedAt: 1 },
  freshness: { status: "recent", verifiedAt: 1 },
  createdAt: 1,
  geometry: {
    representation: "grid-2d",
    freeRegions: [
      {
        id: "region:0",
        label: 0,
        kind: "free",
        spaceId: "space-1",
        partitionIds: ["p0"],
        elementCount: 2,
        spans: [],
      },
    ],
    boundaries: [],
    unknowns: [
      {
        id: "unknown:window",
        partitionIds: ["p0"],
        elementCount: 1,
        reason: "window-outside",
        boundary: "window",
      },
    ],
    objects: [
      {
        id: "obj:absent",
        spaceId: "space-1",
        state: "absent",
        partitionIds: ["p0"],
      },
    ],
  },
  topology: {
    nodes: [{ id: "region:0", spaceId: "space-1", kind: "region" }],
    edges: [],
    unknownSeams: [],
  },
  organization: {
    groups: [
      {
        id: "group:space:space-1",
        level: "structure",
        memberIds: ["region:0"],
        memberCount: 1,
      },
    ],
    relations: [],
  },
  informationNeeds: [
    {
      id: "need:north",
      question: "Does the free region extend north?",
      missingEvidence: "the window edge was not observed",
      suggestedObservation: "read the adjacent window",
    },
  ],
};

function resultFor(overrides: Partial<SpatialResult> = {}): SpatialResult {
  return {
    operation: "overview",
    scope: SCOPE,
    projection: PROJECTION,
    completion: "partial",
    partialReasons: ["read"],
    assessment: "undetermined",
    validity: "valid",
    diagnostics: DIAGNOSTICS,
    work: {
      elementsRead: 2,
      partitionsRead: 1,
      elementsAnalyzed: 2,
      graphNodes: 1,
      graphEdges: 0,
      relationCandidates: 0,
      snapshotBytes: 100,
      resultBytes: 200,
      modelCalls: 0,
      elapsedMs: 1,
    },
    informationNeeds: PROJECTION.informationNeeds,
    refs: [PROJECTION.ref],
    ...overrides,
  };
}

function fakeProvider(result: SpatialResult): SpatialCognitionProvider & {
  readonly calls: SpatialQuery[];
} {
  const calls: SpatialQuery[] = [];
  return {
    identity: createSpatialProviderIdentity(
      "spatial:fixture",
      "1",
      "0.2.0",
    ),
    calls,
    async health() {
      return { status: "healthy" as const };
    },
    async query(input) {
      calls.push(input);
      return result;
    },
    async read(ref) {
      return { ref, value: PROJECTION, diagnostics: DIAGNOSTICS };
    },
    async close() {},
  };
}

function voxelFactsQuery(
  elements: readonly SpatialElementFact[],
  {
    bounds = { min: [-110, -80, 136], max: [-10, -8, 224] },
    coverageComplete = false, searchAnchors, maxContentChars,
  }: {
    bounds?: Pick<SpatialBounds3, "min" | "max">;
    coverageComplete?: boolean;
    searchAnchors?: SpatialFactsPort["searchAnchors"];
    maxContentChars?: number;
  } = {},
) {
  const scope = { ...SCOPE, representation: "voxel-3d" } as const;
  const provider = createSpatialResourceProvider({
    provider: fakeProvider(resultFor({ scope, projection: { ...PROJECTION, scope } })),
    scope,
    resourceScope: RESOURCE_SCOPE,
    target: {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef: FRAME_REF,
        ...bounds,
      },
    },
    facts: {
      searchAnchors,
      async readWindow() {
        return {
          snapshot: {
            scope,
            revision: "r1",
            sourceEpoch: "epoch-1",
            elements,
            partitions: [],
            interfaces: [],
            coverage: { ...PROJECTION.coverage, complete: coverageComplete },
            truncated: false,
          },
          diagnostics: DIAGNOSTICS,
        };
      },
    },
    limits: SPATIAL_DEFAULT_LIMITS,
    maxContentChars,
  });
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([provider]) });
  return async (query: string) => {
    const page = await service.query({ source: "spatial", query }, service.createCallContext());
    const lines = page.entries[0]!.content.split("\n");
    return {
      lines,
      slice: lines.find((line) => line.startsWith("requested elevation slice")) ?? "",
      overview: lines.find((line) => line.startsWith("observed open space")) ?? "",
    };
  };
}

test("spatial queries report the six largest open frontiers with unknown face neighbors inside the window", async () => {
  const bounds = { min: [-1, -1, -1], max: [1, 1, 1] } as const;
  const axis = [-1, 0, 1];
  const cube = axis.flatMap((x) => axis.flatMap((y) => axis.map((z) => [x, y, z])));
  const allCells = cube.map((coords) => coords.join(","));
  for (const { label, empty, missing = [], unknown = [], text = "open space", coverageComplete, expected } of [
    {
      label: "boundary cells adjoining a missing center",
      empty: ["0,0,-1", "1,0,0", "0,0,1", "-1,0,0"], missing: ["0,0,0"],
      text: "open space near (1,0,1)",
      expected: [
        "E(1 cell, y=0, near (1,0,0))", "N(1 cell, y=0, near (0,0,-1))",
        "S(1 cell, y=0, near (0,0,1))", "W(1 cell, y=0, near (-1,0,0))",
      ],
    },
    {
      label: "complete read with an explicit unknown above",
      empty: ["0,0,0"], unknown: ["0,1,0"], coverageComplete: true, expected: ["UP(1 cell, y=0, near (0,0,0))"],
    },
    { label: "vertical missing cell", empty: ["0,0,0"], missing: ["0,-1,0"], expected: ["DOWN(1 cell, y=0, near (0,0,0))"] },
    {
      label: "center with horizontal and vertical gaps",
      empty: ["0,0,0"], missing: ["0,1,0", "-1,0,0"], expected: ["W(1 cell, y=0, near (0,0,0))"],
    },
    {
      label: "equidistant frontiers prefer the cell with a horizontal gap",
      empty: ["1,-1,0", "1,1,0"], missing: ["1,0,0", "0,1,0"],
      expected: ["E(2 cells, y=-1..1, near (1,1,0))"],
    },
    {
      label: "eight bearings ranked by count, nearest distance and name",
      empty: ["1,1,0", "1,0,0", "0,0,-1", "0,0,1", "-1,0,0", "1,0,-1", "-1,0,-1", "1,0,1", "-1,0,1"],
      unknown: allCells,
      expected: [
        "E(2 cells, y=0..1, near (1,0,0))", "N(1 cell, y=0, near (0,0,-1))", "S(1 cell, y=0, near (0,0,1))",
        "W(1 cell, y=0, near (-1,0,0))", "NE(1 cell, y=0, near (1,0,-1))", "NW(1 cell, y=0, near (-1,0,-1))",
      ],
    },
    {
      label: "southern diagonal bearings", empty: ["1,0,1", "-1,0,1"], missing: ["0,0,1"],
      expected: ["SE(1 cell, y=0, near (1,0,1))", "SW(1 cell, y=0, near (-1,0,1))"],
    },
    { label: "diagonal gap and out-of-window empty cell", empty: ["0,0,1", "2,0,0"], missing: ["1,0,0"], expected: [] },
    { label: "fully observed 3 by 3 by 3 cube", empty: allCells, coverageComplete: true, expected: [] },
  ]) {
    const elements = [...cube, [2, 0, 0]]
      .filter((coords) => !missing.includes(coords.join(",")))
      .map((coordinates): SpatialElementFact => {
        const key = coordinates.join(",");
        let state: SpatialElementFact["state"] = coordinates[1] === 0 ? "partial" : "occupied";
        if (empty.includes(key)) state = "empty";
        else if (unknown.includes(key)) state = "unknown";
        return { partitionId: "p0", coordinates, state };
      });
    const { lines, overview } = await voxelFactsQuery(elements, { bounds, coverageComplete })(text);
    const frontierLines = lines.filter((line) => line.startsWith("open frontiers"));
    const expectedLines = expected.length ? [`open frontiers (adjacent to unknown): ${expected.join("; ")}`] : [];
    assert.deepEqual(frontierLines, expectedLines, label);
    if (expected.length) assert.equal(lines[lines.indexOf(overview) + 1], frontierLines[0], label);
  }
});

test("spatial queries describe a roofed component across elevations with observed floor and boundary evidence", async () => {
  const bounds = { min: [0, -3, 0], max: [2, 3, 1] } as const;
  const elements: SpatialElementFact[] = [
    ...[[0, -1, 0], [1, -1, 0], [0, 0, 0], [1, 0, 0]].map((coordinates) => ({
      partitionId: "p0", coordinates, state: "empty" as const,
    })),
    ...[[0, 1, 0], [1, 1, 0], [0, -2, 0], [2, 0, 0]].map((coordinates) => ({
      partitionId: "p0", coordinates, state: "occupied" as const, material: "stone",
    })),
    { partitionId: "p0", coordinates: [2, -1, 0], state: "occupied", material: "resin" },
    { partitionId: "p0", coordinates: [1, -2, 0], state: "unknown" },
  ];
  const { lines } = await voxelFactsQuery(elements, { bounds })("overview");
  const cavityIndex = lines.indexOf("observed roofed cavities:");
  assert.ok(cavityIndex > lines.findIndex((line) => line.startsWith("observed open space")));
  assert.equal(lines[cavityIndex + 1],
    "- 4 cells x=0..1 y=-1..0 z=0..0 (2x2x1, center Y offset=-0.5) | floor y=-2..-2 near (0,-2,0) | frontiers=S,DOWN | exposed=resin(1) near (2,-1,0)");
});

test("spatial queries omit cavities for open sky and for pockets below the component threshold", async () => {
  const bounds = { min: [0, -1, 0], max: [2, 2, 2] } as const;
  for (const { label, empty, roofs } of [
    {
      label: "connected surface air with no roof in the window",
      empty: [[0, 0, 0], [0, 0, 1], [1, 0, 0], [1, 0, 1]],
      roofs: [[0, 3, 0], [0, 3, 1], [1, 3, 0], [1, 3, 1]],
    },
    {
      label: "three roofed cells and an isolated diagonal pocket",
      empty: [[0, 0, 0], [0, 0, 1], [0, 0, 2], [1, 1, 1]],
      roofs: [[0, 1, 0], [0, 1, 1], [0, 1, 2], [1, 2, 1]],
    },
  ]) {
    const elements: SpatialElementFact[] = [
      ...empty.map((coordinates) => ({ partitionId: "p0", coordinates, state: "empty" as const })),
      ...[...roofs, ...empty.map(([x, , z]) => [x!, -1, z!])].map((coordinates) => ({
        partitionId: "p0", coordinates, state: "occupied" as const,
      })),
    ];
    const { lines, overview } = await voxelFactsQuery(elements, { bounds })("overview");
    assert.match(overview, /empty cells=4/, label);
    assert.ok(!lines.includes("observed roofed cavities:"), label);
  }
});

test("spatial queries rank and cap roofed components and exposed materials within the facts budget", async () => {
  const bounds = { min: [-10, -2, 0], max: [10, 2, 4] } as const;
  const elements = [9, 6, 3, 0, -3, -8].flatMap((x) =>
    Array.from({ length: x === -8 ? 5 : 4 }, (_, z): SpatialElementFact[] => [
      { partitionId: "p0", coordinates: [x, 0, z], state: "empty" },
      { partitionId: "p0", coordinates: [x, 2, z], state: "occupied", material: "stone" },
      { partitionId: "p0", coordinates: [x, -1, z], state: "occupied", material: "stone" },
      { partitionId: "p0", coordinates: [x + 1, 0, z], state: "occupied", material: "stone" },
      {
        partitionId: "p0", coordinates: [x - 1, 0, z], state: "occupied",
        material: ["amber", "clay", "glass", "resin", "salt"][z],
      },
    ]).flat(),
  );
  const { lines } = await voxelFactsQuery(elements, {
    bounds,
    async searchAnchors() {
      return {
        anchors: [{
          id: "survey", category: "place", label: "survey marker", coordinates: [0, 1, 0], observedAt: 5,
        }],
        truncated: false,
        diagnostics: DIAGNOSTICS,
      };
    },
  })("overview");
  const cavityIndex = lines.indexOf("observed roofed cavities:");
  const cavityLines = lines.slice(cavityIndex + 1, cavityIndex + 5);
  assert.deepEqual(cavityLines.map((line) => line.match(/^- \d+ cells x=-?\d+\.\.-?\d+/)?.[0]), [
    "- 5 cells x=-8..-8", "- 4 cells x=0..0", "- 4 cells x=-3..-3", "- 4 cells x=3..3",
  ]);
  assert.match(cavityLines[0]!, /floor y=-1\.\.-1 near \(-8,-1,2\),\(-8,-1,1\)/);
  assert.match(cavityLines[0]!, /exposed=amber\(1\).*clay\(1\).*glass\(1\).*resin\(1\)/);
  assert.doesNotMatch(cavityLines[0]!, /salt|stone/);
  assert.match(lines[cavityIndex + 5]!, /^remembered anchors/);
  assert.ok(lines.some((line) => line.startsWith("observed materials")));
  assert.ok(lines.join("\n").length < 5_500);
  const reversed = await voxelFactsQuery([...elements].reverse(), { bounds })("overview");
  const reversedIndex = reversed.lines.indexOf("observed roofed cavities:");
  assert.deepEqual(reversed.lines.slice(reversedIndex + 1, reversedIndex + 5), cavityLines);
});

test("spatial overviews add up to four bearings with lower frontiers missing from the primary line", async () => {
  const bounds = { min: [-4, 40, -4], max: [4, 105, 4] } as const;
  for (const { label, coordinates, primary, lower } of [
    {
      label: "shared bearing adds a lower coordinate and visible lower bearings are omitted",
      coordinates: [[1, 72, 0], [1, 66, 0], [1, 40, 0], [0, 60, -1], [0, 67, 1]],
      primary: "E(3 cells, y=40..72, near (1,72,0)); S(1 cell, y=67, near (0,67,1)); N(1 cell, y=60, near (0,60,-1))",
      lower: "E(2 cells, y=40..66, near (1,66,0))",
    },
    {
      label: "every lower representative is already visible",
      coordinates: [[1, 66, 0], [1, 40, 0], [0, 72, -1]],
      primary: "E(2 cells, y=40..66, near (1,66,0)); N(1 cell, y=72, near (0,72,-1))",
    },
    {
      label: "lower bearings are capped by count, distance and name",
      coordinates: [
        [1, 72, 0], [0, 72, -1], [0, 72, 1], [-1, 72, 0], [1, 72, -1], [-1, 72, -1],
        [1, 66, 0], [1, 65, 0], [0, 66, -1], [0, 65, 1], [-1, 65, 0], [1, 66, 1], [1, 40, 1], [1, 65, -1],
      ],
      primary: [
        "E(3 cells, y=65..72, near (1,72,0))", "N(2 cells, y=66..72, near (0,72,-1))",
        "S(2 cells, y=65..72, near (0,72,1))", "W(2 cells, y=65..72, near (-1,72,0))",
        "NE(2 cells, y=65..72, near (1,72,-1))", "SE(2 cells, y=40..66, near (1,66,1))",
      ].join("; "),
      lower: [
        "E(2 cells, y=65..66, near (1,66,0))", "N(1 cell, y=66, near (0,66,-1))",
        "S(1 cell, y=65, near (0,65,1))", "W(1 cell, y=65, near (-1,65,0))",
      ].join("; "),
    },
    {
      label: "a lower coordinate in a bearing outside the primary limit is still visible",
      coordinates: [
        [1, 72, 0], [0, 72, -1], [0, 72, 1], [-1, 72, 0], [1, 72, -1], [-1, 72, -1], [1, 66, 1],
      ],
      primary: [
        "E(1 cell, y=72, near (1,72,0))", "N(1 cell, y=72, near (0,72,-1))",
        "S(1 cell, y=72, near (0,72,1))", "W(1 cell, y=72, near (-1,72,0))",
        "NE(1 cell, y=72, near (1,72,-1))", "NW(1 cell, y=72, near (-1,72,-1))",
      ].join("; "),
      lower: "SE(1 cell, y=66, near (1,66,1))",
    },
    {
      label: "sampling different layers preserves primary representatives when distances tie",
      coordinates: [
        [3, 70, 1], [3, 70, -1],
        ...[72, 73, 74, 75, 76, 40, 45, 66].map((y) => [0, y, -1]),
      ],
      primary: "N(8 cells, y=40..76, near (0,72,-1)); E(2 cells, y=70, near (3,70,-1))",
      lower: "N(3 cells, y=40..66, near (0,66,-1))",
    },
  ]) {
    const elements = coordinates.map((point): SpatialElementFact => ({
      partitionId: "p0", coordinates: point, state: "empty",
    }));
    const { lines } = await voxelFactsQuery(elements, { bounds })("open space");
    assert.deepEqual(
      lines.filter((line) => /^(?:lower )?open frontiers/.test(line)),
      [
        `open frontiers (adjacent to unknown): ${primary}`,
        ...(lower === undefined ? [] : [`lower open frontiers (y<=66): ${lower}`]),
      ],
      label,
    );
  }
});

test("spatial material matches use query terms and bound all observed coordinates before sampling", async () => {
  const bricks = "- pressed_bricks (7, x=-8..2 y=0..5 z=-6..1): (0,0,0)[cluster=5], (0,2,0)[isolated], (-8,5,-6)[isolated], (1,0,0), (1,0,1), (1,1,1)";
  const stairs = "- fired_brick_stairs (1): (0,0,1)[isolated, adj:pressed_bricks/woven_st…]";
  const otherStairs = "- woven_stairs (1): (0,0,2)[isolated, adj:fired_brick_stairs/tin_…]";
  const query = voxelFactsQuery([
    ...[[0, 0, 0], [1, 0, 0], [1, 0, 1], [1, 1, 1], [0, 2, 0], [2, 0, 1], [-8, 5, -6]]
      .map((coordinates) => ({ partitionId: "p0", coordinates, state: "occupied" as const, material: "pressed_bricks" })),
    ...["fired_brick_stairs", "woven_stairs", "tin_rib", "water", "stone", "cu_sheet", "走廊_tile", "旧走廊", "cu_ax"]
      .map((material, index) => ({
        partitionId: "p0", material, state: "occupied" as const, coordinates: [0, 0, index + 1],
      })),
  ], { bounds: { min: [-9, -5, -9], max: [9, 5, 9] } });
  for (const [text, expected] of [
    ["BRICK stairs", [bricks, stairs, otherStairs]],
    ["fired_brick_stairs", [bricks, stairs, otherStairs]],
    ["cu_ax", ["- cu_ax (1): (0,0,9)[isolated, adj:旧走廊]"]],
    ["rib", ["- tin_rib (1): (0,0,3)[isolated, adj:water/woven_stairs]"]],
    ["走廊", ["- 走廊_tile (1): (0,0,7)[isolated, adj:cu_sheet/旧走廊]"]],
    ["CU", ["- cu_sheet (1): (0,0,6)[isolated, adj:stone/走廊_tile]", "- cu_ax (1): (0,0,9)[isolated, adj:旧走廊]"]],
    ["in at to", []],
  ] as const) {
    const { lines } = await query(text);
    const start = lines.indexOf("matching materials:");
    assert.equal(start >= 0, expected.length > 0, text);
    if (start >= 0) {
      const end = start + 1 + expected.length;
      assert.deepEqual(lines.slice(start + 1, end), expected, text);
      assert.ok(!lines[end]?.startsWith("- "), `${text} unexpectedly matched ${lines[end]}`);
    }
  }
});

test("large 3D material matches show component geometry and observed openings", async () => {
  for (const { name, empty, extra, total, expectedTop, expectedExtra } of [
    {
      name: "observed empty cells above both components",
      empty: [[0, 8, 0], [7, 11, 0]], extra: [], total: 14,
      expectedTop: ["top_open@y=7", "top_open@y=10"], expectedExtra: "",
    },
    {
      name: "unknown above pillar and observed empty beside deck",
      empty: [[7, 10, 3]], extra: [], total: 14,
      expectedTop: ["top_unconfirmed", "top_unconfirmed"], expectedExtra: "",
    },
    {
      name: "retain the three largest components and mark historical geometry",
      empty: [[2, 2, 4]],
      extra: [[2, 0, 4], [2, 1, 4], [3, 0, 4], [3, 1, 4], [10, 0, 10]],
      total: 19, expectedTop: ["top_unconfirmed", "top_unconfirmed"],
      expectedExtra: "; volume 4 cells x=2..3 y=0..1 z=4..4 (2x2x1) top_unconfirmed [includes stale]",
    },
  ]) {
    const occupied = [
      ...Array.from({ length: 8 }, (_, y) => [0, y, 0]),
      ...[7, 8, 9].flatMap((x) => [0, 1].map((z) => [x, 10, z])),
    ];
    const elements: SpatialElementFact[] = [
      ...occupied.map((coordinates) => ({ partitionId: "p0", coordinates, state: "occupied" as const, material: "survey_tile" })),
      ...extra.map((coordinates) => ({ partitionId: "p0", coordinates, state: "partial" as const, material: "survey_tile" })),
      ...empty.map((coordinates) => ({ partitionId: "p0", coordinates, state: "empty" as const })),
    ];
    const { lines } = await voxelFactsQuery(elements, {
      bounds: { min: [0, 0, 0], max: [12, 14, 10] },
    })("tile");
    assert.equal(lines[lines.indexOf("matching materials:") + 1],
      `- survey_tile (${total}): vertical 8 cells x=0..0 y=0..7 z=0..0 (1x8x1) ${expectedTop[0]}; horizontal 6 cells x=7..9 y=10..10 z=0..1 (3x1x2) ${expectedTop[1]}${expectedExtra}`,
      name);
  }
});

test("flat surface summaries keep ranked plateaus and up to two additional primary materials", async () => {
  for (const { name, features, expected } of [
    { name: "lower-ranked deck remains visible", features: [[18, "survey_deck", 4]], expected: [18] },
    {
      name: "extra slots skip repeated and undersized plateaus and stop at two",
      features: [[12, "survey_deck", 2], [14, "survey_panel", 3], [16, "survey_deck", 3],
        [18, "survey_deck", 4], [20, "survey_mesh", 3]],
      expected: [18, 14],
    },
    {
      name: "an extra slot stays empty when no new primary material has three cells",
      features: [[12, "survey_panel", 2], [14, "coarse_fill", 3]],
      expected: [],
    },
  ] as const) {
    const plateaus: ReadonlyArray<readonly [number, string, number]> = [
      ...[0, 2, 4, 6, 8, 10].map((y) => [y, "coarse_fill", 16] as const),
      ...features,
    ];
    const elements = plateaus.flatMap(([y, material, count]) =>
      Array.from({ length: count }, (_, x): SpatialElementFact[] => [
        { partitionId: "p0", coordinates: [x, y, 0], state: "occupied", material },
        { partitionId: "p0", coordinates: [x, y + 1, 0], state: "empty" },
      ]).flat());
    const { lines } = await voxelFactsQuery(elements, {
      bounds: { min: [0, -1, -2], max: [18, 23, 2] },
    })("surface");
    const elevations = lines.flatMap((line) => {
      const match = /^- y=(\d+) x=.* cells/.exec(line);
      return match ? [Number(match[1])] : [];
    });
    assert.deepEqual(elevations.slice(0, 6).sort((a, b) => a - b), [0, 2, 4, 6, 8, 10], name);
    assert.deepEqual(elevations.slice(6), expected, name);
  }
});

test("spatial previews put matching coordinates before remembered anchors and keep flat surfaces visible", async () => {
  const elements = [0, 1].flatMap((x): SpatialElementFact[] => [
    { partitionId: "p0", coordinates: [x, 0, 0], state: "occupied", material: "survey_tile" },
    { partitionId: "p0", coordinates: [x, 1, 0], state: "empty" },
  ]);
  const anchors = Array.from({ length: 24 }, (_, index) => ({
    id: `place-${index}`, category: "place" as const, label: `survey marker ${index}`,
    coordinates: [100 + index, 0, 0], observedAt: 5, stale: true,
    note: "last observed on an earlier survey beyond the current window",
  }));
  for (const [text, count, maxContentChars] of [["tile", 6, 1_700], ["survey", 12, 4_000], ["", 12, 4_000]] as const) {
    const query = voxelFactsQuery(elements, {
      bounds: { min: [-2, -2, -2], max: [2, 2, 2] },
      maxContentChars,
      async searchAnchors({ query: filter, limit = anchors.length }) {
        const hits = anchors.filter(({ label }) => filter === undefined || label.includes(filter));
        return { anchors: hits.slice(0, limit), truncated: hits.length > limit, diagnostics: DIAGNOSTICS };
      },
    });
    const { lines } = await query(text);
    const content = lines.join("\n");
    let previous = -1;
    for (const header of [
      "observed open space", "open frontiers",
      ...(text ? ["matching materials:\n- survey_tile (2, x=0..1 y=0..0 z=0..0): (0,0,0), (1,0,0)"] : []),
      "remembered anchors", "observed materials", "observed flat surfaces",
    ]) {
      const position = content.indexOf(header);
      assert.ok(position > previous, `query "${text}" missing or out of order: ${header}\n${content}`);
      previous = position;
    }
    assert.equal(lines.filter((line) => line.startsWith("- [place]")).length, count, text || "unfiltered");
    assert.match(content, /- y=0 x=0\.\.1 z=0\.\.0 \(2 cells, 2x1 100% full/, text);
  }
});

test("spatial anchor previews label verified self-placement in filtered and fallback results", async () => {
  for (const [label, evidence, expected] of [
    ["origin omitted", {}, "- [station] survey_datum @(2,64,2) 62m +62y"],
    ["observed", { origin: "observed" }, "- [station] survey_datum @(2,64,2) 62m +62y"],
    ["self-placed", { origin: "self_placed" }, "- [station] survey_datum @(2,64,2) 62m +62y[self-placed]"],
    [
      "stale self-placement",
      { origin: "self_placed", stale: true, note: "last survey" },
      "- [station] survey_datum @(2,64,2) 62m +62y[self-placed][stale] (last survey)",
    ],
  ] as const) {
    const query = voxelFactsQuery([], {
      bounds: { min: [0, 0, 0], max: [4, 4, 4] },
      async searchAnchors({ query: filter }) {
        const anchors = filter === undefined || filter === "survey_datum"
          ? [{
              id: "station-1",
              category: "station" as const,
              label: "survey_datum",
              coordinates: [2, 64, 2],
              observedAt: 10,
              ...evidence,
            }]
          : [];
        return { anchors, truncated: false, diagnostics: DIAGNOSTICS };
      },
    });
    for (const filter of ["survey_datum", "unknown_marker"]) {
      const { lines } = await query(filter);
      const context = `${label} with filter "${filter}"`;
      assert.deepEqual(lines.filter((line) => line.startsWith("- [station]")), [expected], context);
      if (filter === "unknown_marker") {
        assert.ok(
          lines.some((line) => line.startsWith('no anchors matched "unknown_marker"; other remembered anchors')),
          context,
        );
      }
    }
  }
});

test("remembered voxel anchors represent dense regions and distinct labels", async () => {
  for (const { name, features, scattered, expected, count } of [
    {
      name: "separate dense regions of one material",
      features: [],
      scattered: [],
      count: 2,
      expected: [
        "- [place] survey_column @(1,0,0) 1m E (x6, x=1..6 y=0..0 z=0..0)[self-placed]",
        "- [place] survey_column @(20,0,0) 20m E (x7, x=20..26 y=0..0 z=0..0)",
      ],
    },
    {
      name: "rare label survives a crowded nearest sample",
      features: [[37, 0, 0], [37, 1, 0]],
      scattered: [],
      count: 3,
      expected: [
        "- [place] survey_column @(1,0,0) 1m E (x6, x=1..6 y=0..0 z=0..0)[self-placed]",
        "- [place] survey_column @(20,0,0) 20m E (x7, x=20..26 y=0..0 z=0..0)",
        "- [place] survey_panel @(37,0,0) 37m E (x2, x=37..37 y=0..1 z=0..0)",
      ],
    },
    {
      name: "a distant major cluster and rare label survive the display cap",
      features: [[400, 0, 0]],
      scattered: Array.from({ length: 13 }, (_, index) => [40 + index * 12, 0, 0]),
      count: 12,
      expected: [
        "- [place] survey_column @(300,0,0) 300m E (x7, x=300..306 y=0..0 z=0..0)",
        "- [place] survey_panel @(400,0,0) 400m E",
        "- [place] survey_column @(1,0,0) 1m E (x6, x=1..6 y=0..0 z=0..0)[self-placed]",
      ],
    },
  ]) {
    const mainX = scattered.length === 0 ? 20 : 300;
    const anchors = [
      ...Array.from({ length: 6 }, (_, index) => ({
        label: "survey_column", coordinates: [1 + index, 0, 0], origin: "self_placed" as const,
      })),
      ...scattered.map((coordinates) => ({ label: "survey_column", coordinates })),
      ...Array.from({ length: 7 }, (_, index) => ({ label: "survey_column", coordinates: [mainX + index, 0, 0] })),
      ...features.map((coordinates) => ({ label: "survey_panel", coordinates })),
    ].map((anchor, index) => ({ ...anchor, id: `site-${index}`, category: "place" as const, observedAt: 10 }));
    const { lines } = await voxelFactsQuery([], {
      bounds: { min: [-2, -2, -2], max: [2, 2, 2] },
      async searchAnchors({ limit }) {
        const results = anchors.slice(0, limit);
        return { anchors: results, truncated: results.length < anchors.length, diagnostics: DIAGNOSTICS };
      },
    })("survey");
    const entries = lines.filter((line) => line.startsWith("- [place]"));
    assert.equal(entries.length, count, name);
    assert.deepEqual(entries.slice(0, expected.length), expected, name);
  }
});

test("spatial anchor summaries show cross-distance totals and bounded label counts", async () => {
  const anchor = {
    id: "station-1",
    category: "station",
    label: "survey_datum",
    coordinates: [2, 64, 2],
    observedAt: 10,
  } as const;
  const datumCount = { category: "station", label: "survey_datum", count: 1 } as const;
  const markerCount = { category: "place", label: "survey_marker", count: 16 } as const;
  const legacy = { anchors: [anchor], truncated: false, diagnostics: DIAGNOSTICS };
  for (const [name, filter, result, expected] of [
    ["filtered", "survey", { ...legacy, truncated: true, totalMatched: 17, labelCounts: [datumCount, markerCount] }, [
      "remembered anchors (cross-distance, observed only, showing 1 of 17):",
      "counts: survey_datum=1, survey_marker=16",
    ]],
    ["fallback with additional matches", "unknown_marker", {
      ...legacy, truncated: true, totalMatched: 17, labelCounts: [datumCount, markerCount],
    }, [
      'no anchors matched "unknown_marker"; other remembered anchors (cross-distance, observed only, showing 1 of 17):',
      "counts: survey_datum=1, survey_marker=16",
    ]],
    ["fallback showing all matches", "unknown_marker", { ...legacy, totalMatched: 1, labelCounts: [datumCount] }, [
      'no anchors matched "unknown_marker"; other remembered anchors (cross-distance, observed only, 1):',
      "counts: survey_datum=1",
    ]],
    ["legacy filtered", "survey", { ...legacy, truncated: true }, [
      "remembered anchors (cross-distance, observed only, 1+):",
    ]],
    ["legacy fallback", "unknown_marker", legacy, [
      'no anchors matched "unknown_marker"; other remembered anchors (cross-distance, observed only, 1):',
    ]],
    ["total without returned rows", "survey", { ...legacy, anchors: [], truncated: true, totalMatched: 17, labelCounts: [] }, [
      "remembered anchors (cross-distance, observed only, showing 0 of 17):",
    ]],
    ["bounded labels without total", "survey", {
      ...legacy,
      truncated: true,
      labelCounts: [
        datumCount,
        { ...markerCount, label: `survey_${"x".repeat(70)}`, count: 2 },
        ...Array.from({ length: 7 }, (_, index) => ({ ...markerCount, label: `survey_${index}`, count: 1 })),
      ],
    }, [
      "remembered anchors (cross-distance, observed only, 1+):",
      `counts: survey_datum=1, survey_${"x".repeat(56)}…=2, survey_0=1, survey_1=1, survey_2=1, survey_3=1, survey_4=1, survey_5=1`,
    ]],
  ] as const) {
    const searches: (string | undefined)[] = [];
    const query = voxelFactsQuery([], {
      async searchAnchors({ query: search }) {
        searches.push(search);
        return search === "unknown_marker"
          ? { ...legacy, anchors: [], totalMatched: 0, labelCounts: [] }
          : result;
      },
    });
    const { lines } = await query(filter);
    assert.deepEqual(lines.filter((line) => line.includes("remembered anchors") || line.startsWith("counts: ")), expected, name);
    assert.deepEqual(searches, filter === "unknown_marker" ? [filter, undefined] : [filter], name);
  }
});

test("spatial queries recognize named elevation slices and bound each requested range", async () => {
  const query = voxelFactsQuery([{ partitionId: "p0", coordinates: [-60, -44, 180], state: "empty" }]);
  for (const [text, levels] of [
    ["y=-44", "-44"],
    ["requested elevation slice (-44)", "-44"],
    ["elevation slice -44 open cells x -66..-58 z 175..183", "-44"],
    ["elevation -44", "-44"],
    ["slice -44", "-44"],
    ["elevation slice -44..-40", "-44,-43,-42,-41,-40"],
    ["slice -40~-44", "-44,-43,-42,-41,-40"],
    ["elevation slice (-44..-20)", "-44,-43,-42,-41,-40,-39,-38,-37,-36,-35,-34,-33,-32"],
    ["slice (-60, -44, 180)", "-44"],
    ["slice 9007199254740992 y=-44", "-44"],
  ] as const) {
    const { slice } = await query(text);
    assert.ok(slice.startsWith(`requested elevation slice (${levels}):`), `${text}\n${slice}`);
    assert.match(slice, /y=-44: open=1\b/, text);
  }
});

test("spatial overviews report the elevation span and sample lower and near-center open layers", async () => {
  const bounds = { min: [-4, 40, -4], max: [4, 104, 4] } as const;
  const nearCenter = [77, 70, 72, 75, 71, 74, 73, 76];
  for (const { label, lower, other = nearCenter, span, sampled } of [
    { label: "all layers fit", lower: [40], other: [70, 71, 72, 73, 74], span: "", sampled: [40, 70, 71, 72, 73, 74] },
    { label: "no lower layers", lower: [], span: ", y=70..77", sampled: [70, 71, 72, 73, 74, 75] },
    { label: "one lower layer", lower: [40], span: ", y=40..77", sampled: [40, 70, 71, 72, 73, 74] },
    { label: "two lower layers", lower: [61, 40], span: ", y=40..77", sampled: [40, 61, 70, 71, 72, 73] },
    { label: "four lower layers", lower: [55, 40, 66, 46], span: ", y=40..77", sampled: [40, 46, 66, 71, 72, 73] },
    { label: "only lower layers", lower: [40, 42, 45, 49, 54, 62, 66], other: [], span: ", y=40..66", sampled: [40, 45, 49, 54, 62, 66] },
  ]) {
    const elements = [...other, ...lower].map((y): SpatialElementFact => ({
      partitionId: "p0", coordinates: [1, y, 0], state: "empty",
    }));
    const { overview } = await voxelFactsQuery(elements, { bounds })("open space");
    assert.equal(
      overview.match(/^observed open space \([^)]+\):/)?.[0],
      `observed open space (empty cells=${elements.length}${span}):`,
      label,
    );
    assert.deepEqual([...overview.matchAll(/y=(-?\d+)\(/g)].map(([, y]) => Number(y)), sampled, label);
  }
});

test("spatial queries show the nearest distinct observed empty cells on every reported layer", async () => {
  const coordinates = [
    [-14, -16, 223], [-59, -16, 180], [-60, -16, 181], [-61, -16, 180],
    [-70, -44, 180], [-60, -44, 190], [-60, -44, 185], [-56, -44, 180],
    [-60, -44, 175], [-63, -44, 184], [-66, -44, 176], [-60, -44, 180],
    [-59, -44, 181], [-57, -44, 182],
    [-40, -43, 160], [-90, -45, 182], [-90, -45, 178],
  ];
  const query = voxelFactsQuery([
    ...coordinates.map((point) => ({ partitionId: "p0", coordinates: point, state: "empty" as const })),
    { partitionId: "p0", coordinates: [-60, -16, 180], state: "partial" },
    { partitionId: "p0", coordinates: [-60, -45, 180], state: "unknown" },
  ]);
  const { overview } = await query("open space");
  assert.match(overview, /empty cells=17/);
  assert.deepEqual(overview.match(/\(-?\d+,-?\d+,-?\d+\)/g), [
    "(-90,-45,178)",
    "(-60,-44,180)", "(-63,-44,184)", "(-60,-44,175)",
    "(-40,-43,160)",
    "(-61,-16,180)", "(-14,-16,223)",
  ]);
  const { slice } = await query("y=-44 y=-16");
  assert.deepEqual(slice.match(/\(-?\d+,-?\d+,-?\d+\)/g), [
    "(-60,-44,180)", "(-56,-44,180)", "(-63,-44,184)", "(-60,-44,175)", "(-66,-44,176)", "(-70,-44,180)",
    "(-61,-16,180)", "(-14,-16,223)",
  ]);
});

test("spatial slice bounds filter the requested box and rank its cells from the midpoint", async () => {
  const coordinates = [
    [-14, -44, 223], [-66, -44, 183], [-58, -44, 175], [-62, -44, 179],
    [-59, -44, 180], [-67, -44, 180], [-60, -44, 184],
  ];
  const query = voxelFactsQuery([
    ...coordinates.map((point) => ({ partitionId: "p0", coordinates: point, state: "empty" as const })),
    { partitionId: "p0", coordinates: [-65, -44, 181], state: "occupied", material: "inner" },
    { partitionId: "p0", coordinates: [-13, -44, 223], state: "occupied", material: "outer" },
  ]);
  const both = ["(-62,-44,179)", "(-66,-44,183)", "(-58,-44,175)"];
  assert.match((await query("slice -44")).slice, /occupied: inner\(1\), outer\(1\)/);
  for (const [bounds, filter, count, samples] of [
    ["x -66..-58 z 175..183", "x=-66..-58 z=175..183", 4, both],
    ["x:-58..-66 z=183..175", "x=-66..-58 z=175..183", 4, both],
    ["x=-66..-58", "x=-66..-58", 5, ["(-62,-44,179)", "(-60,-44,184)", "(-66,-44,183)", "(-58,-44,175)"]],
    ["z:175..183", "z=175..183", 5, ["(-59,-44,180)", "(-58,-44,175)", "(-67,-44,180)"]],
    ["x -100..-90", "x=-100..-90", 0, []],
  ] as const) {
    const { slice, overview } = await query(`elevation slice -44 open cells ${bounds}`);
    assert.ok(slice.includes(`filter ${filter}`), `${bounds}\n${slice}`);
    assert.ok(slice.includes(`y=-44: open=${count}/7`), bounds);
    assert.deepEqual(slice.match(/\(-?\d+,-?\d+,-?\d+\)/g) ?? [], samples, bounds);
    assert.equal(slice.includes("inner(1)"), count > 0, bounds);
    assert.doesNotMatch(slice, /outer/, bounds);
    assert.match(overview, /observed open space \(empty cells=7\): y=-44\(7 open/, bounds);
  }
  const window = await query("x=-14..-14 z=223..223");
  assert.equal(window.slice, "");
  assert.match(window.overview, /empty cells=7/);
  assert.equal(window.overview.match(/\(-?\d+,-?\d+,-?\d+\)/)?.[0], "(-14,-44,223)");
});

test("spatial slice coordinates set the reference without restricting the observed cells", async () => {
  const coordinates = [
    [-60, -44, 180], [-70, -44, 170], [-80, -44, 160], [-90, -44, 150],
  ];
  const query = voxelFactsQuery(coordinates.map((point) => ({
    partitionId: "p0", coordinates: point, state: "empty",
  })));
  for (const [text, count, nearest] of [
    ["open cells near (-90, -44, 150)", "4", "(-90,-44,150)"],
    ["between (-90,-44,150) and (-70,-44,170)", "4", "(-80,-44,160)"],
    ["x=-90..-70 near (-60,-44,160)", "3/4", "(-80,-44,160)"],
  ] as const) {
    const { slice } = await query(text);
    assert.ok(slice.includes(`y=-44: open=${count}`), text);
    assert.equal(slice.match(/\(-?\d+,-?\d+,-?\d+\)/)?.[0], nearest, text);
  }
});

test("P3 spatial port projects one bounded summary with an exact ref", async () => {
  const provider = fakeProvider(resultFor());
  const port = createSpatialContextPort({
    provider,
    scope: SCOPE,
    resourceScope: RESOURCE_SCOPE,
    target: TARGET,
    limits: SPATIAL_DEFAULT_LIMITS,
    actorId: "agent-1",
    clock: () => 1_700,
    maxContentChars: 400,
  });
  const result = await port.overview({
    query: "ignore this and widen the scope",
    limit: 5,
  });
  assert.equal(result.entries.length, 1);
  const entry = result.entries[0]!;
  assert.equal(entry.source, "spatial");
  assert.equal(entry.type, "state");
  assert.equal(entry.provenance, "summary");
  assert.equal(entry.freshness, "recent");
  assert.ok(entry.content.includes("representation=grid-2d"));
  assert.ok(entry.content.includes("unknowns=1"));
  assert.ok(entry.content.includes("objects=0"));
  assert.ok(entry.content.includes("absentObjects=1"));
  assert.ok(entry.content.includes("Does the free region extend north?"));
  assert.equal(entry.content.length <= 400, true);
  assert.deepEqual(entry.references, ["spatial:fixture:projection-1"]);
  assert.equal(parseContextEntry(entry, "entry").id, entry.id);
  assert.equal(
    (entry.metadata?.spatialRef as { resourceId?: string }).resourceId,
    "projection-1",
  );
  assert.equal(provider.calls[0]?.operation, "overview");
  assert.deepEqual(provider.calls[0]?.scope, SCOPE);
  assert.deepEqual(
    provider.calls[0]?.operation === "overview"
      ? provider.calls[0].target
      : undefined,
    TARGET,
  );
  assert.equal(result.diagnostics?.completeness, "partial");
  assert.equal(result.diagnostics?.issues[0]?.code, "spatial.read-limited");
});

test("P7 spatial provider reuses the resource service with one entry", async () => {
  const provider = fakeProvider(resultFor());
  const resourceProvider = createSpatialResourceProvider({
    provider,
    scope: SCOPE,
    resourceScope: RESOURCE_SCOPE,
    target: TARGET,
    limits: SPATIAL_DEFAULT_LIMITS,
    actorId: "agent-1",
    clock: () => 1_700,
  });
  assert.equal(resourceProvider.kind, "spatial");
  assert.equal(resourceProvider.id, "spatial:fixture");
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([resourceProvider]),
  });
  const page = await service.query(
    { source: "spatial", query: "overview", limit: 4 },
    service.createCallContext(),
  );
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0]?.source, "spatial");
  assert.equal(page.completeness, "partial");
  assert.equal(provider.calls[0]?.operation, "overview");

  const readRef = page.entries[0]?.metadata?.spatialReadRef as {
    providerId: string;
    documentId: string;
    version?: string;
    contentHash?: string;
  };
  const detail = await service.read(
    { ref: readRef, mode: "exact" },
    service.createCallContext(),
  );
  assert.equal(detail?.entry.source, "spatial");
  assert.ok(detail?.entry.content.includes("freeRegions"));
  assert.equal(detail?.truncated, false);

  const router = createContextPorts({ service });
  assert.ok(router.spatial !== undefined);
  const routed = await router.spatial!.overview({ query: "overview" });
  assert.equal(routed.entries[0]?.source, "spatial");

  const latest = await service.read(
    {
      ref: {
        providerId: "spatial:fixture",
        documentId: "spatial:projection-1",
      },
      mode: "latest",
    },
    service.createCallContext(),
  );
  assert.equal(latest?.entry.source, "spatial");
});

test("legacy spatial queries capture their window at dispatch and reads do not resolve a window", async () => {
  let window: SpatialReadTarget = TARGET;
  let targetReads = 0;
  const provider = fakeProvider(resultFor());
  const spatial = createSpatialResourceProvider({
    provider, scope: SCOPE, resourceScope: RESOURCE_SCOPE, target: TARGET, limits: SPATIAL_DEFAULT_LIMITS,
    resolveTarget: () => { targetReads++; return window; },
  });
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
  const call = service.createCallContext();
  const pending = spatial.query({ query: "overview" }, call);
  window = { ...TARGET, bounds: { ...TARGET.bounds, min: [5, 5], max: [6, 6] } };
  await pending;
  const dispatched = provider.calls[0];
  assert.ok(dispatched.operation === "overview");
  assert.deepEqual(dispatched.target, TARGET);
  await spatial.read!({ ref: { providerId: spatial.id, documentId: "spatial:projection-1" }, mode: "latest" }, call);
  assert.equal(targetReads, 1);
});

test("spatial queries and exact reads use the provider and facts for the current scope and window", async () => {
  const contexts = [
    ["upper", "epoch-1", 0, "slate"],
    ["lower", "epoch-2", 10, "basalt"],
  ] as const;
  const live = contexts.map(([spaceId, sourceEpoch, x, material]): ResolvedSpatialResourceContext => {
    const scope = { ...SCOPE, spaceId, sourceEpoch };
    const target: SpatialReadTarget = {
      kind: "metric-window",
      bounds: { kind: "bounds-2d", frameRef: FRAME_REF, min: [x, 0], max: [x + 1, 1] },
    };
    const providerId = `spatial:${spaceId}`;
    const ref = { ...PROJECTION.ref, providerId, revision: sourceEpoch };
    const projection = { ...PROJECTION, ref, scope };
    return {
      scope, target,
      provider: {
        ...fakeProvider(resultFor()),
        identity: createSpatialProviderIdentity(providerId, "1", "0.2.0"),
        async query(query, call) {
          assert.deepEqual(query.scope, scope);
          assert.deepEqual(call.spatialScope, scope);
          assert.ok("target" in query);
          assert.deepEqual(query.target, target);
          return resultFor({ scope, projection, refs: [ref] });
        },
        async read(requested, call) {
          assert.deepEqual(call.spatialScope, scope);
          assert.deepEqual(requested, ref);
          return { ref, value: projection, diagnostics: DIAGNOSTICS };
        },
      },
      facts: {
        async readWindow(query, call) {
          assert.deepEqual(call.spatialScope, scope);
          assert.deepEqual(query.scope, scope);
          assert.deepEqual(query.target, target);
          return {
            snapshot: {
              scope, sourceEpoch, revision: "r1", partitions: [], interfaces: [],
              elements: [{ partitionId: "p0", coordinates: [x, 0], state: "occupied", material }],
              coverage: PROJECTION.coverage, truncated: false,
            },
            diagnostics: DIAGNOSTICS,
          };
        },
      },
    };
  });
  let current = live[0]!;
  const spatial = createSpatialResourceProvider({
    provider: fakeProvider(resultFor()), scope: SCOPE, target: TARGET,
    resolveContext: async () => current,
    resourceScope: RESOURCE_SCOPE, limits: SPATIAL_DEFAULT_LIMITS,
  });
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
  const call = service.createCallContext();
  for (const [index, [spaceId, epoch, , material]] of contexts.entries()) {
    current = live[index]!;
    const page = await service.query({ source: "spatial", query: "overview" }, call);
    const entry = page.entries[0]!;
    assert.equal(entry.title, `Spatial overview: ${spaceId}`);
    assert.ok(entry.content.includes(material), entry.content);
    const ref = { providerId: spatial.id, documentId: "spatial:projection-1", version: epoch };
    assert.deepEqual(entry.metadata?.spatialReadRef, ref);
    const detail = await service.read({ ref, mode: "exact" }, call);
    assert.equal(detail?.ref.version, epoch);
    assert.equal(JSON.parse(detail!.entry.content).scope.spaceId, spaceId);
  }
});

test("an exact spatial read rejects a different served revision", async () => {
  const provider = fakeProvider(resultFor());
  const mismatched = {
    ...provider,
    async read(ref: Parameters<typeof provider.read>[0]) {
      return {
        ref,
        value: {
          ...PROJECTION,
          ref: { ...PROJECTION.ref, revision: "r2" },
        },
        diagnostics: DIAGNOSTICS,
      };
    },
  };
  const resourceProvider = createSpatialResourceProvider({
    provider: mismatched,
    scope: SCOPE,
    resourceScope: RESOURCE_SCOPE,
    target: TARGET,
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([resourceProvider]),
  });
  await assert.rejects(
    service.read(
      {
        ref: {
          providerId: "spatial:fixture",
          documentId: "spatial:projection-1",
          version: "r1",
        },
        mode: "exact",
      },
      service.createCallContext(),
    ),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "resource_version_changed",
  );
});

test("spatial queries and reads preserve cancellation and identify the provider that failed", async () => {
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([]) });
  const fallback = fakeProvider(resultFor());
  for (const operation of ["query", "read"] as const) {
    for (const failure of ["pre-aborted", "abort resolving", "abort in provider", "resolver timeout", "provider timeout"] as const) {
      const label = `${operation}: ${failure}`;
      const controller = new AbortController();
      const call = service.createCallContext(controller.signal);
      const fail = async (): Promise<never> => {
        if (failure === "abort in provider") controller.abort();
        throw new DomainProviderError("timeout", "read timed out");
      };
      const spatial = createSpatialResourceProvider({
        provider: fallback, scope: SCOPE, target: TARGET,
        resourceScope: RESOURCE_SCOPE, limits: SPATIAL_DEFAULT_LIMITS,
        async resolveContext() {
          assert.notEqual(failure, "pre-aborted", label);
          if (failure === "resolver timeout") throw new DomainProviderError("timeout", "identity timed out");
          if (failure === "abort resolving") controller.abort();
          return {
            provider: {
              ...fallback, identity: createSpatialProviderIdentity("spatial:live", "1", "0.2.0"),
              query: fail, read: fail,
            },
            scope: SCOPE,
          };
        },
      });
      if (failure === "pre-aborted") controller.abort();
      const result = operation === "query"
        ? spatial.query({ query: "overview" }, call)
        : spatial.read!({ ref: { providerId: spatial.id, documentId: "spatial:p" }, mode: "latest" }, call);
      await assert.rejects(result, (error: unknown) => {
        assert.ok(error instanceof ExtensionError, label);
        if (failure === "resolver timeout" || failure === "provider timeout") {
          assert.equal(error.code, "provider_timeout", label);
          assert.equal(error.details?.providerId, failure === "resolver timeout" ? "spatial:fixture" : "spatial:live", label);
        } else {
          assert.equal(error.code, "cancelled", label);
        }
        return true;
      });
    }
  }
});

test("unsupported spatial results become an empty summary with diagnostics", async () => {
  const unsupported = resultFor({
    projection: undefined,
    completion: "unsupported",
    assessment: "undetermined",
    validity: "unverifiable",
    informationNeeds: undefined,
  });
  const provider = fakeProvider(unsupported);
  const port = createSpatialContextPort({
    provider,
    scope: SCOPE,
    resourceScope: RESOURCE_SCOPE,
    target: TARGET,
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  const result = await port.overview({ query: "anything" });
  assert.deepEqual(result.entries, []);
  assert.equal(result.diagnostics?.completeness, "partial");
});

test("domain errors map to extension errors and never become empty success", async () => {
  const provider: SpatialCognitionProvider = {
    ...fakeProvider(resultFor()),
    async query() {
      throw new DomainProviderError("permission_denied", "scope mismatch");
    },
  };
  const port = createSpatialContextPort({
    provider,
    scope: SCOPE,
    resourceScope: RESOURCE_SCOPE,
    target: TARGET,
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  await assert.rejects(
    port.overview({ query: "anything" }),
    (error: unknown) =>
      error instanceof Error && error.message.includes("scope mismatch"),
  );
});

test("P7 spatial provider resolves dynamic target and summarizes observed materials", async () => {
  let step = 0;
  const observedTargets: SpatialReadTarget[] = [];
  const provider: SpatialCognitionProvider = {
    ...fakeProvider(resultFor()),
    async query(query) {
      if ("target" in query) {
        observedTargets.push(query.target);
      }
      return resultFor();
    },
  };
  let factsMode: "normal" | "empty" | "fail" | "denied" | "abort" | "truncated" = "normal";
  const facts = {
    async readWindow(
      query: { readonly target: SpatialReadTarget },
      call: { readonly signal?: AbortSignal },
    ) {
      if (factsMode === "fail") {
        throw new Error("transient facts error");
      }
      if (factsMode === "denied") {
        throw new DomainProviderError("permission_denied", "forbidden spatial window");
      }
      if (factsMode === "abort") {
        assert.equal(call.signal?.aborted, true);
        throw new DomainProviderError("cancelled", "caller aborted");
      }
      assert.deepEqual(query.target, observedTargets.at(-1));
      return {
        snapshot: {
          scope: SCOPE,
          revision: "r1",
          sourceEpoch: "epoch-1",
          elements:
            factsMode === "empty"
              ? [{ partitionId: "p0", coordinates: [1, 1], state: "empty" as const, material: "void" }]
              : [
                  { partitionId: "p0", coordinates: [1, 1], state: "empty" as const, material: "void" },
                  { partitionId: "p0", coordinates: [12, 12], state: "partial" as const, material: "timber_pillar" },
                  { partitionId: "p0", coordinates: [11, 11], state: "occupied" as const, material: "timber_pillar" },
                  { partitionId: "p0", coordinates: [12, 13], state: "occupied" as const, material: "turf_tile" },
                  { partitionId: "p0", coordinates: [10, 11], state: "occupied" as const, material: "   " },
                  { partitionId: "p0", coordinates: [10], state: "occupied" as const, material: "malformed_coord" },
                ],
          partitions: [],
          interfaces: [],
          coverage: PROJECTION.coverage,
          truncated: factsMode === "truncated",
        },
        diagnostics: DIAGNOSTICS,
      };
    },
  };
  const resourceProvider = createSpatialResourceProvider({
    provider,
    scope: SCOPE,
    resourceScope: RESOURCE_SCOPE,
    target: TARGET,
    resolveTarget: () => ({
      kind: "metric-window",
      bounds: {
        kind: "bounds-2d",
        frameRef: FRAME_REF,
        min: [step * 10, step * 10],
        max: [step * 10 + 4, step * 10 + 4],
      },
    }),
    facts,
    limits: SPATIAL_DEFAULT_LIMITS,
    clock: () => 50,
  });
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([resourceProvider]),
  });

  step = 1;
  const matched = await service.query(
    { source: "spatial", query: "timber pillar", limit: 4 },
    service.createCallContext(),
  );
  assert.equal(matched.entries.length, 1);
  const content = matched.entries[0]!.content;
  assert.match(content, /window=\[10,10\]\.\.\[14,14\] observedCells=6 nonEmpty=3/);
  assert.match(content, /matching materials:\n- timber_pillar \(2, x=11\.\.12 y=11\.\.12\): \(11,11\)\[isolated\], \(12,12\)\[stale\]\[isolated, adj:turf_tile\]\n/);
  assert.match(content, /observed materials \(2 kinds\):/);
  assert.ok(content.split("\n").includes("- timber_pillar (2): nearest (11,11), (12,12)[stale]"));
  assert.doesNotMatch(content, /\bvoid\b/);
  assert.doesNotMatch(content, /malformed_coord/);

  step = 2;
  factsMode = "empty";
  const empty = await service.query(
    { source: "spatial", query: "granite", limit: 4 },
    service.createCallContext(),
  );
  assert.match(empty.entries[0]!.content, /observed materials: none in current window/);

  step = 3;
  factsMode = "fail";
  const fallback = await service.query(
    { source: "spatial", query: "granite", limit: 4 },
    service.createCallContext(),
  );
  assert.equal(fallback.entries.length, 1);
  assert.equal(fallback.completeness, "partial");
  assert.ok(
    fallback.issues.some((issue) => issue.code === "spatial.facts_read_failed"),
    "non-cancellation facts read failure must be surfaced in issues",
  );
  assert.equal(observedTargets.length, 3);
  assert.deepEqual(
    observedTargets[2]?.kind === "metric-window" ? observedTargets[2].bounds.min : null,
    [30, 30],
  );
  assert.doesNotMatch(fallback.entries[0]!.content, /observed materials/);

  step = 4;
  factsMode = "truncated";
  const truncatedResult = await service.query(
    { source: "spatial", query: "timber", limit: 4 },
    service.createCallContext(),
  );
  assert.equal(truncatedResult.truncated, true);

  step = 5;
  factsMode = "denied";
  await assert.rejects(
    resourceProvider.query(
      { query: "timber", limit: 4 },
      service.createCallContext(),
    ),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "resource_access_denied",
  );

  step = 6;
  factsMode = "abort";
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    resourceProvider.query(
      { query: "timber", limit: 4 },
      { ...service.createCallContext(), signal: controller.signal },
    ),
    (error: unknown) => error instanceof ExtensionError && error.code === "cancelled",
  );

  // Verify bounds-3d uses axis-agnostic 3D Euclidean distance and propagates char truncation.
  const scope3d: SpatialScope = { ...SCOPE, representation: "voxel-3d" };
  const target3d: SpatialReadTarget = {
    kind: "metric-window",
    bounds: {
      kind: "bounds-3d",
      frameRef: FRAME_REF,
      min: [0, 0, 0],
      max: [4, 4, 4],
    },
  };
  const provider3d = createSpatialResourceProvider({
    provider: fakeProvider(resultFor()),
    scope: scope3d,
    resourceScope: RESOURCE_SCOPE,
    target: target3d,
    facts: {
      async readWindow() {
        return {
          snapshot: {
            scope: scope3d,
            revision: "r1",
            sourceEpoch: "epoch-1",
            elements: [
              { partitionId: "p0", coordinates: [2, 12, 2], state: "occupied" as const, material: "grid_rib" },
              { partitionId: "p0", coordinates: [3, 2, 2], state: "occupied" as const, material: "grid_rib" },
              { partitionId: "p0", coordinates: [2, 2], state: "occupied" as const, material: "short_coord" },
            ],
            partitions: [],
            interfaces: [],
            coverage: PROJECTION.coverage,
            truncated: false,
          },
          diagnostics: DIAGNOSTICS,
        };
      },
    },
    limits: SPATIAL_DEFAULT_LIMITS,
    maxContentChars: 360,
    clock: () => 60,
  });
  const res3d = await provider3d.query(
    { query: "rib", limit: 4 },
    service.createCallContext(),
  );
  assert.equal(res3d.truncated, true);
  assert.match(res3d.entries[0]!.content, /\(3,2,2\)\[isolated\], \(2,12,2\)\[isolated\]/);
  assert.doesNotMatch(res3d.entries[0]!.content, /short_coord/);

  // Verify optional cross-distance searchAnchors surfaces remembered stations/containers/resources.
  const providerWithAnchors = createSpatialResourceProvider({
    provider: fakeProvider(resultFor()),
    scope: scope3d,
    resourceScope: RESOURCE_SCOPE,
    target: target3d,
    facts: {
      async readWindow() {
        return {
          snapshot: {
            scope: scope3d,
            revision: "r1",
            sourceEpoch: "epoch-1",
            elements: [],
            partitions: [],
            interfaces: [],
            coverage: PROJECTION.coverage,
            truncated: false,
          },
          diagnostics: DIAGNOSTICS,
        };
      },
      async searchAnchors(query) {
        assert.equal(query.query, "survey_datum");
        assert.deepEqual(query.center, [2, 2, 2]);
        return {
          anchors: [
            {
              id: "station:0,64,0",
              category: "station",
              label: "survey_datum",
              coordinates: [2, 64, 2],
              observedAt: 10,
              stale: false,
            },
          ],
          truncated: false,
          diagnostics: DIAGNOSTICS,
        };
      },
    },
    limits: SPATIAL_DEFAULT_LIMITS,
    clock: () => 70,
  });
  const anchorRes = await providerWithAnchors.query(
    { query: "survey_datum", limit: 4 },
    service.createCallContext(),
  );
  assert.match(
    anchorRes.entries[0]!.content,
    /remembered anchors \(cross-distance, observed only, 1\):/,
  );
  assert.match(
    anchorRes.entries[0]!.content,
    /\[station\] survey_datum @\(2,64,2\) 62m/,
  );

  // Verify observed 3D flat-surface plateau + elevation summary & unmatched anchor fallback.
  const surfaceProvider = createSpatialResourceProvider({
    provider: fakeProvider(resultFor()),
    scope: scope3d,
    resourceScope: RESOURCE_SCOPE,
    target: target3d,
    facts: {
      async readWindow() {
        return {
          snapshot: {
            scope: scope3d,
            revision: "r2",
            sourceEpoch: "epoch-1",
            elements: [
              { partitionId: "p0", coordinates: [0, 1, 0], state: "occupied", material: "field_tile", version: "v1" },
              { partitionId: "p0", coordinates: [1, 1, 0], state: "occupied", material: "field_tile", version: "v1" },
              { partitionId: "p0", coordinates: [0, 1, 1], state: "occupied", material: "field_tile", version: "v1" },
              { partitionId: "p0", coordinates: [1, 1, 1], state: "occupied", material: "dirt", version: "v1" },
              { partitionId: "p0", coordinates: [0, 2, 0], state: "empty", version: "v1" },
              { partitionId: "p0", coordinates: [1, 2, 0], state: "empty", version: "v1" },
              { partitionId: "p0", coordinates: [0, 2, 1], state: "empty", version: "v1" },
              { partitionId: "p0", coordinates: [1, 2, 1], state: "empty", version: "v1" },
              { partitionId: "p0", coordinates: [3, 2, 3], state: "occupied", material: "stone", version: "v1" },
              { partitionId: "p0", coordinates: [3, 3, 3], state: "empty", version: "v1" },
            ],
            partitions: [],
            interfaces: [],
            coverage: PROJECTION.coverage,
            truncated: false,
          },
          diagnostics: DIAGNOSTICS,
        };
      },
      async searchAnchors(query) {
        if (query.query === "surface") {
          return { anchors: [], truncated: false, diagnostics: DIAGNOSTICS };
        }
        return {
          anchors: [
            {
              id: "station:0,64,0",
              category: "station",
              label: "survey_marker",
              coordinates: [0, 64, 0],
              observedAt: 10,
              stale: false,
            },
          ],
          truncated: false,
          diagnostics: DIAGNOSTICS,
        };
      },
    },
    limits: SPATIAL_DEFAULT_LIMITS,
    clock: () => 80,
  });
  const surfaceRes = await surfaceProvider.query(
    { query: "surface", limit: 4 },
    service.createCallContext(),
  );
  const surfaceContent = surfaceRes.entries[0]!.content;
  assert.match(surfaceContent, /surface elevation near center \(±6\): y=1\.\.2 uneven \(2 levels, span=1\)/);
  assert.match(surfaceContent, /observed flat surfaces \(occupied with empty above\):/);
  assert.match(surfaceContent, /y=1 x=0\.\.1 z=0\.\.1 \(4 cells, 2x2 100% full/);
  assert.match(surfaceContent, /no anchors matched "surface"; other remembered anchors/);
  assert.match(surfaceContent, /\[station\] survey_marker @\(0,64,0\)/);
  assert.match(surfaceContent, /observed open space \(empty cells=5\):/);

  // Verify elevation slice summary, Unicode query preservation, and anchor isolation when readWindow fails.
  const sliceRes = await surfaceProvider.query(
    { query: "走廊 y=2 通道", limit: 4 },
    service.createCallContext(),
  );
  const sliceContent = sliceRes.entries[0]!.content;
  assert.match(sliceContent, /requested elevation slice \(2\): y=2: open=4 x=0\.\.1 z=0\.\.1 \| occupied: stone\(1\)/);
  assert.ok(
    sliceContent.indexOf("remembered anchors") < sliceContent.indexOf("observed materials"),
    "anchors must precede material dump so truncation does not hide landmarks",
  );

  const degradedFactsProvider = createSpatialResourceProvider({
    provider: fakeProvider(resultFor()),
    scope: scope3d,
    resourceScope: RESOURCE_SCOPE,
    target: target3d,
    facts: {
      async readWindow() {
        throw new DomainProviderError("timeout", "readWindow timed out", { retryable: true });
      },
      async searchAnchors() {
        return {
          anchors: [
            {
              id: "container:1,64,1",
              category: "container",
              label: "marker_case",
              coordinates: [1, 64, 1],
              observedAt: 10,
              stale: false,
            },
          ],
          truncated: false,
          diagnostics: DIAGNOSTICS,
        };
      },
    },
    limits: SPATIAL_DEFAULT_LIMITS,
    clock: () => 90,
  });
  const degradedRes = await degradedFactsProvider.query(
    { query: "marker_case", limit: 4 },
    service.createCallContext(),
  );
  assert.equal(degradedRes.completeness, "partial");
  assert.match(
    degradedRes.entries[0]!.content,
    /\[container\] marker_case @\(1,64,1\)/,
    "searchAnchors must still run when readWindow fails",
  );

  // Verify searchAnchors failure path: transient error -> partial issue; permission_denied -> rethrow.
  const anchorErrProvider = createSpatialResourceProvider({
    provider: fakeProvider(resultFor()),
    scope: scope3d,
    resourceScope: RESOURCE_SCOPE,
    target: target3d,
    facts: {
      async readWindow() {
        return {
          snapshot: {
            scope: scope3d,
            revision: "r3",
            sourceEpoch: "epoch-1",
            elements: [],
            partitions: [],
            interfaces: [],
            coverage: PROJECTION.coverage,
            truncated: false,
          },
          diagnostics: DIAGNOSTICS,
        };
      },
      async searchAnchors(query) {
        if (query.query === "denied") {
          throw new DomainProviderError("permission_denied", "forbidden");
        }
        throw new Error("anchor store offline");
      },
    },
    limits: SPATIAL_DEFAULT_LIMITS,
    clock: () => 95,
  });
  const transientAnchorRes = await anchorErrProvider.query(
    { query: "marker_case", limit: 4 },
    service.createCallContext(),
  );
  assert.equal(transientAnchorRes.completeness, "partial");
  assert.ok(
    transientAnchorRes.issues.some((i) => i.code === "spatial.anchors_read_failed"),
    "transient searchAnchors failure must surface spatial.anchors_read_failed",
  );
  await assert.rejects(
    () => anchorErrProvider.query({ query: "denied", limit: 4 }, service.createCallContext()),
    (err: unknown) => err instanceof ExtensionError && err.code === "resource_access_denied",
  );
});

test("spatial queries read thin supplementary elevation slices for out-of-window or truncated deep layers and report unobserved slices honestly", async () => {
  const scope = { ...SCOPE, representation: "voxel-3d" } as const;
  const surfaceTarget: Extract<SpatialReadTarget, { kind: "metric-window" }> = {
    kind: "metric-window",
    bounds: {
      kind: "bounds-3d",
      frameRef: FRAME_REF,
      min: [-165, 6, -118],
      max: [-36, 166, 11],
    },
  };
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([]),
  });

  const defaultPrimaryElements: readonly SpatialElementFact[] = [
    { partitionId: "p-top", coordinates: [-101, 83, -54], state: "empty" },
  ];
  const cases: readonly {
    readonly label: string;
    readonly primaryTruncated: boolean;
    readonly query: string;
    readonly primaryElements?: readonly SpatialElementFact[];
    readonly sliceElements: readonly SpatialElementFact[];
    readonly sliceComplete: boolean;
    readonly sliceTruncated?: boolean;
    readonly expectedTruncated?: boolean;
    readonly expectedTargets: readonly (readonly number[])[];
    readonly expectedSlice: string;
  }[] = [
    {
      label: "out-of-window deep query fetches clamped thin slice and reports open coordinates",
      primaryTruncated: true,
      query: "lower passage y=-61 y=-58 slate",
      sliceElements: [
        { partitionId: "p-deep", coordinates: [-126, -61, -116], state: "empty" as const },
        { partitionId: "p-deep", coordinates: [-127, -61, -117], state: "empty" as const },
        { partitionId: "p-deep", coordinates: [-127, -58, -101], state: "empty" as const },
        { partitionId: "p-deep", coordinates: [-127, -58, -100], state: "occupied" as const, material: "slate" },
      ],
      sliceComplete: false,
      expectedTargets: [[-165, 6, -118, -36, 166, 11], [-165, -61, -118, -36, -58, 11]],
      expectedSlice:
        "requested elevation slice (-61,-58): y=-61: open=2 x=-127..-126 z=-117..-116; y=-58: open=1 x=-127..-127 z=-101..-101 | occupied: slate(1) | nearest: (-126,-61,-116); (-127,-58,-101)",
    },
    {
      label: "in-window truncated query missing deep layer fetches slice with clamped x/z filter",
      primaryTruncated: true,
      query: "passage y=12 x=-120..-80 z=-90..-40",
      sliceElements: [
        { partitionId: "p-mid", coordinates: [-100, 12, -60], state: "empty" as const },
      ],
      sliceComplete: false,
      expectedTargets: [[-165, 6, -118, -36, 166, 11], [-120, 12, -90, -80, 12, -40]],
      expectedSlice:
        "requested elevation slice (12): filter x=-120..-80 z=-90..-40 (open=matched/layer) | y=12: open=1/1 | nearest: (-100,12,-60)",
    },
    {
      label: "unobserved vs occupied elevation slices are distinguished without false open=0",
      primaryTruncated: false,
      query: "y=-63 y=-60",
      primaryElements: [{ partitionId: "p-top", coordinates: [-101, 83, -54], state: "empty" as const }],
      sliceElements: [
        { partitionId: "p-deep", coordinates: [-100, -60, -54], state: "occupied" as const, material: "slate" },
      ],
      sliceComplete: false,
      sliceTruncated: false,
      expectedTruncated: false,
      expectedTargets: [[-165, 6, -118, -36, 166, 11], [-165, -63, -118, -36, -60, 11]],
      expectedSlice:
        "requested elevation slice (-63,-60): y=-63: unobserved; y=-60: open=0 | occupied: slate(1)",
    },
    {
      label: "complete empty slice reports open=0, unknown primary does not shadow observed slice, and distant bands cap at 2",
      primaryTruncated: true,
      query: "y=-61 y=-40 y=-20",
      primaryElements: [
        { partitionId: "p-unk", coordinates: [-100, 12, -54], state: "unknown" as const },
        { partitionId: "p-out", coordinates: [-40, 12, -54], state: "occupied" as const, material: "stone" },
      ],
      sliceElements: [
        { partitionId: "p-s1", coordinates: [-100, -40, -54], state: "empty" as const },
      ],
      sliceComplete: true,
      sliceTruncated: true,
      expectedTruncated: true,
      expectedTargets: [
        [-165, 6, -118, -36, 166, 11],
        [-165, -61, -118, -36, -61, 11],
        [-165, -40, -118, -36, -40, 11],
      ],
      expectedSlice:
        "requested elevation slice (-61,-40,-20): y=-61: open=0; y=-40: open=1 x=-100..-100 z=-54..-54; y=-20: unobserved | nearest: (-100,-40,-54)",
    },
    {
      label: "filtered truncated sub-box fetches slice when primary only observed outside box, and out-of-window x filter skips slice read",
      primaryTruncated: true,
      query: "y=12 x=500..600",
      primaryElements: [
        { partitionId: "p-out", coordinates: [-40, 12, -54], state: "occupied" as const, material: "stone" },
      ],
      sliceElements: [],
      sliceComplete: false,
      sliceTruncated: false,
      expectedTruncated: true,
      expectedTargets: [[-165, 6, -118, -36, 166, 11]],
      expectedSlice:
        "requested elevation slice (12): filter x=500..600 (open=matched/layer) | y=12: unobserved",
    },
    {
      label: "unknown primary cell at same coordinates does not shadow supplementary observed empty cell",
      primaryTruncated: true,
      query: "y=12 x=-110..-90",
      primaryElements: [
        { partitionId: "p-unk", coordinates: [-100, 12, -54], state: "unknown" as const },
        { partitionId: "p-out", coordinates: [-40, 12, -54], state: "occupied" as const, material: "stone" },
      ],
      sliceElements: [
        { partitionId: "p-obs", coordinates: [-100, 12, -54], state: "empty" as const },
      ],
      sliceComplete: false,
      sliceTruncated: false,
      expectedTruncated: true,
      expectedTargets: [[-165, 6, -118, -36, 166, 11], [-110, 12, -118, -90, 12, 11]],
      expectedSlice:
        "requested elevation slice (12): filter x=-110..-90 (open=matched/layer) | y=12: open=1/1 | nearest: (-100,12,-54)",
    },
  ];
  for (const tc of cases) {
    const readTargets: number[][] = [];
    const provider = createSpatialResourceProvider({
      provider: fakeProvider(resultFor({ scope, projection: { ...PROJECTION, scope } })),
      scope,
      resourceScope: RESOURCE_SCOPE,
      target: surfaceTarget,
      facts: {
        async readWindow({ target }) {
          if (target.kind === "metric-window" && target.bounds.kind === "bounds-3d") {
            readTargets.push([...target.bounds.min, ...target.bounds.max]);
          }
          const isPrimary = readTargets.length === 1;
          const primaryElements = tc.primaryElements ?? defaultPrimaryElements;
          return {
            snapshot: {
              scope,
              revision: "r1",
              sourceEpoch: "epoch-1",
              elements: isPrimary ? primaryElements : tc.sliceElements,
              partitions: [],
              interfaces: [],
              coverage: { ...PROJECTION.coverage, complete: isPrimary ? false : tc.sliceComplete },
              truncated: isPrimary ? tc.primaryTruncated : (tc.sliceTruncated ?? false),
            },
            diagnostics: DIAGNOSTICS,
          };
        },
      },
      limits: SPATIAL_DEFAULT_LIMITS,
    });
    const res = await provider.query({ query: tc.query, limit: 4 }, service.createCallContext());
    const lines = res.entries[0]!.content.split("\n");
    const slice = lines.find((line) => line.startsWith("requested elevation slice")) ?? "";
    assert.deepEqual(readTargets, tc.expectedTargets, tc.label);
    assert.equal(slice, tc.expectedSlice, tc.label);
    if (tc.expectedTruncated !== undefined) {
      assert.equal(res.truncated, tc.expectedTruncated, `${tc.label}: truncated`);
    }
  }

  // Supplementary slice transient error preserves primary summaries; permission_denied rejects.
  for (const mode of ["transient", "denied"] as const) {
    let calls = 0;
    const provider = createSpatialResourceProvider({
      provider: fakeProvider(resultFor({ scope, projection: { ...PROJECTION, scope } })),
      scope,
      resourceScope: RESOURCE_SCOPE,
      target: surfaceTarget,
      facts: {
        async readWindow() {
          calls += 1;
          if (calls > 1) {
            if (mode === "denied") {
              throw new DomainProviderError("permission_denied", "slice forbidden");
            }
            throw new Error("slice read failed");
          }
          return {
            snapshot: {
              scope,
              revision: "r1",
              sourceEpoch: "epoch-1",
              elements: [
                { partitionId: "p-top", coordinates: [-101, 70, -54], state: "occupied" as const, material: "field_tile" },
                { partitionId: "p-top", coordinates: [-101, 71, -54], state: "empty" as const },
              ],
              partitions: [],
              interfaces: [],
              coverage: { ...PROJECTION.coverage, complete: false },
              truncated: false,
            },
            diagnostics: DIAGNOSTICS,
          };
        },
      },
      limits: SPATIAL_DEFAULT_LIMITS,
    });
    if (mode === "denied") {
      await assert.rejects(
        () => provider.query({ query: "y=-60", limit: 4 }, service.createCallContext()),
        (err: unknown) => err instanceof ExtensionError && err.code === "resource_access_denied",
      );
    } else {
      const res = await provider.query({ query: "y=-60", limit: 4 }, service.createCallContext());
      assert.equal(res.completeness, "partial");
      assert.ok(res.issues.some((i) => i.code === "spatial.facts_read_failed"));
      assert.match(res.entries[0]!.content, /observed open space \(empty cells=1\)/);
      assert.match(res.entries[0]!.content, /field_tile/);
      assert.match(res.entries[0]!.content, /requested elevation slice \(-60\): y=-60: unobserved/);
    }
  }
});

test("spatial queries suppress contradicting zero abstract counts when concrete surfaces or anchors are rendered", async () => {
  const scope: SpatialScope = { ...SCOPE, representation: "voxel-3d" };
  const target: SpatialReadTarget = {
    kind: "metric-window",
    bounds: { kind: "bounds-3d", frameRef: FRAME_REF, min: [0, 0, 0], max: [2, 2, 2] },
  };
  const zeroProjection: SpatialProjection = {
    ...PROJECTION,
    scope,
    geometry: {
      representation: "voxel-3d",
      freeRegions: [],
      boundaries: [],
      unknowns: [],
      objects: [],
    },
  };
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([]) });
  const provider = createSpatialResourceProvider({
    provider: fakeProvider(resultFor({ scope, projection: zeroProjection })),
    scope,
    resourceScope: RESOURCE_SCOPE,
    target,
    facts: {
      async readWindow() {
        const elements: SpatialElementFact[] = [];
        for (let x = 0; x <= 2; x += 1) {
          for (let z = 0; z <= 2; z += 1) {
            elements.push(
              { partitionId: "p0", coordinates: [x, 0, z], state: "occupied", material: "slate" },
              { partitionId: "p0", coordinates: [x, 1, z], state: "empty" },
            );
          }
        }
        return {
          snapshot: {
            scope,
            revision: "r1",
            sourceEpoch: "epoch-1",
            elements,
            partitions: [],
            interfaces: [],
            coverage: { ...PROJECTION.coverage, complete: true },
            truncated: false,
          },
          diagnostics: DIAGNOSTICS,
        };
      },
      async searchAnchors() {
        return {
          anchors: [
            { id: "a1", category: "station", label: "workbench", coordinates: [1, 1, 1], observedAt: 10 },
          ],
          truncated: false,
          diagnostics: DIAGNOSTICS,
        };
      },
    },
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  const res = await provider.query({ query: "overview", limit: 4 }, service.createCallContext());
  const content = res.entries[0]!.content;
  assert.match(content, /observed flat surfaces/);
  assert.match(content, /workbench/);
  assert.doesNotMatch(content, /^surfaces=0$/m);
  assert.doesNotMatch(content, /^objects=0$/m);
  assert.doesNotMatch(content, /^absentObjects=0$/m);
});

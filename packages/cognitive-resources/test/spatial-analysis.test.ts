import test from "node:test";
import assert from "node:assert/strict";

import {
  SPATIAL_DEFAULT_LIMITS,
  type SpatialCoverage,
  type SpatialElementFact,
  type SpatialObservedInterface,
  type SpatialReadTarget,
  type SpatialScope,
  type SpatialWindowSnapshot,
} from "@ludensagent/cognitive-resources/spatial";
import {
  analyzeGrid2D,
} from "@ludensagent/cognitive-resources/spatial/analysis/grid";
import {
  analyzeVoxel3D,
} from "@ludensagent/cognitive-resources/spatial/analysis/voxel-3d";
import {
  analyzeLayered,
} from "@ludensagent/cognitive-resources/spatial/analysis/layered";
import {
  analyzeHeightfield,
} from "@ludensagent/cognitive-resources/spatial/analysis/heightfield";
import {
  analyzeNativeGeometry,
} from "@ludensagent/cognitive-resources/spatial/analysis/native-geometry";
import { analyzeTopology } from "@ludensagent/cognitive-resources/spatial/analysis/topology";
import { coverageGapReason } from "@ludensagent/cognitive-resources/spatial/analysis/common";
import { selectSpatialAnalysis } from "@ludensagent/cognitive-resources/spatial/analysis/select";
import type {
  SpatialAnalysisInput,
  SpatialAnalysisOutput,
} from "@ludensagent/cognitive-resources/spatial/analysis/types";
import { buildProjection } from "@ludensagent/cognitive-resources/spatial/projection/build";
import {
  makeScope,
  metricFrame2D,
  metricFrame3D,
  resourceRef,
  topologyFrame,
} from "./spatial-fake-providers.ts";

function coverageOf(
  elements: readonly SpatialElementFact[],
): SpatialCoverage {
  const count = (state: SpatialElementFact["state"]) =>
    elements.filter((element) => element.state === state).length;
  return {
    requestedExtent: "bounds-2d:0,0:3,3",
    readExtent: "bounds-2d:0,0:3,3",
    elementCount: elements.length,
    observedEmpty: count("empty"),
    observedOccupied: count("occupied"),
    observedPresent: count("present"),
    unknown: count("unknown"),
    notResident: count("not-resident"),
    unreadable: count("unreadable"),
    unscanned: count("unscanned"),
    partitionsRead: new Set(elements.map((element) => element.partitionId)).size,
    gaps: [],
    complete: true,
  };
}

function snapshotFor(
  scope: SpatialScope,
  elements: readonly SpatialElementFact[],
  interfaces: readonly SpatialObservedInterface[] = [],
): SpatialWindowSnapshot {
  const partitionIds = [...new Set(elements.map((element) => element.partitionId))];
  return {
    scope,
    revision: "r1",
    sourceEpoch: scope.sourceEpoch,
    elements,
    partitions: partitionIds.sort().map((partitionId) => ({
      partitionId,
      version: `pv:${partitionId}`,
      state: "read" as const,
      elementCount: elements.filter(
        (element) => element.partitionId === partitionId,
      ).length,
    })),
    interfaces,
    coverage: coverageOf(elements),
    truncated: false,
    observedAt: 100,
    recordedAt: 101,
  };
}

function gridScope(representation: SpatialScope["representation"] = "grid-2d") {
  const providerId = "spatial:analysis";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  return makeScope({
    providerId,
    spaceId: representation === "layered" ? "floor-1" : "space-1",
    representation,
    frameRef,
  });
}

function analysisInput(
  scope: SpatialScope,
  snapshot: SpatialWindowSnapshot,
  frame: ReturnType<typeof metricFrame2D>,
  limits = SPATIAL_DEFAULT_LIMITS,
): SpatialAnalysisInput {
  return { scope, snapshot, frame, limits, algorithmVersion: "test/v1" };
}

function cell(
  partitionId: string,
  coordinates: readonly number[],
  state: SpatialElementFact["state"],
): SpatialElementFact {
  return { partitionId, coordinates, state };
}

test("2D analysis finds one free component, boundaries and an unknown seam without inventing walls", () => {
  const scope = gridScope();
  const snapshot = snapshotFor(scope, [
    cell("p0", [0, 0], "empty"),
    cell("p0", [1, 0], "empty"),
    cell("p0", [0, 1], "occupied"),
    cell("p0", [1, 1], "empty"),
    cell("p1", [2, 0], "unknown"),
  ]);
  const output = analyzeGrid2D(
    analysisInput(scope, snapshot, metricFrame2D()),
  );
  assert.equal(output.completion, "complete");
  assert.equal(output.assessment, "undetermined");
  assert.equal(output.geometry?.freeRegions.length, 1);
  const region = output.geometry!.freeRegions[0]!;
  assert.equal(region.elementCount, 3);
  assert.equal(region.kind, "free");
  assert.deepEqual(region.partitionIds, ["p0"]);
  assert.deepEqual(region.bounds?.kind, "bounds-2d");
  assert.equal(output.geometry?.measurements?.[0]?.unit, "block");
  assert.ok(
    output.geometry?.boundaries.some(
      (boundary) => boundary.direction === "max-y",
    ),
  );
  assert.ok(
    !output.geometry?.boundaries.some(
      (boundary) => boundary.targetPartitionId === "p1",
    ),
  );
  assert.equal(output.topology?.unknownSeams.length, 1);
  assert.equal(output.topology?.unknownSeams[0]?.neighborPartitionId, "p1");
  assert.equal(output.topology?.edges.length, 0);
  assert.ok(
    output.unknowns.some(
      (unknown) =>
        unknown.reason === "unobserved" && unknown.partitionIds[0] === "p1",
    ),
  );
  assert.ok(
    output.unknowns.some((unknown) => unknown.boundary === "window"),
  );
  assert.ok(
    output.dependencies.some(
      (dependency) =>
        dependency.kind === "unknown-range" &&
        dependency.id.includes("window"),
    ),
  );
});

test("3D voxel analysis keeps bridge over and under separated", () => {
  const scope = gridScope("voxel-3d");
  const snapshot = snapshotFor(scope, [
    cell("p0", [0, 0, 0], "empty"),
    cell("p0", [0, 1, 0], "occupied"),
    cell("p0", [0, 2, 0], "empty"),
  ]);
  const output = analyzeVoxel3D(
    analysisInput(scope, snapshot, metricFrame3D()),
  );
  assert.equal(output.geometry?.freeRegions.length, 2);
  assert.equal(output.topology?.edges.length, 0);
  assert.equal(output.geometry?.measurements?.[0]?.unit, "block");
  for (const region of output.geometry?.freeRegions ?? []) {
    assert.equal(region.bounds?.kind, "bounds-3d");
  }
  assert.equal(output.assessment, "undetermined");
});

test("an open region is bounded by the window and is not split into rooms or walls", () => {
  const scope = gridScope();
  const elements: SpatialElementFact[] = [];
  for (let y = 0; y < 3; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      elements.push(cell("p0", [x, y], "empty"));
    }
  }
  const output = analyzeGrid2D(
    analysisInput(scope, snapshotFor(scope, elements), metricFrame2D()),
  );
  assert.equal(output.geometry?.freeRegions.length, 1);
  assert.equal(output.geometry?.boundaries.length, 0);
  assert.ok(
    output.unknowns.some((unknown) => unknown.reason === "window-outside"),
  );
  assert.equal(output.assessment, "undetermined");
});

test("layered spaces connect only through an explicit transition", () => {
  const scope = gridScope("layered");
  const interfaceFact: SpatialObservedInterface = {
    id: "stairs-1",
    kind: "transition-link",
    partitionId: "p0",
    direction: "forward",
    connectionDirection: "forward",
    spans: [],
    targetSpaceId: "floor-2",
    conditions: ["one-way"],
  };
  const output = analyzeLayered(
    analysisInput(
      scope,
      snapshotFor(scope, [cell("p0", [0, 0], "empty")], [interfaceFact]),
      metricFrame2D(),
    ),
  );
  assert.equal(output.geometry?.freeRegions.length, 1);
  assert.equal(output.topology?.edges.length, 1);
  const edge = output.topology!.edges[0]!;
  assert.equal(edge.relation, "transition_link");
  assert.equal(edge.direction, "forward");
  assert.equal(edge.to, "space:floor-2");
  assert.deepEqual(edge.conditions, ["one-way"]);
});

test("pure topology passes nodes, direction and evidence through without metric views", () => {
  const scope = makeScope({
    providerId: "spatial:analysis",
    spaceId: "graph-1",
    representation: "topology",
    frameRef: resourceRef("spatial:analysis", "spatial-frame", "graph", "f1"),
  });
  const evidence = {
    id: "evidence-ab",
    source: resourceRef("spatial:analysis", "spatial-observation", "obs-1"),
    relation: "observed_at" as const,
  };
  const output = analyzeTopology(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("A", [], "present"), cell("B", [], "present")],
        [
          {
            id: "ab",
            kind: "transition-link",
            partitionId: "A",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "B",
            conditions: ["requires-key"],
            evidence: [evidence],
          },
        ],
      ),
      topologyFrame(),
    ),
  );
  assert.equal(output.geometry, undefined);
  assert.equal(output.topology?.nodes.length, 2);
  assert.equal(output.topology?.edges[0]?.direction, "forward");
  assert.deepEqual(output.topology?.edges[0]?.conditions, ["requires-key"]);
  assert.equal(output.topology?.edges[0]?.evidence?.[0]?.id, "evidence-ab");
  assert.equal(output.assessment, "supported");
});

test("pure topology marks unknown nodes as undetermined rather than absent", () => {
  const scope = makeScope({
    providerId: "spatial:analysis",
    spaceId: "graph-1",
    representation: "topology",
    frameRef: resourceRef("spatial:analysis", "spatial-frame", "graph", "f1"),
  });
  const output = analyzeTopology(
    analysisInput(
      scope,
      snapshotFor(scope, [
        cell("A", [], "present"),
        cell("Z", [], "unknown"),
      ]),
      topologyFrame(),
    ),
  );
  assert.equal(output.topology?.nodes.length, 1);
  assert.equal(output.unknowns.length, 1);
  assert.equal(output.assessment, "undetermined");
});

test("unknown states keep their reasons and duplicate seams collapse", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(scope, [
        cell("p0", [0, 0], "empty"),
        cell("p0", [0, 1], "empty"),
        cell("p1", [1, 0], "unknown"),
        cell("p1", [1, 1], "unknown"),
        cell("p2", [2, 0], "not-resident"),
        cell("p2", [2, 1], "unreadable"),
        cell("p2", [3, 0], "unscanned"),
      ]),
      metricFrame2D(),
    ),
  );
  assert.equal(output.topology?.unknownSeams.length, 1);
  const reasons = output.unknowns.map((unknown) => unknown.reason);
  assert.ok(reasons.includes("unobserved"));
  assert.ok(reasons.includes("not-resident"));
  assert.ok(reasons.includes("read-failed"));
  assert.ok(reasons.includes("budget-truncated"));
  const unobserved = output.unknowns.find(
    (unknown) => unknown.reason === "unobserved",
  );
  assert.equal(unobserved?.elementCount, 2);
});

test("boundary budget truncation and wrong-dimension elements are bounded", () => {
  const scope = gridScope();
  const snapshot = {
    ...snapshotFor(scope, [
      cell("p0", [0, 0], "empty"),
      cell("p0", [1, 0], "occupied"),
      cell("p0", [0, 1], "occupied"),
      cell("p0", [0, 0, 0], "empty"),
    ]),
    truncated: true,
  };
  const output = analyzeGrid2D(
    analysisInput(scope, snapshot, metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxElements: 1,
    }),
  );
  assert.equal(output.completion, "partial");
  assert.ok(output.partialReasons?.includes("read"));
  assert.ok(output.partialReasons?.includes("budget"));
  assert.equal(output.geometry?.freeRegions[0]?.elementCount, 1);
});

test("a non-metric frame yields no bounds or measurements but keeps topology facts", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(scope, [cell("p0", [0, 0], "empty")], [
        {
          id: "opening-1",
          kind: "opening",
          partitionId: "p0",
          direction: "max-x",
          connectionDirection: "backward",
          spans: [{ axis: 0, offset: 0, from: 0, to: 0 }],
          targetSpaceId: "space-2",
          conditions: ["backward"],
        },
        {
          id: "opening-2",
          kind: "opening",
          partitionId: "p0",
          direction: "max-x",
          spans: [],
          targetSpaceId: "space-3",
        },
      ]),
      topologyFrame(),
    ),
  );
  assert.equal(output.geometry?.freeRegions[0]?.bounds, undefined);
  assert.deepEqual(output.geometry?.measurements, []);
  assert.equal(output.topology?.edges[0]?.relation, "geometrically_connected");
  assert.equal(output.topology?.edges[0]?.direction, "backward");
  assert.equal(output.topology?.edges[1]?.direction, "unknown");
  assert.deepEqual(output.topology?.edges[0]?.location?.[0], {
    axis: 0,
    offset: 0,
    from: 0,
    to: 0,
  });
});

test("analyzer selection is representation and query based without a grid fallback", () => {
  const scope = gridScope();
  const target2d: SpatialReadTarget = {
    kind: "metric-window",
    bounds: {
      kind: "bounds-2d",
      frameRef: scope.frameRef,
      min: [0, 0],
      max: [1, 1],
    },
  };
  const target3d: SpatialReadTarget = {
    kind: "metric-window",
    bounds: {
      kind: "bounds-3d",
      frameRef: scope.frameRef,
      min: [0, 0, 0],
      max: [1, 1, 1],
    },
  };
  const topologyTarget: SpatialReadTarget = {
    kind: "topology-neighborhood",
    seeds: ["A"],
    maxHops: 1,
  };
  const objectTarget: SpatialReadTarget = {
    kind: "object",
    objects: [scope.frameRef],
    geometryDetail: "coarse",
  };
  for (const representation of [
    "grid-2d",
    "layered",
    "heightfield",
  ] as const) {
    assert.ok(selectSpatialAnalysis(representation, target2d));
  }
  assert.ok(selectSpatialAnalysis("voxel-3d", target3d));
  assert.ok(selectSpatialAnalysis("layered", target3d));
  assert.ok(selectSpatialAnalysis("layered", topologyTarget));
  assert.ok(selectSpatialAnalysis("topology", topologyTarget));
  assert.ok(selectSpatialAnalysis("native-geometry", objectTarget));
  assert.equal(selectSpatialAnalysis("grid-2d", target3d), undefined);
  assert.equal(selectSpatialAnalysis("voxel-3d", target2d), undefined);
  assert.equal(selectSpatialAnalysis("voxel-3d", topologyTarget), undefined);
  assert.equal(selectSpatialAnalysis("topology", target2d), undefined);
  assert.equal(selectSpatialAnalysis("topology", objectTarget), undefined);
  assert.equal(
    selectSpatialAnalysis("native-geometry", target2d),
    undefined,
  );
  assert.equal(
    selectSpatialAnalysis("heightfield", topologyTarget),
    undefined,
  );
  assert.equal(selectSpatialAnalysis("heightfield", target3d), undefined);
});

test("topology creates external nodes, filters unknown sources and caps edges", () => {
  const scope = makeScope({
    providerId: "spatial:analysis",
    spaceId: "graph-1",
    representation: "topology",
    frameRef: resourceRef("spatial:analysis", "spatial-frame", "graph", "f1"),
  });
  const snapshot = snapshotFor(
    scope,
    [cell("A", [], "present")],
    [
      {
        id: "to-unknown",
        kind: "opening",
        partitionId: "X",
        direction: "forward",
        spans: [],
        targetPartitionId: "B",
      },
      {
        id: "ab",
        kind: "opening",
        partitionId: "A",
        direction: "max-x",
        spans: [],
        targetPartitionId: "C",
        conditions: ["backward"],
      },
      {
        id: "as",
        kind: "transition-link",
        partitionId: "A",
        direction: "forward",
        connectionDirection: "forward",
        spans: [],
        targetSpaceId: "space-2",
      },
    ],
  );
  const output = analyzeTopology(
    analysisInput(scope, snapshot, topologyFrame()),
  );
  assert.equal(output.topology?.edges.length, 2);
  assert.equal(output.topology?.edges[0]?.relation, "geometrically_connected");
  assert.equal(output.topology?.edges[0]?.direction, "unknown");
  assert.equal(output.topology?.edges[1]?.direction, "forward");
  assert.ok(
    output.topology?.nodes.some((node) => node.id === "space:space-2"),
  );
  assert.ok(output.topology?.nodes.some((node) => node.id === "C"));

  const capped = analyzeTopology(
    analysisInput(scope, snapshot, topologyFrame(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphEdges: 1,
    }),
  );
  assert.equal(capped.topology?.edges.length, 1);
  assert.equal(capped.relationCandidates, 3);

  const fallback = analyzeTopology(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("A", [], "present"), cell("Z", [], "unknown"), cell("Z", [], "unknown")],
        [
          {
            id: "nowhere",
            kind: "opening",
            partitionId: "A",
            direction: "forward",
            spans: [],
          },
          {
            id: "ad",
            kind: "opening",
            partitionId: "A",
            direction: "max-x",
            spans: [],
            targetPartitionId: "D",
          },
        ],
      ),
      topologyFrame(),
    ),
  );
  assert.equal(fallback.topology?.edges.length, 1);
  assert.equal(fallback.topology?.edges[0]?.direction, "unknown");
  assert.equal(fallback.unknowns[0]?.elementCount, 2);

  const partial = analyzeTopology(
    analysisInput(
      scope,
      {
        ...snapshotFor(scope, [cell("A", [], "present")]),
        truncated: true,
      },
      topologyFrame(),
    ),
  );
  assert.equal(partial.completion, "partial");
});

test("projection builder caps information needs and marks unknown freshness", () => {
  const scope = gridScope();
  const snapshot = {
    ...snapshotFor(scope, []),
    observedAt: undefined,
    recordedAt: undefined,
  };
  const analysis: SpatialAnalysisOutput = {
    completion: "partial",
    partialReasons: ["read"],
    topology: {
      nodes: [],
      edges: [],
      unknownSeams: Array.from({ length: 9 }, (_entry, index) => ({
        id: `seam-${index}`,
        partitionId: "p0",
        neighborPartitionId: "p1",
        direction: "max-x" as const,
        reason: "unobserved" as const,
      })),
    },
    unknowns: [
      {
        id: "window",
        partitionIds: ["p0"],
        elementCount: 0,
        reason: "window-outside",
        boundary: "window",
      },
    ],
    dependencies: [],
    assessment: "undetermined",
    evidence: [],
    graphNodes: 0,
    graphEdges: 0,
    relationCandidates: 0,
  };
  const projection = buildProjection({
    providerId: "spatial:analysis",
    scope,
    snapshot,
    frame: metricFrame2D(),
    analysis,
    views: ["geometry", "topology", "organization"],
    algorithmVersion: "v1",
    requestKey: "request-1",
    clock: () => 5,
  });
  assert.equal(projection.informationNeeds?.length, 8);
  assert.equal(projection.freshness.status, "unknown");
  assert.ok(projection.partialReasons?.includes("capability"));
  assert.deepEqual(projection.views, ["topology"]);
});

test("projection builder includes organization and distinguishes supported-empty views", () => {
  const scope = { ...gridScope(), sourceId: "source-1" };
  const snapshot = snapshotFor(scope, []);
  const analysis: SpatialAnalysisOutput = {
    completion: "complete",
    geometry: {
      representation: "grid-2d",
      freeRegions: [],
      boundaries: [],
      unknowns: [],
    },
    topology: { nodes: [], edges: [], unknownSeams: [] },
    organization: { groups: [], relations: [] },
    unknowns: [],
    dependencies: [],
    assessment: "supported",
    evidence: [],
    supportedViews: ["geometry", "topology", "organization"],
    graphNodes: 0,
    graphEdges: 0,
    relationCandidates: 0,
  };
  const projection = buildProjection({
    providerId: "spatial:analysis",
    scope,
    snapshot,
    frame: metricFrame2D(),
    analysis,
    views: ["geometry", "topology", "organization"],
    algorithmVersion: "v1",
    requestKey: "request-organization",
    clock: () => 5,
  });
  assert.deepEqual(projection.views, [
    "geometry",
    "topology",
    "organization",
  ]);
  assert.ok(projection.organization !== undefined);
  assert.equal(projection.provenance.sourceId, "source-1");

  const unsupported = buildProjection({
    providerId: "spatial:analysis",
    scope,
    snapshot,
    frame: metricFrame2D(),
    analysis: {
      ...analysis,
      geometry: undefined,
      supportedViews: ["topology"],
    },
    views: ["geometry"],
    algorithmVersion: "v1",
    requestKey: "request-unsupported",
    clock: () => 5,
  });
  assert.deepEqual(unsupported.views, []);
  assert.ok(unsupported.partialReasons?.includes("capability"));
});

test("region and edge budgets return partial instead of scanning beyond the budget", () => {
  const scope = gridScope();
  const elements: SpatialElementFact[] = [
    cell("p0", [0, 0], "empty"),
    cell("p0", [2, 0], "empty"),
    cell("p0", [4, 0], "empty"),
  ];
  const output = analyzeGrid2D(
    analysisInput(scope, snapshotFor(scope, elements), metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphNodes: 2,
      maxGraphEdges: 1,
    }),
  );
  assert.equal(output.completion, "partial");
  assert.ok(output.partialReasons?.includes("budget"));
  assert.equal(output.geometry?.freeRegions.length, 2);
  assert.equal(output.assessment, "undetermined");
});

test("one cognitive region can span multiple backend partitions", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(scope, [
        cell("p0", [0, 0], "empty"),
        cell("p1", [1, 0], "empty"),
      ]),
      metricFrame2D(),
    ),
  );
  assert.equal(output.geometry?.freeRegions.length, 1);
  assert.deepEqual(output.geometry?.freeRegions[0]?.partitionIds, [
    "p0",
    "p1",
  ]);
});

test("an ambiguous partition interface becomes an unknown seam", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          cell("p0", [0, 0], "empty"),
          cell("p0", [2, 0], "empty"),
        ],
        [
          {
            id: "ambiguous",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.geometry?.freeRegions.length, 2);
  assert.equal(output.topology?.edges.length, 0);
  assert.ok(
    output.topology?.unknownSeams.some(
      (seam) =>
        seam.partitionId === "p0" &&
        seam.neighborPartitionId === "space-2",
    ),
  );
});

test("interface spans disambiguate a partition with multiple regions", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          cell("p0", [0, 0], "empty"),
          cell("p0", [2, 0], "empty"),
        ],
        [
          {
            id: "to-left",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [
              { axis: 0, offset: 0, from: 0, to: 0, fixed: [0] },
            ],
            targetSpaceId: "space-2",
          },
          {
            id: "to-both",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [
              { axis: 0, offset: 0, from: 0, to: 0, fixed: [0] },
              { axis: 0, offset: 0, from: 2, to: 2, fixed: [0] },
            ],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.topology?.edges.length, 1);
  assert.equal(output.topology?.edges[0]?.from, "region:0");
  assert.ok(
    output.topology?.unknownSeams.some((seam) =>
      seam.id.includes("to-both"),
    ),
  );
});

test("2D offset-only interface spans use the fixed coordinate", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          cell("p0", [0, 5], "empty"),
          cell("p0", [1, 0], "empty"),
        ],
        [
          {
            id: "offset-match",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [{ axis: 1, offset: 1, from: 0, to: 0 }],
            targetSpaceId: "space-2",
          },
          {
            id: "offset-miss",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [{ axis: 1, offset: 2, from: 0, to: 0 }],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.topology?.edges.length, 1);
  assert.equal(output.topology?.edges[0]?.from, "region:1");
  assert.ok(
    output.topology?.unknownSeams.some((seam) =>
      seam.id.includes("offset-miss"),
    ),
  );
});

test("heightfield interface spans disambiguate surfaces inside one partition", () => {
  const scope = gridScope("heightfield");
  const output = analyzeHeightfield(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          { ...cell("hf:0:0", [0, 0], "empty"), height: 1 },
          { ...cell("hf:0:0", [2, 0], "empty"), height: 2 },
        ],
        [
          {
            id: "surface-left",
            kind: "opening",
            partitionId: "hf:0:0",
            direction: "max-x",
            spans: [
              { axis: 0, offset: 0, from: 0, to: 0, fixed: [0] },
            ],
            targetSpaceId: "space-2",
          },
          {
            id: "surface-both",
            kind: "opening",
            partitionId: "hf:0:0",
            direction: "max-x",
            spans: [
              { axis: 0, offset: 0, from: 0, to: 0, fixed: [0] },
              { axis: 0, offset: 0, from: 2, to: 2, fixed: [0] },
            ],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.geometry?.surfaces?.length, 2);
  assert.equal(output.topology?.edges.length, 1);
  assert.ok(
    output.topology?.unknownSeams.some((seam) =>
      seam.id.includes("surface-both"),
    ),
  );
});

test("unresolved target partitions fall back to an explicit target space", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("p0", [0, 0], "empty")],
        [
          {
            id: "cross-space",
            kind: "transition-link",
            partitionId: "p0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "p-missing",
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.topology?.edges.length, 1);
  assert.equal(output.topology?.edges[0]?.to, "space:space-2");
  assert.ok(
    output.topology?.nodes.some((node) => node.id === "space:space-2"),
  );
});

test("unknown cells inside one partition are unknown seams, not walls", () => {
  const scope = gridScope();
  const elements: SpatialElementFact[] = [];
  for (let y = 0; y < 5; y += 1) {
    for (let x = 0; x < 5; x += 1) {
      const border = x === 0 || y === 0 || x === 4 || y === 4;
      if (x === 2 && !border) {
        elements.push(cell("p0", [x, y], "unknown"));
      } else {
        elements.push(cell("p0", [x, y], border ? "occupied" : "empty"));
      }
    }
  }
  const output = analyzeGrid2D(
    analysisInput(scope, snapshotFor(scope, elements), metricFrame2D()),
  );
  assert.equal(output.geometry?.freeRegions.length, 2);
  assert.ok((output.topology?.unknownSeams.length ?? 0) > 0);
  assert.equal(output.assessment, "undetermined");
  assert.ok(
    output.unknowns.some(
      (unknown) => unknown.reason === "unobserved",
    ),
  );
});

test("connection direction is never inferred from native direction text", () => {
  const scope = makeScope({
    providerId: "spatial:analysis",
    spaceId: "graph-1",
    representation: "topology",
    frameRef: resourceRef("spatial:analysis", "spatial-frame", "graph", "f1"),
  });
  const output = analyzeTopology(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("A", [], "present"), cell("B", [], "present")],
        [
          {
            id: "ab",
            kind: "transition-link",
            partitionId: "A",
            direction: "forward",
            spans: [],
            targetPartitionId: "B",
          },
        ],
      ),
      topologyFrame(),
    ),
  );
  assert.equal(output.topology?.edges[0]?.direction, "unknown");
});

test("edge and relation budgets are reported as budget partials", () => {
  const scope = gridScope();
  const snapshot = snapshotFor(
    scope,
    [cell("p0", [0, 0], "empty"), cell("p1", [1, 0], "empty")],
    [
      {
        id: "opening-1",
        kind: "opening",
        partitionId: "p0",
        direction: "max-x",
        connectionDirection: "forward",
        spans: [],
        targetPartitionId: "p1",
      },
      {
        id: "opening-2",
        kind: "opening",
        partitionId: "p0",
        direction: "max-x",
        connectionDirection: "forward",
        spans: [],
        targetSpaceId: "space-2",
      },
    ],
  );
  const edgeCapped = analyzeGrid2D(
    analysisInput(scope, snapshot, metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphEdges: 0,
    }),
  );
  assert.equal(edgeCapped.completion, "partial");
  assert.ok(edgeCapped.partialReasons?.includes("budget"));
  assert.equal(edgeCapped.topology?.edges.length, 0);

  const relationCapped = analyzeGrid2D(
    analysisInput(scope, snapshot, metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxRelationCandidates: 0,
    }),
  );
  assert.equal(relationCapped.completion, "partial");
  assert.ok(relationCapped.partialReasons?.includes("budget"));
  assert.equal(relationCapped.relationCandidates, 0);
});

test("a closed layered region can complete without a window gap", () => {
  const scope = gridScope("layered");
  const elements: SpatialElementFact[] = [];
  for (let y = 0; y < 3; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      const border = x === 0 || y === 0 || x === 2 || y === 2;
      elements.push(cell("p0", [x, y], border ? "occupied" : "empty"));
    }
  }
  const output = analyzeLayered(
    analysisInput(
      scope,
      snapshotFor(scope, elements, [
        {
          id: "stairs-closed",
          kind: "transition-link",
          partitionId: "p0",
          direction: "forward",
          connectionDirection: "forward",
          spans: [],
          targetSpaceId: "floor-2",
        },
      ]),
      metricFrame2D(),
    ),
  );
  assert.equal(output.completion, "complete");
  assert.equal(output.partialReasons, undefined);
  assert.equal(output.assessment, "supported");
  assert.equal(output.topology?.edges.length, 1);
});

test("layered analysis supports explicit transitions between 3D layers", () => {
  const scope = gridScope("layered");
  const output = analyzeLayered(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("p0", [0, 0, 0], "empty")],
        [
          {
            id: "stairs-3d",
            kind: "transition-link",
            partitionId: "p0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetSpaceId: "floor-2",
          },
        ],
      ),
      metricFrame3D(),
    ),
  );
  assert.equal(output.geometry?.freeRegions.length, 1);
  assert.equal(output.topology?.edges.length, 1);
  assert.equal(output.topology?.edges[0]?.to, "space:floor-2");
  assert.ok(
    output.dependencies.some(
      (dependency) =>
        dependency.kind === "algorithm" &&
        dependency.id === "spatial-layered-analysis",
    ),
  );
});

test("layered analysis rejects an implicit cross-space opening as an unknown seam", () => {
  const scope = gridScope("layered");
  const output = analyzeLayered(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("p0", [0, 0], "empty")],
        [
          {
            id: "implicit-floor-link",
            kind: "opening",
            partitionId: "p0",
            direction: "forward",
            spans: [],
            targetSpaceId: "floor-2",
          },
          {
            id: "same-floor-opening",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "p1",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.topology?.edges.length, 0);
  assert.ok(
    output.unknowns.some(
      (unknown) =>
        unknown.reason === "unsupported" &&
        unknown.id.includes("implicit-floor-link"),
    ),
  );
  assert.ok(output.partialReasons?.includes("capability"));
  assert.equal(output.completion, "partial");
  assert.equal(output.assessment, "undetermined");
  assert.equal(output.graphEdges, 0);
  assert.ok(
    output.dependencies.some(
      (dependency) =>
        dependency.kind === "algorithm" &&
        dependency.id === "spatial-layered-analysis",
    ),
  );
  assert.ok(
    !output.dependencies.some(
      (dependency) =>
        dependency.kind === "algorithm" &&
        dependency.id === "spatial-grid-2d-analysis",
    ),
  );
});

test("heightfield analysis reports surfaces, gaps and explicit interfaces only", () => {
  const scope = gridScope("heightfield");
  const frameRef = scope.frameRef;
  const snapshot = snapshotFor(
    scope,
    [
      { ...cell("p0", [0, 0], "empty"), height: 1 },
      { ...cell("p0", [1, 0], "empty"), height: 2 },
      { ...cell("p1", [3, 0], "empty"), height: 1 },
      { ...cell("p1", [3, 1], "empty"), height: 1 },
      cell("p2", [5, 0], "not-resident"),
      cell("p2", [5, 1], "unreadable"),
      cell("p2", [0, 1], "unscanned"),
    ],
    [
      {
        id: "surface-opening",
        kind: "opening",
        partitionId: "p0",
        direction: "max-x",
        connectionDirection: "forward",
        spans: [],
        targetPartitionId: "p1",
        conditions: ["narrow"],
      },
      {
        id: "surface-to-space",
        kind: "transition-link",
        partitionId: "p1",
        direction: "forward",
        connectionDirection: "forward",
        spans: [],
        targetSpaceId: "space-2",
      },
      {
        id: "surface-no-target",
        kind: "opening",
        partitionId: "p0",
        direction: "max-x",
        spans: [],
      },
      {
        id: "surface-self",
        kind: "opening",
        partitionId: "p0",
        direction: "max-x",
        spans: [],
        targetPartitionId: "p0",
      },
    ],
  );
  const output = analyzeHeightfield(
    analysisInput(scope, snapshot, metricFrame2D("meter")),
  );
  assert.equal(output.geometry?.surfaces?.length, 2);
  assert.equal(output.geometry?.freeRegions.length, 0);
  assert.equal(output.geometry?.boundaries.length, 0);
  assert.equal(output.topology?.edges.length, 2);
  assert.equal(output.topology?.edges[0]?.direction, "forward");
  assert.deepEqual(output.topology?.edges[0]?.conditions, ["narrow"]);
  assert.ok(
    output.topology?.nodes.some((node) => node.id === "space:space-2"),
  );
  const reasons = output.unknowns.map((unknown) => unknown.reason);
  assert.ok(reasons.includes("not-resident"));
  assert.ok(reasons.includes("read-failed"));
  assert.ok(reasons.includes("budget-truncated"));
  assert.ok(
    output.geometry?.measurements?.some(
      (measurement) => measurement.kind === "height",
    ),
  );
  assert.equal(output.assessment, "undetermined");
  assert.equal(
    output.geometry?.surfaces?.[0]?.bounds?.frameRef.resourceId,
    frameRef.resourceId,
  );

  const dense = analyzeHeightfield(
    analysisInput(
      scope,
      snapshotFor(scope, [
        { ...cell("p0", [0, 0], "empty"), height: 1 },
        { ...cell("p0", [1, 0], "empty"), height: 2 },
      ]),
      { ...metricFrame2D("meter"), resolution: [2, 1] },
    ),
  );
  assert.equal(dense.geometry?.surfaces?.[0]?.maxSlope, 0.5);

  const topologyHeight = analyzeHeightfield(
    analysisInput(
      scope,
      snapshotFor(scope, [{ ...cell("p0", [0, 0], "empty"), height: 2 }]),
      topologyFrame(),
    ),
  );
  assert.equal(topologyHeight.geometry?.surfaces?.[0]?.bounds, undefined);
  assert.ok(
    topologyHeight.geometry?.measurements?.every(
      (measurement) => measurement.kind === "height",
    ),
  );

  const capped = analyzeHeightfield(
    analysisInput(scope, snapshot, metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphNodes: 1,
    }),
  );
  assert.equal(capped.completion, "partial");
  assert.ok(capped.partialReasons?.includes("budget"));

  const edgeCapped = analyzeHeightfield(
    analysisInput(scope, snapshot, metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphEdges: 1,
    }),
  );
  assert.equal(edgeCapped.topology?.edges.length, 1);
  assert.ok(edgeCapped.relationCandidates > 1);

  const noResolution = analyzeHeightfield(
    analysisInput(
      scope,
      snapshotFor(scope, [
        { ...cell("p0", [0, 0], "empty"), height: 1 },
        { ...cell("p0", [1, 0], "empty"), height: 3 },
        { partitionId: "p9", coordinates: [0, 0, 0], state: "empty", height: 9 },
      ]),
      { ...metricFrame2D("meter"), resolution: undefined },
    ),
  );
  assert.equal(noResolution.geometry?.surfaces?.[0]?.maxSlope, 2);

  const truncated = analyzeHeightfield(
    analysisInput(
      scope,
      { ...snapshot, truncated: true },
      metricFrame2D(),
    ),
  );
  assert.equal(truncated.completion, "partial");
  assert.ok(truncated.partialReasons?.includes("read"));

  const incomplete = analyzeHeightfield(
    analysisInput(
      scope,
      {
        ...snapshot,
        coverage: { ...snapshot.coverage, complete: false },
      },
      metricFrame2D(),
    ),
  );
  assert.equal(incomplete.completion, "partial");
  assert.ok(incomplete.partialReasons?.includes("read"));
});

test("native geometry analysis keeps objects by reference and never invents cells", () => {
  const scope = gridScope("native-geometry");
  const evidence = {
    id: "edge-evidence",
    source: resourceRef("spatial:analysis", "spatial-observation", "obs-1"),
    relation: "observed_at" as const,
  };
  const snapshot = snapshotFor(
    scope,
    [
      {
        partitionId: "obj-a",
        coordinates: [],
        state: "present",
        nativeRef: resourceRef("spatial:analysis", "spatial-object", "obj-a"),
        nativeKind: "platform",
        bounds: {
          kind: "bounds-2d",
          frameRef: scope.frameRef,
          min: [0, 0],
          max: [2, 1],
        },
      },
      {
        partitionId: "obj-b",
        coordinates: [],
        state: "present",
        bounds: {
          kind: "bounds-2d",
          frameRef: scope.frameRef,
          min: [2, 1],
          max: [3, 1],
        },
      },
      { partitionId: "obj-c", coordinates: [], state: "not-resident" },
      { partitionId: "obj-c", coordinates: [], state: "unreadable" },
    ],
    [
      {
        id: "a-b",
        kind: "transition-link",
        partitionId: "obj-a",
        direction: "forward",
        connectionDirection: "forward",
        spans: [],
        targetPartitionId: "obj-b",
        conditions: ["requires-key"],
        evidence: [evidence],
      },
      {
        id: "a-missing",
        kind: "opening",
        partitionId: "obj-a",
        direction: "max-x",
        spans: [],
        targetPartitionId: "obj-missing",
      },
      {
        id: "b-space",
        kind: "transition-link",
        partitionId: "obj-b",
        direction: "forward",
        spans: [],
        targetSpaceId: "space-2",
      },
      {
        id: "a-nowhere",
        kind: "opening",
        partitionId: "obj-a",
        direction: "max-x",
        spans: [],
      },
      {
        id: "unknown-source",
        kind: "opening",
        partitionId: "obj-c",
        direction: "max-x",
        spans: [],
        targetPartitionId: "obj-a",
      },
    ],
  );
  const output = analyzeNativeGeometry(
    analysisInput(scope, snapshot, metricFrame2D("meter")),
  );
  assert.equal(output.geometry?.objects?.length, 2);
  assert.equal(output.geometry?.freeRegions.length, 0);
  assert.equal(output.geometry?.surfaces, undefined);
  assert.equal(output.topology?.edges.length, 2);
  assert.equal(output.topology?.edges[0]?.direction, "forward");
  assert.deepEqual(output.topology?.edges[0]?.conditions, ["requires-key"]);
  assert.equal(output.topology?.edges[0]?.evidence?.[0]?.id, "edge-evidence");
  assert.ok(
    output.topology?.nodes.some((node) => node.id === "space:space-2"),
  );
  assert.ok(
    output.topology?.unknownSeams.some(
      (seam) => seam.neighborPartitionId === "obj-missing",
    ),
  );
  assert.ok(
    output.unknowns.some((unknown) => unknown.reason === "read-failed"),
  );
  assert.ok(
    output.geometry?.measurements?.some(
      (measurement) => measurement.kind === "extent" && measurement.value === 2,
    ),
  );
  assert.equal(output.assessment, "undetermined");

  const capped = analyzeNativeGeometry(
    analysisInput(scope, snapshot, metricFrame2D("meter"), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphEdges: 1,
    }),
  );
  assert.equal(capped.topology?.edges.length, 1);
  assert.ok(capped.relationCandidates >= 2);

  const topologyFrameOutput = analyzeNativeGeometry(
    analysisInput(scope, snapshot, topologyFrame()),
  );
  assert.deepEqual(topologyFrameOutput.geometry?.measurements, []);

  const empty = analyzeNativeGeometry(
    analysisInput(scope, snapshotFor(scope, []), metricFrame2D()),
  );
  assert.equal(empty.geometry, undefined);
  assert.equal(empty.completion, "complete");
  assert.equal(empty.assessment, "supported");

  const noBounds = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(scope, [
        { partitionId: "obj-d", coordinates: [], state: "present" },
      ]),
      metricFrame2D(),
    ),
  );
  assert.equal(noBounds.geometry?.objects?.[0]?.bounds, undefined);
  assert.deepEqual(noBounds.geometry?.measurements, []);

  const unknownObject = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(scope, [
        cell("obj-e", [], "unknown"),
        cell("obj-f", [], "present"),
      ]),
      metricFrame2D(),
    ),
  );
  assert.ok(
    unknownObject.unknowns.some(
      (unknown) => unknown.reason === "unobserved",
    ),
  );

  const budgetCapped = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(scope, [
        cell("obj-g", [], "present"),
        cell("obj-h", [], "present"),
      ]),
      metricFrame2D(),
      { ...SPATIAL_DEFAULT_LIMITS, maxGraphNodes: 1 },
    ),
  );
  assert.equal(budgetCapped.geometry?.objects?.length, 1);
  assert.equal(budgetCapped.completion, "partial");
  assert.ok(budgetCapped.partialReasons?.includes("budget"));

  const threeDimensional = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(scope, [
        {
          partitionId: "obj-3d",
          coordinates: [],
          state: "present",
          bounds: {
            kind: "bounds-3d",
            frameRef: scope.frameRef,
            min: [0, 0, 0],
            max: [2, 3, 4],
          },
        },
      ]),
      metricFrame3D(),
    ),
  );
  assert.equal(
    threeDimensional.geometry?.measurements?.filter(
      (measurement) => measurement.kind === "extent",
    ).length,
    3,
  );
});

test("grid measurements honor scalar and per-axis frame resolution", () => {
  const scope = gridScope();
  const output = analyzeGrid2D(
    analysisInput(
      scope,
      snapshotFor(scope, [
        cell("p0", [0, 0], "empty"),
        cell("p0", [0, 1], "empty"),
      ]),
      { ...metricFrame2D(), resolution: [2] },
    ),
  );
  const measurements = output.geometry?.measurements ?? [];
  assert.equal(
    measurements.find((entry) => entry.id.endsWith("extent:0"))?.value,
    2,
  );
  assert.equal(
    measurements.find((entry) => entry.id.endsWith("extent:1"))?.value,
    2,
  );
});

test("topology node and external-node budgets are explicit", () => {
  const scope = makeScope({
    providerId: "spatial:analysis",
    spaceId: "graph-1",
    representation: "topology",
    frameRef: resourceRef("spatial:analysis", "spatial-frame", "graph", "f1"),
  });
  const snapshot = snapshotFor(
    scope,
    [cell("A", [], "present"), cell("B", [], "present")],
    [
      {
        id: "a-c",
        kind: "opening",
        partitionId: "A",
        direction: "max-x",
        spans: [],
        targetPartitionId: "C",
      },
      {
        id: "a-space",
        kind: "transition-link",
        partitionId: "A",
        direction: "forward",
        connectionDirection: "forward",
        spans: [],
        targetSpaceId: "space-2",
      },
    ],
  );
  const output = analyzeTopology(
    analysisInput(scope, snapshot, topologyFrame(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphNodes: 1,
    }),
  );
  assert.equal(output.completion, "partial");
  assert.ok(output.partialReasons?.includes("budget"));
  assert.equal(output.topology?.nodes.length, 1);
  assert.equal(output.topology?.edges.length, 0);

  const relationCapped = analyzeTopology(
    analysisInput(scope, snapshot, topologyFrame(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxRelationCandidates: 0,
    }),
  );
  assert.equal(relationCapped.completion, "partial");
  assert.ok(relationCapped.partialReasons?.includes("budget"));
  assert.equal(relationCapped.relationCandidates, 0);

  const withExternalNode = analyzeTopology(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("A", [], "present")],
        [
          {
            id: "a-space",
            kind: "transition-link",
            partitionId: "A",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetSpaceId: "space-2",
          },
        ],
      ),
      topologyFrame(),
      { ...SPATIAL_DEFAULT_LIMITS, maxGraphNodes: 2 },
    ),
  );
  assert.equal(withExternalNode.topology?.nodes.length, 2);
  assert.equal(withExternalNode.topology?.edges.length, 1);
});

test("coverage gap reasons preserve the observed state class", () => {
  assert.equal(coverageGapReason("not-resident"), "not-resident");
  assert.equal(coverageGapReason("unreadable"), "read-failed");
  assert.equal(coverageGapReason("unscanned"), "budget-truncated");
  assert.equal(coverageGapReason("unknown"), "unobserved");
  assert.equal(coverageGapReason("occupied"), "unobserved");
  assert.equal(coverageGapReason("empty"), "unobserved");
  assert.equal(coverageGapReason("present"), "unobserved");
  assert.equal(coverageGapReason("partial"), "unobserved");
});

test("heightfield unresolved target partitions fall back to an explicit target space", () => {
  const scope = gridScope("heightfield");
  const output = analyzeHeightfield(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [{ ...cell("hf:0:0", [0, 0], "empty"), height: 1 }],
        [
          {
            id: "cross-space",
            kind: "transition-link",
            partitionId: "hf:0:0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "hf:missing",
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.topology?.edges.length, 1);
  assert.equal(output.topology?.edges[0]?.to, "space:space-2");
});

test("heightfield 2D offset-only spans use the fixed coordinate", () => {
  const scope = gridScope("heightfield");
  const output = analyzeHeightfield(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          { ...cell("hf:0:0", [0, 5], "empty"), height: 1 },
          { ...cell("hf:0:0", [1, 0], "empty"), height: 2 },
        ],
        [
          {
            id: "offset-surface",
            kind: "opening",
            partitionId: "hf:0:0",
            direction: "max-x",
            spans: [{ axis: 1, offset: 1, from: 0, to: 0 }],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(output.topology?.edges.length, 1);
  assert.equal(output.topology?.edges[0]?.from, "surface:1");
});

test("native geometry separates observed absence from read failure", () => {
  const scope = gridScope("native-geometry");
  const output = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(scope, [
        cell("obj-present", [], "present"),
        cell("obj-occupied", [], "occupied"),
        {
          ...cell("obj-absent", [], "empty"),
          bounds: {
            kind: "bounds-2d" as const,
            frameRef: scope.frameRef,
            min: [0, 0] as const,
            max: [1, 1] as const,
          },
        },
        cell("obj-nr", [], "not-resident"),
        cell("obj-unreadable", [], "unreadable"),
        cell("obj-unscanned", [], "unscanned"),
        cell("obj-unknown", [], "unknown"),
      ]),
      metricFrame2D(),
    ),
  );
  assert.equal(output.geometry?.objects?.length, 3);
  assert.equal(
    output.geometry?.objects?.find((object) => object.id === "obj-occupied")
      ?.state,
    "present",
  );
  assert.equal(
    output.geometry?.objects?.find((object) => object.id === "obj-absent")
      ?.state,
    "absent",
  );
  assert.ok(
    !output.topology?.nodes.some((node) => node.id === "obj-absent"),
  );
  assert.ok(
    !output.geometry?.measurements?.some((measurement) =>
      measurement.id.startsWith("obj-absent:"),
    ),
  );
  const reasons = output.unknowns.map((unknown) => unknown.reason);
  assert.ok(reasons.includes("not-resident"));
  assert.ok(reasons.includes("read-failed"));
  assert.ok(reasons.includes("budget-truncated"));
  assert.ok(reasons.includes("unobserved"));
  assert.equal(output.assessment, "undetermined");
});

test("native geometry unknown groups coalesce and external nodes respect the budget", () => {
  const scope = gridScope("native-geometry");
  const snapshot = snapshotFor(
    scope,
    [
      cell("obj-a", [], "present"),
      cell("obj-c", [], "not-resident"),
      cell("obj-c", [], "not-resident"),
    ],
    [
      {
        id: "a-space",
        kind: "transition-link",
        partitionId: "obj-a",
        direction: "forward",
        connectionDirection: "forward",
        spans: [],
        targetSpaceId: "space-2",
      },
      {
        id: "a-nowhere",
        kind: "opening",
        partitionId: "obj-a",
        direction: "max-x",
        spans: [],
      },
    ],
  );
  const output = analyzeNativeGeometry(
    analysisInput(scope, snapshot, metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphNodes: 1,
    }),
  );
  assert.equal(output.completion, "partial");
  assert.ok(output.partialReasons?.includes("budget"));
  assert.equal(output.unknowns[0]?.elementCount, 2);
  assert.equal(output.topology?.edges.length, 0);

  const relationCapped = analyzeNativeGeometry(
    analysisInput(scope, snapshot, metricFrame2D(), {
      ...SPATIAL_DEFAULT_LIMITS,
      maxRelationCandidates: 0,
    }),
  );
  assert.equal(relationCapped.completion, "partial");
  assert.ok(relationCapped.partialReasons?.includes("budget"));
  assert.equal(relationCapped.relationCandidates, 0);

  const withExternalNode = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [cell("obj-a", [], "present")],
        [
          {
            id: "a-space",
            kind: "transition-link",
            partitionId: "obj-a",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
      { ...SPATIAL_DEFAULT_LIMITS, maxGraphNodes: 2 },
    ),
  );
  assert.equal(withExternalNode.topology?.nodes.length, 2);
  assert.equal(withExternalNode.topology?.edges.length, 1);
});

test("one native object can span multiple backend partitions", () => {
  const scope = gridScope("native-geometry");
  const nativeRef = resourceRef(
    "spatial:analysis",
    "spatial-object",
    "obj-spanning",
    "v1",
  );
  const output = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(scope, [
        {
          partitionId: "p0",
          coordinates: [],
          state: "present",
          nativeRef,
        },
        {
          partitionId: "p1",
          coordinates: [],
          state: "present",
          nativeRef,
        },
      ]),
      metricFrame2D(),
    ),
  );
  assert.equal(output.geometry?.objects?.length, 1);
  assert.deepEqual(output.geometry?.objects?.[0]?.partitionIds, [
    "p0",
    "p1",
  ]);
  assert.equal(output.topology?.nodes.length, 1);
});

test("cross-space targets are never resolved against the current space", () => {
  const gridScopeValue = gridScope();
  const grid = analyzeGrid2D(
    analysisInput(
      gridScopeValue,
      snapshotFor(
        gridScopeValue,
        [cell("p0", [0, 0], "empty")],
        [
          {
            id: "cross",
            kind: "transition-link",
            partitionId: "p0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "p0",
            targetSpaceId: "floor-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(grid.topology?.edges.length, 1);
  assert.equal(grid.topology?.edges[0]?.to, "space:floor-2");

  const heightScope = gridScope("heightfield");
  const height = analyzeHeightfield(
    analysisInput(
      heightScope,
      snapshotFor(
        heightScope,
        [{ ...cell("hf:0:0", [0, 0], "empty"), height: 1 }],
        [
          {
            id: "cross",
            kind: "transition-link",
            partitionId: "hf:0:0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "hf:0:0",
            targetSpaceId: "floor-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(height.topology?.edges.length, 1);
  assert.equal(height.topology?.edges[0]?.to, "space:floor-2");

  const nativeScope = gridScope("native-geometry");
  const nativeWithCross = analyzeNativeGeometry(
    analysisInput(
      nativeScope,
      snapshotFor(
        nativeScope,
        [cell("p0", [], "present")],
        [
          {
            id: "cross",
            kind: "transition-link",
            partitionId: "p0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "p0",
            targetSpaceId: "floor-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(nativeWithCross.topology?.edges.length, 1);
  assert.equal(nativeWithCross.topology?.edges[0]?.to, "space:floor-2");

  const topologyScope = makeScope({
    providerId: "spatial:analysis",
    spaceId: "graph-1",
    representation: "topology",
    frameRef: resourceRef("spatial:analysis", "spatial-frame", "graph", "f1"),
  });
  const topology = analyzeTopology(
    analysisInput(
      topologyScope,
      snapshotFor(
        topologyScope,
        [cell("p0", [], "present")],
        [
          {
            id: "cross",
            kind: "transition-link",
            partitionId: "p0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "p0",
            targetSpaceId: "floor-2",
          },
        ],
      ),
      topologyFrame(),
    ),
  );
  assert.equal(topology.topology?.edges.length, 1);
  assert.equal(topology.topology?.edges[0]?.to, "space:floor-2");
  assert.notEqual(topology.topology?.edges[0]?.to, "p0");
});

test("a sole candidate whose spans do not match becomes an unknown seam", () => {
  const gridScopeValue = gridScope();
  const grid = analyzeGrid2D(
    analysisInput(
      gridScopeValue,
      snapshotFor(
        gridScopeValue,
        [cell("p0", [0, 0], "empty")],
        [
          {
            id: "wrong-span",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [{ axis: 0, offset: 99, from: 99, to: 99 }],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(grid.topology?.edges.length, 0);
  assert.ok(
    grid.topology?.unknownSeams.some((seam) =>
      seam.id.includes("wrong-span"),
    ),
  );

  const heightScope = gridScope("heightfield");
  const height = analyzeHeightfield(
    analysisInput(
      heightScope,
      snapshotFor(
        heightScope,
        [{ ...cell("hf:0:0", [0, 0], "empty"), height: 1 }],
        [
          {
            id: "wrong-span",
            kind: "opening",
            partitionId: "hf:0:0",
            direction: "max-x",
            spans: [{ axis: 0, offset: 99, from: 99, to: 99 }],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(height.topology?.edges.length, 0);
  assert.ok(
    height.topology?.unknownSeams.some((seam) =>
      seam.id.includes("wrong-span"),
    ),
  );

  const nativeScope = gridScope("native-geometry");
  const native = analyzeNativeGeometry(
    analysisInput(
      nativeScope,
      snapshotFor(
        nativeScope,
        [
          {
            ...cell("p0", [], "present"),
            bounds: {
              kind: "bounds-2d" as const,
              frameRef: nativeScope.frameRef,
              min: [0, 0] as const,
              max: [1, 1] as const,
            },
          },
        ],
        [
          {
            id: "wrong-span",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [{ axis: 0, offset: 99, from: 99, to: 99 }],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(native.topology?.edges.length, 0);
  assert.ok(
    native.topology?.unknownSeams.some((seam) =>
      seam.id.includes("wrong-span"),
    ),
  );
});

test("an incomplete 3D fixed span cannot match a 3D object", () => {
  const scope = gridScope("native-geometry");
  const output = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          {
            ...cell("p0", [], "present"),
            bounds: {
              kind: "bounds-3d" as const,
              frameRef: scope.frameRef,
              min: [0, 0, 0] as const,
              max: [1, 1, 1] as const,
            },
          },
        ],
        [
          {
            id: "incomplete-fixed",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [{ axis: 0, offset: 0, from: 0, to: 0, fixed: [0] }],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame3D(),
    ),
  );
  assert.equal(output.topology?.edges.length, 0);
  assert.ok(
    output.topology?.unknownSeams.some((seam) =>
      seam.id.includes("incomplete-fixed"),
    ),
  );
});

test("native offset-only spans use bounds and never create self-loops", () => {
  const scope = gridScope("native-geometry");
  const bounds = {
    kind: "bounds-2d" as const,
    frameRef: scope.frameRef,
    min: [0, 0] as const,
    max: [1, 1] as const,
  };
  const offset = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [{ ...cell("p0", [], "present"), bounds }],
        [
          {
            id: "offset-match",
            kind: "opening",
            partitionId: "p0",
            direction: "max-x",
            spans: [{ axis: 1, offset: 0, from: 0, to: 0 }],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(offset.topology?.edges.length, 1);

  const nativeRef = resourceRef(
    "spatial:analysis",
    "spatial-object",
    "obj-shared",
    "v1",
  );
  const selfLoop = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          {
            partitionId: "p0",
            coordinates: [],
            state: "present",
            nativeRef,
          },
          {
            partitionId: "p1",
            coordinates: [],
            state: "present",
            nativeRef,
          },
        ],
        [
          {
            id: "self",
            kind: "transition-link",
            partitionId: "p0",
            direction: "forward",
            connectionDirection: "forward",
            spans: [],
            targetPartitionId: "p1",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(selfLoop.topology?.edges.length, 0);
  assert.equal(selfLoop.topology?.nodes.length, 1);

  const absentPartition = analyzeNativeGeometry(
    analysisInput(
      scope,
      snapshotFor(
        scope,
        [
          {
            partitionId: "p0",
            coordinates: [],
            state: "present",
            nativeRef,
          },
          {
            partitionId: "p1",
            coordinates: [],
            state: "empty",
            nativeRef,
          },
        ],
        [
          {
            id: "absent-source",
            kind: "opening",
            partitionId: "p1",
            direction: "max-x",
            spans: [],
            targetSpaceId: "space-2",
          },
        ],
      ),
      metricFrame2D(),
    ),
  );
  assert.equal(absentPartition.topology?.edges.length, 0);
  assert.ok(
    absentPartition.topology?.unknownSeams.some((seam) =>
      seam.id.includes("absent-source"),
    ),
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
  DomainProviderError,
  isDomainProviderError,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_DEFAULT_LIMITS,
  createSpatialFactsBridge,
  deriveSpatialReadLimits,
  parseSpatialBounds,
  parseSpatialCallContext,
  parseSpatialDependencyRef,
  parseSpatialFrame,
  parseSpatialQuery,
  parseSpatialReadLimits,
  parseSpatialReadTarget,
  parseSpatialReadWindowQuery,
  parseSpatialScope,
  parseSpatialWorkLimits,
  spatialScopeKey,
  type SpatialAnchorSearchQuery,
  type SpatialAnchorSearchResult,
  type SpatialChangeListener,
  type SpatialCoverage,
  type SpatialFactsPort,
  type SpatialReadLimits,
  type SpatialReadWindowQuery,
  type SpatialReadWindowResult,
  type SpatialScope,
  type SpatialValidateRefsResult,
  type SpatialWindowSnapshot,
} from "@ludensagent/cognitive-resources/spatial";
import {
  createFakeGridProvider,
  createFakeLayeredProvider,
  createFakeTopologyProvider,
  emptyDiagnostics,
  makeBinding,
  makeContext,
  makeScope,
  metricFrame2D,
  resourceRef,
  topologyFrame,
} from "./spatial-fake-providers.ts";

function rejectsWithCode(
  promise: Promise<unknown>,
  code: DomainProviderError["code"],
  label: string,
): Promise<void> {
  return assert.rejects(
    promise,
    (error: unknown) =>
      isDomainProviderError(error) &&
      error.code === code,
    label,
  );
}

function readLimits(
  overrides: Partial<SpatialReadLimits> = {},
): SpatialReadLimits {
  return {
    maxElements: 256,
    maxPartitions: 64,
    maxSnapshotBytes: 1_000_000,
    maxResultBytes: 1_000_000,
    timeoutMs: 1_000,
    ...overrides,
  };
}

function metricTarget(
  min: readonly [number, number],
  max: readonly [number, number],
  frameRef: ResourceRef,
  halo?: number,
) {
  return {
    kind: "metric-window" as const,
    bounds: {
      kind: "bounds-2d" as const,
      frameRef,
      min,
      max,
    },
    ...(halo === undefined ? {} : { halo }),
  };
}

function readQuery(
  scope: SpatialScope,
  target: SpatialReadWindowQuery["target"],
  limits: SpatialReadLimits = readLimits(),
  fields: SpatialReadWindowQuery["fields"] = ["occupancy", "material"],
): SpatialReadWindowQuery {
  return {
    scope,
    target,
    fields,
    limits,
  };
}

function coverageFor(
  elements: SpatialReadWindowResult["snapshot"]["elements"],
): SpatialCoverage {
  const count = (state: string) =>
    elements.filter((element) => element.state === state).length;
  return {
    requestedExtent: "bounds-2d:0,0:0,0",
    readExtent: "bounds-2d:0,0:0,0",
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
  elements: SpatialReadWindowResult["snapshot"]["elements"],
): SpatialWindowSnapshot {
  return {
    scope,
    revision: "r1",
    sourceEpoch: scope.sourceEpoch,
    elements,
    partitions: [],
    interfaces: [],
    coverage: coverageFor(elements),
    truncated: false,
  };
}

function gridFixture() {
  const providerId = "spatial:grid";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const port = createFakeGridProvider({
    providerId,
    bounds: { minX: 0, minY: 0, maxX: 9, maxY: 3 },
    cells: {
      "0,0": "empty",
      "1,0": "occupied",
      "2,0": "unknown",
      "8,0": "empty",
    },
    notResidentPartitions: ["p:1:0"],
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "grid-2d",
    frameRef,
  });
  return { providerId, frameRef, port, scope };
}

test("spatial contracts reject malformed scope, frame, bounds and budgets", () => {
  const frameRef = resourceRef("spatial:test", "spatial-frame", "f", "1");
  const frame = metricFrame2D();
  const validScope = {
    worldId: "w",
    generation: "g",
    spaceId: "s",
    representation: "grid-2d",
    frameRef,
    sourceProviderId: "spatial:test",
    sourceEpoch: "e",
  };
  const cases: Array<{ name: string; run: () => unknown }> = [
    {
      name: "scope requires an explicit generation",
      run: () => parseSpatialScope({ ...validScope, generation: "" }),
    },
    {
      name: "scope rejects unknown fields",
      run: () =>
        parseSpatialScope({ ...validScope, defaultGeneration: "default" }),
    },
    {
      name: "scope rejects an unknown representation",
      run: () => parseSpatialScope({ ...validScope, representation: "2.5d" }),
    },
    {
      name: "topology frame must not invent axes",
      run: () =>
        parseSpatialFrame({
          kind: "topology",
          axes: [{ name: "x" }],
        }),
    },
    {
      name: "metric-2d frame requires exactly two axes",
      run: () =>
        parseSpatialFrame({
          kind: "metric-2d",
          axes: [{ name: "x" }, { name: "y" }, { name: "z" }],
        }),
    },
    {
      name: "frame origin must match axis count",
      run: () =>
        parseSpatialFrame({
          ...frame,
          origin: [0],
        }),
    },
    {
      name: "bounds require ordered coordinates",
      run: () =>
        parseSpatialBounds({
          kind: "bounds-2d",
          frameRef,
          min: [5, 0],
          max: [1, 0],
        }),
    },
    {
      name: "bounds reject a third coordinate on a 2D frame",
      run: () =>
        parseSpatialBounds({
          kind: "bounds-2d",
          frameRef,
          min: [0, 0, 0],
          max: [1, 1, 1],
        }),
    },
    {
      name: "halo is bounded",
      run: () =>
        parseSpatialReadTarget({
          kind: "metric-window",
          bounds: {
            kind: "bounds-2d",
            frameRef,
            min: [0, 0],
            max: [1, 1],
          },
          halo: 99,
        }),
    },
    {
      name: "read limits require a positive timeout",
      run: () => parseSpatialReadLimits({ ...readLimits(), timeoutMs: 0 }),
    },
    {
      name: "work limits cannot exceed the parser ceiling",
      run: () =>
        parseSpatialWorkLimits({
          ...SPATIAL_DEFAULT_LIMITS,
          maxElements: 1_000_000,
        }),
    },
    {
      name: "read query rejects unknown fields",
      run: () =>
        parseSpatialReadWindowQuery({
          scope: validScope,
          target: { kind: "topology-neighborhood", seeds: ["a"], maxHops: 1 },
          fields: ["occupancy"],
          limits: readLimits(),
          cursor: "x",
        }),
    },
    {
      name: "dependencies require a known kind",
      run: () => parseSpatialDependencyRef({ kind: "near", id: "x" }),
    },
    {
      name: "context requires a trusted spatial scope",
      run: () =>
        parseSpatialCallContext({
          scope: { type: "world", worldId: "w" },
        }),
    },
    {
      name: "inspect accepts only projection or entity refs",
      run: () =>
        parseSpatialQuery({
          operation: "inspect",
          scope: validScope,
          limits: SPATIAL_DEFAULT_LIMITS,
          evidenceUse: "last-known",
          detail: "summary",
          ref: resourceRef("spatial:test", "memory", "x"),
          fields: ["geometry"],
        }),
    },
  ];
  for (const entry of cases) {
    assert.throws(
      entry.run,
      (error: unknown) =>
        isDomainProviderError(error) && error.code === "invalid_input",
      entry.name,
    );
  }
});

test("2D grid reads distinguish observed empty, occupied, unknown and not-resident", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const context = makeContext(scope);
  const result = await bridge.readWindow(
    readQuery(scope, metricTarget([0, 0], [2, 0], frameRef)),
    context,
  );
  assert.deepEqual(
    result.snapshot.elements.map((element) => element.state),
    ["empty", "occupied", "unknown"],
  );
  assert.equal(result.snapshot.coverage.observedEmpty, 1);
  assert.equal(result.snapshot.coverage.observedOccupied, 1);
  assert.equal(result.snapshot.coverage.unknown, 1);
  assert.equal(result.snapshot.coverage.observedPresent, 0);
  assert.equal(result.snapshot.coverage.complete, true);
  for (const element of result.snapshot.elements) {
    assert.equal(element.coordinates.length, 2);
  }

  const cold = await bridge.readWindow(
    readQuery(scope, metricTarget([8, 0], [8, 0], frameRef)),
    context,
  );
  assert.equal(cold.snapshot.elements[0]?.state, "not-resident");
  assert.equal(cold.snapshot.coverage.notResident, 1);
  assert.equal(cold.snapshot.partitions[0]?.state, "not-resident");

  await rejectsWithCode(
    bridge.readWindow(
      readQuery(scope, metricTarget([0, 0], [0, 0], frameRef), readLimits(), [
        "surface",
      ]),
      context,
    ),
    "unsupported_operation",
    "unsupported field",
  );

  const truncated = await bridge.readWindow(
    readQuery(scope, metricTarget([0, 0], [9, 0], frameRef), readLimits({ maxElements: 3 })),
    context,
  );
  assert.equal(truncated.snapshot.truncated, true);
  assert.equal(truncated.snapshot.elements.length, 3);
  assert.equal(truncated.snapshot.coverage.complete, false);
  assert.equal(truncated.snapshot.coverage.gaps[0]?.reason, "budget-truncated");
  assert.equal(truncated.diagnostics.completeness, "partial");
});

test("2D boundary interfaces keep their direction and spans", async () => {
  const providerId = "spatial:grid-direction";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const port = createFakeGridProvider({
    providerId,
    interfaces: [
      {
        id: "door-east",
        kind: "opening",
        partitionId: "p:0:0",
        direction: "max-x",
        spans: [{ axis: 1, offset: 3, from: 0, to: 2 }],
      },
    ],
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
  const result = await bridge.readWindow(
    readQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    makeContext(scope),
  );
  assert.equal(result.snapshot.interfaces[0]?.direction, "max-x");
  assert.deepEqual(result.snapshot.interfaces[0]?.spans, [
    { axis: 1, offset: 3, from: 0, to: 2 },
  ]);
});

test("layered spaces keep equal planar coordinates independent and require explicit transitions", async () => {
  const providerId = "spatial:layered";
  const frameRef = resourceRef(providerId, "spatial-frame", "floor-frame", "f1");
  const base = {
    providerId,
    floors: [
      { spaceId: "floor-1", cells: { "0,0": "occupied" as const } },
      { spaceId: "floor-2", cells: { "0,0": "empty" as const } },
    ],
  };
  const port = createFakeLayeredProvider(base);
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const scopeFor = (spaceId: string) =>
    makeScope({
      providerId,
      spaceId,
      representation: "layered",
      frameRef,
    });
  const floor1 = scopeFor("floor-1");
  const floor2 = scopeFor("floor-2");
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const first = await bridge.readWindow(
    readQuery(floor1, target, readLimits(), ["occupancy"]),
    makeContext(floor1),
  );
  const second = await bridge.readWindow(
    readQuery(floor2, target, readLimits(), ["occupancy"]),
    makeContext(floor2),
  );
  assert.equal(first.snapshot.elements[0]?.state, "occupied");
  assert.equal(second.snapshot.elements[0]?.state, "empty");
  assert.equal(first.snapshot.interfaces.length, 0);
  assert.equal(second.snapshot.interfaces.length, 0);
  assert.notEqual(first.snapshot.scope.spaceId, second.snapshot.scope.spaceId);

  const linkedPort = createFakeLayeredProvider({
    ...base,
    transitions: [
      {
        id: "stairs-1",
        fromSpaceId: "floor-1",
        fromCell: "0,0",
        toSpaceId: "floor-2",
        toCell: "0,0",
      },
    ],
  });
  const linkedBridge = createSpatialFactsBridge({
    port: linkedPort,
    binding: makeBinding({ providerId }),
  });
  const linked = await linkedBridge.readWindow(
    readQuery(floor1, target, readLimits(), ["occupancy"]),
    makeContext(floor1),
  );
  assert.equal(linked.snapshot.interfaces.length, 1);
  assert.equal(linked.snapshot.interfaces[0]?.kind, "transition-link");
  assert.equal(linked.snapshot.interfaces[0]?.targetSpaceId, "floor-2");

  const layerOnlyBridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const noInference = await layerOnlyBridge.readWindow(
    readQuery(floor1, target, readLimits(), ["occupancy"]),
    makeContext(floor1),
  );
  assert.equal(noInference.snapshot.interfaces.length, 0);
});

test("pure topology reads nodes and directed edges without metric geometry", async () => {
  const providerId = "spatial:topology";
  const port = createFakeTopologyProvider({
    providerId,
    nodes: ["A", "B", "C"],
    edges: [
      { id: "ab", from: "A", to: "B", direction: "forward" },
      {
        id: "bc",
        from: "B",
        to: "C",
        direction: "bidirectional",
        conditions: ["requires-key"],
        evidence: [
          {
            id: "evidence-bc",
            source: resourceRef(providerId, "spatial-observation", "obs-1"),
            relation: "observed_at",
          },
        ],
      },
    ],
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "topology",
    frameRef: resourceRef(providerId, "spatial-frame", "graph-frame", "f1"),
  });
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const context = makeContext(scope);
  const described = await bridge.describe({ scope }, context);
  assert.equal(described.spaces[0]?.frame.kind, "topology");
  assert.equal(described.spaces[0]?.bounds, undefined);
  assert.equal(described.spaces[0]?.frame.axes.length, 0);

  const result = await bridge.readWindow(
    readQuery(
      scope,
      {
        kind: "topology-neighborhood",
        seeds: ["A"],
        maxHops: 2,
      },
      readLimits(),
      ["connectivity", "identity"],
    ),
    context,
  );
  assert.deepEqual(
    result.snapshot.elements.map((element) => element.partitionId).sort(),
    ["A", "B", "C"],
  );
  for (const element of result.snapshot.elements) {
    assert.deepEqual(element.coordinates, []);
  }
  assert.equal(result.snapshot.coverage.observedPresent, 3);
  assert.equal(result.snapshot.interfaces.length, 2);
  const ab = result.snapshot.interfaces.find((entry) => entry.id === "ab");
  assert.equal(ab?.direction, "forward");
  const bc = result.snapshot.interfaces.find((entry) => entry.id === "bc");
  assert.deepEqual(bc?.conditions, ["requires-key"]);
  assert.equal(bc?.evidence?.[0]?.id, "evidence-bc");

  await rejectsWithCode(
    bridge.readWindow(
      readQuery(
        scope,
        {
          kind: "metric-window",
          bounds: {
            kind: "bounds-2d",
            frameRef: scope.frameRef,
            min: [0, 0],
            max: [1, 1],
          },
        },
        readLimits(),
        ["connectivity", "identity"],
      ),
      context,
    ),
    "unsupported_operation",
    "topology must not invent metric windows",
  );

  const unknownSeed = await bridge.readWindow(
    readQuery(
      scope,
      {
        kind: "topology-neighborhood",
        seeds: ["Z"],
        maxHops: 1,
      },
      readLimits(),
      ["connectivity", "identity"],
    ),
    context,
  );
  assert.equal(unknownSeed.snapshot.elements[0]?.state, "unknown");
  assert.equal(unknownSeed.snapshot.coverage.gaps[0]?.reason, "unobserved");
});

test("bridge isolates world, generation, source epoch and context scope", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const cases: Array<{ name: string; scope: SpatialScope }> = [
    {
      name: "world",
      scope: { ...scope, worldId: "other-world" },
    },
    {
      name: "generation",
      scope: { ...scope, generation: "gen-2" },
    },
    {
      name: "source epoch",
      scope: { ...scope, sourceEpoch: "epoch-2" },
    },
  ];
  for (const entry of cases) {
    await rejectsWithCode(
      bridge.readWindow(
        readQuery(entry.scope, target),
        makeContext(entry.scope),
      ),
      "permission_denied",
      entry.name,
    );
  }
  const otherContextScope = makeScope({
    providerId,
    worldId: "world-1",
    generation: "gen-1",
    spaceId: "space-2",
    representation: "grid-2d",
    frameRef,
  });
  await rejectsWithCode(
    bridge.readWindow(readQuery(scope, target), makeContext(otherContextScope)),
    "permission_denied",
    "context scope mismatch",
  );
  const otherRepresentation = makeScope({
    providerId,
    worldId: "world-1",
    generation: "gen-1",
    spaceId: scope.spaceId,
    representation: "topology",
    frameRef,
  });
  await rejectsWithCode(
    bridge.readWindow(readQuery(scope, target), makeContext(otherRepresentation)),
    "permission_denied",
    "context representation mismatch",
  );
  const otherFrame = makeScope({
    providerId,
    worldId: "world-1",
    generation: "gen-1",
    spaceId: scope.spaceId,
    representation: "grid-2d",
    frameRef: resourceRef(providerId, "spatial-frame", "other-frame", "f1"),
  });
  await rejectsWithCode(
    bridge.readWindow(readQuery(scope, target), makeContext(otherFrame)),
    "permission_denied",
    "context frame mismatch",
  );
});

test("bridge rejects invalid backend snapshots and never widens budgets", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  const binding = makeBinding({ providerId });
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const context = makeContext(scope);

  const oversized: SpatialFactsPort = {
    ...port,
    readWindow: async (query, callContext) => {
      const result = await port.readWindow(query, callContext);
      return {
        ...result,
        snapshot: {
          ...result.snapshot,
          elements: Array.from({ length: 5 }, () => ({
            partitionId: "p:0:0",
            coordinates: [0, 0] as const,
            state: "empty" as const,
          })),
        },
      };
    },
  };
  await rejectsWithCode(
    createSpatialFactsBridge({ port: oversized, binding }).readWindow(
      readQuery(scope, target, readLimits({ maxElements: 2 })),
      context,
    ),
    "provider_degraded",
    "element budget violation",
  );

  const wrongScope: SpatialFactsPort = {
    ...port,
    readWindow: async (query, callContext) => {
      const result = await port.readWindow(query, callContext);
      return {
        ...result,
        snapshot: {
          ...result.snapshot,
          scope: { ...result.snapshot.scope, generation: "gen-2" },
        },
      };
    },
  };
  await rejectsWithCode(
    createSpatialFactsBridge({ port: wrongScope, binding }).readWindow(
      readQuery(scope, target),
      context,
    ),
    "provider_degraded",
    "returned scope",
  );

  const overwrittenProvider: SpatialFactsPort = {
    ...port,
    describe: async () => ({
      providerId: "spatial:impostor",
      spaces: [],
      diagnostics: emptyDiagnostics(),
    }),
  };
  await rejectsWithCode(
    createSpatialFactsBridge({
      port: overwrittenProvider,
      binding,
    }).describe({ scope }, context),
    "provider_degraded",
    "provider identity",
  );

  const shortValidation: SpatialFactsPort = {
    ...port,
    validateRefs: async () => ({
      referenceEpoch: "epoch-1",
      results: [],
      diagnostics: emptyDiagnostics(),
    }),
  };
  await rejectsWithCode(
    createSpatialFactsBridge({ port: shortValidation, binding }).validateRefs(
      {
        scope,
        dependencies: [
          { kind: "partition", id: "p:0:0", version: "pv:1" },
        ],
      },
      context,
    ),
    "provider_degraded",
    "dependency validation count",
  );

  const tinyBudget = createSpatialFactsBridge({ port, binding });
  await rejectsWithCode(
    tinyBudget.readWindow(
      readQuery(scope, target, readLimits({ maxSnapshotBytes: 16 })),
      context,
    ),
    "provider_degraded",
    "snapshot byte budget",
  );
});

test("anchor search forwards the scoped request and validates the returned evidence", async () => {
  const { providerId, port, scope } = gridFixture();
  const context = makeContext(scope);
  const result = {
    anchors: [
      { id: "station-1", category: "station", label: "survey_datum", coordinates: [2, 3], approximateRadius: 6, observedCount: 1, observedAt: 0, origin: "self_placed" },
      { id: "station-2", category: "station", label: "survey_marker", coordinates: [4, 3], approximateRadius: 16, observedCount: 248, observedAt: 5, origin: "observed" },
      { id: "station-3", category: "station", label: "survey_station", coordinates: [6, 3], observedAt: 10 },
    ],
    truncated: true,
    totalMatched: 4,
    labelCounts: [{ category: "station", label: "survey_datum", count: 2 }],
    diagnostics: emptyDiagnostics(),
  } satisfies SpatialAnchorSearchResult;
  const requests: SpatialAnchorSearchQuery[] = [];
  const bridge = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...port,
      async searchAnchors(query, call) {
        requests.push(query);
        assert.deepEqual(call.spatialScope, scope);
        if (query.query === "invalid evidence") {
          return { ...result, anchors: [{ ...result.anchors[0]!, origin: "inferred" }] } as unknown as SpatialAnchorSearchResult;
        }
        return result;
      },
    },
  });
  const query = { scope, query: "survey", center: [0, 1], limit: 100, timeoutMs: 10_000 };
  const returned = await bridge.searchAnchors!(query, context);
  assert.deepEqual(requests, [{ ...query, limit: 64, timeoutMs: 5_000 }]);
  assert.deepEqual(returned, result);
  assert.notEqual(returned, result);
  assert.ok(Object.isFrozen(returned.anchors));
  assert.equal(Object.isFrozen(result.anchors), false);

  await assert.rejects(
    bridge.searchAnchors!({ scope, query: "invalid evidence" }, context),
    {
      code: "provider_degraded",
      details: { kind: "provider_invalid_result", field: "result.anchors[0].origin" },
    },
  );
  for (const [label, input] of [
    ["missing scope", {}],
    ["non-string query", { scope, query: 42 }],
    ["non-array center", { scope, center: "0,1" }],
    ["non-finite center", { scope, center: [0, NaN] }],
    ["sparse center", { scope, center: [0, , 1] }],
    ["non-finite limit", { scope, limit: NaN }],
    ["non-finite timeout", { scope, timeoutMs: Infinity }],
    ["zero timeout", { scope, timeoutMs: 0 }],
    ["unknown field", { scope, unexpected: true }],
  ] as const) {
    await rejectsWithCode(
      bridge.searchAnchors!(input as SpatialAnchorSearchQuery, context),
      "invalid_input",
      label,
    );
  }
  assert.equal(requests.length, 2, "invalid requests must stay at the bridge");
});

test("anchor search rejects malformed radii and observed counts", async () => {
  const { providerId, port, scope } = gridFixture();
  for (const [field, message, cases] of [
    ["approximateRadius", "must be a positive finite number", [
      ["zero", 0],
      ["negative", -4],
      ["NaN", Number.NaN],
      ["infinite", Number.POSITIVE_INFINITY],
      ["numeric string", "6"],
      ["null", null],
    ]],
    ["observedCount", "must be a positive safe integer", [
      ["zero", 0],
      ["negative", -2],
      ["fraction", 1.5],
      ["NaN", Number.NaN],
      ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
      ["numeric string", "3"],
      ["null", null],
    ]],
  ] as const) {
    const path = `result.anchors[0].${field}`;
    for (const [label, value] of cases) {
      const result = {
        anchors: [{ id: "a1", category: "place", label: "survey area", coordinates: [2, 3], observedAt: 1, [field]: value }],
        truncated: false,
        diagnostics: emptyDiagnostics(),
      };
      const bridge = createSpatialFactsBridge({
        binding: makeBinding({ providerId }),
        port: {
          ...port,
          async searchAnchors() {
            return result as unknown as SpatialAnchorSearchResult;
          },
        },
      });
      await assert.rejects(
        bridge.searchAnchors!({ scope }, makeContext(scope)),
        (error: unknown) => isDomainProviderError(error) &&
          error.code === "provider_degraded" &&
          error.details?.kind === "provider_invalid_result" &&
          error.details?.field === path &&
          error.message === `${path} ${message}`,
        `${field}: ${label}`,
      );
    }
  }
});

test("anchor search cancels before or during the backend call and releases admission", async () => {
  const { providerId, port, scope } = gridFixture();
  const result = { anchors: [], truncated: false, diagnostics: emptyDiagnostics() };
  for (const preAborted of [true, false]) {
    const controller = new AbortController();
    const label = preAborted ? "pre-aborted" : "in flight";
    let backendSignal: AbortSignal | undefined;
    const bridge = createSpatialFactsBridge({
      binding: makeBinding({ providerId }),
      maxConcurrentReads: 1,
      maxQueuedReads: 0,
      port: {
        ...port,
        async searchAnchors({ query }, { signal }) {
          if (query !== "pending") return result;
          backendSignal = signal;
          controller.abort();
          return new Promise<SpatialAnchorSearchResult>(() => {});
        },
      },
    });
    if (preAborted) controller.abort();
    await rejectsWithCode(
      bridge.searchAnchors!({ scope, query: "pending" }, makeContext(scope, controller.signal)),
      "cancelled",
      label,
    );
    assert.equal(backendSignal?.aborted, preAborted ? undefined : true, label);
    assert.equal(bridge.stats().cancelled, 1, label);
    assert.deepEqual(await bridge.searchAnchors!({ scope }, makeContext(scope)), result, label);
  }
});

test("bridge maps cancellation and deadlines, and releases admission", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const target = metricTarget([0, 0], [0, 0], frameRef);

  const preAborted = new AbortController();
  preAborted.abort();
  await rejectsWithCode(
    bridge.readWindow(
      readQuery(scope, target),
      makeContext(scope, preAborted.signal),
    ),
    "cancelled",
    "pre-aborted read",
  );
  const afterCancel = await bridge.readWindow(
    readQuery(scope, target),
    makeContext(scope),
  );
  assert.equal(afterCancel.snapshot.elements.length, 1);

  const hangingPort: SpatialFactsPort = {
    ...port,
    readWindow: () => new Promise<SpatialReadWindowResult>(() => {}),
  };
  const hanging = createSpatialFactsBridge({
    port: hangingPort,
    binding: makeBinding({ providerId }),
  });
  await rejectsWithCode(
    hanging.readWindow(
      readQuery(scope, target, readLimits({ timeoutMs: 5 })),
      makeContext(scope),
    ),
    "timeout",
    "deadline",
  );

  const controller = new AbortController();
  const pending = hanging.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope, controller.signal),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await rejectsWithCode(pending, "cancelled", "non-cooperative abort");
});

test("bridge bounds admission and maps backpressure", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slowPort: SpatialFactsPort = {
    ...port,
    readWindow: async (query, context) => {
      await gate;
      return port.readWindow(query, context);
    },
  };
  const bridge = createSpatialFactsBridge({
    port: slowPort,
    binding: makeBinding({ providerId }),
    maxConcurrentReads: 1,
    maxQueuedReads: 0,
  });
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const first = bridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope),
  );
  await rejectsWithCode(
    bridge.readWindow(
      readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
      makeContext(scope),
    ),
    "provider_degraded",
    "read queue overflow",
  );
  release();
  const result = await first;
  assert.equal(result.snapshot.elements.length, 1);
  assert.equal(bridge.stats().rejected, 1);
});

test("bridge forwards trusted change batches and isolates listener failures", async () => {
  const { providerId, port, scope } = gridFixture();
  const errors: unknown[] = [];
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
    onListenerError: (error) => errors.push(error),
  });
  const received: string[] = [];
  const subscription = await bridge.subscribeChanges(
    (batch) => {
      received.push(...batch.changes.map((change) => change.id));
    },
    makeContext(scope),
  );
  const grid = port as ReturnType<typeof createFakeGridProvider>;
  grid.mutateCell(0, 0, "occupied");
  assert.equal(received.length, 1);
  await subscription.close();

  let captured: SpatialChangeListener | undefined;
  const capturing: SpatialFactsPort = {
    ...port,
    subscribeChanges: async (listener) => {
      captured = listener;
      return { close: async () => {} };
    },
  };
  const capturingBridge = createSpatialFactsBridge({
    port: capturing,
    binding: makeBinding({ providerId }),
    onListenerError: (error) => errors.push(error),
  });
  const forwarded: string[] = [];
  await capturingBridge.subscribeChanges(
    (batch) => {
      forwarded.push(...batch.changes.map((change) => change.id));
    },
    makeContext(scope),
  );
  await captured?.({
    scope: { ...scope, generation: "gen-2" },
    sourceEpoch: scope.sourceEpoch,
    changes: [{ kind: "partition", id: "p:0:0" }],
  });
  await captured?.({
    scope: { ...scope, spaceId: "space-2" },
    sourceEpoch: scope.sourceEpoch,
    changes: [{ kind: "partition", id: "p:0:0" }],
  });
  await captured?.({
    scope,
    sourceEpoch: "epoch-2",
    changes: [{ kind: "partition", id: "p:0:0" }],
  });
  assert.equal(forwarded.length, 0);
  assert.equal(errors.length, 3);
});

test("admission queue wakes the next reader and preserves ordering", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  let release!: () => void;
  let calls = 0;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slowPort: SpatialFactsPort = {
    ...port,
    readWindow: async (query, context) => {
      calls += 1;
      await gate;
      return port.readWindow(query, context);
    },
  };
  const bridge = createSpatialFactsBridge({
    port: slowPort,
    binding: makeBinding({ providerId }),
    maxConcurrentReads: 1,
    maxQueuedReads: 1,
  });
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const first = bridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope),
  );
  const second = bridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope),
  );
  release();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.snapshot.elements.length, 1);
  assert.equal(secondResult.snapshot.elements.length, 1);
  assert.equal(calls, 2);
});

test("a queued reader times out while the active reader holds the slot", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slowPort: SpatialFactsPort = {
    ...port,
    readWindow: async (query, context) => {
      await gate;
      return port.readWindow(query, context);
    },
  };
  const bridge = createSpatialFactsBridge({
    port: slowPort,
    binding: makeBinding({ providerId }),
    maxConcurrentReads: 1,
    maxQueuedReads: 1,
  });
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const first = bridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope),
  );
  const started = performance.now();
  const second = bridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 20 })),
    makeContext(scope),
  );
  await rejectsWithCode(second, "timeout", "queued reader timeout");
  assert.ok(performance.now() - started < 500);
  release();
  await first;
});

test("bridge passes through domain errors and maps unknown failures", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const context = makeContext(scope);
  const cases: Array<{
    name: string;
    port: SpatialFactsPort;
    code: DomainProviderError["code"];
  }> = [
    {
      name: "domain error",
      port: {
        ...port,
        readWindow: async () => {
          throw new DomainProviderError("not_found", "missing");
        },
      },
      code: "not_found",
    },
    {
      name: "abort error without signal",
      port: {
        ...port,
        readWindow: async () => {
          throw new DOMException("aborted", "AbortError");
        },
      },
      code: "cancelled",
    },
    {
      name: "unknown failure",
      port: {
        ...port,
        readWindow: async () => {
          throw new Error("backend exploded");
        },
      },
      code: "provider_unavailable",
    },
  ];
  for (const entry of cases) {
    const bridge = createSpatialFactsBridge({
      port: entry.port,
      binding: makeBinding({ providerId }),
    });
    await rejectsWithCode(
      bridge.readWindow(readQuery(scope, target), context),
      entry.code,
      entry.name,
    );
  }

  const aborting: SpatialFactsPort = {
    ...port,
    readWindow: (_query, callContext) =>
      new Promise((_resolve, reject) => {
        callContext.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
  };
  const controller = new AbortController();
  const abortBridge = createSpatialFactsBridge({
    port: aborting,
    binding: makeBinding({ providerId }),
  });
  const pending = abortBridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope, controller.signal),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  controller.abort();
  await rejectsWithCode(pending, "cancelled", "abort during read");
});

test("a queued reader can be cancelled without disturbing the active reader", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slowPort: SpatialFactsPort = {
    ...port,
    readWindow: async (query, context) => {
      await gate;
      return port.readWindow(query, context);
    },
  };
  const bridge = createSpatialFactsBridge({
    port: slowPort,
    binding: makeBinding({ providerId }),
    maxConcurrentReads: 1,
    maxQueuedReads: 1,
  });
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const first = bridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope),
  );
  const queuedController = new AbortController();
  const queued = bridge.readWindow(
    readQuery(scope, target, readLimits({ timeoutMs: 5_000 })),
    makeContext(scope, queuedController.signal),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  queuedController.abort();
  await rejectsWithCode(queued, "cancelled", "queued reader");
  release();
  const result = await first;
  assert.equal(result.snapshot.elements.length, 1);
});

test("bridge rejects mismatched describe, snapshot epoch, frame and result bytes", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  const binding = makeBinding({ providerId });
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const context = makeContext(scope);

  const wrongRepresentation: SpatialFactsPort = {
    ...port,
    describe: async (query, callContext) => {
      const result = await port.describe(query, callContext);
      return {
        ...result,
        spaces: result.spaces.map((space) => ({
          ...space,
          representation: "topology" as const,
        })),
      };
    },
  };
  await rejectsWithCode(
    createSpatialFactsBridge({
      port: wrongRepresentation,
      binding,
    }).describe({ scope }, context),
    "provider_degraded",
    "representation",
  );

  const wrongEpoch: SpatialFactsPort = {
    ...port,
    readWindow: async (query, callContext) => {
      const result = await port.readWindow(query, callContext);
      return {
        ...result,
        snapshot: { ...result.snapshot, sourceEpoch: "epoch-2" },
      };
    },
  };
  await rejectsWithCode(
    createSpatialFactsBridge({ port: wrongEpoch, binding }).readWindow(
      readQuery(scope, target),
      context,
    ),
    "provider_degraded",
    "source epoch",
  );

  const wrongFrame: SpatialFactsPort = {
    ...port,
    readWindow: async (query, callContext) => {
      const result = await port.readWindow(query, callContext);
      return {
        ...result,
        snapshot: {
          ...result.snapshot,
          scope: {
            ...result.snapshot.scope,
            frameRef: { ...result.snapshot.scope.frameRef, resourceId: "other" },
          },
        },
      };
    },
  };
  await rejectsWithCode(
    createSpatialFactsBridge({ port: wrongFrame, binding }).readWindow(
      readQuery(scope, target),
      context,
    ),
    "provider_degraded",
    "frame",
  );

  await rejectsWithCode(
    createSpatialFactsBridge({ port, binding }).readWindow(
      readQuery(
        scope,
        target,
        readLimits({ maxSnapshotBytes: 1_000_000, maxResultBytes: 16 }),
      ),
      context,
    ),
    "provider_degraded",
    "result bytes",
  );

  const aborted = new AbortController();
  aborted.abort();
  await rejectsWithCode(
    createSpatialFactsBridge({ port, binding }).describe(
      { scope },
      makeContext(scope, aborted.signal),
    ),
    "cancelled",
    "pre-aborted describe",
  );
});

test("bridge validates a dependency snapshot and supports explicit unsupported subscription", async () => {
  const { providerId, frameRef, port, scope } = gridFixture();
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const read = await bridge.readWindow(
    readQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    makeContext(scope),
  );
  const partition = read.snapshot.partitions[0];
  assert.ok(partition !== undefined);
  const validation = await bridge.validateRefs(
    {
      scope,
      dependencies: [
        {
          kind: "partition",
          id: partition.partitionId,
          version: partition.version,
        },
      ],
    },
    makeContext(scope),
  );
  assert.equal(validation.results[0]?.status, "unchanged");

  const dependencies = [
    {
      kind: "partition" as const,
      id: partition.partitionId,
      version: partition.version,
    },
  ];
  const wrongEpoch: SpatialFactsPort = {
    ...port,
    validateRefs: async (query, callContext) => {
      const result = await port.validateRefs(query, callContext);
      return { ...result, referenceEpoch: "epoch-2" };
    },
  };
  await rejectsWithCode(
    createSpatialFactsBridge({
      port: wrongEpoch,
      binding: makeBinding({ providerId }),
    }).validateRefs({ scope, dependencies }, makeContext(scope)),
    "provider_degraded",
    "validated against another epoch",
  );
  const wrongDependency: SpatialFactsPort = {
    ...port,
    validateRefs: async (query, callContext) => {
      const result = await port.validateRefs(query, callContext);
      return {
        ...result,
        results: result.results.map((entry) => ({
          ...entry,
          dependency: { ...entry.dependency, id: "other" },
        })),
      };
    },
  };
  await rejectsWithCode(
    createSpatialFactsBridge({
      port: wrongDependency,
      binding: makeBinding({ providerId }),
    }).validateRefs({ scope, dependencies }, makeContext(scope)),
    "provider_degraded",
    "validated another dependency",
  );

  const aborted = new AbortController();
  aborted.abort();
  await rejectsWithCode(
    bridge.validateRefs(
      {
        scope,
        dependencies: [
          {
            kind: "partition",
            id: partition.partitionId,
            version: partition.version,
          },
        ],
      },
      makeContext(scope, aborted.signal),
    ),
    "cancelled",
    "pre-aborted validation",
  );

  const withoutSubscription: SpatialFactsPort = {
    ...port,
    subscribeChanges: undefined,
  };
  await rejectsWithCode(
    createSpatialFactsBridge({
      port: withoutSubscription,
      binding: makeBinding({ providerId }),
    }).subscribeChanges(() => {}, makeContext(scope)),
    "unsupported_operation",
    "subscription capability",
  );

  const errors: unknown[] = [];
  const throwing = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
    onListenerError: (error) => errors.push(error),
  });
  await throwing.subscribeChanges(
    () => {
      throw new Error("listener failed");
    },
    makeContext(scope),
  );
  (port as ReturnType<typeof createFakeGridProvider>).mutateCell(0, 0, "empty");
  assert.equal(errors.length, 1);

  const asyncErrors: unknown[] = [];
  const asyncBridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
    onListenerError: (error) => asyncErrors.push(error),
  });
  await asyncBridge.subscribeChanges(async () => {
    throw new Error("async listener failed");
  }, makeContext(scope));
  (port as ReturnType<typeof createFakeGridProvider>).mutateCell(0, 1, "empty");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(asyncErrors.length, 1);
});

test("validation honors the caller's remaining wall-time budget", async () => {
  const { providerId, port, scope } = gridFixture();
  const hanging: SpatialFactsPort = {
    ...port,
    validateRefs: () =>
      new Promise<SpatialValidateRefsResult>(() => {
        // Intentionally never resolves.
      }),
  };
  const bridge = createSpatialFactsBridge({
    port: hanging,
    binding: makeBinding({ providerId }),
  });
  await rejectsWithCode(
    bridge.validateRefs(
      {
        scope,
        dependencies: [
          { kind: "partition", id: "p:0:0", version: "pv:1" },
        ],
        timeoutMs: 5,
      },
      makeContext(scope),
    ),
    "timeout",
    "caller validation deadline",
  );

  const hangingDescribe: SpatialFactsPort = {
    ...port,
    describe: () => new Promise<never>(() => {}),
  };
  await rejectsWithCode(
    createSpatialFactsBridge({
      port: hangingDescribe,
      binding: makeBinding({ providerId }),
    }).describe({ scope, timeoutMs: 5 }, makeContext(scope)),
    "timeout",
    "caller describe deadline",
  );
});

test("all three fake providers satisfy the shared SpatialFactsPort contract", async () => {
  const gridProviderId = "spatial:grid";
  const gridFrameRef = resourceRef(
    gridProviderId,
    "spatial-frame",
    "frame-1",
    "f1",
  );
  const gridPort = createFakeGridProvider({
    providerId: gridProviderId,
    cells: { "0,0": "occupied" },
  });
  const gridScope = makeScope({
    providerId: gridProviderId,
    spaceId: gridPort.spaceId,
    representation: "grid-2d",
    frameRef: gridFrameRef,
  });

  const layeredProviderId = "spatial:layered";
  const layeredFrameRef = resourceRef(
    layeredProviderId,
    "spatial-frame",
    "floor-frame",
    "f1",
  );
  const layeredPort = createFakeLayeredProvider({
    providerId: layeredProviderId,
    floors: [{ spaceId: "floor-1", cells: { "0,0": "occupied" } }],
  });
  const layeredScope = makeScope({
    providerId: layeredProviderId,
    spaceId: "floor-1",
    representation: "layered",
    frameRef: layeredFrameRef,
  });

  const topologyProviderId = "spatial:topology";
  const topologyPort = createFakeTopologyProvider({
    providerId: topologyProviderId,
    nodes: ["A", "B"],
    edges: [{ id: "ab", from: "A", to: "B" }],
  });
  const topologyScope = makeScope({
    providerId: topologyProviderId,
    spaceId: topologyPort.spaceId,
    representation: "topology",
    frameRef: resourceRef(
      topologyProviderId,
      "spatial-frame",
      "graph-frame",
      "f1",
    ),
  });

  const fixtures: Array<{
    name: string;
    providerId: string;
    port: SpatialFactsPort;
    scope: SpatialScope;
    target: SpatialReadWindowQuery["target"];
    fields: SpatialReadWindowQuery["fields"];
    changeSubscription: boolean;
  }> = [
    {
      name: "grid-2d",
      providerId: gridProviderId,
      port: gridPort,
      scope: gridScope,
      target: metricTarget([0, 0], [0, 0], gridFrameRef),
      fields: ["occupancy", "material"],
      changeSubscription: true,
    },
    {
      name: "layered",
      providerId: layeredProviderId,
      port: layeredPort,
      scope: layeredScope,
      target: metricTarget([0, 0], [0, 0], layeredFrameRef),
      fields: ["occupancy"],
      changeSubscription: false,
    },
    {
      name: "topology",
      providerId: topologyProviderId,
      port: topologyPort,
      scope: topologyScope,
      target: {
        kind: "topology-neighborhood",
        seeds: ["A"],
        maxHops: 1,
      },
      fields: ["connectivity", "identity"],
      changeSubscription: false,
    },
  ];

  for (const fixture of fixtures) {
    const bridge = createSpatialFactsBridge({
      port: fixture.port,
      binding: makeBinding({ providerId: fixture.providerId }),
    });
    const context = makeContext(fixture.scope);
    const described = await bridge.describe({ scope: fixture.scope }, context);
    assert.equal(
      described.spaces[0]?.representation,
      fixture.scope.representation,
      fixture.name,
    );
    const result = await bridge.readWindow(
      readQuery(fixture.scope, fixture.target, readLimits(), fixture.fields),
      context,
    );
    assert.equal(
      spatialScopeKey(result.snapshot.scope),
      spatialScopeKey(fixture.scope),
      fixture.name,
    );
    assert.equal(
      result.snapshot.coverage.elementCount,
      result.snapshot.elements.length,
      fixture.name,
    );
    assert.ok(
      result.snapshot.elements.length <= readLimits().maxElements,
      fixture.name,
    );
    const dependencies = result.snapshot.partitions
      .slice(0, 1)
      .map((partition) => ({
        kind: "partition" as const,
        id: partition.partitionId,
        version: partition.version,
      }));
    const validation = await bridge.validateRefs(
      { scope: fixture.scope, dependencies },
      context,
    );
    assert.equal(validation.results.length, dependencies.length, fixture.name);
    const aborted = new AbortController();
    aborted.abort();
    await rejectsWithCode(
      bridge.readWindow(
        readQuery(fixture.scope, fixture.target, readLimits(), fixture.fields),
        makeContext(fixture.scope, aborted.signal),
      ),
      "cancelled",
      `${fixture.name} cancellation`,
    );
    if (fixture.changeSubscription) {
      const subscription = await bridge.subscribeChanges(
        () => {},
        context,
      );
      await subscription.close();
    } else {
      await rejectsWithCode(
        bridge.subscribeChanges(() => {}, context),
        "unsupported_operation",
        `${fixture.name} subscription`,
      );
    }
  }
});

test("S1 baseline records bounded snapshot bytes, elements and version conflict", async (t) => {
  const providerId = "spatial:baseline";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const port = createFakeGridProvider({
    providerId,
    bounds: { minX: 0, minY: 0, maxX: 15, maxY: 15 },
    cells: { "0,0": "occupied", "1,1": "empty" },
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
  const started = performance.now();
  const result = await bridge.readWindow(
    readQuery(
      scope,
      metricTarget([0, 0], [15, 15], frameRef),
      readLimits({ maxElements: 256, maxPartitions: 16 }),
    ),
    makeContext(scope),
  );
  const elapsedMs = performance.now() - started;
  const bytes = Buffer.byteLength(JSON.stringify(result.snapshot), "utf8");
  t.diagnostic(
    `baseline elements=${result.snapshot.elements.length} bytes=${bytes} elapsedMs=${elapsedMs.toFixed(2)}`,
  );
  assert.ok(result.snapshot.elements.length <= 256);
  assert.ok(bytes <= readLimits().maxSnapshotBytes);
  assert.ok(elapsedMs >= 0);

  const partition = result.snapshot.partitions[0];
  assert.ok(partition !== undefined);
  port.mutateCell(0, 0, "empty");
  const validation = await bridge.validateRefs(
    {
      scope,
      dependencies: [
        {
          kind: "partition",
          id: partition.partitionId,
          version: partition.version,
        },
      ],
    },
    makeContext(scope),
  );
  assert.equal(validation.results[0]?.status, "changed");
});

test("derived read limits never exceed the analysis budget", () => {
  const frameRef = resourceRef("spatial:test", "spatial-frame", "f", "1");
  const target = metricTarget([0, 0], [0, 0], frameRef);
  const limits = deriveSpatialReadLimits({
    ...SPATIAL_DEFAULT_LIMITS,
    maxElements: 10,
    maxPartitions: 5,
    maxSnapshotBytes: 1_024,
    maxResultBytes: 2_048,
    remainingWallTimeMs: 100,
  });
  assert.equal(limits.maxElements, 10);
  assert.equal(limits.maxPartitions, 5);
  assert.equal(limits.maxSnapshotBytes, 1_024);
  assert.equal(limits.maxResultBytes, 2_048);
  assert.equal(limits.timeoutMs, 100);
  const topology = deriveSpatialReadLimits({
    ...SPATIAL_DEFAULT_LIMITS,
    remainingWallTimeMs: 60_000,
  });
  assert.equal(topology.timeoutMs, 5_000);
});

test("bridge preserves cross-bundle DomainProviderError code and message instead of masking them", async () => {
  class SeparateBundleDomainProviderError extends Error {
    readonly code: string;
    readonly retryable: boolean;
    constructor(code: string, message: string, retryable = false) {
      super(message);
      this.name = "DomainProviderError";
      this.code = code;
      this.retryable = retryable;
    }
  }
  const { providerId, frameRef, scope } = gridFixture();
  const binding = makeBinding({ providerId });
  const failingPort: SpatialFactsPort = {
    async describe() {
      throw new SeparateBundleDomainProviderError(
        "provider_unavailable",
        "spatial memory is not initialized",
        true,
      );
    },
    async readWindow() {
      throw new SeparateBundleDomainProviderError(
        "permission_denied",
        "spatial scope does not match the trusted world binding",
        false,
      );
    },
    async validateRefs() {
      throw new Error("unexpected raw error");
    },
  };
  const bridge = createSpatialFactsBridge({ port: failingPort, binding });

  await assert.rejects(
    bridge.describe({ scope }, makeContext(scope)),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "provider_unavailable" &&
      error.message === "spatial memory is not initialized" &&
      error.retryable === true,
    "cross-bundle provider_unavailable preserves exact message",
  );
  await assert.rejects(
    bridge.readWindow(
      readQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
      makeContext(scope),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "permission_denied" &&
      error.message === "spatial scope does not match the trusted world binding" &&
      error.retryable === false,
    "cross-bundle permission_denied preserves exact code and message",
  );
  await assert.rejects(
    bridge.validateRefs(
      {
        scope,
        dependencies: [{ kind: "partition", id: "p-0", version: "v1" }],
      },
      makeContext(scope),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "provider_unavailable" &&
      error.message === "spatial facts backend failed",
    "unrecognized raw errors still map to provider_unavailable",
  );
});

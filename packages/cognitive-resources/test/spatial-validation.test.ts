import test from "node:test";
import assert from "node:assert/strict";

import {
  isDomainProviderError,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_DEFAULT_LIMITS,
  boundsFrameRef,
  createSpatialProviderIdentity,
  emptySpatialDiagnostics,
  expectedAxisCount,
  isMetricFrame,
  parseSpatialBounds,
  parseSpatialBounds2,
  parseSpatialBounds3,
  parseSpatialCallContext,
  parseSpatialDescribeQuery,
  parseSpatialEntityRef,
  parseSpatialFrame,
  parseSpatialProjectionRef,
  parseSpatialQuery,
  parseSpatialReadLimits,
  parseSpatialReadTarget,
  parseSpatialReadWindowQuery,
  parseSpatialScope,
  parseSpatialValidateRefsQuery,
  parseSpatialWorkLimits,
  spatialScopeKey,
  assertSpatialBinding,
  type SpatialCoverage,
  type SpatialScope,
  type SpatialWindowSnapshot,
} from "@ludensagent/cognitive-resources/spatial";
import {
  parseSpatialAnchorFact,
  parseSpatialAnchorSearchResult,
  parseSpatialBoundarySpan,
  parseSpatialChangeBatch,
  parseSpatialDescribeResult,
  parseSpatialElementFact,
  parseSpatialObservedInterface,
  parseSpatialOperationCapability,
  parseSpatialReadWindowResult,
  parseSpatialRefValidation,
  parseSpatialValidateRefsResult,
  parseSpatialWindowSnapshot,
} from "@ludensagent/cognitive-resources/spatial/validation";

const frameRef: ResourceRef = {
  providerId: "spatial:test",
  resourceType: "spatial-frame",
  resourceId: "frame-1",
  revision: "f1",
};

const scope: SpatialScope = {
  worldId: "world-1",
  generation: "gen-1",
  spaceId: "space-1",
  representation: "grid-2d",
  frameRef,
  sourceProviderId: "spatial:test",
  sourceEpoch: "epoch-1",
  worldKey: "world-key-1",
  gameId: "test-game",
  sourceId: "source-1",
  adapterId: "adapter:test",
  packageId: "package:test",
  environmentBindingId: "envbind:sha256:test",
  environmentRevision: "r1",
};

function invalid(error: unknown): boolean {
  return isDomainProviderError(error) && error.code === "invalid_input";
}

function degraded(error: unknown): boolean {
  return (
    isDomainProviderError(error) &&
    error.code === "provider_degraded" &&
    error.details?.kind === "provider_invalid_result"
  );
}

function coverage(
  overrides: Partial<SpatialCoverage> = {},
): SpatialCoverage {
  return {
    requestedExtent: "bounds-2d:0,0:1,1",
    readExtent: "bounds-2d:0,0:1,1",
    elementCount: 0,
    observedEmpty: 0,
    observedOccupied: 0,
    observedPresent: 0,
    unknown: 0,
    notResident: 0,
    unreadable: 0,
    unscanned: 0,
    partitionsRead: 0,
    gaps: [],
    complete: true,
    ...overrides,
  };
}

function snapshot(): SpatialWindowSnapshot {
  return {
    scope,
    revision: "r1",
    sourceEpoch: "epoch-1",
    elements: [],
    partitions: [],
    interfaces: [],
    coverage: coverage(),
    truncated: false,
    observedAt: 1,
    recordedAt: 2,
  };
}

const diagnostics = emptySpatialDiagnostics();

test("frame and identity helpers describe metric and topology limits", () => {
  const frame2d = parseSpatialFrame({
    kind: "metric-2d",
    axes: [
      { name: "x", unit: "tile", direction: "+x" },
      { name: "y", direction: "-y" },
    ],
    unit: "tile",
    origin: [0, 0],
    resolution: [1, 2],
    orientation: "screen",
    up: "-y",
    revision: "f2",
    accuracy: 0.5,
    transforms: [
      {
        targetFrameRef: frameRef,
        transformRef: {
          providerId: "spatial:test",
          resourceType: "spatial-frame-transform",
          resourceId: "transform-1",
          revision: "t1",
        },
        kind: "rigid",
        revision: "t1",
        accuracy: 0.25,
      },
    ],
  });
  assert.equal(frame2d.axes.length, 2);
  assert.deepEqual(frame2d.origin, [0, 0]);
  assert.deepEqual(frame2d.resolution, [1, 2]);
  assert.equal(frame2d.accuracy, 0.5);
  assert.equal(frame2d.transforms?.[0]?.kind, "rigid");
  assert.equal(isMetricFrame(frame2d), true);

  const frame3d = parseSpatialFrame({
    kind: "metric-3d",
    axes: [{ name: "x" }, { name: "y" }, { name: "z" }],
    resolution: 2,
  });
  assert.equal(frame3d.axes.length, 3);
  assert.equal(expectedAxisCount("metric-3d"), 3);
  assert.equal(expectedAxisCount("metric-2d"), 2);
  assert.equal(expectedAxisCount("topology"), 0);

  const topology = parseSpatialFrame({ kind: "topology", axes: [] });
  assert.equal(isMetricFrame(topology), false);

  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        resolution: [1],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        resolution: [1, 0],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        resolution: 0,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        up: "north",
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        accuracy: -1,
      }),
    invalid,
  );
  assert.throws(() => parseSpatialFrame({ kind: "metric-2d", axes: [] }), invalid);
  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        transforms: [
          {
            targetFrameRef: frameRef,
            transformRef: frameRef,
            kind: "teleport",
          },
        ],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        transforms: [
          {
            targetFrameRef: frameRef,
            transformRef: frameRef,
            kind: "rigid",
            accuracy: -1,
          },
        ],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialFrame({
        kind: "metric-2d",
        axes: [{ name: "x" }, { name: "y" }],
        transforms: Array.from({ length: 33 }, () => ({
          targetFrameRef: frameRef,
          transformRef: frameRef,
          kind: "rigid" as const,
        })),
      }),
    invalid,
  );

  assert.throws(
    () =>
      parseSpatialScope({
        ...scope,
        adapterId: "",
      }),
    invalid,
  );
  const frames = parseSpatialBounds2({
    kind: "bounds-2d",
    frameRef,
    min: [0, 0],
    max: [1, 1],
  });
  const volume = parseSpatialBounds3({
    kind: "bounds-3d",
    frameRef,
    min: [0, 0, 0],
    max: [1, 1, 1],
  });
  assert.equal(boundsFrameRef(frames).resourceId, "frame-1");
  assert.equal(boundsFrameRef(volume).resourceId, "frame-1");
  assert.equal(spatialScopeKey(scope).includes("space-1"), true);
  assert.throws(
    () =>
      parseSpatialBounds2({
        kind: "bounds-3d",
        frameRef,
        min: [0, 0],
        max: [1, 1],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialBounds3({
        kind: "bounds-2d",
        frameRef,
        min: [0, 0],
        max: [1, 1],
      }),
    invalid,
  );
});

test("binding verification checks every trusted optional identity", () => {
  const binding = {
    worldId: "world-1",
    generation: "gen-1",
    sourceProviderId: "spatial:test",
    sourceEpoch: "epoch-1",
    worldKey: "world-key-1",
    gameId: "test-game",
    sourceId: "source-1",
    adapterId: "adapter:test",
    packageId: "package:test",
    environmentBindingId: "envbind:sha256:test",
    environmentRevision: "r1",
  };
  assert.doesNotThrow(() => assertSpatialBinding(scope, binding));
  assert.throws(
    () =>
      assertSpatialBinding(
        { ...scope, sourceProviderId: "spatial:other" },
        binding,
      ),
    (error: unknown) =>
      isDomainProviderError(error) && error.code === "permission_denied",
    "sourceProviderId",
  );
  const {
    adapterId: _adapter,
    ...scopeWithoutAdapter
  } = scope;
  assert.throws(
    () => assertSpatialBinding(scopeWithoutAdapter, binding),
    (error: unknown) =>
      isDomainProviderError(error) && error.code === "permission_denied",
    "a scope may not omit a declared identity",
  );
  const {
    worldKey: _worldKey,
    ...scopeWithoutWorldKey
  } = scope;
  assert.throws(
    () => assertSpatialBinding(scopeWithoutWorldKey, binding),
    (error: unknown) =>
      isDomainProviderError(error) && error.code === "permission_denied",
    "worldKey is distinct from worldId",
  );
  for (const field of [
    "adapterId",
    "packageId",
    "environmentBindingId",
  ] as const) {
    assert.throws(
      () =>
        assertSpatialBinding(
          { ...scope, [field]: "other" },
          binding,
        ),
      (error: unknown) =>
        isDomainProviderError(error) && error.code === "permission_denied",
      field,
    );
  }
  const identity = createSpatialProviderIdentity("spatial:test", "1", "0.2.0");
  assert.equal(identity.domain, "spatial");
  assert.equal(identity.providerId, "spatial:test");
});

test("work limits default, validate positives and stay bounded", () => {
  assert.equal(parseSpatialWorkLimits(undefined), SPATIAL_DEFAULT_LIMITS);
  assert.throws(
    () =>
      parseSpatialWorkLimits({
        ...SPATIAL_DEFAULT_LIMITS,
        remainingWallTimeMs: 0,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialWorkLimits({
        ...SPATIAL_DEFAULT_LIMITS,
        maxModelCalls: 99,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialWorkLimits({
        ...SPATIAL_DEFAULT_LIMITS,
        maxElements: -1,
      }),
    invalid,
  );
});

test("all spatial query operations parse with discriminated parameters", () => {
  const base = {
    scope,
    limits: SPATIAL_DEFAULT_LIMITS,
    evidenceUse: "last-known" as const,
    detail: "summary" as const,
  };
  const target = {
    kind: "topology-neighborhood" as const,
    seeds: ["a"],
    maxHops: 1,
  };
  const overview = parseSpatialQuery({
    ...base,
    operation: "overview",
    target,
    views: ["geometry", "topology"],
  });
  assert.equal(overview.operation, "overview");

  const inspect = parseSpatialQuery({
    ...base,
    operation: "inspect",
    ref: {
      providerId: "spatial:test",
      resourceType: "spatial-entity",
      resourceId: "entity-1",
      revision: "2",
    },
    fields: ["geometry"],
  });
  assert.equal(inspect.operation, "inspect");

  const relate = parseSpatialQuery({
    ...base,
    operation: "relate",
    target,
    other: target,
    relations: ["geometrically_connected", "reachable_under"],
    actorModelRef: frameRef,
  });
  assert.equal(relate.operation, "relate");

  const compare = parseSpatialQuery({
    ...base,
    operation: "compare",
    left: {
      providerId: "spatial:test",
      resourceType: "spatial-projection",
      resourceId: "p1",
    },
    right: {
      providerId: "spatial:test",
      resourceType: "spatial-projection",
      resourceId: "p2",
    },
  });
  assert.equal(compare.operation, "compare");

  const interpret = parseSpatialQuery({
    ...base,
    limits: { ...SPATIAL_DEFAULT_LIMITS, maxModelCalls: 1 },
    operation: "interpret",
    target,
    knowledgeScope: { type: "global" },
    maxModelCalls: 1,
  });
  assert.equal(interpret.operation, "interpret");
  assert.throws(
    () =>
      parseSpatialQuery({
        ...base,
        operation: "overview",
        target,
        views: ["geometry", "geometry"],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialQuery({
        ...base,
        operation: "interpret",
        target,
        knowledgeScope: { type: "global" },
        maxModelCalls: 5,
      }),
    invalid,
  );
  assert.throws(() => parseSpatialReadTarget({ kind: "unknown" }), invalid);
  assert.equal(
    parseSpatialReadTarget({
      kind: "object",
      objects: [frameRef],
      geometryDetail: "coarse",
    }).kind,
    "object",
  );
  assert.throws(
    () =>
      parseSpatialReadTarget({
        kind: "object",
        objects: [],
        geometryDetail: "coarse",
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadTarget({
        kind: "object",
        objects: [frameRef],
        geometryDetail: "exact",
      }),
    invalid,
  );
});

test("anchor result parsing preserves reported origins and freezes copied facts", () => {
  const anchors = [
    { id: "station-1", category: "station", label: "survey_datum", coordinates: [2, 64, 2], observedAt: 0, origin: "self_placed", stale: false },
    { id: "container-1", category: "container", label: "storage_unit", coordinates: [3, 64, 1], observedAt: 5, origin: "observed", stale: true, note: "last survey" },
    { id: "place-1", category: "place", label: "survey_marker", coordinates: [0, 64, -2], observedAt: 10 },
  ];
  const result = parseSpatialAnchorSearchResult({
    anchors,
    truncated: true,
    diagnostics: emptySpatialDiagnostics(),
  });
  assert.equal(result.truncated, true);
  assert.deepEqual(result.diagnostics, emptySpatialDiagnostics());
  assert.equal(Object.hasOwn(result, "totalMatched"), false);
  assert.equal(Object.hasOwn(result, "labelCounts"), false);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.anchors));
  assert.ok(Object.isFrozen(result.diagnostics.issues));
  for (const [index, expected] of anchors.entries()) {
    const parsed = result.anchors[index]!;
    assert.deepEqual(parsed, expected, expected.id);
    assert.notEqual(parsed, expected, expected.id);
    assert.notEqual(parsed.coordinates, expected.coordinates, expected.id);
    assert.ok(Object.isFrozen(parsed), expected.id);
    assert.ok(Object.isFrozen(parsed.coordinates), expected.id);
  }
});

test("anchor result parsing preserves optional match counts and their order", () => {
  const result = { anchors: [], truncated: true, diagnostics: emptySpatialDiagnostics() };
  const labelCounts = [
    { category: "resource", label: "survey_tile", count: 12 },
    { category: "place", label: "survey_marker", count: 5 },
  ];
  for (const [name, counts] of [
    ["both counts", { totalMatched: 17, labelCounts }],
    ["total only", { totalMatched: 0 }],
    ["label counts only", { labelCounts }],
    ["empty label counts", { labelCounts: [] }],
  ] as const) {
    assert.deepEqual(parseSpatialAnchorSearchResult({ ...result, ...counts }), { ...result, ...counts }, name);
  }
  const parsed = parseSpatialAnchorSearchResult({ ...result, labelCounts });
  assert.notEqual(parsed.labelCounts, labelCounts);
  assert.ok(Object.isFrozen(parsed.labelCounts));
  assert.notEqual(parsed.labelCounts?.[0], labelCounts[0]);
  assert.ok(Object.isFrozen(parsed.labelCounts?.[0]));
});

test("anchor parsers report malformed provider fields with their paths", () => {
  const anchor = {
    id: "station-1",
    category: "station",
    label: "survey_datum",
    coordinates: [2, 64, 2],
    observedAt: 0,
  };
  const result = { anchors: [anchor], truncated: false, diagnostics: emptySpatialDiagnostics() };
  const count = { category: "station", label: "survey_datum", count: 1 };
  for (const [overrides, field] of [
    [{ id: "" }, "id"],
    [{ category: "unknown" }, "category"],
    [{ label: 1 }, "label"],
    [{ coordinates: null }, "coordinates"],
    [{ coordinates: [1, Infinity, 3] }, "coordinates[1]"],
    [{ observedAt: -1 }, "observedAt"],
    [{ observedAt: Infinity }, "observedAt"],
    [{ stale: 1 }, "stale"],
    [{ origin: "inferred" }, "origin"],
    [{ origin: null }, "origin"],
    [{ note: 1 }, "note"],
    [{ unexpected: true }, "unexpected"],
  ] as const) {
    assert.throws(
      () => parseSpatialAnchorFact({ ...anchor, ...overrides }, "fact"),
      {
        code: "provider_degraded",
        details: { kind: "provider_invalid_result", field: `fact.${field}` },
      },
      `${field} = ${Object.values(overrides)[0]}`,
    );
  }
  assert.throws(() => parseSpatialAnchorSearchResult(null), {
    code: "provider_degraded",
    details: { kind: "provider_invalid_result", field: "result" },
  });
  for (const [name, field, overrides] of [
    ["missing anchors", "anchors", { anchors: null }],
    ["invalid origin", "anchors[0].origin", { anchors: [{ ...anchor, origin: "inferred" }] }],
    ["missing truncated flag", "truncated", { truncated: undefined }],
    ["invalid diagnostics", "diagnostics.truncated", { diagnostics: { ...result.diagnostics, truncated: "no" } }],
    ["unknown result key", "unexpected", { unexpected: true }],
    ["negative total", "totalMatched", { totalMatched: -1 }],
    ["fractional total", "totalMatched", { totalMatched: 1.5 }],
    ["unsafe total", "totalMatched", { totalMatched: Number.MAX_SAFE_INTEGER + 1 }],
    ["total smaller than returned rows", "totalMatched", { totalMatched: 0 }],
    ["non-array counts", "labelCounts", { labelCounts: count }],
    ["too many counts", "labelCounts", { labelCounts: Array.from({ length: 65 }, () => count) }],
    ["non-object item", "labelCounts[0]", { labelCounts: [null] }],
    ["unknown item key", "labelCounts[0].unexpected", { labelCounts: [{ ...count, unexpected: true }] }],
    ["unknown category", "labelCounts[0].category", { labelCounts: [{ ...count, category: "unknown" }] }],
    ["empty label", "labelCounts[0].label", { labelCounts: [{ ...count, label: "" }] }],
    ["zero count", "labelCounts[0].count", { labelCounts: [{ ...count, count: 0 }] }],
    ["negative count", "labelCounts[0].count", { labelCounts: [{ ...count, count: -1 }] }],
    ["fractional count", "labelCounts[0].count", { labelCounts: [{ ...count, count: 1.5 }] }],
    ["unsafe count", "labelCounts[0].count", { labelCounts: [{ ...count, count: Number.MAX_SAFE_INTEGER + 1 }] }],
  ] as const) {
    assert.throws(
      () => parseSpatialAnchorSearchResult({ ...result, ...overrides }),
      {
        code: "provider_degraded",
        details: { kind: "provider_invalid_result", field: `result.${field}` },
      },
      name,
    );
  }
});

test("provider output parsers accept complete snapshots and reject malformed ones", () => {
  const parsed = parseSpatialWindowSnapshot({
    ...snapshot(),
    elements: [
      {
        partitionId: "p:0:0",
        coordinates: [0, 0],
        state: "present",
        material: "stone",
        version: "c1",
        height: 12.5,
        nativeKind: "actor",
        bounds: {
          kind: "bounds-2d",
          frameRef,
          min: [0, 0],
          max: [1, 1],
        },
      },
    ],
    partitions: [
      {
        partitionId: "p:0:0",
        version: "pv:1",
        state: "read",
        elementCount: 1,
        detail: "ok",
      },
    ],
    interfaces: [
      {
        id: "i1",
        kind: "transition-link",
        partitionId: "p:0:0",
        direction: "forward",
        spans: [{ axis: 0, offset: 1, from: 0, to: 2 }],
        targetSpaceId: "space-2",
        targetPartitionId: "p:1:0",
        connectionDirection: "forward",
        conditions: ["one-way"],
        version: "iv1",
        evidence: [
          {
            id: "e1",
            source: frameRef,
            relation: "supports",
            excerpt: "segment",
          },
        ],
      },
    ],
    coverage: coverage({
      gaps: [
        {
          reason: "budget-truncated",
          dependency: {
            kind: "partition",
            id: "p:0:0",
            version: "pv:1",
            spaceId: "space-1",
            partitionId: "p:0:0",
          },
          elementCount: 2,
          detail: "cut",
        },
      ],
    }),
  });
  assert.equal(parsed.elements[0]?.state, "present");
  assert.equal(parsed.elements[0]?.height, 12.5);
  assert.equal(parsed.elements[0]?.nativeKind, "actor");
  assert.equal(parsed.elements[0]?.bounds?.kind, "bounds-2d");
  assert.equal(parsed.interfaces[0]?.conditions?.[0], "one-way");
  assert.equal(parsed.interfaces[0]?.connectionDirection, "forward");

  assert.equal(
    parseSpatialElementFact({
      partitionId: "p",
      coordinates: [],
      state: "unknown",
    }).state,
    "unknown",
  );
  assert.equal(
    parseSpatialObservedInterface({
      id: "i",
      kind: "opening",
      partitionId: "p",
      direction: "max-x",
      spans: [],
    }).kind,
    "opening",
  );
  assert.equal(
    parseSpatialRefValidation({
      dependency: { kind: "space", id: "space-1", version: "epoch-1" },
      status: "unchanged",
      observedVersion: "epoch-1",
      detail: "ok",
    }).status,
    "unchanged",
  );
  assert.equal(
    parseSpatialOperationCapability({
      operationId: "spatial.read.grid-window/v1",
      contractVersion: "1",
      representations: ["grid-2d"],
      fields: ["occupancy"],
      supportsSnapshotConsistency: true,
      supportsVersionValidation: true,
      maxElements: 10,
      maxPartitions: 2,
      maxSnapshotBytes: 100,
      precision: "cell",
      geometryPredicates: ["bounds", "intersects"],
    }).maxElements,
    10,
  );
  assert.equal(
    parseSpatialDescribeResult({
      providerId: "spatial:test",
      spaces: [],
      diagnostics: undefined,
    }).spaces.length,
    0,
  );
  assert.equal(
    parseSpatialValidateRefsResult({
      referenceEpoch: "epoch-1",
      results: [],
      diagnostics: undefined,
    }).results.length,
    0,
  );
  assert.equal(
    parseSpatialChangeBatch({
      scope,
      sourceEpoch: "epoch-1",
      sequence: "1",
      changes: [{ kind: "partition", id: "p", version: "v", spaceId: "s" }],
    }).changes.length,
    1,
  );
  assert.equal(
    parseSpatialReadWindowResult({
      snapshot: snapshot(),
      diagnostics,
    }).snapshot.revision,
    "r1",
  );

  const malformed: Array<{ name: string; run: () => unknown }> = [
    { name: "snapshot", run: () => parseSpatialWindowSnapshot(null) },
    {
      name: "snapshot unknown field",
      run: () => parseSpatialWindowSnapshot({ ...snapshot(), extra: true }),
    },
    {
      name: "element state",
      run: () =>
        parseSpatialElementFact({
          partitionId: "p",
          coordinates: [0],
          state: "open",
        }),
    },
    {
      name: "partition state",
      run: () =>
        parseSpatialWindowSnapshot({
          ...snapshot(),
          partitions: [
            {
              partitionId: "p",
              version: "v",
              state: "maybe",
              elementCount: 0,
            },
          ],
        }),
    },
    {
      name: "interface kind",
      run: () =>
        parseSpatialObservedInterface({
          id: "i",
          kind: "hole",
          partitionId: "p",
          direction: "x",
          spans: [],
        }),
    },
    {
      name: "coverage reason",
      run: () =>
        parseSpatialWindowSnapshot({
          ...snapshot(),
          coverage: coverage({
            gaps: [{ reason: "lost" } as never],
          }),
        }),
    },
    {
      name: "diagnostics completeness",
      run: () =>
        parseSpatialReadWindowResult({
          snapshot: snapshot(),
          diagnostics: {
            ...diagnostics,
            completeness: "maybe",
          } as never,
        }),
    },
    {
      name: "diagnostics issue",
      run: () =>
        parseSpatialReadWindowResult({
          snapshot: snapshot(),
          diagnostics: {
            ...diagnostics,
            issues: [
              {
                providerId: "p",
                code: "c",
                retryable: "yes",
                message: "m",
              },
            ],
          } as never,
        }),
    },
    {
      name: "ref status",
      run: () =>
        parseSpatialRefValidation({
          dependency: { kind: "space", id: "s" },
          status: "maybe",
        }),
    },
    {
      name: "change kind",
      run: () =>
        parseSpatialChangeBatch({
          scope,
          sourceEpoch: "epoch-1",
          changes: [{ kind: "unknown", id: "p" }],
        }),
    },
    {
      name: "describe space",
      run: () =>
        parseSpatialDescribeResult({
          providerId: "p",
          spaces: [{ spaceId: "s" }],
          diagnostics,
        }),
    },
    {
      name: "provider scope",
      run: () =>
        parseSpatialWindowSnapshot({
          ...snapshot(),
          scope: { worldId: "w" },
        }),
    },
    {
      name: "provider frame",
      run: () =>
        parseSpatialDescribeResult({
          providerId: "p",
          spaces: [
            {
              spaceId: "s",
              representation: "grid-2d",
              frame: { kind: "metric-2d", axes: [{ name: "x" }] },
              capabilities: [],
              changeSubscription: false,
              limitations: [],
            },
          ],
          diagnostics,
        }),
    },
    {
      name: "provider bounds",
      run: () =>
        parseSpatialDescribeResult({
          providerId: "p",
          spaces: [
            {
              spaceId: "s",
              representation: "grid-2d",
              frame: { kind: "metric-2d", axes: [{ name: "x" }, { name: "y" }] },
              bounds: {
                kind: "bounds-2d",
                frameRef,
                min: [0, 0],
                max: [1, 1, 1],
              },
              capabilities: [],
              changeSubscription: false,
              limitations: [],
            },
          ],
          diagnostics,
        }),
    },
    {
      name: "provider evidence",
      run: () =>
        parseSpatialObservedInterface({
          id: "i",
          kind: "opening",
          partitionId: "p",
          direction: "max-x",
          spans: [],
          evidence: [{ id: "e", source: {}, relation: "supports" }],
        }),
    },
    {
      name: "provider dependency",
      run: () =>
        parseSpatialRefValidation({
          dependency: { kind: "near", id: "x" },
          status: "unchanged",
        }),
    },
    {
      name: "provider non-domain failure",
      run: () => {
        const hostile = new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new TypeError("hostile backend object");
            },
          },
        );
        return parseSpatialWindowSnapshot({
          ...snapshot(),
          scope: hostile,
        });
      },
    },
    {
      name: "diagnostics unknown field",
      run: () =>
        parseSpatialReadWindowResult({
          snapshot: snapshot(),
          diagnostics: { ...diagnostics, unexpected: true },
        }),
    },
    {
      name: "diagnostics issue cap",
      run: () =>
        parseSpatialReadWindowResult({
          snapshot: snapshot(),
          diagnostics: {
            ...diagnostics,
            issues: Array.from({ length: 65 }, () => ({
              providerId: "p",
              code: "c",
              retryable: false,
              message: "m",
            })),
          },
        }),
    },
    {
      name: "capability representations must be non-empty",
      run: () =>
        parseSpatialOperationCapability({
          operationId: "op",
          contractVersion: "1",
          representations: [],
          fields: ["occupancy"],
          supportsSnapshotConsistency: true,
          supportsVersionValidation: true,
        }),
    },
    {
      name: "capability fields must be unique",
      run: () =>
        parseSpatialOperationCapability({
          operationId: "op",
          contractVersion: "1",
          representations: ["grid-2d"],
          fields: ["occupancy", "occupancy"],
          supportsSnapshotConsistency: true,
          supportsVersionValidation: true,
        }),
    },
  ];
  for (const entry of malformed) {
    assert.throws(entry.run, degraded, entry.name);
  }
});

test("bounds dispatch, topology seeds and read limits enforce their invariants", () => {
  assert.equal(
    parseSpatialBounds({
      kind: "bounds-2d",
      frameRef,
      min: [0, 0],
      max: [1, 1],
    }).kind,
    "bounds-2d",
  );
  assert.equal(
    parseSpatialBounds({
      kind: "bounds-3d",
      frameRef,
      min: [0, 0, 0],
      max: [1, 1, 1],
    }).kind,
    "bounds-3d",
  );
  assert.throws(
    () =>
      parseSpatialBounds({
        kind: "bounds-4d",
        frameRef,
        min: [],
        max: [],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadTarget({
        kind: "topology-neighborhood",
        seeds: [],
        maxHops: 1,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadLimits({
        maxElements: 0,
        maxPartitions: 1,
        maxSnapshotBytes: 1,
        maxResultBytes: 1,
        timeoutMs: 1,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadLimits({
        maxElements: 1,
        maxPartitions: 1,
        maxSnapshotBytes: 0,
        maxResultBytes: 1,
        timeoutMs: 1,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialValidateRefsQuery({
        scope,
        dependencies: [],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadWindowQuery({
        scope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-2d",
            frameRef,
            min: [0, 0],
            max: [1_025, 0],
          },
        },
        fields: ["occupancy"],
        limits: {
          maxElements: 16,
          maxPartitions: 4,
          maxSnapshotBytes: 1_000,
          maxResultBytes: 1_000,
          timeoutMs: 100,
        },
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadWindowQuery({
        scope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-2d",
            frameRef: { ...frameRef, resourceId: "other-frame" },
            min: [0, 0],
            max: [1, 1],
          },
        },
        fields: ["occupancy"],
        limits: {
          maxElements: 16,
          maxPartitions: 4,
          maxSnapshotBytes: 1_000,
          maxResultBytes: 1_000,
          timeoutMs: 100,
        },
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialProjectionRef({
        ...frameRef,
        resourceType: "spatial-entity",
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialEntityRef({
        ...frameRef,
        resourceType: "spatial-projection",
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialChangeBatch({
        scope,
        sourceEpoch: "epoch-1",
        changes: Array.from({ length: 4_097 }, (_entry, index) => ({
          kind: "partition" as const,
          id: `p${index}`,
        })),
      }),
    degraded,
  );
});

test("nested parser guards reject non-plain, sparse and malformed values", () => {
  const nonPlain = Object.assign(Object.create({ inherited: true }), scope);
  assert.throws(() => parseSpatialScope(nonPlain), invalid);
  const withSymbol = { ...scope, [Symbol("hidden")]: true };
  assert.throws(() => parseSpatialScope(withSymbol), invalid);
  assert.throws(
    () =>
      parseSpatialReadTarget({
        kind: "topology-neighborhood",
        seeds: ["a"],
        maxHops: 0,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadTarget({
        kind: "topology-neighborhood",
        seeds: ["a"],
        maxHops: 65,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialElementFact({
        partitionId: "p",
        coordinates: ["x"],
        state: "empty",
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialOperationCapability({
        operationId: "op",
        contractVersion: "1",
        representations: ["grid-2d"],
        fields: ["occupancy"],
        supportsSnapshotConsistency: "yes",
        supportsVersionValidation: true,
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialDescribeResult({
        providerId: "p",
        spaces: [
          {
            spaceId: "s",
            representation: "topology",
            frame: { kind: "topology", axes: [] },
            capabilities: [],
            changeSubscription: false,
            limitations: Array.from({ length: 33 }, () => "limit"),
          },
        ],
        diagnostics,
      }),
    degraded,
  );
  const sparse: unknown[] = new Array(2);
  sparse[0] = { kind: "space", id: "s" };
  assert.throws(
    () =>
      parseSpatialValidateRefsQuery({
        scope,
        dependencies: sparse,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialCallContext({
        scope: { type: "world", worldId: "world-1" },
        spatialScope: scope,
        signal: 42,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialCallContext({
        scope: { type: "world", worldId: "world-1" },
        spatialScope: scope,
        signal: {},
      }),
    invalid,
  );
  const symbolArray = ["geometry"];
  (symbolArray as unknown as Record<symbol, number>)[Symbol("x")] = 1;
  assert.throws(
    () =>
      parseSpatialQuery({
        operation: "overview",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "last-known",
        detail: "summary",
        target: { kind: "topology-neighborhood", seeds: ["a"], maxHops: 1 },
        views: symbolArray,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialQuery({
        operation: "overview",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "last-known",
        detail: "summary",
        target: { kind: "topology-neighborhood", seeds: ["a"], maxHops: 1 },
        views: [],
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialValidateRefsQuery({
        scope,
        dependencies: Array.from({ length: 2_049 }, () => ({
          kind: "space" as const,
          id: "s",
        })),
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialReadWindowResult({
        snapshot,
        diagnostics: {
          ...diagnostics,
          failedProviderIds: Array.from({ length: 65 }, () => "p"),
        },
      }),
    degraded,
  );
  assert.equal(
    parseSpatialValidateRefsQuery({
      scope,
      dependencies: [{ kind: "space", id: "s" }],
    }).dependencies.length,
    1,
  );
  assert.equal(
    parseSpatialValidateRefsQuery({
      scope,
      dependencies: [{ kind: "space", id: "s" }],
      timeoutMs: 25,
    }).timeoutMs,
    25,
  );
  assert.throws(
    () =>
      parseSpatialValidateRefsQuery({
        scope,
        dependencies: [{ kind: "space", id: "s" }],
        timeoutMs: 0,
      }),
    invalid,
  );
  assert.equal(
    parseSpatialDescribeQuery({ scope, timeoutMs: 25 }).timeoutMs,
    25,
  );
  assert.throws(
    () => parseSpatialDescribeQuery({ scope, timeoutMs: 0 }),
    invalid,
  );
  assert.equal(
    parseSpatialReadWindowResult({
      snapshot: snapshot(),
      diagnostics: undefined,
    }).snapshot.revision,
    "r1",
  );
  assert.equal(
    parseSpatialReadTarget({
      kind: "metric-window",
      bounds: {
        kind: "bounds-2d",
        frameRef,
        min: [0, 0],
        max: [1, 1],
      },
      halo: 0,
    }).kind,
    "metric-window",
  );
  assert.equal(
    parseSpatialEntityRef({
      ...frameRef,
      resourceType: "spatial-entity",
    }).resourceType,
    "spatial-entity",
  );
  assert.equal(
    parseSpatialChangeBatch({
      scope,
      sourceEpoch: "epoch-1",
      changes: [{ kind: "space", id: "space-1" }],
    }).sequence,
    undefined,
  );
  assert.equal(
    parseSpatialRefValidation({
      dependency: { kind: "space", id: "space-1" },
      status: "unverifiable",
    }).observedVersion,
    undefined,
  );
  assert.equal(
    parseSpatialOperationCapability({
      operationId: "spatial.read.grid-window/v1",
      contractVersion: "1",
      representations: ["grid-2d"],
      fields: ["occupancy"],
      supportsSnapshotConsistency: true,
      supportsVersionValidation: false,
    }).maxElements,
    undefined,
  );
  assert.equal(
    parseSpatialWindowSnapshot({
      ...snapshot(),
      coverage: {
        ...coverage(),
        readExtent: undefined,
        gaps: [{ reason: "unobserved" }],
      },
      observedAt: undefined,
      recordedAt: undefined,
    }).coverage.readExtent,
    undefined,
  );
  assert.equal(
    parseSpatialReadWindowResult({
      snapshot: snapshot(),
      diagnostics: {
        ...diagnostics,
        nextCursor: "next",
      },
    }).diagnostics.nextCursor,
    "next",
  );
  assert.throws(
    () =>
      parseSpatialReadLimits({
        maxElements: 1,
        maxPartitions: 1,
        maxSnapshotBytes: 1,
        maxResultBytes: 1,
        timeoutMs: 0,
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialDescribeResult({
        providerId: "p",
        spaces: Array.from({ length: 65 }, (_entry, index) => ({
          spaceId: `s${index}`,
          representation: "topology" as const,
          frame: { kind: "topology" as const, axes: [] },
          capabilities: [],
          changeSubscription: false,
          limitations: [],
        })),
        diagnostics,
      }),
    degraded,
  );
});

test("element and partition budgets are rejected with invalid-result diagnostics", () => {
  assert.throws(
    () =>
      parseSpatialWindowSnapshot(
        {
          ...snapshot(),
          elements: [
            { partitionId: "p", coordinates: [0, 0], state: "empty" },
            { partitionId: "p", coordinates: [1, 0], state: "empty" },
          ],
        },
        "snapshot",
        { maxElements: 1, maxPartitions: 1 },
      ),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialWindowSnapshot(
        {
          ...snapshot(),
          partitions: [
            { partitionId: "a", version: "v", state: "read", elementCount: 0 },
            { partitionId: "b", version: "v", state: "read", elementCount: 0 },
          ],
        },
        "snapshot",
        { maxElements: 1, maxPartitions: 1 },
      ),
    degraded,
  );
});

test("representation-specific element facts validate values and reclassify provider errors", () => {
  const parsed = parseSpatialElementFact({
    partitionId: "p",
    coordinates: [1, 2],
    state: "empty",
    height: 3.5,
    nativeRef: frameRef,
    nativeKind: "door",
    bounds: {
      kind: "bounds-2d",
      frameRef,
      min: [0, 0],
      max: [1, 1],
    },
  });
  assert.equal(parsed.height, 3.5);
  assert.equal(parsed.nativeRef?.resourceId, "frame-1");
  assert.equal(parsed.nativeKind, "door");
  assert.deepEqual(parsed.bounds?.min, [0, 0]);

  assert.throws(
    () =>
      parseSpatialElementFact({
        partitionId: "p",
        coordinates: [],
        state: "empty",
        height: Number.NaN,
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialElementFact({
        partitionId: "p",
        coordinates: [],
        state: "empty",
        nativeRef: { providerId: "p" },
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialElementFact({
        partitionId: "p",
        coordinates: [],
        state: "empty",
        bounds: {
          kind: "bounds-2d",
          frameRef,
          min: [2, 0],
          max: [1, 1],
        },
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialObservedInterface({
        id: "i",
        kind: "opening",
        partitionId: "p",
        direction: "max-x",
        connectionDirection: "sideways",
        spans: [],
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialOperationCapability({
        operationId: "spatial.read.object-geometry/v1",
        contractVersion: "1",
        representations: ["native-geometry"],
        fields: ["identity", "geometry"],
        supportsSnapshotConsistency: true,
        supportsVersionValidation: true,
        geometryPredicates: Array.from({ length: 33 }, (_entry, index) => `p${index}`),
      }),
    degraded,
  );
  assert.equal(
    parseSpatialBoundarySpan({
      axis: 1,
      offset: 0,
      from: 0,
      to: 2,
      fixed: [3],
    }).fixed?.[0],
    3,
  );
  assert.throws(
    () =>
      parseSpatialBoundarySpan({
        axis: 2,
        offset: 0,
        from: 0,
        to: 2,
        fixed: [3],
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialBoundarySpan({
        axis: 0,
        offset: 0,
        from: 0,
        to: 2,
        fixed: [],
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialBoundarySpan({
        axis: 0,
        offset: 0,
        from: 0,
        to: 2,
        fixed: [0, 0, 0],
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialReadTarget({
        kind: "object",
        objects: Array.from({ length: 65 }, () => frameRef),
        geometryDetail: "coarse",
      }),
    invalid,
  );
  assert.throws(
    () =>
      parseSpatialWindowSnapshot({
        ...snapshot(),
        elements: [
          {
            partitionId: "p",
            coordinates: [],
            state: "present",
            bounds: {
              kind: "bounds-2d",
              frameRef: {
                ...frameRef,
                resourceId: "another-frame",
              },
              min: [0, 0],
              max: [1, 1],
            },
          },
        ],
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialWindowSnapshot({
        ...snapshot(),
        elements: [
          {
            partitionId: "p",
            coordinates: [0, 0, 0],
            state: "empty",
          },
        ],
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialWindowSnapshot({
        ...snapshot(),
        elements: [
          {
            partitionId: "p",
            coordinates: [],
            state: "empty",
          },
        ],
      }),
    degraded,
  );
  assert.throws(
    () =>
      parseSpatialWindowSnapshot({
        ...snapshot(),
        scope: { ...scope, representation: "layered" },
        elements: [
          { partitionId: "p", coordinates: [0, 0], state: "empty" },
          { partitionId: "p", coordinates: [0, 0, 0], state: "empty" },
        ],
      }),
    degraded,
  );
});

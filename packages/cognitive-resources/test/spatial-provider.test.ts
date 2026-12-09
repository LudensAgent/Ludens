import test from "node:test";
import assert from "node:assert/strict";

import {
  DomainProviderError,
  isDomainProviderError,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_DEFAULT_LIMITS,
  SpatialProjectionCache,
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  createSpatialInvalidationTracker,
  type SpatialFactsPort,
  type SpatialOverviewQuery,
  type SpatialQuery,
  type SpatialRelateQuery,
  type SpatialScope,
} from "@ludensagent/cognitive-resources/spatial";
import {
  createFakeGridProvider,
  createFakeLayeredProvider,
  createFakeTopologyProvider,
  emptyDiagnostics,
  makeBinding,
  makeContext,
  makeScope,
  metricFrame3D,
  resourceRef,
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

function rejectsCode(
  promise: Promise<unknown>,
  code: DomainProviderError["code"],
  label: string,
): Promise<void> {
  return assert.rejects(
    promise,
    (error: unknown) =>
      isDomainProviderError(error) && error.code === code,
    label,
  );
}

function gridFixture() {
  const providerId = "spatial:provider-grid";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const port = createFakeGridProvider({
    providerId,
    partitionSize: 4,
    bounds: { minX: 0, minY: 0, maxX: 7, maxY: 3 },
    cells: {
      "0,0": "empty",
      "1,0": "empty",
      "0,1": "occupied",
      "4,0": "empty",
    },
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
  return { providerId, frameRef, port, scope, bridge };
}

test("overview builds a bounded projection, caches it, and rebuilds after a change", async () => {
  const { frameRef, port, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge, clock: () => 1_000 });
  const context = makeContext(scope);
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));

  const first = await provider.query(query, context);
  assert.equal(first.completion, "complete");
  assert.equal(first.assessment, "undetermined");
  assert.ok(first.projection !== undefined);
  assert.equal(first.projection.views.includes("geometry"), true);
  assert.equal(first.projection.geometry?.freeRegions.length, 1);
  assert.equal(first.projection.geometry?.freeRegions[0]?.elementCount, 2);
  assert.equal(first.projection.topology?.nodes.length, 1);
  assert.equal(first.work.elementsRead, 4);
  assert.equal(first.diagnostics.completeness, "complete");
  assert.equal(first.refs[0]?.resourceType, "spatial-projection");

  const second = await provider.query(query, context);
  assert.equal(second.projection?.ref.resourceId, first.projection.ref.resourceId);
  assert.equal(second.work.elementsRead, 0);

  port.mutateCell(0, 0, "occupied");
  const third = await provider.query(query, context);
  assert.notEqual(
    third.projection?.ref.resourceId,
    first.projection.ref.resourceId,
  );
  assert.equal(third.work.elementsRead, 4);
});

test("inspect and exact read reject stale refs and never return changed content", async () => {
  const { frameRef, port, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const context = makeContext(scope);
  const result = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
    context,
  );
  const ref = result.projection!.ref;

  const inspected = await provider.query(
    {
      operation: "inspect",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "current-assessment",
      detail: "summary",
      ref,
      fields: ["geometry"],
    },
    context,
  );
  assert.equal(inspected.projection?.ref.resourceId, ref.resourceId);

  port.mutateCell(0, 0, "occupied");
  await rejectsCode(
    provider.query(
      {
        operation: "inspect",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "current-assessment",
        detail: "summary",
        ref,
        fields: ["geometry"],
      },
      context,
    ),
    "stale_reference",
    "inspect after change",
  );

  const nullRead = await provider.read(
    {
      providerId: ref.providerId,
      resourceType: "spatial-projection",
      resourceId: "missing",
    },
    context,
  );
  assert.equal(nullRead.value, null);

  const fresh = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
    context,
  );
  port.mutateCell(1, 0, "occupied");
  await rejectsCode(
    provider.read(fresh.projection!.ref, context),
    "stale_reference",
    "read after change",
  );
});

test("relate reports structural connections and keeps reachability undetermined", async () => {
  const providerId = "spatial:provider-topology";
  const frameRef = resourceRef(providerId, "spatial-frame", "graph-frame", "f1");
  const port = createFakeTopologyProvider({
    providerId,
    nodes: ["A", "B"],
    edges: [
      {
        id: "ab",
        from: "A",
        to: "B",
        direction: "forward",
        conditions: ["requires-key"],
      },
    ],
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "topology",
    frameRef,
  });
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const query: SpatialRelateQuery = {
    operation: "relate",
    scope,
    limits: SPATIAL_DEFAULT_LIMITS,
    evidenceUse: "current-assessment",
    detail: "summary",
    target: { kind: "topology-neighborhood", seeds: ["A"], maxHops: 1 },
    relations: ["transition_link", "reachable_under"],
  };
  const result = await provider.query(query, makeContext(scope));
  assert.equal(result.relations?.length, 1);
  assert.equal(result.relations?.[0]?.kind, "transition_link");
  assert.equal(result.relations?.[0]?.from, "A");
  assert.equal(result.relations?.[0]?.to, "B");
  assert.equal(result.assessment, "undetermined");
  assert.ok(
    result.informationNeeds?.some((need) => need.id === "need:actor-model"),
  );
  assert.equal(result.projection?.geometry, undefined);
});

test("unsupported representation/query pairs return explicit capability gaps", async () => {
  const { scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const result = await provider.query(
    overviewQuery(scope, {
      kind: "topology-neighborhood",
      seeds: ["A"],
      maxHops: 1,
    }),
    makeContext(scope),
  );
  assert.equal(result.completion, "unsupported");
  assert.equal(result.projection, undefined);
  assert.ok(
    result.diagnostics.issues.some(
      (issue) => issue.code === "spatial.unsupported",
    ),
  );
});

test("a persistent version conflict returns changed validity and is not cached", async () => {
  const { providerId, frameRef, port, scope, bridge } = gridFixture();
  const conflicting: SpatialFactsPort = {
    ...port,
    validateRefs: async (query, context) => {
      const result = await port.validateRefs(query, context);
      return {
        ...result,
        results: result.results.map((entry) =>
          entry.dependency.kind === "partition"
            ? { ...entry, status: "changed" as const }
            : entry,
        ),
      };
    },
  };
  const conflictBridge = createSpatialFactsBridge({
    port: conflicting,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({
    facts: conflictBridge,
  });
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));
  const first = await provider.query(query, makeContext(scope));
  assert.equal(first.completion, "partial");
  assert.equal(first.validity, "changed");
  assert.ok(first.partialReasons?.includes("version-conflict"));
  assert.ok(
    first.diagnostics.issues.some(
      (issue) => issue.code === "spatial.version-conflict",
    ),
  );
  const second = await provider.query(query, makeContext(scope));
  assert.equal(second.work.elementsRead, 4);
});

test("layered and voxel representations use their declared read capabilities", async () => {
  const layeredProviderId = "spatial:provider-layered";
  const layeredFrameRef = resourceRef(
    layeredProviderId,
    "spatial-frame",
    "floor-frame",
    "f1",
  );
  const layeredPort = createFakeLayeredProvider({
    providerId: layeredProviderId,
    floors: [{ spaceId: "floor-1", cells: { "0,0": "empty" } }],
  });
  const layeredScope = makeScope({
    providerId: layeredProviderId,
    spaceId: "floor-1",
    representation: "layered",
    frameRef: layeredFrameRef,
  });
  const layered = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port: layeredPort,
      binding: makeBinding({ providerId: layeredProviderId }),
    }),
  });
  const layeredResult = await layered.query(
    overviewQuery(
      layeredScope,
      metricTarget([0, 0], [0, 0], layeredFrameRef),
    ),
    makeContext(layeredScope),
  );
  assert.ok(layeredResult.projection?.geometry);

  const providerId = "spatial:provider-voxel";
  const frame = metricFrame3D();
  const frameRef = resourceRef(providerId, "spatial-frame", "voxel-frame", "f1");
  const scope = makeScope({
    providerId,
    spaceId: "space-voxel",
    representation: "voxel-3d",
    frameRef,
  });
  const elements = [
    { partitionId: "p0", coordinates: [0, 0, 0], state: "empty" as const },
    { partitionId: "p0", coordinates: [0, 1, 0], state: "occupied" as const },
    { partitionId: "p0", coordinates: [0, 2, 0], state: "empty" as const },
  ];
  const snapshot = {
    scope,
    revision: "v1",
    sourceEpoch: scope.sourceEpoch,
    elements,
    partitions: [
      { partitionId: "p0", version: "pv0", state: "read" as const, elementCount: 3 },
    ],
    interfaces: [],
    coverage: {
      requestedExtent: "bounds-3d:0,0,0:0,2,0",
      readExtent: "bounds-3d:0,0,0:0,2,0",
      elementCount: 3,
      observedEmpty: 2,
      observedOccupied: 1,
      observedPresent: 0,
      unknown: 0,
      notResident: 0,
      unreadable: 0,
      unscanned: 0,
      partitionsRead: 1,
      gaps: [],
      complete: true,
    },
    truncated: false,
    observedAt: 1,
    recordedAt: 1,
  };
  const voxelPort: SpatialFactsPort = {
    async describe() {
      return {
        providerId,
        spaces: [
          {
            spaceId: "space-voxel",
            representation: "voxel-3d",
            frame,
            capabilities: [
              {
                operationId: "spatial.read.voxel-window/v1",
                contractVersion: "1",
                representations: ["voxel-3d"],
                fields: ["occupancy", "material"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation: true,
              },
            ],
            changeSubscription: false,
            limitations: [],
          },
        ],
        diagnostics: emptyDiagnostics(),
      };
    },
    async readWindow() {
      return { snapshot, diagnostics: emptyDiagnostics() };
    },
    async validateRefs(query) {
      return {
        referenceEpoch: scope.sourceEpoch,
        results: query.dependencies.map((dependency) => ({
          dependency,
          status: "unchanged" as const,
        })),
        diagnostics: emptyDiagnostics(),
      };
    },
  };
  const voxel = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port: voxelPort,
      binding: makeBinding({ providerId }),
    }),
  });
  const voxelResult = await voxel.query(
    {
      operation: "overview",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "current-assessment",
      detail: "summary",
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef,
          min: [0, 0, 0],
          max: [0, 2, 0],
        },
      },
      views: ["geometry"],
    },
    makeContext(scope),
  );
  assert.equal(voxelResult.projection?.geometry?.freeRegions.length, 2);
});

test("context, description and capability mismatches stay explicit", async () => {
  const { providerId, frameRef, port, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const context = makeContext(scope);
  const target = metricTarget([0, 0], [0, 0], frameRef);

  const otherScope = {
    ...scope,
    spaceId: "other-space",
  };
  await rejectsCode(
    provider.query(overviewQuery(scope, target), makeContext(otherScope)),
    "permission_denied",
    "context mismatch",
  );

  const emptyDescription: SpatialFactsPort = {
    ...port,
    describe: async () => ({
      providerId,
      spaces: [],
      diagnostics: emptyDiagnostics(),
    }),
  };
  const missingSpace = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port: emptyDescription,
      binding: makeBinding({ providerId }),
    }),
  });
  const noSpace = await missingSpace.query(overviewQuery(scope, target), context);
  assert.equal(noSpace.completion, "unsupported");

  const noCapability: SpatialFactsPort = {
    ...port,
    describe: async (query, callContext) => {
      const described = await port.describe(query, callContext);
      return {
        ...described,
        spaces: described.spaces.map((space) => ({
          ...space,
          capabilities: [],
        })),
      };
    },
  };
  const missingCapability = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port: noCapability,
      binding: makeBinding({ providerId }),
    }),
  });
  const noCap = await missingCapability.query(
    overviewQuery(scope, target),
    context,
  );
  assert.equal(noCap.completion, "unsupported");
});

test("unverifiable dependencies and budget truncation stay visible", async () => {
  const { providerId, frameRef, port, scope, bridge } = gridFixture();
  const unverifiable: SpatialFactsPort = {
    ...port,
    validateRefs: async (query, context) => {
      const result = await port.validateRefs(query, context);
      return {
        ...result,
        results: result.results.map((entry) =>
          entry.dependency.kind === "partition"
            ? { ...entry, status: "unverifiable" as const }
            : entry,
        ),
      };
    },
  };
  const unverifiableProvider = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port: unverifiable,
      binding: makeBinding({ providerId }),
    }),
  });
  const unverified = await unverifiableProvider.query(
    overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    makeContext(scope),
  );
  assert.equal(unverified.validity, "unverifiable");
  assert.equal(unverified.completion, "partial");

  const provider = createSpatialCognitionProvider({ facts: bridge });
  const budget = await provider.query(
    {
      operation: "overview",
      scope,
      limits: { ...SPATIAL_DEFAULT_LIMITS, maxGraphNodes: 1 },
      evidenceUse: "current-assessment",
      detail: "summary",
      target: metricTarget([0, 0], [4, 0], frameRef),
      views: ["geometry"],
    },
    makeContext(scope),
  );
  assert.ok(budget.partialReasons?.includes("budget"));
  assert.ok(
    budget.diagnostics.issues.some(
      (issue) => issue.code === "spatial.budget-truncated",
    ),
  );
});

test("organization is supported while incomplete compare and interpret stay explicit", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const context = makeContext(scope);
  const organization = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef), [
      "organization",
    ]),
    context,
  );
  assert.equal(organization.completion, "complete");
  assert.deepEqual(organization.projection?.views, ["organization"]);
  assert.equal(organization.projection?.organization?.groups.length, 1);

  const compare = await provider.query(
    {
      operation: "compare",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "last-known",
      detail: "summary",
      left: {
        providerId: organization.projection!.ref.providerId,
        resourceType: "spatial-projection",
        resourceId: organization.projection!.ref.resourceId,
      },
    },
    context,
  );
  assert.equal(compare.completion, "partial");
  assert.equal(compare.comparison?.mode, "unavailable");
  assert.equal(compare.projection, undefined);

  const interpret = await provider.query(
    {
      operation: "interpret",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "current-assessment",
      detail: "summary",
      target: metricTarget([0, 0], [0, 0], frameRef),
      knowledgeScope: { type: "global" },
      maxModelCalls: 0,
    },
    context,
  );
  assert.equal(interpret.completion, "unsupported");
});

test("relate reports cross-window and organization gaps without fabricating relations", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const result = await provider.query(
    {
      operation: "relate",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "current-assessment",
      detail: "summary",
      target: metricTarget([0, 0], [1, 1], frameRef),
      other: metricTarget([4, 0], [5, 1], frameRef),
      relations: ["contains", "geometrically_connected"],
    },
    makeContext(scope),
  );
  assert.equal(result.completion, "partial");
  assert.ok(result.partialReasons?.includes("capability"));
  assert.equal(result.assessment, "undetermined");
  assert.ok(
    result.informationNeeds?.some((need) => need.id === "need:other-window"),
  );
  assert.ok(
    result.informationNeeds?.some((need) => need.id === "need:organization"),
  );
  assert.equal(result.relations?.length ?? 0, 0);
});

test("description cache is bounded across spaces", async () => {
  const providerId = "spatial:provider-descriptions";
  const frameRef = resourceRef(providerId, "spatial-frame", "floor-frame", "f1");
  const port = createFakeLayeredProvider({
    providerId,
    floors: [
      { spaceId: "floor-1", cells: { "0,0": "empty" } },
      { spaceId: "floor-2", cells: { "0,0": "empty" } },
    ],
  });
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({
    facts: bridge,
    maxDescriptionEntries: 1,
  });
  for (const spaceId of ["floor-1", "floor-2"]) {
    const scope = makeScope({
      providerId,
      spaceId,
      representation: "layered",
      frameRef,
    });
    const result = await provider.query(
      overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
      makeContext(scope),
    );
    assert.equal(result.completion, "complete");
  }
});

test("description TTL refreshes and a missing capability field is unsupported", async () => {
  let now = 1_000;
  let describes = 0;
  const { providerId, frameRef, port, scope } = gridFixture();
  const counting: SpatialFactsPort = {
    ...port,
    describe: async (query, context) => {
      describes += 1;
      return port.describe(query, context);
    },
  };
  const bridge = createSpatialFactsBridge({
    port: counting,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({
    facts: bridge,
    clock: () => now,
    descriptionTtlMs: 10,
  });
  const context = makeContext(scope);
  await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    context,
  );
  now += 20;
  await provider.query(
    overviewQuery(scope, metricTarget([1, 0], [1, 0], frameRef)),
    context,
  );
  assert.equal(describes, 2);

  const fieldLimited: SpatialFactsPort = {
    ...port,
    describe: async (query, callContext) => {
      const described = await port.describe(query, callContext);
      return {
        ...described,
        spaces: described.spaces.map((space) => ({
          ...space,
          capabilities: space.capabilities.map((capability) => ({
            ...capability,
            fields: capability.fields.filter((field) => field !== "material"),
          })),
        })),
      };
    },
  };
  const limitedProvider = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port: fieldLimited,
      binding: makeBinding({ providerId }),
    }),
  });
  const unsupported = await limitedProvider.query(
    overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    context,
  );
  assert.equal(unsupported.completion, "unsupported");
});

test("exact refs, entity refs, cancellation and close are bounded", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const context = makeContext(scope);
  const result = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    context,
  );
  const ref = result.projection!.ref;
  const read = await provider.read(ref, context);
  assert.equal(read.value?.ref.resourceId, ref.resourceId);
  const health = await provider.health();
  assert.equal(health.status, "healthy");
  await rejectsCode(
    provider.read({ ...ref, providerId: "other" }, context),
    "permission_denied",
    "provider mismatch",
  );
  await rejectsCode(
    provider.query(
      {
        operation: "inspect",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "current-assessment",
        detail: "summary",
        ref: { ...ref, providerId: "other" },
        fields: ["geometry"],
      },
      context,
    ),
    "permission_denied",
    "inspect provider mismatch",
  );
  await rejectsCode(
    provider.read({ ...ref, revision: "other" }, context),
    "stale_reference",
    "revision mismatch",
  );
  await rejectsCode(
    provider.query(
      {
        operation: "inspect",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "current-assessment",
        detail: "summary",
        ref: { ...ref, contentHash: "other" },
        fields: ["geometry"],
      },
      context,
    ),
    "stale_reference",
    "contentHash mismatch",
  );
  const entityRead = await provider.read(
    {
      providerId: ref.providerId,
      resourceType: "spatial-entity",
      resourceId: "missing",
    },
    context,
  );
  assert.equal(entityRead.value, null);
  await rejectsCode(
    provider.query(
      {
        operation: "inspect",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "current-assessment",
        detail: "summary",
        ref: {
          providerId: ref.providerId,
          resourceType: "spatial-entity",
          resourceId: "entity-1",
        },
        fields: ["geometry"],
      },
      context,
    ),
    "not_found",
    "entity inspect",
  );

  const aborted = new AbortController();
  aborted.abort();
  await rejectsCode(
    provider.query(
      overviewQuery(scope, metricTarget([1, 0], [1, 0], frameRef)),
      makeContext(scope, aborted.signal),
    ),
    "cancelled",
    "pre-aborted query",
  );

  await provider.close?.();
  await rejectsCode(
    provider.query(
      {
        operation: "inspect",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "current-assessment",
        detail: "summary",
        ref,
        fields: ["geometry"],
      },
      context,
    ),
    "not_found",
    "closed cache",
  );
});

test("cache delete, unknown invalidation, clear and byte eviction are safe", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const cache = new SpatialProjectionCache({
    maxEntries: 10,
    maxBytes: 6_000,
  });
  const provider = createSpatialCognitionProvider({ facts: bridge, cache });
  const context = makeContext(scope);
  await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    context,
  );
  await provider.query(
    overviewQuery(scope, metricTarget([4, 0], [4, 0], frameRef)),
    context,
  );
  assert.equal(cache.stats().entries, 1);
  assert.equal(cache.delete("missing"), undefined);
  assert.deepEqual(
    cache.invalidateDependency({ kind: "space", id: "missing" }),
    [],
  );
  cache.clear();
  assert.deepEqual(cache.stats(), { entries: 0, bytes: 0 });
});

test("projection cache is bounded and invalidates by dependency", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const cache = new SpatialProjectionCache({ maxEntries: 2 });
  const provider = createSpatialCognitionProvider({ facts: bridge, cache });
  const context = makeContext(scope);
  const first = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [0, 0], frameRef)),
    context,
  );
  const second = await provider.query(
    overviewQuery(scope, metricTarget([4, 0], [4, 0], frameRef)),
    context,
  );
  assert.equal(cache.stats().entries, 2);
  const partition = first.projection!.dependencies.find(
    (dependency) => dependency.kind === "partition",
  );
  assert.ok(partition !== undefined);
  const removed = cache.invalidateDependency(partition);
  assert.equal(removed.length, 1);
  assert.equal(cache.getById(first.projection!.ref.resourceId), undefined);
  assert.ok(cache.getById(second.projection!.ref.resourceId) !== undefined);

  const third = await provider.query(
    overviewQuery(scope, metricTarget([0, 1], [0, 1], frameRef)),
    context,
  );
  assert.ok(third.projection !== undefined);
  assert.equal(cache.stats().entries, 2);
});

test("history is bounded and compare reports an evicted version as unavailable", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({
    facts: bridge,
    cache: new SpatialProjectionCache({ maxEntries: 1 }),
    maxHistoryEntries: 1,
  });
  const context = makeContext(scope);
  const first = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
    context,
  );
  const second = await provider.query(
    overviewQuery(scope, metricTarget([0, 1], [0, 1], frameRef)),
    context,
  );
  const compare = await provider.query(
    {
      operation: "compare",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "last-known",
      detail: "summary",
      left: first.projection!.ref,
      right: second.projection!.ref,
    },
    context,
  );
  assert.equal(compare.completion, "partial");
  assert.equal(compare.comparison?.mode, "unavailable");
});

test("inspect and read reject projections marked dirty by notifications", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const tracker = createSpatialInvalidationTracker();
  const provider = createSpatialCognitionProvider({
    facts: bridge,
    invalidation: tracker,
  });
  const context = makeContext(scope);
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));
  const first = await provider.query(query, context);
  tracker.mark({ kind: "partition", id: "p:0:0" });
  await rejectsCode(
    provider.query(
      {
        operation: "inspect",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "current-assessment",
        detail: "summary",
        ref: first.projection!.ref,
        fields: ["geometry"],
      },
      context,
    ),
    "stale_reference",
    "inspect dirty",
  );

  tracker.resetOverflow();
  const fresh = await provider.query(query, context);
  tracker.mark({ kind: "partition", id: "p:0:0" });
  await rejectsCode(
    provider.read(fresh.projection!.ref, context),
    "stale_reference",
    "read dirty",
  );
});

test("compare rejects refs owned by another provider", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const context = makeContext(scope);
  const result = await provider.query(
    overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
    context,
  );
  await rejectsCode(
    provider.query(
      {
        operation: "compare",
        scope,
        limits: SPATIAL_DEFAULT_LIMITS,
        evidenceUse: "last-known",
        detail: "summary",
        left: {
          ...result.projection!.ref,
          providerId: "spatial:other",
        },
        right: result.projection!.ref,
      },
      context,
    ),
    "permission_denied",
    "foreign compare ref",
  );
});

test("relate exposes explicit organization part_of relations", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const result = await provider.query(
    {
      operation: "relate",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "current-assessment",
      detail: "summary",
      target: metricTarget([0, 0], [1, 1], frameRef),
      relations: ["part_of"],
    },
    makeContext(scope),
  );
  assert.ok(
    result.relations?.some((relation) => relation.kind === "part_of"),
  );
});

test("repeated observation is stable and cache-bounded", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const cache = new SpatialProjectionCache({ maxEntries: 2 });
  const provider = createSpatialCognitionProvider({ facts: bridge, cache });
  const context = makeContext(scope);
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));
  const first = await provider.query(query, context);
  assert.ok(first.work.elementsRead > 0);
  for (let index = 0; index < 200; index += 1) {
    const repeated = await provider.query(query, context);
    assert.equal(repeated.work.elementsRead, 0);
    assert.equal(
      repeated.projection?.ref.resourceId,
      first.projection?.ref.resourceId,
    );
  }
  assert.equal(cache.stats().entries, 1);
  assert.ok(cache.stats().bytes > 0);
});

test("wall-time budget is enforced through the monotonic clock seam", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  let current = 0;
  const provider = createSpatialCognitionProvider({
    facts: bridge,
    now: () => {
      current += 100;
      return current;
    },
  });
  await assert.rejects(
    provider.query(
      {
        ...overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
        limits: { ...SPATIAL_DEFAULT_LIMITS, remainingWallTimeMs: 10 },
      },
      makeContext(scope),
    ),
    (error: unknown) =>
      isDomainProviderError(error) && error.code === "timeout",
  );
});

test("a cache hit revalidates inside the remaining wall-time budget", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  let current = 0;
  let slowValidation = false;
  const slowBridge = {
    ...bridge,
    async validateRefs(
      query: Parameters<typeof bridge.validateRefs>[0],
      context: Parameters<typeof bridge.validateRefs>[1],
    ) {
      if (slowValidation) {
        current += 100;
      }
      return bridge.validateRefs(query, context);
    },
  };
  const provider = createSpatialCognitionProvider({
    facts: slowBridge,
    now: () => current,
  });
  const query: SpatialQuery = {
    ...overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef)),
    limits: { ...SPATIAL_DEFAULT_LIMITS, remainingWallTimeMs: 20 },
  };
  const context = makeContext(scope);
  await provider.query(query, context);
  slowValidation = true;
  await assert.rejects(
    provider.query(query, context),
    (error: unknown) =>
      isDomainProviderError(error) && error.code === "timeout",
  );
});

test("a changed coverage token invalidates a cached negative result", async () => {
  const providerId = "spatial:provider-catalog";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const base = createFakeGridProvider({
    providerId,
    cells: { "0,0": "empty" },
    bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
  });
  let catalog = 0;
  const port: SpatialFactsPort = {
    ...base,
    async readWindow(query, callContext) {
      const result = await base.readWindow(query, callContext);
      return {
        ...result,
        snapshot: {
          ...result.snapshot,
          coverage: {
            ...result.snapshot.coverage,
            gaps: [
              ...result.snapshot.coverage.gaps,
              {
                reason: "unobserved" as const,
                dependency: {
                  kind: "unknown-range" as const,
                  id: "catalog",
                  version: `catalog:${catalog}`,
                  spaceId: query.scope.spaceId,
                },
              },
            ],
          },
        },
      };
    },
    async validateRefs(query, callContext) {
      const result = await base.validateRefs(query, callContext);
      return {
        ...result,
        results: query.dependencies.map((dependency, index) =>
          dependency.kind === "unknown-range" &&
          dependency.id === "catalog"
            ? {
                dependency,
                status:
                  dependency.version === `catalog:${catalog}`
                    ? ("unchanged" as const)
                    : ("changed" as const),
                observedVersion: `catalog:${catalog}`,
              }
            : result.results[index]!,
        ),
      };
    },
  };
  const scope = makeScope({
    providerId,
    spaceId: base.spaceId,
    representation: "grid-2d",
    frameRef,
  });
  const provider = createSpatialCognitionProvider({
    facts: createSpatialFactsBridge({
      port,
      binding: makeBinding({ providerId }),
    }),
  });
  const context = makeContext(scope);
  const query = overviewQuery(
    scope,
    metricTarget([0, 0], [0, 0], frameRef),
  );
  const first = await provider.query(query, context);
  assert.equal(first.work.elementsRead, 1);
  catalog += 1;
  const second = await provider.query(query, context);
  assert.equal(second.work.elementsRead, 1);
});

test("the cache key includes the query budget", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const context = makeContext(scope);
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));
  const limited = await provider.query(
    {
      ...query,
      limits: { ...SPATIAL_DEFAULT_LIMITS, maxGraphNodes: 0 },
    },
    context,
  );
  assert.equal(limited.completion, "partial");
  assert.ok(limited.partialReasons?.includes("budget"));

  const full = await provider.query(query, context);
  assert.equal(full.work.elementsRead, 4);
  assert.equal(full.completion, "complete");
  assert.ok((full.projection?.geometry?.freeRegions.length ?? 0) >= 1);
});

test("scratch and result byte budgets produce explicit partial results", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const cache = new SpatialProjectionCache();
  const provider = createSpatialCognitionProvider({ facts: bridge, cache });
  const context = makeContext(scope);
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));

  const scratchLimited = await provider.query(
    {
      ...query,
      limits: { ...SPATIAL_DEFAULT_LIMITS, maxScratchBytes: 1 },
    },
    context,
  );
  assert.equal(scratchLimited.completion, "partial");
  assert.ok(scratchLimited.partialReasons?.includes("budget"));

  const baseline = await provider.query(query, context);
  assert.ok(baseline.work.resultBytes > baseline.work.snapshotBytes);
  cache.clear();
  const resultLimited = await provider.query(
    {
      ...query,
      limits: {
        ...SPATIAL_DEFAULT_LIMITS,
        maxResultBytes: baseline.work.snapshotBytes + 512,
      },
    },
    context,
  );
  assert.equal(resultLimited.completion, "partial");
  assert.ok(resultLimited.partialReasons?.includes("budget"));
  assert.equal(resultLimited.projection, undefined);
  assert.equal(cache.stats().entries, 0);

  const fresh = await provider.query(query, context);
  const inspectLimited = await provider.query(
    {
      operation: "inspect",
      scope,
      limits: { ...SPATIAL_DEFAULT_LIMITS, maxResultBytes: 1 },
      evidenceUse: "current-assessment",
      detail: "summary",
      ref: fresh.projection!.ref,
      fields: ["geometry"],
    },
    context,
  );
  assert.equal(inspectLimited.completion, "partial");
  assert.equal(inspectLimited.projection, undefined);
  assert.ok(inspectLimited.partialReasons?.includes("budget"));

  const tinyCache = new SpatialProjectionCache({ maxBytes: 1 });
  tinyCache.put(baseline.projection!, "too-large");
  assert.equal(tinyCache.stats().entries, 0);
});

test("dirty notifications force re-read and overflow invalidates every cached projection", async () => {
  const { frameRef, scope, bridge } = gridFixture();
  const tracker = createSpatialInvalidationTracker();
  const provider = createSpatialCognitionProvider({
    facts: bridge,
    invalidation: tracker,
  });
  const context = makeContext(scope);
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));
  await provider.query(query, context);
  tracker.mark({ kind: "partition", id: "p:0:0", version: "pv:0" });
  const reread = await provider.query(query, context);
  assert.equal(reread.work.elementsRead, 4);

  const overflowing = createSpatialInvalidationTracker({ maxTickets: 1 });
  const secondProvider = createSpatialCognitionProvider({
    facts: bridge,
    invalidation: overflowing,
  });
  await secondProvider.query(query, context);
  overflowing.mark({ kind: "partition", id: "p:0:0" });
  overflowing.mark({ kind: "partition", id: "p:1:0" });
  const afterOverflow = await secondProvider.query(query, context);
  assert.equal(afterOverflow.work.elementsRead, 4);
  const recovered = await secondProvider.query(query, context);
  assert.equal(recovered.work.elementsRead, 0);
});

test("compare uses cached historical versions and never substitutes current content", async () => {
  const { frameRef, port, scope, bridge } = gridFixture();
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const context = makeContext(scope);
  const query = overviewQuery(scope, metricTarget([0, 0], [1, 1], frameRef));
  const first = await provider.query(query, context);
  port.mutateCell(0, 0, "occupied");
  const second = await provider.query(query, context);

  const compare = await provider.query(
    {
      operation: "compare",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "last-known",
      detail: "summary",
      left: first.projection!.ref,
      right: second.projection!.ref,
    },
    context,
  );
  assert.equal(
    compare.completion,
    "complete",
    JSON.stringify(compare.comparison),
  );
  assert.equal(compare.comparison?.mode, "change-summary");
  assert.ok((compare.comparison?.changes.length ?? 0) > 0);
  assert.equal(compare.refs.length, 2);

  const truncated = await provider.query(
    {
      operation: "compare",
      scope,
      limits: { ...SPATIAL_DEFAULT_LIMITS, maxRelationCandidates: 1 },
      evidenceUse: "last-known",
      detail: "summary",
      left: first.projection!.ref,
      right: second.projection!.ref,
    },
    context,
  );
  const wrongRevision = await provider.query(
    {
      operation: "compare",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "last-known",
      detail: "summary",
      left: { ...first.projection!.ref, revision: "not-the-served-version" },
      right: second.projection!.ref,
    },
    context,
  );
  assert.equal(wrongRevision.completion, "partial");
  assert.equal(wrongRevision.comparison?.mode, "unavailable");

  assert.equal(truncated.completion, "partial");
  assert.ok(truncated.partialReasons?.includes("pagination"));
  assert.ok(
    truncated.diagnostics.issues.some(
      (entry) => entry.code === "spatial.compare-truncated",
    ),
  );

  const byteLimited = await provider.query(
    {
      operation: "compare",
      scope,
      limits: { ...SPATIAL_DEFAULT_LIMITS, maxResultBytes: 1 },
      evidenceUse: "last-known",
      detail: "summary",
      left: first.projection!.ref,
      right: second.projection!.ref,
    },
    context,
  );
  assert.equal(byteLimited.completion, "partial");
  assert.equal(byteLimited.comparison, undefined);
  assert.ok(byteLimited.partialReasons?.includes("budget"));
  assert.ok(
    byteLimited.diagnostics.issues.some(
      (entry) => entry.code === "spatial.budget-truncated",
    ),
  );

  const missing = await provider.query(
    {
      operation: "compare",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "last-known",
      detail: "summary",
      left: first.projection!.ref,
    },
    context,
  );
  assert.equal(missing.completion, "partial");
  assert.equal(missing.comparison?.mode, "unavailable");

  await provider.close?.();
  const evicted = await provider.query(
    {
      operation: "compare",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "last-known",
      detail: "summary",
      left: first.projection!.ref,
      right: second.projection!.ref,
    },
    context,
  );
  assert.equal(evicted.completion, "partial");
  assert.equal(evicted.comparison?.mode, "unavailable");
  assert.ok(
    evicted.diagnostics.issues.some(
      (entry) => entry.code === "spatial.history-unavailable",
    ),
  );
});

test("relate keeps a supported assessment when the projection is supported", async () => {
  const providerId = "spatial:provider-topology-supported";
  const frameRef = resourceRef(providerId, "spatial-frame", "graph-frame", "f1");
  const port = createFakeTopologyProvider({
    providerId,
    nodes: ["A", "B"],
    edges: [{ id: "ab", from: "A", to: "B", direction: "forward" }],
  });
  const scope = makeScope({
    providerId,
    spaceId: port.spaceId,
    representation: "topology",
    frameRef,
  });
  const bridge = createSpatialFactsBridge({
    port,
    binding: makeBinding({ providerId }),
  });
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const result = await provider.query(
    {
      operation: "relate",
      scope,
      limits: SPATIAL_DEFAULT_LIMITS,
      evidenceUse: "current-assessment",
      detail: "summary",
      target: { kind: "topology-neighborhood", seeds: ["A"], maxHops: 1 },
      relations: ["transition_link"],
    },
    makeContext(scope),
  );
  assert.equal(result.assessment, "supported");
  assert.equal(result.relations?.length, 1);
});

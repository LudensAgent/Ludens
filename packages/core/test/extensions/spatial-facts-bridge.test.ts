import test from "node:test";
import assert from "node:assert/strict";

import {
  DomainProviderError,
  isDomainProviderError,
} from "@ludens/cognitive-resources/contracts";
import {
  createSectionedVoxelSpatialFactsPort,
  mapL3SpatialScope,
  mapL3SpatialWorldBinding,
  type L3SpatialEnvironmentIdentity,
  type SectionedVoxelChange,
  type SectionedVoxelSection,
  type SectionedVoxelSource,
} from "@ludens/core/extensions/spatial-facts-bridge.ts";
import {
  SPATIAL_DEFAULT_LIMITS,
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
} from "@ludens/cognitive-resources/spatial";
import type {
  SpatialFactsContext,
  SpatialFrame,
} from "@ludens/cognitive-resources/spatial";

const sourceProviderId = "minecraft:voxel";
const frameRef = {
  providerId: sourceProviderId,
  resourceType: "spatial-frame",
  resourceId: "minecraft:overworld",
  revision: "f1",
};
const frame: SpatialFrame = {
  kind: "metric-3d",
  axes: [
    { name: "x", unit: "block", direction: "-x" },
    { name: "y", unit: "block", direction: "+y" },
    { name: "z", unit: "block", direction: "-z" },
  ],
  unit: "block",
  resolution: 1,
  up: "+y",
  revision: "f1",
};

const identity: L3SpatialEnvironmentIdentity = {
  packageId: "minecraft.java-1.20.1",
  adapterId: "adapter:minecraft",
  gameId: "minecraft",
  worldKey: "world-key-1",
  worldId: "world-id-1",
  generation: "gen-1",
  environmentBindingId: "envbind:sha256:test",
  sourceId: "source:voxel",
  sourceEpoch: "epoch-1",
};

const scope = mapL3SpatialScope(
  identity,
  { sourceProviderId },
  { spaceId: "overworld", representation: "voxel-3d", frameRef },
);

function context(overrides: Partial<SpatialFactsContext> = {}): SpatialFactsContext {
  return {
    scope: { type: "world", worldId: identity.worldId },
    spatialScope: scope,
    ...overrides,
  };
}

function sectionId(cx: number, cz: number, sy: number): string {
  return `s:${cx}:${cz}:${sy}`;
}

function section(
  cx: number,
  cz: number,
  sy: number,
  residency: SectionedVoxelSection["residency"],
  cells: SectionedVoxelSection["cells"] = [],
  version = `${cx}:${cz}:${sy}:v1`,
): SectionedVoxelSection {
  return { key: { cx, cz, sy }, residency, cells, version };
}

function fakeSource(initial: readonly SectionedVoxelSection[]) {
  const sections = new Map(
    initial.map((entry) => [
      sectionId(entry.key.cx, entry.key.cz, entry.key.sy),
      entry,
    ]),
  );
  let releases = 0;
  let acquired = 0;
  let lastLeaseMs = -1;
  const listeners = new Set<
    (batch: {
      readonly spaceId: string;
      readonly sourceEpoch: string;
      readonly changes: readonly SectionedVoxelChange[];
    }) => void
  >();
  const source: SectionedVoxelSource = {
    providerId: sourceProviderId,
    sourceEpoch: identity.sourceEpoch,
    worldId: identity.worldId,
    generation: identity.generation,
    worldKey: identity.worldKey,
    sourceId: identity.sourceId,
    describeSpace(spaceId) {
      return {
        frame,
        maxSectionWindow: 64,
        limitations: [`space ${spaceId} is a test section store`],
      };
    },
    async acquireWindow({ keys, leaseMs }) {
      acquired += 1;
      lastLeaseMs = leaseMs;
      const copied = keys
        .map((key) => sections.get(sectionId(key.cx, key.cz, key.sy)))
        .filter((entry): entry is SectionedVoxelSection => entry !== undefined)
        .map((entry) => ({
          ...entry,
          cells: entry.cells.map((cell) => ({ ...cell })),
        }));
      return {
        read: () => ({ sections: copied, observedAt: 100, recordedAt: 101 }),
        release: async () => {
          releases += 1;
        },
      };
    },
    async validateSections({ keys }) {
      return keys.map((key) => {
        const entry = sections.get(sectionId(key.cx, key.cz, key.sy));
        return entry === undefined
          ? { key, status: "unavailable" as const }
          : {
              key,
              status: "unchanged" as const,
              version: entry.version,
            };
      });
    },
    async subscribeChanges(listener) {
      listeners.add(listener);
      return {
        close: async () => {
          listeners.delete(listener);
        },
      };
    },
  };
  return {
    source,
    sections,
    stats: () => ({ releases, acquired, lastLeaseMs }),
    emit(
      changes: readonly SectionedVoxelChange[],
      spaceId = "overworld",
      sourceEpoch = identity.sourceEpoch,
    ) {
      for (const listener of listeners) {
        listener({ spaceId, sourceEpoch, changes });
      }
    },
  };
}

test("L3 identity mapping keeps generation, world and source epoch separate", () => {
  const binding = mapL3SpatialWorldBinding(identity, { sourceProviderId });
  assert.equal(binding.worldId, "world-id-1");
  assert.equal(binding.generation, "gen-1");
  assert.equal(binding.sourceEpoch, "epoch-1");
  assert.equal(binding.adapterId, "adapter:minecraft");
  assert.equal(binding.packageId, "minecraft.java-1.20.1");
  assert.equal(binding.environmentBindingId, "envbind:sha256:test");
  assert.notEqual(binding.worldId, identity.worldKey);
  assert.throws(
    () =>
      mapL3SpatialWorldBinding(
        { ...identity, generation: "default" },
        { sourceProviderId },
      ),
    (error: unknown) =>
      isDomainProviderError(error) && error.code === "invalid_input",
    "production default generation fails closed",
  );
  assert.equal(
    mapL3SpatialWorldBinding(
      { ...identity, generation: "default" },
      { sourceProviderId, allowDefaultGeneration: true },
    ).generation,
    "default",
  );
  for (const field of [
    "packageId",
    "adapterId",
    "gameId",
    "worldKey",
    "worldId",
    "environmentBindingId",
    "sourceId",
    "sourceEpoch",
  ] as const) {
    assert.throws(
      () =>
        mapL3SpatialWorldBinding(
          { ...identity, [field]: "" },
          { sourceProviderId },
        ),
      (error: unknown) =>
        isDomainProviderError(error) && error.code === "invalid_input",
      field,
    );
  }
});

test("sectioned voxel port copies resident cells and releases its lease", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "resident", [
      { x: 0, y: 0, z: 0, state: "solid", material: "stone" },
      { x: 1, y: 0, z: 0, state: "empty" },
      { x: 2, y: 0, z: 0, state: "unknown" },
      { x: 40, y: 0, z: 0, state: "solid" },
    ]),
  ]);
  const port = createSectionedVoxelSpatialFactsPort({ source: fixture.source });
  const described = await port.describe(
    { scope },
    context(),
  );
  assert.equal(described.spaces[0]?.representation, "voxel-3d");
  assert.equal(described.spaces[0]?.changeSubscription, true);

  const result = await port.readWindow(
    {
      scope,
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef,
          min: [0, 0, 0],
          max: [2, 0, 0],
        },
      },
      fields: ["occupancy", "material"],
      limits: {
        maxElements: 16,
        maxPartitions: 4,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 1_000,
      },
    },
    context(),
  );
  assert.deepEqual(
    result.snapshot.elements.map((element) => element.state),
    ["occupied", "empty", "unknown"],
  );
  assert.equal(result.snapshot.elements[0]?.material, "stone");
  assert.equal(result.snapshot.coverage.observedOccupied, 1);
  assert.equal(result.snapshot.coverage.observedEmpty, 1);
  assert.equal(result.snapshot.coverage.unknown, 1);
  assert.equal(result.snapshot.partitions[0]?.state, "read");
  assert.equal(fixture.stats().releases, 1);
  assert.equal(fixture.stats().acquired, 1);

  fixture.sections.set(
    sectionId(0, 0, 0),
    section(0, 0, 0, "resident", [
      { x: 0, y: 0, z: 0, state: "empty" },
    ]),
  );
  assert.equal(result.snapshot.elements[0]?.state, "occupied");
});

test("sectioned voxel port reports unobserved, not-resident and unreadable sections", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "not_resident", []),
    section(0, 0, 1, "unreadable", []),
  ]);
  const port = createSectionedVoxelSpatialFactsPort({ source: fixture.source });
  const result = await port.readWindow(
    {
      scope,
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef,
          min: [0, 0, 0],
          max: [16, 16, 16],
        },
      },
      fields: ["occupancy"],
      limits: {
        maxElements: 16,
        maxPartitions: 8,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 1_000,
      },
    },
    context(),
  );
  const byId = new Map(
    result.snapshot.partitions.map((partition) => [
      partition.partitionId,
      partition.state,
    ]),
  );
  assert.equal(byId.get("s:0:0:0"), "not-resident");
  assert.equal(byId.get("s:0:0:1"), "unreadable");
  assert.equal(byId.get("s:1:0:0"), "unscanned");
  const reasons = result.snapshot.coverage.gaps.map((gap) => gap.reason);
  assert.ok(reasons.includes("not-resident"));
  assert.ok(reasons.includes("read-failed"));
  assert.ok(reasons.includes("unobserved"));
  assert.equal(result.snapshot.coverage.complete, false);
  assert.equal(result.snapshot.coverage.readExtent, undefined);
  assert.equal(result.snapshot.coverage.gaps.length, 8);
});

test("sectioned voxel port truncates by partition and element budget", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "resident", [
      { x: 0, y: 0, z: 0, state: "solid" },
      { x: 1, y: 0, z: 0, state: "solid" },
      { x: 2, y: 0, z: 0, state: "solid" },
    ]),
  ]);
  const port = createSectionedVoxelSpatialFactsPort({ source: fixture.source });
  const result = await port.readWindow(
    {
      scope,
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef,
          min: [0, 0, 0],
          max: [2, 0, 0],
        },
      },
      fields: ["occupancy"],
      limits: {
        maxElements: 2,
        maxPartitions: 4,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 1_000,
      },
    },
    context(),
  );
  assert.equal(result.snapshot.truncated, true);
  assert.equal(result.snapshot.elements.length, 2);
  assert.equal(result.snapshot.coverage.complete, false);
  assert.ok(
    result.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "budget-truncated",
    ),
  );
  assert.equal(result.diagnostics.completeness, "partial");
});

test("sectioned voxel port validates section versions and maps changes", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "resident", []),
  ]);
  const port = createSectionedVoxelSpatialFactsPort({ source: fixture.source });
  const validation = await port.validateRefs(
    {
      scope,
      dependencies: [
        { kind: "partition", id: "s:0:0:0", version: "0:0:0:v1" },
        { kind: "partition", id: "s:0:0:0", version: "stale" },
        { kind: "partition", id: "s:9:9:9", version: "x" },
        { kind: "space", id: "overworld", version: "epoch-1" },
        { kind: "frame", id: "minecraft:overworld", version: "f1" },
        { kind: "space", id: "other-space", version: "epoch-1" },
        { kind: "frame", id: "minecraft:overworld", version: "stale" },
      ],
    },
    context(),
  );
  assert.equal(validation.results[0]?.status, "unchanged");
  assert.equal(validation.results[1]?.status, "changed");
  assert.equal(validation.results[2]?.status, "unavailable");
  assert.equal(validation.results[3]?.status, "unchanged");
  assert.equal(validation.results[4]?.status, "unchanged");
  assert.equal(validation.results[5]?.status, "unavailable");
  assert.equal(validation.results[6]?.status, "changed");

  const received: string[] = [];
  const subscription = await port.subscribeChanges!(
    (batch) => {
      received.push(...batch.changes.map((change) => change.id));
    },
    context(),
  );
  fixture.emit([{ key: { cx: 0, cz: 0, sy: 0 }, version: "v2" }]);
  assert.deepEqual(received, ["s:0:0:0"]);
  await subscription.close();
  fixture.emit([{ key: { cx: 0, cz: 0, sy: 1 } }]);
  assert.deepEqual(received, ["s:0:0:0"]);
});

test("Core voxel port reports capability gaps and bounded empty windows", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "resident", [
      { x: 0, y: 0, z: 0, state: "solid" },
    ]),
    section(1, 0, 0, "resident", [
      { x: 16, y: 0, z: 0, state: "solid" },
    ]),
    section(2, 0, 0, "resident", [
      { x: 32, y: 0, z: 0, state: "solid" },
    ]),
  ]);
  assert.throws(
    () =>
      createSectionedVoxelSpatialFactsPort({
        source: fixture.source,
        sectionSize: 0,
      }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  const port = createSectionedVoxelSpatialFactsPort({ source: fixture.source });
  const base = {
    scope,
    fields: ["occupancy"] as const,
    limits: {
      maxElements: 8,
      maxPartitions: 4,
      maxSnapshotBytes: 1_000_000,
      maxResultBytes: 1_000_000,
      timeoutMs: 1_000,
    },
  };
  await assert.rejects(
    port.readWindow(
      {
        ...base,
        fields: [...base.fields],
        target: { kind: "topology-neighborhood", seeds: ["a"], maxHops: 1 },
      },
      context(),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "unsupported_operation",
  );
  await assert.rejects(
    port.readWindow(
      {
        ...base,
        fields: [...base.fields],
        target: {
          kind: "metric-window",
          bounds: { kind: "bounds-2d", frameRef, min: [0, 0], max: [1, 1] },
        },
      },
      context(),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "unsupported_operation",
  );
  await assert.rejects(
    port.readWindow(
      {
        ...base,
        fields: ["surface"],
        target: {
          kind: "metric-window",
          bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [0, 0, 0] },
        },
      },
      context(),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "unsupported_operation",
  );
  await assert.rejects(
    port.readWindow(
      {
        ...base,
        fields: [...base.fields],
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: { ...frameRef, resourceId: "other-frame" },
            min: [0, 0, 0],
            max: [0, 0, 0],
          },
        },
      },
      context(),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  await assert.rejects(
    port.readWindow(
      {
        ...base,
        fields: [...base.fields],
        scope: { ...scope, sourceEpoch: "epoch-2" },
        target: {
          kind: "metric-window",
          bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [0, 0, 0] },
        },
      },
      context(),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "permission_denied",
  );
  const empty = await port.readWindow(
    {
      ...base,
      fields: [...base.fields],
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef,
          min: [20, 20, 20],
          max: [0, 0, 0],
        },
      },
    },
    context(),
  );
  assert.equal(empty.snapshot.elements.length, 0);
  assert.equal(empty.snapshot.coverage.complete, true);

  const smallWindowSource: SectionedVoxelSource = {
    ...fixture.source,
    describeSpace: (spaceId) => ({
      frame,
      maxSectionWindow: 0,
      limitations: [spaceId],
    }),
  };
  const clipped = await createSectionedVoxelSpatialFactsPort({
    source: smallWindowSource,
  }).readWindow(
    {
      ...base,
      fields: [...base.fields],
      target: {
        kind: "metric-window",
        bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [0, 0, 0] },
      },
    },
    context(),
  );
  assert.equal(clipped.snapshot.truncated, true);
  assert.equal(clipped.snapshot.coverage.complete, false);
  assert.equal(clipped.diagnostics.completeness, "partial");
  assert.ok(
    clipped.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "budget-truncated",
    ),
  );

  const partialWindow = await createSectionedVoxelSpatialFactsPort({
    source: {
      ...fixture.source,
      describeSpace: (spaceId) => ({
        frame,
        maxSectionWindow: 1,
        limitations: [spaceId],
      }),
    },
  }).readWindow(
    {
      ...base,
      fields: [...base.fields],
      target: {
        kind: "metric-window",
        bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [20, 0, 0] },
      },
    },
    context(),
  );
  assert.equal(partialWindow.snapshot.truncated, true);
  assert.ok(
    partialWindow.snapshot.coverage.gaps.some(
      (gap) =>
        gap.reason === "budget-truncated" &&
        gap.detail === "section window limit",
    ),
  );

  const truncated = await port.readWindow(
    {
      ...base,
      fields: [...base.fields],
      limits: { ...base.limits, maxPartitions: 1 },
      target: {
        kind: "metric-window",
        bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [20, 0, 0] },
      },
    },
    context(),
  );
  assert.equal(truncated.snapshot.truncated, true);
  assert.ok(
    truncated.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "budget-truncated",
    ),
  );

  const limitedElements = await port.readWindow(
    {
      ...base,
      fields: [...base.fields],
      limits: { ...base.limits, maxElements: 1 },
      target: {
        kind: "metric-window",
        bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [40, 0, 0] },
      },
    },
    context(),
  );
  assert.equal(limitedElements.snapshot.elements.length, 1);
  assert.equal(limitedElements.snapshot.truncated, true);
  assert.ok(
    limitedElements.snapshot.coverage.gaps.some(
      (gap) => gap.reason === "budget-truncated",
    ),
  );
});

test("Core voxel validation reports unsupported or missing section evidence", async () => {
  const fixture = fakeSource([section(0, 0, 0, "resident", [])]);
  const port = createSectionedVoxelSpatialFactsPort({ source: fixture.source });
  const invalid = await port.validateRefs(
    {
      scope,
      dependencies: [
        { kind: "partition", id: "bad", version: "v" },
        { kind: "partition", id: "s:a:b:c", version: "v" },
        {
          kind: "partition",
          id: "s:99999999999999999999:0:0",
          version: "v",
        },
        { kind: "partition", id: "s:0:0:0", version: "0:0:0:v1" },
      ],
    },
    context(),
  );
  assert.equal(invalid.results[0]?.status, "unverifiable");
  assert.equal(invalid.results[1]?.status, "unverifiable");
  assert.equal(invalid.results[2]?.status, "unverifiable");
  assert.equal(invalid.results[3]?.status, "unchanged");

  const emptyStatuses: SectionedVoxelSource = {
    ...fixture.source,
    validateSections: async () => [],
  };
  const missing = await createSectionedVoxelSpatialFactsPort({
    source: emptyStatuses,
  }).validateRefs(
    {
      scope,
      dependencies: [{ kind: "partition", id: "s:0:0:0", version: "v" }],
    },
    context(),
  );
  assert.equal(missing.results[0]?.status, "unavailable");

  const { validateSections: _omit, ...withoutValidation } = fixture.source;
  const unverifiable = await createSectionedVoxelSpatialFactsPort({
    source: withoutValidation,
  }).validateRefs(
    {
      scope,
      dependencies: [{ kind: "partition", id: "s:0:0:0", version: "v" }],
    },
    context(),
  );
  assert.equal(unverifiable.results[0]?.status, "unverifiable");

  const noVersionSource: SectionedVoxelSource = {
    ...fixture.source,
    validateSections: async ({ keys }) =>
      keys.map((key) => ({ key, status: "unverifiable" as const })),
  };
  const noVersion = await createSectionedVoxelSpatialFactsPort({
    source: noVersionSource,
  }).validateRefs(
    {
      scope,
      dependencies: [{ kind: "partition", id: "s:0:0:0", version: "v" }],
    },
    context(),
  );
  assert.equal(noVersion.results[0]?.observedVersion, undefined);
});

test("Core voxel port omits unknown observation times and optional descriptions", async () => {
  const fixture = fakeSource([section(0, 0, 0, "resident", [])]);
  const minimalSource: SectionedVoxelSource = {
    ...fixture.source,
    describeSpace: () => ({ frame, maxSectionWindow: 8 }),
    acquireWindow: async () => ({
      read: () => ({ sections: [] }),
      release: async () => {},
    }),
  };
  const port = createSectionedVoxelSpatialFactsPort({
    source: minimalSource,
    sectionSize: 8,
  });
  const result = await port.readWindow(
    {
      scope,
      target: {
        kind: "metric-window",
        bounds: { kind: "bounds-3d", frameRef, min: [0, 0, 0], max: [0, 0, 0] },
        halo: 1,
      },
      fields: ["occupancy"],
      limits: {
        maxElements: 8,
        maxPartitions: 4,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 1_000,
      },
    },
    context(),
  );
  assert.equal(result.snapshot.observedAt, undefined);
  assert.equal(result.snapshot.recordedAt, undefined);
  assert.equal(result.snapshot.partitions[0]?.state, "unscanned");
  const described = await port.describe({ scope }, context());
  assert.equal(described.spaces[0]?.limitations.length, 2);
});

test("Core change mapping rejects batches from another space or epoch", async () => {
  const fixture = fakeSource([section(0, 0, 0, "resident", [])]);
  const errors: unknown[] = [];
  const received: string[] = [];
  const port = createSectionedVoxelSpatialFactsPort({
    source: fixture.source,
    onListenerError: (error) => errors.push(error),
  });
  const subscription = await port.subscribeChanges!(
    (batch) => {
      received.push(
        ...batch.changes.map(
          (change) => `${change.spaceId ?? ""}/${change.id}`,
        ),
      );
    },
    context(),
  );
  fixture.emit([{ key: { cx: 0, cz: 0, sy: 0 } }], "other-space");
  fixture.emit(
    [{ key: { cx: 0, cz: 0, sy: 0 } }],
    "overworld",
    "late-epoch",
  );
  assert.equal(received.length, 0);
  assert.equal(errors.length, 2);
  fixture.emit([{ key: { cx: 0, cz: 0, sy: 0 } }]);
  assert.deepEqual(received, ["overworld/s:0:0:0"]);
  await subscription.close();
});

test("section lifecycle transitions and source identity stay honest", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "resident", [
      { x: 0, y: 0, z: 0, state: "solid" },
    ]),
  ]);
  const port = createSectionedVoxelSpatialFactsPort({
    source: fixture.source,
    maxLeaseMs: 1_234,
  });
  const query = {
    scope,
    target: {
      kind: "metric-window" as const,
      bounds: {
        kind: "bounds-3d" as const,
        frameRef,
        min: [0, 0, 0] as const,
        max: [0, 0, 0] as const,
      },
    },
    fields: ["occupancy"] as const,
    limits: {
      maxElements: 4,
      maxPartitions: 2,
      maxSnapshotBytes: 1_000_000,
      maxResultBytes: 1_000_000,
      timeoutMs: 1_000,
    },
  };
  const warm = await port.readWindow(query, context());
  assert.equal(warm.snapshot.coverage.complete, true);
  assert.equal(fixture.stats().lastLeaseMs, 1_234);

  fixture.sections.set(
    "s:0:0:0",
    section(0, 0, 0, "not_resident", [], "0:0:0:v1"),
  );
  const cold = await port.readWindow(query, context());
  assert.equal(cold.snapshot.partitions[0]?.state, "not-resident");
  assert.equal(cold.snapshot.coverage.complete, false);
  assert.ok(
    cold.snapshot.coverage.gaps.some((gap) => gap.reason === "not-resident"),
  );

  fixture.sections.set(
    "s:0:0:0",
    section(
      0,
      0,
      0,
      "resident",
      [{ x: 0, y: 0, z: 0, state: "solid" }],
      "0:0:0:v2",
    ),
  );
  const reloaded = await port.readWindow(query, context());
  assert.equal(reloaded.snapshot.elements.length, 1);
  const changed = await port.validateRefs(
    {
      scope,
      dependencies: [
        { kind: "partition", id: "s:0:0:0", version: "0:0:0:v1" },
      ],
    },
    context(),
  );
  assert.equal(changed.results[0]?.status, "changed");

  await assert.rejects(
    port.readWindow(
      {
        ...query,
        scope: { ...scope, worldKey: "other-world-key" },
        fields: [...query.fields],
      },
      context(),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "permission_denied",
  );
  await assert.rejects(
    port.readWindow(
      {
        ...query,
        scope: { ...scope, sourceEpoch: "late-epoch" },
        fields: [...query.fields],
      },
      context(),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "permission_denied",
  );
});

test("Core voxel port composes with the L5 bounded facts bridge", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "resident", [
      { x: 0, y: 0, z: 0, state: "solid" },
    ]),
  ]);
  const port = createSectionedVoxelSpatialFactsPort({ source: fixture.source });
  const binding = mapL3SpatialWorldBinding(identity, { sourceProviderId });
  const bridge = createSpatialFactsBridge({ port, binding });
  const result = await bridge.readWindow(
    {
      scope,
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef,
          min: [0, 0, 0],
          max: [0, 0, 0],
        },
      },
      fields: ["occupancy"],
      limits: {
        maxElements: 4,
        maxPartitions: 2,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 1_000,
      },
    },
    context(),
  );
  assert.equal(result.snapshot.elements[0]?.state, "occupied");
  await assert.rejects(
    bridge.readWindow(
      {
        scope: { ...scope, generation: "gen-2" },
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef,
            min: [0, 0, 0],
            max: [0, 0, 0],
          },
        },
        fields: ["occupancy"],
        limits: {
          maxElements: 4,
          maxPartitions: 2,
          maxSnapshotBytes: 1_000_000,
          maxResultBytes: 1_000_000,
          timeoutMs: 1_000,
        },
      },
      context({
        spatialScope: { ...scope, generation: "gen-2" },
      }),
    ),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "permission_denied",
  );
});

test("the cognition provider validates space and frame deps against the sectioned voxel port", async () => {
  const fixture = fakeSource([
    section(0, 0, 0, "resident", [
      { x: 0, y: 0, z: 0, state: "empty" },
    ]),
  ]);
  const corePort = createSectionedVoxelSpatialFactsPort({
    source: fixture.source,
  });
  const facts = createSpatialFactsBridge({
    port: corePort,
    binding: mapL3SpatialWorldBinding(identity, { sourceProviderId }),
  });
  const provider = createSpatialCognitionProvider({ facts });
  const query = {
    operation: "overview" as const,
    scope,
    limits: SPATIAL_DEFAULT_LIMITS,
    evidenceUse: "current-assessment" as const,
    detail: "summary" as const,
    target: {
      kind: "metric-window" as const,
      bounds: {
        kind: "bounds-3d" as const,
        frameRef,
        min: [0, 0, 0] as const,
        max: [0, 0, 0] as const,
      },
    },
    views: ["geometry", "topology"] as const,
  };
  const first = await provider.query(query, context());
  assert.equal(first.completion, "complete");
  assert.equal(first.validity, "valid");
  assert.ok(first.work.elementsRead > 0);
  const second = await provider.query(query, context());
  assert.equal(second.work.elementsRead, 0);
  assert.equal(
    second.projection?.ref.resourceId,
    first.projection?.ref.resourceId,
  );
});

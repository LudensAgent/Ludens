import assert from "node:assert/strict";
import test from "node:test";

import { parseContextEntry } from "@ludens/core/context/validation.ts";
import { ExtensionError } from "@ludens/core/extensions/errors.ts";
import { createResourceService } from "@ludens/core/extensions/resources.ts";
import { createContextPorts } from "@ludens/core/extensions/context-router.ts";
import { createSpatialContextPort } from "@ludens/core/extensions/spatial-context-adapter.ts";
import { createSpatialResourceProvider } from "@ludens/core/extensions/spatial-resource-provider.ts";
import { DomainProviderError } from "@ludens/cognitive-resources/contracts";
import {
  SPATIAL_DEFAULT_LIMITS,
  createSpatialProviderIdentity,
  type SpatialCognitionProvider,
  type SpatialProjection,
  type SpatialQuery,
  type SpatialResult,
  type SpatialScope,
} from "@ludens/cognitive-resources/spatial";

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

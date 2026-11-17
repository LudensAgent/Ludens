import test from "node:test";
import assert from "node:assert/strict";

import {
  SPATIAL_DEFAULT_LIMITS,
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  type SpatialProjection,
  type SpatialScope,
} from "@ludens/cognitive-resources/spatial";
import { interpretSpatialStructure } from "@ludens/cognitive-resources/spatial/interpretation/analyze";
import type {
  SpatialArchetype,
  SpatialArchetypeSource,
} from "@ludens/cognitive-resources/spatial/interpretation/types";
import {
  createFakeGridProvider,
  makeBinding,
  makeContext,
  makeScope,
  resourceRef,
} from "./spatial-fake-providers.ts";

function scope(): SpatialScope {
  return {
    ...makeScope({
      providerId: "spatial:interpretation",
      spaceId: "space-1",
      representation: "grid-2d",
      frameRef: resourceRef(
        "spatial:interpretation",
        "spatial-frame",
        "frame-1",
        "f1",
      ),
    }),
    gameId: "test-game",
  };
}

function projection(overrides: Partial<SpatialProjection> = {}): SpatialProjection {
  return {
    ref: {
      providerId: "spatial:interpretation",
      resourceType: "spatial-projection",
      resourceId: "projection-1",
      revision: "r1",
    },
    scope: scope(),
    views: ["geometry", "topology", "organization"],
    completion: "complete",
    coverage: {
      requestedExtent: "bounds-2d:0,0:1,1",
      readExtent: "bounds-2d:0,0:1,1",
      elementCount: 2,
      observedEmpty: 2,
      observedOccupied: 0,
      observedPresent: 0,
      unknown: 0,
      notResident: 0,
      unreadable: 0,
      unscanned: 0,
      partitionsRead: 1,
      gaps: [],
      complete: true,
    },
    assessment: "supported",
    validity: "valid",
    dependencies: [],
    algorithmVersion: "test/v1",
    evidence: [
      {
        id: "evidence-1",
        source: resourceRef(
          "spatial:interpretation",
          "spatial-observation",
          "obs-1",
        ),
        relation: "observed_at",
      },
    ],
    provenance: { kind: "structured_extraction", recordedAt: 1 },
    freshness: { status: "unknown" },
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
          id: "u1",
          partitionIds: ["p0"],
          elementCount: 1,
          reason: "unobserved",
          boundary: "unread",
        },
      ],
    },
    topology: {
      nodes: [{ id: "region:0", spaceId: "space-1", kind: "region" }],
      edges: [
        {
          id: "e1",
          from: "region:0",
          to: "space:floor-2",
          relation: "transition_link",
          direction: "forward",
          candidate: false,
        },
      ],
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
    ...overrides,
  };
}

const archetypes: readonly SpatialArchetype[] = [
  {
    id: "base",
    namespace: "test",
    label: "Base",
    revision: "1",
    applicability: { gameId: "test-game", gameVersions: ["1.0"] },
    features: [
      {
        id: "regions",
        kind: "region-count",
        label: "at least one free region",
        role: "required",
        value: 1,
      },
      {
        id: "transition",
        kind: "transition",
        label: "an explicit transition",
        role: "required",
      },
    ],
    verificationQueries: ["inspect the transition"],
  },
  {
    id: "altar",
    namespace: "test",
    label: "Altar",
    revision: "1",
    features: [
      {
        id: "regions",
        kind: "region-count",
        label: "at least one free region",
        role: "required",
        value: 1,
      },
      {
        id: "objects",
        kind: "object-count",
        label: "at least one object",
        role: "required",
        value: 1,
      },
      {
        id: "kind",
        kind: "object-kind",
        label: "an altar object",
        role: "required",
        nativeKind: "altar",
      },
    ],
  },
  {
    id: "not-a-base",
    namespace: "test",
    label: "Not a base",
    revision: "1",
    features: [
      {
        id: "unknown",
        kind: "unknown",
        label: "unobserved space",
        role: "contradicting",
      },
    ],
  },
  {
    id: "other-game",
    namespace: "test",
    label: "Other game",
    revision: "1",
    applicability: { gameId: "other-game" },
    features: [],
  },
];

test("interpretation supports, contradicts and leaves candidates undetermined without inventing observations", () => {
  const result = interpretSpatialStructure({
    projection: projection(),
    archetypes,
    limits: {
      maxElements: 256,
      maxPartitions: 16,
      maxGraphNodes: 64,
      maxGraphEdges: 64,
      maxRelationCandidates: 64,
      maxSnapshotBytes: 1_024,
      maxScratchBytes: 1_024,
      maxResultBytes: 1_024,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    },
    clock: () => 5,
  });
  const byLabel = new Map(
    result.interpretation.candidates.map((candidate) => [
      candidate.label,
      candidate,
    ]),
  );
  // gameVersion is unknown, so even a fully matching prototype stays a hypothesis.
  assert.equal(byLabel.get("Base")?.assessment, "hypothesis");
  assert.equal(byLabel.get("Altar")?.assessment, "hypothesis");
  assert.equal(byLabel.get("Not a base")?.assessment, "contradicted");
  assert.equal(byLabel.has("Other game"), false);
  assert.ok(
    byLabel.get("Altar")?.unobservedFeatures.includes(
      "at least one object",
    ),
  );
  assert.equal(result.interpretation.modelCalls, 0);
  assert.equal(result.assessments.length, 3);
  assert.ok(
    result.informationNeeds.some(
      (need) => need.question.includes("altar object"),
    ),
  );
  assert.equal(result.assessment, "contradicted");
  assert.ok(
    result.interpretation.knowledgeDependencies.every(
      (dependency) => dependency.kind === "knowledge",
    ),
  );
  assert.ok(
    result.interpretation.notes?.some((note) =>
      note.includes("game version is unknown"),
    ),
  );
});

test("a matching game version can support a prototype", () => {
  const result = interpretSpatialStructure({
    projection: projection({
      scope: { ...scope(), gameVersion: "1.0" },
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
        unknowns: [],
      },
    }),
    archetypes: [archetypes[0]!],
    limits: {
      maxElements: 256,
      maxPartitions: 16,
      maxGraphNodes: 64,
      maxGraphEdges: 64,
      maxRelationCandidates: 64,
      maxSnapshotBytes: 1_024,
      maxScratchBytes: 1_024,
      maxResultBytes: 1_024,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    },
    clock: () => 5,
  });
  assert.equal(result.interpretation.candidates[0]?.assessment, "supported");
  assert.equal(result.interpretation.candidates[0]?.unobservedFeatures.length, 0);
  assert.equal(result.assessment, "supported");
});

test("interpretation evaluates every supported structural feature kind", () => {
  const rich = projection({
    scope: { ...scope(), gameVersion: "1.0" },
    evidence: [],
    geometry: {
      representation: "heightfield",
      freeRegions: [],
      boundaries: [
        { id: "b1", partitionId: "p0", direction: "max-x", spans: [] },
      ],
      unknowns: [],
      surfaces: [
        {
          id: "surface:0",
          spaceId: "space-1",
          partitionIds: ["p0"],
          elementCount: 1,
          minHeight: 1,
          maxHeight: 1,
          maxSlope: 2,
        },
      ],
      objects: [
        {
          id: "obj:0",
          spaceId: "space-1",
          state: "present",
          nativeKind: "altar",
          partitionIds: ["p0"],
        },
      ],
    },
  });
  const features: SpatialArchetype[] = [
    {
      id: "surfaces",
      namespace: "test",
      label: "Surfaces",
      revision: "1",
      features: [
        {
          id: "f",
          kind: "surface-count",
          label: "a surface",
          role: "required",
          value: 1,
        },
      ],
    },
    {
      id: "objects",
      namespace: "test",
      label: "Objects",
      revision: "1",
      features: [
        {
          id: "f",
          kind: "object-count",
          label: "an object",
          role: "required",
          value: 1,
        },
      ],
    },
    {
      id: "altar",
      namespace: "test",
      label: "Altar kind",
      revision: "1",
      features: [
        {
          id: "f",
          kind: "object-kind",
          label: "an altar",
          role: "required",
          nativeKind: "altar",
        },
      ],
    },
    {
      id: "boundary",
      namespace: "test",
      label: "Boundary",
      revision: "1",
      features: [
        {
          id: "f",
          kind: "boundary",
          label: "a boundary",
          role: "required",
        },
      ],
    },
    {
      id: "slope",
      namespace: "test",
      label: "Slope",
      revision: "1",
      features: [
        {
          id: "f",
          kind: "slope-above",
          label: "a steep slope",
          role: "required",
          value: 1,
        },
      ],
    },
    {
      id: "groups",
      namespace: "test",
      label: "Groups",
      revision: "1",
      features: [
        {
          id: "f",
          kind: "organization-group-count",
          label: "an organization group",
          role: "required",
          value: 1,
        },
      ],
    },
    {
      id: "chest",
      namespace: "test",
      label: "Chest",
      revision: "1",
      features: [
        {
          id: "f",
          kind: "object-kind",
          label: "a chest",
          role: "required",
          nativeKind: "chest",
        },
      ],
    },
    {
      id: "wrong-representation",
      namespace: "test",
      label: "Wrong representation",
      revision: "1",
      applicability: { representations: ["topology"] },
      features: [],
    },
    {
      id: "wrong-version",
      namespace: "test",
      label: "Wrong version",
      revision: "1",
      applicability: { gameVersions: ["9.9"] },
      features: [],
    },
  ];
  const result = interpretSpatialStructure({
    projection: rich,
    archetypes: features,
    limits: {
      maxElements: 256,
      maxPartitions: 16,
      maxGraphNodes: 64,
      maxGraphEdges: 64,
      maxRelationCandidates: 64,
      maxSnapshotBytes: 1_024,
      maxScratchBytes: 1_024,
      maxResultBytes: 1_024,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    },
    clock: () => 5,
  });
  const byLabel = new Map(
    result.interpretation.candidates.map((candidate) => [
      candidate.label,
      candidate,
    ]),
  );
  for (const label of [
    "Surfaces",
    "Objects",
    "Altar kind",
    "Boundary",
    "Slope",
    "Groups",
  ]) {
    assert.equal(byLabel.get(label)?.assessment, "supported", label);
  }
  assert.equal(byLabel.get("Chest")?.assessment, "undetermined");
  assert.equal(byLabel.has("Wrong representation"), false);
  assert.equal(byLabel.has("Wrong version"), false);

  const empty = interpretSpatialStructure({
    projection: projection({
      scope: { ...scope(), gameVersion: "1.0" },
      geometry: undefined,
      topology: undefined,
      organization: undefined,
    }),
    archetypes: [features[0]!],
    limits: {
      maxElements: 256,
      maxPartitions: 16,
      maxGraphNodes: 64,
      maxGraphEdges: 64,
      maxRelationCandidates: 64,
      maxSnapshotBytes: 1_024,
      maxScratchBytes: 1_024,
      maxResultBytes: 1_024,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    },
    clock: () => 5,
  });
  assert.equal(
    empty.interpretation.candidates[0]?.assessment,
    "undetermined",
  );
});

test("observed absence never satisfies a presence feature", () => {
  const absent = projection({
    scope: { ...scope(), gameVersion: "1.0" },
    geometry: {
      representation: "native-geometry",
      freeRegions: [],
      boundaries: [],
      unknowns: [],
      objects: [
        {
          id: "obj:absent",
          spaceId: "space-1",
          state: "absent",
          nativeKind: "altar",
          partitionIds: ["p0"],
        },
      ],
    },
  });
  const result = interpretSpatialStructure({
    projection: absent,
    archetypes: [
      {
        id: "present-object",
        namespace: "test",
        label: "Present object",
        revision: "1",
        features: [
          {
            id: "count",
            kind: "object-count",
            label: "an object",
            role: "required",
            value: 1,
          },
          {
            id: "kind",
            kind: "object-kind",
            label: "an altar",
            role: "required",
            nativeKind: "altar",
          },
        ],
      },
    ],
    limits: {
      maxElements: 256,
      maxPartitions: 16,
      maxGraphNodes: 64,
      maxGraphEdges: 64,
      maxRelationCandidates: 64,
      maxSnapshotBytes: 1_024,
      maxScratchBytes: 1_024,
      maxResultBytes: 1_024,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    },
    clock: () => 5,
  });
  assert.equal(
    result.interpretation.candidates[0]?.assessment,
    "undetermined",
  );
  assert.deepEqual(
    result.interpretation.candidates[0]?.supportingEvidence,
    [],
  );
});

test("zero interpretation budgets produce an explicit partial result", () => {
  const result = interpretSpatialStructure({
    projection: projection({ scope: { ...scope(), gameVersion: "1.0" } }),
    archetypes: [archetypes[0]!],
    limits: {
      maxElements: 256,
      maxPartitions: 16,
      maxGraphNodes: 0,
      maxGraphEdges: 64,
      maxRelationCandidates: 64,
      maxSnapshotBytes: 1_024,
      maxScratchBytes: 1_024,
      maxResultBytes: 1_024,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    },
    clock: () => 5,
  });
  assert.deepEqual(result.interpretation.candidates, []);
  assert.equal(result.assessment, "undetermined");
  assert.deepEqual(result.partialReasons, ["budget"]);
});

test("duplicate archetype revisions produce one knowledge dependency", () => {
  const result = interpretSpatialStructure({
    projection: projection({ scope: { ...scope(), gameVersion: "1.0" } }),
    archetypes: [archetypes[0]!, archetypes[0]!],
    limits: {
      maxElements: 256,
      maxPartitions: 16,
      maxGraphNodes: 64,
      maxGraphEdges: 64,
      maxRelationCandidates: 64,
      maxSnapshotBytes: 1_024,
      maxScratchBytes: 1_024,
      maxResultBytes: 1_024,
      maxModelCalls: 0,
      remainingWallTimeMs: 1_000,
    },
    clock: () => 5,
  });
  assert.equal(result.interpretation.knowledgeDependencies.length, 1);
});

test("missing representation views leave every structural feature unknown", () => {
  const limits = {
    maxElements: 256,
    maxPartitions: 16,
    maxGraphNodes: 64,
    maxGraphEdges: 64,
    maxRelationCandidates: 64,
    maxSnapshotBytes: 1_024,
    maxScratchBytes: 1_024,
    maxResultBytes: 1_024,
    maxModelCalls: 0,
    remainingWallTimeMs: 1_000,
  };
  const empty = projection({
    scope: { ...scope(), gameVersion: "1.0" },
    geometry: undefined,
    topology: undefined,
    organization: undefined,
  });
  const kinds: ReadonlyArray<{
    kind:
      | "region-count"
      | "surface-count"
      | "object-count"
      | "object-kind"
      | "transition"
      | "unknown"
      | "boundary"
      | "slope-above"
      | "organization-group-count";
    nativeKind?: string;
    value?: number;
  }> = [
    { kind: "region-count", value: 1 },
    { kind: "surface-count", value: 1 },
    { kind: "object-count", value: 1 },
    { kind: "object-kind", nativeKind: "altar" },
    { kind: "transition" },
    { kind: "unknown" },
    { kind: "boundary" },
    { kind: "slope-above", value: 1 },
    { kind: "organization-group-count", value: 1 },
  ];
  const archetypes: SpatialArchetype[] = kinds.map((feature, index) => ({
    id: `unknown-${index}`,
    namespace: "test",
    label: `unknown-${index}`,
    revision: "1",
    features: [
      {
        id: "f",
        kind: feature.kind,
        label: `feature-${index}`,
        role: "required",
        ...(feature.nativeKind === undefined
          ? {}
          : { nativeKind: feature.nativeKind }),
        ...(feature.value === undefined ? {} : { value: feature.value }),
      },
    ],
  }));
  const result = interpretSpatialStructure({
    projection: empty,
    archetypes,
    limits,
    clock: () => 5,
  });
  assert.ok(
    result.interpretation.candidates.every(
      (candidate) => candidate.assessment === "undetermined",
    ),
  );

  const topologyUnknown = projection({
    scope: { ...scope(), gameVersion: "1.0" },
    geometry: undefined,
    topology: {
      nodes: [],
      edges: [],
      unknownSeams: [
        {
          id: "s1",
          partitionId: "p0",
          neighborPartitionId: "p1",
          direction: "max-x",
          reason: "unobserved",
        },
      ],
    },
    organization: undefined,
  });
  const unknownHolds = interpretSpatialStructure({
    projection: topologyUnknown,
    archetypes: [archetypes[5]!],
    limits,
    clock: () => 5,
  });
  assert.equal(
    unknownHolds.interpretation.candidates[0]?.assessment,
    "supported",
  );

  const objects = projection({
    scope: { ...scope(), gameVersion: "1.0" },
    topology: undefined,
    organization: undefined,
    geometry: {
      representation: "grid-2d",
      freeRegions: [],
      boundaries: [],
      unknowns: [],
      objects: [
        {
          id: "obj:0",
          spaceId: "space-1",
          state: "present",
          partitionIds: ["p0"],
        },
      ],
    },
  });
  const missingKind = interpretSpatialStructure({
    projection: objects,
    archetypes: [
      {
        id: "missing-kind",
        namespace: "test",
        label: "missing-kind",
        revision: "1",
        features: [
          {
            id: "f",
            kind: "object-kind",
            label: "an object of any kind",
            role: "required",
          },
        ],
      },
    ],
    limits,
    clock: () => 5,
  });
  assert.equal(
    missingKind.interpretation.candidates[0]?.assessment,
    "undetermined",
  );
});

const fakeSource: SpatialArchetypeSource = {
  async findArchetypes() {
    return {
      archetypes: [archetypes[0]!],
      diagnostics: {
        completeness: "complete",
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated: false,
        issues: [],
      },
    };
  },
};

test("provider interpret requires a Knowledge source and returns zero model calls", async () => {
  const providerId = "spatial:interpret-provider";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const port = createFakeGridProvider({
    providerId,
    cells: { "0,0": "empty", "1,0": "empty" },
    bounds: { minX: 0, minY: 0, maxX: 1, maxY: 1 },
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
  const query = {
    operation: "interpret" as const,
    scope,
    limits: SPATIAL_DEFAULT_LIMITS,
    evidenceUse: "current-assessment" as const,
    detail: "summary" as const,
    target: {
      kind: "metric-window" as const,
      bounds: {
        kind: "bounds-2d" as const,
        frameRef,
        min: [0, 0] as const,
        max: [1, 1] as const,
      },
    },
    knowledgeScope: { type: "global" as const },
    maxModelCalls: 0,
  };
  const withoutSource = createSpatialCognitionProvider({ facts: bridge });
  const unsupported = await withoutSource.query(query, makeContext(scope));
  assert.equal(unsupported.completion, "unsupported");

  const provider = createSpatialCognitionProvider({
    facts: bridge,
    archetypes: fakeSource,
  });
  const result = await provider.query(query, makeContext(scope));
  assert.equal(result.operation, "interpret");
  assert.ok(result.projection?.interpretation !== undefined);
  assert.equal(result.work.modelCalls, 0);
  assert.equal(result.projection?.interpretation?.modelCalls, 0);
  assert.ok((result.assessments?.length ?? 0) > 0);
  assert.ok(
    result.assessments?.every(
      (assessment) => assessment.ref.providerId === providerId,
    ),
  );
  assert.ok((result.informationNeeds?.length ?? 0) > 0);

  const modelRequested = await provider.query(
    {
      ...query,
      maxModelCalls: 1,
      limits: { ...SPATIAL_DEFAULT_LIMITS, maxModelCalls: 1 },
    },
    makeContext(scope),
  );
  assert.ok(
    modelRequested.informationNeeds?.some(
      (need) => need.id === "need:model-interpreter",
    ),
  );
  assert.equal(modelRequested.work.modelCalls, 0);

  const partialSource: SpatialArchetypeSource = {
    async findArchetypes() {
      return {
        archetypes: [],
        diagnostics: {
          completeness: "partial",
          failedProviderIds: ["knowledge:partial"],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [
            {
              providerId: "knowledge:partial",
              code: "knowledge.partial",
              retryable: true,
              message: "some prototypes were unavailable",
            },
          ],
        },
      };
    },
  };
  const partialProvider = createSpatialCognitionProvider({
    facts: bridge,
    archetypes: partialSource,
  });
  const partial = await partialProvider.query(query, makeContext(scope));
  assert.equal(partial.completion, "partial");
  assert.ok(partial.partialReasons?.includes("read"));
});

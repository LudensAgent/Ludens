import assert from "node:assert/strict";
import test from "node:test";

import type { ContextEntry } from "@ludensagent/core/context/types.ts";
import {
  createCognitiveContextPort,
} from "@ludensagent/core/extensions/cognitive-context-adapter.ts";
import {
  createCognitiveResourceProvider,
} from "@ludensagent/core/extensions/cognitive-resource-provider.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import type {
  ResourceQueryLimits,
} from "@ludensagent/core/extensions/types.ts";
import {
  DomainProviderError,
  type EvidenceRef,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  createAssessment,
  createBlueprint,
  createCognitiveAssetProvider,
  createConstructionPlan,
  createDesignStudy,
  createInMemoryCognitiveAssetStore,
  createPlan,
  createPlanAttempt,
  createProject,
  revisePlan,
  type CognitiveAsset,
  type CognitiveAssetProvider,
} from "@ludensagent/cognitive-resources/cognition";
import { TEST_ACCESS } from "./helpers.ts";
import {
  resourceView,
  TEST_LIMITS,
} from "./resource-helpers.ts";

const SPATIAL_REF: ResourceRef = {
  providerId: "spatial",
  resourceType: "spatial-projection",
  resourceId: "projection-1",
  revision: "r1",
};

const KNOWLEDGE_REF: ResourceRef = {
  providerId: "knowledge",
  resourceType: "document",
  resourceId: "building",
  revision: "k1",
};

const RESOURCE_SCOPE: ResourceScope = {
  type: "project",
  projectId: "project-1",
};

function evidence(id: string): EvidenceRef {
  return {
    id,
    source: {
      providerId: "world",
      resourceType: "observation",
      resourceId: `obs-${id}`,
    },
    relation: "supports",
    excerpt: `observed ${id}`,
  };
}

function fixtures(): readonly CognitiveAsset[] {
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    goalRef: {
      providerId: "agent",
      resourceType: "goal",
      resourceId: "goal-1",
      revision: "g1",
    },
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    at: 1,
  });
  const design = createDesignStudy({
    id: "study-1",
    revision: "study-r1",
    projectId: "project-1",
    requirements: [
      {
        id: "req-1",
        statement: "workshop fits",
        kind: "functional",
        priority: "required",
      },
    ],
    alternatives: [
      {
        id: "alt-1",
        title: "timber",
        summary: "timber alternative",
        coverage: [
          {
            requirementId: "req-1",
            status: "covered",
            evidence: [evidence("coverage")],
          },
        ],
        constraints: [],
        tradeoffs: [],
        risks: [],
        resourceEstimates: [],
        spatialRefs: [SPATIAL_REF],
        evidence: [evidence("design")],
      },
    ],
    evidence: [evidence("study")],
    at: 2,
  });
  const blueprint = createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: {
        statement: "build a workshop",
        requirementIds: ["req-1"],
      },
      components: [
        {
          id: "wall",
          kind: "wall",
          label: "secret-wall",
          requirementIds: ["req-1"],
        },
      ],
      relations: [],
      representation: { kind: "topological", nodes: ["wall"] },
      provenance: {
        recordedAt: 3,
        requirementIds: ["req-1"],
        spatialRefs: [SPATIAL_REF],
        knowledgeRefs: [KNOWLEDGE_REF],
        evidence: [evidence("blueprint")],
      },
      createdAt: 3,
    },
  });
  const construction = createConstructionPlan({
    id: "construction-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      blueprint,
      blueprintRef: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: "blueprint-1",
        revision: "rev-1",
      },
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      tasks: [
        {
          id: "task-1",
          phaseId: "phase-1",
          objective: "raise the wall",
          capabilityRequirements: [
            {
              id: "cap-1",
              capability: "masonry",
              criticality: "required",
            },
          ],
        },
      ],
      resourceFacts: [],
      evidence: [evidence("construction")],
      createdAt: 4,
    },
  });
  const plan = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "active",
      activities: [],
      designRef: {
        providerId: "cognitive",
        resourceType: "design",
        resourceId: "study-1",
        revision: "study-r1",
      },
      blueprintRef: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: "blueprint-1",
        revision: "rev-1",
      },
      evidence: [evidence("plan")],
      createdAt: 5,
    },
  });
  const assessment = createAssessment({
    id: "assessment-1",
    kind: "construction",
    projectId: "project-1",
    target: {
      providerId: "cognitive",
      resourceType: "construction-plan",
      resourceId: "construction-1",
      revision: "rev-1",
    },
    summary: "wall is not yet observed",
    checks: [
      {
        id: "c1",
        statement: "wall exists",
        expected: "wall present",
        observed: "no wall",
        difference: "wall missing",
        status: "not-verified",
        evidence: [evidence("wall")],
        confidence: { kind: "qualitative", level: "medium" },
      },
    ],
    affectedTaskIds: ["task-1"],
    evidence: [evidence("assessment")],
    confidence: { kind: "qualitative", level: "medium" },
    at: 6,
  });
  const attempt = createPlanAttempt({
    id: "attempt-1",
    projectId: "project-1",
    planRef: {
      providerId: "cognitive",
      resourceType: "plan",
      resourceId: "plan-1",
      revision: "rev-1",
    },
    taskId: "task-1",
    status: "blocked",
    evidence: [evidence("execution")],
    outcome: [],
    blockers: [
      {
        id: "b1",
        kind: "resource",
        description: "stone missing",
        resource: {
          providerId: "world",
          resourceType: "material",
          resourceId: "stone",
        },
        evidence: [evidence("shortage")],
      },
    ],
    startedAt: 5,
    completedAt: 6,
  });
  return [
    { type: "project", value: project },
    { type: "design", value: design },
    { type: "blueprint", value: blueprint },
    { type: "construction-plan", value: construction },
    { type: "plan", value: plan },
    { type: "assessment", value: assessment },
    { type: "plan-attempt", value: attempt },
  ];
}

function assetStore() {
  let tick = 1;
  const store = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => tick++,
  });
  for (const asset of fixtures()) {
    store.put(asset);
  }
  return store;
}

function cognitiveProvider(
  store = assetStore(),
): CognitiveAssetProvider {
  return createCognitiveAssetProvider({ store });
}

function boundedLimits(maxReadChars: number): ResourceQueryLimits {
  return { ...TEST_LIMITS, maxReadChars };
}

test("P3 cognitive summaries disclose references without full assets", async () => {
  const port = createCognitiveContextPort({
    provider: cognitiveProvider(),
    resourceScope: RESOURCE_SCOPE,
    clock: () => 100,
    maxContentChars: 80,
  });
  const result = await port.query({ query: "workshop" });
  assert.equal(result.entries.length, 2);
  for (const entry of result.entries) {
    assert.equal(entry.source, "cognitive");
    assert.equal(entry.provenance, "summary");
    assert.equal(entry.synthetic, true);
    assert.equal(entry.freshness, "unknown");
    assert.ok(entry.content.length <= 80);
    assert.equal(typeof entry.metadata?.cognitiveRef, "object");
    assert.equal(typeof entry.metadata?.cognitiveReadRef, "object");
    assert.equal(entry.content.includes("secret-wall"), false);
  }
  const blueprint = result.entries.find(
    (entry) => entry.metadata?.assetType === "blueprint",
  );
  assert.ok(blueprint !== undefined);
  assert.equal(
    (blueprint.metadata?.cognitiveRef as ResourceRef).resourceType,
    "blueprint",
  );
  assert.deepEqual(result.diagnostics, {
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [],
  });

  const all = await port.query({ query: "" });
  assert.equal(all.entries.length, 7);
  const limited = await port.query({ query: "", limit: 2 });
  assert.equal(limited.entries.length, 2);
  assert.equal(limited.diagnostics?.completeness, "partial");
  assert.equal(limited.diagnostics?.truncated, true);
});

test("P3 cognitive defaults and global scope preserve optional fields", async () => {
  const port = createCognitiveContextPort({
    provider: cognitiveProvider(),
    resourceScope: { type: "global" },
  });
  const controller = new AbortController();
  const result = await port.query({
    query: "",
    signal: controller.signal,
  });
  assert.equal(result.entries.length, 7);
  const attempt = result.entries.find(
    (entry) => entry.metadata?.assetType === "plan-attempt",
  );
  assert.ok(attempt !== undefined);
  assert.equal(attempt.metadata?.projectId, "project-1");
  assert.equal(attempt.metadata?.status, "blocked");
  assert.equal(attempt.metadata?.statusKind, "plan-attempt");
  assert.ok(attempt.content.length <= 2_000);
  assert.ok((attempt.references ?? []).length > 0);
});

test("P3 cognitive port relays partial diagnostics and issues", async () => {
  const partial: CognitiveAssetProvider = {
    identity: {
      providerId: "cognitive",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    async query() {
      return {
        summaries: [],
        diagnostics: {
          completeness: "partial",
          failedProviderIds: ["cognitive-remote"],
          notQueriedProviderIds: ["cognitive-cache"],
          truncated: true,
          issues: [
            {
              providerId: "cognitive-remote",
              code: "provider_timeout",
              retryable: true,
              message: "slow",
            },
          ],
          nextCursor: "2",
        },
      };
    },
    async read() {
      throw new DomainProviderError("not_found", "missing");
    },
  };
  const port = createCognitiveContextPort({
    provider: partial,
    resourceScope: RESOURCE_SCOPE,
  });
  const result = await port.query({ query: "workshop" });
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.diagnostics, {
    completeness: "partial",
    failedProviderIds: ["cognitive-remote"],
    notQueriedProviderIds: ["cognitive-cache"],
    truncated: true,
    issues: [
      {
        providerId: "cognitive-remote",
        code: "provider_timeout",
        retryable: true,
        message: "slow",
      },
    ],
    nextCursor: "2",
  });
});

test("S5 integration links project, spatial refs, design, blueprint, construction and assessment", async () => {
  const assets = fixtures();
  const byType = new Map(assets.map((asset) => [asset.type, asset]));
  const design = byType.get("design");
  const blueprint = byType.get("blueprint");
  const construction = byType.get("construction-plan");
  const assessment = byType.get("assessment");
  assert.ok(
    design?.type === "design" &&
      blueprint?.type === "blueprint" &&
      construction?.type === "construction-plan" &&
      assessment?.type === "assessment",
  );

  const project = byType.get("project");
  assert.ok(project?.type === "project");
  assert.deepEqual(project.value.goalRef, {
    providerId: "agent",
    resourceType: "goal",
    resourceId: "goal-1",
    revision: "g1",
  });
  assert.deepEqual(
    design.value.alternatives[0]?.spatialRefs[0],
    SPATIAL_REF,
  );
  const blueprintRevision = blueprint.value.revisions.find(
    (revision) => revision.id === blueprint.value.currentRevisionId,
  )!;
  assert.deepEqual(blueprintRevision.provenance.spatialRefs, [SPATIAL_REF]);
  assert.deepEqual(
    blueprintRevision.provenance.knowledgeRefs,
    [KNOWLEDGE_REF],
  );
  const constructionRevision = construction.value.revisions.find(
    (revision) => revision.id === construction.value.currentRevisionId,
  )!;
  assert.deepEqual(constructionRevision.blueprintRef, {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: "blueprint-1",
    revision: "rev-1",
  });
  assert.equal(constructionRevision.capabilityRequirements.length, 1);
  assert.equal(
    constructionRevision.capabilityRequirements[0]?.capability,
    "masonry",
  );
  assert.equal(
    constructionRevision.capabilityRequirements[0]?.criticality,
    "required",
  );
  assert.deepEqual(assessment.value.target, {
    providerId: "cognitive",
    resourceType: "construction-plan",
    resourceId: "construction-1",
    revision: "rev-1",
  });
  assert.deepEqual(assessment.value.affectedTaskIds, ["task-1"]);
  assert.equal(assessment.value.status, "failed");

  const provider = cognitiveProvider();
  const summaries = await provider.query({}, { scope: RESOURCE_SCOPE });
  const summaryRefs = new Map(
    summaries.summaries.map((summary) => [summary.type, summary.ref]),
  );
  assert.deepEqual(summaryRefs.get("blueprint"), {
    providerId: "cognitive",
    resourceType: "blueprint",
    resourceId: "blueprint-1",
    revision: "rev-1",
  });
  const expanded = await provider.read(
    { ref: summaryRefs.get("assessment")!, mode: "exact" },
    { scope: RESOURCE_SCOPE },
  );
  assert.equal(expanded.asset?.type, "assessment");
});

test("P3 cognitive port maps provider failures into ExtensionError", async () => {
  const failing: CognitiveAssetProvider = {
    identity: {
      providerId: "cognitive",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    async query() {
      throw new DomainProviderError("permission_denied", "denied");
    },
    async read() {
      throw new DomainProviderError("permission_denied", "denied");
    },
  };
  const port = createCognitiveContextPort({
    provider: failing,
    resourceScope: RESOURCE_SCOPE,
  });
  await assert.rejects(
    port.query({ query: "workshop" }),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "resource_access_denied");
      return true;
    },
  );
});

test("P7 cognitive provider expands summaries to exact assets", async () => {
  const provider = cognitiveProvider();
  const resourceProvider = createCognitiveResourceProvider({
    provider,
    resourceScope: RESOURCE_SCOPE,
    clock: () => 100,
  });
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([resourceProvider]),
    limits: TEST_LIMITS,
    clock: () => 100,
    generateRequestId: () => "req_1",
  });
  const call = service.createCallContext();
  const query = await service.query(
    { source: "cognitive", query: "workshop", limit: 20 },
    call,
  );
  assert.equal(query.completeness, "complete");
  assert.equal(query.truncated, false);
  assert.equal(query.entries.length, 2);
  const summary = query.entries.find(
    (entry) => entry.metadata?.assetType === "blueprint",
  ) as ContextEntry;
  assert.ok(summary !== undefined);
  assert.equal(summary.content.includes("secret-wall"), false);

  const readRef = summary.metadata?.cognitiveReadRef as {
    providerId: string;
    documentId: string;
    version: string;
  };
  const read = await service.read(
    {
      ref: {
        providerId: readRef.providerId,
        documentId: readRef.documentId,
        version: readRef.version,
      },
      mode: "exact",
    },
    call,
  );
  assert.ok(read !== null);
  assert.equal(read.ref.version, "rev-1");
  assert.equal(read.truncated, false);
  assert.equal(read.entry.content.includes("secret-wall"), true);
  assert.equal(read.entry.source, "cognitive");
  assert.equal(read.entry.provenance, "source");
  assert.equal(
    (read.entry.metadata?.cognitiveRef as ResourceRef).resourceId,
    "blueprint-1",
  );
});

test("P7 cognitive provider bounds detail reads and rejects unknown ids", async () => {
  const provider = cognitiveProvider();
  const resourceProvider = createCognitiveResourceProvider({
    provider,
    resourceScope: RESOURCE_SCOPE,
    clock: () => 100,
  });
  const service = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([resourceProvider]),
    limits: boundedLimits(64),
    clock: () => 100,
    generateRequestId: () => "req_1",
  });
  const call = service.createCallContext();
  const read = await service.read(
    {
      ref: {
        providerId: "cognitive",
        documentId: "cognitive:blueprint:blueprint-1",
        version: "rev-1",
      },
      mode: "exact",
    },
    call,
  );
  assert.ok(read !== null);
  assert.equal(read.truncated, true);
  assert.ok(read.entry.content.length <= 64);
  const partial = JSON.parse(read.entry.content) as Record<string, unknown>;
  assert.equal(partial.truncated, true);
  assert.equal(partial.assetType, "blueprint");

  const preview = await resourceProvider.read!(
    {
      ref: {
        providerId: "cognitive",
        documentId: "cognitive:blueprint:blueprint-1",
        version: "rev-1",
      },
      mode: "exact",
    },
    { ...call, limits: { ...TEST_LIMITS, maxReadChars: 128 } },
  );
  assert.ok(preview !== null);
  const previewBody = JSON.parse(
    preview.entry.content,
  ) as Record<string, unknown>;
  assert.equal(previewBody.assetType, "blueprint");
  assert.equal(typeof previewBody.preview, "string");
  assert.equal(typeof previewBody.totalChars, "number");

  assert.equal(
    await service.read(
      {
        ref: {
          providerId: "cognitive",
          documentId: "other:blueprint:blueprint-1",
          version: "rev-1",
        },
        mode: "exact",
      },
      call,
    ),
    null,
  );
  assert.equal(
    await service.read(
      {
        ref: {
          providerId: "cognitive",
          documentId: "cognitive:blueprint:missing",
          version: "rev-1",
        },
        mode: "exact",
      },
      call,
    ),
    null,
  );
  await assert.rejects(
    service.read(
      {
        ref: {
          providerId: "cognitive",
          documentId: "cognitive:blueprint:blueprint-1",
        },
        mode: "exact",
      },
      call,
    ),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );
});

test("P7 cognitive provider serves explicit latest revisions", async () => {
  const store = assetStore();
  const planV1 = createPlan({
    id: "plan-2",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "draft",
      activities: [],
      createdAt: 10,
    },
  });
  const planV2 = revisePlan(
    planV1,
    {
      id: "rev-2",
      revision: "v2",
      status: "active",
      activities: [],
      createdAt: 11,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  store.put({ type: "plan", value: planV1 });
  store.put({ type: "plan", value: planV2 });
  const provider = cognitiveProvider(store);

  const latest = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "plan",
        resourceId: "plan-2",
        revision: "rev-1",
      },
      mode: "latest",
    },
    { scope: RESOURCE_SCOPE },
  );
  assert.equal(latest.asset?.value.id, "plan-2");
  assert.equal(
    "ref" in latest ? latest.ref.revision : undefined,
    "rev-2",
  );

  const exact = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "plan",
        resourceId: "plan-2",
        revision: "rev-1",
      },
      mode: "exact",
    },
    { scope: RESOURCE_SCOPE },
  );
  assert.equal(
    "ref" in exact ? exact.ref.revision : undefined,
    "rev-1",
  );
});

test("P7 cognitive provider validates document ids and maps failures", async () => {
  const provider = cognitiveProvider();
  const resourceProvider = createCognitiveResourceProvider({
    provider,
    resourceScope: RESOURCE_SCOPE,
  });
  const call = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req_1",
    signal: new AbortController().signal,
    limits: TEST_LIMITS,
  };
  for (const documentId of [
    "cognitive",
    "cognitive:",
    "cognitive:blueprint",
    "cognitive:blueprint:",
    "cognitive::blueprint-1",
    "cognitive:goal:blueprint-1",
    "other:blueprint:blueprint-1",
  ]) {
    assert.equal(
      await resourceProvider.read!(
        {
          ref: { providerId: "cognitive", documentId },
          mode: "latest",
        },
        call,
      ),
      null,
      documentId,
    );
  }
  const latest = await resourceProvider.read!(
    {
      ref: {
        providerId: "cognitive",
        documentId: "cognitive:plan:plan-1",
      },
      mode: "latest",
    },
    call,
  );
  assert.ok(latest !== null);
  assert.equal(latest.ref.version, "rev-1");

  const page = await resourceProvider.query(
    { query: "", cursor: "2", limit: 2 },
    call,
  );
  assert.equal(page.entries.length, 2);
  assert.equal(page.truncated, true);
  assert.equal(page.nextCursor, "4");

  const full = await resourceProvider.query(
    { query: "" },
    call,
  );
  assert.equal(full.entries.length, 7);
  assert.equal(full.truncated, false);

  const latestWithVersion = await resourceProvider.read!(
    {
      ref: {
        providerId: "cognitive",
        documentId: "cognitive:plan:plan-1",
        version: "rev-1",
      },
      mode: "latest",
    },
    call,
  );
  assert.ok(latestWithVersion !== null);
  assert.equal(latestWithVersion.ref.version, "rev-1");

  await assert.rejects(
    resourceProvider.read!(
      {
        ref: {
          providerId: "cognitive",
          documentId: "cognitive:plan:plan-1",
        },
        mode: "exact",
      },
      call,
    ),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "invalid_input");
      return true;
    },
  );

  const failing: CognitiveAssetProvider = {
    identity: {
      providerId: "cognitive",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    async query() {
      throw new DomainProviderError("cancelled", "stopped");
    },
    async read() {
      throw new DomainProviderError("storage_error", "broken");
    },
  };
  const failingProvider = createCognitiveResourceProvider({
    provider: failing,
    resourceScope: RESOURCE_SCOPE,
  });
  await assert.rejects(
    failingProvider.query({ query: "x" }, call),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "cancelled");
      return true;
    },
  );
  await assert.rejects(
    failingProvider.read!(
      {
        ref: {
          providerId: "cognitive",
          documentId: "cognitive:plan:plan-1",
        },
        mode: "latest",
      },
      call,
    ),
    (error: unknown) => {
      assert.ok(error instanceof ExtensionError);
      assert.equal(error.code, "provider_unavailable");
      return true;
    },
  );

  const partial: CognitiveAssetProvider = {
    identity: {
      providerId: "cognitive",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    async query() {
      return {
        summaries: [],
        diagnostics: {
          completeness: "partial",
          failedProviderIds: ["remote"],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [
            {
              providerId: "remote",
              code: "provider_timeout",
              retryable: true,
              message: "slow",
            },
          ],
        },
      };
    },
    async read() {
      return { asset: null };
    },
  };
  const partialProvider = createCognitiveResourceProvider({
    provider: partial,
    resourceScope: RESOURCE_SCOPE,
  });
  const partialResult = await partialProvider.query(
    { query: "x" },
    call,
  );
  assert.equal(partialResult.completeness, "partial");
  assert.deepEqual(partialResult.issues, [
    {
      providerId: "remote",
      code: "provider_timeout",
      retryable: true,
      message: "slow",
    },
  ]);
});

test("P7 cognitive provider exposes no write surface", async () => {
  const provider = cognitiveProvider();
  const resourceProvider = createCognitiveResourceProvider({
    provider,
    resourceScope: RESOURCE_SCOPE,
  });
  assert.equal("put" in resourceProvider, false);
  assert.equal("read" in resourceProvider, true);
  const before = await provider.query({}, { scope: RESOURCE_SCOPE });
  const after = await provider.query({}, { scope: RESOURCE_SCOPE });
  assert.deepEqual(after.summaries, before.summaries);
});

import assert from "node:assert/strict";
import test from "node:test";

import {
  createAssessment,
  createStockPolicy,
  type CognitiveAsset,
  type CognitiveAssetProvider,
} from "@ludensagent/cognitive-resources/cognition";
import type {
  MemoryExactRef,
  MemoryProvider,
  MemoryQueryResult,
  MemoryReadResult,
  MemoryRecord,
  MemoryWriteResult,
} from "@ludensagent/cognitive-resources/memory";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  createCognitiveLearningEvidenceReader,
  createLearningEvidenceBridge,
  createMemoryLearningEvidenceReader,
  type LearningEvidenceReader,
} from "@ludensagent/core/extensions/learning-evidence.ts";

const SCOPE: ResourceScope = { type: "agent", agentId: "agent-1" };

function memoryProvider(record: MemoryRecord): MemoryProvider {
  return {
    identity: {
      providerId: "memory:fake",
      domain: "memory",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    async health() {
      return { status: "healthy" };
    },
    async store(): Promise<MemoryWriteResult> {
      throw new Error("not used");
    },
    async read(): Promise<MemoryReadResult | null> {
      return { ref: record.ref, record };
    },
    async retrieve(): Promise<MemoryQueryResult> {
      return {
        items: [],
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
}

function memoryRecord(
  overrides: Partial<MemoryRecord> = {},
): MemoryRecord {
  const ref: MemoryExactRef = {
    providerId: "memory:fake",
    resourceType: "memory",
    resourceId: "mem-1",
    revision: "rev-1",
  };
  return {
    ref,
    scope: SCOPE,
    kind: "experience",
    claim: "fact",
    category: "episodic",
    content: "a bounded action reported a cost",
    provenance: { kind: "agent_experience", recordedAt: 1_000 },
    evidenceRefs: [],
    occurredAt: 900,
    recordedAt: 1_000,
    relatedEntityIds: [],
    relatedGoalIds: [],
    derivedFrom: [],
    ...overrides,
  };
}

function cognitiveProvider(asset: CognitiveAsset): CognitiveAssetProvider {
  return {
    identity: {
      providerId: "cognitive:assets",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    async query() {
      return {
        summaries: [],
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
      };
    },
    async read(request) {
      return {
        asset,
        ref: {
          ...request.ref,
          resourceType: asset.type,
          resourceId: asset.value.id,
          revision: request.ref.revision ?? "r1",
        },
      };
    },
  };
}

const MEMORY_REF = {
  providerId: "memory:fake",
  resourceType: "memory",
  resourceId: "mem-1",
  revision: "rev-1",
} as const;

const COGNITIVE_REF = {
  providerId: "cognitive:assets",
  resourceType: "assessment",
  resourceId: "assessment-1",
  revision: "r1",
} as const;

test("Memory evidence preserves claim origin and time", async () => {
  const fact = createMemoryLearningEvidenceReader(
    memoryProvider(memoryRecord()),
  );
  const factBridge = createLearningEvidenceBridge({
    readers: [fact],
    scope: SCOPE,
    clock: () => 2_000,
  });
  const factDescriptor = await factBridge.resolve({
    ref: MEMORY_REF,
    sourceKind: "memory",
    relation: "supports",
  });
  assert.equal(factDescriptor.claimOrigin, "reported");
  assert.equal(factDescriptor.recordedAt, 1_000);
  assert.equal(factDescriptor.occurredAt, 900);

  const inferred = createMemoryLearningEvidenceReader(
    memoryProvider(
      memoryRecord({
        claim: "hypothesis",
        provenance: { kind: "model_inference", recordedAt: 1_000 },
      }),
    ),
  );
  const inferredBridge = createLearningEvidenceBridge({
    readers: [inferred],
    scope: SCOPE,
  });
  const inferredDescriptor = await inferredBridge.resolve({
    ref: MEMORY_REF,
    sourceKind: "memory",
    relation: "supports",
  });
  assert.equal(inferredDescriptor.claimOrigin, "inferred");
});

test("cognitive evidence distinguishes assessments from declared assets", async () => {
  const assessment = createAssessment({
    id: "assessment-1",
    kind: "resource",
    target: {
      providerId: "cognitive:assets",
      resourceType: "plan",
      resourceId: "plan-1",
      revision: "rev-1",
    },
    summary: "plan is feasible",
    checks: [
      {
        id: "check-1",
        statement: "the plan can be checked",
        expected: "a check exists",
        status: "unknown",
        evidence: [],
        confidence: { kind: "unknown" },
      },
    ],
    confidence: { kind: "qualitative", level: "low" },
    at: 1,
  });
  const assessmentReader = createCognitiveLearningEvidenceReader(
    cognitiveProvider({ type: "assessment", value: assessment }),
    () => 2_000,
  );
  const assessmentBridge = createLearningEvidenceBridge({
    readers: [assessmentReader],
    scope: SCOPE,
  });
  const assessmentDescriptor = await assessmentBridge.resolve({
    ref: COGNITIVE_REF,
    sourceKind: "cognitive-asset",
    relation: "supports",
  });
  assert.equal(assessmentDescriptor.claimOrigin, "inferred");
  assert.equal(assessmentDescriptor.completeness, "unknown");
  assert.equal(assessmentDescriptor.recordedAt, 1);

  const policy = createStockPolicy({
    id: "policy-1",
    revision: {
      id: "rev-1",
      revision: "1",
      status: "active",
      targets: [],
      evidence: [],
      createdAt: 1,
    },
  });
  const policyReader = createCognitiveLearningEvidenceReader(
    cognitiveProvider({ type: "stock-policy", value: policy }),
    () => 2_000,
  );
  const policyBridge = createLearningEvidenceBridge({
    readers: [policyReader],
    scope: SCOPE,
  });
  const policyDescriptor = await policyBridge.resolve({
    ref: {
      providerId: "cognitive:assets",
      resourceType: "stock-policy",
      resourceId: "policy-1",
      revision: "rev-1",
    },
    sourceKind: "cognitive-asset",
    relation: "supports",
  });
  assert.equal(policyDescriptor.claimOrigin, "reported");
});

test("bridge reports stale anchors, missing readers and cancellation", async () => {
  const staleReader: LearningEvidenceReader = {
    sourceKind: "execution-report",
    providerIds: ["execution:test"],
    async read(ref) {
      return {
        ref: { ...ref, revision: "newer-report" },
        recordedAt: 1_000,
        claimOrigin: "reported",
        completeness: "complete",
        resolution: "resolved",
      };
    },
  };
  const bridge = createLearningEvidenceBridge({
    readers: [staleReader],
    scope: SCOPE,
  });
  const stale = await bridge.resolve({
    ref: {
      providerId: "execution:test",
      resourceType: "execution-report",
      resourceId: "exec-1",
      revision: "report-1",
    },
    sourceKind: "execution-report",
    relation: "supports",
  });
  assert.equal(stale.resolution, "stale");
  assert.equal(stale.claimOrigin, "unknown");

  const missing = await bridge.resolve({
    ref: {
      providerId: "knowledge:test",
      resourceType: "knowledge",
      resourceId: "doc-1",
      revision: "v1",
    },
    sourceKind: "knowledge",
    relation: "supports",
  });
  assert.equal(missing.resolution, "unavailable");

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    bridge.resolve({
      ref: MEMORY_REF,
      sourceKind: "memory",
      relation: "supports",
      signal: controller.signal,
    }),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "cancelled",
  );
});

test("an observation reader must not relabel itself as inferred", async () => {
  const reader: LearningEvidenceReader = {
    sourceKind: "observation",
    providerIds: ["world:test"],
    async read(ref) {
      return {
        ref,
        recordedAt: 1_000,
        claimOrigin: "inferred",
        completeness: "complete",
        resolution: "resolved",
      };
    },
  };
  const bridge = createLearningEvidenceBridge({
    readers: [reader],
    scope: SCOPE,
  });
  await assert.rejects(
    bridge.resolve({
      ref: {
        providerId: "world:test",
        resourceType: "observation",
        resourceId: "obs-1",
        revision: "r1",
      },
      sourceKind: "observation",
      relation: "observed_at",
    }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_invalid_result",
  );
});

test("bridge rejects reader identity changes and unanchored memory reads", async () => {
  const wrongIdentity: LearningEvidenceReader = {
    sourceKind: "execution-report",
    providerIds: ["execution:test"],
    async read() {
      return {
        ref: {
          providerId: "execution:test",
          resourceType: "execution-report",
          resourceId: "other",
          revision: "report-1",
        },
        recordedAt: 1_000,
        claimOrigin: "reported",
        completeness: "complete",
        resolution: "resolved",
      };
    },
  };
  const bridge = createLearningEvidenceBridge({
    readers: [wrongIdentity],
    scope: SCOPE,
  });
  await assert.rejects(
    bridge.resolve({
      ref: {
        providerId: "execution:test",
        resourceType: "execution-report",
        resourceId: "exec-1",
        revision: "report-1",
      },
      sourceKind: "execution-report",
      relation: "supports",
    }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_invalid_result",
  );

  const reader = createMemoryLearningEvidenceReader(
    memoryProvider(memoryRecord()),
  );
  const memoryBridge = createLearningEvidenceBridge({
    readers: [reader],
    scope: SCOPE,
  });
  const unanchored = await memoryBridge.resolve({
    ref: {
      providerId: "memory:fake",
      resourceType: "memory",
      resourceId: "mem-1",
    },
    sourceKind: "memory",
    relation: "supports",
  });
  assert.equal(unanchored.resolution, "unavailable");
});

test("project evidence uses the project update time and a declared origin", async () => {
  const { createProject } = await import(
    "@ludensagent/cognitive-resources/cognition"
  );
  const project = createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: { type: "project", projectId: "project-1" } },
    at: 1,
  });
  const reader = createCognitiveLearningEvidenceReader(
    cognitiveProvider({ type: "project", value: project }),
    () => 9_999,
  );
  const bridge = createLearningEvidenceBridge({
    readers: [reader],
    scope: SCOPE,
  });
  const descriptor = await bridge.resolve({
    ref: {
      providerId: "cognitive:assets",
      resourceType: "project",
      resourceId: "project-1",
      revision: `p${project.updatedAt}`,
    },
    sourceKind: "cognitive-asset",
    relation: "supports",
  });
  assert.equal(descriptor.claimOrigin, "reported");
  assert.equal(descriptor.completeness, "complete");
  assert.equal(descriptor.recordedAt, project.updatedAt);
});

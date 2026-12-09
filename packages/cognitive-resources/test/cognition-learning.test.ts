import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DomainProviderError,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  createBehavioralTrait,
  createStockPolicy,
  type BehavioralTrait,
  type StockPolicy,
} from "@ludensagent/cognitive-resources/cognition/economics";
import {
  createInMemoryCognitiveAssetStorage,
  createInMemoryCognitiveAssetStore,
  createJsonFileCognitiveAssetStorage,
  createCognitiveLearningService,
  openCognitiveAssetStore,
  saveCognitiveAssetStore,
  type CognitiveAssetStorage,
  type CognitiveLearningService,
  type LearningEvidenceDescriptor,
} from "@ludensagent/cognitive-resources/cognition";
import type {
  MemoryExactRef,
  MemoryProvider,
  MemoryQueryResult,
  MemoryReadResult,
  MemoryWriteInput,
  MemoryWriteResult,
} from "@ludensagent/cognitive-resources/memory";
import { learningRecord, project } from "./cognition-asset-helpers.ts";

const SCOPE: ResourceScope = { type: "agent", agentId: "agent-1" };
const OTHER_SCOPE: ResourceScope = { type: "agent", agentId: "agent-2" };
const PROVIDER_ID = "cognitive:assets";

const EVIDENCE_REF = {
  providerId: "execution:test",
  resourceType: "execution-report",
  resourceId: "exec-1",
  revision: "report-1",
} as const;

function descriptor(
  relation: LearningEvidenceDescriptor["relation"] = "supports",
): LearningEvidenceDescriptor {
  return {
    sourceKind: "execution-report",
    ref: EVIDENCE_REF,
    relation,
    occurredAt: 900,
    recordedAt: 1_000,
    resolution: "resolved",
    claimOrigin: "reported",
    completeness: "complete",
  };
}

function proposal(overrides: Record<string, unknown> = {}) {
  return {
    summary: "The bounded action reported a cost of two units",
    claim: {
      kind: "interpretation",
      statement: "this action consumed two units in this environment",
      confidence: { kind: "qualitative", level: "low" },
    },
    hypothesis: "the cost may not generalize",
    unresolved: ["inventory was not independently observable"],
    target: {
      kind: "memory-write",
      memoryKind: "experience",
      category: "economic:action",
      content:
        "In environment A the bounded action reported a cost of two units; the inventory delta was not observed.",
      occurredAt: 900,
      confidence: { kind: "qualitative", level: "low" },
    },
    ...overrides,
  };
}

interface FakeMemory extends MemoryProvider {
  readonly inputs: MemoryWriteInput[];
  calls: number;
  failNextWith?: DomainProviderError;
  failNextAfterWriteWith?: DomainProviderError;
  failNextRawWith?: Error;
}

function fakeMemory(providerId = "memory:fake"): FakeMemory {
  const byKey = new Map<string, MemoryExactRef>();
  const byId = new Map<string, { input: MemoryWriteInput; ref: MemoryExactRef }>();
  let counter = 0;
  let calls = 0;
  const provider: FakeMemory = {
    identity: {
      providerId,
      domain: "memory",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    inputs: [],
    calls,
    async health() {
      return { status: "healthy" };
    },
    async store(input, context): Promise<MemoryWriteResult> {
      calls += 1;
      provider.calls = calls;
      if (provider.failNextRawWith !== undefined) {
        const error = provider.failNextRawWith;
        provider.failNextRawWith = undefined;
        throw error;
      }
      if (provider.failNextWith !== undefined) {
        const error = provider.failNextWith;
        provider.failNextWith = undefined;
        throw error;
      }
      if (input.idempotencyKey !== undefined) {
        const existing = byKey.get(input.idempotencyKey);
        if (existing !== undefined) {
          return { ref: existing, recordedAt: 2_000, deduplicated: true };
        }
      }
      if (context.scope.type !== "agent" || context.scope.agentId !== "agent-1") {
        throw new DomainProviderError("permission_denied", "foreign scope");
      }
      counter += 1;
      const ref: MemoryExactRef = {
        providerId,
        resourceType: "memory",
        resourceId: `mem-${counter}`,
        revision: `rev-${counter}`,
      };
      if (input.idempotencyKey !== undefined) {
        byKey.set(input.idempotencyKey, ref);
      }
      byId.set(ref.resourceId, { input, ref });
      provider.inputs.push(input);
      if (provider.failNextAfterWriteWith !== undefined) {
        const error = provider.failNextAfterWriteWith;
        provider.failNextAfterWriteWith = undefined;
        throw error;
      }
      return { ref, recordedAt: 2_000 };
    },
    async read(input) {
      const found = byId.get(input.ref.resourceId);
      if (found === undefined) {
        return null;
      }
      return {
        ref: found.ref,
        record: {
          ref: found.ref,
          scope: SCOPE,
          kind: found.input.kind,
          claim: found.input.claim,
          category: found.input.category,
          content: found.input.content,
          provenance: found.input.provenance,
          evidenceRefs: found.input.evidenceRefs ?? [],
          occurredAt: found.input.occurredAt,
          recordedAt: found.input.recordedAt ?? 2_000,
          relatedEntityIds: found.input.relatedEntityIds ?? [],
          relatedGoalIds: found.input.relatedGoalIds ?? [],
          derivedFrom: found.input.derivedFrom ?? [],
        },
      } as MemoryReadResult;
    },
    async retrieve(): Promise<MemoryQueryResult> {
      return {
        items: [...byId.values()].map(({ input, ref }) => ({
          ref,
          scope: SCOPE,
          kind: input.kind,
          claim: input.claim,
          category: input.category,
          summary: input.content,
          provenance: input.provenance,
          evidenceRefs: input.evidenceRefs ?? [],
          occurredAt: input.occurredAt,
          recordedAt: input.recordedAt ?? 2_000,
        })),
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
  return provider;
}

class FailingStorage implements CognitiveAssetStorage {
  readonly providerId = PROVIDER_ID;
  saves = 0;
  failSaveNumber?: number;
  readonly inner: CognitiveAssetStorage;

  constructor(inner: CognitiveAssetStorage) {
    this.inner = inner;
  }

  load() {
    return this.inner.load();
  }

  save(
    snapshot: Parameters<CognitiveAssetStorage["save"]>[0],
    options: Parameters<CognitiveAssetStorage["save"]>[1],
  ): number {
    this.saves += 1;
    if (this.failSaveNumber === this.saves) {
      throw new DomainProviderError("storage_error", "injected save failure");
    }
    return this.inner.save(snapshot, options);
  }
}

async function withService(
  run: (context: {
    service: CognitiveLearningService;
    store: ReturnType<typeof openCognitiveAssetStore>["store"];
    storage: CognitiveAssetStorage;
    memory: FakeMemory;
    persist: () => number;
    generation: { value: number };
  }) => Promise<void>,
  options: { memory?: MemoryProvider; wrapStorage?: boolean } = {},
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-learning-"));
  const inner = createJsonFileCognitiveAssetStorage({
    path: join(directory, "assets.json"),
    providerId: PROVIDER_ID,
  });
  const storage =
    options.wrapStorage === true ? new FailingStorage(inner) : inner;
  const opened = openCognitiveAssetStore(storage);
  const memory = fakeMemory();
  let tick = 1_000;
  let ids = 0;
  const service = createCognitiveLearningService({
    store: opened.store,
    storage,
    scope: SCOPE,
    actorId: "agent-1",
    memory: options.memory ?? memory,
    clock: () => {
      tick += 1;
      return tick;
    },
    generateId: () => `learning-${++ids}`,
  });
  const generation = { value: opened.generation };
  try {
    await run({
      service,
      store: opened.store,
      storage,
      memory: (options.memory ?? memory) as FakeMemory,
      persist: () => {
        generation.value = saveCognitiveAssetStore(
          opened.store,
          storage,
          generation.value,
        );
        return generation.value;
      },
      generation,
    });
  } finally {
    await memory.close?.();
    await rm(directory, { recursive: true, force: true });
  }
}

test("proposal persists a pending candidate without writing Memory", async () => {
  await withService(async ({ service, memory }) => {
    const result = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    assert.equal(result.approvable, true);
    assert.equal(result.record.revisions.length, 1);
    assert.equal(result.record.revisions[0]?.review.status, "pending");
    assert.equal(result.record.revisions[0]?.application.status, "not_applied");
    assert.equal(result.recordRef.revision, "r1");
    assert.equal(memory.calls, 0);
  });
});

test("reject and defer never write or revise a target", async () => {
  await withService(async ({ service, memory }) => {
    for (const action of ["reject", "defer"] as const) {
      const proposed = await service.propose({
        input: proposal({ summary: `${action} candidate` }),
        evidence: [descriptor()],
        counterEvidence: [],
      });
      const result = await service.review({
        ref: proposed.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action,
        reason: "not enough independent evidence",
      });
      assert.equal(
        result.reviewStatus,
        action === "reject" ? "rejected" : "deferred",
      );
      assert.equal(result.applicationStatus, "not_applied");
      assert.equal(result.targetRef, undefined);
      await assert.rejects(
        service.review({
          ref: proposed.recordRef,
          expectedProposalHash: proposed.proposalDigest,
          action: "accept",
        }),
        (error: unknown) =>
          error instanceof DomainProviderError &&
          error.code === "invalid_input",
      );
    }
    assert.equal(memory.calls, 0);
  });
});

test("accept writes one Memory record and a retry reuses the frozen approval", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const accepted = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(accepted.reviewStatus, "accepted");
    assert.equal(accepted.applicationStatus, "applied");
    assert.ok(accepted.targetRef);
    assert.equal(memory.calls, 1);
    assert.equal(memory.inputs.length, 1);

    const retried = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(retried.applicationStatus, "applied");
    assert.deepEqual(retried.targetRef, accepted.targetRef);
    assert.equal(memory.calls, 1);
    assert.equal(memory.inputs.length, 1);
  });
});

test("proposal hash mismatch and unanchored evidence cannot be approved", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    await assert.rejects(
      service.review({
        ref: proposed.recordRef,
        expectedProposalHash: "sha256:wrong",
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "stale_reference",
    );

    const unanchored = await service.propose({
      input: proposal({ summary: "unanchored candidate" }),
      evidence: [
        {
          ...descriptor(),
          ref: {
            providerId: "execution:test",
            resourceType: "execution-report",
            resourceId: "exec-2",
          },
          resolution: "partial",
        },
      ],
      counterEvidence: [],
    });
    assert.equal(unanchored.approvable, false);
    await assert.rejects(
      service.review({
        ref: unanchored.recordRef,
        expectedProposalHash: unanchored.proposalDigest,
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
    assert.equal(memory.calls, 0);
  });
});

test("a lost Memory response becomes unknown and reconciles with the same key", async () => {
  await withService(async ({ service, memory }) => {
    memory.failNextAfterWriteWith = new DomainProviderError(
      "cancelled",
      "response lost after acceptance",
    );
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const first = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(first.applicationStatus, "unknown");
    assert.equal(memory.inputs.length, 1);
    const key = memory.inputs[0]?.idempotencyKey;
    assert.ok(key);

    const retried = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(retried.applicationStatus, "applied");
    assert.equal(memory.inputs.length, 1);
    assert.equal(memory.inputs[0]?.idempotencyKey, key);
  });
});

test("a receipt save failure leaves the target written once and is reconciled", async () => {
  await withService(
    async ({ service, memory, storage }) => {
      const failing = storage as FailingStorage;
      // Save #1 is the proposal; #2 is accepted/applying; #3 is the receipt.
      failing.failSaveNumber = 3;
      const proposed = await service.propose({
        input: proposal(),
        evidence: [descriptor()],
        counterEvidence: [],
      });
      await assert.rejects(
        service.review({
          ref: proposed.recordRef,
          expectedProposalHash: proposed.proposalDigest,
          action: "accept",
        }),
        (error: unknown) =>
          error instanceof DomainProviderError &&
          error.code === "storage_error" &&
          (error.details as { applicationStatus?: string } | undefined)
            ?.applicationStatus === "unknown",
      );
      assert.equal(memory.inputs.length, 1);
      failing.failSaveNumber = undefined;
      const retried = await service.review({
        ref: proposed.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action: "accept",
      });
      assert.equal(retried.applicationStatus, "applied");
      assert.equal(memory.inputs.length, 1);
    },
    { wrapStorage: true },
  );
});

function policyAsset(id: string): StockPolicy {
  return createStockPolicy({
    id,
    revision: {
      id: `${id}-rev-1`,
      revision: "1",
      status: "active",
      targets: [],
      evidence: [],
      createdAt: 100,
    },
  });
}

test("stock-policy revision applies atomically and preserves the old exact ref", async () => {
  await withService(async ({ store, storage, persist }) => {
    const policy = policyAsset("policy-1");
    const oldRef = store.put({ type: "stock-policy", value: policy });
    persist();
    const target = {
      kind: "stock-policy-revision" as const,
      policyRef: oldRef,
      expectedCurrentRevisionId: policy.currentRevisionId,
      revision: {
        id: "policy-1-rev-2",
        revision: "2",
        status: "paused" as const,
        targets: [],
        evidence: [],
        createdAt: 200,
      },
    };
    const globalScopeService = createCognitiveLearningService({
      store,
      storage,
      scope: { type: "global" },
      actorId: "agent-1",
      clock: () => 300,
      generateId: () => "learning-domain",
    });
    const proposed = await globalScopeService.propose({
      input: proposal({
        summary: "the policy should be paused",
        target,
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    // The service bound to a non-global scope cannot revise a global-only
    // asset; use the global-scope service for this domain path.
    assert.equal(proposed.approvable, true);
    const accepted = await globalScopeService.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(accepted.applicationStatus, "applied");
    assert.ok(accepted.targetRef);
    assert.equal(accepted.targetRef?.revision, "policy-1-rev-2");

    const old = store.get(oldRef, "exact", { type: "global" });
    assert.ok(old !== undefined);
    assert.equal(
      (old.asset.value as StockPolicy).currentRevisionId,
      "policy-1-rev-1",
    );
    const latest = store.get(
      {
        providerId: PROVIDER_ID,
        resourceType: "stock-policy",
        resourceId: "policy-1",
      },
      "latest",
      { type: "global" },
    );
    assert.equal(
      (latest?.asset.value as StockPolicy).currentRevisionId,
      "policy-1-rev-2",
    );
  });
});

test("a stale domain target revision fails without applying", async () => {
  await withService(async ({ store, storage, persist }) => {
    const policy = policyAsset("policy-2");
    const oldRef = store.put({ type: "stock-policy", value: policy });
    persist();
    const service = createCognitiveLearningService({
      store,
      storage,
      scope: { type: "global" },
      clock: () => 300,
      generateId: () => "learning-stale",
    });
    const revision = {
      id: "policy-2-rev-2",
      revision: "2",
      status: "paused" as const,
      targets: [],
      evidence: [],
      createdAt: 200,
    };
    const proposed = await service.propose({
      input: proposal({
        summary: "stale revision candidate",
        target: {
          kind: "stock-policy-revision",
          policyRef: oldRef,
          expectedCurrentRevisionId: revision.id,
          revision,
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const result = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(result.applicationStatus, "failed");
    assert.equal(result.targetRef, undefined);
    const latest = store.get(
      {
        providerId: PROVIDER_ID,
        resourceType: "stock-policy",
        resourceId: "policy-2",
      },
      "latest",
      { type: "global" },
    );
    assert.equal(
      (latest?.asset.value as StockPolicy).currentRevisionId,
      "policy-2-rev-1",
    );
  });
});

test("a corrected candidate supersedes the old Memory without rewriting it", async () => {
  await withService(async ({ service, memory }) => {
    const first = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const firstAccept = await service.review({
      ref: first.recordRef,
      expectedProposalHash: first.proposalDigest,
      action: "accept",
    });
    assert.equal(firstAccept.applicationStatus, "applied");
    const oldRef = firstAccept.targetRef;
    assert.ok(oldRef);

    const counter: LearningEvidenceDescriptor = {
      ...descriptor("contradicts"),
      ref: {
        providerId: "execution:test",
        resourceType: "execution-report",
        resourceId: "exec-2",
        revision: "report-2",
      },
    };
    const corrected = await service.propose({
      input: proposal({
        summary: "a later run reported a smaller cost",
        target: {
          kind: "memory-write",
          memoryKind: "experience",
          category: "economic:action",
          content:
            "environment B: a later run reported a cost of one unit; this corrects the earlier two-unit statement",
          occurredAt: 1_100,
          supersedes: oldRef as MemoryExactRef,
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [counter],
    });
    const correctedAccept = await service.review({
      ref: corrected.recordRef,
      expectedProposalHash: corrected.proposalDigest,
      action: "accept",
    });
    assert.equal(correctedAccept.applicationStatus, "applied");
    assert.notDeepEqual(correctedAccept.targetRef, oldRef);
    const latestInput = memory.inputs[memory.inputs.length - 1];
    assert.deepEqual(latestInput?.supersedes, oldRef);
    const oldRead = await memory.read(
      { ref: oldRef as MemoryExactRef },
      { scope: SCOPE },
    );
    assert.ok(oldRead !== null);
  });
});

function traitAsset(id: string): BehavioralTrait {
  const evidence = (evidenceId: string) => [
    {
      id: evidenceId,
      source: {
        providerId: "world:test",
        resourceType: "observation",
        resourceId: `obs-${evidenceId}`,
        revision: "rev-1",
      },
      relation: "observed_at" as const,
    },
  ];
  return createBehavioralTrait({
    id,
    revision: {
      id: `${id}-rev-1`,
      revision: "1",
      name: "cautious",
      statement: "keeps reserve before acting",
      status: "candidate",
      supporting: [
        {
          id: "obs-1",
          kind: "supports" as const,
          observation: "reserved materials before building",
          context: "building",
          evidence: evidence("e1"),
          at: 100,
        },
        {
          id: "obs-2",
          kind: "supports" as const,
          observation: "reserved materials before mining",
          context: "mining",
          evidence: evidence("e2"),
          at: 101,
        },
      ],
      counter: [],
      contexts: ["building", "mining"],
      confidence: { kind: "qualitative", level: "low" },
      lastReviewedAt: 100,
      sourceRefs: [],
      evidence: [],
      createdAt: 100,
    },
  });
}

test("behavioral-trait revision applies without any action side effect", async () => {
  await withService(async ({ store, storage, persist }) => {
    const trait = traitAsset("trait-1");
    const oldRef = store.put({ type: "behavioral-trait", value: trait });
    persist();
    const service = createCognitiveLearningService({
      store,
      storage,
      scope: { type: "global" },
      clock: () => 300,
      generateId: () => "learning-trait",
    });
    const proposed = await service.propose({
      input: proposal({
        summary: "promote the reviewed trait",
        target: {
          kind: "behavioral-trait-revision",
          traitRef: oldRef,
          expectedCurrentRevisionId: trait.currentRevisionId,
          revision: {
            ...trait.revisions[0]!,
            id: "trait-1-rev-2",
            revision: "2",
            status: "active",
            lastReviewedAt: 200,
          },
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const accepted = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(accepted.applicationStatus, "applied");
    assert.equal(accepted.targetRef?.revision, "trait-1-rev-2");
    const old = store.get(oldRef, "exact", { type: "global" });
    assert.ok(old !== undefined);
    assert.equal(
      (old.asset.value as BehavioralTrait).currentRevisionId,
      "trait-1-rev-1",
    );
    const assets = store.snapshot().snapshots.map((entry) => entry.asset.type);
    assert.deepEqual(
      [...new Set(assets)].sort(),
      ["behavioral-trait", "learning-record"],
    );
  });
});

test("deferred candidates can be accepted later when material arrives", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const deferred = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "defer",
      reason: "wait for the independent observation",
    });
    assert.equal(deferred.reviewStatus, "deferred");
    assert.equal(deferred.applicationStatus, "not_applied");
    assert.equal(memory.calls, 0);

    const accepted = await service.review({
      ref: deferred.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(accepted.reviewStatus, "accepted");
    assert.equal(accepted.applicationStatus, "applied");
    assert.equal(memory.inputs.length, 1);
  });
});

test("a resumed permission failure stays unknown instead of failed-no-effect", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    memory.failNextWith = new DomainProviderError(
      "cancelled",
      "response lost",
    );
    const first = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(first.applicationStatus, "unknown");

    memory.failNextWith = new DomainProviderError(
      "permission_denied",
      "scope changed",
    );
    const resumed = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(resumed.applicationStatus, "unknown");
    const current = resumed.record.revisions.at(-1);
    assert.equal(current?.application.status, "unknown");
    assert.match(
      current?.application.status === "unknown"
        ? current.application.diagnostic
        : "",
      /blocked/,
    );
    assert.equal(memory.inputs.length, 0);
  });
});

test("a first-attempt definite Memory rejection is failed with no effect", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    memory.failNextWith = new DomainProviderError(
      "permission_denied",
      "write is not allowed",
    );
    const failed = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(failed.applicationStatus, "failed");
    const current = failed.record.revisions.at(-1);
    assert.equal(current?.application.status, "failed");
    assert.equal(
      current?.application.status === "failed"
        ? current.application.noEffectProven
        : false,
      true,
    );
    assert.equal(memory.inputs.length, 0);
  });
});

test("review rejects unknown refs and acceptance without a Memory provider", async () => {
  await withService(async ({ service, store, storage, memory }) => {
    await assert.rejects(
      service.review({
        ref: {
          providerId: PROVIDER_ID,
          resourceType: "learning-record",
          resourceId: "missing",
          revision: "r1",
        },
        expectedProposalHash: "sha256:missing",
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === "not_found",
    );

    const withoutMemory = createCognitiveLearningService({
      store,
      storage,
      scope: SCOPE,
      clock: () => 5_000,
      generateId: () => "learning-no-memory",
    });
    const proposed = await withoutMemory.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    assert.equal(proposed.approvable, false);
    await assert.rejects(
      withoutMemory.review({
        ref: proposed.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input" &&
        JSON.stringify(error.details).includes("no Memory provider"),
    );
    assert.equal(memory.inputs.length, 0);
  });
});

test("cancelled proposals do not persist a candidate", async () => {
  await withService(async ({ service, storage }) => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      service.propose(
        {
          input: proposal(),
          evidence: [descriptor()],
          counterEvidence: [],
        },
        { signal: controller.signal },
      ),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === "cancelled",
    );
    assert.equal(storage.load(), undefined);
  });
});

test("learning records are scope-isolated and snapshots migrate to v2", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-learning-scope-"));
  const store = createInMemoryCognitiveAssetStore({
    providerId: PROVIDER_ID,
  });
  const storage = createJsonFileCognitiveAssetStorage({
    path: join(directory, "assets.json"),
    providerId: PROVIDER_ID,
  });
  try {
    const serviceA = createCognitiveLearningService({
      store,
      storage,
      scope: SCOPE,
      clock: () => 1_000,
      generateId: () => "shared-id",
    });
    const serviceB = createCognitiveLearningService({
      store,
      storage,
      scope: OTHER_SCOPE,
      clock: () => 1_000,
      generateId: () => "shared-id",
    });
    const proposedA = await serviceA.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    // A foreign scope cannot read the candidate by exact ref.
    assert.equal(
      store.get(proposedA.recordRef, "exact", OTHER_SCOPE),
      undefined,
    );
    assert.equal(store.get(proposedA.recordRef, "exact", undefined), undefined);
    // The same record id cannot be reused under another scope.
    await assert.rejects(
      serviceB.propose({
        input: proposal(),
        evidence: [descriptor()],
        counterEvidence: [],
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const v1 = createInMemoryCognitiveAssetStore({
    providerId: PROVIDER_ID,
    snapshot: { version: 1, providerId: PROVIDER_ID, snapshots: [] },
  });
  assert.deepEqual(v1.snapshot().version, 2);
  assert.throws(
    () =>
      createInMemoryCognitiveAssetStore({
        providerId: PROVIDER_ID,
        snapshot: {
          version: 1,
          providerId: PROVIDER_ID,
          snapshots: store.snapshot().snapshots,
        },
      }),
    /version 1 does not support learning records/,
  );
});

test("domain targets are unapprovable outside a global owner scope", async () => {
  await withService(async ({ service, store, persist }) => {
    const policy = policyAsset("policy-scope");
    const ref = store.put({ type: "stock-policy", value: policy });
    persist();
    const proposed = await service.propose({
      input: proposal({
        summary: "agent-scope policy revision",
        target: {
          kind: "stock-policy-revision",
          policyRef: ref,
          expectedCurrentRevisionId: policy.currentRevisionId,
          revision: {
            id: "policy-scope-rev-2",
            revision: "2",
            status: "paused",
            targets: [],
            evidence: [],
            createdAt: 200,
          },
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    assert.equal(proposed.approvable, false);
    await assert.rejects(
      service.review({
        ref: proposed.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
  });
});

test("a missing domain target becomes a definite failed application", async () => {
  await withService(async ({ store, storage }) => {
    const service = createCognitiveLearningService({
      store,
      storage,
      scope: { type: "global" },
      clock: () => 300,
      generateId: () => "learning-missing-target",
    });
    const proposed = await service.propose({
      input: proposal({
        summary: "missing target",
        target: {
          kind: "stock-policy-revision",
          policyRef: {
            providerId: PROVIDER_ID,
            resourceType: "stock-policy",
            resourceId: "missing-policy",
            revision: "rev-1",
          },
          expectedCurrentRevisionId: "rev-1",
          revision: {
            id: "rev-2",
            revision: "2",
            status: "paused",
            targets: [],
            evidence: [],
            createdAt: 2,
          },
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const result = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(result.applicationStatus, "failed");
    const current = result.record.revisions.at(-1);
    assert.equal(current?.application.status, "failed");
  });
});

test("an accepted record cannot be rejected and a superseded ref cannot be retried", async () => {
  await withService(async ({ service }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const accepted = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    await assert.rejects(
      service.review({
        ref: accepted.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action: "reject",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
  });
});

test("a Memory target with every optional field carries them into the payload", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal({
        summary: "full optional candidate",
        target: {
          kind: "memory-write",
          memoryKind: "semantic",
          category: "economic:summary",
          content: "a summarized cost experience",
          contentMediaType: "text/plain",
          occurredAt: 900,
          confidence: { kind: "qualitative", level: "medium" },
          freshness: { status: "historical", recordedAt: 900 },
          applicability: { gameVersion: "1.0", worldId: "world-1" },
          relatedEntityIds: ["entity-1"],
          relatedGoalIds: ["goal-1"],
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const accepted = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(accepted.applicationStatus, "applied");
    const input = memory.inputs[0];
    assert.equal(input?.kind, "semantic");
    assert.equal(input?.contentMediaType, "text/plain");
    assert.equal(input?.applicability?.worldId, "world-1");
    assert.deepEqual(input?.relatedEntityIds, ["entity-1"]);
    assert.deepEqual(input?.confidence, {
      kind: "qualitative",
      level: "medium",
    });
    assert.deepEqual(input?.freshness, {
      status: "historical",
      recordedAt: 900,
    });
  });
});

test("zero-evidence candidates are unapprovable and a plain provider error stays unknown", async () => {
  await withService(async ({ service, memory }) => {
    const bare = await service.propose({
      input: proposal(),
      evidence: [],
      counterEvidence: [],
    });
    assert.equal(bare.approvable, false);
    await assert.rejects(
      service.review({
        ref: bare.recordRef,
        expectedProposalHash: bare.proposalDigest,
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );

    memory.failNextRawWith = new Error("transport reset");
    const proposed = await service.propose({
      input: proposal({ summary: "plain error candidate" }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const unknown = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(unknown.applicationStatus, "unknown");
  });
});

test("a retry must match the frozen approval hash", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    memory.failNextWith = new DomainProviderError("cancelled", "lost");
    const unknown = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(unknown.applicationStatus, "unknown");
    await assert.rejects(
      service.review({
        ref: proposed.recordRef,
        expectedProposalHash: "sha256:other",
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "stale_reference",
    );
  });
});

class ConflictOnceStorage implements CognitiveAssetStorage {
  readonly providerId = PROVIDER_ID;
  readonly inner: CognitiveAssetStorage;
  conflicts = 0;

  constructor(inner: CognitiveAssetStorage) {
    this.inner = inner;
  }

  load() {
    return this.inner.load();
  }

  save(
    snapshot: Parameters<CognitiveAssetStorage["save"]>[0],
    options: Parameters<CognitiveAssetStorage["save"]>[1],
  ): number {
    if (this.conflicts === 0) {
      this.conflicts += 1;
      throw new DomainProviderError("storage_error", "generation conflict", {
        retryable: true,
      });
    }
    return this.inner.save(snapshot, options);
  }
}

test("a retryable storage conflict is retried before publishing", async () => {
  const inner = createInMemoryCognitiveAssetStorage({
    providerId: PROVIDER_ID,
  });
  const storage = new ConflictOnceStorage(inner);
  const opened = openCognitiveAssetStore(storage);
  const service = createCognitiveLearningService({
    store: opened.store,
    storage,
    scope: SCOPE,
    clock: () => 1_000,
    generateId: () => "learning-conflict",
  });
  const proposed = await service.propose({
    input: proposal(),
    evidence: [descriptor()],
    counterEvidence: [],
  });
  assert.ok(proposed.recordRef.resourceId.length > 0);
  assert.equal(storage.conflicts, 1);
});

test("learning merges an external generation through async CAS and publishes only committed assets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-learning-conflict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const options = { providerId: PROVIDER_ID, path: join(dir, "assets.json") };
  const disk = createJsonFileCognitiveAssetStorage(options);
  const writer = createJsonFileCognitiveAssetStorage(options);
  const live = createInMemoryCognitiveAssetStore(options);
  const external = createInMemoryCognitiveAssetStore(options);
  const externalRef = external.put({ type: "project", value: project("external") });
  let writes = 0;
  const service = createCognitiveLearningService({
    store: { ...live, snapshot: () => assert.fail("learning cloned the live store") },
    storage: {
      providerId: PROVIDER_ID,
      load: () => assert.fail("learning used synchronous file I/O"),
      save: () => assert.fail("learning used synchronous file I/O"),
      loadAsync: disk.loadAsync,
      async saveAsync(snapshot, options) {
        if (++writes === 1) {
          await writer.saveAsync(external.snapshot(), { expectedGeneration: 0 });
          assert.deepEqual(live.query({ scope: SCOPE }).items, []);
        }
        return disk.saveAsync(snapshot, options);
      },
    },
    scope: SCOPE, generateId: () => "learning-async",
  });
  const proposed = await service.propose({ input: proposal(), evidence: [descriptor()], counterEvidence: [] });
  assert.equal(writes, 2);
  assert.equal(live.get(externalRef, "exact")?.asset.value.id, "external");
  const review = await service.review({
    ref: proposed.recordRef, action: "defer", expectedProposalHash: proposed.proposalDigest,
  });
  assert.equal(review.reviewStatus, "deferred");
  assert.equal(live.get(proposed.recordRef, "exact", SCOPE)?.ref.revision, "r1");
  assert.equal((await writer.loadAsync())?.generation, 3);
});

test("cancellation during an async refresh leaves the learning store untouched", async () => {
  for (const abortOnRead of [1, 2]) {
    const controller = new AbortController();
    const storage = createInMemoryCognitiveAssetStorage({ providerId: PROVIDER_ID });
    let reads = 0;
    const service = createCognitiveLearningService({
      store: createInMemoryCognitiveAssetStore({ providerId: PROVIDER_ID }),
      storage: {
        ...storage,
        async loadAsync() {
          if (++reads === abortOnRead) controller.abort();
          return storage.load();
        },
      },
      scope: SCOPE,
    });
    await assert.rejects(service.propose({
      input: proposal(), evidence: [descriptor()], counterEvidence: [],
    }, { signal: controller.signal }), { code: "cancelled" }, `cancelled on read ${abortOnRead}`);
    assert.equal(storage.load(), undefined);
  }
});

test("publishing preserves a live exact ref even when the incoming record has a different owner", async () => {
  for (const adapter of ["indexed", "snapshot-only"]) {
    const storage = createInMemoryCognitiveAssetStorage({ providerId: PROVIDER_ID });
    const persisted = createInMemoryCognitiveAssetStore({ providerId: PROVIDER_ID });
    const live = createInMemoryCognitiveAssetStore({ providerId: PROVIDER_ID });
    const record = learningRecord();
    const ref = live.put({ type: "learning-record", value: { ...record, ownerScope: OTHER_SCOPE } });
    persisted.put({ type: "learning-record", value: { ...record, ownerScope: SCOPE } });
    saveCognitiveAssetStore(persisted, storage, 0);
    const service = createCognitiveLearningService({
      store: adapter === "indexed" ? live : { ...live, hasStoredRef: undefined },
      storage, scope: SCOPE, generateId: () => "new-learning",
    });
    await service.propose({ input: proposal(), evidence: [descriptor()], counterEvidence: [] });
    assert.equal(live.get(ref, "exact", SCOPE), undefined, adapter);
    assert.equal(live.get(ref, "exact", OTHER_SCOPE)?.ref.revision, "r1", adapter);
  }
});

test("a missing behavioral-trait target becomes a definite failure", async () => {
  await withService(async ({ store, storage }) => {
    const service = createCognitiveLearningService({
      store,
      storage,
      scope: { type: "global" },
      clock: () => 300,
      generateId: () => "learning-missing-trait",
    });
    const proposed = await service.propose({
      input: proposal({
        summary: "missing trait target",
        target: {
          kind: "behavioral-trait-revision",
          traitRef: {
            providerId: PROVIDER_ID,
            resourceType: "behavioral-trait",
            resourceId: "missing-trait",
            revision: "rev-1",
          },
          expectedCurrentRevisionId: "rev-1",
          revision: {
            ...traitAsset("placeholder").revisions[0]!,
            id: "rev-2",
            revision: "2",
          },
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const result = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(result.applicationStatus, "failed");
  });
});

test("canonical JSON is stable for primitives, arrays and objects", async () => {
  const { canonicalJson } = await import(
    "@ludensagent/cognitive-resources/cognition/learning/canonical"
  );
  assert.equal(canonicalJson(null), "null");
  assert.equal(canonicalJson(true), "true");
  assert.equal(canonicalJson(2), "2");
  assert.equal(canonicalJson("x"), '"x"');
  assert.equal(canonicalJson([1, "a"]), '[1,"a"]');
  assert.equal(
    canonicalJson({ b: 1, a: { d: 2, c: 3 } }),
    '{"a":{"c":3,"d":2},"b":1}',
  );
  assert.throws(() => canonicalJson(Number.NaN), /non-finite/);
  assert.throws(() => canonicalJson(undefined), /does not support undefined/);
});

test("accepting a superseded pending ref after defer is refused", async () => {
  await withService(async ({ service }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "defer",
    });
    await assert.rejects(
      service.review({
        ref: proposed.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action: "accept",
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
  });
});

test("a proposal over 16 KiB is rejected without persisting", async () => {
  await withService(async ({ service, storage }) => {
    const oversized = proposal({
      summary: "s".repeat(2_000),
      hypothesis: "h".repeat(4_000),
      unresolved: Array.from({ length: 16 }, (_, index) =>
        `${index}`.padEnd(500, "x"),
      ),
      claim: {
        kind: "hypothesis",
        statement: "t".repeat(4_000),
      },
      target: {
        kind: "memory-write",
        memoryKind: "experience",
        category: "large",
        content: "c".repeat(8_000),
        occurredAt: 1,
      },
    });
    await assert.rejects(
      service.propose({
        input: oversized,
        evidence: [descriptor()],
        counterEvidence: [],
      }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
    assert.equal(storage.load(), undefined);
  });
});

test("a resumed approval with a changed provider is blocked without writing", async () => {
  await withService(async ({ store, storage }) => {
    const original = fakeMemory("memory:original");
    original.failNextWith = new DomainProviderError("cancelled", "lost");
    const serviceA = createCognitiveLearningService({
      store,
      storage,
      scope: SCOPE,
      memory: original,
      clock: () => 1_000,
      generateId: () => "learning-provider-a",
    });
    const proposed = await serviceA.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const unknown = await serviceA.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(unknown.applicationStatus, "unknown");

    const replacement = fakeMemory("memory:replacement");
    const serviceB = createCognitiveLearningService({
      store,
      storage,
      scope: SCOPE,
      memory: replacement,
      clock: () => 2_000,
    });
    const blocked = await serviceB.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(blocked.applicationStatus, "unknown");
    assert.match(blocked.diagnostics.join(" "), /blocked/);
    assert.equal(replacement.calls, 0);

    const withoutMemory = createCognitiveLearningService({
      store,
      storage,
      scope: SCOPE,
      clock: () => 3_000,
    });
    const stillBlocked = await withoutMemory.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(stillBlocked.applicationStatus, "unknown");
    assert.match(stillBlocked.diagnostics.join(" "), /no Memory provider/);
  });
});

test("Memory provenance never promotes an interpretation to observation", async () => {
  const observed: LearningEvidenceDescriptor = {
    sourceKind: "observation",
    ref: {
      providerId: "world:test",
      resourceType: "observation",
      resourceId: "obs-1",
      revision: "rev-1",
    },
    relation: "observed_at",
    recordedAt: 1_000,
    resolution: "resolved",
    claimOrigin: "observed",
    completeness: "complete",
  };
  await withService(async ({ service, memory }) => {
    const cases = [
      { kind: "interpretation" as const, expected: "model_inference" },
      { kind: "summary" as const, expected: "agent_experience" },
      { kind: "fact" as const, expected: "direct_observation" },
    ];
    for (const entry of cases) {
      const proposed = await service.propose({
        input: proposal({
          summary: `${entry.kind} candidate`,
          claim: { kind: entry.kind, statement: `${entry.kind} statement` },
        }),
        evidence: [observed],
        counterEvidence: [],
      });
      await service.review({
        ref: proposed.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action: "accept",
      });
      const input = memory.inputs.at(-1);
      assert.equal(input?.provenance.kind, entry.expected);
    }
    // The default execution-report candidate remains an execution result.
    const reported = await service.propose({
      input: proposal({
        summary: "fact from report",
        claim: { kind: "fact", statement: "reported fact" },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    await service.review({
      ref: reported.recordRef,
      expectedProposalHash: reported.proposalDigest,
      action: "accept",
    });
    assert.equal(memory.inputs.at(-1)?.provenance.kind, "execution_result");
  });
});

test("a failed approval stays failed when the provider changes on retry", async () => {
  await withService(async ({ store, storage }) => {
    const original = fakeMemory("memory:original");
    original.failNextWith = new DomainProviderError(
      "permission_denied",
      "write denied",
    );
    const serviceA = createCognitiveLearningService({
      store,
      storage,
      scope: SCOPE,
      memory: original,
      clock: () => 1_000,
      generateId: () => "learning-failed-provider",
    });
    const proposed = await serviceA.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const failed = await serviceA.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(failed.applicationStatus, "failed");

    const replacement = fakeMemory("memory:replacement");
    const serviceB = createCognitiveLearningService({
      store,
      storage,
      scope: SCOPE,
      memory: replacement,
      clock: () => 2_000,
    });
    const blocked = await serviceB.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(blocked.applicationStatus, "failed");
    assert.match(blocked.diagnostics.join(" "), /blocked/);
    assert.equal(replacement.calls, 0);
    const current = blocked.record.revisions.at(-1);
    assert.equal(current?.application.status, "failed");
    assert.equal(
      current?.application.status === "failed"
        ? current.application.retryable
        : false,
      true,
    );
  });
});

test("a proven failed write stays failed on another definite rejection", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    memory.failNextWith = new DomainProviderError(
      "permission_denied",
      "write denied",
    );
    const first = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(first.applicationStatus, "failed");

    memory.failNextWith = new DomainProviderError(
      "permission_denied",
      "write denied again",
    );
    const retried = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(retried.applicationStatus, "failed");
    const current = retried.record.revisions.at(-1);
    assert.equal(current?.application.status, "failed");
    assert.equal(
      current?.application.status === "failed"
        ? current.application.noEffectProven
        : false,
      true,
    );
    assert.equal(memory.inputs.length, 0);
  });
});

test("an uncertain retry after a proven failure records applying then unknown", async () => {
  await withService(async ({ service, memory }) => {
    const proposed = await service.propose({
      input: proposal(),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    memory.failNextWith = new DomainProviderError(
      "permission_denied",
      "write denied",
    );
    const failed = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(failed.applicationStatus, "failed");

    memory.failNextWith = new DomainProviderError("cancelled", "lost");
    const uncertain = await service.review({
      ref: proposed.recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(uncertain.applicationStatus, "unknown");
    const current = uncertain.record.revisions.at(-1);
    assert.equal(current?.application.status, "unknown");
    assert.match(
      current?.application.status === "unknown"
        ? current.application.diagnostic
        : "",
      /not confirmed/,
    );
  });
});

test("new evidence forms a linked candidate instead of mutating a deferred one", async () => {
  await withService(async ({ service }) => {
    const first = await service.propose({
      input: proposal({ summary: "initial candidate" }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const deferred = await service.review({
      ref: first.recordRef,
      expectedProposalHash: first.proposalDigest,
      action: "defer",
    });

    const linked = await service.propose({
      input: proposal({
        summary: "new evidence candidate",
        associations: {
          derivedFromCandidate: first.recordRef,
        },
      }),
      evidence: [descriptor()],
      counterEvidence: [],
    });
    const accepted = await service.review({
      ref: linked.recordRef,
      expectedProposalHash: linked.proposalDigest,
      action: "accept",
    });
    assert.equal(accepted.applicationStatus, "applied");

    assert.equal(
      deferred.record.revisions.at(-1)?.review.status,
      "deferred",
    );
    const oldExact = service.store.get(
      deferred.recordRef,
      "exact",
      SCOPE,
    );
    assert.ok(oldExact !== undefined);
    assert.equal(
      oldExact.asset.type === "learning-record"
        ? oldExact.asset.value.revisions.at(-1)?.review.status
        : undefined,
      "deferred",
    );
  });
});

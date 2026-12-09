import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DomainProviderError,
} from "@ludensagent/cognitive-resources/contracts";
import {
  canonicalMemoryWritePayload,
} from "@ludensagent/cognitive-resources/memory";
import type {
  MemoryProvider,
  MemoryQuery,
  MemoryReadInput,
  MemoryRecord,
  MemoryRecordSummary,
  MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory";

const EMPTY_DIAGNOSTICS = {
  completeness: "complete" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [],
};

const writeInput: MemoryWriteInput = {
  kind: "experience",
  claim: "fact",
  category: "episodic",
  content: "Mining at night attracted hostile mobs.",
  scope: { type: "agent", agentId: "agent-1" },
  provenance: {
    kind: "agent_experience",
    recordedAt: 1_000,
    actorId: "agent-1",
  },
  evidenceRefs: [
    {
      id: "evidence-1",
      source: {
        providerId: "world:observation",
        resourceType: "observation",
        resourceId: "obs-1",
        contentHash: "hash-1",
      },
      relation: "observed_at",
    },
  ],
  occurredAt: 900,
  recordedAt: 1_000,
  applicability: { gameVersion: "fixture-r1" },
  relatedEntityIds: ["player-1"],
  relatedGoalIds: ["goal-1"],
};

function toSummary(record: MemoryRecord): MemoryRecordSummary {
  return {
    ref: record.ref,
    scope: record.scope,
    kind: record.kind,
    claim: record.claim,
    category: record.category,
    summary: record.content,
    ...(record.contentMediaType === undefined
      ? {}
      : { contentMediaType: record.contentMediaType }),
    ...(record.applicability === undefined
      ? {}
      : { applicability: record.applicability }),
    provenance: record.provenance,
    evidenceRefs: record.evidenceRefs,
    occurredAt: record.occurredAt,
    recordedAt: record.recordedAt,
    ...(record.freshness === undefined ? {} : { freshness: record.freshness }),
    ...(record.confidence === undefined
      ? {}
      : { confidence: record.confidence }),
  };
}

function sameScope(a: MemoryWriteInput["scope"], b: MemoryWriteInput["scope"]) {
  return a.type === b.type && JSON.stringify(a) === JSON.stringify(b);
}

function createFakeProvider(options: {
  readonly failRetrieve?: boolean;
  readonly dedupe?: boolean;
} = {}): MemoryProvider & {
  readonly records: MemoryRecord[];
  readonly writes: number;
  readonly closes: number;
} {
  const records: MemoryRecord[] = [];
  const seenKeys = new Map<
    string,
    {
      ref: MemoryRecord["ref"];
      payload: string;
      recordedAt: number;
    }
  >();
  let writes = 0;
  let closes = 0;

  return {
    identity: {
      providerId: "memory:fixture",
      domain: "memory",
      implementationVersion: "1",
      contractVersion: "0.1.0",
    },
    records,
    get writes() {
      return writes;
    },
    get closes() {
      return closes;
    },
    async store(input, context) {
      if (context.signal?.aborted === true) {
        throw new DomainProviderError("cancelled", "store cancelled");
      }
      if (!sameScope(input.scope, context.scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "input scope does not match the trusted call scope",
        );
      }
      if (
        options.dedupe === true &&
        input.idempotencyKey !== undefined
      ) {
        const existing = seenKeys.get(input.idempotencyKey);
        if (existing !== undefined) {
          if (existing.payload !== canonicalMemoryWritePayload(input)) {
            throw new DomainProviderError(
              "invalid_input",
              "idempotency key was reused with a different payload",
            );
          }
          return {
            ref: existing.ref,
            recordedAt: existing.recordedAt,
            deduplicated: true,
          };
        }
      }
      writes += 1;
      const record: MemoryRecord = {
        ref: {
          providerId: "memory:fixture",
          resourceType: "memory",
          resourceId: `mem-${writes}`,
          revision: "1",
          contentHash: `hash-${writes}`,
        },
        scope: input.scope,
        kind: input.kind,
        claim: input.claim,
        category: input.category,
        content: input.content,
        ...(input.contentMediaType === undefined
          ? {}
          : { contentMediaType: input.contentMediaType }),
        provenance: input.provenance,
        evidenceRefs: input.evidenceRefs ?? [],
        occurredAt: input.occurredAt,
        recordedAt: input.recordedAt ?? input.occurredAt,
        ...(input.applicability === undefined
          ? {}
          : { applicability: input.applicability }),
        relatedEntityIds: input.relatedEntityIds ?? [],
        relatedGoalIds: input.relatedGoalIds ?? [],
        ...(input.confidence === undefined
          ? {}
          : { confidence: input.confidence }),
        ...(input.freshness === undefined ? {} : { freshness: input.freshness }),
        ...(input.supersedes === undefined
          ? {}
          : { supersedes: input.supersedes }),
        derivedFrom: input.derivedFrom ?? [],
      };
      records.push(record);
      if (
        options.dedupe === true &&
        input.idempotencyKey !== undefined
      ) {
        seenKeys.set(input.idempotencyKey, {
          ref: record.ref,
          payload: canonicalMemoryWritePayload(input),
          recordedAt: record.recordedAt,
        });
      }
      return { ref: record.ref, recordedAt: record.recordedAt };
    },
    async read(input: MemoryReadInput, context) {
      if (context.signal?.aborted === true) {
        throw new DomainProviderError("cancelled", "read cancelled");
      }
      if (input.ref.providerId !== "memory:fixture") {
        throw new DomainProviderError(
          "permission_denied",
          "reference belongs to another provider",
        );
      }
      if (input.ref.resourceType !== "memory") {
        throw new DomainProviderError(
          "invalid_input",
          "reference is not a memory resource",
        );
      }
      const record = records.find(
        (candidate) => candidate.ref.resourceId === input.ref.resourceId,
      );
      if (record === undefined) {
        return null;
      }
      if (!sameScope(record.scope, context.scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "record is outside the trusted call scope",
        );
      }
      if (
        (input.ref.revision !== undefined &&
          input.ref.revision !== record.ref.revision) ||
        (input.ref.contentHash !== undefined &&
          input.ref.contentHash !== record.ref.contentHash)
      ) {
        throw new DomainProviderError(
          "stale_reference",
          "reference anchors do not match the stored record",
        );
      }
      return { ref: record.ref, record };
    },
    async retrieve(input: MemoryQuery, context) {
      if (context.signal?.aborted === true) {
        throw new DomainProviderError("cancelled", "retrieve cancelled");
      }
      if (!sameScope(input.scope, context.scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "query scope does not match the trusted call scope",
        );
      }
      if (options.failRetrieve === true) {
        throw new DomainProviderError(
          "provider_unavailable",
          "memory backend offline",
          { retryable: true },
        );
      }
      const items = records
        .filter(
          (record) =>
            sameScope(record.scope, context.scope) &&
            record.category === (input.category ?? record.category) &&
            (input.kinds === undefined || input.kinds.includes(record.kind)) &&
            (input.claims === undefined ||
              input.claims.includes(record.claim)) &&
            (input.provenanceKinds === undefined ||
              input.provenanceKinds.includes(record.provenance.kind)),
        )
        .map(toSummary);
      return { items, diagnostics: EMPTY_DIAGNOSTICS };
    },
    async health() {
      return { status: "healthy" as const };
    },
    async close() {
      closes += 1;
    },
  };
}

test("MemoryProvider preserves scope, provenance, evidence and time", async () => {
  const provider = createFakeProvider();
  const context = {
    scope: { type: "agent" as const, agentId: "agent-1" },
  };
  const written = await provider.store(writeInput, context);
  assert.equal(written.ref.providerId, "memory:fixture");

  const result = await provider.retrieve(
    { query: "mobs", category: "episodic", scope: context.scope },
    context,
  );
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0]?.scope, writeInput.scope);
  assert.deepEqual(result.items[0]?.provenance, writeInput.provenance);
  assert.deepEqual(result.items[0]?.evidenceRefs, writeInput.evidenceRefs);
  assert.equal(result.items[0]?.kind, "experience");
  assert.equal(result.items[0]?.claim, "fact");
  assert.equal(result.items[0]?.occurredAt, 900);
  assert.deepEqual(result.diagnostics, EMPTY_DIAGNOSTICS);

  const otherScope = { type: "agent" as const, agentId: "agent-2" };
  await provider.store(
    {
      ...writeInput,
      scope: otherScope,
      content: "Private to agent two.",
    },
    { scope: otherScope },
  );
  const isolated = await provider.retrieve(
    { query: "mobs", scope: writeInput.scope },
    { scope: writeInput.scope },
  );
  assert.equal(isolated.items.length, 1);
  assert.deepEqual(isolated.items[0]?.scope, writeInput.scope);
});

test("empty memory results are successful and distinct from provider failure", async () => {
  const healthy = createFakeProvider();
  const empty = await healthy.retrieve(
    {
      query: "nothing",
      scope: { type: "agent", agentId: "agent-1" },
    },
    { scope: { type: "agent", agentId: "agent-1" } },
  );
  assert.deepEqual(empty.items, []);
  assert.equal(empty.diagnostics.completeness, "complete");
  assert.deepEqual(await healthy.health(), { status: "healthy" });

  const failing = createFakeProvider({ failRetrieve: true });
  await assert.rejects(
    failing.retrieve(
      {
        query: "mobs",
        scope: { type: "agent", agentId: "agent-1" },
      },
      { scope: { type: "agent", agentId: "agent-1" } },
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "provider_unavailable" &&
      error.retryable,
  );
});

test("MemoryProvider honours cancellation and optional close ownership", async () => {
  const provider = createFakeProvider();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    provider.store(writeInput, {
      scope: writeInput.scope,
      signal: controller.signal,
    }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "cancelled",
  );
  assert.equal(provider.writes, 0);
  await provider.close?.();
  assert.equal(provider.closes, 1);
});

test("trusted call scope is authoritative over input scope", async () => {
  const provider = createFakeProvider();
  await assert.rejects(
    provider.store(
      {
        ...writeInput,
        scope: { type: "agent", agentId: "agent-2" },
      },
      { scope: { type: "agent", agentId: "agent-1" } },
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "permission_denied",
  );
  assert.equal(provider.writes, 0);
});

test("idempotency key is accepted without fixing backend semantics", async () => {
  const provider = createFakeProvider({ dedupe: true });
  const context = { scope: writeInput.scope };
  const input = { ...writeInput, idempotencyKey: "write-1" };
  const first = await provider.store(input, context);
  const replay = await provider.store(input, context);
  assert.equal(first.deduplicated, undefined);
  assert.equal(replay.deduplicated, true);
  assert.deepEqual(replay.ref, first.ref);
  assert.equal(provider.writes, 1);

  await assert.rejects(
    provider.store({ ...input, content: "Different payload." }, context),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
});

test("idempotency canonicalizes collection order and input whitespace", async () => {
  const provider = createFakeProvider({ dedupe: true });
  const context = { scope: writeInput.scope };
  const evidence = [
    {
      id: "evidence-a",
      source: {
        providerId: "world:observation",
        resourceType: "observation",
        resourceId: "obs-a",
      },
      relation: "supports" as const,
    },
    {
      id: "evidence-b",
      source: {
        providerId: "world:observation",
        resourceType: "observation",
        resourceId: "obs-b",
      },
      relation: "supports" as const,
    },
  ];
  const derivedFrom = [
    {
      providerId: "memory:fixture",
      resourceType: "memory",
      resourceId: "mem-a",
      revision: "1",
    },
    {
      providerId: "memory:fixture",
      resourceType: "memory",
      resourceId: "mem-b",
      revision: "1",
    },
  ];
  const input = {
    ...writeInput,
    idempotencyKey: "write-order",
    evidenceRefs: evidence,
    derivedFrom,
    relatedEntityIds: ["entity-b", "entity-a"],
    relatedGoalIds: ["goal-b", "goal-a"],
  };
  const reordered = {
    ...input,
    evidenceRefs: [evidence[1]!, evidence[0]!],
    derivedFrom: [derivedFrom[1]!, derivedFrom[0]!],
    relatedEntityIds: ["entity-a", "entity-b"],
    relatedGoalIds: ["goal-a", "goal-b"],
  };

  const first = await provider.store(input, context);
  const replay = await provider.store(reordered, context);
  assert.equal(replay.deduplicated, true);
  assert.deepEqual(replay.ref, first.ref);
  assert.equal(provider.writes, 1);
});

test("a caller-supplied recordedAt is part of the idempotent payload", async () => {
  const provider = createFakeProvider({ dedupe: true });
  const context = { scope: writeInput.scope };
  const input = { ...writeInput, idempotencyKey: "write-time" };

  const first = await provider.store(input, context);
  await assert.rejects(
    provider.store({ ...input, recordedAt: 1_001 }, context),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "invalid_input",
  );
  const replay = await provider.store(input, context);
  assert.equal(replay.deduplicated, true);
  assert.deepEqual(replay.ref, first.ref);
  assert.equal(provider.writes, 1);
});

test("canonical payload normalizes optional fields and collection order", () => {
  const superseded = {
    providerId: "memory:fixture",
    resourceType: "memory",
    resourceId: "mem-a",
    revision: "1",
  };
  const evidence = [
    {
      id: "evidence-a",
      source: {
        providerId: "world:observation",
        resourceType: "observation",
        resourceId: "obs-a",
      },
      relation: "supports" as const,
      excerpt: "observed a",
    },
    {
      id: "evidence-b",
      source: {
        providerId: "world:observation",
        resourceType: "observation",
        resourceId: "obs-b",
      },
      relation: "supports" as const,
    },
  ];
  const derivedFrom = [
    { ...superseded, contentHash: "hash-a" },
    {
      providerId: "memory:fixture",
      resourceType: "memory",
      resourceId: "mem-b",
      revision: "2",
    },
  ];
  const base: MemoryWriteInput = {
    ...writeInput,
    content: '{"subject":"ceiling","result":"collapsed"}',
    contentMediaType: "application/json",
    confidence: { kind: "qualitative", level: "high" },
    freshness: { status: "historical", recordedAt: 100 },
    supersedes: superseded,
    derivedFrom,
    evidenceRefs: evidence,
    relatedEntityIds: ["entity-a", "entity-a"],
  };
  const reordered: MemoryWriteInput = {
    ...base,
    evidenceRefs: [evidence[1]!, evidence[0]!],
    derivedFrom: [derivedFrom[1]!, derivedFrom[0]!],
  };

  assert.equal(
    canonicalMemoryWritePayload(reordered),
    canonicalMemoryWritePayload(base),
  );
  assert.equal(
    canonicalMemoryWritePayload({ ...base, contentMediaType: undefined }),
    canonicalMemoryWritePayload({ ...base, contentMediaType: "text/plain" }),
  );
  assert.notEqual(
    canonicalMemoryWritePayload({ ...base, content: "different" }),
    canonicalMemoryWritePayload(base),
  );

  const minimal: MemoryWriteInput = {
    kind: "experience",
    claim: "fact",
    category: "note",
    content: "nothing else",
    scope: writeInput.scope,
    provenance: writeInput.provenance,
    occurredAt: 1,
  };
  assert.equal(
    canonicalMemoryWritePayload(minimal),
    canonicalMemoryWritePayload({
      ...minimal,
      evidenceRefs: [],
      relatedEntityIds: [],
      relatedGoalIds: [],
    }),
  );

  // Known-good literal derived from the canonical contract, not recomputed by
  // the implementation: sorted keys, declared text/plain default, null for
  // omitted optional fields, and empty collections for omitted lists.
  assert.equal(
    canonicalMemoryWritePayload(minimal),
    '{"applicability":null,"category":"note","claim":"fact","confidence":null,"content":"nothing else","contentMediaType":"text/plain","derivedFrom":[],"evidenceRefs":[],"freshness":null,"kind":"experience","occurredAt":1,"provenance":{"actorId":"agent-1","kind":"agent_experience","recordedAt":1000},"recordedAt":null,"relatedEntityIds":[],"relatedGoalIds":[],"scope":{"agentId":"agent-1","type":"agent"},"supersedes":null}',
  );
});

test("exact read returns the full record and separates it from summaries", async () => {
  const provider = createFakeProvider();
  const context = { scope: writeInput.scope };
  const written = await provider.store(writeInput, context);

  const read = await provider.read({ ref: written.ref }, context);
  assert.notEqual(read, null);
  assert.deepEqual(read?.ref, written.ref);
  assert.equal(read?.record.content, writeInput.content);
  assert.equal(read?.record.kind, "experience");
  assert.equal(read?.record.claim, "fact");
  assert.deepEqual(read?.record.derivedFrom, []);

  const summary = await provider.retrieve(
    { query: "mobs", scope: context.scope },
    context,
  );
  assert.equal(summary.items[0]?.ref.resourceId, written.ref.resourceId);
  assert.equal("content" in (summary.items[0] ?? {}), false);
});

test("exact read treats null as not found and rejects foreign, stale or wrong-type refs", async () => {
  const provider = createFakeProvider();
  const context = { scope: writeInput.scope };
  const written = await provider.store(writeInput, context);

  const missing = await provider.read(
    {
      ref: {
        providerId: "memory:fixture",
        resourceType: "memory",
        resourceId: "absent",
        revision: "1",
      },
    },
    context,
  );
  assert.equal(missing, null);

  const cases: readonly {
    readonly name: string;
    readonly input: MemoryReadInput;
    readonly context: { readonly scope: typeof writeInput.scope };
    readonly code: "permission_denied" | "invalid_input" | "stale_reference";
  }[] = [
    {
      name: "foreign provider",
      input: {
        ref: { ...written.ref, providerId: "memory:other" },
      },
      context,
      code: "permission_denied",
    },
    {
      name: "wrong resource type",
      input: {
        ref: { ...written.ref, resourceType: "episode" },
      },
      context,
      code: "invalid_input",
    },
    {
      name: "foreign scope",
      input: { ref: written.ref },
      context: { scope: { type: "agent", agentId: "agent-2" } },
      code: "permission_denied",
    },
    {
      name: "stale content anchor",
      input: {
        ref: { ...written.ref, contentHash: "different-hash" },
      },
      context,
      code: "stale_reference",
    },
    {
      name: "stale revision anchor",
      input: {
        ref: { ...written.ref, revision: "2" },
      },
      context,
      code: "stale_reference",
    },
  ];

  for (const testCase of cases) {
    await assert.rejects(
      provider.read(testCase.input, testCase.context),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === testCase.code,
      testCase.name,
    );
  }
});

test("exact read honours cancellation", async () => {
  const provider = createFakeProvider();
  const written = await provider.store(writeInput, {
    scope: writeInput.scope,
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    provider.read(
      { ref: written.ref },
      { scope: writeInput.scope, signal: controller.signal },
    ),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "cancelled",
  );
});

test("retrieval filters by kind, claim and provenance within the trusted scope", async () => {
  const provider = createFakeProvider();
  const context = { scope: writeInput.scope };
  await provider.store(writeInput, context);
  await provider.store(
    {
      ...writeInput,
      kind: "semantic",
      claim: "summary",
      category: "lesson",
      content: "Night mining is risky without safeguards.",
      provenance: { kind: "model_inference", recordedAt: 1_100 },
      derivedFrom: [
        {
          providerId: "memory:fixture",
          resourceType: "memory",
          resourceId: "mem-1",
          revision: "1",
          contentHash: "hash-1",
        },
      ],
    },
    context,
  );

  const semantic = await provider.retrieve(
    {
      query: "night",
      scope: context.scope,
      kinds: ["semantic"],
      claims: ["summary"],
      provenanceKinds: ["model_inference"],
    },
    context,
  );
  assert.equal(semantic.items.length, 1);
  assert.equal(semantic.items[0]?.kind, "semantic");
  assert.equal(semantic.items[0]?.claim, "summary");

  const wrongProvenance = await provider.retrieve(
    {
      query: "night",
      scope: context.scope,
      kinds: ["semantic"],
      provenanceKinds: ["agent_experience"],
    },
    context,
  );
  assert.deepEqual(wrongProvenance.items, []);

  const wrongClaim = await provider.retrieve(
    {
      query: "night",
      scope: context.scope,
      claims: ["hypothesis"],
    },
    context,
  );
  assert.deepEqual(wrongClaim.items, []);

  const otherScope = await provider.retrieve(
    { query: "night", scope: { type: "agent", agentId: "agent-2" } },
    { scope: { type: "agent", agentId: "agent-2" } },
  );
  assert.deepEqual(otherScope.items, []);
});

test("supersede keeps the superseded record readable", async () => {
  const provider = createFakeProvider();
  const context = { scope: writeInput.scope };
  const original = await provider.store(
    {
      ...writeInput,
      kind: "semantic",
      claim: "interpretation",
      category: "lesson",
      content: "Cave ceilings are always safe.",
    },
    context,
  );
  const revised = await provider.store(
    {
      ...writeInput,
      kind: "semantic",
      claim: "summary",
      category: "lesson",
      content: "Cave ceilings can collapse under specific conditions.",
      provenance: { kind: "agent_experience", recordedAt: 1_200 },
      supersedes: original.ref,
      derivedFrom: [original.ref],
    },
    context,
  );

  const oldRead = await provider.read({ ref: original.ref }, context);
  const newRead = await provider.read({ ref: revised.ref }, context);
  assert.equal(oldRead?.record.content, "Cave ceilings are always safe.");
  assert.equal(oldRead?.record.claim, "interpretation");
  assert.deepEqual(newRead?.record.supersedes, original.ref);
  assert.deepEqual(newRead?.record.derivedFrom, [original.ref]);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DomainProviderError,
} from "@ludens/cognitive-resources/contracts";
import type {
  MemoryProvider,
  MemoryQuery,
  MemoryRecordSummary,
  MemoryWriteInput,
} from "@ludens/cognitive-resources/memory";

const EMPTY_DIAGNOSTICS = {
  completeness: "complete" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [],
};

const writeInput: MemoryWriteInput = {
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

function createFakeProvider(options: {
  readonly failRetrieve?: boolean;
  readonly dedupe?: boolean;
} = {}): MemoryProvider & {
  readonly records: MemoryRecordSummary[];
  readonly writes: number;
  readonly closes: number;
} {
  const records: MemoryRecordSummary[] = [];
  const seenKeys = new Map<
    string,
    {
      ref: MemoryRecordSummary["ref"];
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
      if (
        input.scope.type !== context.scope.type ||
        JSON.stringify(input.scope) !== JSON.stringify(context.scope)
      ) {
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
          const payload = JSON.stringify({
            category: input.category,
            content: input.content,
            contentMediaType: input.contentMediaType ?? "text/plain",
            scope: input.scope,
            provenance: input.provenance,
            evidenceRefs: input.evidenceRefs ?? [],
            occurredAt: input.occurredAt,
            applicability: input.applicability ?? null,
            relatedEntityIds: input.relatedEntityIds ?? [],
            relatedGoalIds: input.relatedGoalIds ?? [],
          });
          if (existing.payload !== payload) {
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
      const record: MemoryRecordSummary = {
        ref: {
          providerId: "memory:fixture",
          resourceType: "memory",
          resourceId: `mem-${writes}`,
        },
        scope: input.scope,
        category: input.category,
        summary: input.content,
        ...(input.contentMediaType === undefined
          ? {}
          : { contentMediaType: input.contentMediaType }),
        ...(input.applicability === undefined
          ? {}
          : { applicability: input.applicability }),
        provenance: input.provenance,
        evidenceRefs: input.evidenceRefs ?? [],
        occurredAt: input.occurredAt,
        recordedAt: input.recordedAt ?? input.occurredAt,
      };
      records.push(record);
      if (
        options.dedupe === true &&
        input.idempotencyKey !== undefined
      ) {
        seenKeys.set(input.idempotencyKey, {
          ref: record.ref,
          payload: JSON.stringify({
            category: input.category,
            content: input.content,
            contentMediaType: input.contentMediaType ?? "text/plain",
            scope: input.scope,
            provenance: input.provenance,
            evidenceRefs: input.evidenceRefs ?? [],
            occurredAt: input.occurredAt,
            applicability: input.applicability ?? null,
            relatedEntityIds: input.relatedEntityIds ?? [],
            relatedGoalIds: input.relatedGoalIds ?? [],
          }),
          recordedAt: record.recordedAt,
        });
      }
      return { ref: record.ref, recordedAt: record.recordedAt };
    },
    async retrieve(input: MemoryQuery, context) {
      if (context.signal?.aborted === true) {
        throw new DomainProviderError("cancelled", "retrieve cancelled");
      }
      if (
        input.scope.type !== context.scope.type ||
        JSON.stringify(input.scope) !== JSON.stringify(context.scope)
      ) {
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
      return {
        items: records.filter(
          (record) =>
            JSON.stringify(record.scope) === JSON.stringify(context.scope) &&
            record.category === (input.category ?? record.category),
        ),
        diagnostics: EMPTY_DIAGNOSTICS,
      };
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

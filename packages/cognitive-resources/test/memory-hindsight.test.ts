import assert from "node:assert/strict";
import test from "node:test";

import {
  DomainProviderError,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  MemoryCallContext,
  MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory";
import {
  createHindsightMemoryProvider,
  DEFAULT_HINDSIGHT_PROVIDER_ID,
} from "@ludensagent/cognitive-resources/memory-hindsight";

const SCOPE: ResourceScope = { type: "agent", agentId: "agent-1" };
const OTHER_SCOPE: ResourceScope = { type: "agent", agentId: "agent-2" };
const CONTEXT: MemoryCallContext = { scope: SCOPE };

const BASE_INPUT: MemoryWriteInput = {
  kind: "semantic",
  claim: "interpretation",
  category: "economics",
  content: "North depot holds 12 alloy bars and costs 2 tools per round trip.",
  scope: SCOPE,
  provenance: {
    kind: "model_inference",
    recordedAt: 1_000,
    actorId: "profile-1",
    method: "memory__record",
  },
  occurredAt: 1_000,
  relatedEntityIds: ["depot-north"],
  relatedGoalIds: ["ws_1"],
  confidence: { kind: "numeric", value: 0.8 },
  freshness: { status: "current", verifiedAt: 1_000 },
};

interface MockHindsightState {
  readonly banks: Set<string>;
  readonly documents: Map<
    string,
    {
      readonly id: string;
      readonly original_text: string;
      readonly created_at: string;
      readonly tags: readonly string[];
      readonly document_metadata: Record<string, unknown>;
    }
  >;
  readonly units: Array<{
    readonly id: string;
    readonly text: string;
    readonly type: string;
    readonly context: string;
    readonly document_id?: string;
    readonly tags: readonly string[];
    readonly metadata?: Record<string, unknown>;
    readonly mentioned_at?: string | null;
    readonly created_at?: string | null;
    state?: "valid" | "invalidated";
    invalidation_reason?: string;
  }>;
  readonly calls: Array<{
    readonly method: string;
    readonly path: string;
    readonly body?: unknown;
  }>;
  healthStatus: string;
  healthThrows: boolean;
  failNextBankPut: boolean;
  nextRecallBehavior?:
    | { readonly kind: "http"; readonly status: number }
    | { readonly kind: "invalid_json" }
    | { readonly kind: "network_error" }
    | { readonly kind: "hang" }
    | { readonly kind: "ignore_tags" };
  listTotalOverride?: number;
}

function createMockHindsightFetch(): {
  readonly state: MockHindsightState;
  readonly fetch: typeof globalThis.fetch;
} {
  const state: MockHindsightState = {
    banks: new Set(),
    documents: new Map(),
    units: [],
    calls: [],
    healthStatus: "healthy",
    healthThrows: false,
    failNextBankPut: false,
  };

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    state.calls.push({
      method,
      path: url.pathname + url.search,
      ...(body === undefined ? {} : { body }),
    });

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (method === "GET" && url.pathname === "/health") {
      if (state.healthThrows) {
        throw new Error("ECONNREFUSED");
      }
      return json({ status: state.healthStatus });
    }

    const bankMatch = /^\/v1\/default\/banks\/([^/]+)$/.exec(url.pathname);
    if (method === "PUT" && bankMatch !== null) {
      if (state.failNextBankPut) {
        state.failNextBankPut = false;
        return json({ detail: "bank busy" }, 503);
      }
      state.banks.add(decodeURIComponent(bankMatch[1]!));
      return json({ bank_id: decodeURIComponent(bankMatch[1]!) });
    }

    const retainMatch = /^\/v1\/default\/banks\/([^/]+)\/memories$/.exec(url.pathname);
    if (method === "POST" && retainMatch !== null) {
      const items = (body?.items as Array<Record<string, unknown>>) ?? [];
      for (const item of items) {
        const docId = String(item.document_id ?? `auto_${state.documents.size + 1}`);
        const content = String(item.content ?? "");
        const tags = (item.tags as string[]) ?? [];
        const metadata = (item.metadata as Record<string, unknown>) ?? {};
        state.documents.set(docId, {
          id: docId,
          original_text: content,
          created_at: new Date().toISOString(),
          tags,
          document_metadata: metadata,
        });
        state.units.push({
          id: `unit_${state.units.length + 1}`,
          text: content,
          type: "world",
          context: String(item.context ?? ""),
          document_id: docId,
          tags,
          metadata,
          mentioned_at: String(item.timestamp ?? new Date().toISOString()),
        });
      }
      return json({
        success: true,
        bank_id: decodeURIComponent(retainMatch[1]!),
        items_count: items.length,
        async: false,
      });
    }

    const docMatch = /^\/v1\/default\/banks\/([^/]+)\/documents\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && docMatch !== null) {
      const doc = state.documents.get(decodeURIComponent(docMatch[2]!));
      return doc === undefined ? json({ detail: "not found" }, 404) : json(doc);
    }

    const unitMatch = /^\/v1\/default\/banks\/([^/]+)\/memories\/([^/]+)$/.exec(url.pathname);
    if (
      method === "GET" &&
      unitMatch !== null &&
      unitMatch[2] !== "list" &&
      unitMatch[2] !== "recall"
    ) {
      const unitId = decodeURIComponent(unitMatch[2]!);
      const found = state.units.find((u) => u.id === unitId);
      return found === undefined ? json({ detail: "not found" }, 404) : json(found);
    }
    if (
      method === "PATCH" &&
      unitMatch !== null &&
      unitMatch[2] !== "list" &&
      unitMatch[2] !== "recall"
    ) {
      const unitId = decodeURIComponent(unitMatch[2]!);
      const found = state.units.find((u) => u.id === unitId);
      if (found === undefined) {
        return json({ detail: "not found" }, 404);
      }
      if (body?.state === "invalidated") {
        found.state = "invalidated";
        if (typeof body.reason === "string") {
          found.invalidation_reason = body.reason;
        }
      }
      return json(found);
    }

    const recallMatch = /^\/v1\/default\/banks\/([^/]+)\/memories\/recall$/.exec(url.pathname);
    if (method === "POST" && recallMatch !== null) {
      const behavior = state.nextRecallBehavior;
      state.nextRecallBehavior = undefined;
      if (behavior?.kind === "http") {
        return json({ detail: "upstream error" }, behavior.status);
      }
      if (behavior?.kind === "invalid_json") {
        return new Response("{not-json", { status: 200 });
      }
      if (behavior?.kind === "network_error") {
        throw new Error("socket hang up");
      }
      if (behavior?.kind === "hang") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      const reqTags = (body?.tags as string[]) ?? [];
      const reqTypes = Array.isArray(body?.types) ? (body.types as string[]) : undefined;
      const queryText = String(body?.query ?? "").toLowerCase();
      const tokens = queryText.split(/\s+/).filter((t) => t.length > 0);
      const results = state.units.filter((u) => {
        if ((u.state ?? "valid") === "invalidated") {
          return false;
        }
        if (reqTypes !== undefined && !reqTypes.includes(u.type)) {
          return false;
        }
        const tagOk =
          behavior?.kind === "ignore_tags" ||
          reqTags.every((t) => u.tags.includes(t));
        const textOk = tokens.every(
          (t) =>
            u.text.toLowerCase().includes(t) ||
            u.context.toLowerCase().includes(t),
        );
        return tagOk && textOk;
      });
      return json({ results });
    }

    const listMatch = /^\/v1\/default\/banks\/([^/]+)\/memories\/list$/.exec(url.pathname);
    if (method === "GET" && listMatch !== null) {
      const docFilter = url.searchParams.get("document_id");
      const stateFilter = url.searchParams.get("state");
      const filtered = state.units.filter((u) => {
        if (docFilter !== null && u.document_id !== docFilter) {
          return false;
        }
        if (stateFilter !== null && (u.state ?? "valid") !== stateFilter) {
          return false;
        }
        return true;
      });
      return json({
        items: filtered,
        total: state.listTotalOverride ?? filtered.length,
        limit: 100,
        offset: 0,
      });
    }

    return json({ detail: `unhandled ${method} ${url.pathname}` }, 404);
  };

  return { state, fetch: fetchImpl };
}

function expectCode(code: DomainProviderError["code"]) {
  return (error: unknown): boolean =>
    error instanceof DomainProviderError && error.code === code;
}

test("stores, exact-reads, recalls with default budget:low + TTL cache/expiry/invalidation, lists, and isolates scopes", async () => {
  let now = 10_000;
  const mock = createMockHindsightFetch();
  // Omit budget to verify default "low".
  const provider = createHindsightMemoryProvider({
    baseUrl: "http://192.168.50.2:8888/",
    bankId: "ludens-test-world",
    cacheTtlMs: 60_000,
    fetch: mock.fetch,
    clock: () => now,
  });
  assert.equal(provider.identity.providerId, DEFAULT_HINDSIGHT_PROVIDER_ID);

  // Health states: healthy, degraded, unavailable
  assert.deepEqual(await provider.health(), { status: "healthy" });
  mock.state.healthStatus = "initializing";
  assert.equal((await provider.health()).status, "degraded");
  mock.state.healthThrows = true;
  assert.equal((await provider.health()).status, "unavailable");
  mock.state.healthThrows = false;
  mock.state.healthStatus = "healthy";

  // Transient ensureBank failure resets bankReady so the retry succeeds cleanly.
  mock.state.failNextBankPut = true;
  await assert.rejects(
    provider.store(BASE_INPUT, CONTEXT),
    expectCode("provider_unavailable"),
  );
  const written = await provider.store(BASE_INPUT, CONTEXT);
  assert.equal(written.ref.providerId, "memory:hindsight");
  assert.equal(written.ref.resourceType, "memory");
  assert.ok(mock.state.banks.has("ludens-test-world"));

  // Exact read, not_found, path-traversal/reserved subpaths, stale anchors, foreign scope
  const readBack = await provider.read({ ref: written.ref }, CONTEXT);
  assert.ok(readBack !== null);
  assert.equal(readBack.record.content, BASE_INPUT.content);
  assert.equal(readBack.record.category, "economics");
  assert.deepEqual(readBack.record.relatedEntityIds, ["depot-north"]);

  assert.equal(
    await provider.read(
      { ref: { ...written.ref, resourceId: "missing-id" } },
      CONTEXT,
    ),
    null,
  );
  for (const unsafeId of [".", "..", "a/b", "list", "recall"]) {
    assert.equal(
      await provider.read(
        { ref: { ...written.ref, resourceId: unsafeId } },
        CONTEXT,
      ),
      null,
      `unsafe/reserved id ${unsafeId} must return null`,
    );
  }
  await assert.rejects(
    provider.read({ ref: { ...written.ref, contentHash: "sha256:wrong" } }, CONTEXT),
    expectCode("stale_reference"),
  );
  await assert.rejects(
    provider.read({ ref: { ...written.ref, revision: "99" } }, CONTEXT),
    expectCode("stale_reference"),
  );
  await assert.rejects(
    provider.read({ ref: written.ref }, { scope: OTHER_SCOPE }),
    expectCode("permission_denied"),
  );

  // Recall uses default budget:"low" + strict scope tag and caches within TTL
  const firstRecall = await provider.retrieve(
    {
      query: "alloy depot",
      scope: SCOPE,
      category: "economics",
      kinds: ["semantic"],
      claims: ["interpretation"],
      timeRange: { from: 500, to: 2_000 },
      provenanceKinds: ["model_inference"],
      freshnessStatuses: ["current"],
      minConfidence: 0.5,
      relatedEntityIds: ["depot-north"],
      relatedGoalIds: ["ws_1"],
    },
    CONTEXT,
  );
  assert.equal(firstRecall.items.length, 1);
  assert.equal(firstRecall.items[0]?.ref.resourceId, written.ref.resourceId);

  const recallCallsBefore = mock.state.calls.filter((c) => c.path.endsWith("/memories/recall"));
  assert.equal(recallCallsBefore.length, 1);
  assert.equal((recallCallsBefore[0]?.body as Record<string, unknown>)?.budget, "low");
  assert.equal((recallCallsBefore[0]?.body as Record<string, unknown>)?.tags_match, "all_strict");
  assert.deepEqual((recallCallsBefore[0]?.body as Record<string, unknown>)?.types, [
    "world",
    "experience",
  ]);
  assert.equal(
    (recallCallsBefore[0]?.body as Record<string, unknown>)?.query_timestamp,
    new Date(10_000).toISOString(),
  );

  // Second identical recall within TTL hits cache (0 network calls)
  now += 30_000;
  await provider.retrieve(
    {
      query: "alloy depot",
      scope: SCOPE,
      category: "economics",
      kinds: ["semantic"],
      claims: ["interpretation"],
      timeRange: { from: 500, to: 2_000 },
      provenanceKinds: ["model_inference"],
      freshnessStatuses: ["current"],
      minConfidence: 0.5,
      relatedEntityIds: ["depot-north"],
      relatedGoalIds: ["ws_1"],
    },
    CONTEXT,
  );
  assert.equal(
    mock.state.calls.filter((c) => c.path.endsWith("/memories/recall")).length,
    1,
  );

  // Advancing past TTL triggers a fresh recall
  now += 40_000;
  await provider.retrieve(
    {
      query: "alloy depot",
      scope: SCOPE,
      category: "economics",
      kinds: ["semantic"],
      claims: ["interpretation"],
      timeRange: { from: 500, to: 2_000 },
      provenanceKinds: ["model_inference"],
      freshnessStatuses: ["current"],
      minConfidence: 0.5,
      relatedEntityIds: ["depot-north"],
      relatedGoalIds: ["ws_1"],
    },
    CONTEXT,
  );
  assert.equal(
    mock.state.calls.filter((c) => c.path.endsWith("/memories/recall")).length,
    2,
  );

  // Client-side filter rejection cases
  const filterMissCases = [
    { label: "wrong kind", q: { query: "alloy", scope: SCOPE, kinds: ["experience" as const] } },
    { label: "wrong claim", q: { query: "alloy", scope: SCOPE, claims: ["fact" as const] } },
    { label: "timeRange.from miss", q: { query: "alloy", scope: SCOPE, timeRange: { from: 2_000 } } },
    { label: "timeRange.to miss", q: { query: "alloy", scope: SCOPE, timeRange: { to: 500 } } },
    { label: "provenance miss", q: { query: "alloy", scope: SCOPE, provenanceKinds: ["direct_observation" as const] } },
    { label: "freshness miss", q: { query: "alloy", scope: SCOPE, freshnessStatuses: ["stale" as const] } },
    { label: "minConfidence miss", q: { query: "alloy", scope: SCOPE, minConfidence: 0.95 } },
    { label: "entity miss", q: { query: "alloy", scope: SCOPE, relatedEntityIds: ["other"] } },
    { label: "goal miss", q: { query: "alloy", scope: SCOPE, relatedGoalIds: ["other"] } },
  ];
  for (const entry of filterMissCases) {
    const res = await provider.retrieve(entry.q, CONTEXT);
    assert.equal(res.items.length, 0, entry.label);
  }

  // Scope isolation: OTHER_SCOPE cannot see SCOPE's records even if upstream ignores tags
  mock.state.nextRecallBehavior = { kind: "ignore_tags" };
  const otherRecall = await provider.retrieve(
    { query: "alloy depot", scope: OTHER_SCOPE },
    { scope: OTHER_SCOPE },
  );
  assert.equal(otherRecall.items.length, 0);

  // Enveloped unit WITHOUT document_id from foreign scope must also be dropped (never leaked as native)
  mock.state.units.push({
    id: "unit_foreign_nodoc",
    text: "alloy depot secret from foreign scope",
    type: "world",
    context: "economics",
    tags: [],
    metadata: {
      ludens_record_json: JSON.stringify({
        kind: "semantic",
        claim: "fact",
        category: "economics",
        scope: OTHER_SCOPE,
        provenance: BASE_INPUT.provenance,
        evidenceRefs: [],
        occurredAt: 1_000,
        recordedAt: 1_000,
        contentHash: "sha256:foreign",
        relatedEntityIds: [],
        relatedGoalIds: [],
        derivedFrom: [],
      }),
    },
    mentioned_at: "2026-11-25T05:00:00Z",
  });
  mock.state.nextRecallBehavior = { kind: "ignore_tags" };
  const guardedRecall = await provider.retrieve(
    { query: "secret foreign", scope: SCOPE },
    CONTEXT,
  );
  assert.equal(guardedRecall.items.length, 0);

  // Writing a new record invalidates the TTL cache and limit/truncation works
  now += 1_000;
  await provider.store(
    { ...BASE_INPUT, content: "Second alloy depot note." },
    CONTEXT,
  );
  const limited = await provider.retrieve(
    { query: "alloy depot", scope: SCOPE, category: "economics", limit: 1 },
    CONTEXT,
  );
  assert.equal(limited.items.length, 1);
  assert.equal(limited.diagnostics.truncated, true);

  // Empty query calls /memories/list (not /memories/recall) and reports upstream truncation
  const recallCountBeforeList = mock.state.calls.filter((c) => c.path.endsWith("/memories/recall")).length;
  mock.state.listTotalOverride = 250;
  const listed = await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
  assert.equal(listed.items.length, 2);
  assert.equal(listed.diagnostics.truncated, true);
  assert.equal(
    mock.state.calls.filter((c) => c.path.endsWith("/memories/recall")).length,
    recallCountBeforeList,
  );
  assert.ok(mock.state.calls.some((c) => c.path.includes("/memories/list?")));
});

test("enforces idempotency replay and rejects conflicting idempotencyKey payloads", async () => {
  const mock = createMockHindsightFetch();
  const provider = createHindsightMemoryProvider({
    baseUrl: "http://192.168.50.2:8888",
    bankId: "ludens-idem-test",
    fetch: mock.fetch,
    clock: () => 5_000,
  });

  const first = await provider.store(
    { ...BASE_INPUT, idempotencyKey: "k-1" },
    CONTEXT,
  );
  const replay = await provider.store(
    { ...BASE_INPUT, idempotencyKey: "k-1" },
    CONTEXT,
  );
  assert.equal(replay.deduplicated, true);
  assert.deepEqual(replay.ref, first.ref);
  assert.equal(
    mock.state.calls.filter((c) => c.method === "POST" && c.path.endsWith("/memories")).length,
    1,
  );

  await assert.rejects(
    provider.store(
      { ...BASE_INPUT, content: "Different content", idempotencyKey: "k-1" },
      CONTEXT,
    ),
    expectCode("invalid_input"),
  );

  // Corrupt idempotency document metadata must be classified as storage_error.
  const storedDoc = mock.state.documents.get(first.ref.resourceId);
  assert.ok(storedDoc !== undefined);
  mock.state.documents.set(first.ref.resourceId, {
    ...storedDoc,
    document_metadata: { ludens_record_json: "{corrupt" },
  });
  await assert.rejects(
    provider.store({ ...BASE_INPUT, idempotencyKey: "k-1" }, CONTEXT),
    expectCode("storage_error"),
  );
});

test("reads Hindsight-native units, enforces scope/errors/timeouts/cancellation, and evicts bounded cache", async () => {
  const mock = createMockHindsightFetch();
  const provider = createHindsightMemoryProvider({
    baseUrl: "http://192.168.50.2:8888",
    bankId: "ludens-native-test",
    recallTypes: ["world", "experience", "observation"],
    timeoutMs: 500,
    cacheTtlMs: 60_000,
    fetch: mock.fetch,
    clock: () => 7_000,
  });

  // Trigger bank + write one item to discover SCOPE's tag, then inject native observation & corrupted doc
  await provider.store(BASE_INPUT, CONTEXT);
  const scopeTag = mock.state.units[0]!.tags.find((t) => t.startsWith("ludens_scope:"))!;
  mock.state.units.push({
    id: "obs_consolidated_1",
    text: "Consolidated observation: north depot is reliable for alloy.",
    type: "observation",
    context: "consolidated",
    tags: [scopeTag],
    mentioned_at: "2026-11-25T05:00:00Z",
  });
  mock.state.units.push({
    id: "obs_undated_created",
    text: "Consolidated undated with created_at timestamp.",
    type: "observation",
    context: "consolidated",
    tags: [scopeTag],
    mentioned_at: null,
    created_at: "2026-11-24T00:00:00Z",
  });
  mock.state.units.push({
    id: "obs_undated_zero",
    text: "Consolidated undated without any server timestamp.",
    type: "observation",
    context: "consolidated",
    tags: [scopeTag],
    mentioned_at: null,
    created_at: null,
  });
  mock.state.documents.set("corrupt_doc", {
    id: "corrupt_doc",
    original_text: "raw",
    created_at: "2026-11-25T05:00:00Z",
    tags: [],
    document_metadata: {},
  });

  const recalled = await provider.retrieve(
    { query: "consolidated reliable", scope: SCOPE },
    CONTEXT,
  );
  assert.equal(recalled.items.length, 1);
  const obsRef = recalled.items[0]!.ref;
  assert.equal(obsRef.resourceId, "obs_consolidated_1");
  const readObs = await provider.read({ ref: obsRef }, CONTEXT);
  assert.ok(readObs !== null);
  assert.equal(readObs.record.provenance.kind, "structured_extraction");

  // Undated native units must never fabricate clock() (7_000) as occurredAt!
  const recalledCreated = await provider.retrieve(
    { query: "undated created_at", scope: SCOPE },
    CONTEXT,
  );
  assert.equal(
    recalledCreated.items[0]?.occurredAt,
    Date.parse("2026-11-24T00:00:00Z"),
  );
  const recalledZero = await provider.retrieve(
    { query: "undated server timestamp", scope: SCOPE },
    CONTEXT,
  );
  assert.equal(recalledZero.items[0]?.occurredAt, 0);
  assert.deepEqual(recalledZero.items[0]?.freshness, { status: "unknown" });

  // Foreign scope cannot read native unit; corrupt document metadata throws storage_error
  await assert.rejects(
    provider.read({ ref: obsRef }, { scope: OTHER_SCOPE }),
    expectCode("permission_denied"),
  );
  await assert.rejects(
    provider.read(
      { ref: { ...obsRef, resourceId: "corrupt_doc" } },
      CONTEXT,
    ),
    expectCode("storage_error"),
  );

  // Error mappings: 503 -> provider_unavailable (retryable), 400 -> storage_error (non-retryable),
  // invalid JSON -> storage_error, network error -> provider_unavailable, timeout -> timeout
  mock.state.nextRecallBehavior = { kind: "http", status: 503 };
  await assert.rejects(
    provider.retrieve({ query: "err-503", scope: SCOPE }, CONTEXT),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "provider_unavailable" &&
      error.retryable === true,
  );
  mock.state.nextRecallBehavior = { kind: "http", status: 400 };
  await assert.rejects(
    provider.retrieve({ query: "err-400", scope: SCOPE }, CONTEXT),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "storage_error" &&
      error.retryable === false,
  );
  mock.state.nextRecallBehavior = { kind: "invalid_json" };
  await assert.rejects(
    provider.retrieve({ query: "err-json", scope: SCOPE }, CONTEXT),
    expectCode("storage_error"),
  );
  mock.state.nextRecallBehavior = { kind: "network_error" };
  await assert.rejects(
    provider.retrieve({ query: "err-net", scope: SCOPE }, CONTEXT),
    expectCode("provider_unavailable"),
  );
  mock.state.nextRecallBehavior = { kind: "hang" };
  await assert.rejects(
    provider.retrieve({ query: "err-timeout", scope: SCOPE }, CONTEXT),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "timeout" &&
      error.retryable === true,
  );

  // Caller cancellation via pre-aborted AbortSignal
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    provider.retrieve(
      { query: "cancelled-q", scope: SCOPE },
      { scope: SCOPE, signal: preAborted.signal },
    ),
    expectCode("cancelled"),
  );

  // Mid-flight caller AbortSignal cancels in-flight HTTP fetch immediately (well before 500ms timeout)
  const midFlightAbort = new AbortController();
  let observedFetchSignal: AbortSignal | undefined;
  const cancellableProvider = createHindsightMemoryProvider({
    baseUrl: "http://192.168.50.2:8888",
    bankId: "ludens-abort-test",
    timeoutMs: 10_000,
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (init?.method === "PUT") {
        return new Response(JSON.stringify({ bank_id: "ludens-abort-test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname.endsWith("/memories/recall")) {
        observedFetchSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return new Response("{}", { status: 404 });
    },
  });
  const startedAt = Date.now();
  const pendingRecall = cancellableProvider.retrieve(
    { query: "slow-mid-flight", scope: SCOPE },
    { scope: SCOPE, signal: midFlightAbort.signal },
  );
  setTimeout(() => midFlightAbort.abort(), 30);
  await assert.rejects(
    pendingRecall,
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "cancelled" &&
      error.retryable === false,
  );
  assert.ok(Date.now() - startedAt < 2_000);
  assert.equal(observedFetchSignal?.aborted, true);

  // Bounded cache eviction (65 distinct queries never overflow)
  for (let i = 0; i < 66; i += 1) {
    await provider.retrieve({ query: `cache-fill-${i}`, scope: SCOPE }, CONTEXT);
  }

  // Close prevents further operations and reports unavailable health
  await provider.close?.();
  assert.equal((await provider.health()).status, "unavailable");
  await assert.rejects(
    provider.retrieve({ query: "consolidated", scope: SCOPE }, CONTEXT),
    expectCode("provider_unavailable"),
  );
});

test("validates Hindsight backend options fail-closed", () => {
  const invalidOptions: Array<[string, unknown]> = [
    ["null options", null],
    ["non-http protocol", { baseUrl: "ftp://bad", bankId: "ok" }],
    ["url with query", { baseUrl: "http://127.0.0.1:8888?x=1", bankId: "ok" }],
    ["url with fragment", { baseUrl: "http://127.0.0.1:8888#frag", bankId: "ok" }],
    ["url with credentials", { baseUrl: "http://user:pass@127.0.0.1:8888", bankId: "ok" }],
    ["bad bankId slash", { baseUrl: "http://127.0.0.1:8888", bankId: "bad/bank" }],
    ["dot bankId", { baseUrl: "http://127.0.0.1:8888", bankId: "." }],
    ["dotdot bankId", { baseUrl: "http://127.0.0.1:8888", bankId: ".." }],
    ["empty providerId", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", providerId: "" }],
    ["bad budget", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", budget: "ultra" }],
    ["bad maxRecallTokens", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", maxRecallTokens: 10 }],
    ["bad timeoutMs", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", timeoutMs: 100 }],
    ["bad cacheTtlMs", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", cacheTtlMs: -1 }],
    ["bad fetch", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", fetch: "nope" }],
    ["empty recallTypes", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", recallTypes: [] }],
    ["bad recallTypes entry", { baseUrl: "http://127.0.0.1:8888", bankId: "ok", recallTypes: ["bogus"] }],
  ];
  for (const [label, opts] of invalidOptions) {
    assert.throws(
      () => createHindsightMemoryProvider(opts as never),
      expectCode("invalid_input"),
      label,
    );
  }
});

test("supersedes invalidates Hindsight units, preserves exact-read auditability, filters synthetic observations by default, and decays validUntil freshness", async () => {
  let now = 10_000;
  const mock = createMockHindsightFetch();
  const provider = createHindsightMemoryProvider({
    baseUrl: "http://192.168.50.2:8888",
    bankId: "ludens-supersede-test",
    cacheTtlMs: 0,
    fetch: mock.fetch,
    clock: () => now,
  });

  const first = await provider.store(
    {
      ...BASE_INPUT,
      content: "Ruined portal at (194,63,-538) has an exposed gold block.",
      freshness: { status: "recent", verifiedAt: 10_000, validUntil: 20_000 },
    },
    CONTEXT,
  );
  const scopeTag = mock.state.units[0]!.tags.find((t) => t.startsWith("ludens_scope:"))!;
  // Inject a synthetic Hindsight observation unit that repeats the stale claim.
  mock.state.units.push({
    id: "obs_stale_gold",
    text: "Ruined portal at (194,63,-538) has a visible gold block.",
    type: "observation",
    context: "consolidated",
    tags: [scopeTag],
    mentioned_at: null,
  });

  // Default recallTypes excludes synthetic observation units on both recall and list.
  const beforeSupersede = await provider.retrieve(
    { query: "gold block", scope: SCOPE },
    CONTEXT,
  );
  assert.deepEqual(
    beforeSupersede.items.map((item) => item.ref.resourceId),
    [first.ref.resourceId],
  );
  const listedBefore = await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
  assert.deepEqual(
    listedBefore.items.map((item) => item.ref.resourceId),
    [first.ref.resourceId],
  );

  // Freshness validUntil decays from recent to historical once now > validUntil.
  now = 25_000;
  const decayed = await provider.retrieve(
    { query: "gold block", scope: SCOPE, freshnessStatuses: ["historical"] },
    CONTEXT,
  );
  assert.equal(decayed.items.length, 1);
  assert.deepEqual(decayed.items[0]?.freshness, {
    status: "historical",
    recordedAt: 10_000,
  });

  // Invalid supersedes targets fail closed before mutating the bank.
  await assert.rejects(
    provider.store(
      {
        ...BASE_INPUT,
        supersedes: { ...first.ref, resourceId: "mem_missing" },
      },
      CONTEXT,
    ),
    expectCode("not_found"),
  );
  await assert.rejects(
    provider.store(
      {
        ...BASE_INPUT,
        supersedes: { ...first.ref, contentHash: "sha256:stale" },
      },
      CONTEXT,
    ),
    expectCode("stale_reference"),
  );
  await assert.rejects(
    provider.store(
      {
        ...BASE_INPUT,
        scope: OTHER_SCOPE,
        supersedes: first.ref,
      },
      { scope: OTHER_SCOPE },
    ),
    expectCode("permission_denied"),
  );

  // Valid supersede retires the old Hindsight memory unit via PATCH state:"invalidated",
  // hides it from active recall/list, and keeps exact read(first.ref) intact for audit!
  const second = await provider.store(
    {
      ...BASE_INPUT,
      content: "Ruined portal at (194,63,-538) revisited: gold block gone and chest empty.",
      supersedes: first.ref,
      freshness: { status: "recent", verifiedAt: 25_000 },
    },
    CONTEXT,
  );
  assert.equal(mock.state.units[0]?.state, "invalidated");
  assert.match(mock.state.units[0]?.invalidation_reason ?? "", /superseded by/);

  const afterSupersede = await provider.retrieve(
    { query: "Ruined portal", scope: SCOPE },
    CONTEXT,
  );
  assert.deepEqual(
    afterSupersede.items.map((item) => item.ref.resourceId),
    [second.ref.resourceId],
  );
  const oldAuditRead = await provider.read({ ref: first.ref }, CONTEXT);
  assert.equal(
    oldAuditRead?.record.content,
    "Ruined portal at (194,63,-538) has an exposed gold block.",
  );

  // Also supports superseding a native non-document world/experience unit directly.
  mock.state.units.push({
    id: "native_world_1",
    text: "Portal chest had 2 apples.",
    type: "world",
    context: "loot",
    tags: [scopeTag],
    mentioned_at: "2026-11-25T05:00:00Z",
  });
  const nativeRecall = await provider.retrieve(
    { query: "apples", scope: SCOPE },
    CONTEXT,
  );
  assert.equal(nativeRecall.items.length, 1);
  const nativeRef = nativeRecall.items[0]!.ref;
  await provider.store(
    {
      ...BASE_INPUT,
      content: "Portal chest apples consumed.",
      supersedes: nativeRef,
    },
    CONTEXT,
  );
  assert.equal(
    mock.state.units.find((u) => u.id === "native_world_1")?.state,
    "invalidated",
  );

  // includeSuperseded:true surfaces invalidated records on list, while client-side
  // batch supersede filtering drops an un-invalidated unit superseded by a peer in rawUnits.
  const auditListed = await provider.retrieve(
    { query: "", scope: SCOPE, includeSuperseded: true },
    CONTEXT,
  );
  assert.ok(auditListed.items.some((item) => item.ref.resourceId === first.ref.resourceId));

  // Simulate a fresh provider instance (cold supersededIds cache) where upstream returns
  // both an un-invalidated old unit and a newer unit superseding it, plus an invalidated unit.
  mock.state.units[0]!.state = "valid";
  const coldProvider = createHindsightMemoryProvider({
    baseUrl: "http://192.168.50.2:8888",
    bankId: "ludens-supersede-test",
    cacheTtlMs: 0,
    fetch: mock.fetch,
    clock: () => now,
  });
  const coldListed = await coldProvider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
  assert.equal(
    coldListed.items.some((item) => item.ref.resourceId === first.ref.resourceId),
    false,
  );
  assert.equal(
    coldListed.items.some((item) => item.ref.resourceId === "native_world_1"),
    false,
  );

  // Explicit retirement by ref and stage-scoped batch retirement (onlyExpiring:true).
  let retireNow = 2_000_000;
  const retireMock = createMockHindsightFetch();
  const retireProvider = createHindsightMemoryProvider({
    baseUrl: "http://192.168.50.2:8888",
    bankId: "ludens-retire-test",
    cacheTtlMs: 0,
    fetch: retireMock.fetch,
    clock: () => retireNow,
  });
  const durable = await retireProvider.store(
    {
      ...BASE_INPUT,
      category: "hazard",
      content: "Durable hazard lesson.",
      relatedGoalIds: ["ws_stage_9"],
      freshness: { status: "recent", verifiedAt: retireNow },
    },
    CONTEXT,
  );
  const stageTemp = await retireProvider.store(
    {
      ...BASE_INPUT,
      category: "route",
      content: "Temporary stage attempt.",
      relatedGoalIds: ["ws_stage_9"],
      freshness: { status: "recent", verifiedAt: retireNow, validUntil: retireNow + 60_000 },
    },
    CONTEXT,
  );
  const expiredTemp = await retireProvider.store(
    {
      ...BASE_INPUT,
      category: "resource",
      content: "Short volatile sighting.",
      freshness: { status: "recent", verifiedAt: retireNow, validUntil: retireNow + 5_000 },
    },
    CONTEXT,
  );

  retireNow += 10_000;
  const active = await retireProvider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
  assert.deepEqual(
    active.items.map((item) => item.ref.resourceId).sort(),
    [durable.ref.resourceId, stageTemp.ref.resourceId].sort(),
  );
  const withHistorical = await retireProvider.retrieve(
    { query: "", scope: SCOPE, includeHistorical: true },
    CONTEXT,
  );
  assert.ok(withHistorical.items.some((item) => item.ref.resourceId === expiredTemp.ref.resourceId));

  const batchRetired = await retireProvider.retire!(
    { relatedGoalId: "ws_stage_9", onlyExpiring: true, reason: "stage closed" },
    CONTEXT,
  );
  assert.deepEqual(batchRetired, {
    retiredCount: 1,
    retiredResourceIds: [stageTemp.ref.resourceId],
  });
  const afterStageClose = await retireProvider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
  assert.deepEqual(
    afterStageClose.items.map((item) => item.ref.resourceId),
    [durable.ref.resourceId],
  );

  const singleRetired = await retireProvider.retire!(
    { ref: durable.ref, reason: "disproved" },
    CONTEXT,
  );
  assert.deepEqual(singleRetired, {
    retiredCount: 1,
    retiredResourceIds: [durable.ref.resourceId],
  });
  const afterSingleRetire = await retireProvider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
  assert.equal(afterSingleRetire.items.length, 0);
});

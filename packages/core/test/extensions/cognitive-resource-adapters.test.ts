import assert from "node:assert/strict";
import test from "node:test";

import {
  parseContextEntry,
  parseDocumentReference,
} from "@ludensagent/core/context/validation.ts";
import {
  ExtensionError,
  type ExtensionErrorCode,
} from "@ludensagent/core/extensions/errors.ts";
import {
  createKnowledgeContextPort,
} from "@ludensagent/core/extensions/knowledge-context-adapter.ts";
import {
  createMemoryContextPort,
} from "@ludensagent/core/extensions/memory-context-adapter.ts";
import {
  decodeResourceIdentity,
  encodeResourceIdentity,
} from "@ludensagent/core/extensions/validation.ts";
import {
  DomainProviderError,
  type DomainProviderErrorCode,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  KnowledgeCallContext,
  KnowledgeProvider,
  KnowledgeReadInput,
  KnowledgeReadResult,
  KnowledgeSearchInput,
  KnowledgeSearchItem,
  KnowledgeSearchResult,
} from "@ludensagent/cognitive-resources/knowledge";
import type {
  MemoryCallContext,
  MemoryProvider,
  MemoryQuery,
  MemoryQueryResult,
  MemoryRecordSummary,
} from "@ludensagent/cognitive-resources/memory";

const SCOPE = { type: "agent", agentId: "agent:fixture" } as const;

const MEMORY_IDENTITY = {
  providerId: "memory:fixture",
  domain: "memory",
  implementationVersion: "1.0.0",
  contractVersion: "0.1.0",
} as const;

const KNOWLEDGE_IDENTITY = {
  providerId: "knowledge:fixture",
  domain: "knowledge",
  implementationVersion: "1.0.0",
  contractVersion: "0.1.0",
} as const;

const EMPTY_DIAGNOSTICS = {
  completeness: "complete" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [],
};

const EMPTY_SEARCH_RESULT = {
  items: [],
  diagnostics: EMPTY_DIAGNOSTICS,
};

const PARTIAL_DIAGNOSTICS = {
  completeness: "partial" as const,
  failedProviderIds: ["knowledge:remote"],
  notQueriedProviderIds: ["knowledge:cache"],
  truncated: true,
  issues: [
    {
      providerId: "knowledge:remote",
      code: "provider_timeout",
      retryable: true,
      message: "remote index timed out",
    },
  ],
  nextCursor: "cursor_2",
};

const PARTIAL_DIAGNOSTICS_NO_CURSOR = {
  ...PARTIAL_DIAGNOSTICS,
  nextCursor: undefined,
};

const MEMORY_SUMMARY = {
  ref: {
    providerId: "memory:fixture",
    resourceType: "episode",
    resourceId: "memory-1",
    revision: "3",
    contentHash: "sha256:memory",
  },
  scope: SCOPE,
  kind: "experience" as const,
  claim: "fact" as const,
  category: "observation",
  summary: "The agent saw a furnace.",
  contentMediaType: "text/plain" as const,
  applicability: { gameVersion: "fixture-r1", worldId: "world:fixture" },
  provenance: {
    kind: "structured_extraction" as const,
    recordedAt: 1_500,
    sourceId: "session:fixture",
  },
  evidenceRefs: [
    {
      id: "evidence-1",
      source: {
        providerId: "knowledge:fixture",
        resourceType: "document",
        resourceId: "furnace",
        revision: "r7",
        contentHash: "sha256:doc",
      },
      relation: "supports" as const,
      excerpt: "A furnace needs eight cobblestone.",
    },
  ],
  occurredAt: 1_200,
  recordedAt: 1_500,
  freshness: { status: "recent" as const, verifiedAt: 1_500 },
  confidence: { kind: "qualitative" as const, level: "high" as const },
  relevance: 0.75,
};

const KNOWLEDGE_ITEM = {
  ref: {
    providerId: "knowledge:fixture",
    resourceType: "section" as const,
    resourceId: "furnace/crafting",
    revision: "r7",
    contentHash: "sha256:doc",
  },
  title: "Furnace",
  headingPath: ["Crafting", "Furnace"],
  snippet: "A furnace needs eight cobblestone.",
  contentMediaType: "text/markdown" as const,
  provenance: {
    kind: "external_source" as const,
    recordedAt: 1_234,
    sourceId: "wiki",
  },
  sourceAuthority: "community" as const,
  verification: "unverified" as const,
  applicability: { gameVersion: "fixture-r1", loader: "fabric" },
  freshness: { status: "stale" as const, lastVerifiedAt: 1_000 },
  confidence: { kind: "numeric" as const, value: 0.6 },
};

function memorySummary(
  id: string,
  overrides: Partial<MemoryRecordSummary> = {},
): MemoryRecordSummary {
  return {
    ref: {
      providerId: "memory:fixture",
      resourceType: "episode",
      resourceId: id,
      revision: "1",
      contentHash: `hash-${id}`,
    },
    scope: SCOPE,
    kind: "experience",
    claim: "fact",
    category: "observation",
    summary: `summary ${id}`,
    provenance: { kind: "direct_observation", recordedAt: 100 },
    evidenceRefs: [],
    occurredAt: 100,
    recordedAt: 100,
    ...overrides,
  };
}

function memoryProvider(result: MemoryQueryResult): {
  readonly provider: MemoryProvider;
  readonly calls: { input: MemoryQuery; context: MemoryCallContext }[];
} {
  const calls: { input: MemoryQuery; context: MemoryCallContext }[] = [];
  return {
    calls,
    provider: {
      identity: MEMORY_IDENTITY,
      async store() {
        throw new Error("store must not be called by the P3 adapter");
      },
      async read() {
        throw new Error("read must not be called by the P3 adapter");
      },
      async retrieve(input, context) {
        calls.push({ input, context });
        return result;
      },
      async health() {
        return { status: "healthy" };
      },
    },
  };
}

interface KnowledgeFixture {
  readonly searchResult?: KnowledgeSearchResult;
  readonly searchError?: Error;
  readonly readResult?: KnowledgeReadResult | null;
  readonly readError?: Error;
}

function knowledgeProvider(fixture: KnowledgeFixture): {
  readonly provider: KnowledgeProvider;
  readonly searchCalls: {
    input: KnowledgeSearchInput;
    context: KnowledgeCallContext;
  }[];
  readonly readCalls: {
    input: KnowledgeReadInput;
    context: KnowledgeCallContext;
  }[];
} {
  const searchCalls: {
    input: KnowledgeSearchInput;
    context: KnowledgeCallContext;
  }[] = [];
  const readCalls: {
    input: KnowledgeReadInput;
    context: KnowledgeCallContext;
  }[] = [];
  return {
    searchCalls,
    readCalls,
    provider: {
      identity: KNOWLEDGE_IDENTITY,
      async discover() {
        return { items: [], diagnostics: EMPTY_DIAGNOSTICS };
      },
      async search(input, context) {
        searchCalls.push({ input, context });
        if (fixture.searchError !== undefined) {
          throw fixture.searchError;
        }
        return fixture.searchResult ?? EMPTY_SEARCH_RESULT;
      },
      async read(input, context) {
        readCalls.push({ input, context });
        if (fixture.readError !== undefined) {
          throw fixture.readError;
        }
        return fixture.readResult ?? null;
      },
      async health() {
        return { status: "healthy" };
      },
    },
  };
}

function expectExtensionError(
  run: () => unknown,
  code: ExtensionError["code"],
): void {
  assert.throws(run, (error: unknown) => {
    assert.equal(error instanceof ExtensionError, true);
    assert.equal((error as ExtensionError).code, code);
    return true;
  });
}

test("memory projection preserves scope-bound query, evidence, and diagnostics", async () => {
  const { provider, calls } = memoryProvider({
    items: [MEMORY_SUMMARY],
    diagnostics: PARTIAL_DIAGNOSTICS,
  });
  const port = createMemoryContextPort({
    provider,
    scope: SCOPE,
    actorId: "agent:fixture",
  });
  const controller = new AbortController();

  const result = await port.search({
    query: "furnace",
    limit: 3,
    signal: controller.signal,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.input, {
    query: "furnace",
    scope: SCOPE,
    limit: 3,
  });
  assert.deepEqual(calls[0]?.context, {
    scope: SCOPE,
    actorId: "agent:fixture",
    signal: controller.signal,
  });
  assert.equal(result.entries.length, 1);
  assert.deepEqual(result.references, []);

  const entry = parseContextEntry(result.entries[0], "memory entry");
  assert.equal(entry.type, "memory");
  assert.equal(entry.source, "memory");
  assert.equal(entry.sourceId, "memory:fixture");
  assert.equal(entry.sourceVersion, "3");
  assert.equal(entry.title, "observation");
  assert.equal(entry.content, "The agent saw a furnace.");
  assert.equal(entry.createdAt, 1_200);
  assert.equal(entry.contentHash, "sha256:memory");
  assert.equal(entry.provenance, "extracted");
  assert.equal(entry.freshness, "recent");
  const decoded = decodeResourceIdentity(entry.id);
  assert.equal(decoded?.kind, "entry");
  assert.equal(decoded?.providerId, "memory:fixture");
  assert.equal(decoded?.key, "memory-1");
  assert.equal(decoded?.version, "3");
  assert.equal(decoded?.contentHash, "sha256:memory");
  assert.equal(decoded?.resourceType, "episode");
  const evidence = decodeResourceIdentity(entry.references?.[0]);
  assert.equal(evidence?.kind, "reference");
  assert.equal(evidence?.providerId, "knowledge:fixture");
  assert.equal(evidence?.key, "furnace");
  assert.deepEqual(entry.metadata, {
    resourceRef: MEMORY_SUMMARY.ref,
    kind: "experience",
    claim: "fact",
    category: "observation",
    occurredAt: 1_200,
    recordedAt: 1_500,
    provenance: MEMORY_SUMMARY.provenance,
    freshness: MEMORY_SUMMARY.freshness,
    confidence: MEMORY_SUMMARY.confidence,
    relevance: 0.75,
    contentMediaType: "text/plain",
    applicability: { gameVersion: "fixture-r1", worldId: "world:fixture" },
  });
  assert.equal(result.diagnostics?.completeness, "partial");
  assert.deepEqual(result.diagnostics?.failedProviderIds, [
    "knowledge:remote",
  ]);
  assert.deepEqual(result.diagnostics?.notQueriedProviderIds, [
    "knowledge:cache",
  ]);
  assert.equal(result.diagnostics?.truncated, true);
  assert.equal(result.diagnostics?.issues[0]?.code, "provider_timeout");
  assert.equal(result.diagnostics?.nextCursor, "cursor_2");
});

test("knowledge search projects anchored references and maps stale without promoting it", async () => {
  const { provider, searchCalls } = knowledgeProvider({
    searchResult: {
      items: [KNOWLEDGE_ITEM, KNOWLEDGE_ITEM],
      diagnostics: EMPTY_DIAGNOSTICS,
    },
    readResult: {
      ...KNOWLEDGE_ITEM,
      content: "Full furnace documentation.",
    },
  });
  const port = createKnowledgeContextPort({
    provider,
    scope: SCOPE,
    actorId: "agent:fixture",
  });

  const result = await port.search({ query: "furnace", limit: 2 });

  assert.equal(searchCalls.length, 1);
  assert.deepEqual(searchCalls[0]?.input, {
    query: "furnace",
    limit: 2,
  });
  assert.deepEqual(searchCalls[0]?.context, {
    scope: SCOPE,
    actorId: "agent:fixture",
  });
  assert.equal(result.entries.length, 2);
  assert.equal(result.references.length, 1);
  assert.equal(result.diagnostics, undefined);

  const reference = parseDocumentReference(
    result.references[0],
    "knowledge reference",
  );
  assert.equal(reference.source, "knowledge");
  assert.equal(reference.version, "r7");
  assert.equal(reference.contentHash, "sha256:doc");
  assert.equal(reference.summary, "Furnace");
  assert.equal(reference.documentId, reference.id);
  const decodedReference = decodeResourceIdentity(reference.documentId);
  assert.deepEqual(decodedReference, {
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace/crafting",
    version: "r7",
    contentHash: "sha256:doc",
    resourceType: "section",
  });

  const entry = parseContextEntry(result.entries[0], "knowledge entry");
  assert.equal(entry.type, "knowledge");
  assert.equal(entry.source, "knowledge");
  assert.equal(entry.sourceId, reference.documentId);
  assert.equal(entry.sourceVersion, "r7");
  assert.equal(entry.title, "Furnace");
  assert.equal(entry.content, "A furnace needs eight cobblestone.");
  assert.equal(entry.createdAt, 1_234);
  assert.equal(entry.contentHash, "sha256:doc");
  assert.equal(entry.provenance, "source");
  assert.equal(entry.freshness, "unknown");
  assert.deepEqual(entry.references, [reference.documentId]);
  assert.deepEqual(entry.metadata, {
    resourceRef: KNOWLEDGE_ITEM.ref,
    provenance: KNOWLEDGE_ITEM.provenance,
    headingPath: ["Crafting", "Furnace"],
    contentMediaType: "text/markdown",
    sourceAuthority: "community",
    verification: "unverified",
    applicability: { gameVersion: "fixture-r1", loader: "fabric" },
    freshness: { status: "stale", lastVerifiedAt: 1_000 },
    confidence: { kind: "numeric", value: 0.6 },
  });

  const firstEntry = result.entries[0];
  assert.ok(firstEntry !== undefined);
  const roundTrip = await port.read(firstEntry.id);
  assert.equal(roundTrip?.content, "Full furnace documentation.");
});

test("knowledge search preserves partial provider diagnostics", async () => {
  const { provider } = knowledgeProvider({
    searchResult: {
      items: [KNOWLEDGE_ITEM],
      diagnostics: PARTIAL_DIAGNOSTICS,
    },
  });
  const port = createKnowledgeContextPort({ provider, scope: SCOPE });

  const result = await port.search({ query: "furnace" });

  assert.equal(result.diagnostics?.completeness, "partial");
  assert.deepEqual(result.diagnostics?.failedProviderIds, [
    "knowledge:remote",
  ]);
  assert.deepEqual(result.diagnostics?.notQueriedProviderIds, [
    "knowledge:cache",
  ]);
  assert.equal(result.diagnostics?.truncated, true);
  assert.equal(result.diagnostics?.issues[0]?.retryable, true);
  assert.equal(result.diagnostics?.nextCursor, "cursor_2");
});

test("knowledge diagnostics without a cursor omit nextCursor", async () => {
  const { provider } = knowledgeProvider({
    searchResult: {
      items: [KNOWLEDGE_ITEM],
      diagnostics: PARTIAL_DIAGNOSTICS_NO_CURSOR,
    },
  });
  const port = createKnowledgeContextPort({ provider, scope: SCOPE });

  const result = await port.search({ query: "furnace" });

  assert.equal(result.diagnostics?.completeness, "partial");
  assert.equal(
    Object.hasOwn(result.diagnostics ?? {}, "nextCursor"),
    false,
  );
});

test("knowledge read decodes an exact anchored identity and rejects drift", async () => {
  const readResult: KnowledgeReadResult = {
    ...KNOWLEDGE_ITEM,
    content: "Full furnace documentation.",
  };
  const { provider, readCalls } = knowledgeProvider({
    readResult,
  });
  const port = createKnowledgeContextPort({
    provider,
    scope: SCOPE,
    actorId: "agent:fixture",
  });
  const documentId = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace/crafting",
    version: "r7",
    contentHash: "sha256:doc",
    resourceType: "section",
  });

  const entry = await port.read(documentId);

  assert.ok(entry !== undefined && entry !== null);
  assert.deepEqual(readCalls[0]?.input, {
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "section",
      resourceId: "furnace/crafting",
      contentHash: "sha256:doc",
      revision: "r7",
    },
  });
  assert.deepEqual(readCalls[0]?.context, {
    scope: SCOPE,
    actorId: "agent:fixture",
  });
  assert.equal(entry.content, "Full furnace documentation.");
  assert.equal(entry.freshness, "unknown");
  const parsed = parseContextEntry(entry, "knowledge read");
  assert.equal(parsed.contentHash, "sha256:doc");
  assert.equal(parsed.sourceVersion, "r7");

  const drifted = knowledgeProvider({
    readResult: {
      ...readResult,
      ref: { ...readResult.ref, contentHash: "sha256:other" },
    },
  });
  const driftPort = createKnowledgeContextPort({
    provider: drifted.provider,
    scope: SCOPE,
  });
  await assert.rejects(
    driftPort.read(documentId),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "resource_version_changed",
  );

  const unversioned = knowledgeProvider({
    readResult: {
      ...readResult,
      ref: { ...readResult.ref, revision: undefined },
    },
  });
  const unversionedPort = createKnowledgeContextPort({
    provider: unversioned.provider,
    scope: SCOPE,
  });
  const unversionedEntry = await unversionedPort.read(documentId);
  assert.equal(unversionedEntry?.contentHash, "sha256:doc");
});

test("knowledge read distinguishes not_found from unanchored identities", async () => {
  const { provider } = knowledgeProvider({
    readResult: null,
  });
  const port = createKnowledgeContextPort({ provider, scope: SCOPE });

  assert.equal(
    await port.read(
      encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "missing",
        version: "r1",
      }),
    ),
    null,
  );

  const unanchored = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "missing",
  });
  await assert.rejects(
    port.read(unanchored),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "invalid_input",
  );

  const unknownType = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "missing",
    contentHash: "sha256:missing",
    resourceType: "not-a-knowledge-type",
  });
  await assert.rejects(
    port.read(unknownType),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "invalid_input",
  );

  await assert.rejects(
    port.read("not-a-resource-id"),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "invalid_input",
  );
});

test("knowledge read rejects foreign, unsafe, and drifted exact references", async () => {
  const baseRead: KnowledgeReadResult = {
    ...KNOWLEDGE_ITEM,
    content: "Full furnace documentation.",
  };
  const exactId = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace/crafting",
    version: "r7",
    contentHash: "sha256:doc",
    resourceType: "section",
  });
  const revisionOnlyId = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace/crafting",
    version: "r7",
    resourceType: "section",
  });
  const cases: readonly {
    name: string;
    documentId: string;
    readResult: KnowledgeReadResult;
    code: ExtensionError["code"];
  }[] = [
    {
      name: "foreign provider ownership",
      documentId: encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:other",
        key: "furnace/crafting",
        contentHash: "sha256:doc",
      }),
      readResult: baseRead,
      code: "binding_mismatch" as const,
    },
    {
      name: "domain resource type",
      documentId: encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "furnace",
        contentHash: "sha256:doc",
        resourceType: "domain",
      }),
      readResult: baseRead,
      code: "invalid_input" as const,
    },
    {
      name: "legacy section identity",
      documentId: encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "furnace/crafting",
        version: "r7",
        section: "crafting",
        contentHash: "sha256:doc",
      }),
      readResult: baseRead,
      code: "invalid_input" as const,
    },
    {
      name: "empty returned content hash",
      documentId: exactId,
      readResult: {
        ...baseRead,
        ref: { ...baseRead.ref, contentHash: "" },
      },
      code: "provider_invalid_result" as const,
    },
    {
      name: "revision drift",
      documentId: revisionOnlyId,
      readResult: {
        ...baseRead,
        ref: { ...baseRead.ref, revision: "r8" },
      },
      code: "resource_version_changed" as const,
    },
    {
      name: "returned identity mismatch",
      documentId: exactId,
      readResult: {
        ...baseRead,
        ref: { ...baseRead.ref, resourceId: "other-document" },
      },
      code: "provider_invalid_result" as const,
    },
    {
      name: "empty returned resource id",
      documentId: exactId,
      readResult: {
        ...baseRead,
        ref: { ...baseRead.ref, resourceId: "" },
      },
      code: "provider_invalid_result" as const,
    },
    {
      name: "returned domain resource type",
      documentId: exactId,
      readResult: {
        ...baseRead,
        ref: { ...baseRead.ref, resourceType: "domain" },
      },
      code: "provider_invalid_result" as const,
    },
  ];

  for (const testCase of cases) {
    const { provider } = knowledgeProvider({
      readResult: testCase.readResult,
    });
    const port = createKnowledgeContextPort({ provider, scope: SCOPE });
    await assert.rejects(
      port.read(testCase.documentId),
      (error: unknown) =>
        error instanceof ExtensionError && error.code === testCase.code,
      testCase.name,
    );
  }
});

test("knowledge search rejects provider references read cannot honor", async () => {
  const cases = [
    {
      name: "empty content hash",
      item: {
        ...KNOWLEDGE_ITEM,
        ref: { ...KNOWLEDGE_ITEM.ref, contentHash: "" },
      },
    },
    {
      // Simulate a provider that violates the anchored-ref contract at runtime.
      name: "missing content hash",
      item: {
        ...KNOWLEDGE_ITEM,
        ref: { ...KNOWLEDGE_ITEM.ref, contentHash: undefined },
      } as unknown as KnowledgeSearchItem,
    },
    {
      name: "foreign provider",
      item: {
        ...KNOWLEDGE_ITEM,
        ref: { ...KNOWLEDGE_ITEM.ref, providerId: "knowledge:other" },
      },
    },
    {
      name: "domain resource type",
      item: {
        ...KNOWLEDGE_ITEM,
        ref: { ...KNOWLEDGE_ITEM.ref, resourceType: "domain" as const },
      },
    },
    {
      name: "empty resource id",
      item: {
        ...KNOWLEDGE_ITEM,
        ref: { ...KNOWLEDGE_ITEM.ref, resourceId: "" },
      },
    },
  ];

  for (const testCase of cases) {
    const { provider } = knowledgeProvider({
      searchResult: {
        items: [testCase.item],
        diagnostics: EMPTY_DIAGNOSTICS,
      },
    });
    const port = createKnowledgeContextPort({ provider, scope: SCOPE });
    await assert.rejects(
      port.search({ query: "furnace" }),
      (error: unknown) =>
        error instanceof ExtensionError &&
        error.code === "provider_invalid_result",
      testCase.name,
    );
  }
});

test("domain provider failures map to Core error channels", async () => {
  const cases: readonly {
    code: DomainProviderErrorCode;
    expected: ExtensionErrorCode;
  }[] = [
    { code: "invalid_input", expected: "invalid_input" },
    { code: "not_found", expected: "resource_not_found" },
    { code: "permission_denied", expected: "resource_access_denied" },
    { code: "provider_unavailable", expected: "provider_unavailable" },
    { code: "provider_degraded", expected: "provider_unavailable" },
    { code: "timeout", expected: "provider_timeout" },
    { code: "cancelled", expected: "cancelled" },
    { code: "storage_error", expected: "provider_unavailable" },
    { code: "source_unavailable", expected: "provider_unavailable" },
    { code: "stale_reference", expected: "stale_resource_view" },
    { code: "unsupported_operation", expected: "unsupported_operation" },
  ];

  for (const testCase of cases) {
    const provider: MemoryProvider = {
      identity: MEMORY_IDENTITY,
      async store() {
        throw new Error("store must not be called");
      },
      async read() {
        throw new Error("read must not be called");
      },
      async retrieve() {
        throw new DomainProviderError(testCase.code, "provider failure", {
          retryable: true,
          details: { reason: "fixture" },
        });
      },
      async health() {
        return { status: "healthy" };
      },
    };
    const port = createMemoryContextPort({ provider, scope: SCOPE });
    await assert.rejects(
      port.search({ query: "furnace" }),
      (error: unknown) => {
        assert.equal(error instanceof ExtensionError, true);
        const mapped = error as ExtensionError;
        assert.equal(mapped.code, testCase.expected);
        assert.equal(mapped.details?.providerId, "memory:fixture");
        assert.equal(mapped.details?.domainErrorCode, testCase.code);
        assert.equal(mapped.details?.retryable, true);
        assert.equal(mapped.details?.reason, "fixture");
        assert.equal(mapped.cause instanceof DomainProviderError, true);
        return true;
      },
      testCase.code,
    );
  }

  const searchFailure = knowledgeProvider({
    searchError: new DomainProviderError("timeout", "search timed out"),
  });
  const searchPort = createKnowledgeContextPort({
    provider: searchFailure.provider,
    scope: SCOPE,
  });
  await assert.rejects(
    searchPort.search({ query: "furnace" }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_timeout",
    "knowledge search failure must map to the Core channel",
  );

  const { provider: knowledge } = knowledgeProvider({
    readError: new DomainProviderError("stale_reference", "stale"),
  });
  const port = createKnowledgeContextPort({ provider: knowledge, scope: SCOPE });
  await assert.rejects(
    port.read(
      encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "furnace",
        contentHash: "sha256:doc",
      }),
    ),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "stale_resource_view",
    "read stale reference must not become null",
  );

  const thrown = new Error("adapter bug");
  const buggy: MemoryProvider = {
    identity: MEMORY_IDENTITY,
    async store() {
      throw new Error("store must not be called");
    },
    async read() {
      throw new Error("read must not be called");
    },
    async retrieve() {
      throw thrown;
    },
    async health() {
      return { status: "healthy" };
    },
  };
  const buggyPort = createMemoryContextPort({
    provider: buggy,
    scope: SCOPE,
  });
  await assert.rejects(
    buggyPort.search({ query: "furnace" }),
    (error: unknown) => error === thrown,
    "non-domain failures must not be relabelled",
  );
});

test("knowledge structured extraction needs source evidence", async () => {
  const withSource = {
    ...KNOWLEDGE_ITEM,
    ref: { ...KNOWLEDGE_ITEM.ref, resourceId: "with-source" },
    provenance: {
      kind: "structured_extraction" as const,
      recordedAt: 1_000,
      sourceId: "wiki",
    },
  };
  const withoutSource = {
    ...KNOWLEDGE_ITEM,
    ref: { ...KNOWLEDGE_ITEM.ref, resourceId: "without-source" },
    provenance: {
      kind: "structured_extraction" as const,
      recordedAt: 1_000,
    },
  };
  const withSourceRef = {
    ...KNOWLEDGE_ITEM,
    ref: { ...KNOWLEDGE_ITEM.ref, resourceId: "with-source-ref" },
    provenance: {
      kind: "structured_extraction" as const,
      recordedAt: 1_000,
      sourceRef: {
        providerId: "knowledge:fixture",
        resourceType: "document",
        resourceId: "source",
        contentHash: "sha256:source",
      },
    },
  };
  const { provider } = knowledgeProvider({
    searchResult: {
      items: [withSource, withoutSource, withSourceRef],
      diagnostics: EMPTY_DIAGNOSTICS,
    },
  });
  const port = createKnowledgeContextPort({ provider, scope: SCOPE });

  const result = await port.search({ query: "furnace" });
  const projected = result.entries.map((raw) => {
    const entry = parseContextEntry(raw, "structured extraction");
    return {
      provenance: entry.provenance,
      hasReferences: entry.references !== undefined,
    };
  });

  assert.deepEqual(projected, [
    { provenance: "extracted", hasReferences: true },
    { provenance: "inferred", hasReferences: true },
    { provenance: "extracted", hasReferences: true },
  ]);
});

test("memory search rejects provider refs outside the bound provider", async () => {
  const cases = [
    {
      name: "foreign provider",
      ref: { ...MEMORY_SUMMARY.ref, providerId: "memory:other" },
    },
    {
      name: "empty resource id",
      ref: { ...MEMORY_SUMMARY.ref, resourceId: "" },
    },
  ];

  for (const testCase of cases) {
    const { provider } = memoryProvider({
      items: [{ ...MEMORY_SUMMARY, ref: testCase.ref }],
      diagnostics: EMPTY_DIAGNOSTICS,
    });
    const port = createMemoryContextPort({ provider, scope: SCOPE });
    await assert.rejects(
      port.search({ query: "furnace" }),
      (error: unknown) =>
        error instanceof ExtensionError &&
        error.code === "provider_invalid_result",
      testCase.name,
    );
  }
});

test("memory search rejects unanchored provider refs", async () => {
  const unanchored = {
    ...MEMORY_SUMMARY,
    ref: {
      providerId: "memory:fixture",
      resourceType: "episode",
      resourceId: "memory-1",
    },
  } as unknown as MemoryRecordSummary;
  const { provider } = memoryProvider({
    items: [unanchored],
    diagnostics: EMPTY_DIAGNOSTICS,
  });
  const port = createMemoryContextPort({ provider, scope: SCOPE });
  await assert.rejects(
    port.search({ query: "furnace" }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_invalid_result",
  );
});

test("memory search validates evidence references", async () => {
  const { provider } = memoryProvider({
    items: [
      {
        ...MEMORY_SUMMARY,
        evidenceRefs: [
          {
            id: "evidence-invalid",
            source: {
              providerId: "knowledge:fixture",
              resourceType: "document",
              resourceId: "",
            },
            relation: "supports",
          },
        ],
      },
    ],
    diagnostics: EMPTY_DIAGNOSTICS,
  });
  const port = createMemoryContextPort({ provider, scope: SCOPE });

  await assert.rejects(
    port.search({ query: "furnace" }),
    (error: unknown) =>
      error instanceof ExtensionError &&
      error.code === "provider_invalid_result",
    "malformed evidence source must be a provider result failure",
  );
});

test("memory projection maps provenance and freshness without promoting stale", async () => {
  const items = [
    memorySummary("structured-current", {
      provenance: { kind: "structured_extraction", recordedAt: 1 },
      freshness: { status: "current" },
      evidenceRefs: [
        {
          id: "evidence-minimal",
          source: {
            providerId: "memory:fixture",
            resourceType: "document",
            resourceId: "furnace",
          },
          relation: "supports",
        },
      ],
    }),
    memorySummary("structured-no-evidence", {
      provenance: { kind: "structured_extraction", recordedAt: 1 },
    }),
    memorySummary("inferred-unknown", {
      provenance: { kind: "model_inference", recordedAt: 1 },
    }),
    memorySummary("generated-stale", {
      provenance: { kind: "system_generated", recordedAt: 1 },
      freshness: { status: "stale", lastVerifiedAt: 1 },
    }),
    memorySummary("experience-historical", {
      provenance: { kind: "agent_experience", recordedAt: 1 },
      freshness: { status: "historical", recordedAt: 1 },
    }),
    memorySummary("report-unknown-status", {
      provenance: { kind: "adapter_report", recordedAt: 1 },
      freshness: { status: "unknown" },
    }),
  ];
  const { provider } = memoryProvider({
    items,
    diagnostics: EMPTY_DIAGNOSTICS,
  });
  const port = createMemoryContextPort({ provider, scope: SCOPE });

  const result = await port.search({ query: "furnace" });

  const projected = result.entries.map((raw) => {
    const entry = parseContextEntry(raw, "memory variant");
    return {
      provenance: entry.provenance,
      freshness: entry.freshness,
      rawFreshness: entry.metadata?.freshness,
      hasReferences: entry.references !== undefined,
      hasConfidence: Object.hasOwn(entry.metadata ?? {}, "confidence"),
      hasRelevance: Object.hasOwn(entry.metadata ?? {}, "relevance"),
    };
  });
  const expected = [
    {
      name: "structured extraction with evidence",
      provenance: "extracted",
      freshness: "current",
      rawFreshness: { status: "current" },
      hasReferences: true,
      hasConfidence: false,
      hasRelevance: false,
    },
    {
      name: "structured extraction without evidence",
      provenance: "inferred",
      freshness: "unknown",
      rawFreshness: undefined,
      hasReferences: false,
      hasConfidence: false,
      hasRelevance: false,
    },
    {
      name: "model inference with absent freshness",
      provenance: "inferred",
      freshness: "unknown",
      rawFreshness: undefined,
      hasReferences: false,
      hasConfidence: false,
      hasRelevance: false,
    },
    {
      name: "system generation with stale freshness",
      provenance: "inferred",
      freshness: "unknown",
      rawFreshness: { status: "stale", lastVerifiedAt: 1 },
      hasReferences: false,
      hasConfidence: false,
      hasRelevance: false,
    },
    {
      name: "agent experience with historical freshness",
      provenance: "source",
      freshness: "historical",
      rawFreshness: { status: "historical", recordedAt: 1 },
      hasReferences: false,
      hasConfidence: false,
      hasRelevance: false,
    },
    {
      name: "adapter report with unknown freshness",
      provenance: "source",
      freshness: "unknown",
      rawFreshness: { status: "unknown" },
      hasReferences: false,
      hasConfidence: false,
      hasRelevance: false,
    },
  ];
  assert.equal(projected.length, expected.length);
  for (const [index, testCase] of expected.entries()) {
    const { name, ...values } = testCase;
    assert.deepEqual(projected[index], values, name);
  }
});

test("knowledge projection handles optional metadata and minimal read results", async () => {
  const minimalItem = {
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "document" as const,
      resourceId: "furnace",
      revision: "r1",
      contentHash: "sha256:minimal",
    },
    title: "Furnace",
    snippet: "Eight cobblestone.",
    provenance: { kind: "external_source" as const, recordedAt: 1_000 },
  };
  const revisionlessItem = {
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "document" as const,
      resourceId: "furnace-revisionless",
      contentHash: "sha256:revisionless",
    },
    title: "Furnace history",
    snippet: "Older facts.",
    provenance: { kind: "external_source" as const, recordedAt: 900 },
  };
  const readResult: KnowledgeReadResult = {
    ref: minimalItem.ref,
    title: "Furnace",
    content: "Full text.",
    provenance: { kind: "external_source", recordedAt: 777 },
  };
  const { provider, searchCalls } = knowledgeProvider({
    searchResult: {
      items: [minimalItem, revisionlessItem],
      diagnostics: EMPTY_DIAGNOSTICS,
    },
    readResult,
  });
  const port = createKnowledgeContextPort({ provider, scope: SCOPE });
  const controller = new AbortController();

  const search = await port.search({
    query: "furnace",
    signal: controller.signal,
  });
  assert.deepEqual(searchCalls[0]?.input, { query: "furnace" });
  assert.deepEqual(searchCalls[0]?.context, {
    scope: SCOPE,
    signal: controller.signal,
  });
  const searchEntry = parseContextEntry(search.entries[0], "minimal search");
  assert.deepEqual(searchEntry.metadata, {
    resourceRef: minimalItem.ref,
    provenance: minimalItem.provenance,
  });
  assert.equal(searchEntry.freshness, "unknown");
  assert.equal(searchEntry.references?.length, 1);
  assert.equal(search.references.length, 2);
  const revisionless = parseContextEntry(
    search.entries[1],
    "revisionless search",
  );
  assert.equal(revisionless.sourceVersion, undefined);
  assert.deepEqual(
    search.references.map((reference) =>
      reference.version === undefined ? "none" : reference.version,
    ),
    ["r1", "none"],
  );

  const documentId = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace",
    contentHash: "sha256:minimal",
  });
  const readEntry = await port.read(documentId);
  assert.ok(readEntry !== undefined && readEntry !== null);
  assert.equal(readEntry.createdAt, 777);
  assert.equal(readEntry.sourceVersion, "r1");
  assert.deepEqual(readEntry.metadata, {
    resourceRef: minimalItem.ref,
    provenance: readResult.provenance,
  });
  const parsedRead = parseContextEntry(readEntry, "minimal read");
  assert.equal(parsedRead.content, "Full text.");

  const entryIdentity = encodeResourceIdentity({
    kind: "entry",
    providerId: "knowledge:fixture",
    key: "furnace",
  });
  await assert.rejects(
    port.read(entryIdentity),
    (error: unknown) =>
      error instanceof ExtensionError && error.code === "invalid_input",
  );
});

test("resource identity round-trips optional content anchors and legacy payloads", () => {
  const anchored = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace",
    version: "r7",
    contentHash: "sha256:doc",
    resourceType: "document",
  });
  assert.equal(
    anchored,
    "res_WyJkb2N1bWVudCIsImtub3dsZWRnZTpmaXh0dXJlIiwiZnVybmFjZSIsInI3IiwiIiwic2hhMjU2OmRvYyIsImRvY3VtZW50Il0",
  );
  assert.deepEqual(decodeResourceIdentity(anchored), {
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace",
    version: "r7",
    contentHash: "sha256:doc",
    resourceType: "document",
  });

  const legacy =
    "res_WyJkb2N1bWVudCIsImtub3dsZWRnZTpmaXh0dXJlIiwiZnVybmFjZSIsInI3IiwiIl0";
  assert.deepEqual(decodeResourceIdentity(legacy), {
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace",
    version: "r7",
  });
  assert.equal(
    encodeResourceIdentity({
      kind: "document",
      providerId: "knowledge:fixture",
      key: "furnace",
      version: "r7",
    }),
    legacy,
  );

  const contentOnly = encodeResourceIdentity({
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace",
    contentHash: "sha256:doc",
  });
  assert.equal(
    contentOnly,
    "res_WyJkb2N1bWVudCIsImtub3dsZWRnZTpmaXh0dXJlIiwiZnVybmFjZSIsIiIsIiIsInNoYTI1Njpkb2MiXQ",
  );
  assert.deepEqual(decodeResourceIdentity(contentOnly), {
    kind: "document",
    providerId: "knowledge:fixture",
    key: "furnace",
    contentHash: "sha256:doc",
  });

  expectExtensionError(
    () =>
      encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "furnace",
        contentHash: "",
      }),
    "invalid_input",
  );
  expectExtensionError(
    () =>
      encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "furnace",
        resourceType: "",
      }),
    "invalid_input",
  );
});

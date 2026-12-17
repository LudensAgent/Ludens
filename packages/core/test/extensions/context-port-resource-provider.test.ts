import assert from "node:assert/strict";
import test from "node:test";

import type {
  ContextPortResult,
  ContextPortSearchRequest,
  KnowledgePort,
  MemoryPort,
} from "@ludensagent/core/context/types.ts";
import {
  createKnowledgeResourceProvider,
  createMemoryResourceProvider,
} from "@ludensagent/core/extensions/context-port-resource-provider.ts";
import { createMemoryContextPort } from "@ludensagent/core/extensions/memory-context-adapter.ts";
import { createResourceTools } from "@ludensagent/core/extensions/resource-tools.ts";
import { createToolHandleStore } from "@ludensagent/core/extensions/tool-projection.ts";
import {
  knowledgeProjectionFromDomain,
  memoryEntryFromDomain,
  type AnchoredKnowledgeRef,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { isExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import type {
  ResourceCallContext,
  ResourceProvider,
} from "@ludensagent/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  encodeDocumentIdentity,
  encodeResourceIdentity,
} from "@ludensagent/core/extensions/validation.ts";
import {
  DomainProviderError,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type { MemoryExactRef } from "@ludensagent/cognitive-resources/memory";
import { TEST_ACCESS } from "./helpers.ts";
import { resourceView, TEST_LIMITS } from "./resource-helpers.ts";

const SCOPE: ResourceScope = { type: "agent", agentId: "agent:fixture" };

type ReadableKnowledgePort = KnowledgePort &
  Required<Pick<KnowledgePort, "read">>;

function serviceFor(
  providers: readonly ResourceProvider[]
): ReturnType<typeof createResourceService> {
  return createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView(providers),
    limits: TEST_LIMITS,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
}

function callContext(signal: AbortSignal): ResourceCallContext {
  return {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req_1",
    signal,
    limits: TEST_LIMITS,
  };
}

function memorySummary() {
  const ref: MemoryExactRef = {
    providerId: "memory:fixture",
    resourceType: "memory",
    resourceId: "mem-1",
    revision: "rev-1",
    contentHash: "sha256:mem",
  };
  return memoryEntryFromDomain({
    ref,
    scope: SCOPE,
    kind: "experience",
    claim: "fact",
    category: "episodic",
    summary: "A torch stopped hostile mobs at the shaft entrance.",
    provenance: {
      kind: "agent_experience",
      recordedAt: 1_000,
      actorId: "agent:fixture",
    },
    evidenceRefs: [],
    occurredAt: 900,
    recordedAt: 1_000,
  });
}

function knowledgeChunkRef(): AnchoredKnowledgeRef {
  return {
    providerId: "knowledge:fixture",
    resourceType: "chunk",
    resourceId: "chunk-1",
    revision: "rev-1",
    contentHash: "sha256:kb",
  };
}

function knowledgeSearchProjection() {
  return knowledgeProjectionFromDomain({
    ref: knowledgeChunkRef(),
    title: "Torches",
    content: "Torches stop hostile mobs.",
    provenance: { kind: "external_source", recordedAt: 1_000 },
    freshness: { status: "historical", recordedAt: 1_000 },
    metadata: {},
  });
}

test("memory search returns one provider-local entry and forwards the call", async () => {
  const summary = memorySummary();
  let received: ContextPortSearchRequest | undefined;
  const port: MemoryPort = {
    async search(request) {
      received = request;
      return { entries: [summary], references: [] };
    },
  };
  const provider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    version: "2.0.0",
    port,
  });
  const service = serviceFor([provider]);

  const result = await service.query(
    { source: "memory", query: "torch", limit: 3 },
    service.createCallContext()
  );

  assert.equal(received?.query, "torch");
  assert.equal(received?.limit, 3);
  assert.notEqual(received?.signal, undefined);
  assert.equal(result.entries.length, 1);
  const entry = result.entries[0];
  assert.equal(entry.source, "memory");
  assert.equal(entry.content, summary.content);
  assert.equal(
    entry.sourceId,
    undefined,
    "memory entries have no readable document to expose"
  );
  assert.equal(
    (entry.metadata?.resourceRef as { providerId?: string }).providerId,
    "memory:fixture"
  );
  const id = decodeResourceIdentity(entry.id);
  assert.equal(id?.kind, "entry");
  assert.equal(id?.providerId, "memory:fixture");
  assert.equal(id?.key, "mem-1");
  assert.equal(
    id?.key.startsWith("res_"),
    false,
    "provider-local entry id must not embed the P3 encoded identity"
  );
  assert.deepEqual(result.references, []);
  assert.equal(result.completeness, "complete");
  assert.equal(result.truncated, false);
  assert.equal(result.nextCursor, undefined);
});

test("memory resource tools project short ref + relative age on query and read full untruncated record on resource__read", async () => {
  const longContent = `Portal frame verified: ${"obsidian ".repeat(80)}end.`;
  const occurredAt = 1_000_000;
  const now = occurredAt + 31 * 3_600_000;
  const ref: MemoryExactRef = {
    providerId: "memory:fixture",
    resourceType: "memory",
    resourceId: "mem-long",
    revision: "1",
    contentHash: "sha256:memlong",
  };
  const port = createMemoryContextPort({
    scope: SCOPE,
    provider: {
      identity: {
        providerId: "memory:fixture",
        domain: "memory",
        contractVersion: "0.2.0",
        implementationVersion: "1.0.0",
      },
      async health() {
        return { status: "healthy" };
      },
      async store() {
        throw new Error("not used");
      },
      async retrieve() {
        return {
          items: [
            {
              ref,
              scope: SCOPE,
              kind: "semantic",
              claim: "fact",
              category: "route",
              summary: `${longContent.slice(0, 500)}…`,
              provenance: { kind: "agent_experience", recordedAt: occurredAt },
              evidenceRefs: [],
              occurredAt,
              recordedAt: occurredAt,
              freshness: { status: "recent", verifiedAt: occurredAt },
            },
          ],
          diagnostics: {
            completeness: "complete",
            failedProviderIds: [],
            notQueriedProviderIds: [],
            truncated: false,
            issues: [],
          },
        };
      },
      async read(input) {
        if (input.ref.resourceId !== "mem-long") {
          return null;
        }
        return {
          ref,
          record: {
            ref,
            scope: SCOPE,
            kind: "semantic",
            claim: "fact",
            category: "route",
            content: longContent,
            provenance: { kind: "agent_experience", recordedAt: occurredAt },
            evidenceRefs: [],
            occurredAt,
            recordedAt: occurredAt,
            relatedEntityIds: [],
            relatedGoalIds: [],
            freshness: { status: "recent", verifiedAt: occurredAt },
            derivedFrom: [],
          },
        };
      },
    },
  });
  const provider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    version: "1.0.0",
    port,
  });
  const service = serviceFor([provider]);
  const handles = createToolHandleStore();
  const tools = createResourceTools({
    service,
    handles,
    clock: () => now,
  });
  const queryTool = tools.find((t) => t.name === "resource__query")!;
  const readTool = tools.find((t) => t.name === "resource__read")!;
  const toolCtx = {
    sessionId: TEST_ACCESS.sessionId,
    turnId: "t1",
    runId: "r1",
    toolCallId: "c1",
    signal: new AbortController().signal,
  };

  const queryRes = await queryTool.handler(
    { source: "memory", query: "Portal frame" },
    toolCtx,
  );
  assert.equal(queryRes.status, "completed", queryRes.content);
  const queryBody = JSON.parse(queryRes.content) as {
    entries: Array<{ ref?: string; age?: string; freshness: string; content: string }>;
  };
  assert.equal(queryBody.entries.length, 1);
  assert.equal(queryBody.entries[0]?.ref, "doc_1");
  assert.equal(queryBody.entries[0]?.age, "31h ago");
  assert.equal(queryBody.entries[0]?.freshness, "recent");

  const readRes = await readTool.handler({ ref: "doc_1" }, toolCtx);
  assert.equal(readRes.status, "completed", readRes.content);
  const readBody = JSON.parse(readRes.content) as {
    ref: string;
    entry: { content: string; age?: string };
  };
  assert.equal(readBody.ref, "doc_1");
  assert.equal(readBody.entry.content, longContent);
  assert.equal(readBody.entry.age, "31h ago");

  // Exact-read error & boundary cases on createMemoryContextPort.read + createMemoryResourceProvider.read
  const missingRef = handles.projectDocumentRef({
    providerId: "memory:fixture",
    documentId: "memory:mem-missing",
    version: "1",
  });
  const missingRead = await readTool.handler({ ref: missingRef }, toolCtx);
  assert.equal(missingRead.status, "failed");
  assert.equal(missingRead.metadata?.errorCode, "resource_not_found");

  const directCall = callContext(new AbortController().signal);
  const readFailures: ReadonlyArray<{
    readonly label: string;
    readonly run: () => Promise<unknown>;
    readonly code: ExtensionError["code"];
  }> = [
    {
      label: "provider mismatch",
      code: "binding_mismatch",
      run: () =>
        provider.read!(
          {
            ref: { providerId: "memory:other", documentId: "memory:mem-long", version: "1" },
            mode: "exact",
          },
          directCall,
        ),
    },
    {
      label: "cursor unsupported",
      code: "unsupported_operation",
      run: () =>
        provider.read!(
          {
            ref: { providerId: "memory:fixture", documentId: "memory:mem-long", version: "1" },
            mode: "exact",
            cursor: "c1",
          },
          directCall,
        ),
    },
    {
      label: "section unsupported",
      code: "unsupported_operation",
      run: () =>
        provider.read!(
          {
            ref: {
              providerId: "memory:fixture",
              documentId: "memory:mem-long",
              version: "1",
              section: "s1",
            },
            mode: "exact",
          },
          directCall,
        ),
    },
    {
      label: "latest mode unsupported",
      code: "unsupported_operation",
      run: () =>
        provider.read!(
          {
            ref: { providerId: "memory:fixture", documentId: "memory:mem-long", version: "1" },
            mode: "latest",
          },
          directCall,
        ),
    },
    {
      label: "missing anchor",
      code: "invalid_input",
      run: () =>
        provider.read!(
          {
            ref: { providerId: "memory:fixture", documentId: "memory:mem-long" },
            mode: "exact",
          },
          directCall,
        ),
    },
    {
      label: "non-memory documentId",
      code: "invalid_input",
      run: () =>
        provider.read!(
          {
            ref: { providerId: "memory:fixture", documentId: "document:mem-long", version: "1" },
            mode: "exact",
          },
          directCall,
        ),
    },
    {
      label: "port.read rejects non-document identity",
      code: "invalid_input",
      run: () => port.read!("raw-id"),
    },
    {
      label: "port.read rejects unanchored document identity",
      code: "invalid_input",
      run: () => port.read!(encodeDocumentIdentity("memory:fixture", "mem-long")),
    },
  ];
  for (const row of readFailures) {
    await assert.rejects(
      row.run,
      (err: unknown) => isExtensionError(err) && err.code === row.code,
      row.label,
    );
  }

  // Domain error mapping & mismatched record id guard
  const throwingPort = createMemoryContextPort({
    scope: SCOPE,
    actorId: "actor-1",
    provider: {
      identity: {
        providerId: "memory:fixture",
        domain: "memory",
        contractVersion: "0.2.0",
        implementationVersion: "1.0.0",
      },
      async health() {
        return { status: "healthy" };
      },
      async store() {
        throw new Error("unused");
      },
      async retrieve() {
        throw new Error("unused");
      },
      async read() {
        throw new DomainProviderError("stale_reference", "stale", { retryable: false });
      },
    },
  });
  const throwingProvider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: throwingPort,
  });
  await assert.rejects(
    () =>
      throwingProvider.read!(
        {
          ref: { providerId: "memory:fixture", documentId: "memory:mem-long", contentHash: "sha256:x" },
          mode: "exact",
        },
        directCall,
      ),
    (err: unknown) => isExtensionError(err) && err.code === "stale_resource_view",
  );

  const mismatchedProvider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read() {
        return memorySummary();
      },
    },
  });
  await assert.rejects(
    () =>
      mismatchedProvider.read!(
        {
          ref: { providerId: "memory:fixture", documentId: "memory:other-id", version: "rev-1" },
          mode: "exact",
        },
        directCall,
      ),
    (err: unknown) => isExtensionError(err) && err.code === "provider_invalid_result",
  );
});

test("memory keeps evidence references out of document refs", async () => {
  const summary = memoryEntryFromDomain({
    ref: {
      providerId: "memory:fixture",
      resourceType: "memory",
      resourceId: "mem-1",
      revision: "rev-1",
      contentHash: "sha256:mem",
    },
    scope: SCOPE,
    kind: "experience",
    claim: "fact",
    category: "episodic",
    summary: "A torch stopped hostile mobs.",
    provenance: {
      kind: "agent_experience",
      recordedAt: 1_000,
      actorId: "agent:fixture",
    },
    evidenceRefs: [
      {
        id: "ev-1",
        relation: "supports",
        source: {
          providerId: "memory:fixture",
          resourceType: "memory",
          resourceId: "mem-9",
          revision: "rev-9",
          contentHash: "sha256:ev",
        },
      },
    ],
    occurredAt: 900,
    recordedAt: 1_000,
  });
  const provider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: {
      async search() {
        return { entries: [summary], references: [] };
      },
    },
  });
  const service = serviceFor([provider]);

  const result = await service.query(
    { source: "memory", query: "torch" },
    service.createCallContext()
  );

  const entry = result.entries[0];
  assert.equal(
    entry.references,
    undefined,
    "memory evidence refs are not document ids"
  );
  const evidence = entry.metadata?.evidenceReferenceIds;
  assert.ok(Array.isArray(evidence));
  const decoded = decodeResourceIdentity(evidence[0]);
  assert.equal(decoded?.kind, "reference");
  assert.equal(decoded?.providerId, "memory:fixture");
  assert.equal(decoded?.key, "mem-9");
  assert.equal(decoded?.version, "rev-9");
  assert.equal(decoded?.contentHash, "sha256:ev");
});

test("memory maps a current domain freshness to recent and forwards hints", async () => {
  const summary = memorySummary();
  const received: ContextPortSearchRequest[] = [];
  const provider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: {
      async search(request) {
        received.push(request);
        return {
          entries: [
            { ...summary, freshness: "current" },
          ],
          references: [],
        };
      },
    },
  });

  const result = await provider.search(
    { query: "torch", hints: ["episodic"] },
    callContext(new AbortController().signal)
  );

  assert.deepEqual(received[0]?.hints, ["episodic"]);
  assert.equal(result.entries[0]?.freshness, "recent");
});

test("search accepts an entry without a document source", async () => {
  const summary = memorySummary();
  const { sourceId: _sourceId, ...entryWithoutSource } = summary;
  const provider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: {
      async search() {
        return {
          entries: [entryWithoutSource],
          references: [],
        };
      },
    },
  });

  const result = await provider.search(
    { query: "torch" },
    callContext(new AbortController().signal)
  );

  assert.equal(result.entries[0]?.sourceId, undefined);
  assert.equal(result.entries[0]?.content, summary.content);
});

test("search treats an untyped document identity as a document", async () => {
  const projection = knowledgeSearchProjection();
  const untyped = encodeDocumentIdentity("knowledge:fixture", "doc-1");
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return {
          entries: [
            {
              ...projection.entry,
              id: untyped,
              sourceId: untyped,
              references: [untyped],
            },
          ],
          references: [{ ...projection.reference, id: untyped, documentId: untyped }],
        };
      },
      async read() {
        return null;
      },
    },
  });

  const result = await provider.search(
    { query: "manual" },
    callContext(new AbortController().signal)
  );

  assert.equal(result.entries[0]?.id, "document:doc-1");
  assert.equal(result.entries[0]?.sourceId, "document:doc-1");
  assert.deepEqual(result.entries[0]?.references, ["document:doc-1"]);
  assert.equal(result.references[0]?.documentId, "document:doc-1");
});

test("knowledge search unwraps P3 identities and exact read re-anchors them", async () => {
  const projection = knowledgeSearchProjection();
  const readEntry = knowledgeProjectionFromDomain({
    ref: knowledgeChunkRef(),
    title: "Torches",
    content: "Torches stop hostile mobs. This is the full chunk body.",
    provenance: { kind: "external_source", recordedAt: 1_000 },
    freshness: { status: "historical", recordedAt: 1_000 },
    metadata: {},
  }).entry;
  const readCalls: unknown[] = [];
  const port: ReadableKnowledgePort = {
    async search() {
      return {
        entries: [projection.entry],
        references: [projection.reference],
      };
    },
    async read(documentId) {
      readCalls.push(decodeResourceIdentity(documentId));
      return readEntry;
    },
  };
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    version: "3.0.0",
    port,
  });
  const service = serviceFor([provider]);

  const result = await service.query(
    { source: "knowledge", query: "torch", limit: 5 },
    service.createCallContext()
  );
  assert.equal(result.entries.length, 1);
  const entry = result.entries[0];
  const entryId = decodeResourceIdentity(entry.id);
  assert.equal(entryId?.kind, "entry");
  assert.equal(entryId?.key, "chunk:chunk-1");

  // The P7 receive boundary namespaces the local document id exactly once.
  const expectedDocument = encodeDocumentIdentity(
    "knowledge:fixture",
    "chunk:chunk-1"
  );
  assert.equal(entry.sourceId, expectedDocument);
  assert.deepEqual(entry.references, [expectedDocument]);
  assert.equal(result.references.length, 1);
  assert.equal(result.references[0].documentId, expectedDocument);
  const referenceId = decodeResourceIdentity(result.references[0].id);
  assert.equal(referenceId?.kind, "reference");
  assert.equal(referenceId?.key, "chunk:chunk-1");
  const decodedDocument = decodeResourceIdentity(expectedDocument);
  assert.equal(decodedDocument?.key, "chunk:chunk-1");
  assert.equal(
    decodedDocument?.key.startsWith("res_"),
    false,
    "a document id must not contain another encoded identity"
  );

  const served = await service.read(
    {
      ref: {
        providerId: "knowledge:fixture",
        documentId: "chunk:chunk-1",
        version: "rev-1",
        contentHash: "sha256:kb",
      },
      mode: "exact",
    },
    service.createCallContext()
  );
  assert.notEqual(served, null);
  assert.equal(readCalls.length, 1);
  assert.deepEqual(readCalls[0], {
    kind: "document",
    providerId: "knowledge:fixture",
    key: "chunk-1",
    version: "rev-1",
    contentHash: "sha256:kb",
    resourceType: "chunk",
  });
  assert.equal(served?.ref.providerId, "knowledge:fixture");
  assert.equal(served?.ref.documentId, "chunk:chunk-1");
  assert.equal(served?.ref.version, "rev-1");
  assert.equal(served?.ref.contentHash, "sha256:kb");
  assert.equal(served?.entry.content, readEntry.content);
  const servedId = decodeResourceIdentity(served!.entry.id);
  assert.equal(servedId?.kind, "entry");
  assert.equal(servedId?.key, "chunk:chunk-1");
});

test("query maps P3 diagnostics without inventing a cursor", async () => {
  const port: MemoryPort = {
    async search(): Promise<ContextPortResult> {
      return {
        entries: [],
        references: [],
        diagnostics: {
          completeness: "partial",
          failedProviderIds: ["memory:fixture", "memory:other"],
          notQueriedProviderIds: ["memory:skipped"],
          truncated: true,
          issues: [
            {
              providerId: "memory:fixture",
              code: "backend_degraded",
              retryable: true,
              message: "the index served a partial page",
            },
          ],
          nextCursor: "provider-page-2",
        },
      };
    },
  };
  const provider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port,
  });
  const service = serviceFor([provider]);

  const result = await service.query(
    { source: "memory", query: "torch" },
    service.createCallContext()
  );

  assert.equal(result.completeness, "partial");
  assert.equal(result.truncated, true);
  assert.deepEqual(
    result.issues.map((issue) => issue.code).sort(),
    [
      "backend_degraded",
      "cursor_not_supported",
      "provider_failed",
      "provider_not_queried",
      "provider_partial",
    ]
  );
  assert.equal(result.issues[0].providerId, "memory:fixture");
  const failedIssue = result.issues.find(
    (issue) => issue.code === "provider_failed"
  );
  assert.equal(failedIssue?.providerId, "memory:fixture");
  assert.match(failedIssue?.message ?? "", /memory:other/);
  assert.doesNotMatch(
    failedIssue?.message ?? "",
    /memory:fixture/,
    "a failed provider already named by an issue must not be duplicated"
  );
  assert.equal(failedIssue?.retryable, true);
  const skippedIssue = result.issues.find(
    (issue) => issue.code === "provider_not_queried"
  );
  assert.equal(skippedIssue?.providerId, "memory:fixture");
  assert.match(skippedIssue?.message ?? "", /memory:skipped/);
  const cursorIssue = result.issues.find(
    (issue) => issue.code === "cursor_not_supported"
  );
  assert.equal(cursorIssue?.retryable, false);
  assert.equal(result.nextCursor, undefined);
});

test("query reattributes sub-provider issues to the calling provider", async () => {
  const port: MemoryPort = {
    async search(): Promise<ContextPortResult> {
      return {
        entries: [],
        references: [],
        diagnostics: {
          completeness: "partial",
          failedProviderIds: ["memory:sub"],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [
            {
              providerId: "memory:sub",
              code: "backend_degraded",
              retryable: true,
              message: "the sub-provider served a partial page",
            },
          ],
        },
      };
    },
  };
  const provider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port,
  });
  const service = serviceFor([provider]);

  const result = await service.query(
    { source: "memory", query: "torch" },
    service.createCallContext()
  );

  assert.equal(result.completeness, "partial");
  const issue = result.issues.find(
    (item) => item.code === "backend_degraded"
  );
  assert.equal(issue?.providerId, "memory:fixture");
  assert.match(issue?.message ?? "", /memory:sub/);
  assert.equal(
    result.issues.filter((item) => item.code === "provider_failed").length,
    0,
    "a sub-provider already named by an issue must not be reported twice"
  );
});

test("knowledge exact read rejects a missing anchor", async () => {
  let readCalls = 0;
  const port: ReadableKnowledgePort = {
    async search() {
      return { entries: [], references: [] };
    },
    async read() {
      readCalls += 1;
      return null;
    },
  };
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port,
  });

  await assert.rejects(
    async () =>
      provider.read!(
        {
          ref: {
            providerId: "knowledge:fixture",
            documentId: "chunk:chunk-1",
          },
          mode: "exact",
        },
        callContext(new AbortController().signal)
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      const extensionError = error as ExtensionError;
      assert.equal(extensionError.code, "invalid_input");
      return true;
    }
  );
  assert.equal(readCalls, 0);
});

test("knowledge exact read distinguishes document, not-found, mismatch and failure", async () => {
  const documentEntry = knowledgeProjectionFromDomain({
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "document",
      resourceId: "doc-1",
      revision: "rev-2",
      contentHash: "sha256:doc",
    },
    title: "Manual",
    content: "Full document body.",
    provenance: { kind: "external_source", recordedAt: 1_000 },
    freshness: { status: "historical", recordedAt: 1_000 },
    metadata: {},
  }).entry;

  async function readWith(
    read: ReadableKnowledgePort["read"],
    ref: { documentId: string; version?: string; contentHash?: string }
  ) {
    const port: ReadableKnowledgePort = {
      async search() {
        return { entries: [], references: [] };
      },
      read,
    };
    const provider = createKnowledgeResourceProvider({
      providerId: "knowledge:fixture",
      port,
    });
    const service = serviceFor([provider]);
    return service.read(
      {
        ref: { providerId: "knowledge:fixture", ...ref },
        mode: "exact",
      },
      service.createCallContext()
    );
  }

  const encoded: unknown[] = [];
  const served = await readWith(
    async (documentId) => {
      encoded.push(decodeResourceIdentity(documentId));
      return documentEntry;
    },
    { documentId: "doc-1", contentHash: "sha256:doc" }
  );
  assert.deepEqual(encoded[0], {
    kind: "document",
    providerId: "knowledge:fixture",
    key: "doc-1",
    contentHash: "sha256:doc",
    resourceType: "document",
  });
  assert.notEqual(served, null);
  assert.equal(served?.ref.documentId, "doc-1");
  assert.equal(served?.ref.version, "rev-2");
  assert.equal(served?.entry.content, documentEntry.content);

  const notFound = await readWith(async () => null, {
    documentId: "doc-1",
    contentHash: "sha256:doc",
  });
  assert.equal(notFound, null);

  await assert.rejects(
    async () =>
      readWith(async () => documentEntry, {
        documentId: "chunk:chunk-1",
        version: "rev-1",
        contentHash: "sha256:kb",
      }),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal(
        (error as ExtensionError).code,
        "provider_invalid_result"
      );
      return true;
    }
  );

  await assert.rejects(
    async () =>
      readWith(
        async () => {
          throw new DomainProviderError("timeout", "read timed out");
        },
        { documentId: "doc-1", contentHash: "sha256:doc" }
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal((error as ExtensionError).code, "provider_timeout");
      return true;
    }
  );
});

test("direct provider calls stop before the port when already cancelled", async () => {
  let searches = 0;
  const memory = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: {
      async search() {
        searches += 1;
        return { entries: [], references: [] };
      },
    },
  });

  await assert.rejects(
    async () =>
      memory.search({ query: "torch" }, callContext(AbortSignal.abort())),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal((error as ExtensionError).code, "cancelled");
      return true;
    }
  );
  assert.equal(searches, 0);
});

test("providers reject late results after cancellation", async () => {
  const searchController = new AbortController();
  const memory = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: {
      async search() {
        searchController.abort();
        return { entries: [], references: [] };
      },
    },
  });
  await assert.rejects(
    async () =>
      memory.search(
        { query: "torch" },
        callContext(searchController.signal)
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal((error as ExtensionError).code, "cancelled");
      return true;
    }
  );

  let readController: AbortController | undefined;
  let reads = 0;
  const knowledge = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read() {
        reads += 1;
        readController?.abort();
        return null;
      },
    },
  });
  const ref = {
    providerId: "knowledge:fixture",
    documentId: "doc-1",
    contentHash: "sha256:doc",
  };
  readController = new AbortController();
  await assert.rejects(
    async () =>
      knowledge.read!(
        { ref, mode: "exact" },
        callContext(readController!.signal)
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal((error as ExtensionError).code, "cancelled");
      return true;
    }
  );
  assert.equal(reads, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    async () =>
      knowledge.read!(
        { ref, mode: "exact" },
        callContext(preAborted.signal)
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal((error as ExtensionError).code, "cancelled");
      return true;
    }
  );
  assert.equal(reads, 1, "an already-cancelled read must not reach the port");
});

test("knowledge read rejects latest mode and search rejects cursors", async () => {
  let reads = 0;
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read() {
        reads += 1;
        return null;
      },
    },
  });
  const live = callContext(new AbortController().signal);

  await assert.rejects(
    async () =>
      provider.read!(
        {
          ref: {
            providerId: "knowledge:fixture",
            documentId: "doc-1",
            contentHash: "sha256:doc",
          },
          mode: "latest",
        },
        live
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal(
        (error as ExtensionError).code,
        "unsupported_operation"
      );
      return true;
    }
  );
  assert.equal(reads, 0);

  await assert.rejects(
    async () =>
      provider.read!(
        {
          ref: {
            providerId: "knowledge:fixture",
            documentId: "doc-1",
            contentHash: "sha256:doc",
          },
          mode: "exact",
          cursor: "page-2",
        },
        live
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal(
        (error as ExtensionError).code,
        "unsupported_operation"
      );
      return true;
    }
  );
  assert.equal(reads, 0, "a cursor read must not reach the port");

  await assert.rejects(
    async () => provider.search({ query: "torch", cursor: "page-2" }, live),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal(
        (error as ExtensionError).code,
        "unsupported_operation"
      );
      return true;
    }
  );
});

test("query without an authorized provider reports provider_not_found", async () => {
  const service = serviceFor([]);

  await assert.rejects(
    async () =>
      service.query(
        { source: "memory", query: "torch" },
        service.createCallContext()
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error));
      assert.equal((error as ExtensionError).code, "provider_not_found");
      return true;
    }
  );
});

test("search accepts raw local entry and document ids", async () => {
  const projection = knowledgeSearchProjection();
  const {
    references: _references,
    ...entryWithoutReferences
  } = projection.entry;
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return {
          entries: [
            {
              ...entryWithoutReferences,
              id: "entry-1",
              sourceId: "doc-1",
            },
          ],
          references: [
            { ...projection.reference, id: "doc-1", documentId: "doc-1" },
          ],
        };
      },
      async read() {
        return null;
      },
    },
  });

  const result = await provider.search(
    { query: "torch" },
    callContext(new AbortController().signal)
  );

  assert.equal(result.entries[0]?.id, "entry-1");
  assert.equal(result.entries[0]?.sourceId, "doc-1");
  assert.equal(result.entries[0]?.references, undefined);
  assert.equal(result.references[0]?.documentId, "doc-1");
});

test("search rejects foreign or non-document identities from the port", async () => {
  const projection = knowledgeSearchProjection();
  const foreign = encodeDocumentIdentity("knowledge:other", "doc-1");
  const referenceIdentity = encodeResourceIdentity({
    kind: "reference",
    providerId: "knowledge:fixture",
    key: "doc-1",
  });
  const cases = [
    {
      name: "foreign entry id",
      entries: [{ ...projection.entry, id: foreign }],
      references: [],
    },
    {
      name: "reference entry id",
      entries: [{ ...projection.entry, id: referenceIdentity }],
      references: [],
    },
    {
      name: "foreign source id",
      entries: [{ ...projection.entry, sourceId: foreign }],
      references: [],
    },
    {
      name: "reference source id",
      entries: [{ ...projection.entry, sourceId: referenceIdentity }],
      references: [],
    },
    {
      name: "foreign document reference",
      entries: [],
      references: [{ ...projection.reference, documentId: foreign }],
    },
    {
      name: "non-document reference",
      entries: [],
      references: [
        { ...projection.reference, documentId: referenceIdentity },
      ],
    },
  ];

  for (const item of cases) {
    const provider = createKnowledgeResourceProvider({
      providerId: "knowledge:fixture",
      port: {
        async search() {
          return { entries: item.entries, references: item.references };
        },
        async read() {
          return null;
        },
      },
    });
    await assert.rejects(
      async () =>
        provider.search(
          { query: "torch" },
          callContext(new AbortController().signal)
        ),
      (error: unknown) => {
        assert.ok(isExtensionError(error));
        assert.equal(
          (error as ExtensionError).code,
          "provider_invalid_result",
          item.name
        );
        return true;
      },
      item.name
    );
  }
});

test("knowledge read rejects identities it cannot serve", async () => {
  let reads = 0;
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read() {
        reads += 1;
        return null;
      },
    },
  });
  const live = callContext(new AbortController().signal);

  const cases = [
    {
      name: "foreign ref provider",
      refProviderId: "knowledge:other",
      documentId: "doc-1",
      section: undefined,
      code: "binding_mismatch",
    },
    {
      name: "foreign document identity",
      refProviderId: "knowledge:fixture",
      documentId: encodeDocumentIdentity("knowledge:other", "doc-1"),
      section: undefined,
      code: "binding_mismatch",
    },
    {
      name: "entry identity",
      refProviderId: "knowledge:fixture",
      documentId: encodeResourceIdentity({
        kind: "entry",
        providerId: "knowledge:fixture",
        key: "doc-1",
      }),
      section: undefined,
      code: "invalid_input",
    },
    {
      name: "unsupported resource type",
      refProviderId: "knowledge:fixture",
      documentId: encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "domain-1",
        resourceType: "domain",
      }),
      section: undefined,
      code: "invalid_input",
    },
    {
      name: "section",
      refProviderId: "knowledge:fixture",
      documentId: "doc-1",
      section: "body",
      code: "unsupported_operation",
    },
  ];

  for (const item of cases) {
    await assert.rejects(
      async () =>
        provider.read!(
          {
            ref: {
              providerId: item.refProviderId,
              documentId: item.documentId,
              contentHash: "sha256:doc",
              ...(item.section === undefined ? {} : { section: item.section }),
            },
            mode: "exact",
          },
          live
        ),
      (error: unknown) => {
        assert.ok(isExtensionError(error));
        assert.equal((error as ExtensionError).code, item.code, item.name);
        return true;
      },
      item.name
    );
  }
  assert.equal(reads, 0);
});

test("knowledge read accepts the canonical document identity from a reference", async () => {
  const documentEntry = knowledgeProjectionFromDomain({
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "document",
      resourceId: "doc-1",
      revision: "rev-2",
      contentHash: "sha256:doc",
    },
    title: "Manual",
    content: "Full document body.",
    provenance: { kind: "external_source", recordedAt: 1_000 },
    freshness: { status: "historical", recordedAt: 1_000 },
    metadata: {},
  }).entry;
  const received: unknown[] = [];
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read(documentId) {
        received.push(decodeResourceIdentity(documentId));
        return documentEntry;
      },
    },
  });
  const service = serviceFor([provider]);
  const canonical = encodeDocumentIdentity("knowledge:fixture", "doc-1");

  const served = await service.read(
    {
      ref: {
        providerId: "knowledge:fixture",
        documentId: canonical,
        contentHash: "sha256:doc",
      },
      mode: "exact",
    },
    service.createCallContext()
  );

  assert.deepEqual(received, [
    {
      kind: "document",
      providerId: "knowledge:fixture",
      key: "doc-1",
      contentHash: "sha256:doc",
      resourceType: "document",
    },
  ]);
  assert.notEqual(served, null);
  assert.equal(served?.ref.documentId, canonical);
});

test("exact read echoes the requested revision when the port omits it", async () => {
  const entry = knowledgeProjectionFromDomain({
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "chunk",
      resourceId: "chunk-1",
      contentHash: "sha256:kb",
    },
    title: "Torches",
    content: "Torches stop hostile mobs.",
    provenance: { kind: "external_source", recordedAt: 1_000 },
    freshness: { status: "historical", recordedAt: 1_000 },
    metadata: {},
  }).entry;
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read() {
        return entry;
      },
    },
  });
  const service = serviceFor([provider]);

  const served = await service.read(
    {
      ref: {
        providerId: "knowledge:fixture",
        documentId: "chunk:chunk-1",
        version: "rev-1",
        contentHash: "sha256:kb",
      },
      mode: "exact",
    },
    service.createCallContext()
  );

  assert.notEqual(served, null);
  assert.equal(served?.ref.version, "rev-1");
  assert.equal(served?.ref.contentHash, "sha256:kb");
  assert.equal(served?.entry.sourceVersion, undefined);
});

test("exact read serves version-only and contentHash-only anchors", async () => {
  const versioned = knowledgeProjectionFromDomain({
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "document",
      resourceId: "doc-1",
      revision: "rev-1",
      contentHash: "sha256:doc",
    },
    title: "Manual",
    content: "Full document body.",
    provenance: { kind: "external_source", recordedAt: 1_000 },
    freshness: { status: "historical", recordedAt: 1_000 },
    metadata: {},
  }).entry;
  const unversioned = knowledgeProjectionFromDomain({
    ref: {
      providerId: "knowledge:fixture",
      resourceType: "document",
      resourceId: "doc-1",
      contentHash: "sha256:doc",
    },
    title: "Manual",
    content: "Full document body.",
    provenance: { kind: "external_source", recordedAt: 1_000 },
    freshness: { status: "historical", recordedAt: 1_000 },
    metadata: {},
  }).entry;

  async function read(
    entry: typeof versioned,
    ref: { version?: string; contentHash?: string }
  ) {
    const encoded: unknown[] = [];
    const provider = createKnowledgeResourceProvider({
      providerId: "knowledge:fixture",
      port: {
        async search() {
          return { entries: [], references: [] };
        },
        async read(documentId) {
          encoded.push(decodeResourceIdentity(documentId));
          return entry;
        },
      },
    });
    const service = serviceFor([provider]);
    const served = await service.read(
      {
        ref: { providerId: "knowledge:fixture", documentId: "doc-1", ...ref },
        mode: "exact",
      },
      service.createCallContext()
    );
    return { served, encoded };
  }

  const versionOnly = await read(versioned, { version: "rev-1" });
  assert.equal(versionOnly.served?.ref.version, "rev-1");
  assert.equal(versionOnly.served?.ref.contentHash, "sha256:doc");
  assert.equal(versionOnly.encoded.length, 1);
  const versionOnlyIdentity = versionOnly.encoded[0] as {
    version?: string;
    contentHash?: string;
  };
  assert.equal(versionOnlyIdentity.version, "rev-1");
  assert.equal(versionOnlyIdentity.contentHash, undefined);

  const hashOnly = await read(unversioned, { contentHash: "sha256:doc" });
  assert.equal(hashOnly.served?.ref.version, undefined);
  assert.equal(hashOnly.served?.ref.contentHash, "sha256:doc");
  assert.equal(hashOnly.encoded.length, 1);
});

test("knowledge read trusts the decoded type and typed local document ids", async () => {
  const received: Array<ReturnType<typeof decodeResourceIdentity>> = [];
  const provider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read(documentId) {
        received.push(decodeResourceIdentity(documentId));
        return null;
      },
    },
  });
  const live = callContext(new AbortController().signal);

  const cases = [
    {
      name: "typed local id",
      documentId: "document:chunk:intro",
      key: "chunk:intro",
      resourceType: "document",
    },
    {
      name: "decoded document type",
      documentId: encodeResourceIdentity({
        kind: "document",
        providerId: "knowledge:fixture",
        key: "chunk:intro",
        resourceType: "document",
      }),
      key: "chunk:intro",
      resourceType: "document",
    },
    {
      name: "bare legacy key",
      documentId: "sha256:abc",
      key: "sha256:abc",
      resourceType: "document",
    },
    {
      name: "trailing type separator",
      documentId: "chunk:",
      key: "chunk:",
      resourceType: "document",
    },
  ];

  for (const item of cases) {
    const result = await provider.read!(
      {
        ref: {
          providerId: "knowledge:fixture",
          documentId: item.documentId,
          contentHash: "sha256:doc",
        },
        mode: "exact",
      },
      live
    );
    assert.equal(result, null, item.name);
    assert.equal(received.at(-1)?.key, item.key, item.name);
    assert.equal(received.at(-1)?.resourceType, item.resourceType, item.name);
  }
});

test("search maps domain failures through the resource error channel", async () => {
  const failure = async () => {
    throw new DomainProviderError("timeout", "retrieval timed out");
  };
  const memoryPort: MemoryPort = { search: failure };
  const knowledgePort: ReadableKnowledgePort = {
    search: failure,
    async read() {
      return null;
    },
  };
  const providers = [
    createMemoryResourceProvider({
      providerId: "memory:fixture",
      port: memoryPort,
    }),
    createKnowledgeResourceProvider({
      providerId: "knowledge:fixture",
      port: knowledgePort,
    }),
  ];

  for (const provider of providers) {
    const service = serviceFor([provider]);
    await assert.rejects(
      async () =>
        service.query(
          {
            source: provider.kind as "memory" | "knowledge",
            query: "torch",
          },
          service.createCallContext()
        ),
      (error: unknown) => {
        assert.ok(isExtensionError(error));
        const extensionError = error as ExtensionError;
        assert.equal(extensionError.code, "provider_unavailable");
        const issues = extensionError.details?.issues as
          | Array<{ code: string }>
          | undefined;
        assert.equal(issues?.[0]?.code, "provider_timeout");
        return true;
      },
      provider.kind
    );
  }
});

test("memory and knowledge exact reads explain how to omit ref.section when a section is passed", async () => {
  const memoryProvider = createMemoryResourceProvider({
    providerId: "memory:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read() {
        return null;
      },
    },
  });
  const knowledgeProvider = createKnowledgeResourceProvider({
    providerId: "knowledge:fixture",
    port: {
      async search() {
        return { entries: [], references: [] };
      },
      async read() {
        return null;
      },
    },
  });

  for (const [label, provider, expectedHint] of [
    [
      "memory",
      memoryProvider,
      /memory read does not support document sections; omit ref\.section/,
    ],
    [
      "knowledge",
      knowledgeProvider,
      /knowledge read does not support document sections; omit ref\.section/,
    ],
  ] as const) {
    await assert.rejects(
      async () =>
        provider.read!(
          {
            ref: {
              providerId: provider.id,
              documentId: "doc:1",
              version: "1",
              section: "summary",
            },
            mode: "exact",
          },
          callContext(new AbortController().signal)
        ),
      (error: unknown) => {
        assert.ok(isExtensionError(error), label);
        assert.equal(error.code, "unsupported_operation", label);
        assert.match(error.message, expectedHint, label);
        return true;
      }
    );
  }
});

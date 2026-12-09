import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DomainProviderError,
} from "@ludensagent/cognitive-resources/contracts";

const EMPTY_DIAGNOSTICS = {
  completeness: "complete" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [],
};

import type {
  KnowledgeAnchoredRef,
  KnowledgeProvider,
  KnowledgeReadResult,
  KnowledgeSearchItem,
} from "@ludensagent/cognitive-resources/knowledge";

interface StoredDocument {
  readonly ref: KnowledgeAnchoredRef;
  readonly title: string;
  readonly content: string;
  readonly provenance: {
    kind: "external_source";
    recordedAt: number;
    sourceId: string;
  };
}

const documents: readonly StoredDocument[] = [
  {
    ref: {
      providerId: "knowledge:wiki",
      resourceType: "document",
      resourceId: "furnace",
      revision: "v1",
      contentHash: "hash-v1",
    },
    title: "Furnace",
    content: "A furnace needs eight cobblestone.",
    provenance: {
      kind: "external_source",
      recordedAt: 1_000,
      sourceId: "wiki",
    },
  },
  {
    ref: {
      providerId: "knowledge:wiki",
      resourceType: "document",
      resourceId: "furnace",
      revision: "v2",
      contentHash: "hash-v2",
    },
    title: "Furnace",
    content: "A furnace needs eight cobblestone and fuel.",
    provenance: {
      kind: "external_source",
      recordedAt: 2_000,
      sourceId: "wiki",
    },
  },
];

function searchItem(document: StoredDocument): KnowledgeSearchItem {
  return {
    ref: document.ref,
    title: document.title,
    headingPath: ["Crafting", "Furnace"],
    snippet: document.content.slice(0, 120),
    provenance: document.provenance,
    sourceAuthority: "community",
    verification: "unverified",
    applicability: {
      gameVersion: "fixture-r1",
      modVersion: "none",
      loader: "fabric",
    },
  };
}

function createFakeKnowledgeProvider(options: {
  readonly partial?: boolean;
} = {}): KnowledgeProvider {
  return {
    identity: {
      providerId: "knowledge:wiki",
      domain: "knowledge",
      implementationVersion: "1",
      contractVersion: "0.1.0",
    },
    async discover(_input, context) {
      if (context.signal?.aborted === true) {
        throw new DomainProviderError("cancelled", "discover cancelled");
      }
      return {
        items: documents.map((document) => ({
          ref: document.ref,
          title: document.title,
          provenance: document.provenance,
        })),
        diagnostics: EMPTY_DIAGNOSTICS,
      };
    },
    async search(_input, context) {
      if (context.signal?.aborted === true) {
        throw new DomainProviderError("cancelled", "search cancelled");
      }
      return {
        items: documents.map(searchItem),
        diagnostics: options.partial === true
          ? {
              completeness: "partial",
              failedProviderIds: ["knowledge:remote"],
              notQueriedProviderIds: ["knowledge:cache"],
              truncated: true,
              issues: [
                {
                  providerId: "knowledge:remote",
                  code: "provider_timeout",
                  retryable: true,
                  message: "remote source timed out",
                },
              ],
            }
          : EMPTY_DIAGNOSTICS,
      };
    },
    async read(input, context) {
      if (context.signal?.aborted === true) {
        throw new DomainProviderError("cancelled", "read cancelled");
      }
      if (
        input.ref.contentHash === undefined &&
        input.ref.revision === undefined
      ) {
        throw new DomainProviderError(
          "stale_reference",
          "exact read requires revision or contentHash",
        );
      }
      const candidates = documents.filter(
        (entry) => entry.ref.resourceId === input.ref.resourceId,
      );
      if (candidates.length === 0) {
        return null;
      }
      const document = candidates.find(
        (entry) =>
          (input.ref.contentHash === undefined ||
            entry.ref.contentHash === input.ref.contentHash) &&
          (input.ref.revision === undefined ||
            entry.ref.revision === input.ref.revision),
      );
      if (document === undefined) {
        throw new DomainProviderError(
          "stale_reference",
          "document revision is not available",
        );
      }
      return {
        ref: document.ref,
        title: document.title,
        headingPath: ["Crafting", "Furnace"],
        content: document.content,
        provenance: document.provenance,
        sourceAuthority: "community",
        verification: "unverified",
        applicability: { gameVersion: "fixture-r1", loader: "fabric" },
      } satisfies KnowledgeReadResult;
    },
    async health() {
      return { status: "healthy" as const };
    },
  };
}

test("KnowledgeProvider discovers and searches with provenance and applicability", async () => {
  const provider = createFakeKnowledgeProvider();
  const context = { scope: { type: "global" as const } };
  const discovered = await provider.discover({ query: "furnace" }, context);
  assert.equal(discovered.items.length, 2);
  assert.deepEqual(
    discovered.items[0]?.provenance,
    documents[0]?.provenance,
  );

  const searched = await provider.search({ query: "furnace" }, context);
  assert.equal(searched.items.length, 2);
  assert.equal(searched.items[0]?.ref.contentHash, "hash-v1");
  assert.equal(searched.items[0]?.ref.revision, "v1");
  assert.equal(searched.items[0]?.sourceAuthority, "community");
  assert.equal((searched.items[0]?.snippet.length ?? 0) <= 120, true);
  assert.equal(searched.items[0]?.verification, "unverified");
  assert.deepEqual(searched.items[0]?.applicability, {
    gameVersion: "fixture-r1",
    modVersion: "none",
    loader: "fabric",
  });
  assert.deepEqual(searched.diagnostics, EMPTY_DIAGNOSTICS);
});

test("Knowledge exact read is anchored to revision and content hash", async () => {
  const provider = createFakeKnowledgeProvider();
  const context = { scope: { type: "global" as const } };
  const searched = await provider.search({ query: "furnace" }, context);
  const item = searched.items[0]!;

  const read = await provider.read({ ref: item.ref }, context);
  assert.equal(read?.content, "A furnace needs eight cobblestone.");
  assert.equal(read?.ref.contentHash, "hash-v1");
  assert.equal(read?.sourceAuthority, "community");
  await assert.rejects(
    provider.read(
      {
        ref: {
          ...item.ref,
          contentHash: "wrong-hash",
        },
      },
      context,
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "stale_reference",
  );
  await assert.rejects(
    provider.read(
      {
        ref: {
          providerId: item.ref.providerId,
          resourceType: item.ref.resourceType,
          resourceId: item.ref.resourceId,
        } as never,
      },
      context,
    ),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "stale_reference",
  );
});

test("Knowledge partial results preserve failed and not-queried diagnostics", async () => {
  const provider = createFakeKnowledgeProvider({ partial: true });
  const result = await provider.search(
    { query: "furnace" },
    { scope: { type: "global" } },
  );
  assert.equal(result.diagnostics.completeness, "partial");
  assert.deepEqual(result.diagnostics.failedProviderIds, [
    "knowledge:remote",
  ]);
  assert.deepEqual(result.diagnostics.notQueriedProviderIds, [
    "knowledge:cache",
  ]);
  assert.equal(result.diagnostics.truncated, true);
  assert.equal(result.diagnostics.issues[0]?.retryable, true);
});

test("a minimal read-only provider satisfies the core contract", async () => {
  const provider = createFakeKnowledgeProvider();
  assert.deepEqual(await provider.health(), { status: "healthy" });
  const result = await provider.search(
    { query: "furnace" },
    { scope: { type: "global" } },
  );
  assert.equal(result.items.length, 2);
});

test("Knowledge search honours cancellation and missing reads return null", async () => {
  const provider = createFakeKnowledgeProvider();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    provider.search(
      { query: "furnace" },
      { scope: { type: "global" }, signal: controller.signal },
    ),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "cancelled",
  );
  assert.equal(
    await provider.read(
      {
        ref: {
          providerId: "knowledge:wiki",
          resourceType: "document",
          resourceId: "missing",
          contentHash: "hash-missing",
          revision: "v1",
        },
      },
      { scope: { type: "global" } },
    ),
    null,
  );
});

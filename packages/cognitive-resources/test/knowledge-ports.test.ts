import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { DomainProviderError } from "@ludens/cognitive-resources/contracts";

import type { KnowledgeExactRef } from "@ludens/cognitive-resources/knowledge";
import {
  createMarkdownContentParser,
} from "@ludens/cognitive-resources/knowledge";
import {
  createLocalKnowledgeSourceReader,
} from "@ludens/cognitive-resources/knowledge-local-source";
import {
  createSqliteKnowledgeProvider,
} from "@ludens/cognitive-resources/knowledge-sqlite";
import {
  createSqliteKnowledgeBackend,
} from "@ludens/cognitive-resources/knowledge/sqlite/backend";

const SCOPE = { type: "agent", agentId: "agent:ports" } as const;
const CONTEXT = { scope: SCOPE };

const DOMAIN = {
  domainId: "ports-domain",
  title: "Ports Domain",
  authority: "official",
} as const;

const SOURCE = {
  canonicalId: "repo:ports.md",
  sourceProviderId: "repo",
  sourceRevision: "git:ports",
  fetchedAt: 10,
  authority: "official",
} as const;

const CONTENT = `# Ports

Torch text.

## Table

| Item | Recipe |
|---|---|
| torch | stick + coal |
`;

test("Markdown ContentParser is source-agnostic and versioned", async () => {
  const parser = createMarkdownContentParser();
  assert.equal(parser.supports("text/markdown"), true);
  assert.equal(parser.supports("text/plain"), true);
  assert.equal(parser.supports("text/html"), false);

  const parsed = await parser.parse({
    content: CONTENT,
    mediaType: "text/markdown",
    title: "Explicit",
  });
  assert.equal(parsed.title, "Explicit");
  assert.deepEqual(
    parsed.sections.map((section) => section.headingPath),
    [["Ports"], ["Ports", "Table"]],
  );
  await assert.rejects(
    parser.parse({ content: CONTENT, mediaType: "text/html" }),
  );
});

test("Local SourceReader preserves identity, content and hash", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const location = join(directory, "source.md");
  await writeFile(location, CONTENT.replace(/\n/g, "\r\n"), "utf8");
  try {
    const reader = createLocalKnowledgeSourceReader();
    const read = await reader.read({
      source: SOURCE,
      location,
      mediaType: "text/markdown",
    });
    assert.deepEqual(read.source, SOURCE);
    assert.equal(read.mediaType, "text/markdown");
    assert.equal(read.content.includes("Torch text."), true);
    const parsed = await createMarkdownContentParser().parse({
      content: read.content,
      mediaType: "text/markdown",
    });
    assert.equal(read.contentHash, parsed.contentHash);
    await assert.rejects(
      reader.read({
        source: SOURCE,
        location: join(directory, "missing.md"),
        mediaType: "text/markdown",
      }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite backend satisfies document, snapshot and index ports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  try {
    const provider = await createSqliteKnowledgeProvider({ filePath });
    await provider.ingest(
      {
        domain: DOMAIN,
        source: SOURCE,
        content: CONTENT,
      },
      CONTEXT,
    );
    await provider.close?.();

    const backend = await createSqliteKnowledgeBackend({ filePath });
    try {
      const domain = await backend.documentStore.getDomain(DOMAIN.domainId);
      assert.equal(domain?.domainId, DOMAIN.domainId);
      assert.equal(domain?.title, DOMAIN.title);
      assert.equal(domain?.authority, DOMAIN.authority);
      assert.equal(
        await backend.documentStore.getDomain("missing-domain"),
        null,
      );

      const identity = await backend.documentStore.findCanonicalSource(
        SOURCE.canonicalId,
      );
      assert.notEqual(identity, null);
      const revision = await backend.documentStore.getCurrentRevision(
        identity?.documentKey as string,
      );
      assert.notEqual(revision, null);
      assert.equal(revision?.sections.length, 2);
      assert.equal(revision?.chunks.length, 2);

      const documentRef = revision?.document.ref as KnowledgeExactRef;
      const document = await backend.documentStore.getResource(documentRef);
      assert.equal(document.status, "found");
      assert.deepEqual(
        await backend.documentStore.getResource({
          ...documentRef,
          revision: "missing",
        }),
        { status: "stale" },
      );
      assert.deepEqual(
        await backend.documentStore.getResource({
          providerId: "knowledge:sqlite",
          resourceType: "document",
          resourceId: "missing",
          revision: "1",
        }),
        { status: "not_found" },
      );

      const chunkRef = revision?.chunks[0]?.ref as KnowledgeExactRef;
      const sectionRef = revision?.sections[0]?.ref as KnowledgeExactRef;
      assert.equal(
        (await backend.documentStore.getResource(chunkRef)).status,
        "found",
      );
      assert.equal(
        (await backend.documentStore.getResource(sectionRef)).status,
        "found",
      );

      await assert.rejects(
        async () =>
          backend.documentStore.getResource({
            providerId: "knowledge:sqlite",
            resourceType: "document",
            resourceId: documentRef.resourceId,
          } as KnowledgeExactRef),
        (error: unknown) =>
          error instanceof DomainProviderError &&
          error.code === "invalid_input",
      );

      const documents = await backend.documentStore.listDocuments({
        kinds: ["document"],
        limit: 10,
        offset: 0,
      });
      assert.equal(documents.entries.length, 1);
      assert.equal(documents.entries[0]?.kind, "document");
      assert.equal(
        (await backend.documentStore.listDocuments({
          kinds: ["domain"],
          limit: 10,
          offset: 0,
        })).entries[0]?.kind,
        "domain",
      );
      assert.equal(
        (await backend.documentStore.listCurrentRevisions()).length,
        1,
      );

      const snapshot = await backend.snapshotStore.get(
        SOURCE.canonicalId,
        revision?.document.contentHash as string,
      );
      assert.equal(snapshot?.content.includes("Torch text."), true);
      assert.equal(
        await backend.snapshotStore.get(SOURCE.canonicalId, "sha256:missing"),
        null,
      );

      const search = await backend.searchIndex.search({
        query: "torch",
        limit: 10,
      });
      assert.equal(search.items.length, 2);
      const removed = await backend.searchIndex.remove([chunkRef]);
      assert.equal(removed.removedChunkCount, 0);
      assert.equal(
        (await backend.searchIndex.search({ query: "torch", limit: 10 }))
          .items.length,
        2,
      );
      const database = new DatabaseSync(filePath);
      database.exec("DELETE FROM knowledge_chunk_fts");
      database.close();
      assert.equal(
        (await backend.searchIndex.search({ query: "torch", limit: 10 }))
          .items.length,
        0,
      );
      const reindexed = await backend.searchIndex.index(
        {
          providerId: "knowledge:sqlite",
          document: revision!.document,
          chunks: revision!.chunks,
        },
        { id: "direct-index-test" },
      );
      assert.equal(reindexed.indexedChunkCount, 2);
      assert.equal(
        (await backend.searchIndex.search({ query: "torch", limit: 10 }))
          .items.length,
        2,
      );

      const wiped = new DatabaseSync(filePath);
      wiped.exec("DELETE FROM knowledge_chunk_fts");
      wiped.close();
      assert.equal(
        (await backend.searchIndex.search({ query: "torch", limit: 10 }))
          .items.length,
        0,
      );
      const rebuilt = await backend.searchIndex.rebuild(
        await backend.documentStore.listCurrentRevisions(),
        { id: "direct-rebuild-test" },
      );
      assert.equal(rebuilt.indexedChunkCount > 0, true);
      assert.equal(
        (await backend.searchIndex.search({ query: "torch", limit: 10 }))
          .items.length,
        2,
      );
    } finally {
      await backend.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("removing a shared chunk does not remove another document's search entry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  try {
    const provider = await createSqliteKnowledgeProvider({ filePath });
    try {
      const shared = "# Shared\n\nSame searchable text.";
      await provider.ingest(
        {
          domain: DOMAIN,
          source: { ...SOURCE, canonicalId: "repo:alpha.md" },
          content: shared,
        },
        CONTEXT,
      );
      await provider.ingest(
        {
          domain: DOMAIN,
          source: { ...SOURCE, canonicalId: "repo:beta.md" },
          content: shared,
        },
        CONTEXT,
      );
      const before = await provider.search(
        { query: "searchable" },
        CONTEXT,
      );
      assert.equal(before.items.length, 2);
      const removed = await provider.removeSearchIndexRefs(
        [before.items[0]?.ref as KnowledgeExactRef],
        CONTEXT,
      );
      assert.equal(removed.removedChunks, 0);
      assert.equal(
        (await provider.search({ query: "searchable" }, CONTEXT)).items
          .length,
        2,
      );
    } finally {
      await provider.close?.();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("backend and index ports reject malformed inputs and empty kinds", async () => {
  await assert.rejects(
    createSqliteKnowledgeBackend(null as never),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  await assert.rejects(
    createSqliteKnowledgeBackend({ filePath: "" }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  await assert.rejects(
    createSqliteKnowledgeBackend({
      filePath: ":memory:",
      providerId: "",
    }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );

  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  try {
    const provider = await createSqliteKnowledgeProvider({ filePath });
    await provider.ingest(
      { domain: DOMAIN, source: SOURCE, content: CONTENT },
      CONTEXT,
    );
    await provider.close?.();
    const backend = await createSqliteKnowledgeBackend({ filePath });
    try {
      assert.deepEqual(
        await backend.documentStore.listDocuments({
          kinds: [],
          limit: 10,
          offset: 0,
        }),
        { entries: [], truncated: false },
      );
      const invalidCursor = Buffer.from("{}", "utf8").toString("base64url");
      await assert.rejects(
        async () =>
          backend.searchIndex.search({
            query: "",
            limit: 10,
            cursor: invalidCursor,
          }),
        (error: unknown) =>
          error instanceof DomainProviderError &&
          error.code === "invalid_input",
      );
      const revisions =
        await backend.documentStore.listCurrentRevisions();
      const documentRef = revisions[0]?.document.ref as KnowledgeExactRef;
      const chunkRef = revisions[0]?.chunks[0]?.ref as KnowledgeExactRef;
      assert.equal(
        (await backend.searchIndex.remove([])).removedChunkCount,
        0,
      );
      assert.equal(
        (await backend.searchIndex.remove([documentRef])).removedChunkCount,
        0,
      );
      assert.equal(
        (
          await backend.searchIndex.remove([
            { ...chunkRef, resourceId: "missing-chunk" },
          ])
        ).removedChunkCount,
        0,
      );
    } finally {
      await backend.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rebuild reports corrupt authoritative rows instead of an empty index", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  try {
    const cases: readonly {
      readonly name: string;
      readonly mutate: (database: DatabaseSync) => void;
    }[] = [
      {
        name: "section content",
        mutate: (database) => {
          const section = database
            .prepare("SELECT section_hash FROM knowledge_sections LIMIT 1")
            .get() as { section_hash: string };
          database
            .prepare(
              "DELETE FROM knowledge_section_contents WHERE section_hash = ?",
            )
            .run(section.section_hash);
        },
      },
      {
        name: "document",
        mutate: (database) => {
          database.exec("DELETE FROM knowledge_documents");
        },
      },
      {
        name: "chunk content",
        mutate: (database) => {
          const chunk = database
            .prepare("SELECT chunk_hash FROM knowledge_chunks LIMIT 1")
            .get() as { chunk_hash: string };
          database
            .prepare(
              "DELETE FROM knowledge_chunk_contents WHERE chunk_hash = ?",
            )
            .run(chunk.chunk_hash);
        },
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const filePath = join(directory, `corrupt-${index}.db`);
      const provider = await createSqliteKnowledgeProvider({ filePath });
      await provider.ingest(
        { domain: DOMAIN, source: SOURCE, content: CONTENT },
        CONTEXT,
      );
      await provider.close?.();

      const database = new DatabaseSync(filePath);
      testCase.mutate(database);
      database.close();

      const backend = await createSqliteKnowledgeBackend({ filePath });
      try {
        await assert.rejects(
          async () => backend.documentStore.listCurrentRevisions(),
          (error: unknown) =>
            error instanceof DomainProviderError &&
            error.code === "storage_error",
          testCase.name,
        );
      } finally {
        await backend.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persisted domain metadata corruption fails closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  try {
    const cases: readonly {
      readonly name: string;
      readonly column: string;
      readonly value: string;
    }[] = [
      {
        name: "source provider ids",
        column: "source_provider_ids_json",
        value: JSON.stringify([""]),
      },
      {
        name: "update policy",
        column: "update_policy",
        value: "sometimes",
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const filePath = join(directory, `domain-corrupt-${index}.db`);
      const provider = await createSqliteKnowledgeProvider({ filePath });
      await provider.ingest(
        { domain: DOMAIN, source: SOURCE, content: CONTENT },
        CONTEXT,
      );
      await provider.close?.();

      const database = new DatabaseSync(filePath);
      database
        .prepare(
          `UPDATE knowledge_domains SET ${testCase.column} = ? WHERE domain_id = ?`,
        )
        .run(testCase.value, DOMAIN.domainId);
      database.close();

      const backend = await createSqliteKnowledgeBackend({ filePath });
      try {
        await assert.rejects(
          async () => backend.documentStore.getDomain(DOMAIN.domainId),
          (error: unknown) =>
            error instanceof DomainProviderError &&
            error.code === "storage_error",
          testCase.name,
        );
      } finally {
        await backend.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";

import type {
  KnowledgeExactRef,
  KnowledgeSearchItem,
} from "@ludensagent/cognitive-resources/knowledge";
import {
  createMarkdownContentParser,
  knowledgeChunkId,
  knowledgeDocumentKey,
  knowledgeDocumentRevision,
  knowledgeSectionId,
  parseMarkdownDocument,
} from "@ludensagent/cognitive-resources/knowledge";
import type {
  KnowledgeRevisionCommitInput,
} from "@ludensagent/cognitive-resources/knowledge/ports";
import {
  createLocalKnowledgeSourceReader,
} from "@ludensagent/cognitive-resources/knowledge-local-source";
import {
  createKnowledgeProvider,
  createSqliteKnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge-sqlite";
import type {
  KnowledgeBackend,
  KnowledgeReadableResource,
} from "@ludensagent/cognitive-resources/knowledge-sqlite";
import {
  createSqliteKnowledgeBackend,
} from "@ludensagent/cognitive-resources/knowledge/sqlite/backend";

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
      const removed = await backend.documentStore.transaction((tx) =>
        backend.searchIndex.remove([chunkRef], tx),
      );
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
      const alpha = before.items.find(
        (item) => item.provenance.sourceId === "repo:alpha.md",
      );
      const beta = before.items.find(
        (item) => item.provenance.sourceId === "repo:beta.md",
      );
      assert.ok(alpha && beta);
      assert.equal(alpha.ref.contentHash, beta.ref.contentHash);
      assert.equal((await provider.rebuildSearchIndex(CONTEXT)).indexedChunks, 2);
      const removed = await provider.removeSearchIndexRefs(
        [alpha.ref as KnowledgeExactRef],
        CONTEXT,
      );
      assert.equal(removed.removedChunks, 0);
      assert.equal(
        (await provider.search({ query: "searchable" }, CONTEXT)).items
          .length,
        2,
      );
      await provider.update(
        {
          domain: DOMAIN,
          source: { ...SOURCE, canonicalId: "repo:alpha.md" },
          content: "# Shared\n\nReplacement text.",
        },
        CONTEXT,
      );
      for (const { name, ref, expected } of [
        {
          name: "mismatched hash",
          ref: { ...alpha.ref, contentHash: `sha256:${"0".repeat(64)}` },
          expected: 0,
        },
        { name: "already pruned historical reference", ref: alpha.ref, expected: 0 },
        { name: "repeated removal", ref: alpha.ref, expected: 0 },
      ]) {
        const result = await provider.removeSearchIndexRefs([ref as KnowledgeExactRef], CONTEXT);
        assert.equal(result.removedChunks, expected, name);
      }
      const after = await provider.search({ query: "searchable" }, CONTEXT);
      assert.deepEqual(after.items.map((item) => item.ref), [beta.ref]);
      const historical = await provider.read({ ref: alpha.ref as KnowledgeExactRef }, CONTEXT);
      assert.equal(historical?.content, "Same searchable text.");
    } finally {
      await provider.close?.();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("indexing a subset inherits aliases from all stored search terms in that revision", async () => {
  const backend = await createSqliteKnowledgeBackend({ filePath: ":memory:" });
  try {
    const input = commitInputFor(
      "The body has no aliases.\n\n## Search terms\n\nfirstalias\n\n## SEARCH TERMS\n\nsecondalias",
    );
    const [body, firstTerms] = input.chunks;
    assert.ok(body && firstTerms);
    const partial = {
      providerId: backend.providerId,
      document: input.document,
      chunks: [body, firstTerms, body],
    };
    await backend.documentStore.transaction(async (tx) => {
      await backend.documentStore.commitRevision(input, tx);
      assert.deepEqual(await backend.searchIndex.index(partial, tx), { indexedChunkCount: 2 });
      assert.deepEqual(await backend.searchIndex.index(partial, tx), { indexedChunkCount: 0 });
    });
    for (const { query, refs } of [
      { query: "firstalias", refs: [body.ref, firstTerms.ref] },
      { query: "secondalias", refs: [body.ref] },
    ]) {
      const result = await backend.searchIndex.search({ query, limit: 10 });
      assert.deepEqual(result.items.map((item) => item.ref), refs, query);
    }
  } finally {
    await backend.close();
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
        (
          await backend.documentStore.transaction((tx) =>
            backend.searchIndex.remove([], tx),
          )
        ).removedChunkCount,
        0,
      );
      assert.equal(
        (
          await backend.documentStore.transaction((tx) =>
            backend.searchIndex.remove([documentRef], tx),
          )
        ).removedChunkCount,
        0,
      );
      assert.equal(
        (
          await backend.documentStore.transaction((tx) =>
            backend.searchIndex.remove(
              [{ ...chunkRef, resourceId: "missing-chunk" }],
              tx,
            ),
          )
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

test("update transactions do not expose uncommitted revisions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  try {
    const base = commitInputFor(CONTENT);
    await backend.documentStore.transaction(async (token) =>
      backend.documentStore.commitRevision(base, token),
    );
    const updated = commitInputFor(
      CONTENT.replace("Torch text.", "Lantern text."),
      "Updated Ports",
    );

    let committed!: () => void;
    const committedSignal = new Promise<void>((resolve) => {
      committed = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transaction = backend.documentStore.transaction(async (token) => {
      await backend.documentStore.commitRevision(updated, token);
      committed();
      await gate;
      throw new Error("forced rollback");
    });
    await awaitSignal(committedSignal, transaction);

    const duringRead = await backend.documentStore.getResource(
      updated.document.ref,
    );
    assert.equal(duringRead.status, "stale");
    const duringList = await backend.documentStore.listDocuments({
      kinds: ["document"],
      limit: 10,
      offset: 0,
    });
    assert.equal(duringList.entries[0]?.title, "Ports");

    release();
    await assert.rejects(transaction, /forced rollback/);
    assert.equal(
      (await backend.documentStore.getResource(updated.document.ref)).status,
      "stale",
    );
    const baseRead = await backend.documentStore.getResource(
      base.document.ref,
    );
    assert.equal(baseRead.status, "found");
  } finally {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("schema version 1 migrates revision metadata before serving reads", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  try {
    const legacy = new DatabaseSync(filePath);
    legacy.exec(`
      CREATE TABLE knowledge_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO knowledge_meta(key, value) VALUES('schema_version', '1');
      CREATE TABLE knowledge_documents (
        document_key TEXT PRIMARY KEY,
        canonical_id TEXT NOT NULL UNIQUE,
        domain_id TEXT NOT NULL,
        title TEXT NOT NULL,
        source_provider_id TEXT,
        canonical_url TEXT,
        source_authority TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE knowledge_document_revisions (
        document_key TEXT NOT NULL,
        revision TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        source_revision TEXT,
        fetched_at INTEGER NOT NULL,
        ingested_at INTEGER NOT NULL,
        parser_version INTEGER NOT NULL,
        applicability_json TEXT,
        verification TEXT,
        is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
        content TEXT NOT NULL,
        PRIMARY KEY (document_key, revision)
      );
      INSERT INTO knowledge_documents VALUES (
        'doc-1', 'repo:legacy.md', 'legacy-domain', 'Legacy Title',
        'legacy', 'https://example.invalid/legacy', 'community', 10
      );
      INSERT INTO knowledge_document_revisions VALUES (
        'doc-1', 'sha256:rev-1', 'sha256:content-1', 'git:old',
        10, 11, 1, NULL, NULL, 1, '# Legacy\n'
      );
    `);
    legacy.close();

    const backend = await createSqliteKnowledgeBackend({ filePath });
    let migratedVersion: unknown;
    try {
      const documents = await backend.documentStore.listDocuments({
        kinds: ["document"],
        limit: 10,
        offset: 0,
      });
      assert.equal(documents.entries.length, 1);
      assert.equal(documents.entries[0]?.title, "Legacy Title");
      assert.equal(documents.entries[0]?.sourceProviderId, "legacy");
      assert.equal(documents.entries[0]?.sourceRevision, "git:old");
      assert.equal(documents.entries[0]?.sourceAuthority, "unknown");
    } finally {
      await backend.close();
    }

    const database = new DatabaseSync(filePath);
    migratedVersion = (
      database
        .prepare("SELECT value FROM knowledge_meta WHERE key = 'schema_version'")
        .get() as { value: unknown }
    ).value;
    const revision = database
      .prepare(
        "SELECT title, source_provider_id, canonical_url, source_authority FROM knowledge_document_revisions",
      )
      .get() as Record<string, unknown>;
    database.close();
    assert.equal(migratedVersion, "4");
    assert.equal(revision.title, "Legacy Title");
    assert.equal(revision.source_provider_id, "legacy");
    assert.equal(revision.canonical_url, "https://example.invalid/legacy");
    assert.equal(revision.source_authority, "unknown");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function awaitSignal(
  signal: Promise<void>,
  transaction: Promise<unknown>,
): Promise<void> {
  await Promise.race([
    signal,
    transaction.then(() => {
      throw new Error("transaction ended before the signal");
    }),
  ]);
}

function commitInputFor(
  content: string,
  title?: string,
): KnowledgeRevisionCommitInput {
  const parsed = parseMarkdownDocument(
    content,
    title === undefined ? {} : { title },
  );
  const documentKey = knowledgeDocumentKey(SOURCE.canonicalId);
  const revision = knowledgeDocumentRevision(
    parsed.contentHash,
    parsed.parserVersion,
    { title: parsed.title, source: SOURCE },
  );
  const sections = parsed.sections.map((section, orderIndex) => {
    const sectionId = knowledgeSectionId(
      documentKey,
      section.headingPath,
      section.contentHash,
      0,
    );
    return {
      ref: {
        providerId: "knowledge:sqlite",
        resourceType: "section" as const,
        resourceId: sectionId,
        revision,
        contentHash: section.contentHash,
      },
      sectionId,
      documentKey,
      revision,
      headingPath: section.headingPath,
      orderIndex,
      contentHash: section.contentHash,
      content: section.content,
    };
  });
  const chunks = parsed.sections.flatMap((section) => {
    const sectionId = knowledgeSectionId(
      documentKey,
      section.headingPath,
      section.contentHash,
      0,
    );
    return section.chunks.map((chunk) => {
      const chunkId = knowledgeChunkId(sectionId, chunk.contentHash, 0);
      return {
        ref: {
          providerId: "knowledge:sqlite",
          resourceType: "chunk" as const,
          resourceId: chunkId,
          revision,
          contentHash: chunk.contentHash,
        },
        chunkId,
        sectionId,
        documentKey,
        revision,
        headingPath: section.headingPath,
        orderIndex: chunk.orderIndex,
        content: chunk.content,
        contentHash: chunk.contentHash,
        charCount: chunk.charCount,
      };
    });
  });
  return {
    domain: DOMAIN,
    document: {
      ref: {
        providerId: "knowledge:sqlite",
        resourceType: "document",
        resourceId: documentKey,
        revision,
        contentHash: parsed.contentHash,
      },
      documentKey,
      domainId: DOMAIN.domainId,
      title: parsed.title,
      source: SOURCE,
      contentHash: parsed.contentHash,
      revision,
      parserVersion: parsed.parserVersion,
      structureSummary: {
        sectionCount: sections.length,
        chunkCount: chunks.length,
      },
      updatedAt: 10,
    },
    content,
    sections,
    chunks,
    source: SOURCE,
    fetchedAt: SOURCE.fetchedAt,
    ingestedAt: 10,
    parserVersion: parsed.parserVersion,
  };
}

test("public reads observe committed state while a transaction is open", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  try {
    const input = commitInputFor(CONTENT);
    let committed!: () => void;
    const committedSignal = new Promise<void>((resolve) => {
      committed = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transaction = backend.documentStore.transaction(async (token) => {
      await backend.documentStore.commitRevision(input, token);
      committed();
      await gate;
      throw new Error("forced rollback");
    });
    await awaitSignal(committedSignal, transaction);

    const during = await backend.documentStore.listDocuments({
      kinds: ["document"],
      limit: 10,
      offset: 0,
    });
    assert.equal(during.entries.length, 0);
    const duringRead = await backend.documentStore.getResource(
      input.document.ref,
    );
    assert.equal(duringRead.status, "not_found");

    release();
    await assert.rejects(transaction, /forced rollback/);
    const after = await backend.documentStore.listDocuments({
      kinds: ["document"],
      limit: 10,
      offset: 0,
    });
    assert.equal(after.entries.length, 0);
  } finally {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the provider composes over an injected Knowledge backend", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  const provider = createKnowledgeProvider({ backend });
  try {
    const created = await provider.ingest(
      { domain: DOMAIN, source: SOURCE, content: CONTENT },
      CONTEXT,
    );
    assert.equal(created.status, "created");
    const found = await provider.search({ query: "torch" }, CONTEXT);
    assert.equal(found.items.length, 2);
    const read = await provider.read(
      { ref: found.items[0]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.notEqual(read, null);
    assert.equal((await provider.health()).status, "healthy");
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed version-1 migration rolls back and keeps the version", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  try {
    const legacy = new DatabaseSync(filePath);
    legacy.exec(`
      CREATE TABLE knowledge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO knowledge_meta(key, value) VALUES('schema_version', '1');
    `);
    legacy.close();

    await assert.rejects(
      async () => createSqliteKnowledgeBackend({ filePath }),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === "storage_error",
    );

    const database = new DatabaseSync(filePath);
    const version = (
      database
        .prepare("SELECT value FROM knowledge_meta WHERE key = 'schema_version'")
        .get() as { value: unknown }
    ).value;
    database.close();
    assert.equal(version, "1");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("composition rejects a missing backend", () => {
  assert.throws(
    () => createKnowledgeProvider(null as never),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  assert.throws(
    () => createKnowledgeProvider({ backend: null as never }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  assert.throws(
    () =>
      createKnowledgeProvider({
        backend: {} as never,
        providerId: "",
      }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  assert.throws(
    () =>
      createKnowledgeProvider({
        backend: createFakeKnowledgeBackend(),
        ownership: "nobody" as never,
      }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
});

const FAKE_PROVENANCE = {
  kind: "external_source",
  recordedAt: 10,
  sourceId: "repo:fake.md",
  sourceRef: {
    providerId: "repo",
    resourceType: "source",
    resourceId: "repo:fake.md",
  },
} as const;

const FAKE_RESOURCE: KnowledgeReadableResource = {
  ref: {
    providerId: "knowledge:fake",
    resourceType: "chunk",
    resourceId: "fake-chunk",
    revision: "sha256:fake-revision",
    contentHash: "sha256:fake-chunk",
  },
  title: "Fake Document",
  headingPath: ["Fake"],
  parentSectionId: "fake-section",
  content: "Fake searchable content.",
  contentMediaType: "text/markdown",
  provenance: FAKE_PROVENANCE,
  sourceAuthority: "unknown",
  freshness: { status: "historical", recordedAt: 10 },
};

const FAKE_ITEM: KnowledgeSearchItem = {
  ref: FAKE_RESOURCE.ref,
  title: FAKE_RESOURCE.title,
  headingPath: FAKE_RESOURCE.headingPath,
  snippet: FAKE_RESOURCE.content,
  contentMediaType: "text/markdown",
  provenance: FAKE_PROVENANCE,
  sourceAuthority: "unknown",
  freshness: { status: "historical", recordedAt: 10 },
};

function createFakeKnowledgeBackend(): KnowledgeBackend {
  return {
    providerId: "knowledge:fake",
    documentStore: {
      async findCanonicalSource() {
        return null;
      },
      async getDomain() {
        return null;
      },
      async upsertDomain() {},
      async getCurrentRevision() {
        return null;
      },
      async getResource(ref) {
        if (
          ref.resourceType === "chunk" &&
          ref.resourceId === FAKE_RESOURCE.ref.resourceId &&
          (ref.revision === undefined ||
            ref.revision === FAKE_RESOURCE.ref.revision) &&
          (ref.contentHash === undefined ||
            ref.contentHash === FAKE_RESOURCE.ref.contentHash)
        ) {
          return { status: "found", resource: FAKE_RESOURCE };
        }
        return { status: "not_found" };
      },
      async listDocuments() {
        return {
          entries: [
            {
              kind: "document",
              id: "fake-document",
              title: "Fake Document",
              canonicalId: "repo:fake.md",
              sourceProviderId: "repo",
              fetchedAt: 10,
              sourceRevision: "git:fake",
              sourceAuthority: "unknown",
            },
          ],
          truncated: false,
        };
      },
      async listCurrentRevisions() {
        return [];
      },
      async commitRevision() {
        throw new Error("fake backend does not ingest");
      },
      async transaction(run) {
        return run({ id: "fake-transaction" });
      },
      async health() {
        return { status: "healthy" };
      },
      async close() {},
    },
    searchIndex: {
      async index() {
        return { indexedChunkCount: 0 };
      },
      async search() {
        return { items: [FAKE_ITEM], truncated: false };
      },
      async rebuild() {
        return { indexedChunkCount: 0 };
      },
      async remove() {
        return { removedChunkCount: 0 };
      },
      async close() {},
    },
    snapshotStore: {
      async put() {},
      async get() {
        return null;
      },
      async close() {},
    },
    async health() {
      return { status: "healthy" };
    },
    async close() {},
  };
}

test("the provider composes with a non-SQLite fake Knowledge backend", async () => {
  const provider = createKnowledgeProvider({
    backend: createFakeKnowledgeBackend(),
  });
  const found = await provider.search({ query: "fake" }, CONTEXT);
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0]?.ref.resourceId, "fake-chunk");

  const discovered = await provider.discover({}, CONTEXT);
  assert.equal(discovered.items.length, 1);
  assert.equal(discovered.items[0]?.ref.resourceId, "fake-document");

  const read = await provider.read(
    { ref: found.items[0]?.ref as KnowledgeExactRef },
    CONTEXT,
  );
  assert.equal(read?.content, FAKE_RESOURCE.content);
  await provider.close?.();
});

test("composition binds identity to the backend and can leave it open", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  try {
    assert.throws(
      () =>
        createKnowledgeProvider({
          backend,
          providerId: "knowledge:other",
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
    const provider = createKnowledgeProvider({
      backend,
      ownership: "caller",
    });
    await provider.ingest(
      { domain: DOMAIN, source: SOURCE, content: CONTENT },
      CONTEXT,
    );
    await provider.close?.();
    // Caller-owned backend remains usable after provider.close().
    assert.equal((await backend.health()).status, "healthy");
    const documents = await backend.documentStore.listDocuments({
      kinds: ["document"],
      limit: 10,
      offset: 0,
    });
    assert.equal(documents.entries.length, 1);
  } finally {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a migrated legacy revision stays idempotent on the first update", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  try {
    const parsed = parseMarkdownDocument("# Legacy\n");
    const legacy = new DatabaseSync(filePath);
    legacy.exec(`
      CREATE TABLE knowledge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO knowledge_meta(key, value) VALUES('schema_version', '1');
      CREATE TABLE knowledge_documents (
        document_key TEXT PRIMARY KEY,
        canonical_id TEXT NOT NULL UNIQUE,
        domain_id TEXT NOT NULL,
        title TEXT NOT NULL,
        source_provider_id TEXT,
        canonical_url TEXT,
        source_authority TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE knowledge_document_revisions (
        document_key TEXT NOT NULL,
        revision TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        source_revision TEXT,
        fetched_at INTEGER NOT NULL,
        ingested_at INTEGER NOT NULL,
        parser_version INTEGER NOT NULL,
        applicability_json TEXT,
        verification TEXT,
        is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
        content TEXT NOT NULL,
        PRIMARY KEY (document_key, revision)
      );
    `);
    const documentKey = knowledgeDocumentKey("repo:legacy.md");
    legacy
      .prepare("INSERT INTO knowledge_documents VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        documentKey,
        "repo:legacy.md",
        "legacy-domain",
        "Legacy Title",
        "legacy",
        "https://example.invalid/legacy",
        "official",
        10,
      );
    legacy
      .prepare(
        "INSERT INTO knowledge_document_revisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        documentKey,
        "sha256:legacy-revision",
        parsed.contentHash,
        "git:old",
        10,
        11,
        1,
        null,
        null,
        1,
        "# Legacy\n",
      );
    legacy.close();

    const backend = await createSqliteKnowledgeBackend({ filePath });
    let legacyRevision: string;
    try {
      const current = await backend.documentStore.getCurrentRevision(
        documentKey,
      );
      legacyRevision = current?.document.revision as string;
      assert.equal(legacyRevision, "sha256:legacy-revision");
    } finally {
      await backend.close();
    }

    const provider = await createSqliteKnowledgeProvider({ filePath });
    try {
      const updated = await provider.update(
        {
          domain: {
            domainId: "legacy-domain",
            authority: "official",
          },
          source: {
            canonicalId: "repo:legacy.md",
            sourceProviderId: "legacy",
            canonicalUrl: "https://example.invalid/legacy",
            sourceRevision: "git:old",
            fetchedAt: 10,
            authority: "unknown",
          },
          content: "# Legacy\n",
          title: "Legacy Title",
        },
        CONTEXT,
      );
      assert.equal(updated.status, "unchanged");
      assert.equal(updated.document.revision, legacyRevision);
      // The legacy fixture has no domain row; merging metadata creates one,
      // so the call persisted metadata while keeping the document revision.
      assert.equal(updated.persisted, true);
    } finally {
      await provider.close?.();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("queued and in-flight transactions can be cancelled before commit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  try {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = backend.documentStore.transaction(async () => {
      await firstGate;
    });

    let queuedRan = false;
    const queuedController = new AbortController();
    const queued = backend.documentStore.transaction(async () => {
      queuedRan = true;
    }, queuedController.signal);
    queuedController.abort();
    releaseFirst();
    await first;
    await assert.rejects(queued, /cancelled/);
    assert.equal(queuedRan, false);

    const controller = new AbortController();
    const input = commitInputFor(CONTENT);
    let committed!: () => void;
    const committedSignal = new Promise<void>((resolve) => {
      committed = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = backend.documentStore.transaction(async (token) => {
      await backend.documentStore.commitRevision(input, token);
      committed();
      await gate;
    }, controller.signal);
    await awaitSignal(committedSignal, inFlight);
    controller.abort();
    release();
    await assert.rejects(inFlight, /cancelled/);
    assert.equal(
      (await backend.documentStore.getResource(input.document.ref)).status,
      "not_found",
    );
  } finally {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("close waits for an in-flight transaction before closing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const startedSignal = new Promise<void>((resolve) => {
    started = resolve;
  });
  const transaction = backend.documentStore.transaction(async () => {
    started();
    await gate;
  });
  await startedSignal;
  let closedResolved = false;
  const closing = backend.close().then(() => {
    closedResolved = true;
  });
  await Promise.resolve();
  assert.equal(closedResolved, false);
  release();
  await transaction;
  await closing;
  assert.deepEqual(await backend.health(), {
    status: "unavailable",
    reason: "provider is closed",
  });
  await rm(directory, { recursive: true, force: true });
});

test("the SQLite backend supports an in-memory test database", async () => {
  const provider = await createSqliteKnowledgeProvider({
    filePath: ":memory:",
  });
  try {
    const created = await provider.ingest(
      { domain: DOMAIN, source: SOURCE, content: CONTENT },
      CONTEXT,
    );
    assert.equal(created.status, "created");
    const found = await provider.search({ query: "torch" }, CONTEXT);
    assert.equal(found.items.length, 2);
  } finally {
    await provider.close?.();
  }
});

test("provider maintenance observes cancellation while queued", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  const provider = createKnowledgeProvider({
    backend,
    ownership: "caller",
  });
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedSignal = new Promise<void>((resolve) => {
      started = resolve;
    });
    const transaction = backend.documentStore.transaction(async () => {
      started();
      await gate;
    });
    await startedSignal;

    const controller = new AbortController();
    const rebuild = provider.rebuildSearchIndex({
      scope: SCOPE,
      signal: controller.signal,
    });
    controller.abort();
    release();
    await transaction;
    await assert.rejects(rebuild, /cancelled/);
  } finally {
    await provider.close?.();
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("operations issued after the close request are rejected cleanly", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  const closing = backend.close();
  try {
    await assert.rejects(
      async () => backend.documentStore.transaction(async () => {}),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "provider_unavailable",
    );
    await assert.rejects(
      async () =>
        backend.documentStore.listDocuments({
          kinds: ["document"],
          limit: 10,
          offset: 0,
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "provider_unavailable",
    );
    const health = await backend.health();
    assert.equal(health.status, "unavailable");
    assert.match(health.reason ?? "", /clos/);
  } finally {
    await closing;
    await rm(directory, { recursive: true, force: true });
  }
});

test("a call aborted after the backend returns is not reported as success", async () => {
  const base = createFakeKnowledgeBackend();
  let controller: AbortController | undefined;
  const aborting: KnowledgeBackend = {
    ...base,
    documentStore: {
      ...base.documentStore,
      async listDocuments(query) {
        const result = await base.documentStore.listDocuments(query);
        controller?.abort();
        return result;
      },
      async getResource(ref) {
        const result = await base.documentStore.getResource(ref);
        controller?.abort();
        return result;
      },
    },
    searchIndex: {
      ...base.searchIndex,
      async search(query) {
        const result = await base.searchIndex.search(query);
        controller?.abort();
        return result;
      },
      async remove(refs, transaction) {
        const result = await base.searchIndex.remove(refs, transaction);
        controller?.abort();
        return result;
      },
    },
    snapshotStore: {
      ...base.snapshotStore,
      async get(canonicalId, contentHash) {
        const result = await base.snapshotStore.get(
          canonicalId,
          contentHash,
        );
        controller?.abort();
        return result;
      },
    },
  };
  const provider = createKnowledgeProvider({
    backend: aborting,
    ownership: "caller",
  });
  const chunkRef = FAKE_RESOURCE.ref as KnowledgeExactRef;

  const cases: readonly {
    readonly name: string;
    readonly run: (context: { scope: typeof SCOPE; signal: AbortSignal }) => Promise<unknown>;
  }[] = [
    {
      name: "discover",
      run: (context) => provider.discover({}, context),
    },
    {
      name: "search",
      run: (context) => provider.search({ query: "fake" }, context),
    },
    {
      name: "read",
      run: (context) => provider.read({ ref: chunkRef }, context),
    },
    {
      name: "readSourceSnapshot",
      run: (context) =>
        provider.readSourceSnapshot(
          "repo:fake.md",
          "sha256:fake",
          context,
        ),
    },
    {
      name: "removeSearchIndexRefs",
      run: (context) =>
        provider.removeSearchIndexRefs([chunkRef], context),
    },
  ];
  for (const testCase of cases) {
    controller = new AbortController();
    await assert.rejects(
      testCase.run({ scope: SCOPE, signal: controller.signal }),
      (error: unknown) =>
        error instanceof DomainProviderError && error.code === "cancelled",
      testCase.name,
    );
  }
});

test("an accepted transaction still commits after close is requested", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  const input = commitInputFor(CONTENT);
  let started!: () => void;
  const startedSignal = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transaction = backend.documentStore.transaction(async (token) => {
    started();
    await gate;
    // Internal reads and writes stay admitted while closing; close is queued.
    assert.equal(await backend.documentStore.getDomain("anything"), null);
    await backend.documentStore.commitRevision(input, token);
  });
  await startedSignal;
  const closing = backend.close();
  assert.equal(backend.close(), closing);
  await assert.rejects(
    async () =>
      backend.documentStore.listDocuments({
        kinds: ["document"],
        limit: 10,
        offset: 0,
      }),
    (error: unknown) =>
      error instanceof DomainProviderError &&
      error.code === "provider_unavailable",
  );
  assert.deepEqual(await backend.health(), {
    status: "unavailable",
    reason: "provider is closing",
  });
  release();
  await transaction;
  await closing;

  const reopened = await createSqliteKnowledgeBackend({ filePath });
  try {
    const read = await reopened.documentStore.getResource(
      input.document.ref,
    );
    assert.equal(read.status, "found");
  } finally {
    await reopened.close();
  }
  await rm(directory, { recursive: true, force: true });
});

test("provider queues index removal behind a concurrent rollback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-ports-"));
  const filePath = join(directory, "knowledge.db");
  const backend = await createSqliteKnowledgeBackend({ filePath });
  let removeCalls = 0;
  const wrapped: KnowledgeBackend = {
    ...backend,
    searchIndex: {
      ...backend.searchIndex,
      async remove(refs, transaction) {
        removeCalls += 1;
        return backend.searchIndex.remove(refs, transaction);
      },
    },
  };
  const provider = createKnowledgeProvider({
    backend: wrapped,
    ownership: "caller",
  });
  try {
    await provider.ingest(
      { domain: DOMAIN, source: SOURCE, content: CONTENT },
      CONTEXT,
    );
    await provider.update(
      {
        domain: DOMAIN,
        source: SOURCE,
        content: CONTENT.replace("Torch text.", "Lantern text."),
      },
      CONTEXT,
    );
    const previous = commitInputFor(CONTENT);
    const oldChunk = previous.chunks.find((chunk) =>
      chunk.content.includes("Torch text."),
    );
    assert.ok(oldChunk, "expected the old-only chunk");
    // Stage a historical index entry through the maintenance port so the
    // concurrent rollback test exercises a removal that actually changes FTS.
    await backend.documentStore.transaction((tx) => backend.searchIndex.index({
      providerId: backend.providerId, document: previous.document, chunks: [oldChunk],
    }, tx));
    assert.equal((await provider.removeSearchIndexRefs(
      [{ ...oldChunk.ref, contentHash: "wrong" }], CONTEXT,
    )).removedChunks, 0);
    removeCalls = 0;

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedSignal = new Promise<void>((resolve) => {
      started = resolve;
    });
    const holding = backend.documentStore.transaction(async () => {
      started();
      await gate;
      throw new Error("concurrent rollback");
    });
    await startedSignal;

    const removal = provider.removeSearchIndexRefs(
      [oldChunk.ref as KnowledgeExactRef],
      CONTEXT,
    );
    // The provider must queue behind the store transaction, not call remove
    // directly on the writer connection.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(removeCalls, 0);

    release();
    await assert.rejects(holding, /concurrent rollback/);
    const removed = await removal;
    assert.equal(removeCalls, 1);
    assert.equal(removed.removedChunks, 1);
    // A second removal finds nothing: the derived row stayed deleted after
    // the concurrent holder rolled back.
    const again = await backend.documentStore.transaction((tx) =>
      backend.searchIndex.remove([oldChunk.ref as KnowledgeExactRef], tx),
    );
    assert.equal(again.removedChunkCount, 0);

    await backend.documentStore.transaction((tx) => backend.searchIndex.index({
      providerId: backend.providerId, document: previous.document, chunks: [oldChunk],
    }, tx));
    await provider.update({
      domain: DOMAIN, source: SOURCE, content: "# Third revision\n\nNew text.",
    }, CONTEXT);
    assert.equal((await provider.removeSearchIndexRefs([oldChunk.ref], CONTEXT)).removedChunks, 0,
      "a new revision prunes historical entries reindexed through the maintenance port");
  } finally {
    await provider.close?.();
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
});

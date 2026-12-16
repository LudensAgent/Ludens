import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  DomainProviderError,
} from "@ludensagent/cognitive-resources/contracts";
import {
  knowledgeChunkId,
  knowledgeChunkRef,
  knowledgeDocumentKey,
  knowledgeDocumentRevision,
  knowledgeSectionId,
  knowledgeSectionRef,
  KnowledgeParseError,
  parseMarkdownDocument,
} from "@ludensagent/cognitive-resources/knowledge";
import type {
  KnowledgeExactRef,
  KnowledgeIngestionInput,
  KnowledgeSourceIdentity,
} from "@ludensagent/cognitive-resources/knowledge";
import {
  createLocalKnowledgeSourceReader,
} from "@ludensagent/cognitive-resources/knowledge-local-source";
import {
  createSqliteKnowledgeProvider,
  createWorkerSqliteKnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge-sqlite";
import type {
  SqliteKnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge-sqlite";

const SCOPE = { type: "agent", agentId: "agent:knowledge" } as const;
const CONTEXT = { scope: SCOPE };

const DOMAIN = {
  domainId: "fixture-rules",
  title: "Fixture Rules",
  authority: "official",
  updatePolicy: "manual",
} as const;

const SOURCE: KnowledgeSourceIdentity = {
  canonicalId: "repo:fixture-rules.md",
  sourceProviderId: "repo",
  sourceRevision: "git:abc",
  fetchedAt: 1_000,
  authority: "official",
};

const APPLICABILITY = { gameVersion: "1.0", loader: "fabric" };

const CONTENT = `# Game Rules

Furnaces turn ore into ingots.

## Crafting

| Item | Recipe |
|---|---|
| torch | stick + coal |

## Mining

- Iron appears below y=16.
- Night mining is risky.

### Safety

Use torches.
`;

const UPDATED = CONTENT.replace(
  "Iron appears below y=16.",
  "Iron appears below depth twenty.",
);

function ingestionInput(
  content: string,
  overrides: Partial<KnowledgeIngestionInput> = {},
): KnowledgeIngestionInput {
  return {
    domain: DOMAIN,
    source: SOURCE,
    content,
    applicability: APPLICABILITY,
    verification: "unverified",
    ...overrides,
  };
}

test("Knowledge worker preserves reads, ingestion, maintenance, errors and ordered shutdown", async () => {
  await withProvider(async (direct, filePath) => {
    const worker = await createWorkerSqliteKnowledgeProvider({ filePath });
    try {
      assert.deepEqual(worker.identity, direct.identity);
      assert.deepEqual(await worker.health(), { status: "healthy" });
      const first = worker.ingest(ingestionInput(CONTENT), CONTEXT);
      const search = worker.search({ query: "Furnaces" }, CONTEXT);
      const created = await first;
      assert.equal(created.status, "created");
      assert.deepEqual(await search, await direct.search({ query: "Furnaces" }, CONTEXT));
      assert.deepEqual(await worker.ingest(ingestionInput(CONTENT), CONTEXT), await direct.ingest(ingestionInput(CONTENT), CONTEXT));
      const second = await worker.update(ingestionInput(UPDATED), CONTEXT);
      assert.equal(second.status, "updated");
      assert.deepEqual(await worker.discover({}, CONTEXT), await direct.discover({}, CONTEXT));
      assert.deepEqual(await worker.read({ ref: created.document.ref }, CONTEXT), await direct.read({ ref: created.document.ref }, CONTEXT));
      assert.deepEqual(await worker.readSourceSnapshot(SOURCE.canonicalId, created.document.contentHash, CONTEXT),
        await direct.readSourceSnapshot(SOURCE.canonicalId, created.document.contentHash, CONTEXT));
      assert.equal((await worker.removeSearchIndexRefs([created.document.ref], CONTEXT)).removedChunks, 0);
      await assert.rejects(worker.search({ query: "" }, { scope: {} } as never), (error) =>
        error instanceof DomainProviderError && error.code === "invalid_input" && error.details?.field === "context.scope");
      await assert.rejects(worker.read({ ref: { ...created.document.ref, providerId: "another" } }, CONTEXT), expectCode("permission_denied"));
      await assert.rejects(worker.rebuildSearchIndex({ ...CONTEXT, signal: AbortSignal.abort() }), expectCode("cancelled"));
      const rebuild = worker.rebuildSearchIndex(CONTEXT);
      const close = worker.close();
      assert.equal(worker.close(), close);
      assert.equal((await rebuild).indexedChunks, second.chunkCount);
      await close;
      assert.deepEqual(await worker.health(), { status: "unavailable", reason: "provider is closed" });
      await assert.rejects(worker.discover({}, CONTEXT), expectCode("provider_unavailable"));
    } finally {
      await worker.close();
    }
  });
});

test("Knowledge worker honors injected parsers and rolls back a cancelled, lock-blocked ingest", async () => {
  await withProvider(async (direct, filePath) => {
    let parsed!: () => void;
    const started = new Promise<void>((resolve) => { parsed = resolve; });
    const worker = await createWorkerSqliteKnowledgeProvider({
      filePath,
      parser: {
        supports: (type) => type === "text/plain",
        async parse({ content }) {
          await Promise.resolve();
          if (content === "invalid") throw new KnowledgeParseError("bad custom document");
          if (content === "unavailable") throw new DomainProviderError("timeout", "parser unavailable", {
            retryable: true, details: { source: "custom parser" }, cause: new TypeError("upstream error"),
          });
          parsed();
          return parseMarkdownDocument(content);
        },
      },
    });
    const locker = new DatabaseSync(filePath);
    try {
      await assert.rejects(worker.ingest(ingestionInput(CONTENT), CONTEXT), expectCode("invalid_input"));
      const input = ingestionInput(CONTENT, { contentMediaType: "text/plain" });
      await assert.rejects(worker.ingest({ ...input, content: "invalid" }, CONTEXT), {
        name: "DomainProviderError", code: "invalid_input", message: "content: bad custom document", details: { field: "content" },
      });
      await assert.rejects(worker.ingest({ ...input, content: "unavailable" }, CONTEXT), (error) =>
        error instanceof DomainProviderError && error.code === "timeout" && error.retryable &&
        error.details?.source === "custom parser" && error.cause instanceof TypeError);
      locker.exec("BEGIN IMMEDIATE");
      const controller = new AbortController();
      const result = worker.ingest(input, { ...CONTEXT, signal: controller.signal });
      await started;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      controller.abort();
      locker.exec("ROLLBACK");
      await assert.rejects(result, expectCode("cancelled"));
      assert.deepEqual((await direct.discover({}, CONTEXT)).items, []);
      assert.equal((await worker.ingest(input, CONTEXT)).status, "created");
    } finally {
      locker.close();
      await worker.close();
    }
  });
});

test("an injected parser can read its own Knowledge provider before submitting the parsed document", async () => {
  let readSource!: () => Promise<void>;
  let reading!: () => void;
  const readStarted = new Promise<void>((resolve) => { reading = resolve; });
  const worker = await createWorkerSqliteKnowledgeProvider({
    filePath: ":memory:",
    parser: {
      supports: () => true,
      async parse({ content }) {
        await readSource();
        return parseMarkdownDocument(content);
      },
    },
  });
  readSource = async () => {
    const read = worker.discover({}, CONTEXT);
    reading();
    const observed = await Promise.race([read, delay(1000, undefined, { ref: false })]);
    assert.deepEqual(observed?.items, [], "parser can observe previously committed documents");
  };
  try {
    const ingest = worker.ingest(ingestionInput(CONTENT), CONTEXT);
    await readStarted;
    const closing = worker.close();
    assert.equal((await ingest).status, "created");
    await closing;
  } finally {
    await worker.close();
  }
});

function expectCode(
  code: ConstructorParameters<typeof DomainProviderError>[0],
) {
  return (error: unknown): boolean => {
    assert.equal(error instanceof DomainProviderError, true);
    assert.equal((error as DomainProviderError).code, code);
    return true;
  };
}

async function withProvider(
  run: (provider: SqliteKnowledgeProvider, filePath: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-knowledge-"));
  const filePath = join(directory, "knowledge.db");
  const provider = await createSqliteKnowledgeProvider({ filePath });
  try {
    await run(provider, filePath);
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
}

interface DerivedSection {
  readonly sectionId: string;
  readonly ref: ReturnType<typeof knowledgeSectionRef>;
  readonly chunks: readonly {
    readonly chunkId: string;
    readonly contentHash: string;
    readonly content: string;
    readonly ref: ReturnType<typeof knowledgeChunkRef>;
  }[];
}

function deriveDocument(
  content: string,
  overrides: Partial<KnowledgeIngestionInput> = {},
  providerId = "knowledge:sqlite",
): {
  readonly documentKey: string;
  readonly revision: string;
  readonly contentHash: string;
  readonly sections: readonly DerivedSection[];
} {
  const input = {
    domain: DOMAIN,
    source: SOURCE,
    content,
    applicability: APPLICABILITY,
    verification: "unverified" as const,
    ...overrides,
  };
  const parsed = parseMarkdownDocument(
    content,
    input.title === undefined ? {} : { title: input.title },
  );
  const documentKey = knowledgeDocumentKey(input.source.canonicalId);
  const revision = knowledgeDocumentRevision(
    parsed.contentHash,
    parsed.parserVersion,
    {
      title: parsed.title,
      source: input.source,
      ...(input.applicability === undefined
        ? {}
        : { applicability: input.applicability }),
      ...(input.verification === undefined
        ? {}
        : { verification: input.verification }),
    },
  );
  // The fixture deliberately has unique heading paths and unique chunk
  // contents per section, so occurrence indexes are 0. This avoids mirroring
  // the provider's occurrence algorithm in the test.
  const headingPaths = new Set<string>();
  const sections = parsed.sections.map((section) => {
    const pathKey = section.headingPath.join("\u0000");
    if (headingPaths.has(pathKey)) {
      throw new Error("test fixture must not repeat a heading path");
    }
    headingPaths.add(pathKey);
    const sectionId = knowledgeSectionId(
      documentKey,
      section.headingPath,
      section.contentHash,
      0,
    );
    const chunkHashes = new Set<string>();
    const chunks = section.chunks.map((chunk) => {
      if (chunkHashes.has(chunk.contentHash)) {
        throw new Error("test fixture must not repeat a chunk in one section");
      }
      chunkHashes.add(chunk.contentHash);
      const chunkId = knowledgeChunkId(sectionId, chunk.contentHash, 0);
      return {
        chunkId,
        contentHash: chunk.contentHash,
        content: chunk.content,
        ref: knowledgeChunkRef({
          providerId,
          chunkId,
          revision,
          contentHash: chunk.contentHash,
        }),
      };
    });
    return {
      sectionId,
      ref: knowledgeSectionRef({
        providerId,
        sectionId,
        revision,
        contentHash: section.contentHash,
      }),
      chunks,
    };
  });
  return {
    documentKey,
    revision,
    contentHash: parsed.contentHash,
    sections,
  };
}

test("content-addressed identities match known-good literals", () => {
  // These literals were captured from the reviewed implementation for the
  // fixed CONTENT fixture. They pin document/section/chunk identity so a
  // hashing or occurrence change cannot silently pass because the test helper
  // derives its expectation with the same helpers.
  const derived = deriveDocument(CONTENT);
  assert.equal(
    derived.documentKey,
    "sha256:126a2aa409f6848ce9ff3f7118d39ac50fc2623906fe55b81a419db8b3551e9e",
  );
  assert.equal(
    derived.contentHash,
    "sha256:257655ea3790134ff64b43548b386f0878f54b602e3c86d1ab4d7229368950ad",
  );
  assert.equal(
    derived.revision,
    "sha256:0eadce0ab6d53dd757d3cf56522b047777060b446ba8be1e1659bab468884854",
  );
  assert.deepEqual(
    derived.sections.map((section) => section.sectionId),
    [
      "sha256:52abff5f37b9983476dc4cbed0fd243dd010bc32bbaef9f06a97c17c55b27799",
      "sha256:5591dd6eefdf0efab3a6d4bdf0e0b3d00077e73609d3edfb8af511d4b6730238",
      "sha256:fa872daaf651261ab66a090d61f358b1ebaf303ea64b7fa7ef9f290c8238b513",
      "sha256:6f5daed8d22b7ae9f2f2bf7173a5e8bbb81475866bb004151e33853650b96295",
    ],
  );
  assert.deepEqual(
    derived.sections.flatMap((section) =>
      section.chunks.map((chunk) => chunk.chunkId),
    ),
    [
      "sha256:986e8a813c01e7d754acf9421454894a437062d3743b3606a8a1ebe5041faecb",
      "sha256:800f23777cbdba79ee9d548657f04649e5f5f50527f0bea6a29df3ab5b7f7a8e",
      "sha256:823a102744cbc783546aee2e3c796206948b09a9db4a71913c3d7c3eff2e96a0",
      "sha256:497c1aaf17a39aa7e10a4d319bce69464f59b1feb861cd4b5bd2c5e54b1fa91e",
    ],
  );
});

test("ingest persists hierarchy, FTS search and exact reads", async () => {
  await withProvider(async (provider) => {
    const result = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    assert.equal(result.status, "created");
    assert.equal(result.accepted, true);
    assert.equal(result.persisted, true);
    assert.equal(result.indexed, true);
    assert.equal(result.sectionCount, 4);
    assert.equal(result.chunkCount, 4);
    assert.equal(result.document.title, "Game Rules");
    assert.deepEqual(result.document.structureSummary, {
      sectionCount: 4,
      chunkCount: 4,
    });
    assert.deepEqual(result.document.applicability, APPLICABILITY);
    assert.equal(result.document.verification, "unverified");

    const derived = deriveDocument(CONTENT);

    const discover = await provider.discover(
      { documentTypes: ["document"] },
      CONTEXT,
    );
    assert.equal(discover.items.length, 1);
    assert.equal(discover.items[0]?.ref.resourceId, derived.documentKey);
    assert.equal(discover.items[0]?.title, "Game Rules");
    const domains = await provider.discover(
      { documentTypes: ["domain"] },
      CONTEXT,
    );
    assert.equal(domains.items[0]?.ref.resourceId, DOMAIN.domainId);

    const torch = await provider.search({ query: "torch" }, CONTEXT);
    assert.equal(torch.items.length, 1);
    assert.equal(torch.items[0]?.title, "Game Rules");
    assert.equal(torch.items[0]?.snippet.includes("torch"), true);
    assert.deepEqual(torch.items[0]?.headingPath, [
      "Game Rules",
      "Crafting",
    ]);
    assert.equal(torch.items[0]?.sourceAuthority, "official");
    assert.equal(torch.items[0]?.verification, "unverified");
    assert.deepEqual(torch.items[0]?.applicability, APPLICABILITY);
    assert.equal(torch.items[0]?.provenance.sourceId, SOURCE.canonicalId);
    assert.equal(torch.items[0]?.freshness?.status, "historical");

    const documentRead = await provider.read(
      { ref: result.document.ref },
      CONTEXT,
    );
    assert.notEqual(documentRead, null);
    assert.equal(documentRead?.content.includes("Furnaces turn ore"), true);
    assert.equal(documentRead?.sourceAuthority, "official");
    assert.equal(documentRead?.verification, "unverified");
    assert.deepEqual(documentRead?.applicability, APPLICABILITY);

    const crafting = await provider.read(
      { ref: derived.sections[1]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(crafting?.content.includes("| torch | stick + coal |"), true);
    assert.equal(
      crafting?.parentSectionId,
      derived.sections[0]?.sectionId,
    );

    const safety = await provider.read(
      { ref: derived.sections[3]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(safety?.content.includes("Use torches."), true);
    assert.equal(
      safety?.parentSectionId,
      derived.sections[2]?.sectionId,
    );

    const chunkRef = torch.items[0]?.ref as KnowledgeExactRef;
    const chunk = await provider.read({ ref: chunkRef }, CONTEXT);
    assert.equal(chunk?.content.includes("torch"), true);
    assert.deepEqual(chunk?.headingPath, ["Game Rules", "Crafting"]);
    assert.equal(
      chunk?.parentSectionId,
      derived.sections[1]?.sectionId,
    );
    assert.equal(
      torch.items[0]?.provenance.sourceRef?.revision,
      SOURCE.sourceRevision,
    );
    assert.equal(
      documentRead?.provenance.sourceRef?.revision,
      SOURCE.sourceRevision,
    );

    const byHash = await provider.read(
      {
        ref: {
          providerId: "knowledge:sqlite",
          resourceType: "document",
          resourceId: derived.documentKey,
          contentHash: derived.contentHash,
        },
      },
      CONTEXT,
    );
    assert.equal(byHash?.ref.revision, derived.revision);
  });
});

test("a source without a declared provider keeps an explicit provenance label", async () => {
  await withProvider(async (provider) => {
    const source = {
      canonicalId: "repo:anonymous.md",
      fetchedAt: 2_000,
      authority: "community",
    } as const;
    await provider.ingest(
      ingestionInput(CONTENT, {
        domain: { ...DOMAIN, domainId: "anonymous" },
        source,
      }),
      CONTEXT,
    );

    const discovered = await provider.discover(
      { documentTypes: ["document"] },
      CONTEXT,
    );
    assert.equal(
      discovered.items[0]?.provenance?.sourceRef?.providerId,
      "knowledge:source",
    );
    const searched = await provider.search({ query: "torch" }, CONTEXT);
    assert.equal(
      searched.items[0]?.provenance.sourceRef?.providerId,
      "knowledge:source",
    );
  });
});

test("idempotent ingest/update and incremental revision replacement", async () => {
  await withProvider(async (provider) => {
    const created = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const replay = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    assert.equal(replay.status, "unchanged");
    assert.equal(replay.persisted, false);
    assert.equal(replay.indexed, false);
    assert.deepEqual(replay.document.ref, created.document.ref);
    assert.deepEqual(
      (await provider.update(ingestionInput(CONTENT), CONTEXT)).status,
      "unchanged",
    );
    await assert.rejects(
      provider.ingest(ingestionInput(UPDATED), CONTEXT),
      expectCode("invalid_input"),
    );
    await assert.rejects(
      provider.update(
        ingestionInput(CONTENT, {
          source: { ...SOURCE, canonicalId: "repo:missing.md" },
        }),
        CONTEXT,
      ),
      expectCode("invalid_input"),
    );
    await assert.rejects(
      provider.ingest(
        ingestionInput(CONTENT, {
          domain: { ...DOMAIN, domainId: "other-domain" },
        }),
        CONTEXT,
      ),
      expectCode("invalid_input"),
    );

    const oldDerived = deriveDocument(CONTENT);
    const newDerived = deriveDocument(UPDATED);
    const updated = await provider.update(ingestionInput(UPDATED), CONTEXT);
    assert.equal(updated.status, "updated");
    assert.equal(updated.persisted, true);
    assert.equal(updated.indexed, true);
    assert.equal(updated.changedSectionCount, 1);
    assert.equal(updated.changedChunkCount, 1);

    assert.equal(
      oldDerived.sections[3]?.sectionId,
      newDerived.sections[3]?.sectionId,
    );
    assert.notEqual(
      oldDerived.sections[2]?.sectionId,
      newDerived.sections[2]?.sectionId,
    );

    const oldDocument = await provider.read(
      { ref: created.document.ref },
      CONTEXT,
    );
    assert.equal(oldDocument?.content.includes("y=16"), true);
    const newDocument = await provider.read(
      { ref: updated.document.ref },
      CONTEXT,
    );
    assert.equal(newDocument?.content.includes("depth twenty"), true);

    const oldMining = await provider.read(
      { ref: oldDerived.sections[2]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(oldMining?.content.includes("y=16"), true);
    const newMining = await provider.read(
      { ref: newDerived.sections[2]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(newMining?.content.includes("depth twenty"), true);
    const oldChunk = await provider.read(
      { ref: oldDerived.sections[2]?.chunks[0]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(oldChunk?.content.includes("y=16"), true);

    assert.equal(
      (await provider.search({ query: "y=16" }, CONTEXT)).items.length,
      0,
    );
    assert.equal(
      (await provider.search({ query: "twenty" }, CONTEXT)).items.length,
      1,
    );
    assert.deepEqual(
      (
        await provider.update(ingestionInput(UPDATED), CONTEXT)
      ).status,
      "unchanged",
    );
  });
});

test("search filters, pagination and discovery cursors are bounded", async () => {
  await withProvider(async (provider) => {
    const created = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const secondSource = {
      ...SOURCE,
      canonicalId: "repo:second.md",
    };
    await provider.ingest(
      {
        domain: DOMAIN,
        source: secondSource,
        content: "# Second Document\n\nCompass notes.",
        applicability: APPLICABILITY,
      },
      CONTEXT,
    );

    const pageOne = await provider.search(
      { query: "", limit: 2 },
      CONTEXT,
    );
    assert.equal(pageOne.items.length, 2);
    assert.equal(pageOne.diagnostics.truncated, true);
    const pageTwo = await provider.search(
      {
        query: "",
        limit: 3,
        cursor: pageOne.diagnostics.nextCursor,
      },
      CONTEXT,
    );
    assert.equal(pageTwo.items.length, 3);
    assert.equal(pageTwo.diagnostics.truncated, false);

    assert.equal(
      (
        await provider.search(
          { query: "", domainId: DOMAIN.domainId },
          CONTEXT,
        )
      ).items.length,
      5,
    );
    assert.equal(
      (
        await provider.search(
          { query: "", documentId: created.document.documentKey },
          CONTEXT,
        )
      ).items.length,
      4,
    );
    assert.equal(
      (
        await provider.search(
          { query: "", sourceProviderId: "repo" },
          CONTEXT,
        )
      ).items.length,
      5,
    );
    assert.equal(
      (
        await provider.search(
          { query: "", applicability: { gameVersion: "1.0" } },
          CONTEXT,
        )
      ).items.length,
      5,
    );
    assert.equal(
      (
        await provider.search(
          { query: "", applicability: { gameVersion: "9.9" } },
          CONTEXT,
        )
      ).items.length,
      0,
    );

    const discover = await provider.discover(
      { documentTypes: ["document"], limit: 1 },
      CONTEXT,
    );
    assert.equal(discover.items.length, 1);
    assert.equal(discover.diagnostics.truncated, true);
    const discoverTwo = await provider.discover(
      {
        documentTypes: ["document"],
        limit: 1,
        cursor: discover.diagnostics.nextCursor,
      },
      CONTEXT,
    );
    assert.equal(discoverTwo.items.length, 1);
    assert.equal(discoverTwo.diagnostics.truncated, false);
    await assert.rejects(
      provider.discover({ documentTypes: ["section"] }, CONTEXT),
      expectCode("unsupported_operation"),
    );
    assert.equal(
      (
        await provider.discover(
          {
            documentTypes: ["document"],
            domainId: DOMAIN.domainId,
          },
          CONTEXT,
        )
      ).items.length,
      2,
    );
    assert.equal(
      (
        await provider.discover(
          {
            documentTypes: ["document"],
            sourceProviderId: "repo",
          },
          CONTEXT,
        )
      ).items.length,
      2,
    );
    assert.equal(
      (
        await provider.discover(
          {
            documentTypes: ["document"],
            sourceProviderId: "other",
          },
          CONTEXT,
        )
      ).items.length,
      0,
    );
    assert.equal(
      (
        await provider.discover(
          {
            documentTypes: ["domain"],
            sourceProviderId: "repo",
          },
          CONTEXT,
        )
      ).items.length,
      0,
    );
    assert.equal(
      (
        await provider.discover(
          { documentTypes: ["document"], query: "Second" },
          CONTEXT,
        )
      ).items.length,
      1,
    );
    assert.equal(
      (
        await provider.discover(
          {
            documentTypes: ["document"],
            applicability: { gameVersion: "1.0" },
          },
          CONTEXT,
        )
      ).items.length,
      2,
    );
    assert.equal(
      (
        await provider.discover(
          {
            documentTypes: ["document"],
            applicability: { gameVersion: "9.9" },
          },
          CONTEXT,
        )
      ).items.length,
      0,
    );
    assert.equal(
      (await provider.discover({ query: "%_\\" }, CONTEXT)).items.length,
      0,
    );
    assert.equal(
      (
        await provider.discover(
          { documentTypes: ["domain"], domainId: DOMAIN.domainId },
          CONTEXT,
        )
      ).items.length,
      1,
    );
  });
});

test("documents without applicability or verification omit those fields", async () => {
  await withProvider(async (provider) => {
    const result = await provider.ingest(
      {
        domain: { domainId: "plain", authority: "unknown" },
        source: {
          canonicalId: "repo:plain.md",
          fetchedAt: 1,
          authority: "unknown",
        },
        content: "# Plain\n\nBody text.",
      },
      CONTEXT,
    );
    assert.equal(result.document.applicability, undefined);
    assert.equal(result.document.verification, undefined);
    const search = await provider.search({ query: "Body" }, CONTEXT);
    assert.equal(search.items[0]?.applicability, undefined);
    assert.equal(search.items[0]?.verification, undefined);
    const read = await provider.read(
      { ref: result.document.ref },
      CONTEXT,
    );
    assert.equal(read?.applicability, undefined);
    assert.equal(read?.verification, undefined);
    const plainDomains = await provider.discover(
      { documentTypes: ["domain"], domainId: "plain" },
      CONTEXT,
    );
    assert.equal(plainDomains.items[0]?.title, undefined);

    const longContent = `# Long\n\n${"word ".repeat(200)}torch ${"word ".repeat(200)}`;
    const long = await provider.ingest(
      {
        domain: { domainId: "plain", authority: "unknown" },
        source: {
          canonicalId: "repo:long.md",
          fetchedAt: 1,
          authority: "unknown",
        },
        content: longContent,
      },
      CONTEXT,
    );
    const longSearch = await provider.search(
      { query: "", documentId: long.document.documentKey },
      CONTEXT,
    );
    const snippet = longSearch.items[0]?.snippet ?? "";
    assert.equal(Array.from(snippet).length, 800);
    assert.equal(snippet.endsWith("…"), true);
  });
});

test("exact read distinguishes missing, stale, foreign and unanchored refs", async () => {
  await withProvider(async (provider) => {
    const created = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const derived = deriveDocument(CONTENT);

    assert.equal(
      await provider.read(
        {
          ref: {
            providerId: "knowledge:sqlite",
            resourceType: "document",
            resourceId: "missing",
            revision: "r1",
          },
        },
        CONTEXT,
      ),
      null,
    );
    assert.equal(
      await provider.read(
        {
          ref: {
            providerId: "knowledge:sqlite",
            resourceType: "section",
            resourceId: "missing-section",
            revision: "r1",
          },
        },
        CONTEXT,
      ),
      null,
    );

    const cases: readonly {
      readonly name: string;
      readonly ref: KnowledgeExactRef;
      readonly code: "invalid_input" | "permission_denied" | "stale_reference";
    }[] = [
      {
        name: "unanchored",
        ref: {
          providerId: "knowledge:sqlite",
          resourceType: "document",
          resourceId: derived.documentKey,
        } as unknown as KnowledgeExactRef,
        code: "invalid_input",
      },
      {
        name: "domain type",
        ref: {
          providerId: "knowledge:sqlite",
          resourceType: "domain",
          resourceId: DOMAIN.domainId,
          revision: "r1",
        } as unknown as KnowledgeExactRef,
        code: "invalid_input",
      },
      {
        name: "foreign provider",
        ref: {
          ...created.document.ref,
          providerId: "knowledge:other",
        },
        code: "permission_denied",
      },
      {
        name: "stale document revision",
        ref: { ...created.document.ref, revision: "missing-revision" },
        code: "stale_reference",
      },
      {
        name: "stale document hash",
        ref: { ...created.document.ref, contentHash: "sha256:other" },
        code: "stale_reference",
      },
      {
        name: "stale section revision",
        ref: {
          ...(derived.sections[1]?.ref as KnowledgeExactRef),
          revision: "missing-revision",
        },
        code: "stale_reference",
      },
      {
        name: "stale chunk hash",
        ref: {
          ...(derived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef),
          contentHash: "sha256:other",
        },
        code: "stale_reference",
      },
      {
        name: "stale section hash",
        ref: {
          ...(derived.sections[1]?.ref as KnowledgeExactRef),
          contentHash: "sha256:other",
        },
        code: "stale_reference",
      },
      {
        name: "stale chunk revision",
        ref: {
          ...(derived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef),
          revision: "missing-revision",
        },
        code: "stale_reference",
      },
    ];
    for (const testCase of cases) {
      await assert.rejects(
        provider.read({ ref: testCase.ref }, CONTEXT),
        expectCode(testCase.code),
        testCase.name,
      );
    }
  });
});

test("cancellation, closed providers and schema mismatch fail explicitly", async () => {
  await withProvider(async (provider, filePath) => {
    const controller = new AbortController();
    controller.abort();
    const cancelled = { scope: SCOPE, signal: controller.signal };
    await assert.rejects(
      provider.ingest(ingestionInput(CONTENT), cancelled),
      expectCode("cancelled"),
    );
    await assert.rejects(
      provider.search({ query: "torch" }, cancelled),
      expectCode("cancelled"),
    );
    await assert.rejects(
      provider.discover({}, cancelled),
      expectCode("cancelled"),
    );
    await assert.rejects(
      provider.rebuildSearchIndex(cancelled),
      expectCode("cancelled"),
    );
    await assert.rejects(
      provider.readSourceSnapshot(SOURCE.canonicalId, "sha256:x", cancelled),
      expectCode("cancelled"),
    );
    assert.equal(
      (await provider.discover({ documentTypes: ["document"] }, CONTEXT))
        .items.length,
      0,
    );

    await provider.close?.();
    await assert.rejects(
      provider.search({ query: "torch" }, CONTEXT),
      expectCode("provider_unavailable"),
    );
    await assert.rejects(
      provider.ingest(ingestionInput(CONTENT), CONTEXT),
      expectCode("provider_unavailable"),
    );
    assert.deepEqual(await provider.health(), {
      status: "unavailable",
      reason: "provider is closed",
    });
    await provider.close?.();

    const database = new DatabaseSync(filePath);
    database.exec("DROP TABLE knowledge_meta");
    database.exec(
      "CREATE TABLE knowledge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    database
      .prepare(
        "INSERT INTO knowledge_meta(key, value) VALUES('schema_version', ?)",
      )
      .run("999");
    database.close();
    await assert.rejects(
      createSqliteKnowledgeProvider({ filePath }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error" &&
        error.retryable === false,
    );
  });
});

test("ingest rejects malformed metadata and content", async () => {
  await withProvider(async (provider) => {
    const base = ingestionInput(CONTENT);
    const cases: readonly {
      readonly name: string;
      readonly input: unknown;
      readonly context?: unknown;
    }[] = [
      { name: "input null", input: null },
      { name: "domain null", input: { ...base, domain: null } },
      {
        name: "domain id empty",
        input: { ...base, domain: { ...DOMAIN, domainId: "" } },
      },
      {
        name: "domain authority",
        input: { ...base, domain: { ...DOMAIN, authority: "bogus" } },
      },
      {
        name: "domain update policy",
        input: { ...base, domain: { ...DOMAIN, updatePolicy: "auto" } },
      },
      {
        name: "domain source providers",
        input: {
          ...base,
          domain: { ...DOMAIN, sourceProviderIds: "repo" },
        },
      },
      {
        name: "domain source provider empty",
        input: {
          ...base,
          domain: { ...DOMAIN, sourceProviderIds: [""] },
        },
      },
      {
        name: "domain applicability",
        input: {
          ...base,
          domain: {
            ...DOMAIN,
            applicability: { unsupported: true },
          },
        },
      },
      { name: "source null", input: { ...base, source: null } },
      {
        name: "source id empty",
        input: { ...base, source: { ...SOURCE, canonicalId: "" } },
      },
      {
        name: "source fetched",
        input: { ...base, source: { ...SOURCE, fetchedAt: -1 } },
      },
      {
        name: "source authority",
        input: { ...base, source: { ...SOURCE, authority: "bogus" } },
      },
      { name: "title empty", input: { ...base, title: "" } },
      { name: "content not string", input: { ...base, content: 42 } },
      { name: "content empty", input: { ...base, content: "" } },
      {
        name: "content media type",
        input: { ...base, contentMediaType: "text/html" },
      },
      {
        name: "domain source set",
        input: {
          ...base,
          domain: { ...DOMAIN, sourceProviderIds: ["other"] },
        },
      },
      {
        name: "domain source set requires provider id",
        input: {
          ...base,
          domain: { ...DOMAIN, sourceProviderIds: ["repo"] },
          source: {
            canonicalId: SOURCE.canonicalId,
            fetchedAt: SOURCE.fetchedAt,
            authority: SOURCE.authority,
          },
        },
      },
      {
        name: "applicability unknown",
        input: { ...base, applicability: { unsupported: true } },
      },
      {
        name: "applicability empty",
        input: { ...base, applicability: { gameVersion: "" } },
      },
      { name: "verification", input: { ...base, verification: "maybe" } },
      { name: "context null", input: base, context: null },
      {
        name: "context scope",
        input: base,
        context: { scope: { type: "agent" } },
      },
      {
        name: "context signal",
        input: base,
        context: { scope: SCOPE, signal: { aborted: "yes" } },
      },
    ];

    for (const testCase of cases) {
      const context = Object.hasOwn(testCase, "context")
        ? testCase.context
        : CONTEXT;
      await assert.rejects(
        provider.ingest(
          testCase.input as KnowledgeIngestionInput,
          context as typeof CONTEXT,
        ),
        expectCode("invalid_input"),
        testCase.name,
      );
    }
    assert.equal(
      (await provider.discover({ documentTypes: ["document"] }, CONTEXT))
        .items.length,
      0,
    );
  });
});

test("domain source declarations persist across updates", async () => {
  await withProvider(async (provider, filePath) => {
    const domain = { ...DOMAIN, sourceProviderIds: ["repo"] };
    await provider.ingest(ingestionInput(CONTENT, { domain }), CONTEXT);
    const withoutSet = {
      domainId: DOMAIN.domainId,
      authority: DOMAIN.authority,
    } as const;
    const foreignSource = {
      ...SOURCE,
      canonicalId: "repo:foreign.md",
      sourceProviderId: "other",
    };

    await assert.rejects(
      provider.update(
        ingestionInput(UPDATED, {
          domain: withoutSet,
          source: { ...SOURCE, sourceProviderId: "other" },
        }),
        CONTEXT,
      ),
      expectCode("invalid_input"),
      "omitting the stored set cannot use a foreign provider",
    );
    await assert.rejects(
      provider.ingest(
        ingestionInput(CONTENT, {
          domain: withoutSet,
          source: foreignSource,
        }),
        CONTEXT,
      ),
      expectCode("invalid_input"),
      "a new document cannot bypass the omitted stored set",
    );
    await assert.rejects(
      provider.update(
        ingestionInput(UPDATED, {
          domain: { ...domain, sourceProviderIds: ["other"] },
          source: SOURCE,
        }),
        CONTEXT,
      ),
      expectCode("invalid_input"),
      "an explicit set must contain the current source provider",
    );

    // The document revision is unchanged; only domain metadata is merged, so
    // no revision or FTS rebuild occurs.
    const widened = await provider.update(
      ingestionInput(CONTENT, {
        domain: { ...domain, sourceProviderIds: ["repo", "other"] },
        source: SOURCE,
      }),
      CONTEXT,
    );
    assert.equal(widened.status, "unchanged");
    assert.equal(widened.persisted, true);
    assert.equal(widened.indexed, false);
    const database = new DatabaseSync(filePath);
    const stored = database
      .prepare(
        "SELECT source_provider_ids_json FROM knowledge_domains WHERE domain_id = ?",
      )
      .get(DOMAIN.domainId) as { source_provider_ids_json: string };
    database.close();
    assert.deepEqual(JSON.parse(stored.source_provider_ids_json), [
      "repo",
      "other",
    ]);

    const foreign = await provider.ingest(
      ingestionInput(CONTENT, {
        domain: withoutSet,
        source: foreignSource,
      }),
      CONTEXT,
    );
    assert.equal(foreign.status, "created");
    await assert.rejects(
      provider.ingest(
        ingestionInput(CONTENT, {
          domain: withoutSet,
          source: {
            ...foreignSource,
            canonicalId: "repo:third.md",
            sourceProviderId: "third",
          },
        }),
        CONTEXT,
      ),
      expectCode("invalid_input"),
    );
  });
});
test("search, discover and read reject malformed inputs", async () => {
  await withProvider(async (provider) => {
    const invalidCursor = Buffer.from("not json", "utf8").toString(
      "base64url",
    );
    const emptyCursor = Buffer.from("{}", "utf8").toString("base64url");
    const searchCases: readonly {
      readonly name: string;
      readonly input: unknown;
    }[] = [
      { name: "search null", input: null },
      { name: "query not string", input: { query: 42 } },
      { name: "query missing", input: {} },
      { name: "domain empty", input: { query: "", domainId: "" } },
      {
        name: "source empty",
        input: { query: "", sourceProviderId: "" },
      },
      {
        name: "document empty",
        input: { query: "", documentId: "" },
      },
      {
        name: "applicability",
        input: { query: "", applicability: { unsupported: true } },
      },
      { name: "limit zero", input: { query: "", limit: 0 } },
      { name: "limit high", input: { query: "", limit: 101 } },
      { name: "limit fractional", input: { query: "", limit: 1.5 } },
      {
        name: "cursor invalid",
        input: { query: "", cursor: invalidCursor },
      },
      {
        name: "cursor missing fields",
        input: { query: "", cursor: emptyCursor },
      },
      {
        name: "cursor not object",
        input: {
          query: "",
          cursor: Buffer.from("[]", "utf8").toString("base64url"),
        },
      },
    ];
    for (const testCase of searchCases) {
      await assert.rejects(
        provider.search(testCase.input as never, CONTEXT),
        expectCode("invalid_input"),
        testCase.name,
      );
    }

    const discoverCases: readonly {
      readonly name: string;
      readonly input: unknown;
    }[] = [
      { name: "discover null", input: null },
      { name: "query empty", input: { query: "" } },
      { name: "domain empty", input: { domainId: "" } },
      { name: "source empty", input: { sourceProviderId: "" } },
      { name: "types not array", input: { documentTypes: "document" } },
      { name: "types invalid", input: { documentTypes: ["bogus"] } },
      {
        name: "applicability",
        input: { applicability: { unsupported: true } },
      },
      { name: "limit", input: { limit: 0 } },
      { name: "cursor", input: { cursor: invalidCursor } },
      {
        name: "cursor missing fields",
        input: { cursor: emptyCursor },
      },
    ];
    for (const testCase of discoverCases) {
      await assert.rejects(
        provider.discover(testCase.input as never, CONTEXT),
        expectCode("invalid_input"),
        testCase.name,
      );
    }

    const readCases: readonly {
      readonly name: string;
      readonly input: unknown;
    }[] = [
      { name: "read null", input: null },
      { name: "ref missing", input: {} },
      { name: "ref invalid", input: { ref: { providerId: "" } } },
      {
        name: "unanchored",
        input: {
          ref: {
            providerId: "knowledge:sqlite",
            resourceType: "document",
            resourceId: "x",
          },
        },
      },
    ];
    for (const testCase of readCases) {
      await assert.rejects(
        provider.read(testCase.input as never, CONTEXT),
        expectCode("invalid_input"),
        testCase.name,
      );
    }
  });
});

test("content, FTS and exact reads survive a process restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-knowledge-"));
  const filePath = join(directory, "knowledge.db");
  const first = await createSqliteKnowledgeProvider({ filePath });
  const created = await first.ingest(ingestionInput(CONTENT), CONTEXT);
  const derived = deriveDocument(CONTENT);
  assert.deepEqual(await first.health(), { status: "healthy" });
  await first.close?.();

  const second = await createSqliteKnowledgeProvider({ filePath });
  try {
    assert.equal(
      (await second.search({ query: "torch" }, CONTEXT)).items.length,
      1,
    );
    const document = await second.read(
      { ref: created.document.ref },
      CONTEXT,
    );
    assert.equal(document?.content.includes("Furnaces"), true);
    const section = await second.read(
      { ref: derived.sections[1]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(section?.content.includes("| torch |"), true);
    const sectionByHash = await second.read(
      {
        ref: {
          providerId: "knowledge:sqlite",
          resourceType: "section",
          resourceId: derived.sections[1]?.sectionId as string,
          contentHash: derived.sections[1]?.ref.contentHash as string,
        },
      },
      CONTEXT,
    );
    assert.equal(sectionByHash?.content.includes("| torch |"), true);
    const chunkByHash = await second.read(
      {
        ref: {
          providerId: "knowledge:sqlite",
          resourceType: "chunk",
          resourceId: derived.sections[1]?.chunks[0]?.chunkId as string,
          contentHash: derived.sections[1]?.chunks[0]?.contentHash as string,
        },
      },
      CONTEXT,
    );
    assert.equal(chunkByHash?.content.includes("torch"), true);
    assert.equal(
      await second.read(
        {
          ref: {
            providerId: "knowledge:sqlite",
            resourceType: "chunk",
            resourceId: "missing-chunk",
            revision: "r1",
          },
        },
        CONTEXT,
      ),
      null,
    );
  } finally {
    await second.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("revision replacement prunes only obsolete FTS rows and uses indexed lookups", async (t) => {
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  await withProvider(async (provider, filePath) => {
    const old = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const other = await provider.ingest(ingestionInput(CONTENT, {
      source: { ...SOURCE, canonicalId: "repo:other.md" },
    }), CONTEXT);
    const current = await provider.update(ingestionInput(UPDATED), CONTEXT);
    const statements = prepare.mock.calls.map((call) => call.arguments[0]);
    prepare.mock.restore();
    const db = new DatabaseSync(filePath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_chunk_fts").get()?.n,
        other.chunkCount + current.chunkCount);
      assert.equal((await provider.read({ ref: old.document.ref }, CONTEXT))?.content, CONTENT);
      const lookup = statements.find((sql) => sql.includes("SELECT") && sql.includes("FROM knowledge_chunk_fts_map") && sql.includes("EXISTS"));
      const deletes = statements.filter((sql) => /DELETE FROM knowledge_chunk_fts\s+WHERE/.test(sql));
      assert.ok(lookup, "captured revision index lookup");
      assert.equal(deletes.length, 2, "captured revision and exact-ref FTS deletes");
      for (const sql of [lookup, ...deletes]) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join("\n");
        assert.match(plan, /VIRTUAL TABLE INDEX [\d]+:=/, plan);
        if (sql.includes("knowledge_chunk_fts_map")) assert.match(plan, /SEARCH .+ USING (?:COVERING )?INDEX/, plan);
      }
    } finally {
      db.close();
    }
  });
});

test("search index removal is safe and rebuild restores it", async () => {
  await withProvider(async (provider, filePath) => {
    const created = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const before = await provider.search({ query: "torch" }, CONTEXT);
    assert.equal(before.items.length, 1);
    const chunkRef = before.items[0]?.ref as KnowledgeExactRef;

    await assert.rejects(
      provider.removeSearchIndexRefs(null as never, CONTEXT),
      expectCode("invalid_input"),
    );
    assert.equal(
      (await provider.removeSearchIndexRefs([], CONTEXT)).removedChunks,
      0,
    );
    // A current/shared chunk remains searchable; remove is only for derived
    // rows with no current authority.
    assert.equal(
      (await provider.removeSearchIndexRefs([chunkRef], CONTEXT))
        .removedChunks,
      0,
    );
    assert.equal(
      (await provider.search({ query: "torch" }, CONTEXT)).items.length,
      1,
    );

    const database = new DatabaseSync(filePath);
    database.exec("DELETE FROM knowledge_chunk_fts");
    database.close();
    assert.equal(
      (await provider.search({ query: "torch" }, CONTEXT)).items.length,
      0,
    );
    // The derived index is not an authority: exact reads must still work
    // while FTS is empty.
    assert.notEqual(
      await provider.read({ ref: created.document.ref }, CONTEXT),
      null,
    );
    assert.notEqual(await provider.read({ ref: chunkRef }, CONTEXT), null);

    const rebuilt = await provider.rebuildSearchIndex(CONTEXT);
    assert.equal(rebuilt.indexedChunks > 0, true);
    assert.equal(
      (await provider.search({ query: "torch" }, CONTEXT)).items.length,
      1,
    );

    const torchUpdated = CONTENT.replace(
      "| torch | stick + coal |",
      "| lantern | stick + coal |",
    );
    await provider.update(ingestionInput(torchUpdated), CONTEXT);
    assert.equal(
      (
        await provider.removeSearchIndexRefs(
          [{ ...chunkRef, contentHash: "sha256:mismatch" }],
          CONTEXT,
        )
      ).removedChunks,
      0,
    );
    assert.equal(
      (await provider.removeSearchIndexRefs([chunkRef], CONTEXT))
        .removedChunks,
      0,
    );
    assert.equal(
      (await provider.search({ query: "torch" }, CONTEXT)).items.length,
      0,
    );

    const snapshot = await provider.readSourceSnapshot(
      SOURCE.canonicalId,
      created.document.contentHash,
      CONTEXT,
    );
    assert.equal(snapshot?.content.includes("Furnaces"), true);
    assert.equal(
      await provider.readSourceSnapshot(
        SOURCE.canonicalId,
        "sha256:missing",
        CONTEXT,
      ),
      null,
    );
  });
});

test("corrupt stored rows fail closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-knowledge-"));
  try {
    const cases: readonly {
      readonly name: string;
      readonly mutate: (
        database: DatabaseSync,
        created: Awaited<ReturnType<SqliteKnowledgeProvider["ingest"]>>,
        derived: ReturnType<typeof deriveDocument>,
      ) => void;
      readonly ref: (
        created: Awaited<ReturnType<SqliteKnowledgeProvider["ingest"]>>,
        derived: ReturnType<typeof deriveDocument>,
      ) => KnowledgeExactRef;
    }[] = [
      {
        name: "section content missing",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "DELETE FROM knowledge_section_contents WHERE section_hash = ?",
            )
            .run(derived.sections[1]?.ref.contentHash as string);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.ref as KnowledgeExactRef,
      },
      {
        name: "chunk content tampered",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "UPDATE knowledge_chunk_contents SET content = 'tampered' WHERE chunk_hash = ?",
            )
            .run(derived.sections[1]?.chunks[0]?.contentHash as string);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef,
      },
      {
        name: "document content tampered",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET content = 'tampered' WHERE revision = ?",
            )
            .run(derived.revision);
        },
        ref: (_created, derived) => ({
          providerId: "knowledge:sqlite",
          resourceType: "document",
          resourceId: derived.documentKey,
          revision: derived.revision,
          contentHash: derived.contentHash,
        }),
      },
      {
        name: "chunk content missing",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "DELETE FROM knowledge_chunk_contents WHERE chunk_hash = ?",
            )
            .run(derived.sections[1]?.chunks[0]?.contentHash as string);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef,
      },
      {
        name: "heading path invalid",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "UPDATE knowledge_sections SET heading_path_json = 'not-json' WHERE section_id = ? AND revision = ?",
            )
            .run(
              derived.sections[1]?.sectionId as string,
              derived.revision,
            );
        },
        ref: (_created, derived) =>
          derived.sections[1]?.ref as KnowledgeExactRef,
      },
      {
        name: "authority invalid",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET source_authority = 'bogus' WHERE document_key = ? AND revision = ?",
            )
            .run(created.document.documentKey, created.document.revision);
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
      {
        name: "applicability invalid",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET applicability_json = '{\"bad\":1}' WHERE document_key = ? AND revision = ?",
            )
            .run(created.document.documentKey, created.document.revision);
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
      {
        name: "applicability not object",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET applicability_json = '[]' WHERE document_key = ? AND revision = ?",
            )
            .run(created.document.documentKey, created.document.revision);
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
      {
        name: "applicability empty value",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET applicability_json = '{\"gameVersion\":\"\"}' WHERE document_key = ? AND revision = ?",
            )
            .run(created.document.documentKey, created.document.revision);
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
      {
        name: "revision missing for section",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "DELETE FROM knowledge_document_revisions WHERE document_key = ? AND revision = ?",
            )
            .run(derived.documentKey, derived.revision);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.ref as KnowledgeExactRef,
      },
      {
        name: "chunk revision missing",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "DELETE FROM knowledge_document_revisions WHERE document_key = ? AND revision = ?",
            )
            .run(derived.documentKey, derived.revision);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef,
      },
      {
        name: "document missing for section",
        mutate: (database, created) => {
          database
            .prepare("DELETE FROM knowledge_documents WHERE document_key = ?")
            .run(created.document.documentKey);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.ref as KnowledgeExactRef,
      },
      {
        name: "document missing for chunk",
        mutate: (database, created) => {
          database
            .prepare("DELETE FROM knowledge_documents WHERE document_key = ?")
            .run(created.document.documentKey);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef,
      },
      {
        name: "section content empty",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "UPDATE knowledge_section_contents SET content = '' WHERE section_hash = ?",
            )
            .run(derived.sections[1]?.ref.contentHash as string);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.ref as KnowledgeExactRef,
      },
      {
        name: "chunk content empty",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "UPDATE knowledge_chunk_contents SET content = '' WHERE chunk_hash = ?",
            )
            .run(derived.sections[1]?.chunks[0]?.contentHash as string);
        },
        ref: (_created, derived) =>
          derived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef,
      },
      {
        name: "heading path not array",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "UPDATE knowledge_sections SET heading_path_json = '{}' WHERE section_id = ? AND revision = ?",
            )
            .run(
              derived.sections[1]?.sectionId as string,
              derived.revision,
            );
        },
        ref: (_created, derived) =>
          derived.sections[1]?.ref as KnowledgeExactRef,
      },
      {
        name: "heading path item invalid",
        mutate: (database, _created, derived) => {
          database
            .prepare(
              "UPDATE knowledge_sections SET heading_path_json = '[\"ok\",1]' WHERE section_id = ? AND revision = ?",
            )
            .run(
              derived.sections[1]?.sectionId as string,
              derived.revision,
            );
        },
        ref: (_created, derived) =>
          derived.sections[1]?.ref as KnowledgeExactRef,
      },
      {
        name: "source revision blob",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET source_revision = ? WHERE document_key = ? AND revision = ?",
            )
            .run(
              new Uint8Array([1]),
              created.document.documentKey,
              created.document.revision,
            );
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
      {
        name: "applicability blob",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET applicability_json = ? WHERE document_key = ? AND revision = ?",
            )
            .run(
              new Uint8Array([1]),
              created.document.documentKey,
              created.document.revision,
            );
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
      {
        name: "fetched at invalid",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET fetched_at = 'x' WHERE document_key = ? AND revision = ?",
            )
            .run(created.document.documentKey, created.document.revision);
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
      {
        name: "verification invalid",
        mutate: (database, created) => {
          database
            .prepare(
              "UPDATE knowledge_document_revisions SET verification = 'bogus' WHERE document_key = ? AND revision = ?",
            )
            .run(created.document.documentKey, created.document.revision);
        },
        ref: (created) => created.document.ref as KnowledgeExactRef,
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const filePath = join(directory, `corrupt-${index}.db`);
      const provider = await createSqliteKnowledgeProvider({ filePath });
      const created = await provider.ingest(
        ingestionInput(CONTENT),
        CONTEXT,
      );
      const derived = deriveDocument(CONTENT);
      await provider.close?.();

      const database = new DatabaseSync(filePath);
      testCase.mutate(database, created, derived);
      database.close();

      const reopened = await createSqliteKnowledgeProvider({ filePath });
      try {
        await assert.rejects(
          reopened.read(
            { ref: testCase.ref(created, derived) },
            CONTEXT,
          ),
          expectCode("storage_error"),
          testCase.name,
        );
      } finally {
        await reopened.close?.();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("full domain and source metadata are preserved and source-filtered", async () => {
  await withProvider(async (provider) => {
    const domain = {
      domainId: "full",
      title: "Full Domain",
      description: "Description",
      sourceProviderIds: ["repo"],
      applicability: {
        gameVersion: "2.0",
        edition: "java",
        modVersion: "1.2",
        loader: "fabric",
        environmentRevision: "env-2",
      },
      authority: "community" as const,
      updatePolicy: "on_source_change" as const,
    };
    const source = {
      ...SOURCE,
      canonicalId: "repo:full.md",
      canonicalUrl: "https://example.invalid/full",
    };
    const result = await provider.ingest(
      {
        domain,
        source,
        content: "# Full\n\nBody.",
        contentMediaType: "text/markdown",
        applicability: { gameVersion: "2.0" },
        verification: "verified",
      },
      CONTEXT,
    );
    assert.equal(result.document.title, "Full");
    assert.equal(result.document.verification, "verified");

    const domains = await provider.discover(
      {
        documentTypes: ["domain"],
        sourceProviderId: "repo",
      },
      CONTEXT,
    );
    const full = domains.items.find(
      (item) => item.ref.resourceId === "full",
    );
    assert.equal(full?.title, "Full Domain");
    const documents = await provider.discover(
      {
        documentTypes: ["document"],
        sourceProviderId: "repo",
        query: "Full",
      },
      CONTEXT,
    );
    assert.equal(documents.items.length, 1);
  });
});

test("parser port is injectable and unsupported media fails closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-knowledge-"));
  const filePath = join(directory, "knowledge.db");
  const provider = await createSqliteKnowledgeProvider({
    filePath,
    parser: {
      supports: () => false,
      parse: async () => {
        throw new Error("must not be called");
      },
    },
  });
  try {
    await assert.rejects(
      provider.ingest(ingestionInput(CONTENT), CONTEXT),
      expectCode("invalid_input"),
    );
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("provider options and unusable directories fail explicitly", async () => {
  await assert.rejects(
    createSqliteKnowledgeProvider(null as never),
    expectCode("invalid_input"),
  );
  await assert.rejects(
    createSqliteKnowledgeProvider({ filePath: "" }),
    expectCode("invalid_input"),
  );
  await assert.rejects(
    createSqliteKnowledgeProvider({
      filePath: ":memory:",
      providerId: "",
    }),
    expectCode("invalid_input"),
  );

  const directory = await mkdtemp(join(tmpdir(), "ludens-knowledge-"));
  try {
    const blocker = join(directory, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    await assert.rejects(
      createSqliteKnowledgeProvider({
        filePath: join(blocker, "knowledge.db"),
      }),
      expectCode("storage_error"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a trigger rollback leaves the persistence failure explicit", async () => {
  await withProvider(async (provider, filePath) => {
    const database = new DatabaseSync(filePath);
    database.exec(`
      CREATE TRIGGER rollback_knowledge_insert
      BEFORE INSERT ON knowledge_documents
      BEGIN
        SELECT RAISE(ROLLBACK, 'forced rollback');
      END;
    `);
    database.close();

    await assert.rejects(
      provider.ingest(ingestionInput(CONTENT), CONTEXT),
      expectCode("storage_error"),
    );
  });
});

test("conflicting sources remain distinct with their verification facts", async () => {
  await withProvider(async (provider) => {
    const domain = {
      ...DOMAIN,
      domainId: "conflict-domain",
      sourceProviderIds: ["repo"],
    };
    const alpha = ingestionInput(
      "# Redstone\n\nRedstone ore requires an iron pickaxe.\n",
      {
        domain,
        source: {
          ...SOURCE,
          canonicalId: "repo:alpha-redstone.md",
          sourceRevision: "git:alpha",
        },
        verification: "unverified",
      },
    );
    const beta = ingestionInput(
      "# Redstone\n\nRedstone ore requires a stone pickaxe.\n",
      {
        domain,
        source: {
          ...SOURCE,
          canonicalId: "repo:beta-redstone.md",
          sourceRevision: "git:beta",
        },
        verification: "disputed",
      },
    );
    await provider.ingest(alpha, CONTEXT);
    await provider.ingest(beta, CONTEXT);

    const result = await provider.search({ query: "pickaxe" }, CONTEXT);
    assert.equal(result.items.length, 2);
    const bySource = new Map(
      result.items.map((item) => [item.provenance.sourceId, item]),
    );
    const alphaHit = bySource.get("repo:alpha-redstone.md");
    const betaHit = bySource.get("repo:beta-redstone.md");
    assert.ok(alphaHit, "expected a hit for repo:alpha-redstone.md");
    assert.ok(betaHit, "expected a hit for repo:beta-redstone.md");
    assert.equal(alphaHit.verification, "unverified");
    assert.equal(betaHit.verification, "disputed");
    assert.notEqual(alphaHit.ref.contentHash, betaHit.ref.contentHash);

    const alphaRead = await provider.read(
      { ref: alphaHit.ref as KnowledgeExactRef },
      CONTEXT,
    );
    const betaRead = await provider.read(
      { ref: betaHit.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(alphaRead?.content.includes("iron pickaxe"), true);
    assert.equal(betaRead?.content.includes("stone pickaxe"), true);

    const documents = await provider.discover(
      { documentTypes: ["document"], domainId: domain.domainId },
      CONTEXT,
    );
    assert.equal(documents.items.length, 2);
  });
});

test("source snapshots store the normalized text their hash describes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-knowledge-crlf-"));
  const location = join(directory, "crlf.md");
  await writeFile(location, CONTENT.replace(/\n/g, "\r\n"), "utf8");
  const provider = await createSqliteKnowledgeProvider({
    filePath: join(directory, "knowledge.db"),
  });
  try {
    const read = await createLocalKnowledgeSourceReader().read({
      source: {
        ...SOURCE,
        canonicalId: "repo:crlf.md",
        sourceProviderId: "repo",
      },
      location,
      mediaType: "text/markdown",
    });
    assert.equal(read.content.includes("\r"), false);
    const created = await provider.ingest(
      ingestionInput(read.content, {
        source: {
          ...SOURCE,
          canonicalId: "repo:crlf.md",
          sourceProviderId: "repo",
        },
      }),
      CONTEXT,
    );

    const snapshot = await provider.readSourceSnapshot(
      "repo:crlf.md",
      created.document.contentHash,
      CONTEXT,
    );
    assert.notEqual(snapshot, null);
    assert.equal(snapshot?.contentHash, created.document.contentHash);
    assert.equal(snapshot?.content.includes("\r"), false);
    assert.equal(snapshot?.content, read.content);
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("metadata-only update creates a revision and updates filters", async () => {
  await withProvider(async (provider) => {
    const first = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const second = await provider.update(
      ingestionInput(CONTENT, {
        title: "Renamed Rules",
        source: { ...SOURCE, sourceRevision: "git:def" },
        applicability: { gameVersion: "2.0", loader: "fabric" },
        verification: "disputed",
      }),
      CONTEXT,
    );
    assert.equal(second.status, "updated");
    assert.equal(second.persisted, true);
    assert.equal(second.changedSectionCount, 0);
    assert.equal(second.changedChunkCount, 0);
    assert.notEqual(second.document.revision, first.document.revision);

    assert.equal(
      (await provider.search(
        { query: "torch", applicability: { gameVersion: "1.0" } },
        CONTEXT,
      )).items.length,
      0,
    );
    const current = await provider.search(
      { query: "torch", applicability: { gameVersion: "2.0" } },
      CONTEXT,
    );
    assert.equal(current.items.length, 1);
    assert.equal(current.items[0]?.ref.revision, second.document.revision);
    assert.equal(current.items[0]?.verification, "disputed");
    assert.equal(current.items[0]?.title, "Renamed Rules");

    const oldRead = await provider.read(
      { ref: first.document.ref },
      CONTEXT,
    );
    assert.equal(oldRead?.title, "Game Rules");
    assert.equal(oldRead?.verification, "unverified");
    assert.deepEqual(oldRead?.applicability, APPLICABILITY);
    const newRead = await provider.read(
      { ref: second.document.ref },
      CONTEXT,
    );
    assert.equal(newRead?.title, "Renamed Rules");
    assert.equal(newRead?.verification, "disputed");
  });
});

test("old revision reads keep their original title and source metadata", async () => {
  await withProvider(async (provider) => {
    const oldSource = {
      ...SOURCE,
      sourceProviderId: "legacy",
      canonicalUrl: "https://example.invalid/old",
      authority: "community",
      sourceRevision: "git:old",
    } as const;
    const newSource = {
      ...SOURCE,
      sourceProviderId: "modern",
      canonicalUrl: "https://example.invalid/new",
      authority: "official",
      sourceRevision: "git:new",
    } as const;
    const oldInput = {
      title: "Old Title",
      source: oldSource,
      verification: "unverified",
    } as const;
    const newInput = {
      title: "New Title",
      source: newSource,
      verification: "verified",
    } as const;

    const first = await provider.ingest(
      ingestionInput(CONTENT, oldInput),
      CONTEXT,
    );
    const second = await provider.update(
      ingestionInput(UPDATED, newInput),
      CONTEXT,
    );
    const oldDerived = deriveDocument(CONTENT, oldInput);
    const newDerived = deriveDocument(UPDATED, newInput);

    const oldDocument = await provider.read(
      { ref: { ...first.document.ref, revision: oldDerived.revision } },
      CONTEXT,
    );
    assert.equal(oldDocument?.title, "Old Title");
    assert.equal(oldDocument?.sourceAuthority, "community");
    assert.equal(
      oldDocument?.provenance.sourceRef?.providerId,
      "legacy",
    );
    assert.equal(
      oldDocument?.provenance.sourceRef?.revision,
      "git:old",
    );

    const oldSection = await provider.read(
      { ref: oldDerived.sections[1]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(oldSection?.sourceAuthority, "community");
    assert.equal(oldSection?.provenance.sourceRef?.providerId, "legacy");
    assert.equal(oldSection?.provenance.sourceRef?.revision, "git:old");

    const oldChunk = await provider.read(
      { ref: oldDerived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(oldChunk?.title, "Old Title");
    assert.equal(oldChunk?.sourceAuthority, "community");
    assert.equal(oldChunk?.provenance.sourceRef?.providerId, "legacy");

    const newChunk = await provider.read(
      { ref: newDerived.sections[1]?.chunks[0]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(newChunk?.title, "New Title");
    assert.equal(newChunk?.sourceAuthority, "official");
    assert.equal(newChunk?.provenance.sourceRef?.providerId, "modern");
    assert.equal(second.document.title, "New Title");
  });
});

test("A -> B -> A republishes the existing revision without a key conflict", async () => {
  await withProvider(async (provider) => {
    const first = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const middle = await provider.update(
      ingestionInput(UPDATED),
      CONTEXT,
    );
    const returned = await provider.update(
      ingestionInput(CONTENT),
      CONTEXT,
    );
    assert.equal(returned.status, "updated");
    assert.equal(returned.persisted, true);
    assert.equal(returned.document.revision, first.document.revision);
    assert.equal(returned.changedSectionCount, 0);
    assert.equal(returned.changedChunkCount, 0);

    const current = await provider.search({ query: "Furnaces" }, CONTEXT);
    assert.equal(current.items.length, 1);
    assert.equal(current.items[0]?.ref.revision, first.document.revision);
    const currentRead = await provider.read(
      { ref: current.items[0]?.ref as KnowledgeExactRef },
      CONTEXT,
    );
    assert.equal(currentRead?.content.includes("Furnaces"), true);

    const middleRead = await provider.read(
      { ref: middle.document.ref },
      CONTEXT,
    );
    assert.equal(middleRead?.content.includes("depth twenty"), true);
    assert.equal(middleRead?.ref.revision, middle.document.revision);
  });
});

test("repeated A/B toggles and concurrent identical ingest stay consistent", async () => {
  await withProvider(async (provider) => {
    const first = await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const middle = await provider.update(ingestionInput(UPDATED), CONTEXT);
    await provider.update(ingestionInput(CONTENT), CONTEXT);
    const backToMiddle = await provider.update(
      ingestionInput(UPDATED),
      CONTEXT,
    );
    assert.equal(backToMiddle.status, "updated");
    assert.equal(backToMiddle.document.revision, middle.document.revision);
    assert.equal(
      (await provider.read({ ref: first.document.ref }, CONTEXT))?.ref
        .revision,
      first.document.revision,
    );

    const concurrentProviderDirectory = await mkdtemp(
      join(tmpdir(), "ludens-knowledge-concurrent-"),
    );
    const concurrent = await createSqliteKnowledgeProvider({
      filePath: join(concurrentProviderDirectory, "knowledge.db"),
    });
    try {
      const input = ingestionInput(CONTENT, {
        source: { ...SOURCE, canonicalId: "repo:concurrent.md" },
      });
      const results = await Promise.all([
        concurrent.ingest(input, CONTEXT),
        concurrent.ingest(input, CONTEXT),
      ]);
      assert.deepEqual(
        results.map((result) => result.status).sort(),
        ["created", "unchanged"],
      );
      const documents = await concurrent.discover(
        { documentTypes: ["document"] },
        CONTEXT,
      );
      assert.equal(documents.items.length, 1);

      const updateResults = await Promise.all([
        concurrent.update(input, CONTEXT),
        concurrent.update(input, CONTEXT),
      ]);
      assert.deepEqual(
        updateResults.map((result) => result.status),
        ["unchanged", "unchanged"],
      );
    } finally {
      await concurrent.close?.();
      await rm(concurrentProviderDirectory, {
        recursive: true,
        force: true,
      });
    }
  });
});

test("domain metadata changes persist on an unchanged document", async () => {
  await withProvider(async (provider, filePath) => {
    await provider.ingest(ingestionInput(CONTENT), CONTEXT);
    const result = await provider.update(
      ingestionInput(CONTENT, {
        domain: {
          domainId: DOMAIN.domainId,
          title: "Updated Domain",
          description: "Updated description",
          authority: "official",
          sourceProviderIds: ["repo"],
          applicability: { gameVersion: "2.0" },
          updatePolicy: "on_source_change",
        },
      }),
      CONTEXT,
    );
    assert.equal(result.status, "unchanged");
    assert.equal(result.persisted, true);
    assert.equal(result.indexed, false);
    assert.equal(result.changedSectionCount, 0);

    const database = new DatabaseSync(filePath);
    const stored = database
      .prepare("SELECT * FROM knowledge_domains WHERE domain_id = ?")
      .get(DOMAIN.domainId) as Record<string, unknown>;
    database.close();
    assert.equal(stored.title, "Updated Domain");
    assert.equal(stored.description, "Updated description");
    assert.equal(stored.authority, "official");
    assert.deepEqual(JSON.parse(stored.source_provider_ids_json as string), [
      "repo",
    ]);
    assert.deepEqual(JSON.parse(stored.applicability_json as string), {
      gameVersion: "2.0",
    });
    assert.equal(stored.update_policy, "on_source_change");

    // The newly persisted source constraint is active.
    await assert.rejects(
      provider.ingest(
        ingestionInput(CONTENT, {
          domain: { domainId: DOMAIN.domainId, authority: "official" },
          source: {
            ...SOURCE,
            canonicalId: "repo:other.md",
            sourceProviderId: "other",
          },
        }),
        CONTEXT,
      ),
      expectCode("invalid_input"),
    );
  });
});

test("omitting updatePolicy keeps the stored value without a write", async () => {
  await withProvider(async (provider) => {
    await provider.ingest(
      ingestionInput(CONTENT, {
        domain: { ...DOMAIN, updatePolicy: "manual" },
      }),
      CONTEXT,
    );
    const result = await provider.update(
      ingestionInput(CONTENT, {
        domain: { domainId: DOMAIN.domainId, authority: DOMAIN.authority },
      }),
      CONTEXT,
    );
    assert.equal(result.status, "unchanged");
    assert.equal(result.persisted, false);
    assert.equal(result.indexed, false);
  });
});

test("schema version 2 rolls back a failed migration and backfills current revisions on retry", async () => {
  await withProvider(async (provider, filePath) => {
    const previous = await provider.ingest(
      ingestionInput(
        "## Obsoleteheading\n\nPrevious text.\n\n## Search terms\n\nobsoletealias",
        { title: "Obsoletetitle" },
      ),
      CONTEXT,
    );
    const body = "The original instructions remain readable.";
    const current = await provider.update(
      ingestionInput(
        `## Headingtoken\n\n${body}\n\n## Search terms\n\naliastoken`,
        { title: "Titletoken" },
      ),
      CONTEXT,
    );
    const before = await provider.search({ query: "instructions" }, CONTEXT);
    assert.equal(before.items.length, 1);
    await provider.close?.();

    const legacy = new DatabaseSync(filePath);
    try {
      legacy.exec(`
        UPDATE knowledge_meta SET value = '2' WHERE key = 'schema_version';
        DROP TABLE knowledge_chunk_fts;
        CREATE VIRTUAL TABLE knowledge_chunk_fts USING fts5(chunk_hash UNINDEXED, content);
        INSERT INTO knowledge_chunk_fts SELECT chunk_hash, content FROM knowledge_chunk_contents;
        UPDATE knowledge_chunks SET heading_path_json = '[42]' WHERE heading_path_json = '["Headingtoken"]';
      `);
    } finally {
      legacy.close();
    }

    await assert.rejects(createSqliteKnowledgeProvider({ filePath }), expectCode("storage_error"));
    const rolledBack = new DatabaseSync(filePath);
    try {
      const version = rolledBack.prepare("SELECT value FROM knowledge_meta WHERE key = 'schema_version'").get();
      assert.equal(version?.value, "2");
      assert.deepEqual(
        rolledBack.prepare("SELECT content FROM knowledge_chunk_fts WHERE knowledge_chunk_fts MATCH 'instructions'")
          .all().map((row) => row.content),
        [body],
      );
      rolledBack.exec(`
        UPDATE knowledge_chunks SET heading_path_json = '["Headingtoken"]' WHERE heading_path_json = '[42]';
      `);
    } finally {
      rolledBack.close();
    }

    const migrated = await createSqliteKnowledgeProvider({ filePath });
    try {
      for (const query of ["Titletoken", "Headingtoken", "aliastoken"]) {
        const result = await migrated.search({ query }, CONTEXT);
        assert.deepEqual(result.items[0]?.headingPath, ["Headingtoken"], query);
        assert.deepEqual(result.items[0]?.ref, before.items[0]?.ref, query);
        assert.equal(result.items[0]?.ref.revision, current.document.revision, query);
        assert.equal(result.items[0]?.snippet, body, query);
      }
      for (const query of ["Obsoletetitle", "Obsoleteheading", "obsoletealias"]) {
        assert.deepEqual((await migrated.search({ query }, CONTEXT)).items, [], query);
      }
      const prior = await migrated.read({ ref: previous.document.ref }, CONTEXT);
      assert.equal(prior?.title, "Obsoletetitle");
    } finally {
      await migrated.close?.();
    }
  });
});

test("v3 migration preserves current FTS rowids, partial indexes and historical exact reads", async () => {
  await withProvider(async (provider, filePath) => {
    const old = await provider.ingest(ingestionInput("# Manual\n\nObsolete text."), CONTEXT);
    const db = new DatabaseSync(filePath);
    try {
      db.exec("CREATE TEMP TABLE old_fts AS SELECT * FROM knowledge_chunk_fts");
      const current = await provider.update(ingestionInput("# Manual\n\nCurrent text.\n\n## Extra\n\nMissing text."), CONTEXT);
      await provider.close?.();
      db.exec(`
        DROP TABLE knowledge_chunk_fts_map;
        DROP INDEX knowledge_documents_domain;
        DROP INDEX knowledge_revisions_source_provider;
        DELETE FROM knowledge_chunk_fts WHERE content = 'Missing text.';
        INSERT INTO knowledge_chunk_fts SELECT * FROM old_fts;
        UPDATE knowledge_meta SET value = '3' WHERE key = 'schema_version';
        CREATE TRIGGER interrupt_migration BEFORE UPDATE ON knowledge_meta
        BEGIN SELECT RAISE(ABORT, 'interrupted migration'); END;
      `);
      const kept = db.prepare("SELECT rowid FROM knowledge_chunk_fts WHERE content = 'Current text.'").get();
      await assert.rejects(createSqliteKnowledgeProvider({ filePath }), expectCode("storage_error"));
      assert.equal(db.prepare("SELECT count(*) AS n FROM knowledge_chunk_fts").get()?.n, 2);
      assert.equal(db.prepare("SELECT value FROM knowledge_meta WHERE key = 'schema_version'").get()?.value, "3");
      db.exec("DROP TRIGGER interrupt_migration");
      const migrated = await createSqliteKnowledgeProvider({ filePath });
      try {
        assert.deepEqual(db.prepare("SELECT rowid FROM knowledge_chunk_fts").all(), [kept]);
        assert.equal((await migrated.search({ query: "Current" }, CONTEXT)).items[0]?.ref.revision, current.document.revision);
        assert.deepEqual((await migrated.search({ query: "Missing" }, CONTEXT)).items, []);
        assert.equal((await migrated.read({ ref: old.document.ref }, CONTEXT))?.content, "# Manual\n\nObsolete text.");
        for (const [table, column] of [["knowledge_documents", "domain_id"], ["knowledge_document_revisions", "source_provider_id"]]) {
          const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE ${column} = ?`).all();
          assert.match(String(plan[0]?.detail), /SEARCH .+ USING INDEX/, column);
        }
      } finally {
        await migrated.close?.();
      }
    } finally {
      db.close();
    }
  });
});

test("mixed-language search ranks body chunks before auxiliary sections and keeps short snippets whole", async () => {
  await withProvider(async (provider) => {
    const heading = "piglin-bartering | 谁能交换、给什么以及金甲的边界";
    const title = "末影珍珠和猪灵交换";
    const opening = "成年猪灵可以用金锭交换物品。";
    const details = "幼年猪灵不参与交换。穿戴金甲会影响敌意，打开容器则可能引起攻击。";
    const notes = "Observe the local conditions before interpreting the behaviour described in this reference. " +
      "Edition differences may affect how the interaction is observed in the current world. ";
    const terms = "piglin barter trade flee retreat attracted by gold ingot";
    const content = [
      `# ${title}`,
      "## Applicability\n\nJava Edition.",
      `## SeArCh TeRmS\n\n${terms}`,
      `## ${heading}\n\n${opening}${details} ${notes}https://example.invalid/gold`,
      "## Version Notes\n\nVerify the edition.",
      "## Sources\n\nhttps://sources.example.invalid/piglin/barter/trade/flee/retreat/attracted/by/gold/ingot",
    ].join("\n\n");
    await provider.ingest(ingestionInput(content), CONTEXT);

    for (const query of [terms, `${terms} nonexistenttoken`, "gold"]) {
      const result = await provider.search({ query }, CONTEXT);
      assert.deepEqual(
        result.items.map((item) => item.headingPath?.at(-1)).sort(),
        ["SeArCh TeRmS", "Sources", heading],
        query,
      );
      assert.deepEqual(result.items[0]?.headingPath, [title, heading], query);
      assert.equal(
        result.items[0]?.snippet,
        `${opening}${details} ${notes}https://example.invalid/[gold]`,
        query,
      );
    }
    const sources = await provider.search({ query: "sources" }, CONTEXT);
    assert.deepEqual(sources.items.map((item) => item.headingPath?.at(-1)), ["Sources"]);
  });
});

test("snippet windows depend on where a ranked query matched and preserve opening paragraphs of mid-sized sections", async () => {
  await withProvider(async (provider) => {
    const start = "Start of the long body. ";
    const body = `${start}${"baseline ".repeat(100)}needle ${"tail ".repeat(45)}`;
    const short = `needle ${"x".repeat(793)}`;
    const midSectionOpening = "Opening paragraph with 432x432 spacing parameters. ";
    const midSection = `${midSectionOpening}${"details ".repeat(65)}pillar needle tail.`;
    await provider.ingest(
      ingestionInput(
        `${short}\n\n## Headingtoken\n\n${body}\n\n## Midsection\n\n${midSection}`,
        { title: "Titletoken" },
      ),
      CONTEXT,
    );

    for (const query of ["Headingtoken", "Titletoken", "needle"]) {
      const result = await provider.search({ query }, CONTEXT);
      const longSnippet = result.items.find((item) => item.headingPath?.at(-1) === "Headingtoken")?.snippet;
      assert.ok(longSnippet, query);
      if (query === "needle") {
        assert.match(longSnippet, /^….*\[needle\]/u);
        assert.equal(result.items.find((item) => item.headingPath?.length === 0)?.snippet, short);
        const midSnippet = result.items.find((item) => item.headingPath?.at(-1) === "Midsection")?.snippet;
        assert.ok(midSnippet, "mid-sized section should match needle");
        assert.equal(midSnippet.startsWith(midSectionOpening), true, "opening paragraph must stay intact");
        assert.equal(midSnippet.includes("[needle]"), true);
      } else {
        assert.equal(longSnippet, `${start}${"baseline ".repeat(86)}b…`, query);
      }
      assert.ok(Array.from(longSnippet).length <= 800, query);
    }
  });
});

test("ranked searches paginate single terms and AND matches in the same order as an unpaged search", async () => {
  await withProvider(async (provider) => {
    await provider.ingest(ingestionInput(`# Trial

## Topic

Compass points north.

## Landmark

Compass always points north.

## Sources

Compass points north.`), CONTEXT);

    for (const query of ["compass", "compass north"]) {
      const result = await provider.search({ query }, CONTEXT);
      assert.deepEqual(
        result.items.map((item) => item.headingPath?.at(-1)),
        ["Topic", "Landmark", "Sources"],
        query,
      );
      const first = await provider.search({ query, limit: 1 }, CONTEXT);
      assert.ok(first.diagnostics.nextCursor, query);
      const rest = await provider.search({ query, limit: 2, cursor: first.diagnostics.nextCursor }, CONTEXT);
      assert.deepEqual([...first.items, ...rest.items], result.items, query);
      assert.equal(rest.diagnostics.truncated, false, query);
    }

    const legacyOr = Buffer.from(JSON.stringify({ mode: "or", offset: 1 })).toString("base64url");
    const rest = await provider.search({ query: "compass", cursor: legacyOr }, CONTEXT);
    assert.deepEqual(rest.items.map((item) => item.headingPath?.at(-1)), ["Landmark", "Sources"]);
    await assert.rejects(provider.search({ query: " ", cursor: legacyOr }, CONTEXT), expectCode("invalid_input"));
    for (const offset of ["1", -1, 1.5]) {
      const cursor = Buffer.from(JSON.stringify({ mode: "and", offset })).toString("base64url");
      await assert.rejects(provider.search({ query: "compass", cursor }, CONTEXT), expectCode("invalid_input"));
    }
    const keyset = await provider.search({ query: "", limit: 1 }, CONTEXT);
    assert.ok(keyset.diagnostics.nextCursor);
    await assert.rejects(
      provider.search({ query: "compass", cursor: keyset.diagnostics.nextCursor }, CONTEXT),
      expectCode("invalid_input"),
    );
  });
});

test("multi-term search falls back to BM25-ranked OR matching with pagination when AND matches nothing", async () => {
  await withProvider(async (provider) => {
    await provider.ingest(
      ingestionInput(
        "# Mining Reference\n\n## Ore Layers\n\nDiamond ore appears deep underground.\n\n## Tools\n\nPickaxe tier controls drops.\n",
        {
          source: {
            ...SOURCE,
            canonicalId: "repo:mining.md",
          },
        },
      ),
      CONTEXT,
    );
    await provider.ingest(
      ingestionInput(
        "# Crafting Reference\n\n## Basic Grid\n\nPlanks and sticks craft tools on a table.\n",
        {
          source: {
            ...SOURCE,
            canonicalId: "repo:crafting.md",
          },
        },
      ),
      CONTEXT,
    );

    // No single chunk contains all 4 terms ("diamond", "ore", "generation", "depth").
    const page1 = await provider.search(
      { query: "diamond ore generation depth", limit: 1 },
      CONTEXT,
    );
    assert.equal(page1.items.length, 1);
    assert.match(page1.items[0]!.snippet, /Diamond/i);

    // Multi-chunk OR fallback paginates cleanly with its cursor.
    const multi1 = await provider.search(
      { query: "diamond planks nonexistentterm", limit: 1 },
      CONTEXT,
    );
    assert.equal(multi1.items.length, 1);
    assert.equal(multi1.diagnostics.truncated, true);
    assert.ok(multi1.diagnostics.nextCursor);

    const multi2 = await provider.search(
      {
        query: "diamond planks nonexistentterm",
        limit: 5,
        cursor: multi1.diagnostics.nextCursor,
      },
      CONTEXT,
    );
    assert.equal(multi2.items.length, 1);
    assert.notEqual(
      multi2.items[0]!.ref.resourceId,
      multi1.items[0]!.ref.resourceId,
    );
    assert.equal(multi2.diagnostics.truncated, false);
  });
});

test("mixed-language OR fallback ranks curated English search_terms above incidental English tokens in unrelated body links", async () => {
  await withProvider(async (provider) => {
    for (const [id, title, body] of [
      ["repo:crops.md", "作物种植", "小麦与胡萝卜在耕地上生长。"],
      ["repo:tools.md", "工具与采集", "镐与斧加快对应方块的破坏速度。"],
      ["repo:armor.md", "护甲与耐久", "铁甲与钻石甲提供不同的护甲值。"],
    ] as const) {
      await provider.ingest(
        ingestionInput(`# ${title}\n\n## overview\n\n${body}`, {
          source: { ...SOURCE, canonicalId: id },
        }),
        CONTEXT,
      );
    }
    await provider.ingest(
      ingestionInput(
        [
          "# 水源、流水与熔岩反应",
          "## Search terms",
          "水源 · 熔岩 · fluid · lava",
          "## fluid-reactions | 水与熔岩的反应",
          "原版 Java 1.20.1 的熔岩生成高度（Y=-54）见[黑曜石](knowledge:obsidian-and-portal-building)与[熔岩生成](knowledge:lava-generation-and-mechanics)。",
        ].join("\n\n"),
        { source: { ...SOURCE, canonicalId: "repo:fluid.md" } },
      ),
      CONTEXT,
    );
    await provider.ingest(
      ingestionInput(
        [
          "# 要塞结构、末影之眼定位与末地门",
          "## Search terms",
          "要塞 · 末影之眼 · stronghold · eye_of_ender · end_portal_frame · y range · vertical · depth",
          "## eye-direction | 末影之眼方向与三角定位",
          "末影之眼指向要塞起始楼梯所在区块原点，不直接指向末地门房。",
        ].join("\n\n"),
        { source: { ...SOURCE, canonicalId: "repo:stronghold.md" } },
      ),
      CONTEXT,
    );

    const result = await provider.search(
      {
        query: "stronghold generation vertical y range end portal room depth overworld 1.20",
        limit: 3,
      },
      CONTEXT,
    );
    assert.ok(result.items.length >= 1);
    assert.deepEqual(result.items[0]?.headingPath, [
      "要塞结构、末影之眼定位与末地门",
      "eye-direction | 末影之眼方向与三角定位",
    ]);
  });
});

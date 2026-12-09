import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseContextEntry } from "@ludensagent/core/context/validation.ts";
import {
  createKnowledgeContextPort,
} from "@ludensagent/core/extensions/knowledge-context-adapter.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type {
  KnowledgeSourceIdentity,
} from "@ludensagent/cognitive-resources/knowledge";
import {
  createLocalKnowledgeSourceReader,
} from "@ludensagent/cognitive-resources/knowledge-local-source";
import {
  createSqliteKnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge-sqlite";

// End-to-end L5.2 acceptance: a real repository document, the SQLite/FTS
// provider, and the existing Core P3 KnowledgePort adapter. The adapter only
// projects bounded snippets and exact reads; it does not create active
// context, tasks, or executions.
const DOCUMENT_PATH = join(
  import.meta.dirname,
  "../../../../docs/architecture/l5-cognitive-information-resources.md",
);
const SCOPE: ResourceScope = { type: "agent", agentId: "agent:knowledge-e2e" };
const CONTEXT = { scope: SCOPE };
const SOURCE: KnowledgeSourceIdentity = {
  canonicalId: "repo:docs/architecture/l5-cognitive-information-resources.md",
  sourceProviderId: "repo",
  sourceRevision: "git:v3.0",
  fetchedAt: 1_000,
  authority: "official",
};

test("real knowledge projects bounded snippets and exact reads through P3", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-p3-knowledge-"));
  const provider = await createSqliteKnowledgeProvider({
    filePath: join(directory, "knowledge.db"),
  });
  try {
    const source = await createLocalKnowledgeSourceReader().read({
      source: SOURCE,
      location: DOCUMENT_PATH,
      mediaType: "text/markdown",
    });
    const created = await provider.ingest(
      {
        domain: {
          domainId: "repo-architecture",
          title: "Ludens Architecture",
          authority: "official",
          sourceProviderIds: ["repo"],
        },
        source: SOURCE,
        content: source.content,
        verification: "verified",
      },
      CONTEXT,
    );
    assert.equal(created.status, "created");

    const port = createKnowledgeContextPort({
      provider,
      scope: SCOPE,
      actorId: "agent:knowledge-e2e",
    });
    const result = await port.search({ query: "Cognitive", limit: 5 });
    assert.equal(result.entries.length > 0, true);
    assert.equal(result.references.length, result.entries.length);

    const entries = result.entries.map((raw) =>
      parseContextEntry(raw, "knowledge entry"),
    );
    for (const entry of entries) {
      assert.equal(entry.type, "knowledge");
      assert.equal(entry.source, "knowledge");
      assert.equal(entry.provenance, "source");
      // Bounded snippet, not the whole document.
      assert.equal(entry.content.length <= 400, true);
      assert.equal(entry.content.length < source.content.length, true);
      const resourceRef = entry.metadata?.resourceRef as {
        readonly contentHash?: string;
        readonly revision?: string;
      };
      assert.equal(resourceRef.contentHash?.startsWith("sha256:"), true);
      assert.equal(resourceRef.revision?.startsWith("sha256:"), true);
      assert.equal(entry.contentHash, resourceRef.contentHash);
      assert.deepEqual(entry.references, [entry.id]);
    }

    const entry = entries[0];
    assert.notEqual(entry, undefined);
    const read = await port.read(entry!.id);
    assert.notEqual(read, null);
    assert.equal(read?.id, entry?.id);
    assert.equal(read?.contentHash, entry?.contentHash);
    assert.equal(read?.sourceVersion, entry?.sourceVersion);
    // Exact read returns the full anchored chunk, not a re-search snippet.
    assert.equal((read?.content.length ?? 0) >= (entry?.content.length ?? 0), true);

    await assert.rejects(
      async () => port.read("not-a-resource-identity"),
      (error: unknown) =>
        error instanceof ExtensionError && error.code === "invalid_input",
    );

    // P3 projection and exact reads do not ingest or mutate the store.
    const documents = await provider.discover(
      { documentTypes: ["document"] },
      CONTEXT,
    );
    assert.equal(documents.items.length, 1);
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

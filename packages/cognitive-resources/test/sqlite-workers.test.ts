import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import { createWorkerSqliteKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge-sqlite";
import { createWorkerSqliteMemoryProvider } from "@ludensagent/cognitive-resources/memory-sqlite";

const context = { scope: { type: "agent", agentId: "fixture" } } as const;

test("live workers checkpoint committed records to the main database file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-worker-wal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const domain of ["memory", "knowledge"] as const) {
    await t.test(domain, async (subtest) => {
      const filePath = join(directory, domain + ".sqlite");
      const options = { filePath, checkpointIntervalMs: 30 };
      const provider = domain === "memory"
        ? await createWorkerSqliteMemoryProvider({ ...options, clock: Date.now })
        : await createWorkerSqliteKnowledgeProvider(options);
      try {
        if ("store" in provider) {
          await provider.store({
            kind: "experience", claim: "fact", category: "test", content: "Saved", scope: context.scope,
            provenance: { kind: "agent_experience", recordedAt: 1 }, evidenceRefs: [], occurredAt: 1,
          }, context);
        } else {
          await provider.ingest({
            domain: { domainId: "test", authority: "unknown" },
            source: { canonicalId: "doc", authority: "unknown", fetchedAt: 1 }, content: "Saved",
          }, context);
        }
        const snapshot = join(directory, domain + "-snapshot.sqlite");
        const table = domain === "memory" ? "memory_records" : "knowledge_documents";
        // Only copy the main file. The writer stays open with its WAL throughout.
        await subtest.waitFor(async () => {
          await copyFile(filePath, snapshot);
          const db = new DatabaseSync(snapshot, { readOnly: true });
          try {
            assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 1);
          } finally {
            db.close();
          }
        });
        assert.deepEqual(await provider.health(), { status: "healthy" });
      } finally {
        await provider.close();
      }
    });
  }
});

test("worker open propagates invalid options and unsupported on-disk schemas", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-worker-open-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(createWorkerSqliteMemoryProvider({ filePath: ":memory:", clock: 1 as never }), { code: "invalid_input" });
  await assert.rejects(createWorkerSqliteKnowledgeProvider({ filePath: ":memory:", providerId: 1 as never }), {
    code: "invalid_input", details: { field: "providerId" },
  });
  for (const [domain, open] of [
    ["memory", createWorkerSqliteMemoryProvider],
    ["knowledge", createWorkerSqliteKnowledgeProvider],
  ] as const) {
    await t.test(domain, async () => {
      const filePath = join(directory, domain + ".sqlite");
      await assert.rejects(open({ filePath, checkpointIntervalMs: 0 }), {
        code: "invalid_input", details: { field: "checkpointIntervalMs" },
      });
      await assert.rejects(open({ filePath: "" }), { code: "invalid_input", details: { field: "filePath" } });
      const db = new DatabaseSync(filePath);
      db.exec(`CREATE TABLE ${domain}_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO ${domain}_meta VALUES ('schema_version','999')`);
      db.close();
      await assert.rejects(open({ filePath }), (error) => error instanceof DomainProviderError &&
        error.code === "storage_error" && !error.retryable && error.cause instanceof Error);
    });
  }
});

test("pending calls reject after worker exit and idle workers allow the process to exit", async () => {
  const run = promisify(execFile);
  const memory = import.meta.resolve("@ludensagent/cognitive-resources/memory-sqlite");
  const knowledge = import.meta.resolve("@ludensagent/cognitive-resources/knowledge-sqlite");
  const open = `
    import assert from "node:assert/strict";
    import { createWorkerSqliteMemoryProvider } from ${JSON.stringify(memory)};
    import { createWorkerSqliteKnowledgeProvider } from ${JSON.stringify(knowledge)};
    const providers = await Promise.all([
      createWorkerSqliteMemoryProvider({ filePath: ":memory:", clock: () => 42 }),
      createWorkerSqliteKnowledgeProvider({ filePath: ":memory:" }),
    ]);
  `;
  const crash = `import { parentPort } from "node:worker_threads";
    parentPort?.once("message", () => process.exit(23));`;
  await run(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(crash)}`, "--eval", open + `
    const context = { scope: { type: "agent", agentId: "fixture" } };
    await Promise.all(providers.map(async (p) => {
      const call = () => p.search ? p.search({query:"x"}, context) : p.retrieve({query:"x", scope:context.scope}, context);
      await Promise.all([assert.rejects(call(), {code:"provider_unavailable"}), assert.rejects(call(), {code:"provider_unavailable"})]);
      await assert.rejects(call(), {code:"provider_unavailable"});
      assert.equal((await p.health()).status, "unavailable");
      await p.close();
    }));
  `], { timeout: 10_000 });
  await run(process.execPath, ["--eval", open + `
    for (const p of providers) assert.equal((await p.health()).status, "healthy");
  `], { timeout: 10_000 });
});

test("live workers truncate oversized WAL files after checkpoint and on close", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-worker-wal-truncate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "knowledge.sqlite");
  const walPath = `${filePath}-wal`;
  const walSize = async (): Promise<number> => {
    try {
      return (await stat(walPath)).size;
    } catch {
      return 0;
    }
  };
  const provider = await createWorkerSqliteKnowledgeProvider({
    filePath,
    checkpointIntervalMs: 300,
  });
  try {
    // Write ~5 MiB (> 1,000 4 KiB WAL frames) in a burst before the checkpoint tick fires.
    const chunk = "k".repeat(32 * 1024);
    for (let i = 0; i < 160; i += 1) {
      await provider.ingest({
        domain: { domainId: "test", authority: "unknown" },
        source: { canonicalId: `doc-${i}`, authority: "unknown", fetchedAt: i + 1 },
        content: `${i}:${chunk}`,
      }, context);
    }
    await t.waitFor(async () => {
      assert.equal(await walSize(), 0, "oversized WAL must be truncated back to 0 bytes while open");
    });

    // Write one small document so WAL becomes non-empty, then verify close() truncates it.
    await provider.ingest({
      domain: { domainId: "test", authority: "unknown" },
      source: { canonicalId: "doc-final", authority: "unknown", fetchedAt: 999 },
      content: "final small entry",
    }, context);
    assert.ok((await walSize()) > 0, "small write should populate WAL before close");
  } finally {
    await provider.close();
  }
  assert.equal(await walSize(), 0, "WAL file must be truncated on worker close");
});

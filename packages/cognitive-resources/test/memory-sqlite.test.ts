import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  DomainProviderError,
} from "@ludensagent/cognitive-resources/contracts";
import {
  createSqliteMemoryProvider,
  createWorkerSqliteMemoryProvider,
} from "@ludensagent/cognitive-resources/memory-sqlite";
import type {
  MemoryCallContext,
  MemoryExactRef,
  MemoryProvider,
  MemoryQuery,
  MemoryReadInput,
  MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory";

// Some tests use a second SQLite connection or a trigger to simulate storage
// corruption, schema damage, and insert races that cannot occur through the
// public provider API. Those are adversarial test seams, not supported
// production APIs.

const SCOPE = { type: "agent", agentId: "agent-1" } as const;
const OTHER_SCOPE = { type: "agent", agentId: "agent-2" } as const;
const CONTEXT = { scope: SCOPE };

const BASE_INPUT: MemoryWriteInput = {
  kind: "experience",
  claim: "fact",
  category: "episodic",
  content: "Mining at night attracted hostile mobs.",
  scope: SCOPE,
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
  relatedEntityIds: ["entity-1"],
  relatedGoalIds: ["goal-1"],
};

async function withStore(
  run: (filePath: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-memory-"));
  try {
    await run(join(directory, "memory.db"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function expectCode(
  code: ConstructorParameters<typeof DomainProviderError>[0],
) {
  return (error: unknown): boolean => {
    assert.equal(error instanceof DomainProviderError, true);
    assert.equal((error as DomainProviderError).code, code);
    return true;
  };
}

test("v1 supersessions survive migration and default retrieval probes the scoped index", async (t) => {
  await withStore(async (filePath) => {
    const original = await createSqliteMemoryProvider({ filePath });
    const old = await original.store({ ...BASE_INPUT, idempotencyKey: "original" }, CONTEXT);
    const newer = await original.store({ ...BASE_INPUT, content: "Replacement", supersedes: old.ref }, CONTEXT);
    await original.close?.();

    const db = new DatabaseSync(filePath);
    try {
      // Recreate the v1 on-disk layout with valid, anchored records.
      db.exec("DROP INDEX IF EXISTS memory_records_scope_supersedes");
      db.exec("DROP INDEX IF EXISTS memory_retirements_scope_resource");
      if (db.prepare("PRAGMA table_info(memory_records)").all().some((row) => row.name === "supersedes_resource_id")) {
        db.exec("ALTER TABLE memory_records DROP COLUMN supersedes_resource_id");
      }
      db.exec("UPDATE memory_meta SET value = '1' WHERE key = 'schema_version'");
      db.exec(`CREATE TRIGGER interrupt_migration BEFORE UPDATE ON memory_meta
        BEGIN SELECT RAISE(ABORT, 'interrupted migration'); END`);
      await assert.rejects(createSqliteMemoryProvider({ filePath }).then((opened) => opened.close?.()), expectCode("storage_error"));
      assert.equal(db.prepare("SELECT value FROM memory_meta WHERE key = 'schema_version'").get()?.value, "1");
      assert.ok(!db.prepare("PRAGMA table_info(memory_records)").all().some((row) => row.name === "supersedes_resource_id"));
      db.exec("DROP TRIGGER interrupt_migration");
      const provider = await createSqliteMemoryProvider({ filePath });
      try {
        const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
        const active = await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
        prepare.mock.restore();
        const sql = prepare.mock.calls.map((call) => call.arguments[0]).find((sql) => sql.includes("NOT EXISTS"));
        assert.ok(sql, "captured the default retrieve statement");
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join("\n");
        assert.match(plan, /SEARCH newer USING (?:COVERING )?INDEX memory_records_scope_supersedes \(scope_key=\? AND supersedes_resource_id=\?\)/);
        assert.deepEqual(active.items.map((item) => item.ref), [newer.ref]);
        assert.equal(db.prepare("SELECT value FROM memory_meta WHERE key = 'schema_version'").get()?.value, "2");
        assert.deepEqual((await provider.read({ ref: old.ref }, CONTEXT))?.ref, old.ref);
        assert.deepEqual((await provider.store({ ...BASE_INPUT, idempotencyKey: "original" }, CONTEXT)).ref, old.ref);
        const latest = await provider.store({ ...BASE_INPUT, content: "Latest", supersedes: newer.ref }, CONTEXT);
        assert.deepEqual((await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT)).items.map((item) => item.ref), [latest.ref]);
      } finally {
        await provider.close?.();
      }
    } finally {
      db.close();
    }
  });
});

async function closeProvider(provider: MemoryProvider): Promise<void> {
  await provider.close?.();
}

test("goal retirement rolls back the entire batch and can be retried", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    const db = new DatabaseSync(filePath);
    try {
      const first = await provider.store(BASE_INPUT, CONTEXT);
      const second = await provider.store({ ...BASE_INPUT, content: "Second note" }, CONTEXT);
      db.exec(`
        CREATE TRIGGER reject_second BEFORE INSERT ON memory_retirements
        WHEN EXISTS (SELECT 1 FROM memory_retirements)
        BEGIN SELECT RAISE(ABORT, 'retirement interrupted'); END
      `);
      const target = { relatedGoalId: "goal-1", reason: "Goal completed" };
      await assert.rejects(provider.retire!(target, CONTEXT), /retirement interrupted/);
      assert.equal((await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT)).items.length, 2);
      db.exec("DROP TRIGGER reject_second");
      const result = await provider.retire!(target, CONTEXT);
      assert.equal(result.retiredCount, 2);
      assert.deepEqual(new Set(result.retiredResourceIds), new Set([first.ref.resourceId, second.ref.resourceId]));
      assert.deepEqual(await provider.retire!(target, CONTEXT), { retiredCount: 0, retiredResourceIds: [] });
    } finally {
      db.close();
      await provider.close?.();
    }
  });
});

test("records and exact reads survive a process restart", async () => {
  await withStore(async (filePath) => {
    const first = await createSqliteMemoryProvider({ filePath });
    const written = await first.store(BASE_INPUT, CONTEXT);
    await closeProvider(first);

    const second = await createSqliteMemoryProvider({ filePath });
    try {
      const read = await second.read({ ref: written.ref }, CONTEXT);
      assert.deepEqual(read?.ref, written.ref);
      assert.equal(read?.record.content, BASE_INPUT.content);
      assert.equal(read?.record.kind, "experience");
      assert.equal(read?.record.claim, "fact");
      assert.deepEqual(read?.record.scope, SCOPE);
      assert.deepEqual(read?.record.provenance, BASE_INPUT.provenance);
      assert.deepEqual(read?.record.evidenceRefs, BASE_INPUT.evidenceRefs);
      assert.deepEqual(read?.record.relatedEntityIds, ["entity-1"]);
      assert.equal(read?.record.occurredAt, 900);
      assert.equal(read?.record.recordedAt, 1_000);

      const retrieved = await second.retrieve(
        { query: "mobs", scope: SCOPE },
        CONTEXT,
      );
      assert.equal(retrieved.items.length, 1);
      assert.equal(retrieved.items[0]?.ref.resourceId, written.ref.resourceId);
      assert.equal(retrieved.items[0]?.summary, BASE_INPUT.content);
      assert.equal(retrieved.diagnostics.completeness, "complete");
    } finally {
      await closeProvider(second);
    }
  });
});

test("Memory worker shares direct records, clock, errors, request order and close semantics", async () => {
  await withStore(async (filePath) => {
    let now = 1234;
    const options = { filePath, providerId: "memory:worker-test", clock: () => now };
    const provider = await createWorkerSqliteMemoryProvider(options);
    const direct = await createSqliteMemoryProvider(options);
    try {
      assert.deepEqual(provider.identity, direct.identity);
      assert.deepEqual(await provider.health(), { status: "healthy" });
      const input = { ...BASE_INPUT, recordedAt: undefined, idempotencyKey: "shared" };
      const write = provider.store(input, CONTEXT);
      const query = { query: "", scope: SCOPE };
      const retrieved = provider.retrieve(query, CONTEXT);
      const saved = await write;
      assert.equal(saved.recordedAt, 1234);
      assert.deepEqual((await retrieved).items.map((item) => item.ref), [saved.ref]);
      assert.deepEqual(await provider.read({ ref: saved.ref }, CONTEXT), await direct.read({ ref: saved.ref }, CONTEXT));
      now = 4567;
      assert.deepEqual(await provider.store(input, CONTEXT), await direct.store(input, CONTEXT));
      await assert.rejects(provider.read({ ref: saved.ref }, { scope: OTHER_SCOPE }), expectCode("permission_denied"));
      await assert.rejects(provider.store({ ...input, content: "" }, CONTEXT), (error) =>
        error instanceof DomainProviderError && error.code === "invalid_input" && !error.retryable && error.details?.field === "content");
      await assert.rejects(provider.store(input, { ...CONTEXT, signal: AbortSignal.abort() }), expectCode("cancelled"));

      const retirement = provider.retire({ relatedGoalId: "goal-1" }, CONTEXT);
      const afterRetire = provider.retrieve(query, CONTEXT);
      const close = provider.close();
      assert.equal(provider.close(), close);
      assert.deepEqual(await retirement, { retiredCount: 1, retiredResourceIds: [saved.ref.resourceId] });
      assert.deepEqual(await afterRetire, await direct.retrieve(query, CONTEXT));
      await close;
      assert.deepEqual(await provider.health(), { status: "unavailable", reason: "provider is closed" });
      await assert.rejects(provider.retrieve(query, CONTEXT), expectCode("provider_unavailable"));
    } finally {
      await provider.close();
      await direct.close?.();
    }
  });
});

test("aborting a Memory worker write waiting on SQLite leaves no durable record", async () => {
  await withStore(async (filePath) => {
    let entered!: () => void;
    const clockRead = new Promise<void>((resolve) => { entered = resolve; });
    const worker = await createWorkerSqliteMemoryProvider({ filePath, clock: () => { entered(); return 1234; } });
    const locker = new DatabaseSync(filePath);
    try {
      locker.exec("BEGIN IMMEDIATE");
      const controller = new AbortController();
      const result = worker.store({ ...BASE_INPUT, recordedAt: undefined }, { ...CONTEXT, signal: controller.signal });
      await clockRead;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      controller.abort();
      locker.exec("ROLLBACK");
      await assert.rejects(result, expectCode("cancelled"));
      assert.deepEqual((await worker.retrieve({ query: "", scope: SCOPE }, CONTEXT)).items, []);
    } finally {
      locker.close();
      await worker.close();
    }
  });
});

test("worker preserves caller clock errors and remains usable after a rejected request", async () => {
  let failure: unknown;
  const worker = await createWorkerSqliteMemoryProvider({ filePath: ":memory:", clock: () => {
    if (failure !== undefined) throw failure;
    return 10;
  } });
  const query = { query: "", scope: SCOPE };
  try {
    failure = new DomainProviderError("timeout", "clock unavailable", {
      retryable: true, details: { source: "clock" }, cause: new TypeError("upstream"),
    });
    await assert.rejects(worker.retrieve(query, CONTEXT), (error) => error instanceof DomainProviderError &&
      error.code === "timeout" && error.retryable && error.details?.source === "clock" && error.cause instanceof TypeError);
    failure = new DOMException("expired", "TimeoutError");
    await assert.rejects(worker.retrieve(query, CONTEXT), { name: "TimeoutError", message: "expired" });
    failure = "clock stopped";
    await assert.rejects(worker.retrieve(query, CONTEXT), (error) => error === "clock stopped");
    failure = undefined;
    await assert.rejects(worker.store({ ...BASE_INPUT, content: (() => "") as never }, CONTEXT), expectCode("invalid_input"));
    assert.deepEqual((await worker.retrieve(query, CONTEXT)).items, []);
  } finally {
    await worker.close();
  }
});

test("idempotency keys persist across restart and reject different payloads", async () => {
  await withStore(async (filePath) => {
    const input = { ...BASE_INPUT, idempotencyKey: "write-1" };
    const first = await createSqliteMemoryProvider({ filePath });
    const written = await first.store(input, CONTEXT);
    await closeProvider(first);

    const second = await createSqliteMemoryProvider({ filePath });
    try {
      const replay = await second.store(input, CONTEXT);
      assert.equal(replay.deduplicated, true);
      assert.deepEqual(replay.ref, written.ref);
      assert.equal(replay.recordedAt, written.recordedAt);

      await assert.rejects(
        second.store({ ...input, content: "Different payload." }, CONTEXT),
        expectCode("invalid_input"),
      );
      const retrieved = await second.retrieve(
        { query: "mobs", scope: SCOPE },
        CONTEXT,
      );
      assert.equal(retrieved.items.length, 1);
    } finally {
      await closeProvider(second);
    }
  });
});

test("scope is isolated across stores, reads and queries", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const cases = [
        {
          name: "agent",
          first: { type: "agent", agentId: "agent-a" } as const,
          second: { type: "agent", agentId: "agent-b" } as const,
        },
        {
          name: "world",
          first: { type: "world", worldId: "world-a" } as const,
          second: { type: "world", worldId: "world-b" } as const,
        },
        {
          name: "session",
          first: { type: "session", sessionId: "session-a" } as const,
          second: { type: "session", sessionId: "session-b" } as const,
        },
        {
          name: "project",
          first: { type: "project", projectId: "project-a" } as const,
          second: { type: "project", projectId: "project-b" } as const,
        },
        {
          name: "adapter",
          first: { type: "adapter", adapterId: "adapter-a" } as const,
          second: { type: "adapter", adapterId: "adapter-b" } as const,
        },
        {
          name: "global",
          first: { type: "global" } as const,
          second: { type: "agent", agentId: "agent-b" } as const,
        },
      ];

      for (const testCase of cases) {
        const written = await provider.store(
          { ...BASE_INPUT, scope: testCase.first },
          { scope: testCase.first },
        );

        const otherQuery = await provider.retrieve(
          { query: "mobs", scope: testCase.second },
          { scope: testCase.second },
        );
        assert.deepEqual(otherQuery.items, [], testCase.name);

        await assert.rejects(
          provider.read(
            { ref: written.ref },
            { scope: testCase.second },
          ),
          expectCode("permission_denied"),
          testCase.name,
        );
        await assert.rejects(
          provider.store(
            { ...BASE_INPUT, scope: testCase.second },
            { scope: testCase.first },
          ),
          expectCode("permission_denied"),
          testCase.name,
        );
        await assert.rejects(
          provider.retrieve(
            { query: "mobs", scope: testCase.second },
            { scope: testCase.first },
          ),
          expectCode("permission_denied"),
          testCase.name,
        );
      }
    } finally {
      await closeProvider(provider);
    }
  });
});

test("provider assigns recordedAt without overwriting occurredAt", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const written = await provider.store(
        {
          ...BASE_INPUT,
          occurredAt: 123,
          recordedAt: undefined,
        },
        CONTEXT,
      );
      const read = await provider.read({ ref: written.ref }, CONTEXT);
      assert.equal(read?.record.occurredAt, 123);
      assert.equal(read?.record.recordedAt, written.recordedAt);
      assert.equal(written.recordedAt > 123, true);
      assert.deepEqual(read?.record.provenance, BASE_INPUT.provenance);
    } finally {
      await closeProvider(provider);
    }
  });
});

test("exact read distinguishes not found, stale anchors and wrong types", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const written = await provider.store(BASE_INPUT, CONTEXT);

      const missing = await provider.read(
        {
          ref: {
            providerId: "memory:sqlite",
            resourceType: "memory",
            resourceId: "absent",
            revision: "1",
          },
        },
        CONTEXT,
      );
      assert.equal(missing, null);

      const cases: readonly {
        readonly name: string;
        readonly ref: MemoryExactRef;
        readonly code:
          | "permission_denied"
          | "invalid_input"
          | "stale_reference";
      }[] = [
        {
          name: "foreign provider",
          ref: { ...written.ref, providerId: "memory:other" },
          code: "permission_denied",
        },
        {
          name: "wrong resource type",
          ref: { ...written.ref, resourceType: "episode" },
          code: "invalid_input",
        },
        {
          name: "stale revision",
          ref: { ...written.ref, revision: "2" },
          code: "stale_reference",
        },
        {
          name: "stale content hash",
          ref: { ...written.ref, contentHash: "sha256:other" },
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
    } finally {
      await closeProvider(provider);
    }
  });
});

test("retrieval filters, paginates with a stable cursor and bounds summaries", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const longContent = "x".repeat(700);
      const first = await provider.store(
        {
          ...BASE_INPUT,
          content: longContent,
          occurredAt: 100,
          recordedAt: 100,
          confidence: { kind: "numeric", value: 0.8 },
          freshness: { status: "historical", recordedAt: 100 },
        },
        CONTEXT,
      );
      const second = await provider.store(
        {
          ...BASE_INPUT,
          kind: "semantic",
          claim: "summary",
          category: "lesson",
          content: "Night mining is risky.",
          provenance: { kind: "model_inference", recordedAt: 200 },
          relatedEntityIds: ["entity-1", "entity-2"],
          relatedGoalIds: ["goal-1", "goal-2"],
          occurredAt: 200,
          recordedAt: 200,
        },
        CONTEXT,
      );
      await provider.store(
        {
          ...BASE_INPUT,
          kind: "procedural",
          claim: "hypothesis",
          category: "method",
          content: "Try a torch first.",
          occurredAt: 300,
          recordedAt: 300,
          confidence: { kind: "qualitative", level: "high" },
        },
        CONTEXT,
      );

      const pageOne = await provider.retrieve(
        { query: "", scope: SCOPE, limit: 1 },
        CONTEXT,
      );
      assert.equal(pageOne.items.length, 1);
      assert.equal(pageOne.items[0]?.recordedAt, 300);
      assert.equal(pageOne.diagnostics.truncated, true);
      assert.equal(typeof pageOne.diagnostics.nextCursor, "string");

      const pageTwo = await provider.retrieve(
        {
          query: "",
          scope: SCOPE,
          limit: 2,
          cursor: pageOne.diagnostics.nextCursor,
        },
        CONTEXT,
      );
      assert.deepEqual(
        pageTwo.items.map((item) => item.recordedAt),
        [200, 100],
      );
      assert.equal(pageTwo.diagnostics.truncated, false);

      const summary = pageTwo.items.find(
        (item) => item.ref.resourceId === first.ref.resourceId,
      );
      assert.notEqual(summary, undefined);
      assert.equal(Array.from(summary?.summary ?? "").length, 500);
      assert.equal(summary?.summary.endsWith("…"), true);

      const semantic = await provider.retrieve(
        {
          query: "night",
          scope: SCOPE,
          kinds: ["semantic"],
          claims: ["summary"],
          provenanceKinds: ["model_inference"],
        },
        CONTEXT,
      );
      assert.deepEqual(
        semantic.items.map((item) => item.ref.resourceId),
        [second.ref.resourceId],
      );

      const related = await provider.retrieve(
        {
          query: "",
          scope: SCOPE,
          relatedEntityIds: ["entity-1", "entity-2"],
          relatedGoalIds: ["goal-1", "goal-2"],
        },
        CONTEXT,
      );
      assert.deepEqual(
        related.items.map((item) => item.ref.resourceId),
        [second.ref.resourceId],
      );

      const numeric = await provider.retrieve(
        { query: "", scope: SCOPE, minConfidence: 0.5 },
        CONTEXT,
      );
      assert.deepEqual(
        numeric.items.map((item) => item.ref.resourceId),
        [first.ref.resourceId],
      );

      const historical = await provider.retrieve(
        {
          query: "",
          scope: SCOPE,
          freshnessStatuses: ["historical"],
          timeRange: { from: 50, to: 150 },
        },
        CONTEXT,
      );
      assert.deepEqual(
        historical.items.map((item) => item.ref.resourceId),
        [first.ref.resourceId],
      );

      const episodic = await provider.retrieve(
        { query: "", scope: SCOPE, category: "episodic" },
        CONTEXT,
      );
      assert.deepEqual(
        episodic.items.map((item) => item.ref.resourceId),
        [first.ref.resourceId],
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("application/json content is validated and read in full", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const written = await provider.store(
        {
          ...BASE_INPUT,
          content: '{"subject":"ceiling","result":"collapsed"}',
          contentMediaType: "application/json",
          applicability: {
            gameVersion: "fixture-r1",
            environmentRevision: "env-1",
            worldId: "world-1",
          },
        },
        CONTEXT,
      );
      const read = await provider.read({ ref: written.ref }, CONTEXT);
      assert.equal(read?.record.contentMediaType, "application/json");
      assert.equal(
        read?.record.content,
        '{"subject":"ceiling","result":"collapsed"}',
      );
      assert.deepEqual(read?.record.applicability, {
        gameVersion: "fixture-r1",
        environmentRevision: "env-1",
        worldId: "world-1",
      });

      await assert.rejects(
        provider.store(
          {
            ...BASE_INPUT,
            content: "not-json",
            contentMediaType: "application/json",
          },
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
      await assert.rejects(
        provider.store(
          {
            ...BASE_INPUT,
            contentMediaType: "text/html",
          } as unknown as MemoryWriteInput,
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("supersede keeps both the old and new record readable", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const original = await provider.store(
        {
          ...BASE_INPUT,
          kind: "semantic",
          claim: "interpretation",
          content: "Cave ceilings are always safe.",
        },
        CONTEXT,
      );
      const revised = await provider.store(
        {
          ...BASE_INPUT,
          kind: "semantic",
          claim: "summary",
          content: "Cave ceilings can collapse under specific conditions.",
          supersedes: original.ref,
          derivedFrom: [original.ref],
        },
        CONTEXT,
      );

      const oldRead = await provider.read({ ref: original.ref }, CONTEXT);
      const newRead = await provider.read({ ref: revised.ref }, CONTEXT);
      assert.equal(oldRead?.record.content, "Cave ceilings are always safe.");
      assert.deepEqual(newRead?.record.supersedes, original.ref);
      assert.deepEqual(newRead?.record.derivedFrom, [original.ref]);

      // Active retrieve hides the superseded record while includeSuperseded:true surfaces both.
      const activeOnly = await provider.retrieve(
        { query: "ceilings", scope: SCOPE },
        CONTEXT,
      );
      assert.deepEqual(
        activeOnly.items.map((item) => item.ref.resourceId),
        [revised.ref.resourceId],
      );
      const auditAll = await provider.retrieve(
        { query: "ceilings", scope: SCOPE, includeSuperseded: true },
        CONTEXT,
      );
      assert.equal(auditAll.items.length, 2);

      // Superseding a missing, stale-anchor, or foreign-scope record fails closed.
      await assert.rejects(
        provider.store(
          {
            ...BASE_INPUT,
            supersedes: { ...original.ref, resourceId: "missing-record" },
          },
          CONTEXT,
        ),
        expectCode("not_found"),
      );
      await assert.rejects(
        provider.store(
          {
            ...BASE_INPUT,
            supersedes: { ...original.ref, contentHash: "sha256:stale" },
          },
          CONTEXT,
        ),
        expectCode("stale_reference"),
      );
      const otherScope = { type: "agent", agentId: "other-agent" } as const;
      await assert.rejects(
        provider.store(
          {
            ...BASE_INPUT,
            scope: otherScope,
            supersedes: original.ref,
          },
          { scope: otherScope },
        ),
        expectCode("permission_denied"),
      );
    } finally {
      await closeProvider(provider);
    }
  });

  await withStore(async (filePath) => {
    let now = 1_000;
    const provider = await createSqliteMemoryProvider({
      filePath,
      clock: () => now,
    });
    try {
      const volatile = await provider.store(
        {
          ...BASE_INPUT,
          content: "Exposed ore block at (10, 64, -20).",
          freshness: { status: "recent", verifiedAt: 1_000, validUntil: 2_000 },
        },
        CONTEXT,
      );
      const beforeExpiry = await provider.retrieve(
        { query: "ore", scope: SCOPE, freshnessStatuses: ["recent"] },
        CONTEXT,
      );
      assert.equal(beforeExpiry.items.length, 1);
      assert.equal(beforeExpiry.items[0]?.freshness?.status, "recent");

      now = 2_500;
      const stillRecent = await provider.retrieve(
        { query: "ore", scope: SCOPE, freshnessStatuses: ["recent"] },
        CONTEXT,
      );
      assert.equal(stillRecent.items.length, 0);
      const decayed = await provider.retrieve(
        { query: "ore", scope: SCOPE, freshnessStatuses: ["historical"] },
        CONTEXT,
      );
      assert.equal(decayed.items.length, 1);
      assert.deepEqual(decayed.items[0]?.freshness, {
        status: "historical",
        recordedAt: 1_000,
      });
      // Exact read preserves canonical stored payload untouched (contentHash stays valid).
      const exactRead = await provider.read({ ref: volatile.ref }, CONTEXT);
      assert.deepEqual(exactRead?.record.freshness, {
        status: "recent",
        verifiedAt: 1_000,
        validUntil: 2_000,
      });
      await assert.rejects(
        provider.retrieve(
          {
            query: "ore",
            scope: SCOPE,
            includeSuperseded: "yes" as unknown as boolean,
          },
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("invalid relation refs and malformed input fail closed", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const unanchored = {
        providerId: "memory:sqlite",
        resourceType: "memory",
        resourceId: "memory-1",
      } as unknown as MemoryExactRef;
      const foreign = {
        providerId: "memory:other",
        resourceType: "memory",
        resourceId: "memory-1",
        revision: "1",
      } as unknown as MemoryExactRef;
      const wrongType = {
        providerId: "memory:sqlite",
        resourceType: "episode",
        resourceId: "memory-1",
        revision: "1",
      } as unknown as MemoryExactRef;

      for (const supersedes of [unanchored, foreign, wrongType]) {
        await assert.rejects(
          provider.store({ ...BASE_INPUT, supersedes }, CONTEXT),
          expectCode("invalid_input"),
        );
        await assert.rejects(
          provider.store(
            { ...BASE_INPUT, derivedFrom: [supersedes] },
            CONTEXT,
          ),
          expectCode("invalid_input"),
        );
      }

      await assert.rejects(
        provider.store(
          { ...BASE_INPUT, kind: "unknown" } as unknown as MemoryWriteInput,
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
      await assert.rejects(
        provider.store(
          { ...BASE_INPUT, claim: "guess" } as unknown as MemoryWriteInput,
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
      await assert.rejects(
        provider.store(
          { ...BASE_INPUT, occurredAt: -1 },
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
      await assert.rejects(
        provider.store(
          {
            ...BASE_INPUT,
            applicability: { unsupported: true },
          } as unknown as MemoryWriteInput,
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("cancellation never writes and closed providers report unavailability", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    const controller = new AbortController();
    controller.abort();
    const cancelledContext = {
      scope: SCOPE,
      signal: controller.signal,
    };
    await assert.rejects(
      provider.store(BASE_INPUT, cancelledContext),
      expectCode("cancelled"),
    );
    await assert.rejects(
      provider.retrieve({ query: "mobs", scope: SCOPE }, cancelledContext),
      expectCode("cancelled"),
    );
    const empty = await provider.retrieve(
      { query: "mobs", scope: SCOPE },
      CONTEXT,
    );
    assert.deepEqual(empty.items, []);

    const written = await provider.store(BASE_INPUT, CONTEXT);
    await assert.rejects(
      provider.read({ ref: written.ref }, cancelledContext),
      expectCode("cancelled"),
    );

    await closeProvider(provider);
    await assert.rejects(
      provider.store(BASE_INPUT, CONTEXT),
      expectCode("provider_unavailable"),
    );
    await assert.rejects(
      provider.read({ ref: written.ref }, CONTEXT),
      expectCode("provider_unavailable"),
    );
    await assert.rejects(
      provider.retrieve({ query: "mobs", scope: SCOPE }, CONTEXT),
      expectCode("provider_unavailable"),
    );
    assert.deepEqual(await provider.health(), {
      status: "unavailable",
      reason: "provider is closed",
    });
    await closeProvider(provider);
  });
});

test("an unsupported schema version fails closed on open", async () => {
  await withStore(async (filePath) => {
    const database = new DatabaseSync(filePath);
    database.exec(
      "CREATE TABLE memory_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    database
      .prepare("INSERT INTO memory_meta(key, value) VALUES('schema_version', ?)")
      .run("999");
    database.close();

    await assert.rejects(
      createSqliteMemoryProvider({ filePath }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error" &&
        error.retryable === false,
    );
  });
});

test("store rejects malformed inputs at the boundary", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      assert.deepEqual(await provider.health(), { status: "healthy" });
      const cases: readonly {
        readonly name: string;
        readonly input: unknown;
        readonly context?: unknown;
      }[] = [
        { name: "input not object", input: null },
        {
          name: "scope invalid",
          input: { ...BASE_INPUT, scope: { type: "agent" } },
        },
        { name: "kind invalid", input: { ...BASE_INPUT, kind: "bogus" } },
        { name: "claim invalid", input: { ...BASE_INPUT, claim: "guess" } },
        { name: "category empty", input: { ...BASE_INPUT, category: "" } },
        { name: "content empty", input: { ...BASE_INPUT, content: "" } },
        { name: "content not string", input: { ...BASE_INPUT, content: 42 } },
        {
          name: "media type invalid",
          input: { ...BASE_INPUT, contentMediaType: "text/html" },
        },
        {
          name: "provenance invalid",
          input: { ...BASE_INPUT, provenance: { kind: "bogus" } },
        },
        {
          name: "evidence not array",
          input: { ...BASE_INPUT, evidenceRefs: {} },
        },
        {
          name: "evidence invalid item",
          input: { ...BASE_INPUT, evidenceRefs: [{ id: "" }] },
        },
        { name: "occurredAt invalid", input: { ...BASE_INPUT, occurredAt: -1 } },
        {
          name: "recordedAt invalid",
          input: { ...BASE_INPUT, recordedAt: "x" },
        },
        {
          name: "applicability not object",
          input: { ...BASE_INPUT, applicability: "x" },
        },
        {
          name: "applicability empty value",
          input: { ...BASE_INPUT, applicability: { gameVersion: "" } },
        },
        {
          name: "related entities not array",
          input: { ...BASE_INPUT, relatedEntityIds: "x" },
        },
        {
          name: "related entity empty",
          input: { ...BASE_INPUT, relatedEntityIds: [""] },
        },
        {
          name: "related goal empty",
          input: { ...BASE_INPUT, relatedGoalIds: [""] },
        },
        {
          name: "confidence invalid",
          input: {
            ...BASE_INPUT,
            confidence: { kind: "numeric", value: 2 },
          },
        },
        {
          name: "freshness invalid",
          input: { ...BASE_INPUT, freshness: { status: "bogus" } },
        },
        {
          name: "derivedFrom not array",
          input: { ...BASE_INPUT, derivedFrom: {} },
        },
        {
          name: "idempotency key empty",
          input: { ...BASE_INPUT, idempotencyKey: "" },
        },
        { name: "context not object", input: BASE_INPUT, context: null },
        {
          name: "context scope invalid",
          input: BASE_INPUT,
          context: { scope: { type: "agent" } },
        },
        {
          name: "context signal invalid",
          input: BASE_INPUT,
          context: { scope: SCOPE, signal: {} },
        },
      ];

      for (const testCase of cases) {
        const context = Object.hasOwn(testCase, "context")
          ? testCase.context
          : CONTEXT;
        await assert.rejects(
          provider.store(
            testCase.input as MemoryWriteInput,
            context as MemoryCallContext,
          ),
          expectCode("invalid_input"),
          testCase.name,
        );
      }
    } finally {
      await closeProvider(provider);
    }
  });
});

test("query and read reject malformed inputs at the boundary", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const invalidJsonCursor = Buffer.from("not json", "utf8").toString(
        "base64url",
      );
      const missingFieldsCursor = Buffer.from("{}", "utf8").toString(
        "base64url",
      );
      const queryCases: readonly {
        readonly name: string;
        readonly query: unknown;
        readonly code?: "invalid_input" | "permission_denied";
      }[] = [
        { name: "query not object", query: null },
        { name: "query field missing", query: { scope: SCOPE } },
        {
          name: "scope invalid",
          query: { query: "x", scope: { type: "agent" } },
        },
        {
          name: "scope mismatch",
          query: { query: "x", scope: OTHER_SCOPE },
          code: "permission_denied",
        },
        {
          name: "category empty",
          query: { query: "x", scope: SCOPE, category: "" },
        },
        {
          name: "kinds not array",
          query: { query: "x", scope: SCOPE, kinds: "experience" },
        },
        {
          name: "kinds invalid",
          query: { query: "x", scope: SCOPE, kinds: ["bogus"] },
        },
        {
          name: "claims not array",
          query: { query: "x", scope: SCOPE, claims: {} },
        },
        {
          name: "claims invalid",
          query: { query: "x", scope: SCOPE, claims: ["guess"] },
        },
        {
          name: "time range not object",
          query: { query: "x", scope: SCOPE, timeRange: [] },
        },
        {
          name: "time range from invalid",
          query: { query: "x", scope: SCOPE, timeRange: { from: -1 } },
        },
        {
          name: "time range to invalid",
          query: { query: "x", scope: SCOPE, timeRange: { to: "x" } },
        },
        {
          name: "time range reversed",
          query: {
            query: "x",
            scope: SCOPE,
            timeRange: { from: 2, to: 1 },
          },
        },
        {
          name: "related entities not array",
          query: { query: "", scope: SCOPE, relatedEntityIds: "x" },
        },
        {
          name: "related goal empty",
          query: { query: "", scope: SCOPE, relatedGoalIds: [""] },
        },
        {
          name: "limit zero",
          query: { query: "", scope: SCOPE, limit: 0 },
        },
        {
          name: "limit too high",
          query: { query: "", scope: SCOPE, limit: 101 },
        },
        {
          name: "limit fractional",
          query: { query: "", scope: SCOPE, limit: 1.5 },
        },
        {
          name: "cursor empty",
          query: { query: "", scope: SCOPE, cursor: "" },
        },
        {
          name: "cursor invalid json",
          query: { query: "", scope: SCOPE, cursor: invalidJsonCursor },
        },
        {
          name: "cursor missing fields",
          query: {
            query: "",
            scope: SCOPE,
            cursor: missingFieldsCursor,
          },
        },
        {
          name: "freshness statuses not array",
          query: { query: "", scope: SCOPE, freshnessStatuses: "current" },
        },
        {
          name: "freshness statuses invalid",
          query: {
            query: "",
            scope: SCOPE,
            freshnessStatuses: ["bogus"],
          },
        },
        {
          name: "min confidence invalid",
          query: { query: "", scope: SCOPE, minConfidence: 2 },
        },
        {
          name: "provenance kinds not array",
          query: {
            query: "",
            scope: SCOPE,
            provenanceKinds: "agent_experience",
          },
        },
        {
          name: "provenance kinds invalid",
          query: {
            query: "",
            scope: SCOPE,
            provenanceKinds: ["bogus"],
          },
        },
      ];

      for (const testCase of queryCases) {
        await assert.rejects(
          provider.retrieve(testCase.query as MemoryQuery, CONTEXT),
          expectCode(testCase.code ?? "invalid_input"),
          testCase.name,
        );
      }

      const readCases: readonly {
        readonly name: string;
        readonly input: unknown;
      }[] = [
        { name: "read not object", input: null },
        { name: "ref missing", input: {} },
        { name: "ref invalid", input: { ref: { providerId: "" } } },
        {
          name: "ref unanchored",
          input: {
            ref: {
              providerId: "memory:sqlite",
              resourceType: "memory",
              resourceId: "memory-1",
            },
          },
        },
      ];
      for (const testCase of readCases) {
        await assert.rejects(
          provider.read(testCase.input as MemoryReadInput, CONTEXT),
          expectCode("invalid_input"),
          testCase.name,
        );
      }
    } finally {
      await closeProvider(provider);
    }
  });
});

test("corrupt stored fields fail closed", async () => {
  await withStore(async (filePath) => {
    const cases: readonly {
      readonly name: string;
      readonly column: string;
      readonly value: string | number | Uint8Array;
    }[] = [
      { name: "scope", column: "scope_json", value: '{"type":"bogus"}' },
      {
        name: "provenance",
        column: "provenance_json",
        value: '{"kind":"bogus","recordedAt":1}',
      },
      {
        name: "evidence not json",
        column: "evidence_json",
        value: "not-json",
      },
      {
        name: "evidence not array",
        column: "evidence_json",
        value: '{"a":1}',
      },
      {
        name: "applicability unknown key",
        column: "applicability_json",
        value: '{"unsupported":true}',
      },
      {
        name: "applicability not object",
        column: "applicability_json",
        value: 42,
      },
      {
        name: "applicability blob",
        column: "applicability_json",
        value: new Uint8Array([1, 2, 3]),
      },
      {
        name: "confidence",
        column: "confidence_json",
        value: '{"kind":"numeric","value":2}',
      },
      {
        name: "freshness",
        column: "freshness_json",
        value: '{"status":"bogus"}',
      },
      {
        name: "supersedes",
        column: "supersedes_json",
        value:
          '{"providerId":"memory:sqlite","resourceType":"memory","resourceId":"x"}',
      },
      {
        name: "derivedFrom not json",
        column: "derived_from_json",
        value: "not-json",
      },
      {
        name: "derivedFrom not array",
        column: "derived_from_json",
        value: '{"a":1}',
      },
      {
        name: "related entities not array",
        column: "related_entity_ids_json",
        value: '{"a":1}',
      },
      {
        name: "related entity empty",
        column: "related_entity_ids_json",
        value: '[""]',
      },
      {
        name: "related goals not array",
        column: "related_goal_ids_json",
        value: '{"a":1}',
      },
      {
        name: "related goal empty",
        column: "related_goal_ids_json",
        value: '[""]',
      },
      {
        name: "media type value",
        column: "content_media_type",
        value: "text/html",
      },
      {
        name: "media type type",
        column: "content_media_type",
        value: 42,
      },
      { name: "kind", column: "kind", value: "bogus" },
      { name: "claim", column: "claim", value: "bogus" },
      { name: "category", column: "category", value: "" },
      { name: "content", column: "content", value: "" },
      { name: "occurred at", column: "occurred_at", value: "x" },
      { name: "recorded at", column: "recorded_at", value: "x" },
      { name: "provider id", column: "provider_id", value: "memory:other" },
      { name: "resource type", column: "resource_type", value: "episode" },
      { name: "revision", column: "revision", value: "" },
      { name: "content hash", column: "content_hash", value: "" },
    ];

    for (const [index, testCase] of cases.entries()) {
      const casePath = join(dirname(filePath), `corrupt-${index}.db`);
      const provider = await createSqliteMemoryProvider({ filePath: casePath });
      const written = await provider.store(BASE_INPUT, CONTEXT);
      await closeProvider(provider);

      const database = new DatabaseSync(casePath);
      database
        .prepare(
          `UPDATE memory_records SET ${testCase.column} = ? WHERE resource_id = ?`,
        )
        .run(testCase.value, written.ref.resourceId);
      database.close();

      const reopened = await createSqliteMemoryProvider({ filePath: casePath });
      try {
        await assert.rejects(
          reopened.read({ ref: written.ref }, CONTEXT),
          expectCode("storage_error"),
          testCase.name,
        );
      } finally {
        await closeProvider(reopened);
      }
    }
  });
});

test("factory rejects invalid options", async () => {
  await assert.rejects(
    createSqliteMemoryProvider(null as never),
    expectCode("invalid_input"),
  );
  await assert.rejects(
    createSqliteMemoryProvider({ filePath: "" }),
    expectCode("invalid_input"),
  );
  await assert.rejects(
    createSqliteMemoryProvider({ filePath: ":memory:", providerId: "" }),
    expectCode("invalid_input"),
  );
});

test("factory reports an unusable database directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-memory-"));
  try {
    const blocker = join(directory, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    await assert.rejects(
      createSqliteMemoryProvider({
        filePath: join(blocker, "memory.db"),
      }),
      expectCode("storage_error"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unique-constraint insert races fail closed", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const database = new DatabaseSync(filePath);
      database.exec(`
        CREATE TRIGGER fail_memory_insert
        BEFORE INSERT ON memory_records
        BEGIN
          SELECT RAISE(
            ABORT,
            'UNIQUE constraint failed: memory_records.scope_key, memory_records.idempotency_key'
          );
        END;
      `);
      database.close();

      await assert.rejects(
        provider.store(
          { ...BASE_INPUT, idempotencyKey: "race" },
          CONTEXT,
        ),
        expectCode("storage_error"),
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("a conflicting idempotency row found after a race rejects the payload", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const scopeKey = JSON.stringify(SCOPE);
      const provenance = JSON.stringify(BASE_INPUT.provenance);
      const database = new DatabaseSync(filePath);
      database.exec(`
        CREATE TRIGGER replay_memory_insert
        BEFORE INSERT ON memory_records
        BEGIN
          INSERT INTO memory_records (
            resource_id, provider_id, resource_type, revision, content_hash,
            scope_key, scope_json, kind, claim, category, content,
            content_media_type, provenance_json, evidence_json, occurred_at,
            recorded_at, applicability_json, related_entity_ids_json,
            related_goal_ids_json, confidence_json, freshness_json,
            supersedes_json, derived_from_json, payload_hash, idempotency_key
          ) VALUES (
            'trigger-row', 'memory:sqlite', 'memory', '1', 'sha256:trigger',
            '${scopeKey}', '${scopeKey}', 'experience', 'fact', 'episodic',
            'trigger', NULL, '${provenance}', '[]', 900, 1000, NULL, '[]',
            '[]', NULL, NULL, NULL, '[]', 'sha256:different', 'race-existing'
          );
          SELECT RAISE(
            FAIL,
            'UNIQUE constraint failed: memory_records.scope_key, memory_records.idempotency_key'
          );
        END;
      `);
      database.close();

      await assert.rejects(
        provider.store(
          { ...BASE_INPUT, idempotencyKey: "race-existing" },
          CONTEXT,
        ),
        expectCode("invalid_input"),
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("a trigger rollback leaves the original storage failure intact", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const database = new DatabaseSync(filePath);
      database.exec(`
        CREATE TRIGGER rollback_memory_insert
        BEFORE INSERT ON memory_records
        BEGIN
          SELECT RAISE(ROLLBACK, 'forced rollback');
        END;
      `);
      database.close();

      await assert.rejects(
        provider.store(
          { ...BASE_INPUT, idempotencyKey: "rollback" },
          CONTEXT,
        ),
        expectCode("storage_error"),
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("database failures during read, query and store are storage errors", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      const written = await provider.store(BASE_INPUT, CONTEXT);
      const database = new DatabaseSync(filePath);
      database.exec("DROP TABLE memory_records");
      database.close();

      await assert.rejects(
        provider.read({ ref: written.ref }, CONTEXT),
        expectCode("storage_error"),
      );
      await assert.rejects(
        provider.retrieve({ query: "mobs", scope: SCOPE }, CONTEXT),
        expectCode("storage_error"),
      );
      await assert.rejects(
        provider.store(BASE_INPUT, CONTEXT),
        expectCode("storage_error"),
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

test("retrieve matches bounded multi-token queries across content and category with AND semantics", async () => {
  await withStore(async (filePath) => {
    const provider = await createSqliteMemoryProvider({ filePath });
    try {
      await provider.store(
        {
          ...BASE_INPUT,
          category: "economics",
          content: "Round trip to north depot costs 2 tools and yields 12 alloy.",
        },
        CONTEXT,
      );
      await provider.store(
        {
          ...BASE_INPUT,
          category: "route",
          content: "South ridge avoids flood hazard.",
        },
        CONTEXT,
      );

      const cases: readonly {
        readonly label: string;
        readonly query: string;
        readonly expectedCount: number;
      }[] = [
        { label: "cross-field category + content tokens match", query: "economics alloy depot", expectedCount: 1 },
        { label: "case-insensitive duplicate tokens match", query: "ALLOY alloy DEPOT", expectedCount: 1 },
        { label: "AND semantics rejects partial token miss", query: "economics flood", expectedCount: 0 },
        { label: "whitespace-only query returns all scoped records", query: "   ", expectedCount: 2 },
        {
          label: "tokens beyond the 8-token cap are bounded cleanly",
          query: "round trip north depot costs tools yields alloy extra_ninth_token",
          expectedCount: 1,
        },
      ];

      for (const testCase of cases) {
        const result = await provider.retrieve(
          { query: testCase.query, scope: SCOPE },
          CONTEXT,
        );
        assert.equal(result.items.length, testCase.expectedCount, testCase.label);
      }
    } finally {
      await closeProvider(provider);
    }
  });

  test("filters expired volatile/stage memories from active retrieval and retires by ref or stage goal without touching durable records", async () => {
    let now = 10_000;
    const provider = await createSqliteMemoryProvider({
      filePath: ":memory:",
      clock: () => now,
    });
    try {
      const durable = await provider.store(
        {
          ...BASE_INPUT,
          category: "hazard",
          content: "Durable hazard lesson on same stage.",
          relatedGoalIds: ["ws_stage_1"],
          freshness: { status: "recent", verifiedAt: now },
        },
        CONTEXT,
      );
      const stageNote = await provider.store(
        {
          ...BASE_INPUT,
          category: "route",
          content: "Stage temporary note bound to ws_stage_1.",
          relatedGoalIds: ["ws_stage_1"],
          freshness: { status: "recent", verifiedAt: now, validUntil: now + 60_000 },
        },
        CONTEXT,
      );
      const volatileNote = await provider.store(
        {
          ...BASE_INPUT,
          category: "resource",
          content: "Transient outcrop snapshot.",
          freshness: { status: "recent", verifiedAt: now, validUntil: now + 5_000 },
        },
        CONTEXT,
      );

      now += 10_000;
      const active = await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
      assert.deepEqual(
        active.items.map((item) => item.ref.resourceId).sort(),
        [durable.ref.resourceId, stageNote.ref.resourceId].sort(),
      );

      const withHistory = await provider.retrieve(
        { query: "", scope: SCOPE, includeHistorical: true },
        CONTEXT,
      );
      assert.equal(withHistory.items.length, 3);

      const stageRetired = await provider.retire!(
        { relatedGoalId: "ws_stage_1", onlyExpiring: true, reason: "stage closed" },
        CONTEXT,
      );
      assert.deepEqual(stageRetired, {
        retiredCount: 1,
        retiredResourceIds: [stageNote.ref.resourceId],
      });

      const afterStageClose = await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
      assert.deepEqual(
        afterStageClose.items.map((item) => item.ref.resourceId),
        [durable.ref.resourceId],
      );

      const refRetired = await provider.retire!(
        { ref: durable.ref, reason: "manually retired" },
        CONTEXT,
      );
      assert.deepEqual(refRetired, {
        retiredCount: 1,
        retiredResourceIds: [durable.ref.resourceId],
      });
      const afterManualRetire = await provider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
      assert.equal(afterManualRetire.items.length, 0);
      assert.ok(volatileNote.ref.resourceId.length > 0);

      // Missing ref returns zero retired; foreign scope, stale anchors, aborted signal, and malformed inputs fail closed.
      const missingRes = await provider.retire!(
        { ref: { ...durable.ref, resourceId: "mem_missing" }, reason: "absent" },
        CONTEXT,
      );
      assert.deepEqual(missingRes, { retiredCount: 0, retiredResourceIds: [] });

      const aborted = new AbortController();
      aborted.abort();
      await assert.rejects(
        () => provider.retire!({ ref: durable.ref, reason: "cancel" }, { ...CONTEXT, signal: aborted.signal }),
        (err: unknown) => err instanceof DomainProviderError && err.code === "cancelled",
      );

      const errorCases: readonly { readonly name: string; readonly input: unknown; readonly ctx?: MemoryCallContext; readonly code: string }[] = [
        { name: "foreign scope", input: { ref: durable.ref }, ctx: { ...CONTEXT, scope: OTHER_SCOPE }, code: "permission_denied" },
        { name: "wrong providerId", input: { ref: { ...durable.ref, providerId: "memory:other" } }, code: "permission_denied" },
        { name: "stale revision", input: { ref: { ...durable.ref, revision: "stale_rev" } }, code: "stale_reference" },
        { name: "both ref and relatedGoalId", input: { ref: durable.ref, relatedGoalId: "ws_1" }, code: "invalid_input" },
        { name: "neither ref nor relatedGoalId", input: { reason: "empty" }, code: "invalid_input" },
        { name: "unanchored ref", input: { ref: { providerId: durable.ref.providerId, resourceType: "memory", resourceId: durable.ref.resourceId } }, code: "invalid_input" },
        { name: "non-boolean onlyExpiring", input: { relatedGoalId: "ws_1", onlyExpiring: "yes" }, code: "invalid_input" },
        { name: "empty reason", input: { relatedGoalId: "ws_1", reason: "  " }, code: "invalid_input" },
      ];
      for (const row of errorCases) {
        await assert.rejects(
          () => provider.retire!(row.input as never, row.ctx ?? CONTEXT),
          (err: unknown) => err instanceof DomainProviderError && err.code === row.code,
          row.name,
        );
      }

      await assert.rejects(
        () => provider.retrieve({ query: "", scope: SCOPE, includeHistorical: "yes" as never }, CONTEXT),
        (err: unknown) => err instanceof DomainProviderError && err.code === "invalid_input",
      );
    } finally {
      await closeProvider(provider);
    }
  });
});

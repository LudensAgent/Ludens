import assert from "node:assert/strict";
import fs, { rmdirSync } from "node:fs";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { CONTRACT_VERSION } from "@ludensagent/cognitive-resources/contracts";
import type { KnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge";
import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory";
import type { ExecutionControlRecord } from "@ludensagent/core/execution";
import { createWakeupDeliveryKey } from "@ludensagent/core/events";
import type {
  KnowledgeStore,
  MemoryPartitionScope,
} from "@ludensagent/composition/stores";
import {
  createDeploymentStores,
  DEFAULT_SESSION_FILE_MAX_TERMINAL_RECORDS,
  hindsightBankIdForScope,
} from "@ludensagent/composition/stores";

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-stores-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}

function fakeMemory(closed: { value: boolean }): MemoryProvider {
  return {
    identity: {
      providerId: "memory:test",
      domain: "memory",
      implementationVersion: "1",
      contractVersion: CONTRACT_VERSION,
    },
    async health() {
      return { status: "ok" } as never;
    },
    async store() {
      return {} as never;
    },
    async read() {
      return null;
    },
    async retrieve() {
      return { items: [], diagnostics: {} } as never;
    },
    async close() {
      closed.value = true;
    },
  };
}

function fakeKnowledge(closed: { value: boolean }): KnowledgeStore {
  const provider: KnowledgeProvider = {
    identity: {
      providerId: "knowledge:test",
      domain: "knowledge",
      implementationVersion: "1",
      contractVersion: CONTRACT_VERSION,
    },
    async health() {
      return { status: "ok" } as never;
    },
    async discover() {
      return { items: [], diagnostics: {} } as never;
    },
    async search() {
      return { items: [], diagnostics: {} } as never;
    },
    async read() {
      return null;
    },
    async close() {
      closed.value = true;
    },
  };
  return {
    ...provider,
    async ingest() {
      return {} as never;
    },
    async update() {
      return {} as never;
    },
  };
}

function record(
  sessionId: string,
  executionId: string
): ExecutionControlRecord {
  return {
    executionId,
    origin: {
      sessionId,
      turnId: `turn-${executionId}`,
      runId: `run-${executionId}`,
      toolCallId: `call-${executionId}`,
    },
    binding: { portId: "p", scopeId: "s" },
    capability: "test",
    idempotencyKey: `key-${executionId}`,
    requestFingerprint: `fingerprint-${executionId}`,
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1,
    updatedAt: 1,
    knowledge: "known",
    refSync: "synced",
    notifications: [],
  };
}

function wakeupRecord(key: string, sessionId: string) {
  return {
    deliveryKey: key,
    sessionId,
    stage: "received" as const,
    eventId: "event-1",
    sourceId: "source-1",
    updatedAt: 1,
    attempts: 0,
  };
}

describe("createDeploymentStores", () => {
  it("skips directory scans for cached providers and still checks cold opens", async (t) => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      const shared = { kind: "shared", profileId: "probe" } as const;
      const partition = { kind: "world", profileId: "probe", worldKey: "world" } as const;
      try {
        const world = stores.openWorldProvider("world");
        await world.health();
        const sharedMemory = await stores.getMemoryProvider(shared);
        const worldMemory = await stores.getMemoryProvider(partition);
        const scan = t.mock.method(fs, "readdirSync");
        syncBuiltinESMExports();
        try {
          assert.equal(stores.openWorldProvider("world"), world);
          assert.equal(await stores.getMemoryProvider(shared), sharedMemory);
          assert.equal(await stores.getMemoryProvider(partition), worldMemory);
          assert.equal(scan.mock.callCount(), 0, "warm opens must not scan any directory");
          assert.throws(() => stores.openWorldProvider("WORLD"), /collides/);
          await assert.rejects(stores.getMemoryProvider({ ...shared, profileId: "PROBE" }), /collides/);
          await assert.rejects(stores.getMemoryProvider({ ...partition, worldKey: "WORLD" }), /collides/);
          assert.ok(scan.mock.callCount() >= 3, "new spellings require filesystem checks");
        } finally {
          scan.mock.restore();
          syncBuiltinESMExports();
        }
      } finally {
        await stores.close();
      }
    });
  });

  it("creates default stores and closes them in order", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({
        dataDir: dir,
        clock: () => 1_000,
      });
      const memory = await stores.getMemoryProvider({
        kind: "shared",
        profileId: "profile",
      });
      assert.equal(
        memory,
        await stores.getMemoryProvider({
          kind: "shared",
          profileId: "profile",
        })
      );
      await stores.getMemoryProvider({
        kind: "shared",
        profileId: "profile2",
      });
      const world = stores.openWorldProvider("world-1");
      assert.equal(world, stores.openWorldProvider("world-1"));
      await Promise.all([stores.close(), stores.close()]);
      assert.deepEqual(stores.closeOrder, [
        "l4_runtime",
        "registry",
        "session_storage",
        "knowledge",
        "world:world-1",
        "memory:shared:profile",
        "memory:shared:profile2",
      ]);
      await stores.close();
      assert.equal(stores.closeOrder.length, 7);
      await assert.rejects(
        () =>
          stores.getMemoryProvider({ kind: "shared", profileId: "profile" }),
        /closed/
      );
      assert.throws(() => stores.openWorldProvider("world-2"), /closed/);
    });
  });

  it("opens and operates the default Memory and Knowledge databases off the main thread", async (t) => {
    await withTempDir(async (dir) => {
      const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
      const stores = await createDeploymentStores({ dataDir: dir });
      try {
        const memory = await stores.getMemoryProvider({ kind: "shared", profileId: "worker" });
        const scope = { type: "agent", agentId: "worker" } as const;
        const context = { scope };
        const saved = await memory.store({
          kind: "experience", claim: "fact", category: "test", content: "Recorded", scope,
          provenance: { kind: "agent_experience", recordedAt: 1 }, evidenceRefs: [], occurredAt: 1,
        }, context);
        assert.deepEqual((await memory.retrieve({ query: "Recorded", scope }, context)).items[0]?.ref, saved.ref);
        const doc = await stores.knowledge.ingest({
          domain: { domainId: "test", authority: "unknown" },
          source: { canonicalId: "doc", authority: "unknown", fetchedAt: 1 }, content: "Recorded",
        }, context);
        assert.equal((await stores.knowledge.search({ query: "Recorded" }, context)).items[0]?.ref.revision, doc.document.revision);
        assert.deepEqual(prepare.mock.calls.map((call) => call.arguments[0])
          .filter((sql) => /\b(?:memory_records|knowledge_chunk_fts|knowledge_meta|memory_meta)\b/.test(sql)), []);
        await stores.close();
        assert.equal((await memory.health()).status, "unavailable");
        assert.equal((await stores.knowledge.health()).status, "unavailable");
      } finally {
        await stores.close();
      }
    });
  });

  it("uses the documented default paths", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      await stores.getMemoryProvider({ kind: "shared", profileId: "p" });
      await stores.getMemoryProvider({
        kind: "world",
        profileId: "p",
        worldKey: "w",
      });
      try {
        const world = stores.openWorldProvider("w");
        assert.deepEqual(await world.health(), { status: "healthy" });
        for (const path of [
          ["deployment"],
          ["deployment", "knowledge.sqlite"],
          ["profiles", "p", "memory", "shared.sqlite"],
          ["profiles", "p", "memory", "world", "w.sqlite"],
          ["deployment", "worlds", "w.sqlite"],
          ["sessions"],
        ]) {
          await access(join(dir, ...path));
        }
      } finally {
        await stores.close();
      }
    });
  });

  it("can reopen a world after its SQLite provider fails to start", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      try {
        const path = join(dir, "deployment", "worlds", "w.sqlite");
        await mkdir(path, { recursive: true });
        const failed = stores.openWorldProvider("w");
        assert.equal((await failed.health()).status, "unavailable");
        rmdirSync(path);
        const collision = join(dir, "deployment", "worlds", "W.sqlite");
        await writeFile(collision, "");
        assert.throws(() => stores.openWorldProvider("w"), /collides/);
        await rm(collision);
        const reopened = stores.openWorldProvider("w");
        assert.notEqual(reopened, failed);
        assert.deepEqual(await reopened.health(), { status: "healthy" });
      } finally {
        await stores.close();
      }
    });
  });

  it("routes journal records per Session", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      await stores.journal.reserve(record("session-a", "exec-a"));
      await stores.journal.reserve(record("session-b", "exec-b"));
      assert.equal((await stores.journal.get("exec-a"))?.executionId, "exec-a");
      assert.equal(await stores.journal.get("missing"), null);
      assert.equal(
        (
          await stores.journal.findByKey(
            { portId: "p", scopeId: "s" },
            "session-a",
            "key-exec-a"
          )
        )?.executionId,
        "exec-a"
      );
      assert.equal(
        (await stores.journal.listPending({ limit: 10 })).records.length,
        2
      );
      assert.equal(
        (
          await stores.journal.listPending({
            sessionId: "session-a",
            limit: 10,
          })
        ).records.length,
        1
      );
      const current = await stores.journal.get("exec-a");
      assert.ok(current !== null);
      await stores.journal.compareAndSet(
        { ...current, version: current.version + 1, updatedAt: 2 },
        current.version
      );
      assert.equal((await stores.journal.get("exec-a"))?.updatedAt, 2);
      await stores.close();
    });
  });

  it("paginates deployment-wide pending records deterministically", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      await stores.journal.reserve({
        ...record("session-a", "exec-3"),
        createdAt: 3,
        updatedAt: 3,
      });
      await stores.journal.reserve({
        ...record("session-b", "exec-1"),
        createdAt: 1,
        updatedAt: 1,
      });
      await stores.journal.reserve({
        ...record("session-a", "exec-2"),
        createdAt: 2,
        updatedAt: 2,
      });
      const first = await stores.journal.listPending({ limit: 2 });
      assert.deepEqual(
        first.records.map((entry) => entry.executionId),
        ["exec-1", "exec-2"]
      );
      assert.equal(first.nextCursor, "offset:2");
      const second = await stores.journal.listPending({
        limit: 2,
        cursor: first.nextCursor,
      });
      assert.deepEqual(
        second.records.map((entry) => entry.executionId),
        ["exec-3"]
      );
      assert.equal(second.nextCursor, undefined);
      const reset = await stores.journal.listPending({
        limit: 1,
        cursor: "bogus",
      });
      assert.equal(reset.records[0]?.executionId, "exec-1");
      await stores.close();
    });
  });

  it("routes wakeup deliveries per Session", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      const keyA = createWakeupDeliveryKey("session-a", "delivery-1");
      const keyB = createWakeupDeliveryKey("session-b", "delivery-2");
      await stores.wakeupDelivery.save(keyA, wakeupRecord(keyA, "session-a"));
      await stores.wakeupDelivery.save(keyB, wakeupRecord(keyB, "session-b"));
      assert.equal(
        (await stores.wakeupDelivery.find(keyA))?.sessionId,
        "session-a"
      );
      await stores.wakeupDelivery.save(
        "manual-key",
        wakeupRecord("manual-key", "session-b")
      );
      assert.equal(
        (await stores.wakeupDelivery.find("manual-key"))?.sessionId,
        "session-b"
      );
      assert.equal(
        (await stores.wakeupDelivery.list?.("session-a"))?.length,
        1
      );
      await stores.wakeupDelivery.clearSession?.("session-a");
      assert.equal(await stores.wakeupDelivery.find(keyA), null);
      assert.equal(
        (await stores.wakeupDelivery.list?.("session-b"))?.length,
        2
      );
      await stores.close();
    });
  });

  it("leaves injected providers open and validates their identity", async () => {
    await withTempDir(async (dir) => {
      const memoryClosed = { value: false };
      const knowledgeClosed = { value: false };
      const scopes: MemoryPartitionScope[] = [];
      let knowledgeCalls = 0;
      const stores = await createDeploymentStores({
        dataDir: dir,
        memoryProvider(scope) {
          scopes.push(scope);
          return fakeMemory(memoryClosed);
        },
        knowledgeProvider() {
          knowledgeCalls += 1;
          return fakeKnowledge(knowledgeClosed);
        },
      });
      const first = await stores.getMemoryProvider({
        kind: "world",
        profileId: "p",
        worldKey: "W",
      });
      const second = await stores.getMemoryProvider({
        kind: "world",
        profileId: "p",
        worldKey: "W",
      });
      assert.equal(first, second);
      assert.equal(scopes.length, 1);
      await stores.getMemoryProvider({
        kind: "world",
        profileId: "p",
        worldKey: "W",
      });
      await assert.rejects(
        () =>
          stores.getMemoryProvider({
            kind: "world",
            profileId: "p",
            worldKey: "w",
          }),
        /collides/
      );
      assert.equal(knowledgeCalls, 1);
      await stores.close();
      assert.equal(memoryClosed.value, false);
      assert.equal(knowledgeClosed.value, false);
      assert.deepEqual(stores.closeOrder, [
        "l4_runtime",
        "registry",
        "session_storage",
      ]);
    });
  });

  it("keeps ingestion and reads on the same injected knowledge provider", async () => {
    await withTempDir(async (dir) => {
      const closed = { value: false };
      let content = "";
      const knowledge = {
        ...fakeKnowledge(closed),
        async ingest(input: unknown) {
          content = (input as { content?: string }).content ?? "empty";
          return {} as never;
        },
        async search() {
          return {
            items:
              content === ""
                ? []
                : [
                    {
                      title: "ingested",
                      snippet: content,
                      ref: {
                        providerId: "knowledge:test",
                        resourceType: "document",
                        resourceId: "doc-1",
                        revision: "1",
                      },
                    },
                  ],
            diagnostics: { completeness: "complete" },
          } as never;
        },
      };
      const stores = await createDeploymentStores({
        dataDir: dir,
        knowledgeProvider: () => knowledge,
      });
      await stores.knowledge.ingest({ content: "grid" } as never, {} as never);
      const found = await stores.knowledge.search(
        { query: "grid" } as never,
        {} as never
      );
      assert.equal(found.items[0]?.snippet, "grid");
      await stores.close();
      assert.equal(closed.value, false);
    });
  });

  it("fails closed for invalid injected providers", async () => {
    await withTempDir(async (dir) => {
      const wrongDomain = {
        ...fakeKnowledge({ value: false }),
        identity: {
          providerId: "x",
          domain: "memory",
          implementationVersion: "1",
          contractVersion: CONTRACT_VERSION,
        },
      };
      await assert.rejects(
        () =>
          createDeploymentStores({
            dataDir: dir,
            knowledgeProvider: () => wrongDomain as never,
          }),
        /identity.domain/
      );
      const missingIngest = {
        ...fakeKnowledge({ value: false }),
      } as Record<string, unknown>;
      delete missingIngest.ingest;
      await assert.rejects(
        () =>
          createDeploymentStores({
            dataDir: dir,
            knowledgeProvider: () => missingIngest as never,
          }),
        /ingest and update/
      );
      const stores = await createDeploymentStores({
        dataDir: dir,
        memoryProvider: () =>
          ({
            ...fakeMemory({ value: false }),
            identity: {
              providerId: "x",
              domain: "memory",
              implementationVersion: "1",
              contractVersion: "0.0.0",
            },
          }) as never,
      });
      await assert.rejects(
        () => stores.getMemoryProvider({ kind: "shared", profileId: "p" }),
        /contractVersion/
      );
      await stores.close();
    });
  });

  it("retries a failed memory factory", async () => {
    await withTempDir(async (dir) => {
      let calls = 0;
      const stores = await createDeploymentStores({
        dataDir: dir,
        memoryProvider: () => {
          calls += 1;
          if (calls === 1) {
            throw new Error("factory failed");
          }
          return fakeMemory({ value: false });
        },
      });
      await assert.rejects(
        () => stores.getMemoryProvider({ kind: "shared", profileId: "p" }),
        /factory failed/
      );
      const collision = join(dir, "profiles", "P");
      await mkdir(collision, { recursive: true });
      await assert.rejects(stores.getMemoryProvider({ kind: "shared", profileId: "p" }), /collides/);
      rmdirSync(collision);
      const provider = await stores.getMemoryProvider({
        kind: "shared",
        profileId: "p",
      });
      assert.equal(provider.identity.providerId, "memory:test");
      assert.equal(calls, 2);
      await stores.close();
    });
  });

  it("rejects invalid partition keys and case-fold collisions", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      const invalid: { readonly name: string; readonly scope: MemoryPartitionScope }[] = [
        { name: "empty profile", scope: { kind: "shared", profileId: "" } },
        { name: "dot profile", scope: { kind: "shared", profileId: ".." } },
        { name: "separator profile", scope: { kind: "shared", profileId: "a/b" } },
        { name: "reserved CON", scope: { kind: "shared", profileId: "CON" } },
        { name: "reserved LPT1", scope: { kind: "shared", profileId: "LPT1" } },
        { name: "trailing dot", scope: { kind: "shared", profileId: "p." } },
        { name: "trailing space", scope: { kind: "shared", profileId: "p " } },
        {
          name: "separator world",
          scope: { kind: "world", profileId: "p", worldKey: "a\\b" },
        },
        {
          name: "reserved world",
          scope: { kind: "world", profileId: "p", worldKey: "nul" },
        },
      ];
      for (const { name, scope } of invalid) {
        await assert.rejects(
          () => stores.getMemoryProvider(scope),
          name
        );
      }
      await stores.getMemoryProvider({ kind: "shared", profileId: "Profile" });
      await assert.rejects(
        () => stores.getMemoryProvider({ kind: "shared", profileId: "profile" }),
        /collides/
      );
      stores.openWorldProvider("World");
      assert.throws(() => stores.openWorldProvider("world"), /collides/);
      await assert.rejects(
        () =>
          stores.getMemoryProvider({
            kind: "shared",
            profileId: "a".repeat(129),
          }),
        /at most 128/
      );
      await assert.rejects(
        () => stores.getMemoryProvider(null as never),
        /scope is invalid/
      );
      await stores.close();
    });
  });

  it("resumes journal and wakeup scans across a restart", async () => {
    await withTempDir(async (dir) => {
      const first = await createDeploymentStores({ dataDir: dir });
      await first.journal.reserve(record("session-r", "exec-r"));
      await first.close();
      const second = await createDeploymentStores({ dataDir: dir });
      await writeFile(join(dir, "sessions", "note.txt"), "x");
      assert.equal(
        (await second.journal.get("exec-r"))?.executionId,
        "exec-r"
      );
      assert.equal(
        (await second.journal.listPending({ limit: 10 })).records.length,
        1
      );
      assert.equal(await second.wakeupDelivery.find("0:x"), null);
      assert.equal(await second.wakeupDelivery.find("99:short"), null);
      assert.equal(await second.wakeupDelivery.find("not-present"), null);
      await rm(join(dir, "sessions"), { recursive: true, force: true });
      assert.equal(await second.journal.get("exec-never-seen"), null);
      assert.deepEqual(
        (await second.journal.listPending({ limit: 10 })).records,
        []
      );
      assert.equal(await second.wakeupDelivery.find("missing-after-rm"), null);
      await second.close();
    });
  });

  it("fails closed for malformed provider identities and config", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({
        dataDir: dir,
        memoryProvider: (scope) => {
          if (scope.kind === "shared" && scope.profileId === "missing") {
            return {} as never;
          }
          return {
            ...fakeMemory({ value: false }),
            identity: {
              providerId: "",
              domain: "memory",
              implementationVersion: "1",
              contractVersion: CONTRACT_VERSION,
            },
          } as never;
        },
      });
      await assert.rejects(
        () =>
          stores.getMemoryProvider({ kind: "shared", profileId: "missing" }),
        /identity is unavailable/
      );
      await assert.rejects(
        () =>
          stores.getMemoryProvider({ kind: "shared", profileId: "empty" }),
        /providerId must be non-empty/
      );
      await stores.close();
    });
    await assert.rejects(
      () => createDeploymentStores(null as never),
      /dataDir/
    );
    await assert.rejects(
      () => createDeploymentStores({ dataDir: "" }),
      /dataDir/
    );
  });

  it("detects case-fold collisions after a restart", async () => {
    await withTempDir(async (dir) => {
      const first = await createDeploymentStores({ dataDir: dir });
      await first.getMemoryProvider({ kind: "shared", profileId: "Profile" });
      first.openWorldProvider("World");
      await first.close();
      const second = await createDeploymentStores({ dataDir: dir });
      await assert.rejects(
        () =>
          second.getMemoryProvider({ kind: "shared", profileId: "profile" }),
        /collides/
      );
      assert.throws(
        () => second.openWorldProvider("world"),
        /collides/
      );
      await second.close();
    });
  });

  it("attempts every closer, reports failures, and retries pending ones", async () => {
    await withTempDir(async (dir) => {
      const stores = await createDeploymentStores({ dataDir: dir });
      stores.openWorldProvider("w");
      await stores.getMemoryProvider({ kind: "shared", profileId: "p" });
      const original = stores.knowledge.close;
      let failed = false;
      stores.knowledge.close = async function closeOnce() {
        if (!failed) {
          failed = true;
          throw new Error("close failed");
        }
        await original?.call(stores.knowledge);
      };
      await assert.rejects(() => stores.close(), /knowledge/);
      assert.ok(stores.closeOrder.includes("world:w"));
      assert.ok(stores.closeOrder.includes("memory:shared:p"));
      await stores.close();
      assert.equal(failed, true);
      await assert.rejects(
        () => stores.getMemoryProvider({ kind: "shared", profileId: "p" }),
        /closed/
      );
    });
  });

  it("closes already-opened defaults when a factory fails", async () => {
    await withTempDir(async (dir) => {
      await assert.rejects(
        () =>
          createDeploymentStores({
            dataDir: dir,
            knowledgeProvider: () => {
              throw new Error("knowledge failed");
            },
          }),
        /knowledge failed/
      );
    });
  });

  it("ignores a memory factory that rejects during close", async () => {
    await withTempDir(async (dir) => {
      let rejectFactory: (error: Error) => void = () => undefined;
      const gate = new Promise<MemoryProvider>((_resolve, reject) => {
        rejectFactory = reject;
      });
      const stores = await createDeploymentStores({
        dataDir: dir,
        memoryProvider: () => gate,
      });
      const pending = stores.getMemoryProvider({
        kind: "shared",
        profileId: "late",
      });
      pending.catch(() => undefined);
      const closing = stores.close();
      rejectFactory(new Error("late failure"));
      await assert.rejects(pending, /late failure/);
      await closing;
    });
  });

  it("constructs owned Hindsight memory providers per partition with collision-safe bank ids", async () => {
    const worldBank = hindsightBankIdForScope({
      kind: "world",
      profileId: "curio-test-01",
      worldKey: "curio-test-02",
    });
    const sharedBank = hindsightBankIdForScope({
      kind: "shared",
      profileId: "curio-test-01",
    });
    assert.match(worldBank, /^ludens-w-curio-test-01-curio-test-02-[0-9a-f]{12}$/);
    assert.match(sharedBank, /^ludens-s-curio-test-01-[0-9a-f]{12}$/);

    // Negative collision tests: world vs shared and hyphen boundary ambiguity must never collide.
    assert.notEqual(
      hindsightBankIdForScope({ kind: "shared", profileId: "alice" }),
      hindsightBankIdForScope({ kind: "world", profileId: "alice", worldKey: "shared" })
    );
    assert.notEqual(
      hindsightBankIdForScope({ kind: "world", profileId: "a-b", worldKey: "c" }),
      hindsightBankIdForScope({ kind: "world", profileId: "a", worldKey: "b-c" })
    );
    const sanitized = hindsightBankIdForScope({
      kind: "world",
      profileId: "p/1",
      worldKey: "w:2",
    });
    assert.match(sanitized, /^ludens-w-p_1-w_2-[0-9a-f]{12}$/);

    await withTempDir(async (dir) => {
      const seenUrls: string[] = [];
      const mockFetch: typeof globalThis.fetch = async (input) => {
        seenUrls.push(typeof input === "string" ? input : input.toString());
        return new Response(JSON.stringify({ status: "healthy" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const stores = await createDeploymentStores({
        dataDir: dir,
        hindsight: {
          baseUrl: "http://192.168.50.2:8888",
          budget: "low",
          fetch: mockFetch,
        },
      });
      const provider = await stores.getMemoryProvider({
        kind: "world",
        profileId: "curio-test-01",
        worldKey: "curio-test-02",
      });
      assert.equal(provider.identity.providerId, "memory:hindsight");
      assert.deepEqual(await provider.health(), { status: "healthy" });
      assert.equal(seenUrls[0], "http://192.168.50.2:8888/health");
      await assert.rejects(() => access(join(dir, "profiles")));
      await stores.close();
      assert.equal((await provider.health()).status, "unavailable");
    });
  });

  it("validates sessionFileMaxTerminalRecords and exposes a positive default", async () => {
    assert.equal(DEFAULT_SESSION_FILE_MAX_TERMINAL_RECORDS, 2_000);
    await withTempDir(async (dir) => {
      for (const bad of [-1, 2.5, Number.NaN]) {
        await assert.rejects(
          createDeploymentStores({
            dataDir: dir,
            sessionFileMaxTerminalRecords: bad,
          }),
          /sessionFileMaxTerminalRecords/
        );
      }
      const stores = await createDeploymentStores({
        dataDir: dir,
        sessionFileMaxTerminalRecords: 0,
      });
      await stores.close();
    });
  });
});

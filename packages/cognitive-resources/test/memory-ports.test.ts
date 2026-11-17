import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  DomainProviderError,
} from "@ludens/cognitive-resources/contracts";
import type {
  MemoryExactRef,
  MemoryWriteInput,
} from "@ludens/cognitive-resources/memory";
import {
  createSqliteMemoryBackend,
} from "@ludens/cognitive-resources/memory/sqlite/backend";

// These tests cross the internal Memory ports directly. They exercise
// contract guarantees (authority, scope, anchors, cursor validation) that the
// public provider also relies on, and use raw SQLite only to simulate stored
// corruption that the port API cannot create.

const SCOPE = { type: "agent", agentId: "agent-ports" } as const;
const OTHER_SCOPE = { type: "agent", agentId: "agent-other" } as const;

function expectCode(
  code: ConstructorParameters<typeof DomainProviderError>[0],
) {
  return (error: unknown): boolean => {
    assert.equal(error instanceof DomainProviderError, true);
    assert.equal((error as DomainProviderError).code, code);
    return true;
  };
}

const INPUT: MemoryWriteInput = {
  kind: "experience",
  claim: "fact",
  category: "episodic",
  content: "A torch burns out after a while.",
  scope: SCOPE,
  provenance: {
    kind: "agent_experience",
    recordedAt: 2_000,
    actorId: "agent-ports",
  },
  evidenceRefs: [],
  occurredAt: 1_900,
  recordedAt: 2_000,
};

async function withBackend(
  run: (
    filePath: string,
    backend: Awaited<ReturnType<typeof createSqliteMemoryBackend>>,
  ) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-memory-ports-"));
  const filePath = join(directory, "memory.db");
  const backend = await createSqliteMemoryBackend({ filePath });
  try {
    await run(filePath, backend);
  } finally {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("backend options are validated at the seam", async () => {
  const cases: readonly {
    readonly name: string;
    readonly options: unknown;
    readonly field: string;
  }[] = [
    { name: "null options", options: null, field: "filePath" },
    { name: "empty path", options: { filePath: "" }, field: "filePath" },
    {
      name: "empty provider id",
      options: { filePath: ":memory:", providerId: "" },
      field: "providerId",
    },
  ];
  for (const testCase of cases) {
    await assert.rejects(
      createSqliteMemoryBackend(testCase.options as never),
      (error: unknown) =>
        expectCode("invalid_input")(error) &&
        (error as DomainProviderError).message.startsWith(testCase.field),
      testCase.name,
    );
  }
});

test("MemoryStore is the canonical authority with exact anchored reads", async () => {
  await withBackend(async (_filePath, backend) => {
    const written = await backend.store.write(INPUT, SCOPE);
    assert.equal(written.deduplicated, undefined);
    assert.equal(written.recordedAt, 2_000);

    const found = await backend.store.read(written.ref, SCOPE);
    assert.equal(found.status, "found");
    if (found.status !== "found") {
      return;
    }
    assert.deepEqual(found.record.ref, written.ref);
    assert.equal(found.record.content, INPUT.content);
    assert.deepEqual(found.record.provenance, INPUT.provenance);

    assert.deepEqual(
      await backend.store.read(
        { ...written.ref, resourceId: "missing" },
        SCOPE,
      ),
      { status: "not_found" },
    );
    assert.deepEqual(
      await backend.store.read(
        { ...written.ref, revision: "2" },
        SCOPE,
      ),
      { status: "stale" },
    );
    assert.deepEqual(
      await backend.store.read(
        { ...written.ref, contentHash: "sha256:other" },
        SCOPE,
      ),
      { status: "stale" },
    );
  });
});

test("store and retriever enforce trusted scope and anchor rules", async () => {
  await withBackend(async (_filePath, backend) => {
    const written = await backend.store.write(INPUT, SCOPE);

    await assert.rejects(
      async () => backend.store.write(INPUT, OTHER_SCOPE),
      expectCode("permission_denied"),
    );
    await assert.rejects(
      async () =>
        backend.store.read({ ...written.ref, providerId: "memory:other" }, SCOPE),
      expectCode("permission_denied"),
    );
    const foreign = await backend.store.write(
      { ...INPUT, scope: OTHER_SCOPE },
      OTHER_SCOPE,
    );
    await assert.rejects(
      async () => backend.store.read(foreign.ref, SCOPE),
      expectCode("permission_denied"),
    );
    await assert.rejects(
      async () =>
        backend.store.read({ ...written.ref, resourceType: "knowledge" }, SCOPE),
      expectCode("invalid_input"),
    );
    const unanchored = {
      providerId: written.ref.providerId,
      resourceType: "memory",
      resourceId: written.ref.resourceId,
    };
    await assert.rejects(
      async () => backend.store.read(unanchored as MemoryExactRef, SCOPE),
      expectCode("invalid_input"),
    );

    const retrieved = await backend.retriever.retrieve(
      { query: "torch", scope: SCOPE },
      SCOPE,
    );
    assert.equal(retrieved.items.length, 1);
    assert.equal(retrieved.items[0]?.ref.resourceId, written.ref.resourceId);

    await assert.rejects(
      async () =>
        backend.retriever.retrieve({ query: "torch", scope: SCOPE }, OTHER_SCOPE),
      expectCode("permission_denied"),
    );
    await assert.rejects(
      async () =>
        backend.retriever.retrieve(
          {
            query: "torch",
            scope: SCOPE,
            cursor: Buffer.from("[]", "utf8").toString("base64url"),
          },
          SCOPE,
        ),
      expectCode("invalid_input"),
    );
  });
});

test("idempotent replay returns the original canonical ref", async () => {
  await withBackend(async (_filePath, backend) => {
    const first = await backend.store.write(
      { ...INPUT, idempotencyKey: "port-write" },
      SCOPE,
    );
    const replay = await backend.store.write(
      { ...INPUT, idempotencyKey: "port-write" },
      SCOPE,
    );
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(replay.ref, first.ref);
    assert.equal(replay.recordedAt, first.recordedAt);
  });
});

test("corrupt stored applicability fails the exact read closed", async () => {
  const cases: readonly {
    readonly name: string;
    readonly stored: unknown;
  }[] = [
    { name: "unknown key", stored: { environment: "fixture" } },
    { name: "non-string known key", stored: { gameVersion: 1 } },
  ];
  for (const [index, testCase] of cases.entries()) {
    await withBackend(async (filePath, backend) => {
      const written = await backend.store.write(
        { ...INPUT, content: `Corruption case ${index}.` },
        SCOPE,
      );
      const database = new DatabaseSync(filePath);
      database
        .prepare(
          "UPDATE memory_records SET applicability_json = ? WHERE resource_id = ?",
        )
        .run(JSON.stringify(testCase.stored), written.ref.resourceId);
      database.close();

      await assert.rejects(
        async () => backend.store.read(written.ref, SCOPE),
        expectCode("storage_error"),
        testCase.name,
      );
    });
  }
});

test("health and close report lifecycle without leaking storage handles", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-memory-ports-"));
  const filePath = join(directory, "memory.db");
  const backend = await createSqliteMemoryBackend({ filePath });
  try {
    assert.deepEqual(await backend.health(), { status: "healthy" });
  } finally {
    await backend.close();
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
  assert.deepEqual(await backend.health(), {
    status: "unavailable",
    reason: "provider is closed",
  });
  await assert.rejects(
    async () =>
      backend.retriever.retrieve({ query: "", scope: SCOPE }, SCOPE),
    expectCode("provider_unavailable"),
  );
});

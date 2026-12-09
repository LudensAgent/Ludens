import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  DomainProviderError,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  MemoryExactRef,
  MemoryRecord,
  MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory";
import {
  createSqliteMemoryBackend,
} from "@ludensagent/cognitive-resources/memory/sqlite/backend";
import {
  createMemoryProvider,
} from "@ludensagent/cognitive-resources/memory-sqlite";
import type {
  MemoryBackend,
} from "@ludensagent/cognitive-resources/memory-sqlite";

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

test("tampered content is rejected against its stored payload hash", async () => {
  await withBackend(async (filePath, backend) => {
    const written = await backend.store.write(INPUT, SCOPE);
    const database = new DatabaseSync(filePath);
    database
      .prepare("UPDATE memory_records SET content = ? WHERE resource_id = ?")
      .run("Tampered content.", written.ref.resourceId);
    database.close();

    await assert.rejects(
      async () => backend.store.read(written.ref, SCOPE),
      expectCode("storage_error"),
    );
  });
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

test("the provider composes over an injected Memory backend", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-memory-ports-"));
  const filePath = join(directory, "memory.db");
  const backend = await createSqliteMemoryBackend({ filePath });
  const provider = createMemoryProvider({ backend });
  try {
    const written = await provider.store(INPUT, { scope: SCOPE });
    const read = await provider.read({ ref: written.ref }, { scope: SCOPE });
    assert.equal(read?.record.content, INPUT.content);
    assert.equal((await provider.health()).status, "healthy");
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});

test("memory composition rejects a missing backend", () => {
  assert.throws(
    () => createMemoryProvider(null as never),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  assert.throws(
    () => createMemoryProvider({ backend: null as never }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  assert.throws(
    () =>
      createMemoryProvider({
        backend: createFakeMemoryBackend(),
        ownership: "nobody" as never,
      }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  assert.throws(
    () =>
      createMemoryProvider({
        backend: {
          providerId: "",
          store: {} as never,
          retriever: {} as never,
          health: async () => ({ status: "healthy" as const }),
          close: async () => {},
        },
      }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
  assert.throws(
    () =>
      createMemoryProvider({
        backend: {
          providerId: "memory:fake",
          store: {} as never,
          retriever: {} as never,
          health: async () => ({ status: "healthy" as const }),
          close: async () => {},
        },
        providerId: "",
      }),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "invalid_input",
  );
});

function createFakeMemoryBackend(): MemoryBackend {
  const records = new Map<string, MemoryRecord>();
  let sequence = 0;
  return {
    providerId: "memory:fake",
    store: {
      async write(input) {
        sequence += 1;
        const ref: MemoryExactRef = {
          providerId: "memory:fake",
          resourceType: "memory",
          resourceId: `fake-${sequence}`,
          revision: "1",
          contentHash: `sha256:fake-${sequence}`,
        };
        const record: MemoryRecord = {
          ref,
          scope: input.scope,
          kind: input.kind,
          claim: input.claim,
          category: input.category,
          content: input.content,
          ...(input.contentMediaType === undefined
            ? {}
            : { contentMediaType: input.contentMediaType }),
          provenance: input.provenance,
          evidenceRefs: input.evidenceRefs ?? [],
          occurredAt: input.occurredAt,
          recordedAt: input.recordedAt ?? 1_000,
          ...(input.applicability === undefined
            ? {}
            : { applicability: input.applicability }),
          relatedEntityIds: input.relatedEntityIds ?? [],
          relatedGoalIds: input.relatedGoalIds ?? [],
          ...(input.confidence === undefined
            ? {}
            : { confidence: input.confidence }),
          ...(input.freshness === undefined
            ? {}
            : { freshness: input.freshness }),
          ...(input.supersedes === undefined
            ? {}
            : { supersedes: input.supersedes }),
          derivedFrom: input.derivedFrom ?? [],
        };
        records.set(ref.resourceId, record);
        return { ref, recordedAt: record.recordedAt };
      },
      async read(ref) {
        const record = records.get(ref.resourceId);
        if (record === undefined) {
          return { status: "not_found" };
        }
        if (
          ref.contentHash !== undefined &&
          ref.contentHash !== record.ref.contentHash
        ) {
          return { status: "stale" };
        }
        return { status: "found", record };
      },
    },
    retriever: {
      async retrieve(query) {
        return {
          items: [...records.values()].map((record) => ({
            ref: record.ref,
            scope: record.scope,
            kind: record.kind,
            claim: record.claim,
            category: record.category,
            summary: record.content,
            ...(record.contentMediaType === undefined
              ? {}
              : { contentMediaType: record.contentMediaType }),
            provenance: record.provenance,
            evidenceRefs: record.evidenceRefs,
            occurredAt: record.occurredAt,
            recordedAt: record.recordedAt,
          })),
          diagnostics: {
            completeness: "complete",
            failedProviderIds: [],
            notQueriedProviderIds: [],
            truncated: false,
            issues: [],
          },
        };
      },
    },
    health: async () => ({ status: "healthy" }),
    close: async () => {},
  };
}

test("the provider composes with a non-SQLite fake Memory backend", async () => {
  const provider = createMemoryProvider({
    backend: createFakeMemoryBackend(),
  });
  const written = await provider.store(INPUT, { scope: SCOPE });
  assert.equal(written.ref.providerId, "memory:fake");
  const read = await provider.read({ ref: written.ref }, { scope: SCOPE });
  assert.equal(read?.record.content, INPUT.content);
  const retrieved = await provider.retrieve(
    { query: "torch", scope: SCOPE },
    { scope: SCOPE },
  );
  assert.equal(retrieved.items.length, 1);
  await provider.close?.();
});

test("memory composition binds identity and can leave the backend open", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-memory-ports-"));
  const filePath = join(directory, "memory.db");
  const backend = await createSqliteMemoryBackend({ filePath });
  try {
    assert.throws(
      () =>
        createMemoryProvider({
          backend,
          providerId: "memory:other",
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
    const provider = createMemoryProvider({
      backend,
      ownership: "caller",
    });
    await provider.store(INPUT, { scope: SCOPE });
    await provider.close?.();
    assert.equal((await backend.health()).status, "healthy");
  } finally {
    await backend.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("memory calls aborted after the backend returns do not report success", async () => {
  const base = createFakeMemoryBackend();
  const seeded = await base.store.write(INPUT, SCOPE);
  let controller: AbortController | undefined;
  const aborting: MemoryBackend = {
    ...base,
    store: {
      async write(input, scope) {
        const result = await base.store.write(input, scope);
        controller?.abort();
        return result;
      },
      async read(ref, scope) {
        const result = await base.store.read(ref, scope);
        controller?.abort();
        return result;
      },
    },
    retriever: {
      async retrieve(query, scope) {
        const result = await base.retriever.retrieve(query, scope);
        controller?.abort();
        return result;
      },
    },
  };
  const provider = createMemoryProvider({ backend: aborting });

  const cases: readonly {
    readonly name: string;
    readonly run: (context: { scope: typeof SCOPE; signal: AbortSignal }) => Promise<unknown>;
  }[] = [
    {
      name: "store",
      run: (context) => provider.store(INPUT, context),
    },
    {
      name: "read",
      run: (context) =>
        provider.read({ ref: seeded.ref }, context),
    },
    {
      name: "retrieve",
      run: (context) =>
        provider.retrieve({ query: "torch", scope: SCOPE }, context),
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

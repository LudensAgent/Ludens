import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  createWorldModelProvider,
  worldSubjectId,
  type WorldChangeEvent,
  type WorldModelProvider,
} from "@ludensagent/cognitive-resources/world";
import {
  createSqliteWorldStore,
  createWorkerSqliteWorldModelProvider,
} from "@ludensagent/cognitive-resources/world-sqlite";
import type {
  WorldProjectionRecord,
  WorldStore,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  ADDRESS,
  assertion,
  batch,
  PARTITION,
  PROPERTY,
  retraction,
  SUBJECT,
  WORLD,
  WORLD_CONTEXT,
} from "./world-test-helpers.ts";

async function withDatabase(
  work: (file: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-world-"));
  try {
    await work(join(directory, "world.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function setupSqlite(file: string): {
  readonly store: WorldStore;
  readonly provider: WorldModelProvider;
} {
  const store = createSqliteWorldStore({ filePath: file });
  return {
    store,
    provider: createWorldModelProvider({ store }),
  };
}

test("SQLite persists current state, changes and revisions across restart", async () => {
  await withDatabase(async (file) => {
    const first = setupSqlite(file);
    await first.provider.ingest(
      batch([assertion()]),
      WORLD_CONTEXT,
    );
    await first.provider.ingest(
      batch([
        assertion({
          observationId: "obs-2",
          observedAt: 1_002,
          recordedAt: 1_002,
          value: { type: "number", value: 21 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    await first.provider.close?.();

    const second = setupSqlite(file);
    const current = await second.provider.getCurrent(
      { world: WORLD },
      WORLD_CONTEXT,
    );
    assert.equal(current.revision, "r2");
    assert.equal(current.items[0]?.state.status, "known");
    if (current.items[0]?.state.status === "known") {
      assert.deepEqual(current.items[0].state.value, {
        type: "number",
        value: 21,
      });
    }

    const changes = await second.provider.getChanges(
      { world: WORLD },
      WORLD_CONTEXT,
    );
    assert.equal(changes.changes.length, 2);

    const historical = await second.provider.getAtRevision(
      { world: WORLD, revision: "r1" },
      WORLD_CONTEXT,
    );
    const historicalItem = historical.items[0];
    assert.equal(historicalItem?.state.status, "known");
    assert.ok(historicalItem !== undefined);
    if (historicalItem.state.status !== "known") {
      assert.fail("historical state must be known");
    }
    assert.deepEqual(historicalItem.state.value, {
      type: "number",
      value: 20,
      unit: "hp",
    });
    assert.equal(
      historicalItem.state.freshness.status,
      "historical",
    );

    const replay = await second.provider.ingest(
      batch([assertion()]),
      WORLD_CONTEXT,
    );
    assert.equal(replay.results[0]?.status, "duplicate");
    assert.equal(replay.revision, "r2");
    await second.provider.close?.();
  });
});

test("SQLite prunes historical rows without changing current state or cursors", async (t) => {
  const store = createSqliteWorldStore({
    filePath: ":memory:",
    retention: { maxChangesPerPartition: 1, maxRevisionsPerPartition: 3 },
  });
  const provider = createWorldModelProvider({ store, clock: () => 2_000 });
  t.after(() => provider.close?.());

  const stableProperty = { ...PROPERTY, name: "stable" };
  for (const revision of [1, 2, 3, 4, 5]) {
    const observations = [assertion({
      observationId: `retention-${revision}`,
      observedAt: 1_000 + revision,
      sourceSequence: revision,
      value: { type: "number", value: revision },
    })];
    if (revision === 1) {
      observations.push(assertion({ observationId: "stable", property: stableProperty }));
    }
    const result = await provider.ingest(batch(observations, { cursor: "fixture-cursor" }), WORLD_CONTEXT);
    assert.equal(result.revision, `r${revision}`);
  }
  const otherWorld = { ...WORLD, generation: "other-generation" };
  await provider.ingest({
    ...batch([assertion({
      observationId: "other-partition",
      world: otherWorld,
      subject: { ...SUBJECT, generation: otherWorld.generation },
    })]),
    world: otherWorld,
  }, WORLD_CONTEXT);
  const current = await provider.getCurrent({ world: WORLD }, WORLD_CONTEXT);
  await store.pruneHistory();
  assert.deepEqual(await provider.getCurrent({ world: WORLD }, WORLD_CONTEXT), current);
  await store.transaction((tx) => {
    assert.equal(tx.findObservation("retention-2"), null);
    assert.equal(tx.findObservation("retention-3"), null);
    assert.equal(tx.findObservation("retention-4")?.active, false);
    assert.equal(tx.findObservation("stable")?.active, true);
    assert.equal(tx.findObservation("retention-5")?.active, true);
    assert.equal(tx.getRevisionRecord(PARTITION, "r2"), null);
    assert.equal(tx.getRevisionRecord(PARTITION, "r3")?.revision, "r3");
    assert.equal(tx.getRevisionRecord(PARTITION, "r5")?.revision, "r5");
    assert.equal(tx.getSourceCursor(PARTITION, WORLD.adapterId), "fixture-cursor");
  });
  const changes = await provider.getChanges({ world: WORLD, sinceRevision: "r1" }, WORLD_CONTEXT);
  assert.deepEqual(changes.changes.map((change) => change.revision), ["r5"]);
  assert.equal(changes.diagnostics.completeness, "partial");
  assert.ok(changes.diagnostics.issues.some((issue) => issue.code === "history_pruned"));
  const changesAtFloor = await provider.getChanges({ world: WORLD, sinceRevision: "r4" }, WORLD_CONTEXT);
  assert.deepEqual(changesAtFloor.changes.map((change) => change.revision), ["r5"]);
  assert.equal(changesAtFloor.diagnostics.completeness, "complete");
  assert.deepEqual(changesAtFloor.diagnostics.issues, []);
  const otherChanges = await provider.getChanges({ world: otherWorld }, WORLD_CONTEXT);
  assert.deepEqual(otherChanges.changes.map((change) => change.revision), ["r1"]);
  assert.equal(otherChanges.diagnostics.completeness, "complete");
  for (const revision of ["r1", "r3"]) {
    await assert.rejects(provider.getAtRevision({ world: WORLD, revision }, WORLD_CONTEXT), {
      code: "invalid_input",
      message: "requested world revision is not available",
    });
  }
  const retained = await provider.getAtRevision({
    world: WORLD, revision: "r4", properties: [PROPERTY],
  }, WORLD_CONTEXT);
  const state = retained.items[0]?.state;
  assert.equal(state?.status, "known");
  assert.deepEqual(state.value, { type: "number", value: 4 });

  const next = await provider.ingest(batch([assertion({
    observationId: "retention-6", sourceSequence: 6, value: { type: "number", value: 6 },
  })]), WORLD_CONTEXT);
  assert.equal(next.revision, "r6");
});

test("SQLite worker prunes on cadence and reclaims a bounded number of file pages", async () => {
  await withDatabase(async (file) => {
    const provider = createWorkerSqliteWorldModelProvider({
      filePath: file,
      retention: {
        maxChangesPerPartition: 1,
        maxRevisionsPerPartition: 1,
        pruneEveryWrites: 20,
        incrementalVacuumPages: 1,
      },
    });
    try {
      for (let number = 1; number <= 20; number++) {
        const result = await provider.ingest(batch([assertion({
          observationId: `vacuum-${number}`,
          sourceSequence: number,
          value: { type: "number", value: number },
        })]), WORLD_CONTEXT);
        assert.equal(result.revision, `r${number}`);
        if (number === 19) {
          const changes = await provider.getChanges({ world: WORLD }, WORLD_CONTEXT);
          assert.equal(changes.changes.length, 19);
        }
      }
      const changes = await provider.getChanges({ world: WORLD }, WORLD_CONTEXT);
      assert.deepEqual(changes.changes.map((change) => change.revision), ["r20"]);
      assert.deepEqual(await provider.health(), { status: "healthy" });
    } finally {
      await provider.close();
    }

    const database = new DatabaseSync(file, { readOnly: true });
    const pages = database.prepare("PRAGMA page_count").get()?.page_count;
    try {
      assert.equal(database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 2);
      assert.ok(Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count) > 1);
    } finally {
      database.close();
    }

    const store = createSqliteWorldStore({ filePath: file, retention: { incrementalVacuumPages: 1 } });
    const reopened = createWorldModelProvider({ store });
    try {
      await assert.rejects(reopened.getAtRevision({ world: WORLD, revision: "r19" }, WORLD_CONTEXT), {
        code: "invalid_input",
      });
      await store.pruneHistory();
    } finally {
      await reopened.close?.();
    }
    const vacuumed = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(vacuumed.prepare("PRAGMA page_count").get()?.page_count, Number(pages) - 1);
    } finally {
      vacuumed.close();
    }
  });
});

test("SQLite prunes legacy files while leaving their vacuum mode unchanged", async () => {
  await withDatabase(async (file) => {
    const legacy = new DatabaseSync(file);
    try {
      legacy.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    } finally {
      legacy.close();
    }
    const store = createSqliteWorldStore({
      filePath: file,
      retention: { maxChangesPerPartition: 0, maxRevisionsPerPartition: 1, incrementalVacuumPages: 256 },
    });
    const provider = createWorldModelProvider({ store });
    try {
      await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
      await provider.ingest(batch([assertion({
        observationId: "legacy-2",
        observedAt: 1_002,
        value: { type: "number", value: 21 },
      })]), WORLD_CONTEXT);
      await store.pruneHistory();
      const changes = await provider.getChanges({ world: WORLD }, WORLD_CONTEXT);
      assert.deepEqual(changes.changes.map((change) => change.revision), ["r1", "r2"]);
      await assert.rejects(provider.getAtRevision({ world: WORLD, revision: "r1" }, WORLD_CONTEXT), {
        code: "invalid_input",
      });
    } finally {
      await provider.close?.();
    }
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 0);
    } finally {
      database.close();
    }
  });
});

test("SQLite recovers idempotency and source cursors", async () => {
  await withDatabase(async (file) => {
    const first = setupSqlite(file);
    await first.provider.ingest(
      batch(
        [
          assertion({
            observationId: "obs-idem",
            idempotencyKey: "idem-1",
          }),
        ],
        { cursor: "cursor-1" },
      ),
      WORLD_CONTEXT,
    );
    await first.provider.close?.();

    const second = setupSqlite(file);
    const lookup = await second.store.transaction((tx) => ({
      byKey: tx.findObservationByIdempotencyKey(
        PARTITION,
        "idem-1",
      ),
      cursor: tx.getSourceCursor(PARTITION, "adapter:fixture"),
    }));
    assert.equal(
      lookup.byKey?.observation.observationId,
      "obs-idem",
    );
    assert.equal(lookup.cursor, "cursor-1");

    const replay = await second.provider.ingest(
      batch([
        assertion({
          observationId: "obs-idem-2",
          idempotencyKey: "idem-1",
        }),
      ]),
      WORLD_CONTEXT,
    );
    assert.equal(replay.results[0]?.status, "duplicate");
    await second.provider.close?.();
  });
});

test("SQLite close rejects new reads, writes and reports unavailable", async () => {
  await withDatabase(async (file) => {
    const { provider } = setupSqlite(file);
    await provider.close?.();
    assert.equal((await provider.health()).status, "unavailable");
    await assert.rejects(
      () =>
        provider.getCurrent({ world: WORLD }, WORLD_CONTEXT),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "provider_unavailable",
    );
    await assert.rejects(
      () => provider.ingest(batch([assertion()]), WORLD_CONTEXT),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "provider_unavailable",
    );
  });
});

test("SQLite cancellation rolls back the transaction", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() =>
      store.transaction(
        () => {
          throw new Error("unreachable");
        },
        { signal: controller.signal },
      ),
    );
    const current = await provider.getCurrent(
      { world: WORLD },
      WORLD_CONTEXT,
    );
    assert.equal(current.items.length, 0);
    await provider.close?.();
  });
});

test("SQLite rejects duplicate observation writes and rolls back", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
    await assert.rejects(
      () =>
        store.transaction((tx) => {
          const existing = tx.findObservation("obs-1");
          if (existing === null) {
            throw new Error("expected observation");
          }
          tx.appendObservation(existing);
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
    const current = await provider.getCurrent(
      { world: WORLD },
      WORLD_CONTEXT,
    );
    assert.equal(current.items.length, 1);
    await provider.close?.();
  });
});

test("SQLite fails closed on unknown schema and provider identity", async () => {
  await withDatabase(async (file) => {
    const database = new DatabaseSync(file);
    database.exec(
      "CREATE TABLE world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    database
      .prepare(
        "INSERT INTO world_meta(key, value) VALUES('schema_version', '99')",
      )
      .run();
    database.close();
    assert.throws(
      () => createSqliteWorldStore({ filePath: file }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
  });

  await withDatabase(async (file) => {
    const first = createSqliteWorldStore({
      filePath: file,
      providerId: "world:a",
    });
    await first.close?.();
    assert.throws(
      () =>
        createSqliteWorldStore({
          filePath: file,
          providerId: "world:b",
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
  });
});

test("SQLite list filters, pagination and tracked identities", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    const subjectTwo = {
      ...SUBJECT,
      entityId: "player-2",
    } as const;
    const mana = { namespace: "fixture", name: "mana" } as const;
    await provider.ingest(
      batch([
        assertion({
          observationId: "a",
          value: { type: "number", value: 20 },
        }),
        assertion({
          observationId: "b",
          subject: subjectTwo,
          value: { type: "number", value: 30 },
        }),
        assertion({
          observationId: "mana",
          property: mana,
          value: { type: "number", value: 5 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    await provider.ingest(
      batch([
        retraction({
          observationId: "ret-mana",
          targetObservationId: "mana",
          property: mana,
        }),
      ]),
      WORLD_CONTEXT,
    );

    const subjects = await store.transaction((tx) =>
      tx.listProjections({ partition: PARTITION, text: "", limit: 10 }),
    );
    assert.equal(
      new Set(subjects.records.map((record) => worldSubjectId(record.subject)))
        .size,
      2,
    );

    const filtered = await store.transaction((tx) => ({
      matched: tx.listProjections({
        partition: PARTITION,
        subjects: [SUBJECT],
        properties: [PROPERTY],
        text: "current player state position inventory goals",
        origins: ["observed"],
        statuses: ["known"],
        limit: 10,
      }),
      unmatched: tx.listProjections({
        partition: PARTITION,
        subjects: [SUBJECT],
        properties: [PROPERTY],
        text: "goals dreams",
        origins: ["observed"],
        statuses: ["known"],
        limit: 10,
      }),
    }));
    assert.equal(filtered.matched.records.length, 1);
    assert.equal(filtered.unmatched.records.length, 0);

    const unknown = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        statuses: ["unknown"],
        limit: 10,
      }),
    );
    assert.equal(unknown.records.length, 1);

    const firstPage = await store.transaction((tx) =>
      tx.listProjections({ partition: PARTITION, limit: 1 }),
    );
    assert.equal(firstPage.records.length, 1);
    assert.notEqual(firstPage.nextCursor, undefined);
    const secondPage = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        limit: 1,
        after: firstPage.nextCursor,
      }),
    );
    assert.equal(secondPage.records.length, 1);

    const allChanges = await store.transaction((tx) =>
      tx.listChanges({ partition: PARTITION, limit: 10 }),
    );
    assert.equal(allChanges.changes.length, 4);
    const retracted = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        kinds: ["assertion_retracted"],
        limit: 10,
      }),
    );
    assert.equal(retracted.changes.length, 1);
    const bySubject = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        subjects: [subjectTwo],
        limit: 10,
      }),
    );
    assert.equal(bySubject.changes.length, 1);
    const changePage = await store.transaction((tx) =>
      tx.listChanges({ partition: PARTITION, limit: 1 }),
    );
    assert.equal(changePage.changes.length, 1);
    assert.notEqual(changePage.nextCursor, undefined);
    const nextChangePage = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        limit: 1,
        after: changePage.nextCursor,
      }),
    );
    assert.equal(nextChangePage.changes.length, 1);
    const byTime = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        since: 1_001,
        until: 1_001,
        limit: 10,
      }),
    );
    assert.equal(byTime.changes.length, 3);

    const revision = await store.transaction((tx) =>
      tx.getRevisionRecord(PARTITION, "r2"),
    );
    assert.notEqual(revision, null);
    const missingRevision = await store.transaction((tx) =>
      tx.getRevisionRecord(PARTITION, "r99"),
    );
    assert.equal(missingRevision, null);

    await provider.close?.();
    await provider.close?.();
  });
});

test("SQLite tracks object subjects and storage errors fail closed", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    const objectSubject = {
      kind: "object",
      worldId: "world-1",
      generation: "gen-1",
      objectId: "chest-1",
    } as const;
    await provider.ingest(
      batch([
        assertion({
          observationId: "object",
          subject: objectSubject,
        }),
      ]),
      WORLD_CONTEXT,
    );
    const projections = await store.transaction((tx) =>
      tx.listProjections({ partition: PARTITION, limit: 10 }),
    );
    assert.equal(
      projections.records.some(
        (record) => record.subject.kind === "object",
      ),
      true,
    );
    const missingChanges = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        after: "missing",
        limit: 10,
      }),
    );
    assert.equal(missingChanges.changes.length, 0);

    await assert.rejects(
      () =>
        store.transaction((tx) =>
          tx.setObservationActive("missing", false),
        ),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
    await assert.rejects(
      () =>
        store.transaction(() => {
          throw new Error("boom");
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
    await assert.rejects(
      () =>
        store.transaction((tx) =>
          tx.appendRevision({
            worldId: "world-1",
            generation: "gen-1",
            scope: { type: "world", worldId: "world-1" },
            revision: "bad",
            recordedAt: 1_000,
            changedRefs: [],
          }),
        ),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
    await assert.rejects(
      () =>
        store.transaction((tx) =>
          tx.appendRevision({
            worldId: "world-1",
            generation: "gen-1",
            scope: { type: "world", worldId: "world-1" },
            revision: "r0",
            recordedAt: 1_000,
            changedRefs: [],
          }),
        ),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
    const controller = new AbortController();
    await assert.rejects(() =>
      store.transaction(
        (tx) => {
          tx.setSourceCursor(
            PARTITION,
            "adapter:fixture",
            "cursor-1",
          );
          controller.abort();
        },
        { signal: controller.signal },
      ),
    );
    const cursor = await store.transaction((tx) =>
      tx.getSourceCursor(PARTITION, "adapter:fixture"),
    );
    assert.equal(cursor, undefined);
    await provider.close?.();
  });
});

test("SQLite conflict and stale origins are filterable", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    const conflict = { namespace: "fixture", name: "conflict" };
    const stale = { namespace: "fixture", name: "stale" };
    await provider.ingest(
      batch([
        assertion({
          observationId: "conflict-a",
          property: conflict,
          origin: "reported",
          source: {
            kind: "adapter_report",
            recordedAt: 1_001,
            sourceId: "adapter:a",
          },
          value: { type: "number", value: 1 },
        }),
        assertion({
          observationId: "conflict-b",
          property: conflict,
          origin: "reported",
          observedAt: 1_002,
          recordedAt: 1_002,
          source: {
            kind: "adapter_report",
            recordedAt: 1_002,
            sourceId: "adapter:b",
          },
          value: { type: "number", value: 2 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    await store.transaction((tx) => {
      tx.putProjection({
        scope: { type: "world", worldId: "world-1" },
        worldId: "world-1",
        generation: "gen-1",
        subject: SUBJECT,
        property: stale,
        state: {
          status: "stale",
          lastKnown: { type: "number", value: 1 },
          origin: "observed",
        },
      });
    });

    const conflicts = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        statuses: ["conflict"],
        limit: 10,
      }),
    );
    assert.equal(conflicts.records.length, 1);
    const reported = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        origins: ["reported"],
        limit: 10,
      }),
    );
    assert.equal(reported.records.length, 1);
    const staleRecords = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        statuses: ["stale"],
        limit: 10,
      }),
    );
    assert.equal(staleRecords.records.length, 1);
    const observed = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        origins: ["observed"],
        limit: 10,
      }),
    );
    assert.equal(observed.records.length, 1);
    const noText = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        text: "a",
        limit: 10,
      }),
    );
    assert.equal(noText.records.length, 0);
    const noOrigin = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        origins: ["inferred"],
        limit: 10,
      }),
    );
    assert.equal(noOrigin.records.length, 0);
    await provider.close?.();
  });
});

test("SQLite latest assertion orders source sequences and skips retractions", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    await provider.ingest(
      batch([
        assertion({
          observationId: "seq-1",
          sourceSequence: 1,
          value: { type: "number", value: 20 },
        }),
        assertion({
          observationId: "seq-2",
          sourceSequence: 2,
          observedAt: 1_002,
          recordedAt: 1_002,
          value: { type: "number", value: 21 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    const latest = await store.transaction((tx) =>
      tx.latestSourceAssertion(ADDRESS, "adapter:fixture"),
    );
    assert.equal(latest?.observation.observationId, "seq-2");
    await provider.ingest(
      batch([
        retraction({
          observationId: "ret-seq",
          targetObservationId: "seq-2",
        }),
      ]),
      WORLD_CONTEXT,
    );
    const afterRetraction = await store.transaction((tx) =>
      tx.latestSourceAssertion(ADDRESS, "adapter:fixture"),
    );
    assert.equal(
      afterRetraction?.observation.observationId,
      "seq-2",
    );
    await provider.close?.();
  });
});

test("SQLite active assertions sort multiple sources", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    await provider.ingest(
      batch([
        assertion({
          observationId: "observed",
          value: { type: "number", value: 20 },
        }),
        assertion({
          observationId: "reported",
          origin: "reported",
          source: {
            kind: "adapter_report",
            recordedAt: 1_002,
            sourceId: "adapter:b",
          },
          value: { type: "number", value: 21 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    const active = await store.transaction((tx) =>
      tx.listActiveAssertions(ADDRESS),
    );
    assert.deepEqual(
      active.map((record) => record.observation.observationId),
      ["observed", "reported"],
    );
    await provider.close?.();
  });
});

test("SQLite change writes validate revisions and event ids", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    const event: WorldChangeEvent = {
      eventId: "change-1",
      worldId: "world-1",
      generation: "gen-1",
      scope: { type: "world", worldId: "world-1" },
      revision: "r1",
      kind: "entity_discovered",
      subject: SUBJECT,
      evidenceRefs: [],
      recordedAt: 1_000,
    };
    await assert.rejects(
      () =>
        store.transaction((tx) =>
          tx.appendChange({ ...event, revision: "bad" }),
        ),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
    await store.transaction((tx) => tx.appendChange(event));
    await assert.rejects(
      () => store.transaction((tx) => tx.appendChange(event)),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error",
    );
    const propertyEvent: WorldChangeEvent = {
      ...event,
      eventId: "change-2",
      kind: "property_changed",
      property: PROPERTY,
    };
    await store.transaction((tx) => tx.appendChange(propertyEvent));
    const listed = await store.transaction((tx) =>
      tx.listChanges({ partition: PARTITION, limit: 10 }),
    );
    assert.deepEqual(listed.changes, [event, propertyEvent]);

    // A cursor event excluded by the active kinds filter yields an empty
    // page, matching the in-memory store, even though a match exists later.
    const excludedCursor = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        kinds: ["property_changed"],
        after: event.eventId,
        limit: 10,
      }),
    );
    assert.deepEqual(excludedCursor.changes, []);
    await provider.close?.();
  });
});

test("SQLite initializes provider identity for a versioned database", async () => {
  await withDatabase(async (file) => {
    const database = new DatabaseSync(file);
    database.exec(
      "CREATE TABLE world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    database
      .prepare(
        "INSERT INTO world_meta(key, value) VALUES('schema_version', '1')",
      )
      .run();
    database.close();
    const store = createSqliteWorldStore({
      filePath: file,
      providerId: "world:init",
    });
    assert.equal(store.providerId, "world:init");
    await store.close?.();
  });
});

test("SQLite list projections and unknown queries use persisted records", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    const mana = { namespace: "fixture", name: "mana" } as const;
    await provider.ingest(
      batch([
        assertion(),
        assertion({
          observationId: "mana",
          property: mana,
          value: { type: "number", value: 5 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    await provider.ingest(
      batch([
        retraction({
          observationId: "ret-mana",
          targetObservationId: "mana",
          property: mana,
        }),
      ]),
      WORLD_CONTEXT,
    );

    const listed = await store.transaction((tx) =>
      tx.listProjections({
        partition: PARTITION,
        subjects: [SUBJECT],
        properties: [PROPERTY],
        text: "player-1",
        limit: 10,
      }),
    );
    assert.equal(listed.records.length, 1);
    assert.equal(listed.records[0]?.property.name, "health");

    const unknowns = await provider.getUnknowns(
      { world: WORLD, subjects: [SUBJECT] },
      WORLD_CONTEXT,
    );
    assert.equal(unknowns.items.length, 1);
    assert.equal(unknowns.items[0]?.property?.name, "mana");
    await provider.close?.();
  });
});

test("SQLite close is idempotent for concurrent calls and waits for accepted work", async () => {
  await withDatabase(async (file) => {
    const { store } = setupSqlite(file);
    const close = store.close;
    assert.ok(close !== undefined);

    const accepted = store.transaction(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return "committed";
    });
    await Promise.all([close.call(store), close.call(store)]);

    assert.equal(await accepted, "committed");
    await assert.rejects(
      () => store.transaction(() => "late"),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "provider_unavailable",
    );
    assert.equal((await store.health()).status, "unavailable");
  });
});

test("SQLite rolls back a transaction that exceeds its duration limit", async () => {
  await withDatabase(async (file) => {
    assert.throws(
      () =>
        createSqliteWorldStore({
          filePath: file,
          maxTransactionDurationMs: 0,
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "invalid_input",
    );
    const store = createSqliteWorldStore({
      filePath: file,
      maxTransactionDurationMs: 1,
    });
    const record: WorldProjectionRecord = {
      scope: PARTITION.scope,
      worldId: "world-1",
      generation: "gen-1",
      subject: SUBJECT,
      property: PROPERTY,
      state: { status: "unknown" },
    };
    await assert.rejects(
      () =>
        store.transaction(async (tx) => {
          tx.putProjection(record);
          await new Promise((resolve) => setTimeout(resolve, 5));
          return "late";
        }),
      (error: unknown) =>
        error instanceof DomainProviderError &&
        error.code === "storage_error" &&
        error.retryable === true,
    );
    assert.equal(
      await store.transaction((tx) => tx.getProjection(ADDRESS)),
      null,
    );
    await store.close?.();
  });
});

test("SQLite page boundaries and pushed-down filters are complete", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    await provider.ingest(batch([assertion()]), WORLD_CONTEXT);

    const exact = await provider.getChanges(
      { world: WORLD, limit: 1 },
      WORLD_CONTEXT,
    );
    assert.equal(exact.changes.length, 1);
    assert.equal(exact.diagnostics.truncated, false);
    assert.equal(exact.nextCursor, undefined);

    await provider.ingest(
      batch([
        assertion({
          observationId: "obs-2",
          observedAt: 1_002,
          recordedAt: 1_002,
          value: { type: "number", value: 21 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    const first = await provider.getChanges(
      { world: WORLD, limit: 1 },
      WORLD_CONTEXT,
    );
    assert.equal(first.changes.length, 1);
    assert.equal(first.diagnostics.truncated, true);
    assert.equal(typeof first.nextCursor, "string");
    const second = await provider.getChanges(
      { world: WORLD, limit: 1, cursor: first.nextCursor },
      WORLD_CONTEXT,
    );
    assert.equal(second.changes.length, 1);
    assert.equal(second.diagnostics.truncated, false);
    assert.notEqual(
      second.changes[0]?.eventId,
      first.changes[0]?.eventId,
    );
    const bounded = await store.transaction((tx) =>
      tx.listChanges({
        partition: PARTITION,
        untilRevisionNumber: 1,
        limit: 10,
      }),
    );
    assert.equal(bounded.changes.length, 1);

    const properties = Array.from({ length: 30 }, (_, index) => ({
      namespace: "fixture",
      name: `p${String(index).padStart(2, "0")}`,
    }));
    await provider.ingest(
      batch(
        properties.map((property, index) =>
          assertion({
            observationId: `obs-p-${String(index).padStart(2, "0")}`,
            property,
            value: { type: "number", value: index },
          }),
        ),
      ),
      WORLD_CONTEXT,
    );
    const filtered = await provider.getCurrent(
      { world: WORLD, text: "p29", limit: 1 },
      WORLD_CONTEXT,
    );
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0]?.property.name, "p29");
    assert.equal(filtered.diagnostics.truncated, false);

    const all = await provider.getCurrent(
      { world: WORLD, limit: 31 },
      WORLD_CONTEXT,
    );
    assert.equal(all.items.length, 31);
    assert.equal(all.diagnostics.truncated, false);
    assert.equal(all.nextCursor, undefined);

    const emptyFilters = await provider.getCurrent(
      {
        world: WORLD,
        subjects: [],
        properties: [],
        origins: [],
        statuses: [],
      },
      WORLD_CONTEXT,
    );
    assert.equal(emptyFilters.items.length, 0);
    const emptyKinds = await provider.getChanges(
      { world: WORLD, kinds: [] },
      WORLD_CONTEXT,
    );
    assert.equal(emptyKinds.changes.length, 0);

    const zeroLimit = await store.transaction((tx) => ({
      projections: tx.listProjections({ partition: PARTITION, limit: 0 }),
      changes: tx.listChanges({ partition: PARTITION, limit: 0 }),
    }));
    assert.deepEqual(zeroLimit.projections.records, []);
    assert.deepEqual(zeroLimit.changes.changes, []);
    await provider.close?.();
  });
});

test("SQLite revalidates every stored state variant", async () => {
  await withDatabase(async (file) => {
    const { store } = setupSqlite(file);
    const confidence = { kind: "numeric", value: 0.8 } as const;
    const base = {
      scope: PARTITION.scope,
      worldId: "world-1",
      generation: "gen-1",
      subject: SUBJECT,
    } as const;
    const records: readonly WorldProjectionRecord[] = [
      {
        ...base,
        property: { namespace: "fixture", name: "known" },
        state: {
          status: "known",
          value: { type: "number", value: 1 },
          origin: "observed",
          freshness: { status: "unknown" },
          confidence,
          evidenceRefs: [],
          assertions: [
            {
              observationId: "obs-known",
              sourceKind: "direct_observation",
              origin: "observed",
              recordedAt: 1_000,
              evidenceRefs: [],
              value: { type: "number", value: 1 },
              applicability: { validFrom: 900 },
              confidence,
            },
          ],
        },
      },
      {
        ...base,
        property: { namespace: "fixture", name: "stale" },
        state: {
          status: "stale",
          lastKnown: { type: "number", value: 2 },
          lastVerifiedAt: 900,
          reason: "aged",
          origin: "observed",
          evidenceRefs: [],
        },
      },
      {
        ...base,
        property: { namespace: "fixture", name: "unavailable" },
        state: {
          status: "unavailable",
          reason: "adapter offline",
          lastKnown: { type: "string", value: "?" },
        },
      },
      {
        ...base,
        property: { namespace: "fixture", name: "unknown" },
        state: { status: "unknown" },
      },
    ];
    await store.transaction((tx) => {
      for (const record of records) {
        tx.putProjection(record);
      }
    });
    const loaded = await store.transaction((tx) =>
      records.map((record) =>
        tx.getProjection({
          scope: record.scope,
          worldId: record.worldId,
          generation: record.generation,
          subject: record.subject,
          property: record.property,
        }),
      ),
    );
    assert.deepEqual(loaded, records);
    await store.close?.();
  });
});

test("SQLite projections preserve native and location references", async () => {
  await withDatabase(async (file) => {
    const { store, provider } = setupSqlite(file);
    const subject = {
      ...SUBJECT,
      nativeRef: {
        providerId: "adapter:fixture",
        resourceType: "entity",
        resourceId: "native:player-1",
      },
      locationRef: {
        providerId: "adapter:fixture",
        resourceType: "location",
        resourceId: "zone:spawn",
      },
    };
    await provider.ingest(
      batch([assertion({ subject })]),
      WORLD_CONTEXT,
    );
    const stored = await store.transaction((tx) =>
      tx.getProjection(ADDRESS),
    );
    assert.deepEqual(stored?.subject, subject);
    await provider.close?.();
  });
});

test("SQLite fails closed on corrupt or inconsistent stored records", async () => {
  type Read = (
    store: WorldStore,
    provider: WorldModelProvider,
  ) => Promise<unknown>;
  const readCurrent: Read = (_store, provider) =>
    provider.getCurrent({ world: WORLD }, WORLD_CONTEXT);
  const readChanges: Read = (_store, provider) =>
    provider.getChanges({ world: WORLD }, WORLD_CONTEXT);
  const readHistory: Read = (_store, provider) =>
    provider.getAtRevision(
      { world: WORLD, revision: "r1" },
      WORLD_CONTEXT,
    );
  const readObservation: Read = (store) =>
    store.transaction((tx) => tx.findObservation("obs-1"));
  const readProjections: Read = (store) =>
    store.transaction((tx) =>
      tx.listProjections({ partition: PARTITION, limit: 10 }),
    );

  const corruptions: readonly {
    readonly name: string;
    readonly sql: string;
    readonly read: Read;
  }[] = [
    {
      name: "projection JSON",
      sql: "UPDATE world_projection SET record_json = '{'",
      read: readCurrent,
    },
    {
      name: "projection sort key",
      sql: "UPDATE world_projection SET sort_key = 'entity/other'",
      read: readCurrent,
    },
    {
      name: "projection status",
      sql: "UPDATE world_projection SET status = 'unknown'",
      read: readCurrent,
    },
    {
      name: "projection origins",
      sql: "UPDATE world_projection SET origins_json = '[\"reported\"]'",
      read: readCurrent,
    },
    {
      name: "projection search text",
      sql: "UPDATE world_projection SET search_text = 'other'",
      read: readCurrent,
    },
    {
      name: "projection subject world",
      sql: `UPDATE world_projection SET record_json = json_set(record_json, '$.subject.worldId', 'world-2')`,
      read: readCurrent,
    },
    {
      name: "observation JSON id",
      sql: `UPDATE world_observations SET observation_json = json_set(observation_json, '$.observationId', 'other')`,
      read: readObservation,
    },
    {
      name: "observation revision",
      sql: "UPDATE world_observations SET accepted_revision = 'bad'",
      read: readObservation,
    },
    {
      name: "observation scope",
      sql: `UPDATE world_observations SET scope_json = '{"type":"agent","agentId":"other"}'`,
      read: readObservation,
    },
    {
      name: "observation source",
      sql: "UPDATE world_observations SET source_id = 'other'",
      read: readObservation,
    },
    {
      name: "observation sequence",
      sql: "UPDATE world_observations SET source_sequence = 9",
      read: readObservation,
    },
    {
      name: "observation idempotency",
      sql: "UPDATE world_observations SET idempotency_key = 'other'",
      read: readObservation,
    },
    {
      name: "observation semantic hash",
      sql: "UPDATE world_observations SET semantic_hash = 'other'",
      read: readObservation,
    },
    {
      name: "observation reference",
      sql: `UPDATE world_observations SET observation_ref_json = '{"providerId":"other","resourceType":"world-assertion","resourceId":"obs-1"}'`,
      read: readObservation,
    },
    {
      name: "observation flags",
      sql: "UPDATE world_observations SET active = 7",
      read: readObservation,
    },
    {
      name: "change event id",
      sql: "UPDATE world_changes SET event_id = 'other'",
      read: readChanges,
    },
    {
      name: "change revision",
      sql: "UPDATE world_changes SET revision_number = 99",
      read: readChanges,
    },
    {
      name: "change subject",
      sql: "UPDATE world_changes SET subject_key = 'entity:other'",
      read: readChanges,
    },
    {
      name: "change kind",
      sql: "UPDATE world_changes SET kind = 'state_became_stale'",
      read: readChanges,
    },
    {
      name: "change time",
      sql: "UPDATE world_changes SET recorded_at = 99",
      read: readChanges,
    },
    {
      name: "change partition",
      sql: `UPDATE world_changes SET event_json = json_set(event_json, '$.worldId', 'world-2', '$.subject.worldId', 'world-2')`,
      read: readChanges,
    },
    {
      name: "change scope",
      sql: `UPDATE world_changes SET event_json = json_set(event_json, '$.scope', json('{"type":"global"}'))`,
      read: readChanges,
    },
    {
      name: "change subject world",
      sql: `UPDATE world_changes SET event_json = json_set(event_json, '$.subject.worldId', 'world-2')`,
      read: readChanges,
    },
    {
      name: "change revision token",
      sql: `UPDATE world_changes SET event_json = json_set(event_json, '$.revision', 'bad')`,
      read: readChanges,
    },
    {
      name: "revision number",
      sql: "UPDATE world_revisions SET revision_number = 99",
      read: readHistory,
    },
    {
      name: "revision token",
      sql: `UPDATE world_revisions SET record_json = json_set(record_json, '$.revision', 'bad')`,
      read: readHistory,
    },
    {
      name: "revision partition",
      sql: `UPDATE world_revisions SET record_json = json_set(record_json, '$.worldId', 'world-2')`,
      read: readHistory,
    },
    {
      name: "revision scope",
      sql: `UPDATE world_revisions SET record_json = json_set(record_json, '$.scope', json('{"type":"global"}'))`,
      read: readHistory,
    },
    {
      name: "partition revision",
      sql: "UPDATE world_partitions SET revision = 'bad'",
      read: readCurrent,
    },
    {
      name: "projection subject kind",
      sql: "UPDATE world_projection SET subject_kind = 'other'",
      read: readProjections,
    },
  ];

  for (const corruption of corruptions) {
    await withDatabase(async (file) => {
      const first = setupSqlite(file);
      await first.provider.ingest(batch([assertion()]), WORLD_CONTEXT);
      await first.provider.close?.();

      const database = new DatabaseSync(file);
      database.exec(corruption.sql);
      database.close();

      const second = setupSqlite(file);
      await assert.rejects(
        () => corruption.read(second.store, second.provider),
        (error: unknown) =>
          error instanceof DomainProviderError &&
          error.code === "storage_error" &&
          error.retryable === false,
        corruption.name,
      );
      await second.provider.close?.();
    });
  }
});

test("SQLite recreates query indexes on reopen", async () => {
  await withDatabase(async (file) => {
    const first = setupSqlite(file);
    await first.provider.ingest(batch([assertion()]), WORLD_CONTEXT);
    await first.provider.close?.();

    const expectedIndexes = [
      "world_projection_order",
      "world_changes_order",
      "world_observations_fact_source",
      "world_changes_partition_row",
      "world_changes_subject",
      "world_changes_kind",
    ] as const;

    const dropped = new DatabaseSync(file);
    for (const name of expectedIndexes) {
      dropped.exec(`DROP INDEX ${name}`);
    }
    dropped.close();

    const second = setupSqlite(file);
    const current = await second.provider.getCurrent(
      { world: WORLD },
      WORLD_CONTEXT,
    );
    assert.equal(current.items.length, 1);
    await second.provider.close?.();

    const inspect = new DatabaseSync(file);
    const placeholders = expectedIndexes.map(() => "?").join(", ");
    const indexes = inspect
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${placeholders})`,
      )
      .all(...expectedIndexes);
    inspect.close();
    assert.equal(indexes.length, expectedIndexes.length);
  });
});

test("SQLite latestSourceAssertion resolves exact latest assertion across sequence, observedAt, retraction and mixed fallback regimes", async () => {
  const cases = [
    {
      label: "sourceSequence fast-path skips higher-sequence retractions and preserves latest assertion",
      setup: async (provider: WorldModelProvider) => {
        await provider.ingest(
          batch([
            assertion({
              observationId: "seq-1",
              sourceSequence: 1,
              observedAt: 1_000,
              recordedAt: 1_000,
              value: { type: "number", value: 1 },
            }),
            assertion({
              observationId: "seq-2",
              sourceSequence: 2,
              observedAt: 1_010,
              recordedAt: 1_010,
              value: { type: "number", value: 2 },
            }),
            assertion({
              observationId: "seq-3",
              sourceSequence: 3,
              observedAt: 1_020,
              recordedAt: 1_020,
              value: { type: "number", value: 3 },
            }),
            retraction({
              observationId: "ret-4",
              targetObservationId: "seq-3",
              sourceSequence: 4,
              recordedAt: 1_030,
            }),
          ]),
          WORLD_CONTEXT,
        );
      },
      expectedId: "seq-3",
    },
    {
      label: "observedAt fast-path (sourceSequence omitted) skips retractions and returns latest assertion",
      setup: async (provider: WorldModelProvider) => {
        await provider.ingest(
          batch([
            assertion({
              observationId: "obs-t1",
              observedAt: 2_000,
              recordedAt: 2_000,
              value: { type: "number", value: 10 },
            }),
            assertion({
              observationId: "obs-t2a",
              observedAt: 2_050,
              recordedAt: 2_050,
              value: { type: "number", value: 20 },
            }),
            assertion({
              observationId: "obs-t2b",
              observedAt: 2_060,
              recordedAt: 2_060,
              value: { type: "number", value: 21 },
            }),
            retraction({
              observationId: "ret-t3",
              targetObservationId: "obs-t2b",
              recordedAt: 2_070,
            }),
          ]),
          WORLD_CONTEXT,
        );
      },
      expectedId: "obs-t2b",
    },
    {
      label: "mixed sourceSequence and null-sequence observations fall back to full comparator",
      setup: async (provider: WorldModelProvider) => {
        await provider.ingest(
          batch([
            assertion({
              observationId: "mix-null",
              observedAt: 3_000,
              recordedAt: 3_000,
              value: { type: "number", value: 1 },
            }),
            assertion({
              observationId: "mix-seq",
              sourceSequence: 1,
              observedAt: 3_500,
              recordedAt: 3_500,
              value: { type: "number", value: 2 },
            }),
          ]),
          WORLD_CONTEXT,
        );
      },
      expectedId: "mix-seq",
    },
    {
      label: "assertedAt-only observations without observedAt fall back cleanly",
      setup: async (provider: WorldModelProvider) => {
        await provider.ingest(
          batch([
            assertion({
              observationId: "assert-1",
              origin: "reported",
              observedAt: undefined,
              assertedAt: 4_000,
              recordedAt: 4_000,
              source: {
                kind: "adapter_report",
                sourceId: "adapter:reporter",
                recordedAt: 4_000,
              },
              value: { type: "number", value: 5 },
            }),
            assertion({
              observationId: "assert-2",
              origin: "reported",
              observedAt: undefined,
              assertedAt: 4_100,
              recordedAt: 4_100,
              source: {
                kind: "adapter_report",
                sourceId: "adapter:reporter",
                recordedAt: 4_100,
              },
              value: { type: "number", value: 6 },
            }),
          ]),
          WORLD_CONTEXT,
        );
      },
      sourceId: "adapter:reporter",
      expectedId: "assert-2",
    },
  ] as const;

  for (const item of cases) {
    await withDatabase(async (file) => {
      const { store, provider } = setupSqlite(file);
      try {
        await item.setup(provider);
        const sourceId = "sourceId" in item ? item.sourceId : "adapter:fixture";
        const latest = await store.transaction((tx) =>
          tx.latestSourceAssertion(ADDRESS, sourceId),
        );
        assert.equal(latest?.observation.observationId, item.expectedId, item.label);
      } finally {
        await provider.close?.();
      }
    });
  }
});

test("SQLite query plans use composite indexes without temp B-tree sorts on hot paths", async () => {
  await withDatabase(async (file) => {
    const { provider } = setupSqlite(file);
    await provider.ingest(
      batch([
        assertion({ observationId: "p-1", observedAt: 1_000, recordedAt: 1_000 }),
        assertion({
          observationId: "p-2",
          observedAt: 1_010,
          recordedAt: 1_010,
          value: { type: "number", value: 21 },
        }),
      ]),
      WORLD_CONTEXT,
    );
    await provider.close?.();

    const inspect = new DatabaseSync(file, { readOnly: true });
    try {
      const row = inspect
        .prepare("SELECT partition_key FROM world_observations LIMIT 1")
        .get() as { partition_key: string };
      const partitionKey = row.partition_key;
      const subjectId = worldSubjectId(SUBJECT);
      const subjectKey = `${SUBJECT.kind}:${subjectId}`;

      const planCases = [
        {
          label: "latestSourceAssertion observedAt index scan",
          sql: `EXPLAIN QUERY PLAN SELECT *, json_extract(observation_json, '$.observedAt') AS _observed_at
                FROM world_observations
                WHERE partition_key = ? AND subject_kind = ? AND subject_id = ?
                  AND property_namespace = ? AND property_name = ?
                  AND COALESCE(source_id, 'anonymous') = ?
                  AND json_extract(observation_json, '$.kind') = 'assertion'
                  AND source_sequence IS NULL
                ORDER BY json_extract(observation_json, '$.observedAt') DESC, observation_id DESC`,
          params: [
            partitionKey,
            SUBJECT.kind,
            subjectId,
            PROPERTY.namespace,
            PROPERTY.name,
            "adapter:fixture",
          ],
          expectedIndex: "world_observations_fact_source",
        },
        {
          label: "listChanges by subject ordered by row_id",
          sql: `EXPLAIN QUERY PLAN SELECT * FROM world_changes
                WHERE (partition_key = ?) AND (subject_key IN (?)) AND row_id > ?
                ORDER BY row_id LIMIT ?`,
          params: [partitionKey, subjectKey, 0, 21],
          expectedIndex: "world_changes_subject",
        },
        {
          label: "listChanges by kind ordered by row_id",
          sql: `EXPLAIN QUERY PLAN SELECT * FROM world_changes
                WHERE (partition_key = ?) AND (kind IN (?)) AND row_id > ?
                ORDER BY row_id LIMIT ?`,
          params: [partitionKey, "state_changed", 0, 21],
          expectedIndex: "world_changes_kind",
        },
        {
          label: "listChanges by partition ordered by row_id",
          sql: `EXPLAIN QUERY PLAN SELECT * FROM world_changes
                WHERE (partition_key = ?) AND row_id > ?
                ORDER BY row_id LIMIT ?`,
          params: [partitionKey, 0, 21],
          expectedIndex: "world_changes_partition_row",
        },
      ] as const;

      for (const planCase of planCases) {
        const rows = inspect.prepare(planCase.sql).all(...planCase.params) as {
          detail: string;
        }[];
        const details = rows.map((entry) => entry.detail).join(" | ");
        assert.match(details, new RegExp(planCase.expectedIndex), planCase.label);
        assert.doesNotMatch(details, /TEMP B-TREE/i, planCase.label);
      }
    } finally {
      inspect.close();
    }
  });
});

test("SQLite merges indexed projection branches in cursor order without duplicates", async (t) => {
  const { provider } = setupSqlite(":memory:");
  const otherSubject = { ...SUBJECT, entityId: "other" };
  const otherProperty = { ...PROPERTY, name: "position" };
  await provider.ingest(batch([
    assertion(),
    assertion({ observationId: "other-property", property: otherProperty }),
    assertion({ observationId: "other-subject", subject: otherSubject }),
  ]), WORLD_CONTEXT);
  const plans: string[] = [];
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql.startsWith("SELECT * FROM world_projection") && sql.includes("ORDER BY sort_key")) {
      const explain = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`);
      const all = statement.all.bind(statement);
      t.mock.method(statement, "all", (...params: Parameters<typeof all>) => {
        plans.push(explain.all(...params).map((row) => row.detail).join(" | "));
        return all(...params);
      });
    }
    return statement;
  });
  try {
    for (const [filter, index] of [
      [{ properties: [otherProperty, PROPERTY, PROPERTY] }, "world_projection_property"],
      [{ subjects: [otherSubject, SUBJECT, SUBJECT] }, "world_projection_subject"],
    ] as const) {
      const current = await provider.getCurrent({ world: WORLD }, WORLD_CONTEXT);
      plans.length = 0;
      const first = await provider.getCurrent({ world: WORLD, ...filter, limit: 2 }, WORLD_CONTEXT);
      assert.ok(first.nextCursor);
      const second = await provider.getCurrent({
        world: WORLD, ...filter, limit: 2, cursor: first.nextCursor,
      }, WORLD_CONTEXT);
      assert.deepEqual(
        [...first.items, ...second.items].map((item) => item.ref.resourceId),
        current.items.map((item) => item.ref.resourceId),
      );
      assert.equal(second.nextCursor, undefined);
      assert.ok(plans.length >= 2);
      for (const plan of plans) {
        assert.match(plan, /MERGE \(UNION ALL\)/, plan);
        assert.equal(plan.match(new RegExp(`SEARCH world_projection USING INDEX ${index}`, "g"))?.length, 2, plan);
        assert.doesNotMatch(plan, /world_projection_order|TEMP B-TREE/);
      }
      t.diagnostic(plans[0]!);
    }

    for (const [filter, expected] of [
      [{ propertyName: PROPERTY.name }, /world_projection_property \(partition_key=\? AND property_name=\?/],
      [{ subjects: [SUBJECT], propertyName: PROPERTY.name }, /world_projection_subject \(partition_key=\? AND subject_kind=\? AND subject_id=\?/],
    ] as const) {
      plans.length = 0;
      const result = await provider.getCurrent({ world: WORLD, ...filter, limit: 1 }, WORLD_CONTEXT);
      assert.equal(result.items[0]?.property.name, PROPERTY.name);
      assert.ok(plans.length > 0);
      for (const plan of plans) {
        assert.match(plan, expected);
        assert.doesNotMatch(plan, /world_projection_order|TEMP B-TREE/);
      }
    }
  } finally {
    await provider.close?.();
  }
});

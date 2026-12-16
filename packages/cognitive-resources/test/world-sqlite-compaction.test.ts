import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import { createWorldModelProvider } from "@ludensagent/cognitive-resources/world";
import {
  compactSqliteWorldDatabase,
  createSqliteWorldStore,
  DEFAULT_SQLITE_WORLD_WORKER_RETENTION,
} from "@ludensagent/cognitive-resources/world-sqlite";
import {
  assertion,
  batch,
  PROPERTY,
  SUBJECT,
  WORLD,
  WORLD_CONTEXT,
} from "./world-test-helpers.ts";

async function withTempDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "ludens-world-compact-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("default worker retention bounds cap retained changes and revisions at 3,000 per partition", () => {
  assert.deepEqual(DEFAULT_SQLITE_WORLD_WORKER_RETENTION, {
    maxChangesPerPartition: 3_000,
    maxRevisionsPerPartition: 3_000,
    pruneEveryWrites: 200,
    incrementalVacuumPages: 256,
  });
});

test("compactSqliteWorldDatabase upgrades legacy auto_vacuum=NONE, shrinks pages, and preserves current state and cursors", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "legacy-world.sqlite");
    // Simulate a legacy DB initialized before auto_vacuum=INCREMENTAL existed.
    const legacy = new DatabaseSync(filePath);
    try {
      legacy.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    } finally {
      legacy.close();
    }

    const store = createSqliteWorldStore({
      filePath,
      providerId: "world:legacy",
    });
    const provider = createWorldModelProvider({ store });
    const bigPayload = "x".repeat(1_500);
    try {
      for (let step = 1; step <= 40; step += 1) {
        const result = await provider.ingest(
          batch(
            [
              assertion({
                observationId: `obs-step-${step}`,
                sourceSequence: step,
                observedAt: 1_000 + step,
                recordedAt: 1_000 + step,
                ...(step > 1 ? { supersedesObservationId: `obs-step-${step - 1}` } : {}),
                value: { type: "string", value: `${step}:${bigPayload}` },
              }),
            ],
            { cursor: `cursor-${step}` },
          ),
          WORLD_CONTEXT,
        );
        assert.equal(result.revision, `r${step}`);
      }
    } finally {
      await provider.close?.();
    }

    const report = compactSqliteWorldDatabase({
      filePath,
      retention: {
        maxChangesPerPartition: 5,
        maxRevisionsPerPartition: 5,
      },
    });
    assert.equal(report.filePath, filePath);
    assert.equal(report.autoVacuumBefore, 0);
    assert.equal(report.autoVacuumAfter, 2);
    assert.equal(report.prunedProjections, 0);
    assert.equal(report.prunedChanges, 35);
    assert.equal(report.prunedRevisions, 35);
    assert.equal(report.prunedObservations, 35);
    assert.equal(report.freelistAfter, 0);
    assert.ok(
      report.pageCountAfter < report.pageCountBefore,
      `expected pageCountAfter (${report.pageCountAfter}) < pageCountBefore (${report.pageCountBefore})`,
    );
    assert.ok(
      report.bytesAfter < report.bytesBefore,
      `expected bytesAfter (${report.bytesAfter}) < bytesBefore (${report.bytesBefore})`,
    );

    // Second pass is idempotent and leaves auto_vacuum=2 intact.
    const second = compactSqliteWorldDatabase({
      filePath,
      providerId: "world:legacy",
      retention: {
        maxChangesPerPartition: 5,
        maxRevisionsPerPartition: 5,
      },
    });
    assert.equal(second.autoVacuumBefore, 2);
    assert.equal(second.autoVacuumAfter, 2);
    assert.equal(second.prunedChanges, 0);
    assert.equal(second.prunedRevisions, 0);
    assert.equal(second.prunedObservations, 0);

    // Reopen through the public provider and verify current state, retained history, and pruned floor.
    const reopenedStore = createSqliteWorldStore({ filePath, providerId: "world:legacy" });
    const reopened = createWorldModelProvider({ store: reopenedStore });
    try {
      const current = await reopened.getCurrent({ world: WORLD }, WORLD_CONTEXT);
      assert.equal(current.revision, "r40");
      assert.equal(current.items.length, 1);
      const state = current.items[0]?.state;
      assert.equal(state?.status, "known");
      assert.deepEqual(state.value, { type: "string", value: `40:${bigPayload}` });

      const retained = await reopened.getAtRevision({ world: WORLD, revision: "r38" }, WORLD_CONTEXT);
      const retainedState = retained.items[0]?.state;
      assert.equal(retainedState?.status, "known");
      assert.deepEqual(retainedState.value, { type: "string", value: `38:${bigPayload}` });

      await assert.rejects(
        reopened.getAtRevision({ world: WORLD, revision: "r10" }, WORLD_CONTEXT),
        { code: "invalid_input" },
      );

      // Cursor recovery and next write still advance monotonically.
      const next = await reopened.ingest(
        batch(
          [
            assertion({
              observationId: "obs-step-41",
              sourceSequence: 41,
              observedAt: 2_000,
              recordedAt: 2_000,
              value: { type: "string", value: "after-compact" },
            }),
          ],
          { cursor: "cursor-41" },
        ),
        WORLD_CONTEXT,
      );
      assert.equal(next.revision, "r41");
    } finally {
      await reopened.close?.();
    }
  });
});

test("compactSqliteWorldDatabase supports game-agnostic projection pruning without breaking untouched partitions", async () => {
  await withTempDir(async (directory) => {
    const filePath = join(directory, "filter-world.sqlite");
    const store = createSqliteWorldStore({ filePath });
    const provider = createWorldModelProvider({ store });
    const otherWorld = { ...WORLD, worldId: "other-world" };
    const otherContext = { scope: { type: "world" as const, worldId: "other-world" } };
    const transientProperty = { namespace: "game", name: "ephemeral.metric" };
    const durableProperty = { namespace: "game", name: "durable.state" };
    try {
      await provider.ingest(
        batch([
          assertion({
            observationId: "transient-1",
            subject: { ...SUBJECT, entityId: "npc-1" },
            property: transientProperty,
            value: { type: "number", value: 1 },
          }),
          assertion({
            observationId: "durable-1",
            subject: SUBJECT,
            property: durableProperty,
            value: { type: "string", value: "keep-me" },
          }),
        ]),
        WORLD_CONTEXT,
      );
      await provider.ingest(
        batch([
          assertion({
            observationId: "durable-2",
            subject: SUBJECT,
            property: durableProperty,
            observedAt: 1_500,
            recordedAt: 1_500,
            supersedesObservationId: "durable-1",
            value: { type: "string", value: "keep-me-v2" },
          }),
        ]),
        WORLD_CONTEXT,
      );
      await provider.ingest(
        {
          world: otherWorld,
          observations: [
            assertion({
              world: otherWorld,
              subject: { ...SUBJECT, worldId: otherWorld.worldId },
              observationId: "other-1",
              property: PROPERTY,
              value: { type: "number", value: 10 },
            }),
          ],
        },
        otherContext,
      );
      await provider.ingest(
        {
          world: otherWorld,
          observations: [
            assertion({
              world: otherWorld,
              subject: { ...SUBJECT, worldId: otherWorld.worldId },
              observationId: "other-2",
              property: PROPERTY,
              observedAt: 1_600,
              recordedAt: 1_600,
              supersedesObservationId: "other-1",
              value: { type: "number", value: 20 },
            }),
          ],
        },
        otherContext,
      );
    } finally {
      await provider.close?.();
    }

    const report = compactSqliteWorldDatabase({
      filePath,
      pruneProjectionFilter: (record) =>
        record.subjectKind === "entity" && record.propertyName === "ephemeral.metric",
    });
    assert.equal(report.prunedProjections, 1);
    assert.equal(report.prunedObservations, 1);

    // A throwing projection predicate rolls back atomically and surfaces storage_error.
    assert.throws(
      () =>
        compactSqliteWorldDatabase({
          filePath,
          pruneProjectionFilter: () => {
            throw new Error("predicate boom");
          },
        }),
      (error) => {
        assert.ok(error instanceof DomainProviderError);
        assert.equal(error.code, "storage_error");
        return true;
      },
    );

    const reopenedStore = createSqliteWorldStore({ filePath });
    const reopened = createWorldModelProvider({ store: reopenedStore });
    try {
      const current = await reopened.getCurrent({ world: WORLD }, WORLD_CONTEXT);
      assert.equal(current.items.length, 1);
      assert.equal(current.items[0]?.property.name, "durable.state");
      assert.equal(current.items[0]?.state.status, "known");
      if (current.items[0]?.state.status === "known") {
        assert.deepEqual(current.items[0].state.value, { type: "string", value: "keep-me-v2" });
      }
      // Affected partition floor advanced to r2 so historical rewind cannot reconstruct purged projections.
      await assert.rejects(
        reopened.getAtRevision({ world: WORLD, revision: "r1" }, WORLD_CONTEXT),
        { code: "invalid_input" },
      );
      // Untouched partition still rewinds to r1.
      const otherHistorical = await reopened.getAtRevision(
        { world: otherWorld, revision: "r1" },
        otherContext,
      );
      assert.equal(otherHistorical.items[0]?.state.status, "known");
      if (otherHistorical.items[0]?.state.status === "known") {
        assert.deepEqual(otherHistorical.items[0].state.value, { type: "number", value: 10 });
      }
    } finally {
      await reopened.close?.();
    }
  });
});

test("compactSqliteWorldDatabase rejects invalid inputs and corrupt or mismatched databases", async () => {
  await withTempDir(async (directory) => {
    const missingPath = join(directory, "missing.sqlite");
    const nonWorldPath = join(directory, "unrelated.sqlite");
    const wrongVersionPath = join(directory, "future-version.sqlite");
    const validPath = join(directory, "valid.sqlite");

    const unrelated = new DatabaseSync(nonWorldPath);
    unrelated.exec("CREATE TABLE other (id INTEGER PRIMARY KEY)");
    unrelated.close();

    const future = new DatabaseSync(wrongVersionPath);
    future.exec("CREATE TABLE world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    future.prepare("INSERT INTO world_meta(key, value) VALUES ('schema_version', '999')").run();
    future.close();

    const validStore = createSqliteWorldStore({ filePath: validPath, providerId: "world:alpha" });
    await validStore.close?.();

    const cases: readonly {
      readonly name: string;
      readonly run: () => unknown;
      readonly expectedCode: string;
    }[] = [
      {
        name: "rejects :memory:",
        run: () => compactSqliteWorldDatabase({ filePath: ":memory:" }),
        expectedCode: "invalid_input",
      },
      {
        name: "rejects empty filePath",
        run: () => compactSqliteWorldDatabase({ filePath: "   " }),
        expectedCode: "invalid_input",
      },
      {
        name: "rejects missing file",
        run: () => compactSqliteWorldDatabase({ filePath: missingPath }),
        expectedCode: "invalid_input",
      },
      {
        name: "rejects negative maxChangesPerPartition",
        run: () => compactSqliteWorldDatabase({
          filePath: validPath,
          retention: { maxChangesPerPartition: -1 },
        }),
        expectedCode: "invalid_input",
      },
      {
        name: "rejects non-integer maxRevisionsPerPartition",
        run: () => compactSqliteWorldDatabase({
          filePath: validPath,
          retention: { maxRevisionsPerPartition: 1.5 },
        }),
        expectedCode: "invalid_input",
      },
      {
        name: "rejects non-world SQLite file without mutating it",
        run: () => compactSqliteWorldDatabase({ filePath: nonWorldPath }),
        expectedCode: "storage_error",
      },
      {
        name: "rejects unsupported schema version",
        run: () => compactSqliteWorldDatabase({ filePath: wrongVersionPath }),
        expectedCode: "storage_error",
      },
      {
        name: "rejects mismatched providerId",
        run: () => compactSqliteWorldDatabase({ filePath: validPath, providerId: "world:beta" }),
        expectedCode: "storage_error",
      },
    ];

    for (const entry of cases) {
      assert.throws(
        entry.run,
        (error) => {
          assert.ok(error instanceof DomainProviderError, entry.name);
          assert.equal(error.code, entry.expectedCode, entry.name);
          return true;
        },
        entry.name,
      );
    }

    // Confirm unrelated DB was not polluted with world_meta.
    const check = new DatabaseSync(nonWorldPath, { readOnly: true });
    try {
      assert.equal(
        check.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_meta'").get(),
        undefined,
      );
    } finally {
      check.close();
    }
  });
});

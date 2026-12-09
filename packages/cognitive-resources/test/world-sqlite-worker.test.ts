import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import { createWorldModelProvider } from "@ludensagent/cognitive-resources/world";
import {
  createSqliteWorldStore,
  createWorkerSqliteWorldModelProvider,
  type WorkerSqliteWorldModelProviderOptions,
} from "@ludensagent/cognitive-resources/world-sqlite";
import {
  assertion,
  batch,
  PROPERTY,
  SUBJECT,
  WORLD,
  WORLD_CONTEXT,
} from "./world-test-helpers.ts";

async function openDatabase(
  t: TestContext,
  options: Omit<WorkerSqliteWorldModelProviderOptions, "filePath"> = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "ludens-world-worker-"));
  const filePath = join(directory, "world.sqlite");
  const provider = createWorkerSqliteWorldModelProvider({ filePath, ...options });
  t.after(async () => {
    await provider.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { provider, filePath, directory };
}

test("worker persists World Model reads, provenance and historical revisions", async (t) => {
  const { provider, filePath } = await openDatabase(t, {
    providerId: "world:test",
    implementationVersion: "test-version",
  });
  assert.equal(provider.identity.providerId, "world:test");
  assert.equal(provider.identity.implementationVersion, "test-version");
  assert.deepEqual(await provider.health(), { status: "healthy" });

  const first = await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  assert.equal(first.results[0]?.status, "accepted");
  assert.equal(first.revision, "r1");
  const second = provider.ingest(batch([assertion({
    observationId: "obs-2",
    observedAt: 2_000,
    recordedAt: 2_001,
    supersedesObservationId: "obs-1",
    value: { type: "number", value: 21 },
  })]), WORLD_CONTEXT);
  const read = provider.getCurrent({ world: WORLD }, WORLD_CONTEXT);
  const close = provider.close();
  assert.equal(provider.close(), close);
  assert.equal((await second).revision, "r2");
  const current = await read;
  assert.equal(current.revision, "r2");
  const item = current.items[0];
  assert.equal(item?.state.status, "known");
  assert.deepEqual(item.state.value, { type: "number", value: 21 });
  await close;
  assert.equal((await provider.health()).status, "unavailable");
  await assert.rejects(provider.getCurrent({ world: WORLD }, WORLD_CONTEXT), {
    code: "provider_unavailable",
  });

  const reopened = createWorkerSqliteWorldModelProvider({ filePath, providerId: "world:test" });
  try {
    const entity = await reopened.getEntity({ world: WORLD, entity: SUBJECT }, WORLD_CONTEXT);
    assert.deepEqual(entity?.items[0]?.state, item.state);
    const changes = await reopened.getChanges({ world: WORLD }, WORLD_CONTEXT);
    assert.equal(changes.changes.length, 2);
    const unknowns = await reopened.getUnknowns({ world: WORLD }, WORLD_CONTEXT);
    assert.deepEqual(unknowns.items, []);
    const history = await reopened.getAtRevision({ world: WORLD, revision: "r1" }, WORLD_CONTEXT);
    const historical = history.items[0]?.state;
    assert.equal(historical?.status, "known");
    assert.deepEqual(historical.value, { type: "number", value: 20, unit: "hp" });
    assert.equal(historical.freshness.status, "historical");
  } finally {
    await reopened.close();
  }
});

test("worker preserves validation errors, scope permissions and custom abort reasons", async (t) => {
  const { provider } = await openDatabase(t);
  await assert.rejects(
    provider.getCurrent({ world: null } as never, WORLD_CONTEXT),
    (error) => {
      assert.ok(error instanceof DomainProviderError);
      assert.equal(error.code, "invalid_input");
      assert.equal(error.retryable, false);
      assert.deepEqual(error.details, { field: "query.world" });
      return true;
    },
  );
  await assert.rejects(provider.ingest(batch([assertion()]), {
    scope: { type: "world", worldId: "wrong-world" },
  }), { name: "DomainProviderError", code: "permission_denied" });
  const reason = new Error("caller stopped");
  await assert.rejects(provider.getChanges({ world: WORLD }, {
    ...WORLD_CONTEXT,
    signal: AbortSignal.abort(reason),
  }), (error) => error === reason);
  await assert.rejects(provider.getChanges({ world: WORLD }, {
    ...WORLD_CONTEXT,
    signal: AbortSignal.abort({ name: "AbortError", message: "caller aborted" }),
  }), { name: "DomainProviderError", code: "cancelled" });
  assert.equal((await provider.getCurrent({ world: WORLD }, WORLD_CONTEXT)).revision, "r0");
});

test("busy worker writes allow main-thread timers, roll back on abort and preserve request order", async (t) => {
  const { provider, filePath } = await openDatabase(t);
  assert.equal((await provider.health()).status, "healthy");
  const locker = new DatabaseSync(filePath);
  locker.exec("BEGIN IMMEDIATE");

  const controller = new AbortController();
  const cancelled = assert.rejects(provider.ingest(batch([assertion()]), {
    ...WORLD_CONTEXT,
    signal: controller.signal,
  }), { name: "DomainProviderError", code: "cancelled" });
  const afterAbort = provider.getCurrent({ world: WORLD }, WORLD_CONTEXT);
  const burst = Array.from({ length: 8 }, (_, index) => {
    const ingest = provider.ingest(batch(Array.from({ length: 32 }, (_, offset) => {
      const id = `${index}-${offset}`;
      return assertion({
        observationId: `burst-${id}`,
        subject: { ...SUBJECT, entityId: `entity-${id}` },
      });
    })), WORLD_CONTEXT);
    return Promise.all([ingest, provider.getCurrent({ world: WORLD }, WORLD_CONTEXT)]);
  });
  let ticks = 0;
  let readFinished = false;
  const read = afterAbort.then((result) => {
    readFinished = true;
    return result;
  });
  const ticker = setInterval(() => { ticks++; }, 5);
  try {
    await delay(80);
    controller.abort();
    await cancelled;
    assert.ok(ticks >= 2, `expected timers to run during SQLite lock contention, got ${ticks} ticks`);
    assert.equal(readFinished, false);
  } finally {
    clearInterval(ticker);
    locker.exec("ROLLBACK");
    locker.close();
  }
  assert.equal((await read).revision, "r0");
  const results = await Promise.all(burst);
  assert.deepEqual(results.map(([ingest, current]) => [ingest.revision, current.revision]), [
    ["r1", "r1"], ["r2", "r2"], ["r3", "r3"], ["r4", "r4"],
    ["r5", "r5"], ["r6", "r6"], ["r7", "r7"], ["r8", "r8"],
  ]);
  assert.equal(await provider.getEntity({ world: WORLD, entity: SUBJECT }, WORLD_CONTEXT), null);
});

test("worker preserves retryable storage errors and leaves the failed transaction unapplied", async (t) => {
  const { provider, filePath } = await openDatabase(t, { maxTransactionDurationMs: 15 });
  assert.equal((await provider.health()).status, "healthy");
  const locker = new DatabaseSync(filePath);
  locker.exec("BEGIN IMMEDIATE");
  const write = assert.rejects(provider.ingest(batch([assertion()]), WORLD_CONTEXT), (error) => {
    assert.ok(error instanceof DomainProviderError);
    assert.equal(error.code, "storage_error");
    assert.equal(error.retryable, true);
    assert.equal(error.details?.maxTransactionDurationMs, 15);
    assert.ok(Number(error.details?.elapsedMs) > 15);
    return true;
  });
  await delay(150);
  locker.exec("ROLLBACK");
  locker.close();
  await write;
  assert.equal((await provider.getCurrent({ world: WORLD }, WORLD_CONTEXT)).revision, "r0");
});

test("worker preserves injected freshness clocks and trusted sources", async (t) => {
  let now = 1_005;
  const { provider, filePath } = await openDatabase(t, {
    clock: () => {
      if (now < 0) {
        throw new DomainProviderError("timeout", "clock is unavailable", {
          retryable: true,
          details: { source: "test clock" },
        });
      }
      return now;
    },
    freshnessPolicy: { rules: [{ property: PROPERTY, maxAgeMs: 10 }] },
    trustedSourceIds: [WORLD.adapterId],
  });
  const accepted = await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  assert.equal(accepted.results[0]?.status, "accepted");
  const foreignWorld = { ...WORLD, adapterId: "adapter:foreign" };
  const rejected = await provider.ingest({
    world: foreignWorld,
    observations: [assertion({
      world: foreignWorld,
      observationId: "foreign",
      source: { kind: "direct_observation", recordedAt: 1_001, sourceId: foreignWorld.adapterId },
    })],
  }, WORLD_CONTEXT);
  assert.equal(rejected.results[0]?.status, "rejected");
  const current = (await provider.getCurrent({ world: WORLD }, WORLD_CONTEXT)).items[0]?.state;
  assert.equal(current?.status, "known");
  assert.equal(current.freshness.status, "current");
  const locker = new DatabaseSync(filePath);
  locker.exec("BEGIN IMMEDIATE");
  const queuedRead = provider.getCurrent({ world: WORLD }, WORLD_CONTEXT);
  try {
    await delay(80);
    now = 2_000;
  } finally {
    locker.exec("ROLLBACK");
    locker.close();
  }
  const stale = (await queuedRead).items[0]?.state;
  assert.equal(stale?.status, "stale");
  now = -1;
  await assert.rejects(provider.getCurrent({ world: WORLD }, WORLD_CONTEXT), {
    name: "DomainProviderError",
    code: "timeout",
    retryable: true,
    details: { source: "test clock" },
  });
  await assert.rejects(provider.getCurrent({ world: null } as never, WORLD_CONTEXT), {
    code: "invalid_input",
  });
});

test("worker checkpoints the live WAL by write count and interval, preserving history", async (t) => {
  for (const [trigger, options] of [
    ["write count", { checkpointEveryWrites: 2, checkpointIntervalMs: 60_000 }],
    ["interval", { checkpointEveryWrites: 10, checkpointIntervalMs: 50 }],
  ] as const) {
    await t.test(trigger, async (subtest) => {
      const { provider, filePath, directory } = await openDatabase(subtest, options);
      await provider.ingest(batch([assertion()]), WORLD_CONTEXT);
      await provider.ingest(batch([assertion({
        observationId: "obs-2",
        supersedesObservationId: "obs-1",
        observedAt: 2_000,
        recordedAt: 2_001,
      })]), WORLD_CONTEXT);
      if (trigger === "interval") await delay(250);
      assert.equal((await provider.health()).status, "healthy");
      // Copy only the main file while the worker still owns the WAL.
      const snapshot = join(directory, "checkpoint.sqlite");
      await copyFile(filePath, snapshot);
      const store = createSqliteWorldStore({ filePath: snapshot });
      try {
        const copy = createWorldModelProvider({ store });
        const current = await copy.getCurrent({ world: WORLD }, WORLD_CONTEXT);
        assert.equal(current.revision, "r2");
        assert.equal(current.items[0]?.state.status, "known");
        const previous = await copy.getAtRevision({ world: WORLD, revision: "r1" }, WORLD_CONTEXT);
        assert.equal(previous.items[0]?.state.status, "known");
      } finally {
        await store.close?.();
      }
    });
  }
});

test("worker startup failure makes health unavailable and closes cleanly", async (t) => {
  const { provider } = await openDatabase(t, { checkpointIntervalMs: 0 });
  const ingest = provider.ingest(batch([assertion()]), WORLD_CONTEXT);
  await assert.rejects(ingest, {
    name: "DomainProviderError",
    code: "invalid_input",
    details: { field: "checkpointIntervalMs" },
  });
  assert.equal((await provider.health()).status, "unavailable");
});

test("worker exit rejects pending calls and idle providers do not hold the process open", async () => {
  const run = promisify(execFile);
  const entry = import.meta.resolve("@ludensagent/cognitive-resources/world-sqlite");
  const script = `
    import assert from "node:assert/strict";
    import { createWorkerSqliteWorldModelProvider } from ${JSON.stringify(entry)};
    const provider = createWorkerSqliteWorldModelProvider({ filePath: ":memory:" });
  `;
  const crashWorker = "import { isMainThread } from 'node:worker_threads'; if (!isMainThread) process.exit(23)";
  await run(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(crashWorker)}`, "--eval", script + `
      const call = provider.getCurrent({}, { scope: { type: "world", worldId: "fixture" } });
      await assert.rejects(call, { name: "DomainProviderError", code: "provider_unavailable" });
      assert.equal((await provider.health()).status, "unavailable");
      await provider.close();
    `,
  ], { timeout: 10_000 });
  await run(process.execPath, [
    "--eval", script + 'assert.equal((await provider.health()).status, "healthy");',
  ], { timeout: 10_000 });
});

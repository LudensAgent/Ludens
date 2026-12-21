import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createExecutionMaterial,
  createFileExecutionMaterialStore,
  createInMemoryExecutionMaterialStore,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type { ExecutionMaterial } from "@ludensagent/execution";
import {
  createFakeAdapter,
  environment,
  fixedDescription,
} from "./helpers.ts";

const SESSION = "session-1";
const ORIGIN = {
  sessionId: SESSION,
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-1",
} as const;

function material(): ExecutionMaterial {
  const adapter = createFakeAdapter();
  return createExecutionMaterial({
    materialRef: deriveMaterialRef({
      sessionId: SESSION,
      idempotencyKey: "origin:file-edge",
    }),
    sessionId: SESSION,
    origin: ORIGIN,
    description: fixedDescription(),
    binding: adapter.port.binding,
    environment: environment(),
    clock: () => 1_000,
  });
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ludens-exec-edge-"));
}

function isPersistenceFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "persistence_failure"
  );
}

test("file store rejects invalid options and unreadable directories", async () => {
  assert.throws(
    () => createFileExecutionMaterialStore({ dataDir: "" }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );

  const dir = await tempDir();
  try {
    const filePath = join(dir, "not-a-directory");
    await writeFile(filePath, "x", "utf8");
    const store = createFileExecutionMaterialStore({
      dataDir: join(filePath, "materials"),
    });
    await assert.rejects(store.get("mat_x"), isPersistenceFailure);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file store skips unrelated names and rejects malformed records", async () => {
  const dir = await tempDir();
  try {
    const store = createFileExecutionMaterialStore({ dataDir: dir });
    await writeFile(join(dir, "ignore.txt"), "x", "utf8");
    await writeFile(join(dir, "%ZZ.json"), "x", "utf8");
    assert.equal(await store.get("mat_x"), null);

    await writeFile(
      join(dir, "bad-format.json"),
      JSON.stringify({ formatVersion: 2, material: material() }),
      "utf8",
    );
    await assert.rejects(
      createFileExecutionMaterialStore({ dataDir: dir }).get("mat_x"),
      isPersistenceFailure,
    );

    await rm(join(dir, "bad-format.json"));
    await writeFile(
      join(dir, "other.json"),
      JSON.stringify({ formatVersion: 1, material: material() }),
      "utf8",
    );
    await assert.rejects(
      createFileExecutionMaterialStore({ dataDir: dir }).get("mat_x"),
      isPersistenceFailure,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file store rejects two durable records bound to one execution id", async () => {
  const dir = await tempDir();
  try {
    const first = material();
    const second = {
      ...first,
      materialRef: deriveMaterialRef({
        sessionId: SESSION,
        idempotencyKey: "origin:file-edge-2",
      }),
    };
    for (const value of [first, second]) {
      await writeFile(
        join(dir, `${value.materialRef}.json`),
        JSON.stringify({
          formatVersion: 1,
          material: { ...value, executionId: "exec-loaded" },
        }),
        "utf8",
      );
    }
    const store = createFileExecutionMaterialStore({ dataDir: dir });
    await assert.rejects(store.get(first.materialRef), isPersistenceFailure);
    await rm(join(dir, `${second.materialRef}.json`));
    assert.equal((await store.findByExecutionId("exec-loaded"))?.materialRef, first.materialRef);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("alternative filename encodings restore the same material and binding", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = { ...material(), materialRef: "a" };
  for (const [name, executionId] of [["%61.json", "encoded"], ["a.json", "literal"]]) {
    await writeFile(join(dir, name!), JSON.stringify({
      formatVersion: 1, material: { ...base, executionId },
    }));
  }
  const store = createFileExecutionMaterialStore({ dataDir: dir });
  const restored = await store.get("a");
  assert.ok(restored?.executionId);
  assert.deepEqual(await store.findByExecutionId(restored.executionId), restored);
  const other = restored.executionId === "encoded" ? "literal" : "encoded";
  assert.equal(await store.findByExecutionId(other), null);
});

test("terminal history uses a bounded LRU while recovery, pending work and conflicts keep their identities", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = material();
  const terminal = (ref: string) => ({
    ...base, materialRef: ref, executionId: `exec-${ref}`, version: 3,
    report: { ...base.report, materialRef: ref, status: "completed" as const },
  });
  const persist = (name: string, value: ExecutionMaterial) =>
    writeFile(join(dir, name), JSON.stringify({ formatVersion: 1, material: value }));
  await persist("%61.json", terminal("a"));
  await persist("%62.json", { ...terminal("b"), executionId: "encoded-b" });
  await persist("b.json", { ...terminal("b"), executionId: "literal-b" });
  const pending = { ...base, materialRef: "pending", report: { ...base.report, status: "unknown" as const } };
  await persist("pending.json", pending);
  for (let start = 0; start < 520; start += 20) {
    await Promise.all(Array.from({ length: 20 }, (_, offset) => {
      const ref = `history-${start + offset}`;
      return persist(ref + ".json", terminal(ref));
    }));
  }
  const aliases = (await readdir(dir)).filter((name) => name === "%62.json" || name === "b.json");
  const winningName = aliases.at(-1)!;
  const store = createFileExecutionMaterialStore({ dataDir: dir });
  let inFlight = 0;
  let peak = 0;
  const readFile = fs.readFile;
  const startup = t.mock.method(fs, "readFile", (...args: Parameters<typeof readFile>) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    return readFile(...args).finally(() => { inFlight--; });
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await store.listPending(10), [pending]);
    assert.ok(peak > 1 && peak <= 32, `startup had ${peak} simultaneous file reads`);
  } finally {
    startup.mock.restore();
    syncBuiltinESMExports();
  }
  // Establish the last 512 accesses explicitly, independent of OS readdir order.
  for (let i = 8; i < 520; i++) await store.get(`history-${i}`);
  const reads = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });

  assert.deepEqual(await store.get("pending"), pending);
  assert.deepEqual(await store.findByExecutionId("exec-history-8"), terminal("history-8"));
  assert.equal(reads.mock.callCount(), 0, "pending or recently used material was evicted");
  const alias = await store.get("a");
  assert.deepEqual(alias, terminal("a"));
  assert.deepEqual(reads.mock.calls.map((call) => call.arguments[0]), [join(dir, "%61.json")]);
  Reflect.set(alias.report, "status", "mutated-by-reader");
  assert.deepEqual(await store.findByExecutionId("exec-a"), terminal("a"));
  assert.deepEqual(await store.get("history-8"), terminal("history-8"));
  assert.equal(reads.mock.callCount(), 1, "cache hit did not refresh recency");
  assert.deepEqual(await store.findByExecutionId("exec-history-9"), terminal("history-9"));
  assert.equal(reads.mock.callCount(), 2);

  const input = { ...terminal("history-0"), version: 0 };
  assert.deepEqual(await store.create(input), { kind: "existing", material: terminal("history-0") });
  assert.deepEqual(await store.create({ ...terminal("history-1"), version: 0, sessionId: "other" }), {
    kind: "conflict", reason: "material reference already exists for a different invocation",
    executionIds: ["exec-history-1"],
  });
  assert.deepEqual(await store.create({ ...input, materialRef: "another" }), {
    kind: "conflict", reason: "execution id is already bound to another material",
    executionIds: ["exec-history-0"],
  });
  assert.equal(reads.mock.callCount(), 4, "evicted create checks should load only the colliding files");
  const cold = terminal("history-2");
  await assert.rejects(store.update({ ...cold, version: 2 }, 1), { code: "material_conflict" });
  await assert.rejects(store.update({ ...cold, version: 4, sessionId: "other" }, 3), { code: "material_conflict" });
  await assert.rejects(store.update({ ...cold, version: 4, updatedAt: 1 }, 3), { code: "invalid_input" });
  await store.update({ ...cold, version: 4, report: { ...cold.report, status: "running" } }, 3);
  assert.deepEqual((await store.listPending(10)).map((value) => value.materialRef), ["history-2", "pending"]);
  await store.update({ ...cold, version: 5 }, 4);
  assert.deepEqual(await store.listPending(10), [pending]);
  await store.delete("history-3");
  assert.equal(await store.findByExecutionId("exec-history-3"), null);
  assert.equal(await store.get("history-3"), null);
  assert.equal((await store.get("history-2"))?.version, 5);
  assert.equal(reads.mock.callCount(), 4, "an indexed update or delete reread a full terminal material");

  const damaged = join(dir, "history-4.json");
  await writeFile(damaged, "{}");
  await assert.rejects(store.get("history-4"), isPersistenceFailure);
  const detached = terminal("history-4");
  for (const replacement of [
    { ...detached, executionId: "foreign" },
    { ...detached, version: 4 },
    { ...detached, createdAt: 0 },
    { ...detached, updatedAt: 4000 },
    { ...detached, report: { ...detached.report, status: "running" as const } },
  ]) {
    await persist("history-4.json", replacement);
    await assert.rejects(store.findByExecutionId("exec-history-4"), isPersistenceFailure);
  }
  await persist("history-4.json", terminal("history-4"));
  assert.deepEqual(await store.get("history-4"), terminal("history-4"));
  reads.mock.resetCalls();
  const winningId = winningName === "%62.json" ? "encoded-b" : "literal-b";
  const otherId = winningName === "%62.json" ? "literal-b" : "encoded-b";
  assert.equal(await store.findByExecutionId(otherId), null);
  assert.equal((await store.findByExecutionId(winningId))?.materialRef, "b");
  assert.deepEqual(reads.mock.calls.map((call) => call.arguments[0]), [join(dir, winningName)]);
});

test("file store reports save and remove failures instead of silently losing state", async () => {
  const dir = await tempDir();
  try {
    const dataDir = join(dir, "materials");
    const store = createFileExecutionMaterialStore({ dataDir });
    assert.equal(await store.get("mat_x"), null);
    await rm(dataDir, { recursive: true, force: true });
    await writeFile(dataDir, "blocked", "utf8");

    await assert.rejects(store.create(material()), isPersistenceFailure);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file store reports a removal failure instead of silently losing state", async () => {
  const dir = await tempDir();
  try {
    const store = createFileExecutionMaterialStore({ dataDir: dir });
    assert.equal(await store.get("mat_x"), null);
    await mkdir(join(dir, "mat_x.json"));
    await assert.rejects(store.delete("mat_x"), isPersistenceFailure);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file store cleans its temporary file when a record cannot be serialized", async () => {
  const dir = await tempDir();
  try {
    const store = createFileExecutionMaterialStore({ dataDir: dir });
    const value = material();
    const unserializable = {
      ...value,
      report: { ...value.report, pollution: 1n },
    } as unknown as ExecutionMaterial;
    await assert.rejects(store.create(unserializable), isPersistenceFailure);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("in-memory store remove is a no-op persistence call", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const value = material();
  await store.create(value);
  await store.delete(value.materialRef);
  assert.equal(await store.get(value.materialRef), null);
});

test("material bindings survive competing updates and restart, then release on delete", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createFileExecutionMaterialStore({ dataDir: dir });
  const first = material();
  const second = { ...first, materialRef: "second" };
  await Promise.all([store.create(first), store.create(second)]);
  const bind = (value: ExecutionMaterial) => ({
    ...value, version: 1, executionId: "shared",
  });
  await Promise.all([
    store.update(bind(first), 0),
    assert.rejects(store.update(bind(second), 0), { code: "material_conflict" }),
  ]);
  const reopened = createFileExecutionMaterialStore({ dataDir: dir });
  assert.equal((await reopened.findByExecutionId("shared"))?.materialRef, first.materialRef);
  await assert.rejects(
    reopened.update({ ...bind(first), executionId: "other", version: 2 }, 1),
    { code: "material_conflict" },
  );
  await reopened.delete(first.materialRef);
  assert.equal(await reopened.findByExecutionId("shared"), null);
  await reopened.update(bind(second), 0);
  assert.equal((await reopened.findByExecutionId("shared"))?.materialRef, "second");
});

test("material lookup and binding do not enumerate unrelated historical records", async (t) => {
  const store = createInMemoryExecutionMaterialStore();
  const base = material();
  const history = Array.from({ length: 64 }, (_, i) => ({
    ...base, materialRef: String(i), executionId: `exec-${i}`,
  }));
  await Promise.all(history.map((entry) => store.create(entry)));
  const values = Map.prototype.values;
  let largestEnumeration = 0;
  t.mock.method(Map.prototype, "values", function (this: Map<unknown, unknown>) {
    largestEnumeration = Math.max(largestEnumeration, this.size);
    return values.call(this);
  });
  await store.update({ ...history[63]!, version: 1 }, 0);
  assert.equal((await store.findByExecutionId("exec-63"))?.version, 1);
  assert.ok(largestEnumeration < history.length, "enumerated the entire material history");
});

test("file material store prunes expired terminal materials on load and update while preserving pending records", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.throws(
    () => createFileExecutionMaterialStore({ dataDir: dir, retentionMs: -1 }),
    { code: "invalid_input" },
  );
  assert.throws(
    () => createFileExecutionMaterialStore({ dataDir: dir, pruneIntervalMs: -1 }),
    { code: "invalid_input" },
  );

  const day = 24 * 60 * 60 * 1_000;
  let now = 1_700_000_000_000;
  const retentionMs = 7 * day;
  const store = createFileExecutionMaterialStore({
    dataDir: dir,
    retentionMs,
    pruneIntervalMs: 0,
    clock: () => now,
  });

  const base = material();
  const oldTerminal: ExecutionMaterial = {
    ...base,
    materialRef: "mat_old_done",
    executionId: "exec_old_done",
    createdAt: now,
    updatedAt: now,
    report: { ...base.report, materialRef: "mat_old_done", status: "completed" },
  };
  const oldPending: ExecutionMaterial = {
    ...base,
    materialRef: "mat_old_running",
    executionId: "exec_old_running",
    createdAt: now,
    updatedAt: now,
    report: { ...base.report, materialRef: "mat_old_running", status: "running" },
  };
  await store.create(oldTerminal);
  await store.create(oldPending);

  // Advance past 7 days and write a fresh terminal material -> prunes oldTerminal only.
  now += retentionMs + 1_000;
  const freshTerminal: ExecutionMaterial = {
    ...base,
    materialRef: "mat_fresh_done",
    executionId: "exec_fresh_done",
    createdAt: now,
    updatedAt: now,
    report: { ...base.report, materialRef: "mat_fresh_done", status: "completed" },
  };
  await store.create(freshTerminal);

  assert.equal(await store.get("mat_old_done"), null, "expired terminal material must be pruned");
  assert.equal(await store.findByExecutionId("exec_old_done"), null);
  assert.ok(await store.get("mat_old_running"), "pending material must never be pruned");
  assert.ok(await store.get("mat_fresh_done"), "recent terminal material must be retained");
  assert.deepEqual(
    (await readdir(dir)).sort(),
    ["mat_fresh_done.json", "mat_old_running.json"],
  );

  // Reopen another 8 days later -> startup load prunes mat_fresh_done, still keeps mat_old_running.
  now += retentionMs + day;
  const reopened = createFileExecutionMaterialStore({
    dataDir: dir,
    retentionMs,
    clock: () => now,
  });
  assert.equal(await reopened.get("mat_fresh_done"), null);
  assert.ok(await reopened.get("mat_old_running"));
  assert.deepEqual(await readdir(dir), ["mat_old_running.json"]);
});

test("file material store enforces maxTerminalMaterials oldest-first while preserving pending materials", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => createFileExecutionMaterialStore({ dataDir: dir, maxTerminalMaterials: bad }),
      { code: "invalid_input" },
    );
  }

  let now = 1_700_000_000_000;
  const store = createFileExecutionMaterialStore({
    dataDir: dir,
    retentionMs: 0,
    maxTerminalMaterials: 2,
    pruneIntervalMs: 0,
    clock: () => now,
  });

  const base = material();
  await store.create({
    ...base,
    materialRef: "mat_pending",
    executionId: "exec_pending",
    createdAt: now,
    updatedAt: now,
    report: { ...base.report, materialRef: "mat_pending", status: "running" },
  });

  for (const index of [1, 2, 3, 4]) {
    now += 1_000;
    const ref = `mat_done_${index}`;
    await store.create({
      ...base,
      materialRef: ref,
      executionId: `exec_done_${index}`,
      createdAt: now,
      updatedAt: now,
      report: { ...base.report, materialRef: ref, status: "completed" },
    });
  }

  assert.equal(await store.get("mat_done_1"), null);
  assert.equal(await store.findByExecutionId("exec_done_1"), null);
  assert.equal(await store.get("mat_done_2"), null);
  assert.ok(await store.get("mat_done_3"));
  assert.ok(await store.get("mat_done_4"));
  assert.ok(await store.get("mat_pending"));
  assert.deepEqual((await readdir(dir)).sort(), [
    "mat_done_3.json",
    "mat_done_4.json",
    "mat_pending.json",
  ]);
});

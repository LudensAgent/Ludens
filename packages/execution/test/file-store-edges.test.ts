import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createExecutionMaterial,
  createFileExecutionMaterialStore,
  createInMemoryExecutionMaterialStore,
  deriveMaterialRef,
} from "@ludens/execution";
import type { ExecutionMaterial } from "@ludens/execution";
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

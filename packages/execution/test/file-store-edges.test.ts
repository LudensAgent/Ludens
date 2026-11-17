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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

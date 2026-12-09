import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  createBehavioralTrait,
  createInMemoryCognitiveAssetStorage,
  createInMemoryCognitiveAssetStore,
  createJsonFileCognitiveAssetStorage,
  createStockPolicy,
  openCognitiveAssetStore,
  saveCognitiveAssetStore,
  type CognitiveAssetSnapshot,
} from "@ludensagent/cognitive-resources/cognition";
import {
  assessment,
  blueprint,
  construction,
  plan,
  project,
} from "./cognition-asset-helpers.ts";
import { evidence } from "./cognition-test-helpers.ts";

test("async storage reuses unchanged generations, retries transient renames and detects external changes", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "ludens-async-assets-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, "assets.json");
  const options = { path, providerId: "cognitive" };
  const storage = createJsonFileCognitiveAssetStorage(options);
  const other = createJsonFileCognitiveAssetStorage(options);
  const { store } = populatedStore();
  const originalRename = fs.rename;
  const transient = ["EPERM", "EBUSY"];
  const rename = t.mock.method(fs, "rename", async (...paths: Parameters<typeof originalRename>) => {
    const code = transient.shift();
    if (code) throw Object.assign(new Error("busy"), { code });
    await originalRename(...paths);
  });
  assert.equal(await storage.loadAsync(), undefined);
  assert.equal(await storage.saveAsync(store.snapshot({ immutable: true }), { expectedGeneration: 0 }), 1);
  assert.equal(rename.mock.callCount(), 3);
  const parse = t.mock.method(JSON, "parse");
  const first = await storage.loadAsync();
  assert.ok(first);
  assert.equal((await storage.loadAsync())?.snapshot, first.snapshot);
  assert.equal(await storage.saveAsync(first.snapshot, { expectedGeneration: 1 }), 2);
  assert.equal(storage.load()?.generation, 2);
  assert.equal(parse.mock.callCount(), 0, "unchanged file content was parsed again");
  assert.equal(other.load()?.generation, 2);
  const writes = await Promise.allSettled([
    other.saveAsync(first.snapshot, { expectedGeneration: 2 }),
    storage.saveAsync(first.snapshot, { expectedGeneration: 2 }),
  ]);
  assert.deepEqual(writes[0], { status: "fulfilled", value: 3 });
  assert.ok(writes[1].status === "rejected");
  assert.match(writes[1].reason.message, /generation conflict: expected 2, current 3/);
  assert.equal((await storage.loadAsync())?.generation, 3);
  await fs.writeFile(path, "{corrupt");
  await assert.rejects(storage.saveAsync(first.snapshot, { expectedGeneration: 3 }), /not valid JSON/);
  await fs.rm(path);
  assert.equal(await storage.loadAsync(), undefined);
});

test("cached file reads match a reopen for caller snapshots and invalid saved timestamps", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "ludens-json-roundtrip-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const options = { providerId: "cognitive", path: join(dir, "assets.json") };
  const storage = createJsonFileCognitiveAssetStorage(options);
  const { store } = populatedStore();
  const snapshot = store.snapshot();
  Object.assign(snapshot.snapshots[0]!.asset, { label: undefined });
  await storage.saveAsync(snapshot, { expectedGeneration: 0 });
  assert.deepEqual(storage.load(), createJsonFileCognitiveAssetStorage(options).load());
  const invalidClock = createJsonFileCognitiveAssetStorage({ ...options, clock: () => -1 });
  assert.equal(invalidClock.save(snapshot, { expectedGeneration: 1 }), 2);
  assert.throws(() => invalidClock.load(), /stored.savedAt/);
  await assert.rejects(invalidClock.loadAsync(), /stored.savedAt/);
});

test("a competing write during rename retry preserves the winner and removes the temporary file", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "ludens-cas-retry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, "assets.json");
  const options = { providerId: "cognitive", path };
  const storage = createJsonFileCognitiveAssetStorage(options);
  const legacyWriter = createJsonFileCognitiveAssetStorage(options);
  const directoryStorage = createJsonFileCognitiveAssetStorage({ ...options, path: dir });
  await assert.rejects(directoryStorage.loadAsync(), /not valid JSON/);
  const snapshot = populatedStore().store.snapshot({ immutable: true });
  await storage.saveAsync(snapshot, { expectedGeneration: 0 });
  const envelope = JSON.parse(await fs.readFile(path, "utf8"));
  const rename = t.mock.method(fs, "rename", async () => {
    assert.throws(() => legacyWriter.save(snapshot, { expectedGeneration: 1 }), /generation conflict/);
    await fs.writeFile(path, JSON.stringify({ ...envelope, generation: 5 }));
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  await assert.rejects(storage.saveAsync(snapshot, { expectedGeneration: 1 }), /expected 1, current 5/);
  assert.deepEqual(await fs.readdir(dir), ["assets.json"]);
  assert.equal((await storage.loadAsync())?.generation, 5);
  rename.mock.mockImplementation(async () => { throw Object.assign(new Error("IO"), { code: "EIO" }); });
  await assert.rejects(storage.saveAsync(snapshot, { expectedGeneration: 5 }), /failed to persist/);
  assert.deepEqual(await fs.readdir(dir), ["assets.json"]);
  rename.mock.restore();
  assert.equal(await storage.saveAsync(snapshot, { expectedGeneration: 5 }), 6);
});

test("storage checks late inherited project owners and timestamps before certifying a snapshot", () => {
  for (const projectId of ["project-1", "project-2"]) {
    const store = createInMemoryCognitiveAssetStore({ providerId: "cognitive" });
    const storage = createInMemoryCognitiveAssetStorage({ providerId: "cognitive" });
    store.put({ type: "assessment", value: {
      ...assessment("project-1"), id: "outer", kind: "resource",
      target: { providerId: "cognitive", resourceType: "assessment", resourceId: "inner" },
    } });
    store.put({ type: "assessment", value: { ...assessment(), id: "inner" } });
    assert.equal(saveCognitiveAssetStore(store, storage, 0), 1, "the target is still unresolved");
    store.put({ type: "plan", value: { ...plan(), projectId } });
    if (projectId === "project-1") {
      assert.equal(saveCognitiveAssetStore(store, storage, 1), 2);
    } else {
      assertStorageError(() => saveCognitiveAssetStore(store, storage, 0), "generation conflict");
      assert.throws(() => saveCognitiveAssetStore(store, storage, 1), /same project/);
      assert.equal(storage.load()?.generation, 1);
    }
  }
  const store = createInMemoryCognitiveAssetStore({ providerId: "cognitive", clock: () => -1 });
  store.put({ type: "project", value: project() });
  const storage = createInMemoryCognitiveAssetStorage({ providerId: "cognitive" });
  assert.throws(() => saveCognitiveAssetStore(store, storage, 0), /storedAt/);
});

function populatedStore() {
  const store = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => 10,
  });
  const projectRef = store.put({ type: "project", value: project() });
  const blueprintRef = store.put({
    type: "blueprint",
    value: blueprint(),
  });
  const planRef = store.put({
    type: "construction-plan",
    value: construction(),
  });
  return { store, projectRef, blueprintRef, planRef };
}

function assertStorageError(action: () => unknown, message: string): void {
  assert.throws(action, (error: unknown) => {
    const typed = error as { code?: string; message?: string };
    assert.equal(typed.code, "storage_error");
    assert.match(typed.message ?? "", new RegExp(message));
    return true;
  });
}

test("in-memory storage round-trips exact refs and project scope", () => {
  const { store, projectRef, blueprintRef, planRef } = populatedStore();
  const storage = createInMemoryCognitiveAssetStorage({
    providerId: "cognitive",
  });
  const generation = saveCognitiveAssetStore(store, storage, 0);
  assert.equal(generation, 1);
  const opened = openCognitiveAssetStore(storage);
  assert.equal(opened.generation, 1);
  const restoredProject = opened.store.get(
    projectRef,
    "exact",
    { type: "global" },
  );
  assert.deepEqual(restoredProject?.asset, {
    type: "project",
    value: project(),
  });
  assert.deepEqual(
    opened.store.get(blueprintRef, "exact", { type: "global" })?.ref,
    blueprintRef,
  );
  assert.deepEqual(
    opened.store.get(planRef, "exact", { type: "global" })?.ref,
    planRef,
  );
  // Scope isolation survives restore; global reads do not weaken it.
  assert.equal(
    opened.store.query({
      types: ["project"],
      scope: { type: "project", projectId: "project-1" },
    }).items.length,
    1,
  );
  assert.equal(
    opened.store.query({
      types: ["project"],
      scope: { type: "project", projectId: "project-2" },
    }).items.length,
    0,
  );
  assert.equal(
    opened.store.get(projectRef, "exact", {
      type: "project",
      projectId: "project-2",
    }),
    undefined,
  );
  const loaded = storage.load()!;
  assert.ok(Object.isFrozen(loaded.snapshot));
  assert.ok(Object.isFrozen(loaded.snapshot.snapshots));
  assert.ok(Object.isFrozen(loaded.snapshot.snapshots[0]));
  assert.ok(Object.isFrozen(loaded.snapshot.snapshots[0]?.ref));
  const storedAt = loaded.snapshot.snapshots[0]!.storedAt;
  assert.throws(() => {
    (loaded.snapshot.snapshots[0] as { storedAt: number }).storedAt = 999;
  });
  assert.equal(storage.load()?.snapshot.snapshots[0]?.storedAt, storedAt);
  // A stale compare-and-swap must not overwrite the newer generation.
  assertStorageError(
    () => saveCognitiveAssetStore(store, storage, 0),
    "generation conflict",
  );
  assert.equal(storage.load()?.generation, 1);
  const seeded = createInMemoryCognitiveAssetStorage({
    providerId: "cognitive",
    initial: { snapshot: store.snapshot(), generation: 3 },
  });
  assert.equal(seeded.load()?.generation, 3);
  assert.equal(saveCognitiveAssetStore(store, seeded, 3), 4);
  assert.equal(seeded.load()?.generation, 4);
  assert.ok(Object.isFrozen(seeded.load()));
  assertStorageError(
    () => saveCognitiveAssetStore(store, seeded, 3),
    "generation conflict",
  );
});

test("long-lived economic records persist through the asset store", () => {
  const stone = {
    providerId: "world",
    resourceType: "material",
    resourceId: "stone",
  };
  const policy = createStockPolicy({
    id: "policy-1",
    revision: {
      id: "policy-r1",
      revision: "v1",
      status: "active",
      targets: [
        {
          id: "target-1",
          resource: stone,
          reserve: {
            status: "known",
            value: 5,
            unit: "stone",
            source: "reserved",
            evidence: [evidence("reserve")],
          },
        },
      ],
      evidence: [evidence("policy")],
      createdAt: 1,
    },
  });
  const trait = createBehavioralTrait({
    id: "trait-1",
    revision: {
      id: "trait-r1",
      revision: "v1",
      name: "careful",
      statement: "checks twice before building",
      status: "active",
      supporting: [
        {
          id: "s1",
          kind: "supports",
          observation: "checked twice at the mine",
          context: "mine",
          evidence: [evidence("mine")],
          at: 1,
        },
        {
          id: "s2",
          kind: "supports",
          observation: "checked twice at the base",
          context: "base",
          evidence: [evidence("base")],
          at: 2,
        },
      ],
      counter: [],
      contexts: ["mine", "base"],
      confidence: { kind: "qualitative", level: "medium" },
      lastReviewedAt: 2,
      sourceRefs: [],
      evidence: [evidence("review")],
      createdAt: 2,
    },
  });
  const store = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => 5,
  });
  const policyRef = store.put({ type: "stock-policy", value: policy });
  const traitRef = store.put({ type: "behavioral-trait", value: trait });
  const storage = createInMemoryCognitiveAssetStorage({
    providerId: "cognitive",
  });
  saveCognitiveAssetStore(store, storage, 0);
  const opened = openCognitiveAssetStore(storage).store;
  assert.equal(
    opened.get(policyRef, "exact", { type: "global" })?.asset.type,
    "stock-policy",
  );
  assert.equal(
    opened.get(traitRef, "exact", { type: "global" })?.asset.type,
    "behavioral-trait",
  );
  // Both appear in summaries with their current revision refs.
  const summaries = opened.query({ types: ["stock-policy", "behavioral-trait"] });
  assert.equal(summaries.items.length, 2);
  // These records currently have no owner scope; they are global-only.
  assert.equal(
    opened.query({
      types: ["stock-policy"],
      scope: { type: "project", projectId: "project-1" },
    }).items.length,
    0,
  );
});

test("json-file storage survives a reopen and rejects corruption", () => {
  const directory = mkdtempSync(join(tmpdir(), "ludens-cog-"));
  const path = join(directory, "assets.json");
  try {
    const { store, planRef } = populatedStore();
    const storage = createJsonFileCognitiveAssetStorage({
      path,
      providerId: "cognitive",
      clock: () => 11,
    });
    assert.equal(saveCognitiveAssetStore(store, storage, 0), 1);
    const reopened = createJsonFileCognitiveAssetStorage({
      path,
      providerId: "cognitive",
    });
    const opened = openCognitiveAssetStore(reopened);
    assert.equal(opened.generation, 1);
    assert.deepEqual(
      opened.store.get(planRef, "exact", { type: "global" })?.ref,
      planRef,
    );
    assertStorageError(
      () => saveCognitiveAssetStore(store, reopened, 0),
      "generation conflict",
    );

    writeFileSync(path, "{not json", "utf8");
    assertStorageError(
      () => reopened.load(),
      "not valid JSON",
    );
    writeFileSync(
      path,
      JSON.stringify({ version: 2, generation: 1 }),
      "utf8",
    );
    assertStorageError(() => reopened.load(), "unsupported");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("storage enforces size limits and opens empty data honestly", () => {
  const directory = mkdtempSync(join(tmpdir(), "ludens-cog-"));
  const path = join(directory, "assets.json");
  try {
    const storage = createJsonFileCognitiveAssetStorage({
      path,
      providerId: "cognitive",
      maxSnapshotChars: 10,
    });
    const { store } = populatedStore();
    assertStorageError(
      () => saveCognitiveAssetStore(store, storage, 0),
      "exceeds",
    );
    assert.equal(storage.load(), undefined);
    const empty = openCognitiveAssetStore(storage);
    assert.equal(empty.generation, 0);
    assert.equal(empty.store.query({ types: ["project"] }).items.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("storage rejects invalid generations and file metadata", () => {
  const storage = createInMemoryCognitiveAssetStorage({
    providerId: "cognitive",
  });
  const { store } = populatedStore();
  assert.throws(
    () => storage.save(store.snapshot(), { expectedGeneration: -1 }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  assert.throws(
    () =>
      createInMemoryCognitiveAssetStorage({
        providerId: "cognitive",
        initial: { snapshot: store.snapshot(), generation: 0 },
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  assert.throws(
    () =>
      createJsonFileCognitiveAssetStorage({
        path: "unused.json",
        providerId: "cognitive",
        maxSnapshotChars: 0,
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "invalid_input",
  );
  const directory = mkdtempSync(join(tmpdir(), "ludens-cog-"));
  const path = join(directory, "foreign.json");
  try {
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        generation: 1,
        providerId: "other",
        savedAt: 1,
        snapshot: store.snapshot(),
      }),
      "utf8",
    );
    const fileStorage = createJsonFileCognitiveAssetStorage({
      path,
      providerId: "cognitive",
    });
    assertStorageError(() => fileStorage.load(), "provider id does not match");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        generation: 1,
        providerId: "cognitive",
        savedAt: 1,
        snapshot: store.snapshot(),
        unexpected: true,
      }),
      "utf8",
    );
    assert.throws(
      () => fileStorage.load(),
      (error: unknown) =>
        (error as { code?: string }).code === "invalid_input",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("storage reports a failed write instead of claiming success", () => {
  const directory = mkdtempSync(join(tmpdir(), "ludens-cog-"));
  try {
    const { store } = populatedStore();
    const storage = createJsonFileCognitiveAssetStorage({
      path: join(directory, `${"a".repeat(300)}.json`),
      providerId: "cognitive",
    });
    assertStorageError(
      () => saveCognitiveAssetStore(store, storage, 0),
      "failed to persist",
    );
    assert.equal(storage.load(), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("storage rejects a snapshot whose provider or shape is wrong", () => {
  const { store } = populatedStore();
  const snapshot: CognitiveAssetSnapshot = store.snapshot();
  const storage = createInMemoryCognitiveAssetStorage({
    providerId: "other",
  });
  assertStorageError(
    () => storage.save(snapshot, { expectedGeneration: 0 }),
    "provider id does not match",
  );
  assert.throws(
    () =>
      createInMemoryCognitiveAssetStorage({
        providerId: "cognitive",
        initial: {
          snapshot: { ...snapshot, version: 3 as never },
          generation: 1,
        },
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "storage_error",
  );
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} from "@ludens/cognitive-resources/cognition";
import {
  blueprint,
  construction,
  project,
} from "./cognition-asset-helpers.ts";
import { evidence } from "./cognition-test-helpers.ts";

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
          snapshot: { ...snapshot, version: 2 as never },
          generation: 1,
        },
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "storage_error",
  );
});

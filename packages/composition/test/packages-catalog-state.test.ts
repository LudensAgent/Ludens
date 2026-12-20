import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  AdapterCatalogError,
  PackageStateError,
  createAdapterCatalog,
  createPackageLoader,
  createPackageStateStore,
  defineAdapterCatalog,
  toCatalogEntry,
  type PackageRecord,
  type PackageStateSnapshot,
  type TrustedModuleFacts,
} from "@ludensagent/composition/packages";
import { REFERENCE, editManifest, tempPackage } from "./packages-fixtures.ts";

const PACKAGE_ID = "ludens.gridworld";

function packageRecord(
  overrides: Partial<PackageRecord> = {}
): PackageRecord {
  return {
    packageId: PACKAGE_ID,
    packageVersion: "1.0.0",
    adapterId: "gridworld",
    moduleId: "@ludensagent/gridworld-adapter",
    runtimeVersion: "0.1.0",
    moduleDigest: `sha256:${"a".repeat(64)}`,
    manifestDigest: `sha256:${"b".repeat(64)}`,
    state: "installed",
    steps: [],
    knowledgeDomains: ["gridworld.mechanics"],
    contractRefs: ["ludens.gridworld.contract.exec.move@1"],
    baseRegistrations: [
      {
        skillRef: {
          namespace: "gridworld",
          skillId: "grid.move_step",
          version: "1.0.0",
          contentHash: `sha256:${"c".repeat(64)}`,
        },
        registrationId: "base:grid.move_step@1.0.0",
        releaseStatus: "active",
      },
    ],
    history: [
      {
        action: "install",
        at: "2026-11-20T00:00:00Z",
        by: "operator",
        result: "ok",
      },
    ],
    ...overrides,
  };
}

function snapshot(
  revision: number,
  packages: Readonly<Record<string, PackageRecord>>
): PackageStateSnapshot {
  return { revision, packages };
}

async function storePath(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-state-"));
  await mkdir(join(dir, "deployment"), { recursive: true });
  return { dir, path: join(dir, "deployment", "packages.json") };
}

function expectStateError(code: string): (error: unknown) => boolean {
  return (error: unknown) =>
    error instanceof PackageStateError && error.code === code;
}

describe("package state store", () => {
  it("starts empty and persists mutations across reopen", async () => {
    const { dir, path } = await storePath();
    try {
      const store = createPackageStateStore({ path });
      await store.open();
      assert.deepEqual(store.read(), { revision: 0, packages: {} });

      const record = packageRecord();
      await store.mutate(() => ({
        next: snapshot(1, { [PACKAGE_ID]: record }),
        value: undefined,
      }));
      assert.equal(store.read().revision, 1);
      assert.equal(store.read().packages[PACKAGE_ID]?.state, "installed");

      const reopened = createPackageStateStore({ path });
      await reopened.open();
      assert.equal(reopened.read().revision, 1);
      assert.deepEqual(reopened.read().packages[PACKAGE_ID], record);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("round-trips step evidence and an operator allowlist", async () => {
    const { dir, path } = await storePath();
    try {
      const record = packageRecord({
        steps: [
          {
            step: "knowledge",
            status: "done",
            at: "2026-11-20T00:00:00Z",
            evidenceRef: "knowledge:2",
          },
          {
            step: "commit",
            status: "failed",
            at: "2026-11-20T00:00:01Z",
            error: "boom",
          },
        ],
        allowlist: {
          approvedAt: "2026-11-20T00:00:02Z",
          approvedBy: "operator",
          digest: `sha256:${"a".repeat(64)}`,
        },
      });
      const store = createPackageStateStore({ path });
      await store.open();
      await store.mutate(() => ({
        next: snapshot(1, { [PACKAGE_ID]: record }),
        value: undefined,
      }));
      const reopened = createPackageStateStore({ path });
      await reopened.open();
      assert.deepEqual(reopened.read().packages[PACKAGE_ID], record);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("commits a snapshot with the expected revision", async () => {
    const { dir, path } = await storePath();
    try {
      const store = createPackageStateStore({ path });
      await store.open();
      await store.commit(snapshot(1, { [PACKAGE_ID]: packageRecord() }), 0);
      assert.equal(store.read().revision, 1);
      assert.equal(store.read().packages[PACKAGE_ID]?.state, "installed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects commits and mutations before open", async () => {
    const { dir, path } = await storePath();
    try {
      const store = createPackageStateStore({ path });
      await assert.rejects(
        store.commit(snapshot(1, {}), 0),
        expectStateError("state_corrupt")
      );
      await assert.rejects(
        store.mutate(() => ({ next: snapshot(1, {}), value: undefined })),
        expectStateError("state_corrupt")
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is idempotent when opened twice", async () => {
    const { dir, path } = await storePath();
    try {
      const store = createPackageStateStore({ path });
      await store.open();
      await store.open();
      assert.equal(store.read().revision, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports I/O failures that are not a missing file", async () => {
    const { dir } = await storePath();
    try {
      const store = createPackageStateStore({ path: dir });
      await assert.rejects(store.open(), expectStateError("io_error"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes atomically and leaves no temporary files", async () => {
    const { dir, path } = await storePath();
    try {
      const store = createPackageStateStore({ path });
      await store.open();
      await store.mutate(() => ({
        next: snapshot(1, { [PACKAGE_ID]: packageRecord() }),
        value: undefined,
      }));
      assert.deepEqual(await readdir(join(dir, "deployment")), ["packages.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent mutations", async () => {
    const { dir, path } = await storePath();
    try {
      const store = createPackageStateStore({ path });
      await store.open();
      await Promise.all([
        store.mutate((current) => ({
          next: snapshot(current.revision + 1, {
            ...current.packages,
            "ludens.one": packageRecord({ packageId: "ludens.one" }),
          }),
          value: undefined,
        })),
        store.mutate((current) => ({
          next: snapshot(current.revision + 1, {
            ...current.packages,
            "ludens.two": packageRecord({ packageId: "ludens.two" }),
          }),
          value: undefined,
        })),
      ]);
      const state = store.read();
      assert.equal(state.revision, 2);
      assert.deepEqual(Object.keys(state.packages).sort(), [
        "ludens.one",
        "ludens.two",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects stale revisions", async () => {
    const { dir, path } = await storePath();
    try {
      const first = createPackageStateStore({ path });
      const second = createPackageStateStore({ path });
      await first.open();
      await second.open();
      await first.mutate(() => ({
        next: snapshot(1, { [PACKAGE_ID]: packageRecord() }),
        value: undefined,
      }));
      await assert.rejects(
        second.commit(snapshot(1, { [PACKAGE_ID]: packageRecord() }), 0),
        expectStateError("state_conflict")
      );
      await assert.rejects(
        second.mutate(() => ({
          next: snapshot(2, {}),
          value: undefined,
        })),
        expectStateError("state_conflict")
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("requires the committed revision to advance by one", async () => {
    const { dir, path } = await storePath();
    try {
      const store = createPackageStateStore({ path });
      await store.open();
      await assert.rejects(
        store.commit(snapshot(5, {}), 0),
        expectStateError("state_conflict")
      );
      await assert.rejects(
        store.mutate(() => ({ next: snapshot(3, {}), value: undefined })),
        expectStateError("state_conflict")
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects reads before open", async () => {
    const store = createPackageStateStore({ path: "unused.json" });
    assert.throws(() => store.read(), expectStateError("state_corrupt"));
  });

  it("rejects an empty path", () => {
    assert.throws(
      () => createPackageStateStore({ path: "" }),
      /non-empty path/
    );
  });

  it("normalizes crashed sagas on open and only once", async () => {
    const { dir, path } = await storePath();
    try {
      await writeFile(
        path,
        JSON.stringify(
          snapshot(3, {
            "ludens.installing": packageRecord({
              packageId: "ludens.installing",
              state: "installing",
            }),
            "ludens.uninstalling": packageRecord({
              packageId: "ludens.uninstalling",
              state: "uninstalling",
            }),
            "ludens.stable": packageRecord({ packageId: "ludens.stable" }),
          })
        )
      );
      const store = createPackageStateStore({
        path,
        clock: () => "2026-11-20T01:00:00Z",
      });
      await store.open();
      const state = store.read();
      assert.equal(state.revision, 4);
      assert.equal(state.packages["ludens.installing"]?.state, "install_failed");
      assert.equal(
        state.packages["ludens.uninstalling"]?.state,
        "uninstall_failed"
      );
      assert.equal(state.packages["ludens.stable"]?.state, "installed");
      assert.deepEqual(
        state.packages["ludens.installing"]?.history.at(-1),
        {
          action: "crash_recovery",
          at: "2026-11-20T01:00:00Z",
          by: "composition",
          result: "installing -> install_failed",
        }
      );

      const again = createPackageStateStore({ path });
      await again.open();
      assert.equal(again.read().revision, 4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on corrupt state files", async (t) => {
    const cases: readonly {
      readonly name: string;
      readonly content: string;
    }[] = [
      { name: "invalid JSON", content: "{" },
      { name: "array top level", content: "[]" },
      {
        name: "negative revision",
        content: JSON.stringify({ revision: -1, packages: {} }),
      },
      {
        name: "unknown top-level field",
        content: JSON.stringify({ revision: 0, packages: {}, extra: 1 }),
      },
      {
        name: "package id mismatch",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ packageId: "ludens.other" }),
          })
        ),
      },
      {
        name: "unknown state",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ state: "bogus" as never }),
          })
        ),
      },
      {
        name: "unknown step",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              steps: [{ step: "bogus" as never, status: "done", at: "t" }],
            }),
          })
        ),
      },
      {
        name: "missing base registration field",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              baseRegistrations: [
                {
                  skillRef: {
                    namespace: "gridworld",
                    skillId: "grid.move_step",
                    version: "1.0.0",
                  } as never,
                  registrationId: "base:x",
                  releaseStatus: "active",
                },
              ],
            }),
          })
        ),
      },
      {
        name: "empty digest",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ moduleDigest: "" }),
          })
        ),
      },
      {
        name: "steps not an array",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ steps: {} as never }),
          })
        ),
      },
      {
        name: "step entry not an object",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ steps: [1 as never] }),
          })
        ),
      },
      {
        name: "invalid step status",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              steps: [
                {
                  step: "commit",
                  status: "bogus" as never,
                  at: "t",
                },
              ],
            }),
          })
        ),
      },
      {
        name: "empty step evidence",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              steps: [
                {
                  step: "commit",
                  status: "done",
                  at: "t",
                  evidenceRef: "",
                },
              ],
            }),
          })
        ),
      },
      {
        name: "history not an array",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ history: {} as never }),
          })
        ),
      },
      {
        name: "history entry not an object",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ history: [1 as never] }),
          })
        ),
      },
      {
        name: "empty history field",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              history: [
                { action: "install", at: "t", by: "", result: "ok" },
              ],
            }),
          })
        ),
      },
      {
        name: "allowlist not an object",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({ allowlist: 5 as never }),
          })
        ),
      },
      {
        name: "allowlist missing fields",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              allowlist: { approvedAt: "t" } as never,
            }),
          })
        ),
      },
      {
        name: "knowledge domains not an array",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              knowledgeDomains: {} as never,
            }),
          })
        ),
      },
      {
        name: "base registrations not an array",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              baseRegistrations: {} as never,
            }),
          })
        ),
      },
      {
        name: "base registration not an object",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              baseRegistrations: [1 as never],
            }),
          })
        ),
      },
      {
        name: "package record is not an object",
        content: JSON.stringify({
          revision: 0,
          packages: { [PACKAGE_ID]: 5 },
        }),
      },
      {
        name: "__proto__ package key",
        content: '{"revision":0,"packages":{"__proto__":{}}}',
      },
      {
        name: "invalid package key",
        content: JSON.stringify({
          revision: 0,
          packages: {
            "Bad Key": packageRecord({ packageId: "Bad Key" }),
          },
        }),
      },
      {
        name: "unknown record field",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: {
              ...packageRecord(),
              extra: 1,
            } as PackageRecord,
          })
        ),
      },
      {
        name: "unknown step field",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              steps: [
                {
                  step: "commit",
                  status: "done",
                  at: "t",
                  extra: 1,
                } as never,
              ],
            }),
          })
        ),
      },
      {
        name: "unknown history field",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              history: [
                {
                  action: "install",
                  at: "t",
                  by: "operator",
                  result: "ok",
                  extra: 1,
                } as never,
              ],
            }),
          })
        ),
      },
      {
        name: "unknown allowlist field",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              allowlist: {
                approvedAt: "t",
                approvedBy: "operator",
                digest: "d",
                extra: 1,
              } as never,
            }),
          })
        ),
      },
      {
        name: "unknown registration field",
        content: JSON.stringify(
          snapshot(0, {
            [PACKAGE_ID]: packageRecord({
              baseRegistrations: [
                {
                  skillRef: {
                    namespace: "gridworld",
                    skillId: "grid.move_step",
                    version: "1.0.0",
                    contentHash: `sha256:${"c".repeat(64)}`,
                  },
                  registrationId: "base:x",
                  releaseStatus: "active",
                  extra: 1,
                } as never,
              ],
            }),
          })
        ),
      },
      {
        name: "revision is not a number",
        content: JSON.stringify({ revision: "0", packages: {} }),
      },
      {
        name: "packages is not an object",
        content: JSON.stringify({ revision: 0, packages: [] }),
      },
    ];
    for (const entry of cases) {
      await t.test(entry.name, async () => {
        const { dir, path } = await storePath();
        try {
          await writeFile(path, entry.content);
          const store = createPackageStateStore({ path });
          await assert.rejects(store.open(), expectStateError("state_corrupt"));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
    }
  });
});

describe("adapter catalog", () => {
  it("validates and digests every statically linked module", async () => {
    const catalog = await createAdapterCatalog([REFERENCE]);
    const entries = catalog.list();
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.equal(entry.packageId, PACKAGE_ID);
    assert.equal(entry.packageVersion, "1.0.0");
    assert.equal(entry.moduleId, "@ludensagent/gridworld-adapter");
    assert.equal(catalog.get(PACKAGE_ID), entry);
    assert.equal(catalog.get("missing"), undefined);
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(Object.isFrozen(entries), true);

    const plan = await createPackageLoader().plan(REFERENCE);
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(entry.moduleDigest, plan.plan.moduleDigest);
      assert.equal(entry.manifestDigest, plan.plan.manifestDigest);
    }

    const facts: TrustedModuleFacts = {
      moduleId: entry.moduleId,
      adapterId: entry.adapterId,
      gameId: entry.gameId,
      runtimeVersion: entry.runtimeVersion,
      packageId: entry.packageId,
      packageVersion: entry.packageVersion,
      moduleDigest: entry.moduleDigest,
      manifestDigest: entry.manifestDigest,
    };
    assert.equal(catalog.isTrustedModule(facts), true);
    for (const field of [
      "packageId",
      "packageVersion",
      "adapterId",
      "gameId",
      "runtimeVersion",
      "moduleDigest",
      "manifestDigest",
    ] as const) {
      assert.equal(
        catalog.isTrustedModule({ ...facts, [field]: "changed" }),
        false,
        field
      );
    }
    assert.equal(
      catalog.isTrustedModule({ ...facts, moduleId: "@ludens/unknown" }),
      false
    );
  });

  it("rejects duplicate and invalid modules", async (t) => {
    await t.test("duplicate package", async () => {
      await assert.rejects(
        createAdapterCatalog([REFERENCE, REFERENCE]),
        (error: unknown) =>
          error instanceof AdapterCatalogError && error.code === "duplicate"
      );
    });

    await t.test("duplicate moduleId across packages", async () => {
      const created = await tempPackage((dir) =>
        editManifest(dir, (manifest) => {
          manifest.packageId = "ludens.gridworld.alt";
        })
      );
      try {
        await assert.rejects(
          createAdapterCatalog([REFERENCE, created.module]),
          (error: unknown) =>
            error instanceof AdapterCatalogError &&
            error.code === "duplicate" &&
            /moduleId/.test(error.message)
        );
      } finally {
        await rm(created.dir, { recursive: true, force: true });
      }
    });

    await t.test("invalid package", async () => {
      const created = await tempPackage((dir) =>
        editManifest(dir, (manifest) => {
          manifest.extra = true;
        })
      );
      try {
        await assert.rejects(
          createAdapterCatalog([created.module]),
          (error: unknown) =>
            error instanceof AdapterCatalogError &&
            error.code === "manifest_invalid"
        );
      } finally {
        await rm(created.dir, { recursive: true, force: true });
      }
    });
  });

  it("validates the static deployment declaration", () => {
    const configured = defineAdapterCatalog([REFERENCE]);
    assert.equal(Object.isFrozen(configured), true);
    assert.equal(configured[0], REFERENCE);
    assert.throws(
      () => defineAdapterCatalog([REFERENCE, REFERENCE]),
      /duplicate moduleId/
    );
    assert.throws(
      () => defineAdapterCatalog(null as never),
      /array of modules/
    );
    assert.throws(
      () =>
        defineAdapterCatalog([
          { descriptor: {} } as never,
        ]),
      /no moduleId/
    );
  });

  it("marks catalog changes as an available upgrade", async () => {
    const catalog = await createAdapterCatalog([REFERENCE]);
    const entry = catalog.list()[0]!;
    const current = packageRecord({
      moduleDigest: entry.moduleDigest,
      manifestDigest: entry.manifestDigest,
    });
    assert.equal(toCatalogEntry(entry, current).upgradeAvailable, false);
    assert.equal(
      toCatalogEntry(entry, packageRecord()).upgradeAvailable,
      true
    );
    assert.equal(
      toCatalogEntry(entry, packageRecord({ packageVersion: "0.9.0" }))
        .upgradeAvailable,
      true
    );
    assert.equal(
      toCatalogEntry(entry, packageRecord({ packageId: "ludens.other" }))
        .upgradeAvailable,
      true
    );
    const available = toCatalogEntry(entry, undefined);
    assert.equal(available.state, "available");
    assert.equal(available.allowlist, null);
    assert.equal(available.upgradeAvailable, false);
    assert.equal(available.supportsBlueprints, false);

    const bpCatalog = await createAdapterCatalog([
      {
        ...REFERENCE,
        blueprintDesign: {
          domainId: "gridworld.bp",
          representation: "voxel-3d",
          designPrompt: "Factual rules.",
        },
      },
    ]);
    assert.equal(
      toCatalogEntry(bpCatalog.list()[0]!, undefined).supportsBlueprints,
      true
    );
  });
});

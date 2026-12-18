import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
  packageSlotKey,
  parsePackageSlotKey,
  comparePackageVersions,
} from "@ludensagent/composition/packages";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { REFERENCE, editManifest, list, readJson, record, rehash, tempPackage, writeJson } from "./packages-fixtures.ts";

const PACKAGE_ID = "ludens.gridworld";
const ACTOR = { actorId: "operator-1", source: "test" };

async function buildSiblingVersion(version: string, bumpFirstSkillTo?: string) {
  return tempPackage(
    async (dir) => {
      let modifiedPath: string | undefined;
      if (bumpFirstSkillTo !== undefined) {
        const manifest = await readJson(join(dir, "assets", "ludens.game.json"));
        const assets = record(manifest.assets);
        const skills = record(assets.skills);
        const base = list(skills.base);
        const first = record(base[0]);
        first.version = bumpFirstSkillTo;
        modifiedPath = String(first.path);
        const skillPath = join(dir, "assets", modifiedPath);
        const skillDef = await readJson(skillPath);
        record(skillDef.definition).version = bumpFirstSkillTo;
        await writeJson(skillPath, skillDef);
        await writeJson(join(dir, "assets", "ludens.game.json"), manifest);
      }
      await editManifest(dir, (manifest) => {
        manifest.packageVersion = version;
        const adapter = record(manifest.adapter);
        adapter.runtimeVersion = version;
      });
      if (modifiedPath !== undefined) {
        await rehash(dir, modifiedPath);
      }
    },
    {
      descriptor: {
        ...REFERENCE.descriptor,
        runtimeVersion: version,
      },
    }
  );
}

describe("multi-version adapter packages & session skill scoping", () => {
  it("parses slot keys and orders versions deterministically", () => {
    assert.equal(packageSlotKey("ludens.minecraft.java", "0.1.0"), "ludens.minecraft.java@0.1.0");
    assert.deepEqual(parsePackageSlotKey("ludens.minecraft.java"), {
      packageId: "ludens.minecraft.java",
    });
    assert.deepEqual(parsePackageSlotKey("ludens.minecraft.java@0.1.1"), {
      packageId: "ludens.minecraft.java",
      packageVersion: "0.1.1",
    });
    const sorted = ["0.1.1", "0.1.0-beta.1", "0.1.0", "0.10.0", "0.2.0"].sort(
      comparePackageVersions
    );
    assert.deepEqual(sorted, ["0.1.0-beta.1", "0.1.0", "0.1.1", "0.2.0", "0.10.0"]);
  });

  it("installs two versions side-by-side, scopes per-Session base skills, and ref-counts shared skills on uninstall", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-multiver-"));
    const v1 = await buildSiblingVersion("1.0.0");
    const v2 = await buildSiblingVersion("1.1.0", "1.1.0");
    let stores: Awaited<ReturnType<typeof createDeploymentStores>> | undefined;
    try {
      const catalog = await createAdapterCatalog([v1.module]);
      stores = await createDeploymentStores({ dataDir });
      const stateStore = createPackageStateStore({
        path: join(dataDir, "deployment", "packages.json"),
      });
      await stateStore.open();
      const inUseVersions = new Set<string>();
      const lifecycle = createPackageLifecycle({
        catalog,
        stateStore,
        stores,
        providerIdFor: (id) => `${id}:provider`,
        isPackageInUse: (_pkg, ver) => (ver !== undefined && inUseVersions.has(ver)),
      });

      // Install and enable 1.0.0 (stored under bare key for single-version compatibility).
      const inst1 = await lifecycle.install(PACKAGE_ID, ACTOR, "1.0.0");
      assert.equal(inst1.ok, true);
      const en1 = await lifecycle.enable(PACKAGE_ID, ACTOR, "1.0.0");
      assert.equal(en1.ok, true);

      // Register and install 1.1.0 alongside 1.0.0 (first skill bumped to 1.1.0, others shared).
      const reg2 = await catalog.register!(v2.module);
      assert.equal(reg2.packageVersion, "1.1.0");
      assert.deepEqual(
        catalog.listVersions(PACKAGE_ID).map((e) => e.packageVersion),
        ["1.0.0", "1.1.0"]
      );

      const inst2 = await lifecycle.install(PACKAGE_ID, ACTOR, "1.1.0");
      assert.equal(inst2.ok, true);
      const en2 = await lifecycle.enable(PACKAGE_ID, ACTOR, "1.1.0");
      assert.equal(en2.ok, true);

      const setDef = await lifecycle.setDefaultVersion(PACKAGE_ID, "1.1.0", ACTOR);
      assert.equal(setDef.ok, true);
      assert.equal(lifecycle.getDefaultVersion(PACKAGE_ID), "1.1.0");

      const entries = await lifecycle.listCatalog();
      assert.equal(entries.length, 2);
      assert.equal(
        entries.find((e) => e.packageVersion === "1.0.0")?.isDefault,
        false
      );
      assert.equal(
        entries.find((e) => e.packageVersion === "1.1.0")?.isDefault,
        true
      );

      // Both versions pass activation independently.
      const act1 = await lifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.0.0",
        adapterId: v1.module.descriptor.adapterId,
        runtimeVersion: "1.0.0",
      });
      const act2 = await lifecycle.resolveActivation({
        packageId: PACKAGE_ID,
        packageVersion: "1.1.0",
        adapterId: v2.module.descriptor.adapterId,
        runtimeVersion: "1.1.0",
      });
      assert.equal(act1.ok, true);
      assert.equal(act2.ok, true);

      // Per-Session skill registry scoped by allowedBaseRefs isolates 1.0.0 vs 1.1.0.
      const detail1 = await lifecycle.inspect(PACKAGE_ID, "1.0.0");
      const detail2 = await lifecycle.inspect(PACKAGE_ID, "1.1.0");
      const refs1 = detail1.record!.baseRegistrations.map((r) => r.skillRef);
      const refs2 = detail2.record!.baseRegistrations.map((r) => r.skillRef);
      const bumpedRef = refs2.find((ref) => ref.version === "1.1.0")!;
      const oldRef = refs1.find(
        (ref) => ref.skillId === bumpedRef.skillId && ref.version === "1.0.0"
      )!;
      const sharedRef = refs1.find(
        (ref) =>
          ref.skillId !== bumpedRef.skillId &&
          refs2.some(
            (r2) =>
              r2.skillId === ref.skillId &&
              r2.version === ref.version &&
              r2.contentHash === ref.contentHash
          )
      )!;
      assert.ok(bumpedRef && oldRef && sharedRef);

      const sess1Reg = await stores.getSessionRegistry("sess-v1", {
        allowedBaseRefs: refs1,
      });
      const sess2Reg = await stores.getSessionRegistry("sess-v2", {
        allowedBaseRefs: refs2,
      });
      const ctx = {
        actorId: "test",
        source: "composition" as const,
        permissions: ["registry.read" as const],
        readableNamespaces: [oldRef.namespace],
      };
      const sess1Skills = await sess1Reg.listAuthorized(
        { namespaces: [oldRef.namespace] },
        ctx
      );
      const sess2Skills = await sess2Reg.listAuthorized(
        { namespaces: [oldRef.namespace] },
        ctx
      );
      assert.equal(
        sess1Skills.some((s) => s.skillId === oldRef.skillId && s.version === "1.0.0"),
        true
      );
      assert.equal(
        sess1Skills.some((s) => s.skillId === bumpedRef.skillId && s.version === "1.1.0"),
        false,
        "1.0.0 Session must not see 1.1.0 bumped skill"
      );
      await assert.rejects(sess1Reg.getExact(bumpedRef, ctx), /not found/);
      assert.equal(
        sess2Skills.some((s) => s.skillId === bumpedRef.skillId && s.version === "1.1.0"),
        true
      );
      assert.equal(
        sess2Skills.some((s) => s.skillId === oldRef.skillId && s.version === "1.0.0"),
        false,
        "1.1.0 Session must not see 1.0.0 obsolete skill"
      );

      // In-use check is version-scoped: 1.0.0 in use does not block disabling 1.1.0, and vice versa.
      inUseVersions.add("1.0.0");
      const blockedDis1 = await lifecycle.disable(PACKAGE_ID, ACTOR, "1.0.0");
      assert.equal(blockedDis1.ok, false);
      if (!blockedDis1.ok) assert.equal(blockedDis1.code, "sessions_active");

      inUseVersions.delete("1.0.0");
      const dis1 = await lifecycle.disable(PACKAGE_ID, ACTOR, "1.0.0");
      assert.equal(dis1.ok, true);
      const uninst1 = await lifecycle.uninstall(PACKAGE_ID, ACTOR, "1.0.0");
      assert.equal(uninst1.ok, true);

      // Shared base skill must STAY active for 1.1.0, while 1.0.0-only skill is disabled.
      const sharedView = await stores.registry.getExact(sharedRef, ctx);
      assert.equal(sharedView.releases[0]?.status, "active");
      const oldView = await stores.registry.getExact(oldRef, ctx);
      assert.equal(oldView.releases[0]?.status, "disabled");
      const bumpedView = await stores.registry.getExact(bumpedRef, ctx);
      assert.equal(bumpedView.releases[0]?.status, "active");

      // Reopen state store to confirm persistence of versioned slots + defaultVersions.
      const reopened = createPackageStateStore({
        path: join(dataDir, "deployment", "packages.json"),
      });
      await reopened.open();
      assert.equal(reopened.read().defaultVersions?.[PACKAGE_ID], "1.1.0");
      assert.equal(
        reopened.read().packages[packageSlotKey(PACKAGE_ID, "1.1.0")]?.state,
        "enabled"
      );
    } finally {
      await stores?.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(v1.dir, { recursive: true, force: true });
      await rm(v2.dir, { recursive: true, force: true });
    }
  });
});

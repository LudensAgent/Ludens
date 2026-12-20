import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
} from "@ludensagent/composition/packages";
import {
  createProfileStore,
  createSessionSpecStore,
  type SessionSpec,
} from "@ludensagent/composition/profiles";
import {
  SessionBackupError,
  createSessionBackupManager,
} from "@ludensagent/composition/session-backup";
import { createSessionStateStore } from "@ludensagent/composition/session-state";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import {
  REFERENCE,
  editManifest,
  list,
  readJson,
  record,
  rehash,
  tempPackage,
  writeJson,
} from "./packages-fixtures.ts";

const PACKAGE_ID = "ludens.gridworld";
const ACTOR = { actorId: "operator-1", source: "test" };

async function buildVersion(version: string, bumpFirstSkillTo?: string) {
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

function writeWalSqlite(dbPath: string, markerValue: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);");
  db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)").run(
    "marker",
    markerValue
  );
  db.close();
}

function readSqliteMarker(dbPath: string): string | undefined {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare("SELECT v FROM kv WHERE k = ?")
      .get("marker") as { v?: string } | undefined;
    return row?.v;
  } finally {
    db.close();
  }
}

function makeSpec(
  sessionKey: string,
  worldKey: string,
  adapterVersion: string,
  username = "Steve"
): SessionSpec {
  return {
    sessionKey,
    profileId: "prof-1",
    profileRevision: 1,
    packageId: PACKAGE_ID,
    adapterVersion,
    connection: { host: "127.0.0.1", port: 25565, username },
    worldKey,
    limits: { maxRunsPerHour: 50, maxConsecutiveFailedRuns: 5 },
    grants: { allowedNamespaces: ["gridworld"] },
    driver: { idleHeartbeatSeconds: 60 },
    retrospective: {
      enabled: true,
      items: { "builtin.stage_stalled": false },
      minIntervalMs: 300_000,
    },
  };
}

describe("session backup, restore, clone & unidirectional migration", () => {
  it("runs WAL consistent backup, running-session stop/resume with partial failure reporting, in-place upgrade, atomic rollback, and isolated clone", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-backup-"));
    const v1 = await buildVersion("1.0.0");
    const v2 = await buildVersion("1.1.0", "1.1.0");
    let stores: Awaited<ReturnType<typeof createDeploymentStores>> | undefined;
    try {
      const catalog = await createAdapterCatalog([v1.module, v2.module]);
      stores = await createDeploymentStores({ dataDir });
      const stateStore = createPackageStateStore({
        path: join(dataDir, "deployment", "packages.json"),
      });
      await stateStore.open();
      const lifecycle = createPackageLifecycle({
        catalog,
        stateStore,
        stores,
        providerIdFor: (id) => `${id}:provider`,
      });
      for (const ver of ["1.0.0", "1.1.0"]) {
        assert.equal((await lifecycle.install(PACKAGE_ID, ACTOR, ver)).ok, true);
        assert.equal((await lifecycle.enable(PACKAGE_ID, ACTOR, ver)).ok, true);
      }

      const profiles = createProfileStore({ dataDir });
      await profiles.create({
        profileId: "prof-1",
        displayName: "Agent One",
        persona: "Explorer",
        models: {
          provider: { providerId: "prov-1" },
          fast: "gpt-test-fast",
          deliberate: "gpt-test-deliberate",
        },
        memoryScope: "per_session",
      });
      const specs = createSessionSpecStore({ dataDir });
      const states = createSessionStateStore({ dataDir });

      // Seed secret file outside session that must NEVER be packaged.
      await mkdir(join(dataDir, "secrets"), { recursive: true });
      await writeFile(join(dataDir, "secrets", "api-key.txt"), "TOP-SECRET", "utf8");

      const spec = await specs.create(makeSpec("sess-alpha", "world-alpha", "1.0.0"), {
        profileId: "prof-1",
        memoryScope: "per_session",
        revision: 1,
      });
      await states.create({
        sessionKey: "sess-alpha",
        phase: "running",
        coreSessionId: "core-alpha-1",
        profileId: "prof-1",
        profileRevision: 1,
        packageId: PACKAGE_ID,
        adapterVersion: "1.0.0",
        worldKey: "world-alpha",
        memoryPartition: { kind: "session", sessionKey: "sess-alpha" },
        world: { worldKey: "world-alpha", worldId: "world-alpha", generation: "g1" },
        createdAt: 1000,
        updatedAt: 1000,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: true,
      });

      // Seed WAL SQLite databases, core session dir, and large llm-traces dir.
      const sessionDir = join(dataDir, "sessions", "sess-alpha");
      const coreDir = join(dataDir, "sessions", "core-alpha-1");
      const adapterDir = join(dataDir, "adapters", v1.module.descriptor.adapterId, "sess-alpha");
      await mkdir(join(sessionDir, "llm-traces"), { recursive: true });
      await mkdir(coreDir, { recursive: true });
      await mkdir(adapterDir, { recursive: true });
      await writeFile(join(sessionDir, "llm-traces", "huge.jsonl"), "trace-data", "utf8");
      await writeFile(join(coreDir, "transcript.json"), '{"turns":3}', "utf8");
      writeWalSqlite(join(sessionDir, "world.sqlite"), "world-v1");
      writeWalSqlite(join(adapterDir, "spatial.sqlite"), "spatial-v1");
      // Simulate a schema-upgrade backup leftover written by spatial SQLite v10->v11 migration.
      await writeFile(
        join(adapterDir, "spatial.sqlite.pre-v11-1234abcd-5678"),
        "legacy-schema-upgrade-leftover",
        "utf8"
      );

      let failNextStart = false;
      const lifecycleLog: string[] = [];
      let nowMs = 1_700_000_000_000;
      const manager = createSessionBackupManager({
        dataDir,
        ludensVersion: "0.1.0",
        stores,
        specs,
        states,
        catalog,
        lifecycle,
        clock: () => {
          nowMs += 1000;
          return nowMs;
        },
        suspendSupervision: (key) => lifecycleLog.push(`suspend:${key}`),
        resumeSupervision: (key) => {
          lifecycleLog.push(`resumeSupervision:${key}`);
        },
        stopSession: async (key) => {
          lifecycleLog.push(`stop:${key}`);
          const cur = (await states.get(key))!;
          await states.save({ ...cur, phase: "stopped", updatedAt: nowMs });
        },
        startSession: async (key) => {
          lifecycleLog.push(`start:${key}`);
          if (failNextStart) {
            failNextStart = false;
            throw new Error("mc server offline");
          }
          const cur = (await states.get(key))!;
          await states.save({ ...cur, phase: "running", updatedAt: nowMs });
        },
        rebindAdapterVersion: async (key, ver) => {
          const cur = (await states.get(key))!;
          const curSpec = (await specs.get(key))!;
          await specs.update(key, curSpec.revision, { ...curSpec, adapterVersion: ver });
          return states.save({ ...cur, adapterVersion: ver, updatedAt: nowMs });
        },
      });

      // 1. Running session rejects backup unless stopIfRunning is true.
      await assert.rejects(
        manager.createBackup("sess-alpha"),
        (err: unknown) => err instanceof SessionBackupError && err.code === "session_running"
      );

      // 2. Running session one-click backup succeeds even when auto-resume fails, reporting resumeError separately.
      failNextStart = true;
      const manualResult = await manager.createBackup("sess-alpha", {
        label: "After building castle",
        stopIfRunning: true,
        resumeAfter: true,
      });
      assert.equal(manualResult.stoppedForBackup, true);
      assert.equal(manualResult.resumed, false);
      assert.match(manualResult.resumeError ?? "", /mc server offline/);
      assert.equal(manualResult.backup.includesTraces, false);
      assert.equal(manualResult.backup.adapterVersion, "1.0.0");
      assert.deepEqual(lifecycleLog, [
        "suspend:sess-alpha",
        "stop:sess-alpha",
        "start:sess-alpha",
      ]);

      // Verify llm-traces and secrets are absent from backup payload, and SQLite WAL data is intact.
      const backupPayload = join(manualResult.backup.backupPath, "payload");
      assert.equal(
        await stat(join(backupPayload, "session", "llm-traces")).catch(() => null),
        null
      );
      assert.equal(
        await stat(join(backupPayload, "secrets")).catch(() => null),
        null
      );
      assert.equal(
        readSqliteMarker(join(backupPayload, "adapter", "spatial.sqlite")),
        "spatial-v1"
      );
      assert.equal(
        await stat(
          join(backupPayload, "adapter", "spatial.sqlite.pre-v11-1234abcd-5678")
        ).catch(() => null),
        null,
        "schema-upgrade .pre-v* leftover files are skipped during backup"
      );

      // 3. Migration preflight detects Base Skill change and forbids downgrade.
      const plan = await manager.planMigration("sess-alpha", {
        targetVersion: "1.1.0",
        mode: "in_place",
      });
      assert.equal(plan.currentVersion, "1.0.0");
      assert.equal(plan.targetVersion, "1.1.0");
      assert.equal(plan.baseSkillDiff.changed.length, 1);
      assert.equal(plan.tracesBytes > 0, true);

      // 4. Execute in-place upgrade -> creates pre_upgrade backup and rebinds to 1.1.0.
      const upgraded = await manager.executeMigration("sess-alpha", {
        targetVersion: "1.1.0",
        mode: "in_place",
      });
      assert.equal(upgraded.mode, "in_place");
      assert.equal(upgraded.backup.kind, "pre_upgrade");
      assert.equal((await states.get("sess-alpha"))?.adapterVersion, "1.1.0");
      assert.equal((await specs.get("sess-alpha"))?.adapterVersion, "1.1.0");

      // Simulate v1.1.0 mutating spatial.sqlite, then verify bare downgrade is rejected.
      writeWalSqlite(join(adapterDir, "spatial.sqlite"), "spatial-v2-upgraded");
      await assert.rejects(
        manager.planMigration("sess-alpha", {
          targetVersion: "1.0.0",
          mode: "in_place",
        }),
        (err: unknown) =>
          err instanceof SessionBackupError &&
          err.code === "downgrade_requires_rollback"
      );

      // 5. Atomic rollback restores both v1.0.0 SQLite data AND adapterVersion while keeping live llm-traces.
      const rolled = await manager.restoreBackup(
        "sess-alpha",
        upgraded.backup.backupId
      );
      assert.equal(rolled.restoredAdapterVersion, "1.0.0");
      assert.equal((await states.get("sess-alpha"))?.adapterVersion, "1.0.0");
      assert.equal(readSqliteMarker(join(adapterDir, "spatial.sqlite")), "spatial-v1");
      assert.equal(
        await readFile(join(sessionDir, "llm-traces", "huge.jsonl"), "utf8"),
        "trace-data",
        "live llm-traces preserved when restoring a backup that excluded traces"
      );

      // 6. Clone mode isolates sessionKey, directories, and per_session memoryPartition,
      // drops coreSessionId, preserves worldKey/worldId/generation by default so cloned
      // spatial.sqlite & world.sqlite stay addressable, skips .pre-v* leftovers, and applies connection override.
      const cloned = await manager.executeMigration("sess-alpha", {
        targetVersion: "1.1.0",
        mode: "clone",
        targetSessionKey: "sess-alpha-try11",
        connectionOverride: { username: "Steve_v11" },
      });
      assert.equal(cloned.mode, "clone");
      assert.equal(cloned.clonedSessionKey, "sess-alpha-try11");
      assert.equal(cloned.clonedWorldKey, "world-alpha");
      const cloneState = (await states.get("sess-alpha-try11"))!;
      const cloneSpec = (await specs.get("sess-alpha-try11"))!;
      assert.equal(cloneState.adapterVersion, "1.1.0");
      assert.equal(cloneState.coreSessionId, undefined);
      assert.equal(cloneState.carryOverFromCoreSessionId, undefined);
      assert.equal(cloneSpec.worldKey, "world-alpha");
      assert.deepEqual(cloneState.world, {
        worldKey: "world-alpha",
        worldId: "world-alpha",
        generation: "g1",
      });
      assert.deepEqual(cloneState.memoryPartition, {
        kind: "session",
        sessionKey: "sess-alpha-try11",
      });
      assert.deepEqual(cloneSpec.connection, {
        host: "127.0.0.1",
        port: 25565,
        username: "Steve_v11",
      });
      assert.deepEqual(cloneSpec.retrospective, {
        enabled: true,
        items: { "builtin.stage_stalled": false },
        minIntervalMs: 300_000,
      });
      // Mutating cloned spatial.sqlite does NOT affect source 1.0.0 spatial.sqlite.
      const cloneSpatial = join(
        dataDir,
        "adapters",
        v1.module.descriptor.adapterId,
        "sess-alpha-try11",
        "spatial.sqlite"
      );
      assert.equal(readSqliteMarker(cloneSpatial), "spatial-v1");
      assert.equal(
        await stat(
          join(
            dataDir,
            "adapters",
            v1.module.descriptor.adapterId,
            "sess-alpha-try11",
            "spatial.sqlite.pre-v11-1234abcd-5678"
          )
        ).catch(() => null),
        null,
        "schema-upgrade .pre-v* leftover files are skipped during clone"
      );
      writeWalSqlite(cloneSpatial, "clone-only-v11-data");
      assert.equal(readSqliteMarker(join(adapterDir, "spatial.sqlite")), "spatial-v1");

      // 7. Backup counts, cloneFromBackup, traversal rejection, tampered payload rejection & explicit deletion.
      assert.equal(
        await manager.countBackupsForPackageVersion(PACKAGE_ID, "1.0.0"),
        2
      );
      const listRes = await manager.listBackups("sess-alpha");
      assert.equal(listRes.backups.length, 2);
      assert.equal(typeof listRes.tracesBytes, "number");
      assert.ok(listRes.tracesBytes! > 0);

      // Clone directly from a historical backup into an isolated Session, preserving worldId + generation.
      const clonedBak = await manager.cloneFromBackup(
        "sess-alpha",
        manualResult.backup.backupId,
        {
          targetSessionKey: "sess-from-bak",
        }
      );
      assert.equal(clonedBak.clonedSessionKey, "sess-from-bak");
      assert.equal(clonedBak.clonedWorldKey, "world-alpha");
      assert.equal(clonedBak.adapterVersion, "1.0.0");
      const clonedBakState = await states.get("sess-from-bak");
      assert.equal(clonedBakState?.coreSessionId, undefined);
      assert.deepEqual(clonedBakState?.world, {
        worldKey: "world-alpha",
        worldId: "world-alpha",
        generation: "g1",
      });
      assert.deepEqual(clonedBakState?.memoryPartition, {
        kind: "session",
        sessionKey: "sess-from-bak",
      });

      // Path-traversal manifest fails closed with integrity_failed without touching live files.
      const evilManifestPath = join(
        manualResult.backup.backupPath,
        "backup-manifest.json"
      );
      const originalManifestText = await readFile(evilManifestPath, "utf8");
      const evilManifest = JSON.parse(originalManifestText) as Record<string, unknown>;
      await writeFile(
        evilManifestPath,
        JSON.stringify({ ...evilManifest, adapterId: "../escaped" }),
        "utf8"
      );
      await assert.rejects(
        manager.restoreBackup("sess-alpha", manualResult.backup.backupId),
        (err: unknown) =>
          err instanceof SessionBackupError && err.code === "integrity_failed"
      );
      await writeFile(evilManifestPath, originalManifestText, "utf8");

      // Tamper with one file inside manual backup and verify restore fails closed before mutating live data.
      await writeFile(
        join(manualResult.backup.backupPath, "payload", "adapter", "spatial.sqlite"),
        "corrupted-bytes",
        "utf8"
      );
      await assert.rejects(
        manager.restoreBackup("sess-alpha", manualResult.backup.backupId),
        (err: unknown) =>
          err instanceof SessionBackupError && err.code === "integrity_failed"
      );
      assert.equal(readSqliteMarker(join(adapterDir, "spatial.sqlite")), "spatial-v1");

      assert.equal(
        await manager.deleteBackup("sess-alpha", manualResult.backup.backupId),
        true
      );
      assert.equal(
        await manager.deleteBackup("sess-alpha", manualResult.backup.backupId),
        false
      );
      assert.equal(
        await manager.countBackupsForPackageVersion(PACKAGE_ID, "1.0.0"),
        1
      );
      assert.equal(spec.sessionKey, "sess-alpha");
    } finally {
      await stores?.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(v1.dir, { recursive: true, force: true });
      await rm(v2.dir, { recursive: true, force: true });
    }
  });

  it("enforces shared memory partition protection, missing adapter version rollback guard, and Hindsight warning", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-backup-shared-"));
    const v1 = await buildVersion("1.0.0");
    let stores: Awaited<ReturnType<typeof createDeploymentStores>> | undefined;
    try {
      const catalog = await createAdapterCatalog([v1.module]);
      stores = await createDeploymentStores({ dataDir });
      const stateStore = createPackageStateStore({
        path: join(dataDir, "deployment", "packages.json"),
      });
      await stateStore.open();
      const lifecycle = createPackageLifecycle({
        catalog,
        stateStore,
        stores,
        providerIdFor: (id) => `${id}:provider`,
      });
      assert.equal((await lifecycle.install(PACKAGE_ID, ACTOR, "1.0.0")).ok, true);
      assert.equal((await lifecycle.enable(PACKAGE_ID, ACTOR, "1.0.0")).ok, true);

      const profiles = createProfileStore({ dataDir });
      await profiles.create({
        profileId: "prof-shared",
        displayName: "Shared Agent",
        persona: "Builder",
        models: {
          provider: { providerId: "prov-1" },
          fast: "gpt-test",
          deliberate: "gpt-test",
        },
        memoryScope: "per_world",
      });
      const specs = createSessionSpecStore({ dataDir });
      const states = createSessionStateStore({ dataDir });
      for (const [key, phase] of [
        ["sess-a", "stopped"],
        ["sess-b", "running"],
      ] as const) {
        await specs.create(
          {
            ...makeSpec(key, "shared-world", "1.0.0"),
            profileId: "prof-shared",
          },
          { profileId: "prof-shared", memoryScope: "per_world", revision: 1 }
        );
        await states.create({
          sessionKey: key,
          phase,
          profileId: "prof-shared",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          adapterVersion: "1.0.0",
          worldKey: "shared-world",
          memoryPartition: {
            kind: "world",
            profileId: "prof-shared",
            worldKey: "shared-world",
          },
          world: {
            worldKey: "shared-world",
            worldId: "shared-world",
            generation: "g1",
          },
          createdAt: 1000,
          updatedAt: 1000,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
      }
      const sharedMemPath = join(
        dataDir,
        "profiles",
        "prof-shared",
        "memory",
        "world",
        "shared-world.sqlite"
      );
      await mkdir(join(dataDir, "profiles", "prof-shared", "memory", "world"), {
        recursive: true,
      });
      writeWalSqlite(sharedMemPath, "shared-mem-v1");

      let backendKind: "sqlite" | "hindsight" = "sqlite";
      const manager = createSessionBackupManager({
        dataDir,
        memoryBackend: () => backendKind,
        stores,
        specs,
        states,
        catalog,
        lifecycle,
        stopSession: async () => undefined,
        startSession: async () => undefined,
        rebindAdapterVersion: async (key) => (await states.get(key))!,
      });

      const bak = await manager.createBackup("sess-a");
      assert.equal(bak.backup.sharedPartition, true);
      assert.equal(bak.backup.memoryBackend, "sqlite");

      // Cloning from a per_world shared-memory backup seeds the clone's isolated memory.sqlite
      // while preserving worldId/generation for spatial & world SQLite compatibility.
      const clonedSharedBak = await manager.cloneFromBackup(
        "sess-a",
        bak.backup.backupId,
        {
          targetSessionKey: "sess-a-bak-clone",
          connectionOverride: { username: "Steve_bak_clone" },
        }
      );
      assert.equal(clonedSharedBak.clonedWorldKey, "shared-world");
      assert.deepEqual((await states.get("sess-a-bak-clone"))?.world, {
        worldKey: "shared-world",
        worldId: "shared-world",
        generation: "g1",
      });
      assert.equal(
        readSqliteMarker(join(dataDir, "sessions", "sess-a-bak-clone", "memory.sqlite")),
        "shared-mem-v1"
      );

      // Restoring shared memory while sibling sess-b is running must fail closed.
      await assert.rejects(
        manager.restoreBackup("sess-a", bak.backup.backupId, {
          restoreSharedMemory: true,
        }),
        (err: unknown) =>
          err instanceof SessionBackupError && err.code === "shared_memory_in_use"
      );

      // Restoring without overwriting shared memory succeeds cleanly.
      const safeRestore = await manager.restoreBackup("sess-a", bak.backup.backupId, {
        restoreSharedMemory: false,
      });
      assert.equal(safeRestore.restoredSharedMemory, false);

      // Hindsight mode emits explicit external-memory warning during planMigration.
      backendKind = "hindsight";
      const clonePlan = await manager.planMigration("sess-a", {
        targetVersion: "1.0.0",
        mode: "clone",
      });
      assert.equal(clonePlan.memoryBackend, "hindsight");
      assert.equal(
        clonePlan.warnings.some((w) => /Hindsight/i.test(w)),
        true
      );
      assert.deepEqual(clonePlan.connectionConflictSessions, ["sess-b"]);

      // Disabling 1.0.0 marks backup as non-rollbackable and blocks restore.
      assert.equal((await lifecycle.disable(PACKAGE_ID, ACTOR, "1.0.0")).ok, true);
      const listed = await manager.listBackups("sess-a");
      assert.equal(listed.backups[0]?.canRollback, false);
      await assert.rejects(
        manager.restoreBackup("sess-a", bak.backup.backupId),
        (err: unknown) =>
          err instanceof SessionBackupError &&
          err.code === "adapter_version_not_enabled"
      );
    } finally {
      await stores?.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(v1.dir, { recursive: true, force: true });
    }
  });
});

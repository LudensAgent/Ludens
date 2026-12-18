import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createControlPlaneApp } from "@ludensagent/control-plane/app";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import { clearPluginUpdateCache } from "@ludensagent/control-plane/plugin-installer";
import { createControlPlaneServer } from "@ludensagent/control-plane/server";
import {
  REFERENCE,
  editManifest,
  list,
  readJson,
  record,
  rehash,
  tempPackage,
  writeJson,
} from "../../composition/test/packages-fixtures.ts";

const PACKAGE_ID = "ludens.gridworld";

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

async function reqJson(
  baseUrl: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (method !== "GET") {
    headers["idempotency-key"] = `k-${Math.random().toString(36).slice(2)}`;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function waitOperation(
  baseUrl: string,
  operationId: string,
  expectCompleted = true
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await reqJson(baseUrl, "GET", `/api/v1/operations/${operationId}`);
    if (res.body["status"] !== "running") {
      if (expectCompleted) {
        assert.equal(res.body["status"], "completed", JSON.stringify(res.body));
      }
      return res.body;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`operation ${operationId} timed out`);
}

describe("control-plane multi-version adapter & session backup/migration routes", () => {
  it("serves multi-version adapter endpoints, non-blocking update check, backup CRUD, atomic rollback, and clone", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cp-bak-"));
    const v1 = await buildVersion("1.0.0");
    const v2 = await buildVersion("1.1.0", "1.1.0");
    clearPluginUpdateCache();
    const { config } = await loadControlPlaneConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      requireToken: false,
    });
    const app = await createControlPlaneApp({
      config,
      modules: [v1.module, v2.module],
      providerFetch: async (url) => {
        if (String(url).includes("minecraft-adapter/latest")) {
          return new Response(JSON.stringify({ version: "0.1.1" }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const server = createControlPlaneServer({
      routes: app.routes,
      config,
      streamTickets: app.streamTickets,
      health: () => app.health(),
    });
    const addr = await server.start();
    try {
      // 1. Install & enable both 1.0.0 and 1.1.0 via versioned adapter routes.
      for (const ver of ["1.0.0", "1.1.0"]) {
        const inst = await reqJson(
          addr.url,
          "POST",
          `/api/v1/adapters/${PACKAGE_ID}/versions/${ver}/install`
        );
        assert.equal(inst.status, 202);
        await waitOperation(addr.url, String(inst.body["operationId"]));

        const en = await reqJson(
          addr.url,
          "POST",
          `/api/v1/adapters/${PACKAGE_ID}/versions/${ver}/enable`
        );
        assert.equal(en.status, 202);
        await waitOperation(addr.url, String(en.body["operationId"]));
      }

      // 2. Set default version to 1.1.0 and list versions.
      const setDef = await reqJson(
        addr.url,
        "POST",
        `/api/v1/adapters/${PACKAGE_ID}/default-version`,
        { version: "1.1.0" }
      );
      assert.equal(setDef.status, 200);
      assert.equal(setDef.body["defaultVersion"], "1.1.0");

      const versionsRes = await reqJson(
        addr.url,
        "GET",
        `/api/v1/adapters/${PACKAGE_ID}/versions`
      );
      assert.equal(versionsRes.status, 200);
      assert.equal(versionsRes.body["defaultVersion"], "1.1.0");
      assert.equal((versionsRes.body["versions"] as unknown[]).length, 2);

      // 3. Create provider, profile, and a Session explicitly pinned to 1.0.0.
      const provRes = await reqJson(addr.url, "POST", "/api/v1/providers", {
        provider: {
          providerId: "prov-1",
          displayName: "Local",
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:9999/v1",
        },
        secret: { apiKey: "sk-test" },
      });
      assert.equal(provRes.status, 201);

      const profRes = await reqJson(addr.url, "POST", "/api/v1/profiles", {
        profile: {
          profileId: "prof-1",
          displayName: "Agent",
          persona: "Tester",
          models: {
            provider: { providerId: "prov-1" },
            fast: "gpt-test",
            deliberate: "gpt-test",
          },
          memoryScope: "per_session",
        },
      });
      assert.equal(profRes.status, 201);

      const sessRes = await reqJson(addr.url, "POST", "/api/v1/sessions", {
        session: {
          sessionKey: "s-old",
          profileId: "prof-1",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          adapterVersion: "1.0.0",
          worldKey: "w-old",
          connection: { seed: 1 },
          limits: { maxRunsPerHour: 60 },
          grants: { allowedNamespaces: ["gridworld"] },
          driver: { idleHeartbeatSeconds: 60 },
        },
      });
      assert.equal(sessRes.status, 201);
      assert.equal(sessRes.body["adapterVersion"], "1.0.0");

      // 4. Create & list backups.
      const bakCreate = await reqJson(
        addr.url,
        "POST",
        "/api/v1/sessions/s-old/backups",
        { label: "Milestone 1" }
      );
      assert.equal(bakCreate.status, 201);
      const bakList = await reqJson(
        addr.url,
        "GET",
        "/api/v1/sessions/s-old/backups"
      );
      assert.equal(bakList.status, 200);
      assert.equal((bakList.body["backups"] as unknown[]).length, 1);

      // 5. Plan & execute in-place upgrade to 1.1.0, then atomic rollback to 1.0.0.
      const planRes = await reqJson(
        addr.url,
        "POST",
        "/api/v1/sessions/s-old/migration/plan",
        { targetVersion: "1.1.0", mode: "in_place" }
      );
      assert.equal(planRes.status, 200);
      assert.equal(planRes.body["currentVersion"], "1.0.0");
      assert.equal(planRes.body["targetVersion"], "1.1.0");

      const upgRes = await reqJson(
        addr.url,
        "POST",
        "/api/v1/sessions/s-old/migration/execute",
        { targetVersion: "1.1.0", mode: "in_place" }
      );
      assert.equal(upgRes.status, 200);
      const preUpgradeBackupId = String(
        (upgRes.body["backup"] as Record<string, unknown>)["backupId"]
      );

      // Downgrade attempt via in_place is rejected with 409 downgrade_requires_rollback.
      const badDown = await reqJson(
        addr.url,
        "POST",
        "/api/v1/sessions/s-old/migration/plan",
        { targetVersion: "1.0.0", mode: "in_place" }
      );
      assert.equal(badDown.status, 409);

      const rollbackRes = await reqJson(
        addr.url,
        "POST",
        `/api/v1/sessions/s-old/backups/${encodeURIComponent(preUpgradeBackupId)}/restore`,
        {}
      );
      assert.equal(rollbackRes.status, 200);
      assert.equal(rollbackRes.body["restoredAdapterVersion"], "1.0.0");

      // 6. Execute clone migration to test 1.1.0 side-by-side & clone directly from backup.
      const cloneRes = await reqJson(
        addr.url,
        "POST",
        "/api/v1/sessions/s-old/migration/execute",
        {
          targetVersion: "1.1.0",
          mode: "clone",
          targetSessionKey: "s-try-11",
          targetWorldKey: "w-try-11",
        }
      );
      assert.equal(cloneRes.status, 201);
      assert.equal(cloneRes.body["clonedSessionKey"], "s-try-11");

      const manualBackupId = String(
        (bakCreate.body["backup"] as Record<string, unknown>)["backupId"]
      );
      const cloneBakRes = await reqJson(
        addr.url,
        "POST",
        `/api/v1/sessions/s-old/backups/${encodeURIComponent(manualBackupId)}/clone`,
        { targetSessionKey: "s-clone-bak", targetWorldKey: "w-clone-bak" }
      );
      assert.equal(cloneBakRes.status, 201);
      assert.equal(cloneBakRes.body["clonedSessionKey"], "s-clone-bak");

      // Stopped session s-old is still pinned to 1.0.0: disabling 1.0.0 succeeds (non-live),
      // but uninstalling 1.0.0 MUST be blocked with sessions_active!
      const disableOldRes = await reqJson(
        addr.url,
        "POST",
        `/api/v1/adapters/${PACKAGE_ID}/versions/1.0.0/disable`,
        {}
      );
      assert.equal(disableOldRes.status, 202);
      const disableOldOp = await waitOperation(
        addr.url,
        String(disableOldRes.body["operationId"])
      );
      assert.equal(disableOldOp["status"], "completed");

      const uninstallBlockedRes = await reqJson(
        addr.url,
        "POST",
        `/api/v1/adapters/${PACKAGE_ID}/versions/1.0.0/uninstall`,
        {}
      );
      assert.equal(uninstallBlockedRes.status, 202);
      const uninstallBlockedOp = await waitOperation(
        addr.url,
        String(uninstallBlockedRes.body["operationId"]),
        false
      );
      assert.equal(
        (uninstallBlockedOp["result"] as Record<string, unknown>)?.["code"],
        "sessions_active"
      );

      // Re-enable 1.0.0 and verify hostCompatible flag on catalog entries.
      const reenableRes = await reqJson(
        addr.url,
        "POST",
        `/api/v1/adapters/${PACKAGE_ID}/versions/1.0.0/enable`,
        {}
      );
      await waitOperation(addr.url, String(reenableRes.body["operationId"]));
      const adaptersAfter = await reqJson(addr.url, "GET", "/api/v1/adapters");
      const itemsAfter = adaptersAfter.body["items"] as Array<Record<string, unknown>>;
      assert.ok(itemsAfter.every((item) => item["hostCompatible"] === true));

      // 7. Update check + ignore update endpoint.
      const updatesRes = await reqJson(
        addr.url,
        "GET",
        "/api/v1/setup/plugins/updates?force=true"
      );
      assert.equal(updatesRes.status, 200);
      assert.equal(Array.isArray(updatesRes.body["updates"]), true);

      const ignoreRes = await reqJson(
        addr.url,
        "POST",
        "/api/v1/setup/plugins/minecraft/ignore-update",
        { version: "0.1.1" }
      );
      assert.equal(ignoreRes.status, 200);
      assert.equal(ignoreRes.body["ignoredVersion"], "0.1.1");

      // 8. Delete backup.
      const delRes = await reqJson(
        addr.url,
        "DELETE",
        `/api/v1/sessions/s-old/backups/${encodeURIComponent(manualBackupId)}`
      );
      assert.equal(delRes.status, 200);
      assert.equal(delRes.body["deleted"], true);
    } finally {
      await server.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
      await rm(v1.dir, { recursive: true, force: true });
      await rm(v2.dir, { recursive: true, force: true });
    }
  });
});

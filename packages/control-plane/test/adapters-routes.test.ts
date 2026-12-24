import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import type { LifecycleResult } from "@ludensagent/composition/packages";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";
import { createControlPlaneApp } from "@ludensagent/control-plane/app";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import {
  AUTH,
  postJson,
  startApp,
  stopApp,
  waitForOperation,
  type AppHarness,
} from "./app-harness.ts";

const PACKAGE_ID = "ludens.gridworld";

async function catalogState(harness: AppHarness): Promise<string> {
  const response = await fetch(`${harness.url}/api/v1/adapters`, {
    headers: AUTH,
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    items: Array<{ packageId: string; state: string }>;
  };
  const entry = body.items.find((item) => item.packageId === PACKAGE_ID);
  assert.ok(entry !== undefined);
  return entry.state;
}

async function runAction(
  harness: AppHarness,
  action: string,
  idempotencyKey = `${action}-key`
): Promise<LifecycleResult> {
  const response = await postJson(
    harness.url,
    `/api/v1/adapters/${PACKAGE_ID}/${action}`,
    {},
    idempotencyKey
  );
  assert.equal(response.status, 202);
  const body = (await response.json()) as { operationId: string };
  const record = await waitForOperation(harness.app, body.operationId);
  assert.equal(record.status, "completed");
  return record.result as LifecycleResult;
}

describe("adapter package routes", { timeout: 30_000 }, () => {
  it("runs the full package lifecycle through the HTTP API", async () => {
    const harness = await startApp();
    try {
      const catalog = await fetch(`${harness.url}/api/v1/adapters`, {
        headers: AUTH,
      });
      const page = (await catalog.json()) as {
        items: Array<{ packageId: string; state: string }>;
      };
      assert.equal(page.items[0]?.packageId, PACKAGE_ID);
      assert.equal(page.items[0]?.state, "available");

      const detail = await fetch(
        `${harness.url}/api/v1/adapters/${PACKAGE_ID}`,
        { headers: AUTH }
      );
      assert.equal(detail.status, 200);
      const detailBody = (await detail.json()) as { plan: { ok: boolean } };
      assert.equal(detailBody.plan.ok, true);

      const plan = await postJson(
        harness.url,
        `/api/v1/adapters/${PACKAGE_ID}/plan`,
        {},
        "plan-key"
      );
      assert.equal(plan.status, 200);
      const planBody = (await plan.json()) as { plan: { ok: boolean } };
      assert.equal(planBody.plan.ok, true);

      const schema = await fetch(
        `${harness.url}/api/v1/adapters/${PACKAGE_ID}/connection-schema`,
        { headers: AUTH }
      );
      assert.equal(schema.status, 200);
      const schemaBody = (await schema.json()) as {
        schema: Record<string, unknown>;
      };
      assert.equal(schemaBody.schema["type"], "object");

      assert.equal(await catalogState(harness), "available");
      const installed = await runAction(harness, "install");
      assert.equal(installed.ok, true);
      assert.equal(await catalogState(harness), "installed");

      const enabled = await runAction(harness, "enable");
      assert.equal(enabled.ok, true);
      assert.equal(await catalogState(harness), "enabled");

      const disabled = await runAction(harness, "disable");
      assert.equal(disabled.ok, true);
      assert.equal(await catalogState(harness), "installed");

      const uninstalled = await runAction(harness, "uninstall");
      assert.equal(uninstalled.ok, true);
      assert.equal(await catalogState(harness), "available");

      await new Promise((resolve) => setTimeout(resolve, 25));
      const audit = await readFile(
        join(harness.dataDir, "deployment", "audit.jsonl"),
        "utf8"
      );
      assert.match(
        audit,
        /"action":"POST \/api\/v1\/adapters\/:packageId\/install"/
      );
      assert.match(audit, /"action":"operation package\.install"/);
      assert.match(audit, /"ok":true/);
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects unknown packages and does not create Sessions", async () => {
    const harness = await startApp();
    try {
      const before = await harness.app.specs.list();
      const response = await postJson(
        harness.url,
        "/api/v1/adapters/unknown/install",
        {},
        "unknown-key"
      );
      assert.equal(response.status, 404);
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, "package_not_found");
      assert.deepEqual(await harness.app.specs.list(), before);
      assert.equal((await harness.app.states.list()).length, 0);
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects an invalid cursor and limit", async () => {
    const harness = await startApp();
    try {
      const cursor = await fetch(
        `${harness.url}/api/v1/adapters?cursor=bad`,
        { headers: AUTH }
      );
      assert.equal(cursor.status, 400);
      const limit = await fetch(`${harness.url}/api/v1/adapters?limit=0`, {
        headers: AUTH,
      });
      assert.equal(limit.status, 400);
    } finally {
      await stopApp(harness);
    }
  });

  it("blocks package changes while a Session record is active", async () => {
    const harness = await startApp();
    try {
      assert.equal((await runAction(harness, "install")).ok, true);
      assert.equal((await runAction(harness, "enable")).ok, true);
      await harness.app.states.create({
        sessionKey: "session-1",
        phase: "running",
        profileId: "alpha",
        profileRevision: 1,
        packageId: PACKAGE_ID,
        worldKey: "world-1",
        memoryPartition: {
          kind: "world",
          profileId: "alpha",
          worldKey: "world-1",
        },
        world: {
          worldKey: "world-1",
          worldId: "world-1",
          generation: "gen-1",
        },
        createdAt: 1,
        updatedAt: 1,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      });
      const blocked = await runAction(harness, "disable");
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.code, "sessions_active");
      }
      const health = await fetch(`${harness.url}/api/v1/health`, {
        headers: AUTH,
      });
      const body = (await health.json()) as Record<string, unknown>;
      assert.equal(body.sessionCount, 1);
      assert.deepEqual(body.sessions, [
        {
          sessionKey: "session-1",
          phase: "running",
          packageId: PACKAGE_ID,
        },
      ]);
      await harness.app.close();
      await harness.app.close();
    } finally {
      await stopApp(harness);
    }
  });

  it("blocks uninstall when a Session spec references the package", async () => {
    const harness = await startApp();
    try {
      assert.equal((await runAction(harness, "install")).ok, true);
      assert.equal((await runAction(harness, "enable")).ok, true);
      assert.equal((await runAction(harness, "disable")).ok, true);
      await harness.app.specs.create(
        {
          sessionKey: "session-1",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          connection: {},
          worldKey: "world-1",
          limits: {},
          grants: { allowedNamespaces: ["gridworld"] },
          driver: {},
        },
        { profileId: "alpha", memoryScope: "per_world", revision: 1 }
      );
      await harness.app.states.create({
        sessionKey: "session-2",
        phase: "stopped",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "other.package",
        worldKey: "world-2",
        memoryPartition: {
          kind: "world",
          profileId: "alpha",
          worldKey: "world-2",
        },
        world: {
          worldKey: "world-2",
          worldId: "world-2",
          generation: "gen-1",
        },
        createdAt: 1,
        updatedAt: 1,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      });
      const blocked = await runAction(harness, "uninstall");
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.code, "sessions_active");
      }

      // Stopped session state must NOT block in-place upgrade.
      await harness.app.states.create({
        sessionKey: "session-1",
        phase: "stopped",
        profileId: "alpha",
        profileRevision: 1,
        packageId: PACKAGE_ID,
        worldKey: "world-1",
        memoryPartition: {
          kind: "world",
          profileId: "alpha",
          worldKey: "world-1",
        },
        world: {
          worldKey: "world-1",
          worldId: "world-1",
          generation: "gen-1",
        },
        createdAt: 1,
        updatedAt: 1,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      });
      const upgraded = await runAction(harness, "upgrade");
      assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
      assert.equal(await catalogState(harness), "installed");
      const reenabled = await runAction(harness, "enable", "enable-after-upgrade-key");
      assert.equal(reenabled.ok, true, JSON.stringify(reenabled));
      assert.equal(await catalogState(harness), "enabled");
    } finally {
      await stopApp(harness);
    }
  });

  it("closes deployment stores when app assembly fails", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-app-fail-"));
    try {
      const { config } = await loadControlPlaneConfig({
        dataDir,
        port: 0,
        readFile: async () => null,
      });
      await assert.rejects(() =>
        createControlPlaneApp({
          config,
          modules: [{} as GameAdapterModule],
        })
      );
      const valid = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
        providerIdFor: (packageId) => `${packageId}:knowledge`,
        providerFetch: async () => new Response("{}"),
        clock: () => 1_000,
        generateId: (prefix) => `${prefix}-fixed`,
        onOperationFinished: async () => {
          throw new Error("observer failure");
        },
      });
      valid.operations.start({
        kind: "test",
        packageId: "pkg",
        actor: "operator",
        run: async () => ({ ok: true }),
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await valid.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reports health with package and session counters", async () => {
    const harness = await startApp();
    try {
      const response = await fetch(`${harness.url}/api/v1/health`, {
        headers: AUTH,
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(body.packages, 1);
      assert.equal(body.sessionCount, 0);
      assert.deepEqual(body.sessions, []);
      assert.equal(body.gate, "open");
      assert.equal(body.activeRuns, 0);
    } finally {
      await stopApp(harness);
    }
  });
});

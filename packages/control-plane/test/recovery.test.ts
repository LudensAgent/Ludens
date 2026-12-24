import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";
import { createControlPlaneApp, type ControlPlaneApp } from "@ludensagent/control-plane/app";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import {
  createSessionStateStore,
  type SessionStateRecord,
} from "@ludensagent/composition/session-state";

const PACKAGE_ID = "ludens.gridworld";

async function createRunningSession(app: ControlPlaneApp) {
  const actor = { actorId: "test", source: "test" };
  const installed = await app.lifecycle.install(PACKAGE_ID, actor);
  assert.equal(installed.ok, true);
  const enabled = await app.lifecycle.enable(PACKAGE_ID, actor);
  assert.equal(enabled.ok, true);
  await app.providers.create(
    {
      providerId: "openai",
      kind: "openai-compatible",
      baseUrl: "https://example.test/v1",
    },
    { apiKey: "sk-test" }
  );
  await app.profiles.create({
    profileId: "alpha",
    displayName: "Alpha",
    persona: "I am patient.",
    models: {
      provider: { providerId: "openai" },
      fast: "fast",
      deliberate: "deliberate",
    },
    memoryScope: "per_world",
  });
  const spec = {
    sessionKey: "s1",
    profileId: "alpha",
    profileRevision: 1,
    packageId: PACKAGE_ID,
    connection: { seed: 1 },
    worldKey: "world-1",
    limits: {},
    grants: { allowedNamespaces: ["gridworld"] },
    driver: { idleHeartbeatSeconds: 0 },
  };
  await app.sessions.createSession(spec);
  await app.sessions.start(spec.sessionKey);
  return spec;
}

describe("startup recovery", { timeout: 30_000 }, () => {
  it("restores a running Session and records the offline interval", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-recover-"));
    const { config } = await loadControlPlaneConfig({
      dataDir,
      port: 0,
      readFile: async () => null,
    });
    let recovered:
      | Awaited<ReturnType<typeof createControlPlaneApp>>
      | undefined;
    try {
      const first = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
      });
      try {
        const spec = await createRunningSession(first);
        await first.sessions.createSession({
          ...spec,
          sessionKey: "paused-1",
          worldKey: "world-2",
        });
        await first.sessions.start("paused-1");
        await first.sessions.pause("paused-1");
        await first.states.create({
          sessionKey: "stopped-1",
          phase: "stopped",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-3",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-3",
          },
          world: {
            worldKey: "world-3",
            worldId: "world-3",
            generation: "default",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: true,
        });
        await first.states.create({
          sessionKey: "stopping-1",
          phase: "stopping",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-5",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-5",
          },
          world: {
            worldKey: "world-5",
            worldId: "world-5",
            generation: "default",
          },
          createdAt: 3,
          updatedAt: 3,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: true,
        });
        await first.states.create({
          sessionKey: "broken-1",
          phase: "running",
          coreSessionId: "ses_missing",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-4",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-4",
          },
          world: {
            worldKey: "world-4",
            worldId: "world-4",
            generation: "default",
          },
          createdAt: 2,
          updatedAt: 2,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: true,
        });
      } finally {
        await first.close();
      }

      const baseStates = createSessionStateStore({ dataDir });
      const savedPhases: string[] = [];
      const observingStates = {
        ...baseStates,
        async save(record: SessionStateRecord) {
          savedPhases.push(record.phase);
          return baseStates.save(record);
        },
      };
      recovered = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
        states: observingStates,
      });
      const report = await recovered.recoverSessions();
      assert.deepEqual(
        report.map((entry) => entry.sessionKey).sort(),
        ["broken-1", "paused-1", "s1", "stopping-1"]
      );
      const byKey = new Map(report.map((entry) => [entry.sessionKey, entry]));
      assert.equal(byKey.get("s1")?.phase, "running");
      assert.equal(byKey.get("paused-1")?.phase, "paused");
      assert.equal(byKey.get("stopping-1")?.phase, "stopped");
      assert.equal(typeof byKey.get("broken-1")?.error, "string");
      const state = await recovered.sessions.get("s1");
      assert.equal(state?.phase, "running");
      assert.ok((state?.offlineIntervals.length ?? 0) > 0);
      const recoveringAt = savedPhases.indexOf("recovering");
      const runningAt = savedPhases.indexOf("running", recoveringAt + 1);
      assert.ok(recoveringAt >= 0, `phases: ${savedPhases.join(",")}`);
      assert.ok(
        runningAt > recoveringAt,
        `expected recovering then running, got ${savedPhases.join(",")}`
      );
      assert.equal(recovered.driver.status("s1")?.active, true);
      assert.equal(recovered.driver.status("paused-1")?.active ?? false, false);
    } finally {
      await recovered?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("returns from recovery while the opening Run is still in flight", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-recover-"));
    try {
      const { config } = await loadControlPlaneConfig({
        dataDir,
        port: 0,
        readFile: async () => null,
      });
      const first = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
      });
      try {
        await createRunningSession(first);
      } finally {
        await first.close();
      }

      let markModelStarted = () => {};
      const modelStarted = new Promise<void>((resolve) => {
        markModelStarted = resolve;
      });
      let releaseModel = () => {};
      const modelGate = new Promise<void>((resolve) => {
        releaseModel = resolve;
      });
      const recovered = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
        providerFetch: async () => {
          markModelStarted();
          await modelGate;
          return Response.json({
            id: "recovery-response",
            model: "fast",
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          });
        },
      });
      const recovery = recovered.recoverSessions();
      const timeout = new AbortController();
      try {
        const [report] = await Promise.race([
          Promise.all([recovery, modelStarted]),
          delay(3_000, undefined, { signal: timeout.signal }).then(() => {
            assert.fail("recovery must return while the model response is pending");
          }),
        ]);
        assert.deepEqual(report, [{ sessionKey: "s1", phase: "running" }]);
        assert.equal((await recovered.sessions.get("s1"))?.briefDelivered, false);

        releaseModel();
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if ((await recovered.sessions.get("s1"))?.briefDelivered === true) {
            break;
          }
          await delay(10);
        }
        assert.equal(
          (await recovered.sessions.get("s1"))?.briefDelivered,
          true,
          "the opening Run must complete after recovery returns"
        );
      } finally {
        timeout.abort();
        // Unblock recovery during cleanup if the early-return assertion fails.
        releaseModel();
        await recovery.catch(() => undefined);
        await recovered.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reconciles stale live phases to stopped when autoResume is false instead of leaving zombie running sessions", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-no-recover-"));
    const { config } = await loadControlPlaneConfig({
      dataDir,
      port: 0,
      readFile: async () => null,
    });
    let restarted:
      | Awaited<ReturnType<typeof createControlPlaneApp>>
      | undefined;
    try {
      const first = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
      });
      try {
        const spec = await createRunningSession(first);
        await first.sessions.createSession({
          ...spec,
          sessionKey: "paused-1",
          worldKey: "world-2",
        });
        await first.sessions.start("paused-1");
        await first.sessions.pause("paused-1");
        await first.sessions.createSession({
          ...spec,
          sessionKey: "created-1",
          worldKey: "world-3",
        });
        await first.states.create({
          sessionKey: "degraded-1",
          phase: "degraded",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-4",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-4",
          },
          world: {
            worldKey: "world-4",
            worldId: "world-4",
            generation: "default",
          },
          createdAt: 2,
          updatedAt: 2,
          lastObservedAt: 2,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: true,
        });
      } finally {
        await first.close();
      }

      restarted = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
      });
      const report = await restarted.recoverSessions({ autoResume: false });
      const byKey = new Map(report.map((entry) => [entry.sessionKey, entry]));
      assert.deepEqual(
        report.map((entry) => entry.sessionKey).sort(),
        ["degraded-1", "paused-1", "s1"]
      );

      for (const key of ["s1", "paused-1", "degraded-1"]) {
        assert.equal(byKey.get(key)?.phase, "stopped", key);
        const state = await restarted.sessions.get(key);
        assert.equal(state?.phase, "stopped", key);
        assert.equal(restarted.driver.status(key), null, `${key} must not start driver`);
        assert.ok(
          (state?.offlineIntervals.length ?? 0) > 0,
          `${key} must record an offline interval`
        );
      }
      assert.equal((await restarted.sessions.get("created-1"))?.phase, "created");
    } finally {
      await restarted?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

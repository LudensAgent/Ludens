import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { AgentProfileDraft } from "@ludens/composition/profiles";
import { createGridworldAdapterModule } from "@ludens/gridworld-adapter";
import { createControlPlaneApp } from "@ludens/control-plane/app";
import { loadControlPlaneConfig } from "@ludens/control-plane/config";
import {
  createSessionStateStore,
  type SessionStateRecord,
} from "@ludens/composition/session-state";

const PACKAGE_ID = "ludens.gridworld";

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
        const installed = await first.lifecycle.install(PACKAGE_ID, {
          actorId: "test",
          source: "test",
        });
        assert.equal(installed.ok, true);
        const enabled = await first.lifecycle.enable(PACKAGE_ID, {
          actorId: "test",
          source: "test",
        });
        assert.equal(enabled.ok, true);
        await first.providers.create(
          {
            providerId: "openai",
            kind: "openai-compatible",
            baseUrl: "https://example.test/v1",
          },
          { apiKey: "sk-test" }
        );
        await first.profiles.create({
          profileId: "alpha",
          displayName: "Alpha",
          persona: "I am patient.",
          models: {
            provider: { providerId: "openai" },
            fast: "fast",
            deliberate: "deliberate",
          },
          memoryScope: "per_world",
        } as AgentProfileDraft);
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
        await first.sessions.createSession(spec);
        await first.sessions.start("s1");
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
});

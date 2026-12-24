import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";
import { createControlPlaneApp } from "@ludensagent/control-plane/app";
import { startControlPlane } from "@ludensagent/control-plane/cli";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";

const ROOT = resolve(import.meta.dirname, "../../..");
const CATALOG = resolve(ROOT, "examples/control-plane/adapters.catalog.ts");

function isStorageBusy(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "storage_busy"
  );
}

describe("startControlPlane", { timeout: 30_000 }, () => {
  it("reclaims a lock left by a dead process and logs distinct paths for deployment and session locks", async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
    const deploymentLock = join(dataDir, "deployment", "registry.json.lock");
    const sessionLock = join(dataDir, "sessions", "sess-1", "skills", "registry.json.lock");
    const warnings: string[] = [];
    const warnMock = t.mock.method(console, "warn", (...args: unknown[]) => {
      warnings.push(args.map((item) => String(item)).join(" "));
    });
    let running: Awaited<ReturnType<typeof startControlPlane>> | undefined;
    try {
      await mkdir(join(dataDir, "deployment"), { recursive: true });
      await mkdir(join(dataDir, "sessions", "sess-1", "skills"), { recursive: true });
      await writeFile(deploymentLock, JSON.stringify({ pid: 999_999 }), "utf8");
      await writeFile(sessionLock, JSON.stringify({ pid: 999_999 }), "utf8");
      running = await startControlPlane({
        dataDir,
        catalogPath: CATALOG,
        port: 0,
        requireToken: false,
        recover: false,
      });
      await running.close();
      running = undefined;
      await assert.rejects(() => stat(deploymentLock));
      await assert.rejects(() => stat(sessionLock));
      const lockWarnings = warnings.filter((line) =>
        line.includes("removed stale registry lock")
      );
      assert.equal(lockWarnings.length, 2);
      assert.ok(
        lockWarnings.some((line) => line.includes(deploymentLock)),
        `expected deployment lock path in warnings: ${JSON.stringify(lockWarnings)}`
      );
      assert.ok(
        lockWarnings.some((line) => line.includes(sessionLock)),
        `expected session lock path in warnings: ${JSON.stringify(lockWarnings)}`
      );
    } finally {
      warnMock.mock.restore();
      await running?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("fails closed on malformed and live locks", async () => {
    const cases: Array<{ name: string; raw: string }> = [
      { name: "fractional pid", raw: '{"pid":1.5}' },
      { name: "infinite pid", raw: '{"pid":1e999}' },
      { name: "missing pid", raw: "{}" },
      { name: "unparseable", raw: "not json" },
      {
        name: "oversized",
        raw: `${JSON.stringify({ pid: 999_999 })}${" ".repeat(5_000)}`,
      },
      { name: "live pid", raw: JSON.stringify({ pid: process.pid }) },
    ];
    for (const entry of cases) {
      const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
      const lock = join(dataDir, "deployment", "registry.json.lock");
      try {
        await mkdir(join(dataDir, "deployment"), { recursive: true });
        await writeFile(lock, entry.raw, "utf8");
        await assert.rejects(
          () =>
            startControlPlane({
              dataDir,
              catalogPath: CATALOG,
              port: 0,
              requireToken: false,
              recover: false,
            }),
          isStorageBusy,
          entry.name
        );
        assert.equal(await readFile(lock, "utf8"), entry.raw, entry.name);
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  });

  it("fails closed when the lock path is not a readable file", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
    const lock = join(dataDir, "deployment", "registry.json.lock");
    try {
      await mkdir(lock, { recursive: true });
      await assert.rejects(
        () =>
          startControlPlane({
            dataDir,
            catalogPath: CATALOG,
            port: 0,
            requireToken: false,
            recover: false,
          }),
        isStorageBusy
      );
      assert.equal((await stat(lock)).isDirectory(), true);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("honours the reclaim guard", async () => {
    const cases: Array<{
      readonly name: string;
      readonly guard: string;
      readonly starts: boolean;
    }> = [
      {
        name: "stale guard",
        guard: JSON.stringify({ pid: 1, at: 1 }),
        starts: true,
      },
      {
        name: "fresh guard",
        guard: JSON.stringify({ pid: process.pid, at: Date.now() }),
        starts: false,
      },
      { name: "malformed guard", guard: "not json", starts: false },
      { name: "directory guard", guard: "directory", starts: false },
      {
        name: "oversized guard",
        guard: `{${" ".repeat(5_000)}}`,
        starts: false,
      },
    ];
    for (const entry of cases) {
      const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
      const lock = join(dataDir, "deployment", "registry.json.lock");
      const guard = `${lock}.reclaim`;
      let running: Awaited<ReturnType<typeof startControlPlane>> | undefined;
      try {
        await mkdir(join(dataDir, "deployment"), { recursive: true });
        await writeFile(lock, JSON.stringify({ pid: 999_999 }), "utf8");
        if (entry.guard === "directory") {
          await mkdir(guard);
        } else {
          await writeFile(guard, entry.guard, "utf8");
        }
        if (entry.starts) {
          running = await startControlPlane({
            dataDir,
            catalogPath: CATALOG,
            port: 0,
            requireToken: false,
            recover: false,
          });
          await running.close();
          running = undefined;
          await assert.rejects(() => stat(guard), entry.name);
        } else {
          await assert.rejects(
            () =>
              startControlPlane({
                dataDir,
                catalogPath: CATALOG,
                port: 0,
                requireToken: false,
                recover: false,
              }),
            isStorageBusy,
            entry.name
          );
          assert.equal(await readFile(lock, "utf8"), '{"pid":999999}', entry.name);
          if (entry.guard !== "directory") {
            assert.equal(
              await readFile(guard, "utf8"),
              entry.guard,
              entry.name
            );
          } else {
            assert.equal((await stat(guard)).isDirectory(), true);
          }
        }
      } finally {
        await running?.close().catch(() => undefined);
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  });

  it("rejects an empty catalog and an invalid host", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
    const catalog = join(dataDir, "catalog.ts");
    await writeFile(catalog, "export default [];\n", "utf8");
    try {
      await assert.rejects(() =>
        startControlPlane({
          dataDir,
          catalogPath: catalog,
          port: 0,
          requireToken: false,
          recover: false,
        })
      );
      await assert.rejects(() =>
        startControlPlane({
          dataDir: join(dataDir, "remote"),
          catalogPath: CATALOG,
          host: "0.0.0.0",
          port: 0,
          requireToken: false,
          recover: false,
        })
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("serves with a token, writes a heartbeat and releases the lock", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
    const heartbeat = join(dataDir, "heartbeat.json");
    let running: Awaited<ReturnType<typeof startControlPlane>> | undefined;
    try {
      running = await startControlPlane({
        dataDir,
        catalogPath: CATALOG,
        port: 0,
        requireToken: true,
        heartbeatFile: heartbeat,
        recover: false,
      });
      const token = (
        await readFile(join(dataDir, "secrets", "console-token"), "utf8")
      ).trim();
      const response = await fetch(`${running.url}/api/v1/health`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 200);
      const beat = JSON.parse(
        await readFile(heartbeat, "utf8")
      ) as Record<string, unknown>;
      assert.equal(beat["pid"], process.pid);
      await running.close();
      await running.close();
      running = undefined;
      await assert.rejects(() =>
        stat(join(dataDir, "deployment", "registry.json.lock"))
      );
    } finally {
      await running?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("releases the lock and stores when startup fails after binding", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
    const blocker = join(dataDir, "blocker");
    await writeFile(blocker, "not a directory", "utf8");
    const occupied = createServer();
    await new Promise<void>((resolveListen) => {
      occupied.listen(0, "127.0.0.1", () => resolveListen());
    });
    const address = occupied.address();
    assert.ok(address !== null && typeof address === "object");
    try {
      await assert.rejects(() =>
        startControlPlane({
          dataDir,
          catalogPath: CATALOG,
          port: address.port,
          requireToken: false,
          recover: false,
        })
      );
      await assert.rejects(() =>
        startControlPlane({
          dataDir,
          catalogPath: CATALOG,
          port: 0,
          requireToken: false,
          heartbeatFile: join(blocker, "heartbeat.json"),
          recover: false,
        })
      );
      const running = await startControlPlane({
        dataDir,
        catalogPath: CATALOG,
        port: 0,
        requireToken: false,
        recover: false,
      });
      await running.close();
    } finally {
      await new Promise<void>((resolveClose) => occupied.close(() => resolveClose()));
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reports periodic heartbeat write failures", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
    const heartbeat = join(dataDir, "heartbeat.json");
    const lines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    let running: Awaited<ReturnType<typeof startControlPlane>> | undefined;
    try {
      running = await startControlPlane({
        dataDir,
        catalogPath: CATALOG,
        port: 0,
        requireToken: false,
        heartbeatFile: heartbeat,
        recover: false,
      });
      await rm(heartbeat);
      await mkdir(heartbeat);
      await new Promise((resolveWait) => setTimeout(resolveWait, 5_500));
      assert.ok(
        lines.some((line) => line.includes("heartbeat write failed")),
        lines.join("\n")
      );
    } finally {
      console.error = originalError;
      await running?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reports recovered Sessions at startup", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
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
      assert.equal(
        (
          await first.lifecycle.install("ludens.gridworld", {
            actorId: "test",
            source: "test",
          })
        ).ok,
        true
      );
      assert.equal(
        (
          await first.lifecycle.enable("ludens.gridworld", {
            actorId: "test",
            source: "test",
          })
        ).ok,
        true
      );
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
      });
      await first.sessions.createSession({
        sessionKey: "paused-1",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        connection: { seed: 1 },
        worldKey: "world-1",
        limits: {},
        grants: { allowedNamespaces: ["gridworld"] },
        driver: { idleHeartbeatSeconds: 0 },
      });
      await first.sessions.start("paused-1");
      await first.sessions.pause("paused-1");
      await first.states.create({
        sessionKey: "broken-1",
        phase: "running",
        coreSessionId: "ses_missing",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        worldKey: "world-broken",
        memoryPartition: {
          kind: "world",
          profileId: "alpha",
          worldKey: "world-broken",
        },
        world: {
          worldKey: "world-broken",
          worldId: "world-broken",
          generation: "default",
        },
        createdAt: 1,
        updatedAt: 1,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: true,
      });
    } finally {
      await first.close();
    }
    const lines: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    let running: Awaited<ReturnType<typeof startControlPlane>> | undefined;
    try {
      running = await startControlPlane({
        dataDir,
        catalogPath: CATALOG,
        port: 0,
        requireToken: false,
        recover: true,
      });
      assert.ok(lines.some((line) => line.includes("recovered paused-1 (paused)")));
      assert.ok(
        lines.some((line) => line.includes("failed to recover broken-1"))
      );
    } finally {
      console.log = originalLog;
      console.error = originalError;
      await running?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reconciles stale running sessions to stopped when started with recover: false (--no-recover)", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-norecover-"));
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
      await first.states.create({
        sessionKey: "stale-running",
        phase: "running",
        coreSessionId: "ses_prior",
        profileId: "alpha",
        profileRevision: 1,
        packageId: "ludens.gridworld",
        worldKey: "world-stale",
        memoryPartition: {
          kind: "world",
          profileId: "alpha",
          worldKey: "world-stale",
        },
        world: {
          worldKey: "world-stale",
          worldId: "world-stale",
          generation: "default",
        },
        createdAt: 100,
        updatedAt: 200,
        lastObservedAt: 200,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: true,
      });
    } finally {
      await first.close();
    }
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    let running: Awaited<ReturnType<typeof startControlPlane>> | undefined;
    try {
      running = await startControlPlane({
        dataDir,
        catalogPath: CATALOG,
        port: 0,
        requireToken: false,
        recover: false,
      });
      const state = await running.app.sessions.get("stale-running");
      assert.equal(state?.phase, "stopped");
      assert.equal(running.app.driver.status("stale-running"), null);
      assert.ok(
        lines.some((line) => line.includes("reconciled stale-running (stopped)"))
      );
    } finally {
      console.log = originalLog;
      await running?.close().catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

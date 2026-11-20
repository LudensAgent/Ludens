import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../../..");
const CLI = resolve(ROOT, "packages/control-plane/src/cli.ts");
const CATALOG = resolve(ROOT, "examples/control-plane/adapters.catalog.ts");

interface RunningCli {
  readonly child: ChildProcess;
  readonly url: string;
  readonly dataDir: string;
}

async function waitForUrl(
  child: ChildProcess,
  output: () => string
): Promise<string> {
  return new Promise((resolveUrl, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output());
      if (match !== null) {
        clearInterval(timer);
        resolveUrl(match[1]!);
        return;
      }
      if (child.exitCode !== null || Date.now() - started > 30_000) {
        clearInterval(timer);
        reject(
          new Error(
            `CLI did not start (exit ${String(child.exitCode)}): ${output()}`
          )
        );
      }
    }, 25);
  });
}

async function startCli(dataDir: string): Promise<RunningCli> {
  const child = spawn(
    process.execPath,
    [
      CLI,
      "serve",
      "--data",
      dataDir,
      "--catalog",
      CATALOG,
      "--port",
      "0",
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
  );
  let text = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  const url = await waitForUrl(child, () => text);
  return { child, url, dataDir };
}

async function stopCli(running: RunningCli): Promise<number | null> {
  if (
    running.child.exitCode !== null ||
    running.child.signalCode !== null
  ) {
    return running.child.exitCode;
  }
  return new Promise((resolveExit) => {
    running.child.once("exit", (code) => resolveExit(code));
    running.child.kill("SIGTERM");
  });
}

async function tokenFor(dataDir: string): Promise<string> {
  return (await readFile(join(dataDir, "secrets", "console-token"), "utf8")).trim();
}

function client(url: string, token: string) {
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  return {
    async post(path: string, body: unknown, key: string) {
      return fetch(`${url}${path}`, {
        method: "POST",
        headers: { ...headers, "idempotency-key": key },
        body: JSON.stringify(body),
      });
    },
    async get(path: string) {
      return fetch(`${url}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    },
  };
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 20_000
): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

describe("ludens serve CLI", { timeout: 90_000 }, () => {
  it("serves health, holds the deployment lock and recovers after SIGKILL", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cli-"));
    let running: RunningCli | undefined;
    let restarted: RunningCli | undefined;
    try {
      running = await startCli(dataDir);
      const token = await tokenFor(dataDir);
      const api = client(running.url, token);
      const health = await api.get("/api/v1/health");
      assert.equal(health.status, 200);

      const conflicting = spawn(
        process.execPath,
        [
          CLI,
          "serve",
          "--data",
          dataDir,
          "--catalog",
          CATALOG,
          "--port",
          "0",
        ],
        { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }
      );
      let conflictText = "";
      conflicting.stdout?.on("data", (chunk: Buffer) => {
        conflictText += chunk.toString("utf8");
      });
      conflicting.stderr?.on("data", (chunk: Buffer) => {
        conflictText += chunk.toString("utf8");
      });
      const conflictCode = await new Promise<number | null>((resolveExit) => {
        conflicting.once("exit", (code) => resolveExit(code));
      });
      assert.equal(conflictCode, 1);
      assert.match(conflictText, /lock/);

      const installed = await api.post(
        "/api/v1/adapters/ludens.gridworld/install",
        {},
        "install"
      );
      assert.equal(installed.status, 202);
      await waitFor(async () => {
        const page = (await (
          await api.get("/api/v1/adapters")
        ).json()) as { items: Array<{ state: string }> };
        return page.items[0]?.state === "installed";
      });
      const enabled = await api.post(
        "/api/v1/adapters/ludens.gridworld/enable",
        {},
        "enable"
      );
      assert.equal(enabled.status, 202);
      await waitFor(async () => {
        const page = (await (
          await api.get("/api/v1/adapters")
        ).json()) as { items: Array<{ state: string }> };
        return page.items[0]?.state === "enabled";
      });
      await api.post(
        "/api/v1/providers",
        {
          provider: {
            providerId: "openai",
            kind: "openai-compatible",
            baseUrl: "https://example.test/v1",
          },
          secret: { apiKey: "sk-test" },
        },
        "provider"
      );
      await api.post(
        "/api/v1/profiles",
        {
          profile: {
            profileId: "alpha",
            displayName: "Alpha",
            persona: "I am patient.",
            models: {
              provider: { providerId: "openai" },
              fast: "fast",
              deliberate: "deliberate",
            },
            memoryScope: "per_world",
          },
        },
        "profile"
      );
      await api.post(
        "/api/v1/sessions",
        {
          session: {
            sessionKey: "s1",
            profileId: "alpha",
            profileRevision: 1,
            packageId: "ludens.gridworld",
            connection: { seed: 1 },
            worldKey: "world-1",
            limits: {},
            grants: { allowedNamespaces: ["gridworld"] },
            driver: { idleHeartbeatSeconds: 0 },
          },
        },
        "session"
      );
      const started = await api.post(
        "/api/v1/sessions/s1/start",
        {},
        "start"
      );
      assert.equal(started.status, 200);

      const killed = new Promise<void>((resolveExit) => {
        running!.child.once("exit", () => resolveExit());
      });
      running.child.kill("SIGKILL");
      await killed;

      restarted = await startCli(dataDir);
      const restartedToken = await tokenFor(dataDir);
      const restartedApi = client(restarted.url, restartedToken);
      await waitFor(async () => {
        const response = await restartedApi.get("/api/v1/sessions/s1");
        if (response.status !== 200) {
          return false;
        }
        const body = (await response.json()) as {
          state: {
            phase: string;
            offlineIntervals: unknown[];
          };
        };
        return (
          body.state.phase === "running" &&
          body.state.offlineIntervals.length > 0
        );
      });
      const stoppedCode = await stopCli(restarted);
      if (process.platform === "win32") {
        // Windows terminate-process semantics do not run the SIGTERM handler.
        assert.ok(
          stoppedCode === 0 || restarted.child.signalCode === "SIGTERM"
        );
      } else {
        assert.equal(stoppedCode, 0);
      }
      restarted = undefined;
    } finally {
      if (running !== undefined) {
        await stopCli(running);
      }
      if (restarted !== undefined) {
        await stopCli(restarted);
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

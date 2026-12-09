import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";
import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import { createControlPlaneApp } from "@ludensagent/control-plane/app";
import {
  ControlPlaneConfigError,
  loadControlPlaneConfig,
} from "@ludensagent/control-plane/config";
import {
  createSessionStateStore,
  type SessionStateRecord,
} from "@ludensagent/composition/session-state";

async function createApp(gateTimeoutMs?: number) {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-app-close-"));
  const { config } = await loadControlPlaneConfig({
    dataDir,
    port: 0,
    readFile: async () => null,
  });
  const app = await createControlPlaneApp({
    config,
    modules: [createGridworldAdapterModule()],
    ...(gateTimeoutMs === undefined ? {} : { gateTimeoutMs }),
  });
  return { app, dataDir };
}

describe("control-plane app close", () => {
  it("is idempotent and releases the registry lock", async () => {
    const { app, dataDir } = await createApp();
    try {
      await app.close();
      await app.close();
      await assert.rejects(() =>
        stat(join(dataDir, "deployment", "registry.json.lock"))
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("releases stores when app construction fails", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-app-close-"));
    const { config } = await loadControlPlaneConfig({
      dataDir,
      port: 0,
      readFile: async () => null,
    });
    const modules: readonly GameAdapterModule[] = [
      createGridworldAdapterModule(),
      createGridworldAdapterModule(),
    ];
    try {
      await assert.rejects(() =>
        createControlPlaneApp({ config, modules })
      );
      await assert.rejects(() =>
        stat(join(dataDir, "deployment", "registry.json.lock"))
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("retries a close attempt that stopped part-way", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-app-close-"));
    const { config } = await loadControlPlaneConfig({
      dataDir,
      port: 0,
      readFile: async () => null,
    });
    const base = createSessionStateStore({ dataDir });
    let failures = 1;
    const flaky = {
      ...base,
      async list(): Promise<readonly SessionStateRecord[]> {
        if (failures > 0) {
          failures -= 1;
          throw new Error("transient state failure");
        }
        return base.list();
      },
    };
    try {
      const app = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
        states: flaky,
      });
      await app.close();
      assert.equal(failures, 0);
      await assert.rejects(() =>
        stat(join(dataDir, "deployment", "registry.json.lock"))
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("closes stores when the gate cannot drain active Runs", async () => {
    const { app, dataDir } = await createApp(10);
    try {
      const release = app.gate.beginRun();
      try {
        await app.close();
        assert.equal(app.gate.activeRuns(), 1);
      } finally {
        release();
      }
      await assert.rejects(() =>
        stat(join(dataDir, "deployment", "registry.json.lock"))
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("fails closed when memoryBackend is hindsight without a non-empty hindsightUrl", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-app-hindsight-err-"));
    try {
      const { config: base } = await loadControlPlaneConfig({
        dataDir,
        port: 0,
        readFile: async () => null,
      });
      for (const badUrl of [undefined, "", "   "]) {
        await assert.rejects(
          () =>
            createControlPlaneApp({
              config: {
                ...base,
                memoryBackend: "hindsight",
                ...(badUrl === undefined ? {} : { hindsightUrl: badUrl }),
              },
              modules: [createGridworldAdapterModule()],
            }),
          (error: unknown) => error instanceof ControlPlaneConfigError
        );
      }
      await assert.rejects(() =>
        stat(join(dataDir, "deployment", "registry.json.lock"))
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("wires pure Hindsight memory config end-to-end without creating SQLite memory files", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-app-hindsight-ok-"));
    const requests: Array<{
      readonly method: string;
      readonly url: string;
      readonly body?: Record<string, unknown>;
    }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed =
          raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        requests.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          ...(parsed === undefined ? {} : { body: parsed }),
        });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/health") {
          res.end(JSON.stringify({ status: "healthy" }));
          return;
        }
        if (req.url?.endsWith("/memories/recall")) {
          res.end(JSON.stringify({ results: [] }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const { port } = server.address() as AddressInfo;
    try {
      const { config } = await loadControlPlaneConfig({
        dataDir,
        port: 0,
        memoryBackend: "hindsight",
        hindsightUrl: `http://127.0.0.1:${port}`,
        hindsightBudget: "mid",
        hindsightTimeoutMs: 5_000,
        hindsightCacheTtlMs: 30_000,
        readFile: async () => null,
      });
      const app = await createControlPlaneApp({
        config,
        modules: [createGridworldAdapterModule()],
      });
      try {
        const provider = await app.stores.getMemoryProvider({
          kind: "world",
          profileId: "curio-test-01",
          worldKey: "curio-test-02",
        });
        assert.equal(provider.identity.providerId, "memory:hindsight");
        assert.deepEqual(await provider.health(), { status: "healthy" });
        const scope = { type: "agent", agentId: "curio-test-01" } as const;
        await provider.retrieve({ query: "iron", scope }, { scope });
        await provider.retrieve({ query: "iron", scope }, { scope });
        const recallCalls = requests.filter((r) =>
          r.url.endsWith("/memories/recall")
        );
        // Second identical query is served from the 30s TTL cache.
        assert.equal(recallCalls.length, 1);
        assert.equal(recallCalls[0]?.body?.budget, "mid");
        // Pure Hindsight creates zero local SQLite memory files.
        await assert.rejects(() => stat(join(dataDir, "profiles")));
      } finally {
        await app.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createGridworldAdapterModule } from "@ludens/gridworld-adapter";
import type { GameAdapterModule } from "@ludens/composition/adapter-module";
import { createControlPlaneApp } from "@ludens/control-plane/app";
import { loadControlPlaneConfig } from "@ludens/control-plane/config";
import {
  createSessionStateStore,
  type SessionStateRecord,
} from "@ludens/composition/session-state";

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
});

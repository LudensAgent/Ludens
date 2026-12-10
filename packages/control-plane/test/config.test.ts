import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  ControlPlaneConfigError,
  DEFAULT_AUDIT_MAX_BYTES,
  DEFAULT_CONTROL_HOST,
  DEFAULT_CONTROL_PORT,
  DEFAULT_IDEMPOTENCY_MAX_ENTRIES,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_WORLD_GENERATION,
  loadControlPlaneConfig,
} from "@ludensagent/control-plane/config";

const CWD = resolve("control-plane-config-test");
const DATA = { dataDir: "data", cwd: CWD, readFile: async () => null };

async function failure(input: Parameters<typeof loadControlPlaneConfig>[0]) {
  await assert.rejects(
    () => loadControlPlaneConfig(input),
    (error: unknown) =>
      error instanceof ControlPlaneConfigError &&
      error.code === "invalid_config"
  );
}

describe("control-plane configuration", () => {
  it("applies local defaults", async () => {
    const { config, warnings } = await loadControlPlaneConfig(DATA);
    assert.equal(config.dataDir, join(CWD, "data"));
    assert.equal(config.host, DEFAULT_CONTROL_HOST);
    assert.equal(config.port, DEFAULT_CONTROL_PORT);
    assert.equal(config.allowRemote, false);
    assert.equal(config.requireToken, true);
    assert.equal(config.staticDir, undefined);
    assert.equal(config.tokenFile, join(CWD, "data", "secrets", "console-token"));
    assert.equal(config.auditFile, join(CWD, "data", "deployment", "audit.jsonl"));
    assert.equal(config.maxBodyBytes, DEFAULT_MAX_BODY_BYTES);
    assert.equal(config.idempotencyTtlMs, DEFAULT_IDEMPOTENCY_TTL_MS);
    assert.equal(config.idempotencyMaxEntries, DEFAULT_IDEMPOTENCY_MAX_ENTRIES);
    assert.equal(config.auditMaxBytes, DEFAULT_AUDIT_MAX_BYTES);
    assert.equal(config.worldGeneration, DEFAULT_WORLD_GENERATION);
    assert.deepEqual(warnings, []);
  });

  it("loads file values and resolves relative paths", async () => {
    const { config } = await loadControlPlaneConfig({
      ...DATA,
      allowRemote: true,
      readFile: async () =>
        JSON.stringify({
          host: "0.0.0.0",
          port: 9000,
          staticDir: "apps/web/dist",
          maxBodyBytes: 2000,
          idempotencyTtlMs: 2000,
          idempotencyMaxEntries: 5,
          auditMaxBytes: 4096,
        }),
    });
    assert.equal(config.host, "0.0.0.0");
    assert.equal(config.port, 9000);
    assert.equal(config.allowRemote, true);
    assert.equal(config.staticDir, join(CWD, "apps/web/dist"));
    assert.equal(config.maxBodyBytes, 2000);
    assert.equal(config.idempotencyTtlMs, 2000);
    assert.equal(config.idempotencyMaxEntries, 5);
    assert.equal(config.auditMaxBytes, 4096);
  });

  it("precedence is explicit > environment > file > defaults", async () => {
    const file = JSON.stringify({ port: 8001, host: "127.0.0.2" });
    const env = { LUDENS_CONTROL_PORT: "8002", LUDENS_CONTROL_HOST: "127.0.0.3" };
    const fromFile = await loadControlPlaneConfig({
      ...DATA,
      allowRemote: true,
      readFile: async () => file,
    });
    assert.equal(fromFile.config.port, 8001);
    assert.equal(fromFile.config.host, "127.0.0.2");
    const fromEnv = await loadControlPlaneConfig({
      ...DATA,
      allowRemote: true,
      readFile: async () => file,
      env,
    });
    assert.equal(fromEnv.config.port, 8002);
    assert.equal(fromEnv.config.host, "127.0.0.3");
    const explicit = await loadControlPlaneConfig({
      ...DATA,
      allowRemote: true,
      readFile: async () => file,
      env,
      port: 8003,
      host: "127.0.0.4",
    });
    assert.equal(explicit.config.port, 8003);
    assert.equal(explicit.config.host, "127.0.0.4");
  });

  it("reads an operator-declared world generation", async () => {
    const fromEnv = await loadControlPlaneConfig({
      ...DATA,
      env: { LUDENS_WORLD_GENERATION: "save-2026-11" },
    });
    assert.equal(fromEnv.config.worldGeneration, "save-2026-11");
    const fromFile = await loadControlPlaneConfig({
      ...DATA,
      readFile: async () => JSON.stringify({ worldGeneration: "rollback-2" }),
    });
    assert.equal(fromFile.config.worldGeneration, "rollback-2");
    const explicit = await loadControlPlaneConfig({
      ...DATA,
      worldGeneration: "operator-declared",
      env: { LUDENS_WORLD_GENERATION: "ignored" },
    });
    assert.equal(explicit.config.worldGeneration, "operator-declared");
  });

  it("accepts numeric limits from the environment", async () => {
    const { config } = await loadControlPlaneConfig({
      ...DATA,
      env: {
        LUDENS_CONTROL_MAX_BODY_BYTES: "2048",
        LUDENS_CONTROL_IDEMPOTENCY_TTL_MS: "3000",
        LUDENS_CONTROL_IDEMPOTENCY_MAX_ENTRIES: "8",
        LUDENS_CONTROL_AUDIT_MAX_BYTES: "8192",
      },
    });
    assert.equal(config.maxBodyBytes, 2048);
    assert.equal(config.idempotencyTtlMs, 3000);
    assert.equal(config.idempotencyMaxEntries, 8);
    assert.equal(config.auditMaxBytes, 8192);
  });

  it("warns for remote bindings and disabled auth", async () => {
    const { warnings } = await loadControlPlaneConfig({
      ...DATA,
      host: "0.0.0.0",
      allowRemote: true,
      requireToken: false,
    });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0]!, /TLS reverse proxy/);
    assert.match(warnings[1]!, /authentication is disabled/);
  });

  it("keeps remote binding and disabled auth explicit-only", async () => {
    await failure({
      ...DATA,
      readFile: async () => JSON.stringify({ allowRemote: true }),
    });
    await failure({
      ...DATA,
      readFile: async () => JSON.stringify({ requireToken: false }),
    });
    await failure({
      ...DATA,
      host: "0.0.0.0",
      env: { LUDENS_CONTROL_ALLOW_REMOTE: "1" },
    });
    const { config } = await loadControlPlaneConfig({
      ...DATA,
      env: { LUDENS_CONTROL_REQUIRE_TOKEN: "no" },
    });
    assert.equal(config.requireToken, true);
  });

  it("reads a real config file and surfaces non-missing read errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-config-"));
    try {
      const defaults = await loadControlPlaneConfig({ dataDir: dir, env: {} });
      assert.equal(defaults.config.port, DEFAULT_CONTROL_PORT);
      await writeFile(join(dir, "config.json"), "{", "utf8");
      await failure({ dataDir: dir, env: {} });
      await rm(join(dir, "config.json"), { force: true });
      await mkdir(join(dir, "config.json"), { recursive: true });
      await assert.rejects(() => loadControlPlaneConfig({ dataDir: dir, env: {} }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const invalidCases = [
    {
      name: "unknown config field",
      input: { ...DATA, readFile: async () => JSON.stringify({ unknown: 1 }) },
    },
    {
      name: "invalid JSON",
      input: { ...DATA, readFile: async () => "{" },
    },
    {
      name: "non-object config",
      input: { ...DATA, readFile: async () => "[]" },
    },
    {
      name: "port above range",
      input: { ...DATA, port: 70_000 },
    },
    {
      name: "port not a number",
      input: { ...DATA, port: "abc" },
    },
    {
      name: "body limit below minimum",
      input: { ...DATA, maxBodyBytes: 0 },
    },
    {
      name: "idempotency ttl below minimum",
      input: { ...DATA, idempotencyTtlMs: 10 },
    },
    {
      name: "idempotency entries below minimum",
      input: { ...DATA, idempotencyMaxEntries: 0 },
    },
    {
      name: "audit size below minimum",
      input: { ...DATA, auditMaxBytes: 10 },
    },
    {
      name: "remote host without allow-remote",
      input: { ...DATA, host: "0.0.0.0" },
    },
    {
      name: "empty host",
      input: { ...DATA, host: "  " },
    },
    {
      name: "empty world generation",
      input: { ...DATA, worldGeneration: "  " },
    },
    {
      name: "invalid memoryBackend",
      input: { ...DATA, memoryBackend: "redis" },
    },
    {
      name: "hindsight backend without hindsightUrl",
      input: { ...DATA, memoryBackend: "hindsight" },
    },
    {
      name: "hindsightUrl malformed",
      input: { ...DATA, memoryBackend: "hindsight", hindsightUrl: "not-a-url" },
    },
    {
      name: "hindsightUrl with non-http protocol",
      input: { ...DATA, memoryBackend: "hindsight", hindsightUrl: "ftp://192.168.50.2:8888" },
    },
    {
      name: "hindsightUrl with query parameters",
      input: { ...DATA, memoryBackend: "hindsight", hindsightUrl: "http://192.168.50.2:8888?a=1" },
    },
    {
      name: "hindsightUrl with fragment",
      input: { ...DATA, memoryBackend: "hindsight", hindsightUrl: "http://192.168.50.2:8888#section" },
    },
    {
      name: "hindsightUrl with credentials",
      input: { ...DATA, memoryBackend: "hindsight", hindsightUrl: "http://u:p@192.168.50.2:8888" },
    },
    {
      name: "invalid hindsightBudget",
      input: { ...DATA, hindsightBudget: "ultra" },
    },
    {
      name: "hindsightTimeoutMs below minimum",
      input: { ...DATA, hindsightTimeoutMs: 100 },
    },
    {
      name: "hindsightCacheTtlMs above maximum",
      input: { ...DATA, hindsightCacheTtlMs: 900_000 },
    },
    {
      name: "tokenUsage non-object",
      input: { ...DATA, tokenUsage: "invalid" as unknown as { enabled?: boolean } },
    },
    {
      name: "tokenUsage invalid enabled",
      input: { ...DATA, tokenUsage: { enabled: "yes" as unknown as boolean } },
    },
    {
      name: "tokenUsage unsupported bucketMinutes",
      input: { ...DATA, tokenUsage: { bucketMinutes: 7 as unknown as 60 } },
    },
  ];

  it("loads tokenUsage defaults, file values, and explicit overrides", async () => {
    const defaults = await loadControlPlaneConfig({ ...DATA, env: {} });
    assert.deepEqual(defaults.config.tokenUsage, {
      enabled: true,
      bucketMinutes: 60,
    });

    const fromFile = await loadControlPlaneConfig({
      ...DATA,
      env: {},
      readFile: async () =>
        JSON.stringify({
          tokenUsage: { enabled: false, bucketMinutes: 5 },
        }),
    });
    assert.deepEqual(fromFile.config.tokenUsage, {
      enabled: false,
      bucketMinutes: 5,
    });

    const overridden = await loadControlPlaneConfig({
      ...DATA,
      env: {},
      tokenUsage: { enabled: true, bucketMinutes: 15 },
      readFile: async () =>
        JSON.stringify({
          tokenUsage: { enabled: false, bucketMinutes: 5 },
        }),
    });
    assert.deepEqual(overridden.config.tokenUsage, {
      enabled: true,
      bucketMinutes: 15,
    });
  });

  it("loads pure Hindsight memory configuration from file, env, and explicit overrides with precedence", async () => {
    const defaults = await loadControlPlaneConfig({ ...DATA, env: {} });
    assert.equal(defaults.config.memoryBackend, "sqlite");
    assert.equal(defaults.config.hindsightUrl, undefined);
    assert.equal(defaults.config.hindsightBudget, "low");
    assert.equal(defaults.config.hindsightTimeoutMs, 15_000);
    assert.equal(defaults.config.hindsightCacheTtlMs, 90_000);

    const fileJson = JSON.stringify({
      memoryBackend: "hindsight",
      hindsightUrl: "http://192.168.50.2:8888/",
      hindsightBudget: "high",
      hindsightTimeoutMs: 25_000,
      hindsightCacheTtlMs: 30_000,
    });
    const fromFile = await loadControlPlaneConfig({
      ...DATA,
      env: {},
      readFile: async () => fileJson,
    });
    assert.equal(fromFile.config.memoryBackend, "hindsight");
    assert.equal(fromFile.config.hindsightUrl, "http://192.168.50.2:8888");
    assert.equal(fromFile.config.hindsightBudget, "high");
    assert.equal(fromFile.config.hindsightTimeoutMs, 25_000);
    assert.equal(fromFile.config.hindsightCacheTtlMs, 30_000);

    // Env overrides file; explicit overrides env.
    const fromEnvAndExplicit = await loadControlPlaneConfig({
      ...DATA,
      hindsightBudget: "low",
      env: {
        LUDENS_MEMORY_BACKEND: "hindsight",
        LUDENS_HINDSIGHT_URL: "http://10.0.0.2:8888/",
        LUDENS_HINDSIGHT_BUDGET: "mid",
        LUDENS_HINDSIGHT_TIMEOUT_MS: "20000",
        LUDENS_HINDSIGHT_CACHE_TTL_MS: "120000",
      },
      readFile: async () => fileJson,
    });
    assert.equal(fromEnvAndExplicit.config.memoryBackend, "hindsight");
    assert.equal(fromEnvAndExplicit.config.hindsightUrl, "http://10.0.0.2:8888");
    assert.equal(fromEnvAndExplicit.config.hindsightBudget, "low");
    assert.equal(fromEnvAndExplicit.config.hindsightTimeoutMs, 20_000);
    assert.equal(fromEnvAndExplicit.config.hindsightCacheTtlMs, 120_000);
  });

  it("rejects invalid configuration", async () => {
    for (const entry of invalidCases) {
      await failure(entry.input);
    }
  });

  it("rejects a non-object configuration input", async () => {
    await failure(null as unknown as Parameters<typeof loadControlPlaneConfig>[0]);
  });
});

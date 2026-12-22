import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";
import { createControlPlaneApp } from "@ludensagent/control-plane/app";
import {
  defaultSetupDataDir,
  defaultStaticDir,
  parseSetupArgs,
} from "@ludensagent/control-plane/cli";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import {
  CURATED_PLUGINS,
  PluginHostIncompatibleError,
  checkCuratedPluginUpdates,
  clearPluginUpdateCache,
  defaultReadHostPackageVersion,
  defaultRunNpmInstall,
  loadPluginModule,
  loadStartupPlugins,
  readPersistedPluginRegistry,
  resolveNpmInvocation,
  satisfiesSemverRange,
  setIgnoredPluginUpdate,
  upsertPersistedPlugin,
  versionedPluginDir,
} from "@ludensagent/control-plane/plugin-installer";
import { createControlPlaneServer } from "@ludensagent/control-plane/server";

async function postJson(
  baseUrl: string,
  path: string,
  body: unknown
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": `test-${Math.random().toString(36).slice(2)}`,
    },
    body: JSON.stringify(body),
  });
}

async function waitForOperation(
  baseUrl: string,
  operationId: string,
  timeoutMs = 10_000
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/v1/setup/operations/${operationId}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    if (body["status"] !== "running") {
      return body;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`setup operation ${operationId} timed out`);
}

describe("setup routes & plugin installer", () => {
  it("parses setup CLI defaults decoupled from install directory and cwd", () => {
    const fakeHome = join(tmpdir(), "ludens-fake-home");

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly argv: readonly string[];
      readonly env: NodeJS.ProcessEnv;
      readonly expectedDataDir: string;
      readonly expectedPort?: number;
      readonly expectedRequireToken: boolean;
    }> = [
      {
        name: "defaults to ~/.ludens when no --data or env is set",
        argv: [],
        env: {},
        expectedDataDir: join(fakeHome, ".ludens"),
        expectedRequireToken: false,
      },
      {
        name: "ignores blank LUDENS_DATA_DIR and falls back to ~/.ludens",
        argv: [],
        env: { LUDENS_DATA_DIR: "   " },
        expectedDataDir: join(fakeHome, ".ludens"),
        expectedRequireToken: false,
      },
      {
        name: "uses LUDENS_DATA_DIR when set and expands leading tilde",
        argv: [],
        env: { LUDENS_DATA_DIR: "~/custom-ludens-data" },
        expectedDataDir: join(fakeHome, "custom-ludens-data"),
        expectedRequireToken: false,
      },
      {
        name: "explicit --data overrides LUDENS_DATA_DIR and defaults",
        argv: [
          "--data",
          "data/custom",
          "--port=8888",
          "--host",
          "127.0.0.1",
          "--auth",
        ],
        env: { LUDENS_DATA_DIR: "~/ignored-dir" },
        expectedDataDir: "data/custom",
        expectedPort: 8888,
        expectedRequireToken: true,
      },
    ];

    for (const tc of cases) {
      const parsed = parseSetupArgs(tc.argv, { env: tc.env, homeDir: fakeHome });
      assert.equal(parsed.dataDir, tc.expectedDataDir, tc.name);
      assert.equal(parsed.catalogPath, undefined, tc.name);
      assert.equal(parsed.requireToken, tc.expectedRequireToken, tc.name);
      if (tc.expectedPort !== undefined) {
        assert.equal(parsed.port, tc.expectedPort, tc.name);
      }
    }

    assert.equal(
      defaultSetupDataDir({ LUDENS_DATA_DIR: "~" }, fakeHome),
      fakeHome
    );
    assert.throws(() => parseSetupArgs(["--port", "99999"]), /integer/);
    assert.throws(() => parseSetupArgs(["--unknown", "1"]), /unknown option/);
  });

  it("resolves launcher dataDir independently of install path and remembers first-run choice", async () => {
    const repoRoot = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../.."
    );
    const launcherUrl = pathToFileURL(resolve(repoRoot, "scripts/setup.mjs")).href;
    const launcher = (await import(launcherUrl)) as {
      parseLauncherArgs: (
        argv: readonly string[],
        env?: NodeJS.ProcessEnv
      ) => {
        openBrowser: boolean;
        noPrompt: boolean;
        explicitDataDir: string | undefined;
        url: string;
        forward: string[];
      };
      resolveLauncherDataDir: (options: {
        explicitDataDir?: string;
        noPrompt?: boolean;
        env?: NodeJS.ProcessEnv;
        homeDir: string;
        isInteractive: boolean;
        promptUser?: (defaultDir: string) => Promise<string>;
      }) => Promise<string>;
    };

    const fakeHome = await mkdtemp(join(tmpdir(), "ludens-launcher-home-"));
    try {
      const defaultDir = join(fakeHome, ".ludens");

      // 1. Non-interactive default falls back to ~/.ludens without prompting
      let promptCalls = 0;
      const nonInteractive = await launcher.resolveLauncherDataDir({
        homeDir: fakeHome,
        env: {},
        isInteractive: false,
        promptUser: async () => {
          promptCalls += 1;
          return "";
        },
      });
      assert.equal(nonInteractive, defaultDir);
      assert.equal(promptCalls, 0);

      // 2. First interactive run prompts once and persists custom path under ~/.ludens/launcher.json
      const customChoice = join(fakeHome, "custom-store");
      const firstChoice = await launcher.resolveLauncherDataDir({
        homeDir: fakeHome,
        env: {},
        isInteractive: true,
        promptUser: async (shownDefault) => {
          promptCalls += 1;
          assert.equal(shownDefault, defaultDir);
          return customChoice;
        },
      });
      assert.equal(firstChoice, customChoice);
      assert.equal(promptCalls, 1);

      // 3. Subsequent interactive run reuses saved preference without prompting again
      const secondRun = await launcher.resolveLauncherDataDir({
        homeDir: fakeHome,
        env: {},
        isInteractive: true,
        promptUser: async () => {
          promptCalls += 1;
          return "should-not-be-called";
        },
      });
      assert.equal(secondRun, customChoice);
      assert.equal(promptCalls, 1);

      // 4. LUDENS_DATA_DIR overrides saved preference without prompting
      const envDir = join(fakeHome, "env-store");
      const fromEnv = await launcher.resolveLauncherDataDir({
        homeDir: fakeHome,
        env: { LUDENS_DATA_DIR: envDir },
        isInteractive: true,
        promptUser: async () => {
          promptCalls += 1;
          return "should-not-be-called";
        },
      });
      assert.equal(fromEnv, envDir);
      assert.equal(promptCalls, 1);

      // 5. Explicit --data overrides both LUDENS_DATA_DIR and saved preference
      const cliArgs = launcher.parseLauncherArgs(
        ["--no-open", "--no-prompt", "--data", "~/cli-store"],
        {}
      );
      assert.equal(cliArgs.openBrowser, false);
      assert.equal(cliArgs.noPrompt, true);
      assert.equal(cliArgs.explicitDataDir, "~/cli-store");
      const fromCli = await launcher.resolveLauncherDataDir({
        explicitDataDir: cliArgs.explicitDataDir,
        noPrompt: cliArgs.noPrompt,
        homeDir: fakeHome,
        env: { LUDENS_DATA_DIR: envDir },
        isInteractive: true,
      });
      assert.equal(fromCli, join(fakeHome, "cli-store"));

      // 6. Corrupted launcher.json falls back cleanly and blank Enter saves default ~/.ludens
      await writeFile(join(defaultDir, "launcher.json"), "{broken-json", "utf8");
      const recovered = await launcher.resolveLauncherDataDir({
        homeDir: fakeHome,
        env: {},
        isInteractive: true,
        promptUser: async () => {
          promptCalls += 1;
          return "   ";
        },
      });
      assert.equal(recovered, defaultDir);
      assert.equal(promptCalls, 2);
      const persisted = JSON.parse(
        await readFile(join(defaultDir, "launcher.json"), "utf8")
      ) as { dataDir?: string };
      assert.equal(persisted.dataDir, defaultDir);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("boots with empty catalog, installs built-in adapter live, persists plugin, and serves setup endpoints", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-setup-"));
    const fetchCalls: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, auth: headers.get("authorization") });
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "deepseek-flash" }, { id: "deepseek-v3.2" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok", version: "0.4.2" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const { config } = await loadControlPlaneConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      requireToken: false,
    });
    const app = await createControlPlaneApp({
      config,
      modules: [],
      providerFetch: mockFetch,
      pluginSeams: {
        async importModule(specifier) {
          if (specifier === "@ludensagent/gridworld-adapter") {
            return { createGridworldAdapterModule };
          }
          throw new Error(`unexpected import: ${specifier}`);
        },
      },
    });
    const server = createControlPlaneServer({
      config,
      routes: app.routes,
      streamTickets: app.streamTickets,
      health: () => app.health(),
    });
    const address = await server.start();
    try {
      // 1. Initial status reports unconfigured SQLite deployment with 0 enabled adapters.
      const statusRes = await fetch(`${address.url}/api/v1/setup/status`);
      assert.equal(statusRes.status, 200);
      const initialStatus = (await statusRes.json()) as {
        available: boolean;
        configured: boolean;
        mockMode: boolean;
        memory: { backend: string };
        summary: { enabledAdapterCount: number };
        plugins: Array<{ id: string; status: string }>;
      };
      assert.equal(initialStatus.available, true);
      assert.equal(initialStatus.configured, false);
      assert.equal(initialStatus.mockMode, false);
      assert.equal(initialStatus.memory.backend, "sqlite");
      assert.equal(initialStatus.summary.enabledAdapterCount, 0);
      assert.equal(
        initialStatus.plugins.find((p) => p.id === "gridworld")?.status,
        "not_installed"
      );

      // 2. Install built-in Gridworld adapter through the setup endpoint.
      const installRes = await postJson(
        address.url,
        "/api/v1/setup/plugins/install",
        { pluginId: "gridworld", source: "builtin" }
      );
      assert.equal(installRes.status, 202);
      const accepted = (await installRes.json()) as { operationId: string };
      const completed = await waitForOperation(address.url, accepted.operationId);
      assert.equal(completed["status"], "completed");
      assert.equal(completed["progress"], 100);

      // 3. Adapter is immediately live & enabled in /api/v1/adapters without restart.
      const adaptersRes = await fetch(`${address.url}/api/v1/adapters`);
      assert.equal(adaptersRes.status, 200);
      const adaptersBody = (await adaptersRes.json()) as {
        items: Array<{ packageId: string; state: string }>;
      };
      assert.equal(adaptersBody.items.length, 1);
      assert.equal(adaptersBody.items[0]!.packageId, "ludens.gridworld");
      assert.equal(adaptersBody.items[0]!.state, "enabled");

      // 4. Persisted plugin manifest reloads cleanly on next startup.
      const startup = await loadStartupPlugins(dataDir, {
        async importModule(specifier) {
          if (specifier === "@ludensagent/gridworld-adapter") {
            return { createGridworldAdapterModule };
          }
          throw new Error(`unexpected import: ${specifier}`);
        },
      });
      assert.equal(startup.warnings.length, 0);
      assert.equal(startup.modules.length, 1);
      assert.equal(
        startup.modules[0]!.descriptor.moduleId,
        "@ludensagent/gridworld-adapter"
      );

      // 5. GET /api/v1/operations/:operationId returns 404 for unknown id and 200 for known lifecycle op.
      const missingOp = await fetch(`${address.url}/api/v1/operations/does-not-exist`);
      assert.equal(missingOp.status, 404);
      const disableRes = await postJson(
        address.url,
        "/api/v1/adapters/ludens.gridworld/disable",
        {}
      );
      assert.equal(disableRes.status, 202);
      const disableAccepted = (await disableRes.json()) as { operationId: string };
      const opStatusRes = await fetch(
        `${address.url}/api/v1/operations/${disableAccepted.operationId}`
      );
      assert.equal(opStatusRes.status, 200);
      const opStatus = (await opStatusRes.json()) as {
        operationId: string;
        packageId: string;
      };
      assert.equal(opStatus.operationId, disableAccepted.operationId);
      assert.equal(opStatus.packageId, "ludens.gridworld");

      // 6. Server-side /setup/models proxy avoids CORS and forwards bearer key.
      const modelsRes = await postJson(address.url, "/api/v1/setup/models", {
        baseUrl: "https://api.deepseek.com/",
        apiKey: "sk-test-123",
      });
      assert.equal(modelsRes.status, 200);
      const modelsBody = (await modelsRes.json()) as {
        ok: boolean;
        models: string[];
      };
      assert.equal(modelsBody.ok, true);
      assert.deepEqual(modelsBody.models, ["deepseek-flash", "deepseek-v3.2"]);
      assert.equal(
        fetchCalls.some(
          (call) =>
            call.url === "https://api.deepseek.com/models" &&
            call.auth === "Bearer sk-test-123"
        ),
        true
      );

      // 7. Memory test + persistence to <dataDir>/config.json.
      const memTestRes = await postJson(
        address.url,
        "/api/v1/setup/memory/test",
        { hindsightUrl: "http://127.0.0.1:8888" }
      );
      assert.equal(memTestRes.status, 200);
      const memTest = (await memTestRes.json()) as {
        ok: boolean;
        version?: string;
      };
      assert.equal(memTest.ok, true);
      assert.equal(memTest.version, "0.4.2");

      const memSaveRes = await postJson(address.url, "/api/v1/setup/memory", {
        backend: "hindsight",
        hindsightUrl: "http://127.0.0.1:8888",
        hindsightBudget: "mid",
      });
      assert.equal(memSaveRes.status, 200);
      const savedDisk = JSON.parse(
        await readFile(join(dataDir, "config.json"), "utf8")
      ) as Record<string, unknown>;
      assert.equal(savedDisk["memoryBackend"], "hindsight");
      assert.equal(savedDisk["hindsightUrl"], "http://127.0.0.1:8888");
      assert.equal(savedDisk["hindsightBudget"], "mid");

      // Switch back to sqlite removes hindsightUrl cleanly.
      const memResetRes = await postJson(address.url, "/api/v1/setup/memory", {
        backend: "sqlite",
      });
      assert.equal(memResetRes.status, 200);
      const resetDisk = JSON.parse(
        await readFile(join(dataDir, "config.json"), "utf8")
      ) as Record<string, unknown>;
      assert.equal(resetDisk["memoryBackend"], "sqlite");
      assert.equal(resetDisk["hindsightUrl"], undefined);

      // 8. Input validation errors return 400 / 404 cleanly.
      const badCases: Array<{
        readonly path: string;
        readonly body: unknown;
        readonly expectedStatus: number;
      }> = [
        {
          path: "/api/v1/setup/plugins/install",
          body: { pluginId: "unknown", source: "npm" },
          expectedStatus: 404,
        },
        {
          path: "/api/v1/setup/plugins/install",
          body: { pluginId: "minecraft", source: "ftp" },
          expectedStatus: 400,
        },
        {
          path: "/api/v1/setup/plugins/install",
          body: { pluginId: "minecraft", source: "local" },
          expectedStatus: 400,
        },
        {
          path: "/api/v1/setup/plugins/install",
          body: {
            pluginId: "minecraft",
            source: "npm",
            npmRegistry: "file:///etc/passwd",
          },
          expectedStatus: 400,
        },
        {
          path: "/api/v1/setup/memory",
          body: { backend: "redis" },
          expectedStatus: 400,
        },
        {
          path: "/api/v1/setup/models",
          body: { baseUrl: "javascript:alert(1)" },
          expectedStatus: 400,
        },
      ];
      for (const entry of badCases) {
        const res = await postJson(address.url, entry.path, entry.body);
        assert.equal(res.status, entry.expectedStatus, `${entry.path} ${JSON.stringify(entry.body)}`);
      }

      // 9. Failed plugin install transitions operation to "failed" with sanitized error.
      const failInstallRes = await postJson(
        address.url,
        "/api/v1/setup/plugins/install",
        {
          pluginId: "minecraft",
          source: "local",
          localPath: join(dataDir, "nonexistent-adapter-dir"),
        }
      );
      assert.equal(failInstallRes.status, 202);
      const failAccepted = (await failInstallRes.json()) as { operationId: string };
      const failedOp = await waitForOperation(address.url, failAccepted.operationId);
      assert.equal(failedOp["status"], "failed");
      assert.equal(typeof failedOp["error"], "string");
      assert.match(String(failedOp["error"]), /existing directory/i);
    } finally {
      await server.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("validates standalone CLI bin options, Node floor, host export resolution, static dir, and external plugin host resolution", async () => {
    const repoRoot = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../.."
    );
    const registerHostUrl = pathToFileURL(
      resolve(repoRoot, "packages/cli/bin/register-host.mjs")
    ).href;
    const ludensBinUrl = pathToFileURL(
      resolve(repoRoot, "packages/cli/bin/ludens.mjs")
    ).href;

    const registerHost = (await import(registerHostUrl)) as {
      resolveHostPackageSpecifier: (
        specifier: string,
        runtimeRoot?: string
      ) => string | undefined;
    };
    const ludensBin = (await import(ludensBinUrl)) as {
      assertNodeVersion: (version?: string) => void;
      parseSetupLauncherArgs: (
        argv: readonly string[],
        env?: NodeJS.ProcessEnv
      ) => {
        openBrowser: boolean;
        noPrompt: boolean;
        explicitDataDir: string | undefined;
        url: string;
        forward: string[];
      };
      resolveLauncherDataDir: (options: {
        explicitDataDir?: string;
        noPrompt?: boolean;
        env?: NodeJS.ProcessEnv;
        homeDir: string;
        isInteractive: boolean;
        promptUser?: (defaultDir: string) => Promise<string>;
      }) => Promise<string>;
    };

    // 1. Node version floor (>=22.15.0 for module.registerHooks)
    assert.doesNotThrow(() => ludensBin.assertNodeVersion("v22.15.0"));
    assert.doesNotThrow(() => ludensBin.assertNodeVersion("v24.14.1"));
    assert.throws(() => ludensBin.assertNodeVersion("v22.14.0"), /22\.15\.0/);
    assert.throws(() => ludensBin.assertNodeVersion("v20.18.0"), /22\.15\.0/);

    // 2. Standalone CLI arg validation (valid & invalid boundaries)
    const okArgs = ludensBin.parseSetupLauncherArgs(
      ["--host", "::1", "--port", "8899", "--no-open", "--no-prompt"],
      {}
    );
    assert.equal(okArgs.url, "http://[::1]:8899/");
    assert.equal(okArgs.openBrowser, false);
    assert.equal(okArgs.noPrompt, true);

    const invalidArgCases: ReadonlyArray<{
      readonly name: string;
      readonly argv: readonly string[];
      readonly pattern: RegExp;
    }> = [
      { name: "NaN port", argv: ["--port", "abc"], pattern: /integer/ },
      { name: "out-of-range port", argv: ["--port=99999"], pattern: /integer/ },
      { name: "negative port", argv: ["--port", "-1"], pattern: /integer/ },
      { name: "missing port value", argv: ["--port"], pattern: /requires a value/ },
      { name: "missing host value", argv: ["--host"], pattern: /requires a value/ },
      { name: "invalid host chars", argv: ["--host", "bad host/path"], pattern: /valid hostname/ },
      { name: "missing data value", argv: ["--data"], pattern: /requires a value/ },
      { name: "blank inline data", argv: ["--data="], pattern: /non-empty/ },
    ];
    for (const tc of invalidArgCases) {
      assert.throws(
        () => ludensBin.parseSetupLauncherArgs(tc.argv, {}),
        tc.pattern,
        tc.name
      );
    }

    // 3. register-host.mjs exact, conditional object, wildcard (.ts -> .js & index.js), and external skip
    const tempRoot = await mkdtemp(join(tmpdir(), "ludens-cli-seam-"));
    try {
      const fakeCoreDir = join(tempRoot, "runtime", "@ludensagent", "core");
      await mkdir(join(fakeCoreDir, "dist", "reasoning"), { recursive: true });
      await mkdir(join(fakeCoreDir, "dist", "nested"), { recursive: true });
      await writeFile(join(fakeCoreDir, "dist", "index.js"), "export {};\n", "utf8");
      await writeFile(join(fakeCoreDir, "dist", "cond.js"), "export {};\n", "utf8");
      await writeFile(join(fakeCoreDir, "dist", "reasoning", "types.js"), "export {};\n", "utf8");
      await writeFile(join(fakeCoreDir, "dist", "nested", "index.js"), "export {};\n", "utf8");
      await writeFile(
        join(fakeCoreDir, "package.json"),
        JSON.stringify({
          name: "@ludensagent/core",
          type: "module",
          exports: {
            ".": "./dist/index.js",
            "./cond": { import: "./dist/cond.js", default: "./dist/cond.js" },
            "./reasoning/*": "./dist/reasoning/*",
            "./wild/*": { default: "./dist/*" },
          },
        }),
        "utf8"
      );

      const runtimeRoot = join(tempRoot, "runtime");
      const resolveCases: ReadonlyArray<{
        readonly name: string;
        readonly specifier: string;
        readonly expectedFile: string | undefined;
      }> = [
        {
          name: "exact string export",
          specifier: "@ludensagent/core",
          expectedFile: join(fakeCoreDir, "dist", "index.js"),
        },
        {
          name: "conditional object export",
          specifier: "@ludensagent/core/cond",
          expectedFile: join(fakeCoreDir, "dist", "cond.js"),
        },
        {
          name: "wildcard .ts rewritten to .js",
          specifier: "@ludensagent/core/reasoning/types.ts",
          expectedFile: join(fakeCoreDir, "dist", "reasoning", "types.js"),
        },
        {
          name: "wildcard extensionless directory index.js",
          specifier: "@ludensagent/core/wild/nested",
          expectedFile: join(fakeCoreDir, "dist", "nested", "index.js"),
        },
        {
          name: "missing subpath returns undefined",
          specifier: "@ludensagent/core/reasoning/missing.ts",
          expectedFile: undefined,
        },
        {
          name: "external adapter package is never hijacked",
          specifier: "@ludensagent/minecraft-adapter",
          expectedFile: undefined,
        },
        {
          name: "third-party package is ignored",
          specifier: "typescript",
          expectedFile: undefined,
        },
      ];
      for (const tc of resolveCases) {
        const resolved = registerHost.resolveHostPackageSpecifier(
          tc.specifier,
          runtimeRoot
        );
        assert.equal(
          resolved,
          tc.expectedFile === undefined
            ? undefined
            : pathToFileURL(tc.expectedFile).href,
          tc.name
        );
      }

      // 4. ludens.mjs resolveLauncherDataDir skips prompt on noPrompt and CI=true
      let promptCalls = 0;
      const fakeHome = join(tempRoot, "home");
      assert.equal(
        await ludensBin.resolveLauncherDataDir({
          homeDir: fakeHome,
          noPrompt: true,
          env: {},
          isInteractive: true,
          promptUser: async () => {
            promptCalls += 1;
            return "unused";
          },
        }),
        join(fakeHome, ".ludens")
      );
      assert.equal(
        await ludensBin.resolveLauncherDataDir({
          homeDir: fakeHome,
          noPrompt: false,
          env: { CI: "true" },
          isInteractive: true,
          promptUser: async () => {
            promptCalls += 1;
            return "unused";
          },
        }),
        join(fakeHome, ".ludens")
      );
      assert.equal(promptCalls, 0);

      // 5. defaultStaticDir honors LUDENS_STATIC_DIR env override and missing dir returns undefined
      const staticDir = join(tempRoot, "bundled-web");
      await mkdir(staticDir, { recursive: true });
      const prevStatic = process.env.LUDENS_STATIC_DIR;
      try {
        process.env.LUDENS_STATIC_DIR = staticDir;
        assert.equal(await defaultStaticDir(), staticDir);
        assert.equal(await defaultStaticDir(join(tempRoot, "missing-web")), undefined);
      } finally {
        if (prevStatic === undefined) delete process.env.LUDENS_STATIC_DIR;
        else process.env.LUDENS_STATIC_DIR = prevStatic;
      }

      // 6. External plugin located outside repo resolves host @ludensagent/* imports via ensureHostPackageResolution
      const extPluginDir = join(tempRoot, "external-plugin");
      await mkdir(join(extPluginDir, "dist"), { recursive: true });
      await writeFile(
        join(extPluginDir, "package.json"),
        JSON.stringify({
          name: "ludens-test-external-adapter",
          version: "1.2.3",
          type: "module",
          exports: { "./module": "./dist/module.mjs" },
        }),
        "utf8"
      );
      await writeFile(
        join(extPluginDir, "dist", "module.mjs"),
        [
          'import { CANONICALIZATION_VERSION } from "@ludensagent/capabilities/registry/types";',
          "export const adapterModule = {",
          "  descriptor: {",
          '    moduleId: "ludens.test.external",',
          '    adapterId: "external-test",',
          '    gameId: "external-game",',
          "    runtimeVersion: `1.2.3-${CANONICALIZATION_VERSION}`,",
          "  },",
          '  packageRoot: new URL("../", import.meta.url),',
          "  createHost() { throw new Error('not called'); },",
          "};",
        ].join("\n"),
        "utf8"
      );
      const installed = await loadPluginModule({
        dataDir: join(tempRoot, "plugin-data"),
        plugin: {
          id: "external-test",
          packageId: "ludens.test.external",
          title: "External Test",
          subtitle: "External Test",
          description: "External Test",
        },
        source: "local",
        localPath: extPluginDir,
      });
      assert.equal(installed.module.descriptor.moduleId, "ludens.test.external");
      assert.match(installed.module.descriptor.runtimeVersion, /^1\.2\.3-.+/);
      assert.equal(installed.installedVersion, "1.2.3");

      // 7. Curated Minecraft npm install resolves pure-JS peerDependencies per version slot and shares native better-sqlite3 in parent plugins root.
      const mcPlugin = CURATED_PLUGINS.find((p) => p.id === "minecraft");
      assert.ok(mcPlugin, "minecraft curated plugin must exist");
      const capturedCalls: Array<{
        readonly pluginsDir: string;
        readonly packages: readonly string[];
        readonly omitPeers?: boolean;
      }> = [];
      const npmTestDataDir = join(tempRoot, "mc-npm-data");
      const installResult = await loadPluginModule(
        {
          dataDir: npmTestDataDir,
          plugin: mcPlugin,
          source: "npm",
          version: "0.1.1",
        },
        {
          readHostPackageVersion: async (pkgName) =>
            pkgName === "@ludensagent/core" ? "0.1.0" : undefined,
          runNpmInstall: async (req) => {
            capturedCalls.push({
              pluginsDir: req.pluginsDir,
              packages: [...req.packages],
              omitPeers: req.omitPeers,
            });
            if (req.packages[0]?.startsWith("@ludensagent/minecraft-adapter")) {
              const fakePkgDir = join(
                req.pluginsDir,
                "node_modules",
                "@ludensagent",
                "minecraft-adapter"
              );
              await mkdir(join(fakePkgDir, "dist"), { recursive: true });
              await writeFile(
                join(fakePkgDir, "package.json"),
                JSON.stringify({
                  name: "@ludensagent/minecraft-adapter",
                  version: "0.1.1",
                  type: "module",
                  exports: { "./module": "./dist/module.mjs" },
                  peerDependencies: {
                    "@ludensagent/core": "^0.1.0",
                    "@ludensagent/minecraft-3d-memory": "^0.12.0",
                  },
                }),
                "utf8"
              );
              await writeFile(
                join(fakePkgDir, "dist", "module.mjs"),
                [
                  "export const adapterModule = {",
                  '  descriptor: { moduleId: "ludens.minecraft.java", adapterId: "minecraft", gameId: "minecraft", runtimeVersion: "0.1.1" },',
                  '  packageRoot: new URL("../", import.meta.url),',
                  "  createHost() { throw new Error('not called'); },",
                  "};",
                ].join("\n"),
                "utf8"
              );
              return;
            }
            if (req.packages[0]?.startsWith("@ludensagent/minecraft-3d-memory")) {
              const memDir = join(
                req.pluginsDir,
                "node_modules",
                "@ludensagent",
                "minecraft-3d-memory"
              );
              await mkdir(memDir, { recursive: true });
              await writeFile(
                join(memDir, "package.json"),
                JSON.stringify({
                  name: "@ludensagent/minecraft-3d-memory",
                  version: "0.12.0",
                  peerDependencies: { "better-sqlite3": "^12.0.0" },
                }),
                "utf8"
              );
              return;
            }
            if (req.packages[0]?.startsWith("better-sqlite3")) {
              const sqliteDir = join(
                req.pluginsDir,
                "node_modules",
                "better-sqlite3"
              );
              await mkdir(sqliteDir, { recursive: true });
              await writeFile(
                join(sqliteDir, "package.json"),
                JSON.stringify({ name: "better-sqlite3", version: "12.11.1" }),
                "utf8"
              );
            }
          },
        }
      );
      assert.equal(installResult.installedVersion, "0.1.1");
      assert.equal(installResult.layout, "versioned");
      assert.deepEqual(installResult.resolvedCompanions, {
        "@ludensagent/minecraft-3d-memory": "0.12.0",
        "better-sqlite3": "12.11.1",
      });
      assert.equal(capturedCalls.length, 3);
      assert.deepEqual(capturedCalls[0]?.packages, [
        "@ludensagent/minecraft-adapter@0.1.1",
      ]);
      assert.deepEqual(capturedCalls[1]?.packages, [
        "@ludensagent/minecraft-3d-memory@^0.12.0",
      ]);
      assert.deepEqual(capturedCalls[2]?.packages, ["better-sqlite3@^12.0.0"]);
      assert.equal(
        capturedCalls[2]?.pluginsDir,
        join(npmTestDataDir, "plugins"),
        "shared native module installs in parent plugins root"
      );
      const promotedPkg = JSON.parse(
        await readFile(
          join(
            versionedPluginDir(npmTestDataDir, "ludens.minecraft.java", "0.1.1"),
            "node_modules",
            "@ludensagent",
            "minecraft-adapter",
            "package.json"
          ),
          "utf8"
        )
      ) as { version: string };
      assert.equal(promotedPkg.version, "0.1.1");

      // 8. Host peerDependencies incompatibility rejects install before promoting slot.
      await assert.rejects(
        loadPluginModule(
          {
            dataDir: npmTestDataDir,
            plugin: mcPlugin,
            source: "npm",
            version: "0.2.0",
          },
          {
            readHostPackageVersion: async () => "0.1.0",
            runNpmInstall: async (req) => {
              const fakePkgDir = join(
                req.pluginsDir,
                "node_modules",
                "@ludensagent",
                "minecraft-adapter"
              );
              await mkdir(join(fakePkgDir, "dist"), { recursive: true });
              await writeFile(
                join(fakePkgDir, "package.json"),
                JSON.stringify({
                  name: "@ludensagent/minecraft-adapter",
                  version: "0.2.0",
                  type: "module",
                  exports: { "./module": "./dist/module.mjs" },
                  peerDependencies: { "@ludensagent/core": "^0.2.0" },
                }),
                "utf8"
              );
              await writeFile(join(fakePkgDir, "dist", "module.mjs"), "export default {};\n", "utf8");
            },
          }
        ),
        (err: unknown) => err instanceof PluginHostIncompatibleError && err.code === "host_incompatible"
      );

      // 9. Legacy v1 plugins.json adopts flat 0.1.0 in place alongside versioned 0.1.1 on startup.
      const legacyFlatDir = join(
        npmTestDataDir,
        "plugins",
        "node_modules",
        "@ludensagent",
        "minecraft-adapter"
      );
      await mkdir(join(legacyFlatDir, "dist"), { recursive: true });
      await writeFile(
        join(legacyFlatDir, "package.json"),
        JSON.stringify({
          name: "@ludensagent/minecraft-adapter",
          version: "0.1.0",
          type: "module",
          exports: { "./module": "./dist/module.mjs" },
        }),
        "utf8"
      );
      await writeFile(
        join(legacyFlatDir, "dist", "module.mjs"),
        [
          "export const adapterModule = {",
          '  descriptor: { moduleId: "ludens.minecraft.java", adapterId: "minecraft", gameId: "minecraft", runtimeVersion: "0.1.0" },',
          '  packageRoot: new URL("../", import.meta.url),',
          "  createHost() { throw new Error('not called'); },",
          "};",
        ].join("\n"),
        "utf8"
      );
      await writeFile(
        join(npmTestDataDir, "plugins", "plugins.json"),
        JSON.stringify({
          version: 1,
          plugins: [
            {
              id: "minecraft",
              packageId: "ludens.minecraft.java",
              sourceKind: "npm",
              npmPackage: "@ludensagent/minecraft-adapter",
              installedVersion: "0.1.0",
              installedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        }),
        "utf8"
      );
      const adopted = await readPersistedPluginRegistry(npmTestDataDir);
      assert.equal(adopted.slots.length, 1);
      assert.equal(adopted.slots[0]?.layout, "legacy-flat");
      await upsertPersistedPlugin(
        npmTestDataDir,
        {
          id: "minecraft",
          packageId: "ludens.minecraft.java",
          sourceKind: "npm",
          layout: "versioned",
          npmPackage: "@ludensagent/minecraft-adapter",
          installedVersion: "0.1.1",
          installedAt: "2026-12-18T00:00:00.000Z",
        },
        { setAsDefault: true }
      );
      const startup = await loadStartupPlugins(npmTestDataDir);
      assert.equal(startup.warnings.length, 0);
      assert.deepEqual(
        startup.modules.map((m) => m.descriptor.runtimeVersion).sort(),
        ["0.1.0", "0.1.1"]
      );

      // 10. Real host package version lookup (even when exports omit ./package.json or "."),
      // semver ranges, and non-blocking cached update checks + ignore-update persistence.
      for (const hostPkg of [
        "@ludensagent/capabilities",
        "@ludensagent/cognitive-resources",
        "@ludensagent/composition",
        "@ludensagent/control-plane",
        "@ludensagent/core",
        "@ludensagent/execution",
      ]) {
        const hostVersion = await defaultReadHostPackageVersion(hostPkg);
        assert.match(
          hostVersion ?? "",
          /^\d+\.\d+\.\d+/,
          `expected real host package ${hostPkg} version to resolve without ./package.json export`
        );
      }
      assert.equal(
        await defaultReadHostPackageVersion("@ludensagent/nonexistent-host-pkg"),
        undefined
      );
      assert.equal(
        await defaultReadHostPackageVersion("../package.json"),
        undefined
      );

      // Standalone CLI runtime layout: dist/runtime/@ludensagent/<pkg>/package.json (no node_modules)
      const standaloneRuntimeRoot = join(tempRoot, "standalone-cli", "dist", "runtime");
      const standaloneControlPlaneDist = join(
        standaloneRuntimeRoot,
        "@ludensagent",
        "control-plane",
        "dist"
      );
      const standaloneCapsDir = join(
        standaloneRuntimeRoot,
        "@ludensagent",
        "capabilities"
      );
      await mkdir(standaloneControlPlaneDist, { recursive: true });
      await mkdir(standaloneCapsDir, { recursive: true });
      await writeFile(
        join(standaloneCapsDir, "package.json"),
        JSON.stringify({ name: "@ludensagent/capabilities", version: "0.1.1" }),
        "utf8"
      );
      assert.equal(
        await defaultReadHostPackageVersion(
          "@ludensagent/capabilities",
          standaloneControlPlaneDist
        ),
        "0.1.1"
      );

      assert.equal(satisfiesSemverRange("0.1.0", "^0.1.0"), true);
      assert.equal(satisfiesSemverRange("0.1.1", "^0.1.0"), true);
      assert.equal(satisfiesSemverRange("0.2.0", "^0.1.0"), false);
      assert.equal(satisfiesSemverRange("12.11.1", ">=12.0.0 <13.0.0"), true);
      assert.equal(satisfiesSemverRange("0.12.0", "~0.12.0"), true);

      clearPluginUpdateCache();
      let fetchCount = 0;
      const updates1 = await checkCuratedPluginUpdates(
        {
          dataDir: npmTestDataDir,
          installedByPackage: new Map([["ludens.minecraft.java", ["0.1.0"]]]),
          npmRegistry: "https://registry.npmmirror.com",
        },
        {
          clock: () => 10_000,
          fetch: async (url) => {
            fetchCount += 1;
            assert.match(String(url), /^https:\/\/registry\.npmmirror\.com\//);
            return new Response(JSON.stringify({ version: "0.1.1" }), { status: 200 });
          },
        }
      );
      assert.equal(fetchCount, 1);
      assert.equal(updates1[0]?.hasUpdate, true);
      assert.equal(updates1[0]?.isIgnored, false);
      await setIgnoredPluginUpdate(npmTestDataDir, "ludens.minecraft.java", "0.1.1");
      const updates2 = await checkCuratedPluginUpdates(
        {
          dataDir: npmTestDataDir,
          installedByPackage: new Map([["ludens.minecraft.java", ["0.1.0"]]]),
          npmRegistry: "https://registry.npmmirror.com",
        },
        {
          clock: () => 20_000,
          fetch: async () => {
            fetchCount += 1;
            return new Response(JSON.stringify({ version: "0.1.1" }), { status: 200 });
          },
        }
      );
      assert.equal(fetchCount, 1, "cached update check avoids duplicate network call");
      assert.equal(updates2[0]?.isIgnored, true);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves npm invocation without Windows cmd.exe caret corruption and preserves semver args end-to-end", async () => {
    const sampleArgs = [
      "install",
      "--no-audit",
      "--no-fund",
      "--omit=peer",
      "--loglevel=info",
      "better-sqlite3@^12.0.0",
      "pkg@>=1.0.0 <2.0.0",
      "pkg@^1.0.0 || ^2.0.0",
    ] as const;

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly args: readonly string[];
      readonly options: {
        readonly platform: NodeJS.Platform;
        readonly execPath?: string;
        readonly env?: NodeJS.ProcessEnv;
        readonly fileExists?: (filePath: string) => boolean;
      };
      readonly expected: {
        readonly command: string;
        readonly args: readonly string[];
        readonly windowsVerbatimArguments: boolean;
      };
    }> = [
      {
        name: "POSIX invokes npm directly without a shell",
        args: sampleArgs,
        options: { platform: "linux" },
        expected: {
          command: "npm",
          args: sampleArgs,
          windowsVerbatimArguments: false,
        },
      },
      {
        name: "Windows prefers valid npm_execpath pointing to npm-cli.js",
        args: sampleArgs,
        options: {
          platform: "win32",
          execPath: "C:\\Program Files\\nodejs\\node.exe",
          env: {
            npm_execpath:
              "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js",
          },
          fileExists: (p) =>
            p ===
            "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js",
        },
        expected: {
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: [
            "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js",
            ...sampleArgs,
          ],
          windowsVerbatimArguments: false,
        },
      },
      {
        name: "Windows ignores non-npm npm_execpath (e.g. pnpm) and uses bundled npm-cli.js beside node.exe",
        args: sampleArgs,
        options: {
          platform: "win32",
          execPath: "C:\\Program Files\\nodejs\\node.exe",
          env: { npm_execpath: "C:\\pnpm\\pnpm.cjs" },
          fileExists: (p) =>
            p ===
            "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
        },
        expected: {
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: [
            "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
            ...sampleArgs,
          ],
          windowsVerbatimArguments: false,
        },
      },
      {
        name: "Windows resolves npm-cli.js from quoted PATH entry when missing beside node.exe",
        args: sampleArgs,
        options: {
          platform: "win32",
          execPath: "C:\\custom\\node.exe",
          env: { Path: ' ; "C:\\npm-global" ; C:\\other ' },
          fileExists: (p) =>
            p === "C:\\npm-global\\node_modules\\npm\\bin\\npm-cli.js",
        },
        expected: {
          command: "C:\\custom\\node.exe",
          args: [
            "C:\\npm-global\\node_modules\\npm\\bin\\npm-cli.js",
            ...sampleArgs,
          ],
          windowsVerbatimArguments: false,
        },
      },
      {
        name: "Windows invokes npm.exe shim directly when present on PATH (e.g. Volta)",
        args: sampleArgs,
        options: {
          platform: "win32",
          execPath: "C:\\Users\\dev\\AppData\\Local\\Volta\\bin\\node.exe",
          env: { PATH: "C:\\Users\\dev\\AppData\\Local\\Volta\\bin" },
          fileExists: (p) =>
            p === "C:\\Users\\dev\\AppData\\Local\\Volta\\bin\\npm.exe",
        },
        expected: {
          command: "C:\\Users\\dev\\AppData\\Local\\Volta\\bin\\npm.exe",
          args: sampleArgs,
          windowsVerbatimArguments: false,
        },
      },
      {
        name: "Windows cmd.exe fallback keeps npm unquoted and double-quotes every argument verbatim",
        args: sampleArgs,
        options: {
          platform: "win32",
          execPath: "C:\\custom\\node.exe",
          env: { ComSpec: "C:\\Windows\\System32\\cmd.exe", PATH: "C:\\empty" },
          fileExists: () => false,
        },
        expected: {
          command: "C:\\Windows\\System32\\cmd.exe",
          args: [
            "/d",
            "/s",
            "/c",
            '"npm "install" "--no-audit" "--no-fund" "--omit=peer" "--loglevel=info" "better-sqlite3@^12.0.0" "pkg@>=1.0.0 <2.0.0" "pkg@^1.0.0 || ^2.0.0""',
          ],
          windowsVerbatimArguments: true,
        },
      },
      {
        name: "Windows cmd.exe fallback supports COMSPEC uppercase and empty arg list",
        args: [],
        options: {
          platform: "win32",
          execPath: "C:\\custom\\node.exe",
          env: { COMSPEC: "D:\\cmd.exe" },
          fileExists: () => false,
        },
        expected: {
          command: "D:\\cmd.exe",
          args: ["/d", "/s", "/c", '"npm"'],
          windowsVerbatimArguments: true,
        },
      },
      {
        name: "Windows cmd.exe fallback defaults to cmd.exe when ComSpec is absent",
        args: ["install", "better-sqlite3@^12.0.0"],
        options: {
          platform: "win32",
          execPath: "C:\\custom\\node.exe",
          env: {},
          fileExists: () => false,
        },
        expected: {
          command: "cmd.exe",
          args: ["/d", "/s", "/c", '"npm "install" "better-sqlite3@^12.0.0""'],
          windowsVerbatimArguments: true,
        },
      },
    ];

    for (const tc of cases) {
      const resolved = resolveNpmInvocation(tc.args, tc.options);
      assert.deepEqual(resolved, tc.expected, tc.name);
    }

    const unsafeFallbackArgs = [
      'pkg@"1.0.0"',
      "pkg@%OS%",
      "pkg@1.0.0\ncalc",
      "pkg@1.0.0\rcalc",
      "pkg@1.0.0\0",
      "pkg@1.0.0\\",
    ];
    for (const badArg of unsafeFallbackArgs) {
      assert.throws(
        () =>
          resolveNpmInvocation(["install", badArg], {
            platform: "win32",
            execPath: "C:\\custom\\node.exe",
            env: {},
            fileExists: () => false,
          }),
        /unsafe character/i,
        `expected unsafe fallback arg ${JSON.stringify(badArg)} to be rejected`
      );
    }

    // End-to-end spawn verification via defaultRunNpmInstall: ensures real child process
    // receives semver carets/comparators/unions verbatim and honors registry + exit code.
    const tempRoot = await mkdtemp(join(tmpdir(), "ludens-npm-exec-"));
    try {
      const fakeBinDir = join(tempRoot, "fake-npm", "bin");
      const fakeNpmCli = join(fakeBinDir, "npm-cli.js");
      const captureFile = join(tempRoot, "captured.json");
      const pluginsDir = join(tempRoot, "plugins");
      await mkdir(fakeBinDir, { recursive: true });
      await writeFile(
        fakeNpmCli,
        [
          'const { writeFileSync } = require("node:fs");',
          "const argv = process.argv.slice(2);",
          "if (argv.includes('fail-package@1.0.0')) {",
          "  console.error('simulated npm failure');",
          "  process.exit(1);",
          "}",
          "writeFileSync(",
          `  ${JSON.stringify(captureFile)},`,
          "  JSON.stringify({ argv, registry: process.env.npm_config_registry, notifier: process.env.npm_config_update_notifier }),",
          '  "utf8"',
          ");",
          "console.log('added 1 package');",
        ].join("\n"),
        "utf8"
      );

      const logs: string[] = [];
      await defaultRunNpmInstall(
        {
          pluginsDir,
          packages: [
            "better-sqlite3@^12.0.0",
            "pkg@>=1.0.0 <2.0.0",
            "pkg@^1.0.0 || ^2.0.0",
          ],
          registry: "https://registry.npmmirror.com",
          omitPeers: true,
          timeoutMs: 10_000,
          onLog: (line) => logs.push(line),
        },
        {
          platform: "win32",
          execPath: process.execPath,
          env: { ...process.env, npm_execpath: fakeNpmCli },
        }
      );

      const captured = JSON.parse(await readFile(captureFile, "utf8")) as {
        argv: string[];
        registry?: string;
        notifier?: string;
      };
      assert.deepEqual(captured.argv, [
        "install",
        "--no-audit",
        "--no-fund",
        "--omit=peer",
        "--loglevel=info",
        "better-sqlite3@^12.0.0",
        "pkg@>=1.0.0 <2.0.0",
        "pkg@^1.0.0 || ^2.0.0",
      ]);
      assert.equal(captured.registry, "https://registry.npmmirror.com");
      assert.equal(captured.notifier, "false");
      assert.ok(logs.some((line) => line.includes("added 1 package")));

      // Verify manifest package.json was initialized and non-zero exit rejects with exit code.
      const manifest = JSON.parse(
        await readFile(join(pluginsDir, "package.json"), "utf8")
      ) as { name?: string; private?: boolean };
      assert.equal(manifest.name, "ludens-installed-plugins");
      assert.equal(manifest.private, true);

      await assert.rejects(
        defaultRunNpmInstall(
          {
            pluginsDir,
            packages: ["fail-package@1.0.0"],
            timeoutMs: 10_000,
            onLog: () => undefined,
          },
          {
            platform: "win32",
            execPath: process.execPath,
            env: { ...process.env, npm_execpath: fakeNpmCli },
          }
        ),
        /npm install exited with code 1/
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

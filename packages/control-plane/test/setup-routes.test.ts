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
  loadPluginModule,
  loadStartupPlugins,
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

      // 7. Curated Minecraft npm install includes companion spatial memory & better-sqlite3 runtime dependency
      const mcPlugin = CURATED_PLUGINS.find((p) => p.id === "minecraft");
      assert.ok(mcPlugin, "minecraft curated plugin must exist");
      const capturedPackages: string[][] = [];
      const npmTestDataDir = join(tempRoot, "mc-npm-data");
      await loadPluginModule(
        {
          dataDir: npmTestDataDir,
          plugin: mcPlugin,
          source: "npm",
        },
        {
          runNpmInstall: async (req) => {
            capturedPackages.push([...req.packages]);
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
                version: "0.1.0",
                type: "module",
                exports: { "./module": "./dist/module.mjs" },
              }),
              "utf8"
            );
            await writeFile(
              join(fakePkgDir, "dist", "module.mjs"),
              [
                "export const adapterModule = {",
                '  descriptor: { moduleId: "ludens.minecraft.java", adapterId: "minecraft", gameId: "minecraft", runtimeVersion: "0.1.0" },',
                '  packageRoot: new URL("../", import.meta.url),',
                "  createHost() { throw new Error('not called'); },",
                "};",
              ].join("\n"),
              "utf8"
            );
          },
        }
      );
      assert.deepEqual(capturedPackages, [
        [
          "@ludensagent/minecraft-adapter",
          "@ludensagent/minecraft-3d-memory@0.11.8",
          "better-sqlite3@12.11.1",
        ],
      ]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

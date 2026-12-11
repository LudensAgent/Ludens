/**
 * Local plugin discovery, installation, and persistence for the Setup Wizard.
 *
 * Plugins installed via the Setup Wizard are recorded in
 * `<dataDir>/plugins/plugins.json`. npm-sourced packages are installed into
 * `<dataDir>/plugins/node_modules` with bounded timeouts and streamed logs;
 * local-path packages are loaded directly from their built `./module` entry;
 * built-in packages resolve workspace-bundled adapters.
 */

import { spawn } from "node:child_process";
import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import { renameWithRetry } from "@ludensagent/core/fs";
import { rename } from "node:fs/promises";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { isRecord } from "@ludensagent/control-plane/guards";

const HOST_PACKAGE_PREFIXES = [
  "@ludensagent/capabilities",
  "@ludensagent/cognitive-resources",
  "@ludensagent/composition",
  "@ludensagent/control-plane",
  "@ludensagent/core",
  "@ludensagent/execution",
  "@ludensagent/gridworld-adapter",
] as const;

let hostHooksRegistered = false;

function isHostPackageSpecifier(specifier: string): boolean {
  return HOST_PACKAGE_PREFIXES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`)
  );
}

function ensureHostPackageResolution(): void {
  const globalFlags = globalThis as {
    __LUDENS_HOST_HOOKS_REGISTERED__?: boolean;
  };
  if (hostHooksRegistered || globalFlags.__LUDENS_HOST_HOOKS_REGISTERED__ === true) {
    return;
  }
  hostHooksRegistered = true;
  if (typeof registerHooks !== "function") {
    return;
  }
  const hostParentUrl = import.meta.url;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isHostPackageSpecifier(specifier)) {
        return nextResolve(specifier, { ...context, parentURL: hostParentUrl });
      }
      return nextResolve(specifier, context);
    },
  });
}

export type SetupPluginSource = "npm" | "local" | "builtin";

export interface CuratedPluginDefinition {
  readonly id: string;
  readonly packageId: string;
  readonly npmPackage?: string;
  readonly companionPackage?: string;
  readonly companionPackages?: readonly string[];
  readonly builtinSpecifier?: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly recommended?: boolean;
  readonly builtIn?: boolean;
}

export interface PersistedPluginEntry {
  readonly id: string;
  readonly packageId: string;
  readonly sourceKind: SetupPluginSource;
  readonly npmPackage?: string;
  readonly companionPackage?: string;
  readonly localPath?: string;
  readonly installedVersion?: string;
  readonly installedAt: string;
}

export interface PersistedPluginRegistry {
  readonly version: 1;
  readonly plugins: readonly PersistedPluginEntry[];
}

export interface NpmInstallRequest {
  readonly pluginsDir: string;
  readonly packages: readonly string[];
  readonly registry?: string;
  readonly timeoutMs: number;
  readonly onLog: (line: string) => void;
}

export interface PluginInstallerSeams {
  readonly runNpmInstall?: (request: NpmInstallRequest) => Promise<void>;
  readonly importModule?: (specifier: string) => Promise<Record<string, unknown>>;
}

export const CURATED_PLUGINS: readonly CuratedPluginDefinition[] = Object.freeze([
  {
    id: "minecraft",
    packageId: "ludens.minecraft.java",
    npmPackage: "@ludensagent/minecraft-adapter",
    companionPackage: "@ludensagent/minecraft-3d-memory@0.11.8",
    companionPackages: ["better-sqlite3@12.11.1"],
    title: "Minecraft Java 1.20.1",
    subtitle: "@ludensagent/minecraft-adapter + 3D 体素记忆 0.11.8",
    description:
      "通过 Mineflayer 接入局域网或本地 Java 1.20.1 服务器，自带 3D 体素地图记忆与基础生存技能包。",
    recommended: true,
  },
  {
    id: "gridworld",
    packageId: "ludens.gridworld",
    builtinSpecifier: "@ludensagent/gridworld-adapter",
    title: "Gridworld 演示沙盒",
    subtitle: "内置轻量测试世界 · 无需游戏客户端",
    description:
      "内置的纯文本二维网格演示环境，适合在安装 Minecraft 前快速验证模型连通性与 Agent 自主思考链路。",
    builtIn: true,
  },
]);

const DEFAULT_NPM_TIMEOUT_MS = 5 * 60 * 1_000;
const PLUGINS_MANIFEST_FILE = "plugins.json";

export function pluginsDirFor(dataDir: string): string {
  return join(dataDir, "plugins");
}

export function pluginsManifestPath(dataDir: string): string {
  return join(pluginsDirFor(dataDir), PLUGINS_MANIFEST_FILE);
}

export function isGameAdapterModule(value: unknown): value is GameAdapterModule {
  if (!isRecord(value)) return false;
  const descriptor = value["descriptor"];
  return (
    isRecord(descriptor) &&
    typeof descriptor["moduleId"] === "string" &&
    descriptor["moduleId"].length > 0 &&
    typeof value["createHost"] === "function" &&
    value["packageRoot"] instanceof URL
  );
}

export function extractAdapterModule(
  namespace: Record<string, unknown>,
  label: string
): GameAdapterModule {
  if (isGameAdapterModule(namespace["default"])) {
    return namespace["default"];
  }
  for (const value of Object.values(namespace)) {
    if (isGameAdapterModule(value)) {
      return value;
    }
  }
  if (typeof namespace["default"] === "function") {
    const built = (namespace["default"] as () => unknown)();
    if (isGameAdapterModule(built)) {
      return built;
    }
  }
  for (const [key, value] of Object.entries(namespace)) {
    if (
      typeof value === "function" &&
      /^create[A-Za-z0-9]*AdapterModule$/.test(key)
    ) {
      const built = (value as () => unknown)();
      if (isGameAdapterModule(built)) {
        return built;
      }
    }
  }
  throw new Error(
    `module "${label}" does not export a valid GameAdapterModule`
  );
}

export async function readPersistedPlugins(
  dataDir: string
): Promise<readonly PersistedPluginEntry[]> {
  const path = pluginsManifestPath(dataDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["plugins"])) {
    return [];
  }
  const out: PersistedPluginEntry[] = [];
  for (const item of parsed["plugins"]) {
    if (!isRecord(item)) continue;
    const id = item["id"];
    const packageId = item["packageId"];
    const sourceKind = item["sourceKind"];
    const installedAt = item["installedAt"];
    if (
      typeof id !== "string" ||
      typeof packageId !== "string" ||
      (sourceKind !== "npm" && sourceKind !== "local" && sourceKind !== "builtin") ||
      typeof installedAt !== "string"
    ) {
      continue;
    }
    out.push({
      id,
      packageId,
      sourceKind,
      ...(typeof item["npmPackage"] === "string"
        ? { npmPackage: item["npmPackage"] }
        : {}),
      ...(typeof item["companionPackage"] === "string"
        ? { companionPackage: item["companionPackage"] }
        : {}),
      ...(typeof item["localPath"] === "string"
        ? { localPath: item["localPath"] }
        : {}),
      ...(typeof item["installedVersion"] === "string"
        ? { installedVersion: item["installedVersion"] }
        : {}),
      installedAt,
    });
  }
  return out;
}

export async function writePersistedPlugins(
  dataDir: string,
  entries: readonly PersistedPluginEntry[]
): Promise<void> {
  const path = pluginsManifestPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  const payload: PersistedPluginRegistry = {
    version: 1,
    plugins: entries,
  };
  const tempPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w");
  try {
    await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await renameWithRetry({ rename }, tempPath, path);
}

export async function upsertPersistedPlugin(
  dataDir: string,
  entry: PersistedPluginEntry
): Promise<readonly PersistedPluginEntry[]> {
  const existing = await readPersistedPlugins(dataDir);
  const filtered = existing.filter(
    (item) => item.id !== entry.id && item.packageId !== entry.packageId
  );
  const next = [...filtered, entry];
  await writePersistedPlugins(dataDir, next);
  return next;
}

async function resolvePackageModuleEntry(
  packageDir: string
): Promise<{ readonly entryFile: string; readonly version?: string }> {
  const pkgJsonPath = join(packageDir, "package.json");
  let raw: string;
  try {
    raw = await readFile(pkgJsonPath, "utf8");
  } catch {
    throw new Error(
      `package.json not found in adapter directory`
    );
  }
  let pkg: unknown;
  try {
    pkg = JSON.parse(raw);
  } catch {
    throw new Error("adapter package.json is not valid JSON");
  }
  if (!isRecord(pkg)) {
    throw new Error("adapter package.json must contain an object");
  }
  const version = typeof pkg["version"] === "string" ? pkg["version"] : undefined;
  const candidates: string[] = [];
  const exportsField = pkg["exports"];
  if (isRecord(exportsField)) {
    const modExport = exportsField["./module"] ?? exportsField["."];
    if (typeof modExport === "string") {
      candidates.push(modExport);
    } else if (isRecord(modExport)) {
      const target = modExport["import"] ?? modExport["default"];
      if (typeof target === "string") {
        candidates.push(target);
      }
    }
  }
  if (typeof pkg["main"] === "string") {
    candidates.push(pkg["main"]);
  }
  candidates.push("./dist/module.js", "./src/module.ts", "./dist/index.js");

  for (const rel of candidates) {
    const resolved = resolve(packageDir, rel);
    const info = await stat(resolved).catch(() => null);
    if (info !== null && info.isFile()) {
      return {
        entryFile: resolved,
        ...(version === undefined ? {} : { version }),
      };
    }
  }
  throw new Error(
    "adapter module entry was not found (ensure the adapter package is built, e.g. `npm run build`)"
  );
}

export async function defaultRunNpmInstall(
  request: NpmInstallRequest
): Promise<void> {
  await mkdir(request.pluginsDir, { recursive: true });
  const manifestPath = join(request.pluginsDir, "package.json");
  const existing = await stat(manifestPath).catch(() => null);
  if (existing === null) {
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          name: "ludens-installed-plugins",
          private: true,
          type: "module",
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }

  const npmArgs = [
    "install",
    "--no-audit",
    "--no-fund",
    "--loglevel=info",
    ...request.packages,
  ];
  const registry =
    request.registry !== undefined && request.registry.trim().length > 0
      ? request.registry.trim()
      : undefined;
  request.onLog(
    registry === undefined
      ? `> npm ${npmArgs.join(" ")}`
      : `> npm ${npmArgs.join(" ")} (registry: ${registry})`
  );

  // Never pass user-supplied strings as cmd.exe arguments on Windows:
  // `npm_config_registry` in `env` configures the registry without shell parsing.
  const isWin = process.platform === "win32";
  const command = isWin ? (process.env["ComSpec"] ?? "cmd.exe") : "npm";
  const args = isWin ? ["/d", "/s", "/c", "npm", ...npmArgs] : npmArgs;

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: request.pluginsDir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        npm_config_update_notifier: "false",
        ...(registry === undefined ? {} : { npm_config_registry: registry }),
      },
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      request.onLog("npm install timed out; terminating process…");
      child.kill("SIGTERM");
    }, Math.max(1_000, request.timeoutMs));

    const forwardChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (line.length > 0) {
          request.onLog(line);
        }
      }
    };
    child.stdout?.on("data", forwardChunk);
    child.stderr?.on("data", forwardChunk);

    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(
          new Error(`npm install timed out after ${Math.round(request.timeoutMs / 1000)}s`)
        );
        return;
      }
      if (code !== 0) {
        rejectPromise(new Error(`npm install exited with code ${code ?? "unknown"}`));
        return;
      }
      resolvePromise();
    });
  });
}

async function defaultImportModule(
  specifier: string
): Promise<Record<string, unknown>> {
  const loaded: unknown = await import(specifier);
  if (!isRecord(loaded)) {
    throw new Error(`imported module "${specifier}" did not return a namespace object`);
  }
  return loaded;
}

export async function loadPluginModule(
  input: {
    readonly dataDir: string;
    readonly plugin: CuratedPluginDefinition;
    readonly source: SetupPluginSource;
    readonly localPath?: string;
    readonly npmRegistry?: string;
    readonly installDependencies?: boolean;
    readonly onLog?: (line: string) => void;
    readonly timeoutMs?: number;
  },
  seams: PluginInstallerSeams = {}
): Promise<{
  readonly module: GameAdapterModule;
  readonly installedVersion?: string;
  readonly resolvedLocalPath?: string;
}> {
  const importFn = seams.importModule ?? defaultImportModule;
  const log = input.onLog ?? (() => undefined);

  if (input.source === "builtin") {
    const specifier = input.plugin.builtinSpecifier;
    if (specifier === undefined) {
      throw new Error(`plugin "${input.plugin.id}" is not a built-in adapter`);
    }
    log(`Loading built-in adapter ${specifier}…`);
    const ns = await importFn(specifier);
    const mod = extractAdapterModule(ns, specifier);
    return {
      module: mod,
      installedVersion: mod.descriptor.runtimeVersion,
    };
  }

  if (input.source === "local") {
    const rawPath = input.localPath?.trim();
    if (rawPath === undefined || rawPath.length === 0) {
      throw new Error("localPath is required when source is \"local\"");
    }
    const targetDir = isAbsolute(rawPath) ? rawPath : resolve(rawPath);
    const dirInfo = await stat(targetDir).catch(() => null);
    if (dirInfo === null || !dirInfo.isDirectory()) {
      throw new Error("localPath must point to an existing directory");
    }
    log("Inspecting local adapter package…");
    ensureHostPackageResolution();
    const { entryFile, version } = await resolvePackageModuleEntry(targetDir);
    const url = pathToFileURL(entryFile).href;
    const ns = await importFn(url);
    const mod = extractAdapterModule(ns, input.plugin.id);
    return {
      module: mod,
      ...(version === undefined ? {} : { installedVersion: version }),
      resolvedLocalPath: targetDir,
    };
  }

  const npmPackage = input.plugin.npmPackage;
  if (npmPackage === undefined) {
    throw new Error(`plugin "${input.plugin.id}" does not define an npm package`);
  }
  const pluginsDir = pluginsDirFor(input.dataDir);
  if (input.installDependencies !== false) {
    const packages = [
      ...new Set([
        npmPackage,
        ...(input.plugin.companionPackage === undefined
          ? []
          : [input.plugin.companionPackage]),
        ...(input.plugin.companionPackages ?? []),
      ]),
    ];
    const runNpm = seams.runNpmInstall ?? defaultRunNpmInstall;
    await runNpm({
      pluginsDir,
      packages,
      ...(input.npmRegistry === undefined ? {} : { registry: input.npmRegistry }),
      timeoutMs: input.timeoutMs ?? DEFAULT_NPM_TIMEOUT_MS,
      onLog: log,
    });
  }

  const packageDir = join(pluginsDir, "node_modules", ...npmPackage.split("/"));
  ensureHostPackageResolution();
  const { entryFile, version } = await resolvePackageModuleEntry(packageDir);
  const url = pathToFileURL(entryFile).href;
  const ns = await importFn(url);
  const mod = extractAdapterModule(ns, npmPackage);
  return {
    module: mod,
    ...(version === undefined ? {} : { installedVersion: version }),
  };
}

/**
 * Loads all previously installed plugins recorded in `<dataDir>/plugins/plugins.json`
 * at process startup. Missing or broken plugin entries emit a warning instead
 * of crashing startup so the operator can repair or reinstall via `#/setup`.
 */
export async function loadStartupPlugins(
  dataDir: string,
  seams: PluginInstallerSeams = {}
): Promise<{
  readonly modules: readonly GameAdapterModule[];
  readonly warnings: readonly string[];
}> {
  const persisted = await readPersistedPlugins(dataDir);
  const modules: GameAdapterModule[] = [];
  const warnings: string[] = [];
  const seenIds = new Set<string>();

  for (const entry of persisted) {
    const curated = CURATED_PLUGINS.find(
      (plugin) => plugin.id === entry.id || plugin.packageId === entry.packageId
    );
    const def: CuratedPluginDefinition = curated ?? {
      id: entry.id,
      packageId: entry.packageId,
      ...(entry.npmPackage === undefined ? {} : { npmPackage: entry.npmPackage }),
      ...(entry.companionPackage === undefined
        ? {}
        : { companionPackage: entry.companionPackage }),
      title: entry.id,
      subtitle: entry.packageId,
      description: "",
    };
    try {
      const loaded = await loadPluginModule(
        {
          dataDir,
          plugin: def,
          source: entry.sourceKind,
          ...(entry.localPath === undefined ? {} : { localPath: entry.localPath }),
          installDependencies: false,
        },
        seams
      );
      if (!seenIds.has(loaded.module.descriptor.moduleId)) {
        seenIds.add(loaded.module.descriptor.moduleId);
        modules.push(loaded.module);
      }
    } catch (error) {
      warnings.push(
        `skipped installed plugin "${entry.id}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return { modules, warnings };
}

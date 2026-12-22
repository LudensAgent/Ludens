/**
 * Local plugin discovery, multi-version isolated installation, update checks,
 * and persistence for the Setup Wizard and Adapter Manager.
 *
 * Plugins are recorded in `<dataDir>/plugins/plugins.json` (v2, with seamless
 * read-time adoption of legacy v1 entries). Versioned npm plugins live under
 * `<dataDir>/plugins/versions/<safePackageId>/<version>/` with their pure-JS
 * companion peerDependencies isolated per version, while shared native modules
 * (such as `better-sqlite3`) live once in parent `<dataDir>/plugins/node_modules/`
 * so Node.js resolves them via upward lookup without duplicating `.node`
 * binaries or causing Windows unlink locks when uninstalling older versions.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { dirname, isAbsolute, join, resolve, win32 as win32Path } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  comparePackageVersions,
  packageSlotKey,
} from "@ludensagent/composition/packages";
import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import { renameWithRetry } from "@ludensagent/core/fs";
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

/**
 * Native addon packages that are installed once in `<dataDir>/plugins/node_modules`
 * and resolved upward by all versioned pure-JS plugin slots.
 */
const SHARED_NATIVE_PEER_PACKAGES = new Set<string>(["better-sqlite3"]);

const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_NPM_TIMEOUT_MS = 5 * 60 * 1_000;
const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 4_000;
const DEFAULT_UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
const PLUGINS_MANIFEST_FILE = "plugins.json";
const SAFE_SEGMENT = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/;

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

export class PluginHostIncompatibleError extends Error {
  readonly code = "host_incompatible";
  readonly hostPackage: string;
  readonly requiredRange: string;
  readonly actualVersion: string | undefined;

  constructor(
    hostPackage: string,
    requiredRange: string,
    actualVersion: string | undefined
  ) {
    super(
      `adapter requires ${hostPackage}@${requiredRange}, but host has ${actualVersion ?? "unknown"}`
    );
    this.name = "PluginHostIncompatibleError";
    this.hostPackage = hostPackage;
    this.requiredRange = requiredRange;
    this.actualVersion = actualVersion;
  }
}

export type SetupPluginSource = "npm" | "local" | "builtin";
export type PluginDiskLayout = "legacy-flat" | "versioned";

export interface CuratedPluginDefinition {
  readonly id: string;
  readonly packageId: string;
  readonly npmPackage?: string;
  /** Optional shared native packages guaranteed in `<dataDir>/plugins/node_modules`. */
  readonly sharedNativePackages?: readonly string[];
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
  readonly slotKey?: string;
  readonly sourceKind: SetupPluginSource;
  readonly layout?: PluginDiskLayout;
  readonly npmPackage?: string;
  readonly resolvedCompanions?: Readonly<Record<string, string>>;
  readonly localPath?: string;
  readonly installedVersion?: string;
  readonly installedAt: string;
}

export interface PersistedPluginRegistryV2 {
  readonly version: 2;
  readonly defaultSlots: Readonly<Record<string, string>>;
  readonly ignoredUpdates: Readonly<Record<string, string>>;
  readonly slots: readonly PersistedPluginEntry[];
}

export interface NpmInstallRequest {
  readonly pluginsDir: string;
  readonly packages: readonly string[];
  readonly registry?: string;
  readonly omitPeers?: boolean;
  readonly timeoutMs: number;
  readonly onLog: (line: string) => void;
}

export interface PluginInstallerSeams {
  readonly runNpmInstall?: (request: NpmInstallRequest) => Promise<void>;
  readonly importModule?: (specifier: string) => Promise<Record<string, unknown>>;
  readonly readHostPackageVersion?: (
    packageName: string
  ) => Promise<string | undefined>;
  readonly fetch?: typeof fetch;
  readonly clock?: () => number;
}

export interface PluginUpdateInfo {
  readonly pluginId: string;
  readonly packageId: string;
  readonly npmPackage: string;
  readonly checked: boolean;
  readonly latestVersion?: string;
  readonly installedVersions: readonly string[];
  readonly highestInstalledVersion?: string;
  readonly hasUpdate: boolean;
  readonly ignoredVersion?: string;
  readonly isIgnored: boolean;
  readonly checkedAt?: string;
}

export const CURATED_PLUGINS: readonly CuratedPluginDefinition[] = Object.freeze([
  {
    id: "minecraft",
    packageId: "ludens.minecraft.java",
    npmPackage: "@ludensagent/minecraft-adapter",
    sharedNativePackages: ["better-sqlite3"],
    title: "Minecraft Java 1.20.1",
    subtitle: "@ludensagent/minecraft-adapter · 按版本自动配对 3D 体素记忆",
    description:
      "通过 Mineflayer 接入局域网或本地 Java 1.20.1 服务器，自动按适配器版本配对 3D 体素地图记忆与基础生存技能包。",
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

export function pluginsDirFor(dataDir: string): string {
  return join(dataDir, "plugins");
}

export function pluginsManifestPath(dataDir: string): string {
  return join(pluginsDirFor(dataDir), PLUGINS_MANIFEST_FILE);
}

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    !SAFE_SEGMENT.test(trimmed)
  ) {
    throw new Error(`${label} "${value}" is not a valid path segment`);
  }
  return trimmed;
}

export function versionedPluginDir(
  dataDir: string,
  packageId: string,
  version: string
): string {
  return join(
    pluginsDirFor(dataDir),
    "versions",
    assertSafeSegment(packageId, "packageId"),
    assertSafeSegment(version, "version")
  );
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    trimmed
  );
  if (match === null) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] === undefined ? {} : { prerelease: match[4] }),
  };
}

function compareParsedSemver(left: ParsedSemver, right: ParsedSemver): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === undefined) return 1;
  if (right.prerelease === undefined) return -1;
  return left.prerelease.localeCompare(right.prerelease);
}

function matchesSingleComparator(actual: ParsedSemver, token: string): boolean {
  const cleaned = token.trim();
  if (cleaned === "" || cleaned === "*" || cleaned === "x" || cleaned === "latest") {
    return true;
  }
  if (cleaned.startsWith("^")) {
    const base = parseSemver(cleaned.slice(1));
    if (base === null) return false;
    if (compareParsedSemver(actual, base) < 0) return false;
    if (base.major > 0) {
      return actual.major === base.major;
    }
    if (base.minor > 0) {
      return actual.major === 0 && actual.minor === base.minor;
    }
    return actual.major === 0 && actual.minor === 0 && actual.patch === base.patch;
  }
  if (cleaned.startsWith("~")) {
    const base = parseSemver(cleaned.slice(1));
    if (base === null) return false;
    return (
      compareParsedSemver(actual, base) >= 0 &&
      actual.major === base.major &&
      actual.minor === base.minor
    );
  }
  const opMatch = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(cleaned);
  if (opMatch === null) return false;
  const op = opMatch[1] ?? "=";
  const target = parseSemver(opMatch[2]!);
  if (target === null) return false;
  const cmp = compareParsedSemver(actual, target);
  switch (op) {
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    default:
      return cmp === 0;
  }
}

/**
 * Evaluates a standard npm semver range (`^`, `~`, comparators, `||` unions, `*`).
 */
export function satisfiesSemverRange(actualVersion: string, range: string): boolean {
  const trimmedRange = range.trim();
  if (trimmedRange === "" || trimmedRange === "*" || trimmedRange === "latest") {
    return true;
  }
  const actual = parseSemver(actualVersion);
  if (actual === null) {
    return actualVersion.trim() === trimmedRange;
  }
  const branches = trimmedRange.split("||");
  return branches.some((branch) => {
    const tokens = branch.trim().split(/\s+/).filter((part) => part.length > 0);
    if (tokens.length === 0) return true;
    return tokens.every((token) => matchesSingleComparator(actual, token));
  });
}

const hostRequire = createRequire(import.meta.url);

async function readMatchingPackageVersion(
  pkgJsonPath: string,
  expectedName: string
): Promise<string | undefined> {
  try {
    const raw = await readFile(pkgJsonPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed["name"] === expectedName &&
      typeof parsed["version"] === "string" &&
      parsed["version"].trim().length > 0
    ) {
      return parsed["version"].trim();
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves a host package's installed version without relying on `"./package.json"`
 * or `"."` being exposed in its `exports` map (many internal Ludens workspace
 * packages intentionally omit `"./package.json"` or `"."` exports). Supports both
 * standard `node_modules/<pkg>/package.json` trees and the standalone CLI
 * `dist/runtime/<pkg>/package.json` layout.
 */
export async function defaultReadHostPackageVersion(
  packageName: string,
  startDir = dirname(fileURLToPath(import.meta.url))
): Promise<string | undefined> {
  const segments = packageName.split("/");
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return undefined;
  }
  let currentDir = startDir;
  for (let depth = 0; depth < 16; depth += 1) {
    const selfVersion = await readMatchingPackageVersion(
      join(currentDir, "package.json"),
      packageName
    );
    if (selfVersion !== undefined) {
      return selfVersion;
    }
    const directVersion = await readMatchingPackageVersion(
      join(currentDir, ...segments, "package.json"),
      packageName
    );
    if (directVersion !== undefined) {
      return directVersion;
    }
    const depVersion = await readMatchingPackageVersion(
      join(currentDir, "node_modules", ...segments, "package.json"),
      packageName
    );
    if (depVersion !== undefined) {
      return depVersion;
    }
    const parent = dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }
  try {
    const pkgPath = hostRequire.resolve(`${packageName}/package.json`);
    return await readMatchingPackageVersion(pkgPath, packageName);
  } catch {
    return undefined;
  }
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

function parsePersistedEntry(
  item: unknown,
  legacyV1: boolean
): PersistedPluginEntry | null {
  if (!isRecord(item)) return null;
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
    return null;
  }
  const installedVersion =
    typeof item["installedVersion"] === "string"
      ? item["installedVersion"]
      : undefined;
  const explicitLayout =
    item["layout"] === "legacy-flat" || item["layout"] === "versioned"
      ? item["layout"]
      : undefined;
  const layout: PluginDiskLayout | undefined =
    explicitLayout ??
    (sourceKind === "npm" ? (legacyV1 ? "legacy-flat" : "versioned") : undefined);
  const slotKey =
    typeof item["slotKey"] === "string"
      ? item["slotKey"]
      : sourceKind === "local"
        ? `${packageId}@local`
        : installedVersion !== undefined
          ? packageSlotKey(packageId, installedVersion)
          : undefined;
  let resolvedCompanions: Record<string, string> | undefined;
  if (isRecord(item["resolvedCompanions"])) {
    const map: Record<string, string> = {};
    for (const [dep, ver] of Object.entries(item["resolvedCompanions"])) {
      if (typeof ver === "string" && ver.length > 0) {
        map[dep] = ver;
      }
    }
    if (Object.keys(map).length > 0) {
      resolvedCompanions = map;
    }
  }
  return {
    id,
    packageId,
    ...(slotKey === undefined ? {} : { slotKey }),
    sourceKind,
    ...(layout === undefined ? {} : { layout }),
    ...(typeof item["npmPackage"] === "string"
      ? { npmPackage: item["npmPackage"] }
      : {}),
    ...(resolvedCompanions === undefined ? {} : { resolvedCompanions }),
    ...(typeof item["localPath"] === "string"
      ? { localPath: item["localPath"] }
      : {}),
    ...(installedVersion === undefined ? {} : { installedVersion }),
    installedAt,
  };
}

function parseStringRecord(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string" && entry.length > 0) {
      out[key] = entry;
    }
  }
  return out;
}

const EMPTY_REGISTRY: PersistedPluginRegistryV2 = Object.freeze({
  version: 2,
  defaultSlots: Object.freeze({}),
  ignoredUpdates: Object.freeze({}),
  slots: Object.freeze([]),
});

/**
 * Reads `<dataDir>/plugins/plugins.json`, seamlessly adopting v1 flat entries
 * in place as `layout: "legacy-flat"` version slots.
 */
export async function readPersistedPluginRegistry(
  dataDir: string
): Promise<PersistedPluginRegistryV2> {
  const path = pluginsManifestPath(dataDir);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return EMPTY_REGISTRY;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_REGISTRY;
  }
  if (!isRecord(parsed)) {
    return EMPTY_REGISTRY;
  }
  if (parsed["version"] === 2 && Array.isArray(parsed["slots"])) {
    const slots = parsed["slots"]
      .map((item) => parsePersistedEntry(item, false))
      .filter((entry): entry is PersistedPluginEntry => entry !== null);
    return {
      version: 2,
      defaultSlots: parseStringRecord(parsed["defaultSlots"]),
      ignoredUpdates: parseStringRecord(parsed["ignoredUpdates"]),
      slots,
    };
  }
  if (Array.isArray(parsed["plugins"])) {
    const slots = parsed["plugins"]
      .map((item) => parsePersistedEntry(item, true))
      .filter((entry): entry is PersistedPluginEntry => entry !== null);
    const defaultSlots: Record<string, string> = {};
    for (const slot of slots) {
      if (slot.slotKey !== undefined) {
        defaultSlots[slot.packageId] = slot.slotKey;
      }
    }
    return {
      version: 2,
      defaultSlots,
      ignoredUpdates: {},
      slots,
    };
  }
  return EMPTY_REGISTRY;
}

export async function writePersistedPluginRegistry(
  dataDir: string,
  registry: PersistedPluginRegistryV2
): Promise<void> {
  const path = pluginsManifestPath(dataDir);
  await mkdir(dirname(path), { recursive: true });
  const payload: PersistedPluginRegistryV2 = {
    version: 2,
    defaultSlots: registry.defaultSlots,
    ignoredUpdates: registry.ignoredUpdates,
    slots: registry.slots,
  };
  const tempPath = `${path}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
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

export async function readPersistedPlugins(
  dataDir: string
): Promise<readonly PersistedPluginEntry[]> {
  const registry = await readPersistedPluginRegistry(dataDir);
  return registry.slots;
}

export async function writePersistedPlugins(
  dataDir: string,
  entries: readonly PersistedPluginEntry[]
): Promise<void> {
  const existing = await readPersistedPluginRegistry(dataDir);
  await writePersistedPluginRegistry(dataDir, {
    ...existing,
    slots: entries,
  });
}

function canonicalSlotKeyFor(entry: PersistedPluginEntry): string {
  if (entry.slotKey !== undefined && entry.slotKey.length > 0) {
    return entry.slotKey;
  }
  if (entry.sourceKind === "local") {
    return `${entry.packageId}@local`;
  }
  if (entry.installedVersion !== undefined && entry.installedVersion.length > 0) {
    return packageSlotKey(entry.packageId, entry.installedVersion);
  }
  return entry.packageId;
}

export async function upsertPersistedPlugin(
  dataDir: string,
  entry: PersistedPluginEntry,
  options?: { readonly setAsDefault?: boolean }
): Promise<readonly PersistedPluginEntry[]> {
  const registry = await readPersistedPluginRegistry(dataDir);
  const slotKey = canonicalSlotKeyFor(entry);
  const normalized: PersistedPluginEntry = {
    ...entry,
    slotKey,
  };
  const filtered = registry.slots.filter((item) => {
    const itemKey = canonicalSlotKeyFor(item);
    return !(item.packageId === normalized.packageId && itemKey === slotKey);
  });
  const nextSlots = [...filtered, normalized];
  const nextDefaults: Record<string, string> = { ...registry.defaultSlots };
  const shouldSetDefault =
    options?.setAsDefault === true ||
    (options?.setAsDefault !== false && nextDefaults[normalized.packageId] === undefined);
  if (shouldSetDefault) {
    nextDefaults[normalized.packageId] = slotKey;
  }
  await writePersistedPluginRegistry(dataDir, {
    ...registry,
    defaultSlots: nextDefaults,
    slots: nextSlots,
  });
  return nextSlots;
}

export async function setDefaultPersistedPluginSlot(
  dataDir: string,
  packageId: string,
  versionOrSlotKey: string
): Promise<PersistedPluginRegistryV2> {
  const registry = await readPersistedPluginRegistry(dataDir);
  const targetSlotKey = versionOrSlotKey.includes("@")
    ? versionOrSlotKey
    : packageSlotKey(packageId, versionOrSlotKey);
  const nextRegistry: PersistedPluginRegistryV2 = {
    ...registry,
    defaultSlots: {
      ...registry.defaultSlots,
      [packageId]: targetSlotKey,
    },
  };
  await writePersistedPluginRegistry(dataDir, nextRegistry);
  return nextRegistry;
}

export async function setIgnoredPluginUpdate(
  dataDir: string,
  packageId: string,
  ignoredVersion: string | null
): Promise<PersistedPluginRegistryV2> {
  const registry = await readPersistedPluginRegistry(dataDir);
  const nextIgnored: Record<string, string> = { ...registry.ignoredUpdates };
  if (ignoredVersion === null || ignoredVersion.trim().length === 0) {
    delete nextIgnored[packageId];
  } else {
    nextIgnored[packageId] = ignoredVersion.trim();
  }
  const nextRegistry: PersistedPluginRegistryV2 = {
    ...registry,
    ignoredUpdates: nextIgnored,
  };
  await writePersistedPluginRegistry(dataDir, nextRegistry);
  return nextRegistry;
}

export async function removePersistedPluginSlot(
  dataDir: string,
  packageId: string,
  version: string
): Promise<PersistedPluginRegistryV2> {
  const registry = await readPersistedPluginRegistry(dataDir);
  const targetKey = packageSlotKey(packageId, version);
  const removed = registry.slots.find(
    (slot) =>
      slot.packageId === packageId &&
      (canonicalSlotKeyFor(slot) === targetKey || slot.installedVersion === version)
  );
  const nextSlots = registry.slots.filter((slot) => slot !== removed);
  const nextDefaults: Record<string, string> = { ...registry.defaultSlots };
  if (nextDefaults[packageId] === targetKey) {
    const remaining = nextSlots
      .filter((slot) => slot.packageId === packageId)
      .sort((a, b) =>
        comparePackageVersions(
          a.installedVersion ?? "0.0.0",
          b.installedVersion ?? "0.0.0"
        )
      );
    const fallback = remaining[remaining.length - 1];
    if (fallback !== undefined) {
      nextDefaults[packageId] = canonicalSlotKeyFor(fallback);
    } else {
      delete nextDefaults[packageId];
    }
  }
  const nextRegistry: PersistedPluginRegistryV2 = {
    ...registry,
    defaultSlots: nextDefaults,
    slots: nextSlots,
  };
  await writePersistedPluginRegistry(dataDir, nextRegistry);
  if (
    removed !== undefined &&
    removed.sourceKind === "npm" &&
    removed.layout === "versioned" &&
    removed.installedVersion !== undefined
  ) {
    const dir = versionedPluginDir(dataDir, packageId, removed.installedVersion);
    await rm(dir, { recursive: true, force: true });
  }
  return nextRegistry;
}

interface PackageJsonInspection {
  readonly entryFile: string;
  readonly version?: string;
  readonly peerDependencies: Readonly<Record<string, string>>;
}

async function inspectPackageDir(
  packageDir: string
): Promise<PackageJsonInspection> {
  const pkgJsonPath = join(packageDir, "package.json");
  let raw: string;
  try {
    raw = await readFile(pkgJsonPath, "utf8");
  } catch {
    throw new Error("package.json not found in adapter directory");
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
  const peerDependencies = parseStringRecord(pkg["peerDependencies"]);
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
        peerDependencies,
      };
    }
  }
  throw new Error(
    "adapter module entry was not found (ensure the adapter package is built, e.g. `npm run build`)"
  );
}

async function readInstalledPackageVersion(
  rootDir: string,
  pkgName: string
): Promise<{
  readonly version?: string;
  readonly peerDependencies: Readonly<Record<string, string>>;
} | null> {
  const pkgJsonPath = join(
    rootDir,
    "node_modules",
    ...pkgName.split("/"),
    "package.json"
  );
  let raw: string;
  try {
    raw = await readFile(pkgJsonPath, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    return {
      ...(typeof parsed["version"] === "string"
        ? { version: parsed["version"] }
        : {}),
      peerDependencies: parseStringRecord(parsed["peerDependencies"]),
    };
  } catch {
    return null;
  }
}

export interface ResolveNpmInvocationOptions {
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileExists?: (filePath: string) => boolean;
}

export interface NpmInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

const NPM_CLI_FILENAME_RE = /(?:^|[\\/])npm-cli\.js$/i;
const UNSAFE_WINDOWS_CMD_ARG_RE = /[\r\n\0"%]/;

/**
 * Resolves how to spawn `npm` without exposing package specifiers (such as
 * `better-sqlite3@^12.0.0`, `>=`, or `||`) to Windows `cmd.exe` metacharacter
 * parsing (`^` is the `cmd.exe` escape character and silently strips the caret,
 * turning `^12.0.0` into an exact pin to `12.0.0`).
 *
 * On Windows, prefers invoking `npm-cli.js` directly through the active Node
 * executable (or a direct `npm.exe` shim such as Volta). Only when neither can
 * be located does it fall back to `cmd.exe /d /s /c` with verbatim double-quoted
 * arguments and unquoted `npm` (preserving `%~dp0` inside `npm.cmd`).
 */
export function resolveNpmInvocation(
  npmArgs: readonly string[],
  options: ResolveNpmInvocationOptions = {}
): NpmInvocation {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      command: "npm",
      args: [...npmArgs],
      windowsVerbatimArguments: false,
    };
  }

  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? existsSync;

  const npmExecPath = env["npm_execpath"]?.trim();
  if (
    npmExecPath !== undefined &&
    npmExecPath.length > 0 &&
    NPM_CLI_FILENAME_RE.test(npmExecPath) &&
    fileExists(npmExecPath)
  ) {
    return {
      command: execPath,
      args: [npmExecPath, ...npmArgs],
      windowsVerbatimArguments: false,
    };
  }

  const bundledNpmCli = win32Path.join(
    win32Path.dirname(execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js"
  );
  if (fileExists(bundledNpmCli)) {
    return {
      command: execPath,
      args: [bundledNpmCli, ...npmArgs],
      windowsVerbatimArguments: false,
    };
  }

  const pathEnv = env["PATH"] ?? env["Path"] ?? "";
  for (const rawEntry of pathEnv.split(";")) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, "$1").trim();
    if (dir.length === 0) {
      continue;
    }
    const pathNpmCli = win32Path.join(
      dir,
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js"
    );
    if (fileExists(pathNpmCli)) {
      return {
        command: execPath,
        args: [pathNpmCli, ...npmArgs],
        windowsVerbatimArguments: false,
      };
    }
    const pathNpmExe = win32Path.join(dir, "npm.exe");
    if (fileExists(pathNpmExe)) {
      return {
        command: pathNpmExe,
        args: [...npmArgs],
        windowsVerbatimArguments: false,
      };
    }
  }

  const quotedArgs = npmArgs.map((arg) => {
    if (UNSAFE_WINDOWS_CMD_ARG_RE.test(arg) || arg.endsWith("\\")) {
      throw new Error(
        `unsafe character in Windows npm argument: ${JSON.stringify(arg)}`
      );
    }
    return `"${arg}"`;
  });
  const commandLine =
    quotedArgs.length === 0 ? "npm" : `npm ${quotedArgs.join(" ")}`;
  const comSpec = (env["ComSpec"] ?? env["COMSPEC"] ?? "").trim() || "cmd.exe";
  return {
    command: comSpec,
    args: ["/d", "/s", "/c", `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

export async function defaultRunNpmInstall(
  request: NpmInstallRequest,
  options: ResolveNpmInvocationOptions = {}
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
    ...(request.omitPeers === true ? ["--omit=peer"] : []),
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

  // Never pass package specifiers through unquoted cmd.exe parsing on Windows;
  // `npm_config_registry` in `env` configures the registry without shell parsing.
  const baseEnv = options.env ?? process.env;
  const invocation = resolveNpmInvocation(npmArgs, {
    ...options,
    env: baseEnv,
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(invocation.command, [...invocation.args], {
      cwd: request.pluginsDir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env: {
        ...baseEnv,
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
    readonly version?: string;
    readonly layout?: PluginDiskLayout;
    readonly localPath?: string;
    readonly npmRegistry?: string;
    readonly installDependencies?: boolean;
    readonly cacheBustReload?: boolean;
    readonly onLog?: (line: string) => void;
    readonly timeoutMs?: number;
  },
  seams: PluginInstallerSeams = {}
): Promise<{
  readonly module: GameAdapterModule;
  readonly installedVersion?: string;
  readonly layout?: PluginDiskLayout;
  readonly resolvedCompanions?: Readonly<Record<string, string>>;
  readonly resolvedLocalPath?: string;
}> {
  const importFn = seams.importModule ?? defaultImportModule;
  const readHostVersion =
    seams.readHostPackageVersion ?? defaultReadHostPackageVersion;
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
      throw new Error('localPath is required when source is "local"');
    }
    const targetDir = isAbsolute(rawPath) ? rawPath : resolve(rawPath);
    const dirInfo = await stat(targetDir).catch(() => null);
    if (dirInfo === null || !dirInfo.isDirectory()) {
      throw new Error("localPath must point to an existing directory");
    }
    log("Inspecting local adapter package…");
    ensureHostPackageResolution();
    const { entryFile, version } = await inspectPackageDir(targetDir);
    const baseUrl = pathToFileURL(entryFile).href;
    const url =
      input.cacheBustReload === true ? `${baseUrl}?reload=${Date.now()}` : baseUrl;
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
  const timeoutMs = input.timeoutMs ?? DEFAULT_NPM_TIMEOUT_MS;
  const runNpm = seams.runNpmInstall ?? defaultRunNpmInstall;

  if (input.installDependencies !== false) {
    const requestedVersion = input.version?.trim();
    const targetSpec =
      requestedVersion !== undefined &&
      requestedVersion.length > 0 &&
      requestedVersion !== "latest"
        ? `${npmPackage}@${requestedVersion}`
        : npmPackage;
    const stagingDir = join(pluginsDir, ".staging", randomUUID());
    await mkdir(stagingDir, { recursive: true });
    try {
      log(`Installing ${targetSpec} into isolated staging slot…`);
      await runNpm({
        pluginsDir: stagingDir,
        packages: [targetSpec],
        ...(input.npmRegistry === undefined ? {} : { registry: input.npmRegistry }),
        omitPeers: true,
        timeoutMs,
        onLog: log,
      });

      const stagedPackageDir = join(
        stagingDir,
        "node_modules",
        ...npmPackage.split("/")
      );
      const inspection = await inspectPackageDir(stagedPackageDir);
      const resolvedVersion =
        inspection.version ??
        (requestedVersion !== undefined && requestedVersion !== "latest"
          ? requestedVersion
          : undefined);
      if (resolvedVersion === undefined) {
        throw new Error(`installed package "${npmPackage}" has no version field`);
      }

      // 1. Validate host @ludensagent/* peerDependencies before committing.
      const pureJsPeerSpecs: string[] = [];
      const nativePeerRanges = new Map<string, string>();
      for (const pkgName of input.plugin.sharedNativePackages ?? []) {
        nativePeerRanges.set(pkgName, "*");
      }
      for (const [peerName, range] of Object.entries(inspection.peerDependencies)) {
        if (isHostPackageSpecifier(peerName)) {
          const actual = await readHostVersion(peerName);
          if (actual === undefined) {
            throw new PluginHostIncompatibleError(
              peerName,
              range,
              "not installed in host"
            );
          }
          if (!satisfiesSemverRange(actual, range)) {
            throw new PluginHostIncompatibleError(peerName, range, actual);
          }
          continue;
        }
        if (SHARED_NATIVE_PEER_PACKAGES.has(peerName)) {
          nativePeerRanges.set(peerName, range);
          continue;
        }
        pureJsPeerSpecs.push(`${peerName}@${range}`);
      }

      // 2. Install version-isolated pure-JS companion peerDependencies into staging.
      const resolvedCompanions: Record<string, string> = {};
      if (pureJsPeerSpecs.length > 0) {
        log(
          `Installing version-isolated companions for ${resolvedVersion}: ${pureJsPeerSpecs.join(", ")}`
        );
        await runNpm({
          pluginsDir: stagingDir,
          packages: pureJsPeerSpecs,
          ...(input.npmRegistry === undefined ? {} : { registry: input.npmRegistry }),
          omitPeers: true,
          timeoutMs,
          onLog: log,
        });
        for (const spec of pureJsPeerSpecs) {
          const atIdx = spec.lastIndexOf("@");
          const depName = atIdx > 0 ? spec.slice(0, atIdx) : spec;
          const installedCompanion = await readInstalledPackageVersion(
            stagingDir,
            depName
          );
          if (installedCompanion?.version !== undefined) {
            resolvedCompanions[depName] = installedCompanion.version;
          }
          for (const [subPeer, subRange] of Object.entries(
            installedCompanion?.peerDependencies ?? {}
          )) {
            if (SHARED_NATIVE_PEER_PACKAGES.has(subPeer)) {
              const prev = nativePeerRanges.get(subPeer);
              if (prev === undefined || prev === "*") {
                nativePeerRanges.set(subPeer, subRange);
              }
            }
          }
        }
      }

      // 3. Ensure shared native modules exist once in parent `<dataDir>/plugins/node_modules`.
      const missingNativeSpecs: string[] = [];
      for (const [nativePkg, range] of nativePeerRanges.entries()) {
        const existingNative = await readInstalledPackageVersion(
          pluginsDir,
          nativePkg
        );
        if (
          existingNative?.version === undefined ||
          !satisfiesSemverRange(existingNative.version, range)
        ) {
          missingNativeSpecs.push(
            range === "*" ? nativePkg : `${nativePkg}@${range}`
          );
        } else {
          resolvedCompanions[nativePkg] = existingNative.version;
        }
      }
      if (missingNativeSpecs.length > 0) {
        log(
          `Installing shared native runtime dependency into plugins root: ${missingNativeSpecs.join(", ")}`
        );
        await runNpm({
          pluginsDir,
          packages: missingNativeSpecs,
          ...(input.npmRegistry === undefined ? {} : { registry: input.npmRegistry }),
          omitPeers: true,
          timeoutMs,
          onLog: log,
        });
        for (const spec of missingNativeSpecs) {
          const atIdx = spec.lastIndexOf("@");
          const depName = atIdx > 0 ? spec.slice(0, atIdx) : spec;
          const installedNative = await readInstalledPackageVersion(
            pluginsDir,
            depName
          );
          if (installedNative?.version !== undefined) {
            resolvedCompanions[depName] = installedNative.version;
          }
        }
      }

      // 4. Promote staged directory atomically to `versions/<packageId>/<version>/`.
      const finalSlotDir = versionedPluginDir(
        input.dataDir,
        input.plugin.packageId,
        resolvedVersion
      );
      await mkdir(dirname(finalSlotDir), { recursive: true });
      await rm(finalSlotDir, { recursive: true, force: true });
      await renameWithRetry({ rename }, stagingDir, finalSlotDir);

      const finalPackageDir = join(
        finalSlotDir,
        "node_modules",
        ...npmPackage.split("/")
      );
      ensureHostPackageResolution();
      const { entryFile } = await inspectPackageDir(finalPackageDir);
      const url = pathToFileURL(entryFile).href;
      const ns = await importFn(url);
      const mod = extractAdapterModule(ns, npmPackage);
      return {
        module: mod,
        installedVersion: resolvedVersion,
        layout: "versioned",
        ...(Object.keys(resolvedCompanions).length === 0
          ? {}
          : { resolvedCompanions }),
      };
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // Startup / already-installed load: honor exact layout (`legacy-flat` vs `versioned`).
  const baseRoot =
    input.layout === "versioned" && input.version !== undefined
      ? versionedPluginDir(input.dataDir, input.plugin.packageId, input.version)
      : pluginsDir;
  const packageDir = join(baseRoot, "node_modules", ...npmPackage.split("/"));
  ensureHostPackageResolution();
  const { entryFile, version } = await inspectPackageDir(packageDir);
  const url = pathToFileURL(entryFile).href;
  const ns = await importFn(url);
  const mod = extractAdapterModule(ns, npmPackage);
  return {
    module: mod,
    ...(version === undefined ? {} : { installedVersion: version }),
    ...(input.layout === undefined ? {} : { layout: input.layout }),
  };
}

/**
 * Loads all previously installed plugin version slots recorded in
 * `<dataDir>/plugins/plugins.json` at process startup. Legacy v1 flat entries
 * are loaded in place as `legacy-flat` slots so existing `0.1.0` installations
 * keep running without moving files on disk.
 */
export async function loadStartupPlugins(
  dataDir: string,
  seams: PluginInstallerSeams = {}
): Promise<{
  readonly modules: readonly GameAdapterModule[];
  readonly warnings: readonly string[];
  readonly defaultSlots: Readonly<Record<string, string>>;
  readonly ignoredUpdates: Readonly<Record<string, string>>;
}> {
  const registry = await readPersistedPluginRegistry(dataDir);
  const modules: GameAdapterModule[] = [];
  const warnings: string[] = [];
  const seenSlots = new Set<string>();

  for (const entry of registry.slots) {
    const curated = CURATED_PLUGINS.find(
      (plugin) => plugin.id === entry.id || plugin.packageId === entry.packageId
    );
    const def: CuratedPluginDefinition = curated ?? {
      id: entry.id,
      packageId: entry.packageId,
      ...(entry.npmPackage === undefined ? {} : { npmPackage: entry.npmPackage }),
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
          ...(entry.installedVersion === undefined
            ? {}
            : { version: entry.installedVersion }),
          ...(entry.layout === undefined ? {} : { layout: entry.layout }),
          ...(entry.localPath === undefined ? {} : { localPath: entry.localPath }),
          installDependencies: false,
        },
        seams
      );
      const version =
        loaded.installedVersion ?? loaded.module.descriptor.runtimeVersion;
      const dedupeKey = packageSlotKey(entry.packageId, version);
      if (!seenSlots.has(dedupeKey)) {
        seenSlots.add(dedupeKey);
        modules.push(loaded.module);
      }
    } catch (error) {
      warnings.push(
        `skipped installed plugin "${entry.id}@${entry.installedVersion ?? "unknown"}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return {
    modules,
    warnings,
    defaultSlots: registry.defaultSlots,
    ignoredUpdates: registry.ignoredUpdates,
  };
}

interface UpdateCacheEntry {
  readonly checkedAtMs: number;
  readonly latestVersion?: string;
  readonly checked: boolean;
}

const updateCheckCache = new Map<string, UpdateCacheEntry>();

export function clearPluginUpdateCache(): void {
  updateCheckCache.clear();
}

/**
 * Non-blocking, TTL-cached npm update check for curated npm plugins.
 * Honors custom `npmRegistry`, times out cleanly, and degrades silently offline.
 */
export async function checkCuratedPluginUpdates(
  options: {
    readonly dataDir: string;
    readonly installedByPackage: ReadonlyMap<string, readonly string[]>;
    readonly npmRegistry?: string;
    readonly force?: boolean;
    readonly cacheTtlMs?: number;
    readonly timeoutMs?: number;
  },
  seams: Pick<PluginInstallerSeams, "fetch" | "clock"> = {}
): Promise<readonly PluginUpdateInfo[]> {
  const fetchImpl = seams.fetch ?? globalThis.fetch;
  const clock = seams.clock ?? Date.now;
  const ttlMs = options.cacheTtlMs ?? DEFAULT_UPDATE_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_CHECK_TIMEOUT_MS;
  const baseRegistry = (
    options.npmRegistry !== undefined && options.npmRegistry.trim().length > 0
      ? options.npmRegistry.trim()
      : DEFAULT_NPM_REGISTRY
  ).replace(/\/+$/, "");

  const persisted = await readPersistedPluginRegistry(options.dataDir);
  const npmPlugins = CURATED_PLUGINS.filter(
    (plugin): plugin is CuratedPluginDefinition & { readonly npmPackage: string } =>
      typeof plugin.npmPackage === "string" && plugin.npmPackage.length > 0
  );

  return Promise.all(
    npmPlugins.map(async (plugin): Promise<PluginUpdateInfo> => {
      const installedVersions = [
        ...(options.installedByPackage.get(plugin.packageId) ?? []),
      ].sort(comparePackageVersions);
      const highestInstalled = installedVersions[installedVersions.length - 1];
      const ignoredVersion = persisted.ignoredUpdates[plugin.packageId];
      const cacheKey = `${baseRegistry}::${plugin.npmPackage}`;
      const nowMs = clock();
      let cached = options.force === true ? undefined : updateCheckCache.get(cacheKey);
      if (cached !== undefined && nowMs - cached.checkedAtMs >= ttlMs) {
        cached = undefined;
      }
      if (cached === undefined) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const encoded = plugin.npmPackage.replace("/", "%2F");
          const response = await fetchImpl(`${baseRegistry}/${encoded}/latest`, {
            method: "GET",
            headers: { accept: "application/json" },
            signal: controller.signal,
          });
          if (response.ok) {
            const payload: unknown = await response.json();
            const latestVersion =
              isRecord(payload) && typeof payload["version"] === "string"
                ? payload["version"]
                : undefined;
            cached = {
              checkedAtMs: nowMs,
              checked: latestVersion !== undefined,
              ...(latestVersion === undefined ? {} : { latestVersion }),
            };
          } else {
            cached = { checkedAtMs: nowMs, checked: false };
          }
        } catch {
          cached = { checkedAtMs: nowMs, checked: false };
        } finally {
          clearTimeout(timer);
        }
        updateCheckCache.set(cacheKey, cached);
      }

      const latestVersion = cached.latestVersion;
      const hasUpdate =
        cached.checked &&
        latestVersion !== undefined &&
        highestInstalled !== undefined &&
        comparePackageVersions(latestVersion, highestInstalled) > 0;
      const isIgnored =
        hasUpdate && ignoredVersion !== undefined && ignoredVersion === latestVersion;

      return {
        pluginId: plugin.id,
        packageId: plugin.packageId,
        npmPackage: plugin.npmPackage,
        checked: cached.checked,
        ...(latestVersion === undefined ? {} : { latestVersion }),
        installedVersions,
        ...(highestInstalled === undefined
          ? {}
          : { highestInstalledVersion: highestInstalled }),
        hasUpdate,
        ...(ignoredVersion === undefined ? {} : { ignoredVersion }),
        isIgnored,
        checkedAt: new Date(cached.checkedAtMs).toISOString(),
      };
    })
  );
}

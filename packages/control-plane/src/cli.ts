#!/usr/bin/env node
/**
 * `ludens serve` — one process hosting composition, SessionService and HTTP.
 *
 * The catalog file is operator-provided trusted code, imported explicitly by
 * path. Nothing is imported from a manifest or installed at runtime.
 */

import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createAuditLog } from "@ludens/control-plane/audit";
import {
  createControlPlaneApp,
  type ControlPlaneApp,
} from "@ludens/control-plane/app";
import { loadOrCreateConsoleToken } from "@ludens/control-plane/auth";
import {
  loadControlPlaneConfig,
  type ControlPlaneConfig,
} from "@ludens/control-plane/config";
import {
  createControlPlaneServer,
  type ControlPlaneServer,
} from "@ludens/control-plane/server";

interface ServeOptions {
  readonly dataDir: string;
  readonly catalogPath: string;
  readonly host?: string;
  readonly port?: number;
  readonly allowRemote?: boolean;
  readonly staticDir?: string;
  readonly requireToken?: boolean;
  readonly heartbeatFile?: string;
  readonly recover?: boolean;
  readonly reclaimStaleLock?: boolean;
}

const LOCK_GUARD_TTL_MS = 10_000;
const MAX_PID = 2 ** 31 - 1;
const MAX_LOCK_BYTES = 4_096;

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function parseLockPid(raw: string): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const pid =
    typeof parsed === "object" &&
    parsed !== null &&
    "pid" in parsed &&
    typeof parsed.pid === "number"
      ? parsed.pid
      : undefined;
  return pid !== undefined &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid <= MAX_PID
    ? pid
    : undefined;
}

function isSmallRegularFile(
  info: Awaited<ReturnType<typeof stat>>
): boolean {
  return info.isFile() && info.size <= MAX_LOCK_BYTES;
}

/** Ambiguous liveness failures count as alive, so the lock is not removed. */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, "ESRCH");
  }
}

async function restoreWithoutClobber(
  tempPath: string,
  path: string
): Promise<void> {
  try {
    // Hard-linking fails instead of overwriting a lock another starter owns.
    await link(tempPath, path);
    await rm(tempPath, { force: true });
  } catch {
    console.warn(
      `[ludens] could not restore ${path}; inspect ${tempPath} before removing it`
    );
  }
}

/**
 * Renames `path` aside and verifies that the moved inode and contents still
 * match what was inspected. A concurrent writer that replaced the file is
 * restored instead of deleted.
 */
async function moveIfUnchanged(
  path: string,
  expectedRaw: string,
  before: Awaited<ReturnType<typeof stat>>
): Promise<boolean> {
  const tempPath = `${path}.stale-${process.pid}-${randomUUID()}`;
  try {
    await rename(path, tempPath);
  } catch {
    return false;
  }
  const after = await stat(tempPath).catch(() => null);
  const moved =
    after !== null && isSmallRegularFile(after)
      ? await readFile(tempPath, "utf8").catch(() => null)
      : null;
  if (
    moved !== expectedRaw ||
    after === null ||
    after.ino !== before.ino ||
    after.dev !== before.dev
  ) {
    await restoreWithoutClobber(tempPath, path);
    return false;
  }
  await rm(tempPath, { force: true });
  return true;
}

async function acquireReclaimGuard(guardPath: string): Promise<string | null> {
  const nonce = randomUUID();
  const content = JSON.stringify({
    pid: process.pid,
    at: Date.now(),
    nonce,
  });
  const write = (): Promise<void> =>
    writeFile(guardPath, content, { encoding: "utf8", flag: "wx" });
  try {
    await write();
    return nonce;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) {
      return null;
    }
  }
  const before = await stat(guardPath).catch(() => null);
  const raw =
    before !== null && isSmallRegularFile(before)
      ? await readFile(guardPath, "utf8").catch(() => null)
      : null;
  if (raw === null || before === null) {
    return null;
  }
  let at: unknown;
  try {
    at = (JSON.parse(raw) as { readonly at?: unknown }).at;
  } catch {
    return null;
  }
  if (typeof at !== "number" || Date.now() - at <= LOCK_GUARD_TTL_MS) {
    return null;
  }
  if (!(await moveIfUnchanged(guardPath, raw, before))) {
    return null;
  }
  try {
    await write();
    return nonce;
  } catch {
    return null;
  }
}

/**
 * Removes a lock only when the recorded PID is a well-formed dead process and
 * the moved file is still the inode that was inspected. Matches the storage
 * contract: never a plain read-then-delete.
 */
async function reclaimStaleRegistryLock(dataDir: string): Promise<boolean> {
  const lockPath = resolve(dataDir, "deployment", "registry.json.lock");
  const guardPath = `${lockPath}.reclaim`;
  const nonce = await acquireReclaimGuard(guardPath);
  if (nonce === null) {
    return false;
  }
  try {
    const before = await stat(lockPath).catch(() => null);
    if (before === null || !isSmallRegularFile(before)) {
      return false;
    }
    const raw = await readFile(lockPath, "utf8").catch(() => null);
    if (raw === null) {
      return false;
    }
    const pid = parseLockPid(raw);
    if (pid === undefined || pidIsAlive(pid)) {
      return false;
    }
    if (!(await moveIfUnchanged(lockPath, raw, before))) {
      return false;
    }
    console.warn(`[ludens] removed stale registry lock for dead pid ${pid}`);
    return true;
  } finally {
    const guardInfo = await stat(guardPath).catch(() => null);
    const current =
      guardInfo !== null && isSmallRegularFile(guardInfo)
        ? await readFile(guardPath, "utf8").catch(() => null)
        : null;
    try {
      if (
        current !== null &&
        (JSON.parse(current) as { readonly nonce?: unknown }).nonce === nonce
      ) {
        await rm(guardPath, { force: true });
      }
    } catch {
      // A guard this process cannot parse is left for the operator.
    }
  }
}

export function parseServeArgs(argv: readonly string[]): ServeOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const [name, inline] = arg.slice(2).split("=", 2);
    if (name === undefined || name.length === 0) {
      throw new Error(`invalid option: ${arg}`);
    }
    if (
      name === "no-auth" ||
      name === "no-recover" ||
      name === "allow-remote" ||
      name === "no-reclaim-lock"
    ) {
      if (inline !== undefined) {
        throw new Error(`--${name} does not take a value`);
      }
      flags.add(name);
      continue;
    }
    if (
      !["data", "catalog", "host", "port", "static", "heartbeat-file"].includes(
        name
      )
    ) {
      throw new Error(`unknown option: --${name}`);
    }
    const value = inline ?? argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${name} requires a value`);
    }
    if (inline === undefined) {
      index += 1;
    }
    values.set(name!, value);
  }
  const dataDir = values.get("data");
  const catalogPath = values.get("catalog");
  if (dataDir === undefined) {
    throw new Error("--data is required");
  }
  if (catalogPath === undefined) {
    throw new Error("--catalog is required");
  }
  const portValue = values.get("port");
  const port = portValue === undefined ? undefined : Number(portValue);
  if (
    port !== undefined &&
    (!Number.isInteger(port) || port < 0 || port > 65_535)
  ) {
    throw new Error("--port must be an integer between 0 and 65535");
  }
  return {
    dataDir,
    catalogPath,
    ...(values.get("host") === undefined
      ? {}
      : { host: values.get("host")! }),
    ...(port === undefined ? {} : { port }),
    allowRemote: flags.has("allow-remote"),
    ...(values.get("static") === undefined
      ? {}
      : { staticDir: values.get("static")! }),
    requireToken: !flags.has("no-auth"),
    ...(values.get("heartbeat-file") === undefined
      ? {}
      : { heartbeatFile: values.get("heartbeat-file")! }),
    recover: !flags.has("no-recover"),
    reclaimStaleLock: !flags.has("no-reclaim-lock"),
  };
}

async function loadCatalogModules(
  catalogPath: string
): Promise<readonly import("@ludens/composition/adapter-module").GameAdapterModule[]> {
  const loaded: unknown = await import(
    pathToFileURL(resolve(catalogPath)).href
  );
  const record =
    typeof loaded === "object" && loaded !== null
      ? (loaded as Record<string, unknown>)
      : {};
  const modules = record["default"];
  if (!Array.isArray(modules) || modules.length === 0) {
    throw new Error(
      `catalog ${catalogPath} must export a non-empty adapter module list`
    );
  }
  return modules as readonly import("@ludens/composition/adapter-module").GameAdapterModule[];
}

export interface RunningControlPlane {
  readonly config: ControlPlaneConfig;
  readonly app: ControlPlaneApp;
  readonly server: ControlPlaneServer;
  readonly url: string;
  close(): Promise<void>;
}

export async function defaultStaticDir(
  candidate = resolve(import.meta.dirname, "../../../apps/console/dist")
): Promise<string | undefined> {
  return (await stat(candidate).catch(() => null))?.isDirectory()
    ? candidate
    : undefined;
}

function isLockConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "storage_busy"
  );
}

export async function startControlPlane(
  options: ServeOptions
): Promise<RunningControlPlane> {
  const staticDir = options.staticDir ?? (await defaultStaticDir());
  const { config, warnings } = await loadControlPlaneConfig({
    dataDir: options.dataDir,
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.allowRemote === undefined
      ? {}
      : { allowRemote: options.allowRemote }),
    ...(staticDir === undefined ? {} : { staticDir }),
    ...(options.requireToken === undefined
      ? {}
      : { requireToken: options.requireToken }),
  });
  for (const warning of warnings) {
    console.warn(`[ludens] ${warning}`);
  }
  if (options.reclaimStaleLock !== false) {
    await reclaimStaleRegistryLock(resolve(options.dataDir));
  }
  const modules = await loadCatalogModules(options.catalogPath);
  const token = config.requireToken
    ? await loadOrCreateConsoleToken({ tokenFile: config.tokenFile })
    : undefined;
  const audit = createAuditLog({
    filePath: config.auditFile,
    maxBytes: config.auditMaxBytes,
  });
  let app: ControlPlaneApp | undefined;
  let server: ControlPlaneServer | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  try {
    const appInstance = await createControlPlaneApp({
      config,
      modules,
      audit,
    });
    app = appInstance;
    if (options.recover !== false) {
      const report = await appInstance.recoverSessions();
      for (const entry of report) {
        if (entry.error === undefined) {
          console.log(
            `[ludens] recovered ${entry.sessionKey} (${entry.phase})`
          );
        } else {
          console.error(
            `[ludens] failed to recover ${entry.sessionKey}: ${entry.error}`
          );
        }
      }
    }
    server = createControlPlaneServer({
      config,
      ...(token === undefined ? {} : { token }),
      routes: appInstance.routes,
      audit,
      streamTickets: appInstance.streamTickets,
      health: () => appInstance.health(),
    });
    const address = await server.start();
    if (options.heartbeatFile !== undefined) {
      const heartbeatFile = resolve(options.heartbeatFile);
      await mkdir(dirname(heartbeatFile), { recursive: true });
      const beat = (): Promise<void> =>
        writeFile(
          heartbeatFile,
          JSON.stringify({ pid: process.pid, at: Date.now() }),
          "utf8"
        );
      await beat();
      heartbeatTimer = setInterval(() => {
        void beat().catch((error: unknown) => {
          console.error(
            `[ludens] heartbeat write failed: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        });
      }, 5_000);
      heartbeatTimer.unref?.();
    }
    console.log(
      `[ludens] control plane listening on ${address.url} (data ${config.dataDir})`
    );
    if (config.requireToken) {
      console.log(`[ludens] console token file: ${config.tokenFile}`);
    }
    let closed = false;
    const runningApp = appInstance;
    const runningServer = server;
    return {
      config,
      app: runningApp,
      server: runningServer,
      url: address.url,
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer);
        }
        try {
          await runningServer.close();
        } finally {
          try {
            await runningApp.close();
          } finally {
            await audit.close();
          }
        }
      },
    };
  } catch (error) {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
    }
    await server?.close().catch(() => undefined);
    await app?.close().catch(() => undefined);
    await audit.close().catch(() => undefined);
    throw error;
  }
}

export function createShutdown(
  current: () => RunningControlPlane | undefined,
  exit: (code: number) => void
): (code: number) => Promise<void> {
  return async (code) => {
    await current()?.close().catch((error: unknown) => {
      console.error(`[ludens] shutdown failed: ${String(error)}`);
    });
    exit(code);
  };
}

export function createSignalHandlers(
  shutdown: (code: number) => void
): { readonly onInterrupt: () => void; readonly onTerminate: () => void } {
  return {
    onInterrupt: () => shutdown(0),
    onTerminate: () => shutdown(0),
  };
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(
      "usage: ludens serve --data <dir> --catalog <adapters.catalog.ts> [--host 127.0.0.1] [--port 7777] [--allow-remote] [--static <dir>] [--no-auth] [--no-recover] [--no-reclaim-lock] [--heartbeat-file <path>]"
    );
    return command === undefined ? 1 : 0;
  }
  if (command !== "serve") {
    console.error(`unknown command: ${command}`);
    return 1;
  }
  let running: RunningControlPlane | undefined;
  const shutdown = createShutdown(
    () => running,
    (code) => process.exit(code)
  );
  const handlers = createSignalHandlers((code) => {
    void shutdown(code);
  });
  process.once("SIGINT", handlers.onInterrupt);
  process.once("SIGTERM", handlers.onTerminate);
  try {
    running = await startControlPlane(parseServeArgs(rest));
    // Keep serving until a signal calls shutdown().
    await new Promise<void>(() => undefined);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isLockConflict(error)) {
      console.error(
        `[ludens] another process holds the deployment lock: ${message}`
      );
    } else {
      console.error(`[ludens] startup failed: ${message}`);
    }
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const code = await main(process.argv.slice(2));
  if (code !== 0) {
    process.exit(code);
  }
}

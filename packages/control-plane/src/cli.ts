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
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createAuditLog } from "@ludensagent/control-plane/audit";
import {
  createControlPlaneApp,
  type ControlPlaneApp,
} from "@ludensagent/control-plane/app";
import { loadOrCreateConsoleToken } from "@ludensagent/control-plane/auth";
import {
  ControlPlaneConfigError,
  loadControlPlaneConfig,
  type ControlPlaneConfig,
} from "@ludensagent/control-plane/config";
import {
  EXIT_FATAL_CRASH,
  parseDaemonArgs,
  parseSuperviseArgs,
  readDaemonStatus,
  restartDaemon,
  runSupervisor,
  startDaemon,
  stopDaemon,
  writeCrashRecordSync,
  type ChildIpcMessage,
  type SupervisorIpcMessage,
} from "@ludensagent/control-plane/daemon";
import {
  createControlPlaneServer,
  type ControlPlaneServer,
} from "@ludensagent/control-plane/server";
import { loadStartupPlugins } from "@ludensagent/control-plane/plugin-installer";

interface ServeOptions {
  readonly dataDir: string;
  readonly catalogPath?: string;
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
async function reclaimStaleLockFile(lockPath: string): Promise<boolean> {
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
    console.warn(`[ludens] removed stale registry lock (${lockPath}) for dead pid ${pid}`);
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

async function reclaimStaleRegistryLock(dataDir: string): Promise<boolean> {
  let reclaimed = await reclaimStaleLockFile(
    resolve(dataDir, "deployment", "registry.json.lock")
  );
  const sessionsDir = resolve(dataDir, "sessions");
  const entries = await readdir(sessionsDir, { withFileTypes: true }).catch(
    () => []
  );
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (
      await reclaimStaleLockFile(
        resolve(sessionsDir, entry.name, "skills", "registry.json.lock")
      )
    ) {
      reclaimed = true;
    }
  }
  return reclaimed;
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

/**
 * Resolves the default `ludens setup` data directory, decoupled from both the
 * installation directory and current working directory:
 *   1. `LUDENS_DATA_DIR` environment variable (supports leading `~`)
 *   2. `<homeDir>/.ludens`
 */
export function defaultSetupDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): string {
  const fromEnv = env.LUDENS_DATA_DIR?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    if (fromEnv === "~") {
      return homeDir;
    }
    if (fromEnv.startsWith("~/") || fromEnv.startsWith("~\\")) {
      return join(homeDir, fromEnv.slice(2));
    }
    return fromEnv;
  }
  return join(homeDir, ".ludens");
}

/**
 * Parses arguments for `ludens setup`: starts the local control plane with an
 * optional `--catalog` and local no-auth default so first-time users can
 * install adapters and configure models visually in `#/setup`.
 */
export function parseSetupArgs(
  argv: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv; readonly homeDir?: string }
): ServeOptions {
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
      name === "auth" ||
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
  const dataDir =
    values.get("data") ??
    defaultSetupDataDir(options?.env, options?.homeDir);
  const catalogPath = values.get("catalog");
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
    ...(catalogPath === undefined ? {} : { catalogPath }),
    ...(values.get("host") === undefined
      ? {}
      : { host: values.get("host")! }),
    ...(port === undefined ? {} : { port }),
    allowRemote: flags.has("allow-remote"),
    ...(values.get("static") === undefined
      ? {}
      : { staticDir: values.get("static")! }),
    requireToken: flags.has("auth") && !flags.has("no-auth"),
    ...(values.get("heartbeat-file") === undefined
      ? {}
      : { heartbeatFile: values.get("heartbeat-file")! }),
    recover: !flags.has("no-recover"),
    reclaimStaleLock: !flags.has("no-reclaim-lock"),
  };
}

async function loadCatalogModules(
  catalogPath: string
): Promise<readonly import("@ludensagent/composition/adapter-module").GameAdapterModule[]> {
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
  return modules as readonly import("@ludensagent/composition/adapter-module").GameAdapterModule[];
}

export interface RunningControlPlane {
  readonly config: ControlPlaneConfig;
  readonly app: ControlPlaneApp;
  readonly server: ControlPlaneServer;
  readonly url: string;
  close(): Promise<void>;
}

export async function defaultStaticDir(
  candidate?: string
): Promise<string | undefined> {
  const candidates =
    candidate !== undefined
      ? [candidate]
      : [
          ...(process.env.LUDENS_STATIC_DIR ? [process.env.LUDENS_STATIC_DIR] : []),
          resolve(import.meta.dirname, "../../../../web"),
          resolve(import.meta.dirname, "../../../apps/web/dist"),
        ];
  for (const dir of candidates) {
    if ((await stat(dir).catch(() => null))?.isDirectory()) {
      return dir;
    }
  }
  return undefined;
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
  const staticModules =
    options.catalogPath === undefined
      ? []
      : await loadCatalogModules(options.catalogPath);
  const startupPlugins = await loadStartupPlugins(config.dataDir);
  for (const warning of startupPlugins.warnings) {
    console.warn(`[ludens] ${warning}`);
  }
  const seenModuleIds = new Set(
    staticModules.map((mod) => mod.descriptor.moduleId)
  );
  const modules = [
    ...staticModules,
    ...startupPlugins.modules.filter(
      (mod) => !seenModuleIds.has(mod.descriptor.moduleId)
    ),
  ];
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
  let boundUrl = `http://${config.host}:${config.port}`;
  try {
    const appInstance = await createControlPlaneApp({
      config,
      modules,
      audit,
      listenUrl: () => boundUrl,
    });
    app = appInstance;
    const autoResume = options.recover !== false;
    const report = await appInstance.recoverSessions({ autoResume });
    for (const entry of report) {
      if (entry.error === undefined) {
        const verb = autoResume ? "recovered" : "reconciled";
        console.log(`[ludens] ${verb} ${entry.sessionKey} (${entry.phase})`);
      } else {
        console.error(
          `[ludens] failed to recover ${entry.sessionKey}: ${entry.error}`
        );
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
    boundUrl = address.url;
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

const FATAL_SHUTDOWN_HARD_TIMEOUT_MS = 5_000;

function sendParentIpc(message: ChildIpcMessage): void {
  if (typeof process.send === "function" && process.connected) {
    try {
      process.send(message);
    } catch {
      // Disconnected IPC channel must not mask the original event.
    }
  }
}

function classifyStartupError(
  error: unknown
): { readonly retryable: boolean; readonly code: string; readonly message: string } {
  const message = error instanceof Error ? error.message : String(error);
  if (isLockConflict(error)) {
    return { retryable: false, code: "storage_busy", message };
  }
  if (error instanceof ControlPlaneConfigError) {
    return { retryable: false, code: error.code, message };
  }
  if (
    /catalog .* must export/i.test(message) ||
    /Cannot find module/i.test(message) ||
    /ERR_MODULE_NOT_FOUND/i.test(message)
  ) {
    return { retryable: false, code: "catalog_invalid", message };
  }
  if (isErrno(error, "EADDRINUSE")) {
    return { retryable: false, code: "port_in_use", message };
  }
  return { retryable: true, code: "startup_failed", message };
}

export interface FatalErrorHandlersOptions {
  readonly dataDir: string;
  readonly startedAt?: number;
  readonly shutdown: (code: number) => Promise<void>;
  readonly exit: (code: number) => void;
  readonly sendIpc?: (message: ChildIpcMessage) => void;
  readonly clock?: () => number;
  readonly hardTimeoutMs?: number;
}

/**
 * Captures `uncaughtException` and `unhandledRejection` so the process writes
 * structured diagnostics to `last-crash.json`, notifies its supervisor via IPC,
 * attempts bounded graceful shutdown, and exits with `EXIT_FATAL_CRASH` (70).
 */
export function createFatalErrorHandlers(options: FatalErrorHandlersOptions): {
  readonly onUncaughtException: (error: unknown) => void;
  readonly onUnhandledRejection: (reason: unknown) => void;
} {
  const clock = options.clock ?? Date.now;
  const startedAt = options.startedAt ?? clock();
  const hardTimeoutMs =
    options.hardTimeoutMs ?? FATAL_SHUTDOWN_HARD_TIMEOUT_MS;
  const sendIpc = options.sendIpc ?? sendParentIpc;
  let handling = false;

  const handleFatal = (kind: string, error: unknown): void => {
    if (handling) {
      return;
    }
    handling = true;
    const now = clock();
    const message = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.name : undefined;
    const stack = error instanceof Error ? error.stack : undefined;
    console.error(`[ludens] fatal ${kind}: ${message}`);
    writeCrashRecordSync(options.dataDir, {
      at: now,
      pid: process.pid,
      kind,
      message,
      ...(name === undefined ? {} : { name }),
      ...(stack === undefined ? {} : { stack }),
      uptimeMs: Math.max(0, now - startedAt),
      exitCode: EXIT_FATAL_CRASH,
    });
    sendIpc({ type: "fatal_crash", kind, message });
    const hardTimer = setTimeout(() => {
      options.exit(EXIT_FATAL_CRASH);
    }, hardTimeoutMs);
    hardTimer.unref?.();
    void options
      .shutdown(EXIT_FATAL_CRASH)
      .catch(() => {
        options.exit(EXIT_FATAL_CRASH);
      })
      .finally(() => {
        clearTimeout(hardTimer);
      });
  };

  return {
    onUncaughtException: (error) => handleFatal("uncaughtException", error),
    onUnhandledRejection: (reason) => handleFatal("unhandledRejection", reason),
  };
}

export function createIpcMessageHandler(
  shutdown: (code: number) => void
): (message: unknown) => void {
  return (raw) => {
    if (typeof raw !== "object" || raw === null) {
      return;
    }
    const message = raw as Partial<SupervisorIpcMessage>;
    if (message.type === "shutdown") {
      const exitCode =
        typeof message.exitCode === "number" &&
        Number.isSafeInteger(message.exitCode)
          ? message.exitCode
          : 0;
      shutdown(exitCode);
    }
  };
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

const USAGE_TEXT = [
  "usage:",
  "  ludens setup [--data ~/.ludens] [--host 127.0.0.1] [--port 7777] [--catalog <adapters.catalog.ts>] [--static <dir>] [--auth]",
  "  ludens serve --data <dir> --catalog <adapters.catalog.ts> [--host 127.0.0.1] [--port 7777] [--allow-remote] [--static <dir>] [--no-auth] [--no-recover] [--no-reclaim-lock] [--heartbeat-file <path>]",
  "  ludens supervise --data <dir> --catalog <adapters.catalog.ts> [serve options...] [--stall-seconds 30] [--shutdown-grace-seconds 90] [--max-restarts 10] [--restart-window-seconds 300] [--log-file <path>]",
  "  ludens daemon <start|stop|restart|status> --data <dir> [supervise options...]",
].join("\n");

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE_TEXT);
    return command === undefined ? 1 : 0;
  }
  if (command === "supervise") {
    try {
      const options = parseSuperviseArgs(rest);
      parseServeArgs(options.serveArgs);
      return await runSupervisor(options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ludens] supervise failed: ${message}`);
      return 1;
    }
  }
  if (command === "daemon") {
    try {
      const parsed = parseDaemonArgs(rest);
      if (parsed.action === "start") {
        parseServeArgs(parsed.superviseOptions!.serveArgs);
        const status = await startDaemon(parsed.superviseOptions!, {
          ...(parsed.timeoutSeconds === undefined
            ? {}
            : { timeoutSeconds: parsed.timeoutSeconds }),
        });
        console.log(
          JSON.stringify(
            {
              status: "running",
              supervisorPid: status.record?.supervisorPid ?? null,
              childPid: status.record?.childPid ?? null,
              url: status.record?.url ?? null,
              logFile: status.record?.logFile ?? null,
            },
            null,
            2
          )
        );
        return 0;
      }
      if (parsed.action === "stop") {
        const status = await stopDaemon(parsed.dataDir, {
          ...(parsed.timeoutSeconds === undefined
            ? {}
            : { timeoutSeconds: parsed.timeoutSeconds }),
        });
        console.log(
          JSON.stringify(
            {
              status: status.running ? "running" : "stopped",
              supervisorAlive: status.supervisorAlive,
              childAlive: status.childAlive,
            },
            null,
            2
          )
        );
        return status.running ? 1 : 0;
      }
      if (parsed.action === "restart") {
        const status = await restartDaemon(parsed.dataDir, {
          ...(parsed.timeoutSeconds === undefined
            ? {}
            : { timeoutSeconds: parsed.timeoutSeconds }),
        });
        console.log(
          JSON.stringify(
            {
              status: "running",
              supervisorPid: status.record?.supervisorPid ?? null,
              childPid: status.record?.childPid ?? null,
              restartCount: status.record?.restartCount ?? 0,
              url: status.record?.url ?? null,
            },
            null,
            2
          )
        );
        return 0;
      }
      const status = await readDaemonStatus(parsed.dataDir);
      console.log(JSON.stringify(status, null, 2));
      return status.running ? 0 : 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ludens] daemon failed: ${message}`);
      return 1;
    }
  }
  if (command !== "serve" && command !== "setup") {
    console.error(`unknown command: ${command}`);
    return 1;
  }
  let serveOptions: ServeOptions;
  try {
    serveOptions =
      command === "setup" ? parseSetupArgs(rest) : parseServeArgs(rest);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendParentIpc({
      type: "startup_error",
      retryable: false,
      code: "invalid_args",
      message,
    });
    console.error(`[ludens] startup failed: ${message}`);
    return 1;
  }
  const startedAt = Date.now();
  let running: RunningControlPlane | undefined;
  let shutdownPromise: Promise<void> | undefined;
  const rawShutdown = createShutdown(
    () => running,
    (code) => process.exit(code)
  );
  const shutdown = (code: number): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }
    shutdownPromise = rawShutdown(code);
    return shutdownPromise;
  };
  const handlers = createSignalHandlers((code) => {
    void shutdown(code);
  });
  const ipcHandler = createIpcMessageHandler((code) => {
    void shutdown(code);
  });
  const fatalHandlers = createFatalErrorHandlers({
    dataDir: serveOptions.dataDir,
    startedAt,
    shutdown,
    exit: (code) => process.exit(code),
  });
  process.once("SIGINT", handlers.onInterrupt);
  process.once("SIGTERM", handlers.onTerminate);
  if (process.platform === "win32") {
    process.once("SIGBREAK", handlers.onTerminate);
  }
  process.on("message", ipcHandler);
  process.on("uncaughtException", fatalHandlers.onUncaughtException);
  process.on("unhandledRejection", fatalHandlers.onUnhandledRejection);
  try {
    running = await startControlPlane(serveOptions);
    sendParentIpc({
      type: "ready",
      url: running.url,
      pid: process.pid,
    });
    // Keep serving until a signal or supervisor IPC calls shutdown().
    await new Promise<void>(() => undefined);
    return 0;
  } catch (error) {
    process.off("SIGINT", handlers.onInterrupt);
    process.off("SIGTERM", handlers.onTerminate);
    if (process.platform === "win32") {
      process.off("SIGBREAK", handlers.onTerminate);
    }
    process.off("message", ipcHandler);
    process.off("uncaughtException", fatalHandlers.onUncaughtException);
    process.off("unhandledRejection", fatalHandlers.onUnhandledRejection);
    const classified = classifyStartupError(error);
    sendParentIpc({
      type: "startup_error",
      retryable: classified.retryable,
      code: classified.code,
      message: classified.message,
    });
    if (isLockConflict(error)) {
      console.error(
        `[ludens] another process holds the deployment lock: ${classified.message}`
      );
    } else {
      console.error(`[ludens] startup failed: ${classified.message}`);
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

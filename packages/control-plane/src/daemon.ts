/**
 * Process supervisor and background daemon manager for `ludens serve`.
 *
 * Provides two operator workflows on top of the control-plane CLI:
 * - `ludens supervise`: foreground supervisor that monitors the child process
 *   via exit status, IPC lifecycle messages, and heartbeat freshness, restarting
 *   after fatal crashes with exponential backoff and a crash-loop circuit breaker.
 * - `ludens daemon start|stop|restart|status`: detached background lifecycle
 *   management with log rotation and a cross-platform local control channel
 *   (UNIX domain socket on POSIX, named pipe on Windows) so graceful shutdown
 *   works reliably on every platform.
 *
 * This module owns process availability only; it never makes gameplay decisions.
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const EXIT_RESTART_REQUESTED = 75;
export const EXIT_FATAL_CRASH = 70;

export const DEFAULT_STALL_SECONDS = 30;
export const DEFAULT_SHUTDOWN_GRACE_SECONDS = 90;
export const DEFAULT_MAX_RESTARTS = 10;
export const DEFAULT_RESTART_WINDOW_SECONDS = 300;
export const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_MAX_BACKUPS = 3;
export const BASE_RESTART_DELAY_MS = 1_000;
export const MAX_RESTART_DELAY_MS = 30_000;
export const STABLE_UPTIME_MS = 60_000;

export const DAEMON_STATES = [
  "starting",
  "running",
  "restarting",
  "stopping",
  "stopped",
  "failed",
  "circuit_open",
] as const;

export type DaemonState = (typeof DAEMON_STATES)[number];
const DAEMON_STATE_SET: ReadonlySet<string> = new Set(DAEMON_STATES);

export interface CrashRecord {
  readonly at: number;
  readonly pid: number;
  readonly kind: string;
  readonly message: string;
  readonly name?: string;
  readonly stack?: string;
  readonly uptimeMs?: number;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

export interface HeartbeatRecord {
  readonly pid: number;
  readonly at: number;
}

export interface DaemonRecord {
  readonly supervisorPid: number;
  readonly childPid: number | null;
  readonly state: DaemonState;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly childStartedAt: number | null;
  readonly restartCount: number;
  readonly recentCrashTimestamps: readonly number[];
  readonly backoffMs: number;
  readonly url?: string;
  readonly heartbeatFile: string;
  readonly logFile?: string;
  readonly lastExitCode?: number | null;
  readonly lastSignal?: string | null;
  readonly lastError?: string;
  readonly lastCrash?: CrashRecord;
}

export interface DaemonStatusSnapshot {
  readonly running: boolean;
  readonly supervisorAlive: boolean;
  readonly childAlive: boolean;
  readonly record: DaemonRecord | null;
  readonly heartbeat: HeartbeatRecord | null;
  readonly lastCrash: CrashRecord | null;
  readonly staleHeartbeat: boolean;
}

export interface SupervisionHealthSummary {
  readonly supervised: boolean;
  readonly supervisorPid?: number;
  readonly restartCount: number;
  readonly lastCrashAt?: number;
  readonly lastCrashKind?: string;
}

export type ChildIpcMessage =
  | { readonly type: "ready"; readonly url: string; readonly pid: number }
  | {
      readonly type: "startup_error";
      readonly retryable: boolean;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly type: "fatal_crash";
      readonly kind: string;
      readonly message: string;
    };

export type SupervisorIpcMessage = {
  readonly type: "shutdown";
  readonly exitCode?: number;
  readonly reason?: string;
};

export interface SuperviseOptions {
  readonly dataDir: string;
  /** Arguments forwarded to `ludens serve` (excluding the `serve` verb). */
  readonly serveArgs: readonly string[];
  readonly heartbeatFile?: string;
  readonly stallSeconds?: number;
  readonly shutdownGraceSeconds?: number;
  /** Maximum restarts within `restartWindowSeconds`; 0 disables circuit breaking. */
  readonly maxRestarts?: number;
  readonly restartWindowSeconds?: number;
  readonly logFile?: string;
  readonly logMaxBytes?: number;
  readonly logMaxBackups?: number;
  readonly baseRestartDelayMs?: number;
  readonly maxRestartDelayMs?: number;
  readonly stableUptimeMs?: number;
  /** Custom child command for testing; defaults to `[process.execPath, ...execArgv, cliPath, "serve", ...]`. */
  readonly command?: readonly string[];
  readonly cliEntryPath?: string;
}

export interface DaemonPaths {
  readonly deploymentDir: string;
  readonly stateFile: string;
  readonly heartbeatFile: string;
  readonly crashFile: string;
  readonly logFile: string;
  readonly controlEndpoint: string;
}

export type DaemonAction = "start" | "stop" | "restart" | "status";

export interface ParsedDaemonArgs {
  readonly action: DaemonAction;
  readonly dataDir: string;
  readonly superviseOptions?: SuperviseOptions;
  readonly timeoutSeconds?: number;
}

export interface SupervisorDeps {
  readonly clock?: () => number;
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions
  ) => ChildProcess;
  readonly registerSignals?: (onShutdown: () => void) => () => void;
  readonly onOutput?: (stream: "stdout" | "stderr", text: string) => void;
}

const MAX_PID = 2 ** 31 - 1;
const CONTROL_TIMEOUT_MS = 5_000;
const HEARTBEAT_CHECK_INTERVAL_MS = 1_000;
const MAX_CRASH_TEXT_CHARS = 2_000;
const MAX_CRASH_STACK_CHARS = 4_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function isValidPid(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_PID
  );
}

/** Returns true when `pid` appears alive; EPERM counts as alive. */
export function isPidAlive(pid: number): boolean {
  if (!isValidPid(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, "ESRCH");
  }
}

export function controlEndpointFor(dataDir: string): string {
  const hash = createHash("sha256")
    .update(resolve(dataDir).toLowerCase())
    .digest("hex")
    .slice(0, 20);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\ludens-daemon-${hash}`;
  }
  return join(tmpdir(), `ludens-daemon-${hash}.sock`);
}

export function daemonPaths(dataDir: string): DaemonPaths {
  const resolved = resolve(dataDir);
  const deploymentDir = join(resolved, "deployment");
  return {
    deploymentDir,
    stateFile: join(deploymentDir, "daemon.json"),
    heartbeatFile: join(deploymentDir, "heartbeat.json"),
    crashFile: join(deploymentDir, "last-crash.json"),
    logFile: join(deploymentDir, "logs", "ludens.log"),
    controlEndpoint: controlEndpointFor(resolved),
  };
}

function sanitizeText(value: unknown, maxChars: number): string {
  const text = String(value ?? "").replace(/\r\n/g, "\n").trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/**
 * Persists fatal crash diagnostics synchronously so `uncaughtException` /
 * `unhandledRejection` handlers leave a durable record before exiting.
 */
export function writeCrashRecordSync(
  dataDir: string,
  record: CrashRecord
): void {
  const paths = daemonPaths(dataDir);
  const sanitized: CrashRecord = {
    at: record.at,
    pid: record.pid,
    kind: sanitizeText(record.kind, 64),
    message: sanitizeText(record.message, MAX_CRASH_TEXT_CHARS),
    ...(record.name === undefined
      ? {}
      : { name: sanitizeText(record.name, 128) }),
    ...(record.stack === undefined
      ? {}
      : { stack: sanitizeText(record.stack, MAX_CRASH_STACK_CHARS) }),
    ...(record.uptimeMs === undefined ? {} : { uptimeMs: record.uptimeMs }),
    ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    ...(record.signal === undefined ? {} : { signal: record.signal }),
  };
  try {
    mkdirSync(paths.deploymentDir, { recursive: true });
    const temp = `${paths.crashFile}.tmp-${process.pid}-${randomUUID()}`;
    writeFileSync(temp, JSON.stringify(sanitized, null, 2), "utf8");
    renameSync(temp, paths.crashFile);
  } catch {
    // Best-effort crash recording must never throw inside a fatal handler.
  }
}

async function readJsonSafe(path: string): Promise<unknown | null> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temp, JSON.stringify(value, null, 2), "utf8");
  try {
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function parseCrashRecord(raw: unknown): CrashRecord | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw["at"] !== "number" ||
    !Number.isFinite(raw["at"]) ||
    typeof raw["pid"] !== "number" ||
    typeof raw["kind"] !== "string" ||
    typeof raw["message"] !== "string"
  ) {
    return null;
  }
  return {
    at: raw["at"],
    pid: raw["pid"],
    kind: raw["kind"],
    message: raw["message"],
    ...(typeof raw["name"] === "string" ? { name: raw["name"] } : {}),
    ...(typeof raw["stack"] === "string" ? { stack: raw["stack"] } : {}),
    ...(typeof raw["uptimeMs"] === "number"
      ? { uptimeMs: raw["uptimeMs"] }
      : {}),
    ...(raw["exitCode"] === null || typeof raw["exitCode"] === "number"
      ? { exitCode: raw["exitCode"] }
      : {}),
    ...(raw["signal"] === null || typeof raw["signal"] === "string"
      ? { signal: raw["signal"] }
      : {}),
  };
}

function parseHeartbeatRecord(raw: unknown): HeartbeatRecord | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw["pid"] !== "number" ||
    typeof raw["at"] !== "number" ||
    !Number.isFinite(raw["at"])
  ) {
    return null;
  }
  return { pid: raw["pid"], at: raw["at"] };
}

function parseDaemonRecord(raw: unknown): DaemonRecord | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    !isValidPid(raw["supervisorPid"]) ||
    typeof raw["state"] !== "string" ||
    !DAEMON_STATE_SET.has(raw["state"]) ||
    typeof raw["startedAt"] !== "number" ||
    typeof raw["updatedAt"] !== "number" ||
    typeof raw["restartCount"] !== "number" ||
    typeof raw["backoffMs"] !== "number" ||
    typeof raw["heartbeatFile"] !== "string"
  ) {
    return null;
  }
  const childPid =
    raw["childPid"] === null || isValidPid(raw["childPid"])
      ? raw["childPid"]
      : null;
  const childStartedAt =
    raw["childStartedAt"] === null || typeof raw["childStartedAt"] === "number"
      ? raw["childStartedAt"]
      : null;
  const recentCrashTimestamps = Array.isArray(raw["recentCrashTimestamps"])
    ? raw["recentCrashTimestamps"].filter(
        (entry): entry is number =>
          typeof entry === "number" && Number.isFinite(entry)
      )
    : [];
  const lastCrash = parseCrashRecord(raw["lastCrash"]);
  return {
    supervisorPid: raw["supervisorPid"],
    childPid,
    state: raw["state"] as DaemonState,
    startedAt: raw["startedAt"],
    updatedAt: raw["updatedAt"],
    childStartedAt,
    restartCount: raw["restartCount"],
    recentCrashTimestamps,
    backoffMs: raw["backoffMs"],
    ...(typeof raw["url"] === "string" ? { url: raw["url"] } : {}),
    heartbeatFile: raw["heartbeatFile"],
    ...(typeof raw["logFile"] === "string" ? { logFile: raw["logFile"] } : {}),
    ...(raw["lastExitCode"] === null || typeof raw["lastExitCode"] === "number"
      ? { lastExitCode: raw["lastExitCode"] }
      : {}),
    ...(raw["lastSignal"] === null || typeof raw["lastSignal"] === "string"
      ? { lastSignal: raw["lastSignal"] }
      : {}),
    ...(typeof raw["lastError"] === "string"
      ? { lastError: raw["lastError"] }
      : {}),
    ...(lastCrash === null ? {} : { lastCrash }),
  };
}

export async function readCrashRecord(
  dataDir: string
): Promise<CrashRecord | null> {
  return parseCrashRecord(await readJsonSafe(daemonPaths(dataDir).crashFile));
}

export async function readDaemonStatus(
  dataDir: string,
  options: { readonly stallSeconds?: number; readonly clock?: () => number } = {}
): Promise<DaemonStatusSnapshot> {
  const paths = daemonPaths(dataDir);
  const now = (options.clock ?? Date.now)();
  const record = parseDaemonRecord(await readJsonSafe(paths.stateFile));
  const heartbeatPath = record?.heartbeatFile ?? paths.heartbeatFile;
  const heartbeat = parseHeartbeatRecord(await readJsonSafe(heartbeatPath));
  const lastCrash =
    parseCrashRecord(await readJsonSafe(paths.crashFile)) ??
    record?.lastCrash ??
    null;
  const supervisorAlive =
    record !== null && isPidAlive(record.supervisorPid);
  const childAlive =
    record !== null &&
    record.childPid !== null &&
    isPidAlive(record.childPid);
  const stallMs = (options.stallSeconds ?? DEFAULT_STALL_SECONDS) * 1_000;
  const staleHeartbeat =
    childAlive &&
    heartbeat !== null &&
    now - heartbeat.at > stallMs;
  return {
    running: supervisorAlive && childAlive,
    supervisorAlive,
    childAlive,
    record,
    heartbeat,
    lastCrash,
    staleHeartbeat,
  };
}

export async function readSupervisionHealthSummary(
  dataDir: string
): Promise<SupervisionHealthSummary | null> {
  const supervisedEnv = process.env["LUDENS_SUPERVISED"] === "1";
  const status = await readDaemonStatus(dataDir);
  if (!supervisedEnv && !status.supervisorAlive && status.lastCrash === null) {
    return null;
  }
  return {
    supervised: supervisedEnv || status.supervisorAlive,
    ...(status.supervisorAlive && status.record !== null
      ? { supervisorPid: status.record.supervisorPid }
      : {}),
    restartCount: status.record?.restartCount ?? 0,
    ...(status.lastCrash === null
      ? {}
      : {
          lastCrashAt: status.lastCrash.at,
          lastCrashKind: status.lastCrash.kind,
        }),
  };
}

function parsePositiveNumber(raw: string | undefined, flag: string): number {
  const value = Number(raw);
  if (raw === undefined || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${flag} must be a positive number`);
  }
  return value;
}

function parseNonNegativeInteger(
  raw: string | undefined,
  flag: string
): number {
  const value = Number(raw);
  if (
    raw === undefined ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  return value;
}

const SUPERVISOR_VALUE_FLAGS = new Set([
  "stall-seconds",
  "shutdown-grace-seconds",
  "max-restarts",
  "restart-window-seconds",
  "log-file",
  "log-max-bytes",
  "log-max-backups",
]);

const SERVE_BOOLEAN_FLAGS = new Set([
  "no-auth",
  "no-recover",
  "allow-remote",
  "no-reclaim-lock",
]);

/**
 * Parses `ludens supervise` arguments: extracts supervisor-owned options while
 * preserving the remaining `serve` flags for the child process.
 */
export function parseSuperviseArgs(
  argv: readonly string[]
): SuperviseOptions {
  const supervisorValues = new Map<string, string>();
  const serveArgs: string[] = [];
  let dataDir: string | undefined;
  let hasCatalog = false;
  let heartbeatFile: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const [name, inline] = arg.slice(2).split("=", 2);
    if (name === undefined || name.length === 0) {
      throw new Error(`invalid option: ${arg}`);
    }
    if (SUPERVISOR_VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`--${name} requires a value`);
      }
      if (inline === undefined) {
        index += 1;
      }
      supervisorValues.set(name, value);
      continue;
    }
    if (SERVE_BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) {
        throw new Error(`--${name} does not take a value`);
      }
      serveArgs.push(arg);
      continue;
    }
    const value = inline ?? argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${name} requires a value`);
    }
    if (inline === undefined) {
      index += 1;
    }
    if (name === "data") {
      dataDir = value;
      serveArgs.push("--data", value);
      continue;
    }
    if (name === "catalog") {
      hasCatalog = true;
      serveArgs.push("--catalog", value);
      continue;
    }
    if (name === "heartbeat-file") {
      heartbeatFile = value;
      continue;
    }
    serveArgs.push(`--${name}`, value);
  }

  if (dataDir === undefined) {
    throw new Error("--data is required");
  }
  if (!hasCatalog) {
    throw new Error("--catalog is required");
  }

  const stallRaw = supervisorValues.get("stall-seconds");
  const graceRaw = supervisorValues.get("shutdown-grace-seconds");
  const maxRestartsRaw = supervisorValues.get("max-restarts");
  const windowRaw = supervisorValues.get("restart-window-seconds");
  const logFile = supervisorValues.get("log-file");
  const logMaxBytesRaw = supervisorValues.get("log-max-bytes");
  const logMaxBackupsRaw = supervisorValues.get("log-max-backups");

  return {
    dataDir,
    serveArgs,
    ...(heartbeatFile === undefined ? {} : { heartbeatFile }),
    ...(stallRaw === undefined
      ? {}
      : { stallSeconds: parsePositiveNumber(stallRaw, "--stall-seconds") }),
    ...(graceRaw === undefined
      ? {}
      : {
          shutdownGraceSeconds: parsePositiveNumber(
            graceRaw,
            "--shutdown-grace-seconds"
          ),
        }),
    ...(maxRestartsRaw === undefined
      ? {}
      : {
          maxRestarts: parseNonNegativeInteger(
            maxRestartsRaw,
            "--max-restarts"
          ),
        }),
    ...(windowRaw === undefined
      ? {}
      : {
          restartWindowSeconds: parsePositiveNumber(
            windowRaw,
            "--restart-window-seconds"
          ),
        }),
    ...(logFile === undefined ? {} : { logFile }),
    ...(logMaxBytesRaw === undefined
      ? {}
      : {
          logMaxBytes: parsePositiveNumber(logMaxBytesRaw, "--log-max-bytes"),
        }),
    ...(logMaxBackupsRaw === undefined
      ? {}
      : {
          logMaxBackups: parseNonNegativeInteger(
            logMaxBackupsRaw,
            "--log-max-backups"
          ),
        }),
  };
}

export function parseDaemonArgs(argv: readonly string[]): ParsedDaemonArgs {
  const [action, ...rest] = argv;
  if (
    action !== "start" &&
    action !== "stop" &&
    action !== "restart" &&
    action !== "status"
  ) {
    throw new Error(
      `unknown daemon action: ${action ?? "(missing)"}; expected start, stop, restart, or status`
    );
  }
  if (action === "start") {
    const filtered: string[] = [];
    let timeoutSeconds: number | undefined;
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index]!;
      if (arg === "--timeout-seconds" || arg.startsWith("--timeout-seconds=")) {
        const inline = arg.includes("=") ? arg.split("=", 2)[1] : undefined;
        const value = inline ?? rest[index + 1];
        timeoutSeconds = parsePositiveNumber(value, "--timeout-seconds");
        if (inline === undefined) {
          index += 1;
        }
        continue;
      }
      filtered.push(arg);
    }
    const superviseOptions = parseSuperviseArgs(filtered);
    return {
      action,
      dataDir: superviseOptions.dataDir,
      superviseOptions,
      ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    };
  }
  let dataDir: string | undefined;
  let timeoutSeconds: number | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (!arg.startsWith("--")) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const [name, inline] = arg.slice(2).split("=", 2);
    const value = inline ?? rest[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`--${name ?? ""} requires a value`);
    }
    if (inline === undefined) {
      index += 1;
    }
    if (name === "data") {
      dataDir = value;
      continue;
    }
    if (name === "timeout-seconds") {
      timeoutSeconds = parsePositiveNumber(value, "--timeout-seconds");
      continue;
    }
    throw new Error(`unknown option for daemon ${action}: --${name}`);
  }
  if (dataDir === undefined) {
    throw new Error("--data is required");
  }
  return {
    action,
    dataDir,
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
  };
}

interface RotatingLogWriter {
  write(chunk: string): void;
  flush(): Promise<void>;
}

function createRotatingLogWriter(
  logFile: string,
  maxBytes: number,
  maxBackups: number
): RotatingLogWriter {
  let queue = Promise.resolve();

  const rotateIfNeeded = async (): Promise<void> => {
    const info = await stat(logFile).catch(() => null);
    if (info === null || info.size < maxBytes) {
      return;
    }
    if (maxBackups === 0) {
      await rm(logFile, { force: true }).catch(() => undefined);
      return;
    }
    await rm(`${logFile}.${maxBackups}`, { force: true }).catch(() => undefined);
    for (let idx = maxBackups - 1; idx >= 1; idx -= 1) {
      await rename(`${logFile}.${idx}`, `${logFile}.${idx + 1}`).catch(
        () => undefined
      );
    }
    await rename(logFile, `${logFile}.1`).catch(() => undefined);
  };

  return {
    write(chunk) {
      queue = queue
        .then(async () => {
          await mkdir(dirname(logFile), { recursive: true });
          await rotateIfNeeded();
          await appendFile(logFile, chunk, "utf8");
        })
        .catch(() => undefined);
    },
    flush() {
      return queue;
    },
  };
}

interface ControlRequest {
  readonly command: "stop" | "restart" | "status";
}

interface ControlResponse {
  readonly ok: boolean;
  readonly status?: DaemonRecord;
  readonly error?: string;
}

async function sendControlCommand(
  endpoint: string,
  request: ControlRequest,
  timeoutMs = CONTROL_TIMEOUT_MS
): Promise<ControlResponse | null> {
  return new Promise((resolveResponse) => {
    let settled = false;
    const done = (value: ControlResponse | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveResponse(value);
    };
    const socket = createConnection(endpoint);
    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref?.();
    let buffer = "";
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      const line = buffer.slice(0, newline);
      try {
        done(JSON.parse(line) as ControlResponse);
      } catch {
        done(null);
      }
    });
    socket.on("error", () => done(null));
    socket.on("close", () => done(null));
  });
}

async function openControlServer(
  endpoint: string,
  handle: (request: ControlRequest) => Promise<ControlResponse> | ControlResponse
): Promise<Server> {
  if (process.platform !== "win32") {
    await rm(endpoint, { force: true }).catch(() => undefined);
  }
  const server = createServer((socket: Socket) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      const line = buffer.slice(0, newline);
      void (async () => {
        let response: ControlResponse;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (
            !isRecord(parsed) ||
            (parsed["command"] !== "stop" &&
              parsed["command"] !== "restart" &&
              parsed["command"] !== "status")
          ) {
            response = { ok: false, error: "invalid_command" };
          } else {
            response = await handle({
              command: parsed["command"] as ControlRequest["command"],
            });
          }
        } catch (error) {
          response = {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (!socket.destroyed) {
          socket.end(`${JSON.stringify(response)}\n`);
        }
      })();
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });
  return server;
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number
): Promise<boolean> {
  return new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit(true);
      return;
    }
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolveExit(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = (): void => {
      clearTimeout(timer);
      resolveExit(true);
    };
    child.once("exit", onExit);
  });
}

function defaultCliEntryPath(): string {
  return resolve(
    import.meta.dirname,
    import.meta.url.endsWith(".ts") ? "cli.ts" : "cli.js"
  );
}

function isChildIpcMessage(value: unknown): value is ChildIpcMessage {
  if (!isRecord(value) || typeof value["type"] !== "string") {
    return false;
  }
  if (
    value["type"] === "ready" &&
    typeof value["url"] === "string" &&
    typeof value["pid"] === "number"
  ) {
    return true;
  }
  if (
    value["type"] === "startup_error" &&
    typeof value["retryable"] === "boolean" &&
    typeof value["code"] === "string" &&
    typeof value["message"] === "string"
  ) {
    return true;
  }
  if (
    value["type"] === "fatal_crash" &&
    typeof value["kind"] === "string" &&
    typeof value["message"] === "string"
  ) {
    return true;
  }
  return false;
}

/**
 * Runs the foreground supervisor loop until the child exits cleanly (0),
 * hits a non-retryable startup error, trips the crash-loop circuit breaker,
 * or receives an operator stop request.
 */
export async function runSupervisor(
  options: SuperviseOptions,
  deps: SupervisorDeps = {}
): Promise<number> {
  const clock = deps.clock ?? Date.now;
  const spawnChild = deps.spawn ?? spawn;
  const paths = daemonPaths(options.dataDir);
  const heartbeatFile = resolve(options.heartbeatFile ?? paths.heartbeatFile);
  const stallSeconds = options.stallSeconds ?? DEFAULT_STALL_SECONDS;
  const shutdownGraceMs =
    (options.shutdownGraceSeconds ?? DEFAULT_SHUTDOWN_GRACE_SECONDS) * 1_000;
  const maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
  const restartWindowMs =
    (options.restartWindowSeconds ?? DEFAULT_RESTART_WINDOW_SECONDS) * 1_000;
  const baseRestartDelayMs =
    options.baseRestartDelayMs ?? BASE_RESTART_DELAY_MS;
  const maxRestartDelayMs = options.maxRestartDelayMs ?? MAX_RESTART_DELAY_MS;
  const stableUptimeMs = options.stableUptimeMs ?? STABLE_UPTIME_MS;

  const existing = await readDaemonStatus(options.dataDir, { clock });
  if (
    existing.supervisorAlive &&
    existing.record !== null &&
    existing.record.supervisorPid !== process.pid
  ) {
    throw new Error(
      `another supervisor (pid ${existing.record.supervisorPid}) is already active for ${resolve(options.dataDir)}`
    );
  }

  const logWriter =
    options.logFile === undefined
      ? undefined
      : createRotatingLogWriter(
          resolve(options.logFile),
          options.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES,
          options.logMaxBackups ?? DEFAULT_LOG_MAX_BACKUPS
        );

  const emit = (stream: "stdout" | "stderr", line: string): void => {
    if (logWriter !== undefined) {
      logWriter.write(line);
      return;
    }
    if (deps.onOutput !== undefined) {
      deps.onOutput(stream, line);
      return;
    }
    if (stream === "stdout") {
      process.stdout.write(line);
    } else {
      process.stderr.write(line);
    }
  };

  const logSupervisor = (message: string): void => {
    emit(
      "stderr",
      `[${new Date(clock()).toISOString()}] [ludens:supervisor] ${message}\n`
    );
  };

  const startedAt = clock();
  let child: ChildProcess | undefined;
  let stopping = false;
  let restarting = false;
  let manualRestart = false;
  let nonRetryableStartupError: string | undefined;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let childStartedAt: number | null = null;
  let restartDelayMs = baseRestartDelayMs;
  let restartCount = 0;
  let recentCrashTimestamps: number[] = [];
  let currentUrl: string | undefined;
  let lastExitCode: number | null | undefined;
  let lastSignal: string | null | undefined;
  let lastError: string | undefined;
  let lastCrash: CrashRecord | undefined;
  let state: DaemonState = "starting";
  let stateWriteQueue = Promise.resolve();

  const snapshotRecord = (): DaemonRecord => ({
    supervisorPid: process.pid,
    childPid:
      child !== undefined &&
      child.exitCode === null &&
      child.signalCode === null &&
      typeof child.pid === "number"
        ? child.pid
        : null,
    state,
    startedAt,
    updatedAt: clock(),
    childStartedAt,
    restartCount,
    recentCrashTimestamps: [...recentCrashTimestamps],
    backoffMs: restartDelayMs,
    ...(currentUrl === undefined ? {} : { url: currentUrl }),
    heartbeatFile,
    ...(options.logFile === undefined
      ? {}
      : { logFile: resolve(options.logFile) }),
    ...(lastExitCode === undefined ? {} : { lastExitCode }),
    ...(lastSignal === undefined ? {} : { lastSignal }),
    ...(lastError === undefined ? {} : { lastError }),
    ...(lastCrash === undefined ? {} : { lastCrash }),
  });

  const persistState = (): Promise<void> => {
    const record = snapshotRecord();
    stateWriteQueue = stateWriteQueue
      .then(() => writeJsonAtomic(paths.stateFile, record))
      .catch(() => undefined);
    return stateWriteQueue;
  };

  const childExited = (): boolean =>
    child === undefined ||
    child.exitCode !== null ||
    child.signalCode !== null;

  const stopChild = async (reason: string): Promise<void> => {
    const target = child;
    if (target === undefined || childExited()) {
      return;
    }
    let ipcSent = false;
    if (target.connected && typeof target.send === "function") {
      try {
        const message: SupervisorIpcMessage = {
          type: "shutdown",
          exitCode: 0,
          reason,
        };
        target.send(message);
        ipcSent = true;
      } catch {
        ipcSent = false;
      }
    }
    if (ipcSent) {
      if (await waitForChildExit(target, shutdownGraceMs)) {
        return;
      }
    } else {
      try {
        target.kill("SIGTERM");
      } catch {
        // Child may already be gone.
      }
      const termWaitMs =
        process.platform === "win32"
          ? Math.min(shutdownGraceMs, 5_000)
          : shutdownGraceMs;
      if (await waitForChildExit(target, termWaitMs)) {
        return;
      }
    }
    logSupervisor(
      `child pid ${String(target.pid)} did not exit after graceful stop (${reason}); sending SIGKILL`
    );
    try {
      target.kill("SIGKILL");
    } catch {
      // Ignore kill errors on already-terminated processes.
    }
    await waitForChildExit(target, Math.min(shutdownGraceMs, 10_000));
  };

  let finishSupervisor!: (exitCode: number) => void;
  const done = new Promise<number>((resolveDone) => {
    finishSupervisor = resolveDone;
  });

  let finished = false;
  const complete = (exitCode: number): void => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(restartTimer);
    clearInterval(heartbeatTimer);
    finishSupervisor(exitCode);
  };

  const shutdownAll = async (reason: string): Promise<void> => {
    if (stopping) {
      return;
    }
    stopping = true;
    state = "stopping";
    clearTimeout(restartTimer);
    clearInterval(heartbeatTimer);
    await persistState();
    await stopChild(reason);
    state = "stopped";
    await persistState();
    complete(0);
  };

  const requestRestart = async (
    reason: string,
    operatorInitiated = false
  ): Promise<void> => {
    if (stopping || restarting) {
      return;
    }
    if (childExited()) {
      return;
    }
    restarting = true;
    manualRestart = operatorInitiated;
    state = "restarting";
    lastError = reason;
    logSupervisor(`${reason}; restarting child`);
    await persistState();
    await stopChild(reason);
  };

  const buildCommand = (): readonly string[] => {
    if (options.command !== undefined && options.command.length > 0) {
      return options.command;
    }
    const cliPath = options.cliEntryPath ?? defaultCliEntryPath();
    return [
      process.execPath,
      ...process.execArgv,
      cliPath,
      "serve",
      ...options.serveArgs,
      "--heartbeat-file",
      heartbeatFile,
    ];
  };

  const scheduleRestart = (
    reason: string,
    countAsCrash = true
  ): void => {
    if (stopping) {
      return;
    }
    if (countAsCrash) {
      const now = clock();
      recentCrashTimestamps = recentCrashTimestamps.filter(
        (timestamp) => now - timestamp <= restartWindowMs
      );
      recentCrashTimestamps.push(now);
      if (maxRestarts > 0 && recentCrashTimestamps.length > maxRestarts) {
        state = "circuit_open";
        lastError = `crash-loop circuit breaker tripped (${recentCrashTimestamps.length} restarts within ${Math.round(restartWindowMs / 1_000)}s; last: ${reason})`;
        logSupervisor(lastError);
        void persistState().then(() => complete(1));
        return;
      }
    }
    restartCount += 1;
    const delay = countAsCrash ? restartDelayMs : baseRestartDelayMs;
    if (countAsCrash) {
      restartDelayMs = Math.min(restartDelayMs * 2, maxRestartDelayMs);
    }
    state = "restarting";
    lastError = reason;
    logSupervisor(
      `scheduling restart #${restartCount} in ${delay}ms (${reason})`
    );
    void persistState();
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      if (!stopping) {
        startChild();
      }
    }, delay);
  };

  const startChild = (): void => {
    const command = buildCommand();
    nonRetryableStartupError = undefined;
    currentUrl = undefined;
    childStartedAt = clock();
    state = "starting";
    const pipeOutput = logWriter !== undefined || deps.onOutput !== undefined;
    const spawned = spawnChild(command[0]!, [...command.slice(1)], {
      stdio: pipeOutput
        ? ["ignore", "pipe", "pipe", "ipc"]
        : ["ignore", "inherit", "inherit", "ipc"],
      env: {
        ...process.env,
        LUDENS_SUPERVISED: "1",
        LUDENS_SUPERVISOR_PID: String(process.pid),
      },
      windowsHide: true,
    });
    child = spawned;
    void persistState();

    if (pipeOutput) {
      spawned.stdout?.on("data", (chunk: Buffer) => {
        emit("stdout", chunk.toString("utf8"));
      });
      spawned.stderr?.on("data", (chunk: Buffer) => {
        emit("stderr", chunk.toString("utf8"));
      });
    }

    spawned.on("message", (raw: unknown) => {
      if (!isChildIpcMessage(raw)) {
        return;
      }
      if (raw.type === "ready") {
        currentUrl = raw.url;
        state = "running";
        lastError = undefined;
        logSupervisor(`child pid ${raw.pid} ready at ${raw.url}`);
        void persistState();
        return;
      }
      if (raw.type === "startup_error") {
        lastError = `${raw.code}: ${raw.message}`;
        if (!raw.retryable) {
          nonRetryableStartupError = lastError;
        }
        logSupervisor(
          `child startup error (${raw.retryable ? "retryable" : "non-retryable"}): ${lastError}`
        );
        void persistState();
        return;
      }
      if (raw.type === "fatal_crash") {
        lastCrash = {
          at: clock(),
          pid: spawned.pid ?? 0,
          kind: raw.kind,
          message: raw.message,
          uptimeMs:
            childStartedAt === null ? 0 : Math.max(0, clock() - childStartedAt),
        };
        lastError = `${raw.kind}: ${raw.message}`;
        logSupervisor(`child reported fatal crash: ${lastError}`);
        void persistState();
      }
    });

    spawned.on("error", (error: Error) => {
      if (stopping || child !== spawned) {
        return;
      }
      lastError = error.message;
      logSupervisor(`failed to spawn child: ${error.message}`);
      state = "failed";
      void persistState().then(() => complete(1));
    });

    spawned.on("exit", (code, signal) => {
      if (child === spawned) {
        lastExitCode = code;
        lastSignal = signal;
      }
      if (stopping) {
        return;
      }
      const uptimeMs =
        childStartedAt === null ? 0 : Math.max(0, clock() - childStartedAt);
      if (uptimeMs >= stableUptimeMs) {
        restartDelayMs = baseRestartDelayMs;
        recentCrashTimestamps = [];
      }
      if (restarting) {
        const operatorInitiated = manualRestart;
        restarting = false;
        manualRestart = false;
        scheduleRestart(lastError ?? "restart requested", !operatorInitiated);
        return;
      }
      if (nonRetryableStartupError !== undefined) {
        state = "failed";
        lastError = nonRetryableStartupError;
        logSupervisor(
          `stopping supervisor after non-retryable startup error: ${nonRetryableStartupError}`
        );
        void persistState().then(() => complete(1));
        return;
      }
      if (signal !== null || code !== 0) {
        const reason =
          code === EXIT_RESTART_REQUESTED
            ? "child requested restart (exit 75)"
            : signal !== null
              ? `child terminated by signal ${signal}`
              : `child exited with code ${String(code)}`;
        if (code !== EXIT_RESTART_REQUESTED) {
          lastCrash = {
            ...(lastCrash !== undefined &&
            childStartedAt !== null &&
            lastCrash.at >= childStartedAt
              ? lastCrash
              : {
                  at: clock(),
                  pid: spawned.pid ?? 0,
                  kind: signal !== null ? "signal" : "exit",
                  message: reason,
                }),
            uptimeMs,
            exitCode: code,
            signal,
          };
        }
        scheduleRestart(reason);
        return;
      }
      state = "stopped";
      logSupervisor("child exited cleanly with code 0; stopping supervisor");
      void persistState().then(() => complete(0));
    });
  };

  const checkHeartbeat = async (): Promise<void> => {
    if (stopping || restarting || childExited()) {
      return;
    }
    const stallMs = stallSeconds * 1_000;
    if (childStartedAt === null || clock() - childStartedAt <= stallMs) {
      return;
    }
    try {
      const info = await stat(heartbeatFile);
      const ageMs = clock() - info.mtimeMs;
      if (ageMs > stallMs) {
        await requestRestart(
          `heartbeat stale for ${Math.round(ageMs / 1_000)}s`
        );
      }
    } catch {
      await requestRestart("heartbeat file missing");
    }
  };

  const controlServer = await openControlServer(
    paths.controlEndpoint,
    async (request) => {
      if (request.command === "status") {
        return { ok: true, status: snapshotRecord() };
      }
      if (request.command === "stop") {
        void shutdownAll("daemon stop requested");
        return { ok: true, status: snapshotRecord() };
      }
      if (request.command === "restart") {
        void requestRestart("daemon restart requested", true);
        return { ok: true, status: snapshotRecord() };
      }
      return { ok: false, error: "unsupported_command" };
    }
  );

  const unregisterSignals =
    deps.registerSignals !== undefined
      ? deps.registerSignals(() => {
          void shutdownAll("signal received");
        })
      : (() => {
          const onSignal = (): void => {
            void shutdownAll("signal received");
          };
          process.once("SIGINT", onSignal);
          process.once("SIGTERM", onSignal);
          if (process.platform === "win32") {
            process.once("SIGBREAK", onSignal);
          }
          return () => {
            process.off("SIGINT", onSignal);
            process.off("SIGTERM", onSignal);
            if (process.platform === "win32") {
              process.off("SIGBREAK", onSignal);
            }
          };
        })();

  startChild();
  heartbeatTimer = setInterval(() => {
    void checkHeartbeat();
  }, HEARTBEAT_CHECK_INTERVAL_MS);
  heartbeatTimer.unref?.();

  const exitCode = await done;
  unregisterSignals();
  await new Promise<void>((resolveClose) => {
    controlServer.close(() => resolveClose());
  });
  if (process.platform !== "win32") {
    await rm(paths.controlEndpoint, { force: true }).catch(() => undefined);
  }
  await stateWriteQueue;
  await logWriter?.flush();
  return exitCode;
}

function buildSuperviseArgv(options: SuperviseOptions): string[] {
  const args: string[] = [...options.serveArgs];
  if (options.heartbeatFile !== undefined) {
    args.push("--heartbeat-file", options.heartbeatFile);
  }
  if (options.stallSeconds !== undefined) {
    args.push("--stall-seconds", String(options.stallSeconds));
  }
  if (options.shutdownGraceSeconds !== undefined) {
    args.push("--shutdown-grace-seconds", String(options.shutdownGraceSeconds));
  }
  if (options.maxRestarts !== undefined) {
    args.push("--max-restarts", String(options.maxRestarts));
  }
  if (options.restartWindowSeconds !== undefined) {
    args.push("--restart-window-seconds", String(options.restartWindowSeconds));
  }
  const logFile = options.logFile ?? daemonPaths(options.dataDir).logFile;
  args.push("--log-file", logFile);
  if (options.logMaxBytes !== undefined) {
    args.push("--log-max-bytes", String(options.logMaxBytes));
  }
  if (options.logMaxBackups !== undefined) {
    args.push("--log-max-backups", String(options.logMaxBackups));
  }
  return args;
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

/**
 * Starts a detached background supervisor process (`ludens supervise`) and waits
 * until the child control plane reports ready or fails startup.
 */
export async function startDaemon(
  options: SuperviseOptions,
  waitOptions: { readonly timeoutSeconds?: number } = {}
): Promise<DaemonStatusSnapshot> {
  const existing = await readDaemonStatus(options.dataDir);
  if (existing.supervisorAlive) {
    throw new Error(
      `daemon is already running (supervisor pid ${existing.record?.supervisorPid}, child pid ${existing.record?.childPid ?? "starting"})`
    );
  }
  const paths = daemonPaths(options.dataDir);
  await mkdir(dirname(options.logFile ?? paths.logFile), { recursive: true });
  const cliPath = options.cliEntryPath ?? defaultCliEntryPath();
  const superviseArgv = buildSuperviseArgv(options);
  const startedAt = Date.now();
  const detached = spawn(
    process.execPath,
    [...process.execArgv, cliPath, "supervise", ...superviseArgv],
    {
      detached: true,
      stdio: "ignore",
      env: process.env,
      windowsHide: true,
    }
  );
  detached.unref();
  const supervisorPid = detached.pid;
  const timeoutMs = (waitOptions.timeoutSeconds ?? 30) * 1_000;
  const deadline = startedAt + timeoutMs;

  while (Date.now() < deadline) {
    const status = await readDaemonStatus(options.dataDir);
    if (
      status.record !== null &&
      (supervisorPid === undefined ||
        status.record.supervisorPid === supervisorPid)
    ) {
      if (status.record.state === "running" && status.childAlive) {
        return status;
      }
      if (
        status.record.state === "failed" ||
        status.record.state === "circuit_open" ||
        status.record.state === "stopped"
      ) {
        throw new Error(
          `daemon failed to start (${status.record.state}): ${status.record.lastError ?? "check daemon log"}`
        );
      }
    }
    if (supervisorPid !== undefined && !isPidAlive(supervisorPid)) {
      const latest = await readDaemonStatus(options.dataDir);
      throw new Error(
        `daemon supervisor exited during startup: ${latest.record?.lastError ?? "check daemon log"}`
      );
    }
    await sleepMs(100);
  }
  throw new Error(
    `timed out waiting for daemon startup after ${Math.round(timeoutMs / 1_000)}s`
  );
}

/**
 * Stops the background daemon gracefully via its local control channel,
 * waiting for the supervisor process to exit.
 */
export async function stopDaemon(
  dataDir: string,
  options: { readonly timeoutSeconds?: number } = {}
): Promise<DaemonStatusSnapshot> {
  const paths = daemonPaths(dataDir);
  const initial = await readDaemonStatus(dataDir);
  if (!initial.supervisorAlive || initial.record === null) {
    return initial;
  }
  const supervisorPid = initial.record.supervisorPid;
  const response = await sendControlCommand(paths.controlEndpoint, {
    command: "stop",
  });
  if (response === null) {
    try {
      process.kill(supervisorPid, "SIGTERM");
    } catch {
      // Process may already have exited.
    }
  }
  const timeoutMs =
    (options.timeoutSeconds ?? DEFAULT_SHUTDOWN_GRACE_SECONDS + 5) * 1_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(supervisorPid)) {
      return readDaemonStatus(dataDir);
    }
    await sleepMs(100);
  }
  throw new Error(
    `timed out waiting for daemon supervisor pid ${supervisorPid} to stop`
  );
}

/**
 * Requests a graceful child restart from an active daemon supervisor and waits
 * for the replacement child process to report ready.
 */
export async function restartDaemon(
  dataDir: string,
  options: { readonly timeoutSeconds?: number } = {}
): Promise<DaemonStatusSnapshot> {
  const paths = daemonPaths(dataDir);
  const initial = await readDaemonStatus(dataDir);
  if (!initial.supervisorAlive || initial.record === null) {
    throw new Error("daemon is not running");
  }
  const previousChildPid = initial.record.childPid;
  const previousRestartCount = initial.record.restartCount;
  const response = await sendControlCommand(paths.controlEndpoint, {
    command: "restart",
  });
  if (response === null || !response.ok) {
    throw new Error(
      `failed to contact daemon supervisor: ${response?.error ?? "control channel unavailable"}`
    );
  }
  const timeoutMs = (options.timeoutSeconds ?? 30) * 1_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await readDaemonStatus(dataDir);
    if (!status.supervisorAlive) {
      throw new Error(
        `daemon supervisor exited during restart: ${status.record?.lastError ?? "unknown error"}`
      );
    }
    if (
      status.record !== null &&
      status.record.state === "running" &&
      status.childAlive &&
      (status.record.restartCount > previousRestartCount ||
        (status.record.childPid !== null &&
          status.record.childPid !== previousChildPid))
    ) {
      return status;
    }
    await sleepMs(100);
  }
  throw new Error(
    `timed out waiting for daemon restart after ${Math.round(timeoutMs / 1_000)}s`
  );
}

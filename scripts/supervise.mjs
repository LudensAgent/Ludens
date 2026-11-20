#!/usr/bin/env node
/**
 * Minimal supervisor for `ludens serve`.
 *
 * Restarts the child after a crash (non-zero exit or signal), after a
 * requested restart (exit code 75), or when its heartbeat file is stale.
 * Exit 0 from the child stops the supervisor. SIGINT/SIGTERM forward to the
 * child, escalating to SIGKILL after a grace period.
 *
 * Usage:
 *   node scripts/supervise.mjs [--heartbeat <file>] [--stall-seconds 30] \
 *     [--shutdown-grace-seconds 90] -- <command> [args...]
 */

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

const RESTART_REQUESTED = 75;
const BASE_RESTART_DELAY_MS = 1_000;
const MAX_RESTART_DELAY_MS = 30_000;
const STABLE_UPTIME_MS = 60_000;
const DEFAULT_SHUTDOWN_GRACE_SECONDS = 90;

function parse(argv) {
  const options = {
    stallSeconds: 30,
    shutdownGraceSeconds: DEFAULT_SHUTDOWN_GRACE_SECONDS,
    heartbeat: undefined,
  };
  let index = 0;
  for (; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg === "--heartbeat") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--heartbeat requires a file path");
      }
      options.heartbeat = value;
      index += 1;
      continue;
    }
    if (arg === "--stall-seconds") {
      options.stallSeconds = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (arg === "--shutdown-grace-seconds") {
      options.shutdownGraceSeconds = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    throw new Error(`unknown supervisor argument: ${arg}`);
  }
  const command = argv.slice(index);
  if (command.length === 0) {
    throw new Error("supervisor requires a command after --");
  }
  if (!Number.isFinite(options.stallSeconds) || options.stallSeconds <= 0) {
    throw new Error("--stall-seconds must be a positive number");
  }
  if (
    !Number.isFinite(options.shutdownGraceSeconds) ||
    options.shutdownGraceSeconds <= 0
  ) {
    throw new Error("--shutdown-grace-seconds must be a positive number");
  }
  return { ...options, command };
}

const { stallSeconds, shutdownGraceSeconds, heartbeat, command } = parse(
  process.argv.slice(2)
);
const shutdownGraceMs = shutdownGraceSeconds * 1_000;
let child;
let stopping = false;
let restarting = false;
let restartTimer;
let heartbeatTimer;
let childStartedAt = Date.now();
let restartDelayMs = BASE_RESTART_DELAY_MS;

const waitForExit = (process_, timeoutMs) =>
  new Promise((resolve) => {
    if (process_.exitCode !== null || process_.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      process_.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    process_.once("exit", onExit);
  });

const childExited = () =>
  child === undefined ||
  child.exitCode !== null ||
  child.signalCode !== null;

const stopChild = async (reason) => {
  const process_ = child;
  if (process_ === undefined || childExited()) {
    return;
  }
  process_.kill("SIGTERM");
  if (await waitForExit(process_, shutdownGraceMs)) {
    return;
  }
  console.error(
    `[supervise] child did not exit after SIGTERM (${reason}); sending SIGKILL`
  );
  process_.kill("SIGKILL");
  await waitForExit(process_, shutdownGraceMs);
};

const scheduleRestart = () => {
  if (stopping) {
    return;
  }
  const delay = restartDelayMs;
  restartDelayMs = Math.min(restartDelayMs * 2, MAX_RESTART_DELAY_MS);
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    if (!stopping) {
      startChild();
    }
  }, delay);
};

const startChild = () => {
  childStartedAt = Date.now();
  child = spawn(command[0], command.slice(1), {
    stdio: "inherit",
    env: process.env,
  });
  child.on("exit", (code, signal) => {
    if (stopping) {
      return;
    }
    if (Date.now() - childStartedAt >= STABLE_UPTIME_MS) {
      restartDelayMs = BASE_RESTART_DELAY_MS;
    }
    if (restarting) {
      // A restart was already requested (heartbeat stall or missing beat).
      restarting = false;
      scheduleRestart();
      return;
    }
    if (signal !== null || code !== 0) {
      if (code === RESTART_REQUESTED) {
        console.error("[supervise] child requested a restart");
      }
      scheduleRestart();
      return;
    }
    process.exit(0);
  });
};

const requestRestart = async (reason) => {
  if (stopping || restarting) {
    return;
  }
  if (childExited()) {
    return;
  }
  restarting = true;
  console.error(`[supervise] ${reason}; restarting`);
  await stopChild(reason);
};

const checkHeartbeat = async () => {
  if (
    heartbeat === undefined ||
    stopping ||
    restarting ||
    childExited()
  ) {
    return;
  }
  const stallMs = stallSeconds * 1_000;
  if (Date.now() - childStartedAt <= stallMs) {
    return;
  }
  try {
    const info = await stat(heartbeat);
    const ageMs = Date.now() - info.mtimeMs;
    if (ageMs > stallMs) {
      console.error(
        `[supervise] heartbeat stale for ${Math.round(ageMs / 1000)}s`
      );
      await requestRestart("heartbeat stalled");
    }
  } catch {
    await requestRestart("heartbeat is missing");
  }
};

const shutdown = () => {
  if (stopping) {
    return;
  }
  stopping = true;
  clearTimeout(restartTimer);
  clearInterval(heartbeatTimer);
  void (async () => {
    await stopChild("shutdown");
    process.exit(0);
  })();
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

startChild();
heartbeatTimer = setInterval(() => {
  void checkHeartbeat();
}, 1_000);
heartbeatTimer.unref();

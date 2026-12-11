#!/usr/bin/env node
/**
 * `@ludensagent/ludens` — Standalone CLI Launcher.
 *
 * Usage:
 *   ludens                                  Launch local Visual Setup Wizard & Console
 *   ludens setup [--data <dir>] [--port N]  Same as `ludens`, with explicit options
 *   ludens serve ...                        Start control plane with an adapter catalog
 *   ludens supervise ...                    Run supervised control plane
 *   ludens daemon <start|stop|restart|status> ...
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const BIN_DIR = dirname(SCRIPT_PATH);
const PKG_ROOT = resolve(BIN_DIR, "..");
const REGISTER_HOST_URL = pathToFileURL(join(BIN_DIR, "register-host.mjs")).href;
const CLI_ENTRY = join(
  PKG_ROOT,
  "dist",
  "runtime",
  "@ludensagent",
  "control-plane",
  "dist",
  "cli.js"
);
const WEB_DIST_DIR = join(PKG_ROOT, "dist", "web");

function parseNodeVersion(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return { major: 0, minor: 0, patch: 0 };
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function assertNodeVersion(version = process.version) {
  const v = parseNodeVersion(version);
  const ok = v.major > 22 || (v.major === 22 && v.minor >= 15);
  if (!ok) {
    throw new Error(
      `[ludens] Node.js >= 22.15.0 is required (current: ${version}). Please install Node.js 24 LTS from https://nodejs.org/`
    );
  }
}

function expandHomePath(raw, homeDir) {
  const trimmed = raw.trim();
  if (trimmed === "~") {
    return resolve(homeDir);
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(join(homeDir, trimmed.slice(2)));
  }
  return resolve(trimmed);
}

function buildListenUrl(host, port) {
  const trimmedHost = host.trim();
  if (trimmedHost.length === 0 || /[\s/\\?#"'<>]/.test(trimmedHost)) {
    throw new Error(`--host must be a valid hostname or IP address: ${host}`);
  }
  const formattedHost =
    trimmedHost.includes(":") && !trimmedHost.startsWith("[")
      ? `[${trimmedHost}]`
      : trimmedHost;
  let parsed;
  try {
    parsed = new URL(`http://${formattedHost}:${port}/`);
  } catch {
    throw new Error(`--host must be a valid hostname or IP address: ${host}`);
  }
  return parsed.href;
}

export function parseSetupLauncherArgs(argv, env = process.env) {
  let openBrowser = env.CI !== "true" && env.CI !== "1";
  let noPrompt = false;
  let host = "127.0.0.1";
  let port = 7777;
  let explicitDataDir;
  const forward = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-open") {
      openBrowser = false;
      continue;
    }
    if (arg === "--open") {
      openBrowser = true;
      continue;
    }
    if (arg === "--no-prompt" || arg === "-y") {
      noPrompt = true;
      continue;
    }
    if (arg === "--host") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--host requires a value");
      }
      host = next;
      forward.push(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
      forward.push(arg);
      continue;
    }
    if (arg === "--port") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--port requires a value");
      }
      port = Number(next);
      forward.push(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("--port=")) {
      port = Number(arg.slice("--port=".length));
      forward.push(arg);
      continue;
    }
    if (arg === "--data") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--data requires a value");
      }
      explicitDataDir = argv[++i];
      continue;
    }
    if (arg.startsWith("--data=")) {
      explicitDataDir = arg.slice("--data=".length);
      if (explicitDataDir.trim().length === 0) {
        throw new Error("--data requires a non-empty value");
      }
      continue;
    }
    forward.push(arg);
  }

  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("--port must be an integer between 0 and 65535");
  }
  const url = buildListenUrl(host, port);

  const hasPort = forward.some((a) => a === "--port" || a.startsWith("--port="));
  if (!hasPort) {
    forward.push("--port", String(port));
  }
  const hasHost = forward.some((a) => a === "--host" || a.startsWith("--host="));
  if (!hasHost) {
    forward.push("--host", host);
  }
  return {
    openBrowser,
    noPrompt,
    explicitDataDir,
    url,
    forward,
  };
}

async function promptForDataDir(defaultDir) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(
      "\n[ludens] First-time setup: choose a data directory (stores config, plugins, API keys, and Agent memory)."
    );
    console.log(
      `[ludens] Press Enter to use the default, or type a custom path (default: ${defaultDir})`
    );
    return await rl.question("[ludens] Data directory: ");
  } finally {
    rl.close();
  }
}

export async function resolveLauncherDataDir({
  explicitDataDir,
  noPrompt = false,
  env = process.env,
  homeDir = homedir(),
  isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  promptUser = promptForDataDir,
} = {}) {
  if (typeof explicitDataDir === "string" && explicitDataDir.trim().length > 0) {
    return expandHomePath(explicitDataDir, homeDir);
  }
  const fromEnv =
    typeof env.LUDENS_DATA_DIR === "string" ? env.LUDENS_DATA_DIR.trim() : "";
  if (fromEnv.length > 0) {
    return expandHomePath(fromEnv, homeDir);
  }

  const defaultDir = resolve(join(homeDir, ".ludens"));
  const prefsPath = join(defaultDir, "launcher.json");
  try {
    const raw = await readFile(prefsPath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.dataDir === "string" &&
      parsed.dataDir.trim().length > 0
    ) {
      return expandHomePath(parsed.dataDir, homeDir);
    }
  } catch {
    // Missing or unreadable preferences; continue to prompt/default.
  }

  const ciMode = env.CI === "true" || env.CI === "1";
  if (!isInteractive || noPrompt || ciMode) {
    return defaultDir;
  }

  const answer = await promptUser(defaultDir);
  const chosen =
    typeof answer === "string" && answer.trim().length > 0
      ? expandHomePath(answer, homeDir)
      : defaultDir;
  try {
    await mkdir(dirname(prefsPath), { recursive: true });
    await writeFile(
      prefsPath,
      `${JSON.stringify({ dataDir: chosen }, null, 2)}\n`,
      "utf8"
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[ludens] Could not save launcher preference: ${message}`);
  }
  console.log(
    `[ludens] Using data directory: ${chosen} (saved to ${prefsPath}; override anytime with --data or LUDENS_DATA_DIR)`
  );
  return chosen;
}

function openUrlInBrowser(url) {
  let safeUrl;
  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      /[&|^%!<>"'\r\n]/.test(parsed.href)
    ) {
      return;
    }
    safeUrl = parsed.href;
  } catch {
    return;
  }
  try {
    if (process.platform === "win32") {
      spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "start", "", safeUrl], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      }).unref();
      return;
    }
    if (process.platform === "darwin") {
      spawn("open", [safeUrl], { stdio: "ignore", detached: true }).unref();
      return;
    }
    spawn("xdg-open", [safeUrl], { stdio: "ignore", detached: true }).unref();
  } catch {
    // Non-fatal: URL is already printed to stdout.
  }
}

async function waitForHealth(baseUrl, timeoutMs = 20_000) {
  let healthUrl;
  try {
    healthUrl = new URL("/api/v1/health", baseUrl).toString();
  } catch {
    return false;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) return true;
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function spawnCli(cliArgs, options = {}) {
  const env = {
    ...process.env,
    ...(existsSync(WEB_DIST_DIR) && !process.env.LUDENS_STATIC_DIR
      ? { LUDENS_STATIC_DIR: WEB_DIST_DIR }
      : {}),
  };
  const child = spawn(
    process.execPath,
    ["--import", REGISTER_HOST_URL, CLI_ENTRY, ...cliArgs],
    {
      stdio: "inherit",
      env,
    }
  );

  let shuttingDown = false;
  const forwardSignal = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    child.kill(signal);
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));

  child.on("exit", (code, signal) => {
    if (signal) {
      process.exit(1);
    }
    process.exit(code ?? 0);
  });

  if (options.waitForUrl) {
    void waitForHealth(options.waitForUrl)
      .then((ready) => {
        if (ready && !shuttingDown) {
          console.log(`\n[ludens] Console ready at ${options.waitForUrl}`);
          if (options.openBrowser) {
            console.log("[ludens] Opening browser… (pass --no-open to disable)");
            openUrlInBrowser(options.waitForUrl);
          }
        }
      })
      .catch(() => undefined);
  }
}

async function main() {
  try {
    assertNodeVersion();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const argv = process.argv.slice(2);
  const first = argv[0];

  if (first === "--version" || first === "-v") {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8"));
    console.log(`${pkg.name} v${pkg.version}`);
    return;
  }

  if (!existsSync(CLI_ENTRY)) {
    console.error(
      `[ludens] Runtime build artifacts not found at ${CLI_ENTRY}. Run \`npm run build:cli\` before running from source.`
    );
    process.exit(1);
  }

  if (
    first === "serve" ||
    first === "supervise" ||
    first === "daemon" ||
    first === "--help" ||
    first === "-h"
  ) {
    spawnCli(argv);
    return;
  }

  let parsed;
  try {
    const setupArgv = first === "setup" ? argv.slice(1) : argv;
    parsed = parseSetupLauncherArgs(setupArgv);
  } catch (error) {
    console.error(
      `[ludens] ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }

  const dataDir = await resolveLauncherDataDir({
    explicitDataDir: parsed.explicitDataDir,
    noPrompt: parsed.noPrompt,
  });

  spawnCli(["setup", "--data", dataDir, ...parsed.forward], {
    waitForUrl: parsed.url,
    openBrowser: parsed.openBrowser,
  });
}

function isSameFilePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

const isMainModule =
  process.argv[1] !== undefined && isSameFilePath(process.argv[1], SCRIPT_PATH);
if (isMainModule) {
  await main();
}

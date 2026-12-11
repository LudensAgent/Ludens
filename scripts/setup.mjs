#!/usr/bin/env node
/**
 * Ludens Agent — Local Setup & Quick-Start Launcher.
 *
 * Checks Node.js >= 22.12, resolves a persistent data directory decoupled from
 * the install path (default `~/.ludens`, prompting once on first interactive
 * launch), builds the Console UI if missing, starts the local control plane in
 * `setup` mode, waits for `/api/v1/health`, and opens the browser automatically
 * (unless `--no-open` or `CI=true`).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SCRIPT_PATH), "..");
const CONSOLE_INDEX = resolve(ROOT, "apps/web/dist/index.html");
const CLI_ENTRY = resolve(ROOT, "packages/control-plane/src/cli.ts");

function parseNodeVersion(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return { major: 0, minor: 0, patch: 0 };
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function assertNodeVersion() {
  const v = parseNodeVersion(process.version);
  const ok = v.major > 22 || (v.major === 22 && v.minor >= 12);
  if (!ok) {
    console.error(
      `[ludens] Node.js >= 22.12.0 is required (current: ${process.version}).\n` +
        `Please install Node.js 22 LTS or newer from https://nodejs.org/`
    );
    process.exit(1);
  }
}

function ensureConsoleBuilt() {
  if (existsSync(CONSOLE_INDEX)) {
    return;
  }
  console.log("[ludens] Building Console UI (first run)…");
  const isWin = process.platform === "win32";
  const result = spawnSync(
    isWin ? (process.env.ComSpec ?? "cmd.exe") : "npm",
    isWin
      ? ["/d", "/s", "/c", "npm", "--workspace", "@ludensagent/web", "run", "build"]
      : ["--workspace", "@ludensagent/web", "run", "build"],
    { cwd: ROOT, stdio: "inherit" }
  );
  if (result.status !== 0) {
    console.error("[ludens] Console UI build failed. Run `npm install` first and retry.");
    process.exit(result.status ?? 1);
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

export function parseLauncherArgs(argv, env = process.env) {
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
    if (arg === "--host" && argv[i + 1]) {
      host = argv[i + 1];
      forward.push(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
      forward.push(arg);
      continue;
    }
    if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[i + 1]);
      forward.push(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("--port=")) {
      port = Number(arg.slice("--port=".length));
      forward.push(arg);
      continue;
    }
    if (arg === "--data" && argv[i + 1]) {
      explicitDataDir = argv[++i];
      continue;
    }
    if (arg.startsWith("--data=")) {
      explicitDataDir = arg.slice("--data=".length);
      continue;
    }
    forward.push(arg);
  }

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
    url: `http://${host}:${port}/`,
    forward,
  };
}

async function readSavedDataDir(prefsPath, homeDir) {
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
    // Missing or unreadable preferences file; fall back to default flow.
  }
  return undefined;
}

async function saveDataDirPreference(prefsPath, dataDir) {
  try {
    await mkdir(dirname(prefsPath), { recursive: true });
    await writeFile(
      prefsPath,
      `${JSON.stringify({ dataDir }, null, 2)}\n`,
      "utf8"
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[ludens] Could not save launcher dataDir preference: ${message}`);
  }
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

  const fromEnv = typeof env.LUDENS_DATA_DIR === "string" ? env.LUDENS_DATA_DIR.trim() : "";
  if (fromEnv.length > 0) {
    return expandHomePath(fromEnv, homeDir);
  }

  const defaultDir = resolve(join(homeDir, ".ludens"));
  const prefsPath = join(defaultDir, "launcher.json");
  const saved = await readSavedDataDir(prefsPath, homeDir);
  if (saved !== undefined) {
    return saved;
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
  await saveDataDirPreference(prefsPath, chosen);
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
  const deadline = Date.now() + timeoutMs;
  const healthUrl = new URL("/api/v1/health", baseUrl).toString();
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) return true;
    } catch {
      // Server still booting.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  return false;
}

async function runLauncher() {
  assertNodeVersion();
  ensureConsoleBuilt();

  const { openBrowser, noPrompt, explicitDataDir, url, forward } =
    parseLauncherArgs(process.argv.slice(2));
  const dataDir = await resolveLauncherDataDir({
    explicitDataDir,
    noPrompt,
  });
  const cliArgs = ["setup", "--data", dataDir, ...forward];

  const child = spawn(process.execPath, [CLI_ENTRY, ...cliArgs], {
    cwd: ROOT,
    stdio: "inherit",
  });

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

  const ready = await waitForHealth(url);
  if (ready && !shuttingDown) {
    console.log(`\n[ludens] Console ready at ${url}`);
    if (openBrowser) {
      console.log("[ludens] Opening browser… (pass --no-open to disable)");
      openUrlInBrowser(url);
    }
  }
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
  await runLauncher();
}

#!/usr/bin/env node
/**
 * Ludens Agent — Local Setup & Quick-Start Launcher.
 *
 * Checks Node.js >= 22.12, builds the Console UI if missing, starts the local
 * control plane in zero-config `setup` mode, waits for `/api/v1/health`, and
 * opens the browser automatically (unless `--no-open` or `CI=true`).
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONSOLE_INDEX = resolve(ROOT, "apps/console/dist/index.html");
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
      ? ["/d", "/s", "/c", "npm", "--workspace", "@ludensagent/console", "run", "build"]
      : ["--workspace", "@ludensagent/console", "run", "build"],
    { cwd: ROOT, stdio: "inherit" }
  );
  if (result.status !== 0) {
    console.error("[ludens] Console UI build failed. Run `npm install` first and retry.");
    process.exit(result.status ?? 1);
  }
}

function parseLauncherArgs(argv) {
  let openBrowser = process.env.CI !== "true" && process.env.CI !== "1";
  let host = "127.0.0.1";
  let port = 7777;
  let dataDir = resolve(ROOT, "data/local");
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
      dataDir = resolve(argv[i + 1]);
      forward.push(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("--data=")) {
      dataDir = resolve(arg.slice("--data=".length));
      forward.push(arg);
      continue;
    }
    forward.push(arg);
  }

  const hasData = forward.some((a) => a === "--data" || a.startsWith("--data="));
  if (!hasData) {
    forward.unshift("--data", dataDir);
  }
  const hasPort = forward.some((a) => a === "--port" || a.startsWith("--port="));
  if (!hasPort) {
    forward.push("--port", String(port));
  }
  const hasHost = forward.some((a) => a === "--host" || a.startsWith("--host="));
  if (!hasHost) {
    forward.push("--host", host);
  }
  return { openBrowser, url: `http://${host}:${port}/`, forward };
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

assertNodeVersion();
ensureConsoleBuilt();

const { openBrowser, url, forward } = parseLauncherArgs(process.argv.slice(2));
const child = spawn(process.execPath, [CLI_ENTRY, "setup", ...forward], {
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

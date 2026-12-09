import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  createFatalErrorHandlers,
  createIpcMessageHandler,
} from "@ludensagent/control-plane/cli";
import {
  EXIT_FATAL_CRASH,
  parseDaemonArgs,
  parseSuperviseArgs,
  readCrashRecord,
  readDaemonStatus,
  readSupervisionHealthSummary,
  restartDaemon,
  runSupervisor,
  startDaemon,
  stopDaemon,
  type ChildIpcMessage,
} from "@ludensagent/control-plane/daemon";

const ROOT = resolve(import.meta.dirname, "../../..");
const CATALOG = resolve(ROOT, "examples/control-plane/adapters.catalog.ts");
const CLI = resolve(ROOT, "packages/control-plane/src/cli.ts");

describe("daemon argument parsing", () => {
  it("parses supervise and daemon options and rejects invalid input", () => {
    const sup = parseSuperviseArgs([
      "--data",
      "data/local",
      "--catalog",
      "catalog.ts",
      "--port=7788",
      "--no-auth",
      "--stall-seconds",
      "15",
      "--shutdown-grace-seconds",
      "20",
      "--max-restarts",
      "4",
      "--restart-window-seconds",
      "120",
      "--log-file",
      "logs/out.log",
      "--log-max-bytes",
      "65536",
      "--log-max-backups",
      "2",
    ]);
    assert.equal(sup.dataDir, "data/local");
    assert.equal(sup.stallSeconds, 15);
    assert.equal(sup.shutdownGraceSeconds, 20);
    assert.equal(sup.maxRestarts, 4);
    assert.equal(sup.restartWindowSeconds, 120);
    assert.equal(sup.logFile, "logs/out.log");
    assert.equal(sup.logMaxBytes, 65_536);
    assert.equal(sup.logMaxBackups, 2);
    assert.deepEqual(sup.serveArgs, [
      "--data",
      "data/local",
      "--catalog",
      "catalog.ts",
      "--port",
      "7788",
      "--no-auth",
    ]);

    const startArgs = parseDaemonArgs([
      "start",
      "--data",
      "d",
      "--catalog",
      "c.ts",
      "--timeout-seconds",
      "15",
    ]);
    assert.equal(startArgs.action, "start");
    assert.equal(startArgs.timeoutSeconds, 15);

    const stopArgs = parseDaemonArgs(["stop", "--data", "d"]);
    assert.equal(stopArgs.action, "stop");
    assert.equal(stopArgs.dataDir, "d");

    const invalidCases: Array<() => unknown> = [
      () => parseSuperviseArgs([]),
      () => parseSuperviseArgs(["--data", "d"]),
      () => parseSuperviseArgs(["--data", "d", "--catalog", "c", "--stall-seconds", "0"]),
      () => parseSuperviseArgs(["--data", "d", "--catalog", "c", "--max-restarts", "-1"]),
      () => parseDaemonArgs([]),
      () => parseDaemonArgs(["bogus", "--data", "d"]),
      () => parseDaemonArgs(["status"]),
      () => parseDaemonArgs(["stop", "--data", "d", "--unknown", "1"]),
    ];
    for (const run of invalidCases) {
      assert.throws(run);
    }
  });
});

describe("fatal error and IPC handlers", () => {
  it("records last-crash.json synchronously, notifies IPC once, and exits with EXIT_FATAL_CRASH", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-fatal-"));
    const originalError = console.error;
    console.error = () => undefined;
    try {
      const ipcMessages: ChildIpcMessage[] = [];
      const exits: number[] = [];
      let shutdownCalls = 0;
      const handlers = createFatalErrorHandlers({
        dataDir: dir,
        startedAt: 1_000,
        clock: () => 6_000,
        sendIpc: (message) => ipcMessages.push(message),
        shutdown: async (code) => {
          shutdownCalls += 1;
          exits.push(code);
        },
        exit: (code) => exits.push(code),
        hardTimeoutMs: 500,
      });

      handlers.onUncaughtException(new Error("fatal boom"));
      // Second fatal error must be ignored by the re-entrancy guard.
      handlers.onUnhandledRejection(new Error("secondary boom"));
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(shutdownCalls, 1);
      assert.deepEqual(exits, [EXIT_FATAL_CRASH]);
      assert.equal(ipcMessages.length, 1);
      assert.equal(ipcMessages[0]!.type, "fatal_crash");
      const crash = await readCrashRecord(dir);
      assert.equal(crash?.kind, "uncaughtException");
      assert.equal(crash?.message, "fatal boom");
      assert.equal(crash?.uptimeMs, 5_000);

      // IPC shutdown handler test.
      const ipcCodes: number[] = [];
      const ipcHandler = createIpcMessageHandler((code) => ipcCodes.push(code));
      ipcHandler(null);
      ipcHandler({ type: "ignored" });
      ipcHandler({ type: "shutdown" });
      ipcHandler({ type: "shutdown", exitCode: 75 });
      assert.deepEqual(ipcCodes, [0, 75]);
    } finally {
      console.error = originalError;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("runSupervisor crash recovery, non-retryable stop, circuit breaker, and log rotation", { timeout: 60_000 }, () => {
  it("restarts after fatal crash, rotates logs, and exits 0 when child exits cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-sup-crash-"));
    const childFile = join(dir, "child.mjs");
    const counterFile = join(dir, "count.txt");
    const logFile = join(dir, "logs", "ludens.log");
    await writeFile(
      childFile,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = process.argv[2];
const next = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(next));
console.log("line-".repeat(80) + " attempt=" + next);
if (next === 1) {
  process.send?.({ type: "fatal_crash", kind: "uncaughtException", message: "simulated fatal" });
  process.exit(70);
}
process.send?.({ type: "ready", url: "http://127.0.0.1:1", pid: process.pid });
setTimeout(() => process.exit(0), 50);
`,
      "utf8"
    );
    try {
      const code = await runSupervisor({
        dataDir: dir,
        serveArgs: [],
        command: [process.execPath, childFile, counterFile],
        baseRestartDelayMs: 50,
        maxRestartDelayMs: 200,
        logFile,
        logMaxBytes: 256,
        logMaxBackups: 2,
      });
      assert.equal(code, 0);
      assert.equal((await readFile(counterFile, "utf8")).trim(), "2");
      const status = await readDaemonStatus(dir);
      assert.equal(status.record?.restartCount, 1);
      assert.equal(status.record?.lastCrash?.kind, "uncaughtException");
      assert.equal(status.record?.state, "stopped");
      assert.ok((await stat(`${logFile}.1`)).isFile(), "expected rotated log .1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops immediately without restarting on non-retryable startup_error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-sup-nonretry-"));
    const childFile = join(dir, "child.mjs");
    const counterFile = join(dir, "count.txt");
    await writeFile(
      childFile,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = process.argv[2];
const next = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(next));
process.send?.({ type: "startup_error", retryable: false, code: "invalid_config", message: "bad config" });
setTimeout(() => process.exit(1), 30);
`,
      "utf8"
    );
    try {
      const code = await runSupervisor(
        {
          dataDir: dir,
          serveArgs: [],
          command: [process.execPath, childFile, counterFile],
          baseRestartDelayMs: 50,
        },
        { onOutput: () => undefined }
      );
      assert.equal(code, 1);
      assert.equal((await readFile(counterFile, "utf8")).trim(), "1");
      const status = await readDaemonStatus(dir);
      assert.equal(status.record?.state, "failed");
      assert.match(status.record?.lastError ?? "", /invalid_config/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("trips the crash-loop circuit breaker when maxRestarts is exceeded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-sup-circuit-"));
    const childFile = join(dir, "child.mjs");
    const counterFile = join(dir, "count.txt");
    await writeFile(
      childFile,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = process.argv[2];
const next = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(next));
process.exit(1);
`,
      "utf8"
    );
    try {
      const code = await runSupervisor(
        {
          dataDir: dir,
          serveArgs: [],
          command: [process.execPath, childFile, counterFile],
          maxRestarts: 2,
          restartWindowSeconds: 60,
          baseRestartDelayMs: 30,
          maxRestartDelayMs: 60,
        },
        { onOutput: () => undefined }
      );
      assert.equal(code, 1);
      assert.equal((await readFile(counterFile, "utf8")).trim(), "3");
      const status = await readDaemonStatus(dir);
      assert.equal(status.record?.state, "circuit_open");
      assert.equal(status.record?.restartCount, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("restarts a hung child when its heartbeat file becomes stale", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-sup-stall-"));
    const childFile = join(dir, "child.mjs");
    const counterFile = join(dir, "count.txt");
    const heartbeatFile = join(dir, "heartbeat.json");
    await writeFile(
      childFile,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = process.argv[2];
const next = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(next));
process.send?.({ type: "ready", url: "http://127.0.0.1:1", pid: process.pid });
if (next === 1) {
  process.on("message", (msg) => {
    if (msg && typeof msg === "object" && msg.type === "shutdown") {
      process.exit(0);
    }
  });
  setInterval(() => {}, 60_000);
} else {
  setTimeout(() => process.exit(0), 50);
}
`,
      "utf8"
    );
    const supervisorLogs: string[] = [];
    try {
      const code = await runSupervisor(
        {
          dataDir: dir,
          serveArgs: [],
          command: [process.execPath, childFile, counterFile],
          heartbeatFile,
          stallSeconds: 1,
          baseRestartDelayMs: 50,
          maxRestartDelayMs: 100,
        },
        {
          onOutput: (_stream, chunk) => {
            supervisorLogs.push(chunk);
          },
        }
      );
      assert.equal(code, 0);
      assert.equal((await readFile(counterFile, "utf8")).trim(), "2");
      const status = await readDaemonStatus(dir);
      assert.equal(status.record?.restartCount, 1);
      assert.match(supervisorLogs.join(""), /heartbeat/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("detached ludens daemon start/status/restart/stop end-to-end", { timeout: 60_000 }, () => {
  it("starts, reports health supervision, restarts child gracefully without tripping circuit breaker, and stops cleanly", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-daemon-e2e-"));
    try {
      const started = await startDaemon(
        {
          dataDir,
          cliEntryPath: CLI,
          serveArgs: [
            "--data",
            dataDir,
            "--catalog",
            CATALOG,
            "--port",
            "0",
            "--no-auth",
          ],
          maxRestarts: 1,
          baseRestartDelayMs: 100,
        },
        { timeoutSeconds: 25 }
      );
      assert.equal(started.running, true);
      assert.ok(started.record?.url !== undefined);
      const firstChildPid = started.record!.childPid;
      assert.ok(firstChildPid !== null);

      const healthRes = await fetch(`${started.record!.url}/api/v1/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as {
        status: string;
        supervision?: { supervised: boolean; restartCount: number };
      };
      assert.equal(healthBody.status, "ok");
      assert.equal(healthBody.supervision?.supervised, true);
      assert.equal(healthBody.supervision?.restartCount, 0);

      const summary = await readSupervisionHealthSummary(dataDir);
      assert.equal(summary?.supervised, true);

      const restarted = await restartDaemon(dataDir, { timeoutSeconds: 25 });
      assert.equal(restarted.running, true);
      assert.notEqual(restarted.record?.childPid, firstChildPid);
      assert.ok((restarted.record?.restartCount ?? 0) >= 1);
      assert.deepEqual(
        restarted.record?.recentCrashTimestamps,
        [],
        "operator daemon restart must not count toward crash-loop circuit breaker"
      );

      const stopped = await stopDaemon(dataDir, { timeoutSeconds: 25 });
      assert.equal(stopped.running, false);
      assert.equal(stopped.supervisorAlive, false);
      assert.equal(stopped.childAlive, false);
    } finally {
      await stopDaemon(dataDir, { timeoutSeconds: 10 }).catch(() => undefined);
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

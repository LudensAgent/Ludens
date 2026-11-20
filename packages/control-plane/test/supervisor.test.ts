import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "../../..");
const SUPERVISE = resolve(ROOT, "scripts/supervise.mjs");

interface SupervisorResult {
  readonly code: number | null;
  readonly stderr: string;
}

function spawnSupervisor(args: readonly string[]): {
  readonly child: ChildProcess;
  readonly result: Promise<SupervisorResult>;
  stderr(): string;
} {
  const child = spawn(process.execPath, [SUPERVISE, ...args], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const result = new Promise<SupervisorResult>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit({ code, stderr }));
  });
  return { child, result, stderr: () => stderr };
}

async function runSupervisor(
  args: readonly string[]
): Promise<SupervisorResult> {
  const supervisor = spawnSupervisor(args);
  try {
    return await supervisor.result;
  } finally {
    supervisor.child.kill("SIGKILL");
  }
}

const COUNTER_CHILD = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
const exitCode = Number(process.argv[3]);
const next = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1;
writeFileSync(file, String(next));
process.exit(next === 1 ? exitCode : 0);
`;

describe("supervisor", { timeout: 40_000 }, () => {
  it("rejects a missing heartbeat value", async () => {
    const result = await runSupervisor([
      "--heartbeat",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--heartbeat requires a file path/);
  });

  it("restarts on exit code 75 and stops on exit 0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-supervise-"));
    const childFile = join(dir, "child.mjs");
    const counter = join(dir, "count.txt");
    await writeFile(childFile, COUNTER_CHILD, "utf8");
    try {
      const result = await runSupervisor([
        "--",
        process.execPath,
        childFile,
        counter,
        "75",
      ]);
      assert.equal(result.code, 0);
      assert.equal((await readFile(counter, "utf8")).trim(), "2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("restarts after a crash exit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-supervise-"));
    const childFile = join(dir, "child.mjs");
    const counter = join(dir, "count.txt");
    await writeFile(childFile, COUNTER_CHILD, "utf8");
    try {
      const result = await runSupervisor([
        "--",
        process.execPath,
        childFile,
        counter,
        "1",
      ]);
      assert.equal(result.code, 0);
      assert.equal((await readFile(counter, "utf8")).trim(), "2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("restarts a child whose heartbeat is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-supervise-"));
    const childFile = join(dir, "child.mjs");
    const counter = join(dir, "count.txt");
    await writeFile(
      childFile,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
const next = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1;
writeFileSync(file, String(next));
if (next >= 2) {
  setTimeout(() => process.exit(0), 100);
} else {
  // Match the real CLI: SIGTERM is a graceful, successful shutdown.
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => undefined, 1000);
}
`,
      "utf8"
    );
    try {
      const result = await runSupervisor([
        "--heartbeat",
        join(dir, "heartbeat.json"),
        "--stall-seconds",
        "1",
        "--",
        process.execPath,
        childFile,
        counter,
      ]);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /heartbeat/);
      assert.equal((await readFile(counter, "utf8")).trim(), "2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("restarts a child whose heartbeat is stale", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-supervise-"));
    const childFile = join(dir, "child.mjs");
    const counter = join(dir, "count.txt");
    const heartbeat = join(dir, "heartbeat.json");
    await writeFile(heartbeat, "{}", "utf8");
    await writeFile(
      childFile,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const file = process.argv[2];
const next = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1;
writeFileSync(file, String(next));
if (next >= 2) {
  setTimeout(() => process.exit(0), 100);
} else {
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => undefined, 1000);
}
`,
      "utf8"
    );
    try {
      const result = await runSupervisor([
        "--heartbeat",
        heartbeat,
        "--stall-seconds",
        "1",
        "--",
        process.execPath,
        childFile,
        counter,
      ]);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /heartbeat stale/);
      assert.equal((await readFile(counter, "utf8")).trim(), "2");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("escalates to SIGKILL when the child ignores SIGTERM", {
    skip:
      process.platform === "win32"
        ? "Windows does not deliver SIGTERM handlers to the supervisor"
        : false,
  }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-supervise-"));
    const childFile = join(dir, "child.mjs");
    const ready = join(dir, "ready.txt");
    await writeFile(
      childFile,
      `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], "ready");
process.on("SIGTERM", () => undefined);
setInterval(() => undefined, 1000);
`,
      "utf8"
    );
    const supervisor = spawnSupervisor([
      "--heartbeat",
      join(dir, "heartbeat.json"),
      "--stall-seconds",
      "30",
      "--shutdown-grace-seconds",
      "1",
      "--",
      process.execPath,
      childFile,
      ready,
    ]);
    try {
      const startedAt = Date.now();
      while (!existsSync(ready)) {
        if (Date.now() - startedAt > 20_000) {
          throw new Error(`child did not start: ${supervisor.stderr()}`);
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      }
      supervisor.child.kill("SIGTERM");
      const result = await supervisor.result;
      assert.equal(result.code, 0);
      assert.match(result.stderr, /SIGKILL/);
    } finally {
      supervisor.child.kill("SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  });
});

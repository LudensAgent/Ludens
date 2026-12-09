import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  createShutdown,
  createSignalHandlers,
  defaultStaticDir,
  main,
  parseServeArgs,
  type RunningControlPlane,
} from "@ludensagent/control-plane/cli";

const ROOT = resolve(import.meta.dirname, "../../..");
const CATALOG = resolve(ROOT, "examples/control-plane/adapters.catalog.ts");

async function withConsole<T>(
  run: (lines: string[]) => Promise<T>
): Promise<T> {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return await run(lines);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

describe("serve argument parsing", () => {
  it("runs shutdown and signal handlers", async () => {
    const exited: number[] = [];
    let closes = 0;
    const running = {
      async close() {
        closes += 1;
      },
    } as unknown as RunningControlPlane;
    const shutdown = createShutdown(
      () => running,
      (code) => exited.push(code)
    );
    await shutdown(0);
    assert.equal(closes, 1);
    assert.deepEqual(exited, [0]);

    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const failing = {
        async close(): Promise<void> {
          throw new Error("boom");
        },
      } as unknown as RunningControlPlane;
      await createShutdown(
        () => failing,
        (code) => exited.push(code)
      )(75);
    } finally {
      console.error = originalError;
    }
    assert.deepEqual(exited, [0, 75]);
    assert.match(errors.join("\n"), /shutdown failed/);

    const signals: number[] = [];
    const handlers = createSignalHandlers((code) => signals.push(code));
    handlers.onInterrupt();
    handlers.onTerminate();
    assert.deepEqual(signals, [0, 0]);
  });

  it("resolves the default static directory only when it exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-static-"));
    try {
      assert.equal(await defaultStaticDir(dir), dir);
      assert.equal(await defaultStaticDir(join(dir, "missing")), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exits with usage, unknown-command and startup errors", async () => {
    await withConsole(async (lines) => {
      assert.equal(await main([]), 1);
      assert.equal(await main(["--help"]), 0);
      assert.equal(await main(["bogus"]), 1);
      assert.equal(await main(["serve"]), 1);
      const text = lines.join("\n");
      assert.match(text, /usage/);
      assert.match(text, /unknown command/);
      assert.match(text, /--data is required/);
    });
  });
  it("reports lock conflicts and other startup failures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-cli-main-"));
    try {
      await mkdir(join(dir, "deployment"), { recursive: true });
      await writeFile(
        join(dir, "deployment", "registry.json.lock"),
        JSON.stringify({ pid: process.pid }),
        "utf8"
      );
      const emptyCatalog = join(dir, "empty.catalog.ts");
      await writeFile(emptyCatalog, "export default [];\n", "utf8");
      await withConsole(async (lines) => {
        assert.equal(
          await main([
            "serve",
            "--data",
            dir,
            "--catalog",
            CATALOG,
            "--port",
            "0",
            "--no-auth",
            "--no-reclaim-lock",
          ]),
          1
        );
        assert.match(lines.join("\n"), /deployment lock/);
        lines.length = 0;
        assert.equal(
          await main([
            "serve",
            "--data",
            join(dir, "other"),
            "--catalog",
            emptyCatalog,
            "--port",
            "0",
            "--no-auth",
          ]),
          1
        );
        assert.match(lines.join("\n"), /startup failed/);
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses paths, flags and options", () => {
    const parsed = parseServeArgs([
      "--data",
      "data/local",
      "--catalog=adapters/catalog.ts",
      "--host",
      "0.0.0.0",
      "--port",
      "9000",
      "--allow-remote",
      "--static",
      "apps/console/dist",
      "--no-auth",
      "--no-recover",
      "--no-reclaim-lock",
      "--heartbeat-file",
      "data/heartbeat.json",
    ]);
    assert.deepEqual(parsed, {
      dataDir: "data/local",
      catalogPath: "adapters/catalog.ts",
      host: "0.0.0.0",
      port: 9000,
      allowRemote: true,
      staticDir: "apps/console/dist",
      requireToken: false,
      heartbeatFile: "data/heartbeat.json",
      recover: false,
      reclaimStaleLock: false,
    });
  });

  it("rejects missing values, unknown arguments and boolean values", () => {
    const cases: Array<readonly string[]> = [
      [],
      ["--catalog", "catalog.ts"],
      ["--data", "data"],
      ["--data", "data", "--catalog"],
      ["--data", "data", "--catalog", "c.ts", "extra"],
      ["--data", "data", "--catalog", "c.ts", "--unknown", "x"],
      ["--data", "data", "--catalog", "c.ts", "--no-auth=false"],
      ["--data", "data", "--catalog", "c.ts", "--allow-remote=true"],
      ["--data", "data", "--catalog", "c.ts", "--port", "70000"],
      ["--data", "data", "--catalog", "c.ts", "--port", "1.5"],
      ["--data", "data", "--catalog", "c.ts", "--"],
    ];
    for (const args of cases) {
      assert.throws(() => parseServeArgs(args), String(args));
    }
  });
});

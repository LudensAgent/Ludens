/**
 * E5-GC2-C: progress replay across a real OS process restart.
 *
 * The writer and recovery phases run in separate child processes sharing only
 * the file journal. The Adapter is controlled; no real game server is used.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import type {
  ProgressRestartReadResult,
  ProgressRestartRecoveryResult,
  ProgressRestartWriteResult,
} from "../fixtures/progress-restart.ts";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "../..");
const worker = join(packageRoot, "test/fixtures/progress-restart-worker.ts");

async function runWorker<T>(
  args: readonly string[],
  label: string,
): Promise<T> {
  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await execFileAsync(
      process.execPath,
      [worker, ...args],
      {
        cwd: packageRoot,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 30_000,
      },
    ));
  } catch (error) {
    throw new Error(
      `${label} failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  assert.equal(stderr.trim(), "", `${label} wrote to stderr`);
  try {
    return JSON.parse(stdout) as T;
  } catch (error) {
    throw new Error(`${label} produced invalid JSON`, { cause: error });
  }
}

test(
  "progress replay survives a new OS process",
  { timeout: 120_000 },
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-progress-restart-"));
    try {
      const written = await runWorker<ProgressRestartWriteResult>(
        ["write", dataDir],
        "progress write phase",
      );
      assert.deepEqual(written.sequences, [1]);

      const recovered = await runWorker<ProgressRestartRecoveryResult>(
        [
          "recover",
          dataDir,
          JSON.stringify({
            executionId: written.executionId,
            sessionId: written.sessionId,
          }),
        ],
        "progress recovery phase",
      );
      assert.equal(recovered.executionId, written.executionId);
      assert.equal(recovered.progressEvents, 2);
      assert.deepEqual(recovered.sequences, [1, 2, 3]);
      assert.equal(recovered.watermark, 3);
      assert.equal(recovered.replayRequests, 1);
      assert.equal(
        recovered.afterSequence,
        1,
        "replay must continue from the durable watermark",
      );
      assert.equal(recovered.startCalls, 0, "recovery must not start");

      // A second recovery process proves idempotency: replay starts at the
      // updated watermark and appends nothing.
      const repeated = await runWorker<ProgressRestartRecoveryResult>(
        [
          "recover",
          dataDir,
          JSON.stringify({
            executionId: written.executionId,
            sessionId: written.sessionId,
          }),
        ],
        "progress recovery repeat",
      );
      assert.equal(repeated.progressEvents, null);
      assert.deepEqual(repeated.sequences, [1, 2, 3]);
      assert.equal(repeated.watermark, 3);
      assert.equal(repeated.afterSequence, 3);
      assert.equal(repeated.startCalls, 0);

      // A third process reads the journal without P6 or the Adapter, proving
      // the replayed events actually reached the file.
      const readBack = await runWorker<ProgressRestartReadResult>(
        [
          "read",
          dataDir,
          JSON.stringify({ executionId: written.executionId }),
        ],
        "progress read-back phase",
      );
      assert.deepEqual(readBack.sequences, [1, 2, 3]);
      assert.equal(readBack.watermark, 3);

      const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
      if (evidenceDirectory !== undefined) {
        await mkdir(evidenceDirectory, { recursive: true });
        await writeFile(
          join(evidenceDirectory, "e5-gc2-new-process.json"),
          JSON.stringify(
            {
              scenario: "E5-GC2-C progress replay across a new OS process",
              evidenceLevel:
                "separate child processes + file journal + controlled adapter; not real Minecraft E4",
              commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
              node: process.version,
              writer: written,
              recovery: recovered,
              repeatedRecovery: repeated,
              readBack,
            },
            null,
            2,
          ),
          "utf8",
        );
      }
    } finally {
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  },
);

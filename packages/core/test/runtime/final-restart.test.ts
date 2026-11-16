import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import type {
  RestartReadResult,
  RestartWriteResult,
} from "../fixtures/final-restart.ts";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(import.meta.dirname, "../..");
const worker = join(packageRoot, "test/fixtures/final-restart-worker.ts");

async function runWorker<T>(
  args: readonly string[],
  label: string
): Promise<T> {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [worker, ...args],
    {
      cwd: packageRoot,
      maxBuffer: 10 * 1024 * 1024,
    }
  );
  assert.equal(stderr.trim(), "", `${label} wrote to stderr`);
  return JSON.parse(stdout) as T;
}

test(
  "file-backed workspace and evidence survive a sequential process restart",
  { timeout: 120_000 },
  async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-final-restart-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));

    const written = await runWorker<RestartWriteResult>(
      ["write", dataDir],
      "write phase"
    );
    assert.equal(written.shutdownStatus, "completed");
    assert.deepEqual(written.activeExecutions, [written.executionId]);
    assert.equal(written.starts, 1);
    assert.equal(written.workspaceRevision, 2);
    assert.deepEqual(written.findingIds, ["f_restart"]);
    assert.deepEqual(written.findingEvidenceRefs, [written.artifactRef]);
    assert.deepEqual(written.uncertainties, [
      "Only the persisted evidence was checked.",
    ]);
    assert.deepEqual(written.coverageReviewedRefs, [written.artifactRef]);
    assert.deepEqual(written.cancels, []);
    assert.ok(written.originalContent.length > 1_024);
    assert.match(written.originalContent, /restart evidence/);

    const read = await runWorker<RestartReadResult>(
      [
        "read",
        dataDir,
        JSON.stringify({
          sessionId: written.sessionId,
          workspaceId: written.workspaceId,
          artifactRef: written.artifactRef,
          contentHash: written.contentHash,
        }),
      ],
      "read phase"
    );
    assert.equal(read.sessionId, written.sessionId);
    assert.ok(read.restoredAt > 0);
    assert.equal(read.usedCheckpointId, null);
    assert.deepEqual(read.repairs, []);
    assert.deepEqual(read.interruptedRunIds, []);
    assert.deepEqual(read.interruptedTurnIds, []);
    assert.equal(read.ready, true);
    assert.deepEqual(read.issues, []);
    assert.deepEqual(
      read.stages.map((stage) => stage.name),
      [
        "lease",
        "session",
        "adapter",
        "execution",
        "subagent",
        "wakeup",
        "notice",
        "reasoning",
      ]
    );
    assert.ok(
      read.stages.every(
        (stage) => stage.status === "completed" || stage.status === "skipped"
      )
    );
    assert.equal(
      read.stages.find((stage) => stage.name === "execution")?.status,
      "completed"
    );
    assert.equal(
      read.stages.find((stage) => stage.name === "subagent")?.status,
      "skipped"
    );
    assert.deepEqual(read.openExecutionIds, [written.executionId]);
    assert.equal(read.executionUnknown, 0);
    assert.equal(read.workspaceRevision, 2);
    assert.deepEqual(read.findingIds, ["f_restart"]);
    assert.deepEqual(read.findingEvidenceRefs, written.findingEvidenceRefs);
    assert.deepEqual(read.uncertainties, written.uncertainties);
    assert.deepEqual(read.coverageReviewedRefs, written.coverageReviewedRefs);
    assert.equal(read.readContent, written.originalContent);
    assert.equal(read.runStatus, "completed");
    assert.equal(read.runEndReason, "final_response");
    assert.equal(read.starts, 0);
    assert.deepEqual(read.statusCalls, [written.executionId]);
    assert.deepEqual(read.cancels, []);
  }
);

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  controlledEnvironment,
  createLiveComposition,
  createLiveSkillCatalog,
  LIVE_IMPLEMENTATION,
} from "../fixtures/live-skill-composition.ts";
import {
  createFileOperationLedger,
} from "../fixtures/durable-operation-ledger.ts";
import { createDurableControlledAdapter } from "../fixtures/durable-controlled-adapter.ts";
import {
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import {
  createQueuedProvider,
  executeArgs,
  runWhenIdle,
  toolCall,
  toolResult,
} from "../fixtures/live-skill-test-helpers.ts";

const IDENTITY = {
  ...LIVE_IMPLEMENTATION,
  registrationId: "reg-live",
  providerRegistrationRevision: "1",
};

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function gatedJournal(base: ExecutionJournal): {
  journal: ExecutionJournal;
  progressWriteStarted: () => boolean;
  release: () => void;
} {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  const journal: ExecutionJournal = {
    reserve: (record) => base.reserve(record),
    get: (executionId) => base.get(executionId),
    findByKey: (binding, sessionId, key) =>
      base.findByKey(binding, sessionId, key),
    listPending: (input) => base.listPending(input),
    async compareAndSet(record, expectedVersion) {
      const existing = await base.get(record.executionId);
      const addsProgress =
        (existing?.progressHistory?.latestRevision ?? 0) !==
          (record.progressHistory?.latestRevision ?? 0) ||
        (existing?.progressHistory?.items.length ?? 0) !==
          (record.progressHistory?.items.length ?? 0);
      if (addsProgress) {
        started = true;
        await gate;
      }
      return base.compareAndSet(record, expectedVersion);
    },
  };
  return {
    journal,
    progressWriteStarted: () => started,
    release: () => release(),
  };
}

test("MindRuntime shutdown reports an incomplete P6 ingress instead of success", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-shutdown-progress-"));
  const ledger = createFileOperationLedger(join(directory, "adapter"));
  const adapter = createDurableControlledAdapter({
    ledger,
    environment: controlledEnvironment(),
    identity: IDENTITY,
    clock: () => Date.now(),
    runStages: async ({ report }) => {
      await report({ stage: "stage-1", summary: "stage 1 confirmed" });
    },
  });
  const gated = gatedJournal(createInMemoryExecutionJournal());
  const catalog = await createLiveSkillCatalog({
    registryFile: join(directory, "registry.json"),
  });
  const provider = createQueuedProvider();
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapterPort: adapter.port,
    journal: gated.journal,
  });
  try {
    provider.push(
      toolResponse([
        toolCall(
          "call_shutdown_progress",
          "skill__execute",
          executeArgs(catalog.baseRef, { target: "shutdown" }),
        ),
      ]),
      textResponse("done"),
    );
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-shutdown-progress",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "start progress" },
    });
    const execute = await toolResult(
      composition,
      session.id,
      "call_shutdown_progress",
    );
    assert.equal(typeof execute.metadata?.externalExecutionId, "string");
    for (let attempt = 0; attempt < 400; attempt += 1) {
      if (gated.progressWriteStarted()) break;
      await sleep(5);
    }
    assert.equal(gated.progressWriteStarted(), true);

    const report = await composition.runtime.shutdown({ timeoutMs: 5_000 });
    assert.equal(report.status, "timed_out");
    assert.ok(
      report.pending.some((item) => item.name === "execution_runtime"),
      JSON.stringify(report.pending),
    );
    assert.equal(
      report.completed.some((item) => item.name === "execution_runtime"),
      false,
    );
    assert.ok(report.progressIngress);
    assert.ok(report.progressIngress.activeWriters >= 1);
    assert.ok(report.progressIngress.undrainedEvents >= 1);
    let settled = false;
    void report.progressIngress.whenSettled.then(() => {
      settled = true;
    });
    gated.release();
    await report.progressIngress.whenSettled;
    assert.equal(settled, true);
    // A retry after whenSettled may complete the step; the drops stay recorded
    // in the first report and the ingress metrics.
    const retry = await composition.runtime.shutdown({ timeoutMs: 5_000 });
    assert.equal(
      retry.completed.some((item) => item.name === "execution_runtime"),
      true,
      JSON.stringify(retry),
    );
    assert.equal(
      retry.pending.some((item) => item.name === "execution_runtime"),
      false,
    );
    assert.equal(retry.progressIngress, undefined);
    const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
    if (evidenceDirectory !== undefined) {
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(
        join(evidenceDirectory, "e5-gc1-shutdown-propagation.json"),
        JSON.stringify(
          {
            scenario: "E5-GC1-A MindRuntime incomplete ingress propagation",
            evidenceLevel:
              "controlled P6 + real MindRuntime composition; not real Minecraft E4",
            commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
            node: process.version,
            pid: process.pid,
            reportStatus: report.status,
            pending: report.pending,
            progressIngress: {
              step: report.progressIngress.step,
              undrainedEvents: report.progressIngress.undrainedEvents,
              activeWriters: report.progressIngress.activeWriters,
              settled,
            },
            retry: {
              status: retry.status,
              executionRuntimeCompleted: retry.completed.some(
                (item) => item.name === "execution_runtime",
              ),
              progressIngressPresent: retry.progressIngress !== undefined,
            },
          },
          null,
          2,
        ),
        "utf8",
      );
    }
  } finally {
    gated.release();
    await composition.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

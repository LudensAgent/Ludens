import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  controlledEnvironment,
  createControlledGrant,
  createLiveComposition,
  createLiveSkillCatalog,
  LIVE_IMPLEMENTATION,
} from "../fixtures/live-skill-composition.ts";
import {
  createFileOperationLedger,
  type DurableOperationLedger,
} from "../fixtures/durable-operation-ledger.ts";
import {
  createDurableControlledAdapter,
  type DurableStageContext,
} from "../fixtures/durable-controlled-adapter.ts";
import { createFileExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import {
  createFileExecutionMaterialStore,
  createSkillExecutionRuntime,
} from "@ludensagent/execution";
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

interface StageController {
  readonly gates: readonly Promise<void>[];
  release(index: number): void;
}

function createStageController(count: number): StageController {
  const releases = new Map<number, () => void>();
  const gates = Array.from(
    { length: count },
    (_, index) =>
      new Promise<void>((resolve) => {
        releases.set(index, resolve);
      }),
  );
  return {
    gates,
    release(index) {
      releases.get(index)?.();
    },
  };
}

async function waitForGate(
  gate: Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted === true) throw new Error("aborted");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((_, reject) => {
    onAbort = () => reject(new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([gate, aborted]);
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function stageRunner(
  controller: StageController,
  options: {
    readonly count: number;
    readonly directory: string;
  },
): (context: DurableStageContext) => Promise<void> {
  return async ({ operationId, signal, report }) => {
    for (let stage = 1; stage <= options.count; stage += 1) {
      await waitForGate(controller.gates[stage - 1]!, signal);
      // A real, confirmable local sub-step: write a marker and read it back
      // before progress is reported.
      const marker = join(
        options.directory,
        `stage-${encodeURIComponent(operationId)}-${stage}.json`,
      );
      await writeFile(marker, JSON.stringify({ operationId, stage }), "utf8");
      const confirmed = JSON.parse(await readFile(marker, "utf8")) as {
        operationId: string;
        stage: number;
      };
      assert.equal(confirmed.operationId, operationId);
      assert.equal(confirmed.stage, stage);
      await report({
        stage: `stage-${stage}`,
        fraction: stage / options.count,
        summary: `stage ${stage} confirmed`,
      });
    }
  };
}

async function waitForJournalStatus(
  journal: ExecutionJournal,
  executionId: string,
  status: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await journal.get(executionId);
    if (record?.lastKnown?.status === status) return;
    if (Date.now() > deadline) {
      throw new Error(
        `execution ${executionId} did not reach journal status ${status}`,
      );
    }
    await sleep(50);
  }
}

async function waitForProgressCount(
  journal: ExecutionJournal,
  executionId: string,
  count: number,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await journal.get(executionId);
    if ((record?.progressHistory?.items.length ?? 0) >= count) return;
    if (Date.now() > deadline) {
      throw new Error(
        `execution ${executionId} did not reach ${count} progress records`,
      );
    }
    await sleep(50);
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

const PROGRESS_READER = resolve(
  import.meta.dirname,
  "../fixtures/progress-reader-child.ts",
);

interface ReaderEvidence {
  readonly pid: number;
  readonly node: string;
  readonly executionId: string | null;
  readonly progressHistory: {
    readonly items: readonly { readonly eventId: string; readonly revision: number }[];
    readonly latestRevision: number;
  } | null;
  readonly lastKnown: { readonly status?: string } | null;
  readonly materialStatus: string | null;
  readonly materialRef: string | null;
}

function readProgressInNewProcess(
  journalDir: string,
  materialsDir: string,
  executionId: string,
): Promise<ReaderEvidence> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [PROGRESS_READER, journalDir, materialsDir, executionId],
      { cwd: resolve(import.meta.dirname, "../../../.."), env: process.env },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error(`progress reader timed out
${stderr}`));
    }, 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(`progress reader exited ${code}
${stderr}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout.trim()) as ReaderEvidence);
      } catch (error) {
        rejectPromise(error);
      }
    });
  });
}

async function waitForTerminalMaterial(
  materialStore: ReturnType<typeof createFileExecutionMaterialStore>,
  executionId: string,
  timeoutMs = 180_000,
): Promise<NonNullable<Awaited<ReturnType<typeof materialStore.findByExecutionId>>>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const material = await materialStore.findByExecutionId(executionId);
    if (
      material !== null &&
      ["completed", "failed", "cancelled", "unknown"].includes(
        material.report.status,
      )
    ) {
      return material;
    }
    if (Date.now() > deadline) {
      throw new Error(`execution ${executionId} did not reach a terminal state`);
    }
    await sleep(250);
  }
}

async function waitForProgress(
  journal: ExecutionJournal,
  executionId: string,
  count: number,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = await journal.get(executionId);
    if ((record?.progressHistory?.items.length ?? 0) >= count) return;
    if (Date.now() > deadline) {
      throw new Error(`execution ${executionId} did not reach ${count} progress records`);
    }
    await sleep(100);
  }
}

async function openLongRunning(
  options: {
    readonly directory: string;
    readonly stages: number;
    readonly resultStatus?: "completed" | "unknown" | "failed";
    readonly threeCall?: boolean;
  },
): Promise<{
  ledger: DurableOperationLedger;
  adapter: ReturnType<typeof createDurableControlledAdapter>;
  controller: StageController;
  composition: Awaited<ReturnType<typeof createLiveComposition>>;
  provider: ReturnType<typeof createQueuedProvider>;
  catalog: Awaited<ReturnType<typeof createLiveSkillCatalog>>;
}> {
  const controller = createStageController(options.stages);
  const ledger = createFileOperationLedger(join(options.directory, "adapter"));
  const adapter = createDurableControlledAdapter({
    ledger,
    environment: controlledEnvironment(),
    identity: IDENTITY,
    clock: () => Date.now(),
    ...(options.resultStatus === undefined
      ? {}
      : { resultStatus: options.resultStatus }),
    runStages: stageRunner(controller, {
      count: options.stages,
      directory: options.directory,
    }),
  });
  const catalog = await createLiveSkillCatalog({
    registryFile: join(options.directory, "registry.json"),
    ...(options.threeCall === true ? { includeThreeCall: true } : {}),
  });
  const provider = createQueuedProvider();
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapterPort: adapter.port,
    journal: createFileExecutionJournal({
      dataDir: join(options.directory, "journal"),
    }),
    materialStore: createFileExecutionMaterialStore({
      dataDir: join(options.directory, "materials"),
    }),
  });
  return { ledger, adapter, controller, composition, provider, catalog };
}

test(
  "LR-01/LR-02: a 120s Derived execution records durable progress across a restart",
  { timeout: 240_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ludens-lr-"));
    const run = await openLongRunning({ directory, stages: 4 });
    const { composition, provider, controller, adapter, catalog } = run;
    try {
      provider.push(
        toolResponse([
          toolCall(
            "call_long_running",
            "skill__execute",
            executeArgs(catalog.derivedRef, { target: "long" }),
          ),
        ]),
        textResponse("done"),
      );
      const session = await composition.runtime.createSession({
        worldSessionId: "world-live-long",
      });
      const startedAt = Date.now();
      await runWhenIdle(composition, {
        trigger: { type: "user_input", content: "start the long survey" },
      });
      const execute = await toolResult(
        composition,
        session.id,
        "call_long_running",
      );
      // The execute handoff returns while P6 owns the running execution.
      const executionId = execute.metadata?.externalExecutionId;
      assert.equal(typeof executionId, "string");
      assert.ok(executionId);

      // Gate release times: 0, 45s, 90s, 120s. Each release lets the Base
      // implementation finish one real sub-step; the timer never emits
      // progress itself.
      controller.release(0);
      await sleep(45_000);
      controller.release(1);
      await sleep(45_000);
      controller.release(2);
      await sleep(30_000);
      controller.release(3);

      const material = await waitForTerminalMaterial(
        composition.materialStore,
        executionId,
      );
      await waitForJournalStatus(
        composition.journal,
        executionId,
        "completed",
      );
      const finishedAt = Date.now();
      assert.equal(material.report.status, "completed");
      assert.ok(
        finishedAt - startedAt >= 120_000,
        `wall clock ${finishedAt - startedAt}ms is below 120s`,
      );

      const record = await composition.journal.get(executionId);
      const history = record?.progressHistory;
      assert.ok(history);
      assert.equal(history.items.length, 8);
      assert.equal(
        history.latestRevision,
        history.items[history.items.length - 1]!.revision,
      );
      assert.equal(history.firstRetainedRevision, history.items[0]!.revision);
      assert.equal(history.truncated, false);
      const span =
        history.items[history.items.length - 1]!.occurredAt -
        history.items[0]!.occurredAt;
      assert.ok(span >= 90_000, `progress span ${span}ms is below 90s`);
      assert.deepEqual(
        history.items.map((item) => item.operationSequence),
        [1, 2, 3, 4, 1, 2, 3, 4],
      );
      assert.equal(
        new Set(history.items.map((item) => item.operationId)).size,
        2,
      );
      assert.deepEqual(
        new Set(history.items.map((item) => item.callId)),
        new Set(["first", "second"]),
      );
      assert.deepEqual(
        new Set(history.items.map((item) => item.path)),
        new Set(["root/steps[0]", "root/steps[1]"]),
      );
      assert.equal(record?.lastKnown?.progress?.summary, "stage 4 confirmed");
      assert.equal(record?.lastKnown?.status, "completed");
      assert.equal(record?.notifications.length, 1);
      assert.deepEqual(composition.journalExecutionIds, [executionId]);
      assert.deepEqual(
        adapter.progressEvents.map((event) => event.sequence),
        [1, 2, 3, 4, 1, 2, 3, 4],
      );
      assert.ok(
        adapter.progressEvents.every(
          (event) =>
            event.environmentRevision ===
            controlledEnvironment().environmentRevision,
        ),
      );
      const ledgerEntries = await run.ledger.list();
      assert.equal(ledgerEntries.length, 2);
      assert.ok(ledgerEntries.every((entry) => entry.executions === 1));
      assert.ok(
        ledgerEntries.every((entry) => entry.result?.status === "completed"),
      );

      // Result paging still works after a progress-heavy execution.
      run.provider.push(
        toolResponse([
          toolCall("call_long_result", "skill__result", { executionId }),
        ]),
        textResponse("done"),
      );
      await runWhenIdle(composition, {
        trigger: { type: "user_input", content: "read the result" },
      });
      const resultPage = await toolResult(
        composition,
        session.id,
        "call_long_result",
      );
      assert.equal(resultPage.metadata?.toolResultStatus, "completed");

      // LR-02: after the Runtime closes, an independent OS process reopens
      // the same durable Journal/material and reads the history.
      await composition.shutdown();
      const reader = await readProgressInNewProcess(
        join(directory, "journal"),
        join(directory, "materials"),
        executionId,
      );
      assert.notEqual(reader.pid, process.pid);
      assert.equal(reader.executionId, executionId);
      assert.equal(reader.materialStatus, "completed");
      assert.equal(reader.progressHistory?.latestRevision, history.latestRevision);
      assert.deepEqual(
        reader.progressHistory?.items.map((item) => item.eventId),
        history.items.map((item) => item.eventId),
      );

      const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
      if (evidenceDirectory !== undefined) {
        const materialFile = join(
          directory,
          "materials",
          `${encodeURIComponent(material.materialRef)}.json`,
        );
        const journalFile = join(
          directory,
          "journal",
          `${encodeURIComponent(executionId)}.json`,
        );
        const adapterFiles = await Promise.all(
          ledgerEntries.map(async (entry) => {
            const path = join(
              directory,
              "adapter",
              `${encodeURIComponent(entry.operationId)}.json`,
            );
            return { operationId: entry.operationId, path, bytes: (await stat(path)).size };
          }),
        );
        const eventBytes = adapter.progressEvents.map((event) =>
          Buffer.byteLength(JSON.stringify(event), "utf8"),
        );
        await mkdir(evidenceDirectory, { recursive: true });
        await writeFile(
          join(evidenceDirectory, "e4-e-lr01.json"),
          JSON.stringify(
            {
              node: process.version,
              pid: process.pid,
              readerPid: reader.pid,
              executionId,
              materialRef: material.materialRef,
              startedAt,
              finishedAt,
              wallClockMs: finishedAt - startedAt,
              progressSpanMs: span,
              operationIds: [
                ...new Set(history.items.map((item) => item.operationId)),
              ],
              calls: history.items.map((item) => ({
                callId: item.callId,
                path: item.path,
                operationSequence: item.operationSequence,
                revision: item.revision,
                occurredAt: item.occurredAt,
                eventId: item.eventId,
              })),
              adapterEvents: adapter.progressEvents,
              p6History: history,
              journalRecord: record,
              adapterLedger: ledgerEntries,
              finalStatus: material.report.status,
              journalExecutionIds: composition.journalExecutionIds,
              resultPaging: {
                toolStatus: resultPage.metadata?.toolResultStatus ?? null,
                contentBytes: Buffer.byteLength(resultPage.content ?? "", "utf8"),
              },
              measurements: {
                materialBytes: (await stat(materialFile)).size,
                journalBytes: (await stat(journalFile)).size,
                adapterLedgerFiles: adapterFiles,
                progressEventBytes: {
                  average:
                    eventBytes.reduce((sum, value) => sum + value, 0) /
                    eventBytes.length,
                  max: Math.max(...eventBytes),
                },
                rssBytes: process.memoryUsage().rss,
                adapterHistoryPerOperation: 4,
                p6HistoryLimit: 32,
                sessionTranscript:
                  "in-memory test Session storage; progress is not copied into transcript messages",
                queueHighWaterMark: "not instrumented (stage-boundary source, no unbounded queue)",
              },
              reader: {
                pid: reader.pid,
                node: reader.node,
                historyEventIds:
                  reader.progressHistory?.items.map((item) => item.eventId) ?? [],
              },
            },
            null,
            2,
          ),
          "utf8",
        );
      }
    } finally {
      await composition.shutdown();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("LR-04: multiple Base calls keep distinct operation, call and path identity", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-lr-multi-"));
  const run = await openLongRunning({
    directory,
    stages: 1,
    threeCall: true,
  });
  try {
    run.controller.release(0);
    run.provider.push(
      toolResponse([
        toolCall(
          "call_multi",
          "skill__execute",
          executeArgs(run.catalog.threeRef!, { target: "multi" }),
        ),
      ]),
      textResponse("done"),
    );
    const session = await run.composition.runtime.createSession({
      worldSessionId: "world-live-multi",
    });
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "run three calls" },
    });
    const execute = await toolResult(run.composition, session.id, "call_multi");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    assert.ok(executionId);
    const material = await waitForTerminalMaterial(
      run.composition.materialStore,
      executionId,
    );
    assert.equal(material.report.status, "completed");
    await waitForJournalStatus(
      run.composition.journal,
      executionId,
      "completed",
    );
    const record = await run.composition.journal.get(executionId);
    const items = record?.progressHistory?.items ?? [];
    assert.equal(items.length, 3);
    assert.equal(new Set(items.map((item) => item.operationId)).size, 3);
    assert.equal(new Set(items.map((item) => item.callId)).size, 3);
    assert.equal(new Set(items.map((item) => item.path)).size, 3);
    assert.equal(
      new Set(items.map((item) => item.eventId)).size,
      items.length,
    );

    run.provider.push(
      toolResponse([
        toolCall("call_multi_result", "skill__result", { executionId }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "read the multi-call result" },
    });
    const resultPage = await toolResult(
      run.composition,
      session.id,
      "call_multi_result",
    );
    assert.equal(resultPage.metadata?.toolResultStatus, "completed");
  } finally {
    await run.composition.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("LR-05: progress never turns an unknown operation into completion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-lr-unknown-"));
  const run = await openLongRunning({
    directory,
    stages: 2,
    resultStatus: "unknown",
  });
  try {
    run.controller.release(0);
    run.controller.release(1);
    run.provider.push(
      toolResponse([
        toolCall(
          "call_unknown",
          "skill__execute",
          executeArgs(run.catalog.derivedRef, { target: "unknown" }),
        ),
      ]),
      textResponse("done"),
    );
    const session = await run.composition.runtime.createSession({
      worldSessionId: "world-live-unknown-progress",
    });
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "run uncertain" },
    });
    const execute = await toolResult(
      run.composition,
      session.id,
      "call_unknown",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    assert.ok(executionId);
    const material = await waitForTerminalMaterial(
      run.composition.materialStore,
      executionId,
    );
    assert.equal(material.report.status, "unknown");
    assert.equal(material.report.completeness, "unknown");
    await waitForProgressCount(
      run.composition.journal,
      executionId,
      2,
    );
    const record = await run.composition.journal.get(executionId);
    // The unknown first call stops the sequence; the second call never runs.
    assert.equal(record?.progressHistory?.items.length, 2);
    assert.equal(record?.lastKnown?.progress?.summary, "stage 2 confirmed");
    assert.notEqual(record?.lastKnown?.status, "completed");
  } finally {
    await run.composition.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("LR-06: the P6 progress history is capped while the latest is retained", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-lr-cap-"));
  const run = await openLongRunning({ directory, stages: 35 });
  try {
    for (let index = 0; index < 35; index += 1) run.controller.release(index);
    run.provider.push(
      toolResponse([
        toolCall(
          "call_cap",
          "skill__execute",
          executeArgs(run.catalog.baseRef, { target: "cap" }),
        ),
      ]),
      textResponse("done"),
    );
    const session = await run.composition.runtime.createSession({
      worldSessionId: "world-live-cap",
    });
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "run many stages" },
    });
    const execute = await toolResult(run.composition, session.id, "call_cap");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    assert.ok(executionId);
    const material = await waitForTerminalMaterial(run.composition.materialStore, executionId);
    await waitForJournalStatus(
      run.composition.journal,
      executionId,
      "completed",
    );
    const record = await run.composition.journal.get(executionId);
    const history = record?.progressHistory;
    // The live ingress may coalesce under terminal settlement, so the live
    // record is bounded rather than necessarily hitting the 32-item cap; the
    // exact cap/truncation path is covered by the P6 unit test.
    assert.ok(history !== undefined);
    assert.ok(history.items.length <= 32);
    assert.equal(
      history.latestRevision,
      history.items[history.items.length - 1]?.revision,
    );
    assert.equal(record?.lastKnown?.progress?.summary, "stage 35 confirmed");
    // E5-E: neither the L4 material nor the bounded history grows with each
    // transient progress record.
    assert.equal(
      JSON.stringify(material).includes("stage 35 confirmed"),
      false,
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(history), "utf8") < 64 * 1024,
      "the capped history must stay small",
    );
  } finally {
    await run.composition.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("LR-07: a real cancel request stops the stage body and fences progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-lr-cancel-"));
  const run = await openLongRunning({ directory, stages: 3 });
  try {
    run.provider.push(
      toolResponse([
        toolCall(
          "call_cancel_long",
          "skill__execute",
          executeArgs(run.catalog.derivedRef, { target: "cancel" }),
        ),
      ]),
      textResponse("done"),
    );
    const session = await run.composition.runtime.createSession({
      worldSessionId: "world-live-cancel-long",
    });
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "start cancellable" },
    });
    const execute = await toolResult(
      run.composition,
      session.id,
      "call_cancel_long",
    );
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    assert.ok(executionId);
    run.controller.release(0);
    await waitForProgress(
      run.composition.journal,
      executionId,
      1,
      10_000,
    );

    run.provider.push(
      toolResponse([
        toolCall("call_long_status", "skill__status", { executionId }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "read progress" },
    });
    const status = await toolResult(
      run.composition,
      session.id,
      "call_long_status",
    );
    assert.equal(status.metadata?.toolResultStatus, "completed");
    assert.match(status.content ?? "", /Latest progress: stage 1 confirmed/);
    assert.equal(
      (status.metadata as { progress?: { summary?: string } }).progress
        ?.summary,
      "stage 1 confirmed",
    );

    run.provider.push(
      toolResponse([
        toolCall("call_cancel_request", "skill__cancel", { executionId }),
      ]),
      textResponse("done"),
    );
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "cancel it" },
    });
    const cancel = await toolResult(
      run.composition,
      session.id,
      "call_cancel_request",
    );
    assert.equal(cancel.metadata?.toolResultStatus, "completed");
    assert.equal(
      (cancel.metadata as { cancelState?: string }).cancelState,
      "requested",
    );

    // The blocked stage gate observes the abort; the runner must not report
    // another stage.
    const material = await waitForTerminalMaterial(
      run.composition.materialStore,
      executionId,
      30_000,
    );
    assert.equal(material.report.status, "cancelled");
    assert.equal(material.report.completeness, "partial");
    await waitForJournalStatus(run.composition.journal, executionId, "cancelled");
    const record = await run.composition.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 1);
    assert.equal(record?.lastKnown?.status, "cancelled");
  } finally {
    await run.composition.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("E5-A: a fresh runtime and adapter do not replay or fabricate progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-e5a-"));
  const run = await openLongRunning({ directory, stages: 2 });
  try {
    run.controller.release(0);
    run.controller.release(1);
    run.provider.push(
      toolResponse([
        toolCall(
          "call_e5a",
          "skill__execute",
          executeArgs(run.catalog.baseRef, { target: "epoch" }),
        ),
      ]),
      textResponse("done"),
    );
    const session = await run.composition.runtime.createSession({
      worldSessionId: "world-e5a",
    });
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "run under epoch one" },
    });
    const execute = await toolResult(run.composition, session.id, "call_e5a");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    assert.ok(executionId);
    const material = await waitForTerminalMaterial(
      run.composition.materialStore,
      executionId,
    );
    assert.equal(material.report.status, "completed");
    await waitForJournalStatus(
      run.composition.journal,
      executionId,
      "completed",
    );
    const original = await run.composition.journal.get(executionId);
    assert.equal(original?.progressHistory?.items.length, 2);
    await run.composition.shutdown();

    // A new process-like instance shares only the durable operation ledger,
    // P6 Journal and L4 material. The operation must not re-run and no
    // synthetic progress may be produced to fill a replay gap.
    const secondLedger = createFileOperationLedger(join(directory, "adapter"));
    const secondAdapter = createDurableControlledAdapter({
      ledger: secondLedger,
      environment: controlledEnvironment(),
      identity: IDENTITY,
      clock: () => Date.now(),
      runStages: async () => {
        throw new Error("a terminal execution must not run stages again");
      },
    });
    const l4 = createSkillExecutionRuntime({
      store: createFileExecutionMaterialStore({
        dataDir: join(directory, "materials"),
      }),
      clock: () => Date.now(),
    });
    try {
      const outcome = await l4.start({
        executionId,
        materialRef: material.materialRef,
        adapter: secondAdapter.port,
        grantAuthority: createControlledGrant().authority,
      });
      assert.equal(outcome.kind, "accepted");
      if (outcome.kind === "accepted") {
        assert.equal(outcome.status, "completed");
      }
      const ledgerEntries = await secondLedger.list();
      assert.ok(
        ledgerEntries.every((entry) => entry.executions === 1),
        "the terminal operation must not be executed again",
      );
      assert.equal(secondAdapter.progressEvents.length, 0);
      assert.equal(secondAdapter.progressListenerCount(), 0);
    } finally {
      await l4.shutdown();
    }

    const reopened = createFileExecutionJournal({
      dataDir: join(directory, "journal"),
    });
    const reopenedRecord = await reopened.get(executionId);
    assert.deepEqual(
      reopenedRecord?.progressHistory?.items.map((item) => item.eventId),
      original?.progressHistory?.items.map((item) => item.eventId),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("E5-C: shutdown releases every progress subscription", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-e5c-"));
  const run = await openLongRunning({ directory, stages: 2 });
  try {
    run.provider.push(
      toolResponse([
        toolCall(
          "call_e5c",
          "skill__execute",
          executeArgs(run.catalog.baseRef, { target: "shutdown" }),
        ),
      ]),
      textResponse("done"),
    );
    const session = await run.composition.runtime.createSession({
      worldSessionId: "world-e5c",
    });
    await runWhenIdle(run.composition, {
      trigger: { type: "user_input", content: "start then shut down" },
    });
    const execute = await toolResult(run.composition, session.id, "call_e5c");
    const executionId = execute.metadata?.externalExecutionId;
    assert.equal(typeof executionId, "string");
    assert.ok(executionId);
    const listenerDeadline = Date.now() + 10_000;
    while (run.adapter.progressListenerCount() === 0) {
      if (Date.now() > listenerDeadline) {
        throw new Error("the progress subscription was never established");
      }
      await sleep(20);
    }
    await run.composition.shutdown();
    assert.equal(run.adapter.progressListenerCount(), 0);
    // A late report from the stopped body cannot reach any subscriber.
    assert.equal(run.adapter.progressEvents.length, 0);
    // E5-C: a new OS process still reads the original execution/material.
    const reader = await readProgressInNewProcess(
      join(directory, "journal"),
      join(directory, "materials"),
      executionId,
    );
    assert.notEqual(reader.pid, process.pid);
    assert.equal(reader.executionId, executionId);
    assert.notEqual(reader.materialStatus, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

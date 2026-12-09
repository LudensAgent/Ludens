/**
 * E5-GC2-B P6 replay reconciliation.
 *
 * Recovery is terminal-first: the Adapter operation status is reconciled
 * before any progress replay. Replay is a bounded read; duplicate, new gap,
 * stale environment and missing capability are distinguished, and no replay
 * path invokes or settles an operation.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createFileExecutionJournal,
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import type {
  ExecutionAccessContext,
  ExecutionControlRecord,
  ExecutionPort,
  ExecutionProgressReplay,
  ExecutionProgressReplayRequest,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
  ExternalStartReply,
} from "@ludensagent/core/execution/types.ts";

const ACCESS: ExecutionAccessContext = {
  sessionId: "ses_replay",
  actor: "agent",
};

const BINDING = { portId: "port", scopeId: "scope" };

function progressItem(
  overrides: Partial<ExecutionControlRecord["progressHistory"]> = {},
  sequence = 1,
  environmentRevision = "env-a",
) {
  return {
    eventId: `progress:exec_replay:op-1:${sequence}`,
    revision: sequence,
    occurredAt: 1_000 + sequence,
    operationId: "op-1",
    callId: "call-1",
    path: "root",
    operationSequence: sequence,
    environmentRevision,
    summary: `step ${sequence}`,
    ...overrides,
  };
}

function historyWith(sequence = 1, environmentRevision = "env-a") {
  return {
    items: [progressItem({}, sequence, environmentRevision)],
    firstRetainedRevision: 1,
    latestRevision: sequence,
    truncated: false,
    operationWatermarks: [
      {
        operationId: "op-1",
        latestSequence: sequence,
        latestEventId: `progress:exec_replay:op-1:${sequence}`,
        latestOccurredAt: 1_000 + sequence,
      },
    ],
    watermarkState: "complete" as const,
  };
}

function seededRecord(
  executionId: string,
  overrides: Partial<ExecutionControlRecord> = {},
): ExecutionControlRecord {
  return {
    executionId,
    origin: {
      sessionId: ACCESS.sessionId,
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_1",
    },
    binding: BINDING,
    capability: "test__long",
    idempotencyKey: `key_${executionId}`,
    requestFingerprint: `fp_${executionId}`,
    resourceKeys: [],
    validity: { decisionVersion: "d1", observedAt: 100 },
    version: 0,
    phase: "prepared",
    createdAt: 500,
    updatedAt: 600,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
    ...overrides,
  };
}

async function seedRecord(
  journal: ExecutionJournal,
  executionId: string,
  overrides: Partial<ExecutionControlRecord> = {},
): Promise<void> {
  const reserved = await journal.reserve(seededRecord(executionId, overrides));
  assert.equal(reserved.kind, "created");
  const record = await journal.get(executionId);
  assert.notEqual(record, null);
  await journal.compareAndSet(
    { ...record!, phase: "dispatching", ...overrides, version: 1, updatedAt: 600 },
    0,
  );
}

interface Harness {
  readonly runtime: ReturnType<typeof createExecutionRuntime>;
  readonly journal: ExecutionJournal;
  readonly requests: ExecutionProgressReplayRequest[];
  readonly starts: number[];
  readonly emit: (event: ExternalExecutionEvent) => void;
}

function createHarness(options: {
  readonly status?: "running" | "completed" | "failed" | "cancelled" | "unknown";
  readonly replay?: (
    request: ExecutionProgressReplayRequest,
  ) => Promise<ExecutionProgressReplay> | ExecutionProgressReplay;
  readonly withoutReplay?: boolean;
  readonly operationStatus?: "completed" | "failed" | "cancelled";
  readonly withoutOperationStatus?: boolean;
  readonly failFirstProgressWrite?: boolean;
  readonly conflictFirstProgressWrite?: boolean;
} = {}): Harness {
  const baseJournal = createInMemoryExecutionJournal();
  let failedProgressWrite = false;
  const journal: ExecutionJournal =
    options.failFirstProgressWrite === true ||
    options.conflictFirstProgressWrite === true
      ? {
          ...baseJournal,
          async compareAndSet(record, expectedVersion) {
            if (!failedProgressWrite) {
              const existing = await baseJournal.get(record.executionId);
              const addsProgress =
                (record.progressHistory?.latestRevision ?? 0) >
                (existing?.progressHistory?.latestRevision ?? 0);
              if (addsProgress) {
                failedProgressWrite = true;
                throw options.conflictFirstProgressWrite === true
                  ? new ExecutionError(
                      "stale_snapshot",
                      "injected progress conflict",
                    )
                  : new Error("journal write failed");
              }
            }
            return baseJournal.compareAndSet(record, expectedVersion);
          },
        }
      : baseJournal;
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const requests: ExecutionProgressReplayRequest[] = [];
  const starts: number[] = [];
  const status = options.status ?? "running";
  const port: ExecutionPort = {
    binding: BINDING,
    async start(input: ExternalExecutionRequest): Promise<ExternalStartReply> {
      starts.push(1);
      return {
        kind: "accepted",
        snapshot: {
          executionId: input.executionId,
          status: "running",
          revision: 1,
          observedAt: 1_000,
          summary: "running",
        },
      };
    },
    async getStatus(executionId) {
      return {
        kind: "known" as const,
        snapshot: {
          executionId,
          status,
          revision: 2,
          observedAt: 2_000,
          summary: status,
        },
      };
    },
    async cancel() {
      return { kind: "unsupported" as const, reason: "not used" };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ...(options.withoutOperationStatus === true
      ? {}
      : {
          async getOperationStatus(operationId: string) {
            return options.operationStatus === undefined
              ? { kind: "unknown" as const, reason: `${operationId} is not terminal` }
              : {
                  kind: "terminal" as const,
                  status: options.operationStatus,
                  summary: options.operationStatus,
                  observedAt: 2_000,
                };
          },
        }),
    ...(options.withoutReplay === true
      ? {}
      : {
          async readOperationProgress(
            request: ExecutionProgressReplayRequest,
          ): Promise<ExecutionProgressReplay> {
            requests.push(request);
            if (options.replay === undefined) {
              return {
                kind: "unsupported",
                operationId: request.operationId,
                reason: "replay not configured",
              };
            }
            return options.replay(request);
          },
        }),
  };
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef() {},
    },
    clock: () => 3_000,
    generateExecutionId: () => "exec_unused",
  });
  return {
    runtime,
    journal,
    requests,
    starts,
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

function page(
  events: Array<{
    sequence: number;
    environmentRevision?: string;
  }>,
  options: {
    firstRetainedSequence?: number | null;
    latestSequence?: number;
    retentionGap?: boolean;
    hasMore?: boolean;
    nextCursor?: string | null;
    environmentRevision?: string;
  } = {},
): ExecutionProgressReplay {
  const environmentRevision = options.environmentRevision ?? "env-a";
  return {
    kind: "page",
    page: {
      operationId: "op-1",
      environmentRevision,
      latestSequence:
        options.latestSequence ??
        events[events.length - 1]?.sequence ??
        0,
      firstRetainedSequence:
        options.firstRetainedSequence === undefined
          ? (events[0]?.sequence ?? null)
          : options.firstRetainedSequence,
      events: events.map((event) => ({
        operationId: "op-1",
        sequence: event.sequence,
        eventId: `op-1:${event.sequence}`,
        occurredAt: 1_000 + event.sequence,
        environmentRevision:
          event.environmentRevision ?? environmentRevision,
        summary: `replayed ${event.sequence}`,
      })),
      retentionGap: options.retentionGap ?? false,
      hasMore: options.hasMore ?? false,
      nextCursor: options.nextCursor ?? null,
    },
  };
}

test("terminal-first: a completed operation is never replayed", async () => {
  const harness = createHarness({
    status: "completed",
    replay: () => {
      throw new Error("replay must not run for a terminal operation");
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 0);
  assert.equal(report.progressEvents, undefined);
  const record = await harness.journal.get("exec_replay");
  assert.equal(record?.lastKnown?.status, "completed");
});

test("a terminal adapter operation status skips replay", async () => {
  const harness = createHarness({
    operationStatus: "completed",
    replay: () => {
      throw new Error("a terminal operation must not be replayed");
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 0);
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_replay_operation_terminal",
    ),
  );
  assert.equal(report.progressEvents ?? 0, 0);
});

test("duplicate replay events are ignored and new ones appended", async () => {
  const harness = createHarness({
    replay: () =>
      page([{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }]),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.deepEqual(harness.requests.map((request) => request.afterSequence), [1]);
  assert.equal(harness.starts.length, 0, "replay never invokes");
  assert.equal(report.progressReplayed, 1);
  assert.equal(report.progressEvents, 2);
  const record = await harness.journal.get("exec_replay");
  assert.deepEqual(
    record?.progressHistory?.items.map((item) => item.operationSequence),
    [1, 2, 3],
  );
  assert.equal(record?.progressHistory?.operationWatermarks?.[0]?.latestSequence, 3);
  const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
  if (evidenceDirectory !== undefined) {
    await mkdir(evidenceDirectory, { recursive: true });
    await writeFile(
      join(evidenceDirectory, "e5-gc2b-reconciliation.json"),
      JSON.stringify(
        {
          scenario: "E5-GC2-B P6 replay reconciliation",
          evidenceLevel:
            "controlled P6 recovery with a controlled replay port; not real Minecraft E4",
          commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
          node: process.version,
          pid: process.pid,
          executionId: "exec_replay",
          replayRequests: harness.requests.length,
          afterSequence: harness.requests[0]?.afterSequence ?? null,
          replayedEvents: report.progressEvents,
          retainedSequences:
            record?.progressHistory?.items.map(
              (item) => item.operationSequence,
            ) ?? [],
          watermarkLatest:
            record?.progressHistory?.operationWatermarks?.[0]
              ?.latestSequence ?? null,
        },
        null,
        2,
      ),
      "utf8",
    );
  }
});

test("a retention gap is persisted without synthesizing events", async () => {
  const harness = createHarness({
    replay: () =>
      page(
        [{ sequence: 3 }, { sequence: 4 }],
        {
          firstRetainedSequence: 3,
          retentionGap: true,
          latestSequence: 4,
        },
      ),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(report.progressEvents, 2);
  const record = await harness.journal.get("exec_replay");
  assert.deepEqual(
    record?.progressHistory?.items.map((item) => item.operationSequence),
    [1, 3, 4],
  );
  const gapItem = record?.progressHistory?.items.find(
    (item) => item.operationSequence === 3,
  );
  assert.deepEqual(gapItem?.gaps, [{ fromSequence: 2, toSequence: 2 }]);
});

test("a stale replay environment is reported and not persisted", async () => {
  const harness = createHarness({
    replay: () =>
      page([{ sequence: 2 }], { environmentRevision: "env-b" }),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_replay_environment_mismatch",
    ),
  );
  assert.equal(report.progressEvents ?? 0, 0);
  const record = await harness.journal.get("exec_replay");
  assert.deepEqual(
    record?.progressHistory?.items.map((item) => item.operationSequence),
    [1],
  );
});

test("missing capabilities are reported, never treated as zero progress", async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly replay?: (
      request: ExecutionProgressReplayRequest,
    ) => ExecutionProgressReplay;
    readonly withoutReplay?: boolean;
    readonly code: string;
  }> = [
    {
      name: "unsupported result",
      replay: () => ({
        kind: "unsupported",
        operationId: "op-1",
        reason: "no replay",
      }),
      code: "progress_replay_unsupported",
    },
    {
      name: "missing port method",
      withoutReplay: true,
      code: "progress_replay_unsupported",
    },
    {
      name: "unknown operation",
      replay: () => ({
        kind: "unknown_operation",
        operationId: "op-1",
        reason: "not found",
      }),
      code: "progress_replay_unknown_operation",
    },
    {
      name: "unavailable record",
      replay: () => ({
        kind: "unavailable",
        operationId: "op-1",
        reason: "store failed",
      }),
      code: "progress_replay_unavailable",
    },
  ];
  for (const testCase of cases) {
    const harness = createHarness({
      ...(testCase.replay === undefined ? {} : { replay: testCase.replay }),
      ...(testCase.withoutReplay === true ? { withoutReplay: true } : {}),
    });
    await seedRecord(harness.journal, "exec_replay", {
      progressHistory: historyWith(),
    });
    const report = await harness.runtime.recover({
      sessionId: ACCESS.sessionId,
    });
    assert.ok(
      report.issues.some((issue) => issue.code === testCase.code),
      `${testCase.name}: ${JSON.stringify(report.issues)}`,
    );
    assert.equal(report.progressEvents ?? 0, 0, testCase.name);
  }
});

test("pagination follows nextCursor and stays bounded per recovery", async () => {
  const harness = createHarness({
    replay: (request) =>
      request.cursor === undefined
        ? page([{ sequence: 2 }], {
            hasMore: true,
            nextCursor: "cursor-1",
            latestSequence: 3,
          })
        : page([{ sequence: 3 }], { latestSequence: 3 }),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.deepEqual(
    harness.requests.map((request) => ({
      afterSequence: request.afterSequence,
      cursor: request.cursor,
    })),
    [
      { afterSequence: 1, cursor: undefined },
      { afterSequence: undefined, cursor: "cursor-1" },
    ],
  );
  assert.equal(report.progressEvents, 2);
});

test("a throwing replay is an issue, not a recovery failure", async () => {
  const harness = createHarness({
    replay: () => {
      throw new Error("adapter replay exploded");
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.ok(
    report.issues.some((issue) => issue.code === "progress_replay_failed"),
  );
  assert.equal(report.progressEvents ?? 0, 0);
});

test("an execution without persisted progress reports replay unavailable", async () => {
  const harness = createHarness({
    replay: () => page([{ sequence: 1 }]),
  });
  await seedRecord(harness.journal, "exec_replay");
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 0);
  assert.ok(
    report.issues.some((issue) => issue.code === "progress_replay_unavailable"),
  );
  assert.equal(report.progressEvents, undefined);
});

test("a port without replay does not degrade ordinary recovery", async () => {
  const harness = createHarness({ withoutReplay: true, withoutOperationStatus: true });
  await seedRecord(harness.journal, "exec_replay");
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 0);
  assert.equal(
    report.issues.some((issue) => issue.code.startsWith("progress_replay")),
    false,
  );
});

test("a watermark without replay anchors reports unavailable", async () => {
  const harness = createHarness({
    replay: () => page([{ sequence: 2 }]),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: {
      items: [],
      firstRetainedRevision: 1,
      latestRevision: 1,
      truncated: true,
      operationWatermarks: [
        {
          operationId: "op-1",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-1:1",
          latestOccurredAt: 1_001,
        },
      ],
      watermarkState: "complete",
    },
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_replay_unavailable",
    ),
  );
  assert.equal(report.progressEvents, undefined);
});

test("a cancelled recovery stops replay", async () => {
  const harness = createHarness({
    replay: () => page([{ sequence: 2 }]),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    harness.runtime.recover({ sessionId: ACCESS.sessionId }, controller.signal),
    (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === "cancelled",
  );
});

test("the replay page loop is bounded and reports remaining progress", async () => {
  let calls = 0;
  const harness = createHarness({
    replay: () => {
      calls += 1;
      return page([{ sequence: 1 + calls }], {
        hasMore: true,
        nextCursor: `cursor-${calls}`,
        latestSequence: 100,
      });
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(calls, 8, "the page bound stops a never-ending cursor");
  assert.ok(
    report.issues.some((issue) => issue.code === "progress_replay_bounded"),
  );
});

test("multiple operations are reconciled independently", async () => {
  const harness = createHarness({
    replay: (request) => ({
      kind: "page",
      page: {
        operationId: request.operationId,
        environmentRevision: "env-a",
        latestSequence: 2,
        firstRetainedSequence: 1,
        events: [
          {
            operationId: request.operationId,
            sequence: 2,
            eventId: `${request.operationId}:2`,
            occurredAt: 1_002,
            environmentRevision: "env-a",
            summary: "replayed 2",
          },
        ],
        retentionGap: false,
        hasMore: false,
        nextCursor: null,
      },
    }),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: {
      items: [
        progressItem({}, 1),
        {
          eventId: "progress:exec_replay:op-2:1",
          revision: 2,
          occurredAt: 1_001,
          operationId: "op-2",
          callId: "call-2",
          path: "root",
          operationSequence: 1,
          environmentRevision: "env-a",
          summary: "op 2 step 1",
        },
      ],
      firstRetainedRevision: 1,
      latestRevision: 2,
      truncated: false,
      operationWatermarks: [
        {
          operationId: "op-1",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-1:1",
          latestOccurredAt: 1_001,
        },
        {
          operationId: "op-2",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-2:1",
          latestOccurredAt: 1_001,
        },
      ],
      watermarkState: "complete",
    },
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 2);
  assert.deepEqual(
    harness.requests.map((request) => request.operationId).sort(),
    ["op-1", "op-2"],
  );
  assert.equal(report.progressEvents, 2);
});

test("a journal without watermarks is treated as legacy and not replayed", async () => {
  const harness = createHarness({
    replay: () => {
      throw new Error("legacy journals must not be replayed");
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: {
      items: [
        {
          ...progressItem({}, 1),
          environmentRevision: undefined,
        },
      ],
      firstRetainedRevision: 1,
      latestRevision: 1,
      truncated: false,
    },
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 0);
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_replay_legacy_unavailable",
    ),
  );
});

test("a retention gap without retained events is reported", async () => {
  const harness = createHarness({
    replay: () =>
      page([], {
        firstRetainedSequence: 5,
        latestSequence: 5,
        retentionGap: true,
      }),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_replay_retention_gap",
    ),
  );
  assert.equal(report.progressEvents ?? 0, 0);
});

test("legacy watermarks make replay explicitly unavailable", async () => {
  const harness = createHarness({
    replay: () => {
      throw new Error("legacy journals must not be replayed");
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: {
      items: [progressItem({}, 1)],
      firstRetainedRevision: 1,
      latestRevision: 1,
      truncated: true,
      operationWatermarks: [
        {
          operationId: "op-1",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-1:1",
          latestOccurredAt: 1_001,
        },
      ],
      watermarkState: "legacy",
    },
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 0);
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_replay_legacy_unavailable",
    ),
  );
});

test("a truncated operation replays from its watermark anchors", async () => {
  const harness = createHarness({
    replay: () => page([{ sequence: 2 }]),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: {
      items: [],
      firstRetainedRevision: 1,
      latestRevision: 1,
      truncated: true,
      operationWatermarks: [
        {
          operationId: "op-1",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-1:1",
          latestOccurredAt: 1_001,
          callId: "call-1",
          path: "root",
          environmentRevision: "env-a",
        },
      ],
      watermarkState: "complete",
    },
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(report.progressEvents, 1, JSON.stringify(report));
  const record = await harness.journal.get("exec_replay");
  assert.deepEqual(
    record?.progressHistory?.items.map((item) => item.operationSequence),
    [2],
  );
});

test("replay without an operation status capability is deferred", async () => {
  const requests: unknown[] = [];
  const harness = createHarness({
    withoutOperationStatus: true,
    replay: (request) => {
      requests.push(request);
      return page([{ sequence: 2 }]);
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(requests.length, 0);
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_operation_status_unsupported",
    ),
  );
  assert.equal(report.progressEvents ?? 0, 0);
});

test("a replay without a known admission environment is unfenced and reported", async () => {
  const harness = createHarness({
    replay: () => page([{ sequence: 2 }], { environmentRevision: "env-b" }),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: {
      items: [],
      firstRetainedRevision: 1,
      latestRevision: 1,
      truncated: true,
      operationWatermarks: [
        {
          operationId: "op-1",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-1:1",
          latestOccurredAt: 1_001,
          callId: "call-1",
          path: "root",
        },
      ],
      watermarkState: "complete",
    },
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(report.progressEvents, 1);
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "progress_replay_environment_unknown",
    ),
  );
});

test("an oversized composed event id is rejected, not persisted", async () => {
  const harness = createHarness({
    replay: () => ({
      kind: "page",
      page: {
        operationId: "op-1",
        environmentRevision: "env-a",
        latestSequence: 2,
        firstRetainedSequence: 2,
        events: [
          {
            operationId: "op-1",
            sequence: 2,
            eventId: "x".repeat(240),
            occurredAt: 1_002,
            environmentRevision: "env-a",
            summary: "too long",
          },
        ],
        retentionGap: false,
        hasMore: true,
        nextCursor: "cursor-1",
      },
    }),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(harness.requests.length, 1, "the operation stops on failure");
  assert.ok(
    report.issues.some(
      (issue) =>
        issue.code === "progress_replay_invalid" &&
        /composed event id/.test(issue.message ?? ""),
    ),
  );
  assert.equal(report.progressEvents ?? 0, 0);
});

test("a transient conflict during replay is retried", async () => {
  const harness = createHarness({
    conflictFirstProgressWrite: true,
    replay: () => page([{ sequence: 2 }]),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(report.progressEvents, 1);
  assert.equal(
    report.issues.some((issue) => issue.code === "progress_replay_failed"),
    false,
  );
});

test("a journal failure during replay is reported as replay failure", async () => {
  const harness = createHarness({
    failFirstProgressWrite: true,
    replay: () => page([{ sequence: 2 }]),
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.ok(
    report.issues.some((issue) => issue.code === "progress_replay_failed"),
  );
  assert.equal(report.progressEvents ?? 0, 0);
});

test("a malformed replay page stops that operation", async () => {
  // Force malformation through the untyped adapter port boundary.
  // A page declaring events: [] is valid; force malformation by making flags
  // strings through the untyped port boundary.
  const malformedHarness = createHarness({
    replay: () =>
      ({
        kind: "page",
        page: {
          operationId: "op-1",
          environmentRevision: "env-a",
          latestSequence: 1,
          firstRetainedSequence: 1,
          events: [],
          retentionGap: "yes",
          hasMore: false,
          nextCursor: null,
        },
      }) as unknown as ExecutionProgressReplay,
  });
  await seedRecord(malformedHarness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await malformedHarness.runtime.recover({
    sessionId: ACCESS.sessionId,
  });
  assert.ok(
    report.issues.some((issue) => issue.code === "progress_replay_invalid"),
  );
  assert.equal(report.progressEvents ?? 0, 0);
});

test("the per-operation event cap stops replay with a bounded issue", async () => {
  const requests: ExecutionProgressReplayRequest[] = [];
  const harness = createHarness({
    replay: (request) => {
      requests.push(request);
      const pageIndex =
        request.cursor === undefined
          ? 1
          : Number(request.cursor.replace("c-", ""));
      const events = Array.from({ length: 32 }, (_, index) => ({
        sequence: (pageIndex - 1) * 32 + index + 2,
      }));
      return page(events, {
        latestSequence: 400,
        hasMore: true,
        nextCursor: `c-${pageIndex + 1}`,
      });
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(requests.length, 8);
  assert.ok(
    report.issues.some((issue) => issue.code === "progress_replay_bounded"),
  );
  assert.equal(report.progressEvents, 256);
});

test("the total event cap stops before the next operation", async () => {
  const requested: string[] = [];
  const harness = createHarness({
    replay: (request) => {
      requested.push(request.operationId);
      const pageIndex =
        request.cursor === undefined
          ? 1
          : Number(request.cursor.replace("c-", ""));
      const events = Array.from({ length: 32 }, (_, index) => ({
        sequence: (pageIndex - 1) * 32 + index + 2,
      }));
      return {
        kind: "page",
        page: {
          operationId: request.operationId,
          environmentRevision: "env-a",
          latestSequence: 300,
          firstRetainedSequence: (pageIndex - 1) * 32 + 2,
          events: events.map((event) => ({
            operationId: request.operationId,
            sequence: event.sequence,
            eventId: `${request.operationId}:${event.sequence}`,
            occurredAt: 1_000 + event.sequence,
            environmentRevision: "env-a",
            summary: `event ${event.sequence}`,
          })),
          retentionGap: false,
          hasMore: pageIndex < 8,
          nextCursor: pageIndex < 8 ? `c-${pageIndex + 1}` : null,
        },
      };
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: {
      items: [
        progressItem({}, 1),
        {
          eventId: "progress:exec_replay:op-2:1",
          revision: 2,
          occurredAt: 1_001,
          operationId: "op-2",
          callId: "call-2",
          path: "root",
          operationSequence: 1,
          environmentRevision: "env-a",
          summary: "op 2 step 1",
        },
      ],
      firstRetainedRevision: 1,
      latestRevision: 2,
      truncated: false,
      operationWatermarks: [
        {
          operationId: "op-1",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-1:1",
          latestOccurredAt: 1_001,
        },
        {
          operationId: "op-2",
          latestSequence: 1,
          latestEventId: "progress:exec_replay:op-2:1",
          latestOccurredAt: 1_001,
        },
      ],
      watermarkState: "complete",
    },
  });
  const report = await harness.runtime.recover({ sessionId: ACCESS.sessionId });
  assert.equal(requested.length, 8);
  assert.ok(requested.every((operationId) => operationId === "op-1"));
  assert.ok(
    report.issues.some((issue) => issue.code === "progress_replay_bounded"),
  );
});

test("an abort inside the replay loop cancels recovery", async () => {
  const controller = new AbortController();
  const harness = createHarness({
    replay: () => {
      controller.abort();
      return page([{ sequence: 2 }], {
        hasMore: true,
        nextCursor: "cursor-1",
        latestSequence: 2,
      });
    },
  });
  await seedRecord(harness.journal, "exec_replay", {
    progressHistory: historyWith(),
  });
  await assert.rejects(
    harness.runtime.recover({ sessionId: ACCESS.sessionId }, controller.signal),
    (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === "cancelled",
  );
});

test("a new runtime reconciles replay from the same file journal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-replay-restart-"));
  try {
    const journalA = createFileExecutionJournal({ dataDir: directory });
    const listenersA = new Set<(event: ExternalExecutionEvent) => void>();
    const portA: ExecutionPort = {
      binding: BINDING,
      async start(input) {
        return {
          kind: "accepted",
          snapshot: {
            executionId: input.executionId,
            status: "running",
            revision: 1,
            observedAt: 1_000,
            summary: "running",
          },
        };
      },
      async getStatus() {
        return { kind: "unknown", reason: "not used" };
      },
      async cancel() {
        return { kind: "unsupported", reason: "not used" };
      },
      subscribe(listener) {
        listenersA.add(listener);
        return () => listenersA.delete(listener);
      },
    };
    const runtimeA = createExecutionRuntime({
      port: portA,
      journal: journalA,
      originValidator: { async validate() { return { valid: true }; } },
      sessions: { async recordExecutionRef() {} },
      clock: () => 4_000,
    });
    const started = await runtimeA.start(
      {
        sessionId: ACCESS.sessionId,
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "call_1",
        capability: "test__long",
        arguments: {},
      },
      ACCESS,
    );
    assert.equal(started.kind, "accepted");
    const executionId =
      started.kind === "accepted" ? started.executionId : "unused";
    for (const listener of [...listenersA]) {
      listener({
        eventId: `progress:${executionId}:op-1:1`,
        executionId,
        revision: 1,
        occurredAt: 1_001,
        type: "progress",
        summary: "step 1",
        progress: {
          eventId: `progress:${executionId}:op-1:1`,
          occurredAt: 1_001,
          operationId: "op-1",
          callId: "call-1",
          path: "root",
          operationSequence: 1,
          environmentRevision: "env-a",
          summary: "step 1",
        },
      });
    }
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const current = await journalA.get(executionId);
      if ((current?.progressHistory?.items.length ?? 0) > 0) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    await runtimeA.shutdown();

    const journalB = createFileExecutionJournal({ dataDir: directory });
    const replayRequests: ExecutionProgressReplayRequest[] = [];
    const portB: ExecutionPort = {
      binding: BINDING,
      async start() {
        throw new Error("start is not part of this scenario");
      },
      async getStatus(id) {
        return {
          kind: "known",
          snapshot: {
            executionId: id,
            status: "running",
            revision: 2,
            observedAt: 2_000,
            summary: "running",
          },
        };
      },
      async cancel() {
        return { kind: "unsupported", reason: "not used" };
      },
      subscribe() {
        return () => undefined;
      },
      async getOperationStatus() {
        return { kind: "unknown", reason: "still running" };
      },
      async readOperationProgress(request) {
        replayRequests.push(request);
        return {
          kind: "page",
          page: {
            operationId: request.operationId,
            environmentRevision: "env-a",
            latestSequence: 3,
            firstRetainedSequence: 1,
            events: [2, 3].map((sequence) => ({
              operationId: request.operationId,
              sequence,
              eventId: `${request.operationId}:${sequence}`,
              occurredAt: 1_000 + sequence,
              environmentRevision: "env-a",
              summary: `step ${sequence}`,
            })),
            retentionGap: false,
            hasMore: false,
            nextCursor: null,
          },
        };
      },
    };
    const runtimeB = createExecutionRuntime({
      port: portB,
      journal: journalB,
      originValidator: { async validate() { return { valid: true }; } },
      sessions: { async recordExecutionRef() {} },
      clock: () => 5_000,
    });
    const report = await runtimeB.recover({ sessionId: ACCESS.sessionId });
    assert.equal(report.progressEvents, 2);
    assert.equal(replayRequests.length, 1);
    const record = await journalB.get(executionId);
    assert.deepEqual(
      record?.progressHistory?.items.map((item) => item.operationSequence),
      [1, 2, 3],
    );
    await runtimeB.shutdown();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

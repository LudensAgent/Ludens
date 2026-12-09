import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import {
  createFileExecutionJournal,
  createInMemoryExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import type {
  ExecutionAccessContext,
  ExecutionJournal,
  ExecutionPort,
  ExecutionProgressEvidence,
  ExecutionProgressRecord,
  ExecutionStartRequest,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
  ExternalStartReply,
} from "@ludensagent/core/execution";
import type { ExecutionRef } from "@ludensagent/core/session/types.ts";

const ACCESS: ExecutionAccessContext = {
  sessionId: "ses_progress",
  actor: "agent",
};

function request(
  overrides: Partial<ExecutionStartRequest> = {},
): ExecutionStartRequest {
  return {
    sessionId: ACCESS.sessionId,
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    capability: "example.long_task",
    arguments: { target: "north" },
    ...overrides,
  };
}

function createHarness(
  options: {
    journal?: ExecutionJournal;
    onNotice?: (executionId: string) => void;
    onEventError?: (error: unknown, event: ExternalExecutionEvent) => void;
    binding?: { portId: string; scopeId: string };
  } = {},
) {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const journal = options.journal ?? createInMemoryExecutionJournal();
  const binding = options.binding ?? { portId: "port", scopeId: "scope" };
  const port: ExecutionPort = {
    binding,
    async start(input: ExternalExecutionRequest): Promise<ExternalStartReply> {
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
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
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
      async recordExecutionRef(_ref: ExecutionRef) {},
    },
    clock: () => 2_000,
    ...(options.onNotice === undefined ? {} : { onNotice: options.onNotice }),
    ...(options.onEventError === undefined
      ? {}
      : { onEventError: options.onEventError }),
  });
  const emit = (event: ExternalExecutionEvent): void => {
    for (const listener of [...listeners]) listener(event);
  };
  return { runtime, journal, emit };
}

async function startExecution(
  runtime: ReturnType<typeof createExecutionRuntime>,
  startRequest: ExecutionStartRequest = request(),
): Promise<string> {
  const result = await runtime.start(startRequest, ACCESS);
  assert.equal(result.kind, "accepted");
  if (result.kind !== "accepted") throw new Error("start was rejected");
  return result.executionId;
}

function progressEvent(
  executionId: string,
  revision: number,
  overrides: {
    readonly eventId?: string;
    readonly summary?: string;
    readonly progressOverrides?: Partial<ExecutionProgressEvidence>;
  } = {},
): ExternalExecutionEvent {
  const operationId = overrides.progressOverrides?.operationId ?? "op_1";
  const eventId =
    overrides.eventId ??
    `${executionId}:progress:${operationId}:${revision}`;
  const summary = overrides.summary ?? `step ${revision}`;
  return {
    eventId,
    executionId,
    revision,
    occurredAt: 1_000 + revision,
    type: "progress",
    summary,
    progress: {
      eventId,
      occurredAt: 1_000 + revision,
      operationId,
      callId: "call_1",
      path: "root",
      operationSequence: revision,
      stage: `stage-${revision}`,
      fraction: Math.min(1, revision / 10),
      summary,
      ...overrides.progressOverrides,
    },
  };
}

async function flush(ms = 10): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitForProgressCount(
  journal: ExecutionJournal,
  executionId: string,
  count: number,
  timeoutMs = 2_000,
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
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("progress is persisted with bounded history and never creates a notice", async () => {
  let notices = 0;
  const harness = createHarness({ onNotice: () => (notices += 1) });
  try {
    const executionId = await startExecution(harness.runtime);
    for (let revision = 1; revision <= 3; revision += 1) {
      harness.emit(progressEvent(executionId, revision));
    }
    await flush();
    const record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 3);
    assert.equal(record?.progressHistory?.firstRetainedRevision, 1);
    assert.equal(record?.progressHistory?.latestRevision, 3);
    assert.equal(record?.progressHistory?.truncated, false);
    assert.deepEqual(record?.lastKnown?.progress, {
      stage: "stage-3",
      fraction: 0.3,
      summary: "step 3",
    });
    assert.equal(record?.notifications.length, 0);
    assert.equal(notices, 0);

    const page = await harness.runtime.getProgress(executionId, ACCESS);
    assert.deepEqual(
      page.items.map((item) => item.revision),
      [1, 2, 3],
    );
    assert.equal(page.executionId, executionId);
    assert.equal(page.truncated, false);
    assert.equal(page.nextCursor, undefined);
  } finally {
    await harness.runtime.shutdown();
  }
});

test("duplicate, conflicting and stale sequences are fenced by the watermark", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(progressEvent(executionId, 1));
    await flush();
    harness.emit(progressEvent(executionId, 2));
    await flush();

    // Same identity at the same sequence: idempotent.
    harness.emit(progressEvent(executionId, 2));
    await flush();
    let record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 2);
    assert.equal(record?.lastIssue?.code, "progress_ignored");
    assert.deepEqual(
      record?.progressHistory?.operationWatermarks?.map((watermark) => [
        watermark.operationId,
        watermark.latestSequence,
      ]),
      [["op_1", 2]],
    );

    // A different identity at the same sequence is an identity conflict.
    harness.emit(
      progressEvent(executionId, 2, {
        eventId: `${executionId}:other`,
        progressOverrides: { eventId: `${executionId}:progress:other` },
      }),
    );
    await flush();
    record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 2);
    assert.equal(record?.lastIssue?.code, "progress_identity_conflict");

    // A sequence below the watermark is a stale replay.
    harness.emit(
      progressEvent(executionId, 1, {
        eventId: `${executionId}:old`,
        progressOverrides: { eventId: `${executionId}:progress:old` },
      }),
    );
    await flush();
    record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 2);
    assert.equal(record?.lastIssue?.code, "progress_stale");

    // A reset L4 revision counter is only an ordering hint; a genuinely new
    // operation sequence is still accepted with a normalized P6 revision.
    harness.emit({
      ...progressEvent(executionId, 3),
      revision: 1,
    });
    await flush();
    record = await harness.journal.get(executionId);
    assert.deepEqual(
      record?.progressHistory?.items.map((item) => item.operationSequence),
      [1, 2, 3],
    );
    assert.deepEqual(
      record?.progressHistory?.items.map((item) => item.revision),
      [1, 2, 3],
    );
    assert.equal(
      record?.progressHistory?.operationWatermarks?.[0]?.latestSequence,
      3,
    );
  } finally {
    await harness.runtime.shutdown();
  }
});

test("history is capped, truncation is explicit and cursors page within it", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    for (let revision = 1; revision <= 40; revision += 1) {
      harness.emit(progressEvent(executionId, revision));
    }
    await waitForProgressCount(harness.journal, executionId, 32);
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const current = await harness.journal.get(executionId);
      if ((current?.progressHistory?.latestRevision ?? 0) >= 40) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 32);
    assert.equal(record?.progressHistory?.firstRetainedRevision, 9);
    assert.equal(record?.progressHistory?.latestRevision, 40);
    assert.equal(record?.progressHistory?.truncated, true);
    assert.equal(record?.lastKnown?.progress?.summary, "step 40");

    const first = await harness.runtime.getProgress(executionId, ACCESS, {
      limit: 10,
    });
    assert.deepEqual(
      first.items.map((item) => item.revision),
      [9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
    );
    assert.equal(first.truncated, true);
    assert.ok(first.nextCursor);

    const second = await harness.runtime.getProgress(executionId, ACCESS, {
      limit: 10,
      cursor: first.nextCursor,
    });
    assert.deepEqual(
      second.items.map((item) => item.revision),
      [19, 20, 21, 22, 23, 24, 25, 26, 27, 28],
    );

    // A new progress record changes the history revision: the old cursor is
    // stale rather than silently returning a shifted window.
    harness.emit(progressEvent(executionId, 41));
    await flush();
    await assert.rejects(
      () =>
        harness.runtime.getProgress(executionId, ACCESS, {
          limit: 10,
          cursor: first.nextCursor,
        }),
      (error: unknown) =>
        error instanceof ExecutionError && error.code === "stale_cursor",
    );
  } finally {
    await harness.runtime.shutdown();
  }
});

test("progress is fenced after a terminal snapshot but the terminal notice remains", async () => {
  let notices = 0;
  const harness = createHarness({ onNotice: () => (notices += 1) });
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(progressEvent(executionId, 1));
    await flush();
    harness.emit({
      eventId: `${executionId}:completed`,
      executionId,
      revision: 2,
      occurredAt: 1_002,
      type: "completed",
      summary: "finished",
      resultRefs: ["result:1"],
    });
    await flush();
    harness.emit(progressEvent(executionId, 3, { summary: "late progress" }));
    await flush();
    const record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 1);
    assert.equal(record?.lastKnown?.status, "completed");
    assert.equal(record?.lastKnown?.progress?.summary, "step 1");
    assert.equal(record?.notifications.length, 1);
    assert.equal(notices, 1);
  } finally {
    await harness.runtime.shutdown();
  }
});

test("progress query is session-scoped, bounded and validates cursors", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(progressEvent(executionId, 1));
    await flush();

    await assert.rejects(
      () =>
        harness.runtime.getProgress(executionId, {
          sessionId: "ses_other",
          actor: "agent",
        }),
      (error: unknown) =>
        error instanceof ExecutionError && error.code === "permission_denied",
    );
    await assert.rejects(
      () =>
        harness.runtime.getProgress(executionId, ACCESS, { limit: 0 }),
      (error: unknown) =>
        error instanceof ExecutionError && error.code === "invalid_input",
    );
    await assert.rejects(
      () =>
        harness.runtime.getProgress(executionId, ACCESS, {
          cursor: "not-a-cursor",
        }),
      (error: unknown) =>
        error instanceof ExecutionError && error.code === "invalid_input",
    );
    await assert.rejects(
      () =>
        harness.runtime.getProgress(executionId, ACCESS, {
          cursor: `1:0:${encodeURIComponent("another-execution")}`,
        }),
      (error: unknown) =>
        error instanceof ExecutionError && error.code === "invalid_input",
    );
  } finally {
    await harness.runtime.shutdown();
  }
});

test("file journal reopens progress history and records without progress stay readable", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "p6-progress-"));
  try {
    const journal = createFileExecutionJournal({ dataDir });
    const first = createHarness({ journal });
    const executionId = await startExecution(first.runtime);
    first.emit(progressEvent(executionId, 1));
    first.emit(progressEvent(executionId, 2));
    await flush();
    await first.runtime.shutdown();

    const reopened = createHarness({
      journal: createFileExecutionJournal({ dataDir }),
    });
    try {
      const page = await reopened.runtime.getProgress(executionId, ACCESS);
      assert.deepEqual(
        page.items.map((item) => item.revision),
        [1, 2],
      );
      assert.equal(page.items[0]?.operationId, "op_1");
      const record = await reopened.journal.get(executionId);
      assert.equal(record?.lastKnown?.progress?.summary, "step 2");
    } finally {
      await reopened.runtime.shutdown();
    }

    const noProgress = createHarness({
      journal: createFileExecutionJournal({ dataDir }),
    });
    try {
      const otherId = await startExecution(
        noProgress.runtime,
        request({ toolCallId: "call_2" }),
      );
      const page = await noProgress.runtime.getProgress(otherId, ACCESS);
      assert.deepEqual(page.items, []);
      assert.equal(page.firstRetainedRevision, 0);
      assert.equal(page.latestRevision, 0);
      assert.equal(page.truncated, false);
    } finally {
      await noProgress.runtime.shutdown();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a status snapshot after progress preserves the latest progress", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(progressEvent(executionId, 1));
    await flush();
    harness.emit({
      eventId: `${executionId}:status`,
      executionId,
      revision: 2,
      occurredAt: 1_002,
      type: "progress",
      summary: "still running",
      snapshot: {
        executionId,
        status: "running",
        revision: 2,
        observedAt: 1_002,
        summary: "still running",
      },
    });
    await flush();
    const record = await harness.journal.get(executionId);
    assert.equal(record?.lastKnown?.summary, "still running");
    assert.deepEqual(record?.lastKnown?.progress, {
      stage: "stage-1",
      fraction: 0.1,
      summary: "step 1",
    });
  } finally {
    await harness.runtime.shutdown();
  }
});


test("progress for an unknown or foreign execution is rejected without writing", async () => {
  const errors: unknown[] = [];
  const harness = createHarness({
    onEventError: (error) => errors.push(error),
  });
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(progressEvent("exec_missing", 1));
    await flush();
    assert.ok(
      errors.some(
        (error) =>
          error instanceof ExecutionError &&
          error.code === "execution_not_found",
      ),
    );
    assert.equal(await harness.journal.get("exec_missing"), null);

    const foreign = createHarness({
      journal: harness.journal,
      binding: { portId: "other-port", scopeId: "scope" },
      onEventError: (error) => errors.push(error),
    });
    try {
      foreign.emit(progressEvent(executionId, 2));
      await flush();
      assert.ok(
        errors.some(
          (error) =>
            error instanceof ExecutionError &&
            error.code === "binding_mismatch",
        ),
      );
      const record = await harness.journal.get(executionId);
      assert.equal(
        record?.progressHistory?.items.some(
          (item) => item.revision === 2,
        ) ?? false,
        false,
      );
      await assert.rejects(
        () => foreign.runtime.getProgress(executionId, ACCESS),
        (error: unknown) =>
          error instanceof ExecutionError &&
          error.code === "binding_mismatch",
      );
    } finally {
      await foreign.runtime.shutdown();
    }

    await assert.rejects(
      () => harness.runtime.getProgress("exec_missing", ACCESS),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "execution_not_found",
    );
    await assert.rejects(
      () =>
        harness.runtime.getProgress(executionId, ACCESS, {
          limit: 51,
        }),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "invalid_input",
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        harness.runtime.getProgress(executionId, ACCESS, {
          signal: controller.signal,
        }),
      (error: unknown) =>
        error instanceof ExecutionError && error.code === "cancelled",
    );
  } finally {
    await harness.runtime.shutdown();
  }
});

test("progress summary bounds are shared by validation and persistence", async () => {
  const errors: unknown[] = [];
  const harness = createHarness({ onEventError: (error) => errors.push(error) });
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(progressEvent(executionId, 1, { summary: "x".repeat(1_500) }));
    await flush();
    assert.ok(
      errors.some(
        (error) =>
          error instanceof ExecutionError && error.code === "invalid_input",
      ),
    );
    assert.equal((await harness.journal.get(executionId))?.progressHistory, undefined);

    harness.emit(progressEvent(executionId, 2, { summary: "y".repeat(1_024) }));
    await flush();
    const history = (await harness.journal.get(executionId))?.progressHistory;
    assert.equal(history?.items.length, 1);
    assert.equal(history?.items[0]?.summary.length, 1_024);
  } finally {
    await harness.runtime.shutdown();
  }
});

test("the runtime exposes the bounded ingress shutdown result", async () => {
  const harness = createHarness();
  await harness.runtime.shutdown();
  const result = harness.runtime.getProgressIngressShutdown();
  assert.ok(result);
  assert.equal(result.status, "drained");
  assert.equal(result.undrainedEvents, 0);
  await result.whenSettled;
});

test("watermarks dedupe events after the bounded history has truncated", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    for (let sequence = 1; sequence <= 40; sequence += 1) {
      harness.emit(progressEvent(executionId, sequence));
    }
    await waitForProgressCount(harness.journal, executionId, 32);
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const current = await harness.journal.get(executionId);
      if ((current?.progressHistory?.latestRevision ?? 0) >= 40) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    let record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 32);
    assert.equal(
      record?.progressHistory?.operationWatermarks?.[0]?.latestSequence,
      40,
    );
    // The retained window no longer contains sequence 1; the watermark does.
    harness.emit(
      progressEvent(executionId, 1, {
        eventId: `${executionId}:replay-1`,
        progressOverrides: {
          eventId: `${executionId}:progress:replay-1`,
        },
      }),
    );
    await flush();
    record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 32);
    assert.equal(record?.lastIssue?.code, "progress_stale");
    assert.equal(
      record?.progressHistory?.operationWatermarks?.[0]?.latestSequence,
      40,
    );
    const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
    if (evidenceDirectory !== undefined) {
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(
        join(evidenceDirectory, "e5-gc1-watermarks.json"),
        JSON.stringify(
          {
            scenario: "E5-GC1-B truncation replay watermark",
            evidenceLevel: "controlled P6 watermark; not real Minecraft E4",
            commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
            node: process.version,
            pid: process.pid,
            executionId,
            emitted: 40,
            retainedItems: record?.progressHistory?.items.length ?? 0,
            truncated: record?.progressHistory?.truncated ?? null,
            watermark: record?.progressHistory?.operationWatermarks?.[0] ?? null,
            watermarkState: record?.progressHistory?.watermarkState ?? null,
            replay: {
              sequence: 1,
              eventId: `${executionId}:replay-1`,
              result: record?.lastIssue?.code ?? null,
            },
          },
          null,
          2,
        ),
        "utf8",
      );
    }
  } finally {
    await harness.runtime.shutdown();
  }
});

test("a sequence jump is accepted and records the gap fact", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(progressEvent(executionId, 1));
    await flush();
    harness.emit(progressEvent(executionId, 4));
    await flush();
    const record = await harness.journal.get(executionId);
    assert.deepEqual(
      record?.progressHistory?.items.map((item) => item.operationSequence),
      [1, 4],
    );
    assert.deepEqual(record?.progressHistory?.items[1]?.gaps, [
      { fromSequence: 2, toSequence: 3 },
    ]);
    assert.equal(
      record?.progressHistory?.operationWatermarks?.[0]?.latestSequence,
      4,
    );
  } finally {
    await harness.runtime.shutdown();
  }
});

test("each operation keeps an independent watermark", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    harness.emit(
      progressEvent(executionId, 1, {
        progressOverrides: { operationId: "op_a" },
      }),
    );
    harness.emit(
      progressEvent(executionId, 1, {
        progressOverrides: { operationId: "op_b" },
      }),
    );
    await flush();
    const record = await harness.journal.get(executionId);
    assert.deepEqual(
      record?.progressHistory?.operationWatermarks?.map((watermark) => [
        watermark.operationId,
        watermark.latestSequence,
      ]),
      [
        ["op_a", 1],
        ["op_b", 1],
      ],
    );
    assert.equal(record?.progressHistory?.items.length, 2);
  } finally {
    await harness.runtime.shutdown();
  }
});

test("the operation watermark limit fails closed without evicting", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    for (let index = 1; index <= 64; index += 1) {
      harness.emit(
        progressEvent(executionId, 1, {
          progressOverrides: { operationId: `op_${index}` },
        }),
      );
    }
    await flush(200);
    harness.emit(
      progressEvent(executionId, 1, {
        progressOverrides: { operationId: "op_65" },
      }),
    );
    await flush(200);
    const record = await harness.journal.get(executionId);
    assert.equal(
      record?.progressHistory?.operationWatermarks?.length,
      64,
    );
    assert.equal(record?.lastIssue?.code, "progress_watermark_limit");
    assert.equal(
      record?.progressHistory?.operationWatermarks?.some(
        (watermark) => watermark.operationId === "op_65",
      ),
      false,
    );
  } finally {
    await harness.runtime.shutdown();
  }
});

test("file journal watermarks survive reopen and still reject a replay", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "p6-watermark-"));
  try {
    const journal = createFileExecutionJournal({ dataDir });
    const first = createHarness({ journal });
    const executionId = await startExecution(first.runtime);
    first.emit(progressEvent(executionId, 1));
    first.emit(progressEvent(executionId, 2));
    await flush();
    await first.runtime.shutdown();

    const reopenedJournal = createFileExecutionJournal({ dataDir });
    const reopenedRecord = await reopenedJournal.get(executionId);
    assert.equal(
      reopenedRecord?.progressHistory?.operationWatermarks?.[0]
        ?.latestSequence,
      2,
    );
    const reopened = createHarness({ journal: reopenedJournal });
    try {
      reopened.emit(
        progressEvent(executionId, 1, {
          eventId: `${executionId}:replay`,
          progressOverrides: {
            eventId: `${executionId}:progress:replay`,
          },
        }),
      );
      await flush();
      const record = await reopened.journal.get(executionId);
      assert.equal(record?.progressHistory?.items.length, 2);
      assert.equal(record?.lastIssue?.code, "progress_stale");
      assert.equal(
        record?.progressHistory?.operationWatermarks?.[0]?.latestSequence,
        2,
      );
    } finally {
      await reopened.runtime.shutdown();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a pre-watermark journal is readable and rebuilds a legacy watermark", async () => {
  const harness = createHarness();
  try {
    const executionId = await startExecution(harness.runtime);
    const record = await harness.journal.get(executionId);
    assert.ok(record);
    const legacyItem: ExecutionProgressRecord = {
      eventId: "legacy:1",
      revision: 1,
      occurredAt: 1_000,
      operationId: "op_legacy",
      callId: "call_1",
      path: "root",
      operationSequence: 1,
      summary: "legacy step 1",
    };
    await harness.journal.compareAndSet(
      {
        ...record,
        version: record.version + 1,
        updatedAt: record.updatedAt,
        progressHistory: {
          items: [legacyItem],
          firstRetainedRevision: 1,
          latestRevision: 1,
          truncated: false,
        },
      },
      record.version,
    );
    const legacy = await harness.journal.get(executionId);
    assert.equal(legacy?.progressHistory?.operationWatermarks, undefined);

    harness.emit(
      progressEvent(executionId, 2, {
        progressOverrides: { operationId: "op_legacy" },
      }),
    );
    await flush();
    const updated = await harness.journal.get(executionId);
    assert.equal(updated?.progressHistory?.watermarkState, "legacy");
    assert.equal(
      updated?.progressHistory?.operationWatermarks?.[0]?.latestSequence,
      2,
    );
    assert.equal(updated?.progressHistory?.items.length, 2);

    harness.emit(
      progressEvent(executionId, 1, {
        eventId: "legacy:replay",
        progressOverrides: {
          operationId: "op_legacy",
          eventId: "legacy:replay",
        },
      }),
    );
    await flush();
    const afterReplay = await harness.journal.get(executionId);
    assert.equal(afterReplay?.progressHistory?.items.length, 2);
    assert.equal(afterReplay?.lastIssue?.code, "progress_stale");
  } finally {
    await harness.runtime.shutdown();
  }
});

test("the durable P6 terminal fence survives a new ingress", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "p6-terminal-fence-"));
  try {
    const journal = createFileExecutionJournal({ dataDir });
    const first = createHarness({ journal });
    const executionId = await startExecution(first.runtime);
    first.emit(progressEvent(executionId, 1));
    first.emit({
      eventId: `${executionId}:completed`,
      executionId,
      revision: 10,
      occurredAt: 1_100,
      type: "completed",
      summary: "finished",
    });
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const record = await first.journal.get(executionId);
      if (record?.lastKnown?.status === "completed") break;
      await flush();
    }
    await first.runtime.shutdown();

    // A new runtime has an empty in-memory closing fence; the durable P6
    // terminal fence must still reject late progress.
    const reopened = createHarness({
      journal: createFileExecutionJournal({ dataDir }),
    });
    try {
      reopened.emit(progressEvent(executionId, 2));
      // The ingress is asynchronous; wait for the durable diagnostic rather
      // than assuming one event-loop turn is enough.
      let record = await reopened.journal.get(executionId);
      for (let attempt = 0; attempt < 400; attempt += 1) {
        if (record?.lastIssue?.code === "progress_after_terminal") break;
        await flush();
        record = await reopened.journal.get(executionId);
      }
      assert.equal(record?.progressHistory?.items.length, 1);
      assert.equal(record?.lastKnown?.status, "completed");
      assert.equal(record?.lastIssue?.code, "progress_after_terminal");
    } finally {
      await reopened.runtime.shutdown();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

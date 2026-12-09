import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import {
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import {
  createExecutionRuntime,
  createProgressIngress,
  type ExecutionProgressIngressMetrics,
} from "@ludensagent/core/execution";
import type {
  ExecutionAccessContext,
  ExecutionProgressRecord,
  ExecutionStartRequest,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
  ExternalStartReply,
  ExecutionPort,
} from "@ludensagent/core/execution";
import type { ExecutionRef } from "@ludensagent/core/session/types.ts";

const ACCESS: ExecutionAccessContext = {
  sessionId: "ses_ingress",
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
    arguments: {},
    ...overrides,
  };
}

interface JournalControls {
  gate?: Promise<void>;
  gateExecutionId?: string;
  failRemaining: number;
  conflictRemaining: number;
  progressWrites: number;
  failedWrites: number;
}

function controlledJournal(
  base: ExecutionJournal,
  controls: JournalControls,
): ExecutionJournal {
  return {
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
      if (
        addsProgress &&
        (controls.gateExecutionId === undefined ||
          controls.gateExecutionId === record.executionId)
      ) {
        controls.progressWrites += 1;
        if (controls.gate !== undefined) await controls.gate;
        if (controls.failRemaining > 0) {
          controls.failRemaining -= 1;
          controls.failedWrites += 1;
          throw new ExecutionError("journal_write_failed", "injected failure");
        }
        if (controls.conflictRemaining > 0) {
          controls.conflictRemaining -= 1;
          throw new ExecutionError("stale_snapshot", "injected conflict");
        }
      }
      return base.compareAndSet(record, expectedVersion);
    },
  };
}

interface Harness {
  readonly runtime: ReturnType<typeof createExecutionRuntime>;
  readonly journal: ExecutionJournal;
  readonly controls: JournalControls;
  readonly metrics: ExecutionProgressIngressMetrics[];
  readonly errors: unknown[];
  readonly emit: (event: ExternalExecutionEvent) => void;
  start(overrides?: Partial<ExecutionStartRequest>): Promise<string>;
}

function createHarness(
  overrides: {
    readonly gate?: Promise<void>;
    readonly gateExecutionId?: string;
    readonly failRemaining?: number;
    readonly conflictRemaining?: number;
    readonly shutdownTimeoutMs?: number;
  } = {},
): Harness {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const base = createInMemoryExecutionJournal();
  const controls: JournalControls = {
    ...(overrides.gate === undefined ? {} : { gate: overrides.gate }),
    ...(overrides.gateExecutionId === undefined
      ? {}
      : { gateExecutionId: overrides.gateExecutionId }),
    failRemaining: overrides.failRemaining ?? 0,
    conflictRemaining: overrides.conflictRemaining ?? 0,
    progressWrites: 0,
    failedWrites: 0,
  };
  const journal = controlledJournal(base, controls);
  const metrics: ExecutionProgressIngressMetrics[] = [];
  const errors: unknown[] = [];
  const port: ExecutionPort = {
    binding: { portId: "port", scopeId: "scope" },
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
    onEventError: (error) => errors.push(error),
    onProgressIngress: (value) => metrics.push(value),
    ...(overrides.shutdownTimeoutMs === undefined
      ? {}
      : { progressIngressShutdownTimeoutMs: overrides.shutdownTimeoutMs }),
  });
  return {
    runtime,
    journal,
    controls,
    metrics,
    errors,
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
    async start(startOverrides = {}) {
      const result = await runtime.start(request(startOverrides), ACCESS);
      assert.equal(result.kind, "accepted");
      if (result.kind !== "accepted") throw new Error("start rejected");
      return result.executionId;
    },
  };
}

function progressEvent(
  executionId: string,
  sequence: number,
  overrides: Partial<ExecutionProgressRecord> = {},
): ExternalExecutionEvent {
  const operationId = overrides.operationId ?? "op_1";
  const eventId = overrides.eventId ?? `${operationId}:${sequence}`;
  return {
    eventId: `progress:${executionId}:${eventId}`,
    executionId,
    revision: sequence,
    occurredAt: 1_000 + sequence,
    type: "progress",
    summary: overrides.summary ?? `step ${sequence}`,
    progress: {
      eventId: `progress:${executionId}:${eventId}`,
      occurredAt: 1_000 + sequence,
      operationId,
      callId: overrides.callId ?? "call_1",
      path: overrides.path ?? "root",
      operationSequence: sequence,
      summary: overrides.summary ?? `step ${sequence}`,
    },
  };
}

function terminalEvent(executionId: string): ExternalExecutionEvent {
  return {
    eventId: `progress:${executionId}:terminal`,
    executionId,
    revision: 99_999,
    occurredAt: 2_000,
    type: "completed",
    summary: "finished",
    resultRefs: ["result:1"],
  };
}

function importantEvent(executionId: string): ExternalExecutionEvent {
  return {
    eventId: `progress:${executionId}:important`,
    executionId,
    revision: 50_000,
    occurredAt: 1_900,
    type: "important_event",
    summary: "needs attention",
    resultRefs: ["evidence:1"],
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("condition was not reached");
}

function latestMetrics(
  metrics: readonly ExecutionProgressIngressMetrics[],
): ExecutionProgressIngressMetrics {
  const last = metrics[metrics.length - 1];
  assert.ok(last);
  return last;
}

test("a burst is coalesced within the per-execution bounds and accounted for", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate });
  try {
    const executionId = await harness.start();
    for (let sequence = 1; sequence <= 200; sequence += 1) {
      harness.emit(progressEvent(executionId, sequence));
    }
    await waitFor(() => harness.metrics.length > 0);
    const peak = latestMetrics(harness.metrics);
    assert.ok(peak.pendingEvents <= 64, `pending ${peak.pendingEvents}`);
    assert.ok(peak.pendingBytes <= 128 * 1024, `bytes ${peak.pendingBytes}`);
    assert.ok(peak.highWaterEvents <= 64);
    release();
    await waitFor(() => {
      const current = latestMetrics(harness.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    const finalMetrics = latestMetrics(harness.metrics);
    const record = await harness.journal.get(executionId);
    const persisted = (record?.progressHistory?.items ?? []).reduce(
      (sum, item) => sum + (item.coalescedCount ?? 1),
      0,
    );
    assert.equal(finalMetrics.accepted + finalMetrics.dropped, 200);
    assert.equal(finalMetrics.persistedEvents, finalMetrics.accepted);
    assert.ok(finalMetrics.coalesced > 0);
    assert.ok(persisted > 0);
    const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
    if (evidenceDirectory !== undefined) {
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(
        join(evidenceDirectory, "e5-gc1-ingress.json"),
        JSON.stringify(
          {
            scenario: "E5-GC1-A / GC1-P6-03/04/05 burst",
            evidenceLevel:
              "controlled P6 ingress; not real Minecraft E4",
            commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
            node: process.version,
            pid: process.pid,
            executionId,
            emitted: 200,
            bounds: {
              globalPendingEvents: 512,
              perExecutionPendingEvents: 64,
              globalPendingBytes: 1_048_576,
              perExecutionPendingBytes: 131_072,
              maxActiveWriters: 4,
            },
            peak: {
              pendingEvents: peak.pendingEvents,
              pendingBytes: peak.pendingBytes,
              highWaterEvents: peak.highWaterEvents,
              highWaterBytes: peak.highWaterBytes,
              activeWriters: peak.activeWriters,
            },
            final: finalMetrics,
            accounted:
              finalMetrics.accepted + finalMetrics.dropped === 200,
            persistedEvents: finalMetrics.persistedEvents,
            failedEvents: finalMetrics.failedEvents,
            coalescedCountsPersisted: persisted,
          },
          null,
          2,
        ),
        "utf8",
      );
    }
    assert.ok(finalMetrics.highWaterEvents <= 64);
    for (const item of record?.progressHistory?.items ?? []) {
      if ((item.coalescedCount ?? 1) > 1) {
        assert.ok(
          (item.firstOperationSequence ?? item.operationSequence) <=
            item.operationSequence,
        );
      }
    }
  } finally {
    release();
    await harness.runtime.shutdown();
  }
});

test("a terminal event lands during a progress flood and fences later progress", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate });
  try {
    const executionId = await harness.start();
    for (let sequence = 1; sequence <= 120; sequence += 1) {
      harness.emit(progressEvent(executionId, sequence));
    }
    harness.emit(terminalEvent(executionId));
    release();
    await waitFor(() => {
      const current = latestMetrics(harness.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    await sleep(20);
    const record = await harness.journal.get(executionId);
    assert.equal(record?.lastKnown?.status, "completed");
    assert.equal(record?.notifications.length, 1);
    const countAfterTerminal = record?.progressHistory?.items.length ?? 0;
    harness.emit(progressEvent(executionId, 500));
    await sleep(30);
    const after = await harness.journal.get(executionId);
    assert.equal(after?.progressHistory?.items.length, countAfterTerminal);
    assert.equal(after?.lastKnown?.status, "completed");
    assert.ok(
      latestMetrics(harness.metrics).rejectedAfterTerminal >= 1,
    );
    assert.ok(
      harness.errors.some((error) =>
        /terminal admission/.test(String(error)),
      ),
    );
  } finally {
    release();
    await harness.runtime.shutdown();
  }
});

test("an important event is not starved by a progress backlog", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate });
  try {
    const executionId = await harness.start();
    for (let sequence = 1; sequence <= 100; sequence += 1) {
      harness.emit(progressEvent(executionId, sequence));
    }
    harness.emit(importantEvent(executionId));
    release();
    await waitFor(() => {
      const current = latestMetrics(harness.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    await sleep(20);
    const record = await harness.journal.get(executionId);
    assert.equal(record?.notifications.length, 1);
    assert.equal(
      record?.notifications[0]?.notice.type,
      "important_event",
    );
  } finally {
    release();
    await harness.runtime.shutdown();
  }
});

test("a transient CAS conflict is retried and a persistent failure is diagnosed", async () => {
  const conflict = createHarness({ conflictRemaining: 1 });
  try {
    const executionId = await conflict.start();
    conflict.emit(progressEvent(executionId, 1));
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await conflict.journal.get(executionId);
      if ((current?.progressHistory?.items.length ?? 0) === 1) break;
      await sleep(5);
    }
    const record = await conflict.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 1);
    assert.equal(
      record?.progressHistory?.operationWatermarks?.[0]?.latestSequence,
      1,
    );
    assert.ok(latestMetrics(conflict.metrics).writeRetries >= 1);
  } finally {
    await conflict.runtime.shutdown();
  }

  const failure = createHarness({ failRemaining: 5 });
  try {
    const executionId = await failure.start();
    for (let sequence = 1; sequence <= 5; sequence += 1) {
      failure.emit(progressEvent(executionId, sequence));
    }
    await waitFor(() => {
      const current = latestMetrics(failure.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    await sleep(20);
    assert.ok(failure.errors.length > 0);
    assert.ok(latestMetrics(failure.metrics).writeFailures >= 1);
    assert.equal(
      (await failure.journal.get(executionId))?.progressHistory,
      undefined,
    );
  } finally {
    await failure.runtime.shutdown();
  }
});

test("executions are isolated: a gated execution does not starve another", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate, gateExecutionId: "exec_gated" });
  try {
    const slow = await harness.start();
    harness.controls.gateExecutionId = slow;
    const fast = await harness.start({ toolCallId: "call_2" });
    for (let sequence = 1; sequence <= 40; sequence += 1) {
      harness.emit(progressEvent(slow, sequence));
    }
    for (let sequence = 1; sequence <= 3; sequence += 1) {
      harness.emit(progressEvent(fast, sequence));
    }
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const fastRecord = await harness.journal.get(fast);
      if ((fastRecord?.progressHistory?.items.length ?? 0) === 3) break;
      await sleep(5);
    }
    const fastRecord = await harness.journal.get(fast);
    assert.equal(fastRecord?.progressHistory?.items.length, 3);
    assert.ok(latestMetrics(harness.metrics).pendingEvents <= 64);
    release();
    await waitFor(() => {
      const current = latestMetrics(harness.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    const slowRecord = await harness.journal.get(slow);
    assert.ok((slowRecord?.progressHistory?.items.length ?? 0) > 0);
  } finally {
    release();
    await harness.runtime.shutdown();
  }
});

test("shutdown with a blocked backlog is bounded and reports the undrained work", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate, shutdownTimeoutMs: 40 });
  const executionId = await harness.start();
  for (let sequence = 1; sequence <= 20; sequence += 1) {
    harness.emit(progressEvent(executionId, sequence));
  }
  const started = Date.now();
  await harness.runtime.shutdown();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `shutdown took ${elapsed}ms`);
  assert.ok(latestMetrics(harness.metrics).undrainedAtShutdown > 0);
  release();
});

test("the global pending bound holds across many executions", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate });
  try {
    const executions: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      executions.push(
        await harness.start({ toolCallId: `call_${index}` }),
      );
    }
    for (const executionId of executions) {
      for (let sequence = 1; sequence <= 70; sequence += 1) {
        harness.emit(progressEvent(executionId, sequence));
      }
    }
    await waitFor(() => harness.metrics.length > 0);
    const peak = latestMetrics(harness.metrics);
    assert.ok(peak.pendingEvents <= 512, `pending ${peak.pendingEvents}`);
    assert.ok(peak.pendingBytes <= 1024 * 1024, `bytes ${peak.pendingBytes}`);
    assert.ok(peak.highWaterEvents <= 512);
    const maxWriters = Math.max(
      ...harness.metrics.map((entry) => entry.activeWriters),
    );
    assert.ok(maxWriters <= 4, `writers ${maxWriters}`);
    release();
    await waitFor(() => {
      const current = latestMetrics(harness.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    const finalMetrics = latestMetrics(harness.metrics);
    assert.equal(finalMetrics.accepted + finalMetrics.dropped, 700);
    assert.equal(finalMetrics.persistedEvents, finalMetrics.accepted);
    assert.ok(finalMetrics.dropped > 0);
  } finally {
    release();
    await harness.runtime.shutdown();
  }
});

test("terminal settlement preserves a sequence gap inside merged progress", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate });
  try {
    const executionId = await harness.start();
    for (const sequence of [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 17, 18, 19, 20]) {
      harness.emit(progressEvent(executionId, sequence));
    }
    harness.emit(terminalEvent(executionId));
    release();
    await waitFor(() => {
      const current = latestMetrics(harness.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    await sleep(20);
    const record = await harness.journal.get(executionId);
    assert.equal(record?.lastKnown?.status, "completed");
    const merged = (record?.progressHistory?.items ?? []).find(
      (item) => (item.coalescedCount ?? 1) > 1,
    );
    assert.ok(merged);
    assert.ok(merged.gaps);
    assert.ok(
      merged.gaps.some(
        (gap) => gap.fromSequence <= 16 && gap.toSequence >= 16,
      ),
      `gaps ${JSON.stringify(merged.gaps)}`,
    );
  } finally {
    release();
    await harness.runtime.shutdown();
  }
});

test("direct ingress enforces the global mailbox bound and reports a drop", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => {
      await gate;
      return { kind: "persisted" };
    },
    processControl: async () => undefined,
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
  });
  try {
    for (let index = 0; index < 129; index += 1) {
      ingress.push(progressEvent(`exec_mailbox_${index}`, 1));
    }
    await sleep(10);
    const metrics = ingress.metrics();
    assert.equal(metrics.dropped, 1);
    assert.equal(errors.length, 1);
    assert.ok(
      metrics.pendingExecutions >= 124 &&
        metrics.pendingExecutions <= 128,
    );
  } finally {
    release();
    await ingress.shutdown();
  }
});

test("direct ingress caps pending important events globally", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: () => gate,
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
  });
  try {
    for (let index = 0; index < 9; index += 1) {
      const executionId = `exec_important_${index}`;
      for (let sequence = 0; sequence < 32; sequence += 1) {
        ingress.push(importantEvent(executionId));
      }
    }
    await sleep(10);
    const metrics = ingress.metrics();
    assert.ok(metrics.dropped >= 28 && metrics.dropped <= 32);
    assert.equal(errors.length, metrics.dropped);
  } finally {
    release();
    await ingress.shutdown();
  }
});

test("direct ingress lowers the first sequence when an older event is coalesced", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const processed: ExternalExecutionEvent[] = [];
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event);
      await gate;
      return { kind: "persisted" };
    },
    processControl: async () => undefined,
    report: () => undefined,
    shutdownDrainTimeoutMs: 40,
  });
  try {
    for (let sequence = 2; sequence <= 66; sequence += 1) {
      ingress.push(progressEvent("exec_older", sequence));
    }
    ingress.push(progressEvent("exec_older", 1));
    release();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (ingress.metrics().pendingEvents === 0) break;
      await sleep(5);
    }
    const merged = processed.find(
      (event) =>
        event.progress !== undefined &&
        (event.progress.coalescedCount ?? 1) > 1,
    );
    assert.ok(merged?.progress);
    assert.equal(merged.progress.firstOperationSequence, 1);
    assert.ok((merged.progress.coalescedCount ?? 0) >= 2);
  } finally {
    release();
    await ingress.shutdown();
  }
});

test("direct shutdown reports an in-flight writer as undrained", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ingress = createProgressIngress({
    processProgress: async () => {
      await gate;
      return { kind: "persisted" };
    },
    processControl: async () => undefined,
    report: () => undefined,
    shutdownDrainTimeoutMs: 30,
  });
  ingress.push(progressEvent("exec_inflight", 1));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (ingress.metrics().activeWriters === 1) break;
    await sleep(5);
  }
  const result = await ingress.shutdown();
  assert.equal(result.status, "incomplete");
  assert.ok(result.undrainedEvents >= 1);
  assert.ok(result.activeWriters >= 1);
  assert.ok(ingress.metrics().undrainedAtShutdown >= 1);
  // The in-flight writer is not cancelled; the contract exposes whenSettled
  // instead of pretending the write stopped.
  let settled = false;
  void result.whenSettled.then(() => {
    settled = true;
  });
  assert.equal(settled, false);
  release();
  await result.whenSettled;
  assert.equal(settled, true);
  assert.equal(ingress.metrics().activeWriters, 0);
});

test("direct ingress extends an existing coalescing gap and survives a throwing observer", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const processed: ExternalExecutionEvent[] = [];
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event);
      await gate;
      return { kind: "persisted" };
    },
    processControl: async () => undefined,
    report: () => undefined,
    onMetrics: () => {
      throw new Error("observer failed");
    },
    shutdownDrainTimeoutMs: 40,
  });
  try {
    for (let sequence = 2; sequence <= 65; sequence += 1) {
      ingress.push(progressEvent("exec_gap", sequence));
    }
    ingress.push(progressEvent("exec_gap", 68));
    ingress.push(progressEvent("exec_gap", 70));
    ingress.push(progressEvent("exec_gap", 72));
    release();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (ingress.metrics().pendingEvents === 0) break;
      await sleep(5);
    }
    const merged = processed.find(
      (event) =>
        event.progress?.gaps?.some(
          (gap) => gap.fromSequence === 69,
        ) ?? false,
    );
    assert.ok(merged?.progress?.gaps);
    // Exact ranges: 70 was received, so only 69 and 71 are missing.
    assert.deepEqual(merged.progress.gaps, [
      { fromSequence: 69, toSequence: 69 },
      { fromSequence: 71, toSequence: 71 },
    ]);
    assert.equal(merged.progress.operationSequence, 72);
  } finally {
    release();
    await ingress.shutdown();
  }
});

test("direct ingress drops events pushed after shutdown", async () => {
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async () => undefined,
    report: () => undefined,
    shutdownDrainTimeoutMs: 20,
  });
  await ingress.shutdown();
  const before = ingress.metrics().dropped;
  ingress.push(progressEvent("exec_after_shutdown", 1));
  assert.equal(ingress.metrics().dropped, before + 1);
});

test("direct ingress reports a terminal control failure without crashing", async () => {
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async () => {
      throw new Error("control failed");
    },
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 20,
  });
  ingress.push(terminalEvent("exec_terminal_error"));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (errors.length > 0) break;
    await sleep(5);
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /control failed/);
  await ingress.shutdown();
});

test("terminal outranks a continuous important stream", async () => {
  const processed: string[] = [];
  let ingress!: ReturnType<typeof createProgressIngress>;
  let replenish = true;
  ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      processed.push(event.type);
      if (event.type === "important_event" && replenish) {
        ingress.push(importantEvent("exec_priority"));
      }
    },
    report: () => undefined,
    shutdownDrainTimeoutMs: 50,
  });
  for (let index = 0; index < 10; index += 1) {
    ingress.push(importantEvent("exec_priority"));
  }
  await sleep(5);
  ingress.push(terminalEvent("exec_priority"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (processed.includes("completed")) break;
    await sleep(5);
  }
  replenish = false;
  assert.ok(processed.includes("completed"));
  // The terminal is processed within a bounded number of control steps; a
  // continuous important stream must not starve it.
  assert.ok(
    processed.indexOf("completed") <= 32,
    `terminal position ${processed.indexOf("completed")} in ${processed.join(",")}`,
  );
  await ingress.shutdown();
});

test("a persistent terminal write failure is reported and bounded", async () => {
  let attempts = 0;
  const processed: string[] = [];
  const errors: Array<{ event: ExternalExecutionEvent; error: unknown }> = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (event.type === "completed") {
        attempts += 1;
        throw new Error("journal down");
      }
      processed.push(event.type);
    },
    report: (error, event) => errors.push({ event, error }),
    shutdownDrainTimeoutMs: 50,
  });
  ingress.push(terminalEvent("exec_terminal_failure"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ingress.metrics().terminalFailures === 1) break;
    await sleep(5);
  }
  assert.equal(attempts, 3);
  assert.equal(ingress.metrics().terminalFailures, 1);
  assert.ok(
    errors.some(
      (entry) =>
        entry.event.type === "completed" &&
        /terminal persistence failed/.test(String(entry.error)),
    ),
  );
  // The failure does not block the mailbox for other facts.
  ingress.push(importantEvent("exec_terminal_failure"));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (processed.includes("important_event")) break;
    await sleep(5);
  }
  assert.ok(processed.includes("important_event"));
  await ingress.shutdown();
});

test("a late coalesced sequence removes its gap instead of leaving a false miss", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const processed: ExternalExecutionEvent[] = [];
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event);
      await gate;
      return { kind: "persisted" };
    },
    processControl: async () => undefined,
    report: () => undefined,
    shutdownDrainTimeoutMs: 40,
  });
  try {
    for (let sequence = 2; sequence <= 66; sequence += 1) {
      ingress.push(progressEvent("exec_fill", sequence));
    }
    ingress.push(progressEvent("exec_fill", 68));
    ingress.push(progressEvent("exec_fill", 67));
    release();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (ingress.metrics().pendingEvents === 0) break;
      await sleep(5);
    }
    const merged = processed.find(
      (event) =>
        event.progress !== undefined &&
        (event.progress.coalescedCount ?? 1) > 1,
    );
    assert.ok(merged?.progress);
    assert.equal(merged.progress.operationSequence, 68);
    assert.equal(
      merged.progress.gaps?.some(
        (gap) => gap.fromSequence <= 67 && gap.toSequence >= 67,
      ) ?? false,
      false,
    );
  } finally {
    release();
    await ingress.shutdown();
  }
});

test("disjoint coalesced gaps stay separate instead of becoming one range", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const processed: ExternalExecutionEvent[] = [];
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event);
      await gate;
      return { kind: "persisted" };
    },
    processControl: async () => undefined,
    report: () => undefined,
    shutdownDrainTimeoutMs: 40,
  });
  try {
    for (let sequence = 2; sequence <= 66; sequence += 1) {
      ingress.push(progressEvent("exec_disjoint", sequence));
    }
    ingress.push(progressEvent("exec_disjoint", 68));
    ingress.push(progressEvent("exec_disjoint", 71));
    release();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (ingress.metrics().pendingEvents === 0) break;
      await sleep(5);
    }
    const merged = processed.find(
      (event) =>
        event.progress?.gaps !== undefined &&
        event.progress.gaps.length > 1,
    );
    assert.ok(merged?.progress?.gaps);
    assert.deepEqual(merged.progress.gaps, [
      { fromSequence: 67, toSequence: 67 },
      { fromSequence: 69, toSequence: 70 },
    ]);
  } finally {
    release();
    await ingress.shutdown();
  }
});

test("ignored progress outcomes are not counted as persisted", async () => {
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "ignored", reason: "duplicate" }),
    processControl: async () => undefined,
    report: () => undefined,
    shutdownDrainTimeoutMs: 20,
  });
  ingress.push(progressEvent("exec_ignored", 1));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = ingress.metrics();
    if (current.pendingEvents === 0 && current.activeWriters === 0) break;
    await sleep(5);
  }
  const metrics = ingress.metrics();
  assert.equal(metrics.accepted, 1);
  assert.equal(metrics.persistedEvents, 0);
  assert.equal(metrics.ignoredEvents, 1);
  assert.equal(metrics.ignoredByReason.duplicate, 1);
  await ingress.shutdown();
});

test("more than four coalesced gap ranges are bounded and marked truncated", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const processed: ExternalExecutionEvent[] = [];
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event);
      await gate;
      return { kind: "persisted" };
    },
    processControl: async () => undefined,
    report: () => undefined,
    shutdownDrainTimeoutMs: 40,
  });
  try {
    for (let sequence = 2; sequence <= 66; sequence += 1) {
      ingress.push(progressEvent("exec_gap_cap", sequence));
    }
    for (const sequence of [68, 70, 72, 74, 76, 78]) {
      ingress.push(progressEvent("exec_gap_cap", sequence));
    }
    release();
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (ingress.metrics().pendingEvents === 0) break;
      await sleep(5);
    }
    const merged = processed.find(
      (event) => event.progress?.gapSummaryTruncated === true,
    );
    assert.ok(merged?.progress?.gaps);
    assert.equal(merged.progress.gaps.length, 4);
  } finally {
    release();
    await ingress.shutdown();
  }
});

test("progress after a failed terminal persistence is rejected", async () => {
  let terminalAttempts = 0;
  const processed: string[] = [];
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event.progress?.eventId ?? "");
      return { kind: "persisted" };
    },
    processControl: async (event) => {
      if (event.type === "completed") {
        terminalAttempts += 1;
        throw new Error("journal down");
      }
    },
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
  });
  ingress.push(progressEvent("exec_closed_fence", 1));
  ingress.push(terminalEvent("exec_closed_fence"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ingress.metrics().terminalFailures === 1) break;
    await sleep(5);
  }
  assert.equal(terminalAttempts, 3);
  assert.equal(ingress.metrics().terminalFailures, 1);
  const processedBefore = processed.length;
  // The terminal was admitted even though persistence failed; the mailbox may
  // already be empty, so a fresh mailbox must not reopen progress intake.
  ingress.push(progressEvent("exec_closed_fence", 2));
  await sleep(30);
  assert.equal(processed.length, processedBefore);
  assert.equal(ingress.metrics().rejectedAfterTerminal, 1);
  assert.ok(
    errors.some((error) => /terminal admission/.test(String(error))),
  );
  const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
  if (evidenceDirectory !== undefined) {
    await mkdir(evidenceDirectory, { recursive: true });
    await writeFile(
      join(evidenceDirectory, "e5-gc1-terminal-fence.json"),
      JSON.stringify(
        {
          scenario: "E5-GC1-A terminal admission closing fence",
          evidenceLevel: "controlled P6 ingress; not real Minecraft E4",
          commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
          node: process.version,
          pid: process.pid,
          terminalAttempts,
          terminalFailures: ingress.metrics().terminalFailures,
          rejectedAfterTerminal: ingress.metrics().rejectedAfterTerminal,
          progressProcessedBeforeLateEvent: processedBefore,
          progressProcessedAfterLateEvent: processed.length,
          mailboxReopened: false,
        },
        null,
        2,
      ),
      "utf8",
    );
  }
  await ingress.shutdown();
});

test("unresolved terminal overflow fences progress instead of evicting closure facts", async () => {
  const processed: string[] = [];
  const errors: unknown[] = [];
  let resolvedTerminals = 0;
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event.progress?.eventId ?? "");
      return { kind: "persisted" };
    },
    processControl: async (event) => {
      if (event.executionId === "exec_resolved") {
        resolvedTerminals += 1;
        return;
      }
      throw new Error("journal down");
    },
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
    maxUnresolvedTerminals: 3,
  });
  // A successfully persisted terminal leaves the unresolved set and may be
  // evicted safely because P6 owns its durable fence.
  // Progress accepted before the fence must still drain when terminals fail.
  ingress.push(progressEvent("exec_accepted_before_fence", 1));
  ingress.push(terminalEvent("exec_resolved"));
  ingress.push(terminalEvent("exec_unresolved_a"));
  ingress.push(terminalEvent("exec_unresolved_b"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (
      resolvedTerminals === 1 &&
      ingress.metrics().terminalFailures === 2
    ) {
      break;
    }
    await sleep(5);
  }
  assert.equal(resolvedTerminals, 1);
  assert.equal(ingress.metrics().terminalFailures, 2);
  // The resolved terminal freed its unresolved slot, so this failure fits.
  ingress.push(terminalEvent("exec_unresolved_c"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ingress.metrics().terminalFailures === 3) break;
    await sleep(5);
  }
  assert.equal(ingress.metrics().terminalFailures, 3);
  assert.equal(
    ingress.metrics().terminalFenceClosed,
    false,
    "the resolved terminal left the unresolved set and freed a slot",
  );
  ingress.push(terminalEvent("exec_overflow"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ingress.metrics().terminalFailures === 4) break;
    await sleep(5);
  }
  assert.equal(ingress.metrics().terminalFailures, 4);
  assert.equal(ingress.metrics().terminalFenceClosed, true);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (processed.length === 1) break;
    await sleep(5);
  }
  assert.deepEqual(processed, ["progress:exec_accepted_before_fence:op_1:1"]);
  const processedBefore = processed.length;
  for (const executionId of [
    "exec_resolved",
    "exec_unresolved_a",
    "exec_unresolved_b",
    "exec_unresolved_c",
    "exec_overflow",
    "exec_fresh",
  ]) {
    ingress.push(progressEvent(executionId, 2));
  }
  await sleep(30);
  assert.equal(processed.length, processedBefore);
  assert.equal(ingress.metrics().rejectedAfterTerminal, 4);
  assert.equal(ingress.metrics().rejectedByTerminalFence, 2);
  assert.ok(
    errors.some((error) => /unresolved terminal fence exhausted/.test(String(error))),
  );
  await ingress.shutdown();
});

test("resolved terminal entries are evictable because P6 owns the durable fence", async () => {
  let terminalsProcessed = 0;
  const processed: string[] = [];
  const ingress = createProgressIngress({
    processProgress: async (event) => {
      processed.push(event.progress?.eventId ?? "");
      return { kind: "persisted" };
    },
    processControl: async () => {
      terminalsProcessed += 1;
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
    maxResolvedTerminals: 1,
  });
  ingress.push(terminalEvent("exec_resolved_a"));
  ingress.push(terminalEvent("exec_resolved_b"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (terminalsProcessed === 2) break;
    await sleep(5);
  }
  assert.equal(terminalsProcessed, 2);
  // A was evicted from the in-process index; P6's durable terminal fence is
  // the authority that still rejects this late progress in the real runtime.
  ingress.push(progressEvent("exec_resolved_a", 2));
  await sleep(20);
  assert.deepEqual(processed, ["progress:exec_resolved_a:op_1:2"]);
  ingress.push(progressEvent("exec_resolved_b", 2));
  await sleep(20);
  assert.equal(processed.length, 1);
  assert.equal(ingress.metrics().rejectedAfterTerminal, 1);
  await ingress.shutdown();
});

test("a terminal is admitted when ordinary mailboxes are saturated", async () => {
  let releaseProgress!: () => void;
  const progressGate = new Promise<void>((resolve) => {
    releaseProgress = resolve;
  });
  let terminals = 0;
  const ingress = createProgressIngress({
    processProgress: async () => {
      await progressGate;
      return { kind: "persisted" };
    },
    processControl: async () => {
      terminals += 1;
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
  });
  for (let index = 0; index < 128; index += 1) {
    ingress.push(progressEvent(`exec_saturated_${index}`, 1));
  }
  // Ordinary progress work keeps the 128 mailboxes live.
  assert.equal(ingress.metrics().dropped, 0);
  ingress.push(terminalEvent("exec_terminal_under_pressure"));
  await sleep(20);
  assert.equal(ingress.metrics().dropped, 0, "the terminal was admitted");
  assert.equal(
    ingress.metrics().terminalOverflowAdmissions,
    1,
    "the terminal used its own allowance beyond the ordinary bound"
  );
  assert.equal(ingress.metrics().terminalAdmissionFailures, 0);
  // Writers are blocked by the gate; releasing it drains both lanes.
  releaseProgress();
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (terminals === 1) break;
    await sleep(5);
  }
  assert.equal(terminals, 1, "the admitted terminal must still persist");
  ingress.push(progressEvent("exec_terminal_under_pressure", 2));
  await sleep(10);
  assert.equal(ingress.metrics().rejectedAfterTerminal, 1);
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (ingress.metrics().pendingEvents === 0) break;
    await sleep(5);
  }
  assert.equal(ingress.metrics().dropped, 0);
  const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
  if (evidenceDirectory !== undefined) {
    await mkdir(evidenceDirectory, { recursive: true });
    await writeFile(
      join(evidenceDirectory, "e5-gc1-terminal-admission.json"),
      JSON.stringify(
        {
          scenario: "E5-GC1-Final-Admission terminal under mailbox saturation",
          evidenceLevel: "controlled P6 ingress; not real Minecraft E4",
          commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
          node: process.version,
          pid: process.pid,
          ordinaryMailboxes: 128,
          activeMailboxesBeforeTerminal: 128,
          terminalAdmitted: true,
          terminalOverflowAdmissions:
            ingress.metrics().terminalOverflowAdmissions,
          terminalAdmissionFailures:
            ingress.metrics().terminalAdmissionFailures,
          dropped: ingress.metrics().dropped,
          rejectedAfterTerminal: ingress.metrics().rejectedAfterTerminal,
        },
        null,
        2,
      ),
      "utf8",
    );
  }
  await ingress.shutdown();
});

test("a zero terminal allowance fails closed instead of admitting", async () => {
  let controls = 0;
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async () => {
      controls += 1;
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
    maxMailboxes: 1,
    maxTerminalOverflowMailboxes: 0,
  });
  ingress.push(progressEvent("exec_no_allowance_fill", 1));
  ingress.push(terminalEvent("exec_no_allowance_terminal"));
  assert.equal(controls, 0, "the terminal had no allowance");
  assert.equal(ingress.metrics().terminalAdmissionFailures, 1);
  assert.equal(ingress.metrics().terminalFenceClosed, true);
  assert.equal(ingress.metrics().terminalOverflowAdmissions, 0);
  await ingress.shutdown();
});

test("terminal admission exhaustion latches the global fence", async () => {
  let releaseProgress!: () => void;
  const progressGate = new Promise<void>((resolve) => {
    releaseProgress = resolve;
  });
  let releaseTerminal!: () => void;
  const terminalGate = new Promise<void>((resolve) => {
    releaseTerminal = resolve;
  });
  const errors: unknown[] = [];
  let controls = 0;
  const ingress = createProgressIngress({
    processProgress: async () => {
      await progressGate;
      return { kind: "persisted" };
    },
    processControl: async () => {
      await terminalGate;
      controls += 1;
    },
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
    maxMailboxes: 1,
    maxTerminalOverflowMailboxes: 1,
  });
  ingress.push(progressEvent("exec_fill_one", 1));
  ingress.push(terminalEvent("exec_terminal_one"));
  assert.equal(ingress.metrics().terminalOverflowAdmissions, 1);
  // Ordinary progress may not consume the terminal allowance.
  ingress.push(progressEvent("exec_ordinary_pressure", 1));
  assert.equal(ingress.metrics().dropped, 1);
  ingress.push(terminalEvent("exec_terminal_overflow"));
  assert.equal(ingress.metrics().terminalAdmissionFailures, 1);
  assert.equal(ingress.metrics().terminalFenceClosed, true);
  assert.equal(ingress.metrics().dropped, 2);
  assert.ok(
    errors.some((error) => /terminal admission capacity exhausted/.test(String(error))),
  );
  ingress.push(progressEvent("exec_fresh_after_admission_loss", 1));
  await sleep(10);
  assert.equal(ingress.metrics().rejectedByTerminalFence, 1);
  releaseProgress();
  releaseTerminal();
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (controls === 1) break;
    await sleep(5);
  }
  assert.equal(controls, 1, "the admitted overflow terminal still persists");
  assert.equal(ingress.metrics().terminalFailures, 0);
  await ingress.shutdown();
});

test("a terminal reusing an existing mailbox does not use the overflow allowance", async () => {
  let controls = 0;
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async () => {
      controls += 1;
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
    maxMailboxes: 1,
    maxTerminalOverflowMailboxes: 1,
  });
  ingress.push(progressEvent("exec_existing_mailbox", 1));
  ingress.push(terminalEvent("exec_existing_mailbox"));
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (controls === 1) break;
    await sleep(5);
  }
  assert.equal(controls, 1);
  assert.equal(ingress.metrics().terminalOverflowAdmissions, 0);
  assert.equal(ingress.metrics().terminalAdmissionFailures, 0);
  await ingress.shutdown();
});

test("a terminal pushed after shutdown is counted, not silently dropped", async () => {
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async () => {},
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
  });
  await ingress.shutdown();
  ingress.push(terminalEvent("exec_after_shutdown"));
  assert.equal(ingress.metrics().terminalAdmissionFailures, 1);
  assert.equal(ingress.metrics().dropped, 1);
  assert.ok(
    errors.some((error) => /ingress shutdown/.test(String(error))),
  );
});

test("cancellation is not blocked by an in-flight progress write", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = createHarness({ gate });
  try {
    const executionId = await harness.start();
    harness.emit(progressEvent(executionId, 1));
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (harness.controls.progressWrites > 0) break;
      await sleep(5);
    }
    assert.equal(harness.controls.progressWrites, 1);
    const cancel = harness.runtime.cancel(
      executionId,
      { requestId: "cancel-1", reason: "operator request" },
      ACCESS,
    );
    const outcome = await Promise.race([
      cancel,
      new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 500),
      ),
    ]);
    void cancel.catch(() => {});
    assert.notEqual(outcome, "timeout", "cancel must not wait for progress");
    assert.ok(
      typeof outcome === "object" &&
        ["requested", "unsupported", "unconfirmed", "already_terminal"].includes(
          outcome.kind,
        ),
    );
    release();
    await waitFor(() => {
      const current = latestMetrics(harness.metrics);
      return current.pendingEvents === 0 && current.activeWriters === 0;
    });
    const record = await harness.journal.get(executionId);
    assert.equal(record?.progressHistory?.items.length, 1);
    const evidenceDirectory = process.env.LUDENS_EVIDENCE_DIR;
    if (evidenceDirectory !== undefined) {
      await mkdir(evidenceDirectory, { recursive: true });
      await writeFile(
        join(evidenceDirectory, "e5-gc2-shutdown-cancellation.json"),
        JSON.stringify(
          {
            scenario: "E5-GC2-D cancellation under an in-flight progress write",
            evidenceLevel: "controlled P6 ingress; not real Minecraft E4",
            commit: process.env.LUDENS_EVIDENCE_COMMIT ?? null,
            node: process.version,
            pid: process.pid,
            cancelOutcome:
              typeof outcome === "object" ? outcome.kind : "timeout",
            progressPersisted:
              record?.progressHistory?.items.length ?? 0,
            pendingEvents:
              harness.metrics.at(-1)?.pendingEvents ?? null,
            activeWriters:
              harness.metrics.at(-1)?.activeWriters ?? null,
            terminalCoalesced: false,
          },
          null,
          2,
        ),
        "utf8",
      );
    }
    await harness.runtime.shutdown();
  } finally {
    release();
  }
});

test("a terminal is scheduled globally ahead of continuously refilled lanes", async () => {
  const busy = [
    "exec_busy_a",
    "exec_busy_b",
    "exec_busy_c",
    "exec_busy_d",
  ] as const;
  const processedPerExecution = new Map<string, number>();
  let terminalProcessed = false;
  let busyAtTerminal = 0;
  let busyProcessed = 0;
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (event.type === "completed") {
        busyAtTerminal = busyProcessed;
        terminalProcessed = true;
        return;
      }
      const count = (processedPerExecution.get(event.executionId) ?? 0) + 1;
      processedPerExecution.set(event.executionId, count);
      busyProcessed += 1;
      // Reentrant replenishment keeps the mailbox non-empty from inside the
      // drain loop, so an unfair scheduler would stay in that lane forever.
      if (count < 200) {
        ingress.push(importantEvent(event.executionId));
      }
    },
    report: () => {},
    shutdownDrainTimeoutMs: 100,
  });
  for (const executionId of busy) {
    ingress.push(importantEvent(executionId));
  }
  ingress.push(terminalEvent("exec_terminal_fair"));
  await waitFor(() => terminalProcessed, 5_000);
  assert.equal(terminalProcessed, true);
  // Four writers × at most one quantum each before the terminal is chosen;
  // the old per-mailbox-only priority would process all 800 refills first.
  assert.ok(
    busyAtTerminal <= 4 * 32,
    `terminal ran after ${busyAtTerminal} busy events; expected a fair bound`,
  );
  await ingress.shutdown();
});

test("an exact duplicate terminal is ignored once", async () => {
  const terminals: string[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (event.type === "completed") terminals.push(event.executionId);
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
  });
  ingress.push(terminalEvent("exec_dup_terminal"));
  ingress.push(terminalEvent("exec_dup_terminal"));
  await waitFor(() => terminals.length > 0);
  await waitFor(() => ingress.metrics().pendingEvents === 0);
  assert.deepEqual(terminals, ["exec_dup_terminal"]);
  assert.equal(ingress.metrics().pendingExecutions, 0);
  await ingress.shutdown();
});

test("a later terminal is delivered to the control lane, not the terminal slot", async () => {
  const terminals: string[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (
        event.type === "completed" ||
        event.type === "failed" ||
        event.type === "cancelled"
      ) {
        terminals.push(event.type);
      }
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
  });
  ingress.push(terminalEvent("exec_conflict_terminal"));
  ingress.push({
    ...terminalEvent("exec_conflict_terminal"),
    eventId: "progress:exec_conflict_terminal:failed",
    type: "failed",
    summary: "failed later",
  });
  ingress.push({
    ...terminalEvent("exec_conflict_terminal"),
    eventId: "progress:exec_conflict_terminal:cancelled",
    type: "cancelled",
    summary: "cancelled later",
  });
  await waitFor(() => terminals.length > 0);
  await waitFor(() => ingress.metrics().pendingEvents === 0);
  // P6 owns terminal_conflict; the ingress only guarantees these later facts
  // reach the control lane without reopening the terminal slot or spinning.
  assert.deepEqual(terminals, ["completed", "failed", "cancelled"]);
  assert.equal(ingress.metrics().terminalFailures, 0);
  assert.equal(ingress.metrics().pendingExecutions, 0);
  await ingress.shutdown();
});

test("a duplicate terminal after the mailbox shell was dropped is not re-admitted", async () => {
  const terminals: string[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (event.type === "completed") terminals.push(event.executionId);
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
  });
  ingress.push(terminalEvent("exec_shell_dropped"));
  await waitFor(() => terminals.length === 1);
  await waitFor(() => ingress.metrics().pendingExecutions === 0);
  ingress.push(terminalEvent("exec_shell_dropped"));
  await sleep(20);
  assert.deepEqual(terminals, ["exec_shell_dropped"]);
  assert.equal(ingress.metrics().terminalFenceClosed, false);
  assert.equal(ingress.metrics().terminalAdmissionFailures, 0);
  await ingress.shutdown();
});

test("a duplicate terminal under mailbox saturation does not latch fail-closed", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const terminals: string[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => {
      await gate;
      return { kind: "persisted" };
    },
    processControl: async (event) => {
      if (event.type === "completed") terminals.push(event.executionId);
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
    maxMailboxes: 1,
    maxTerminalOverflowMailboxes: 0,
  });
  ingress.push(terminalEvent("exec_closed_first"));
  await waitFor(() => terminals.length === 1);
  await waitFor(() => ingress.metrics().pendingExecutions === 0);
  ingress.push(progressEvent("exec_fill_slot", 1));
  await sleep(20);
  ingress.push(terminalEvent("exec_closed_first"));
  await sleep(20);
  assert.deepEqual(terminals, ["exec_closed_first"]);
  assert.equal(ingress.metrics().terminalFenceClosed, false);
  assert.equal(ingress.metrics().terminalAdmissionFailures, 0);
  release();
  await ingress.shutdown();
});

test("a terminal after terminalDone on a live mailbox does not spin", async () => {
  let releaseImportant!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseImportant = resolve;
  });
  const terminals: string[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (event.type === "completed") {
        terminals.push(event.executionId);
        return;
      }
      // Keep the shell alive after terminalDone without admitting progress
      // (progress is fenced once the terminal is admitted).
      await gate;
    },
    report: () => {},
    shutdownDrainTimeoutMs: 40,
  });
  ingress.push(terminalEvent("exec_terminal_repeat"));
  ingress.push(importantEvent("exec_terminal_repeat"));
  await waitFor(() => terminals.length === 1);
  // Exact duplicate: ignored. Distinct terminal: routed to the control lane,
  // never reopening the terminal slot.
  ingress.push(terminalEvent("exec_terminal_repeat"));
  ingress.push({
    ...terminalEvent("exec_terminal_repeat"),
    eventId: "progress:exec_terminal_repeat:failed",
    type: "failed",
    summary: "later terminal",
  });
  await sleep(20);
  assert.deepEqual(terminals, ["exec_terminal_repeat"]);
  releaseImportant();
  await waitFor(() => {
    const current = ingress.metrics();
    return current.pendingEvents === 0 && current.activeWriters === 0;
  });
  assert.equal(ingress.metrics().pendingExecutions, 0);
  assert.equal(ingress.metrics().terminalFailures, 0);
  await ingress.shutdown();
});

test("a duplicate terminal dropped under saturation is diagnosed once", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const terminals: string[] = [];
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => {
      await gate;
      return { kind: "persisted" };
    },
    processControl: async (event) => {
      if (event.type === "completed") terminals.push(event.executionId);
    },
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
    maxMailboxes: 1,
    maxTerminalOverflowMailboxes: 0,
  });
  ingress.push(terminalEvent("exec_dup_dropped"));
  await waitFor(() => terminals.length === 1);
  await waitFor(() => ingress.metrics().pendingExecutions === 0);
  ingress.push(progressEvent("exec_fill_slot_dup", 1));
  await sleep(20);
  ingress.push({
    ...terminalEvent("exec_dup_dropped"),
    eventId: "progress:exec_dup_dropped:failed",
    type: "failed",
  });
  ingress.push({
    ...terminalEvent("exec_dup_dropped"),
    eventId: "progress:exec_dup_dropped:cancelled",
    type: "cancelled",
  });
  await sleep(20);
  assert.deepEqual(terminals, ["exec_dup_dropped"]);
  assert.equal(ingress.metrics().terminalFenceClosed, false);
  assert.equal(ingress.metrics().terminalAdmissionFailures, 0);
  assert.equal(
    errors.filter((error) =>
      /duplicate terminal could not be queued/.test(String(error)),
    ).length,
    1,
  );
  release();
  await ingress.shutdown();
});

test("a duplicate terminal dropped by a full control lane is diagnosed once", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const terminals: string[] = [];
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (event.type === "completed") {
        terminals.push(event.executionId);
        return;
      }
      await gate;
    },
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
  });
  ingress.push(terminalEvent("exec_lane_full"));
  for (let index = 0; index < 32; index += 1) {
    ingress.push(importantEvent("exec_lane_full"));
  }
  await waitFor(() => terminals.length === 1);
  ingress.push({
    ...terminalEvent("exec_lane_full"),
    eventId: "progress:exec_lane_full:failed",
    type: "failed",
  });
  ingress.push({
    ...terminalEvent("exec_lane_full"),
    eventId: "progress:exec_lane_full:cancelled",
    type: "cancelled",
  });
  await sleep(20);
  assert.deepEqual(terminals, ["exec_lane_full"]);
  assert.equal(
    errors.filter((error) =>
      /duplicate terminal lane is full/.test(String(error)),
    ).length,
    1,
  );
  assert.equal(ingress.metrics().terminalFenceClosed, false);
  release();
  await ingress.shutdown();
});

test("the same terminal event id with different content is an identity conflict", async () => {
  const terminals: string[] = [];
  const errors: unknown[] = [];
  const ingress = createProgressIngress({
    processProgress: async () => ({ kind: "persisted" }),
    processControl: async (event) => {
      if (
        event.type === "completed" ||
        event.type === "failed" ||
        event.type === "cancelled"
      ) {
        terminals.push(event.type);
      }
    },
    report: (error) => errors.push(error),
    shutdownDrainTimeoutMs: 40,
  });
  const first = terminalEvent("exec_identity_conflict");
  ingress.push(first);
  ingress.push(first);
  ingress.push({
    ...first,
    type: "failed",
    summary: "different content under the same id",
  });
  ingress.push({
    ...first,
    type: "cancelled",
    summary: "another conflicting payload",
  });
  await waitFor(() => terminals.length > 0);
  await waitFor(() => ingress.metrics().pendingEvents === 0);
  assert.deepEqual(terminals, ["completed"]);
  assert.equal(
    errors.filter((error) =>
      /terminal identity conflict/.test(String(error)),
    ).length,
    1,
  );
  assert.equal(ingress.metrics().pendingExecutions, 0);
  await ingress.shutdown();
});

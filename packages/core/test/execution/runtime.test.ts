import assert from "node:assert/strict";
import test from "node:test";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import {
  computeRequestFingerprint,
  createInMemoryExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import {
  createExecutionRegistry,
  type ExecutionRegistry,
} from "@ludensagent/core/execution/registry.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type { ExecutionControlRecord } from "@ludensagent/core/execution/types.ts";
import type {
  ExecutionAccessContext,
  ExecutionPort,
  ExecutionStartRequest,
  ExecutionVersionGuard,
  ExternalCancelReply,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
  ExternalStartReply,
  ExternalStatusReply,
} from "@ludensagent/core/execution/types.ts";
import type { ExecutionRef } from "@ludensagent/core/session/types.ts";

const access: ExecutionAccessContext = {
  sessionId: "ses_1",
  actor: "agent",
};

function request(
  overrides: Partial<ExecutionStartRequest> = {}
): ExecutionStartRequest {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    capability: "example.long_task",
    arguments: { target: "north" },
    ...overrides,
  };
}

function createFakePort(
  startImpl?: (
    request: ExternalExecutionRequest,
    signal?: AbortSignal
  ) => Promise<ExternalStartReply>,
  retainListener = false,
  statusImpl?: (
    executionId: string
  ) => Promise<Awaited<ReturnType<ExecutionPort["getStatus"]>>>,
  options?: {
    binding?: { portId: string; scopeId: string };
    cancelImpl?: () => Promise<ExternalCancelReply>;
  }
): {
  port: ExecutionPort;
  starts: ExternalExecutionRequest[];
  signals: AbortSignal[];
  emit(event: ExternalExecutionEvent): void;
  listenerCount(): number;
  cancels(): number;
} {
  const listeners = new Set<
    (event: ExternalExecutionEvent) => void
  >();
  const starts: ExternalExecutionRequest[] = [];
  const signals: AbortSignal[] = [];
  let cancelCount = 0;
  const defaultStart = async (
    input: ExternalExecutionRequest
  ): Promise<ExternalStartReply> => ({
    kind: "accepted",
    snapshot: {
      executionId: input.executionId,
      status: "running",
      revision: 1,
      observedAt: 1_000,
      summary: "running",
    },
  });
  return {
    starts,
    signals,
    port: {
      binding:
        options?.binding ?? { portId: "port", scopeId: "scope" },
      async start(input, signal) {
        starts.push(input);
        if (signal !== undefined) {
          signals.push(signal);
        }
        return (startImpl ?? defaultStart)(input, signal);
      },
      async getStatus(executionId) {
        if (statusImpl !== undefined) {
          return statusImpl(executionId);
        }
        return { kind: "unknown", reason: "not implemented" };
      },
      async cancel() {
        cancelCount += 1;
        return options?.cancelImpl === undefined
          ? { kind: "requested" }
          : options.cancelImpl();
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          if (!retainListener) {
            listeners.delete(listener);
          }
        };
      },
    },
    emit(event) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    listenerCount() {
      return listeners.size;
    },
    cancels() {
      return cancelCount;
    },
  };
}

function createSessions(
  fail = false,
  openRefs: ExecutionRef[] = [],
  openRefsFail = false
): {
  sessions: {
    recordExecutionRef(ref: ExecutionRef): Promise<void>;
    listOpenExecutionRefs(): Promise<ExecutionRef[]>;
  };
  refs: ExecutionRef[];
} {
  const refs: ExecutionRef[] = [];
  return {
    refs,
    sessions: {
      async recordExecutionRef(ref) {
        if (fail) {
          throw new Error("ref write failed");
        }
        refs.push(structuredClone(ref));
      },
      async listOpenExecutionRefs() {
        if (openRefsFail) {
          throw new Error("ref scan failed");
        }
        return openRefs.map((ref) => structuredClone(ref));
      },
    },
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function createRuntime(options?: {
  startImpl?: (
    request: ExternalExecutionRequest,
    signal?: AbortSignal
  ) => Promise<ExternalStartReply>;
  sessionsFail?: boolean;
  originValid?: boolean;
  originThrows?: boolean;
  guard?: ExecutionVersionGuard;
  statusImpl?: (
    executionId: string
  ) => Promise<Awaited<ReturnType<ExecutionPort["getStatus"]>>>;
  onEventError?: (error: unknown, event: ExternalExecutionEvent) => void;
  journal?: ExecutionJournal;
  registry?: ExecutionRegistry;
  binding?: { portId: string; scopeId: string };
  cancelImpl?: () => Promise<ExternalCancelReply>;
  openRefs?: ExecutionRef[];
  openRefsFail?: boolean;
}): {
  runtime: ReturnType<typeof createExecutionRuntime>;
  journal: ExecutionJournal;
  port: ReturnType<typeof createFakePort>;
  sessions: ReturnType<typeof createSessions>;
  registry: ReturnType<typeof createExecutionRegistry>;
} {
  const journal = options?.journal ?? createInMemoryExecutionJournal();
  const registry =
    options?.registry ?? createExecutionRegistry(journal);
  const port = createFakePort(
    options?.startImpl,
    false,
    options?.statusImpl,
    {
      ...(options?.binding === undefined
        ? {}
        : { binding: options.binding }),
      ...(options?.cancelImpl === undefined
        ? {}
        : { cancelImpl: options.cancelImpl }),
    }
  );
  const sessions = createSessions(
    options?.sessionsFail,
    options?.openRefs ?? [],
    options?.openRefsFail ?? false
  );
  let sequence = 0;
  const runtime = createExecutionRuntime({
    port: port.port,
    journal,
    registry,
    originValidator: {
      async validate() {
        if (options?.originThrows === true) {
          throw new Error("origin validator failed");
        }
        return options?.originValid === false
          ? { valid: false, reason: "origin mismatch" }
          : { valid: true };
      },
    },
    sessions: sessions.sessions,
    ...(options?.guard === undefined
      ? {}
      : { versionGuard: options.guard }),
    generateExecutionId: () => `exec_${++sequence}`,
    clock: () => 1_000,
    ...(options?.onEventError === undefined
      ? {}
      : { onEventError: options.onEventError }),
  });
  return { runtime, journal, port, sessions, registry };
}

function expectCode(
  promise: Promise<unknown>,
  code: ExecutionError["code"]
): Promise<void> {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ExecutionError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

test("start retries a concurrent progress commit instead of pausing admission", async () => {
  const base = createInMemoryExecutionJournal();
  let injected = false;
  const journal: ExecutionJournal = {
    reserve: (record) => base.reserve(record),
    get: (executionId) => base.get(executionId),
    findByKey: (binding, sessionId, key) =>
      base.findByKey(binding, sessionId, key),
    listPending: (input) => base.listPending(input),
    async compareAndSet(record, expectedVersion) {
      if (
        !injected &&
        expectedVersion === 1 &&
        record.lastKnown !== undefined
      ) {
        // Simulate a progress writer that read the dispatching record and
        // committed before this snapshot CAS reached the journal.
        injected = true;
        const current = await base.get(record.executionId);
        assert.ok(current !== null);
        await base.compareAndSet(
          {
            ...current,
            version: current.version + 1,
            updatedAt: current.updatedAt,
          },
          current.version
        );
      }
      return base.compareAndSet(record, expectedVersion);
    },
  };
  const { runtime, port } = createRuntime({ journal });

  const first = await runtime.start(request(), access);
  assert.equal(first.kind, "accepted");
  assert.equal(injected, true);

  const second = await runtime.start(
    request({ toolCallId: "call_2", capability: "example.second" }),
    access
  );
  assert.equal(second.kind, "accepted");
  assert.equal(port.starts.length, 2);
});

test("start reserves, dispatches, returns accepted, and projects Ref", async () => {
  const { runtime, journal, port, sessions } = createRuntime();
  const result = await runtime.start(request(), access);

  assert.equal(result.kind, "accepted");
  if (result.kind !== "accepted") {
    return;
  }
  assert.equal(result.executionId, "exec_1");
  assert.equal(result.deduplicated, false);
  assert.equal(result.refSync, "synced");
  assert.equal(result.snapshot.status, "running");
  assert.equal(port.starts.length, 1);
  assert.equal(port.starts[0]?.executionId, "exec_1");
  assert.equal(port.starts[0]?.binding.portId, "port");
  assert.equal(port.starts[0]?.idempotencyKey.length > 0, true);

  const record = await journal.get("exec_1");
  assert.equal(record?.phase, "accepted");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.refSync, "synced");
  assert.deepEqual(sessions.refs, [
    {
      externalExecutionId: "exec_1",
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_1",
      capability: "example.long_task",
      status: "running",
      startedAt: 1_000,
      updatedAt: 1_000,
    },
  ]);
  assert.equal(
    (await runtime.getStatus("exec_1", access)).status,
    "running"
  );
});

test("an immediately terminal execution is returned without a running ref", async () => {
  const { runtime, sessions } = createRuntime({
    async startImpl(input) {
      return {
        kind: "accepted",
        snapshot: {
          executionId: input.executionId,
          status: "completed",
          revision: 1,
          observedAt: 1_000,
          summary: "done",
        },
      };
    },
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.snapshot.status, "completed");
  }
  assert.deepEqual(
    sessions.refs.map((ref) => ref.status),
    ["completed"]
  );
});

test("a rejected port reply is recorded and thrown", async () => {
  const { runtime, journal, sessions } = createRuntime({
    async startImpl() {
      return {
        kind: "rejected",
        code: "busy",
        reason: "executor busy",
      };
    },
  });
  await expectCode(runtime.start(request(), access), "port_rejected");
  assert.equal((await journal.get("exec_1"))?.phase, "rejected");
  assert.deepEqual(sessions.refs, []);
});

test("a failed start handshake returns uncertain and keeps the id", async () => {
  const { runtime, journal, sessions } = createRuntime({
    async startImpl() {
      throw new Error("timeout after dispatch");
    },
  });
  const result = await runtime.start(request(), access);
  assert.deepEqual(result, {
    kind: "uncertain",
    executionId: "exec_1",
    reason: "timeout after dispatch",
  });
  const record = await journal.get("exec_1");
  assert.equal(record?.phase, "uncertain");
  assert.equal(record?.knowledge, "unknown");
  assert.deepEqual(sessions.refs, []);
  assert.equal(
    (await runtime.getStatus("exec_1", access)).status,
    "unknown"
  );
});

test("Ref write failure still returns accepted with pending refSync", async () => {
  const { runtime, journal } = createRuntime({ sessionsFail: true });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.refSync, "pending");
    assert.equal(result.executionId, "exec_1");
  }
  const record = await journal.get("exec_1");
  assert.equal(record?.refSync, "pending");
  assert.equal(
    record?.lastIssue?.code,
    "execution_ref_sync_pending"
  );
});

test("idempotent starts call the port once and reject changed facts", async () => {
  const { runtime, port, journal } = createRuntime();
  const first = await runtime.start(request(), access);
  const second = await runtime.start(request(), access);
  assert.equal(first.kind, "accepted");
  assert.equal(second.kind, "accepted");
  if (second.kind === "accepted") {
    assert.equal(second.deduplicated, true);
    assert.equal(second.executionId, "exec_1");
  }
  assert.equal(port.starts.length, 1);

  await expectCode(
    runtime.start(
      request({ arguments: { target: "south" } }),
      access
    ),
    "duplicate_execution"
  );
  assert.equal(port.starts.length, 1);
  assert.equal((await journal.get("exec_1"))?.phase, "accepted");
});

test("resource conflicts stop before the port", async () => {
  const { runtime, port } = createRuntime();
  await runtime.start(
    request({ resourceKeys: ["actor:1"] }),
    access
  );
  await expectCode(
    runtime.start(
      request({
        toolCallId: "call_2",
        resourceKeys: ["actor:1"],
      }),
      access
    ),
    "resource_busy"
  );
  assert.equal(port.starts.length, 1);
});

test("validity requires a guard and rejects stale starts", async () => {
  const noGuard = createRuntime();
  await expectCode(
    noGuard.runtime.start(
      request({
        validity: { decisionVersion: "d1" },
      }),
      access
    ),
    "guard_unavailable"
  );
  assert.equal(noGuard.port.starts.length, 0);
  assert.equal(await noGuard.journal.get("exec_1"), null);

  const stale = createRuntime({
    guard: {
      async validate() {
        return { valid: false, reason: "decision is stale" };
      },
    },
  });
  await expectCode(
    stale.runtime.start(
      request({ validity: { decisionVersion: "d1" } }),
      access
    ),
    "stale_decision"
  );
  assert.equal(stale.port.starts.length, 0);

  let checks = 0;
  const valid = createRuntime({
    guard: {
      async validate() {
        checks += 1;
        return { valid: true, checked: ["decisionVersion"] };
      },
    },
  });
  const started = await valid.runtime.start(
    request({ validity: { decisionVersion: "d1" } }),
    access
  );
  assert.equal(started.kind, "accepted");
  assert.equal(checks, 1);

  const expired = createRuntime();
  await expectCode(
    expired.runtime.start(
      request({ validity: { notAfter: 999 } }),
      access
    ),
    "stale_decision"
  );
});

test("access and origin mismatches stop before the port", async () => {
  const accessMismatch = createRuntime();
  await expectCode(
    accessMismatch.runtime.start(request(), {
      sessionId: "ses_2",
      actor: "agent",
    }),
    "permission_denied"
  );
  assert.equal(accessMismatch.port.starts.length, 0);

  const originMismatch = createRuntime({ originValid: false });
  await expectCode(
    originMismatch.runtime.start(request(), access),
    "binding_mismatch"
  );
  assert.equal(originMismatch.port.starts.length, 0);
  assert.equal(await originMismatch.journal.get("exec_1"), null);
});

test("an early terminal event is not overwritten by the start reply", async () => {
  const { runtime, port, sessions } = createRuntime({
    async startImpl(input) {
      port.emit({
        eventId: "evt_early",
        executionId: input.executionId,
        revision: 2,
        occurredAt: 1_000,
        type: "completed",
        summary: "done early",
      });
      await flush();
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
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.snapshot.status, "completed");
    assert.equal(result.snapshot.summary, "done early");
  }
  assert.deepEqual(
    sessions.refs.map((ref) => ref.status),
    ["completed"]
  );
});

test("late progress cannot roll a terminal execution back", async () => {
  const { runtime, port, journal } = createRuntime({
    async startImpl(input) {
      return {
        kind: "accepted",
        snapshot: {
          executionId: input.executionId,
          status: "completed",
          revision: 2,
          observedAt: 1_000,
          summary: "done",
        },
      };
    },
  });
  await runtime.start(request(), access);
  port.emit({
    eventId: "evt_late",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 1_001,
    type: "progress",
    summary: "still running",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      revision: 3,
      observedAt: 1_001,
      summary: "still running",
    },
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.status,
    "completed"
  );
  assert.equal(
    (await runtime.getStatus("exec_1", access)).status,
    "completed"
  );
});

test("unknown events are reported without creating records", async () => {
  const errors: unknown[] = [];
  const { runtime, port, journal } = createRuntime({
    onEventError: (error) => errors.push(error),
  });
  port.emit({
    eventId: "evt_unknown",
    executionId: "exec_unknown",
    revision: 1,
    occurredAt: 1_000,
    type: "completed",
    summary: "done",
  });
  await flush();
  assert.equal(errors.length, 1);
  assert.equal(await journal.get("exec_unknown"), null);
  await runtime.shutdown();
});

test("shutdown unsubscribes and rejects new starts", async () => {
  const { runtime, port } = createRuntime();
  await runtime.shutdown();
  assert.equal(port.listenerCount(), 0);
  await expectCode(runtime.start(request(), access), "unsupported");
  await expectCode(
    runtime.cancel("exec_1", {
      requestId: "cancel_1",
      reason: "stop",
    }, access),
    "unsupported"
  );
});

test("runtime options are validated", () => {
  const base = {
    port: createFakePort().port,
    journal: createInMemoryExecutionJournal(),
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
  };
  const cases: unknown[] = [
    null,
    { ...base, port: {} },
    { ...base, journal: {} },
    { ...base, originValidator: {} },
    { ...base, sessions: {} },
    {
      ...base,
      sessions: {
        recordExecutionRef: async () => undefined,
        listOpenExecutionRefs: "nope",
      },
    },
    { ...base, registry: {} },
    { ...base, versionGuard: {} },
    { ...base, clock: "now" },
    { ...base, generateExecutionId: "exec" },
    { ...base, onEventError: "report" },
  ];
  for (const input of cases) {
    assert.throws(
      () => createExecutionRuntime(input as never),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "invalid_input"
    );
  }
});

test("snapshot merge records conflicts without rolling back", async () => {
  const { runtime, port, journal } = createRuntime();
  await runtime.start(request(), access);

  port.emit({
    eventId: "evt_running",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "progress",
    summary: "halfway",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      revision: 2,
      observedAt: 1_000,
      summary: "halfway",
      progress: { fraction: 0.5, summary: "halfway" },
    },
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.revision,
    2
  );

  port.emit({
    eventId: "evt_stale",
    executionId: "exec_1",
    revision: 1,
    occurredAt: 1_000,
    type: "progress",
    summary: "older",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      revision: 1,
      observedAt: 1_000,
      summary: "older",
    },
  });
  await flush();
  const stale = await journal.get("exec_1");
  assert.equal(stale?.lastKnown?.revision, 2);
  assert.equal(stale?.lastIssue?.code, "stale_snapshot");

  port.emit({
    eventId: "evt_conflict_revision",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "failed",
    summary: "conflict",
    snapshot: {
      executionId: "exec_1",
      status: "failed",
      revision: 2,
      observedAt: 1_000,
      summary: "conflict",
    },
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.status,
    "running"
  );

  port.emit({
    eventId: "evt_completed",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 1_000,
    type: "completed",
    summary: "done",
    snapshot: {
      executionId: "exec_1",
      status: "completed",
      revision: 3,
      observedAt: 1_000,
      summary: "done",
    },
  });
  await flush();
  port.emit({
    eventId: "evt_terminal_conflict",
    executionId: "exec_1",
    revision: 4,
    occurredAt: 1_000,
    type: "failed",
    summary: "late failure",
    snapshot: {
      executionId: "exec_1",
      status: "failed",
      revision: 4,
      observedAt: 1_000,
      summary: "late failure",
    },
  });
  await flush();
  const terminal = await journal.get("exec_1");
  assert.equal(terminal?.lastKnown?.status, "completed");
  assert.equal(terminal?.lastIssue?.code, "terminal_conflict");

  port.emit({
    eventId: "evt_same_terminal",
    executionId: "exec_1",
    revision: 5,
    occurredAt: 1_000,
    type: "completed",
    summary: "done again",
    snapshot: {
      executionId: "exec_1",
      status: "completed",
      revision: 5,
      observedAt: 1_000,
      summary: "done again",
    },
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.summary,
    "done"
  );
});

test("terminal events persist one pending notice in the same record", async () => {
  const { runtime, journal, port } = createRuntime();
  await runtime.start(request(), access);

  port.emit({
    eventId: "evt_done",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_000,
    type: "completed",
    summary: "finished",
    snapshot: {
      executionId: "exec_1",
      status: "completed",
      revision: 2,
      observedAt: 2_000,
      summary: "finished",
    },
  });
  await flush();

  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "completed");
  assert.equal(record?.notifications.length, 1);
  assert.equal(record?.notifications[0].stage, "pending_observation");
  assert.equal(record?.notifications[0].notice.type, "completed");
  assert.equal(record?.notifications[0].notice.executionId, "exec_1");
  assert.deepEqual(record?.notifications[0].notice.origin, {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
  });

  port.emit({
    eventId: "evt_done_repeat",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 2_100,
    type: "completed",
    summary: "finished again",
    snapshot: {
      executionId: "exec_1",
      status: "completed",
      revision: 3,
      observedAt: 2_100,
      summary: "finished again",
    },
  });
  await flush();

  const repeated = await journal.get("exec_1");
  assert.equal(repeated?.notifications.length, 1);
  assert.equal(repeated?.notifications[0].notice.summary, "finished");
});

test("important events create a pending notice without changing status", async () => {
  const { runtime, journal, port } = createRuntime();
  await runtime.start(request(), access);

  port.emit({
    eventId: "evt_important",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_000,
    type: "important_event",
    summary: "halfway",
  });
  await flush();

  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.notifications.length, 1);
  assert.equal(
    record?.notifications[0].notice.type,
    "important_event"
  );
  assert.equal(record?.notifications[0].notice.summary, "halfway");
  assert.equal(record?.notifications[0].stage, "pending_observation");

  port.emit({
    eventId: "evt_important_snapshot",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_100,
    type: "important_event",
    summary: "still halfway",
    snapshot: {
      executionId: "exec_1",
      status: "completed",
      revision: 2,
      observedAt: 2_100,
      summary: "not applied",
    },
  });
  await flush();
  const withSnapshot = await journal.get("exec_1");
  assert.equal(withSnapshot?.lastKnown?.status, "running");
  assert.equal(withSnapshot?.lastIssue?.code, "ignored_snapshot");
});

test("unknown snapshots and invalid events are handled", async () => {
  const { runtime, port, journal } = createRuntime({
    onEventError: () => {
      throw new Error("observer failed");
    },
  });
  await runtime.start(request(), access);
  port.emit({
    eventId: "evt_unknown_status",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "progress",
    summary: "unknown",
    snapshot: {
      executionId: "exec_1",
      status: "unknown",
      revision: 2,
      observedAt: 1_000,
      summary: "unknown",
    },
  });
  await flush();
  const unknown = await journal.get("exec_1");
  assert.equal(unknown?.knowledge, "unknown");
  assert.equal(unknown?.lastIssue?.code, "unknown_status");
  assert.equal(
    (await runtime.getStatus("exec_1", access)).status,
    "running"
  );

  port.emit({ bad: "event" } as never);
  await flush();
  await runtime.shutdown();
});

test("events with a foreign binding are reported", async () => {
  const errors: unknown[] = [];
  const journal = createInMemoryExecutionJournal();
  await journal.reserve({
    executionId: "exec_foreign",
    origin: request(),
    binding: { portId: "other", scopeId: "scope" },
    capability: "example.long_task",
    idempotencyKey: "key_foreign",
    requestFingerprint: "fp_foreign",
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
  });
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    onEventError: (error) => errors.push(error),
  });
  port.emit({
    eventId: "evt_foreign",
    executionId: "exec_foreign",
    revision: 1,
    occurredAt: 1_000,
    type: "completed",
    summary: "done",
  });
  await flush();
  assert.equal(errors.length, 1);
  await runtime.shutdown();
});

test("start aborts before and after reservation", async () => {
  const before = createRuntime();
  const aborted = new AbortController();
  aborted.abort();
  await expectCode(
    before.runtime.start(request(), access, aborted.signal),
    "cancelled"
  );
  assert.equal(before.port.starts.length, 0);
  assert.equal(await before.journal.get("exec_1"), null);

  const journal = createInMemoryExecutionJournal();
  const controller = new AbortController();
  const realReserve = journal.reserve.bind(journal);
  const wrapped = {
    ...journal,
    async reserve(record: Parameters<typeof journal.reserve>[0]) {
      const result = await realReserve(record);
      controller.abort();
      return result;
    },
  };
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_abort",
    clock: () => 1_000,
  });
  await expectCode(
    runtime.start(request(), access, controller.signal),
    "cancelled"
  );
  assert.equal(port.starts.length, 0);
  assert.equal(
    (await journal.get("exec_abort"))?.phase,
    "rejected"
  );
  await runtime.shutdown();
});

test("guard failures, invalid ids, and reserve conflicts are structured", async () => {
  const guardThrows = createRuntime({
    guard: {
      async validate() {
        throw new Error("guard down");
      },
    },
  });
  await expectCode(
    guardThrows.runtime.start(
      request({ validity: { decisionVersion: "d1" } }),
      access
    ),
    "guard_unavailable"
  );

  const base = createRuntime();
  const badIdRuntime = createExecutionRuntime({
    port: base.port.port,
    journal: base.journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "",
  });
  await expectCode(
    badIdRuntime.start(request(), access),
    "invalid_input"
  );

  const journal = createInMemoryExecutionJournal();
  await journal.reserve({
    executionId: "exec_existing",
    origin: request(),
    binding: { portId: "port", scopeId: "scope" },
    capability: "example.long_task",
    idempotencyKey: "different_key",
    requestFingerprint: "different_fp",
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
  });
  const port = createFakePort();
  const conflict = createExecutionRuntime({
    port: port.port,
    journal: {
      ...journal,
      async findByKey() {
        return null;
      },
    },
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_new",
    clock: () => 2_000,
  });
  await expectCode(
    conflict.start(request(), access),
    "duplicate_execution"
  );
  assert.equal(port.starts.length, 0);
});

test("invalid port replies are uncertain and keep the id", async () => {
  const { runtime, journal } = createRuntime({
    async startImpl() {
      return {
        kind: "accepted",
        snapshot: {
          executionId: "exec_other",
          status: "running",
          revision: 1,
          observedAt: 1_000,
          summary: "wrong",
        },
      };
    },
  });
  const result = await runtime.start(request(), access);
  assert.deepEqual(result, {
    kind: "uncertain",
    executionId: "exec_1",
    reason:
      "start reply snapshot.executionId must match the execution",
  });
  assert.equal((await journal.get("exec_1"))?.phase, "uncertain");
});

test("getStatus enforces access and cancellation", async () => {
  const { runtime } = createRuntime();
  await runtime.start(request(), access);
  await expectCode(
    runtime.getStatus("exec_1", {
      sessionId: "ses_2",
      actor: "agent",
    }),
    "permission_denied"
  );
  const controller = new AbortController();
  controller.abort();
  await expectCode(
    runtime.getStatus("exec_1", access, controller.signal),
    "cancelled"
  );
  await expectCode(
    runtime.getStatus("exec_missing", access),
    "execution_not_found"
  );
});

test("getStatus reconciles non-terminal executions with the port", async () => {
  let statusCalls = 0;
  const { runtime, journal } = createRuntime({
    statusImpl: async (executionId) => {
      statusCalls += 1;
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "completed",
          revision: 2,
          observedAt: 1_100,
          summary: "done",
        },
      };
    },
  });
  await runtime.start(request(), access);
  assert.equal(statusCalls, 0);

  const status = await runtime.getStatus("exec_1", access);
  assert.equal(status.status, "completed");
  assert.equal(statusCalls, 1);
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.status,
    "completed"
  );

  const terminalRead = await runtime.getStatus("exec_1", access);
  assert.equal(terminalRead.status, "completed");
  assert.equal(
    statusCalls,
    1,
    "confirmed terminal state is served without another port query"
  );
});

test("an unknown status query keeps the last known snapshot", async () => {
  let statusCalls = 0;
  const { runtime, journal } = createRuntime({
    statusImpl: async () => {
      statusCalls += 1;
      return { kind: "unknown", reason: "temporarily unreachable" };
    },
  });
  await runtime.start(request(), access);

  const status = await runtime.getStatus("exec_1", access);
  assert.equal(status.status, "running");
  assert.equal(statusCalls, 1);
  const record = await journal.get("exec_1");
  assert.equal(record?.knowledge, "unknown");
  assert.equal(record?.lastIssue?.code, "unknown_status");
});

test("a failed status query keeps the last known snapshot and records diagnostics", async () => {
  const { runtime, journal } = createRuntime({
    statusImpl: async () => {
      throw new Error("port unreachable");
    },
  });
  await runtime.start(request(), access);

  const status = await runtime.getStatus("exec_1", access);
  assert.equal(status.status, "running");
  const record = await journal.get("exec_1");
  assert.equal(record?.knowledge, "unknown");
  assert.equal(record?.lastIssue?.code, "status_query_failed");
});

test("a failed status merge keeps the last confirmed evidence", async () => {
  const journal = createInMemoryExecutionJournal();
  let failCas = false;
  const wrapped: ExecutionJournal = {
    ...journal,
    async compareAndSet(record, expectedVersion) {
      if (failCas && record.executionId === "exec_1") {
        throw new ExecutionError("journal_write_failed", "cas failed");
      }
      return journal.compareAndSet(record, expectedVersion);
    },
  };
  const { runtime } = createRuntime({
    journal: wrapped,
    statusImpl: async (executionId) => ({
      kind: "known",
      snapshot: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: 1_100,
        summary: "done",
      },
    }),
  });
  await runtime.start(request(), access);
  failCas = true;

  const status = await runtime.getStatus("exec_1", access);
  assert.equal(status.status, "running");
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.status,
    "running"
  );
});

test("getStatus reports cancellation when the status query is aborted", async () => {
  const controller = new AbortController();
  const { runtime } = createRuntime({
    statusImpl: async () => {
      controller.abort();
      throw new Error("query aborted");
    },
  });
  await runtime.start(request(), access);

  await expectCode(
    runtime.getStatus("exec_1", access, controller.signal),
    "cancelled"
  );
});

test("getStatus reports cancellation when the status merge is aborted", async () => {
  const controller = new AbortController();
  const journal = createInMemoryExecutionJournal();
  let failNextCas = false;
  const wrapped: ExecutionJournal = {
    ...journal,
    async compareAndSet(record, expectedVersion) {
      if (failNextCas && record.executionId === "exec_1") {
        failNextCas = false;
        controller.abort();
        throw new ExecutionError("journal_write_failed", "cas failed");
      }
      return journal.compareAndSet(record, expectedVersion);
    },
  };
  const { runtime } = createRuntime({
    journal: wrapped,
    statusImpl: async (executionId) => ({
      kind: "known",
      snapshot: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: 1_100,
        summary: "done",
      },
    }),
  });
  await runtime.start(request(), access);
  failNextCas = true;

  await expectCode(
    runtime.getStatus("exec_1", access, controller.signal),
    "cancelled"
  );
});

test("getStatus observes cancellation during the journal read", async () => {
  const journal = createInMemoryExecutionJournal();
  const controller = new AbortController();
  let abortOnGet = false;
  const wrapped: ExecutionJournal = {
    ...journal,
    async get(executionId) {
      if (abortOnGet) {
        controller.abort();
      }
      return journal.get(executionId);
    },
  };
  const { runtime } = createRuntime({ journal: wrapped });
  await runtime.start(request(), access);
  abortOnGet = true;

  await expectCode(
    runtime.getStatus("exec_1", access, controller.signal),
    "cancelled"
  );
});

test("a terminal fact wins over an in-flight unknown status query", async () => {
  let releaseStatus!: (
    value: Awaited<ReturnType<ExecutionPort["getStatus"]>>
  ) => void;
  const statusGate = new Promise<
    Awaited<ReturnType<ExecutionPort["getStatus"]>>
  >((resolve) => {
    releaseStatus = resolve;
  });
  const { runtime, port, journal } = createRuntime({
    statusImpl: () => statusGate,
  });
  await runtime.start(request(), access);

  const pendingStatus = runtime.getStatus("exec_1", access);
  port.emit({
    eventId: "evt_complete",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_100,
    type: "completed",
    summary: "done",
  });
  await flush();
  releaseStatus({ kind: "unknown", reason: "query raced with an event" });

  const status = await pendingStatus;
  assert.equal(status.status, "completed");
  const record = await journal.get("exec_1");
  assert.equal(record?.knowledge, "known");
  assert.equal(record?.lastIssue, undefined);
});

test("a failed older status query does not downgrade a newer fact", async () => {
  let calls = 0;
  let rejectOld!: (error: unknown) => void;
  const oldQuery = new Promise<never>((_resolve, reject) => {
    rejectOld = reject;
  });
  const { runtime, journal } = createRuntime({
    statusImpl: async (executionId) => {
      calls += 1;
      if (calls === 1) {
        return oldQuery;
      }
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "running",
          revision: 3,
          observedAt: 1_100,
          summary: "newer",
        },
      };
    },
  });
  await runtime.start(request(), access);

  const oldPending = runtime.getStatus("exec_1", access);
  await flush();
  const newer = await runtime.getStatus("exec_1", access);
  assert.equal(newer.status, "running");
  assert.equal(newer.revision, 3);
  assert.equal((await journal.get("exec_1"))?.knowledge, "known");

  rejectOld(new Error("old query failed"));
  const older = await oldPending;
  assert.equal(older.status, "running");
  assert.equal(older.revision, 3);
  const record = await journal.get("exec_1");
  assert.equal(record?.knowledge, "known");
  assert.equal(record?.lastIssue, undefined);
});

test("a stale status write keeps the existing recorded fact", async () => {
  const journal = createInMemoryExecutionJournal();
  let failNextCas = false;
  const wrapped: ExecutionJournal = {
    ...journal,
    async compareAndSet(record, expectedVersion) {
      if (
        failNextCas &&
        record.lastIssue?.code === "status_query_failed"
      ) {
        failNextCas = false;
        throw new ExecutionError(
          "stale_snapshot",
          "synthetic conflict"
        );
      }
      return journal.compareAndSet(record, expectedVersion);
    },
  };
  const { runtime } = createRuntime({
    journal: wrapped,
    statusImpl: async () => {
      throw new Error("port down");
    },
  });
  await runtime.start(request(), access);
  failNextCas = true;

  const status = await runtime.getStatus("exec_1", access);
  assert.equal(status.status, "running");
  const record = await journal.get("exec_1");
  assert.equal(record?.knowledge, "known");
  assert.equal(record?.lastIssue, undefined);
});

test("status diagnostics are best-effort across storage failures", async () => {
  const modes = [
    "read_throws",
    "read_missing",
    "cas_fails",
    "stale_read_fails",
    "cache_fails",
  ] as const;

  for (const mode of modes) {
    const base = createInMemoryExecutionJournal();
    let armed = false;
    let reads = 0;
    const journal: ExecutionJournal = {
      ...base,
      async get(executionId) {
        if (armed) {
          reads += 1;
          if (mode === "read_throws" && reads === 2) {
            throw new Error("journal unavailable");
          }
          if (mode === "read_missing" && reads === 2) {
            return null;
          }
          if (mode === "stale_read_fails" && reads === 3) {
            throw new Error("journal unavailable after conflict");
          }
        }
        return base.get(executionId);
      },
      async compareAndSet(record, expectedVersion) {
        if (
          armed &&
          (mode === "cas_fails" || mode === "stale_read_fails") &&
          record.lastIssue?.code === "status_query_failed"
        ) {
          throw mode === "cas_fails"
            ? new Error("journal write failed")
            : new ExecutionError("stale_snapshot", "synthetic conflict");
        }
        return base.compareAndSet(record, expectedVersion);
      },
    };
    const registry = createExecutionRegistry(base);
    const guardedRegistry: ExecutionRegistry = {
      ...registry,
      async remember(record) {
        if (
          armed &&
          mode === "cache_fails" &&
          record.lastIssue?.code === "status_query_failed"
        ) {
          throw new Error("registry unavailable");
        }
        return registry.remember(record);
      },
    };
    const { runtime } = createRuntime({
      journal,
      registry: guardedRegistry,
      statusImpl: async () => {
        throw new Error("port down");
      },
    });
    await runtime.start(request(), access);
    armed = true;

    if (mode === "read_throws") {
      await assert.rejects(
        runtime.getStatus("exec_1", access),
        /journal unavailable/
      );
    } else {
      const status = await runtime.getStatus("exec_1", access);
      assert.equal(status.status, "running", mode);
    }
    const record = await base.get("exec_1");
    assert.equal(
      record?.knowledge,
      mode === "cache_fails" ? "unknown" : "known",
      mode
    );
    assert.equal(
      record?.lastIssue?.code,
      mode === "cache_fails" ? "status_query_failed" : undefined,
      mode
    );
  }
});

test("an older status snapshot cannot overwrite a newer fact", async () => {
  let calls = 0;
  let resolveOld!: (
    value: Awaited<ReturnType<ExecutionPort["getStatus"]>>
  ) => void;
  const oldQuery = new Promise<
    Awaited<ReturnType<ExecutionPort["getStatus"]>>
  >((resolve) => {
    resolveOld = resolve;
  });
  const { runtime, journal } = createRuntime({
    statusImpl: async (executionId) => {
      calls += 1;
      if (calls === 1) {
        return oldQuery;
      }
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "running",
          revision: 3,
          observedAt: 1_100,
          summary: "newer",
        },
      };
    },
  });
  await runtime.start(request(), access);

  const oldPending = runtime.getStatus("exec_1", access);
  await flush();
  const newer = await runtime.getStatus("exec_1", access);
  assert.equal(newer.status, "running");
  assert.equal(newer.revision, 3);

  resolveOld({
    kind: "known",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      revision: 2,
      observedAt: 1_050,
      summary: "older",
    },
  });
  const older = await oldPending;
  assert.equal(older.status, "running");
  assert.equal(older.revision, 3);
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.lastKnown?.revision, 3);
  assert.equal(record?.lastIssue?.code, "stale_snapshot");
});

test("an older unknown reply does not downgrade a newer fact", async () => {
  let calls = 0;
  let resolveOld!: (
    value: Awaited<ReturnType<ExecutionPort["getStatus"]>>
  ) => void;
  const oldQuery = new Promise<
    Awaited<ReturnType<ExecutionPort["getStatus"]>>
  >((resolve) => {
    resolveOld = resolve;
  });
  const { runtime, journal } = createRuntime({
    statusImpl: async (executionId) => {
      calls += 1;
      if (calls === 1) {
        return oldQuery;
      }
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "running",
          revision: 3,
          observedAt: 1_100,
          summary: "newer",
        },
      };
    },
  });
  await runtime.start(request(), access);

  const oldPending = runtime.getStatus("exec_1", access);
  await flush();
  const newer = await runtime.getStatus("exec_1", access);
  assert.equal(newer.status, "running");
  assert.equal(newer.revision, 3);

  resolveOld({ kind: "unknown", reason: "older query lost" });
  const older = await oldPending;
  assert.equal(older.status, "running");
  assert.equal(older.revision, 3);
  const record = await journal.get("exec_1");
  assert.equal(record?.knowledge, "known");
  assert.equal(record?.lastIssue, undefined);
});

test("important events after rejection are diagnosed without notices", async () => {
  const { runtime, port, journal } = createRuntime({
    async startImpl() {
      return { kind: "rejected", code: "busy", reason: "busy" };
    },
  });
  await expectCode(runtime.start(request(), access), "port_rejected");
  port.emit({
    eventId: "evt_important_after_reject",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "important_event",
    summary: "late important event",
  });
  await flush();

  const record = await journal.get("exec_1");
  assert.equal(record?.lastIssue?.code, "rejected_after_start");
  assert.equal(record?.notifications.length, 0);
});

test("an abort after reservation records a cancelled pre-dispatch state", async () => {
  const journal = createInMemoryExecutionJournal();
  const controller = new AbortController();
  const wrapped: ExecutionJournal = {
    ...journal,
    async reserve(record) {
      controller.abort();
      return journal.reserve(record);
    },
  };
  const { runtime, port } = createRuntime({ journal: wrapped });

  await expectCode(
    runtime.start(request(), access, controller.signal),
    "cancelled"
  );
  const record = await journal.get("exec_1");
  assert.equal(record?.phase, "rejected");
  assert.equal(record?.lastKnown?.status, "cancelled");
  assert.match(record?.lastKnown?.summary ?? "", /before dispatch/);
  await expectCode(runtime.start(request(), access), "cancelled");

  port.emit({
    eventId: "evt_late_after_cancel",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "completed",
    summary: "late",
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastIssue?.code,
    "rejected_after_start"
  );
  assert.equal(
    (await runtime.getStatus("exec_1", access)).status,
    "cancelled",
    "a late event does not replace the recorded cancellation"
  );
});

test("a rejected start replays as rejected and stays failed", async () => {
  const { runtime, port } = createRuntime({
    async startImpl() {
      return { kind: "rejected", code: "busy", reason: "busy" };
    },
  });
  await expectCode(runtime.start(request(), access), "port_rejected");
  await expectCode(runtime.start(request(), access), "port_rejected");
  assert.equal(port.starts.length, 1);
  assert.equal(
    (await runtime.getStatus("exec_1", access)).status,
    "failed"
  );

  port.emit({
    eventId: "evt_after_reject",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "completed",
    summary: "late",
  });
  await flush();
  assert.equal(
    (await runtime.getStatus("exec_1", access)).status,
    "failed"
  );
});

test("a prepared reservation can be replayed without dispatch", async () => {
  const journal = createInMemoryExecutionJournal();
  const binding = { portId: "port", scopeId: "scope" };
  const start = request({ idempotencyKey: "shared_key" });
  const key = "shared_key";
  const fingerprint = computeRequestFingerprint({
    origin: start,
    binding,
    capability: start.capability,
    arguments: start.arguments,
  });
  await journal.reserve({
    executionId: "exec_prepared",
    origin: start,
    binding,
    capability: start.capability,
    idempotencyKey: key,
    requestFingerprint: fingerprint,
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
  });
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: {
      ...journal,
      async findByKey() {
        return null;
      },
    },
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_prepared",
    clock: () => 2_000,
  });
  const result = await runtime.start(start, access);
  assert.equal(result.kind, "uncertain");
  if (result.kind === "uncertain") {
    assert.equal(result.executionId, "exec_prepared");
  }
  assert.equal(port.starts.length, 0);
  await runtime.shutdown();
});

test("cancelling a prepared reservation releases resources without a port call", async () => {
  const journal = createInMemoryExecutionJournal();
  const binding = { portId: "port", scopeId: "scope" };
  const preparedRequest = request({
    idempotencyKey: "prepared_key",
    resourceKeys: ["actor:1"],
  });
  const fingerprint = computeRequestFingerprint({
    origin: preparedRequest,
    binding,
    capability: preparedRequest.capability,
    arguments: preparedRequest.arguments,
    resourceKeys: preparedRequest.resourceKeys,
  });
  await journal.reserve({
    executionId: "exec_prepared",
    origin: preparedRequest,
    binding,
    capability: preparedRequest.capability,
    idempotencyKey: "prepared_key",
    requestFingerprint: fingerprint,
    resourceKeys: ["actor:1"],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
  });
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_next",
    clock: () => 2_000,
  });

  const cancelled = await runtime.cancel(
    "exec_prepared",
    { requestId: "cancel_1", reason: "not needed" },
    access
  );
  assert.equal(cancelled.kind, "already_terminal");
  if (cancelled.kind === "already_terminal") {
    assert.equal(cancelled.snapshot.status, "cancelled");
    assert.match(cancelled.snapshot.summary, /before dispatch/);
  }
  assert.equal(port.cancels(), 0);
  const rejected = await journal.get("exec_prepared");
  assert.equal(rejected?.phase, "rejected");
  assert.equal(rejected?.cancelIntent?.state, "confirmed");
  assert.equal(rejected?.lastIssue?.code, "cancelled_before_dispatch");
  assert.deepEqual(
    await journal.listPending({ limit: 10 }),
    { records: [] }
  );

  const next = await runtime.start(
    request({
      idempotencyKey: "next_key",
      toolCallId: "call_2",
      resourceKeys: ["actor:1"],
    }),
    access
  );
  assert.equal(next.kind, "accepted");
  await runtime.shutdown();
});

test("progress without a snapshot is ignored and cancelled terminal derives", async () => {
  const { runtime, port, journal } = createRuntime();
  await runtime.start(request(), access);
  port.emit({
    eventId: "evt_progress_no_snapshot",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "progress",
    summary: "working",
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.status,
    "running"
  );

  port.emit({
    eventId: "evt_cancelled",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 1_000,
    type: "cancelled",
    summary: "cancelled externally",
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.status,
    "cancelled"
  );
});

test("origin validator exceptions become a binding mismatch", async () => {
  const { runtime, port } = createRuntime({ originThrows: true });
  await expectCode(
    runtime.start(request(), access),
    "binding_mismatch"
  );
  assert.equal(port.starts.length, 0);
});

test("an abort during the version guard prevents reservation", async () => {
  const controller = new AbortController();
  const { runtime, port, journal } = createRuntime({
    guard: {
      async validate() {
        controller.abort();
        return { valid: true, checked: [] };
      },
    },
  });
  await expectCode(
    runtime.start(
      request({ validity: { decisionVersion: "d1" } }),
      access,
      controller.signal
    ),
    "cancelled"
  );
  assert.equal(port.starts.length, 0);
  assert.equal(await journal.get("exec_1"), null);
});

test("a port failure after an early event still returns accepted", async () => {
  const portRef: { emit?: (event: ExternalExecutionEvent) => void } = {};
  const { runtime, port } = createRuntime({
    async startImpl(input) {
      portRef.emit?.({
        eventId: "evt_early_accepted",
        executionId: input.executionId,
        revision: 2,
        occurredAt: 1_000,
        type: "progress",
        summary: "working",
        snapshot: {
          executionId: input.executionId,
          status: "running",
          revision: 2,
          observedAt: 1_000,
          summary: "working",
        },
      });
      await flush();
      throw new Error("connection lost");
    },
  });
  portRef.emit = port.emit;
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.snapshot.revision, 2);
  }
});

test("a rejected reply after an early event is treated as accepted", async () => {
  const portRef: { emit?: (event: ExternalExecutionEvent) => void } = {};
  const { runtime, port } = createRuntime({
    async startImpl(input) {
      portRef.emit?.({
        eventId: "evt_early_running",
        executionId: input.executionId,
        revision: 2,
        occurredAt: 1_000,
        type: "progress",
        summary: "working",
        snapshot: {
          executionId: input.executionId,
          status: "running",
          revision: 2,
          observedAt: 1_000,
          summary: "working",
        },
      });
      await flush();
      return { kind: "rejected", code: "busy", reason: "busy" };
    },
  });
  portRef.emit = port.emit;
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.snapshot.status, "running");
  }
});

test("invalid events are ignored without an error observer", async () => {
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: createInMemoryExecutionJournal(),
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
  });
  port.emit({ broken: true } as never);
  await flush();
  await runtime.shutdown();
});

test("shutdown is idempotent and retains no handled events", async () => {
  const port = createFakePort(undefined, true);
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: createInMemoryExecutionJournal(),
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  await runtime.start(request(), access);
  await runtime.shutdown();
  await runtime.shutdown();
  port.emit({
    eventId: "evt_after_shutdown",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "completed",
    summary: "done",
  });
  await flush();
  assert.equal(port.listenerCount(), 1);
});

test("the default execution id generator is used", async () => {
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: createInMemoryExecutionJournal(),
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.executionId.startsWith("exec_"), true);
  }
  await runtime.shutdown();
});

test("terminal events without snapshots keep bounded result refs", async () => {
  const { runtime, port, journal } = createRuntime();
  await runtime.start(request(), access);
  port.emit({
    eventId: "evt_refs",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "completed",
    summary: "done",
    resultRefs: ["artifact:1"],
  });
  await flush();
  assert.deepEqual(
    (await journal.get("exec_1"))?.lastKnown?.resultRefs,
    ["artifact:1"]
  );
});

test("origin rejection without a reason uses a default message", async () => {
  const runtime = createExecutionRuntime({
    port: createFakePort().port,
    journal: createInMemoryExecutionJournal(),
    originValidator: {
      async validate() {
        return { valid: false };
      },
    },
    sessions: createSessions().sessions,
  });
  await expectCode(
    runtime.start(request(), access),
    "binding_mismatch"
  );
});

test("ref-pending records preserve pending state across merge conflicts", async () => {
  const { runtime, port, journal } = createRuntime({
    sessionsFail: true,
    async startImpl(input) {
      return {
        kind: "accepted",
        snapshot: {
          executionId: input.executionId,
          status: "completed",
          revision: 2,
          observedAt: 1_000,
          summary: "done",
        },
      };
    },
  });
  await runtime.start(request(), access);
  assert.equal((await journal.get("exec_1"))?.refSync, "pending");

  port.emit({
    eventId: "evt_late_failure",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 1_000,
    type: "failed",
    summary: "conflict",
  });
  await flush();
  const record = await journal.get("exec_1");
  assert.equal(record?.lastIssue?.code, "terminal_conflict");
  assert.equal(record?.refSync, "pending");

  port.emit({
    eventId: "evt_late_progress",
    executionId: "exec_1",
    revision: 4,
    occurredAt: 1_000,
    type: "progress",
    summary: "late",
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.status,
    "completed"
  );
});

test("a start timeout reconciles a known status before becoming uncertain", async () => {
  const { runtime, sessions } = createRuntime({
    async startImpl() {
      throw new Error("timeout");
    },
    async statusImpl() {
      return {
        kind: "known",
        snapshot: {
          executionId: "exec_1",
          status: "completed",
          revision: 1,
          observedAt: 1_000,
          summary: "done",
        },
      };
    },
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.snapshot.status, "completed");
  }
  assert.deepEqual(
    sessions.refs.map((ref) => ref.status),
    ["completed"]
  );
});

test("replaying an uncertain start returns uncertain with the same id", async () => {
  const { runtime, port } = createRuntime({
    async startImpl() {
      throw new Error("timeout");
    },
  });
  const first = await runtime.start(request(), access);
  const second = await runtime.start(request(), access);
  assert.deepEqual(first, {
    kind: "uncertain",
    executionId: "exec_1",
    reason: "timeout",
  });
  assert.deepEqual(second, first);
  assert.equal(port.starts.length, 1);
});

test("event revision orders snapshots that omit a revision", async () => {
  const { runtime, port, journal } = createRuntime();
  await runtime.start(request(), access);
  port.emit({
    eventId: "evt_rev3",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 1_000,
    type: "progress",
    summary: "new",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      observedAt: 1_000,
      summary: "new",
    },
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.revision,
    3
  );

  port.emit({
    eventId: "evt_rev2",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "progress",
    summary: "old",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      observedAt: 1_000,
      summary: "old",
    },
  });
  await flush();
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.summary, "new");
  assert.equal(record?.lastIssue?.code, "stale_snapshot");
});

test("late events after rejection are diagnosed", async () => {
  const { runtime, port, journal } = createRuntime({
    async startImpl() {
      return { kind: "rejected", code: "busy", reason: "busy" };
    },
  });
  await expectCode(runtime.start(request(), access), "port_rejected");
  port.emit({
    eventId: "evt_after_rejection",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 1_000,
    type: "completed",
    summary: "late",
  });
  await flush();
  assert.equal(
    (await journal.get("exec_1"))?.lastIssue?.code,
    "rejected_after_start"
  );
});

test("shutdown never cancels accepted executions", async () => {
  const { runtime, port } = createRuntime();
  await runtime.start(request(), access);
  await runtime.shutdown();
  assert.equal(port.cancels(), 0);
});

test("a journal CAS failure after acceptance keeps the id and snapshot", async () => {
  const journal = createInMemoryExecutionJournal();
  const wrapped = {
    ...journal,
    async compareAndSet(
      record: Parameters<typeof journal.compareAndSet>[0],
      expected: number
    ) {
      if (record.phase === "accepted") {
        throw new Error("journal unavailable");
      }
      return journal.compareAndSet(record, expected);
    },
  };
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.executionId, "exec_1");
    assert.equal(result.snapshot.status, "running");
    assert.equal(result.refSync, "pending");
  }
});

test("a status query failure during reconciliation stays uncertain", async () => {
  const { runtime } = createRuntime({
    async startImpl() {
      throw new Error("timeout");
    },
    async statusImpl() {
      throw new Error("status unavailable");
    },
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "uncertain");
  if (result.kind === "uncertain") {
    assert.equal(result.executionId, "exec_1");
  }
});

test("a reconciled snapshot survives a CAS failure", async () => {
  const journal = createInMemoryExecutionJournal();
  const wrapped = {
    ...journal,
    async compareAndSet(
      record: Parameters<typeof journal.compareAndSet>[0],
      expected: number
    ) {
      if (record.phase === "accepted") {
        throw new Error("journal unavailable");
      }
      return journal.compareAndSet(record, expected);
    },
  };
  const port = createFakePort(
    async () => {
      throw new Error("timeout");
    },
    false,
    async () => ({
      kind: "known",
      snapshot: {
        executionId: "exec_1",
        status: "completed",
        revision: 1,
        observedAt: 1_000,
        summary: "done",
      },
    })
  );
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.snapshot.status, "completed");
    assert.equal(result.refSync, "pending");
  }
  await expectCode(
    runtime.start(
      request({ toolCallId: "call_2" }),
      access
    ),
    "journal_write_failed"
  );
});

test("getStatus rejects a foreign binding", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve({
    executionId: "exec_foreign_status",
    origin: request(),
    binding: { portId: "other", scopeId: "scope" },
    capability: "example.long_task",
    idempotencyKey: "key_foreign",
    requestFingerprint: "fp_foreign",
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
  });
  const runtime = createExecutionRuntime({
    port: createFakePort().port,
    journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
  });
  await expectCode(
    runtime.getStatus("exec_foreign_status", access),
    "binding_mismatch"
  );
  await runtime.shutdown();
});

test("a known status reply with an unknown snapshot stays uncertain", async () => {
  const { runtime, journal } = createRuntime({
    async startImpl() {
      throw new Error("timeout");
    },
    async statusImpl() {
      return {
        kind: "known",
        snapshot: {
          executionId: "exec_1",
          status: "unknown",
          observedAt: 1_000,
          summary: "unknown",
        },
      };
    },
  });
  const result = await runtime.start(request(), access);
  assert.deepEqual(result, {
    kind: "uncertain",
    executionId: "exec_1",
    reason: "timeout",
  });
  assert.equal((await journal.get("exec_1"))?.phase, "uncertain");
});

test("an early unknown event does not break the handshake fallback", async () => {
  const journal = createInMemoryExecutionJournal();
  const port = createFakePort(async (input) => {
    port.emit({
      eventId: "evt_unknown_early",
      executionId: input.executionId,
      revision: 2,
      occurredAt: 1_000,
      type: "progress",
      summary: "unknown",
      snapshot: {
        executionId: input.executionId,
        status: "unknown",
        revision: 2,
        observedAt: 1_000,
        summary: "unknown",
      },
    });
    await flush();
    throw new Error("timeout");
  });
  const runtime = createExecutionRuntime({
    port: port.port,
    journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "uncertain");
  const record = await journal.get("exec_1");
  assert.equal(record?.phase, "uncertain");
  assert.equal(record?.version, 3);
  await runtime.shutdown();
});

test("admission pauses after a post-accept journal failure", async () => {
  const journal = createInMemoryExecutionJournal();
  const wrapped = {
    ...journal,
    async compareAndSet(
      record: Parameters<typeof journal.compareAndSet>[0],
      expected: number
    ) {
      if (record.phase === "accepted") {
        throw new Error("journal unavailable");
      }
      return journal.compareAndSet(record, expected);
    },
  };
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const first = await runtime.start(request(), access);
  assert.equal(first.kind, "accepted");
  await expectCode(
    runtime.start(
      request({ toolCallId: "call_2" }),
      access
    ),
    "journal_write_failed"
  );
});

test("a journal read failure during handshake fallback stays uncertain", async () => {
  const journal = createInMemoryExecutionJournal();
  const wrapped = {
    ...journal,
    async get(): Promise<never> {
      throw new Error("journal unavailable");
    },
  };
  const port = createFakePort(async () => {
    throw new Error("timeout");
  });
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "uncertain");
  if (result.kind === "uncertain") {
    assert.equal(result.executionId, "exec_1");
  }
});

test("a journal outage after acceptance keeps the port snapshot", async () => {
  const journal = createInMemoryExecutionJournal();
  let unavailable = false;
  const wrapped = {
    ...journal,
    async get(id: string) {
      if (unavailable) {
        throw new Error("journal unavailable");
      }
      return journal.get(id);
    },
    async compareAndSet(
      record: Parameters<typeof journal.compareAndSet>[0],
      expected: number
    ) {
      if (record.phase === "accepted") {
        unavailable = true;
        throw new Error("journal unavailable");
      }
      return journal.compareAndSet(record, expected);
    },
  };
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "accepted");
  if (result.kind === "accepted") {
    assert.equal(result.executionId, "exec_1");
    assert.equal(result.snapshot.status, "running");
    assert.equal(result.refSync, "pending");
  }
});

test("a missing record during handshake fallback is uncertain", async () => {
  const journal = createInMemoryExecutionJournal();
  let missing = false;
  const wrapped = {
    ...journal,
    async get(id: string) {
      if (missing) {
        return null;
      }
      return journal.get(id);
    },
  };
  const port = createFakePort(async () => {
    missing = true;
    throw new Error("timeout");
  });
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const result = await runtime.start(request(), access);
  assert.equal(result.kind, "uncertain");
});

test("a missing record on a rejected reply still returns port_rejected", async () => {
  const journal = createInMemoryExecutionJournal();
  let missing = false;
  const wrapped = {
    ...journal,
    async get(id: string) {
      if (missing) {
        return null;
      }
      return journal.get(id);
    },
  };
  const port = createFakePort(async () => {
    missing = true;
    return { kind: "rejected", code: "busy", reason: "busy" };
  });
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  await expectCode(runtime.start(request(), access), "port_rejected");
});

test("a failed uncertain write still returns the id and pauses admission", async () => {
  const journal = createInMemoryExecutionJournal();
  const wrapped = {
    ...journal,
    async compareAndSet(
      record: Parameters<typeof journal.compareAndSet>[0],
      expected: number
    ) {
      if (record.phase === "uncertain") {
        throw new Error("journal unavailable");
      }
      return journal.compareAndSet(record, expected);
    },
  };
  const port = createFakePort(async () => {
    throw new Error("timeout");
  });
  const runtime = createExecutionRuntime({
    port: port.port,
    journal: wrapped,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: createSessions().sessions,
    generateExecutionId: () => "exec_1",
    clock: () => 1_000,
  });
  const result = await runtime.start(request(), access);
  assert.deepEqual(result, {
    kind: "uncertain",
    executionId: "exec_1",
    reason: "timeout",
  });
  await expectCode(
    runtime.start(
      request({ toolCallId: "call_2" }),
      access
    ),
    "journal_write_failed"
  );
});

test("important notices are deduplicated and ignore unknown executions", async () => {
  const { runtime, journal, port } = createRuntime();
  await runtime.start(request(), access);

  const important = {
    eventId: "evt_important_once",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_000,
    type: "important_event" as const,
    summary: "halfway",
  };
  port.emit(important);
  await flush();
  port.emit(important);
  await flush();

  const record = await journal.get("exec_1");
  assert.equal(record?.notifications.length, 1);
  assert.equal((await journal.get("exec_missing")), null);
  port.emit({ ...important, executionId: "exec_missing" });
  await flush();
  assert.equal(await journal.get("exec_missing"), null);
});

test("important notices from a foreign binding are reported", async () => {
  const errors: unknown[] = [];
  const { runtime, journal, port } = createRuntime({
    onEventError(error) {
      errors.push(error);
    },
  });
  await journal.reserve({
    executionId: "exec_foreign",
    origin: {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_foreign",
    },
    binding: { portId: "other_port", scopeId: "other_scope" },
    capability: "test__long",
    idempotencyKey: "foreign_key",
    requestFingerprint: "foreign_fingerprint",
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "known",
    refSync: "none",
    notifications: [],
  });
  const prepared = await journal.get("exec_foreign");
  assert.notEqual(prepared, null);
  await journal.compareAndSet(
    { ...prepared!, version: 1, phase: "accepted", updatedAt: 1_001 },
    0
  );

  port.emit({
    eventId: "evt_foreign_important",
    executionId: "exec_foreign",
    revision: 2,
    occurredAt: 2_000,
    type: "important_event",
    summary: "foreign event",
  });
  await flush();

  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof ExecutionError);
  assert.equal(errors[0].code, "binding_mismatch");
  assert.equal((await journal.get("exec_foreign"))?.notifications.length, 0);
});

const cancelRequest = {
  requestId: "cancel_1",
  reason: "user requested cancellation",
};

test("cancel persists an intent without changing the execution", async () => {
  const { runtime, journal, port } = createRuntime();
  await runtime.start(request(), access);

  const result = await runtime.cancel("exec_1", cancelRequest, access);
  assert.deepEqual(result, {
    kind: "requested",
    executionId: "exec_1",
  });
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.deepEqual(record?.cancelIntent, {
    requestId: "cancel_1",
    reason: "user requested cancellation",
    actor: "agent",
    state: "requested",
  });
  assert.equal(port.cancels(), 1);

  const replay = await runtime.cancel("exec_1", cancelRequest, access);
  assert.deepEqual(replay, {
    kind: "requested",
    executionId: "exec_1",
  });
  assert.equal(port.cancels(), 1);
});

test("cancel reports unsupported without failing the execution", async () => {
  const { runtime, journal } = createRuntime({
    cancelImpl: async () => ({
      kind: "unsupported",
      reason: "adapter cannot cancel",
    }),
  });
  await runtime.start(request(), access);

  const result = await runtime.cancel("exec_1", cancelRequest, access);
  assert.deepEqual(result, {
    kind: "unsupported",
    reason: "adapter cannot cancel",
  });
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.cancelIntent?.state, "unsupported");
  assert.equal(record?.lastIssue?.code, "cancellation_unsupported");
});

test("a failed cancel does not fail or release the execution", async () => {
  const { runtime, journal } = createRuntime({
    cancelImpl: async () => {
      throw new Error("cancel rpc unavailable");
    },
  });
  await runtime.start(request(), access);

  const result = await runtime.cancel("exec_1", cancelRequest, access);
  assert.deepEqual(result, {
    kind: "unconfirmed",
    executionId: "exec_1",
    reason: "cancel rpc unavailable",
  });
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.cancelIntent?.state, "pending");
  assert.equal(record?.lastIssue?.code, "cancellation_unconfirmed");

  const replay = await runtime.cancel("exec_1", cancelRequest, access);
  assert.equal(replay.kind, "unconfirmed");
});

test("a terminal cancel reply closes the execution", async () => {
  const { runtime, journal } = createRuntime({
    cancelImpl: async () => ({
      kind: "terminal",
      snapshot: {
        executionId: "exec_1",
        status: "cancelled",
        revision: 2,
        observedAt: 2_000,
        summary: "cancelled by adapter",
      },
    }),
  });
  await runtime.start(request(), access);

  const result = await runtime.cancel("exec_1", cancelRequest, access);
  assert.equal(result.kind, "already_terminal");
  if (result.kind !== "already_terminal") {
    return;
  }
  assert.equal(result.snapshot.status, "cancelled");
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "cancelled");
  assert.equal(record?.cancelIntent?.state, "confirmed");
  assert.equal(record?.notifications.length, 1);
});

test("cancel on a terminal execution does not call the port", async () => {
  const { runtime, port } = createRuntime();
  await runtime.start(request(), access);
  port.emit({
    eventId: "evt_done",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_000,
    type: "completed",
    summary: "done",
    snapshot: {
      executionId: "exec_1",
      status: "completed",
      revision: 2,
      observedAt: 2_000,
      summary: "done",
    },
  });
  await flush();

  const result = await runtime.cancel("exec_1", cancelRequest, access);
  assert.equal(result.kind, "already_terminal");
  assert.equal(port.cancels(), 0);
});

test("cancel checks session and binding ownership", async () => {
  const first = createRuntime();
  await first.runtime.start(request(), access);

  await expectCode(
    first.runtime.cancel("exec_1", cancelRequest, {
      sessionId: "ses_2",
      actor: "agent",
    }),
    "permission_denied"
  );

  const second = createRuntime({
    journal: first.journal,
    binding: { portId: "other_port", scopeId: "other_scope" },
  });
  await expectCode(
    second.runtime.cancel("exec_1", cancelRequest, access),
    "binding_mismatch"
  );
  assert.equal(first.port.cancels(), 0);
});

test("list is scoped to the session, binding, and open state", async () => {
  const first = createRuntime();
  await first.runtime.start(request(), access);
  await first.runtime.start(
    request({ toolCallId: "call_2", capability: "example.other_task" }),
    access
  );

  const page = await first.runtime.list({ access });
  assert.deepEqual(
    page.items.map((item) => item.executionId),
    ["exec_1", "exec_2"]
  );
  const limited = await first.runtime.list({ access, limit: 1 });
  assert.equal(limited.items.length, 1);
  assert.equal(typeof limited.nextCursor, "string");
  const next = await first.runtime.list({
    access,
    limit: 1,
    ...(limited.nextCursor === undefined
      ? {}
      : { cursor: limited.nextCursor }),
  });
  assert.deepEqual(
    next.items.map((item) => item.executionId),
    ["exec_2"]
  );
  assert.deepEqual(
    (await first.runtime.list({ access: { sessionId: "ses_2", actor: "agent" } }))
      .items,
    []
  );

  first.port.emit({
    eventId: "evt_done",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_000,
    type: "completed",
    summary: "done",
    snapshot: {
      executionId: "exec_1",
      status: "completed",
      revision: 2,
      observedAt: 2_000,
      summary: "done",
    },
  });
  await flush();
  const open = await first.runtime.list({ access });
  assert.deepEqual(
    open.items.map((item) => item.executionId),
    ["exec_2"]
  );

  const otherBinding = createRuntime({
    journal: first.journal,
    binding: { portId: "other_port", scopeId: "other_scope" },
  });
  assert.deepEqual(
    (await otherBinding.runtime.list({ access })).items,
    []
  );
});

test("list validates its access, limit, and cursor", async () => {
  const { runtime } = createRuntime();
  await runtime.start(request(), access);

  const invalid = [
    null,
    { access, limit: 0 },
    { access, limit: 101 },
    { access, limit: 1.5 },
    { access, cursor: 1 },
    {},
  ];
  for (const input of invalid) {
    await assert.rejects(
      runtime.list(input as never),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "invalid_input"
    );
  }
});

test("shutdown stops admission and control while reads still work", async () => {
  const { runtime, journal, sessions } = createRuntime();
  await runtime.start(request(), access);
  assert.equal(sessions.refs.length, 1);

  await runtime.shutdown();
  await runtime.shutdown();

  await expectCode(
    runtime.start(request({ toolCallId: "call_2" }), access),
    "unsupported"
  );
  await expectCode(
    runtime.cancel("exec_1", cancelRequest, access),
    "unsupported"
  );
  const status = await runtime.getStatus("exec_1", access);
  assert.equal(status.status, "running");
  assert.deepEqual(
    (await runtime.list({ access })).items.map(
      (item) => item.executionId
    ),
    ["exec_1"]
  );
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(sessions.refs.length, 1);
});

function wrapJournal(
  base: ExecutionJournal,
  overrides: Partial<ExecutionJournal>
): ExecutionJournal {
  return { ...base, ...overrides };
}

test("cancel handles aborted requests and missing executions", async () => {
  const { runtime } = createRuntime();
  await runtime.start(request(), access);

  const controller = new AbortController();
  controller.abort();
  await expectCode(
    runtime.cancel(
      "exec_1",
      cancelRequest,
      access,
      controller.signal
    ),
    "cancelled"
  );
  await expectCode(
    runtime.cancel("exec_missing", cancelRequest, access),
    "execution_not_found"
  );
});

test("cancel intent replays preserve unsupported and confirmed states", async () => {
  const unsupported = createRuntime({
    cancelImpl: async () => ({
      kind: "unsupported",
      reason: "no cancel support",
    }),
  });
  await unsupported.runtime.start(request(), access);
  await unsupported.runtime.cancel("exec_1", cancelRequest, access);
  const replay = await unsupported.runtime.cancel(
    "exec_1",
    { requestId: "cancel_2", reason: "again" },
    access
  );
  assert.deepEqual(replay, {
    kind: "unsupported",
    reason: "no cancel support",
  });
  assert.equal(unsupported.port.cancels(), 1);

  const confirmed = createRuntime();
  await confirmed.runtime.start(request(), access);
  const record = await confirmed.journal.get("exec_1");
  assert.notEqual(record, null);
  await confirmed.journal.compareAndSet(
    {
      ...record!,
      version: record!.version + 1,
      updatedAt: record!.updatedAt + 1,
      lastKnown: {
        executionId: "exec_1",
        status: "completed",
        revision: 2,
        observedAt: 2_000,
        summary: "completed",
      },
      cancelIntent: {
        requestId: "cancel_old",
        reason: "previous request",
        actor: "operator",
        state: "confirmed",
      },
    },
    record!.version
  );
  const confirmedResult = await confirmed.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.equal(confirmedResult.kind, "already_terminal");
  if (confirmedResult.kind === "already_terminal") {
    assert.equal(confirmedResult.snapshot.status, "completed");
  }
  assert.equal(confirmed.port.cancels(), 0);

  const inconsistent = createRuntime();
  await inconsistent.runtime.start(request(), access);
  const live = await inconsistent.journal.get("exec_1");
  assert.notEqual(live, null);
  await inconsistent.journal.compareAndSet(
    {
      ...live!,
      version: live!.version + 1,
      updatedAt: live!.updatedAt + 1,
      cancelIntent: {
        requestId: "cancel_old",
        reason: "previous request",
        actor: "operator",
        state: "confirmed",
      },
    },
    live!.version
  );
  const inconsistentResult = await inconsistent.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.deepEqual(inconsistentResult, {
    kind: "unconfirmed",
    executionId: "exec_1",
    reason: "cancel is confirmed but no terminal state is recorded",
  });
});

test("cancel isolates journal failures", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);

  let reads = 0;
  const vanishing = wrapJournal(base.journal, {
    async get(executionId) {
      reads += 1;
      return reads === 1 ? base.journal.get(executionId) : null;
    },
  });
  await expectCode(
    createRuntime({ journal: vanishing }).runtime.cancel(
      "exec_1",
      cancelRequest,
      access
    ),
    "execution_not_found"
  );

  const stale = {
    ...base.journal,
    async compareAndSet() {
      throw new ExecutionError("stale_snapshot", "raced");
    },
  };
  await expectCode(
    createRuntime({ journal: stale }).runtime.cancel(
      "exec_1",
      cancelRequest,
      access
    ),
    "stale_snapshot"
  );

  const failing = {
    ...base.journal,
    async compareAndSet() {
      throw new Error("disk full");
    },
  };
  await assert.rejects(
    createRuntime({ journal: failing }).runtime.cancel(
      "exec_1",
      cancelRequest,
      access
    ),
    /disk full/
  );
});

test("cancel retries a stale intent update", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let cas = 0;
  const retrying = {
    ...base.journal,
    async compareAndSet(record: ExecutionControlRecord, expected: number) {
      cas += 1;
      if (cas === 1) {
        throw new ExecutionError("stale_snapshot", "raced");
      }
      return base.journal.compareAndSet(record, expected);
    },
  };
  const result = await createRuntime({
    journal: retrying,
  }).runtime.cancel("exec_1", cancelRequest, access);
  assert.deepEqual(result, {
    kind: "requested",
    executionId: "exec_1",
  });
  assert.equal(cas, 3);
});

test("a failed intent confirmation does not hide an accepted cancel", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let cas = 0;
  const flaky = {
    ...base.journal,
    async compareAndSet(record: ExecutionControlRecord, expected: number) {
      cas += 1;
      if (cas >= 2) {
        throw new Error("disk full");
      }
      return base.journal.compareAndSet(record, expected);
    },
  };
  const result = await createRuntime({
    journal: flaky,
  }).runtime.cancel("exec_1", cancelRequest, access);
  assert.deepEqual(result, {
    kind: "requested",
    executionId: "exec_1",
  });
  const record = await base.journal.get("exec_1");
  assert.equal(record?.cancelIntent?.state, "pending");
});

test("a failed terminal projection keeps the Port snapshot", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let cas = 0;
  const failingProjection = {
    ...base.journal,
    async compareAndSet(record: ExecutionControlRecord, expected: number) {
      cas += 1;
      if (cas === 2) {
        throw new Error("projection failed");
      }
      return base.journal.compareAndSet(record, expected);
    },
  };
  const result = await createRuntime({
    journal: failingProjection,
    cancelImpl: async () => ({
      kind: "terminal",
      snapshot: {
        executionId: "exec_1",
        status: "cancelled",
        revision: 2,
        observedAt: 2_000,
        summary: "cancelled by adapter",
      },
    }),
  }).runtime.cancel("exec_1", cancelRequest, access);

  assert.equal(result.kind, "already_terminal");
  if (result.kind !== "already_terminal") {
    return;
  }
  assert.equal(result.snapshot.status, "cancelled");
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "cancelled");
  assert.equal(record?.lastKnown?.revision, 2);
  assert.equal(record?.refSync, "pending");
  assert.equal(record?.notifications.length, 1);
  assert.equal(record?.notifications[0].stage, "pending_observation");
  assert.equal(record?.cancelIntent?.state, "confirmed");

  const replay = await createRuntime({
    journal: failingProjection,
    cancelImpl: async () => {
      throw new Error("must not be called");
    },
  }).runtime.cancel("exec_1", cancelRequest, access);
  assert.equal(replay.kind, "already_terminal");
  if (replay.kind === "already_terminal") {
    assert.equal(replay.snapshot.status, "cancelled");
  }
});

test("a terminal reply older than the recorded state stays unconfirmed", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  base.port.emit({
    eventId: "evt_progress",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 2_000,
    type: "progress",
    summary: "working",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      revision: 3,
      observedAt: 2_000,
      summary: "working",
    },
  });
  await flush();

  const result = await createRuntime({
    journal: base.journal,
    cancelImpl: async () => ({
      kind: "terminal",
      snapshot: {
        executionId: "exec_1",
        status: "cancelled",
        revision: 1,
        observedAt: 1_000,
        summary: "stale cancel reply",
      },
    }),
  }).runtime.cancel("exec_1", cancelRequest, access);

  assert.equal(result.kind, "unconfirmed");
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.lastKnown?.revision, 3);
  assert.equal(record?.cancelIntent?.state, "requested");
  assert.equal(record?.lastIssue?.code, "stale_snapshot");
});

test("concurrent cancels produce one Port side effect", async () => {
  const { runtime, port } = createRuntime();
  await runtime.start(request(), access);

  const [first, second] = await Promise.all([
    runtime.cancel("exec_1", { requestId: "cancel_a", reason: "a" }, access),
    runtime.cancel("exec_1", { requestId: "cancel_b", reason: "b" }, access),
  ]);
  for (const result of [first, second]) {
    assert.ok(
      result.kind === "requested" || result.kind === "unconfirmed",
      result.kind
    );
  }
  assert.ok(
    first.kind === "requested" || second.kind === "requested"
  );
  assert.equal(port.cancels(), 1);
});

test("an unpersistable terminal cancel stays unconfirmed", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let cas = 0;
  const unavailable = {
    ...base.journal,
    async compareAndSet(
      record: ExecutionControlRecord,
      expected: number
    ) {
      cas += 1;
      if (cas === 1) {
        return base.journal.compareAndSet(record, expected);
      }
      throw new Error("journal down");
    },
  };
  const result = await createRuntime({
    journal: unavailable,
    cancelImpl: async () => ({
      kind: "terminal",
      snapshot: {
        executionId: "exec_1",
        status: "cancelled",
        revision: 2,
        observedAt: 2_000,
        summary: "cancelled by adapter",
      },
    }),
  }).runtime.cancel("exec_1", cancelRequest, access);

  assert.deepEqual(result, {
    kind: "unconfirmed",
    executionId: "exec_1",
    reason:
      "the Port confirmed a terminal state but it could not be persisted",
  });
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.cancelIntent?.state, "pending");
});

test("cancel on a rejected execution reports the synthetic failure", async () => {
  const { runtime, journal } = createRuntime({
    async startImpl() {
      return { kind: "rejected", code: "busy", reason: "busy" };
    },
  });
  await expectCode(runtime.start(request(), access), "port_rejected");

  const result = await runtime.cancel("exec_1", cancelRequest, access);
  assert.equal(result.kind, "already_terminal");
  if (result.kind === "already_terminal") {
    assert.equal(result.snapshot.status, "failed");
  }
  assert.equal((await journal.get("exec_1"))?.cancelIntent, undefined);
});

test("a terminal cancel reply racing another terminal state keeps the conflict", async () => {
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_completed",
        executionId: "exec_1",
        revision: 2,
        occurredAt: 2_000,
        type: "completed",
        summary: "completed first",
        snapshot: {
          executionId: "exec_1",
          status: "completed",
          revision: 2,
          observedAt: 2_000,
          summary: "completed first",
        },
      });
      await flush();
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 3,
          observedAt: 2_100,
          summary: "cancelled by adapter",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.equal(result.kind, "already_terminal");
  if (result.kind === "already_terminal") {
    assert.equal(result.snapshot.status, "completed");
  }
  const record = await harness.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "completed");
  assert.equal(record?.cancelIntent?.state, "confirmed");
  assert.equal(record?.lastIssue?.code, "terminal_conflict");
});

test("a terminal reply with a live snapshot stays unconfirmed", async () => {
  const { runtime, journal } = createRuntime({
    cancelImpl: async () => ({
      kind: "terminal",
      snapshot: {
        executionId: "exec_1",
        status: "running",
        revision: 2,
        observedAt: 2_000,
        summary: "still running",
      },
    }),
  });
  await runtime.start(request(), access);

  const result = await runtime.cancel("exec_1", cancelRequest, access);
  assert.deepEqual(result, {
    kind: "unconfirmed",
    executionId: "exec_1",
    reason: "cancel terminal reply requires a terminal snapshot",
  });
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.cancelIntent?.state, "pending");
  assert.equal(record?.lastIssue?.code, "cancellation_unconfirmed");
});

test("the runtime supplies default id and clock generators", async () => {
  const journal = createInMemoryExecutionJournal();
  const port = createFakePort();
  const runtime = createExecutionRuntime({
    port: port.port,
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: createSessions().sessions,
  });

  try {
    const result = await runtime.start(request(), access);
    assert.equal(result.kind, "accepted");
    if (result.kind !== "accepted") {
      return;
    }
    assert.match(result.executionId, /^exec_/);
    const record = await journal.get(result.executionId);
    assert.equal(typeof record?.createdAt, "number");
    assert.ok((record?.createdAt ?? 0) > 0);
  } finally {
    await runtime.shutdown();
  }
});

test("a failed cancel projection keeps concurrently applied notices", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let failNext = false;
  const failing = {
    ...base.journal,
    async compareAndSet(
      record: ExecutionControlRecord,
      expected: number
    ) {
      if (failNext && record.lastKnown?.status === "cancelled") {
        failNext = false;
        throw new Error("projection raced");
      }
      return base.journal.compareAndSet(record, expected);
    },
  };
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal: failing,
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_important",
        executionId: "exec_1",
        revision: 2,
        occurredAt: 2_000,
        type: "important_event",
        summary: "halfway",
      });
      await flush();
      failNext = true;
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 3,
          observedAt: 2_100,
          summary: "cancelled by adapter",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.equal(result.kind, "already_terminal");
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "cancelled");
  assert.equal(record?.refSync, "pending");
  assert.deepEqual(
    record?.notifications.map((entry) => entry.notice.type),
    ["important_event", "cancelled"]
  );
});

test("a stale cancel reply does not overwrite a newer terminal fact", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal: base.journal,
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_completed",
        executionId: "exec_1",
        revision: 5,
        occurredAt: 2_000,
        type: "completed",
        summary: "completed first",
        snapshot: {
          executionId: "exec_1",
          status: "completed",
          revision: 5,
          observedAt: 2_000,
          summary: "completed first",
        },
      });
      await flush();
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 2,
          observedAt: 2_100,
          summary: "stale cancel reply",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.equal(result.kind, "already_terminal");
  if (result.kind === "already_terminal") {
    assert.equal(result.snapshot.status, "completed");
  }
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "completed");
  assert.equal(record?.lastKnown?.revision, 5);
  assert.equal(record?.lastIssue?.code, "terminal_conflict");
  assert.deepEqual(
    record?.notifications.map((entry) => entry.notice.type),
    ["completed"]
  );
});

test("a terminal reply against a newer live state stays unconfirmed", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal: base.journal,
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_progress",
        executionId: "exec_1",
        revision: 5,
        occurredAt: 2_000,
        type: "progress",
        summary: "still working",
        snapshot: {
          executionId: "exec_1",
          status: "running",
          revision: 5,
          observedAt: 2_000,
          summary: "still working",
        },
      });
      await flush();
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 2,
          observedAt: 2_100,
          summary: "stale cancel reply",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.deepEqual(result, {
    kind: "unconfirmed",
    executionId: "exec_1",
    reason:
      "the Port confirmed a terminal state but the local state disagrees",
  });
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.lastKnown?.revision, 5);
  assert.equal(record?.cancelIntent?.state, "requested");
  assert.equal(record?.lastIssue?.code, "stale_snapshot");
});

test("a failed conflict projection records the terminal conflict", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let failNext = false;
  const failing = {
    ...base.journal,
    async compareAndSet(
      record: ExecutionControlRecord,
      expected: number
    ) {
      if (
        failNext &&
        record.lastIssue?.code === "terminal_conflict"
      ) {
        failNext = false;
        throw new Error("conflict projection raced");
      }
      return base.journal.compareAndSet(record, expected);
    },
  };
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal: failing,
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_completed",
        executionId: "exec_1",
        revision: 5,
        occurredAt: 2_000,
        type: "completed",
        summary: "completed first",
        snapshot: {
          executionId: "exec_1",
          status: "completed",
          revision: 5,
          observedAt: 2_000,
          summary: "completed first",
        },
      });
      await flush();
      failNext = true;
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 2,
          observedAt: 2_100,
          summary: "stale cancel reply",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.equal(result.kind, "already_terminal");
  if (result.kind === "already_terminal") {
    assert.equal(result.snapshot.status, "completed");
  }
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "completed");
  assert.equal(record?.lastKnown?.revision, 5);
  assert.equal(record?.lastIssue?.code, "terminal_conflict");
});

test("a failed stale projection keeps the newer live state", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let failNext = false;
  const failing = {
    ...base.journal,
    async compareAndSet(
      record: ExecutionControlRecord,
      expected: number
    ) {
      if (
        failNext &&
        record.lastIssue?.code === "stale_snapshot"
      ) {
        failNext = false;
        throw new Error("stale projection raced");
      }
      return base.journal.compareAndSet(record, expected);
    },
  };
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal: failing,
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_progress",
        executionId: "exec_1",
        revision: 5,
        occurredAt: 2_000,
        type: "progress",
        summary: "still working",
        snapshot: {
          executionId: "exec_1",
          status: "running",
          revision: 5,
          observedAt: 2_000,
          summary: "still working",
        },
      });
      await flush();
      failNext = true;
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 2,
          observedAt: 2_100,
          summary: "stale cancel reply",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.deepEqual(result, {
    kind: "unconfirmed",
    executionId: "exec_1",
    reason: "terminal cancel reply is older than the recorded state",
  });
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.lastKnown?.revision, 5);
  assert.equal(record?.cancelIntent?.state, "requested");
  assert.equal(record?.lastIssue?.code, "stale_snapshot");
});

test("a same-terminal projection race keeps the recorded notice", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  const stored = createExecutionRegistry(base.journal);
  let failRemember = false;
  const flakyRegistry: ExecutionRegistry = {
    ...stored,
    async remember(record) {
      if (
        failRemember &&
        record.lastKnown !== undefined &&
        record.lastKnown.status === "cancelled"
      ) {
        failRemember = false;
        throw new Error("registry unavailable");
      }
      return stored.remember(record);
    },
  };
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal: base.journal,
    registry: flakyRegistry,
    cancelImpl: async () => {
      failRemember = true;
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 2,
          observedAt: 2_000,
          summary: "cancelled by adapter",
        },
      };
    },
  });

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.equal(result.kind, "already_terminal");
  if (result.kind === "already_terminal") {
    assert.equal(result.snapshot.status, "cancelled");
  }
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "cancelled");
  assert.equal(record?.lastKnown?.revision, 2);
  assert.equal(record?.refSync, "pending");
  assert.equal(record?.notifications.length, 1);
  assert.equal(record?.cancelIntent?.state, "confirmed");
});

test("a same-revision live conflict is isolated by the fallback", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let failNext = false;
  const failing = {
    ...base.journal,
    async compareAndSet(
      record: ExecutionControlRecord,
      expected: number
    ) {
      if (
        failNext &&
        record.lastIssue?.code === "stale_snapshot"
      ) {
        failNext = false;
        throw new Error("same-revision projection raced");
      }
      return base.journal.compareAndSet(record, expected);
    },
  };
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal: failing,
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_progress",
        executionId: "exec_1",
        revision: 2,
        occurredAt: 2_000,
        type: "progress",
        summary: "still working",
        snapshot: {
          executionId: "exec_1",
          status: "running",
          revision: 2,
          observedAt: 2_000,
          summary: "still working",
        },
      });
      await flush();
      failNext = true;
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 2,
          observedAt: 2_100,
          summary: "conflicting cancel reply",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.deepEqual(result, {
    kind: "unconfirmed",
    executionId: "exec_1",
    reason: "terminal cancel reply is older than the recorded state",
  });
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.lastKnown?.revision, 2);
  assert.equal(record?.lastIssue?.code, "stale_snapshot");
});

test("a cleared diagnostic still records an unconfirmed cancel", async () => {
  const base = createRuntime();
  await base.runtime.start(request(), access);
  let clearIssue = false;
  const journal = {
    ...base.journal,
    async get(executionId: string) {
      const current = await base.journal.get(executionId);
      return clearIssue &&
        current !== null &&
        current.lastIssue !== undefined
        ? { ...current, lastIssue: undefined }
        : current;
    },
  };
  let harness: ReturnType<typeof createRuntime>;
  harness = createRuntime({
    journal,
    cancelImpl: async () => {
      harness.port.emit({
        eventId: "evt_progress",
        executionId: "exec_1",
        revision: 5,
        occurredAt: 2_000,
        type: "progress",
        summary: "still working",
        snapshot: {
          executionId: "exec_1",
          status: "running",
          revision: 5,
          observedAt: 2_000,
          summary: "still working",
        },
      });
      await flush();
      clearIssue = true;
      return {
        kind: "terminal",
        snapshot: {
          executionId: "exec_1",
          status: "cancelled",
          revision: 2,
          observedAt: 2_100,
          summary: "stale cancel reply",
        },
      };
    },
  });
  await harness.runtime.start(request(), access);

  const result = await harness.runtime.cancel(
    "exec_1",
    cancelRequest,
    access
  );
  assert.equal(result.kind, "unconfirmed");
  const record = await base.journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "running");
  assert.equal(record?.cancelIntent?.state, "requested");
  assert.equal(record?.lastIssue?.code, "cancellation_unconfirmed");
});

function seededRecord(
  executionId: string,
  overrides: Partial<ExecutionControlRecord> = {},
  sessionId = "ses_1",
  binding = { portId: "port", scopeId: "scope" }
): ExecutionControlRecord {
  return {
    executionId,
    origin: {
      sessionId,
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: `call_${executionId}`,
    },
    binding,
    capability: "test__long",
    idempotencyKey: `key_${executionId}`,
    requestFingerprint: `fingerprint_${executionId}`,
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 500,
    updatedAt: 500,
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
  sessionId = "ses_1",
  binding = { portId: "port", scopeId: "scope" }
): Promise<void> {
  const reserved = await journal.reserve(
    seededRecord(executionId, {}, sessionId, binding)
  );
  assert.equal(reserved.kind, "created");
  const prepared = await journal.get(executionId);
  assert.notEqual(prepared, null);
  await journal.compareAndSet(
    {
      ...prepared!,
      ...overrides,
      version: 1,
      updatedAt: 600,
    },
    0
  );
}

function openRef(
  executionId: string,
  sessionId = "ses_1"
): ExecutionRef {
  return {
    externalExecutionId: executionId,
    sessionId,
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: `call_${executionId}`,
    capability: "test__long",
    status: "running",
    startedAt: 1_000,
    updatedAt: 1_000,
  };
}

test("recovery reports prepared executions without starting them", async () => {
  const { runtime, journal } = createRuntime();
  await seedRecord(journal, "exec_prepared");

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(report.checked, 1);
  assert.equal(report.reconciled, 0);
  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ["prepared_not_dispatched"]
  );
  assert.equal((await journal.get("exec_prepared"))?.phase, "prepared");
});

test("recovery reconciles an accepted execution and repairs its notice", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_1", {
    phase: "dispatching",
  });
  const { runtime, sessions } = createRuntime({
    journal,
    statusImpl: async (executionId) => ({
      kind: "known",
      snapshot: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: 2_000,
        summary: "finished",
      },
    }),
  });

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(report.checked, 1);
  assert.equal(report.reconciled, 1);
  assert.equal(report.unknown, 0);
  assert.equal(report.pendingRefSync, 0);
  assert.equal(report.pendingDelivery, 1);
  const record = await journal.get("exec_1");
  assert.equal(record?.lastKnown?.status, "completed");
  assert.equal(record?.refSync, "synced");
  assert.equal(record?.notifications.length, 1);
  assert.equal(record?.notifications[0].stage, "pending_observation");
  assert.equal(sessions.refs[0]?.status, "completed");
});

test("recovery keeps unknown statuses and reports query failures", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_unknown", {
    phase: "dispatching",
  });
  const unknown = createRuntime({
    journal,
    statusImpl: async (executionId) => ({
      kind: "unknown",
      reason: `no record for ${executionId}`,
    }),
  });
  const unknownReport = await unknown.runtime.recover({
    sessionId: "ses_1",
  });
  assert.equal(unknownReport.unknown, 1);
  assert.equal(unknownReport.reconciled, 0);
  assert.equal(
    (await journal.get("exec_unknown"))?.lastKnown,
    undefined
  );

  const failing = createRuntime({
    journal,
    statusImpl: async () => {
      throw new Error("adapter offline");
    },
  });
  const failedReport = await failing.runtime.recover({
    sessionId: "ses_1",
  });
  assert.equal(failedReport.unknown, 0);
  assert.deepEqual(
    failedReport.issues.map((issue) => issue.code),
    ["status_query_failed"]
  );
});

test("recovery repairs a terminal record without a notice", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_1", {
    phase: "accepted",
    knowledge: "known",
    refSync: "pending",
    lastKnown: {
      executionId: "exec_1",
      status: "completed",
      revision: 2,
      observedAt: 2_000,
      summary: "finished",
    },
  });
  const { runtime, sessions } = createRuntime({ journal });

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(report.reconciled, 0);
  assert.equal(report.pendingRefSync, 0);
  assert.equal(report.pendingDelivery, 1);
  const record = await journal.get("exec_1");
  assert.equal(record?.notifications.length, 1);
  assert.equal(record?.refSync, "synced");
  assert.equal(sessions.refs[0]?.status, "completed");
});

test("recovery reports legacy refs and binding mismatches", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(
    journal,
    "exec_foreign",
    {},
    "ses_1",
    { portId: "other_port", scopeId: "other_scope" }
  );
  const { runtime } = createRuntime({
    journal,
    openRefs: [openRef("exec_legacy")],
  });

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ["binding_mismatch", "legacy_execution_ref"]
  );
  assert.equal(report.checked, 1);
});

test("recovery requires a session to scan legacy refs", async () => {
  const { runtime } = createRuntime({});
  const report = await runtime.recover({});
  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ["legacy_ref_scan_skipped"]
  );
});

test("recovery paginates with a stable cursor", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_a", { phase: "dispatching" });
  await seedRecord(journal, "exec_b", { phase: "dispatching" });
  const queried: string[] = [];
  const { runtime } = createRuntime({
    journal,
    statusImpl: async (executionId) => {
      queried.push(executionId);
      return { kind: "unknown", reason: "not reconciled" };
    },
  });

  const first = await runtime.recover({ sessionId: "ses_1", limit: 1 });
  assert.equal(first.checked, 1);
  assert.deepEqual(queried, ["exec_a"]);
  assert.equal(typeof first.nextCursor, "string");
  const second = await runtime.recover({
    sessionId: "ses_1",
    limit: 1,
    cursor: first.nextCursor,
  });
  assert.equal(second.checked, 1);
  assert.deepEqual(queried, ["exec_a", "exec_b"]);
  assert.equal(second.nextCursor, undefined);
});

test("recovery stops when cancelled during a status query", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_a", { phase: "dispatching" });
  await seedRecord(journal, "exec_b", { phase: "dispatching" });
  const controller = new AbortController();
  const { runtime } = createRuntime({
    journal,
    statusImpl: async (executionId) => {
      controller.abort();
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "running",
          revision: 2,
          observedAt: 1_000,
          summary: "working",
        },
      };
    },
  });

  await expectCode(
    runtime.recover({ sessionId: "ses_1" }, controller.signal),
    "cancelled"
  );
});

test("recovery reports an unwired legacy ref scan", async () => {
  const journal = createInMemoryExecutionJournal();
  const runtime = createExecutionRuntime({
    port: createFakePort().port,
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef() {
        // no-op
      },
    },
  });

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ["legacy_ref_scan_unavailable"]
  );
});

test("recovery validates input and respects shutdown", async () => {
  const { runtime } = createRuntime();
  for (const input of [
    null,
    { sessionId: "" },
    { limit: 0 },
    { limit: 101 },
    { cursor: 1 },
  ]) {
    await assert.rejects(
      runtime.recover(input as never),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "invalid_input"
    );
  }

  const aborted = new AbortController();
  aborted.abort();
  await expectCode(
    runtime.recover({}, aborted.signal),
    "cancelled"
  );

  await runtime.shutdown();
  await expectCode(runtime.recover({}), "unsupported");
});

test("recovery reports a failed legacy ref scan", async () => {
  const { runtime } = createRuntime({ openRefsFail: true });
  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ["legacy_ref_scan_failed"]
  );
});

test("recovery reports repair failures without losing the record", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_1", {
    phase: "accepted",
    knowledge: "known",
    refSync: "pending",
    lastKnown: {
      executionId: "exec_1",
      status: "completed",
      revision: 2,
      observedAt: 2_000,
      summary: "finished",
    },
  });
  const failing = {
    ...journal,
    async compareAndSet() {
      throw new ExecutionError("stale_snapshot", "raced");
    },
  };
  const { runtime } = createRuntime({ journal: failing });
  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.deepEqual(
    report.issues.map((issue) => issue.code),
    ["notice_repair_failed", "ref_projection_failed"]
  );
  assert.equal(report.pendingRefSync, 1);
  assert.equal((await journal.get("exec_1"))?.refSync, "pending");
});

test("recovery does not duplicate a revisionless terminal notice", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_1", { phase: "dispatching" });
  const { runtime } = createRuntime({
    journal,
    statusImpl: async (executionId) => ({
      kind: "known",
      snapshot: {
        executionId,
        status: "completed",
        observedAt: 2_000,
        summary: "finished",
      },
    }),
  });

  const first = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(first.reconciled, 1);
  assert.equal(first.pendingDelivery, 1);
  const second = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(second.reconciled, 0);
  assert.equal(second.pendingDelivery, 1);
  const record = await journal.get("exec_1");
  assert.equal(record?.notifications.length, 1);
  assert.equal(record?.notifications[0].stage, "pending_observation");
});

test("recovery reports the port status for legacy refs without writing", async () => {
  const journal = createInMemoryExecutionJournal();
  const { runtime } = createRuntime({
    journal,
    openRefs: [openRef("exec_legacy")],
    statusImpl: async (executionId) => ({
      kind: "known",
      snapshot: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: 2_000,
        summary: "finished",
      },
    }),
  });

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(await journal.get("exec_legacy"), null);
  const issue = report.issues.find(
    (item) => item.code === "legacy_execution_ref"
  );
  assert.match(issue?.message ?? "", /Port reports completed/);
  assert.match(issue?.message ?? "", /no legacy identity is fabricated/);
});

test("recovery reports a stale reconciliation without counting it", async () => {
  const journal = createInMemoryExecutionJournal();
  await seedRecord(journal, "exec_1", {
    phase: "uncertain",
    knowledge: "unknown",
    lastKnown: {
      executionId: "exec_1",
      status: "running",
      revision: 5,
      observedAt: 2_000,
      summary: "working",
    },
  });
  const { runtime } = createRuntime({
    journal,
    statusImpl: async (executionId) => ({
      kind: "known",
      snapshot: {
        executionId,
        status: "running",
        revision: 2,
        observedAt: 1_000,
        summary: "stale",
      },
    }),
  });

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(report.reconciled, 0);
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "reconciliation_conflict"
    )
  );
  assert.equal(
    (await journal.get("exec_1"))?.lastKnown?.revision,
    5
  );
});

test("unknown status snapshots preserve their adapter summary in getStatus", async () => {
  const { runtime } = createRuntime({
    statusImpl: async (executionId) => ({
      kind: "known",
      snapshot: {
        executionId,
        status: "unknown",
        revision: 2,
        observedAt: 2_000,
        summary: "adapter lost post-state after movement",
      },
    }),
  });
  await runtime.start(request(), access);
  const current = await runtime.getStatus("exec_1", access);
  assert.equal(current.status, "unknown");
  assert.match(current.summary, /adapter lost post-state after movement/);

  const report = await runtime.recover({ sessionId: "ses_1" });
  assert.equal(report.unknown, 1);
  assert.equal(report.reconciled, 0);
  assert.equal(
    report.issues.some((issue) => issue.code === "reconciliation_conflict"),
    false
  );
});

test("important_event records unknown snapshots on open records and ignores them once closed", async () => {
  const { runtime, port, journal } = createRuntime();
  await runtime.start(request(), access);
  port.emit({
    eventId: "evt_important_unknown",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_000,
    type: "important_event",
    summary: "Skill execution exec_1 outcome is unknown: post-state lost.",
    snapshot: {
      executionId: "exec_1",
      status: "unknown",
      observedAt: 2_000,
      summary: "Skill execution exec_1 outcome is unknown: post-state lost.",
    },
  });
  await flush();
  const afterUnknown = await journal.get("exec_1");
  assert.equal(afterUnknown?.knowledge, "unknown");
  assert.equal(afterUnknown?.lastIssue?.code, "unknown_status");
  assert.match(afterUnknown?.lastIssue?.message ?? "", /post-state lost/);

  port.emit({
    eventId: "evt_terminal_done",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 2_500,
    type: "completed",
    summary: "done",
  });
  await flush();
  port.emit({
    eventId: "evt_late_important_unknown",
    executionId: "exec_1",
    revision: 4,
    occurredAt: 3_000,
    type: "important_event",
    summary: "late unknown",
    snapshot: {
      executionId: "exec_1",
      status: "unknown",
      observedAt: 3_000,
      summary: "late unknown",
    },
  });
  await flush();
  const afterClosed = await journal.get("exec_1");
  assert.equal(afterClosed?.knowledge, "known");
  assert.equal(afterClosed?.lastKnown?.status, "completed");
  assert.equal(afterClosed?.lastIssue?.code, "ignored_snapshot");
});

test("repeated identical unknown status polls are idempotent and do not increment journal version", async () => {
  let reply: ExternalStatusReply = {
    kind: "known",
    snapshot: {
      executionId: "exec_1",
      status: "unknown",
      observedAt: 2_000,
      summary: "use_item returned without an observed effect",
    },
  };
  const { runtime, journal } = createRuntime({
    statusImpl: async () => reply,
  });
  await runtime.start(request(), access);

  const first = await runtime.getStatus("exec_1", access);
  assert.equal(first.status, "unknown");
  const versionAfterFirst = (await journal.get("exec_1"))?.version;
  assert.ok(versionAfterFirst !== undefined);

  const second = await runtime.getStatus("exec_1", access);
  assert.equal(second.status, "unknown");
  assert.equal(
    (await journal.get("exec_1"))?.version,
    versionAfterFirst,
    "repeated identical unknown snapshot must not rewrite the journal"
  );

  // Also verify markStatusUnknown path (reply.kind === "unknown") is idempotent.
  reply = {
    kind: "unknown",
    reason: "use_item returned without an observed effect",
  };
  await runtime.getStatus("exec_1", access);
  assert.equal(
    (await journal.get("exec_1"))?.version,
    versionAfterFirst,
    "repeated identical unknown reply must not rewrite the journal"
  );
  await runtime.shutdown();
});

import assert from "node:assert/strict";
import test from "node:test";

import {
  computeFixedDescriptionFingerprint,
  type FixedExecutionDescription,
} from "@ludensagent/capabilities/resolution/fixed-description";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
  type AdapterOperationRequest,
  type AdapterOperationResult,
  type BaseImplementationIdentity,
  type SkillAdapterPort,
  type SkillGrantAuthority,
} from "@ludensagent/execution";
import {
  createExecutionCloseGuard,
  isClosingWakeupNotice,
} from "@ludensagent/core/execution/close-guard.ts";
import {
  EXECUTION_START_UNKNOWN_CODE,
  ExecutionError,
} from "@ludensagent/core/execution/errors.ts";
import {
  createInMemoryExecutionJournal,
  deriveIdempotencyKey,
} from "@ludensagent/core/execution/journal.ts";
import {
  createExecutionNoticeBridge,
  settleClosingWakeups,
} from "@ludensagent/core/execution/notice-bridge.ts";
import { createExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import {
  isExecutionClosed,
  isExecutionSnapshotSettled,
  isExecutionTerminalStatus,
  isSettledUnknownSnapshot,
  type ExecutionControlRecord,
  type ExecutionOrigin,
  type ExecutionPort,
  type ExecutionSnapshot,
  type ExecutionStartResult,
  type ExternalExecutionEvent,
  type NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";
import {
  validateExecutionSnapshot,
  validateExternalExecutionEvent,
  validateExternalStartReply,
} from "@ludensagent/core/execution/validation.ts";
import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import type { MindEvent } from "@ludensagent/core/events/types.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import { validateExecutionRef } from "@ludensagent/core/session/session-validation.ts";
import type { ExecutionRef, ExecutionRefStatus } from "@ludensagent/core/session/types.ts";
import {
  SKILL_EXECUTE_TOOL_NAME,
  createSkillExecutionPort,
} from "@ludensagent/core/skill-execution";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";
import {
  assistantToolCall,
  createInMemoryHarness,
  harnesses,
  toolResultMessage,
} from "../session/helpers.ts";

const BINDING = { portId: "port.test", scopeId: "scope.test" } as const;
const ORIGIN = {
  sessionId: "ses_1",
  turnId: "turn_1",
  runId: "run_1",
  toolCallId: "call_1",
} as const;

function baseSnapshot(
  overrides: Partial<ExecutionSnapshot> = {}
): ExecutionSnapshot {
  return {
    executionId: "exec_1",
    status: "unknown",
    revision: 2,
    observedAt: 2_000,
    summary: "outcome could not be confirmed",
    ...overrides,
  };
}

function baseRecord(
  overrides: Partial<ExecutionControlRecord> = {}
): ExecutionControlRecord {
  return {
    executionId: "exec_1",
    origin: ORIGIN,
    binding: BINDING,
    capability: "skill__execute",
    idempotencyKey: "key_exec_1",
    requestFingerprint: "fp_exec_1",
    resourceKeys: ["actor:1"],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
    ...overrides,
  };
}

function createMemoryPort(
  overrides: Partial<ExecutionPort> = {}
): {
  port: ExecutionPort;
  emit: (event: ExternalExecutionEvent) => void;
} {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const port: ExecutionPort = {
    binding: BINDING,
    async start(request) {
      return {
        kind: "accepted",
        snapshot: {
          executionId: request.executionId,
          status: "running",
          revision: 1,
          observedAt: 1_000,
          summary: "running",
        },
      };
    },
    async getStatus(executionId) {
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "running",
          revision: 1,
          observedAt: 1_000,
          summary: "running",
        },
      };
    },
    async cancel() {
      return { kind: "requested" };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ...overrides,
  };
  return {
    port,
    emit(event) {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

test("Seam 2: P1 ExecutionRef accepts unknown, excludes it from open refs, and enforces monotonic upgrades", async () => {
  const validUnknownRef: ExecutionRef = {
    externalExecutionId: "exec_u1",
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    capability: "skill__execute",
    status: "unknown",
    startedAt: 100,
    updatedAt: 200,
  };
  assert.deepEqual(validateExecutionRef(validUnknownRef), validUnknownRef);
  assert.throws(
    () => validateExecutionRef({ ...validUnknownRef, status: "bogus" }),
    (error: unknown) =>
      error instanceof SessionError && error.code === "invalid_input"
  );

  const transitionCases: ReadonlyArray<{
    readonly name: string;
    readonly from: ExecutionRefStatus;
    readonly to: ExecutionRefStatus;
    readonly allowed: boolean;
  }> = [
    { name: "running -> unknown", from: "running", to: "unknown", allowed: true },
    { name: "unknown -> unknown (idempotent)", from: "unknown", to: "unknown", allowed: true },
    { name: "unknown -> completed (monotonic upgrade)", from: "unknown", to: "completed", allowed: true },
    { name: "unknown -> failed (monotonic upgrade)", from: "unknown", to: "failed", allowed: true },
    { name: "unknown -> cancelled (monotonic upgrade)", from: "unknown", to: "cancelled", allowed: true },
    { name: "unknown -> running (forbidden regression)", from: "unknown", to: "running", allowed: false },
    { name: "completed -> unknown (forbidden downgrade)", from: "completed", to: "unknown", allowed: false },
    { name: "failed -> unknown (forbidden downgrade)", from: "failed", to: "unknown", allowed: false },
    { name: "cancelled -> unknown (forbidden downgrade)", from: "cancelled", to: "unknown", allowed: false },
  ];

  for (const harnessFactory of harnesses) {
    const h = await harnessFactory.create();
    try {
      const session = await h.manager.create(`world-${harnessFactory.name}`);
      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "go",
      });
      const run = await h.manager.createRun(session.id, turn.id, "fast");
      let counter = 0;
      for (const tc of transitionCases) {
        counter += 1;
        const toolCallId = `call_${counter}`;
        const externalExecutionId = `exec_${counter}`;
        await h.manager.appendMessages(session.id, [
          assistantToolCall(`msg_a_${counter}`, toolCallId, session.id, {
            metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
          }),
          toolResultMessage(`msg_r_${counter}`, toolCallId, session.id, {
            metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
          }),
        ]);
        const base: ExecutionRef = {
          externalExecutionId,
          sessionId: session.id,
          turnId: turn.id,
          runId: run.id,
          toolCallId,
          capability: "skill__execute",
          status: tc.from,
          startedAt: 100,
          updatedAt: 100,
        };
        await h.manager.recordExecutionRef(base);
        if (tc.from === "unknown") {
          const open = await h.manager.listOpenExecutionRefs(session.id);
          assert.equal(
            open.some((item) => item.externalExecutionId === externalExecutionId),
            false,
            `${harnessFactory.name} / ${tc.name}: unknown ref must not appear in open refs`
          );
        }
        const nextRef: ExecutionRef = { ...base, status: tc.to, updatedAt: 200 };
        if (tc.allowed) {
          await h.manager.recordExecutionRef(nextRef);
          const openAfter = await h.manager.listOpenExecutionRefs(session.id);
          assert.equal(
            openAfter.some((item) => item.externalExecutionId === externalExecutionId),
            false,
            `${harnessFactory.name} / ${tc.name}: closed ref must not remain open`
          );
        } else {
          await assert.rejects(
            h.manager.recordExecutionRef(nextRef),
            (error: unknown) =>
              error instanceof SessionError &&
              error.code === "invalid_transition",
            `${harnessFactory.name} / ${tc.name}`
          );
        }
      }
    } finally {
      await h.cleanup();
    }
  }
});

test("Seam 3: settled-unknown predicates and boundary validation enforce invariants", () => {
  assert.equal(isExecutionTerminalStatus("unknown"), false);

  const predicateCases = [
    {
      name: "settled unknown snapshot",
      snapshot: baseSnapshot({ status: "unknown", settled: true }),
      settledUnknown: true,
      snapshotSettled: true,
      closed: true,
    },
    {
      name: "unsettled unknown snapshot (settled omitted)",
      snapshot: baseSnapshot({ status: "unknown" }),
      settledUnknown: false,
      snapshotSettled: false,
      closed: false,
    },
    {
      name: "explicitly unsettled unknown snapshot (settled=false)",
      snapshot: baseSnapshot({ status: "unknown", settled: false }),
      settledUnknown: false,
      snapshotSettled: false,
      closed: false,
    },
    {
      name: "confirmed completed snapshot",
      snapshot: baseSnapshot({ status: "completed" }),
      settledUnknown: false,
      snapshotSettled: true,
      closed: true,
    },
    {
      name: "running snapshot",
      snapshot: baseSnapshot({ status: "running" }),
      settledUnknown: false,
      snapshotSettled: false,
      closed: false,
    },
  ];

  for (const tc of predicateCases) {
    assert.equal(isSettledUnknownSnapshot(tc.snapshot), tc.settledUnknown, tc.name);
    assert.equal(isExecutionSnapshotSettled(tc.snapshot), tc.snapshotSettled, tc.name);
    assert.equal(
      isExecutionClosed(baseRecord({ phase: "accepted", lastKnown: tc.snapshot })),
      tc.closed,
      tc.name
    );
  }

  // Snapshot validation accepts settled: true on unknown and rejects invalid combinations.
  const validated = validateExecutionSnapshot(
    baseSnapshot({ status: "unknown", settled: true })
  );
  assert.equal(validated.settled, true);
  assert.equal(
    "settled" in validateExecutionSnapshot(baseSnapshot({ status: "running" })),
    false
  );

  const invalidSnapshots: ReadonlyArray<{ readonly name: string; readonly input: unknown }> = [
    { name: "non-boolean settled", input: { ...baseSnapshot(), settled: "yes" } },
    { name: "settled=true on running", input: { ...baseSnapshot({ status: "running" }), settled: true } },
    { name: "settled=true on queued", input: { ...baseSnapshot({ status: "queued" }), settled: true } },
    { name: "settled=false on completed", input: { ...baseSnapshot({ status: "completed" }), settled: false } },
  ];
  for (const tc of invalidSnapshots) {
    assert.throws(
      () => validateExecutionSnapshot(tc.input),
      (error: unknown) => error instanceof ExecutionError && error.code === "invalid_input",
      tc.name
    );
  }

  // Start reply accepts settled unknown and rejects unsettled unknown.
  const acceptedSettled = validateExternalStartReply(
    { kind: "accepted", snapshot: baseSnapshot({ status: "unknown", settled: true }) },
    "exec_1"
  );
  assert.equal(acceptedSettled.kind, "accepted");
  assert.throws(
    () =>
      validateExternalStartReply(
        { kind: "accepted", snapshot: baseSnapshot({ status: "unknown" }) },
        "exec_1"
      ),
    (error: unknown) => error instanceof ExecutionError && error.code === "invalid_input"
  );

  // Progress event rejects settled unknown snapshot.
  assert.throws(
    () =>
      validateExternalExecutionEvent({
        eventId: "evt_1",
        executionId: "exec_1",
        revision: 2,
        occurredAt: 2_000,
        type: "progress",
        summary: "invalid",
        snapshot: baseSnapshot({ status: "unknown", settled: true }),
      }),
    (error: unknown) => error instanceof ExecutionError && error.code === "invalid_input"
  );
});

test("Seam 3: journal releases resources, clears listPending once synced+settled, and closeGuard/settleClosingWakeups honor settled-unknown", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(baseRecord({ executionId: "exec_su", resourceKeys: ["actor:1"] }));
  const reserved = await journal.get("exec_su");
  assert.ok(reserved !== null);

  const settledNotice: NoticeDeliveryRecord = {
    notice: {
      id: "notice_su",
      executionId: "exec_su",
      origin: ORIGIN,
      revision: 2,
      type: "important_event",
      occurredAt: 2_000,
      summary: "effect unconfirmed",
      resultRefs: [],
    },
    stage: "pending_wakeup",
    observationMessageIds: ["msg_obs_1"],
    attempts: 1,
  };

  const settledUnknownRecord: ExecutionControlRecord = {
    ...reserved,
    version: 1,
    updatedAt: 2_000,
    phase: "accepted",
    knowledge: "unknown",
    refSync: "synced",
    lastKnown: baseSnapshot({
      executionId: "exec_su",
      status: "unknown",
      settled: true,
    }),
    notifications: [settledNotice],
  };
  await journal.compareAndSet(settledUnknownRecord, 0);

  // Resource keys are released immediately once closed as settled-unknown.
  const secondReservation = await journal.reserve(
    baseRecord({
      executionId: "exec_next",
      origin: { ...ORIGIN, toolCallId: "call_2" },
      idempotencyKey: "key_exec_2",
      requestFingerprint: "fp_exec_2",
      resourceKeys: ["actor:1"],
    })
  );
  assert.equal(secondReservation.kind, "created");

  // Clean up exec_next by rejecting it so closeGuard tests focus on exec_su.
  const nextRec = await journal.get("exec_next");
  await journal.compareAndSet(
    { ...nextRec!, version: 1, phase: "rejected", updatedAt: 2_001 },
    0
  );

  // Close guard blocks while pending_wakeup unless ignoreClosingWakeups=true.
  const guard = createExecutionCloseGuard({ journal });
  assert.equal((await guard.inspect("ses_1")).canClose, false);
  assert.equal(
    isClosingWakeupNotice(settledNotice, settledUnknownRecord),
    true
  );
  assert.equal(
    (await guard.inspect("ses_1", { ignoreClosingWakeups: true })).canClose,
    true
  );

  // settleClosingWakeups settles the persisted pending_wakeup notice on settled-unknown.
  const settledCount = await settleClosingWakeups({ journal, clock: () => 2_500 }, "ses_1");
  assert.equal(settledCount, 1);
  assert.equal((await guard.inspect("ses_1")).canClose, true);
  assert.deepEqual((await journal.listPending({ sessionId: "ses_1", limit: 10 })).records, []);

  // Negative check: unsettled unknown record with pending_wakeup MUST NOT be settled and MUST block close.
  await journal.reserve(
    baseRecord({
      executionId: "exec_unsettled",
      origin: { ...ORIGIN, toolCallId: "call_3" },
      idempotencyKey: "key_exec_3",
      requestFingerprint: "fp_exec_3",
      resourceKeys: ["actor:2"],
    })
  );
  const unsettledBase = await journal.get("exec_unsettled");
  const unsettledRec: ExecutionControlRecord = {
    ...unsettledBase!,
    version: 1,
    updatedAt: 2_600,
    phase: "accepted",
    knowledge: "unknown",
    refSync: "synced",
    lastKnown: baseSnapshot({ executionId: "exec_unsettled", status: "unknown" }),
    notifications: [
      {
        ...settledNotice,
        notice: {
          ...settledNotice.notice,
          id: "notice_unsettled",
          executionId: "exec_unsettled",
          origin: { ...ORIGIN, toolCallId: "call_3" },
        },
      },
    ],
  };
  await journal.compareAndSet(unsettledRec, 0);
  assert.equal(isClosingWakeupNotice(unsettledRec.notifications[0]!, unsettledRec), false);
  assert.equal(await settleClosingWakeups({ journal, clock: () => 2_700 }, "ses_1"), 0);
  const afterUnsettled = await guard.inspect("ses_1", { ignoreClosingWakeups: true });
  assert.equal(afterUnsettled.canClose, false);
  assert.deepEqual(afterUnsettled.activeExecutionIds, ["exec_unsettled"]);
});

test("Seam 3: P6 runtime deduplicates settled-unknown across event+poll, projects unknown ref, and allows monotonic terminal upgrade", async () => {
  const journal = createInMemoryExecutionJournal();
  const recordedRefs: ExecutionRef[] = [];
  let portStatus: ExecutionSnapshot = {
    executionId: "exec_1",
    status: "unknown",
    settled: true,
    revision: 2,
    observedAt: 2_000,
    summary: "interaction effect unconfirmed",
    resultRefs: ["skill-result:mat_1"],
    error: { code: "operation_unknown", message: "effect unconfirmed" },
  };
  const { port, emit } = createMemoryPort({
    async getStatus() {
      return { kind: "known", snapshot: portStatus };
    },
  });
  let noticeCalls = 0;
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: {
      async recordExecutionRef(ref) {
        recordedRefs.push(ref);
      },
    },
    clock: () => 2_000,
    generateExecutionId: () => "exec_1",
    onNotice: () => {
      noticeCalls += 1;
    },
  });

  const started = await runtime.start(
    { ...ORIGIN, capability: "skill__execute", arguments: {}, resourceKeys: ["actor:1"] },
    { sessionId: ORIGIN.sessionId, actor: "agent" }
  );
  assert.equal(started.kind, "accepted");

  // Emit settled-unknown via subscribe AND poll via getStatus concurrently.
  emit({
    eventId: "evt_su_1",
    executionId: "exec_1",
    revision: 2,
    occurredAt: 2_000,
    type: "important_event",
    summary: "interaction effect unconfirmed",
    resultRefs: ["skill-result:mat_1"],
    snapshot: portStatus,
  });
  const polled = await runtime.getStatus("exec_1", { sessionId: ORIGIN.sessionId, actor: "agent" });
  assert.equal(polled.status, "unknown");
  assert.equal(polled.settled, true);

  // Give control lane microtask a chance to process the emitted event too.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const stored = await journal.get("exec_1");
  assert.ok(stored !== null);
  assert.equal(stored.knowledge, "unknown");
  assert.equal(isExecutionClosed(stored), true);
  assert.equal(stored.refSync, "synced");
  assert.equal(stored.notifications.length, 1, "event + poll must not duplicate settled-unknown notice");
  assert.equal(noticeCalls, 1);
  assert.equal(recordedRefs[recordedRefs.length - 1]?.status, "unknown");

  // list() excludes closed settled-unknown records.
  const listed = await runtime.list({ access: { sessionId: ORIGIN.sessionId, actor: "agent" } });
  assert.deepEqual(listed.items, []);

  // cancel() on settled-unknown returns already_terminal immediately.
  const cancelOut = await runtime.cancel(
    "exec_1",
    { requestId: "req_1", reason: "stop" },
    { sessionId: ORIGIN.sessionId, actor: "agent" }
  );
  assert.equal(cancelOut.kind, "already_terminal");

  // Late running event is ignored as stale_snapshot (never reopens settled-unknown).
  emit({
    eventId: "evt_late_running",
    executionId: "exec_1",
    revision: 3,
    occurredAt: 2_100,
    type: "progress",
    summary: "late running",
    snapshot: {
      executionId: "exec_1",
      status: "running",
      revision: 3,
      observedAt: 2_100,
      summary: "late running",
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterLate = await journal.get("exec_1");
  assert.equal(afterLate?.lastKnown?.status, "unknown");
  assert.equal(afterLate?.lastKnown?.settled, true);

  // Later confirmed terminal monotonically upgrades settled-unknown -> completed.
  emit({
    eventId: "evt_confirmed",
    executionId: "exec_1",
    revision: 4,
    occurredAt: 2_500,
    type: "completed",
    summary: "reconciled completed",
    resultRefs: ["skill-result:mat_1"],
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const upgraded = await journal.get("exec_1");
  assert.equal(upgraded?.knowledge, "known");
  assert.equal(upgraded?.lastKnown?.status, "completed");
  assert.equal(upgraded?.notifications.length, 2);
  assert.equal(recordedRefs[recordedRefs.length - 1]?.status, "completed");

  // Once confirmed terminal, a late settled-unknown cannot downgrade it.
  emit({
    eventId: "evt_late_su",
    executionId: "exec_1",
    revision: 5,
    occurredAt: 2_600,
    type: "important_event",
    summary: "late settled unknown",
    snapshot: { ...portStatus, revision: 5 },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stillCompleted = await journal.get("exec_1");
  assert.equal(stillCompleted?.lastKnown?.status, "completed");
  assert.equal(stillCompleted?.lastIssue?.code, "stale_snapshot");

  await runtime.shutdown();
});

test("Seam 3: P6 runtime repairs pending refSync/missing notice for settled-unknown and reconciles settled-unknown after start throw", async () => {
  const journal = createInMemoryExecutionJournal();
  let failRef = true;
  const recordedRefs: ExecutionRef[] = [];
  const settledSnap: ExecutionSnapshot = {
    executionId: "exec_repair",
    status: "unknown",
    settled: true,
    revision: 2,
    observedAt: 2_000,
    summary: "settled after start throw",
  };
  const { port, emit } = createMemoryPort({
    async start() {
      throw new Error("transport hiccup after acceptance");
    },
    async getStatus() {
      return { kind: "known", snapshot: settledSnap };
    },
  });
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: {
      async recordExecutionRef(ref) {
        if (failRef) {
          throw new Error("transient ref store failure");
        }
        recordedRefs.push(ref);
      },
    },
    clock: () => 2_000,
    generateExecutionId: () => "exec_repair",
  });

  // Start throws, getStatus reconciles settled-unknown, refSync stays pending due to transient error.
  const started = await runtime.start(
    { ...ORIGIN, capability: "skill__execute", arguments: {} },
    { sessionId: ORIGIN.sessionId, actor: "agent" }
  );
  assert.equal(started.kind, "accepted");
  if (started.kind === "accepted") {
    assert.equal(started.snapshot.status, "unknown");
    assert.equal(started.snapshot.settled, true);
    assert.equal(started.refSync, "pending");
  }

  // Unsettled unknown event on already settled-unknown record is ignored without clobbering lastIssue.
  emit({
    eventId: "evt_unsettled_dup",
    executionId: "exec_repair",
    revision: 3,
    occurredAt: 2_100,
    type: "progress",
    summary: "unsettled unknown",
    snapshot: {
      executionId: "exec_repair",
      status: "unknown",
      revision: 3,
      observedAt: 2_100,
      summary: "unsettled unknown",
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterUnsettled = await journal.get("exec_repair");
  assert.equal(afterUnsettled?.lastKnown?.settled, true);
  assert.equal(afterUnsettled?.lastIssue?.code, "execution_ref_sync_pending");

  // Re-emitting settled-unknown once ref store recovers repairs refSync idempotently.
  failRef = false;
  emit({
    eventId: "evt_su_repair",
    executionId: "exec_repair",
    revision: 3,
    occurredAt: 2_200,
    type: "important_event",
    summary: "settled after start throw",
    resultRefs: ["skill-result:mat_repair"],
    snapshot: { ...settledSnap, revision: 3 },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const afterRepair = await journal.get("exec_repair");
  assert.equal(afterRepair?.refSync, "synced");
  assert.equal(recordedRefs.length, 1);
  assert.equal(recordedRefs[0]?.status, "unknown");

  // Strip notifications and mark refSync pending directly in journal to verify recover() repairs both.
  await journal.compareAndSet(
    {
      ...afterRepair!,
      version: afterRepair!.version + 1,
      refSync: "pending",
      notifications: [],
    },
    afterRepair!.version
  );
  const recovery = await runtime.recover({ sessionId: ORIGIN.sessionId });
  assert.equal(recovery.pendingRefSync, 0);
  assert.equal(recovery.pendingDelivery, 1);
  const repaired = await journal.get("exec_repair");
  assert.equal(repaired?.refSync, "synced");
  assert.equal(repaired?.notifications.length, 1);
  assert.equal(repaired?.notifications[0]?.notice.type, "important_event");

  await runtime.shutdown();
});

test("Seam 3: tool-handler exits bounded wait immediately on settled-unknown without execution_start_unknown", async () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly snapshot: ExecutionSnapshot;
    readonly expectedErrorCode: string;
    readonly expectedPolls: number;
    readonly expectedContentPattern: RegExp;
  }> = [
    {
      name: "settled unknown with explicit error code exits on first poll",
      snapshot: baseSnapshot({
        status: "unknown",
        settled: true,
        summary: "interaction effect unconfirmed",
        resultRefs: ["skill-result:mat_1"],
        error: { code: "operation_unknown", message: "effect unconfirmed" },
      }),
      expectedErrorCode: "operation_unknown",
      expectedPolls: 1,
      expectedContentPattern: /ended with an unconfirmed outcome.*skill__result/,
    },
    {
      name: "settled unknown without error code uses execution_outcome_unknown",
      snapshot: baseSnapshot({
        status: "unknown",
        settled: true,
        summary: "post-state missing",
      }),
      expectedErrorCode: "execution_outcome_unknown",
      expectedPolls: 1,
      expectedContentPattern: /ended with an unconfirmed outcome/,
    },
    {
      name: "unsettled unknown keeps 2-poll guard and execution_start_unknown",
      snapshot: baseSnapshot({
        status: "unknown",
        summary: "transport uncertain",
      }),
      expectedErrorCode: EXECUTION_START_UNKNOWN_CODE,
      expectedPolls: 2,
      expectedContentPattern: /accepted, but its current state is unknown/,
    },
  ];

  const ctx: ToolCallContext = {
    ...ORIGIN,
    signal: new AbortController().signal,
  };

  for (const tc of cases) {
    let polls = 0;
    const handler = createLongRunningToolHandler({
      toolName: "skill__execute",
      resultToolName: "skill__result",
      terminalWaitMs: 1_000,
      runtime: {
        async start(): Promise<ExecutionStartResult> {
          return {
            kind: "accepted",
            executionId: "exec_1",
            snapshot: baseSnapshot({ status: "running", revision: 1, summary: "running" }),
            deduplicated: false,
            refSync: "synced",
          };
        },
        async getStatus() {
          polls += 1;
          return tc.snapshot;
        },
      },
    });
    const out = await handler({}, ctx);
    assert.equal(out.status, "failed", tc.name);
    assert.equal(out.metadata?.executionStatus, "unknown", tc.name);
    assert.equal(out.metadata?.errorCode, tc.expectedErrorCode, tc.name);
    assert.equal(polls, tc.expectedPolls, tc.name);
    assert.match(out.content, tc.expectedContentPattern, tc.name);
  }
});

// --- Seam 4: End-to-End L4 -> SkillExecutionPort -> P6 -> P1 -> CloseGuard & NoticeBridge ---

const SKILL_REF: SkillRef = {
  namespace: "example.game",
  skillId: "interact",
  version: "1.0.0",
  contentHash: "hash-interact-1",
};
const IMPL: BaseImplementationIdentity = {
  registrationId: "reg-1",
  providerRegistrationRevision: "rev-1",
  bindingKey: "binding.interact",
  implementationId: "impl.interact",
  implementationVersion: "1.0.0",
};
const ALLOW_ALL: SkillGrantAuthority = {
  async check(req) {
    return {
      allowed: true,
      grantRef: req.grantRef,
      allowedNamespaces: [...req.requiredNamespaces],
    };
  },
};

function makeFixedDescription(): FixedExecutionDescription {
  const node = {
    ref: SKILL_REF,
    kind: "base" as const,
    gameVersionRequirement: {
      type: "exact" as const,
      scheme: "example.semver",
      value: "1.0.0",
    },
    versionMatch: { status: "compatible" as const },
    base: {
      registrationId: IMPL.registrationId,
      providerId: "provider.example",
      providerRegistrationRevision: IMPL.providerRegistrationRevision,
      contract: { id: "example.contract", version: "1" },
      implementation: {
        bindingKey: IMPL.bindingKey,
        implementationId: IMPL.implementationId,
        implementationVersion: IMPL.implementationVersion,
      },
      bindingAvailability: "available" as const,
    },
  };
  const body = {
    format: "ludens.fixed-execution" as const,
    schemaVersion: 1 as const,
    root: SKILL_REF,
    closureFingerprint: `sha256:${"a".repeat(64)}`,
    order: [SKILL_REF],
    nodes: [node],
    edges: [],
    inputs: { target: "chest" },
    environment: {
      actualGameVersion: { scheme: "example.semver", value: "1.0.0" },
      environmentRevision: "env-r1",
      allowedNamespaces: ["example.game"],
    },
    authorization: {
      grantRef: "grant-1",
      requiredNamespaces: ["example.game"],
      allowedNamespaces: ["example.game"],
    },
    budget: {
      request: {
        closureNodes: 1,
        maxDepth: 0,
        maxCalls: 0,
        maxLoopIterations: 0,
        runtimeEnforcementRequired: false,
      },
      granted: {
        budgetRef: "budget-1",
        maxClosureNodes: 10,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 8,
      },
    },
    validator: { validatorId: "validator.test", validatorVersion: "1" },
  };
  return {
    ...body,
    fingerprint: computeFixedDescriptionFingerprint(body),
  };
}

function makeAdapter(
  invoke: (request: AdapterOperationRequest) => Promise<AdapterOperationResult>
): SkillAdapterPort {
  return {
    binding: BINDING,
    async getEnvironment() {
      return {
        adapterId: "adapter.test",
        gameVersion: { scheme: "example.semver", value: "1.0.0" },
        environmentRevision: "env-r1",
        capabilities: ["example.game"],
      };
    },
    async getBaseImplementation() {
      return { identity: IMPL, invoke };
    },
  };
}

function createFakeEventManager(): {
  events: Pick<EventManager, "publish" | "process" | "evaluate" | "wakeup">;
  published: MindEvent[];
} {
  const published: MindEvent[] = [];
  const queue: MindEvent[] = [];
  return {
    published,
    events: {
      async publish(event) {
        published.push(event);
        queue.push(event);
        return {
          eventId: event.id,
          accepted: true,
          duplicate: false,
          queueSize: queue.length,
        };
      },
      async process(sessionId) {
        const batch = queue.splice(0, queue.length);
        return {
          sessionId,
          consumed: batch.length > 0,
          deferred: false,
          events: batch,
          observations: batch.map((ev, index) => ({
            id: `msg_obs_${index}`,
            role: "user" as const,
            content: ev.summary,
            createdAt: ev.createdAt,
            metadata: { contextRefs: [ev.id] },
          })),
          decision:
            batch.length === 0
              ? null
              : {
                  wakeup: true,
                  handling: "fast_wakeup" as const,
                  urgency: "normal" as const,
                  interruptCurrentRun: false,
                  deferred: false,
                  eventIds: batch.map((ev) => ev.id),
                  reason: "execution notice",
                },
          wakeup: {
            sessionId,
            started: true,
            turnId: "turn_wake",
            runId: "run_wake",
          },
        };
      },
      async evaluate(events) {
        return {
          wakeup: true,
          handling: "fast_wakeup" as const,
          urgency: "normal" as const,
          interruptCurrentRun: false,
          deferred: false,
          eventIds: events.map((ev) => ev.id),
          reason: "retry",
        };
      },
      async wakeup(sessionId) {
        return {
          sessionId,
          started: true,
          turnId: "turn_wake",
          runId: "run_wake",
        };
      },
    },
  };
}

test("Seam 4: end-to-end L4 -> Port -> P6 -> P1 covers sync effect_unconfirmed, async unknown wakeup, restart recovery, and negative uncertainty safety", async () => {
  const sessionHarness = await createInMemoryHarness();
  try {
    const session = await sessionHarness.manager.create("world-e2e");
    const turn = await sessionHarness.manager.createTurn(session.id, {
      type: "user_input",
      content: "interact",
    });
    const run = await sessionHarness.manager.createRun(session.id, turn.id, "fast");
    const materialStore = createInMemoryExecutionMaterialStore();
    const journal = createInMemoryExecutionJournal();
    const guard = createExecutionCloseGuard({ journal });
    const fakeEvents = createFakeEventManager();
    const bridge = createExecutionNoticeBridge({
      journal,
      barrier: createExecutionReceiptBarrier({ sessions: sessionHarness.manager }),
      events: fakeEvents.events,
      context: () => ({
        sessionId: session.id,
        now: 5_000,
        sessionStatus: "active",
        runningExecutionIds: [],
      }),
      clock: () => 5_000,
    });

    const seedCall = async (
      callId: string
    ): Promise<{ origin: ExecutionOrigin; materialRef: string }> => {
      const origin = {
        sessionId: session.id,
        turnId: turn.id,
        runId: run.id,
        toolCallId: callId,
      };
      await sessionHarness.manager.appendMessages(session.id, [
        assistantToolCall(`msg_asst_${callId}`, callId, session.id, {
          metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
        }),
      ]);
      const idempotencyKey = deriveIdempotencyKey(origin);
      const materialRef = deriveMaterialRef({ sessionId: session.id, idempotencyKey });
      await materialStore.create(
        createExecutionMaterial({
          materialRef,
          sessionId: session.id,
          origin,
          description: makeFixedDescription(),
          binding: BINDING,
          environment: {
            adapterId: "adapter.test",
            gameVersion: { scheme: "example.semver", value: "1.0.0" },
            environmentRevision: "env-r1",
            capabilities: ["example.game"],
          },
          clock: () => 1_000,
        })
      );
      return { origin, materialRef };
    };

    // --- Scenario A: Sync effect_unconfirmed (finishes inside terminalWaitMs) ---
    const syncAdapter = makeAdapter(async (req) => ({
      operationId: req.operationId,
      status: "unknown",
      summary: "chest open effect unconfirmed",
      observedAt: 1_500,
      evidence: [],
      consumedEffects: [],
      effectsKnown: true,
      error: { code: "effect_unconfirmed", message: "chest open effect unconfirmed" },
    }));
    const l4Sync = createSkillExecutionRuntime({ store: materialStore, clock: () => 1_500 });
    const portSync = createSkillExecutionPort({
      runtime: l4Sync,
      materialStore,
      adapter: syncAdapter,
      grantAuthority: ALLOW_ALL,
      clock: () => 1_500,
    });
    const p6Sync = createExecutionRuntime({
      port: portSync,
      journal,
      originValidator: { async validate() { return { valid: true }; } },
      sessions: sessionHarness.manager,
      clock: () => 1_500,
      generateExecutionId: () => "exec_sync_unknown",
    });
    const syncHandler = createLongRunningToolHandler({
      runtime: p6Sync,
      toolName: SKILL_EXECUTE_TOOL_NAME,
      resultToolName: "skill__result",
      terminalWaitMs: 500,
      resourceKeys: ["actor:1"],
    });
    const syncCall = await seedCall("call_sync");
    const syncOut = await syncHandler(
      { skill: SKILL_REF, inputs: { target: "chest" } },
      { ...syncCall.origin, signal: new AbortController().signal }
    );
    assert.equal(syncOut.status, "failed");
    assert.equal(syncOut.metadata?.executionStatus, "unknown");
    assert.equal(syncOut.metadata?.errorCode, "operation_unknown");
    assert.notEqual(syncOut.metadata?.errorCode, EXECUTION_START_UNKNOWN_CODE);
    assert.match(syncOut.content, /ended with an unconfirmed outcome/);

    // Persist tool result receipt and deliver notice -> must suppress duplicate wakeup!
    await sessionHarness.manager.appendMessages(session.id, [
      toolResultMessage("msg_res_sync", "call_sync", session.id, {
        content: syncOut.content,
        metadata: {
          sessionId: session.id,
          turnId: turn.id,
          runId: run.id,
          toolResultStatus: syncOut.status,
          ...syncOut.metadata,
          externalExecutionId: syncOut.externalExecutionId,
        },
      }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const syncRec = await journal.get("exec_sync_unknown");
    assert.equal(syncRec?.notifications.length, 1);
    const syncDelivered = await bridge.deliver(syncRec!.notifications[0]!.notice);
    assert.equal(syncDelivered.stage, "observed");
    assert.equal(fakeEvents.published.length, 0, "sync settled-unknown must not duplicate wakeup");
    assert.deepEqual(await sessionHarness.manager.listOpenExecutionRefs(session.id), []);
    assert.equal((await guard.inspect(session.id)).canClose, true);
    await p6Sync.shutdown();
    await l4Sync.shutdown();

    // --- Scenario B: Async unknown (finishes AFTER terminalWaitMs) ---
    let releaseAsync!: () => void;
    const asyncGate = new Promise<void>((resolve) => {
      releaseAsync = resolve;
    });
    const asyncAdapter = makeAdapter(async (req) => {
      await asyncGate;
      return {
        operationId: req.operationId,
        status: "unknown",
        summary: "async effect unconfirmed",
        observedAt: 2_500,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    });
    const l4Async = createSkillExecutionRuntime({ store: materialStore, clock: () => 2_500 });
    const portAsync = createSkillExecutionPort({
      runtime: l4Async,
      materialStore,
      adapter: asyncAdapter,
      grantAuthority: ALLOW_ALL,
      clock: () => 2_500,
    });
    const p6Async = createExecutionRuntime({
      port: portAsync,
      journal,
      originValidator: { async validate() { return { valid: true }; } },
      sessions: sessionHarness.manager,
      clock: () => 2_500,
      generateExecutionId: () => "exec_async_unknown",
    });
    const asyncHandler = createLongRunningToolHandler({
      runtime: p6Async,
      toolName: SKILL_EXECUTE_TOOL_NAME,
      terminalWaitMs: 0,
      resourceKeys: ["actor:1"],
    });
    const asyncCall = await seedCall("call_async");
    const asyncOut = await asyncHandler(
      { skill: SKILL_REF, inputs: { target: "chest" } },
      { ...asyncCall.origin, signal: new AbortController().signal }
    );
    assert.equal(asyncOut.status, "running");
    await sessionHarness.manager.appendMessages(session.id, [
      toolResultMessage("msg_res_async", "call_async", session.id, {
        content: asyncOut.content,
        metadata: {
          sessionId: session.id,
          turnId: turn.id,
          runId: run.id,
          toolResultStatus: asyncOut.status,
          ...asyncOut.metadata,
          externalExecutionId: asyncOut.externalExecutionId,
        },
      }),
    ]);
    assert.equal((await sessionHarness.manager.listOpenExecutionRefs(session.id)).length, 1);

    // Finish async execution with unknown outcome -> P6 must close ref AND wake Agent!
    releaseAsync();
    for (let i = 0; i < 40; i += 1) {
      const rec = await journal.get("exec_async_unknown");
      if (rec !== null && isExecutionClosed(rec)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const asyncRec = await journal.get("exec_async_unknown");
    assert.ok(asyncRec !== null && isExecutionClosed(asyncRec));
    assert.equal(asyncRec.notifications.length, 1);
    const asyncDelivered = await bridge.deliver(asyncRec.notifications[0]!.notice);
    assert.equal(asyncDelivered.stage, "observed");
    assert.equal(fakeEvents.published.length, 1, "async settled-unknown must deliver wakeup to Agent");
    assert.deepEqual(await sessionHarness.manager.listOpenExecutionRefs(session.id), []);
    assert.equal((await guard.inspect(session.id)).canClose, true);
    await p6Async.shutdown();
    await l4Async.shutdown();

    // --- Scenario C: Post-restart recovery of orphaned running execution ---
    let releaseOrphan!: () => void;
    const orphanGate = new Promise<void>((resolve) => {
      releaseOrphan = resolve;
    });
    const orphanAdapter = makeAdapter(async (req) => {
      await orphanGate;
      return {
        operationId: req.operationId,
        status: "completed",
        summary: "late",
        observedAt: 3_500,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
      };
    });
    const l4BeforeRestart = createSkillExecutionRuntime({ store: materialStore, clock: () => 3_000 });
    const portBeforeRestart = createSkillExecutionPort({
      runtime: l4BeforeRestart,
      materialStore,
      adapter: orphanAdapter,
      grantAuthority: ALLOW_ALL,
      clock: () => 3_000,
    });
    const p6BeforeRestart = createExecutionRuntime({
      port: portBeforeRestart,
      journal,
      originValidator: { async validate() { return { valid: true }; } },
      sessions: sessionHarness.manager,
      clock: () => 3_000,
      generateExecutionId: () => "exec_orphan",
    });
    const orphanCall = await seedCall("call_orphan");
    await p6BeforeRestart.start(
      {
        ...orphanCall.origin,
        capability: SKILL_EXECUTE_TOOL_NAME,
        arguments: { skill: SKILL_REF, inputs: { target: "chest" } },
      },
      { sessionId: session.id, actor: "agent" }
    );
    await sessionHarness.manager.appendMessages(session.id, [
      toolResultMessage("msg_res_orphan", "call_orphan", session.id, {
        content: "running",
        metadata: {
          sessionId: session.id,
          turnId: turn.id,
          runId: run.id,
          toolResultStatus: "running",
          externalExecutionId: "exec_orphan",
        },
      }),
    ]);
    await p6BeforeRestart.shutdown();
    assert.equal((await sessionHarness.manager.listOpenExecutionRefs(session.id)).length, 1);

    // Fresh L4 + P6 after restart: recover() closes orphaned running ref and unblocks close after notice delivery.
    const l4AfterRestart = createSkillExecutionRuntime({ store: materialStore, clock: () => 4_000 });
    const portAfterRestart = createSkillExecutionPort({
      runtime: l4AfterRestart,
      materialStore,
      adapter: orphanAdapter,
      grantAuthority: ALLOW_ALL,
      clock: () => 4_000,
    });
    const p6AfterRestart = createExecutionRuntime({
      port: portAfterRestart,
      journal,
      originValidator: { async validate() { return { valid: true }; } },
      sessions: sessionHarness.manager,
      clock: () => 4_000,
    });
    const recovery = await p6AfterRestart.recover({ sessionId: session.id });
    assert.equal(recovery.unknown, 1);
    assert.deepEqual(await sessionHarness.manager.listOpenExecutionRefs(session.id), []);
    const orphanRec = await journal.get("exec_orphan");
    assert.ok(orphanRec !== null && isExecutionClosed(orphanRec));
    assert.equal(orphanRec.knowledge, "unknown");
    assert.equal(orphanRec.notifications.length, 1);
    await bridge.deliver(orphanRec.notifications[0]!.notice);
    assert.equal((await guard.inspect(session.id)).canClose, true);
    releaseOrphan();
    await p6AfterRestart.shutdown();
    await l4AfterRestart.shutdown();
    await l4BeforeRestart.shutdown();

    // --- Scenario D (Negative Safety): Genuine control-plane uncertainty stays open & blocks close ---
    const brokenPort = createMemoryPort({
      async start() {
        throw new Error("socket reset before ack");
      },
      async getStatus() {
        return { kind: "unknown", reason: "transport unreachable" };
      },
    }).port;
    const p6Uncertain = createExecutionRuntime({
      port: brokenPort,
      journal,
      originValidator: { async validate() { return { valid: true }; } },
      sessions: sessionHarness.manager,
      clock: () => 6_000,
      generateExecutionId: () => "exec_uncertain",
    });
    const uncertainHandler = createLongRunningToolHandler({
      runtime: p6Uncertain,
      toolName: SKILL_EXECUTE_TOOL_NAME,
      resourceKeys: ["actor:locked"],
    });
    const uncertainCall = await seedCall("call_uncertain");
    const uncertainOut = await uncertainHandler(
      { skill: SKILL_REF, inputs: { target: "chest" } },
      { ...uncertainCall.origin, signal: new AbortController().signal }
    );
    assert.equal(uncertainOut.status, "failed");
    assert.equal(uncertainOut.metadata?.errorCode, EXECUTION_START_UNKNOWN_CODE);
    const uncertainRec = await journal.get("exec_uncertain");
    assert.equal(uncertainRec?.phase, "uncertain");
    assert.equal(isExecutionClosed(uncertainRec!), false);
    const closeCheck = await guard.inspect(session.id, { ignoreClosingWakeups: true });
    assert.equal(closeCheck.canClose, false);
    assert.deepEqual(closeCheck.activeExecutionIds, ["exec_uncertain"]);
    await p6Uncertain.shutdown();
  } finally {
    await sessionHarness.cleanup();
  }
});

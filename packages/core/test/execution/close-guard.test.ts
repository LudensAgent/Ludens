import assert from "node:assert/strict";
import test from "node:test";

import { createExecutionCloseGuard } from "@ludensagent/core/execution/close-guard.ts";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type {
  ExecutionControlRecord,
  ExecutionLaunchPhase,
  ExecutionStatus,
} from "@ludensagent/core/execution/types.ts";

const binding = { portId: "port", scopeId: "scope" };

function controlRecord(
  executionId: string,
  sessionId = "ses_1"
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
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "unknown",
    refSync: "none",
    notifications: [],
  };
}

async function seed(
  journal: ExecutionJournal,
  executionId: string,
  phase: ExecutionLaunchPhase,
  status?: ExecutionStatus,
  sessionId = "ses_1",
  overrides: Partial<ExecutionControlRecord> = {}
): Promise<void> {
  const reserved = await journal.reserve(
    controlRecord(executionId, sessionId)
  );
  assert.equal(reserved.kind, "created");
  const prepared = await journal.get(executionId);
  assert.notEqual(prepared, null);
  await journal.compareAndSet(
    {
      ...prepared!,
      version: 1,
      phase,
      updatedAt: 1_001,
      ...(status === undefined
        ? {}
        : {
            lastKnown: {
              executionId,
              status,
              revision: 1,
              observedAt: 1_000,
              summary: "state",
            },
          }),
      ...overrides,
    },
    0
  );
}

test("the close guard reports every unconfirmed execution", async () => {
  const journal = createInMemoryExecutionJournal();
  await seed(journal, "exec_prepared", "prepared");
  await seed(journal, "exec_dispatching", "dispatching");
  await seed(journal, "exec_uncertain", "uncertain");
  await seed(journal, "exec_running", "accepted", "running");
  await seed(journal, "exec_unknown", "accepted", "unknown");
  await seed(journal, "exec_completed", "accepted", "completed");
  await seed(journal, "exec_rejected", "rejected");

  const guard = createExecutionCloseGuard({ journal });
  const inspection = await guard.inspect("ses_1");
  assert.equal(inspection.canClose, false);
  assert.deepEqual(
    [...inspection.activeExecutionIds].sort(),
    [
      "exec_dispatching",
      "exec_prepared",
      "exec_running",
      "exec_uncertain",
      "exec_unknown",
    ]
  );
  assert.deepEqual(inspection.issues, []);
});

test("the close guard allows a session with only terminal executions", async () => {
  const journal = createInMemoryExecutionJournal();
  await seed(journal, "exec_done", "accepted", "completed", "ses_2");
  await seed(journal, "exec_failed", "accepted", "failed", "ses_2");
  await seed(journal, "exec_rejected", "rejected", undefined, "ses_2");

  const guard = createExecutionCloseGuard({ journal });
  assert.deepEqual(await guard.inspect("ses_2"), {
    canClose: true,
    activeExecutionIds: [],
    issues: [],
  });
});

test("a rejected record with unsettled evidence still blocks close", async () => {
  const journal = createInMemoryExecutionJournal();
  await seed(
    journal,
    "exec_rejected_ref",
    "rejected",
    undefined,
    "ses_3",
    { refSync: "pending" }
  );
  const noticeOrigin = controlRecord(
    "exec_rejected_notice",
    "ses_3"
  ).origin;
  await seed(
    journal,
    "exec_rejected_notice",
    "rejected",
    undefined,
    "ses_3",
    {
      notifications: [
        {
          notice: {
            id: "notice_1",
            executionId: "exec_rejected_notice",
            origin: noticeOrigin,
            revision: 1,
            type: "completed",
            occurredAt: 1_000,
            summary: "done",
            resultRefs: [],
          },
          stage: "pending_observation",
          attempts: 0,
        },
      ],
    }
  );

  const guard = createExecutionCloseGuard({ journal });
  assert.deepEqual(await guard.inspect("ses_3"), {
    canClose: false,
    activeExecutionIds: [
      "exec_rejected_notice",
      "exec_rejected_ref",
    ],
    issues: [],
  });
});

test("the close guard rejects invalid input", async () => {
  const guard = createExecutionCloseGuard({
    journal: createInMemoryExecutionJournal(),
  });
  for (const sessionId of ["", null, 1]) {
    await assert.rejects(
      guard.inspect(sessionId as never),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "invalid_input"
    );
  }

  assert.throws(
    () => createExecutionCloseGuard({ journal: {} as never }),
    (error: unknown) =>
      error instanceof ExecutionError &&
      error.code === "invalid_input"
  );
});

test("an incomplete scan blocks closing", async () => {
  let calls = 0;
  const guard = createExecutionCloseGuard({
    journal: {
      async listPending() {
        calls += 1;
        return {
          records: [],
          nextCursor: "next",
        };
      },
    },
  });

  const inspection = await guard.inspect("ses_1");
  assert.equal(calls, 10);
  assert.equal(inspection.canClose, false);
  assert.deepEqual(inspection.issues, [
    "close guard page limit reached; more executions may be active",
  ]);
});

function noticeFor(executionId: string, id: string) {
  return {
    id,
    executionId,
    origin: {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: `call_${executionId}`,
    },
    revision: 1,
    type: "completed" as const,
    occurredAt: 1_000,
    summary: "done",
    resultRefs: [],
  };
}

test("the close guard blocks undelivered notices and pending refs", async () => {
  const journal = createInMemoryExecutionJournal();
  await seed(journal, "exec_pending_notice", "accepted", "completed", "ses_1", {
    refSync: "synced",
    notifications: [
      {
        notice: noticeFor("exec_pending_notice", "notice_pending"),
        stage: "pending_observation",
        attempts: 0,
      },
    ],
  });
  await seed(journal, "exec_pending_ref", "accepted", "completed", "ses_1", {
    refSync: "pending",
  });
  await seed(journal, "exec_settled", "accepted", "completed", "ses_1", {
    refSync: "synced",
    notifications: [
      {
        notice: noticeFor("exec_settled", "notice_settled"),
        stage: "settled",
        attempts: 1,
        observationMessageIds: ["msg_1"],
      },
    ],
  });

  const guard = createExecutionCloseGuard({ journal });
  const inspection = await guard.inspect("ses_1");
  assert.equal(inspection.canClose, false);
  assert.deepEqual(
    [...inspection.activeExecutionIds].sort(),
    ["exec_pending_notice", "exec_pending_ref"]
  );

  await journal.compareAndSet(
    {
      ...(await journal.get("exec_pending_notice"))!,
      version: (await journal.get("exec_pending_notice"))!.version + 1,
      updatedAt: 1_002,
      notifications: [],
    },
    (await journal.get("exec_pending_notice"))!.version
  );
  await journal.compareAndSet(
    {
      ...(await journal.get("exec_pending_ref"))!,
      version: (await journal.get("exec_pending_ref"))!.version + 1,
      updatedAt: 1_002,
      refSync: "synced",
    },
    (await journal.get("exec_pending_ref"))!.version
  );
  assert.equal((await guard.inspect("ses_1")).canClose, true);
});

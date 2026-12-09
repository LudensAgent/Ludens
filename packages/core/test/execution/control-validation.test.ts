import assert from "node:assert/strict";
import test from "node:test";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import type {
  ExecutionControlRecord,
  ExecutionOrigin,
  NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";
import {
  EXECUTION_LIMITS,
  validateExecutionControlRecord,
  validateExecutionNotice,
  validateExecutionProgressReplay,
  validateNoticeDeliveryRecord,
} from "@ludensagent/core/execution/validation.ts";

function origin(): ExecutionOrigin {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
  };
}

function notice(): NoticeDeliveryRecord {
  return {
    notice: {
      id: "notice_1",
      executionId: "exec_1",
      origin: origin(),
      revision: 2,
      type: "completed",
      occurredAt: 1_500,
      summary: "Execution completed.",
      resultRefs: ["artifact:1"],
    },
    stage: "pending_wakeup",
    observationMessageIds: ["msg_1"],
    turnId: "turn_2",
    runId: "run_2",
    attempts: 1,
    nextAttemptAt: 2_000,
    lastError: "busy",
  };
}

function record(): ExecutionControlRecord {
  return {
    executionId: "exec_1",
    origin: origin(),
    binding: { portId: "port", scopeId: "scope" },
    capability: "example.long_task",
    idempotencyKey: "key_1",
    requestFingerprint: "fp_1",
    resourceKeys: ["actor:1"],
    validity: { decisionVersion: "d1", observedAt: 10 },
    version: 2,
    phase: "accepted",
    createdAt: 1_000,
    updatedAt: 2_000,
    knowledge: "unknown",
    lastKnown: {
      executionId: "exec_1",
      status: "completed",
      observedAt: 1_500,
      summary: "done",
    },
    refSync: "pending",
    cancelIntent: {
      requestId: "cancel_1",
      reason: "operator request",
      actor: "operator",
      state: "requested",
    },
    notifications: [notice()],
    lastIssue: { code: "degraded", message: "retry pending" },
  };
}

function expectInvalid(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ExecutionError, String(error));
    assert.equal(error.code, "invalid_input");
    return true;
  });
}

test("a fully populated control record round-trips", () => {
  assert.deepEqual(validateExecutionControlRecord(record()), record());
  assert.deepEqual(
    validateExecutionNotice(notice().notice),
    notice().notice
  );
  assert.deepEqual(
    validateNoticeDeliveryRecord(notice()),
    notice()
  );
});

test("control records reject invalid lifecycles and bookkeeping", () => {
  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object", input: null },
    { name: "missing origin", input: { ...record(), origin: null } },
    { name: "updated before created", input: { ...record(), updatedAt: 999 } },
    {
      name: "lastKnown id mismatch",
      input: {
        ...record(),
        lastKnown: {
          ...record().lastKnown,
          executionId: "exec_2",
        },
      },
    },
    {
      name: "notifications not array",
      input: { ...record(), notifications: "none" },
    },
    {
      name: "too many notifications",
      input: {
        ...record(),
        notifications: Array.from(
          { length: EXECUTION_LIMITS.maxNotifications + 1 },
          (_, index) => {
            const delivery = notice();
            delivery.notice = {
              ...delivery.notice,
              id: `notice_${index}`,
            };
            return delivery;
          }
        ),
      },
    },
    {
      name: "notice origin mismatch",
      input: {
        ...record(),
        notifications: [
          {
            ...notice(),
            notice: {
              ...notice().notice,
              origin: {
                ...notice().notice.origin,
                toolCallId: "call_other",
              },
            },
          },
        ],
      },
    },
    {
      name: "notice execution mismatch",
      input: {
        ...record(),
        notifications: [
          {
            ...notice(),
            notice: {
              ...notice().notice,
              executionId: "exec_2",
            },
          },
        ],
      },
    },
    {
      name: "cancel intent not object",
      input: { ...record(), cancelIntent: "cancel" },
    },
    {
      name: "cancel intent state",
      input: {
        ...record(),
        cancelIntent: {
          ...record().cancelIntent,
          state: "done",
        },
      },
    },
    {
      name: "cancel intent actor",
      input: {
        ...record(),
        cancelIntent: {
          ...record().cancelIntent,
          actor: "model",
        },
      },
    },
    {
      name: "last issue not object",
      input: { ...record(), lastIssue: "issue" },
    },
    {
      name: "last issue empty code",
      input: {
        ...record(),
        lastIssue: { code: "", message: "x" },
      },
    },
    { name: "negative version", input: { ...record(), version: -1 } },
    { name: "fractional version", input: { ...record(), version: 1.5 } },
    { name: "unknown phase", input: { ...record(), phase: "sent" } },
    { name: "unknown knowledge", input: { ...record(), knowledge: "maybe" } },
    { name: "unknown ref sync", input: { ...record(), refSync: "lost" } },
  ];

  for (const { name, input } of cases) {
    assert.throws(
      () => validateExecutionControlRecord(input),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError, name);
        assert.equal(error.code, "invalid_input", name);
        return true;
      }
    );
  }
});

test("notice delivery requires an object", () => {
  expectInvalid(() => validateNoticeDeliveryRecord(null));
});

test("notices and delivery records reject invalid shapes", () => {
  const cases: Array<{ name: string; input: unknown }> = [
    { name: "notice non-object", input: null },
    {
      name: "notice type",
      input: { ...notice().notice, type: "progress" },
    },
    {
      name: "notice empty id",
      input: { ...notice().notice, id: "" },
    },
    {
      name: "notice negative revision",
      input: { ...notice().notice, revision: -1 },
    },
    {
      name: "notice negative occurredAt",
      input: { ...notice().notice, occurredAt: -1 },
    },
    {
      name: "notice too many refs",
      input: {
        ...notice().notice,
        resultRefs: Array.from(
          { length: EXECUTION_LIMITS.maxResultRefs + 1 },
          (_, index) => `ref:${index}`
        ),
      },
    },
    {
      name: "delivery stage",
      input: { ...notice(), stage: "sent" },
    },
    {
      name: "delivery too many observation ids",
      input: {
        ...notice(),
        observationMessageIds: Array.from(
          { length: EXECUTION_LIMITS.maxObservationIds + 1 },
          (_, index) => `msg_${index}`
        ),
      },
    },
    {
      name: "delivery empty turn id",
      input: { ...notice(), turnId: "" },
    },
    {
      name: "delivery empty run id",
      input: { ...notice(), runId: "" },
    },
    {
      name: "delivery fractional attempts",
      input: { ...notice(), attempts: 1.5 },
    },
    {
      name: "delivery negative next attempt",
      input: { ...notice(), nextAttemptAt: -1 },
    },
    {
      name: "delivery empty last error",
      input: { ...notice(), lastError: "" },
    },
  ];

  for (const { name, input } of cases) {
    assert.throws(
      () => {
        if (
          typeof input === "object" &&
          input !== null &&
          "notice" in input
        ) {
          validateNoticeDeliveryRecord(input);
        } else {
          validateExecutionNotice(input);
        }
      },
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError, name);
        assert.equal(error.code, "invalid_input", name);
        return true;
      }
    );
  }
});

function progressItem(overrides: Record<string, unknown> = {}) {
  return {
    eventId: "exec_1:progress:1",
    revision: 1,
    occurredAt: 1_200,
    operationId: "op_1",
    callId: "call_1",
    path: "root",
    operationSequence: 1,
    environmentRevision: "env-1",
    stage: "stage-1",
    fraction: 0.5,
    summary: "stage 1 confirmed",
    ...overrides,
  };
}

function progressHistory(overrides: Record<string, unknown> = {}) {
  return {
    items: [
      progressItem(),
      progressItem({
        eventId: "exec_1:progress:2",
        revision: 2,
        operationSequence: 2,
        summary: "stage 2 confirmed",
      }),
    ],
    firstRetainedRevision: 1,
    latestRevision: 2,
    truncated: false,
    ...overrides,
  };
}

test("bounded progress history is optional and validated fail-closed", () => {
  assert.equal(validateExecutionControlRecord(record()).progressHistory, undefined);
  const accepted = validateExecutionControlRecord({
    ...record(),
    progressHistory: progressHistory(),
  });
  assert.deepEqual(accepted.progressHistory, progressHistory());

  const cases: Array<[string, unknown]> = [
    ["not an object", "bad"],
    ["items not an array", progressHistory({ items: "bad" })],
    [
      "too many items",
      progressHistory({
        items: Array.from({ length: EXECUTION_LIMITS.maxProgressHistory + 1 }, (_, index) =>
          progressItem({
            eventId: `exec_1:progress:${index + 1}`,
            revision: index + 1,
            operationSequence: index + 1,
          }),
        ),
        latestRevision: EXECUTION_LIMITS.maxProgressHistory + 1,
      }),
    ],
    ["item not an object", progressHistory({ items: [null] })],
    [
      "fraction out of range",
      progressHistory({ items: [progressItem({ fraction: 1.5 })], latestRevision: 1 }),
    ],
    [
      "non-increasing revisions",
      progressHistory({
        items: [
          progressItem({ revision: 2, eventId: "e1" }),
          progressItem({ revision: 2, eventId: "e2" }),
        ],
        firstRetainedRevision: 2,
        latestRevision: 2,
      }),
    ],
    [
      "first retained mismatch",
      progressHistory({ firstRetainedRevision: 9 }),
    ],
    ["latest mismatch", progressHistory({ latestRevision: 9 })],
    ["truncated not boolean", progressHistory({ truncated: "yes" })],
    ["missing summary", progressHistory({ items: [progressItem({ summary: undefined })] })],
    [
      "empty environment revision",
      progressHistory({ items: [progressItem({ environmentRevision: "" })] }),
    ],
    [
      "oversized environment revision",
      progressHistory({
        items: [
          progressItem({
            environmentRevision: "x".repeat(
              EXECUTION_LIMITS.maxProgressEnvironmentLength + 1,
            ),
          }),
        ],
      }),
    ],
    ["empty item eventId", progressHistory({ items: [progressItem({ eventId: "" })] })],
  ];
  for (const [name, progress] of cases) {
    assert.throws(
      () => validateExecutionControlRecord({ ...record(), progressHistory: progress }),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError, name);
        assert.equal(error.code, "invalid_input", name);
        return true;
      },
    );
  }
});

test("exact multiple gap ranges are validated and bounded", () => {
  const accepted = validateExecutionControlRecord({
    ...record(),
    progressHistory: progressHistory({
      items: [
        progressItem({
          operationSequence: 8,
          firstOperationSequence: 1,
          coalescedCount: 6,
          gaps: [
            { fromSequence: 2, toSequence: 2 },
            { fromSequence: 5, toSequence: 6 },
          ],
        }),
      ],
      latestRevision: 1,
    }),
  });
  assert.deepEqual(accepted.progressHistory?.items[0]?.gaps, [
    { fromSequence: 2, toSequence: 2 },
    { fromSequence: 5, toSequence: 6 },
  ]);

  const cases: Array<[string, unknown]> = [
    [
      "gaps not an array",
      progressHistory({ items: [progressItem({ gaps: "bad" })] }),
    ],
    [
      "too many gaps",
      progressHistory({
        items: [
          progressItem({
            gaps: [
              { fromSequence: 1, toSequence: 1 },
              { fromSequence: 3, toSequence: 3 },
              { fromSequence: 5, toSequence: 5 },
              { fromSequence: 7, toSequence: 7 },
              { fromSequence: 9, toSequence: 9 },
            ],
          }),
        ],
      }),
    ],
    [
      "overlapping gaps",
      progressHistory({
        items: [
          progressItem({
            gaps: [
              { fromSequence: 2, toSequence: 4 },
              { fromSequence: 4, toSequence: 5 },
            ],
          }),
        ],
      }),
    ],
    [
      "gap reaches the record sequence",
      progressHistory({
        items: [progressItem({ gaps: [{ fromSequence: 1, toSequence: 1 }] })],
      }),
    ],
    [
      "first sequence inside a gap",
      progressHistory({
        items: [
          progressItem({
            operationSequence: 8,
            firstOperationSequence: 3,
            coalescedCount: 2,
            gaps: [{ fromSequence: 2, toSequence: 4 }],
          }),
        ],
      }),
    ],
    [
      "legacy and new gaps together",
      progressHistory({
        items: [
          progressItem({
            gap: { fromSequence: 1, toSequence: 1 },
            gaps: [{ fromSequence: 2, toSequence: 2 }],
          }),
        ],
      }),
    ],
    [
      "truncated marker without gaps",
      progressHistory({
        items: [progressItem({ gapSummaryTruncated: true })],
      }),
    ],
    [
      "truncated marker not boolean",
      progressHistory({
        items: [
          progressItem({
            gaps: [{ fromSequence: 1, toSequence: 1 }],
            gapSummaryTruncated: "yes",
          }),
        ],
      }),
    ],
  ];
  for (const [name, progress] of cases) {
    assert.throws(
      () => validateExecutionControlRecord({ ...record(), progressHistory: progress }),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError, name);
        assert.equal(error.code, "invalid_input", name);
        return true;
      },
    );
  }
});

test("operation watermarks are optional and validated", () => {
  const watermarks = [
    {
      operationId: "op_1",
      latestSequence: 2,
      latestEventId: "exec_1:progress:op_1:2",
      latestOccurredAt: 1_200,
    },
    {
      operationId: "op_2",
      latestSequence: 5,
      latestEventId: "exec_1:progress:op_2:5",
      latestOccurredAt: 1_500,
    },
  ];
  const accepted = validateExecutionControlRecord({
    ...record(),
    progressHistory: progressHistory({
      operationWatermarks: watermarks,
      watermarkState: "complete",
    }),
  });
  assert.deepEqual(accepted.progressHistory?.operationWatermarks, watermarks);
  assert.equal(accepted.progressHistory?.watermarkState, "complete");

  const cases: Array<[string, unknown]> = [
    [
      "watermarks not an array",
      progressHistory({ operationWatermarks: "bad" }),
    ],
    [
      "too many watermarks",
      progressHistory({
        operationWatermarks: Array.from(
          { length: EXECUTION_LIMITS.maxProgressWatermarks + 1 },
          (_, index) => ({
            operationId: `op_${index}`,
            latestSequence: 1,
            latestEventId: `e${index}`,
            latestOccurredAt: 1_000,
          }),
        ),
      }),
    ],
    [
      "duplicate watermark operation",
      progressHistory({
        operationWatermarks: [watermarks[0], watermarks[0]],
      }),
    ],
    [
      "zero latest sequence",
      progressHistory({
        operationWatermarks: [{ ...watermarks[0], latestSequence: 0 }],
      }),
    ],
    [
      "empty latest event id",
      progressHistory({
        operationWatermarks: [{ ...watermarks[0], latestEventId: "" }],
      }),
    ],
    [
      "negative latest occurredAt",
      progressHistory({
        operationWatermarks: [{ ...watermarks[0], latestOccurredAt: -1 }],
      }),
    ],
    [
      "invalid watermark state",
      progressHistory({
        operationWatermarks: watermarks,
        watermarkState: "partial",
      }),
    ],
    [
      "watermark state without watermarks",
      progressHistory({ watermarkState: "legacy" }),
    ],
    [
      "watermarks without a state",
      progressHistory({ operationWatermarks: [watermarks[0]] }),
    ],
    [
      "watermark trails a retained item",
      progressHistory({
        items: [progressItem({ operationSequence: 5 })],
        operationWatermarks: [
          {
            operationId: "op_1",
            latestSequence: 3,
            latestEventId: "e3",
            latestOccurredAt: 1_000,
          },
        ],
      }),
    ],
  ];
  for (const [name, progress] of cases) {
    assert.throws(
      () => validateExecutionControlRecord({ ...record(), progressHistory: progress }),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError, name);
        assert.equal(error.code, "invalid_input", name);
        return true;
      },
    );
  }
});

test("adapter replay results are validated at the P6 boundary", () => {
  const validPage = {
    kind: "page",
    page: {
      operationId: "op_1",
      environmentRevision: "env-1",
      latestSequence: 2,
      firstRetainedSequence: 1,
      events: [
        {
          operationId: "op_1",
          sequence: 1,
          eventId: "op_1:1",
          occurredAt: 1_000,
          environmentRevision: "env-1",
          stage: "stage-1",
          fraction: 0.5,
          summary: "step 1",
        },
      ],
      retentionGap: false,
      hasMore: false,
      nextCursor: null,
    },
  };
  const accepted = validateExecutionProgressReplay(validPage, "op_1");
  assert.equal(accepted.kind, "page");
  assert.deepEqual(
    accepted.kind === "page" ? accepted.page.events[0] : null,
    validPage.page.events[0],
  );

  const invalid: Array<[string, unknown]> = [
    ["not an object", null],
    ["unknown kind", { kind: "other" }],
    [
      "foreign non-page operation",
      { kind: "unsupported", operationId: "op_2", reason: "no" },
    ],
    [
      "foreign page operation",
      {
        kind: "page",
        page: { ...validPage.page, operationId: "op_2" },
      },
    ],
    [
      "empty environment",
      {
        kind: "page",
        page: { ...validPage.page, environmentRevision: "" },
      },
    ],
    [
      "first retained beyond latest",
      {
        kind: "page",
        page: {
          ...validPage.page,
          latestSequence: 1,
          firstRetainedSequence: 2,
        },
      },
    ],
    [
      "non-boolean flags",
      {
        kind: "page",
        page: { ...validPage.page, retentionGap: "yes" },
      },
    ],
    [
      "hasMore without a cursor",
      {
        kind: "page",
        page: { ...validPage.page, hasMore: true },
      },
    ],
    [
      "too many events",
      {
        kind: "page",
        page: {
          ...validPage.page,
          latestSequence: EXECUTION_LIMITS.maxProgressReplayPageSize,
          events: Array.from(
            { length: EXECUTION_LIMITS.maxProgressReplayPageSize + 1 },
            (_, index) => ({
              ...validPage.page.events[0],
              sequence: index + 1,
              eventId: `op_1:${index + 1}`,
            }),
          ),
        },
      },
    ],
    [
      "foreign event operation",
      {
        kind: "page",
        page: {
          ...validPage.page,
          events: [{ ...validPage.page.events[0], operationId: "op_2" }],
        },
      },
    ],
    [
      "event environment differs from page",
      {
        kind: "page",
        page: {
          ...validPage.page,
          events: [{ ...validPage.page.events[0], environmentRevision: "env-2" }],
        },
      },
    ],
    [
      "descending events",
      {
        kind: "page",
        page: {
          ...validPage.page,
          latestSequence: 2,
          events: [
            { ...validPage.page.events[0], sequence: 2, eventId: "op_1:2" },
            { ...validPage.page.events[0], sequence: 1, eventId: "op_1:1" },
          ],
        },
      },
    ],
    [
      "event beyond latest",
      {
        kind: "page",
        page: {
          ...validPage.page,
          latestSequence: 1,
          events: [{ ...validPage.page.events[0], sequence: 2 }],
        },
      },
    ],
    [
      "invalid fraction",
      {
        kind: "page",
        page: {
          ...validPage.page,
          events: [{ ...validPage.page.events[0], fraction: 1.5 }],
        },
      },
    ],
  ];
  for (const [name, value] of invalid) {
    expectInvalid(() => validateExecutionProgressReplay(value, "op_1"));
  }
});

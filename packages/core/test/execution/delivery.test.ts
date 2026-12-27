import assert from "node:assert/strict";
import test from "node:test";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import {
  createExecutionNoticeBridge,
  settleClosingWakeups,
} from "@ludensagent/core/execution/notice-bridge.ts";
import {
  createExecutionReceiptBarrier,
  type ReceiptInspection,
} from "@ludensagent/core/execution/receipt-barrier.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type {
  ExecutionControlRecord,
  ExecutionNotice,
  NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";
import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import { EventError } from "@ludensagent/core/events/errors.ts";
import type {
  EventDecision,
  EventProcessResult,
  MindEvent,
  PublishResult,
  WakeupResult,
} from "@ludensagent/core/events/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";

const origin = {
  sessionId: "ses_1",
  turnId: "turn_1",
  runId: "run_1",
  toolCallId: "call_1",
};

function barrierFor(
  inspection: ReceiptInspection = { state: "pending" }
) {
  return {
    async inspect() {
      return inspection;
    },
  };
}

function notice(overrides: Partial<ExecutionNotice> = {}): ExecutionNotice {
  return {
    id: "execnotice_1",
    executionId: "exec_1",
    origin,
    revision: 2,
    type: "completed",
    occurredAt: 2_000,
    summary: "finished",
    resultRefs: [],
    ...overrides,
  };
}

function delivery(
  overrides: Partial<NoticeDeliveryRecord> = {}
): NoticeDeliveryRecord {
  return {
    notice: notice(),
    stage: "pending_observation",
    attempts: 0,
    ...overrides,
  };
}

function record(
  entry: NoticeDeliveryRecord = delivery()
): ExecutionControlRecord {
  return {
    executionId: "exec_1",
    origin,
    binding: { portId: "port", scopeId: "scope" },
    capability: "test__long",
    idempotencyKey: "key_1",
    requestFingerprint: "fingerprint_1",
    resourceKeys: [],
    version: 1,
    phase: "accepted",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "known",
    lastKnown: {
      executionId: "exec_1",
      status: "completed",
      revision: 2,
      observedAt: 2_000,
      summary: "finished",
    },
    refSync: "none",
    notifications: [entry],
  };
}

function decision(
  overrides: Partial<EventDecision> = {}
): EventDecision {
  return {
    wakeup: true,
    handling: "fast_wakeup",
    urgency: "normal",
    interruptCurrentRun: false,
    deferred: false,
    eventIds: ["execnotice_1"],
    reason: "execution completed",
    ...overrides,
  };
}

function observation(
  id = "msg_1",
  ref = "execnotice_1"
): MindMessage {
  return {
    id,
    role: "user",
    content: "[Event observation]",
    createdAt: 2_000,
    metadata: {
      sessionId: "ses_1",
      synthetic: true,
      kind: "runtime_notice",
      contextRefs: [ref],
    },
  };
}

function processedEvent(): MindEvent {
  return {
    id: "execnotice_1",
    sessionId: "ses_1",
    source: "execution",
    category: "execution",
    type: "execution_completed",
    urgency: "normal",
    summary: "finished",
    payload: {},
    createdAt: 2_000,
  };
}

interface FakeEvents {
  events: Pick<
    EventManager,
    "publish" | "process" | "evaluate" | "wakeup"
  >;
  counts: {
    publish: number;
    process: number;
    evaluate: number;
    wakeup: number;
  };
  publishedEvents: MindEvent[];
}

function fakeEvents(options: {
  published?: PublishResult | (() => Promise<PublishResult>);
  processed?: EventProcessResult | (() => Promise<EventProcessResult>);
  evaluated?: EventDecision;
  woken?: WakeupResult;
}): FakeEvents {
  const counts = { publish: 0, process: 0, evaluate: 0, wakeup: 0 };
  const publishedEvents: MindEvent[] = [];
  return {
    counts,
    publishedEvents,
    events: {
      async publish(event) {
        counts.publish += 1;
        publishedEvents.push(event);
        if (typeof options.published === "function") {
          return options.published();
        }
        return (
          options.published ?? {
            eventId: "execnotice_1",
            accepted: true,
            duplicate: false,
            queueSize: 1,
          }
        );
      },
      async process() {
        counts.process += 1;
        if (typeof options.processed === "function") {
          return options.processed();
        }
        if (options.processed === undefined) {
          throw new Error("unexpected process call");
        }
        return options.processed;
      },
      async evaluate() {
        counts.evaluate += 1;
        return options.evaluated ?? decision();
      },
      async wakeup() {
        counts.wakeup += 1;
        return (
          options.woken ?? {
            sessionId: "ses_1",
            started: false,
            reason: "busy",
          }
        );
      },
    },
  };
}

async function bridgeHarness(options: {
  entry?: NoticeDeliveryRecord;
  inspection?: ReceiptInspection;
  findObservationMessageIds?: (
    sessionId: string,
    noticeId: string
  ) => Promise<readonly string[]>;
  events?: FakeEvents;
  maxAttempts?: number;
  eventForNotice?: (notice: ExecutionNotice) => MindEvent;
}): Promise<{
  journal: ExecutionJournal;
  sink: ReturnType<typeof createExecutionNoticeBridge>;
  events: FakeEvents;
  load(): Promise<NoticeDeliveryRecord | undefined>;
}> {
  const journal = createInMemoryExecutionJournal();
  const entry = options.entry ?? delivery();
  const reserved = await journal.reserve({
    ...record(entry),
    version: 0,
    phase: "prepared",
    lastKnown: undefined,
    notifications: [],
  });
  assert.equal(reserved.kind, "created");
  const prepared = await journal.get("exec_1");
  assert.notEqual(prepared, null);
  await journal.compareAndSet(
    {
      ...record(entry),
      version: 1,
      updatedAt: 1_001,
    },
    0
  );
  const events =
    options.events ?? fakeEvents({ processed: () => {
      throw new Error("process not configured");
    } });
  let now = 10_000;
  const sink = createExecutionNoticeBridge({
    journal,
    barrier: {
      async inspect() {
        return (
          options.inspection ?? {
            state: "settled",
            receiptMessageId: "msg_tool",
          }
        );
      },
      ...(options.findObservationMessageIds === undefined
        ? {}
        : {
            findObservationMessageIds: options.findObservationMessageIds,
          }),
    },
    events: events.events,
    context: (sessionId) => ({
      sessionId,
      now,
      sessionStatus: "active",
    }),
    clock: () => (now += 1),
    maxAttempts: options.maxAttempts ?? 3,
    backoffMs: 100,
    ...(options.eventForNotice === undefined
      ? {}
      : { eventForNotice: options.eventForNotice }),
  });
  return {
    journal,
    sink,
    events,
    async load() {
      const current = await journal.get("exec_1");
      return current?.notifications.find(
        (item) => item.notice.id === entry.notice.id
      );
    },
  };
}

const settledProcess: EventProcessResult = {
  sessionId: "ses_1",
  events: [processedEvent()],
  decision: decision(),
  observations: [observation(), observation("msg_other", "other_notice")],
  wakeup: {
    sessionId: "ses_1",
    started: true,
    turnId: "turn_2",
    runId: "run_2",
  },
  consumed: true,
  deferred: false,
};

function mappedEvent(overrides: Partial<MindEvent> = {}): MindEvent {
  return {
    id: "execnotice_1",
    sessionId: "ses_1",
    source: "execution",
    category: "execution",
    type: "execution_completed",
    urgency: "normal",
    summary: "finished",
    payload: {},
    createdAt: 2_000,
    ...overrides,
  };
}

test("the bridge holds delivery when event mapping fails or changes identity", async () => {
  const thrown = await bridgeHarness({
    eventForNotice() {
      throw new Error("artifact store unavailable");
    },
  });
  const thrownResult = await thrown.sink.deliver(notice());
  assert.equal(thrownResult.stage, "pending");
  assert.equal(
    thrownResult.stage === "pending" ? thrownResult.retryable : false,
    true
  );
  const thrownEntry = await thrown.load();
  assert.equal(thrownEntry?.stage, "pending_observation");
  assert.equal(thrownEntry?.lastError, "artifact store unavailable");

  const mismatched = await bridgeHarness({
    eventForNotice: () => mappedEvent({ id: "other_notice" }),
  });
  const mismatchedResult = await mismatched.sink.deliver(notice());
  assert.equal(mismatchedResult.stage, "pending");
  assert.equal(
    mismatchedResult.stage === "pending"
      ? mismatchedResult.retryable
      : true,
    false
  );
  const mismatchedEntry = await mismatched.load();
  assert.equal(mismatchedEntry?.stage, "pending_observation");
  assert.equal(
    mismatchedEntry?.lastError,
    "eventForNotice must preserve the notice id and session"
  );

  const moved = await bridgeHarness({
    eventForNotice: () => mappedEvent({ sessionId: "ses_other" }),
  });
  const movedResult = await moved.sink.deliver(notice());
  assert.equal(movedResult.stage, "pending");
  assert.equal(
    (await moved.load())?.lastError,
    "eventForNotice must preserve the notice id and session"
  );

  const retry = await bridgeHarness({
    entry: delivery({
      stage: "pending_wakeup",
      attempts: 1,
      observationMessageIds: [],
    }),
    eventForNotice() {
      throw new Error("artifact store unavailable during wakeup");
    },
  });
  const retryResult = await retry.sink.deliver(notice());
  assert.equal(retryResult.stage, "observed");
  assert.equal(
    retryResult.stage === "observed" ? retryResult.wakeup.state : "",
    "pending"
  );
  const retryEntry = await retry.load();
  assert.equal(retryEntry?.stage, "pending_wakeup");
  assert.equal(retryEntry?.lastError, "artifact store unavailable during wakeup");
});

test("the bridge waits for the receipt barrier", async () => {
  const pending = await bridgeHarness({
    inspection: { state: "pending" },
  });
  const pendingResult = await pending.sink.deliver(notice());
  assert.equal(pendingResult.stage, "pending");
  assert.equal(
    pendingResult.stage === "pending" ? pendingResult.retryable : false,
    true
  );
  const pendingEntry = await pending.load();
  assert.equal(pendingEntry?.stage, "pending_observation");
  assert.equal(pendingEntry?.attempts, 1);
  assert.equal(pendingEntry?.lastError, "the original tool batch is not fully paired");
  assert.equal(pendingEntry?.nextAttemptAt, 10_101);

  const missing = await bridgeHarness({
    inspection: { state: "missing", reason: "no assistant message" },
  });
  const missingResult = await missing.sink.deliver(notice());
  assert.equal(missingResult.stage, "pending");
  assert.equal(
    missingResult.stage === "pending" ? missingResult.retryable : true,
    false
  );
});

test("the bridge observes once and records the started run", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({ processed: settledProcess }),
  });

  const result = await harness.sink.deliver(notice());
  assert.deepEqual(result, {
    stage: "observed",
    observationMessageIds: ["msg_1"],
    wakeup: {
      state: "started",
      turnId: "turn_2",
      runId: "run_2",
    },
  });
  const entry = await harness.load();
  assert.equal(entry?.stage, "settled");
  assert.deepEqual(entry?.observationMessageIds, ["msg_1"]);
  assert.equal(entry?.turnId, "turn_2");
  assert.equal(entry?.runId, "run_2");
  assert.equal(entry?.attempts, 1);

  const replay = await harness.sink.deliver(notice());
  assert.deepEqual(replay, result);
  assert.deepEqual(harness.events.counts, {
    publish: 1,
    process: 1,
    evaluate: 0,
    wakeup: 0,
  });
});

test("the bridge keeps a queued notice pending until P5 accepts it", async () => {
  const full = await bridgeHarness({
    events: fakeEvents({
      published: {
        eventId: "execnotice_1",
        accepted: false,
        duplicate: false,
        queueSize: 32,
        dropped: [],
      },
    }),
  });
  const fullResult = await full.sink.deliver(notice());
  assert.equal(fullResult.stage, "pending");
  assert.equal(
    fullResult.stage === "pending" ? fullResult.retryable : false,
    true
  );
  assert.equal((await full.load())?.stage, "pending_observation");

  const deferred = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        observations: [],
        wakeup: undefined,
        consumed: false,
        deferred: true,
      },
    }),
  });
  const deferredResult = await deferred.sink.deliver(notice());
  assert.equal(deferredResult.stage, "pending");
  assert.equal((await deferred.load())?.stage, "pending_observation");
});

test("the bridge retries only the wakeup after an observation", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: {
          sessionId: "ses_1",
          started: false,
          reason: "wakeup budget exhausted",
        },
      },
      woken: {
        sessionId: "ses_1",
        started: true,
        turnId: "turn_2",
        runId: "run_2",
      },
    }),
  });

  const first = await harness.sink.deliver(notice());
  assert.equal(first.stage, "observed");
  assert.equal(
    first.stage === "observed" ? first.wakeup.state : "wrong",
    "pending"
  );
  const pendingWakeup = await harness.load();
  assert.equal(pendingWakeup?.stage, "pending_wakeup");
  assert.deepEqual(pendingWakeup?.observationMessageIds, ["msg_1"]);

  const second = await harness.sink.deliver(notice());
  assert.deepEqual(second, {
    stage: "observed",
    observationMessageIds: ["msg_1"],
    wakeup: {
      state: "started",
      turnId: "turn_2",
      runId: "run_2",
    },
  });
  assert.deepEqual(harness.events.counts, {
    publish: 1,
    process: 1,
    evaluate: 1,
    wakeup: 1,
  });
  assert.equal((await harness.load())?.stage, "settled");
});

test("a passive decision settles without requiring a wakeup", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: undefined,
        decision: decision({
          wakeup: false,
          handling: "passive",
          reason: "below the wake threshold",
        }),
      },
    }),
  });

  const result = await harness.sink.deliver(notice());
  assert.deepEqual(result, {
    stage: "observed",
    observationMessageIds: ["msg_1"],
    wakeup: {
      state: "not_required",
      reason: "below the wake threshold",
    },
  });
  assert.equal((await harness.load())?.stage, "settled");
});

test("the bridge bounds attempts and never hides a failed delivery", async () => {
  const exhausted = await bridgeHarness({
    entry: delivery({
      attempts: 3,
      lastError: "queue is full",
    }),
    maxAttempts: 3,
  });
  const exhaustedResult = await exhausted.sink.deliver(notice());
  assert.equal(exhaustedResult.stage, "pending");
  assert.equal(
    exhaustedResult.stage === "pending"
      ? exhaustedResult.retryable
      : true,
    false
  );
  assert.deepEqual(exhausted.events.counts, {
    publish: 0,
    process: 0,
    evaluate: 0,
    wakeup: 0,
  });

  const failing = await bridgeHarness({
    events: fakeEvents({
      processed: () =>
        Promise.reject(
          new EventError("observation_failed", "append failed")
        ),
    }),
  });
  const failingResult = await failing.sink.deliver(notice());
  assert.equal(failingResult.stage, "pending");
  assert.equal(
    failingResult.stage === "pending" ? failingResult.retryable : false,
    true
  );
  assert.equal((await failing.load())?.lastError, "append failed");
});

test("a cancelled delivery request is not treated as a delivery attempt", async () => {
  const harness = await bridgeHarness({});
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    harness.sink.deliver(notice(), controller.signal),
    (error: unknown) =>
      error instanceof ExecutionError && error.code === "cancelled"
  );
  assert.equal((await harness.load())?.attempts, 0);
});
function invalidOptions(): Array<{ name: string; options: unknown }> {
  const valid = {
    journal: createInMemoryExecutionJournal(),
    barrier: barrierFor(),
    events: fakeEvents({ processed: settledProcess }).events,
    context: () => ({
      sessionId: "ses_1",
      now: 1_000,
      sessionStatus: "active" as const,
    }),
  };
  return [
    { name: "null options", options: null },
    { name: "invalid journal", options: { ...valid, journal: {} } },
    { name: "invalid barrier", options: { ...valid, barrier: {} } },
    {
      name: "invalid barrier.findObservationMessageIds",
      options: {
        ...valid,
        barrier: { inspect() {}, findObservationMessageIds: "no" },
      },
    },
    {
      name: "invalid events",
      options: { ...valid, events: { publish() {} } },
    },
    { name: "invalid context", options: { ...valid, context: "no" } },
    {
      name: "invalid eventForNotice",
      options: { ...valid, eventForNotice: "no" },
    },
  ];
}

test("the bridge rejects invalid dependencies", () => {
  for (const testCase of invalidOptions()) {
    assert.throws(
      () => createExecutionNoticeBridge(testCase.options as never),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "invalid_input",
      testCase.name
    );
  }
});

function nullAfterFirstRead(journal: ExecutionJournal): ExecutionJournal {
  let reads = 0;
  return {
    ...journal,
    async get(executionId) {
      reads += 1;
      return reads === 1 ? journal.get(executionId) : null;
    },
  };
}

test("missing delivery records are reported without creating one", async () => {
  const harness = await bridgeHarness({});
  const absentRecord = await harness.sink.deliver(
    notice({ executionId: "exec_absent" })
  );
  assert.deepEqual(absentRecord, {
    stage: "pending",
    reason: "execution record is missing",
    retryable: false,
  });
  const absentNotice = await harness.sink.deliver(
    notice({ id: "execnotice_absent" })
  );
  assert.deepEqual(absentNotice, {
    stage: "pending",
    reason: "notice delivery record is unavailable",
    retryable: false,
  });
});

function bridgeWith(
  journal: ExecutionJournal,
  events: Pick<
    EventManager,
    "publish" | "process" | "evaluate" | "wakeup"
  >,
  inspection: ReceiptInspection = { state: "pending" }
): ReturnType<typeof createExecutionNoticeBridge> {
  return createExecutionNoticeBridge({
    journal,
    barrier: barrierFor(inspection),
    events,
    context: (sessionId) => ({
      sessionId,
      now: 1_000,
      sessionStatus: "active",
    }),
    clock: () => 20_000,
    backoffMs: 100,
  });
}

test("a disappearing delivery record is reported as pending", async () => {
  const seed = await bridgeHarness({ inspection: { state: "pending" } });
  const sink = bridgeWith(
    nullAfterFirstRead(seed.journal),
    fakeEvents({}).events
  );
  assert.deepEqual(await sink.deliver(notice()), {
    stage: "pending",
    reason: "notice delivery record is unavailable",
    retryable: false,
  });

  const wakeupSeed = await bridgeHarness({
    entry: delivery({
      stage: "pending_wakeup",
      observationMessageIds: ["msg_1"],
    }),
  });
  const wakeupSink = bridgeWith(
    nullAfterFirstRead(wakeupSeed.journal),
    fakeEvents({}).events
  );
  assert.deepEqual(await wakeupSink.deliver(notice()), {
    stage: "pending",
    reason: "notice delivery record is unavailable",
    retryable: false,
  });
});

test("the bridge classifies delivery and retry failures", async () => {
  const closed = await bridgeHarness({
    events: fakeEvents({
      processed: () =>
        Promise.reject(new SessionError("session_closed", "closed")),
    }),
  });
  const closedResult = await closed.sink.deliver(notice());
  assert.equal(closedResult.stage, "pending");
  assert.equal(
    closedResult.stage === "pending" ? closedResult.retryable : true,
    false
  );

  const inactive = await bridgeHarness({
    events: fakeEvents({
      processed: () =>
        Promise.reject(new EventError("session_not_active", "paused")),
    }),
  });
  const inactiveResult = await inactive.sink.deliver(notice());
  assert.equal(
    inactiveResult.stage === "pending"
      ? inactiveResult.retryable
      : true,
    false
  );

  const publishFailure = await bridgeHarness({
    events: fakeEvents({
      published: () => Promise.reject(new Error("queue unavailable")),
    }),
  });
  const publishResult = await publishFailure.sink.deliver(notice());
  assert.equal(
    publishResult.stage === "pending" ? publishResult.retryable : false,
    true
  );
  assert.equal(
    (await publishFailure.load())?.lastError,
    "queue unavailable"
  );

  const missingSession = await bridgeHarness({
    events: fakeEvents({
      published: () =>
        Promise.reject(new EventError("session_not_found", "gone")),
    }),
  });
  const missingResult = await missingSession.sink.deliver(notice());
  assert.equal(
    missingResult.stage === "pending" ? missingResult.retryable : true,
    false
  );
});

test("a consumed notice settles without a second observation", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      published: {
        eventId: "execnotice_1",
        accepted: false,
        duplicate: true,
        queueSize: 0,
      },
      processed: {
        ...settledProcess,
        decision: null,
        observations: [],
        events: [],
        consumed: false,
        deferred: false,
        wakeup: undefined,
      },
    }),
  });
  const result = await harness.sink.deliver(notice());
  assert.equal(result.stage, "pending");
  assert.equal(
    result.stage === "pending" ? result.reason : "",
    "the notice event was already consumed but its observation is unconfirmed"
  );

  const known = await bridgeHarness({
    entry: delivery({
      observationMessageIds: ["msg_1"],
    }),
    events: fakeEvents({
      published: {
        eventId: "execnotice_1",
        accepted: false,
        duplicate: true,
        queueSize: 0,
      },
      processed: {
        ...settledProcess,
        decision: null,
        observations: [],
        events: [],
        consumed: false,
        deferred: false,
        wakeup: undefined,
      },
    }),
  });
  assert.deepEqual(await known.sink.deliver(notice()), {
    stage: "observed",
    observationMessageIds: ["msg_1"],
    wakeup: {
      state: "not_required",
      reason: "the queued notice was already consumed",
    },
  });
  assert.equal((await known.load())?.stage, "settled");
});

test("a concurrently consumed notice settles once its persisted observation is confirmed", async () => {
  const otherEvent: MindEvent = {
    id: "evt_other",
    sessionId: "ses_1",
    source: "game",
    category: "operation",
    type: "operation.observed",
    urgency: "low",
    summary: "other event",
    payload: {},
    createdAt: 10_000,
    evidence: { source: "game_event" },
  };
  const emptyProcess: EventProcessResult = {
    ...settledProcess,
    decision: null,
    observations: [],
    events: [],
    consumed: false,
    deferred: false,
    wakeup: undefined,
  };
  const unrelatedProcess: EventProcessResult = {
    ...settledProcess,
    events: [otherEvent],
    decision: {
      handling: "fast_wakeup",
      urgency: "low",
      wakeup: true,
      interruptCurrentRun: false,
      deferred: false,
      eventIds: [otherEvent.id],
      reason: "unrelated event processed",
    },
    observations: [
      {
        id: "msg_other",
        role: "user",
        content: "other",
        createdAt: 10_000,
        metadata: { contextRefs: [otherEvent.id] },
      },
    ],
    consumed: true,
    deferred: false,
  };

  const cases = [
    {
      name: "first attempt publish raced with concurrent consumer",
      published: {
        eventId: "execnotice_1",
        accepted: true,
        duplicate: false,
        queueSize: 1,
      },
      processed: emptyProcess,
      lookup: async () => ["msg_obs_1"],
      expectedStage: "observed" as const,
      expectedJournalStage: "settled" as const,
      expectedIds: ["msg_obs_1"],
    },
    {
      name: "duplicate publish retry confirms persisted observation from transcript",
      published: {
        eventId: "execnotice_1",
        accepted: false,
        duplicate: true,
        queueSize: 0,
      },
      processed: emptyProcess,
      lookup: async () => ["msg_obs_1"],
      expectedStage: "observed" as const,
      expectedJournalStage: "settled" as const,
      expectedIds: ["msg_obs_1"],
    },
    {
      name: "concurrent consume before unrelated event processed",
      published: {
        eventId: "execnotice_1",
        accepted: true,
        duplicate: false,
        queueSize: 1,
      },
      processed: unrelatedProcess,
      lookup: async () => ["msg_obs_1"],
      expectedStage: "observed" as const,
      expectedJournalStage: "settled" as const,
      expectedIds: ["msg_obs_1"],
    },
    {
      name: "notice genuinely queued behind unrelated event stays pending",
      published: {
        eventId: "execnotice_1",
        accepted: true,
        duplicate: false,
        queueSize: 2,
      },
      processed: unrelatedProcess,
      lookup: async () => [],
      expectedStage: "pending" as const,
      expectedJournalStage: "pending_observation" as const,
      expectedReason: "the notice is still queued behind other events",
    },
    {
      name: "duplicate publish with no persisted observation stays unconfirmed",
      published: {
        eventId: "execnotice_1",
        accepted: false,
        duplicate: true,
        queueSize: 0,
      },
      processed: emptyProcess,
      lookup: async () => [],
      expectedStage: "pending" as const,
      expectedJournalStage: "pending_observation" as const,
      expectedReason:
        "the notice event was already consumed but its observation is unconfirmed",
    },
    {
      name: "transcript lookup error falls back to retryable pending",
      published: {
        eventId: "execnotice_1",
        accepted: false,
        duplicate: true,
        queueSize: 0,
      },
      processed: emptyProcess,
      lookup: async () => {
        throw new Error("transcript read failed");
      },
      expectedStage: "pending" as const,
      expectedJournalStage: "pending_observation" as const,
      expectedReason:
        "the notice event was already consumed but its observation is unconfirmed",
    },
  ];

  for (const testCase of cases) {
    const harness = await bridgeHarness({
      findObservationMessageIds: testCase.lookup,
      events: fakeEvents({
        published: testCase.published,
        processed: testCase.processed,
      }),
    });
    const result = await harness.sink.deliver(notice());
    assert.equal(result.stage, testCase.expectedStage, testCase.name);
    if (testCase.expectedStage === "observed" && result.stage === "observed") {
      assert.deepEqual(
        result.observationMessageIds,
        testCase.expectedIds,
        testCase.name
      );
      assert.deepEqual(
        result.wakeup,
        {
          state: "not_required",
          reason: "the queued notice was already consumed",
        },
        testCase.name
      );
    } else if (
      testCase.expectedStage === "pending" &&
      result.stage === "pending"
    ) {
      assert.equal(result.reason, testCase.expectedReason, testCase.name);
      assert.equal(result.retryable, true, testCase.name);
    }
    assert.equal(
      (await harness.load())?.stage,
      testCase.expectedJournalStage,
      testCase.name
    );
  }
});

test("receipt barrier findObservationMessageIds matches only event runtime notices", async () => {
  const transcript: MindMessage[] = [
    {
      id: "msg_user_plain",
      role: "user",
      content: "hello",
      createdAt: 1,
      metadata: { source: "user", contextRefs: ["execnotice_1"] },
    },
    {
      id: "msg_compaction",
      role: "user",
      content: "summary",
      createdAt: 2,
      metadata: {
        source: "event",
        kind: "summary",
        contextRefs: ["execnotice_1"],
      },
    },
    {
      id: "msg_assistant_ref",
      role: "assistant",
      content: "ack",
      createdAt: 3,
      metadata: {
        source: "event",
        kind: "runtime_notice",
        contextRefs: ["execnotice_1"],
      },
    },
    {
      id: "msg_other_notice",
      role: "user",
      content: "other notice",
      createdAt: 4,
      metadata: {
        source: "event",
        synthetic: true,
        kind: "runtime_notice",
        contextRefs: ["execnotice_other"],
      },
    },
    {
      id: "msg_obs_direct",
      role: "user",
      content: "direct notice",
      createdAt: 5,
      metadata: {
        source: "event",
        synthetic: true,
        kind: "runtime_notice",
        contextRefs: ["execnotice_1"],
      },
    },
    {
      id: "msg_obs_coalesced",
      role: "user",
      content: "coalesced notice",
      createdAt: 6,
      metadata: {
        source: "event",
        synthetic: true,
        kind: "runtime_notice",
        contextRefs: ["execnotice_0", "execnotice_1"],
      },
    },
  ];
  const barrier = createExecutionReceiptBarrier({
    sessions: {
      async getTranscript(sessionId) {
        assert.equal(sessionId, "ses_1");
        return transcript;
      },
    },
  });
  assert.deepEqual(
    await barrier.findObservationMessageIds?.("ses_1", "execnotice_1"),
    ["msg_obs_direct", "msg_obs_coalesced"]
  );
  assert.deepEqual(
    await barrier.findObservationMessageIds?.("ses_1", "execnotice_missing"),
    []
  );
});

test("retry failures keep the observation and wakeup intent", async () => {
  const evaluateFailure = await bridgeHarness({
    entry: delivery({
      stage: "pending_wakeup",
      observationMessageIds: ["msg_1"],
      attempts: 1,
    }),
  });
  const evaluateResult = await bridgeWith(
    evaluateFailure.journal,
    {
      async publish() {
        throw new Error("publish retried");
      },
      async process() {
        throw new Error("process retried");
      },
      async evaluate() {
        throw new Error("policy unavailable");
      },
      async wakeup() {
        throw new Error("wakeup retried");
      },
    }
  ).deliver(notice());
  assert.equal(evaluateResult.stage, "observed");
  assert.deepEqual(
    evaluateResult.stage === "observed"
      ? evaluateResult.observationMessageIds
      : [],
    ["msg_1"]
  );
  assert.equal(
    evaluateResult.stage === "observed"
      ? evaluateResult.wakeup.state
      : "wrong",
    "pending"
  );
  const evaluateEntry = await evaluateFailure.load();
  assert.equal(evaluateEntry?.stage, "pending_wakeup");
  assert.equal(evaluateEntry?.lastError, "policy unavailable");

  const wakeupFailure = await bridgeHarness({
    entry: delivery({
      stage: "pending_wakeup",
      observationMessageIds: ["msg_1"],
    }),
  });
  const wakeupResult = await bridgeWith(wakeupFailure.journal, {
    async publish() {
      throw new Error("publish retried");
    },
    async process() {
      throw new Error("process retried");
    },
    async evaluate() {
      return decision();
    },
    async wakeup() {
      throw new Error("wakeup failed");
    },
  }).deliver(notice());
  assert.equal(wakeupResult.stage, "observed");
  assert.equal(
    wakeupResult.stage === "observed" ? wakeupResult.wakeup.state : "wrong",
    "pending"
  );
  assert.equal((await wakeupFailure.load())?.lastError, "wakeup failed");
});

test("a wakeup retry without a wake decision settles", async () => {
  const harness = await bridgeHarness({
    entry: delivery({
      stage: "pending_wakeup",
      observationMessageIds: ["msg_1"],
    }),
    events: fakeEvents({
      evaluated: decision({ wakeup: false, reason: "no longer needed" }),
    }),
  });
  assert.deepEqual(await harness.sink.deliver(notice()), {
    stage: "observed",
    observationMessageIds: ["msg_1"],
    wakeup: { state: "not_required", reason: "no longer needed" },
  });
  assert.equal((await harness.load())?.stage, "settled");
});

test("a wakeup without traceable ids stays pending", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: { sessionId: "ses_1", started: true },
      },
    }),
  });
  const result = await harness.sink.deliver(notice());
  assert.deepEqual(result.stage === "observed" ? result.wakeup : null, {
    state: "pending",
    reason: "wakeup started without a traceable turn and run",
  });
});

test("a settled delivery without a started run reports not_required", async () => {
  const harness = await bridgeHarness({
    entry: delivery({
      stage: "settled",
      observationMessageIds: ["msg_1"],
    }),
  });
  assert.deepEqual(await harness.sink.deliver(notice()), {
    stage: "observed",
    observationMessageIds: ["msg_1"],
    wakeup: {
      state: "not_required",
      reason: "delivery is already settled",
    },
  });
});

test("pending results expose exhausted attempts and capped backoff", async () => {
  const almost = await bridgeHarness({
    entry: delivery({ attempts: 2 }),
    inspection: { state: "pending" },
    maxAttempts: 3,
  });
  const result = await almost.sink.deliver(notice());
  assert.equal(result.stage, "pending");
  assert.match(
    result.stage === "pending" ? result.reason : "",
    /attempts exhausted/
  );
  assert.equal(result.stage === "pending" ? result.retryable : true, false);

  const capped = await bridgeHarness({
    entry: delivery({ attempts: 20 }),
    inspection: { state: "pending" },
    maxAttempts: 25,
  });
  const cappedResult = await capped.sink.deliver(notice());
  assert.equal(cappedResult.stage, "pending");
  assert.equal((await capped.load())?.nextAttemptAt, 70_001);
});

test("a stale CAS is retried and other journal failures surface", async () => {
  const seed = await bridgeHarness({ inspection: { state: "pending" } });
  let cas = 0;
  const retrying: ExecutionJournal = {
    ...seed.journal,
    async compareAndSet(record, expected) {
      cas += 1;
      if (cas === 1) {
        throw new ExecutionError("stale_snapshot", "raced");
      }
      return seed.journal.compareAndSet(record, expected);
    },
  };
  const result = await bridgeWith(
    retrying,
    fakeEvents({}).events
  ).deliver(notice());
  assert.equal(result.stage, "pending");
  assert.equal(cas, 2);
  assert.equal((await seed.load())?.attempts, 1);

  const failing: ExecutionJournal = {
    ...seed.journal,
    async compareAndSet() {
      throw new Error("disk full");
    },
  };
  await assert.rejects(
    bridgeWith(failing, fakeEvents({}).events).deliver(notice()),
    /disk full/
  );
});
test("session failures during delivery are not retried forever", async () => {
  for (const code of ["session_not_found", "invalid_input"] as const) {
    const harness = await bridgeHarness({
      events: fakeEvents({
        processed: () => Promise.reject(new SessionError(code, code)),
      }),
    });
    const result = await harness.sink.deliver(notice());
    assert.equal(result.stage, "pending", code);
    assert.equal(
      result.stage === "pending" ? result.retryable : true,
      false,
      code
    );
  }
});

test("a delivery record that vanishes during a write is reported", async () => {
  const seed = await bridgeHarness({ inspection: { state: "pending" } });
  let reads = 0;
  const vanishing: ExecutionJournal = {
    ...seed.journal,
    async get(executionId) {
      reads += 1;
      const current = await seed.journal.get(executionId);
      if (reads === 1 || current === null) {
        return current;
      }
      return { ...current, notifications: [] };
    },
  };
  const result = await bridgeWith(
    vanishing,
    fakeEvents({}).events
  ).deliver(notice());
  assert.deepEqual(result, {
    stage: "pending",
    reason: "notice delivery record is unavailable",
    retryable: false,
  });

  const settleSeed = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        decision: null,
        observations: [],
        wakeup: undefined,
      },
    }),
  });
  let settleReads = 0;
  const settleVanishing: ExecutionJournal = {
    ...settleSeed.journal,
    async get(executionId) {
      settleReads += 1;
      const current = await settleSeed.journal.get(executionId);
      if (settleReads === 1 || current === null) {
        return current;
      }
      return { ...current, notifications: [] };
    },
  };
  assert.deepEqual(
    await bridgeWith(
      settleVanishing,
      fakeEvents({
        processed: {
          ...settledProcess,
          decision: null,
          observations: [],
          wakeup: undefined,
        },
      }).events,
      { state: "settled", receiptMessageId: "msg_tool" }
    ).deliver(notice()),
    {
      stage: "pending",
      reason: "notice delivery record is unavailable",
      retryable: false,
    }
  );
});

test("an invalid event request is not retried", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: () =>
        Promise.reject(new EventError("invalid_input", "bad input")),
    }),
  });
  const result = await harness.sink.deliver(notice());
  assert.equal(result.stage, "pending");
  assert.equal(
    result.stage === "pending" ? result.retryable : true,
    false
  );
});

test("a stopped wakeup without a reason still reports pending", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: { sessionId: "ses_1", started: false },
      },
    }),
  });
  const result = await harness.sink.deliver(notice());
  assert.deepEqual(result.stage === "observed" ? result.wakeup : null, {
    state: "pending",
    reason: "wakeup did not start a run",
  });
});

test("a duplicate publish continues to observation", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      published: {
        eventId: "execnotice_1",
        accepted: false,
        duplicate: true,
        queueSize: 0,
      },
      processed: settledProcess,
    }),
  });
  assert.deepEqual(await harness.sink.deliver(notice()), {
    stage: "observed",
    observationMessageIds: ["msg_1"],
    wakeup: {
      state: "started",
      turnId: "turn_2",
      runId: "run_2",
    },
  });
});

test("a permanently contended journal reports a pending delivery", async () => {
  const seed = await bridgeHarness({ inspection: { state: "pending" } });
  const contended: ExecutionJournal = {
    ...seed.journal,
    async compareAndSet() {
      throw new ExecutionError("stale_snapshot", "raced");
    },
  };
  assert.deepEqual(
    await bridgeWith(contended, fakeEvents({}).events).deliver(notice()),
    {
      stage: "pending",
      reason: "notice delivery record update was contended",
      retryable: true,
    }
  );
});

test("the bridge defaults its clock when none is supplied", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({ processed: settledProcess }),
  });
  const sink = createExecutionNoticeBridge({
    journal: harness.journal,
    barrier: barrierFor({ state: "settled", receiptMessageId: "msg_tool" }),
    events: harness.events.events,
    context: (sessionId) => ({
      sessionId,
      now: 1_000,
      sessionStatus: "active",
    }),
  });
  assert.equal((await sink.deliver(notice())).stage, "observed");
});

test("a notice outside the processed batch is not settled", async () => {
  const behind = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        events: [{ ...processedEvent(), id: "other_event" }],
        observations: [observation("msg_other", "other_event")],
        decision: decision({ eventIds: ["other_event"] }),
      },
    }),
  });
  const result = await behind.sink.deliver(notice());
  assert.equal(result.stage, "pending");
  assert.equal(
    result.stage === "pending" ? result.reason : "",
    "the notice is still queued behind other events"
  );
  assert.equal((await behind.load())?.stage, "pending_observation");
});

test("an unconsumed decision stays pending", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        observations: [],
        wakeup: undefined,
        consumed: false,
        deferred: false,
      },
    }),
  });
  const result = await harness.sink.deliver(notice());
  assert.equal(result.stage, "pending");
  assert.equal(
    result.stage === "pending" ? result.reason : "",
    "P5 did not consume the notice"
  );
});

test("a missing decision without a duplicate publish stays pending", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        decision: null,
        observations: [],
        events: [],
        consumed: false,
        deferred: false,
        wakeup: undefined,
      },
    }),
  });
  const result = await harness.sink.deliver(notice());
  assert.equal(result.stage, "pending");
  assert.equal(
    result.stage === "pending" ? result.reason : "",
    "P5 returned no decision for the queued notice"
  );
});

test("a passive settled reason survives a replay", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: undefined,
        decision: decision({
          wakeup: false,
          handling: "passive",
          reason: "below the wake threshold",
        }),
      },
    }),
  });
  await harness.sink.deliver(notice());
  assert.equal(
    (await harness.load())?.settledReason,
    "below the wake threshold"
  );

  const replay = await harness.sink.deliver(notice());
  assert.deepEqual(
    replay.stage === "observed" ? replay.wakeup : null,
    {
      state: "not_required",
      reason: "below the wake threshold",
    }
  );
});

test("a settle write that vanishes is reported", async () => {
  const seed = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: undefined,
        decision: decision({
          wakeup: false,
          handling: "passive",
          reason: "no wake needed",
        }),
      },
    }),
  });
  let reads = 0;
  const vanishing: ExecutionJournal = {
    ...seed.journal,
    async get(executionId) {
      reads += 1;
      const current = await seed.journal.get(executionId);
      if (reads === 1 || current === null) {
        return current;
      }
      return { ...current, notifications: [] };
    },
  };
  assert.deepEqual(
    await bridgeWith(
      vanishing,
      fakeEvents({
        processed: {
          ...settledProcess,
          wakeup: undefined,
          decision: decision({
            wakeup: false,
            handling: "passive",
            reason: "no wake needed",
          }),
        },
      }).events,
      { state: "settled", receiptMessageId: "msg_tool" }
    ).deliver(notice()),
    {
      stage: "pending",
      reason: "notice delivery record is unavailable",
      retryable: false,
    }
  );
});

test("a wake decision without a matching observation stays pending", async () => {
  const harness = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        observations: [observation("msg_other", "other_notice")],
      },
    }),
  });
  const result = await harness.sink.deliver(notice());
  assert.equal(result.stage, "pending");
  assert.equal(
    result.stage === "pending" ? result.reason : "",
    "the notice observation was not appended"
  );
  assert.equal((await harness.load())?.stage, "pending_observation");
});

test("settled and wakeup writes report journal contention as retryable", async () => {
  const settledSeed = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: undefined,
        decision: decision({
          wakeup: false,
          handling: "passive",
          reason: "no wake needed",
        }),
      },
    }),
  });
  const contendedSettle: ExecutionJournal = {
    ...settledSeed.journal,
    async compareAndSet() {
      throw new ExecutionError("stale_snapshot", "raced");
    },
  };
  assert.deepEqual(
    await bridgeWith(
      contendedSettle,
      fakeEvents({
        processed: {
          ...settledProcess,
          wakeup: undefined,
          decision: decision({
            wakeup: false,
            handling: "passive",
            reason: "no wake needed",
          }),
        },
      }).events,
      { state: "settled", receiptMessageId: "msg_tool" }
    ).deliver(notice()),
    {
      stage: "pending",
      reason: "notice delivery record update was contended",
      retryable: true,
    }
  );

  const wakeupSeed = await bridgeHarness({
    events: fakeEvents({
      processed: {
        ...settledProcess,
        wakeup: {
          sessionId: "ses_1",
          started: false,
          reason: "busy",
        },
      },
    }),
  });
  const contendedWakeup: ExecutionJournal = {
    ...wakeupSeed.journal,
    async compareAndSet() {
      throw new ExecutionError("stale_snapshot", "raced");
    },
  };
  assert.deepEqual(
    await bridgeWith(
      contendedWakeup,
      fakeEvents({
        processed: {
          ...settledProcess,
          wakeup: {
            sessionId: "ses_1",
            started: false,
            reason: "busy",
          },
        },
      }).events,
      { state: "settled", receiptMessageId: "msg_tool" }
    ).deliver(notice()),
    {
      stage: "pending",
      reason: "notice delivery record update was contended",
      retryable: true,
    }
  );
});

test("a fast terminal tool result suppresses the duplicate notice", async () => {
  const harness = await bridgeHarness({
    inspection: {
      state: "settled",
      receiptMessageId: "msg_tool",
      receiptStatus: "completed",
      externalExecutionId: "exec_1",
    },
  });
  assert.deepEqual(await harness.sink.deliver(notice()), {
    stage: "observed",
    observationMessageIds: [],
    wakeup: {
      state: "not_required",
      reason: "the terminal fact was already returned in the tool result",
    },
  });
  assert.deepEqual(harness.events.counts, {
    publish: 0,
    process: 0,
    evaluate: 0,
    wakeup: 0,
  });
  const entry = await harness.load();
  assert.equal(entry?.stage, "settled");
  assert.equal(
    entry?.settledReason,
    "the terminal fact was already returned in the tool result"
  );

  const running = await bridgeHarness({
    inspection: {
      state: "settled",
      receiptMessageId: "msg_tool",
      receiptStatus: "running",
      externalExecutionId: "exec_1",
    },
    events: fakeEvents({ processed: settledProcess }),
  });
  assert.equal((await running.sink.deliver(notice())).stage, "observed");
  assert.equal(running.events.counts.publish, 1);
  assert.equal(running.events.counts.process, 1);

  const foreign = await bridgeHarness({
    inspection: {
      state: "settled",
      receiptMessageId: "msg_tool",
      receiptStatus: "completed",
      externalExecutionId: "exec_other",
    },
    events: fakeEvents({ processed: settledProcess }),
  });
  assert.equal((await foreign.sink.deliver(notice())).stage, "observed");
  assert.equal(foreign.events.counts.publish, 1);
});

test("notice bridge appends resultToolName hint only for terminal notices with resultRefs", async () => {
  const journal = createInMemoryExecutionJournal();
  const baseNotice = notice({
    id: "notice_with_refs",
    type: "completed",
    resultRefs: ["res_report_1"],
  });
  await journal.reserve({ ...record(), version: 0, phase: "prepared", notifications: [] });
  const stored = await journal.get("exec_1");
  assert.ok(stored !== null);
  const longNotice = notice({
    id: "notice_long_refs",
    type: "completed",
    summary: "x".repeat(2_000),
    resultRefs: ["res_report_long"],
  });
  await journal.compareAndSet(
    {
      ...stored,
      version: 1,
      phase: "accepted",
      lastKnown: {
        executionId: "exec_1",
        status: "completed",
        revision: 2,
        observedAt: 2_000,
        summary: "Moved 4.06 blocks",
      },
      notifications: [
        delivery({ notice: baseNotice }),
        delivery({
          notice: notice({
            id: "notice_no_refs",
            type: "completed",
            resultRefs: [],
          }),
        }),
        delivery({
          notice: notice({
            id: "notice_milestone",
            type: "important_event",
            resultRefs: ["res_report_1"],
          }),
        }),
        delivery({ notice: longNotice }),
      ],
    },
    0
  );

  const fake = fakeEvents({ processed: settledProcess });
  const sink = createExecutionNoticeBridge({
    journal,
    barrier: barrierFor({ state: "settled", receiptMessageId: "msg_tool" }),
    events: fake.events,
    context: () => ({
      sessionId: "ses_1",
      sessionStatus: "active",
      now: 2_000,
      runActive: false,
    }),
    resultToolName: "skill__result",
  });

  await sink.deliver(baseNotice);
  await sink.deliver(notice({ id: "notice_no_refs", type: "completed", resultRefs: [] }));
  await sink.deliver(notice({ id: "notice_milestone", type: "important_event", resultRefs: ["res_report_1"] }));
  await sink.deliver(longNotice);

  assert.equal(fake.publishedEvents.length, 4);
  assert.match(
    fake.publishedEvents[0]!.summary,
    /Read full report with skill__result\(\{ executionId: "exec_1" \}\)\./
  );
  assert.doesNotMatch(fake.publishedEvents[1]!.summary, /skill__result/);
  assert.doesNotMatch(fake.publishedEvents[2]!.summary, /skill__result/);
  assert.ok(fake.publishedEvents[3]!.summary.length <= 2_000);
  assert.match(
    fake.publishedEvents[3]!.summary,
    /Read full report with skill__result\(\{ executionId: "exec_1" \}\)\./
  );

  // Redundant "Skill execution <id> <status>[.:]" prefixes in notice summaries are stripped cleanly.
  const dedupCases: ReadonlyArray<{
    readonly id: string;
    readonly type: ExecutionNotice["type"];
    readonly summary: string;
    readonly expected: string;
  }> = [
    {
      id: "notice_dup_detail",
      type: "completed",
      summary: "Skill execution exec_1 completed. collected 4 logs",
      expected: "Execution exec_1 completed revision 2: collected 4 logs",
    },
    {
      id: "notice_dup_prefix_only",
      type: "completed",
      summary: "Skill execution exec_1 completed.",
      expected: "Execution exec_1 completed revision 2",
    },
    {
      id: "notice_dup_colon_failed",
      type: "failed",
      summary: "Skill execution exec_1 failed: invalid_input: bad arg.",
      expected: "Execution exec_1 failed revision 2: invalid_input: bad arg.",
    },
  ];
  for (const testCase of dedupCases) {
    const item = notice({
      id: testCase.id,
      type: testCase.type,
      summary: testCase.summary,
      resultRefs: [],
    });
    const currentExec = (await journal.get("exec_1"))!;
    await journal.compareAndSet(
      {
        ...currentExec,
        version: currentExec.version + 1,
        notifications: [
          ...currentExec.notifications,
          delivery({ notice: item }),
        ],
      },
      currentExec.version
    );
    await sink.deliver(item);
    assert.equal(
      fake.publishedEvents[fake.publishedEvents.length - 1]!.summary,
      testCase.expected,
      testCase.id
    );
  }
});

test("settleClosingWakeups settles only terminal pending_wakeup on confirmed closed synced records", async () => {
  const journal = createInMemoryExecutionJournal();
  const seedRecord = async (
    executionId: string,
    phase: ExecutionControlRecord["phase"],
    status: "running" | "completed" | "cancelled" | "unknown",
    refSync: ExecutionControlRecord["refSync"],
    entries: readonly NoticeDeliveryRecord[]
  ) => {
    await journal.reserve({
      ...record(),
      executionId,
      version: 0,
      phase: "prepared",
      knowledge: "unknown",
      lastKnown: undefined,
      idempotencyKey: `key_${executionId}`,
      origin: { ...origin, toolCallId: `call_${executionId}` },
      notifications: [],
    });
    const current = await journal.get(executionId);
    assert.ok(current !== null);
    await journal.compareAndSet(
      {
        ...current,
        version: 1,
        updatedAt: 3_000,
        phase,
        refSync,
        lastKnown: {
          executionId,
          status,
          revision: 2,
          observedAt: 2_000,
          summary: status,
        },
        notifications: [...entries],
      },
      0
    );
  };
  const entryFor = (
    executionId: string,
    stage: NoticeDeliveryRecord["stage"],
    type: ExecutionNotice["type"] = "completed",
    idSuffix = ""
  ): NoticeDeliveryRecord =>
    delivery({
      notice: notice({
        id: `notice_${executionId}${idSuffix}`,
        executionId,
        origin: { ...origin, toolCallId: `call_${executionId}` },
        type,
      }),
      stage,
      ...(stage === "pending_wakeup" ? { observationMessageIds: ["msg_1"] } : {}),
      attempts: 1,
    });

  await seedRecord("exec_closed_wakeup", "accepted", "cancelled", "synced", [
    entryFor("exec_closed_wakeup", "pending_wakeup", "cancelled"),
  ]);
  await seedRecord("exec_closed_obs", "accepted", "completed", "synced", [
    entryFor("exec_closed_obs", "pending_observation"),
  ]);
  await seedRecord("exec_mixed", "accepted", "completed", "synced", [
    entryFor("exec_mixed", "pending_wakeup", "completed", "_w"),
    entryFor("exec_mixed", "pending_observation", "completed", "_o"),
  ]);
  await seedRecord("exec_important_wakeup", "accepted", "completed", "synced", [
    entryFor("exec_important_wakeup", "pending_wakeup", "important_event"),
  ]);
  await seedRecord("exec_pending_ref", "accepted", "completed", "pending", [
    entryFor("exec_pending_ref", "pending_wakeup"),
  ]);
  await seedRecord("exec_running", "accepted", "running", "synced", [
    entryFor("exec_running", "pending_wakeup"),
  ]);
  await seedRecord("exec_unknown", "accepted", "unknown", "synced", [
    entryFor("exec_unknown", "pending_wakeup"),
  ]);

  // Pass a clock older than record.updatedAt (3_000) to verify updatedAt clamping.
  const settled = await settleClosingWakeups(
    { journal, clock: () => 2_500 },
    "ses_1"
  );
  assert.equal(settled, 1);

  const settledRec = await journal.get("exec_closed_wakeup");
  assert.equal(settledRec?.notifications[0]?.stage, "settled");
  assert.equal(settledRec?.updatedAt, 3_000);
  assert.match(
    settledRec?.notifications[0]?.settledReason ?? "",
    /session closing/
  );
  assert.equal(
    (await journal.get("exec_closed_obs"))?.notifications[0]?.stage,
    "pending_observation"
  );
  assert.equal(
    (await journal.get("exec_mixed"))?.notifications[0]?.stage,
    "pending_wakeup"
  );
  assert.equal(
    (await journal.get("exec_important_wakeup"))?.notifications[0]?.stage,
    "pending_wakeup"
  );
  assert.equal(
    (await journal.get("exec_pending_ref"))?.notifications[0]?.stage,
    "pending_wakeup"
  );
  assert.equal(
    (await journal.get("exec_running"))?.notifications[0]?.stage,
    "pending_wakeup"
  );
  assert.equal(
    (await journal.get("exec_unknown"))?.notifications[0]?.stage,
    "pending_wakeup"
  );
});

test("repeated active-run deferrals stay retryable without exhausting maxAttempts and settle once consumed", async () => {
  const cases = [
    { label: "maxAttempts=3", maxAttempts: 3, expectedAttempts: 2 },
    { label: "maxAttempts=1", maxAttempts: 1, expectedAttempts: 0 },
  ] as const;

  for (const entry of cases) {
    let consumed = false;
    const fake = fakeEvents({
      processed: {
        ...settledProcess,
        observations: [],
        consumed: false,
        deferred: true,
        decision: {
          ...decision(),
          reason: "deferred while a run is active",
        },
      },
    });
    const baseProcess = fake.events.process;
    fake.events.process = async (...args) => {
      if (consumed) {
        return settledProcess;
      }
      return baseProcess(...args);
    };
    const harness = await bridgeHarness({
      events: fake,
      maxAttempts: entry.maxAttempts,
    });

    for (let i = 0; i < 6; i += 1) {
      const res = await harness.sink.deliver(notice());
      assert.equal(res.stage, "pending", `${entry.label} deferral #${i + 1}`);
      if (res.stage === "pending") {
        assert.equal(
          res.retryable,
          true,
          `${entry.label} deferral #${i + 1} must stay retryable`
        );
      }
    }
    const pendingEntry = await harness.load();
    assert.equal(pendingEntry?.stage, "pending_observation", entry.label);
    assert.equal(pendingEntry?.attempts, entry.expectedAttempts, entry.label);

    consumed = true;
    const settled = await harness.sink.deliver(notice());
    assert.equal(settled.stage, "observed", entry.label);
    assert.equal((await harness.load())?.stage, "settled", entry.label);
  }
});

test("inline unknown tool result suppresses duplicate unknown important_event without blocking terminal or milestone notices", async () => {
  const cases = [
    {
      name: "duplicate unknown important_event on open unknown_status record settles without wakeup",
      noticeType: "important_event" as const,
      knowledge: "unknown" as const,
      lastIssue: { code: "unknown_status", message: "effect unconfirmed" },
      receiptUnknownOutcome: true,
      receiptExecutionId: "exec_1",
      expectPublished: 0,
      expectedReason:
        "the unknown execution outcome was already returned in the tool result",
    },
    {
      name: "later terminal completed notice still delivers even after inline unknown outcome",
      noticeType: "completed" as const,
      knowledge: "unknown" as const,
      lastIssue: { code: "unknown_status", message: "effect unconfirmed" },
      receiptUnknownOutcome: true,
      receiptExecutionId: "exec_1",
      expectPublished: 1,
    },
    {
      name: "milestone important_event on known running execution still delivers",
      noticeType: "important_event" as const,
      knowledge: "known" as const,
      lastIssue: undefined,
      receiptUnknownOutcome: true,
      receiptExecutionId: "exec_1",
      expectPublished: 1,
    },
    {
      name: "important_event for foreign execution id still delivers",
      noticeType: "important_event" as const,
      knowledge: "unknown" as const,
      lastIssue: { code: "unknown_status", message: "effect unconfirmed" },
      receiptUnknownOutcome: true,
      receiptExecutionId: "exec_other",
      expectPublished: 1,
    },
  ];

  for (const item of cases) {
    const deliveredNotice = notice({
      id: "execnotice_1",
      type: item.noticeType,
    });
    const harness = await bridgeHarness({
      entry: delivery({ notice: deliveredNotice }),
      inspection: {
        state: "settled",
        receiptMessageId: "msg_tool",
        receiptUnknownOutcome: item.receiptUnknownOutcome,
        externalExecutionId: item.receiptExecutionId,
      },
      events: fakeEvents({ processed: settledProcess }),
    });
    const stored = await harness.journal.get("exec_1");
    assert.ok(stored !== null, item.name);
    await harness.journal.compareAndSet(
      {
        ...stored,
        version: stored.version + 1,
        knowledge: item.knowledge,
        lastKnown: {
          executionId: "exec_1",
          status: "running",
          revision: 1,
          observedAt: 1_500,
          summary: "running",
        },
        ...(item.lastIssue === undefined ? {} : { lastIssue: item.lastIssue }),
      },
      stored.version
    );
    const out = await harness.sink.deliver(deliveredNotice);
    assert.equal(out.stage, "observed", item.name);
    assert.equal(harness.events.counts.publish, item.expectPublished, item.name);
    if (item.expectedReason !== undefined && out.stage === "observed") {
      assert.deepEqual(
        out.wakeup,
        { state: "not_required", reason: item.expectedReason },
        item.name
      );
    }
  }
});

test("stale progress important_event notices settle without publishing or waking after terminal settlement", async () => {
  const cases = [
    {
      name: "inline terminal receiptStatus suppresses pending_observation important_event",
      stage: "pending_observation" as const,
      receiptStatus: "completed" as const,
      closed: false,
      terminalRevision: undefined,
      expectPublished: 0,
      expectWakeup: 0,
      expectedReason:
        "the execution already settled in the tool result before this progress notice was delivered",
    },
    {
      name: "newer terminal notice suppresses pending_observation important_event",
      stage: "pending_observation" as const,
      receiptStatus: undefined,
      closed: true,
      terminalRevision: 6,
      expectPublished: 0,
      expectWakeup: 0,
      expectedReason:
        "a newer terminal notice already supersedes this progress notice",
    },
    {
      name: "newer terminal notice suppresses pending_wakeup important_event retry",
      stage: "pending_wakeup" as const,
      receiptStatus: undefined,
      closed: true,
      terminalRevision: 6,
      expectPublished: 0,
      expectWakeup: 0,
      expectedReason:
        "a newer terminal notice already supersedes this progress notice",
    },
    {
      name: "active running execution with running receiptStatus still publishes progress important_event",
      stage: "pending_observation" as const,
      receiptStatus: "running" as const,
      closed: false,
      terminalRevision: undefined,
      expectPublished: 1,
      expectWakeup: 0,
      expectedReason: undefined,
    },
  ];

  for (const item of cases) {
    const progressNotice = notice({
      id: "execnotice_1",
      type: "important_event",
      revision: 5,
      summary: "travel_to is nearing completion (50%)",
    });
    const entry = delivery({
      notice: progressNotice,
      stage: item.stage,
      ...(item.stage === "pending_wakeup"
        ? { observationMessageIds: ["msg_obs_progress"] }
        : {}),
    });
    const harness = await bridgeHarness({
      entry,
      inspection: {
        state: "settled",
        receiptMessageId: "msg_tool",
        externalExecutionId: "exec_1",
        ...(item.receiptStatus === undefined
          ? {}
          : { receiptStatus: item.receiptStatus }),
      },
      events: fakeEvents({ processed: settledProcess }),
    });
    const stored = await harness.journal.get("exec_1");
    assert.ok(stored !== null, item.name);
    const terminalEntry =
      item.terminalRevision === undefined
        ? []
        : [
            delivery({
              notice: notice({
                id: "execnotice_terminal",
                type: "completed",
                revision: item.terminalRevision,
                summary: "completed",
              }),
              stage: "settled",
              observationMessageIds: [],
            }),
          ];
    await harness.journal.compareAndSet(
      {
        ...stored,
        version: stored.version + 1,
        lastKnown: {
          executionId: "exec_1",
          status: item.closed ? "completed" : "running",
          revision: item.terminalRevision ?? 5,
          observedAt: 2_000,
          summary: item.closed ? "completed" : "running",
        },
        notifications: [entry, ...terminalEntry],
      },
      stored.version
    );

    const out = await harness.sink.deliver(progressNotice);
    assert.equal(out.stage, "observed", item.name);
    assert.equal(harness.events.counts.publish, item.expectPublished, item.name);
    assert.equal(harness.events.counts.wakeup, item.expectWakeup, item.name);
    if (item.expectedReason !== undefined && out.stage === "observed") {
      assert.deepEqual(
        out.wakeup,
        { state: "not_required", reason: item.expectedReason },
        item.name
      );
    }
  }
});

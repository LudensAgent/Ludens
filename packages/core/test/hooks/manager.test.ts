import assert from "node:assert/strict";
import test from "node:test";

import { createHookManager } from "@ludensagent/core/hooks";
import type { HookManagerOptions } from "@ludensagent/core/hooks/manager.ts";
import type {
  HookDiagnostic,
  HookEnvelope,
  HookEventName,
  HookRegistration,
} from "@ludensagent/core/hooks/types.ts";
import { HookError } from "@ludensagent/core/hooks/types.ts";

const baseEnvelope = {
  eventId: "evt_1",
  operationId: "op_1",
  scope: "main" as const,
  ownerSessionId: "ses_main",
  sessionId: "ses_main",
  occurredAt: 1_000,
};

function envelope(
  event: HookEventName,
  payload: Record<string, unknown>,
  overrides: Partial<HookEnvelope> = {}
): HookEnvelope {
  return { ...baseEnvelope, event, payload, ...overrides };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const payloads = {
  sessionReady: (adapterId?: string) => ({
    worldSessionId: "world",
    ...(adapterId === undefined ? {} : { adapterId }),
    restored: false,
  }),
  modelBefore: (overrides: Record<string, unknown> = {}) => ({
    model: "model-a",
    messageCount: 1,
    toolCount: 0,
    maxOutputTokens: 100,
    ...overrides,
  }),
  modelAfterSuccess: (usage?: Record<string, unknown>) => ({
    model: "model-a",
    durationMs: 5,
    outcome: {
      outcome: "success",
      value: {
        finishReason: "stop",
        ...(usage === undefined ? {} : { usage }),
      },
    },
  }),
  modelAfterError: () => ({
    model: "model-a",
    durationMs: 5,
    outcome: { outcome: "error", errorCode: "provider_error" },
  }),
  toolBatchAfter: (statusCounts: Record<string, unknown> = { completed: 1 }) => ({
    callCount: 1,
    durationMs: 5,
    statusCounts,
  }),
  eventDecision: (eventIds: string[] = ["e1"]) => ({
    eventCount: eventIds.length,
    eventIds,
    handling: "passive",
    urgency: "normal",
    wakeup: false,
    deferred: false,
  }),
};

async function captureEnvelopes(
  events: Array<{ event: HookEventName; payload: Record<string, unknown> }>,
  options?: HookManagerOptions
): Promise<{ received: HookEnvelope[]; hooks: ReturnType<typeof createHookManager> }> {
  const received: HookEnvelope[] = [];
  const hooks = createHookManager(options);
  hooks.register({
    id: "capture",
    events: events.map((item) => item.event),
    timeoutMs: 1_000,
    handle: async (event) => {
      received.push(event);
    },
  });
  for (const item of events) {
    assert.equal(hooks.emit(envelope(item.event, item.payload)).accepted, true);
  }
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  return { received, hooks };
}

test("delivers events in enqueue order without awaiting handlers", async () => {
  const hooks = createHookManager();
  const seen: string[] = [];
  const gate = deferred<void>();

  hooks.register({
    id: "collector",
    events: ["model:before"],
    timeoutMs: 1_000,
    handle: async (event) => {
      await gate.promise;
      seen.push(event.eventId);
    },
  });

  assert.equal(
    hooks.emit(
      envelope("model:before", payloads.modelBefore(), { eventId: "a" })
    ).accepted,
    true
  );
  assert.equal(
    hooks.emit(
      envelope("model:before", payloads.modelBefore(), { eventId: "b" })
    ).accepted,
    true
  );

  const before = await hooks.flush({ deadlineAt: Date.now() + 10 });
  assert.equal(before.pending, 2);
  assert.equal(before.completed, 0);

  gate.resolve();
  const after = await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(after.pending, 0);
  assert.equal(after.completed, 2);
  assert.deepEqual(seen, ["a", "b"]);
});

test("payload is a bounded, frozen copy", async () => {
  const cases: Array<{
    name: string;
    event: HookEventName;
    payload: Record<string, unknown>;
    options: HookManagerOptions;
    assertPayload: (payload: Record<string, unknown>) => void;
  }> = [
    {
      name: "truncates strings",
      event: "session:ready",
      payload: payloads.sessionReady("x".repeat(100)),
      options: { maxPayloadStringChars: 10 },
      assertPayload: (payload) => {
        assert.equal(payload.adapterId, "xxxxxxx...");
      },
    },
    {
      name: "honors tiny string caps without ellipsis",
      event: "session:ready",
      payload: payloads.sessionReady("abcd"),
      options: { maxPayloadStringChars: 2 },
      assertPayload: (payload) => {
        assert.equal(payload.adapterId, "ab");
      },
    },
    {
      name: "caps array items",
      event: "event:decision",
      payload: payloads.eventDecision(["a", "b", "c", "d", "e"]),
      options: { maxPayloadArrayItems: 3 },
      assertPayload: (payload) => {
        assert.deepEqual(payload.eventIds, ["a", "b", "c"]);
      },
    },
  ];

  for (const item of cases) {
    const { received } = await captureEnvelopes(
      [{ event: item.event, payload: item.payload }],
      item.options
    );
    assert.equal(received.length, 1, item.name);
    const payload = received[0].payload as Record<string, unknown>;
    item.assertPayload(payload);
    assert.equal(Object.isFrozen(payload), true, item.name);
    assert.notEqual(payload, item.payload, item.name);
  }

  const { received } = await captureEnvelopes([
    {
      event: "model:after",
      payload: payloads.modelAfterSuccess({
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
      }),
    },
  ]);
  const outcome = (received[0].payload as Record<string, unknown>)
    .outcome as Record<string, Record<string, unknown>>;
  assert.equal(Object.isFrozen(outcome), true);
  assert.equal(Object.isFrozen(outcome.value.usage), true);
});

test("runtime payload allowlist rejects unnamed keys and invalid shapes", () => {
  const cases: Array<{
    name: string;
    event: HookEventName;
    payload: Record<string, unknown>;
  }> = [
    {
      name: "unknown top-level key",
      event: "model:before",
      payload: { ...payloads.modelBefore(), prompt: "secret" },
    },
    {
      name: "missing required key",
      event: "model:before",
      payload: { model: "m", messageCount: 1, maxOutputTokens: 100 },
    },
    {
      name: "negative count",
      event: "model:before",
      payload: payloads.modelBefore({ messageCount: -1 }),
    },
    {
      name: "unknown finish reason",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: { outcome: "success", value: { finishReason: "bogus" } },
      },
    },
    {
      name: "unknown usage key",
      event: "model:after",
      payload: payloads.modelAfterSuccess({
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
        secret: 4,
      }),
    },
    {
      name: "error outcome with a value",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: {
          outcome: "error",
          errorCode: "provider_error",
          value: {},
        },
      },
    },
    {
      name: "unknown status count key",
      event: "tool:batch_after",
      payload: payloads.toolBatchAfter({ mystery: 1 }),
    },
    {
      name: "non-string event id",
      event: "event:decision",
      payload: { ...payloads.eventDecision(), eventIds: [1] },
    },
    {
      name: "event ids not an array",
      event: "event:decision",
      payload: { ...payloads.eventDecision(), eventIds: "e1" },
    },
    {
      name: "tool names not an array",
      event: "tool:batch_before",
      payload: { callCount: 1, toolNames: "tool" },
    },
    {
      name: "invalid completeness",
      event: "subagent:finished",
      payload: {
        status: "completed",
        completeness: "full",
        modelCalls: 1,
        toolCalls: 1,
        durationMs: 1,
        reportPresent: true,
        truncated: false,
      },
    },
    {
      name: "invalid boolean",
      event: "session:ready",
      payload: { worldSessionId: "w", restored: "no" },
    },
    {
      name: "non-string providerId on model:after",
      event: "model:after",
      payload: {
        providerId: 123,
        model: "m",
        durationMs: 1,
        outcome: { outcome: "success", value: { finishReason: "stop" } },
      },
    },
    {
      name: "negative reasoningTokens on model:after",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: {
          outcome: "success",
          value: {
            finishReason: "stop",
            usage: {
              inputTokens: 10,
              outputTokens: 2,
              totalTokens: 12,
              reasoningTokens: -1,
            },
          },
        },
      },
    },
    {
      name: "non-object outcome",
      event: "model:after",
      payload: { model: "m", durationMs: 1, outcome: "success" },
    },
    {
      name: "cancelled outcome with a value",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: { outcome: "cancelled", reasonCode: "x", value: {} },
      },
    },
    {
      name: "unsafe error code",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: { outcome: "error", errorCode: "not a code!" },
      },
    },
    {
      name: "oversized reason code",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: { outcome: "cancelled", reasonCode: "x".repeat(65) },
      },
    },
    {
      name: "class-instance nested record",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: Object.assign(
          Object.create({ inherited: true }),
          { outcome: "success", value: { finishReason: "stop" } }
        ),
      },
    },
    {
      name: "null optional value",
      event: "session:ready",
      payload: {
        worldSessionId: "w",
        adapterId: null,
        restored: false,
      },
    },
    {
      name: "function optional value",
      event: "session:ready",
      payload: {
        worldSessionId: "w",
        adapterId: () => 1,
        restored: false,
      },
    },
    {
      name: "excess payload keys",
      event: "model:before",
      payload: (() => {
        const payload: Record<string, unknown> = payloads.modelBefore();
        for (let index = 0; index < 70; index += 1) {
          payload[`extra_${index}`] = index;
        }
        return payload;
      })(),
    },
    {
      name: "cyclic success value",
      event: "model:after",
      payload: (() => {
        const value: Record<string, unknown> = { finishReason: "stop" };
        value.usage = value;
        return {
          model: "m",
          durationMs: 1,
          outcome: { outcome: "success", value },
        };
      })(),
    },
  ];

  const hooks = createHookManager();
  for (const item of cases) {
    assert.deepEqual(
      hooks.emit(envelope(item.event, item.payload)),
      { accepted: false, reason: "invalid_event" },
      item.name
    );
  }
  assert.equal(hooks.stats().dropped, cases.length);
});

test("invalid envelopes are rejected with a stable reason", () => {
  const invalid: Array<{ name: string; event: HookEnvelope }> = [
    {
      name: "empty event id",
      event: { ...envelope("model:before", payloads.modelBefore()), eventId: "" },
    },
    {
      name: "unknown scope",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        scope: "other",
      } as unknown as HookEnvelope,
    },
    {
      name: "empty owner session",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        ownerSessionId: "",
      },
    },
    {
      name: "empty optional turn id",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        turnId: "",
      },
    },
    {
      name: "negative occurredAt",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        occurredAt: -1,
      },
    },
    {
      name: "non-finite occurredAt",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        occurredAt: Number.NaN,
      },
    },
    {
      name: "array payload",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        payload: [],
      } as unknown as HookEnvelope,
    },
    {
      name: "non-object envelope",
      event: null as unknown as HookEnvelope,
    },
    {
      name: "oversized event id",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        eventId: "x".repeat(257),
      },
    },
    {
      name: "oversized owner session id",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        ownerSessionId: "x".repeat(257),
      },
    },
    {
      name: "unknown event name",
      event: {
        ...envelope("model:before", payloads.modelBefore()),
        event: "not:a:hook",
      } as unknown as HookEnvelope,
    },
  ];

  const hooks = createHookManager();
  for (const item of invalid) {
    assert.deepEqual(
      hooks.emit(item.event),
      { accepted: false, reason: "invalid_event" },
      item.name
    );
  }
});

test("a throwing payload getter is rejected, not propagated", () => {
  const payload: Record<string, unknown> = { restored: false };
  Object.defineProperty(payload, "worldSessionId", {
    enumerable: true,
    get() {
      throw new Error("hostile getter");
    },
  });
  const hooks = createHookManager();
  assert.deepEqual(hooks.emit(envelope("session:ready", payload)), {
    accepted: false,
    reason: "invalid_event",
  });
});

test("optional undefined fields are accepted and dropped", async () => {
  const { received } = await captureEnvelopes([
    {
      event: "session:ready",
      payload: {
        worldSessionId: "world",
        adapterId: undefined,
        restored: false,
      },
    },
  ]);
  assert.equal(
    Object.hasOwn(received[0].payload as Record<string, unknown>, "adapterId"),
    false
  );
});

test("an oversized but otherwise valid event is rejected", () => {
  const hooks = createHookManager({ maxEventBytes: 10 });
  assert.deepEqual(
    hooks.emit(envelope("model:before", payloads.modelBefore())),
    { accepted: false, reason: "invalid_event" }
  );
});

test("queue entry and byte limits reject new events with diagnostics", async () => {
  const entryDiagnostics: HookDiagnostic[] = [];
  const entryHooks = createHookManager({
    maxQueuedEvents: 1,
    onError: (item) => entryDiagnostics.push(item),
  });
  assert.equal(
    entryHooks.emit(envelope("model:before", payloads.modelBefore())).accepted,
    true
  );
  assert.deepEqual(
    entryHooks.emit(envelope("model:before", payloads.modelBefore())),
    { accepted: false, reason: "queue_full" }
  );
  assert.equal(entryHooks.stats().dropped, 1);
  assert.equal(entryDiagnostics[0]?.kind, "hook_dropped");
  assert.equal(entryDiagnostics[0]?.hookId, undefined);
  await entryHooks.flush({ deadlineAt: Date.now() + 1_000 });

  const byteHooks = createHookManager({ maxQueuedBytes: 1 });
  assert.deepEqual(
    byteHooks.emit(envelope("model:before", payloads.modelBefore())),
    { accepted: false, reason: "queue_full" }
  );
  assert.equal(byteHooks.stats().dropped, 1);
});

test("handler failures stay isolated and error codes are sanitized", async () => {
  const cases: Array<{
    name: string;
    thrown: unknown;
    expectedCode: string;
  }> = [
    {
      name: "coded error",
      thrown: Object.assign(new Error("boom"), { code: "boom" }),
      expectedCode: "boom",
    },
    {
      name: "standard error name",
      thrown: new TypeError("bad"),
      expectedCode: "TypeError",
    },
    {
      name: "unsafe code falls back",
      thrown: Object.assign(new Error("boom"), {
        code: "not a safe code!",
        name: "bad name!",
      }),
      expectedCode: "hook_error",
    },
    { name: "non-object throw", thrown: "text", expectedCode: "hook_error" },
  ];

  for (const item of cases) {
    const diagnostics: HookDiagnostic[] = [];
    const hooks = createHookManager({
      onError: (diagnostic) => {
        diagnostics.push(diagnostic);
        throw new Error("sink failure");
      },
    });
    hooks.register({
      id: "broken",
      events: ["tool:batch_after"],
      timeoutMs: 1_000,
      handle: async () => {
        throw item.thrown;
      },
    });

    hooks.emit(envelope("tool:batch_after", payloads.toolBatchAfter()));
    const report = await hooks.flush({ deadlineAt: Date.now() + 1_000 });
    assert.equal(report.failed, 1, item.name);
    assert.equal(report.completed, 0, item.name);
    assert.equal(diagnostics[0]?.kind, "hook_error", item.name);
    assert.equal(diagnostics[0]?.errorCode, item.expectedCode, item.name);
  }
});

test("timeout pauses a handler and resumes after the stuck call settles", async () => {
  const timedOut = deferred<void>();
  const gate = deferred<void>();
  const diagnostics: HookDiagnostic[] = [];
  const hooks = createHookManager({
    onError: (item) => {
      diagnostics.push(item);
      if (item.kind === "hook_timeout") {
        timedOut.resolve();
      }
    },
  });

  let calls = 0;
  let observedAbort = false;
  hooks.register({
    id: "slow",
    events: ["model:after"],
    timeoutMs: 10,
    handle: async (_event, context) => {
      calls += 1;
      if (calls === 1) {
        context.signal.addEventListener("abort", () => {
          observedAbort = true;
        });
        await gate.promise;
      }
    },
  });

  hooks.emit(envelope("model:after", payloads.modelAfterSuccess()));
  await timedOut.promise;
  assert.equal(observedAbort, true);
  assert.equal(calls, 1);

  hooks.emit(envelope("model:after", payloads.modelAfterSuccess()));
  const during = await hooks.flush({ deadlineAt: Date.now() + 50 });
  assert.equal(during.timedOut, 1);
  assert.equal(during.dropped, 1);
  assert.equal(during.pending, 1);
  assert.equal(calls, 1);
  assert.ok(
    diagnostics.some(
      (item) => item.kind === "handler_dropped" && item.errorCode === "paused"
    )
  );

  gate.resolve();
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  hooks.emit(envelope("model:after", payloads.modelAfterSuccess()));
  const after = await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(after.pending, 0);
  assert.equal(after.completed, 1);
  assert.equal(calls, 2);
  assert.equal(hooks.stats().lateSettled, 1);
});

test("a timed-out handler that later rejects is recorded as late, not failed", async () => {
  const timedOut = deferred<void>();
  const gate = deferred<void>();
  const diagnostics: HookDiagnostic[] = [];
  const hooks = createHookManager({
    onError: (item) => {
      diagnostics.push(item);
      if (item.kind === "hook_timeout") {
        timedOut.resolve();
      }
    },
  });

  hooks.register({
    id: "late",
    events: ["model:after"],
    timeoutMs: 10,
    handle: async () => {
      await gate.promise;
      throw new Error("late failure");
    },
  });

  hooks.emit(envelope("model:after", payloads.modelAfterError()));
  await timedOut.promise;
  gate.reject(new Error("late failure"));
  const report = await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(report.failed, 0);
  assert.equal(report.timedOut, 1);
  assert.equal(hooks.stats().lateSettled, 1);
  assert.ok(
    diagnostics.some(
      (item) =>
        item.kind === "late_settled" && item.errorCode === "hook_timeout"
    )
  );
});

test("the pending cap drops further events for a stuck handler", async () => {
  const gate = deferred<void>();
  const diagnostics: HookDiagnostic[] = [];
  const hooks = createHookManager({
    maxPendingPerHandler: 1,
    onError: (item) => diagnostics.push(item),
  });

  hooks.register({
    id: "stuck",
    events: ["model:before"],
    timeoutMs: 10,
    handle: async () => {
      await gate.promise;
    },
  });

  for (let index = 0; index < 3; index += 1) {
    assert.equal(
      hooks.emit(
        envelope("model:before", payloads.modelBefore(), {
          eventId: `evt_${index}`,
        })
      ).accepted,
      true
    );
  }

  const report = await hooks.flush({ deadlineAt: Date.now() + 50 });
  assert.equal(report.timedOut, 1);
  assert.equal(report.pending, 1);
  assert.equal(report.dropped, 2);
  assert.equal(
    diagnostics.filter((item) => item.kind === "handler_dropped").length,
    2
  );

  gate.resolve();
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
});

test("flush honors deadlines, aborts, and an idle manager", async () => {
  const hooks = createHookManager();
  const gate = deferred<void>();
  hooks.register({
    id: "never",
    events: ["model:before"],
    timeoutMs: 10_000,
    handle: async () => {
      await gate.promise;
    },
  });

  assert.deepEqual(
    await hooks.flush({ deadlineAt: Date.now() + 1_000 }),
    { completed: 0, failed: 0, timedOut: 0, dropped: 0, pending: 0 }
  );

  hooks.emit(envelope("model:before", payloads.modelBefore()));
  const past = await hooks.flush({ deadlineAt: Date.now() - 1 });
  assert.equal(past.pending, 1);

  const controller = new AbortController();
  const aborted = hooks.flush({
    deadlineAt: Date.now() + 5_000,
    signal: controller.signal,
  });
  controller.abort();
  assert.equal((await aborted).pending, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(
    (
      await hooks.flush({
        deadlineAt: Date.now() + 5_000,
        signal: preAborted.signal,
      })
    ).pending,
    1
  );

  const deadline = await hooks.flush({ deadlineAt: Date.now() + 10 });
  assert.equal(deadline.pending, 1);

  gate.resolve();
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
});

test("registration validates limits, rejects duplicates, and unsubscribes", async () => {
  const invalid: Array<{ name: string; input: unknown }> = [
    { name: "empty id", input: { id: "", events: ["session:ready"], timeoutMs: 1, handle: async () => {} } },
    { name: "empty events", input: { id: "a", events: [], timeoutMs: 1, handle: async () => {} } },
    { name: "unknown event", input: { id: "a", events: ["nope"], timeoutMs: 1, handle: async () => {} } },
    { name: "non-function handle", input: { id: "a", events: ["session:ready"], timeoutMs: 1, handle: 1 } },
    { name: "zero timeout", input: { id: "a", events: ["session:ready"], timeoutMs: 0, handle: async () => {} } },
    { name: "non-object registration", input: null },
    {
      name: "oversized id",
      input: { id: "x".repeat(257), events: ["session:ready"], timeoutMs: 1, handle: async () => {} },
    },
  ];
  const hooks = createHookManager({ maxHandlers: 2 });
  for (const item of invalid) {
    assert.throws(
      () => hooks.register(item.input as HookRegistration),
      HookError,
      item.name
    );
  }

  const first = hooks.register({
    id: "first",
    events: ["session:ready"],
    timeoutMs: 100,
    handle: async () => {},
  });
  assert.throws(
    () =>
      hooks.register({
        id: "first",
        events: ["session:ready"],
        timeoutMs: 100,
        handle: async () => {},
      }),
    HookError
  );
  hooks.register({
    id: "second",
    events: ["session:ready"],
    timeoutMs: 100,
    handle: async () => {},
  });
  assert.throws(
    () =>
      hooks.register({
        id: "third",
        events: ["session:ready"],
        timeoutMs: 100,
        handle: async () => {},
      }),
    HookError
  );
  first();

  let calls = 0;
  const off = hooks.register({
    id: "queued",
    events: ["model:before"],
    timeoutMs: 100,
    handle: async () => {
      calls += 1;
    },
  });
  hooks.emit(envelope("model:before", payloads.modelBefore()));
  off();
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(calls, 0);
});

test("manager options are validated before use", () => {
  const invalid: Array<{ name: string; options: unknown }> = [
    { name: "zero queue", options: { maxQueuedEvents: 0 } },
    { name: "zero bytes", options: { maxQueuedBytes: 0 } },
    { name: "zero handlers", options: { maxHandlers: 0 } },
    { name: "zero pending", options: { maxPendingPerHandler: 0 } },
    { name: "zero event bytes", options: { maxEventBytes: 0 } },
    { name: "negative string cap", options: { maxPayloadStringChars: -1 } },
    { name: "negative array cap", options: { maxPayloadArrayItems: -1 } },
    { name: "negative dispose deadline", options: { disposeDeadlineMs: -1 } },
    { name: "non-function sink", options: { onError: "sink" } },
    { name: "non-object options", options: null },
  ];
  for (const item of invalid) {
    assert.throws(
      () => createHookManager(item.options as HookManagerOptions),
      HookError,
      item.name
    );
  }
  assert.doesNotThrow(() =>
    createHookManager({
      maxPayloadStringChars: 0,
      maxPayloadArrayItems: 0,
      disposeDeadlineMs: 0,
    })
  );
});

test("dispose stops delivery, expires queued work, and aborts in-flight calls", async () => {
  const expired = createHookManager({ disposeDeadlineMs: 0 });
  expired.register({
    id: "queued",
    events: ["model:before"],
    timeoutMs: 100,
    handle: async () => {},
  });
  expired.emit(envelope("model:before", payloads.modelBefore()));
  const expiredReport = await expired.dispose();
  assert.equal(expiredReport.dropped, 1);
  assert.equal(expiredReport.pending, 0);
  assert.throws(
    () =>
      expired.register({
        id: "late",
        events: ["model:before"],
        timeoutMs: 100,
        handle: async () => {},
      }),
    HookError
  );
  assert.deepEqual(await expired.dispose(), expiredReport);
  assert.deepEqual(
    expired.emit(envelope("model:before", payloads.modelBefore())),
    { accepted: false, reason: "disposed" }
  );

  const gate = deferred<void>();
  const hooks = createHookManager({ disposeDeadlineMs: 10 });
  let aborted = false;
  hooks.register({
    id: "blocked",
    events: ["model:before"],
    timeoutMs: 10_000,
    handle: async (_event, context) => {
      context.signal.addEventListener("abort", () => {
        aborted = true;
      });
      await gate.promise;
    },
  });
  hooks.emit(envelope("model:before", payloads.modelBefore()));
  const report = await hooks.dispose();
  assert.equal(report.pending, 1);
  assert.equal(aborted, true);
  gate.resolve();
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(hooks.stats().completed, 1);
  assert.equal(hooks.stats().pending, 0);
});

test("stats snapshot reflects deliveries and registrations", async () => {
  const hooks = createHookManager();
  hooks.register({
    id: "capture",
    events: ["session:ready"],
    timeoutMs: 100,
    handle: async () => {},
  });
  hooks.emit(envelope("session:ready", payloads.sessionReady()));
  const queued = hooks.stats();
  assert.equal(queued.queuedEvents, 1);
  assert.ok(queued.queuedBytes > 0);
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  const stats = hooks.stats();
  assert.equal(stats.completed, 1);
  assert.equal(stats.queuedEvents, 0);
  assert.equal(stats.queuedBytes, 0);
  assert.equal(stats.inFlight, 0);
  assert.equal(stats.registeredHandlers, 1);
  assert.equal(stats.lateSettled, 0);
});

test("context, compaction, and cancelled outcomes follow their schemas", async () => {
  const validPayloads: Array<{
    name: string;
    event: HookEventName;
    payload: Record<string, unknown>;
  }> = [
    {
      name: "context build success",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 2,
            documentRefCount: 1,
            estimatedInputTokens: 100,
            estimatedCacheablePrefixTokens: 80,
            cacheBreak: "history",
            cacheBreakIndex: 1,
            truncated: false,
          },
        },
      },
    },
    {
      name: "compaction success",
      event: "context:after_compact",
      payload: {
        reason: "budget",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            checkpointId: "ckpt_1",
            tokensBefore: 100,
            tokensAfter: 50,
          },
        },
      },
    },
    {
      name: "cancelled with reason",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: { outcome: "cancelled", reasonCode: "user_cancel" },
      },
    },
    {
      name: "cancelled without reason",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: { outcome: "cancelled" },
      },
    },
    {
      name: "reported cache and reasoning tokens with providerId",
      event: "model:after",
      payload: {
        providerId: "deepseek",
        ...payloads.modelAfterSuccess({
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          cacheReadTokens: 4,
          cacheMissTokens: 6,
          cacheWriteTokens: 5,
          reasoningTokens: 7,
        }),
      },
    },
    {
      name: "optional adapter id omitted",
      event: "session:ready",
      payload: { worldSessionId: "w", restored: true },
    },
    {
      name: "subagent finished",
      event: "subagent:finished",
      payload: {
        status: "completed",
        completeness: "partial",
        modelCalls: 2,
        toolCalls: 3,
        durationMs: 50,
        reportPresent: true,
        truncated: false,
      },
    },
  ];
  const results = await captureEnvelopes(
    validPayloads.map((item) => ({ event: item.event, payload: item.payload }))
  );
  assert.equal(results.received.length, validPayloads.length);

  const invalid: Array<{
    name: string;
    event: HookEventName;
    payload: Record<string, unknown>;
  }> = [
    {
      name: "context success missing truncated",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
          },
        },
      },
    },
    {
      name: "context success extra key",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            truncated: false,
            secret: "x",
          },
        },
      },
    },
    {
      name: "context success unknown cache break",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            cacheBreak: "prompt",
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history first message is not a string",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: {
              firstMessageId: 7,
              messageCount: 1,
              trimmedMessageCount: 0,
            },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history sequence is negative",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: {
              firstTranscriptSequence: -1,
              messageCount: 1,
              trimmedMessageCount: 0,
            },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history trimmed count is negative",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: { messageCount: 1, trimmedMessageCount: -1 },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history trim reasons are not records",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: {
              messageCount: 1,
              trimmedMessageCount: 0,
              trimReasons: ["over_limit"],
            },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history trim reason is unknown",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: {
              messageCount: 1,
              trimmedMessageCount: 0,
              trimReasons: [{ reason: "bogus", messageCount: 1 }],
            },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history trim reason count is negative",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: {
              messageCount: 1,
              trimmedMessageCount: 0,
              trimReasons: [{ reason: "over_limit", messageCount: -1 }],
            },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history trim reason has an extra key",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: {
              messageCount: 1,
              trimmedMessageCount: 0,
              trimReasons: [
                { reason: "over_limit", messageCount: 1, extra: true },
              ],
            },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history message count is negative",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: { messageCount: -1, trimmedMessageCount: 0 },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history is missing the message count",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: { trimmedMessageCount: 0 },
            truncated: false,
          },
        },
      },
    },
    {
      name: "context history has an extra key",
      event: "context:build_after",
      payload: {
        modelCallId: "mc_1",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: {
            modelCallId: "mc_1",
            selectedEntryCount: 1,
            documentRefCount: 0,
            history: {
              messageCount: 1,
              trimmedMessageCount: 0,
              extra: true,
            },
            truncated: false,
          },
        },
      },
    },
    {
      name: "compaction negative tokens",
      event: "context:after_compact",
      payload: {
        reason: "budget",
        durationMs: 2,
        outcome: {
          outcome: "success",
          value: { checkpointId: "c", tokensBefore: -1, tokensAfter: 0 },
        },
      },
    },
    {
      name: "unknown outcome",
      event: "model:after",
      payload: {
        model: "m",
        durationMs: 1,
        outcome: { outcome: "other" },
      },
    },
    {
      name: "status counts not an object",
      event: "tool:batch_after",
      payload: { callCount: 1, durationMs: 1, statusCounts: "many" },
    },
    {
      name: "required key present but undefined",
      event: "model:before",
      payload: {
        model: "m",
        messageCount: undefined,
        toolCount: 0,
        maxOutputTokens: 1,
      },
    },
  ];
  const hooks = createHookManager();
  for (const item of invalid) {
    assert.deepEqual(
      hooks.emit(envelope(item.event, item.payload)),
      { accepted: false, reason: "invalid_event" },
      item.name
    );
  }
});

test("optional correlation ids and zero-length string caps are preserved", async () => {
  const hooks = createHookManager({ maxPayloadStringChars: 0 });
  const received: HookEnvelope[] = [];
  hooks.register({
    id: "capture",
    events: ["session:ready"],
    timeoutMs: 100,
    handle: async (event) => {
      received.push(event);
    },
  });
  hooks.emit(
    envelope("session:ready", payloads.sessionReady("adapter"), {
      turnId: "turn_1",
      runId: "run_1",
      taskId: "task_1",
    })
  );
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(received[0].turnId, "turn_1");
  assert.equal(received[0].runId, "run_1");
  assert.equal(received[0].taskId, "task_1");
  assert.equal(
    (received[0].payload as Record<string, unknown>).adapterId,
    ""
  );
});

test("payload values are read once before validation and copy", async () => {
  let reads = 0;
  const payload: Record<string, unknown> = {
    messageCount: 1,
    toolCount: 0,
    maxOutputTokens: 100,
  };
  Object.defineProperty(payload, "model", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? "model-a" : "should-never-be-used";
    },
  });

  const received: HookEnvelope[] = [];
  const hooks = createHookManager();
  hooks.register({
    id: "capture",
    events: ["model:before"],
    timeoutMs: 100,
    handle: async (event) => {
      received.push(event);
    },
  });
  assert.equal(hooks.emit(envelope("model:before", payload)).accepted, true);
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(reads, 1);
  assert.equal(
    (received[0].payload as Record<string, unknown>).model,
    "model-a"
  );
});

test("a rejection with throwing code and name getters is isolated", async () => {
  const diagnostics: HookDiagnostic[] = [];
  const hooks = createHookManager({
    onError: (item) => diagnostics.push(item),
  });
  const thrown = new Proxy(new Error("failure"), {
    get(target, property, receiver) {
      if (property === "code" || property === "name") {
        throw new Error("hostile getter");
      }
      return Reflect.get(target, property, receiver);
    },
  });
  hooks.register({
    id: "hostile",
    events: ["tool:batch_after"],
    timeoutMs: 100,
    handle: async () => {
      throw thrown;
    },
  });

  hooks.emit(envelope("tool:batch_after", payloads.toolBatchAfter()));
  const report = await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(report.failed, 1);
  assert.equal(report.pending, 0);
  assert.equal(diagnostics[0]?.errorCode, "hook_error");
});

test("envelope header fields are read once and delivered frozen", async () => {
  let reads = 0;
  const event = envelope("model:before", payloads.modelBefore());
  Object.defineProperty(event, "eventId", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? "evt_header" : { smuggled: true };
    },
  });

  const received: HookEnvelope[] = [];
  const hooks = createHookManager();
  hooks.register({
    id: "capture",
    events: ["model:before"],
    timeoutMs: 100,
    handle: async (item) => {
      received.push(item);
    },
  });
  assert.equal(hooks.emit(event).accepted, true);
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(reads, 1);
  assert.equal(received[0].eventId, "evt_header");
  assert.equal(Object.isFrozen(received[0]), true);

  const bad = envelope("model:before", payloads.modelBefore());
  Object.defineProperty(bad, "eventId", {
    enumerable: true,
    get() {
      return { smuggled: true };
    },
  });
  assert.deepEqual(hooks.emit(bad), {
    accepted: false,
    reason: "invalid_event",
  });
});

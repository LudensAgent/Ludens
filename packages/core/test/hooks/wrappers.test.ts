import assert from "node:assert/strict";
import test from "node:test";

import type {
  CompactionRequest,
  CompactionResult,
  ContextBuildRequest,
  ContextBuildResult,
  ContextEngine,
} from "@ludensagent/core/context/types.ts";
import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import type {
  EventDecision,
  EventProcessResult,
  MindEvent,
  MindEventContext,
  PublishResult,
  WakeupResult,
} from "@ludensagent/core/events/types.ts";
import {
  observeSessionReady,
  wrapContextEngine,
  wrapEventManager,
  wrapModelProvider,
  wrapToolDispatcher,
} from "@ludensagent/core/hooks/wrappers.ts";
import { createHookManager } from "@ludensagent/core/hooks/manager.ts";
import { HOOK_EVENT_NAMES } from "@ludensagent/core/hooks/types.ts";
import type {
  HookEnvelope,
  HookManager,
} from "@ludensagent/core/hooks/types.ts";
import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import type { MetricsCollector } from "@ludensagent/core/metrics/types.ts";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import type { ToolCall, ToolResult } from "@ludensagent/core/protocol/message.ts";
import type { ToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolContext } from "@ludensagent/core/tools/types.ts";

function ids(): (prefix: string) => string {
  let count = 0;
  return (prefix) => `${prefix}_${++count}`;
}

function makeRequest(
  requestId = "mc_1",
  sessionId = "ses_1"
): ModelRequest {
  return {
    requestId,
    model: "model-a",
    messages: [],
    tools: [],
    maxOutputTokens: 128,
    metadata: { sessionId, turnId: "turn_1", runId: "run_1" },
  };
}

function makeResponse(
  usage?: ModelResponse["usage"]
): ModelResponse {
  return {
    content: "ok",
    finishReason: "stop",
    ...(usage === undefined ? {} : { usage }),
    metadata: { providerId: "fake", model: "model-a" },
  };
}

function toolContext(): ToolContext {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    signal: new AbortController().signal,
  };
}

async function captureContext(): Promise<{
  hooks: ReturnType<typeof createHookManager>;
  metrics: ReturnType<typeof createMetricsCollector>;
  received: HookEnvelope[];
}> {
  const received: HookEnvelope[] = [];
  const hooks = createHookManager();
  hooks.register({
    id: "capture",
    events: HOOK_EVENT_NAMES,
    timeoutMs: 1_000,
    handle: async (event) => {
      received.push(event);
    },
  });
  const metrics = createMetricsCollector({ clock: () => 0 });
  return { hooks, metrics, received };
}

test("model wrapper measures the round trip and preserves the response", async () => {
  const { hooks, metrics, received } = await captureContext();
  let monotonic = 0;
  const response = makeResponse({
    inputTokens: 1,
    outputTokens: 2,
    totalTokens: 3,
  });
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      monotonic += 7;
      return response;
    },
  };
  const wrapped = wrapModelProvider(provider, {
    hooks,
    metrics,
    clock: () => 1_000,
    monotonicNow: () => monotonic,
    generateId: ids(),
  });

  const result = await wrapped.generate(makeRequest(), undefined);
  assert.equal(result, response);
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  assert.deepEqual(
    received.map((event) => event.event),
    ["model:before", "model:after"]
  );
  assert.equal(received[0].sessionId, "ses_1");
  assert.equal(received[0].turnId, "turn_1");
  assert.equal(received[0].runId, "run_1");
  const after = received[1].payload as Record<string, unknown>;
  assert.equal(after.providerId, "fake");
  assert.equal(after.durationMs, 7);
  assert.deepEqual(after.outcome, {
    outcome: "success",
    value: {
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    },
  });

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.usage.totalCalls, 1);
  assert.equal(snapshot.usage.callsWithUsage, 1);
  assert.equal(snapshot.byKind.model.duration.totalMs, 7);
});

test("missing provider usage remains missing, not zero-cost", async () => {
  const { hooks, metrics } = await captureContext();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  const wrapped = wrapModelProvider(provider, { hooks, metrics });
  await wrapped.generate(makeRequest());
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.usage.callsWithoutUsage, 1);
  assert.equal(snapshot.usage.callsWithUsage, 0);
  assert.equal(snapshot.usage.reportedInputTokens, 0);
  assert.equal(snapshot.usage.totalCalls, 1);
});

test("model errors and cancellation are preserved and classified", async () => {
  const cases: Array<{
    name: string;
    error: Error;
    aborted: boolean;
    expectedOutcome: "error" | "cancelled";
    expectedCode: string;
  }> = [
    {
      name: "provider error",
      error: Object.assign(new Error("down"), { code: "provider_down" }),
      aborted: false,
      expectedOutcome: "error",
      expectedCode: "provider_down",
    },
    {
      name: "abort error",
      error: Object.assign(new Error("aborted"), { name: "AbortError" }),
      aborted: false,
      expectedOutcome: "cancelled",
      expectedCode: "aborted",
    },
    {
      name: "aborted signal",
      error: new Error("stopped"),
      aborted: true,
      expectedOutcome: "cancelled",
      expectedCode: "aborted",
    },
  ];

  for (const item of cases) {
    const { hooks, metrics, received } = await captureContext();
    const provider: ModelProvider = {
      id: "fake",
      async generate() {
        throw item.error;
      },
    };
    const wrapped = wrapModelProvider(provider, {
      hooks,
      metrics,
      generateId: ids(),
    });
    const controller = new AbortController();
    if (item.aborted) {
      controller.abort();
    }
    await assert.rejects(wrapped.generate(makeRequest(), controller.signal), (error) => {
      assert.equal(error, item.error, item.name);
      return true;
    });
    await hooks.flush({ deadlineAt: Date.now() + 1_000 });
    const after = received.find((event) => event.event === "model:after");
    assert.notEqual(after, undefined, item.name);
    const payload = after!.payload as Record<string, unknown>;
    assert.equal(payload.providerId, "fake", item.name);
    const outcome = payload.outcome as Record<string, unknown>;
    assert.equal(outcome.outcome, item.expectedOutcome, item.name);
    assert.equal(
      item.expectedOutcome === "cancelled"
        ? outcome.reasonCode
        : outcome.errorCode,
      item.expectedCode,
      item.name
    );
    assert.equal(
      (outcome as Record<string, unknown>).value,
      undefined,
      item.name
    );
    assert.equal(
      metrics.snapshot().byKind.model.outcomes[item.expectedOutcome],
      1,
      item.name
    );
  }
});

test("tool wrapper records one batch duration and preserves calls/results", async () => {
  const { hooks, metrics, received } = await captureContext();
  let monotonic = 0;
  const calls: ToolCall[] = [
    { id: "c1", name: "alpha", arguments: {} },
    { id: "c2", name: "beta", arguments: {} },
  ];
  const results: ToolResult[] = [
    { callId: "c1", status: "completed", content: "ok" },
    { callId: "c2", status: "failed", content: "no" },
  ];
  const snapshotArg = { marker: "snapshot" } as never;
  let seenCalls: ToolCall[] | undefined;
  let seenTools: unknown;
  const dispatcher: ToolDispatcher = {
    async dispatch(receivedCalls, _context, tools) {
      seenCalls = receivedCalls;
      seenTools = tools;
      monotonic += 9;
      return results;
    },
  };
  const wrapped = wrapToolDispatcher(dispatcher, {
    hooks,
    metrics,
    monotonicNow: () => monotonic,
    generateId: ids(),
  });

  const returned = await wrapped.dispatch(calls, toolContext(), snapshotArg);
  assert.equal(returned, results);
  assert.equal(seenCalls, calls);
  assert.equal(seenTools, snapshotArg);
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  assert.deepEqual(
    received.map((event) => event.event),
    ["tool:batch_before", "tool:batch_after"]
  );
  const after = received[1].payload as Record<string, unknown>;
  assert.equal(after.durationMs, 9);
  assert.deepEqual(after.statusCounts, {
    completed: 1,
    running: 0,
    failed: 1,
    cancelled: 0,
  });
  assert.equal("actionSummary" in after, false);

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.byKind.tool_batch.calls, 1);
  assert.equal(snapshot.byKind.tool_batch.duration.totalMs, 9);
  assert.deepEqual(snapshot.byKind.tool_batch.counts, {
    requested: 2,
    rejected: 0,
    executed: 2,
    completed: 1,
    running: 0,
    failed: 1,
    cancelled: 0,
  });
  assert.equal(snapshot.byKind.tool_handler.calls, 0);
});

test("a throwing dispatcher is rethrown and measured once", async () => {
  const { hooks, metrics, received } = await captureContext();
  const error = new Error("dispatch failed");
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      throw error;
    },
  };
  const wrapped = wrapToolDispatcher(dispatcher, {
    hooks,
    metrics,
    generateId: ids(),
  });
  await assert.rejects(
    wrapped.dispatch(
      [{ id: "c1", name: "alpha", arguments: {} }],
      toolContext()
    ),
    (thrown) => {
      assert.equal(thrown, error);
      return true;
    }
  );
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.deepEqual(
    received.map((event) => event.event),
    ["tool:batch_before"]
  );
  assert.equal(metrics.snapshot().byKind.tool_batch.outcomes.error, 1);
  assert.deepEqual(metrics.snapshot().byKind.tool_batch.counts, {
    requested: 1,
  });
});

function buildResult(): ContextBuildResult {
  const request = makeRequest("mc_1");
  return {
    request,
    breakdown: {
      system: 1,
      runtime: 0,
      dynamic: 0,
      history: 0,
      tools: 0,
      total: 10,
      budget: 100,
    },
    documentRefs: [],
    selectedEntryIds: ["entry_1", "entry_2"],
    droppedEntryIds: ["entry_3"],
    trimmedMessageIds: [],
    unavailableSources: [],
    retrievalDiagnostics: [
      {
        source: "knowledge",
        completeness: "partial",
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated: true,
        issues: [],
      },
    ],
    trace: {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      modelCallId: "mc_1",
      profileMode: "fast",
      activeContextVersion: 0,
      transcriptAnchor: 0,
      budget: { maxInputTokens: 100, maxOutputTokens: 50 },
      breakdown: {
        system: 1,
        runtime: 0,
        dynamic: 0,
        history: 0,
        tools: 0,
        total: 10,
        budget: 100,
      },
      projection: {
        entries: 2,
        applied: 1,
        referenceViews: 1,
        distilledViews: 0,
        sourceTokens: 100,
        projectedTokens: 60,
        savedTokens: 40,
      },
      entries: [],
      droppedToolNames: [],
      builtAt: 1,
      durationMs: 5,
    },
  };
}

function buildInput(): ContextBuildRequest {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    modelCallId: "mc_1",
    model: "model-a",
    profile: {
      mode: "fast",
      budget: { maxInputTokens: 100, maxOutputTokens: 50 },
      maxHistoryMessages: 4,
      maxDynamicEntries: 2,
      retrieval: "minimal",
    },
    trigger: { type: "user_input", content: "hello" },
    focus: {},
    tools: [],
  };
}

function compactResult(): CompactionResult {
  return {
    checkpointId: "ckpt_1",
    removedMessageIds: ["m1", "m2"],
    summaryMessageId: "m3",
    preservedReferences: [],
    tokensBefore: 100,
    tokensAfter: 50,
  };
}

test("context wrapper reports build and compaction facts and errors", async () => {
  const { hooks, metrics, received } = await captureContext();
  let monotonic = 0;
  const engine: ContextEngine = {
    async buildRequest() {
      monotonic += 4;
      return buildResult();
    },
    async compact() {
      monotonic += 6;
      return compactResult();
    },
    async validate() {
      return { valid: true, issues: [] };
    },
  };
  const wrapped = wrapContextEngine(engine, {
    hooks,
    metrics,
    monotonicNow: () => monotonic,
    generateId: ids(),
  });

  const built = await wrapped.buildRequest(buildInput());
  assert.equal(built.breakdown.total, 10);
  assert.deepEqual(built.selectedEntryIds, ["entry_1", "entry_2"]);
  const compacted = await wrapped.compact({
    sessionId: "ses_1",
    reason: "budget",
    targetTokens: 50,
    focus: {},
  });
  assert.deepEqual(compacted, compactResult());
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  assert.deepEqual(
    received.map((event) => event.event),
    ["context:build_after", "context:before_compact", "context:after_compact"]
  );
  const buildPayload = received[0].payload as Record<string, unknown>;
  const buildOutcome = buildPayload.outcome as Record<string, unknown>;
  const buildValue = buildOutcome.value as Record<string, unknown>;
  assert.equal(buildValue.estimatedInputTokens, 10);
  assert.equal(buildValue.truncated, true);
  assert.equal(buildValue.selectedEntryCount, 2);

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.byKind.context_build.calls, 1);
  assert.equal(snapshot.byKind.context_build.estimatedInputTokensTotal, 10);
  assert.equal(snapshot.byKind.context_build.truncatedCount, 1);
  assert.equal(snapshot.byKind.context_build.partialCount, 1);
  assert.equal(snapshot.byKind.context_build.counts?.unavailableSources, 0);
  assert.equal(snapshot.byKind.context_build.counts?.projectionEntries, 2);
  assert.equal(snapshot.byKind.context_build.counts?.projectedResults, 1);
  assert.equal(
    snapshot.byKind.context_build.counts?.estimatedProjectionSavedTokens,
    40
  );
  assert.equal(snapshot.byKind.compaction.calls, 1);
  assert.deepEqual(snapshot.byKind.compaction.counts, {
    removedMessages: 2,
  });
});

test("context wrapper records fresh and reused retrieval snapshots", async () => {
  const { hooks, metrics } = await captureContext();
  const statuses: Array<"fresh" | "reused"> = ["fresh", "reused"];
  const engine: ContextEngine = {
    async buildRequest() {
      const base = buildResult();
      const status = statuses.shift();
      return {
        ...base,
        trace: {
          ...base.trace,
          ...(status === undefined
            ? {}
            : { retrievalSnapshotStatus: status }),
        },
      };
    },
    async compact() {
      return compactResult();
    },
    async validate() {
      return { valid: true, issues: [] };
    },
  };
  const wrapped = wrapContextEngine(engine, {
    hooks,
    metrics,
    monotonicNow: () => 100,
    generateId: ids(),
  });
  await wrapped.buildRequest(buildInput());
  await wrapped.buildRequest({ ...buildInput(), modelCallId: "mc_2" });
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  const counts = metrics.snapshot().byKind.context_build.counts;
  assert.equal(counts?.retrievalFresh, 1);
  assert.equal(counts?.retrievalReused, 1);
});

test("context failures keep the original error and omit success values", async () => {
  const { hooks, metrics, received } = await captureContext();
  const error = Object.assign(new Error("compact failed"), {
    code: "compaction_failed",
  });
  const engine: ContextEngine = {
    async buildRequest() {
      throw error;
    },
    async compact() {
      throw error;
    },
    async validate() {
      return { valid: true, issues: [] };
    },
  };
  const wrapped = wrapContextEngine(engine, {
    hooks,
    metrics,
    generateId: ids(),
  });

  await assert.rejects(wrapped.buildRequest(buildInput()), (thrown) => {
    assert.equal(thrown, error);
    return true;
  });
  await assert.rejects(
    wrapped.compact({
      sessionId: "ses_1",
      reason: "budget",
      targetTokens: 50,
      focus: {},
    }),
    (thrown) => {
      assert.equal(thrown, error);
      return true;
    }
  );
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  const afterBuild = received.find(
    (event) => event.event === "context:build_after"
  )!;
  const buildOutcome = (afterBuild.payload as Record<string, unknown>)
    .outcome as Record<string, unknown>;
  assert.equal(buildOutcome.outcome, "error");
  assert.equal(buildOutcome.errorCode, "compaction_failed");
  assert.equal(buildOutcome.value, undefined);

  const afterCompact = received.find(
    (event) => event.event === "context:after_compact"
  )!;
  const compactOutcome = (afterCompact.payload as Record<string, unknown>)
    .outcome as Record<string, unknown>;
  assert.equal(compactOutcome.outcome, "error");
  assert.equal(compactOutcome.checkpointId, undefined);

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.byKind.context_build.outcomes.error, 1);
  assert.equal(snapshot.byKind.compaction.outcomes.error, 1);
  assert.equal(snapshot.byKind.compaction.counts, undefined);
});

function eventDecision(): EventDecision {
  return {
    wakeup: true,
    handling: "deliberate_wakeup",
    urgency: "high",
    interruptCurrentRun: false,
    deferred: false,
    eventIds: ["e1"],
    reason: "test",
  };
}

function mindEvent(): MindEvent {
  return {
    id: "e1",
    sessionId: "ses_1",
    source: "test",
    category: "test",
    type: "test",
    urgency: "normal",
    summary: "event",
    payload: {},
    createdAt: 1,
  };
}

function eventContext(): MindEventContext {
  return {
    sessionId: "ses_1",
    now: 1,
    sessionStatus: "active",
    activeTurnId: "turn_1",
    activeRunId: "run_1",
  };
}

test("event wrapper observes decisions without changing results", async () => {
  const { hooks, received } = await captureContext();
  const decision = eventDecision();
  const result: EventProcessResult = {
    sessionId: "ses_1",
    events: [mindEvent()],
    decision,
    observations: [],
    consumed: true,
    deferred: false,
  };
  let processCalls = 0;
  const publishResult: PublishResult = {
    eventId: "e1",
    accepted: true,
    duplicate: false,
    queueSize: 1,
  };
  const wakeupResult: WakeupResult = {
    sessionId: "ses_1",
    started: true,
  };
  const manager: EventManager = {
    async publish() {
      return publishResult;
    },
    async publishSignal() {
      return publishResult;
    },
    async evaluate() {
      return decision;
    },
    async consume() {
      return [];
    },
    async peekPending() {
      return [];
    },
    async pendingCount() {
      return 0;
    },
    async process() {
      processCalls += 1;
      return result;
    },
    async wakeup() {
      return wakeupResult;
    },
    async clearRateLimitState() {},
    async clearSessionState() {
      return [];
    },
    async dispose() {},
  };
  const wrapped = wrapEventManager(manager, {
    hooks,
    generateId: ids(),
  });

  const returned = await wrapped.process("ses_1", eventContext());
  assert.equal(returned, result);
  assert.equal(processCalls, 1);
  assert.equal(await wrapped.publish(mindEvent()), publishResult);
  assert.deepEqual(await wrapped.clearSessionState("ses_1"), []);
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  assert.equal(received.length, 1);
  assert.equal(received[0].event, "event:decision");
  assert.equal(received[0].turnId, "turn_1");
  assert.equal(received[0].runId, "run_1");
  assert.deepEqual(received[0].payload, {
    eventCount: 1,
    eventIds: ["e1"],
    handling: "deliberate_wakeup",
    urgency: "high",
    wakeup: true,
    deferred: false,
  });
});

test("a null event decision emits no observation", async () => {
  const { hooks, received } = await captureContext();
  const manager = {
    async process() {
      return {
        sessionId: "ses_1",
        events: [],
        decision: null,
        observations: [],
        consumed: false,
        deferred: false,
      } satisfies EventProcessResult;
    },
  } as unknown as EventManager;
  const wrapped = wrapEventManager(manager, { hooks, generateId: ids() });
  await wrapped.process("ses_1", eventContext());
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.deepEqual(received, []);
});

test("session ready is reported only as a fact", async () => {
  const { hooks, received } = await captureContext();
  observeSessionReady(
    {
      session: {
        id: "ses_1",
        worldSessionId: "world_1",
        gameAdapterId: "game_1",
      },
      restored: true,
    },
    { hooks }
  );
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(received.length, 1);
  assert.equal(received[0].event, "session:ready");
  assert.deepEqual(received[0].payload, {
    worldSessionId: "world_1",
    adapterId: "game_1",
    restored: true,
  });
});

test("telemetry wiring failures never change the observed result", async () => {
  const throwingHooks = {
    emit() {
      throw new Error("hook wiring failure");
    },
  } as unknown as HookManager;
  const throwingMetrics = {
    record() {
      throw new Error("metric wiring failure");
    },
  } as unknown as MetricsCollector;
  const response = makeResponse();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return response;
    },
  };
  const wrapped = wrapModelProvider(provider, {
    hooks: throwingHooks,
    metrics: throwingMetrics,
  });
  assert.equal(await wrapped.generate(makeRequest()), response);
});

test("wrapper options are validated", () => {
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  const invalid: Array<{ name: string; options: unknown }> = [
    { name: "non-object", options: null },
    { name: "bad scope", options: { scope: "world" } },
    { name: "bad hooks", options: { hooks: {} } },
    { name: "bad metrics", options: { metrics: {} } },
    { name: "bad owner", options: { ownerSessionId: 1 } },
    { name: "bad clock", options: { clock: 1 } },
    { name: "bad monotonic clock", options: { monotonicNow: 1 } },
    { name: "bad id generator", options: { generateId: 1 } },
    { name: "empty task id", options: { taskId: "" } },
    { name: "bad diagnostic sink", options: { onDiagnostic: 1 } },
    { name: "bad usage sink", options: { onUsage: 1 } },
  ];
  for (const item of invalid) {
    assert.throws(
      () => wrapModelProvider(provider, item.options as never),
      TypeError,
      item.name
    );
  }
});

test("tool wrapper summarizes action dispatches, sequence step units, and rejections", async () => {
  const cases: readonly {
    readonly name: string;
    readonly calls: ToolCall[];
    readonly results: ToolResult[];
    readonly expected: Record<string, number> | undefined;
  }[] = [
    {
      name: "omits actionSummary for read-only batches",
      calls: [{ id: "c1", name: "resource__query", arguments: {} }],
      results: [{ callId: "c1", status: "completed", content: "ok" }],
      expected: undefined,
    },
    {
      name: "counts duplicate skill__execute calls without Set deduplication",
      calls: [
        { id: "c1", name: "skill__execute", arguments: {} },
        { id: "c2", name: "skill__execute", arguments: {} },
        { id: "c3", name: "skill__queue_next", arguments: {} },
      ],
      results: [
        { callId: "c1", status: "completed", content: "ok" },
        { callId: "c2", status: "running", content: "started" },
        { callId: "c3", status: "completed", content: "queued" },
      ],
      expected: { dispatches: 3, units: 3, rejected: 0 },
    },
    {
      name: "counts skill__sequence step units and excludes failed or cancelled calls",
      calls: [
        {
          id: "c1",
          name: "skill__sequence",
          arguments: { steps: [{}, {}, {}, {}, {}, {}] },
        },
        { id: "c2", name: "skill__sequence", arguments: { steps: [] } },
        { id: "c3", name: "skill__execute", arguments: {} },
        { id: "c4", name: "skill__execute", arguments: {} },
      ],
      results: [
        { callId: "c1", status: "running", content: "started" },
        { callId: "c2", status: "completed", content: "fallback 1" },
        { callId: "c3", status: "failed", content: "denied" },
        { callId: "c4", status: "cancelled", content: "aborted" },
      ],
      expected: { dispatches: 4, units: 7, rejected: 1 },
    },
  ];

  for (const testCase of cases) {
    const { hooks, metrics, received } = await captureContext();
    const wrapped = wrapToolDispatcher(
      { async dispatch() { return testCase.results; } },
      { hooks, metrics, generateId: ids() }
    );
    await wrapped.dispatch(testCase.calls, toolContext());
    await hooks.flush({ deadlineAt: Date.now() + 1_000 });
    const after = received[1]?.payload as Record<string, unknown>;
    assert.deepEqual(after.actionSummary, testCase.expected, testCase.name);
  }
});

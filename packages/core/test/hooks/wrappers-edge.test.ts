import assert from "node:assert/strict";
import test from "node:test";

import type {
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
import { createHookManager } from "@ludensagent/core/hooks/manager.ts";
import { HOOK_EVENT_NAMES } from "@ludensagent/core/hooks/types.ts";
import type { HookEnvelope } from "@ludensagent/core/hooks/types.ts";
import {
  observeSessionReady,
  wrapContextEngine,
  wrapEventManager,
  wrapModelProvider,
  wrapToolDispatcher,
} from "@ludensagent/core/hooks/wrappers.ts";
import type { ToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolContext } from "@ludensagent/core/tools/types.ts";
import type { ToolCall, ToolResult } from "@ludensagent/core/protocol/message.ts";
import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";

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

test("wrappers work with only hooks or only metrics", async () => {
  const { hooks, received } = await captureContext();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  const hooksOnly = wrapModelProvider(provider, {
    hooks,
    generateId: ids(),
  });
  assert.equal(hooksOnly.id, "fake");
  await hooksOnly.generate(makeRequest());
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(received.length, 2);

  const metrics = createMetricsCollector();
  const metricsOnly = wrapModelProvider(provider, { metrics });
  await metricsOnly.generate(makeRequest("mc_2"));
  assert.equal(metrics.snapshot().usage.totalCalls, 1);
});

test("model wrapper reports usage to a local observer", async () => {
  const seen: Array<NonNullable<ModelResponse["usage"]>> = [];
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse({
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
      });
    },
  };
  const wrapped = wrapModelProvider(provider, {
    onUsage: ({ usage }) => seen.push(usage),
  });
  await wrapped.generate(makeRequest());
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.inputTokens, 100);

  let called = 0;
  const bare: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  await wrapModelProvider(bare, {
    onUsage: () => {
      called += 1;
    },
  }).generate(makeRequest("mc_2"));
  assert.equal(called, 0);

  const capable: ModelProvider = {
    id: "fake",
    capabilities: { promptCacheKey: true },
    async generate() {
      return makeResponse();
    },
  };
  assert.deepEqual(wrapModelProvider(capable, {}).capabilities, {
    promptCacheKey: true,
  });
});

test("model metadata without a session passes through unobserved", async () => {
  const { hooks, metrics, received } = await captureContext();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  const wrapped = wrapModelProvider(provider, { hooks, metrics });
  const request: ModelRequest = {
    requestId: "mc_1",
    model: "model-a",
    messages: [],
    tools: [],
    maxOutputTokens: 8,
  };
  const response = await wrapped.generate(request);
  assert.equal(response.finishReason, "stop");
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.deepEqual(received, []);
  assert.equal(metrics.snapshot().usage.totalCalls, 0);
});

test("hostile error properties fall back to a bounded code", async () => {
  const cases: Array<{ name: string; thrown: unknown; code: string }> = [
    {
      name: "throwing code getter",
      thrown: new Proxy(new Error("boom"), {
        get(target, property, receiver) {
          if (property === "code") {
            throw new Error("hostile code");
          }
          return Reflect.get(target, property, receiver);
        },
      }),
      code: "error",
    },
    {
      name: "non-object error",
      thrown: "plain failure",
      code: "error",
    },
    {
      name: "unsafe error code",
      thrown: Object.assign(new Error("boom"), {
        code: "not a code!",
        name: "bad name!",
      }),
      code: "error",
    },
  ];
  for (const item of cases) {
    const { hooks, metrics, received } = await captureContext();
    const provider: ModelProvider = {
      id: "fake",
      async generate() {
        throw item.thrown;
      },
    };
    const wrapped = wrapModelProvider(provider, {
      hooks,
      metrics,
      generateId: ids(),
    });
    await assert.rejects(wrapped.generate(makeRequest()), (thrown) => {
      assert.equal(thrown, item.thrown, item.name);
      return true;
    });
    await hooks.flush({ deadlineAt: Date.now() + 1_000 });
    const after = received.find((event) => event.event === "model:after")!;
    const outcome = (after.payload as Record<string, unknown>)
      .outcome as Record<string, unknown>;
    assert.equal(outcome.errorCode, item.code, item.name);
  }
});

test("subagent scope attributes the parent owner and task", async () => {
  const { hooks, metrics, received } = await captureContext();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse({
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      });
    },
  };
  const wrapped = wrapModelProvider(provider, {
    hooks,
    metrics,
    scope: "subagent",
    ownerSessionId: (sessionId) => `owner_${sessionId}`,
    taskId: "task_1",
    generateId: ids(),
  });
  await wrapped.generate(makeRequest("mc_1", "ses_child"));
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(received[0].scope, "subagent");
  assert.equal(received[0].ownerSessionId, "owner_ses_child");
  assert.equal(received[0].sessionId, "ses_child");
  assert.equal(received[0].taskId, "task_1");
  assert.equal(metrics.snapshot().usage.totalCalls, 1);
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
    selectedEntryIds: ["entry_1"],
    droppedEntryIds: ["entry_3"],
    trimmedMessageIds: [],
    unavailableSources: [],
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
      entries: [],
      droppedToolNames: [],
      builtAt: 1,
      durationMs: 5,
    },
  };
}

function buildInput(modelCallId = "mc_1") {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    modelCallId,
    model: "model-a",
    profile: {
      mode: "fast" as const,
      budget: { maxInputTokens: 100, maxOutputTokens: 50 },
      maxHistoryMessages: 4,
      maxDynamicEntries: 2,
      retrieval: "minimal" as const,
    },
    trigger: { type: "user_input" as const, content: "hello" },
    focus: {},
    tools: [],
  };
}

test("context build truncation branches and validate pass-through", async () => {
  const { hooks, metrics } = await captureContext();
  const diagnostic = (truncated: boolean) => ({
    source: "knowledge" as const,
    completeness: "partial" as const,
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated,
    issues: [],
  });
  const variants = [
    {
      ...buildResult(),
      trimmedMessageIds: ["m1"],
      droppedEntryIds: [],
      retrievalDiagnostics: undefined,
    },
    {
      ...buildResult(),
      trimmedMessageIds: [],
      droppedEntryIds: [],
      retrievalDiagnostics: [diagnostic(true)],
    },
    {
      ...buildResult(),
      trimmedMessageIds: [],
      droppedEntryIds: [],
      retrievalDiagnostics: [diagnostic(false)],
    },
    {
      ...buildResult(),
      trimmedMessageIds: [],
      droppedEntryIds: [],
      retrievalDiagnostics: undefined,
    },
  ];
  let index = 0;
  let validated = 0;
  const engine: ContextEngine = {
    async buildRequest() {
      return variants[index++] ?? variants[1];
    },
    async compact() {
      throw new Error("unused");
    },
    async validate() {
      validated += 1;
      return { valid: true, issues: [] };
    },
  };
  const wrapped = wrapContextEngine(engine, {
    hooks,
    metrics,
    generateId: ids(),
  });
  const first = await wrapped.buildRequest(buildInput("mc_1"));
  const second = await wrapped.buildRequest(buildInput("mc_2"));
  const third = await wrapped.buildRequest(buildInput("mc_3"));
  const fourth = await wrapped.buildRequest(buildInput("mc_4"));
  assert.equal(first.trimmedMessageIds.length, 1);
  assert.equal(second.trimmedMessageIds.length, 0);
  assert.deepEqual(third.retrievalDiagnostics, [diagnostic(false)]);
  assert.equal(fourth.retrievalDiagnostics, undefined);
  assert.deepEqual(
    await wrapped.validate({ sessionId: "ses_1", request: makeRequest() }),
    { valid: true, issues: [] }
  );
  assert.equal(validated, 1);
  assert.equal(metrics.snapshot().byKind.context_build.truncatedCount, 2);
  assert.equal(metrics.snapshot().byKind.context_build.partialCount, 2);
});

test("context build cache attribution reaches the hook payload", async () => {
  const { hooks, metrics, received } = await captureContext();
  const base = buildResult();
  const engine: ContextEngine = {
    async buildRequest() {
      return {
        ...base,
        trace: {
          ...base.trace,
          cache: {
            segments: {
              model: "model_hash",
              system1: "system_hash",
              tools: "tools_hash",
              toolNames: [],
              history: [],
            },
            previous: {
              commonPrefixTokens: 40,
              commonPrefixBytes: 160,
              commonPrefixMessages: 2,
              firstDivergent: "history",
              firstDivergentHistoryIndex: 1,
            },
            cacheablePrefixTokens: 40,
            cacheablePrefixBytes: 160,
            totalTokens: 50,
            cacheablePrefixRatio: 0.8,
          },
          history: {
            firstMessageId: "msg_first",
            firstTranscriptSequence: 3,
            messageCount: 4,
            trimmedMessageCount: 1,
            trimReasons: [{ reason: "over_limit", messageCount: 1 }],
          },
        },
      };
    },
    async compact() {
      throw new Error("unused");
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
  await wrapped.buildRequest(buildInput("mc_cache"));
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  const buildAfter = received.find(
    (event) => event.event === "context:build_after"
  );
  assert.ok(buildAfter !== undefined);
  assert.deepEqual(buildAfter.payload.outcome, {
    outcome: "success",
    value: {
      modelCallId: "mc_cache",
      selectedEntryCount: 1,
      documentRefCount: 0,
      estimatedInputTokens: 10,
      estimatedCacheablePrefixTokens: 40,
      cacheBreak: "history",
      cacheBreakIndex: 1,
      history: {
        firstMessageId: "msg_first",
        firstTranscriptSequence: 3,
        messageCount: 4,
        trimmedMessageCount: 1,
        trimReasons: [{ reason: "over_limit", messageCount: 1 }],
      },
      truncated: true,
    },
  });
  assert.equal(
    metrics.snapshot().byKind.context_build.counts
      ?.estimatedCacheablePrefixTokens,
    40
  );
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
  return { sessionId: "ses_1", now: 1, sessionStatus: "active" };
}

test("event wrapper delegates every other method", async () => {
  const { hooks } = await captureContext();
  const decision = eventDecision();
  const publishResult: PublishResult = {
    eventId: "e1",
    accepted: true,
    duplicate: false,
    queueSize: 0,
  };
  const calls: string[] = [];
  const manager = {
    async publish() {
      calls.push("publish");
      return publishResult;
    },
    async publishSignal() {
      calls.push("publishSignal");
      return publishResult;
    },
    async evaluate() {
      calls.push("evaluate");
      return decision;
    },
    async consume() {
      calls.push("consume");
      return [];
    },
    async process() {
      calls.push("process");
      return {
        sessionId: "ses_1",
        events: [mindEvent()],
        decision,
        observations: [],
        consumed: true,
        deferred: false,
      } satisfies EventProcessResult;
    },
    async wakeup() {
      calls.push("wakeup");
      return { sessionId: "ses_1", started: true } satisfies WakeupResult;
    },
    async clearRateLimitState() {
      calls.push("clearRateLimitState");
    },
    async clearSessionState() {
      calls.push("clearSessionState");
      return [];
    },
    async dispose() {
      calls.push("dispose");
    },
  } as unknown as EventManager;
  const wrapped = wrapEventManager(manager, { hooks, generateId: ids() });

  await wrapped.publish(mindEvent());
  await wrapped.publishSignal({
    id: "s1",
    sessionId: "ses_1",
    gameId: "g",
    source: "test",
    category: "c",
    type: "t",
    urgency: "normal",
    summary: "s",
    timestamp: 1,
    payload: {},
  });
  await wrapped.evaluate([], eventContext());
  await wrapped.consume("ses_1");
  await wrapped.process("ses_1", eventContext());
  await wrapped.wakeup("ses_1", [], decision);
  await wrapped.clearRateLimitState("ses_1");
  await wrapped.clearSessionState("ses_1");
  await wrapped.dispose();
  assert.deepEqual(calls, [
    "publish",
    "publishSignal",
    "evaluate",
    "consume",
    "process",
    "wakeup",
    "clearRateLimitState",
    "clearSessionState",
    "dispose",
  ]);
});

test("session ready without an adapter omits the optional field", async () => {
  const { hooks, received } = await captureContext();
  observeSessionReady(
    {
      session: { id: "ses_1", worldSessionId: "world_1" },
      restored: false,
    },
    { hooks }
  );
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.deepEqual(received[0].payload, {
    worldSessionId: "world_1",
    restored: false,
  });
});

test("model cache usage and missing optional metadata are reported honestly", async () => {
  const { hooks, metrics, received } = await captureContext();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse({
        inputTokens: 10,
        outputTokens: 2,
        totalTokens: 12,
        cacheReadTokens: 4,
        cacheMissTokens: 6,
        cacheWriteTokens: 5,
        reasoningTokens: 3,
      });
    },
  };
  const wrapped = wrapModelProvider(provider, {
    hooks,
    metrics,
    generateId: ids(),
  });
  const request: ModelRequest = {
    requestId: "mc_1",
    model: "model-a",
    messages: [],
    tools: [],
    maxOutputTokens: 8,
    metadata: { sessionId: "ses_1" },
  };
  await wrapped.generate(request);
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.equal(received[0].turnId, undefined);
  assert.equal(received[0].runId, undefined);
  const modelAfter = received.find((event) => event.event === "model:after");
  assert.ok(modelAfter !== undefined);
  assert.equal(modelAfter.payload.providerId, "fake");
  assert.deepEqual(
    modelAfter.payload.outcome,
    {
      outcome: "success",
      value: {
        finishReason: "stop",
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
          cacheReadTokens: 4,
          cacheMissTokens: 6,
          cacheWriteTokens: 5,
          reasoningTokens: 3,
        },
      },
    },
    "cache miss, write, and reasoning tokens are preserved on the hook payload"
  );
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.usage.callsWithCacheUsage, 1);
  assert.equal(snapshot.usage.reportedCacheReadTokens, 4);
  assert.equal(snapshot.usage.callsWithCacheMissUsage, 1);
  assert.equal(snapshot.usage.reportedCacheMissTokens, 6);
  assert.equal(snapshot.usage.callsWithCacheWriteUsage, 1);
  assert.equal(snapshot.usage.reportedCacheWriteTokens, 5);

  // Fallback to provider.id when response metadata omits providerId, and omit when both are empty.
  for (const [label, providerId, responseProviderId, expected] of [
    ["falls back to provider.id", "fallback-provider", "", "fallback-provider"],
    ["omits empty providerId", "", "", undefined],
  ] as const) {
    const cap = await captureContext();
    const wrappedFallback = wrapModelProvider(
      {
        id: providerId,
        async generate() {
          return {
            content: "ok",
            finishReason: "stop",
            metadata: { providerId: responseProviderId, model: "model-a" },
          };
        },
      },
      { hooks: cap.hooks, metrics: cap.metrics, generateId: ids() }
    );
    await wrappedFallback.generate(request);
    await cap.hooks.flush({ deadlineAt: Date.now() + 1_000 });
    const after = cap.received.find((event) => event.event === "model:after");
    assert.equal(after?.payload.providerId, expected, label);
  }
});

test("context cancellation and compaction turn ids are classified", async () => {
  const { hooks, metrics, received } = await captureContext();
  const abort = Object.assign(new Error("stopped"), {
    name: "AbortError",
  });
  let builds = 0;
  const compacted = {
    checkpointId: "ckpt_1",
    removedMessageIds: [],
    summaryMessageId: "m2",
    preservedReferences: [],
    tokensBefore: 10,
    tokensAfter: 5,
  };
  let compactions = 0;
  const engine: ContextEngine = {
    async buildRequest() {
      builds += 1;
      if (builds === 1) {
        throw abort;
      }
      return buildResult();
    },
    async compact() {
      compactions += 1;
      if (compactions === 1) {
        return compacted;
      }
      throw abort;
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
  await assert.rejects(wrapped.buildRequest(buildInput("mc_a")));
  await wrapped.buildRequest(buildInput("mc_b"));

  const turnInput = {
    sessionId: "ses_1",
    turnId: "turn_1",
    reason: "budget" as const,
    targetTokens: 5,
    focus: {},
  };
  assert.deepEqual(await wrapped.compact(turnInput), compacted);
  await assert.rejects(
    wrapped.compact({ ...turnInput, reason: "manual", targetTokens: 6 })
  );
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });

  const buildOutcomes = received
    .filter((event) => event.event === "context:build_after")
    .map(
      (event) =>
        (event.payload as Record<string, unknown>).outcome as Record<
          string,
          unknown
        >
    );
  assert.equal(buildOutcomes[0].outcome, "cancelled");
  assert.equal(buildOutcomes[0].reasonCode, "aborted");
  assert.equal(buildOutcomes[1].outcome, "success");

  const compactOutcomes = received
    .filter((event) => event.event === "context:after_compact")
    .map(
      (event) =>
        (event.payload as Record<string, unknown>).outcome as Record<
          string,
          unknown
        >
    );
  assert.equal(compactOutcomes[0].outcome, "success");
  assert.equal(compactOutcomes[1].outcome, "cancelled");

  const snapshot = metrics.snapshot();
  assert.equal(snapshot.byKind.context_build.outcomes.cancelled, 1);
  assert.equal(snapshot.byKind.context_build.outcomes.success, 1);
  assert.equal(snapshot.byKind.compaction.outcomes.cancelled, 1);
  assert.equal(snapshot.byKind.compaction.outcomes.success, 1);
});

test("double-installed wrappers record one fact and report a duplicate", async () => {
  const diagnostics: string[] = [];
  const metrics = createMetricsCollector({
    onDiagnostic: (item) => diagnostics.push(item.kind),
  });
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  const wrappedProvider = wrapModelProvider(
    wrapModelProvider(provider, { metrics }),
    { metrics }
  );
  await wrappedProvider.generate(makeRequest("mc_1"));
  assert.equal(metrics.snapshot().usage.totalCalls, 1);

  const toolContext: ToolContext = {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    signal: new AbortController().signal,
  };
  const calls: ToolCall[] = [
    { id: "c1", name: "alpha", arguments: {} },
    { id: "c2", name: "beta", arguments: {} },
  ];
  const results: ToolResult[] = [
    { callId: "c1", status: "completed", content: "ok" },
    { callId: "c2", status: "failed", content: "no" },
  ];
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      return results;
    },
  };
  const wrappedDispatcher = wrapToolDispatcher(
    wrapToolDispatcher(dispatcher, { metrics }),
    { metrics }
  );
  await wrappedDispatcher.dispatch(calls, toolContext);
  assert.equal(metrics.snapshot().byKind.tool_batch.calls, 1);

  const engine: ContextEngine = {
    async buildRequest() {
      return buildResult();
    },
    async compact() {
      throw new Error("unused");
    },
    async validate() {
      return { valid: true, issues: [] };
    },
  };
  const wrappedEngine = wrapContextEngine(
    wrapContextEngine(engine, { metrics }),
    { metrics }
  );
  await wrappedEngine.buildRequest(buildInput("mc_1"));
  assert.equal(metrics.snapshot().byKind.context_build.calls, 1);
  assert.equal(metrics.snapshot().totals.duplicates, 3);
  assert.deepEqual(diagnostics, [
    "duplicate",
    "duplicate",
    "duplicate",
  ]);
});

test("terminal finish reasons are not all counted as success", async () => {
  const cases: Array<{
    finishReason: ModelResponse["finishReason"];
    outcome: "success" | "error" | "rejected";
  }> = [
    { finishReason: "content_filter", outcome: "rejected" },
    { finishReason: "error", outcome: "error" },
    { finishReason: "stop", outcome: "success" },
  ];
  for (const item of cases) {
    const { hooks, metrics, received } = await captureContext();
    const provider: ModelProvider = {
      id: "fake",
      async generate() {
        return {
          ...makeResponse(),
          finishReason: item.finishReason,
        };
      },
    };
    await wrapModelProvider(provider, { hooks, metrics }).generate(
      makeRequest()
    );
    await hooks.flush({ deadlineAt: Date.now() + 1_000 });
    assert.equal(
      metrics.snapshot().byKind.model.outcomes[item.outcome],
      1,
      item.finishReason
    );
    const after = received.find((event) => event.event === "model:after")!;
    const outcome = (after.payload as Record<string, unknown>)
      .outcome as Record<string, unknown>;
    assert.equal(outcome.outcome, "success");
    assert.equal(
      (outcome.value as Record<string, unknown>).finishReason,
      item.finishReason
    );
  }
});

test("tool rejection reasons are recorded separately from handler timing", async () => {
  const { hooks, metrics } = await captureContext();
  const results: ToolResult[] = [
    {
      callId: "c1",
      status: "failed",
      content: "unknown",
      metadata: { errorCode: "unknown_tool" },
    },
    {
      callId: "c2",
      status: "failed",
      content: "denied",
      metadata: { errorCode: "permission_denied" },
    },
  ];
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      return results;
    },
  };
  const wrapped = wrapToolDispatcher(dispatcher, { hooks, metrics });
  await wrapped.dispatch(
    [
      { id: "c1", name: "missing", arguments: {} },
      { id: "c2", name: "private", arguments: {} },
    ],
    {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      signal: new AbortController().signal,
    }
  );
  const counts = metrics.snapshot().byKind.tool_batch.counts;
  assert.equal(counts?.reason_unknown_tool, 1);
  assert.equal(counts?.reason_permission_denied, 1);
  assert.equal(counts?.failed, 2);
  assert.equal(counts?.rejected, 2);
  assert.equal(counts?.executed, 0);
  assert.equal(metrics.snapshot().byKind.tool_handler.calls, 0);
});

test("wrapper signals are forwarded unchanged", async () => {
  const { hooks, metrics } = await captureContext();
  const controller = new AbortController();
  let providerSignal: AbortSignal | undefined;
  const provider: ModelProvider = {
    id: "fake",
    async generate(_request, signal) {
      providerSignal = signal;
      return makeResponse();
    },
  };
  await wrapModelProvider(provider, { hooks, metrics }).generate(
    makeRequest(),
    controller.signal
  );
  assert.equal(providerSignal, controller.signal);

  let dispatcherSignal: AbortSignal | undefined;
  const dispatcher: ToolDispatcher = {
    async dispatch(_calls, context) {
      dispatcherSignal = context.signal;
      return [];
    },
  };
  await wrapToolDispatcher(dispatcher, { hooks, metrics }).dispatch(
    [],
    {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      signal: controller.signal,
    }
  );
  assert.equal(dispatcherSignal, controller.signal);

  let engineSignal: AbortSignal | undefined;
  const engine: ContextEngine = {
    async buildRequest(_input, signal) {
      engineSignal = signal;
      return buildResult();
    },
    async compact() {
      throw new Error("unused");
    },
    async validate() {
      return { valid: true, issues: [] };
    },
  };
  await wrapContextEngine(engine, { hooks, metrics }).buildRequest(
    buildInput(),
    controller.signal
  );
  assert.equal(engineSignal, controller.signal);
});

test("throwing telemetry seams cannot block the observed call", async () => {
  const { hooks, metrics } = await captureContext();
  const response = makeResponse();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return response;
    },
  };
  const wrapped = wrapModelProvider(provider, {
    hooks,
    metrics,
    clock: () => {
      throw new Error("clock failure");
    },
    monotonicNow: () => {
      throw new Error("monotonic failure");
    },
    ownerSessionId: () => {
      throw new Error("owner failure");
    },
    generateId: () => {
      throw new Error("id failure");
    },
  });
  assert.equal(await wrapped.generate(makeRequest()), response);

  const bareProvider: ModelProvider = {
    id: "fake",
    async generate() {
      return response;
    },
  };
  const unwrapped = wrapModelProvider(bareProvider, {
    monotonicNow: () => {
      throw new Error("monotonic failure");
    },
  });
  assert.equal(await unwrapped.generate(makeRequest()), response);
});

test("wrappers without telemetry pass straight through", async () => {
  const calls: ToolCall[] = [{ id: "c1", name: "alpha", arguments: {} }];
  const results: ToolResult[] = [
    { callId: "c1", status: "completed", content: "ok" },
  ];
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      return results;
    },
  };
  assert.equal(
    await wrapToolDispatcher(dispatcher).dispatch(calls, {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      signal: new AbortController().signal,
    }),
    results
  );

  const built = buildResult();
  const compacted = {
    checkpointId: "ckpt_1",
    removedMessageIds: [],
    summaryMessageId: "m2",
    preservedReferences: [],
    tokensBefore: 10,
    tokensAfter: 5,
  };
  const engine: ContextEngine = {
    async buildRequest() {
      return built;
    },
    async compact() {
      return compacted;
    },
    async validate() {
      return { valid: true, issues: [] };
    },
  };
  assert.equal(await wrapContextEngine(engine).buildRequest(buildInput()), built);
  assert.deepEqual(
    await wrapContextEngine(engine).compact({
      sessionId: "ses_1",
      reason: "budget",
      targetTokens: 5,
      focus: {},
    }),
    compacted
  );

  const processResult = {
    sessionId: "ses_1",
    events: [mindEvent()],
    decision: eventDecision(),
    observations: [],
    consumed: true,
    deferred: false,
  } satisfies EventProcessResult;
  const manager = {
    async process() {
      return processResult;
    },
  } as unknown as EventManager;
  assert.equal(
    await wrapEventManager(manager).process("ses_1", eventContext()),
    processResult
  );

  assert.doesNotThrow(() =>
    observeSessionReady({
      session: { id: "ses_1", worldSessionId: "world_1" },
      restored: true,
    })
  );
});

test("handler failures are not labelled as dispatcher rejections", async () => {
  const { metrics } = await captureContext();
  const results: ToolResult[] = [
    {
      callId: "c1",
      status: "failed",
      content: "denied",
      metadata: { errorCode: "permission_denied" },
    },
    {
      callId: "c2",
      status: "failed",
      content: "handler failed",
      metadata: { errorCode: "handler_error" },
    },
  ];
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      return results;
    },
  };
  const wrapped = wrapToolDispatcher(dispatcher, { metrics });
  await wrapped.dispatch(
    [
      { id: "c1", name: "private", arguments: {} },
      { id: "c2", name: "broken", arguments: {} },
    ],
    {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      signal: new AbortController().signal,
    }
  );
  const counts = metrics.snapshot().byKind.tool_batch.counts!;
  assert.equal(counts.rejected, 1);
  assert.equal(counts.executed, 1);
  assert.equal(counts.reason_permission_denied, 1);
  assert.equal("reason_handler_error" in counts, false);
});

test("an unexpected status name does not poison the batch fact", async () => {
  const { metrics } = await captureContext();
  const results: ToolResult[] = [
    {
      callId: "c1",
      status: "toString" as unknown as ToolResult["status"],
      content: "odd",
    },
  ];
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      return results;
    },
  };
  const wrapped = wrapToolDispatcher(dispatcher, { metrics });
  await wrapped.dispatch(
    [{ id: "c1", name: "tool", arguments: {} }],
    {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      signal: new AbortController().signal,
    }
  );
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.byKind.tool_batch.calls, 1);
  assert.equal(snapshot.byKind.tool_batch.counts?.["toString"], 1);
  assert.equal(snapshot.byKind.tool_batch.counts?.executed, 0);
  assert.equal(snapshot.totals.invalid, 0);
});

test("cancelled calls do not claim handler execution", async () => {
  const { metrics } = await captureContext();
  const results: ToolResult[] = [
    { callId: "c1", status: "cancelled", content: "cancelled" },
    { callId: "c2", status: "cancelled", content: "cancelled" },
  ];
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      return results;
    },
  };
  const controller = new AbortController();
  controller.abort();
  const wrapped = wrapToolDispatcher(dispatcher, { metrics });
  await wrapped.dispatch(
    [
      { id: "c1", name: "tool", arguments: {} },
      { id: "c2", name: "tool", arguments: {} },
    ],
    {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      signal: controller.signal,
    }
  );
  const counts = metrics.snapshot().byKind.tool_batch.counts!;
  assert.equal(counts.requested, 2);
  assert.equal(counts.executed, 0);
  assert.equal(counts.rejected, 0);
  assert.equal(counts.cancelled, 2);
});

test("genuine retries reuse the operation but advance the attempt", async () => {
  const { metrics } = await captureContext();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  const wrapped = wrapModelProvider(provider, { metrics });
  const request = makeRequest("mc_retry");
  await wrapped.generate(request);
  await wrapped.generate(request);
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.usage.totalCalls, 2);
  assert.equal(snapshot.totals.duplicates, 0);
});

test("missing correlation is reported as a diagnostic", async () => {
  const diagnostics: Array<{ kind: string; operationId?: string }> = [];
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return makeResponse();
    },
  };
  const wrapped = wrapModelProvider(provider, {
    onDiagnostic: (item) => diagnostics.push(item),
  });
  const request: ModelRequest = {
    requestId: "mc_1",
    model: "model-a",
    messages: [],
    tools: [],
    maxOutputTokens: 8,
  };
  await wrapped.generate(request);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].kind, "missing_correlation");
  assert.equal(diagnostics[0].operationId, "mc_1");

  const throwing = wrapModelProvider(provider, {
    onDiagnostic: () => {
      throw new Error("diagnostic failure");
    },
  });
  const bare: ModelRequest = {
    requestId: "mc_2",
    model: "model-a",
    messages: [],
    tools: [],
    maxOutputTokens: 8,
  };
  assert.equal((await throwing.generate(bare)).finishReason, "stop");
});

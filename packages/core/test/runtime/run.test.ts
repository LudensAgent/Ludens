import assert from "node:assert/strict";
import test from "node:test";

import { isReasoningError } from "@ludensagent/core/reasoning/errors.ts";
import { createReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import { createInMemoryReasoningRequestStore } from "@ludensagent/core/reasoning/pending-requests.ts";
import { createDefaultModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import {
  createMindRuntimeInst,
  isMindRuntimeError,
} from "@ludensagent/core/runtime/index.ts";
import {
  MindRuntimeError,
  type MindRuntimeErrorCode,
} from "@ludensagent/core/runtime/errors.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import {
  createFakeProvider,
  delayedResponse,
  metadataOf,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { createClock } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  createRuntimeHarness,
  expectRuntimeError,
  readSessionRecords,
  runtimePrompts,
  waitFor,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

test("a direct Run completes Model -> Tool -> Result -> Model", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_echo",
        name: "test__echo",
        arguments: { value: "hello" },
      },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: {
      initial: [
        testTool({
          name: "test__echo",
          async handler(args) {
            return {
              status: "completed",
              content: `echo:${String(args.value)}`,
            };
          },
        }),
      ],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_direct_run",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "say hello" },
  });

  assert.equal(result.status, "completed", result.endReason);
  assert.equal(result.endReason, "final_response");
  assert.equal(result.modelCallCount, 2);
  assert.equal(result.toolCallCount, 1);
  assert.equal(result.turnId.startsWith("turn_"), true);

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  assert.deepEqual(
    transcript.map((entry) => entry.message.role),
    ["user", "assistant", "tool", "assistant"]
  );
  assert.equal(transcript[0].message.content, "say hello");
  assert.equal(transcript[0].message.metadata?.source, "user");
  assert.equal(transcript[0].message.metadata?.runId !== undefined, true);
  assert.equal(transcript[2].message.toolCallId, "call_echo");
  assert.equal(
    transcript[2].message.metadata?.toolResultStatus,
    "completed"
  );

  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.length, 1);
  assert.equal(records.runs[0].status, "completed");
  assert.equal(records.turns.length, 1);
  assert.equal(records.turns[0].id, result.turnId);
  assert.equal(records.turns[0].status, "completed");

  await runtime.closeSession(session.id);
});

test("a turn-scoped mode request affects only the consuming Run", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_mode",
        name: "reasoning__request_mode",
        arguments: { mode: "deliberate", reason: "plan ahead" },
      },
    ]),
    textResponse("fast run complete"),
    textResponse("deliberate run complete"),
    textResponse("still deliberate"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_mode_request",
  });

  const first = await runtime.run({
    trigger: { type: "user_input", content: "start" },
  });
  assert.equal(first.status, "completed");
  assert.equal(provider.requests[0]?.model, "fast-model");
  assert.equal(provider.requests[1]?.model, "fast-model");
  assert.equal(
    (await runtime.getSessionStatus(session.id)).currentReasoningMode,
    undefined
  );

  const second = await runtime.run({
    trigger: { type: "user_input", content: "plan" },
  });
  assert.equal(second.status, "completed");
  assert.equal(provider.requests[2]?.model, "deliberate-model");
  // The default scope ends with the Run that consumed the request and
  // restores the mode that was in effect before it (the fast default).
  assert.equal(
    (await runtime.getSessionStatus(session.id)).currentReasoningMode,
    "fast"
  );

  const third = await runtime.run({
    trigger: { type: "user_input", content: "continue" },
  });
  assert.equal(third.status, "completed");
  assert.equal(
    provider.requests[3]?.model,
    "fast-model",
    "a turn-scoped request must not repeat"
  );

  await runtime.closeSession(session.id);
});

test("a session-scoped mode request persists across Runs", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_mode",
        name: "reasoning__request_mode",
        arguments: {
          mode: "deliberate",
          reason: "stay deliberate",
          scope: "session",
        },
      },
    ]),
    textResponse("fast run complete"),
    textResponse("deliberate run complete"),
    textResponse("still deliberate"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_mode_request_session",
  });

  await runtime.run({ trigger: { type: "user_input", content: "start" } });
  await runtime.run({ trigger: { type: "user_input", content: "plan" } });
  assert.equal(
    (await runtime.getSessionStatus(session.id)).currentReasoningMode,
    "deliberate"
  );
  await runtime.run({ trigger: { type: "user_input", content: "continue" } });
  assert.equal(provider.requests[3]?.model, "deliberate-model");

  await runtime.closeSession(session.id);
});

test("an execution trigger returns to its trigger default after a turn request", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_mode",
        name: "reasoning__request_mode",
        arguments: { mode: "deliberate", reason: "plan ahead" },
      },
    ]),
    textResponse("fast run complete"),
    textResponse("deliberate on completion"),
    textResponse("fast on failure"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_mode_execution_trigger",
  });

  await runtime.run({ trigger: { type: "user_input", content: "start" } });
  await runtime.run({
    trigger: {
      type: "execution_completed",
      externalExecutionId: "exec_1",
      result: {},
    },
  });
  assert.equal(provider.requests[2]?.model, "deliberate-model");
  await runtime.run({
    trigger: {
      type: "execution_failed",
      externalExecutionId: "exec_2",
      error: {},
    },
  });
  assert.equal(
    provider.requests[3]?.model,
    "fast-model",
    "the next trigger applies its own default mode"
  );
  await runtime.closeSession(session.id);
});

test("restores a turn-scoped mode when the consuming Run fails", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_mode",
        name: "reasoning__request_mode",
        arguments: { mode: "deliberate", reason: "plan ahead" },
      },
    ]),
    textResponse("fast run complete"),
    () => {
      throw new Error("provider down");
    },
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_mode_failed_run",
  });

  await runtime.run({ trigger: { type: "user_input", content: "start" } });
  const failed = await runtime.run({
    trigger: { type: "user_input", content: "plan" },
  });
  assert.equal(failed.status, "failed");
  assert.equal(
    (await runtime.getSessionStatus(session.id)).currentReasoningMode,
    "fast"
  );
  await runtime.closeSession(session.id);
});

test("a failed mode evaluation does not consume the pending request", async (t) => {
  const pendingStore = createInMemoryReasoningRequestStore();
  const basePolicy = createDefaultModePolicy();
  let failNext = false;
  const policy = {
    evaluate(input: Parameters<typeof basePolicy.evaluate>[0]) {
      if (failNext) {
        failNext = false;
        throw new Error("policy unavailable");
      }
      return basePolicy.evaluate(input);
    },
  };
  const provider = createFakeProvider([
    textResponse("deliberate run complete"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: { policy, pendingStore },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_failed_transition",
  });

  const externalSessions = createSessionManager({
    storage: harness.storage,
    clock: createClock(),
    generateId: (prefix) => `${prefix}_external`,
  });
  const externalModes = createReasoningModeManager({
    sessions: externalSessions,
    profiles,
    pendingStore,
    clock: createClock(),
    generateRequestId: () => "mreq_external",
  });
  await externalModes.requestMode({
    sessionId: session.id,
    mode: "deliberate",
    reason: "plan ahead",
    source: "agent",
  });

  failNext = true;
  await assert.rejects(
    runtime.run({ trigger: { type: "user_input", content: "start" } }),
    /policy unavailable/
  );
  assert.notEqual(
    await externalModes.peekPendingRequest(session.id),
    null,
    "a failed evaluation must leave the request pending"
  );
  const before = await readSessionRecords(harness.storage, session.id);
  assert.equal(before.turns.length, 0);
  assert.equal(before.runs.length, 0);

  const retried = await runtime.run({
    trigger: { type: "user_input", content: "start again" },
  });
  assert.equal(retried.status, "completed");
  assert.equal(provider.requests[0]?.model, "deliberate-model");
  assert.equal(
    await externalModes.peekPendingRequest(session.id),
    null
  );

  await runtime.closeSession(session.id);
});

test("valid focus and signals are accepted by the Run boundary", async (t) => {
  const provider = createFakeProvider([textResponse("noted")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_focus_signals",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "look around" },
    focus: { stateSummary: "watching a wolf" },
    signals: [
      {
        id: "sig_1",
        kind: "observation",
        summary: "A wolf is nearby.",
        createdAt: 1,
      },
    ],
  });

  assert.equal(result.status, "completed", result.endReason);
  assert.equal(provider.requests.length, 1);
  await runtime.closeSession(session.id);
});

test("an already aborted signal yields an interrupted Run", async (t) => {
  const provider = createFakeProvider([textResponse("never")]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_preaborted",
  });
  const controller = new AbortController();
  controller.abort("stop");

  const result = await runtime.run({
    trigger: { type: "user_input", content: "hello" },
    signal: controller.signal,
  });
  assert.equal(result.status, "interrupted");
  assert.equal(result.endReason, "cancelled");
  assert.equal(provider.requests.length, 0);

  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs[0]?.status, "interrupted");
  assert.equal(records.turns[0]?.status, "interrupted");
  await runtime.closeSession(session.id);
});

test("aborting an active Run returns interrupted and clears active state", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow")),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_abort",
  });
  const controller = new AbortController();
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
    signal: controller.signal,
  });

  await waitFor(
    () => provider.requests.length === 1,
    "model request"
  );
  controller.abort("stop");

  const result = await running;
  assert.equal(result.status, "interrupted");
  assert.equal(result.endReason, "cancelled");
  assert.equal(
    (await runtime.getSessionStatus(session.id)).activeRun,
    undefined
  );

  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs[0]?.status, "interrupted");
  assert.equal(records.turns[0]?.status, "interrupted");
  await runtime.closeSession(session.id);
});

test("a setup failure records failed Run and Turn states", async (t) => {
  const base = createInMemorySessionStorage();
  await base.init();
  t.after(() => base.close());
  const provider = createFakeProvider([textResponse("never")]);
  let generated = 0;
  const runtime = createMindRuntimeInst({
    model: provider,
    storage: base,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
    generateId: (prefix) => {
      if (prefix === "msg") {
        return "";
      }
      generated += 1;
      return `${prefix}_${generated}`;
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_setup_failure",
  });
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "hello" },
    }),
    expectRuntimeError("invalid_input", "invalid user message id")
  );
  assert.equal(provider.requests.length, 0);

  const records = await readSessionRecords(base, session.id);
  assert.equal(records.runs.length, 1);
  assert.equal(records.runs[0].status, "failed");
  assert.equal(records.runs[0].failure?.code, "invalid_input");
  assert.equal(records.turns.length, 1);
  assert.equal(records.turns[0].status, "failed");
  assert.equal(records.turns[0].failure?.code, "invalid_input");
});

test("a suspended Session rejects Run before consuming Pending", async (t) => {
  const pendingStore = createInMemoryReasoningRequestStore();
  const provider = createFakeProvider([textResponse("deliberate done")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: { pendingStore },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_suspended_run",
  });
  await runtime.suspendSession(session.id);

  const externalSessions = createSessionManager({
    storage: harness.storage,
    clock: createClock(),
    generateId: (prefix) => `${prefix}_external`,
  });
  const externalModes = createReasoningModeManager({
    sessions: externalSessions,
    profiles,
    pendingStore,
    clock: createClock(),
    generateRequestId: () => "mreq_external",
  });
  await externalModes.requestMode({
    sessionId: session.id,
    mode: "deliberate",
    reason: "plan ahead",
    source: "agent",
  });

  await assert.rejects(
    runtime.run({ trigger: { type: "user_input", content: "start" } }),
    expectRuntimeError("session_not_active", "suspended run")
  );
  assert.notEqual(
    await externalModes.peekPendingRequest(session.id),
    null,
    "a rejected admission must not consume Pending"
  );
  assert.equal(provider.requests.length, 0);

  await runtime.restoreSession(session.id);
  const result = await runtime.run({
    trigger: { type: "user_input", content: "start" },
  });
  assert.equal(result.status, "completed");
  assert.equal(provider.requests[0]?.model, "deliberate-model");
  await runtime.closeSession(session.id);
});

test("budget exhaustion completes the Run and Turn with evidence", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      { id: "call_1", name: "test__echo", arguments: { value: "a" } },
    ]),
    toolResponse([
      { id: "call_2", name: "test__echo", arguments: { value: "b" } },
    ]),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: {
      initial: [testTool({ name: "test__echo" })],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_budget",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "keep calling" },
  });

  assert.equal(result.status, "budget_exhausted");
  assert.equal(result.endReason, "budget_exhausted");
  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs[0]?.status, "completed");
  assert.equal(records.turns[0]?.status, "completed");
  await runtime.closeSession(session.id);
});

test("a Run is rejected while Session lifecycle is changing", async (t) => {
  const base = createInMemorySessionStorage();
  await base.init();
  t.after(() => base.close());
  let transactionStarted: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    transactionStarted = resolve;
  });
  let firstTransaction = true;
  const storage: SessionStorage = {
    ...base,
    async transaction(sessionId, fn) {
      if (firstTransaction) {
        firstTransaction = false;
        transactionStarted();
      }
      return base.transaction(sessionId, fn);
    },
  };
  const provider = createFakeProvider([]);
  const runtime = createMindRuntimeInst({
    model: provider,
    storage,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_lifecycle_race",
  });
  const closing = runtime.closeSession(session.id);
  await gate;

  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "hello" },
    }),
    expectRuntimeError("session_busy", "run during close")
  );
  await closing;
  assert.equal(
    (await runtime.getSessionStatus(session.id)).sessionStatus,
    "closed"
  );
});

test("a throwing id generator is persisted with its runtime error code", async (t) => {
  const base = createInMemorySessionStorage();
  await base.init();
  t.after(() => base.close());
  const provider = createFakeProvider([textResponse("never")]);
  let generated = 0;
  const runtime = createMindRuntimeInst({
    model: provider,
    storage: base,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
    generateId: (prefix) => {
      if (prefix === "msg") {
        throw new MindRuntimeError(
          "invalid_input",
          "bad generated id"
        );
      }
      generated += 1;
      return `${prefix}_${generated}`;
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_throwing_id",
  });
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "hello" },
    }),
    expectRuntimeError("invalid_input", "throwing id generator")
  );
  assert.equal(provider.requests.length, 0);

  const records = await readSessionRecords(base, session.id);
  assert.equal(records.runs[0]?.failure?.code, "invalid_input");
  assert.equal(records.turns[0]?.failure?.code, "invalid_input");
});

test("an AgentLoop start failure persists failed Run and Turn states", async (t) => {
  const base = createInMemorySessionStorage();
  await base.init();
  t.after(() => base.close());
  let transactions = 0;
  const storage: SessionStorage = {
    ...base,
    async transaction(sessionId, fn) {
      transactions += 1;
      if (transactions === 5) {
        throw new Error("run start failed");
      }
      return base.transaction(sessionId, fn);
    },
  };
  const provider = createFakeProvider([textResponse("never")]);
  const runtime = createMindRuntimeInst({
    model: provider,
    storage,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_loop_start_failure",
  });
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "hello" },
    }),
    /not queued/
  );
  assert.equal(provider.requests.length, 0);

  const records = await readSessionRecords(base, session.id);
  assert.equal(records.runs[0]?.status, "failed");
  assert.equal(
    records.runs[0]?.failure?.code,
    "invalid_run_state"
  );
  assert.equal(records.turns[0]?.status, "failed");
  assert.equal(
    records.turns[0]?.failure?.code,
    "invalid_run_state"
  );
});

test("a raw setup error is recorded as internal_error", async (t) => {
  const base = createInMemorySessionStorage();
  await base.init();
  t.after(() => base.close());
  const provider = createFakeProvider([textResponse("never")]);
  let generated = 0;
  const runtime = createMindRuntimeInst({
    model: provider,
    storage: base,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
    generateId: (prefix) => {
      if (prefix === "msg") {
        throw new Error("raw id failure");
      }
      generated += 1;
      return `${prefix}_${generated}`;
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_raw_setup_failure",
  });
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "hello" },
    }),
    /raw id failure/
  );
  const records = await readSessionRecords(base, session.id);
  assert.equal(
    records.runs[0]?.failure?.code,
    "internal_error"
  );
  assert.equal(
    records.turns[0]?.failure?.code,
    "internal_error"
  );
});

test("a provider failure is persisted on the Run and Turn", async (t) => {
  const provider = createFakeProvider([
    async () => {
      throw new Error("provider down");
    },
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_provider_failure",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "hello" },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.endReason, "provider_error");

  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.runs.length, 1);
  assert.equal(records.runs[0].status, "failed");
  assert.equal(records.runs[0].failure?.code, "provider_error");
  assert.equal(records.turns.length, 1);
  assert.equal(records.turns[0].status, "failed");
  assert.equal(records.turns[0].failure?.code, "provider_error");

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  assert.deepEqual(
    transcript.map((entry) => entry.message.role),
    ["user"]
  );

  await runtime.closeSession(session.id);
});

test("concurrent Runs are rejected and status exposes the active Run", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(50, textResponse("slow")),
    textResponse("second"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_concurrent",
  });
  const first = runtime.run({
    trigger: { type: "user_input", content: "slow" },
  });

  let active: { turnId?: string; runId?: string } | undefined;
  await waitFor(async () => {
    active = (await runtime.getSessionStatus(session.id)).activeRun;
    return active !== undefined;
  }, "activeRun");
  assert.notEqual(active, undefined);

  await assert.rejects(
    runtime.run({ trigger: { type: "user_input", content: "second" } }),
    expectRuntimeError("session_busy", "concurrent run")
  );

  const result = await first;
  assert.equal(result.status, "completed");
  assert.equal(
    (await runtime.getSessionStatus(session.id)).activeRun,
    undefined
  );
  assert.equal(provider.requests.length, 1);

  await runtime.closeSession(session.id);
});

test("suspend and close are rejected while a Run is active", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow")),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_lifecycle_run",
  });
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
  });
  await waitFor(
    () => provider.requests.length === 1,
    "model request"
  );

  await assert.rejects(
    runtime.suspendSession(session.id),
    expectRuntimeError("session_busy", "suspend active run")
  );
  await assert.rejects(
    runtime.closeSession(session.id),
    expectRuntimeError("session_busy", "close active run")
  );
  await assert.rejects(
    runtime.restoreSession(session.id),
    expectRuntimeError("session_busy", "restore active run")
  );
  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_during_run" }),
    expectRuntimeError("session_busy", "create during active run")
  );

  const result = await running;
  assert.equal(result.status, "completed");
  await runtime.closeSession(session.id);
});

test("shutdown aborts and drains an active Run", async (t) => {
  const provider = createFakeProvider([
    delayedResponse(100, textResponse("slow")),
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);

  const session = await runtime.createSession({
    worldSessionId: "world_shutdown_run",
  });
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
  });
  await waitFor(
    () => provider.requests.length === 1,
    "model request"
  );

  const stopping = runtime.shutdown();
  const [result] = await Promise.all([running, stopping]);
  assert.equal(result.status, "interrupted");
  assert.equal(result.endReason, "cancelled");

  const status = await runtime.getSessionStatus(session.id);
  assert.equal(status.sessionStatus, "active");
  assert.equal(status.runtimeState, "not_loaded");
});

test("shutdown rejects a Run that has not created its Turn yet", async (t) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let peeked = false;
  const pendingStore = {
    async put() {},
    async peek() {
      peeked = true;
      await gate;
      return null;
    },
    async acknowledge() {
      return true;
    },
  };
  const provider = createFakeProvider([textResponse("never")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: { pendingStore },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);

  const session = await runtime.createSession({
    worldSessionId: "world_shutdown_setup",
  });
  const running = runtime.run({
    trigger: { type: "user_input", content: "hello" },
  });
  await waitFor(() => peeked, "pending peek");
  const stopping = runtime.shutdown();
  release();

  const results = await Promise.allSettled([running, stopping]);
  assert.equal(results[0].status, "rejected");
  if (results[0].status === "rejected") {
    assert.ok(isMindRuntimeError(results[0].reason));
    assert.equal(results[0].reason.code, "runtime_shutdown");
  }
  assert.equal(results[1].status, "fulfilled");
  assert.equal(provider.requests.length, 0);

  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.turns.length, 0);
  assert.equal(records.runs.length, 0);
});

test("a declined pending request is acknowledged without changing mode", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_mode",
        name: "reasoning__request_mode",
        arguments: { mode: "deliberate", reason: "plan ahead" },
      },
    ]),
    textResponse("fast one"),
    textResponse("fast two"),
    textResponse("fast three"),
  ]);
  const basePolicy = createDefaultModePolicy();
  let honorAgentRequest = false;
  const policy = {
    evaluate(input: Parameters<typeof basePolicy.evaluate>[0]) {
      if (
        input.suggestionSource === "agent" &&
        !honorAgentRequest
      ) {
        return {
          mode: input.currentMode,
          previousMode: input.currentMode,
          changed: false,
          reason: "agent request declined",
          source: "policy" as const,
        };
      }
      return basePolicy.evaluate(input);
    },
  };
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: { policy },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_declined_mode",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "start" },
  });
  await runtime.run({
    trigger: { type: "user_input", content: "plan" },
  });
  assert.equal(
    (await runtime.getSessionStatus(session.id)).currentReasoningMode,
    undefined
  );

  honorAgentRequest = true;
  await runtime.run({
    trigger: { type: "user_input", content: "continue" },
  });

  assert.deepEqual(
    provider.requests.map((request) => request.model),
    ["fast-model", "fast-model", "fast-model", "fast-model"],
    "the declined request must not remain pending"
  );
  await runtime.closeSession(session.id);
});

test("Run input and Session admission are validated before a Turn", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles
  );
  t.after(harness.cleanup);

  const empty = createMindRuntimeInst(harness.options);
  t.after(() => empty.shutdown());
  await assert.rejects(
    empty.run({ trigger: { type: "user_input", content: "hello" } }),
    expectRuntimeError("session_not_active", "no active session")
  );

  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_run_validation",
  });

  const cases: Array<{
    name: string;
    code: MindRuntimeErrorCode;
    invoke: () => Promise<unknown>;
  }> = [
    {
      name: "run input is not an object",
      code: "invalid_input",
      invoke: () => runtime.run(null as never),
    },
    {
      name: "missing trigger",
      code: "invalid_input",
      invoke: () => runtime.run({} as never),
    },
    {
      name: "empty user input",
      code: "invalid_input",
      invoke: () =>
        runtime.run({
          trigger: { type: "user_input", content: "" },
        }),
    },
    {
      name: "invalid signal",
      code: "invalid_input",
      invoke: () =>
        runtime.run({
          trigger: { type: "user_input", content: "hello" },
          signal: "no" as never,
        }),
    },
    {
      name: "invalid focus",
      code: "invalid_input",
      invoke: () =>
        runtime.run({
          trigger: { type: "user_input", content: "hello" },
          focus: 1 as never,
        }),
    },
    {
      name: "invalid signals",
      code: "invalid_input",
      invoke: () =>
        runtime.run({
          trigger: { type: "user_input", content: "hello" },
          signals: 1 as never,
        }),
    },
    {
      name: "invalid signal element",
      code: "invalid_input",
      invoke: () =>
        runtime.run({
          trigger: { type: "user_input", content: "hello" },
          signals: [{}] as never,
        }),
    },
    {
      name: "empty session id",
      code: "invalid_input",
      invoke: () =>
        runtime.run({
          sessionId: "",
          trigger: { type: "user_input", content: "hello" },
        }),
    },
  ];

  for (const item of cases) {
    await assert.rejects(
      item.invoke(),
      expectRuntimeError(item.code, item.name),
      item.name
    );
  }

  const other = createMindRuntimeInst(harness.options);
  const foreign = await other.createSession({
    worldSessionId: "world_foreign_run",
  });
  await other.shutdown();
  await assert.rejects(
    runtime.run({
      sessionId: foreign.id,
      trigger: { type: "user_input", content: "hello" },
    }),
    expectRuntimeError("session_not_active", "foreign session")
  );

  const records = await readSessionRecords(harness.storage, session.id);
  assert.equal(records.turns.length, 0);
  assert.equal(records.runs.length, 0);

  await runtime.closeSession(session.id);
});

test("repeated consecutive skill execution failures in fast mode escalate to deliberate and reset after deliberate completes", async (t) => {
  let skillCalls = 0;
  let shouldSucceed = false;
  const skillTool = testTool({
    name: "skill__execute",
    handler: async () => {
      skillCalls += 1;
      if (shouldSucceed) {
        return {
          status: "completed" as const,
          content: "ok",
          metadata: {
            toolName: "skill__execute",
            executionStatus: "completed",
            externalExecutionId: `exec_${skillCalls}`,
          },
        };
      }
      return {
        status: "failed" as const,
        content: "failed",
        metadata: {
          toolName: "skill__execute",
          executionStatus: "failed",
          externalExecutionId: `exec_${skillCalls}`,
        },
      };
    },
  });

  const provider = createFakeProvider([
    // Run 1 (fast): skill fails (#1)
    toolResponse([{ id: "c1", name: "skill__execute", arguments: {} }]),
    textResponse("fail 1"),
    // Run 2 (fast): skill fails (#2)
    toolResponse([{ id: "c2", name: "skill__execute", arguments: {} }]),
    textResponse("fail 2"),
    // Run 3 (fast): skill succeeds -> resets streak!
    toolResponse([{ id: "c3", name: "skill__execute", arguments: {} }]),
    textResponse("ok 3"),
    // Run 4 (fast): should stay fast because streak was reset; skill fails (#1)
    toolResponse([{ id: "c4", name: "skill__execute", arguments: {} }]),
    textResponse("fail 4"),
    // Run 5 (fast): skill fails (#2)
    toolResponse([{ id: "c5", name: "skill__execute", arguments: {} }]),
    textResponse("fail 5"),
    // Run 6 (fast): skill fails (#3)
    toolResponse([{ id: "c6", name: "skill__execute", arguments: {} }]),
    textResponse("fail 6"),
    // Run 7: 3 consecutive execution failures -> escalates to deliberate!
    textResponse("replanning in deliberate"),
    // Run 8: deliberate phase completed -> de-escalates to fast without re-escalating on old failures!
    textResponse("back to fast"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [skillTool] },
    reasoning: {
      modeDefaults: (trigger) =>
        trigger.type === "execution_failed"
          ? { mode: "fast", reason: "default fast", source: "event" }
          : { mode: "fast", reason: "default fast", source: "runtime" },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_exec_failure_escalation",
  });

  await runtime.run({ trigger: { type: "user_input", content: "1" } });
  await runtime.run({ trigger: { type: "user_input", content: "2" } });
  shouldSucceed = true;
  await runtime.run({ trigger: { type: "user_input", content: "3" } });
  shouldSucceed = false;
  await runtime.run({ trigger: { type: "user_input", content: "4" } });
  await runtime.run({ trigger: { type: "user_input", content: "5" } });
  await runtime.run({ trigger: { type: "user_input", content: "6" } });
  await runtime.run({
    trigger: {
      type: "execution_failed",
      externalExecutionId: "exec_6",
      error: "blocked",
    },
  });
  await runtime.run({
    trigger: { type: "user_input", content: "8" },
  });

  const records = await readSessionRecords(harness.storage, session.id);
  assert.deepEqual(
    records.runs.map((run) => run.reasoningMode),
    ["fast", "fast", "fast", "fast", "fast", "fast", "deliberate", "fast"]
  );
  await runtime.closeSession(session.id);
});

for (const [trigger, expectedSource] of [
  [
    { type: "execution_completed", externalExecutionId: "exec_next", result: {} },
    "event_suggestion",
  ],
  [
    { type: "execution_failed", externalExecutionId: "exec_next", error: "failed" },
    "event_suggestion",
  ],
  [{ type: "game_event", event: "observation", payload: {} }, "policy"],
] as const) {
  test(`${trigger.type} returns to fast after a deliberate Run exhausts its model calls`, async (t) => {
    const provider = createFakeProvider([
      toolResponse(
        ["one", "two", "three"].map((id) => ({ id, name: "skill__execute" }))
      ),
      textResponse("three executions failed"),
      toolResponse([{ id: "inspect", name: "test__noop" }]),
      textResponse("follow-up complete"),
    ]);
    const limitedProfiles = {
      ...profiles,
      deliberate: { ...profiles.deliberate, maxModelCalls: 1 },
    };
    const harness = await createRuntimeHarness(provider, limitedProfiles, {
      tools: {
        initial: [
          testTool({
            name: "skill__execute",
            handler: async (_args, { toolCallId }) => ({
              status: "failed",
              content: "execution failed",
              externalExecutionId: `exec_${toolCallId}`,
            }),
          }),
          testTool(),
        ],
      },
      reasoning: {
        modeDefaults: (input) =>
          input.type === "execution_completed" || input.type === "execution_failed"
            ? { mode: "fast", source: "event", reason: "execution update" }
            : undefined,
      },
    });
    t.after(harness.cleanup);
    const runtime = createMindRuntimeInst(harness.options);
    t.after(() => runtime.shutdown());
    const session = await runtime.createSession({
      worldSessionId: "world_mode_budget",
    });

    await runtime.run({ trigger: { type: "user_input", content: "start" } });
    const deliberate = await runtime.run({
      trigger: { type: "user_input", content: "inspect" },
    });
    assert.equal(deliberate.status, "budget_exhausted");
    assert.equal(deliberate.modelCallCount, 1);
    const followup = await runtime.run({ trigger });
    assert.equal(followup.status, "completed");

    const { runs } = await readSessionRecords(harness.storage, session.id);
    assert.deepEqual(
      runs.map((run) => [run.reasoningMode, run.status, run.modeDecisionSource]),
      [
        ["fast", "completed", undefined],
        ["deliberate", "completed", "policy"],
        ["fast", "completed", expectedSource],
      ],
    );
  });
}

for (const [choice, expectedMode, expectedSource] of [
  ["completion policy", "fast", "policy"],
  ["session request", "deliberate", "agent_request"],
  ["manual override", "deliberate", "manual"],
] as const) {
  test(`the ${choice} selects ${expectedMode} after an interrupted deliberate phase completes`, async (t) => {
    const stayDeliberate = toolResponse([{
      id: "stay",
      name: "reasoning__request_mode",
      arguments: { mode: "deliberate", scope: "session", reason: "stay deliberate" },
    }]);
    const provider = createFakeProvider([
      ...(choice === "session request" ? [stayDeliberate] : []),
      textResponse("finish the interrupted phase"),
      textResponse("new phase"),
      textResponse("continue"),
    ]);
    const harness = await createRuntimeHarness(provider, profiles, {
      reasoning: {
        policy: createDefaultModePolicy({ failureThreshold: 1 }),
        modeDefaults: (trigger) => {
          if (trigger.type === "execution_failed") {
            return { mode: "deliberate", source: "event", reason: "execution failure" };
          }
          if (trigger.type === "execution_completed") {
            return { mode: "fast", source: "event", reason: "execution completion" };
          }
        },
      },
    });
    t.after(harness.cleanup);
    const runtime = createMindRuntimeInst(harness.options);
    t.after(() => runtime.shutdown());
    const session = await runtime.createSession({ worldSessionId: "world_interrupted_phase" });

    const interrupted = await runtime.run({
      trigger: { type: "execution_failed", externalExecutionId: "exec_1", error: "failed" },
      signal: AbortSignal.abort(),
    });
    assert.equal(interrupted.status, "interrupted");
    await runtime.run({
      trigger: { type: "execution_completed", externalExecutionId: "exec_2", result: {} },
    });
    if (choice === "manual override") {
      await runtime.setNextRunMode(session.id, "deliberate", "stay deliberate");
    }
    const trigger = { type: "game_event", event: "observation", payload: {} } as const;
    await runtime.run({ trigger });
    await runtime.run({ trigger });

    const { runs } = await readSessionRecords(harness.storage, session.id);
    assert.equal(runs[0].modeDecisionSource, "event_suggestion");
    assert.equal(runs[2].modeDecisionSource, expectedSource);
    assert.deepEqual(
      runs.map((run) => [run.reasoningMode, run.status]),
      [
        ["deliberate", "interrupted"],
        ["deliberate", "completed"],
        [expectedMode, "completed"],
        [expectedMode, "completed"],
      ],
    );
  });
}

for (const name of ["skill__execute", "skill__sequence"]) {
  test(`${name} escalates only after three distinct admitted executions fail`, async (t) => {
    const batches = [
      { label: "three invalid inputs", values: [1, 2, 3] },
      { label: "two failures and a duplicate", values: ["exec_1", "exec_1", "exec_2"] },
      { label: "invalid input and a third failure", values: [4, "exec_3"] },
    ];
    const provider = createFakeProvider([
      ...batches.flatMap(({ label, values }, batch) => [
        toolResponse(values.map((value, index) => ({
          id: `call_${batch}_${index}`,
          name,
          arguments: { value },
        }))),
        textResponse(label),
      ]),
      textResponse("reconsider the failures"),
    ]);
    const harness = await createRuntimeHarness(provider, profiles, {
      tools: {
        initial: [testTool({
          name,
          handler: async ({ value }) => ({
            status: "completed",
            content: "execution failed",
            externalExecutionId: String(value),
            metadata: { executionStatus: "failed" },
          }),
        })],
      },
    });
    t.after(harness.cleanup);
    const runtime = createMindRuntimeInst(harness.options);
    t.after(() => runtime.shutdown());
    const session = await runtime.createSession({ worldSessionId: "world_skill_rejections" });

    for (const { label } of batches) {
      await runtime.run({ trigger: { type: "user_input", content: label } });
    }
    await runtime.run({ trigger: { type: "user_input", content: "reconsider" } });

    const rejections = provider.requests[1].messages.filter(
      (message) => message.role === "tool"
    );
    assert.equal(rejections.length, 3);
    for (const message of rejections) {
      assert.equal(metadataOf(message).errorCode, "invalid_arguments", message.toolCallId);
      assert.equal(message.metadata?.externalExecutionId, undefined, message.toolCallId);
    }
    const { runs } = await readSessionRecords(harness.storage, session.id);
    assert.deepEqual(
      runs.map((run) => run.reasoningMode),
      ["fast", "fast", "fast", "deliberate"]
    );
  });
}

test("modeDefaults.suppressFailureEscalation keeps a trigger fast despite recent execution failures", async (t) => {
  let calls = 0;
  const failingSkill = testTool({
    name: "skill__execute",
    handler: async () => {
      calls += 1;
      return {
        status: "failed" as const,
        content: "failed",
        metadata: {
          toolName: "skill__execute",
          executionStatus: "failed",
          externalExecutionId: `exec_pp_${calls}`,
        },
      };
    },
  });

  const provider = createFakeProvider([
    toolResponse([{ id: "c1", name: "skill__execute", arguments: {} }]),
    textResponse("fail 1"),
    toolResponse([{ id: "c2", name: "skill__execute", arguments: {} }]),
    textResponse("fail 2"),
    toolResponse([{ id: "c3", name: "skill__execute", arguments: {} }]),
    textResponse("fail 3"),
    textResponse("suppressed trigger stays fast"),
    textResponse("normal trigger escalates"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [failingSkill] },
    reasoning: {
      modeDefaults: (trigger) =>
        trigger.type === "scheduled" && trigger.reason === "pre_plan"
          ? {
              mode: "fast",
              reason: "pre-plan stays fast",
              source: "runtime",
              suppressFailureEscalation: true,
            }
          : { mode: "fast", reason: "default fast", source: "runtime" },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_pre_plan_fast",
  });

  await runtime.run({ trigger: { type: "user_input", content: "1" } });
  await runtime.run({ trigger: { type: "user_input", content: "2" } });
  await runtime.run({ trigger: { type: "user_input", content: "3" } });
  await runtime.run({ trigger: { type: "scheduled", reason: "pre_plan" } });
  await runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });

  const records = await readSessionRecords(harness.storage, session.id);
  assert.deepEqual(
    records.runs.map((run) => run.reasoningMode),
    ["fast", "fast", "fast", "fast", "deliberate"]
  );
  await runtime.closeSession(session.id);
});

test("failed deliberate run de-escalates to fast without re-escalating on stale failures, while honoring manual override", async (t) => {
  let calls = 0;
  const failingSkill = testTool({
    name: "skill__execute",
    handler: async () => {
      calls += 1;
      return {
        status: "failed" as const,
        content: "failed",
        metadata: {
          toolName: "skill__execute",
          executionStatus: "failed",
          externalExecutionId: `exec_delib_fail_${calls}`,
        },
      };
    },
  });

  const provider = createFakeProvider([
    // Runs 1-3 (fast): 3 consecutive skill failures
    toolResponse([{ id: "c1", name: "skill__execute", arguments: {} }]),
    textResponse("fail 1"),
    toolResponse([{ id: "c2", name: "skill__execute", arguments: {} }]),
    textResponse("fail 2"),
    toolResponse([{ id: "c3", name: "skill__execute", arguments: {} }]),
    textResponse("fail 3"),
    // Run 4 (escalates to deliberate): provider fails (simulating timeout / truncation)
    () => {
      throw new Error("deliberate timed out");
    },
    // Run 5: must de-escalate back to fast (not stay trapped in deliberate!)
    textResponse("recovered in fast"),
    // Run 6: another failed deliberate via manual override
    () => {
      throw new Error("manual deliberate failed");
    },
    // Run 7: explicit manual override to deliberate is still honored
    textResponse("manual deliberate honored"),
  ]);

  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [failingSkill] },
    reasoning: {
      modeDefaults: () => ({
        mode: "fast",
        reason: "default fast",
        source: "event",
      }),
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_delib_fail_deescalate",
  });

  await runtime.run({ trigger: { type: "user_input", content: "1" } });
  await runtime.run({ trigger: { type: "user_input", content: "2" } });
  await runtime.run({ trigger: { type: "user_input", content: "3" } });
  // Run 4 escalates to deliberate and fails
  const run4 = await runtime.run({
    trigger: {
      type: "execution_failed",
      externalExecutionId: "exec_delib_fail_3",
      error: "blocked",
    },
  });
  assert.equal(run4.status, "failed");
  // Run 5 must de-escalate to fast and NOT re-escalate on the old 3 execution failures
  const run5 = await runtime.run({
    trigger: { type: "scheduled", reason: "idle_heartbeat" },
  });
  assert.equal(run5.status, "completed");

  // Run 6: manually enter deliberate and fail
  await runtime.setNextRunMode(session.id, "deliberate", "operator test 1");
  const run6 = await runtime.run({
    trigger: { type: "user_input", content: "6" },
  });
  assert.equal(run6.status, "failed");

  // Run 7: explicit manual override after a failed deliberate run must still be honored
  await runtime.setNextRunMode(session.id, "deliberate", "operator test 2");
  const run7 = await runtime.run({
    trigger: { type: "user_input", content: "7" },
  });
  assert.equal(run7.status, "completed");

  const records = await readSessionRecords(harness.storage, session.id);
  assert.deepEqual(
    records.runs.map((run) => run.reasoningMode),
    ["fast", "fast", "fast", "deliberate", "fast", "deliberate", "deliberate"]
  );
  await runtime.closeSession(session.id);
});

test("turn yield preserves co-called observations and failures", async (t) => {
  const completed = { status: "completed" as const, metadata: {} };
  const yieldTurn = { ...completed, metadata: { yieldTurn: true } };
  const sleep = { name: "session__schedule_wakeup", arguments: { afterSeconds: 10 }, result: yieldTurn };
  const immediate = { ...sleep, arguments: { afterSeconds: 0 }, result: completed };
  const staged = { name: "skill__queue_next", arguments: { operation: "set" }, result: yieldTurn };
  const queue = { ...staged, result: completed };
  const workspace = { name: "context__workspace", arguments: { operation: "update" }, result: completed };
  const agenda = { name: "context__agenda", arguments: { operation: "add" }, result: completed };
  for (const [label, batch, expectedRequests] of [
    ["sleep", [sleep], 1],
    ["staged with sleep", [staged, sleep], 1],
    ["workspace update", [workspace, sleep], 1],
    ["agenda add", [sleep, agenda], 1],
    ["queue clear", [sleep, { ...queue, arguments: { operation: "clear" } }], 1],
    ["failed write", [sleep, { ...workspace, result: { status: "failed" } }], 2],
    ["resource observation", [sleep, { name: "resource__read", arguments: {}, result: completed }], 2],
    ["skill execution", [sleep, { name: "skill__execute", arguments: { skill: "sk_1" }, result: completed }], 2],
    ["other tool with a write operation", [sleep, { ...workspace, name: "game__action" }], 2],
    ["workspace read", [sleep, { ...workspace, arguments: { operation: "read" } }], 2],
    ["workspace list", [sleep, { ...workspace, arguments: { operation: "list" } }], 2],
    ["agenda list", [sleep, { ...agenda, arguments: { operation: "list" } }], 2],
    ["queue read", [sleep, { ...queue, arguments: { operation: "read" } }], 2],
    ["immediate dispatch", [sleep, { ...queue, result: { ...completed, metadata: { dispatchedImmediately: true } } }], 2],
    ["zero delay", [immediate], 2],
    ["zero delay with staged skill", [staged, immediate], 2],
    [
      "duplicate delayed wakeup yields",
      [
        {
          ...sleep,
          result: {
            status: "failed" as const,
            metadata: {
              errorCode: "duplicate_wakeup_in_turn",
              yieldTurn: true,
            },
          },
        },
      ],
      1,
    ],
    [
      "duplicate delayed wakeup with observation preserves observation",
      [
        {
          ...sleep,
          result: {
            status: "failed" as const,
            metadata: {
              errorCode: "duplicate_wakeup_in_turn",
              yieldTurn: true,
            },
          },
        },
        { name: "resource__read", arguments: {}, result: completed },
      ],
      2,
    ],
  ] as const) {
    await t.test(label, async (t) => {
      const calls = batch.map(({ name, arguments: args }, index) => ({ name, arguments: args, id: `call_${index}` }));
      const provider = createFakeProvider([toolResponse(calls), textResponse("done")]);
      const tools = batch.map((call) => testTool({
        name: call.name,
        parameters: { type: "object" },
        handler: async () => ({
          ...call.result,
          content: `receipt for ${call.name}`,
        }),
      }));
      const harness = await createRuntimeHarness(provider, profiles, { tools: { initial: tools } });
      t.after(harness.cleanup);
      const runtime = createMindRuntimeInst(harness.options);
      t.after(() => runtime.shutdown());
      await runtime.createSession({ worldSessionId: "world_turn_yield" });
      const run = await runtime.run({ trigger: { type: "user_input", content: label } });
      assert.equal(run.status, "completed");
      assert.equal(provider.requests.length, expectedRequests);
      if (expectedRequests === 2) {
        const lastCall = calls.at(-1)!;
        const receipt = provider.requests[1].messages.find((msg) => msg.toolCallId === lastCall.id);
        assert.equal(receipt?.content, `receipt for ${lastCall.name}`);
        assert.equal(receipt.metadata?.toolResultStatus, batch.at(-1)!.result.status);
      }
    });
  }
});

test("repeated consecutive no-progress guard batches end the Run cleanly while allowing one grace pivot", async (t) => {
  const statusTool = testTool({
    name: "skill__status",
    handler: async () => ({
      status: "failed" as const,
      content: "already checked as running",
      metadata: { errorCode: "redundant_status_poll" },
    }),
  });
  const resultTool = testTool({
    name: "skill__result",
    handler: async () => ({
      status: "failed" as const,
      content: "already checked as running; no final report yet",
      metadata: { errorCode: "redundant_result_poll" },
    }),
  });
  const queueNextTool = testTool({
    name: "skill__queue_next",
    handler: async () => ({
      status: "failed" as const,
      content: "no execution is currently running",
      metadata: { errorCode: "no_active_execution" },
    }),
  });
  const dupWakeupTool = testTool({
    name: "session__schedule_wakeup",
    handler: async () => ({
      status: "failed" as const,
      content: "wakeup already scheduled in this turn",
      metadata: { errorCode: "duplicate_wakeup_in_turn" },
    }),
  });
  const activeExecWakeupTool = testTool({
    name: "session__schedule_wakeup_active",
    handler: async () => ({
      status: "failed" as const,
      content: "execution already running",
      metadata: { errorCode: "execution_in_progress" },
    }),
  });
  const resourceBusyExecuteTool = testTool({
    name: "skill__execute",
    handler: async () => ({
      status: "failed" as const,
      content: "execution exec_live_1 is already running in flight",
      metadata: { errorCode: "resource_busy" },
    }),
  });
  const pivotTool = testTool({
    name: "context__workspace",
    handler: async () => ({
      status: "completed" as const,
      content: "updated",
    }),
  });

  const provider = createFakeProvider([
    // Run 1: redundant_status_poll #1 -> agent pivots to context__workspace -> resets counter -> finishes normally
    toolResponse([{ id: "p1", name: "skill__status", arguments: {} }]),
    toolResponse([{ id: "p2", name: "context__workspace", arguments: {} }]),
    toolResponse([{ id: "p3", name: "skill__status", arguments: {} }]),
    textResponse("pivoted cleanly"),
    // Run 2: redundant_status_poll #1 -> redundant_status_poll #2 -> yields immediately
    toolResponse([{ id: "q1", name: "skill__status", arguments: {} }]),
    toolResponse([{ id: "q2", name: "skill__status", arguments: {} }]),
    // Run 3: redundant_result_poll #1 -> redundant_result_poll #2 -> yields immediately
    toolResponse([{ id: "r1", name: "skill__result", arguments: {} }]),
    toolResponse([{ id: "r2", name: "skill__result", arguments: {} }]),
    // Run 4: no_active_execution #1 -> no_active_execution #2 -> yields immediately
    toolResponse([{ id: "s1", name: "skill__queue_next", arguments: {} }]),
    toolResponse([{ id: "s2", name: "skill__queue_next", arguments: {} }]),
    // Run 5: duplicate_wakeup_in_turn #1 -> duplicate_wakeup_in_turn #2 -> yields immediately
    toolResponse([{ id: "w1", name: "session__schedule_wakeup", arguments: {} }]),
    toolResponse([{ id: "w2", name: "session__schedule_wakeup", arguments: {} }]),
    // Run 6: execution_in_progress #1 -> execution_in_progress #2 -> yields immediately
    toolResponse([{ id: "e1", name: "session__schedule_wakeup_active", arguments: {} }]),
    toolResponse([{ id: "e2", name: "session__schedule_wakeup_active", arguments: {} }]),
    // Run 7: mixed ping-pong (redundant_status_poll -> duplicate_wakeup_in_turn) -> yields immediately
    toolResponse([{ id: "m1", name: "skill__status", arguments: {} }]),
    toolResponse([{ id: "m2", name: "session__schedule_wakeup", arguments: {} }]),
    // Run 8: resource_busy #1 -> resource_busy #2 -> yields immediately
    toolResponse([{ id: "b1", name: "skill__execute", arguments: {} }]),
    toolResponse([{ id: "b2", name: "skill__execute", arguments: {} }]),
    // Run 9: duplicate_wakeup_in_turn -> interleaved read/pivot -> duplicate_wakeup_in_turn -> yields immediately
    toolResponse([{ id: "i1", name: "session__schedule_wakeup", arguments: {} }]),
    toolResponse([{ id: "i2", name: "context__workspace", arguments: {} }]),
    toolResponse([{ id: "i3", name: "session__schedule_wakeup", arguments: {} }]),
    textResponse("never reached"),
  ]);

  const loopProfiles = {
    ...profiles,
    fast: {
      ...profiles.fast,
      maxModelCalls: 8,
      maxToolCalls: 8,
    },
  };
  const harness = await createRuntimeHarness(provider, loopProfiles, {
    tools: {
      initial: [
        statusTool,
        resultTool,
        queueNextTool,
        dupWakeupTool,
        activeExecWakeupTool,
        resourceBusyExecuteTool,
        pivotTool,
      ],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_redundant_poll_yield",
  });

  const run1 = await runtime.run({
    trigger: { type: "user_input", content: "pivot case" },
  });
  assert.equal(run1.status, "completed");
  assert.equal(provider.requests.length, 4);

  const cases = [
    ["redundant_status_poll loop", 6],
    ["redundant_result_poll loop", 8],
    ["no_active_execution loop", 10],
    ["duplicate_wakeup_in_turn loop", 12],
    ["execution_in_progress loop", 14],
    ["mixed redundant_status_poll + duplicate_wakeup_in_turn ping-pong", 16],
    ["resource_busy loop", 18],
    ["interleaved duplicate_wakeup_in_turn loop", 21],
  ] as const;

  for (const [label, expectedRequests] of cases) {
    const run = await runtime.run({
      trigger: { type: "user_input", content: label },
    });
    assert.equal(run.status, "completed", label);
    assert.equal(run.endReason, "task_report", label);
    assert.equal(
      provider.requests.length,
      expectedRequests,
      `${label}: must yield after 2nd consecutive no-progress guard batch`,
    );
  }

  await runtime.closeSession(session.id);
});

test("reasoning.resolveRunProfile applies a per-run profile and falls back when undefined", async (t) => {
  const provider = createFakeProvider([
    textResponse("retrospective"),
    textResponse("normal"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: {
      resolveRunProfile: ({ trigger, profile }) =>
        trigger.type === "execution_completed"
          ? { ...profile, model: "override-model" }
          : undefined,
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_resolve_run_profile",
  });

  const overridden = await runtime.run({
    trigger: {
      type: "execution_completed",
      externalExecutionId: "exec_profile",
      result: {},
    },
  });
  assert.equal(overridden.status, "completed");
  assert.equal(provider.requests[0]?.model, "override-model");

  const normal = await runtime.run({
    trigger: { type: "user_input", content: "continue" },
  });
  assert.equal(normal.status, "completed");
  assert.equal(
    provider.requests[1]?.model,
    "fast-model",
    "an undefined override keeps the base profile"
  );

  await runtime.closeSession(session.id);
});

test("reasoning.resolveRunProfile rejects an invalid per-run profile", async (t) => {
  const provider = createFakeProvider([textResponse("unused")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    reasoning: {
      resolveRunProfile: () => ({ mode: "fast" }) as never,
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_resolve_run_profile_invalid",
  });

  await assert.rejects(
    runtime.run({ trigger: { type: "user_input", content: "plan" } }),
    (error: unknown) => {
      assert.ok(isReasoningError(error), String(error));
      assert.equal(error.code, "invalid_input");
      return true;
    }
  );
  assert.equal(provider.requests.length, 0);

  await runtime.closeSession(session.id);
});

test("getActiveRunTrigger exposes the active Run trigger scoped by session and clears on exit", async (t) => {
  let observedDuringRun: {
    unscoped: unknown;
    matchingSession: unknown;
    otherSession: unknown;
  } | null = null;
  let runtime!: ReturnType<typeof createMindRuntimeInst>;
  let sessionId = "";
  const provider = createFakeProvider([
    async () => {
      observedDuringRun = {
        unscoped: runtime.getActiveRunTrigger?.(),
        matchingSession: runtime.getActiveRunTrigger?.(sessionId),
        otherSession: runtime.getActiveRunTrigger?.("ses_other"),
      };
      return textResponse("done");
    },
  ]);
  const harness = await createRuntimeHarness(provider, profiles);
  t.after(harness.cleanup);
  runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_active_run_trigger",
  });
  sessionId = session.id;

  assert.equal(runtime.getActiveRunTrigger?.(), null, "idle runtime has no active trigger");
  assert.equal(runtime.getActiveRunTrigger?.(session.id), null);

  const trigger = { type: "scheduled" as const, reason: "macro_retrospective" };
  const result = await runtime.run({ trigger });
  assert.equal(result.status, "completed");
  assert.deepEqual(observedDuringRun, {
    unscoped: trigger,
    matchingSession: trigger,
    otherSession: null,
  });
  assert.equal(runtime.getActiveRunTrigger?.(), null, "trigger clears when Run finishes");
  assert.equal(runtime.getActiveRunTrigger?.(session.id), null);

  await runtime.closeSession(session.id);
});

test("reasoning.isReadOnlyExecution skips completed read-only probes when counting consecutiveExecutionFailures", async (t) => {
  const cases = [
    {
      label: "completed read-only probes interleaved via tool result and runtime_notice do not reset failure streak",
      readOnlyIds: new Set(["exec_ro_tool", "exec_ro_notice"]),
      expectedFinalMode: "deliberate" as const,
    },
    {
      label: "completed mutating execution resets failure streak and stays fast",
      readOnlyIds: new Set(["exec_ro_tool"]),
      expectedFinalMode: "fast" as const,
    },
  ];

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const provider = createFakeProvider([
        // Run 1: fail exec_1, then complete exec_ro_tool (via tool message)
        toolResponse([
          { id: "c1", name: "skill__execute", arguments: { value: "exec_1:failed" } },
          { id: "c2", name: "skill__execute", arguments: { value: "exec_ro_tool:completed" } },
        ]),
        textResponse("run 1 done"),
        // Run 2: fail exec_2
        toolResponse([
          { id: "c3", name: "skill__execute", arguments: { value: "exec_2:failed" } },
        ]),
        textResponse("run 2 done"),
        // Run 3: execution_completed event writes runtime_notice for exec_ro_notice
        textResponse("observed completion notice"),
        // Run 4: fail exec_3
        toolResponse([
          { id: "c4", name: "skill__execute", arguments: { value: "exec_3:failed" } },
        ]),
        textResponse("run 4 done"),
        // Run 5: evaluate escalation based on consecutiveExecutionFailures (default threshold = 3)
        textResponse("run 5 decision"),
      ]);
      const harness = await createRuntimeHarness(provider, profiles, {
        tools: {
          initial: [
            testTool({
              name: "skill__execute",
              handler: async ({ value }) => {
                const [id, executionStatus] = String(value).split(":");
                return {
                  status: executionStatus === "failed" ? ("failed" as const) : ("completed" as const),
                  content: `${id}:${executionStatus}`,
                  externalExecutionId: id,
                  metadata: { executionStatus },
                };
              },
            }),
          ],
        },
        reasoning: {
          isReadOnlyExecution: (executionId) => tc.readOnlyIds.has(executionId),
        },
      });
      t.after(harness.cleanup);
      const runtime = createMindRuntimeInst(harness.options);
      t.after(() => runtime.shutdown());

      const session = await runtime.createSession({
        worldSessionId: `world_ro_failures_${tc.expectedFinalMode}`,
      });
      await runtime.run({ trigger: { type: "user_input", content: "step 1" } });
      await runtime.run({ trigger: { type: "user_input", content: "step 2" } });
      const published = await runtime.publishEvent({
        signal: {
          id: `evt_ro_notice_${tc.expectedFinalMode}`,
          sessionId: session.id,
          gameId: "test",
          source: "execution",
          category: "execution",
          type: "execution_completed",
          urgency: "high",
          summary: "Execution exec_ro_notice completed: read-only probe finished.",
          timestamp: 1_000,
          payload: { executionId: "exec_ro_notice" },
        },
      });
      assert.equal(published.wakeup?.started, true, tc.label);
      await waitFor(
        async () => (await readSessionRecords(harness.storage, session.id)).runs.length >= 3 &&
          (await readSessionRecords(harness.storage, session.id)).runs[2]?.status === "completed",
        "execution_completed wakeup run"
      );
      await runtime.run({ trigger: { type: "user_input", content: "step 4" } });
      await runtime.run({ trigger: { type: "user_input", content: "step 5" } });

      const { runs } = await readSessionRecords(harness.storage, session.id);
      assert.equal(runs.at(-1)?.reasoningMode, tc.expectedFinalMode, tc.label);
      await runtime.closeSession(session.id);
    });
  }
});

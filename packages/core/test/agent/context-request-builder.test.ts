import assert from "node:assert/strict";
import test from "node:test";

import {
  createContextAgentRequestBuilder,
  type ContextBuildFailure,
} from "@ludensagent/core/agent/context-request-builder.ts";
import { AgentLoopError } from "@ludensagent/core/agent/errors.ts";
import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import type {
  CompactionRequest,
  CompactionResult,
  ContextBuildResult,
  ContextEngine,
  ContextProfile,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createEchoTool } from "@ludensagent/core/tools/examples/index.ts";
import { userMessage } from "../session/helpers.ts";
import {
  createAgentHarness,
  runInputOf,
  textResponse,
  toolResponse,
} from "./helpers.ts";
import { testTool } from "../tools/helpers.ts";

const profile: ContextProfile = {
  mode: "fast",
  budget: { maxInputTokens: 10_000, maxOutputTokens: 123 },
  maxHistoryMessages: 10,
  maxDynamicEntries: 10,
  retrieval: "minimal",
};

const tool: ToolDefinition = {
  name: "inspect",
  description: "inspect something",
  parameters: { type: "object" },
};

const compactProfile: ContextProfile = {
  ...profile,
  budget: { maxInputTokens: 200, maxOutputTokens: 123 },
};

const assistantMessage = (id: string, content: string): MindMessage => ({
  id,
  role: "assistant",
  content,
  createdAt: 2000,
});

async function createCompactionHarness() {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    trigger: { type: "user_input", content: "hello" },
    userMessage: userMessage("msg_user", undefined, { content: "hello" }),
  });
  await harness.manager.appendMessages(harness.session.id, [
    assistantMessage("msg_old_a", "a".repeat(4_000)),
    userMessage("msg_old_u", undefined, { content: "hello" }),
    assistantMessage("msg_cur_a", "done"),
  ]);
  return harness;
}

function engineFor(sessions: SessionManager) {
  return createContextEngine({
    sessions,
    prompts: {
      systemPrompt: () => "SYSTEM PROMPT",
      runtimeInstructions: () => "",
    },
    validateModelRequest,
  });
}

function isInvalidInput(error: unknown): boolean {
  assert.ok(error instanceof AgentLoopError);
  assert.equal(error.code, "invalid_input");
  return true;
}

function expectInvalid(promise: Promise<unknown>, label: string) {
  return assert.rejects(promise, isInvalidInput, label);
}

function expectContextError(promise: Promise<unknown>, code: string) {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ContextError);
    assert.equal(error.code, code);
    return true;
  });
}

test("adapter builds through the engine with caller-owned inputs", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    trigger: { type: "user_input", content: "hello" },
  });
  try {
    const results: ContextBuildResult[] = [];
    const sessionId = harness.session.id;
    const before = await harness.manager.getTranscript(sessionId);
    const builder = createContextAgentRequestBuilder({
      engine: engineFor(harness.manager),
      model: "engine-model",
      profile,
      trigger: harness.turn.trigger,
      focus: () => ({ activeTaskIds: ["task_1"] }),
      signals: () => [
        { id: "s1", kind: "event", summary: "ping", createdAt: 1 },
      ],
      reasoning: () => ({ enabled: true, effort: "low" }),
      retrievalPlan: () => ({ sources: ["memory"] }),
      generateModelCallId: () => "mcall_adapter",
      onBuild: (result) => {
        results.push(result);
      },
    });

    const request = await builder.build({
      ...runInputOf(harness, {
        ...harness.budget,
        maxOutputTokens: 64,
      }),
      tools: [tool],
    });

    assert.equal(request.requestId, "mcall_adapter");
    assert.equal(request.model, "engine-model");
    assert.equal(request.maxOutputTokens, 64);
    assert.deepEqual(request.tools, [tool]);
    assert.deepEqual(request.reasoning, { enabled: true, effort: "low" });
    assert.equal(request.messages[0].role, "system");
    assert.match(request.messages[0].content ?? "", /SYSTEM PROMPT/);
    assert.equal(
      request.messages.filter((message) => message.id === "msg_user").length,
      1
    );
    assert.equal(results.length, 1);
    assert.ok(results[0].selectedEntryIds.includes("state:tasks"));
    assert.ok(results[0].selectedEntryIds.includes("signal:s1"));
    assert.deepEqual(results[0].unavailableSources, ["memory"]);
    assert.equal(results[0].trace.modelCallId, "mcall_adapter");
    assert.deepEqual(await harness.manager.getTranscript(sessionId), before);

    const emptyTools = await builder.build({
      ...runInputOf(harness),
      tools: [],
    });
    assert.deepEqual(emptyTools.tools, []);
  } finally {
    await harness.cleanup();
  }
});

test("an async signal resolver receives the build signal", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    trigger: { type: "user_input", content: "hello" },
  });
  try {
    const seen: Array<AbortSignal | undefined> = [];
    const results: ContextBuildResult[] = [];
    const builder = createContextAgentRequestBuilder({
      engine: engineFor(harness.manager),
      model: "engine-model",
      profile,
      trigger: harness.turn.trigger,
      signals: async (input) => {
        seen.push(input.signal);
        return [{ id: "async", kind: "event", summary: "ready", createdAt: 1 }];
      },
      generateModelCallId: () => "mcall_async",
      onBuild: (result) => {
        results.push(result);
      },
    });
    const controller = new AbortController();
    const request = await builder.build(
      {
        ...runInputOf(harness, {
          ...harness.budget,
          maxOutputTokens: 64,
        }),
        tools: [tool],
      },
      controller.signal
    );
    assert.equal(seen.length, 1);
    assert.ok(seen[0] !== undefined);
    assert.ok(results[0]?.selectedEntryIds.includes("signal:async"));
    assert.match(
      request.messages.map((message) => message.content ?? "").join("\n"),
      /\[signal:async\] \(event, current, source\)\nready/
    );
  } finally {
    await harness.cleanup();
  }
});

test("adapter resolves the model and profile per run", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    trigger: { type: "user_input", content: "hello" },
  });
  try {
    const traces: string[] = [];
    const deliberateProfile: ContextProfile = {
      ...profile,
      mode: "deliberate",
      retrieval: "full",
    };
    const builder = createContextAgentRequestBuilder({
      engine: engineFor(harness.manager),
      model: (input) =>
        input.reasoningMode === "fast"
          ? "fast-model"
          : "deliberate-model",
      profile: (input) =>
        input.reasoningMode === "fast" ? profile : deliberateProfile,
      trigger: harness.turn.trigger,
      onBuild: (result) => {
        traces.push(result.trace.profileMode);
      },
    });
    const base = { ...runInputOf(harness), tools: [] };

    const fast = await builder.build({ ...base, reasoningMode: "fast" });
    const deliberate = await builder.build({
      ...base,
      reasoningMode: "deliberate",
    });
    assert.equal(fast.model, "fast-model");
    assert.equal(deliberate.model, "deliberate-model");
    assert.equal(fast.maxOutputTokens, 123);
    assert.equal(deliberate.maxOutputTokens, 123);
    assert.deepEqual(traces, ["fast", "deliberate"]);

    const empty = createContextAgentRequestBuilder({
      engine: engineFor(harness.manager),
      model: () => "",
      profile,
      trigger: harness.turn.trigger,
    });
    await expectInvalid(empty.build(base), "empty resolved model");
  } finally {
    await harness.cleanup();
  }
});

test("adapter validates options and generated model call ids", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    trigger: { type: "user_input", content: "hello" },
  });
  try {
    const engine = engineFor(harness.manager);
    const valid = {
      engine,
      model: "engine-model",
      profile,
      trigger: harness.turn.trigger,
    };
    const cases: Array<{ name: string; options: unknown }> = [
      { name: "empty model", options: { ...valid, model: "" } },
      { name: "invalid model type", options: { ...valid, model: 42 } },
      { name: "missing engine", options: { ...valid, engine: {} } },
      { name: "missing profile", options: { ...valid, profile: undefined } },
      { name: "missing trigger", options: { ...valid, trigger: undefined } },
      {
        name: "invalid id generator",
        options: { ...valid, generateModelCallId: 1 },
      },
      { name: "invalid build hook", options: { ...valid, onBuild: 1 } },
      {
        name: "invalid build error hook",
        options: { ...valid, onBuildError: 1 },
      },
      {
        name: "invalid auto compact",
        options: { ...valid, autoCompact: "yes" },
      },
      {
        name: "invalid compact hook",
        options: { ...valid, onCompact: 1 },
      },
      {
        name: "invalid compact target",
        options: { ...valid, compactTargetTokens: 0 },
      },
      {
        name: "invalid compact target type",
        options: { ...valid, compactTargetTokens: "many" },
      },
    ];
    for (const { name, options } of cases) {
      assert.throws(
        () => createContextAgentRequestBuilder(options as never),
        isInvalidInput,
        name
      );
    }

    const input = {
      ...runInputOf(harness),
      tools: [],
    };
    const zeroOutput = createContextAgentRequestBuilder({
      ...valid,
      profile: {
        ...profile,
        budget: { ...profile.budget, maxOutputTokens: 0 },
      },
    });
    await expectInvalid(zeroOutput.build(input), "zero profile output budget");

    const zeroRunCap = createContextAgentRequestBuilder(valid);
    await expectInvalid(
      zeroRunCap.build({
        ...input,
        budget: { ...input.budget, maxOutputTokens: 0 },
      }),
      "zero run output cap"
    );

    const modeMismatch = createContextAgentRequestBuilder({
      ...valid,
      profile: { ...profile, mode: "deliberate" },
    });
    await expectInvalid(modeMismatch.build(input), "mode mismatch");

    const badId = createContextAgentRequestBuilder({
      ...valid,
      generateModelCallId: () => "",
    });
    await expectInvalid(badId.build(input), "empty generated id");
  } finally {
    await harness.cleanup();
  }
});

test("agent loop builds every model call through the context engine", async () => {
  const traces: string[] = [];
  const harness = await createAgentHarness({
    trigger: { type: "user_input", content: "go" },
    userMessage: userMessage("msg_user", undefined, { content: "go" }),
    tools: [createEchoTool()],
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "hi" } },
      ]),
      textResponse("final"),
    ],
    requestBuilderFactory: ({ sessions, turn, model }) =>
      createContextAgentRequestBuilder({
        engine: engineFor(sessions),
        model,
        profile,
        trigger: turn.trigger,
        onBuild: (result) => {
          traces.push(result.trace.modelCallId);
        },
      }),
  });
  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "final_response");
    assert.equal(harness.provider.requests.length, 2);
    for (const request of harness.provider.requests) {
      assert.equal(request.messages[0].role, "system");
      assert.match(request.messages[0].id, /^ctx_/);
      assert.equal(
        request.messages.filter((message) => message.id === "msg_user").length,
        1
      );
      assert.deepEqual(
        request.tools?.map((item) => item.name),
        ["example__echo"]
      );
    }
    assert.ok(
      harness.provider.requests[1].messages.some(
        (message) => message.role === "tool"
      )
    );
    assert.equal(traces.length, 2);
    assert.deepEqual(
      harness.provider.requests.map((request) => request.requestId),
      traces
    );
  } finally {
    await harness.cleanup();
  }
});

test("adapter compacts once and rebuilds with a fresh model call id", async () => {
  const harness = await createCompactionHarness();
  try {
    const real = engineFor(harness.manager);
    const buildSignals: Array<AbortSignal | undefined> = [];
    const compactInputs: CompactionRequest[] = [];
    const compactSignals: Array<AbortSignal | undefined> = [];
    let buildCalls = 0;
    const engine: ContextEngine = {
      ...real,
      async buildRequest(input, signal) {
        buildCalls += 1;
        buildSignals.push(signal);
        if (buildCalls === 1) {
          throw new ContextError("budget_exhausted", "over budget", {
            details: {
              breakdown: {
                system: 4,
                runtime: 0,
                dynamic: 0,
                history: 300,
                tools: 0,
                budget: 200,
                total: 304,
              },
              overspentBy: 104,
              tools: [],
            },
          });
        }
        return real.buildRequest(input, signal);
      },
      async compact(input, signal) {
        compactInputs.push(input);
        compactSignals.push(signal);
        return real.compact(input, signal);
      },
    };

    const failures: ContextBuildFailure[] = [];
    const built: string[] = [];
    const compactions: CompactionResult[] = [];
    let sequence = 0;
    const adapter = createContextAgentRequestBuilder({
      engine,
      model: "engine-model",
      profile: compactProfile,
      trigger: harness.turn.trigger,
      generateModelCallId: () => `mcall_${++sequence}`,
      onBuildError: (failure) => failures.push(failure),
      onBuild: (result) => built.push(result.trace.modelCallId),
      onCompact: (result) => compactions.push(result),
    });
    const controller = new AbortController();
    const request = await adapter.build(
      { ...runInputOf(harness), tools: [tool] },
      controller.signal
    );

    assert.equal(request.requestId, "mcall_2");
    assert.equal(buildCalls, 2);
    assert.deepEqual(buildSignals, [controller.signal, controller.signal]);
    assert.equal(compactInputs.length, 1);
    assert.equal(compactInputs[0].reason, "budget");
    assert.equal(compactInputs[0].targetTokens, 100);
    assert.equal(compactInputs[0].turnId, harness.turn.id);
    assert.equal(compactSignals[0], controller.signal);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].stage, "build");
    assert.equal(failures[0].code, "budget_exhausted");
    assert.equal(
      (failures[0].details as { overspentBy: number }).overspentBy,
      104
    );
    assert.equal(failures[0].modelCallId, "mcall_1");
    assert.deepEqual(built, ["mcall_2"]);
    assert.equal(compactions.length, 1);
    assert.ok(compactions[0].tokensAfter <= compactions[0].tokensBefore);
    assert.ok(compactions[0].checkpointId.startsWith("ckpt_"));
    assert.ok(
      (await harness.manager.getActiveContext(harness.session.id)).version > 0
    );
  } finally {
    await harness.cleanup();
  }
});

test("adapter reports a failed rebuild after one compaction", async () => {
  const harness = await createCompactionHarness();
  try {
    const real = engineFor(harness.manager);
    let buildCalls = 0;
    let compactCalls = 0;
    const failures: ContextBuildFailure[] = [];
    const engine: ContextEngine = {
      ...real,
      async buildRequest() {
        buildCalls += 1;
        throw new ContextError("budget_exhausted", "still over budget");
      },
      async compact(input, signal) {
        compactCalls += 1;
        return real.compact(input, signal);
      },
    };
    const adapter = createContextAgentRequestBuilder({
      engine,
      model: "engine-model",
      profile: compactProfile,
      trigger: harness.turn.trigger,
      generateModelCallId: (() => {
        let sequence = 0;
        return () => `mcall_${++sequence}`;
      })(),
      onBuildError: (failure) => failures.push(failure),
    });

    await expectContextError(
      adapter.build({ ...runInputOf(harness), tools: [] }),
      "budget_exhausted"
    );
    assert.equal(buildCalls, 2);
    assert.equal(compactCalls, 1);
    assert.deepEqual(
      failures.map((failure) => failure.stage),
      ["build", "rebuild"]
    );
    assert.deepEqual(
      failures.map((failure) => failure.modelCallId),
      ["mcall_1", "mcall_2"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("adapter reports compaction failure and does not rebuild", async () => {
  const harness = await createCompactionHarness();
  try {
    let buildCalls = 0;
    const failures: ContextBuildFailure[] = [];
    const engine: ContextEngine = {
      buildRequest: async () => {
        buildCalls += 1;
        throw new ContextError("budget_exhausted", "over budget");
      },
      compact: async () => {
        throw new ContextError("checkpoint_conflict", "conflict");
      },
      validate: async () => ({ valid: true, issues: [] }),
    };
    const adapter = createContextAgentRequestBuilder({
      engine,
      model: "engine-model",
      profile: compactProfile,
      trigger: harness.turn.trigger,
      onBuildError: (failure) => failures.push(failure),
    });

    await expectContextError(
      adapter.build({ ...runInputOf(harness), tools: [] }),
      "checkpoint_conflict"
    );
    assert.equal(buildCalls, 1);
    assert.deepEqual(
      failures.map((failure) => failure.stage),
      ["build", "compact"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("adapter does not auto-compact without a budget error or when disabled", async () => {
  const harness = await createCompactionHarness();
  try {
    const cases: Array<{
      name: string;
      error: unknown;
      autoCompact?: boolean;
    }> = [
      {
        name: "non-budget error",
        error: new ContextError("invalid_context", "bad context"),
      },
      {
        name: "generic error",
        error: new Error("provider port exploded"),
      },
      {
        name: "auto compaction disabled",
        error: new ContextError("budget_exhausted", "over budget", {
          details: {
            breakdown: {
              system: 4,
              runtime: 0,
              dynamic: 0,
              history: 300,
              tools: 0,
              budget: 200,
              total: 304,
            },
          },
        }),
        autoCompact: false,
      },
      {
        name: "fixed prompt over budget",
        error: new ContextError("budget_exhausted", "fixed prompt", {
          details: { budget: 200, fixedTokens: 250 },
        }),
      },
      {
        name: "mandatory content over budget",
        error: new ContextError("budget_exhausted", "mandatory", {
          details: {
            budget: 200,
            fixedTokens: 9,
            requiredTokens: 100,
            pinnedTokens: 100,
          },
        }),
      },
      {
        name: "tool definition cap",
        error: new ContextError("budget_exhausted", "too many tools", {
          details: { maxToolDefinitions: 0, toolNames: ["inspect"] },
        }),
      },
    ];
    for (const { name, error, autoCompact } of cases) {
      let compactCalls = 0;
      const failures: ContextBuildFailure[] = [];
      const engine: ContextEngine = {
        buildRequest: async () => {
          throw error;
        },
        compact: async () => {
          compactCalls += 1;
          throw new Error("compact must not run");
        },
        validate: async () => ({ valid: true, issues: [] }),
      };
      const adapter = createContextAgentRequestBuilder({
        engine,
        model: "engine-model",
        profile: compactProfile,
        trigger: harness.turn.trigger,
        ...(autoCompact === undefined ? {} : { autoCompact }),
        onBuildError: (failure) => failures.push(failure),
      });
      await assert.rejects(
        adapter.build({ ...runInputOf(harness), tools: [] }),
        (candidate: unknown) => candidate === error,
        name
      );
      assert.equal(compactCalls, 0, name);
      assert.deepEqual(
        failures.map((failure) => failure.stage),
        ["build"],
        name
      );
      if (error instanceof ContextError) {
        assert.equal(failures[0].code, error.code, name);
      } else {
        assert.equal(failures[0].code, undefined, name);
      }
      assert.equal(
        failures[0].message,
        error instanceof Error ? error.message : String(error),
        name
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("adapter rejects an invalid compaction target before writing", async () => {
  const harness = await createCompactionHarness();
  try {
    let compactCalls = 0;
    const engine: ContextEngine = {
      buildRequest: async () => {
        throw new ContextError("budget_exhausted", "over budget");
      },
      compact: async () => {
        compactCalls += 1;
        throw new Error("compact must not run");
      },
      validate: async () => ({ valid: true, issues: [] }),
    };
    const adapter = createContextAgentRequestBuilder({
      engine,
      model: "engine-model",
      profile: compactProfile,
      trigger: harness.turn.trigger,
      compactTargetTokens: () => 0,
    });
    await expectInvalid(
      adapter.build({ ...runInputOf(harness), tools: [] }),
      "invalid compact target"
    );
    assert.equal(compactCalls, 0);
  } finally {
    await harness.cleanup();
  }
});

test("adapter compacts a selector history overrun", async () => {
  const harness = await createCompactionHarness();
  try {
    const real = engineFor(harness.manager);
    let buildCalls = 0;
    let compactCalls = 0;
    const engine: ContextEngine = {
      ...real,
      async buildRequest(input, signal) {
        buildCalls += 1;
        if (buildCalls === 1) {
          throw new ContextError(
            "budget_exhausted",
            "selected context exceeds the input budget",
            {
              details: {
                budget: 200,
                fixedTokens: 9,
                dynamicTokens: 20,
                historyTokens: 300,
              },
            }
          );
        }
        return real.buildRequest(input, signal);
      },
      async compact(input, signal) {
        compactCalls += 1;
        return real.compact(input, signal);
      },
    };
    const adapter = createContextAgentRequestBuilder({
      engine,
      model: "engine-model",
      profile: compactProfile,
      trigger: harness.turn.trigger,
      generateModelCallId: (() => {
        let sequence = 0;
        return () => `mcall_${++sequence}`;
      })(),
    });
    const request = await adapter.build({
      ...runInputOf(harness),
      tools: [],
    });
    assert.equal(compactCalls, 1);
    assert.equal(request.requestId, "mcall_2");
  } finally {
    await harness.cleanup();
  }
});

test("maps exposure guidance to P3 runtimeGuidance", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    trigger: { type: "user_input", content: "hello" },
  });
  try {
    const builder = createContextAgentRequestBuilder({
      engine: engineFor(harness.manager),
      model: "fake-model",
      profile,
      trigger: { type: "user_input", content: "hello" },
      autoCompact: false,
    });

    const request = await builder.build({
      ...runInputOf(harness),
      tools: [],
      toolGuidance: "PACKAGE GUIDE",
    });

    assert.equal(request.messages[0].content, "SYSTEM PROMPT");
    assert.equal(request.messages[1].role, "system");
    assert.match(request.messages[1].content ?? "", /PACKAGE GUIDE/);
    assert.equal(request.messages[2].content, "hello");
    assert.equal(
      request.messages.length,
      3,
      "guidance lives in system2 and does not create an ephemeral tail"
    );
  } finally {
    await harness.cleanup();
  }
});

test("resolves an asynchronous focus before each Model Call", async () => {
  const harness = await createAgentHarness({
    responses: [
      toolResponse([{ id: "call_echo", name: "test__echo" }]),
      textResponse("done"),
    ],
    tools: [
      testTool({
        name: "test__echo",
        async handler() {
          return { status: "completed", content: "ok" };
        },
      }),
    ],
    requestBuilderFactory: ({ sessions, model }) => {
      let revision = 0;
      return createContextAgentRequestBuilder({
        engine: engineFor(sessions),
        model,
        profile,
        trigger: { type: "user_input", content: "hello" },
        focus: async () => {
          revision += 1;
          return { stateSummary: `workspace revision ${revision}` };
        },
      });
    },
  });
  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.endReason, "final_response");
    const contexts = harness.provider.requests.map(
      (request) =>
        request.messages
          .map((message) => message.content ?? "")
          .filter((content) => content.includes("<runtime_context>"))
          .at(-1) ?? ""
    );
    assert.match(contexts[0], /workspace revision 1/);
    assert.match(contexts[1], /workspace revision 2/);
  } finally {
    await harness.cleanup();
  }
});

test("forwards mode-resolved thinkingGuidance to P3 and rejects non-string values", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    trigger: { type: "user_input", content: "hello" },
  });
  try {
    const guidance = "Keep internal thinking concise (~60-150 words).";
    const deliberateProfile: ContextProfile = {
      ...profile,
      mode: "deliberate",
      retrieval: "full",
    };
    const builder = createContextAgentRequestBuilder({
      engine: engineFor(harness.manager),
      model: "deepseek-flash",
      profile: (input) =>
        input.reasoningMode === "fast" ? profile : deliberateProfile,
      trigger: harness.turn.trigger,
      reasoning: () => ({ enabled: true, effort: "low" }),
      thinkingGuidance: (input) =>
        input.reasoningMode === "fast" ? guidance : undefined,
    });
    const base = { ...runInputOf(harness), tools: [] };
    const fastReq = await builder.build({ ...base, reasoningMode: "fast" });
    const delibReq = await builder.build({
      ...base,
      reasoningMode: "deliberate",
    });
    assert.match(fastReq.messages.at(-1)?.content ?? "", new RegExp(guidance.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(
      delibReq.messages.some((m) => (m.content ?? "").includes(guidance)),
      false
    );

    const invalidBuilder = createContextAgentRequestBuilder({
      engine: engineFor(harness.manager),
      model: "deepseek-flash",
      profile,
      trigger: harness.turn.trigger,
      thinkingGuidance: (() => 123) as unknown as () => string,
    });
    await expectInvalid(
      invalidBuilder.build({ ...base, reasoningMode: "fast" }),
      "non-string resolved thinkingGuidance"
    );
  } finally {
    await harness.cleanup();
  }
});

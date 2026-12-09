import assert from "node:assert/strict";
import test from "node:test";

import { AgentLoopError } from "@ludensagent/core/agent/errors.ts";
import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import type { AgentRequestBuilder } from "@ludensagent/core/agent/types.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { ToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { createEchoTool } from "@ludensagent/core/tools/examples/index.ts";
import { delay, testTool } from "../tools/helpers.ts";
import {
  abortableResponse,
  createAgentHarness,
  createWaitTool,
  delayedResponse,
  metadataOf,
  runInputOf,
  textResponse,
  toolResponse,
} from "./helpers.ts";

test("stops at maxModelCalls after persisting tool results", async () => {
  const harness = await createAgentHarness({
    tools: [createEchoTool()],
    budget: { maxModelCalls: 1, maxToolCalls: 2 },
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "x" } },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "budget_exhausted");
    assert.equal(result.endReason, "budget_exhausted");
    assert.equal(result.modelCallCount, 1);
    assert.equal(result.toolCallCount, 1);
    assert.equal(result.finalMessage, undefined);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed"]
    );
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("closes deferred tool calls when maxToolCalls is reached", async () => {
  const harness = await createAgentHarness({
    tools: [createEchoTool()],
    budget: { maxModelCalls: 4, maxToolCalls: 1 },
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "one" } },
        { id: "call_2", name: "example__echo", arguments: { text: "two" } },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "budget_exhausted");
    assert.equal(result.toolCallCount, 1);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed"]
    );

    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool", "tool"]
    );
    const [executed, deferred] = transcript.slice(2);
    assert.equal(executed.toolCallId, "call_1");
    assert.equal(executed.metadata?.toolResultStatus, "completed");
    assert.equal(executed.metadata?.synthetic, undefined);

    assert.equal(deferred.toolCallId, "call_2");
    assert.equal(deferred.metadata?.toolResultStatus, "unknown");
    assert.equal(deferred.metadata?.synthetic, true);
    assert.equal(deferred.metadata?.kind, "runtime_notice");
    assert.match(deferred.content ?? "", /No result was observed/);
    assert.match(deferred.content ?? "", /tool call budget exhausted/);
    assert.match(deferred.content ?? "", /was not executed/);
    assert.equal(metadataOf(deferred).errorCode, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("does not execute tools when maxToolCalls is zero", async () => {
  let calls = 0;
  const harness = await createAgentHarness({
    tools: [
      testTool({
        name: "test__count",
        handler: async () => {
          calls += 1;
          return { status: "completed", content: "ran" };
        },
      }),
    ],
    budget: { maxModelCalls: 2, maxToolCalls: 0 },
    responses: [
      toolResponse([{ id: "call_1", name: "test__count" }]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "budget_exhausted");
    assert.equal(result.toolCallCount, 0);
    assert.equal(calls, 0);
    assert.equal(harness.provider.requests.length, 1);
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.equal(transcript[2].toolCallId, "call_1");
    assert.equal(transcript[2].metadata?.toolResultStatus, "unknown");
  } finally {
    await harness.cleanup();
  }
});

test("cancels an in-flight model call without persisting a response", async () => {
  const harness = await createAgentHarness({
    responses: [abortableResponse(), textResponse("never")],
  });
  const controller = new AbortController();

  try {
    const pending = harness.loop.run(runInputOf(harness), controller.signal);
    await delay(10);
    controller.abort();
    const result = await pending;

    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(result.modelCallCount, 1);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "interrupted"]
    );
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("persists cancelled tool results when cancellation lands during tools", async () => {
  const wait = createWaitTool();
  const harness = await createAgentHarness({
    tools: [wait.tool],
    responses: [
      toolResponse([
        { id: "call_1", name: "test__wait" },
        { id: "call_2", name: "test__wait" },
      ]),
      textResponse("never"),
    ],
  });
  const controller = new AbortController();

  try {
    const pending = harness.loop.run(runInputOf(harness), controller.signal);
    await delay(10);
    controller.abort();
    const result = await pending;

    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(result.toolCallCount, 2);
    assert.equal(wait.calls(), 1);
    assert.equal(harness.provider.requests.length, 1);

    const transcript = await harness.manager.getTranscript(harness.session.id);
    const toolMessages = transcript.filter(
      (message) => message.role === "tool"
    );
    assert.deepEqual(
      toolMessages.map((message) => message.toolCallId),
      ["call_1", "call_2"]
    );
    assert.deepEqual(
      toolMessages.map((message) => message.metadata?.toolResultStatus),
      ["cancelled", "cancelled"]
    );
    assert.deepEqual(
      toolMessages.map((message) => metadataOf(message).errorCode),
      ["aborted", "aborted"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("cancellation during tool batch commit wins over task_report", async () => {
  const controller = new AbortController();
  const harness = await createAgentHarness({
    tools: [testTool()],
    responses: [
      toolResponse([{ id: "call_1", name: "test__noop" }]),
      textResponse("never"),
    ],
    afterToolBatchCommitted: () => {
      controller.abort();
      return { endRun: true };
    },
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      controller.signal
    );

    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "interrupted"]
    );

    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
    assert.equal(
      transcript[2]?.metadata?.toolResultStatus,
      "completed",
      "the tool result was committed before cancellation"
    );
  } finally {
    await harness.cleanup();
  }
});

test("tool batch completion ends the run as task_report", async () => {
  const harness = await createAgentHarness({
    tools: [testTool()],
    responses: [
      toolResponse([{ id: "call_1", name: "test__noop" }]),
      textResponse("never"),
    ],
    afterToolBatchCommitted: () => ({ endRun: true }),
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "task_report");
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed"]
    );

    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("run deadline cancels tools and fails the run with timeout", async () => {
  const wait = createWaitTool();
  const harness = await createAgentHarness({
    tools: [wait.tool],
    budget: { maxDurationMs: 30 },
    responses: [
      toolResponse([{ id: "call_1", name: "test__wait" }]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "timeout");
    assert.equal(result.modelCallCount, 1);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "failed"]
    );
    assert.equal(harness.runUpdates[1].failure?.code, "timeout");

    const transcript = await harness.manager.getTranscript(harness.session.id);
    const toolMessage = transcript.find((message) => message.role === "tool");
    assert.ok(toolMessage !== undefined);
    assert.equal(toolMessage.metadata?.toolResultStatus, "cancelled");
  } finally {
    await harness.cleanup();
  }
});

test("run deadline bounds a provider that ignores the signal", async () => {
  const harness = await createAgentHarness({
    budget: { maxDurationMs: 10 },
    responses: [delayedResponse(50, textResponse("late"))],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "timeout");
    assert.equal(result.modelCallCount, 1);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "failed"]
    );
    await delay(60);
  } finally {
    await harness.cleanup();
  }
});

test("stops without re-executing tools when tool results cannot be persisted", async () => {
  let calls = 0;
  let closeCalls = 0;
  const harness = await createAgentHarness({
    tools: [
      testTool({
        name: "test__count",
        handler: async () => {
          calls += 1;
          return { status: "completed", content: "ran" };
        },
      }),
    ],
    responses: [
      toolResponse([{ id: "call_1", name: "test__count" }]),
      textResponse("never"),
    ],
    wrapSessions: (sessions) => ({
      ...sessions,
      async appendMessages(sessionId, messages) {
        if (messages.some((message) => message.role === "tool")) {
          throw new Error("storage failure");
        }
        return sessions.appendMessages(sessionId, messages);
      },
      async closeUnresolvedToolCalls(sessionId, runId, reason) {
        closeCalls += 1;
        return sessions.closeUnresolvedToolCalls(sessionId, runId, reason);
      },
    }),
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "internal_error");
    assert.equal(calls, 1);
    assert.equal(closeCalls, 1);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "failed"]
    );
    assert.equal(harness.runUpdates[1].failure?.code, "internal_error");

    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
    assert.equal(transcript[2].toolCallId, "call_1");
    assert.equal(transcript[2].metadata?.toolResultStatus, "unknown");
    assert.equal(transcript[2].metadata?.synthetic, true);
  } finally {
    await harness.cleanup();
  }
});

test("stops without executing tools when the assistant message cannot be persisted", async () => {
  let calls = 0;
  let closeCalls = 0;
  const harness = await createAgentHarness({
    tools: [
      testTool({
        name: "test__count",
        handler: async () => {
          calls += 1;
          return { status: "completed", content: "ran" };
        },
      }),
    ],
    responses: [
      toolResponse([{ id: "call_1", name: "test__count" }]),
      textResponse("never"),
    ],
    wrapSessions: (sessions) => ({
      ...sessions,
      async appendMessages(sessionId, messages) {
        if (messages.some((message) => message.role === "assistant")) {
          throw new Error("storage failure");
        }
        return sessions.appendMessages(sessionId, messages);
      },
      async closeUnresolvedToolCalls(sessionId, runId, reason) {
        closeCalls += 1;
        return sessions.closeUnresolvedToolCalls(sessionId, runId, reason);
      },
    }),
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "internal_error");
    assert.equal(calls, 0);
    assert.equal(closeCalls, 0);
    assert.equal(harness.provider.requests.length, 1);
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("stops when the caller aborts during request construction", async () => {
  const controller = new AbortController();
  const harness = await createAgentHarness({
    responses: [textResponse("never")],
    requestBuilder: {
      async build() {
        controller.abort();
        return {
          requestId: "mcall_aborted",
          model: "fake-model",
          messages: [
            { id: "msg_placeholder", role: "user", content: "x", createdAt: 1 },
          ],
          tools: [],
          maxOutputTokens: 16,
        };
      },
    },
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      controller.signal
    );
    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(result.modelCallCount, 0);
    assert.equal(harness.provider.requests.length, 0);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "interrupted"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("fails when the run counter cannot be incremented", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("never")],
    wrapSessions: (sessions) => ({
      ...sessions,
      async incrementRunCounters(sessionId, runId, delta) {
        if ((delta.modelCalls ?? 0) > 0) {
          throw new Error("counter failure");
        }
        return sessions.incrementRunCounters(sessionId, runId, delta);
      },
    }),
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "internal_error");
    assert.equal(harness.provider.requests.length, 0);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "failed"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("returns a failed result when the terminal run state cannot be recorded", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    wrapSessions: (sessions) => ({
      ...sessions,
      async updateRunStatus(sessionId, runId, status, failure) {
        if (status === "completed") {
          throw new Error("cannot complete");
        }
        return sessions.updateRunStatus(sessionId, runId, status, failure);
      },
    }),
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "internal_error");
    assert.equal(result.finalMessage?.content, "done");
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("rejects a running result without an execution id", async () => {
  const dispatcher: ToolDispatcher = {
    async dispatch(calls) {
      return calls.map((call) => ({
        callId: call.id,
        status: "running",
        content: "accepted",
      }));
    },
  };
  const harness = await createAgentHarness({
    tools: [createEchoTool()],
    dispatcher,
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "x" } },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "tool_protocol_error");
    assert.equal(
      harness.runUpdates[1].failure?.code,
      "tool_protocol_error"
    );
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
    assert.equal(transcript[2].metadata?.toolResultStatus, "unknown");
    assert.equal(transcript[2].metadata?.synthetic, true);
  } finally {
    await harness.cleanup();
  }
});

test("rejects invalid dispatcher results before persistence", async (t) => {
  const cases: Array<{ name: string; result: Record<string, unknown> }> = [
    {
      name: "invalid status",
      result: { status: "done", content: "x" },
    },
    {
      name: "non-string content",
      result: { status: "completed", content: 1 },
    },
    {
      name: "invalid execution id",
      result: {
        status: "completed",
        content: "x",
        externalExecutionId: 1,
      },
    },
    {
      name: "non-object metadata",
      result: {
        status: "completed",
        content: "x",
        metadata: [],
      },
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const dispatcher: ToolDispatcher = {
        async dispatch(calls) {
          return calls.map((call) => ({
            callId: call.id,
            ...testCase.result,
          })) as never;
        },
      };
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        dispatcher,
        responses: [
          toolResponse([
            { id: "call_1", name: "example__echo", arguments: { text: "x" } },
          ]),
          textResponse("never"),
        ],
      });
      try {
        const result = await harness.loop.run(
          runInputOf(harness),
          new AbortController().signal
        );
        assert.equal(result.status, "failed");
        assert.equal(result.endReason, "tool_protocol_error");
        const transcript = await harness.manager.getTranscript(
          harness.session.id
        );
        assert.deepEqual(
          transcript.map((message) => message.role),
          ["user", "assistant", "tool"]
        );
        assert.equal(transcript[2].metadata?.toolResultStatus, "unknown");
      } finally {
        await harness.cleanup();
      }
    });
  }
});

test("rejects dispatcher results that do not pair with the dispatched calls", async () => {
  const dispatcher: ToolDispatcher = {
    async dispatch(calls) {
      return calls.map(() => ({
        callId: "other_call",
        status: "completed",
        content: "wrong pairing",
      }));
    },
  };
  const harness = await createAgentHarness({
    tools: [createEchoTool()],
    dispatcher,
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "x" } },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "tool_protocol_error");
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
    assert.equal(transcript[2].metadata?.toolResultStatus, "unknown");
  } finally {
    await harness.cleanup();
  }
});

test("abort takes precedence over tool budget exhaustion", async () => {
  const wait = createWaitTool();
  const harness = await createAgentHarness({
    tools: [wait.tool],
    budget: { maxModelCalls: 4, maxToolCalls: 1 },
    responses: [
      toolResponse([
        { id: "call_1", name: "test__wait" },
        { id: "call_2", name: "test__wait" },
      ]),
      textResponse("never"),
    ],
  });
  const controller = new AbortController();

  try {
    const pending = harness.loop.run(runInputOf(harness), controller.signal);
    await delay(10);
    controller.abort();
    const result = await pending;

    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(result.toolCallCount, 1);
    assert.equal(wait.calls(), 1);
    const transcript = await harness.manager.getTranscript(harness.session.id);
    const toolMessages = transcript.filter(
      (message) => message.role === "tool"
    );
    assert.deepEqual(
      toolMessages.map((message) => message.toolCallId),
      ["call_1", "call_2"]
    );
    assert.deepEqual(
      toolMessages.map((message) => message.metadata?.toolResultStatus),
      ["cancelled", "unknown"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("closes pending calls when the dispatcher throws", async () => {
  let closeCalls = 0;
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      throw new Error("dispatch failure");
    },
  };
  const harness = await createAgentHarness({
    tools: [createEchoTool()],
    dispatcher,
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "x" } },
      ]),
      textResponse("never"),
    ],
    wrapSessions: (sessions) => ({
      ...sessions,
      async closeUnresolvedToolCalls(sessionId, runId, reason) {
        closeCalls += 1;
        return sessions.closeUnresolvedToolCalls(sessionId, runId, reason);
      },
    }),
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "internal_error");
    assert.equal(closeCalls, 1);
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
    assert.equal(transcript[2].metadata?.toolResultStatus, "unknown");
  } finally {
    await harness.cleanup();
  }
});

test("rejects a dispatcher result count mismatch and closes pending calls", async () => {
  const dispatcher: ToolDispatcher = {
    async dispatch() {
      return [];
    },
  };
  const harness = await createAgentHarness({
    tools: [createEchoTool()],
    dispatcher,
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "x" } },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "tool_protocol_error");
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool"]
    );
    assert.equal(transcript[2].metadata?.toolResultStatus, "unknown");
  } finally {
    await harness.cleanup();
  }
});

test("agent loop factory rejects invalid injected functions", () => {
  const deps = {
    sessions: {} as SessionManager,
    tools: {} as ToolRegistry,
    dispatcher: {} as ToolDispatcher,
    provider: {} as ModelProvider,
    requestBuilder: {} as AgentRequestBuilder,
  };

  for (const patch of [
    { clock: "nope" },
    { generateMessageId: "nope" },
  ]) {
    assert.throws(
      () =>
        createAgentLoop({
          ...deps,
          ...patch,
        } as never),
      (error: unknown) =>
        error instanceof AgentLoopError && error.code === "invalid_input"
    );
  }
});

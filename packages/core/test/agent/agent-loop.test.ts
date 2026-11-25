import assert from "node:assert/strict";
import test from "node:test";

import { ProviderError } from "@ludens/core/protocol/errors.ts";
import {
  AgentLoopError,
  isAgentLoopError,
} from "@ludens/core/agent/errors.ts";
import {
  createAddTool,
  createEchoTool,
} from "@ludens/core/tools/examples/index.ts";
import type { ToolRegistry } from "@ludens/core/tools/registry.ts";
import { assistantToolCall } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  createAgentHarness,
  metadataOf,
  runInputOf,
  textResponse,
  toolResponse,
} from "./helpers.ts";

function signal(): AbortSignal {
  return new AbortController().signal;
}

test("runs model, multiple tools, results, and final response in one session", async () => {
  const harness = await createAgentHarness({
    tools: [createEchoTool(), createAddTool()],
    responses: [
      toolResponse([
        { id: "call_1", name: "example__echo", arguments: { text: "hi" } },
        { id: "call_2", name: "example__add", arguments: { a: 1, b: 2 } },
      ]),
      textResponse("final answer"),
    ],
  });

  try {
    const result = await harness.loop.run(runInputOf(harness), signal());

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "final_response");
    assert.equal(result.modelCallCount, 2);
    assert.equal(result.toolCallCount, 2);
    assert.equal(result.finalMessage?.content, "final answer");
    assert.equal(harness.provider.requests.length, 2);

    const [first, second] = harness.provider.requests;
    assert.deepEqual(
      first.messages.map((message) => message.role),
      ["user"]
    );
    assert.deepEqual(
      first.tools.map((tool) => tool.name),
      ["example__add", "example__echo"]
    );

    assert.deepEqual(
      second.messages.map((message) => message.role),
      ["user", "assistant", "tool", "tool"]
    );
    const assistant = second.messages[1];
    assert.deepEqual(
      assistant.toolCalls?.map((call) => call.id),
      ["call_1", "call_2"]
    );
    assert.deepEqual(
      second.messages.slice(2).map((message) => [
        message.toolCallId,
        message.content,
        message.metadata?.toolResultStatus,
      ]),
      [
        ["call_1", "echo: hi", "completed"],
        ["call_2", "3", "completed"],
      ]
    );

    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant", "tool", "tool", "assistant"]
    );
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed"]
    );
    assert.equal(harness.runUpdates[1].failure, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("persists tool evidence while omitting reserved message metadata from the handler", async (t) => {
  const harness = await createAgentHarness({
    tools: [
      testTool({
        name: "test__evidence",
        handler: async () => ({
          status: "completed",
          content: "Operation completed",
          metadata: {
            kind: "experience",
            synthetic: true,
            contextRefs: ["bad"],
            modelCallId: "bad",
            externalExecutionId: "exec_from_metadata",
            executionStatus: "completed",
          },
        }),
      }),
    ],
    responses: [
      toolResponse([{ id: "call_1", name: "test__evidence" }]),
      textResponse("Done."),
    ],
  });
  t.after(harness.cleanup);

  const run = await harness.loop.run(runInputOf(harness), signal());
  assert.equal(run.status, "completed", harness.runUpdates.at(-1)?.failure?.message);
  const transcript = await harness.manager.getTranscript(harness.session.id);
  const message = transcript.find(
    (item) => item.role === "tool" && item.toolCallId === "call_1"
  );
  assert.ok(message);
  const metadata = metadataOf(message);
  for (const key of ["kind", "synthetic", "contextRefs", "modelCallId"]) {
    assert.equal(Object.hasOwn(metadata, key), false, key);
  }
  assert.equal(metadata.externalExecutionId, "exec_from_metadata");
  assert.equal(metadata.executionStatus, "completed");
  assert.equal(metadata.toolName, "test__evidence");
});

test("pairs every tool failure with a result and continues to the model", async () => {
  let boomCalls = 0;
  const harness = await createAgentHarness({
    budget: { maxToolCalls: 5 },
    tools: [
      createEchoTool(),
      testTool({ name: "test__external", sideEffect: "external" }),
      testTool({
        name: "test__boom",
        handler: async () => {
          boomCalls += 1;
          throw new Error("kaboom");
        },
      }),
      testTool({ name: "test__unavailable", availability: "unavailable" }),
    ],
    responses: [
      toolResponse([
        { id: "call_1", name: "test__missing" },
        { id: "call_2", name: "example__echo" },
        { id: "call_3", name: "test__external" },
        { id: "call_4", name: "test__boom" },
        { id: "call_5", name: "test__unavailable" },
      ]),
      textResponse("after failures"),
    ],
  });

  try {
    const result = await harness.loop.run(runInputOf(harness), signal());

    assert.equal(result.status, "completed");
    assert.equal(result.toolCallCount, 5);
    assert.equal(boomCalls, 1);

    const transcript = await harness.manager.getTranscript(harness.session.id);
    const toolMessages = transcript.filter(
      (message) => message.role === "tool"
    );
    assert.deepEqual(
      toolMessages.map((message) => message.toolCallId),
      ["call_1", "call_2", "call_3", "call_4", "call_5"]
    );
    assert.deepEqual(
      toolMessages.map((message) => message.metadata?.toolResultStatus),
      ["failed", "failed", "failed", "failed", "failed"]
    );
    assert.deepEqual(
      toolMessages.map((message) => metadataOf(message).errorCode),
      [
        "unknown_tool",
        "invalid_arguments",
        "permission_denied",
        "handler_error",
        "unavailable",
      ]
    );
    assert.match(toolMessages[0].content ?? "", /Unknown tool: test__missing/);
    assert.match(toolMessages[1].content ?? "", /Invalid arguments/);
    assert.match(toolMessages[2].content ?? "", /requires an access policy/);
    assert.match(toolMessages[3].content ?? "", /kaboom/);
    assert.match(toolMessages[4].content ?? "", /unavailable/);

    const secondRequest = harness.provider.requests[1];
    assert.deepEqual(
      secondRequest.messages
        .filter((message) => message.role === "tool")
        .map((message) => message.toolCallId),
      ["call_1", "call_2", "call_3", "call_4", "call_5"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("executes tool calls against the snapshot used for the model call", async () => {
  let liveRegistry: ToolRegistry | undefined;
  const versionOne = testTool({
    name: "test__version",
    version: "1.0.0",
    handler: async () => ({ status: "completed", content: "v1 result" }),
  });
  const versionTwo = testTool({
    name: "test__version",
    version: "2.0.0",
    handler: async () => ({ status: "completed", content: "v2 result" }),
  });

  const harness = await createAgentHarness({
    tools: [versionOne],
    responses: [
      () => {
        liveRegistry?.unregister("test__version");
        liveRegistry?.register(versionTwo);
        return toolResponse([{ id: "call_1", name: "test__version" }]);
      },
      textResponse("done"),
    ],
  });
  liveRegistry = harness.registry;

  try {
    const result = await harness.loop.run(runInputOf(harness), signal());
    assert.equal(result.status, "completed");

    const transcript = await harness.manager.getTranscript(harness.session.id);
    const toolMessage = transcript.find((message) => message.role === "tool");
    assert.ok(toolMessage !== undefined);
    assert.equal(toolMessage.content, "v1 result");
    assert.equal(metadataOf(toolMessage).toolVersion, "1.0.0");
    assert.equal(harness.registry.get("test__version")?.version, "2.0.0");
  } finally {
    await harness.cleanup();
  }
});

test("persists assistant tool calls before executing handlers", async () => {
  const harness = await createAgentHarness({
    responses: [
      toolResponse([{ id: "call_1", name: "test__observer" }]),
      textResponse("done"),
    ],
  });

  let observed = false;
  try {
    harness.registry.register(
      testTool({
        name: "test__observer",
        handler: async () => {
          const transcript = await harness.manager.getTranscript(
            harness.session.id
          );
          observed = transcript.some(
            (message) =>
              message.role === "assistant" &&
              message.toolCalls?.some((call) => call.id === "call_1") === true
          );
          return { status: "completed", content: "observed" };
        },
      })
    );

    const result = await harness.loop.run(runInputOf(harness), signal());
    assert.equal(result.status, "completed");
    assert.equal(observed, true);
  } finally {
    await harness.cleanup();
  }
});

test("provider errors fail the run without persisting or executing tools", async () => {
  const harness = await createAgentHarness({
    responses: [
      () => {
        throw new ProviderError({
          code: "auth",
          message: "invalid token",
          retryable: false,
        });
      },
    ],
  });

  try {
    const result = await harness.loop.run(runInputOf(harness), signal());

    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "provider_error");
    assert.equal(result.modelCallCount, 1);
    assert.equal(result.toolCallCount, 0);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "failed"]
    );
    assert.equal(harness.runUpdates[1].failure?.code, "auth");
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("provider failures with non-Error values use a generic message", async () => {
  const harness = await createAgentHarness({
    responses: [
      () => {
        throw { code: 42 };
      },
    ],
  });

  try {
    const result = await harness.loop.run(runInputOf(harness), signal());
    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "provider_error");
    assert.equal(harness.runUpdates[1].failure?.code, "provider_error");
    assert.equal(harness.runUpdates[1].failure?.message, "unknown error");
  } finally {
    await harness.cleanup();
  }
});

test("uses the default clock and message id generators", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    defaultGenerators: true,
  });

  try {
    const result = await harness.loop.run(runInputOf(harness), signal());
    assert.equal(result.status, "completed");
    assert.match(result.finalMessage?.id ?? "", /^msg_/);
    assert.ok((result.finalMessage?.createdAt ?? 0) > 0);
  } finally {
    await harness.cleanup();
  }
});

test("fails before the provider when the request builder cannot build", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("never")],
  });

  try {
    await harness.manager.appendMessages(harness.session.id, [
      assistantToolCall(
        "msg_pending",
        "call_pending",
        harness.session.id
      ),
    ]);
    const result = await harness.loop.run(runInputOf(harness), signal());

    assert.equal(result.status, "failed");
    assert.equal(result.endReason, "internal_error");
    assert.equal(harness.provider.requests.length, 0);
    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.deepEqual(
      transcript.map((message) => message.role),
      ["user", "assistant"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("classifies terminal finish reasons without persisting partial responses", async (t) => {
  const cases: Array<{
    name: string;
    response: unknown;
    endReason: "provider_error" | "tool_protocol_error";
    code: string;
  }> = [
    {
      name: "length with text",
      response: textResponse("partial", "length"),
      endReason: "provider_error",
      code: "output_truncated",
    },
    {
      name: "length with tool calls",
      response: toolResponse(
        [{ id: "call_1", name: "example__echo", arguments: { text: "x" } }],
        undefined,
        "length"
      ),
      endReason: "tool_protocol_error",
      code: "incomplete_tool_calls",
    },
    {
      name: "error finish",
      response: textResponse("failed", "error"),
      endReason: "provider_error",
      code: "provider_error",
    },
    {
      name: "content filter",
      response: textResponse("blocked", "content_filter"),
      endReason: "provider_error",
      code: "content_filtered",
    },
    {
      name: "tool_calls without calls",
      response: textResponse("mismatch", "tool_calls"),
      endReason: "tool_protocol_error",
      code: "missing_tool_calls",
    },
    {
      name: "invalid finish reason",
      response: { content: "x", finishReason: "weird" },
      endReason: "tool_protocol_error",
      code: "invalid_finish_reason",
    },
    {
      name: "missing finish reason",
      response: { content: "x" },
      endReason: "tool_protocol_error",
      code: "invalid_finish_reason",
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        responses: [testCase.response as never, textResponse("never")],
      });
      try {
        const result = await harness.loop.run(runInputOf(harness), signal());
        assert.equal(result.status, "failed");
        assert.equal(result.endReason, testCase.endReason);
        assert.equal(harness.runUpdates[1].failure?.code, testCase.code);
        assert.equal(harness.provider.requests.length, 1);
        const transcript = await harness.manager.getTranscript(
          harness.session.id
        );
        assert.deepEqual(
          transcript.map((message) => message.role),
          ["user"]
        );
      } finally {
        await harness.cleanup();
      }
    });
  }
});

test("distinguishes unknown normalized finish reasons from an explicit other", async (t) => {
  const cases: Array<{
    name: string;
    response: Record<string, unknown>;
    status: "completed" | "failed";
    code?: string;
  }> = [
    {
      name: "unknown raw reason",
      response: {
        content: "x",
        finishReason: "other",
        metadata: {
          providerId: "fake",
          model: "fake-model",
          rawFinishReason: "weird",
        },
      },
      status: "failed",
      code: "unknown_finish_reason",
    },
    {
      name: "missing raw reason",
      response: {
        content: "x",
        finishReason: "other",
        metadata: { providerId: "fake", model: "fake-model" },
      },
      status: "failed",
      code: "unknown_finish_reason",
    },
    {
      name: "explicit raw other",
      response: {
        content: "done",
        finishReason: "other",
        metadata: {
          providerId: "fake",
          model: "fake-model",
          rawFinishReason: "other",
        },
      },
      status: "completed",
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const harness = await createAgentHarness({
        responses: [testCase.response as never],
      });
      try {
        const result = await harness.loop.run(runInputOf(harness), signal());
        assert.equal(result.status, testCase.status);
        if (testCase.code !== undefined) {
          assert.equal(result.endReason, "tool_protocol_error");
          assert.equal(harness.runUpdates[1].failure?.code, testCase.code);
        } else {
          assert.equal(result.finalMessage?.content, "done");
        }
      } finally {
        await harness.cleanup();
      }
    });
  }
});

test("executes tool calls when the provider finishes with stop", async () => {
  const harness = await createAgentHarness({
    tools: [createEchoTool()],
    responses: [
      toolResponse(
        [{ id: "call_1", name: "example__echo", arguments: { text: "x" } }],
        undefined,
        "stop"
      ),
      textResponse("done"),
    ],
  });

  try {
    const result = await harness.loop.run(runInputOf(harness), signal());
    assert.equal(result.status, "completed");
    const transcript = await harness.manager.getTranscript(harness.session.id);
    const toolMessage = transcript.find((message) => message.role === "tool");
    assert.equal(toolMessage?.content, "echo: x");
  } finally {
    await harness.cleanup();
  }
});

test("malformed model responses fail with tool_protocol_error", async (t) => {
  const cases: Array<{ name: string; response: unknown }> = [
    { name: "response is not an object", response: null },
    {
      name: "content is not a string",
      response: { content: 1, finishReason: "stop" },
    },
    {
      name: "reasoningContent is not a string",
      response: { content: "x", reasoningContent: 1, finishReason: "stop" },
    },
    {
      name: "assistant response has neither content nor tool calls",
      response: { content: "", toolCalls: [], finishReason: "stop" },
    },
    {
      name: "toolCalls is not an array",
      response: { content: "x", toolCalls: {}, finishReason: "stop" },
    },
    {
      name: "duplicate tool call ids",
      response: {
        finishReason: "tool_calls",
        toolCalls: [
          { id: "dup", name: "example__echo", arguments: { text: "a" } },
          { id: "dup", name: "example__echo", arguments: { text: "b" } },
        ],
      },
    },
    {
      name: "tool call arguments are not an object",
      response: {
        finishReason: "tool_calls",
        toolCalls: [{ id: "call_1", name: "example__echo", arguments: [] }],
      },
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        responses: [testCase.response as never, textResponse("never")],
      });
      try {
        const result = await harness.loop.run(runInputOf(harness), signal());
        assert.equal(result.status, "failed");
        assert.equal(result.endReason, "tool_protocol_error");
        assert.equal(harness.runUpdates[1].failure?.code, "tool_protocol_error");
        assert.equal(harness.provider.requests.length, 1);
        const transcript = await harness.manager.getTranscript(
          harness.session.id
        );
        assert.deepEqual(
          transcript.map((message) => message.role),
          ["user"]
        );
      } finally {
        await harness.cleanup();
      }
    });
  }
});

test("run input validation rejects malformed budgets and signals", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("unused")],
  });

  assert.equal(
    isAgentLoopError(new AgentLoopError("invalid_input", "x")),
    true
  );
  assert.equal(isAgentLoopError(new Error("x")), false);

  try {
    const valid = runInputOf(harness);
    const invalidInputs: Array<{ name: string; input: unknown }> = [
      { name: "null input", input: null },
      {
        name: "missing session id",
        input: { ...valid, sessionId: "" },
      },
      {
        name: "missing turn id",
        input: { ...valid, turnId: "" },
      },
      {
        name: "missing run id",
        input: { ...valid, runId: "" },
      },
      {
        name: "invalid reasoning mode",
        input: { ...valid, reasoningMode: "furious" },
      },
      {
        name: "missing budget",
        input: { ...valid, budget: undefined },
      },
      {
        name: "zero model calls",
        input: { ...valid, budget: { ...valid.budget, maxModelCalls: 0 } },
      },
      {
        name: "negative tool calls",
        input: { ...valid, budget: { ...valid.budget, maxToolCalls: -1 } },
      },
      {
        name: "zero duration",
        input: { ...valid, budget: { ...valid.budget, maxDurationMs: 0 } },
      },
      {
        name: "zero output tokens",
        input: { ...valid, budget: { ...valid.budget, maxOutputTokens: 0 } },
      },
    ];

    for (const testCase of invalidInputs) {
      await assert.rejects(
        harness.loop.run(testCase.input as never, signal()),
        (error: unknown) =>
          error instanceof AgentLoopError && error.code === "invalid_input",
        testCase.name
      );
    }

    await assert.rejects(
      harness.loop.run(valid, null as unknown as AbortSignal),
      (error: unknown) =>
        error instanceof AgentLoopError && error.code === "invalid_input"
    );
  } finally {
    await harness.cleanup();
  }
});

test("rejects runs that are not queued", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("unused")],
  });

  try {
    await harness.manager.updateRunStatus(
      harness.session.id,
      harness.run.id,
      "running"
    );
    await assert.rejects(
      harness.loop.run(runInputOf(harness), signal()),
      (error: unknown) =>
        error instanceof AgentLoopError && error.code === "invalid_run_state"
    );
    assert.equal(harness.provider.requests.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("cancelling before the first model call interrupts without a request", async () => {
  const harness = await createAgentHarness({
    responses: [textResponse("unused")],
  });
  const controller = new AbortController();

  try {
    controller.abort();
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

test("cancellation during request build ends the run as interrupted", async () => {
  let notifyStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const harness = await createAgentHarness({
    responses: [textResponse("unused")],
    requestBuilder: {
      async build(_input, signal) {
        notifyStarted?.();
        if (signal?.aborted !== true) {
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        }
        throw new AgentLoopError("cancelled", "build cancelled");
      },
    },
  });
  try {
    const controller = new AbortController();
    const run = harness.loop.run(runInputOf(harness), controller.signal);
    await started;
    controller.abort();
    const result = await run;

    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(result.modelCallCount, 0);
    assert.equal(harness.provider.requests.length, 0);
  } finally {
    await harness.cleanup();
  }
});

test("cancellation interrupts an uncooperative request build", async () => {
  let notifyStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  const harness = await createAgentHarness({
    responses: [textResponse("unused")],
    requestBuilder: {
      build() {
        notifyStarted?.();
        return new Promise(() => {});
      },
    },
  });
  try {
    const controller = new AbortController();
    const run = harness.loop.run(runInputOf(harness), controller.signal);
    await started;
    controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("run did not interrupt")),
        5_000
      );
    });
    let result;
    try {
      result = await Promise.race([run, timeout]);
    } finally {
      clearTimeout(timer);
    }

    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(result.modelCallCount, 0);
  } finally {
    await harness.cleanup();
  }
});

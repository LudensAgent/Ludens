import assert from "node:assert/strict";
import test from "node:test";

import {
  createAgentLoop,
  createSimpleAgentRequestBuilder,
} from "@ludensagent/core/agent";
import { ProviderError } from "@ludensagent/core/protocol/errors.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import {
  AgentLoopError,
  isAgentLoopError,
} from "@ludensagent/core/agent/errors.ts";
import {
  createAddTool,
  createEchoTool,
} from "@ludensagent/core/tools/examples/index.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { assistantToolCall } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  type AgentHarness,
  createAgentHarness,
  metadataOf,
  runInputOf,
  textResponse,
  toolResponse,
} from "./helpers.ts";

function signal(): AbortSignal {
  return new AbortController().signal;
}

const truncatedResponses = [
  ["text", textResponse("partial answer", "length"), "provider_error", "output_truncated"],
  [
    "tool call",
    toolResponse(
      [{ id: "partial", name: "example__echo", arguments: { text: "discard" } }],
      "partial answer",
      "length"
    ),
    "tool_protocol_error",
    "incomplete_tool_calls",
  ],
] as const;

function loopDependenciesOf(harness: AgentHarness, maxHistoryMessages?: number) {
  return {
    sessions: harness.manager,
    tools: harness.registry,
    dispatcher: harness.dispatcher,
    provider: harness.provider,
    requestBuilder: createSimpleAgentRequestBuilder({
      sessions: harness.manager,
      systemPrompt: "Stable instructions",
      model: "fake-model",
      maxOutputTokens: 256,
      maxHistoryMessages,
    }),
  };
}

function createRetryLoop(
  harness: AgentHarness,
  maxLengthRetries: number,
  maxHistoryMessages?: number
) {
  return createAgentLoop({
    ...loopDependenciesOf(harness, maxHistoryMessages),
    maxLengthRetries,
  });
}

test("rejects invalid model call headroom", async (t) => {
  const harness = await createAgentHarness({ responses: [] });
  t.after(harness.cleanup);
  for (const minCallHeadroomMs of [-1, 1.5, NaN]) {
    assert.throws(
      () => createAgentLoop({ ...loopDependenciesOf(harness), minCallHeadroomMs }),
      { code: "invalid_input", message: "minCallHeadroomMs must be a non-negative integer" },
      String(minCallHeadroomMs)
    );
  }
});

test("yields a Run at the model call headroom boundary after persisting tool results", async (t) => {
  for (const [label, maxDurationMs, elapsedMs, minCallHeadroomMs, expectedCalls] of [
    ["18,001ms left with 120s default", 120_000, 101_999, undefined, 2],
    ["18,000ms left with 120s default", 120_000, 102_000, undefined, 1],
    ["20,001ms left with capped default", 200_000, 179_999, undefined, 2],
    ["1ms left with a short default budget", 29_999, 29_998, undefined, 2],
    ["1ms left with the guard disabled", 120_000, 119_999, 0, 2],
    ["first call runs with headroom equal to the budget", 120_000, 1, 120_000, 1],
  ] as const) {
    await t.test(label, async (t) => {
      const startedAt = 1_000_000;
      let now = startedAt;
      const toolCall = { id: "call_echo", name: "example__echo", arguments: { text: "hi" } };
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        budget: { maxDurationMs },
        responses: [toolResponse([toolCall]), textResponse("final answer")],
      });
      t.after(harness.cleanup);
      const loop = createAgentLoop({
        ...loopDependenciesOf(harness),
        clock: () => now,
        onToolBatchCommitted: () => {
          now = startedAt + elapsedMs;
        },
        minCallHeadroomMs,
      });

      const result = await loop.run(runInputOf(harness), signal());

      assert.equal(result.status, expectedCalls === 1 ? "budget_exhausted" : "completed");
      assert.equal(result.endReason, expectedCalls === 1 ? "budget_exhausted" : "final_response");
      assert.equal(result.modelCallCount, expectedCalls);
      assert.equal(result.toolCallCount, 1);
      assert.equal(harness.provider.requests.length, expectedCalls);
      const stored = await harness.manager.getRun(harness.session.id, result.runId);
      assert.equal(stored?.status, "completed");
      assert.equal(stored?.failure, undefined);
      assert.equal(stored?.modelCallCount, expectedCalls);
      assert.equal(stored?.toolCallCount, 1);
      const transcript = await harness.manager.getTranscript(harness.session.id);
      assert.deepEqual(transcript[1].toolCalls, [toolCall]);
      assert.deepEqual(
        transcript.slice(2).map(({ role, content, toolCallId }) => [role, content, toolCallId]),
        expectedCalls === 1
          ? [["tool", "echo: hi", toolCall.id]]
          : [["tool", "echo: hi", toolCall.id], ["assistant", "final answer", undefined]]
      );
    });
  }
});

test("checks model call headroom before retrying truncated output after a tool batch", async (t) => {
  for (const [elapsedMs, expectedCalls, expectedEndReason] of [
    [101_999, 3, "final_response"],
    [102_000, 2, "budget_exhausted"],
  ] as const) {
    await t.test(`${elapsedMs}ms elapsed`, async (t) => {
      const startedAt = 1_000_000;
      let now = startedAt;
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        budget: { maxDurationMs: 120_000 },
        responses: [
          toolResponse([{ id: "call_echo", name: "example__echo", arguments: { text: "hi" } }]),
          () => {
            now = startedAt + elapsedMs;
            return textResponse("partial answer", "length");
          },
          textResponse("final answer"),
        ],
      });
      t.after(harness.cleanup);
      const loop = createAgentLoop({
        ...loopDependenciesOf(harness),
        clock: () => now,
        maxLengthRetries: 1,
      });

      const result = await loop.run(runInputOf(harness), signal());

      assert.equal(result.endReason, expectedEndReason);
      assert.equal(harness.provider.requests.length, expectedCalls);
    });
  }
});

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

test("recovers from truncated output with a notice on just the retry call", async (t) => {
  const completeCall = { id: "complete", name: "example__echo", arguments: { text: "ok" } };
  for (const [label, truncated] of truncatedResponses) {
    await t.test(label, async (t) => {
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        responses: [truncated, toolResponse([completeCall]), textResponse("recovered")],
      });
      t.after(harness.cleanup);
      const result = await createRetryLoop(harness, 1).run(runInputOf(harness), signal());

      assert.equal(result.endReason, "final_response");
      assert.equal(result.modelCallCount, 3);
      assert.equal(result.toolCallCount, 1);
      assert.equal(harness.provider.requests.length, 3);
      const [first, retry, after] = harness.provider.requests;
      validateModelRequest(retry);
      assert.deepEqual(first.messages.map(({ content }) => content), ["Stable instructions", "hello"]);
      assert.equal(retry.messages[0].content, "Stable instructions");
      const retryText = retry.messages.at(-1)?.content ?? "";
      assert.match(retryText, /^hello\n\n\[Runtime notice\] /);
      assert.match(
        retryText,
        /Keep internal reasoning brief and emit one concrete tool call or concise response now/
      );
      assert.doesNotMatch(JSON.stringify(after.messages), /output token limit|partial/);

      const transcript = await harness.manager.getTranscript(harness.session.id);
      assert.deepEqual(transcript.map(({ role, content }) => [role, content]), [
        ["user", "hello"],
        ["assistant", undefined],
        ["tool", "echo: ok"],
        ["assistant", "recovered"],
      ]);
      assert.deepEqual(transcript[1].toolCalls, [completeCall]);
    });
  }
});

test("returns the last truncation when retries or model calls run out", async (t) => {
  for (const [label, truncated, endReason, code] of truncatedResponses) {
    const earlierTruncation = textResponse("first partial", "length");
    for (const [limit, maxRetries, maxModelCalls, earlierResponses] of [
      ["retries disabled", 0, 3, []],
      ["one model call", 1, 1, []],
      ["retry exhausted", 1, 3, [earlierTruncation]],
      ["two retries exhausted", 2, 4, [earlierTruncation, earlierTruncation]],
    ] as const) {
      await t.test(`${label}, ${limit}`, async (t) => {
        const harness = await createAgentHarness({
          budget: { maxModelCalls },
          responses: [...earlierResponses, truncated],
        });
        t.after(harness.cleanup);
        const result = await createRetryLoop(harness, maxRetries).run(runInputOf(harness), signal());
        const attempts = earlierResponses.length + 1;
        assert.equal(result.status, "failed");
        assert.equal(result.endReason, endReason);
        assert.equal(result.modelCallCount, attempts);
        assert.equal(result.toolCallCount, 0);
        assert.equal(harness.provider.requests.length, attempts);
        const stored = await harness.manager.getRun(harness.session.id, result.runId);
        assert.equal(stored?.modelCallCount, attempts);
        assert.equal(stored?.failure?.code, code);
        const transcript = await harness.manager.getTranscript(harness.session.id);
        assert.deepEqual(transcript.map(({ role, content }) => [role, content]), [["user", "hello"]]);
      });
    }
  }
});

test("preserves tool history on retry and spends the retry only once per Run", async (t) => {
  for (const [label, historyLimit, noticeRole] of [
    ["user in history", 3, "user"],
    ["user trimmed from history", 2, "tool"],
  ] as const) {
    await t.test(label, async (t) => {
      const call = { id: "first", name: "example__echo", arguments: { text: "ok" } };
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        budget: { maxModelCalls: 5 },
        responses: [
          { ...toolResponse([call]), reasoningContent: "Use the echo tool." },
          textResponse("partial", "length"),
          toolResponse([{ ...call, id: "second" }]),
          textResponse("partial again", "length"),
        ],
      });
      t.after(harness.cleanup);
      const result = await createRetryLoop(harness, 1, historyLimit).run(runInputOf(harness), signal());
      assert.equal(result.endReason, "provider_error");
      assert.equal(result.modelCallCount, 4);
      assert.equal(result.toolCallCount, 2);
      const [, before, retry, after] = harness.provider.requests;
      validateModelRequest(retry);
      assert.deepEqual(
        retry.messages.map(({ role }) => role),
        before.messages.map(({ role }) => role)
      );
      const notice = retry.messages.find(({ content }) => content?.includes("output token limit"));
      assert.equal(notice?.role, noticeRole);
      const assistant = retry.messages.find(({ role }) => role === "assistant");
      assert.deepEqual(assistant?.toolCalls, [call]);
      assert.equal(assistant?.reasoningContent, "Use the echo tool.");
      assert.equal(retry.messages.find(({ role }) => role === "tool")?.toolCallId, call.id);
      assert.doesNotMatch(JSON.stringify(after.messages), /output token limit|partial/);
    });
  }
});

test("supplies a request-only user notice for a scheduled Run with only prior assistant text", async (t) => {
  const harness = await createAgentHarness({
    trigger: { type: "scheduled", reason: "resume" },
    userMessage: { id: "previous", role: "assistant", content: "earlier reply", createdAt: 1 },
    responses: [textResponse("partial", "length"), textResponse("complete")],
  });
  t.after(harness.cleanup);
  const result = await createRetryLoop(harness, 1).run(runInputOf(harness), signal());
  assert.equal(result.endReason, "final_response");
  assert.equal(result.modelCallCount, 2);
  const [, retry] = harness.provider.requests;
  validateModelRequest(retry);
  assert.deepEqual(retry.messages.map(({ role }) => role), ["system", "assistant", "user"]);
  assert.match(retry.messages.at(-1)?.content ?? "", /output token limit/);
  const transcript = await harness.manager.getTranscript(harness.session.id);
  assert.deepEqual(transcript.map(({ content }) => content), ["earlier reply", "complete"]);
});

test("rejects invalid length retry limits", async (t) => {
  const harness = await createAgentHarness({ responses: [] });
  t.after(harness.cleanup);
  for (const invalid of [-1, 0.5, Infinity]) {
    assert.throws(
      () => createRetryLoop(harness, invalid),
      /maxLengthRetries must be a non-negative integer/,
      String(invalid)
    );
  }
});

test("honors cancellation on truncation even with retries available", async (t) => {
  const controller = new AbortController();
  const harness = await createAgentHarness({
    responses: [
      () => {
        controller.abort();
        return textResponse("partial", "length");
      },
    ],
  });
  t.after(harness.cleanup);
  const result = await createRetryLoop(harness, 1).run(runInputOf(harness), controller.signal);
  assert.equal(result.endReason, "cancelled");
  assert.equal(result.modelCallCount, 1);
  assert.equal(harness.provider.requests.length, 1);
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

test("preemptSignal interrupts an in-flight model call without aborting active tool execution", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly mode: "mid_generate" | "before_generate" | "during_tool" | "response_after_preempt";
    readonly expectedModelCalls: number;
    readonly expectedToolCalls: number;
    readonly expectAssistantPersisted: boolean;
  }> = [
    {
      label: "aborts in-flight model.generate and exits interrupted without persisting partial reply",
      mode: "mid_generate",
      expectedModelCalls: 1,
      expectedToolCalls: 0,
      expectAssistantPersisted: false,
    },
    {
      label: "exits interrupted before calling provider when already preempted",
      mode: "before_generate",
      expectedModelCalls: 0,
      expectedToolCalls: 0,
      expectAssistantPersisted: false,
    },
    {
      label: "discards a provider response that arrives right after preemptSignal fires",
      mode: "response_after_preempt",
      expectedModelCalls: 1,
      expectedToolCalls: 0,
      expectAssistantPersisted: false,
    },
    {
      label: "does not abort an active tool call, then yields before the next model call",
      mode: "during_tool",
      expectedModelCalls: 1,
      expectedToolCalls: 1,
      expectAssistantPersisted: true,
    },
  ];

  for (const entry of cases) {
    const preemptController = new AbortController();
    let modelSignalAborted = false;
    let toolSignalAborted = false;
    let modelStarted: (() => void) | undefined;
    const modelStartedPromise = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    const harness = await createAgentHarness({
      responses:
        entry.mode === "during_tool"
          ? [
              toolResponse([
                { id: "tc_1", name: "test__safe_tool", arguments: {} },
              ]),
              textResponse("should not run"),
            ]
          : [textResponse("unused")],
      tools: [
        testTool({
          name: "test__safe_tool",
          handler: async (_args, ctx) => {
            preemptController.abort("urgent_event_preempt");
            await new Promise((r) => setTimeout(r, 15));
            toolSignalAborted = ctx.signal.aborted;
            return { status: "completed", content: "tool finished safely" };
          },
        }),
      ],
    });
    const loop =
      entry.mode === "mid_generate"
        ? createAgentLoop({
            ...loopDependenciesOf(harness),
            provider: {
              id: "blocking-fake",
              async generate(_req, signal) {
                modelStarted?.();
                await new Promise<void>((resolve) => {
                  signal?.addEventListener(
                    "abort",
                    () => {
                      modelSignalAborted = true;
                      resolve();
                    },
                    { once: true }
                  );
                });
                throw new Error("aborted");
              },
            },
          })
        : entry.mode === "response_after_preempt"
          ? createAgentLoop({
              ...loopDependenciesOf(harness),
              provider: {
                id: "sync-preempt-fake",
                async generate() {
                  preemptController.abort("urgent_event_preempt");
                  return textResponse("late reply must not persist");
                },
              },
            })
          : harness.loop;
    try {
      if (entry.mode === "before_generate") {
        preemptController.abort("urgent_event_preempt");
      }
      const runController = new AbortController();
      const runPromise = loop.run(
        {
          ...runInputOf(harness),
          preemptSignal: preemptController.signal,
        },
        runController.signal
      );
      if (entry.mode === "mid_generate") {
        await modelStartedPromise;
        preemptController.abort("urgent_event_preempt");
      }
      const result = await runPromise;
      assert.equal(result.status, "interrupted", entry.label);
      assert.equal(result.endReason, "interrupted", entry.label);
      assert.equal(result.modelCallCount, entry.expectedModelCalls, entry.label);
      assert.equal(result.toolCallCount, entry.expectedToolCalls, entry.label);
      if (entry.mode === "mid_generate") {
        assert.equal(modelSignalAborted, true, entry.label);
      }
      if (entry.mode === "during_tool") {
        assert.equal(toolSignalAborted, false, entry.label);
      }
      const transcript = await harness.storage.read((stores) =>
        stores.transcript.read(harness.session.id)
      );
      const assistantMessages = transcript.filter(
        (item) => item.message.role === "assistant"
      );
      assert.equal(
        assistantMessages.length > 0,
        entry.expectAssistantPersisted,
        `${entry.label}: assistant persistence must match expectation`
      );
    } finally {
      await harness.cleanup();
    }
  }
});

test("length retries escalate maxOutputTokens boundedly and validate lengthRetryMaxOutputTokens", async (t) => {
  await t.test("rejects invalid lengthRetryMaxOutputTokens", async () => {
    const harness = await createAgentHarness({ responses: [textResponse("ok")] });
    t.after(harness.cleanup);
    assert.throws(
      () =>
        createAgentLoop({
          ...loopDependenciesOf(harness),
          maxLengthRetries: 1,
          lengthRetryMaxOutputTokens: 0,
        }),
      /lengthRetryMaxOutputTokens must be a positive integer/
    );
  });

  const cases: readonly {
    readonly label: string;
    readonly baseMaxOutputTokens: number;
    readonly ceiling?: number;
    readonly maxLengthRetries: number;
    readonly responses: readonly ReturnType<typeof textResponse>[];
    readonly expectedLimits: readonly number[];
  }[] = [
    {
      label: "doubles 2048 -> 4096 -> 8192 across two length retries",
      baseMaxOutputTokens: 2_048,
      maxLengthRetries: 2,
      responses: [
        textResponse("cut 1", "length"),
        textResponse("cut 2", "length"),
        textResponse("done"),
      ],
      expectedLimits: [2_048, 4_096, 8_192],
    },
    {
      label: "caps escalation at custom lengthRetryMaxOutputTokens ceiling",
      baseMaxOutputTokens: 4_000,
      ceiling: 6_000,
      maxLengthRetries: 1,
      responses: [textResponse("cut", "length"), textResponse("done")],
      expectedLimits: [4_000, 6_000],
    },
    {
      label: "never shrinks a request already above the default ceiling",
      baseMaxOutputTokens: 24_000,
      maxLengthRetries: 1,
      responses: [textResponse("cut", "length"), textResponse("done")],
      expectedLimits: [24_000, 24_000],
    },
  ];

  for (const entry of cases) {
    await t.test(entry.label, async () => {
      const harness = await createAgentHarness({ responses: [...entry.responses] });
      t.after(harness.cleanup);
      const baseDeps = loopDependenciesOf(harness);
      const loop = createAgentLoop({
        ...baseDeps,
        requestBuilder: {
          async build(input, abortSignal) {
            const req = await baseDeps.requestBuilder.build(input, abortSignal);
            return { ...req, maxOutputTokens: entry.baseMaxOutputTokens };
          },
        },
        maxLengthRetries: entry.maxLengthRetries,
        ...(entry.ceiling === undefined
          ? {}
          : { lengthRetryMaxOutputTokens: entry.ceiling }),
      });

      const result = await loop.run(runInputOf(harness), signal());
      assert.equal(result.status, "completed");
      assert.equal(result.failure, undefined);
      assert.deepEqual(
        harness.provider.requests.map((req) => req.maxOutputTokens),
        entry.expectedLimits
      );
    });
  }

  await t.test("keeps escalated maxOutputTokens sticky for the rest of the Run and surfaces failure metadata on exhausted truncation", async () => {
    const toolCall1 = { id: "call_1", name: "example__echo", arguments: { text: "step1" } };
    const toolCall2 = { id: "call_2", name: "example__echo", arguments: { text: "step2" } };
    const stickyCases: readonly {
      readonly label: string;
      readonly baseMaxOutputTokens: number;
      readonly maxLengthRetries: number;
      readonly responses: readonly (ReturnType<typeof textResponse> | ReturnType<typeof toolResponse>)[];
      readonly expectedStatus: "completed" | "failed";
      readonly expectedLimits: readonly number[];
      readonly expectedFailureCode?: string;
    }[] = [
      {
        label: "retains 8192 on subsequent steps after recovering from 4096 truncation",
        baseMaxOutputTokens: 4_096,
        maxLengthRetries: 1,
        responses: [
          textResponse("cut at 4096", "length"),
          toolResponse([toolCall1]),
          textResponse("final at sticky 8192"),
        ],
        expectedStatus: "completed",
        expectedLimits: [4_096, 8_192, 8_192],
      },
      {
        label: "escalates from sticky 8192 to 16384 on a later step when maxLengthRetries=2",
        baseMaxOutputTokens: 4_096,
        maxLengthRetries: 2,
        responses: [
          textResponse("cut 1 at 4096", "length"),
          toolResponse([toolCall1]),
          textResponse("cut 2 at sticky 8192", "length"),
          toolResponse([toolCall2]),
          textResponse("final at sticky 16384"),
        ],
        expectedStatus: "completed",
        expectedLimits: [4_096, 8_192, 8_192, 16_384, 16_384],
      },
      {
        label: "surfaces output_truncated failure code on AgentRunResult when retries exhaust after tool calls",
        baseMaxOutputTokens: 4_096,
        maxLengthRetries: 1,
        responses: [
          textResponse("cut 1", "length"),
          toolResponse([toolCall1]),
          textResponse("cut 2 at sticky 8192", "length"),
        ],
        expectedStatus: "failed",
        expectedLimits: [4_096, 8_192, 8_192],
        expectedFailureCode: "output_truncated",
      },
    ];

    for (const entry of stickyCases) {
      const harness = await createAgentHarness({
        tools: [createEchoTool()],
        budget: { maxModelCalls: 8 },
        responses: [...entry.responses],
      });
      t.after(harness.cleanup);
      const baseDeps = loopDependenciesOf(harness);
      const loop = createAgentLoop({
        ...baseDeps,
        requestBuilder: {
          async build(input, abortSignal) {
            const req = await baseDeps.requestBuilder.build(input, abortSignal);
            return { ...req, maxOutputTokens: entry.baseMaxOutputTokens };
          },
        },
        maxLengthRetries: entry.maxLengthRetries,
      });

      const result = await loop.run(runInputOf(harness), signal());
      assert.equal(result.status, entry.expectedStatus, entry.label);
      assert.deepEqual(
        harness.provider.requests.map((req) => req.maxOutputTokens),
        entry.expectedLimits,
        entry.label
      );
      assert.equal(result.failure?.code, entry.expectedFailureCode, entry.label);
    }
  });
});

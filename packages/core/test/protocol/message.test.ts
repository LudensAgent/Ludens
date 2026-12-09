import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isSummaryMessage,
  toolResultToMessage,
} from "@ludensagent/core/protocol/message.ts";
import { toOpenAiChatRequest } from "@ludensagent/core/providers/openai-chat-mapper.ts";
import { baseRequest } from "../helpers.ts";

test("summary messages are identified by kind or the sum_ id convention", () => {
  const cases = [
    {
      name: "summary metadata kind",
      message: {
        id: "msg_summary",
        metadata: { kind: "summary" as const },
      },
      expected: true,
    },
    {
      name: "sum_ id convention",
      message: { id: "sum_1" },
      expected: true,
    },
    {
      name: "ordinary message",
      message: { id: "msg_1" },
      expected: false,
    },
    {
      name: "other metadata kind",
      message: { id: "msg_2", metadata: { kind: "runtime_notice" as const } },
      expected: false,
    },
  ];

  for (const { name, message, expected } of cases) {
    assert.equal(isSummaryMessage(message), expected, name);
  }
});

test("converts tool results and round-trips assistant reasoning content", () => {
  const completed = toolResultToMessage(
    {
      callId: "call_1",
      status: "completed",
      content: "ok",
      externalExecutionId: "exec_1",
    },
    "msg_tool",
    123
  );

  assert.deepEqual(completed, {
    id: "msg_tool",
    role: "tool",
    toolCallId: "call_1",
    content: "ok",
    createdAt: 123,
    metadata: {
      toolResultStatus: "completed",
      externalExecutionId: "exec_1",
    },
  });

  const withoutExecution = toolResultToMessage(
    { callId: "call_1", status: "failed", content: "boom" },
    "msg_tool_2",
    124
  );
  assert.deepEqual(withoutExecution.metadata, {
    toolResultStatus: "failed",
  });

  const request = baseRequest({
    messages: [
      {
        id: "msg_assistant",
        role: "assistant",
        reasoningContent: "thinking...",
        createdAt: 1,
        toolCalls: [{ id: "call_1", name: "a", arguments: {} }],
      },
      completed,
    ],
  });

  const deepseek = toOpenAiChatRequest(request, undefined, "deepseek");
  const assistant = deepseek.messages[0];
  assert.equal(assistant.role, "assistant");
  if (assistant.role !== "assistant") {
    assert.fail("expected an assistant message");
    return;
  }
  assert.equal(assistant.reasoning_content, "thinking...");
  assert.deepEqual(deepseek.messages[1], {
    role: "tool",
    tool_call_id: "call_1",
    content: "ok",
  });

  const openai = toOpenAiChatRequest(request, undefined, "openai");
  const openAiAssistant = openai.messages[0];
  assert.equal(openAiAssistant.role, "assistant");
  if (openAiAssistant.role !== "assistant") {
    assert.fail("expected an assistant message");
    return;
  }
  assert.equal(openAiAssistant.reasoning_content, undefined);
});

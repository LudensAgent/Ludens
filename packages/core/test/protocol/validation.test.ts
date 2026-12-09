import { test } from "node:test";
import assert from "node:assert/strict";
import { isProviderError } from "@ludensagent/core/protocol/errors.ts";
import type { MindMessage, ToolCall } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ReasoningRequest,
  ToolDefinition,
} from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { baseRequest, userMessage } from "../helpers.ts";

const queryTool: ToolDefinition = {
  name: "query_state",
  description: "Query the current state.",
  parameters: { type: "object", properties: {} },
};

function assistant(
  calls: Array<{
    id: string;
    name?: string;
    arguments?: unknown;
  }>,
  overrides: Partial<MindMessage> = {}
): MindMessage {
  return {
    id: "msg_assistant",
    role: "assistant",
    createdAt: 2,
    toolCalls: calls.map((call) => ({
      id: call.id,
      name: call.name ?? queryTool.name,
      arguments: (call.arguments ?? {}) as Record<string, unknown>,
    })),
    ...overrides,
  };
}

function toolResult(
  toolCallId: string,
  overrides: Partial<MindMessage> = {}
): MindMessage {
  return {
    id: `msg_tool_${toolCallId}`,
    role: "tool",
    toolCallId,
    content: "ok",
    createdAt: 3,
    ...overrides,
  };
}

function assertInvalid(
  name: string,
  request: unknown,
  pattern: RegExp
): void {
  assert.throws(
    () => validateModelRequest(request),
    (error: unknown) => {
      assert.equal(isProviderError(error), true);
      if (!isProviderError(error)) {
        return false;
      }
      assert.equal(error.code, "invalid_request");
      assert.match(error.message, pattern);
      return true;
    },
    name
  );
}

test("accepts valid requests", () => {
  const cases: Array<[string, ModelRequest]> = [
    ["text", baseRequest()],
    [
      "tool calls and results",
      baseRequest({
        tools: [queryTool],
        messages: [
          userMessage({ id: "msg_user_2" }),
          assistant([{ id: "call_1" }, { id: "call_2", arguments: { key: 2 } }]),
          toolResult("call_1"),
          toolResult("call_2"),
        ],
      }),
    ],
    [
      "empty toolCalls with content",
      baseRequest({
        messages: [
          {
            id: "msg_assistant",
            role: "assistant",
            content: "no tools this time",
            toolCalls: [],
            createdAt: 2,
          },
        ],
      }),
    ],
    [
      "reasoning enabled",
      baseRequest({ reasoning: { enabled: true, effort: "high" } }),
    ],
    ["reasoning disabled", baseRequest({ reasoning: { enabled: false } })],
    [
      "assistant reasoningContent",
      baseRequest({
        messages: [
          {
            id: "msg_assistant",
            role: "assistant",
            reasoningContent: "thinking...",
            createdAt: 1,
            toolCalls: [{ id: "call_1", name: "query_state", arguments: {} }],
          },
          toolResult("call_1"),
        ],
      }),
    ],
  ];

  for (const [name, request] of cases) {
    assert.doesNotThrow(() => validateModelRequest(request), name);
  }
});

test("rejects malformed request fields", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    ["non-object request", null, /request must be an object/],
    ["empty requestId", baseRequest({ requestId: "" }), /requestId/],
    ["empty model", baseRequest({ model: "" }), /model/],
    ["zero maxOutputTokens", baseRequest({ maxOutputTokens: 0 }), /maxOutputTokens/],
    ["fractional maxOutputTokens", baseRequest({ maxOutputTokens: 1.5 }), /maxOutputTokens/],
    [
      "string maxOutputTokens",
      baseRequest({ maxOutputTokens: "1" as unknown as number }),
      /maxOutputTokens/,
    ],
    [
      "non-array tools",
      baseRequest({ tools: "bad" as unknown as ToolDefinition[] }),
      /tools must be an array/,
    ],
    ["empty messages", baseRequest({ messages: [] }), /messages/],
    [
      "non-array messages",
      baseRequest({ messages: "bad" as unknown as MindMessage[] }),
      /messages/,
    ],
    [
      "non-object metadata",
      baseRequest({
        metadata: "bad" as unknown as Record<string, unknown>,
      }),
      /metadata/,
    ],
    [
      "non-object reasoning",
      baseRequest({
        reasoning: "bad" as unknown as ReasoningRequest,
      }),
      /reasoning must be an object/,
    ],
    [
      "non-boolean reasoning.enabled",
      baseRequest({
        reasoning: {
          enabled: "yes",
        } as unknown as ReasoningRequest,
      }),
      /reasoning\.enabled/,
    ],
    [
      "invalid reasoning effort",
      baseRequest({
        reasoning: {
          enabled: true,
          effort: "ultra",
        } as unknown as ReasoningRequest,
      }),
      /reasoning\.effort/,
    ],
    [
      "effort while disabled",
      baseRequest({ reasoning: { enabled: false, effort: "high" } }),
      /requires reasoning\.enabled/,
    ],
  ];

  for (const [name, request, pattern] of cases) {
    assertInvalid(name, request, pattern);
  }
});

test("rejects malformed messages", () => {
  const cases: Array<[string, MindMessage[], RegExp]> = [
    [
      "non-object message",
      [null as unknown as MindMessage],
      /messages\[0\] must be an object/,
    ],
    [
      "invalid role",
      [userMessage({ role: "invalid" as never })],
      /role/,
    ],
    [
      "empty system content",
      [
        {
          id: "msg_system",
          role: "system",
          content: "",
          createdAt: 0,
        },
      ],
      /system/,
    ],
    ["empty user content", [userMessage({ content: "" })], /user/],
    [
      "assistant without content or toolCalls",
      [
        {
          id: "msg_assistant",
          role: "assistant",
          createdAt: 1,
        },
      ],
      /content or toolCalls/,
    ],
    [
      "assistant content non-string",
      [
        {
          id: "msg_assistant",
          role: "assistant",
          content: 42 as unknown as string,
          createdAt: 1,
        },
      ],
      /content must be a string/,
    ],
    [
      "assistant toolCalls non-array",
      [
        {
          id: "msg_assistant",
          role: "assistant",
          toolCalls: "bad" as unknown as ToolCall[],
          createdAt: 1,
        },
      ],
      /toolCalls must be an array/,
    ],
    [
      "non-assistant toolCalls",
      [
        userMessage({
          toolCalls: [{ id: "call_1", name: "a", arguments: {} }],
        }),
      ],
      /must not have toolCalls/,
    ],
    [
      "tool message toolCalls",
      [
        assistant([{ id: "call_1" }]),
        toolResult("call_1", {
          toolCalls: [{ id: "call_2", name: "query_state", arguments: {} }],
        }),
      ],
      /must not have toolCalls/,
    ],
    [
      "non-tool toolCallId",
      [userMessage({ toolCallId: "call_1" })],
      /must not have a toolCallId/,
    ],
    [
      "assistant reasoningContent non-string",
      [
        {
          id: "msg_assistant",
          role: "assistant",
          content: "ok",
          reasoningContent: 42 as unknown as string,
          createdAt: 1,
        },
      ],
      /reasoningContent must be a string/,
    ],
    [
      "non-assistant reasoningContent",
      [userMessage({ reasoningContent: "nope" })],
      /must not have reasoningContent/,
    ],
    [
      "tool without toolCallId",
      [
        {
          id: "msg_tool",
          role: "tool",
          content: "ok",
          createdAt: 1,
        },
      ],
      /toolCallId/,
    ],
    [
      "tool content non-string",
      [assistant([{ id: "call_1" }]), toolResult("call_1", { content: undefined })],
      /string content/,
    ],
    [
      "tool for unknown call",
      [toolResult("call_unknown")],
      /unknown or already resolved/,
    ],
    [
      "already-resolved tool result",
      [
        assistant([{ id: "call_1" }]),
        toolResult("call_1"),
        toolResult("call_1", { id: "msg_tool_2" }),
      ],
      /unknown or already resolved/,
    ],
    [
      "message before pending results",
      [
        assistant([{ id: "call_1" }]),
        userMessage({ id: "msg_user_2", createdAt: 4 }),
        toolResult("call_1"),
      ],
      /appears before tool results/,
    ],
    [
      "unpaired tool call",
      [assistant([{ id: "call_1" }])],
      /unpaired tool calls/,
    ],
    [
      "empty toolCalls without content",
      [
        {
          id: "msg_assistant",
          role: "assistant",
          toolCalls: [],
          createdAt: 1,
        },
      ],
      /content or toolCalls/,
    ],
  ];

  for (const [name, messages, pattern] of cases) {
    assertInvalid(name, baseRequest({ messages }), pattern);
  }
});

test("rejects malformed tools and tool calls", () => {
  const cases: Array<[string, unknown, RegExp]> = [
    [
      "non-object tool",
      baseRequest({ tools: [null as unknown as ToolDefinition] }),
      /tools\[0\] must be an object/,
    ],
    [
      "empty tool name",
      baseRequest({ tools: [{ ...queryTool, name: "" }] }),
      /name must be a non-empty string/,
    ],
    [
      "duplicate tool names",
      baseRequest({ tools: [queryTool, queryTool] }),
      /duplicate tool name/,
    ],
    [
      "non-string tool description",
      baseRequest({
        tools: [
          {
            ...queryTool,
            description: 42 as unknown as string,
          },
        ],
      }),
      /description must be a string/,
    ],
    [
      "non-object tool parameters",
      baseRequest({
        tools: [
          {
            ...queryTool,
            parameters: [] as unknown as Record<string, unknown>,
          },
        ],
      }),
      /parameters must be an object/,
    ],
    [
      "non-object tool call",
      baseRequest({
        messages: [
          {
            id: "msg_assistant",
            role: "assistant",
            createdAt: 1,
            toolCalls: [null as unknown as ToolCall],
          },
        ],
      }),
      /toolCalls\[0\] must be an object/,
    ],
    [
      "empty tool call id",
      baseRequest({
        messages: [assistant([{ id: "" }])],
      }),
      /\.id must be a non-empty string/,
    ],
    [
      "empty tool call name",
      baseRequest({
        messages: [assistant([{ id: "call_1", name: "" }])],
      }),
      /\.name must be a non-empty string/,
    ],
    [
      "non-object arguments",
      baseRequest({
        messages: [assistant([{ id: "call_1", arguments: [] }])],
      }),
      /arguments must be a plain object/,
    ],
    [
      "non-plain arguments",
      baseRequest({
        messages: [assistant([{ id: "call_1", arguments: new Map() }])],
      }),
      /arguments must be a plain object/,
    ],
    [
      "non-string rawArguments",
      baseRequest({
        messages: [
          {
            id: "msg_assistant",
            role: "assistant",
            createdAt: 1,
            toolCalls: [
              {
                id: "call_1",
                name: "query_state",
                arguments: {},
                rawArguments: 42 as unknown as string,
              },
            ],
          },
        ],
      }),
      /rawArguments must be a string/,
    ],
    [
      "non-string argumentsError",
      baseRequest({
        messages: [
          {
            id: "msg_assistant",
            role: "assistant",
            createdAt: 1,
            toolCalls: [
              {
                id: "call_1",
                name: "query_state",
                arguments: {},
                argumentsError: 42 as unknown as string,
              },
            ],
          },
        ],
      }),
      /argumentsError must be a string/,
    ],
    [
      "duplicate tool call id",
      baseRequest({
        messages: [
          assistant([{ id: "call_1" }]),
          toolResult("call_1"),
          assistant([{ id: "call_1" }], { id: "msg_assistant_2" }),
          toolResult("call_1", { id: "msg_tool_2" }),
        ],
      }),
      /duplicate tool call id/,
    ],
  ];

  for (const [name, request, pattern] of cases) {
    assertInvalid(name, request, pattern);
  }
});

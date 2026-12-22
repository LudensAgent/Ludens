import { test } from "node:test";
import assert from "node:assert/strict";
import { isProviderError } from "@ludensagent/core/protocol/errors.ts";
import type { MindMessage, ToolCall } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ModelResponse,
  ReasoningRequest,
  ToolDefinition,
} from "@ludensagent/core/protocol/model.ts";
import { fromOpenAiChatResponse, toOpenAiChatRequest } from "@ludensagent/core/providers/openai-chat-mapper.ts";
import type { ReasoningDialect } from "@ludensagent/core/providers/openai-chat-types.ts";
import { baseRequest, readFixture, userMessage } from "../helpers.ts";

const context = {
  providerId: "test",
  latencyMs: 12,
  responseRequestId: "header-request-id",
};

const queryTool: ToolDefinition = {
  name: "query_state",
  description: "Query the current state.",
  parameters: { type: "object", properties: {} },
};

function assertProtocolError(
  fn: () => unknown,
  name?: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.equal(isProviderError(error), true);
      if (!isProviderError(error)) {
        return false;
      }
      assert.equal(error.code, "protocol");
      return true;
    },
    name
  );
}

function assertInvalidRequest(
  fn: () => unknown,
  name?: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.equal(isProviderError(error), true);
      if (!isProviderError(error)) {
        return false;
      }
      assert.equal(error.code, "invalid_request");
      return true;
    },
    name
  );
}

function responseWithMessage(
  message: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): unknown {
  return {
    id: "resp_1",
    model: "model-name",
    choices: [{ finish_reason: "stop", message }],
    ...overrides,
  };
}

function usageOf(response: ModelResponse) {
  return response.usage ?? assert.fail("expected usage");
}

function toolCallsOf(response: ModelResponse) {
  return response.toolCalls ?? assert.fail("expected toolCalls");
}

test("maps messages and tools to OpenAI chat requests", () => {
  const messages: MindMessage[] = [
    { id: "msg_system", role: "system", content: "sys", createdAt: 0 },
    { id: "msg_user", role: "user", content: "usr", createdAt: 1 },
    {
      id: "msg_assistant",
      role: "assistant",
      content: "thinking",
      reasoningContent: "reasoning",
      toolCalls: [
        { id: "call_1", name: "query_state", arguments: { key: "value" } },
      ],
      createdAt: 2,
    },
    {
      id: "msg_tool",
      role: "tool",
      toolCallId: "call_1",
      content: "ok",
      createdAt: 3,
    },
  ];

  const body = toOpenAiChatRequest(
    baseRequest({
      messages,
      tools: [queryTool],
      metadata: { trace: "local-only" },
    }),
    undefined,
    "deepseek"
  );

  assert.equal(body.model, "model-name");
  assert.equal(body.max_tokens, 128);
  assert.deepEqual(body.messages[0], { role: "system", content: "sys" });
  assert.deepEqual(body.messages[1], { role: "user", content: "usr" });
  assert.deepEqual(body.messages[2], {
    role: "assistant",
    content: "thinking",
    reasoning_content: "reasoning",
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: {
          name: "query_state",
          arguments: "{\"key\":\"value\"}",
        },
      },
    ],
  });
  assert.deepEqual(body.messages[3], {
    role: "tool",
    tool_call_id: "call_1",
    content: "ok",
  });
  assert.equal(body.tools?.length, 1);
  assert.equal(body.tool_choice, "auto");
  assert.equal("requestId" in body, false);
  assert.equal("metadata" in body, false);

  const emptyTools = toOpenAiChatRequest(baseRequest({ tools: [] }));
  assert.equal(emptyTools.tools, undefined);
  assert.equal(emptyTools.tool_choice, undefined);

  const multiple = toOpenAiChatRequest(
    baseRequest({
      messages: [
        {
          id: "msg_assistant",
          role: "assistant",
          createdAt: 1,
          toolCalls: [
            { id: "call_1", name: "a", arguments: { x: 1 } },
            { id: "call_2", name: "b", arguments: { y: 2 } },
          ],
        },
        {
          id: "msg_tool_1",
          role: "tool",
          toolCallId: "call_1",
          content: "ok1",
          createdAt: 2,
        },
        {
          id: "msg_tool_2",
          role: "tool",
          toolCallId: "call_2",
          content: "ok2",
          createdAt: 3,
        },
      ],
    })
  );
  const multipleAssistant = multiple.messages[0];
  assert.equal(multipleAssistant.role, "assistant");
  if (multipleAssistant.role !== "assistant") {
    assert.fail("expected an assistant message");
    return;
  }
  assert.equal(multipleAssistant.content, null);
  assert.equal(multipleAssistant.tool_calls?.length, 2);

  const raw = toOpenAiChatRequest(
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
              rawArguments: "{\"raw\":true}",
              argumentsError: "invalid JSON",
            },
          ],
        },
        {
          id: "msg_tool",
          role: "tool",
          toolCallId: "call_1",
          content: "ok",
          createdAt: 2,
        },
      ],
    })
  );
  const rawAssistant = raw.messages[0];
  assert.equal(rawAssistant.role, "assistant");
  if (rawAssistant.role !== "assistant") {
    assert.fail("expected an assistant message");
    return;
  }
  assert.equal(
    rawAssistant.tool_calls?.[0].function.arguments,
    "{\"raw\":true}"
  );
});

test("maps reasoning dialects and effort", () => {
  const cases: Array<{
    name: string;
    request?: ModelRequest;
    defaultReasoning?: ReasoningRequest | null;
    dialect: ReasoningDialect;
    thinking?: "enabled" | "disabled";
    effort?: "low" | "medium" | "high" | "max";
  }> = [
    { name: "default omitted", dialect: "openai" },
    {
      name: "deepseek disabled default",
      defaultReasoning: { enabled: false },
      dialect: "deepseek",
      thinking: "disabled",
    },
    {
      name: "openai enabled medium",
      request: baseRequest({ reasoning: { enabled: true, effort: "medium" } }),
      dialect: "openai",
      effort: "medium",
    },
    {
      name: "deepseek enabled medium",
      request: baseRequest({ reasoning: { enabled: true, effort: "medium" } }),
      dialect: "deepseek",
      thinking: "enabled",
      effort: "high",
    },
    {
      name: "deepseek low",
      request: baseRequest({ reasoning: { enabled: true, effort: "low" } }),
      dialect: "deepseek",
      thinking: "enabled",
      effort: "low",
    },
    {
      name: "deepseek high",
      request: baseRequest({ reasoning: { enabled: true, effort: "high" } }),
      dialect: "deepseek",
      thinking: "enabled",
      effort: "high",
    },
    {
      name: "deepseek max",
      request: baseRequest({ reasoning: { enabled: true, effort: "max" } }),
      dialect: "deepseek",
      thinking: "enabled",
      effort: "max",
    },
    {
      name: "default null",
      defaultReasoning: null,
      dialect: "deepseek",
    },
    {
      name: "request disables default",
      request: baseRequest({ reasoning: { enabled: false } }),
      defaultReasoning: { enabled: true, effort: "max" },
      dialect: "deepseek",
      thinking: "disabled",
    },
    {
      name: "openai disabled no-op",
      defaultReasoning: { enabled: false },
      dialect: "openai",
    },
  ];

  for (const testCase of cases) {
    const body = toOpenAiChatRequest(
      testCase.request ?? baseRequest(),
      testCase.defaultReasoning,
      testCase.dialect
    );
    assert.equal(
      body.thinking?.type,
      testCase.thinking,
      testCase.name
    );
    assert.equal(
      body.reasoning_effort,
      testCase.effort,
      testCase.name
    );
  }

  assertInvalidRequest(
    () =>
      toOpenAiChatRequest(
        baseRequest({ reasoning: { enabled: true } }),
        undefined,
        "openai"
      ),
    "openai enabled without effort"
  );
  assertInvalidRequest(
    () =>
      toOpenAiChatRequest(
        baseRequest({ reasoning: { enabled: true, effort: "max" } }),
        undefined,
        "openai"
      ),
    "openai max effort"
  );
});

test("omits DeepSeek reasoning_content from assistant messages before the latest user message", () => {
  const toolCall: ToolCall = {
    id: "call_1",
    name: "query_state",
    arguments: { key: "v" },
  };
  const cases: Array<{
    name: string;
    dialect: ReasoningDialect;
    messages: MindMessage[];
    expectedReasoningByIndex: Record<number, string | undefined>;
  }> = [
    {
      name: "multi-turn keeps only reasoning_content after the latest user message",
      dialect: "deepseek",
      messages: [
        { id: "s", role: "system", content: "sys", createdAt: 0 },
        { id: "u1", role: "user", content: "turn 1", createdAt: 1 },
        {
          id: "a1",
          role: "assistant",
          content: "done 1",
          reasoningContent: "stale thinking from turn 1",
          toolCalls: [toolCall],
          createdAt: 2,
        },
        { id: "t1", role: "tool", toolCallId: "call_1", content: "ok1", createdAt: 3 },
        { id: "u2", role: "user", content: "turn 2", createdAt: 4 },
        {
          id: "a2",
          role: "assistant",
          content: "working 2",
          reasoningContent: "active thinking in turn 2",
          toolCalls: [toolCall],
          createdAt: 5,
        },
        { id: "t2", role: "tool", toolCallId: "call_1", content: "ok2", createdAt: 6 },
      ],
      expectedReasoningByIndex: {
        2: undefined,
        5: "active thinking in turn 2",
      },
    },
    {
      name: "trailing runtime context user message strips prior reasoning_content",
      dialect: "deepseek",
      messages: [
        { id: "u1", role: "user", content: "turn 1", createdAt: 1 },
        {
          id: "a1",
          role: "assistant",
          content: "step 1",
          reasoningContent: "previous step thinking",
          toolCalls: [toolCall],
          createdAt: 2,
        },
        { id: "t1", role: "tool", toolCallId: "call_1", content: "ok", createdAt: 3 },
        { id: "ctx", role: "user", content: "<runtime_context>", createdAt: 4 },
      ],
      expectedReasoningByIndex: { 1: undefined },
    },
    {
      name: "messages without any user message preserve reasoning_content for deepseek",
      dialect: "deepseek",
      messages: [
        {
          id: "a1",
          role: "assistant",
          content: "only assistant",
          reasoningContent: "kept",
          createdAt: 1,
        },
      ],
      expectedReasoningByIndex: { 0: "kept" },
    },
    {
      name: "openai dialect never serializes reasoning_content",
      dialect: "openai",
      messages: [
        { id: "u1", role: "user", content: "hi", createdAt: 1 },
        {
          id: "a1",
          role: "assistant",
          content: "hello",
          reasoningContent: "private",
          createdAt: 2,
        },
      ],
      expectedReasoningByIndex: { 1: undefined },
    },
  ];

  for (const testCase of cases) {
    const body = toOpenAiChatRequest(
      baseRequest({ messages: testCase.messages }),
      undefined,
      testCase.dialect
    );
    for (const [rawIndex, expected] of Object.entries(
      testCase.expectedReasoningByIndex
    )) {
      const msg = body.messages[Number(rawIndex)];
      assert.equal(msg?.role, "assistant", testCase.name);
      if (msg?.role === "assistant") {
        assert.equal(msg.reasoning_content, expected, `${testCase.name} [${rawIndex}]`);
        if (expected === undefined) {
          assert.equal("reasoning_content" in msg, false, `${testCase.name} [${rawIndex}] key omitted`);
        }
      }
    }
  }
});

test("parses normal responses and usage", async () => {
  const text = fromOpenAiChatResponse(
    await readFixture("openai-chat/text-response.json"),
    baseRequest(),
    context
  );
  assert.equal(text.content, "Hello from the model.");
  assert.equal(text.finishReason, "stop");
  assert.deepEqual(usageOf(text), {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    cacheReadTokens: 4,
  });
  assert.equal(text.metadata.providerId, "test");
  assert.equal(text.metadata.model, "model-name");
  assert.equal(text.metadata.requestId, "chatcmpl-text");
  assert.equal(text.metadata.latencyMs, 12);
  assert.equal(text.metadata.rawFinishReason, "stop");

  const tool = fromOpenAiChatResponse(
    await readFixture("openai-chat/tool-call-response.json"),
    baseRequest(),
    context
  );
  const toolCalls = toolCallsOf(tool);
  assert.equal(tool.finishReason, "tool_calls");
  assert.equal(toolCalls.length, 2);
  assert.deepEqual(toolCalls[0], {
    id: "call_1",
    name: "query_state",
    arguments: { key: "value" },
    rawArguments: "{\"key\":\"value\"}",
  });
  assert.deepEqual(toolCalls[1].arguments, { key: 2 });

  const deepseek = fromOpenAiChatResponse(
    await readFixture("deepseek/cache-usage-response.json"),
    baseRequest(),
    context
  );
  assert.equal(usageOf(deepseek).cacheReadTokens, 80);
  assert.equal(usageOf(deepseek).cacheMissTokens, 20);
  assert.equal(usageOf(deepseek).reasoningTokens, 3);
  assert.equal(
    deepseek.metadata.extensions?.promptCacheMissTokens,
    undefined,
    "cache miss tokens belong to usage, not extensions"
  );
  assert.equal(deepseek.metadata.extensions?.reasoningTokens, 3);

  const reasoning = fromOpenAiChatResponse(
    await readFixture("deepseek/reasoning-response.json"),
    baseRequest(),
    context
  );
  assert.equal(reasoning.content, "answer");
  assert.equal(reasoning.reasoningContent, "thinking...");
  assert.equal(reasoning.metadata.extensions?.reasoningContent, undefined);

  const missingUsage = fromOpenAiChatResponse(
    responseWithMessage({ role: "assistant", content: "ok" }),
    baseRequest(),
    context
  );
  assert.equal(missingUsage.usage, undefined);

  const derived = fromOpenAiChatResponse(
    responseWithMessage(
      { role: "assistant", content: "ok" },
      { usage: { prompt_tokens: 3, completion_tokens: 2 } }
    ),
    baseRequest(),
    context
  );
  assert.equal(usageOf(derived).totalTokens, 5);
  assert.equal(derived.metadata.extensions?.totalTokensDerived, true);

  const compatible = fromOpenAiChatResponse(
    responseWithMessage(
      { role: "assistant", content: "ok" },
      {
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          total_tokens: 12,
          prompt_tokens_details: { cached_tokens: 4 },
          prompt_cache_hit_tokens: 6,
        },
      }
    ),
    baseRequest(),
    context
  );
  assert.equal(usageOf(compatible).cacheReadTokens, 4);
  assert.equal(
    compatible.metadata.extensions?.compatibilityCacheHitTokens,
    6
  );

  const compatibleEqual = fromOpenAiChatResponse(
    responseWithMessage(
      { role: "assistant", content: "ok" },
      {
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          total_tokens: 12,
          prompt_tokens_details: { cached_tokens: 4 },
          prompt_cache_hit_tokens: 4,
        },
      }
    ),
    baseRequest(),
    context
  );
  assert.equal(usageOf(compatibleEqual).cacheReadTokens, 4);
  assert.equal(
    compatibleEqual.metadata.extensions?.compatibilityCacheHitTokens,
    4
  );

  const multipleChoices = fromOpenAiChatResponse(
    {
      id: "resp",
      model: "model-name",
      choices: [
        { finish_reason: "stop", message: { content: "first" } },
        { finish_reason: "stop", message: { content: "second" } },
      ],
    },
    baseRequest(),
    context
  );
  assert.equal(multipleChoices.content, "first");
  assert.equal(
    multipleChoices.metadata.extensions?.additionalChoices,
    1
  );

  const nullContent = fromOpenAiChatResponse(
    responseWithMessage({ role: "assistant", content: null }),
    baseRequest(),
    context
  );
  assert.equal(nullContent.content, undefined);

  const headerId = fromOpenAiChatResponse(
    {
      model: "model-name",
      choices: [{ finish_reason: "stop", message: { content: "ok" } }],
    },
    baseRequest(),
    context
  );
  assert.equal(headerId.metadata.requestId, "header-request-id");

  const bodyId = fromOpenAiChatResponse(
    responseWithMessage(
      { role: "assistant", content: "ok" },
      { id: "body-req" }
    ),
    baseRequest(),
    context
  );
  assert.equal(bodyId.metadata.requestId, "body-req");

  const emptyBodyId = fromOpenAiChatResponse(
    responseWithMessage(
      { role: "assistant", content: "ok" },
      { id: "" }
    ),
    baseRequest(),
    context
  );
  assert.equal(
    emptyBodyId.metadata.requestId,
    "header-request-id"
  );

  const emptyToolCalls = fromOpenAiChatResponse(
    responseWithMessage({
      role: "assistant",
      content: "ok",
      tool_calls: null,
    }),
    baseRequest(),
    context
  );
  assert.equal(emptyToolCalls.toolCalls, undefined);
  assert.equal(emptyToolCalls.finishReason, "stop");

  const emptyToolCallsArray = fromOpenAiChatResponse(
    responseWithMessage({
      role: "assistant",
      content: "ok",
      tool_calls: [],
    }),
    baseRequest(),
    context
  );
  assert.equal(emptyToolCallsArray.toolCalls, undefined);

  const partialUsage = fromOpenAiChatResponse(
    responseWithMessage(
      { role: "assistant", content: "ok" },
      { usage: { prompt_tokens: 3 } }
    ),
    baseRequest(),
    context
  );
  assert.equal(partialUsage.usage, undefined);
});

test("preserves terminal finish reasons when tool calls are present", () => {
  const toolCallMessage = {
    content: null,
    tool_calls: [
      {
        id: "call_1",
        type: "function",
        function: { name: "query_state", arguments: "{}" },
      },
    ],
  };

  for (const raw of ["length", "content_filter"]) {
    const response = fromOpenAiChatResponse(
      {
        id: "resp",
        model: "model-name",
        choices: [{ finish_reason: raw, message: toolCallMessage }],
      },
      baseRequest(),
      context
    );
    assert.equal(response.finishReason, raw, raw);
    assert.equal(response.metadata.rawFinishReason, raw, raw);
    assert.equal(response.toolCalls?.length, 1, raw);
  }

  for (const raw of ["weird", undefined]) {
    const response = fromOpenAiChatResponse(
      {
        id: "resp",
        model: "model-name",
        choices: [
          {
            ...(raw === undefined ? {} : { finish_reason: raw }),
            message: toolCallMessage,
          },
        ],
      },
      baseRequest(),
      context
    );
    assert.equal(response.finishReason, "other", String(raw));
    assert.equal(response.metadata.rawFinishReason, raw, String(raw));
  }
});

test("maps finish reasons", () => {
  const cases: Array<[string, string | undefined, string]> = [
    ["stop", "stop", "stop"],
    ["length", "length", "length"],
    ["content_filter", "content_filter", "content_filter"],
    ["unknown", "weird", "other"],
    ["missing", undefined, "other"],
  ];

  for (const [name, raw, expected] of cases) {
    const response = fromOpenAiChatResponse(
      {
        id: "resp",
        model: "model-name",
        choices: [
          {
            ...(raw === undefined ? {} : { finish_reason: raw }),
            message: { role: "assistant", content: "ok" },
          },
        ],
      },
      baseRequest(),
      context
    );
    assert.equal(response.finishReason, expected, name);
    assert.equal(response.metadata.rawFinishReason, raw, name);
  }

  const normalized = fromOpenAiChatResponse(
    {
      id: "resp",
      model: "model-name",
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "query_state", arguments: "{}" },
              },
            ],
          },
        },
      ],
    },
    baseRequest(),
    context
  );
  assert.equal(normalized.finishReason, "tool_calls");
  assert.equal(normalized.metadata.rawFinishReason, "stop");

  assertProtocolError(() =>
    fromOpenAiChatResponse(
      responseWithMessage(
        { role: "assistant", content: "text" },
        {
          choices: [
            {
              finish_reason: "tool_calls",
              message: { content: "text" },
            },
          ],
        }
      ),
      baseRequest(),
      context
    ),
    "tool_calls finish reason without tool calls"
  );
});

test("parses tool calls and preserves argument errors", () => {
  const cases: Array<{
    name: string;
    wireArguments: unknown;
    rawArguments: string;
    expected: Record<string, unknown>;
    hasError: boolean;
  }> = [
    {
      name: "empty",
      wireArguments: "",
      rawArguments: "",
      expected: {},
      hasError: false,
    },
    {
      name: "object",
      wireArguments: "{\"a\":1}",
      rawArguments: "{\"a\":1}",
      expected: { a: 1 },
      hasError: false,
    },
    {
      name: "invalid",
      wireArguments: "{bad",
      rawArguments: "{bad",
      expected: {},
      hasError: true,
    },
    {
      name: "array",
      wireArguments: "[]",
      rawArguments: "[]",
      expected: {},
      hasError: true,
    },
    {
      name: "null JSON",
      wireArguments: "null",
      rawArguments: "null",
      expected: {},
      hasError: true,
    },
    {
      name: "missing",
      wireArguments: undefined,
      rawArguments: "",
      expected: {},
      hasError: false,
    },
    {
      name: "null wire value",
      wireArguments: null,
      rawArguments: "",
      expected: {},
      hasError: false,
    },
  ];

  for (const testCase of cases) {
    const response = fromOpenAiChatResponse(
      responseWithMessage({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: {
              name: "query_state",
              arguments: testCase.wireArguments,
            },
          },
        ],
      }),
      baseRequest(),
      context
    );
    const call = toolCallsOf(response)[0];
    assert.deepEqual(call.arguments, testCase.expected, testCase.name);
    assert.equal(call.rawArguments, testCase.rawArguments, testCase.name);
    assert.equal(
      call.argumentsError === undefined,
      !testCase.hasError,
      testCase.name
    );
  }

  assertProtocolError(() =>
    fromOpenAiChatResponse(
      responseWithMessage({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "a", arguments: "{}" },
          },
          {
            id: "call_1",
            type: "function",
            function: { name: "b", arguments: "{}" },
          },
        ],
      }),
      baseRequest(),
      context
    ),
    "duplicate tool call ids"
  );
  assertProtocolError(() =>
    fromOpenAiChatResponse(
      responseWithMessage({
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "", type: "function", function: { name: "a", arguments: "{}" } },
        ],
      }),
      baseRequest(),
      context
    ),
    "empty tool call id"
  );
  assertProtocolError(() =>
    fromOpenAiChatResponse(
      responseWithMessage({
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { arguments: "{}" } },
        ],
      }),
      baseRequest(),
      context
    ),
    "missing tool call name"
  );
});

test("recovers only redundant trailing closing braces in tool arguments", () => {
  const nested = '{"target":{"x":1,"y":2},"items":[{"name":"a}b"}],"nested":{"a":{"b":[1,2]}},"maxTotalSleepMs":30000}';
  const cases: Array<{
    readonly name: string;
    readonly wireArguments: string;
    readonly expected?: Record<string, unknown>;
    readonly hasError: boolean;
  }> = [
    {
      name: "strict object is unchanged",
      wireArguments: '{"a":1}',
      expected: { a: 1 },
      hasError: false,
    },
    {
      name: "one extra trailing brace",
      wireArguments: `${nested}}`,
      expected: JSON.parse(nested) as Record<string, unknown>,
      hasError: false,
    },
    {
      name: "three extra trailing braces",
      wireArguments: `${nested}}}`,
      expected: JSON.parse(nested) as Record<string, unknown>,
      hasError: false,
    },
    {
      name: "extra trailing brace plus whitespace",
      wireArguments: `  ${nested}} \n\t`,
      expected: JSON.parse(nested) as Record<string, unknown>,
      hasError: false,
    },
    {
      name: "braces inside strings do not unbalance the scan",
      wireArguments: '{"text":"a}b}c","n":1}}',
      expected: { text: "a}b}c", n: 1 },
      hasError: false,
    },
    {
      name: "escaped quotes inside a string are handled",
      wireArguments: '{"s":"a\\"b","n":1}}',
      expected: { s: 'a"b', n: 1 },
      hasError: false,
    },
    {
      name: "strictly invalid input without a leading object is rejected",
      wireArguments: "[1,",
      hasError: true,
    },
    {
      name: "balanced object with invalid inner syntax and extra brace is rejected",
      wireArguments: '{"a":,}}',
      hasError: true,
    },
    {
      name: "concatenated objects are rejected",
      wireArguments: '{"a":1}{"b":2}',
      hasError: true,
    },
    {
      name: "trailing prose is rejected",
      wireArguments: '{"a":1} extra',
      hasError: true,
    },
    {
      name: "truncated object is rejected",
      wireArguments: '{"a":1',
      hasError: true,
    },
    {
      name: "non-object root is rejected",
      wireArguments: "[1,2]",
      hasError: true,
    },
    {
      name: "syntax error inside a balanced object is rejected",
      wireArguments: '{"a":,}',
      hasError: true,
    },
  ];

  for (const testCase of cases) {
    const response = fromOpenAiChatResponse(
      responseWithMessage({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "query_state", arguments: testCase.wireArguments },
          },
        ],
      }),
      baseRequest(),
      context
    );
    const call = toolCallsOf(response)[0];
    assert.equal(call.rawArguments, testCase.wireArguments, testCase.name);
    assert.equal(
      call.argumentsError === undefined,
      !testCase.hasError,
      testCase.name
    );
    if (!testCase.hasError) {
      assert.deepEqual(call.arguments, testCase.expected, testCase.name);
    } else {
      assert.deepEqual(call.arguments, {}, testCase.name);
    }
  }
});

test("rejects malformed response bodies", () => {
  const bodies: Array<[string, unknown]> = [
    ["null body", null],
    ["empty object", {}],
    ["empty choices", { choices: [] }],
    ["null choice", { choices: [null] }],
    ["null message", { choices: [{ message: null }] }],
    [
      "non-string content",
      { choices: [{ message: { content: 1 } }] },
    ],
    [
      "non-array tool_calls",
      { choices: [{ message: { content: "ok", tool_calls: "bad" } }] },
    ],
    [
      "null tool call",
      { choices: [{ message: { content: "ok", tool_calls: [null] } }] },
    ],
    [
      "null function",
      {
        choices: [
          {
            message: {
              content: "ok",
              tool_calls: [
                { id: "call_1", type: "function", function: null },
              ],
            },
          },
        ],
      },
    ],
    [
      "non-string tool arguments",
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "a", arguments: { key: "value" } },
                },
              ],
            },
          },
        ],
      },
    ],
  ];

  for (const [name, body] of bodies) {
    assertProtocolError(
      () => fromOpenAiChatResponse(body, baseRequest(), context),
      name
    );
  }
});

test("rejects direct mapper request shapes", () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  const cases: Array<[string, unknown]> = [
    ["non-object request", null],
    [
      "non-array messages",
      { ...baseRequest(), messages: "bad" },
    ],
    [
      "non-array tools",
      { ...baseRequest(), tools: "bad" },
    ],
    ["empty model", baseRequest({ model: "" })],
    ["zero maxOutputTokens", baseRequest({ maxOutputTokens: 0 })],
    [
      "non-object message",
      baseRequest({ messages: [null as unknown as MindMessage] }),
    ],
    [
      "non-object tool",
      baseRequest({ tools: [null as unknown as ToolDefinition] }),
    ],
    [
      "empty system content",
      baseRequest({
        messages: [
          { id: "s", role: "system", content: "", createdAt: 0 },
        ],
      }),
    ],
    [
      "empty user content",
      baseRequest({ messages: [userMessage({ content: "" })] }),
    ],
    [
      "assistant content non-string",
      baseRequest({
        messages: [
          {
            id: "a",
            role: "assistant",
            content: 42 as unknown as string,
            createdAt: 1,
          },
        ],
      }),
    ],
    [
      "assistant reasoningContent non-string",
      baseRequest({
        messages: [
          {
            id: "a",
            role: "assistant",
            content: "ok",
            reasoningContent: 42 as unknown as string,
            createdAt: 1,
          },
        ],
      }),
    ],
    [
      "assistant toolCalls non-array",
      baseRequest({
        messages: [
          {
            id: "a",
            role: "assistant",
            toolCalls: "bad" as unknown as ToolCall[],
            createdAt: 1,
          },
        ],
      }),
    ],
    [
      "assistant without content or toolCalls",
      baseRequest({
        messages: [{ id: "a", role: "assistant", createdAt: 1 }],
      }),
    ],
    [
      "tool without toolCallId",
      baseRequest({
        messages: [
          { id: "t", role: "tool", content: "ok", createdAt: 1 },
        ],
      }),
    ],
    [
      "tool without content",
      baseRequest({
        messages: [
          { id: "t", role: "tool", toolCallId: "call_1", createdAt: 1 },
        ],
      }),
    ],
    [
      "unknown role",
      baseRequest({
        messages: [
          {
            id: "m",
            role: "bad" as never,
            content: "ok",
            createdAt: 1,
          },
        ],
      }),
    ],
    [
      "empty tool name",
      baseRequest({ tools: [{ ...queryTool, name: "" }] }),
    ],
    [
      "invalid tool name",
      baseRequest({ tools: [{ ...queryTool, name: "bad name" }] }),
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
    ],
    [
      "circular arguments",
      baseRequest({
        messages: [
          {
            id: "a",
            role: "assistant",
            createdAt: 1,
            toolCalls: [
              {
                id: "call_1",
                name: "a",
                arguments: circular,
              },
            ],
          },
          {
            id: "t",
            role: "tool",
            toolCallId: "call_1",
            content: "ok",
            createdAt: 2,
          },
        ],
      }),
    ],
    [
      "arguments with undefined serialization",
      baseRequest({
        messages: [
          {
            id: "a",
            role: "assistant",
            createdAt: 1,
            toolCalls: [
              {
                id: "call_1",
                name: "a",
                arguments: { toJSON: () => undefined } as unknown as Record<
                  string,
                  unknown
                >,
              },
            ],
          },
          {
            id: "t",
            role: "tool",
            toolCallId: "call_1",
            content: "ok",
            createdAt: 2,
          },
        ],
      }),
    ],
  ];

  for (const [name, request] of cases) {
    assertInvalidRequest(
      () => toOpenAiChatRequest(request as ModelRequest),
      name
    );
  }
});

test("supports max_completion_tokens field selection", () => {
  const legacy = toOpenAiChatRequest(
    baseRequest({ maxOutputTokens: 256 }),
    undefined,
    "openai",
    undefined,
    "max_tokens"
  );
  assert.equal(legacy.max_tokens, 256);
  assert.equal("max_completion_tokens" in legacy, false);

  const modern = toOpenAiChatRequest(
    baseRequest({ maxOutputTokens: 256 }),
    undefined,
    "openai",
    undefined,
    "max_completion_tokens"
  );
  assert.equal(modern.max_completion_tokens, 256);
  assert.equal("max_tokens" in modern, false);
});

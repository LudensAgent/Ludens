import assert from "node:assert/strict";
import { test } from "node:test";
import { isProviderError } from "@ludensagent/core/protocol/errors.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import { createOpenAiCompatibleProvider } from "@ludensagent/core/providers/openai-compatible-provider.ts";
import {
  fromOpenAiResponsesResponse,
  toOpenAiResponsesRequest,
} from "@ludensagent/core/providers/openai-responses-mapper.ts";
import { baseRequest, bodyOf, createFetch, jsonResponse } from "../helpers.ts";

const context = {
  providerId: "openai-official",
  latencyMs: 25,
  responseRequestId: "header-req-id",
};

const queryTool: ToolDefinition = {
  name: "query_state",
  description: "Query the current state.",
  parameters: { type: "object", properties: {} },
};

test("maps messages, tools, reasoning, and cache fields to OpenAI Responses requests", () => {
  const messages: MindMessage[] = [
    { id: "m1", role: "system", content: "sys", createdAt: 0 },
    { id: "m2", role: "user", content: "usr", createdAt: 1 },
    {
      id: "m3",
      role: "assistant",
      content: "checking state",
      toolCalls: [
        { id: "call_1", name: "query_state", arguments: { key: "hp" } },
      ],
      createdAt: 2,
    },
    {
      id: "m4",
      role: "tool",
      toolCallId: "call_1",
      content: "{\"hp\":20}",
      createdAt: 3,
    },
  ];

  const body = toOpenAiResponsesRequest(
    baseRequest({
      model: "gpt-5.5",
      messages,
      tools: [queryTool],
      maxOutputTokens: 2048,
      reasoning: { enabled: true, effort: "low" },
    }),
    undefined,
    { promptCacheKey: "ses_1:gpt-5.5:thinking", user: "ses_1" }
  );

  assert.equal(body.model, "gpt-5.5");
  assert.equal(body.max_output_tokens, 2048);
  assert.equal(body.store, false);
  assert.deepEqual(body.reasoning, { effort: "low" });
  assert.equal(body.prompt_cache_key, "ses_1:gpt-5.5:thinking");
  assert.equal(body.user, "ses_1");
  assert.deepEqual(body.input, [
    { role: "system", content: "sys" },
    { role: "user", content: "usr" },
    { role: "assistant", content: "checking state" },
    {
      type: "function_call",
      call_id: "call_1",
      name: "query_state",
      arguments: "{\"key\":\"hp\"}",
    },
    {
      type: "function_call_output",
      call_id: "call_1",
      output: "{\"hp\":20}",
    },
  ]);
  assert.deepEqual(body.tools, [
    {
      type: "function",
      name: "query_state",
      description: "Query the current state.",
      parameters: { type: "object", properties: {} },
      strict: false,
    },
  ]);
  assert.equal(body.tool_choice, "auto");

  const noReasoning = toOpenAiResponsesRequest(
    baseRequest({ reasoning: { enabled: false }, tools: [] })
  );
  assert.equal(noReasoning.reasoning, undefined);
  assert.equal(noReasoning.tools, undefined);
  assert.equal(noReasoning.tool_choice, undefined);
});

test("maps OpenAI Responses outputs, tool calls, incomplete reasons, and usage", () => {
  const toolRes = fromOpenAiResponsesResponse(
    {
      id: "resp_1",
      model: "gpt-5.5-2026-04-23",
      status: "completed",
      output: [
        { type: "reasoning", id: "rs_1" },
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Looking around." }],
        },
        {
          type: "function_call",
          call_id: "call_1",
          name: "query_state",
          arguments: "{\"radius\":8}",
        },
      ],
      usage: {
        input_tokens: 1000,
        output_tokens: 120,
        total_tokens: 1120,
        input_tokens_details: {
          cached_tokens: 800,
          cache_write_tokens: 150,
        },
        output_tokens_details: { reasoning_tokens: 40 },
      },
    },
    baseRequest({ model: "gpt-5.5" }),
    context
  );

  assert.equal(toolRes.finishReason, "tool_calls");
  assert.equal(toolRes.content, "Looking around.");
  assert.deepEqual(toolRes.toolCalls, [
    {
      id: "call_1",
      name: "query_state",
      arguments: { radius: 8 },
      rawArguments: "{\"radius\":8}",
    },
  ]);
  assert.deepEqual(toolRes.usage, {
    inputTokens: 1000,
    outputTokens: 120,
    totalTokens: 1120,
    cacheReadTokens: 800,
    cacheWriteTokens: 150,
    reasoningTokens: 40,
  });
  assert.equal(toolRes.metadata.model, "gpt-5.5-2026-04-23");
  assert.equal(toolRes.metadata.requestId, "resp_1");
  assert.deepEqual(toolRes.metadata.extensions, { reasoningTokens: 40 });

  const truncated = fromOpenAiResponsesResponse(
    {
      id: "resp_2",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [
        {
          type: "function_call",
          call_id: "call_2",
          name: "query_state",
          arguments: "{bad",
        },
      ],
    },
    baseRequest(),
    context
  );
  assert.equal(truncated.finishReason, "length");
  assert.ok(truncated.toolCalls?.[0]?.argumentsError);

  const filtered = fromOpenAiResponsesResponse(
    {
      id: "resp_3",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "refusal", refusal: "no" }],
        },
      ],
    },
    baseRequest(),
    context
  );
  assert.equal(filtered.finishReason, "content_filter");

  assert.throws(
    () =>
      fromOpenAiResponsesResponse(
        { id: "resp_bad", status: "completed" },
        baseRequest(),
        context
      ),
    (error: unknown) => isProviderError(error) && error.code === "protocol"
  );
});

test("recovers only redundant trailing closing braces in function-call arguments", () => {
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
    const response = fromOpenAiResponsesResponse(
      {
        id: "resp_args",
        status: "completed",
        output: [
          {
            type: "function_call",
            call_id: "call_1",
            name: "query_state",
            arguments: testCase.wireArguments,
          },
        ],
      },
      baseRequest(),
      context
    );
    const call = response.toolCalls?.[0];
    assert.ok(call, testCase.name);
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

test("provider targets /responses when apiMode is responses and rejects invalid combinations", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const { fetchImpl, calls } = createFetch(async (_url, init) => {
    bodies.push(bodyOf(init));
    return jsonResponse({
      id: "resp_ok",
      model: "gpt-5.5",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "pong" }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
    });
  });

  const provider = createOpenAiCompatibleProvider({
    id: "openai-official",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "secret",
    apiMode: "responses",
    promptCache: { key: true },
    fetch: fetchImpl,
  });

  const response = await provider.generate(
    baseRequest({
      model: "gpt-5.5",
      reasoning: { enabled: true, effort: "low" },
      metadata: { sessionId: "ses_live" },
    })
  );
  assert.equal(calls[0]!.url, "https://api.openai.com/v1/responses");
  assert.equal(bodies[0]!.max_output_tokens, 128);
  assert.equal(bodies[0]!.store, false);
  assert.deepEqual(bodies[0]!.reasoning, { effort: "low" });
  assert.equal(bodies[0]!.prompt_cache_key, "ses_live:gpt-5.5:thinking");
  assert.equal(response.content, "pong");
  assert.equal(response.finishReason, "stop");

  assert.throws(
    () =>
      createOpenAiCompatibleProvider({
        id: "bad",
        baseUrl: "https://api.deepseek.com",
        reasoningDialect: "deepseek",
        apiMode: "responses",
        fetch: fetchImpl,
      }),
    (error: unknown) => isProviderError(error) && error.code === "configuration"
  );
});

test("places an explicit prompt_cache_breakpoint before ephemeral runtime_context tails with prefix invariance", () => {
  const cache = { promptCacheKey: "ses_1:gpt-6.1-terra:thinking" };
  const baseHistory: MindMessage[] = [
    { id: "m1", role: "system", content: "sys", createdAt: 0 },
    { id: "m2", role: "user", content: "start", createdAt: 1 },
    {
      id: "m3",
      role: "assistant",
      toolCalls: [{ id: "call_1", name: "query_state", arguments: {} }],
      createdAt: 2,
    },
    {
      id: "m4",
      role: "tool",
      toolCallId: "call_1",
      content: "{\"hp\":20}",
      createdAt: 3,
    },
  ];
  const tail1: MindMessage = {
    id: "ctx_1",
    role: "user",
    content: "<runtime_context>\nTick 1\n</runtime_context>",
    createdAt: 4,
    metadata: { synthetic: true, source: "context" },
  };
  const tail2: MindMessage = {
    id: "ctx_2",
    role: "user",
    content: "<runtime_context>\nTick 2\n</runtime_context>",
    createdAt: 7,
    metadata: { synthetic: true, source: "context" },
  };

  const call1 = toOpenAiResponsesRequest(
    baseRequest({
      model: "gpt-6.1-terra",
      messages: [...baseHistory, tail1],
      tools: [queryTool],
    }),
    undefined,
    cache
  );

  assert.deepEqual(call1.input, [
    { role: "system", content: [{ type: "input_text", text: "sys" }] },
    { role: "user", content: [{ type: "input_text", text: "start" }] },
    {
      type: "function_call",
      call_id: "call_1",
      name: "query_state",
      arguments: "{}",
    },
    {
      type: "function_call_output",
      call_id: "call_1",
      output: [
        {
          type: "input_text",
          text: "{\"hp\":20}",
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "input_text",
          text: "<runtime_context>\nTick 1\n</runtime_context>",
        },
      ],
    },
  ]);

  // On call 2, call_1's output keeps the identical input_text array shape
  // without the breakpoint so the prefix through item 3 stays byte-identical.
  const call2 = toOpenAiResponsesRequest(
    baseRequest({
      model: "gpt-6.1-terra",
      messages: [
        ...baseHistory,
        {
          id: "m5",
          role: "assistant",
          toolCalls: [{ id: "call_2", name: "query_state", arguments: {} }],
          createdAt: 5,
        },
        {
          id: "m6",
          role: "tool",
          toolCallId: "call_2",
          content: "{\"hp\":19}",
          createdAt: 6,
        },
        tail2,
      ],
      tools: [queryTool],
    }),
    undefined,
    cache
  );

  const stripBreakpoints = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (key, val) =>
        key === "prompt_cache_breakpoint" ? undefined : val
      )
    );
  assert.deepEqual(
    stripBreakpoints(call1.input.slice(0, 4)),
    stripBreakpoints(call2.input.slice(0, 4))
  );
  assert.deepEqual(call2.input[5], {
    type: "function_call_output",
    call_id: "call_2",
    output: [
      {
        type: "input_text",
        text: "{\"hp\":19}",
        prompt_cache_breakpoint: { mode: "explicit" },
      },
    ],
  });

  // Walks backwards past assistant text items to the last user/system/tool item.
  const afterAssistant = toOpenAiResponsesRequest(
    baseRequest({
      model: "gpt-6.1-terra",
      messages: [
        { id: "m1", role: "system", content: "sys", createdAt: 0 },
        { id: "m2", role: "user", content: "hello", createdAt: 1 },
        { id: "m3", role: "assistant", content: "hi there", createdAt: 2 },
        tail1,
      ],
    }),
    undefined,
    cache
  );
  assert.deepEqual(afterAssistant.input[1], {
    role: "user",
    content: [
      {
        type: "input_text",
        text: "hello",
        prompt_cache_breakpoint: { mode: "explicit" },
      },
    ],
  });
  assert.deepEqual(afterAssistant.input[2], {
    role: "assistant",
    content: "hi there",
  });

  // Without promptCacheKey, no breakpoints or array wrapping are applied.
  const noCache = toOpenAiResponsesRequest(
    baseRequest({
      model: "gpt-6.1-terra",
      messages: [...baseHistory, tail1],
      tools: [queryTool],
    })
  );
  assert.deepEqual(noCache.input[0], { role: "system", content: "sys" });
  assert.deepEqual(noCache.input[3], {
    type: "function_call_output",
    call_id: "call_1",
    output: "{\"hp\":20}",
  });

  // With a mid-history Epoch runAnchor, places breakpoints both before the
  // anchor and before the ephemeral delta tail so rotating the anchor hits the
  // pre-anchor prefix instead of falling back to the system prompt.
  const withAnchor = toOpenAiResponsesRequest(
    baseRequest({
      model: "gpt-6.1-terra",
      messages: [
        ...baseHistory,
        {
          id: "ctx_anchor",
          role: "user",
          content: "<runtime_context>\nEpoch anchor\n</runtime_context>",
          createdAt: 4,
          metadata: { synthetic: true, source: "context" },
        },
        {
          id: "m5",
          role: "assistant",
          toolCalls: [{ id: "call_2", name: "query_state", arguments: {} }],
          createdAt: 5,
        },
        {
          id: "m6",
          role: "tool",
          toolCallId: "call_2",
          content: "{\"hp\":19}",
          createdAt: 6,
        },
        tail2,
      ],
      tools: [queryTool],
    }),
    undefined,
    cache
  );
  assert.deepEqual(withAnchor.input[3], {
    type: "function_call_output",
    call_id: "call_1",
    output: [
      {
        type: "input_text",
        text: "{\"hp\":20}",
        prompt_cache_breakpoint: { mode: "explicit" },
      },
    ],
  });
  assert.deepEqual(withAnchor.input[4], {
    role: "user",
    content: [
      {
        type: "input_text",
        text: "<runtime_context>\nEpoch anchor\n</runtime_context>",
      },
    ],
  });
  assert.deepEqual(withAnchor.input[6], {
    type: "function_call_output",
    call_id: "call_2",
    output: [
      {
        type: "input_text",
        text: "{\"hp\":19}",
        prompt_cache_breakpoint: { mode: "explicit" },
      },
    ],
  });
});

test("sends service_tier=flex, records response serviceTier, and falls back to default on 429/503 or unsupported 400", async () => {
  const okBody = (serviceTier: string) => ({
    id: "resp_tier",
    model: "gpt-6.1-terra",
    status: "completed",
    service_tier: serviceTier,
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      },
    ],
    usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
  });

  // 1. Normal flex success + 429 fallback + 503 fallback + 400 unsupported model memoization
  const seenBodies: Array<Record<string, unknown>> = [];
  const scripted: Array<() => Response> = [
    () => jsonResponse(okBody("flex")),
    () => jsonResponse({ error: { message: "Flex capacity exhausted" } }, { status: 429 }),
    () => jsonResponse(okBody("default")),
    () => jsonResponse({ error: { message: "Flex temporarily unavailable" } }, { status: 503 }),
    () => jsonResponse(okBody("default")),
    () => jsonResponse({ error: { message: "This model does not support service_tier=flex." } }, { status: 400 }),
    () => jsonResponse(okBody("default")),
    () => jsonResponse(okBody("default")),
    () => jsonResponse({ error: { message: "Invalid auth" } }, { status: 401 }),
  ];

  const { fetchImpl } = createFetch(async (_url, init) => {
    seenBodies.push(bodyOf(init));
    const next = scripted.shift();
    if (!next) throw new Error("unexpected extra fetch");
    return next();
  });

  const provider = createOpenAiCompatibleProvider({
    id: "openai-official",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "secret",
    apiMode: "responses",
    promptCache: { key: true },
    serviceTier: "flex",
    fetch: fetchImpl,
  });

  const r1 = await provider.generate(baseRequest({ model: "gpt-6.1-terra" }));
  assert.equal(seenBodies[0]!.service_tier, "flex");
  assert.equal(r1.metadata.extensions?.serviceTier, "flex");
  assert.equal(r1.metadata.extensions?.flexFallbackFrom, undefined);

  const r429 = await provider.generate(baseRequest({ model: "gpt-6.1-terra" }));
  assert.equal(seenBodies[1]!.service_tier, "flex");
  assert.equal(seenBodies[2]!.service_tier, undefined);
  assert.equal(r429.metadata.extensions?.serviceTier, "default");
  assert.equal(r429.metadata.extensions?.flexFallbackFrom, 429);

  const r503 = await provider.generate(baseRequest({ model: "gpt-6.1-terra" }));
  assert.equal(seenBodies[3]!.service_tier, "flex");
  assert.equal(seenBodies[4]!.service_tier, undefined);
  assert.equal(r503.metadata.extensions?.serviceTier, "default");
  assert.equal(r503.metadata.extensions?.flexFallbackFrom, 503);

  // Unsupported model (400 mentioning service_tier): retries once on default and remembers it.
  const rUnsup1 = await provider.generate(baseRequest({ model: "gpt-6.2-sol" }));
  assert.equal(seenBodies[5]!.service_tier, "flex");
  assert.equal(seenBodies[6]!.service_tier, undefined);
  assert.equal(rUnsup1.metadata.extensions?.flexFallbackFrom, 400);

  const rUnsup2 = await provider.generate(baseRequest({ model: "gpt-6.2-sol" }));
  assert.equal(seenBodies[7]!.service_tier, undefined);
  assert.equal(rUnsup2.metadata.extensions?.flexFallbackFrom, undefined);

  // Auth errors do not trigger fallback retry.
  await assert.rejects(
    () => provider.generate(baseRequest({ model: "gpt-6.1-terra" })),
    (error: unknown) => isProviderError(error) && error.code === "auth"
  );
  assert.equal(seenBodies.length, 9);

  // Reject invalid serviceTier or chat_completions + serviceTier.
  assert.throws(
    () =>
      createOpenAiCompatibleProvider({
        id: "bad-tier",
        baseUrl: "https://api.openai.com/v1",
        apiMode: "chat_completions",
        serviceTier: "flex",
        fetch: fetchImpl,
      }),
    (error: unknown) => isProviderError(error) && error.code === "configuration"
  );
  assert.throws(
    () =>
      createOpenAiCompatibleProvider({
        id: "bad-tier-val",
        baseUrl: "https://api.openai.com/v1",
        apiMode: "responses",
        serviceTier: "invalid" as "flex",
        fetch: fetchImpl,
      }),
    (error: unknown) => isProviderError(error) && error.code === "configuration"
  );
});

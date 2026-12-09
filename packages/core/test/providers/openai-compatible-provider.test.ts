import { test } from "node:test";
import assert from "node:assert/strict";
import { isProviderError } from "@ludensagent/core/protocol/errors.ts";
import type { ProviderErrorCode } from "@ludensagent/core/protocol/errors.ts";
import type { ModelRequest } from "@ludensagent/core/protocol/model.ts";
import { createOpenAiCompatibleProvider } from "@ludensagent/core/providers/openai-compatible-provider.ts";
import type { OpenAiCompatibleProviderOptions } from "@ludensagent/core/providers/openai-compatible-provider.ts";
import {
  baseRequest,
  bodyOf,
  createFetch,
  headersOf,
  jsonResponse,
  readFixture,
} from "../helpers.ts";

function textResponse(): Response {
  return jsonResponse({
    id: "resp_1",
    model: "model-name",
    choices: [
      {
        finish_reason: "stop",
        message: { role: "assistant", content: "hi" },
      },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}

function bodyReadResponse(init: { signal?: AbortSignal | null }): Response {
  const signal = init.signal;
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    json: () =>
      new Promise<unknown>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () =>
            reject(
              signal.reason ??
                new DOMException("Aborted", "AbortError")
            ),
          { once: true }
        );
      }),
  } as unknown as Response;
}

function createProvider(
  fetchImpl: typeof fetch,
  overrides: Partial<OpenAiCompatibleProviderOptions> = {}
) {
  return createOpenAiCompatibleProvider({
    id: "test",
    baseUrl: "https://example.test/v1",
    apiKey: "secret",
    fetch: fetchImpl,
    ...overrides,
  });
}

function assertProviderErrorCode(code: ProviderErrorCode) {
  return (error: unknown): boolean => {
    assert.equal(isProviderError(error), true);
    if (!isProviderError(error)) {
      return false;
    }
    assert.equal(error.code, code);
    return true;
  };
}

test("prompt cache fields are opt-in and derived from the session", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const { fetchImpl } = createFetch(async (_url, init) => {
    bodies.push(bodyOf(init));
    return textResponse();
  });
  const plain = createProvider(fetchImpl);
  assert.deepEqual(plain.capabilities, {
    promptCacheKey: false,
    user: false,
  });
  await plain.generate(
    baseRequest({ metadata: { sessionId: "ses_1" } })
  );
  assert.equal("prompt_cache_key" in bodies[0]!, false);
  assert.equal("user" in bodies[0]!, false);

  const cached = createProvider(fetchImpl, {
    promptCache: { key: true, user: true },
  });
  assert.deepEqual(cached.capabilities, {
    promptCacheKey: true,
    user: true,
  });
  await cached.generate(
    baseRequest({
      metadata: { sessionId: "ses_1" },
      reasoning: { enabled: true, effort: "high" },
    })
  );
  assert.equal(bodies[1]!.prompt_cache_key, "ses_1:model-name:thinking");
  assert.equal(bodies[1]!.user, "ses_1");

  await cached.generate(baseRequest({ metadata: { sessionId: "ses_2" } }));
  assert.equal(bodies[2]!.prompt_cache_key, "ses_2:model-name:plain");

  await cached.generate(baseRequest());
  assert.equal("prompt_cache_key" in bodies[3]!, false);
  assert.equal("user" in bodies[3]!, false);

  const defaultThinking = createProvider(fetchImpl, {
    promptCache: { key: true },
    defaultReasoning: { enabled: true, effort: "high" },
  });
  await defaultThinking.generate(
    baseRequest({ metadata: { sessionId: "ses_3" } })
  );
  assert.equal(
    bodies[4]!.prompt_cache_key,
    "ses_3:model-name:thinking",
    "omitted request reasoning must use the provider default"
  );
});

test("generates requests with auth, headers, tools, and a safe body", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const { fetchImpl, calls } = createFetch(async (_url, init) => {
    bodies.push(bodyOf(init));
    return textResponse();
  });
  const provider = createProvider(fetchImpl, {
    baseUrl: "https://example.test/v1/",
    extraHeaders: { "x-custom": "yes" },
  });

  const response = await provider.generate(baseRequest());

  assert.equal(response.content, "hi");
  assert.equal(response.finishReason, "stop");
  assert.equal(response.metadata.providerId, "test");
  assert.equal(response.metadata.requestId, "resp_1");
  assert.equal(typeof response.metadata.latencyMs, "number");
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://example.test/v1/chat/completions"
  );
  assert.equal(headersOf(calls[0].init).Authorization, "Bearer secret");
  assert.equal(
    headersOf(calls[0].init)["Content-Type"],
    "application/json"
  );
  assert.equal(headersOf(calls[0].init)["x-custom"], "yes");

  const body = bodies[0];
  assert.equal(body.model, "model-name");
  assert.equal(body.max_tokens, 128);
  assert.equal("stream" in body, false);
  assert.equal("requestId" in body, false);
  assert.equal("metadata" in body, false);
  assert.equal("thinking" in body, false);
  assert.equal("reasoning_effort" in body, false);

  await provider.generate(
    baseRequest({
      tools: [
        {
          name: "query_state",
          description: "Query state.",
          parameters: { type: "object", properties: {} },
        },
      ],
    })
  );
  assert.equal((bodies[1].tools as unknown[]).length, 1);
  assert.equal(bodies[1].tool_choice, "auto");

  await provider.generate(baseRequest({ tools: [] }));
  assert.equal(bodies[2].tools, undefined);
  assert.equal(bodies[2].tool_choice, undefined);

  const noKey = createProvider(fetchImpl, { apiKey: undefined });
  await noKey.generate(baseRequest());
  assert.equal(headersOf(calls[3].init).Authorization, undefined);

  const customAuth = createProvider(fetchImpl, {
    apiKey: undefined,
    extraHeaders: { Authorization: "Token custom" },
  });
  await customAuth.generate(baseRequest());
  assert.equal(
    headersOf(calls[4].init).Authorization,
    "Token custom"
  );

  const callsBeforeInvalid = calls.length;
  await assert.rejects(
    provider.generate(baseRequest({ messages: [] })),
    assertProviderErrorCode("invalid_request")
  );
  assert.equal(calls.length, callsBeforeInvalid);
});

test("maps reasoning config through the provider", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const { fetchImpl } = createFetch(async (_url, init) => {
    bodies.push(bodyOf(init));
    return textResponse();
  });

  const deepseek = createProvider(fetchImpl, {
    reasoningDialect: "deepseek",
    defaultReasoning: { enabled: false },
  });
  await deepseek.generate(baseRequest());
  assert.deepEqual(bodies[0].thinking, { type: "disabled" });
  assert.equal(bodies[0].reasoning_effort, undefined);

  await deepseek.generate(
    baseRequest({ reasoning: { enabled: true, effort: "medium" } })
  );
  assert.deepEqual(bodies[1].thinking, { type: "enabled" });
  assert.equal(bodies[1].reasoning_effort, "high");

  const openai = createProvider(fetchImpl, {
    reasoningDialect: "openai",
    defaultReasoning: { enabled: true, effort: "medium" },
  });
  await openai.generate(baseRequest());
  assert.equal(bodies[2].thinking, undefined);
  assert.equal(bodies[2].reasoning_effort, "medium");

  const noDefault = createProvider(fetchImpl, {
    defaultReasoning: null,
  });
  await noDefault.generate(baseRequest());
  assert.equal(bodies[3].thinking, undefined);
  assert.equal(bodies[3].reasoning_effort, undefined);

  const override = createProvider(fetchImpl, {
    reasoningDialect: "deepseek",
    defaultReasoning: { enabled: true, effort: "max" },
  });
  await override.generate(
    baseRequest({ reasoning: { enabled: false } })
  );
  assert.deepEqual(bodies[4].thinking, { type: "disabled" });
  assert.equal(bodies[4].reasoning_effort, undefined);

  await assert.rejects(
    openai.generate(baseRequest({ reasoning: { enabled: true } })),
    assertProviderErrorCode("invalid_request")
  );
  await assert.rejects(
    openai.generate(
      baseRequest({ reasoning: { enabled: true, effort: "max" } })
    ),
    assertProviderErrorCode("invalid_request")
  );
});

test("maps HTTP errors", async () => {
  const cases: Array<[number, ProviderErrorCode, boolean]> = [
    [400, "invalid_request", false],
    [401, "auth", false],
    [403, "auth", false],
    [404, "invalid_request", false],
    [429, "rate_limited", true],
    [500, "server", true],
    [502, "server", true],
    [503, "server", true],
    [418, "server", false],
  ];

  for (const [status, code, retryable] of cases) {
    const { fetchImpl, calls } = createFetch(async () =>
      jsonResponse(
        { error: { message: "boom" } },
        {
          status,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "2",
            "x-request-id": "req_1",
          },
        }
      )
    );
    const provider = createProvider(fetchImpl);

    await assert.rejects(
      provider.generate(baseRequest()),
      (error: unknown) => {
        assert.equal(isProviderError(error), true);
        if (!isProviderError(error)) {
          return false;
        }
        assert.equal(error.code, code, `status ${status}`);
        assert.equal(error.statusCode, status, `status ${status}`);
        assert.equal(error.retryable, retryable, `status ${status}`);
        assert.equal(error.message, "boom", `status ${status}`);
        assert.equal(error.requestId, "req_1", `status ${status}`);
        assert.equal(
          error.retryAfterMs,
          status === 429 || status === 503 ? 2000 : undefined,
          `status ${status}`
        );
        return true;
      }
    );
    assert.equal(calls.length, 1);
  }

  const emptyBody = createProvider(
    createFetch(
      async () =>
        new Response("", {
          status: 400,
          headers: { "Content-Type": "application/json" },
        })
    ).fetchImpl
  );
  await assert.rejects(
    emptyBody.generate(baseRequest()),
    (error: unknown) => {
      assert.equal(isProviderError(error), true);
      if (!isProviderError(error)) {
        return false;
      }
      assert.equal(
        error.message,
        "Provider request failed with HTTP 400"
      );
      return true;
    }
  );

  const plainMessage = createProvider(
    createFetch(async () =>
      jsonResponse(
        { message: "plain" },
        { status: 400, headers: { "Content-Type": "application/json" } }
      )
    ).fetchImpl
  );
  await assert.rejects(
    plainMessage.generate(baseRequest()),
    (error: unknown) =>
      isProviderError(error) && error.message === "plain"
  );

  const fixtureBody = await readFixture("openai-chat/error-response.json");
  const fixtureError = createProvider(
    createFetch(async () =>
      jsonResponse(fixtureBody, {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })
    ).fetchImpl
  );
  await assert.rejects(
    fixtureError.generate(baseRequest()),
    (error: unknown) =>
      isProviderError(error) && error.message === "Bad request"
  );

  const rawBody = createProvider(
    createFetch(
      async () =>
        new Response("raw failure", {
          status: 500,
          headers: { "Content-Type": "text/plain" },
        })
    ).fetchImpl
  );
  await assert.rejects(
    rawBody.generate(baseRequest()),
    (error: unknown) =>
      isProviderError(error) && error.message === "raw failure"
  );

  const emptyRetry = createProvider(
    createFetch(async () =>
      jsonResponse(
        { error: { message: "boom" } },
        {
          status: 429,
          headers: { "Retry-After": "" },
        }
      )
    ).fetchImpl
  );
  await assert.rejects(
    emptyRetry.generate(baseRequest()),
    (error: unknown) =>
      isProviderError(error) && error.retryAfterMs === undefined
  );

  const noRetryHeader = createProvider(
    createFetch(async () =>
      jsonResponse(
        { error: { message: "boom" } },
        {
          status: 429,
          headers: { "Content-Type": "application/json" },
        }
      )
    ).fetchImpl
  );
  await assert.rejects(
    noRetryHeader.generate(baseRequest()),
    (error: unknown) =>
      isProviderError(error) && error.retryAfterMs === undefined
  );

  const dateRetry = createProvider(
    createFetch(async () =>
      jsonResponse(
        { error: { message: "boom" } },
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": new Date(
              Date.now() + 5000
            ).toUTCString(),
          },
        }
      )
    ).fetchImpl
  );
  await assert.rejects(
    dateRetry.generate(baseRequest()),
    (error: unknown) =>
      isProviderError(error) &&
      typeof error.retryAfterMs === "number" &&
      error.retryAfterMs > 0
  );

  const invalidRetry = createProvider(
    createFetch(async () =>
      jsonResponse(
        { error: { message: "boom" } },
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "not-a-date",
          },
        }
      )
    ).fetchImpl
  );
  await assert.rejects(
    invalidRetry.generate(baseRequest()),
    (error: unknown) =>
      isProviderError(error) && error.retryAfterMs === undefined
  );
});

test("maps transport failures", async () => {
  const network = createProvider(
    createFetch(async () => {
      throw new TypeError("network down");
    }).fetchImpl
  );
  await assert.rejects(
    network.generate(baseRequest()),
    (error: unknown) => {
      assert.equal(isProviderError(error), true);
      if (!isProviderError(error)) {
        return false;
      }
      assert.equal(error.code, "network");
      assert.equal(error.retryable, true);
      return true;
    }
  );

  const invalidJson = createProvider(
    createFetch(
      async () =>
        new Response("{", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
    ).fetchImpl
  );
  await assert.rejects(
    invalidJson.generate(baseRequest()),
    assertProviderErrorCode("protocol")
  );

  const bodyReader = createFetch(async (_url, init) =>
    bodyReadResponse(init)
  );
  const timeout = createProvider(bodyReader.fetchImpl, {
    timeoutMs: 10,
  });
  await assert.rejects(
    timeout.generate(baseRequest()),
    assertProviderErrorCode("timeout")
  );

  const abortController = new AbortController();
  const bodyAbort = createProvider(bodyReader.fetchImpl);
  const abortPromise = bodyAbort.generate(
    baseRequest(),
    abortController.signal
  );
  setTimeout(() => abortController.abort(), 0);
  await assert.rejects(
    abortPromise,
    assertProviderErrorCode("aborted")
  );

  const hanging = createProvider(
    createFetch(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          signal?.addEventListener(
            "abort",
            () =>
              reject(
                signal.reason ??
                  new DOMException("Aborted", "AbortError")
              ),
            { once: true }
          );
        })
    ).fetchImpl,
    { timeoutMs: 10 }
  );
  await assert.rejects(
    hanging.generate(baseRequest()),
    assertProviderErrorCode("timeout")
  );

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const preAbortedFetch = createFetch(async () => textResponse());
  const preAborted = createProvider(preAbortedFetch.fetchImpl);
  await assert.rejects(
    preAborted.generate(baseRequest(), alreadyAborted.signal),
    assertProviderErrorCode("aborted")
  );
  assert.equal(preAbortedFetch.calls.length, 0);

  const abortError = createProvider(
    createFetch(async () => {
      throw new DOMException("Aborted", "AbortError");
    }).fetchImpl
  );
  await assert.rejects(
    abortError.generate(baseRequest()),
    assertProviderErrorCode("aborted")
  );

  const callerAbortController = new AbortController();
  const callerAbort = createProvider(
    createFetch(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted by caller")),
            { once: true }
          );
        })
    ).fetchImpl
  );
  const callerAbortPromise = callerAbort.generate(
    baseRequest(),
    callerAbortController.signal
  );
  callerAbortController.abort();
  await assert.rejects(
    callerAbortPromise,
    assertProviderErrorCode("aborted")
  );
});

test("rejects invalid configuration", () => {
  const { fetchImpl } = createFetch(async () => textResponse());

  const cases: Array<[string, Partial<OpenAiCompatibleProviderOptions>]> = [
    ["empty id", { id: "" }],
    ["empty baseUrl", { baseUrl: "" }],
    ["empty apiKey", { apiKey: "" }],
    ["invalid timeout", { timeoutMs: 0 }],
    [
      "non-function fetch",
      { fetch: 42 as unknown as typeof fetch },
    ],
    [
      "invalid dialect",
      { reasoningDialect: "other" as never },
    ],
    ["non-object promptCache", { promptCache: "bad" as never }],
    [
      "non-boolean promptCache.key",
      { promptCache: { key: "yes" } as never },
    ],
    [
      "non-boolean promptCache.user",
      { promptCache: { user: 1 } as never },
    ],
    [
      "non-object defaultReasoning",
      { defaultReasoning: "bad" as unknown as never },
    ],
    [
      "non-boolean defaultReasoning.enabled",
      {
        defaultReasoning: {
          enabled: "yes",
        } as unknown as never,
      },
    ],
    [
      "invalid defaultReasoning.effort",
      {
        defaultReasoning: {
          enabled: true,
          effort: "ultra",
        } as unknown as never,
      },
    ],
    [
      "effort while disabled",
      { defaultReasoning: { enabled: false, effort: "high" } },
    ],
    [
      "openai enabled without effort",
      { defaultReasoning: { enabled: true } },
    ],
    [
      "openai max effort",
      { defaultReasoning: { enabled: true, effort: "max" } },
    ],
    [
      "content-type override",
      { extraHeaders: { "Content-Type": "text/plain" } },
    ],
    [
      "authorization conflict",
      { extraHeaders: { Authorization: "Token custom" } },
    ],
    [
      "non-object extraHeaders",
      { extraHeaders: "bad" as unknown as Record<string, string> },
    ],
    [
      "non-string extraHeader value",
      { extraHeaders: { "x-custom": 42 as unknown as string } },
    ],
  ];

  for (const [name, overrides] of cases) {
    assert.throws(
      () => createProvider(fetchImpl, overrides),
      assertProviderErrorCode("configuration"),
      name
    );
  }

  assert.doesNotThrow(() =>
    createProvider(fetchImpl, {
      reasoningDialect: "deepseek",
      defaultReasoning: { enabled: true },
    })
  );
});

test("keeps requests serializable and does not expose the API key", async () => {
  const { fetchImpl } = createFetch(async () => textResponse());
  const provider = createProvider(fetchImpl);
  const request: ModelRequest = baseRequest({
    metadata: { trace: "local" },
  });
  const before = JSON.stringify(request);

  await provider.generate(request);
  assert.equal(JSON.stringify(request), before);

  const unauthorized = createProvider(
    createFetch(async () =>
      jsonResponse(
        { error: { message: "unauthorized" } },
        { status: 401, headers: { "Content-Type": "application/json" } }
      )
    ).fetchImpl
  );
  await assert.rejects(
    unauthorized.generate(baseRequest()),
    (error: unknown) => {
      assert.equal(isProviderError(error), true);
      if (!isProviderError(error)) {
        return false;
      }
      assert.equal(error.message.includes("secret"), false);
      return true;
    }
  );

  const headerId = createProvider(
    createFetch(async () =>
      jsonResponse(
        {
          model: "model-name",
          choices: [
            { finish_reason: "stop", message: { content: "ok" } },
          ],
        },
        {
          headers: {
            "Content-Type": "application/json",
            "x-request-id": "header-req",
          },
        }
      )
    ).fetchImpl
  );
  const response = await headerId.generate(baseRequest());
  assert.equal(response.metadata.requestId, "header-req");
});

test("supports maxTokensField option and rejects invalid values", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const { fetchImpl } = createFetch(async (_url, init) => {
    bodies.push(bodyOf(init));
    return textResponse();
  });
  const provider = createProvider(fetchImpl, {
    maxTokensField: "max_completion_tokens",
  });
  await provider.generate(baseRequest({ maxOutputTokens: 64 }));
  assert.equal(bodies[0]!.max_completion_tokens, 64);
  assert.equal("max_tokens" in bodies[0]!, false);

  assert.throws(
    () =>
      createProvider(fetchImpl, {
        maxTokensField: "invalid" as never,
      }),
    assertProviderErrorCode("configuration")
  );
});

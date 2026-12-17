import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ProviderError, validateModelRequest } from "@ludensagent/core/protocol";
import { createOpenAiCompatibleProvider } from "@ludensagent/core/providers";
import { baseRequest, bodyOf, createFetch, jsonResponse } from "../helpers.ts";

test("model request validation accepts only integer timeout overrides from 1 through 2147483647", () => {
  assert.doesNotThrow(() => validateModelRequest(baseRequest()), "omitted timeout");
  assert.doesNotThrow(() => validateModelRequest({ ...baseRequest(), timeoutMs: 1 }), "minimum timeout");
  assert.doesNotThrow(
    () => validateModelRequest({ ...baseRequest(), timeoutMs: 2_147_483_647 }),
    "maximum timeout"
  );

  for (const [label, timeoutMs] of [
    ["fraction below one", 0.5],
    ["fraction above one", 25.5],
    ["timer overflow", 2_147_483_648],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
    ["very large integer", 1e20],
    ["zero", 0],
    ["negative", -10],
    ["NaN", NaN],
    ["infinity", Infinity],
    ["numeric string", "25"],
    ["null", null],
    ["boolean", true],
  ] as const) {
    assert.throws(() => validateModelRequest({ ...baseRequest(), timeoutMs }), {
      name: "ProviderError",
      code: "invalid_request",
      message: "timeoutMs must be an integer between 1 and 2147483647",
    }, label);
  }
});

test("a longer request timeout lets generation outlive the provider default", async () => {
  const { fetchImpl } = createFetch(async (_url, { signal }) => {
    await delay(60, undefined, { signal: signal ?? undefined });
    return jsonResponse({ choices: [{ message: { content: "finished" }, finish_reason: "stop" }] });
  });
  const provider = createOpenAiCompatibleProvider({
    id: "test", baseUrl: "https://model.example", timeoutMs: 20, fetch: fetchImpl,
  });

  const response = await provider.generate(baseRequest({ timeoutMs: 250 }));
  assert.equal(response.content, "finished");
});

test("request timeouts abort stalled HTTP requests and stay local to the provider", async (t) => {
  for (const stage of ["fetch", "response body"] as const) {
    await t.test(stage, async () => {
      const { fetchImpl, calls } = createFetch(async (_url, { signal }) => {
        const pending = delay(10_000, "", { signal: signal ?? undefined });
        if (stage === "fetch") return new Response(await pending);
        return new Response(new ReadableStream({
          async start(controller) {
            await pending;
            controller.close();
          },
        }));
      });
      const provider = createOpenAiCompatibleProvider({
        id: "test", baseUrl: "https://model.example", timeoutMs: 5_000, fetch: fetchImpl,
      });

      await assert.rejects(provider.generate(baseRequest({ timeoutMs: 25 })), (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.code, "timeout");
        assert.equal(error.message, "Model request timed out after 25 ms");
        return true;
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.init.signal?.aborted, true);
      assert.equal(Object.hasOwn(bodyOf(calls[0]!.init), "timeoutMs"), false);
    });
  }
});

test("default request timeout scales with maxOutputTokens while honoring explicit provider and request overrides", async () => {
  const cases = [
    { label: "minimum maxOutputTokens=1 stays at 60s floor", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 1, expectedMs: 60_000 },
    { label: "4096 stays at 60s floor", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 4_096, expectedMs: 60_000 },
    { label: "6144 stays at 60s floor", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 6_144, expectedMs: 60_000 },
    { label: "8000 scales to 73s", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 8_000, expectedMs: 73_000 },
    { label: "8192 scales to 74s", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 8_192, expectedMs: 74_000 },
    { label: "12288 scales to 103s", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 12_288, expectedMs: 103_000 },
    { label: "16000 scales to 130s", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 16_000, expectedMs: 130_000 },
    { label: "16384 scales to 133s", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 16_384, expectedMs: 133_000 },
    { label: "65536 caps at 180s ceiling", providerTimeoutMs: undefined, requestTimeoutMs: undefined, maxOutputTokens: 65_536, expectedMs: 180_000 },
    { label: "explicit provider timeoutMs wins over large maxOutputTokens", providerTimeoutMs: 45_000, requestTimeoutMs: undefined, maxOutputTokens: 16_000, expectedMs: 45_000 },
    { label: "explicit request timeoutMs wins over both provider timeout and scaling", providerTimeoutMs: 45_000, requestTimeoutMs: 90_000, maxOutputTokens: 16_000, expectedMs: 90_000 },
  ] as const;

  const originalTimeout = AbortSignal.timeout;
  const recorded: number[] = [];
  AbortSignal.timeout = ((ms: number) => {
    recorded.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  }) as typeof AbortSignal.timeout;

  try {
    for (const row of cases) {
      recorded.length = 0;
      const { fetchImpl } = createFetch(async () =>
        jsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
      );
      const provider = createOpenAiCompatibleProvider({
        id: "test",
        baseUrl: "https://model.example",
        ...(row.providerTimeoutMs === undefined ? {} : { timeoutMs: row.providerTimeoutMs }),
        fetch: fetchImpl,
      });
      await provider.generate(
        baseRequest({
          ...(row.requestTimeoutMs === undefined ? {} : { timeoutMs: row.requestTimeoutMs }),
          maxOutputTokens: row.maxOutputTokens,
        })
      );
      assert.deepEqual(recorded, [row.expectedMs], row.label);
    }
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

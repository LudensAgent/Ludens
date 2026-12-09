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

import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeepSeekProvider } from "@ludensagent/core/providers/deepseek-provider.ts";
import { baseRequest, bodyOf, createFetch, headersOf } from "../helpers.ts";

function textResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "resp_1",
      model: "deepseek-chat",
      choices: [
        {
          finish_reason: "stop",
          message: { role: "assistant", content: "ok" },
        },
      ],
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }
  );
}

test("creates a DeepSeek preset with reasoning disabled by default", async () => {
  const { fetchImpl, calls } = createFetch(async () => textResponse());
  const provider = createDeepSeekProvider({
    apiKey: "secret",
    fetch: fetchImpl,
  });

  assert.equal(provider.id, "deepseek");

  const response = await provider.generate(baseRequest());
  assert.equal(response.content, "ok");
  assert.equal(response.metadata.providerId, "deepseek");
  assert.equal(
    calls[0].url,
    "https://api.deepseek.com/chat/completions"
  );
  assert.equal(
    headersOf(calls[0].init).Authorization,
    "Bearer secret"
  );

  const body = bodyOf(calls[0].init);
  assert.deepEqual(body.thinking, { type: "disabled" });
  assert.equal(body.reasoning_effort, undefined);
});

test("supports base URL, headers, and reasoning overrides", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const { fetchImpl, calls } = createFetch(async (_url, init) => {
    bodies.push(bodyOf(init));
    return textResponse();
  });
  const provider = createDeepSeekProvider({
    apiKey: "secret",
    baseUrl: "https://deepseek.test/v1/",
    extraHeaders: { "x-custom": "yes" },
    fetch: fetchImpl,
  });

  await provider.generate(baseRequest());
  assert.equal(
    calls[0].url,
    "https://deepseek.test/v1/chat/completions"
  );
  assert.equal(headersOf(calls[0].init)["x-custom"], "yes");
  assert.deepEqual(bodies[0].thinking, { type: "disabled" });

  const noReasoning = createDeepSeekProvider({
    apiKey: "secret",
    defaultReasoning: null,
    fetch: fetchImpl,
  });
  await noReasoning.generate(baseRequest());
  assert.equal(bodies[1].thinking, undefined);
  assert.equal(bodies[1].reasoning_effort, undefined);

  const enabled = createDeepSeekProvider({
    apiKey: "secret",
    defaultReasoning: { enabled: true, effort: "max" },
    fetch: fetchImpl,
  });
  await enabled.generate(baseRequest());
  assert.deepEqual(bodies[2].thinking, { type: "enabled" });
  assert.equal(bodies[2].reasoning_effort, "max");

  await enabled.generate(
    baseRequest({ reasoning: { enabled: true, effort: "low" } })
  );
  assert.deepEqual(bodies[3].thinking, { type: "enabled" });
  assert.equal(bodies[3].reasoning_effort, "low");
});

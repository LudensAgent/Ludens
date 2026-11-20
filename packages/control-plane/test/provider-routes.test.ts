import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AUTH,
  deleteJson,
  errorCodeOf as errorCode,
  postJson,
  profileDraft,
  providerDraft,
  putJson,
  startApp,
  stopApp,
} from "./app-harness.ts";

const FAKE_FETCH: typeof fetch = async () =>
  new Response(
    JSON.stringify({
      id: "resp-1",
      model: "check-model",
      choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 1,
        total_tokens: 11,
        prompt_tokens_details: { cached_tokens: 7 },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

describe("provider routes", { timeout: 15_000 }, () => {
  it("creates, updates, checks and removes providers", async () => {
    const harness = await startApp({ providerFetch: FAKE_FETCH });
    try {
      const created = await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft(),
        secret: { apiKey: "sk-test" },
      });
      assert.equal(created.status, 201);
      const createdBody = (await created.json()) as Record<string, unknown>;
      assert.equal(createdBody.hasApiKey, true);
      assert.equal(createdBody.apiKeyMask, "••••test");
      assert.equal(JSON.stringify(createdBody).includes("sk-test"), false);

      const list = await fetch(`${harness.url}/api/v1/providers`, {
        headers: AUTH,
      });
      const page = (await list.json()) as { items: unknown[] };
      assert.equal(page.items.length, 1);

      const stale = await putJson(
        harness.url,
        "/api/v1/providers/openai",
        { revision: 2, provider: providerDraft() }
      );
      assert.equal(stale.status, 409);
      assert.equal(errorCode(await stale.json()), "revision_conflict");

      const updated = await putJson(
        harness.url,
        "/api/v1/providers/openai",
        {
          revision: 1,
          provider: providerDraft({ baseUrl: "https://other.test/v1" }),
        }
      );
      assert.equal(updated.status, 200);
      const updatedBody = (await updated.json()) as Record<string, unknown>;
      assert.equal(updatedBody.revision, 2);
      assert.equal(updatedBody.baseUrl, "https://other.test/v1");

      const fetched = await fetch(
        `${harness.url}/api/v1/providers/openai`,
        { headers: AUTH }
      );
      assert.equal(fetched.status, 200);
      assert.equal(
        ((await fetched.json()) as Record<string, unknown>).baseUrl,
        "https://other.test/v1"
      );
      const missingDelete = await deleteJson(
        harness.url,
        "/api/v1/providers/missing"
      );
      assert.equal(missingDelete.status, 404);
      assert.equal(errorCode(await missingDelete.json()), "provider_not_found");

      const check = await postJson(
        harness.url,
        "/api/v1/providers/openai/check",
        { model: "check-model" }
      );
      assert.equal(check.status, 200);
      const checkBody = (await check.json()) as {
        ok: boolean;
        usage?: Record<string, unknown>;
      };
      assert.equal(checkBody.ok, true);
      assert.equal(checkBody.usage?.["cacheReadTokens"], 7);

      const missingCheck = await postJson(
        harness.url,
        "/api/v1/providers/missing/check",
        { model: "m" }
      );
      assert.equal(missingCheck.status, 404);
      assert.equal(errorCode(await missingCheck.json()), "provider_not_found");
    } finally {
      await stopApp(harness);
    }
  });

  it("refuses to delete a provider referenced by a Profile", async () => {
    const harness = await startApp({ providerFetch: FAKE_FETCH });
    try {
      await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft(),
      });
      await postJson(harness.url, "/api/v1/profiles", {
        profile: profileDraft(),
      });
      const blocked = await deleteJson(
        harness.url,
        "/api/v1/providers/openai"
      );
      assert.equal(blocked.status, 409);
      assert.equal(errorCode(await blocked.json()), "provider_in_use");

      await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft({ providerId: "other" }),
      });
      const removed = await deleteJson(
        harness.url,
        "/api/v1/providers/other"
      );
      assert.equal(removed.status, 200);
      const missing = await fetch(
        `${harness.url}/api/v1/providers/other`,
        { headers: AUTH }
      );
      assert.equal(missing.status, 404);
    } finally {
      await stopApp(harness);
    }
  });

  it("rejects invalid provider input and missing revisions", async () => {
    const harness = await startApp({ providerFetch: FAKE_FETCH });
    try {
      const response = await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft({ baseUrl: "relative/path" }),
      });
      assert.equal(response.status, 400);
      assert.equal(errorCode(await response.json()), "invalid_input");
      await postJson(harness.url, "/api/v1/providers", {
        provider: providerDraft(),
      });
      const missingRevision = await putJson(
        harness.url,
        "/api/v1/providers/openai",
        { provider: providerDraft() }
      );
      assert.equal(missingRevision.status, 400);
      assert.equal(errorCode(await missingRevision.json()), "invalid_input");
      const badDeleteRevision = await deleteJson(
        harness.url,
        "/api/v1/providers/openai?revision=abc"
      );
      assert.equal(badDeleteRevision.status, 400);
      const missingModel = await postJson(
        harness.url,
        "/api/v1/providers/openai/check",
        {}
      );
      assert.equal(missingModel.status, 400);
      assert.equal(errorCode(await missingModel.json()), "invalid_input");
    } finally {
      await stopApp(harness);
    }
  });
});

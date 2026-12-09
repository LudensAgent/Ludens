import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createProviderStore,
  ProviderStoreError,
  type ProviderStore,
} from "@ludensagent/control-plane/providers";

async function withStore(
  run: (store: ProviderStore, dataDir: string) => Promise<void>
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-provider-"));
  const store = createProviderStore({
    dataDir,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}-fixed`,
  });
  await store.open();
  try {
    await run(store, dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function draft(overrides: Record<string, unknown> = {}) {
  return {
    providerId: "openai",
    kind: "openai-compatible" as const,
    baseUrl: "https://example.test/v1",
    ...overrides,
  };
}

async function expectCode(
  code: ProviderStoreError["code"],
  run: () => Promise<unknown>
): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof ProviderStoreError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

describe("provider store", () => {
  it("creates, updates, lists and removes providers", async () => {
    await withStore(async (store) => {
      const created = await store.create(draft(), { apiKey: "sk-test" });
      assert.equal(created.revision, 1);
      assert.equal(created.hasApiKey, true);
      assert.equal("apiKey" in created, false);
      assert.deepEqual(await store.secret("openai"), { apiKey: "sk-test" });
      assert.deepEqual(store.list(), [created]);
      assert.deepEqual(store.get("openai"), created);
      await expectCode("already_exists", () =>
        store.create(draft())
      );
      const updated = await store.update("openai", 1, draft({
        baseUrl: "https://other.test/v1",
        extraHeaders: { "x-team": "alpha" },
        reasoningEffort: "high",
      }));
      assert.equal(updated.reasoningEffort, "high");
      assert.equal(updated.revision, 2);
      assert.equal(updated.baseUrl, "https://other.test/v1");
      assert.deepEqual(updated.extraHeaders, { "x-team": "alpha" });
      await expectCode("revision_conflict", () =>
        store.update("openai", 1, draft())
      );
      await expectCode("revision_conflict", () =>
        store.remove("openai", 1)
      );
      assert.equal(await store.remove("openai", 2), true);
      assert.equal(store.get("openai"), null);
      assert.equal(await store.secret("openai"), null);
      assert.equal(await store.remove("openai"), false);
    });
  });

  it("rejects invalid provider drafts and secrets", async () => {
    await withStore(async (store) => {
      const cases: Array<() => Promise<unknown>> = [
        () => store.create(draft({ providerId: "Bad ID" })),
        () => store.create(draft({ kind: "other" as never })),
        () => store.create(draft({ baseUrl: "relative/path" })),
        () => store.create(draft({ baseUrl: "ftp://example.test" })),
        () => store.create(draft({ baseUrl: "https://u:p@example.test" })),
        () =>
          store.create(draft({ extraHeaders: { authorization: "secret" } })),
        () => store.create(draft(), { apiKey: "" }),
        () => store.create(draft(), { apiKey: "k".repeat(9_000) }),
        () => store.create("bad" as never),
        () => store.create(draft(), "bad" as never),
      ];
      for (const [index, run] of cases.entries()) {
        await assert.rejects(run, (error: unknown) => {
          assert.ok(error instanceof ProviderStoreError, `case ${index}`);
          assert.equal(error.code, "invalid_input", `case ${index}`);
          return true;
        });
      }
      const noSecret = await store.create(
        draft({ providerId: "nosecret" }),
        {}
      );
      assert.equal(noSecret.hasApiKey, false);
    });
  });

  it("validates header shapes and update identity", async () => {
    await withStore(async (store) => {
      const tooMany = Object.fromEntries(
        Array.from({ length: 33 }, (_, index) => [`x-${index}`, "v"])
      );
      const cases: Array<() => Promise<unknown>> = [
        () => store.create(draft({ extraHeaders: "bad" })),
        () => store.create(draft({ extraHeaders: tooMany })),
        () => store.create(draft({ extraHeaders: { "": "v" } })),
        () =>
          store.create(draft({ extraHeaders: { "x-api-key": "secret" } })),
        () => store.create(draft({ extraHeaders: { "x-a": 1 } })),
        () =>
          store.create(
            draft({ extraHeaders: { "x-a": "v".repeat(5_000) } })
          ),
        () => store.create(draft({ baseUrl: 42 })),
        () =>
          store.create(
            draft({ reasoningEffort: "extreme" as never })
          ),
      ];
      for (const [index, run] of cases.entries()) {
        await assert.rejects(run, (error: unknown) => {
          assert.ok(error instanceof ProviderStoreError, `case ${index}`);
          assert.equal(error.code, "invalid_input", `case ${index}`);
          return true;
        });
      }
      await store.create(draft());
      await assert.rejects(
        () =>
          store.update(
            "openai",
            1,
            draft({ providerId: "other" })
          ),
        (error: unknown) =>
          error instanceof ProviderStoreError && error.code === "invalid_input"
      );
      const updated = await store.update("openai", 1, draft(), {
        apiKey: "new-key",
      });
      assert.equal(updated.revision, 2);
      assert.deepEqual(await store.secret("openai"), { apiKey: "new-key" });
      assert.equal(await store.secret("missing"), null);
      await store.open();
    });
  });

  it("checks deepseek providers and surfaces unknown failures", async () => {
    await withStore(async (store) => {
      await store.create(
        draft({ providerId: "deepseek", kind: "deepseek" })
      );
      await assert.rejects(
        () => store.check("deepseek", { model: "m" }),
        (error: unknown) =>
          error instanceof ProviderStoreError && error.code === "invalid_input"
      );
      await store.update(
        "deepseek",
        1,
        draft({ providerId: "deepseek", kind: "deepseek" }),
        { apiKey: "sk-deep" }
      );
      const ok = await store.check("deepseek", {
        model: "m",
        fetch: async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          ),
      });
      assert.equal(ok.ok, true);
      const unknown = await store.check("deepseek", {
        model: "m",
        fetch: async () => {
          throw new Error("socket closed");
        },
      });
      assert.equal(unknown.ok, false);
      if (!unknown.ok) {
        assert.equal(unknown.code, "network");
      }
      await assert.rejects(
        () => store.check("deepseek", { model: "  " }),
        (error: unknown) =>
          error instanceof ProviderStoreError && error.code === "invalid_input"
      );
    });
  });

  it("sorts two providers and rejects unknown check targets", async () => {
    await withStore(async (store) => {
      await store.create(draft({ providerId: "zeta" }));
      await store.create(draft({ providerId: "alpha" }));
      assert.deepEqual(
        store.list().map((provider) => provider.providerId),
        ["alpha", "zeta"]
      );
      await assert.rejects(
        () => store.check("missing", { model: "m" }),
        (error: unknown) =>
          error instanceof ProviderStoreError && error.code === "not_found"
      );
    });
  });

  it("survives a restart and fails closed on corrupt state", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-provider-"));
    const first = createProviderStore({ dataDir });
    await first.open();
    await first.create(draft(), { apiKey: "sk-test" });
    const second = createProviderStore({ dataDir });
    await second.open();
    assert.equal(second.get("openai")?.hasApiKey, true);
    await rm(dataDir, { recursive: true, force: true });

    const validProviders = JSON.stringify({
      format: "ludens.control-plane.providers",
      schemaVersion: 1,
      revision: 0,
      providers: {},
    });
    const corruptCases: Array<{
      name: string;
      providers?: string;
      secrets?: string;
    }> = [
      { name: "invalid providers JSON", providers: "{" },
      {
        name: "invalid provider record",
        providers: JSON.stringify({
          format: "ludens.control-plane.providers",
          schemaVersion: 1,
          revision: 1,
          providers: { broken: { providerId: "broken" } },
        }),
      },
      { name: "non-record providers", providers: "[]" },
      {
        name: "invalid providers format",
        providers: JSON.stringify({ format: "wrong" }),
      },
      {
        name: "invalid provider entry",
        providers: JSON.stringify({
          format: "ludens.control-plane.providers",
          schemaVersion: 1,
          revision: 1,
          providers: {
            broken: {
              providerId: "broken",
              kind: "openai-compatible",
              baseUrl: "relative/path",
              createdAt: "2026-01-01T00:00:00.000Z",
              revision: 1,
            },
          },
        }),
      },
      {
        name: "invalid secrets format",
        providers: validProviders,
        secrets: JSON.stringify({ format: "wrong" }),
      },
      {
        name: "non-record secrets",
        providers: validProviders,
        secrets: "[]",
      },
      {
        name: "invalid secret entry",
        providers: validProviders,
        secrets: JSON.stringify({
          format: "ludens.control-plane.provider-secrets",
          schemaVersion: 1,
          revision: 1,
          secrets: { openai: { apiKey: 42 } },
        }),
      },
      {
        name: "non-record secret entry",
        providers: validProviders,
        secrets: JSON.stringify({
          format: "ludens.control-plane.provider-secrets",
          schemaVersion: 1,
          revision: 1,
          secrets: { openai: "bad" },
        }),
      },
    ];
    for (const entry of corruptCases) {
      const dir = await mkdtemp(join(tmpdir(), "ludens-provider-"));
      if (entry.providers !== undefined) {
        await writeFile(join(dir, "providers.json"), entry.providers, "utf8");
      }
      if (entry.secrets !== undefined) {
        await mkdir(join(dir, "secrets"), { recursive: true });
        await writeFile(
          join(dir, "secrets", "providers.json"),
          entry.secrets,
          "utf8"
        );
      }
      const store = createProviderStore({ dataDir: dir });
      await assert.rejects(
        () => store.open(),
        (error: unknown) =>
          error instanceof ProviderStoreError && error.code === "corrupt",
        entry.name
      );
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("checks a provider with a minimal call and returns usage", async () => {
    await withStore(async (store) => {
      await store.create(draft(), { apiKey: "sk-test" });
      const calls: Array<{ url: string; authorization: string | null }> = [];
      const fakeFetch: typeof fetch = async (input, init) => {
        calls.push({
          url: String(input),
          authorization: new Headers(init?.headers).get("authorization"),
        });
        return new Response(
          JSON.stringify({
            id: "resp-1",
            model: "check-model",
            choices: [
              { message: { content: "pong" }, finish_reason: "stop" },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 1,
              total_tokens: 11,
              prompt_tokens_details: { cached_tokens: 7 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      };
      const result = await store.check("openai", {
        model: "check-model",
        fetch: fakeFetch,
      });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.finishReason, "stop");
        assert.equal(typeof result.latencyMs, "number");
        assert.deepEqual(result.usage, {
          inputTokens: 10,
          outputTokens: 1,
          totalTokens: 11,
          cacheReadTokens: 7,
        });
      }
      assert.equal(calls.length, 1);
      assert.match(calls[0]!.url, /\/chat\/completions$/);
      assert.equal(calls[0]!.authorization, "Bearer sk-test");

      const failed = await store.check("openai", {
        model: "check-model",
        fetch: async () =>
          new Response(JSON.stringify({ error: { message: "denied" } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
      });
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(typeof failed.code, "string");
        assert.equal(typeof failed.latencyMs, "number");
      }
      await assert.rejects(
        () => store.check("missing", { model: "m" }),
        (error: unknown) =>
          error instanceof ProviderStoreError && error.code === "not_found"
      );
    });
  });

  it("persists credentials separately from the read model", async () => {
    await withStore(async (store, dataDir) => {
      await store.create(draft(), { apiKey: "sk-test" });
      const publicText = await readFile(join(dataDir, "providers.json"), "utf8");
      const secretText = await readFile(
        join(dataDir, "secrets", "providers.json"),
        "utf8"
      );
      assert.doesNotMatch(publicText, /sk-test/);
      assert.match(secretText, /sk-test/);
    });
  });

  it("uses Responses API for official api.openai.com checks", async () => {
    await withStore(async (store) => {
      await store.create(
        draft({
          providerId: "openai-official",
          baseUrl: "https://api.openai.com/v1",
        }),
        { apiKey: "sk-official" }
      );
      const urls: string[] = [];
      const bodies: Array<Record<string, unknown>> = [];
      const result = await store.check("openai-official", {
        model: "gpt-5.5",
        fetch: async (url, init) => {
          urls.push(String(url));
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              id: "resp_check",
              model: "gpt-5.5",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "pong" }],
                },
              ],
              usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        },
      });
      assert.equal(result.ok, true);
      assert.equal(urls[0], "https://api.openai.com/v1/responses");
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0]!.max_output_tokens, 16);
      assert.equal("max_tokens" in bodies[0]!, false);
    });
  });
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createControlPlaneApp } from "@ludensagent/control-plane/app";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import { createControlPlaneServer } from "@ludensagent/control-plane/server";
import { createTokenUsageStore } from "@ludensagent/control-plane/token-usage";
import { TokenUsageDatabase } from "@ludensagent/control-plane/token-usage-worker";
import {
  createHookManager,
  HOOK_EVENT_NAMES,
  wrapModelProvider,
} from "@ludensagent/core/hooks";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { AgentProfileDraft } from "@ludensagent/composition/profiles";
import {
  AUTH,
  postJson,
  profileDraft,
  startApp,
  stopApp,
} from "./app-harness.ts";

function makeModelAfter(input: {
  readonly at: number;
  readonly operationId: string;
  readonly model?: string;
  readonly providerId?: string;
  readonly durationMs?: number;
  readonly ok?: boolean;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheMissTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
}) {
  if (input.ok === false) {
    return {
      kind: "model:after" as const,
      at: input.at,
      operationId: input.operationId,
      payload: {
        model: input.model ?? "deepseek-flash",
        providerId: input.providerId ?? "deepseek",
        durationMs: input.durationMs ?? 120,
        outcome: { outcome: "error", message: "timeout" },
      },
    };
  }
  return {
    kind: "model:after" as const,
    at: input.at,
    operationId: input.operationId,
    payload: {
      model: input.model ?? "deepseek-flash",
      providerId: input.providerId ?? "deepseek",
      durationMs: input.durationMs ?? 250,
      outcome: {
        outcome: "success",
        value: {
          model: input.model ?? "deepseek-flash",
          usage: {
            inputTokens: input.inputTokens ?? 1_000,
            cacheReadTokens: input.cacheReadTokens ?? 800,
            ...(input.cacheMissTokens === undefined
              ? {}
              : { cacheMissTokens: input.cacheMissTokens }),
            outputTokens: input.outputTokens ?? 200,
            ...(input.reasoningTokens === undefined
              ? {}
              : { reasoningTokens: input.reasoningTokens }),
          },
        },
      },
    },
  };
}

describe("off-main-thread token bucket statistics", () => {
  it("records per-session buckets off-thread, rolls up granularities losslessly, deduplicates, and persists across reopen", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-token-usage-"));
    const baseMs = Date.UTC(2026, 11, 10, 10, 0, 0); // 10:00:00 UTC

    const store = createTokenUsageStore({
      dataDir,
      enabled: true,
      bucketMinutes: 1,
      flushIntervalMs: 50,
    });
    try {
      // Session A: two calls in 10:00 and 10:02, plus a duplicate operationId that must be ignored.
      store.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "core-a",
        event: makeModelAfter({
          at: baseMs + 15_000,
          operationId: "op-1",
          model: "deepseek-flash",
          providerId: "deepseek",
          inputTokens: 1_000,
          cacheReadTokens: 700,
          outputTokens: 100,
          reasoningTokens: 40,
          durationMs: 300,
        }),
      });
      // Duplicate op-1 should not double-count.
      store.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "core-a",
        event: makeModelAfter({
          at: baseMs + 15_000,
          operationId: "op-1",
          model: "deepseek-flash",
          providerId: "deepseek",
          inputTokens: 1_000,
          cacheReadTokens: 700,
          outputTokens: 100,
        }),
      });
      store.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "core-a",
        event: makeModelAfter({
          at: baseMs + 2 * 60_000 + 10_000,
          operationId: "op-2",
          model: "deepseek-flash",
          providerId: "deepseek",
          inputTokens: 2_000,
          cacheReadTokens: 1_500,
          outputTokens: 300,
          durationMs: 450,
        }),
      });
      // Failed call increments errorCount without adding tokens.
      store.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "core-a",
        event: makeModelAfter({
          at: baseMs + 2 * 60_000 + 20_000,
          operationId: "op-err",
          ok: false,
          durationMs: 50,
        }),
      });
      // Session B: another model in 10:04.
      store.recordObserverEvent({
        sessionKey: "beta",
        coreSessionId: "core-b",
        event: makeModelAfter({
          at: baseMs + 4 * 60_000 + 5_000,
          operationId: "op-b1",
          model: "gpt-5.2",
          providerId: "openai",
          inputTokens: 5_000,
          cacheReadTokens: 4_000,
          outputTokens: 500,
          durationMs: 600,
        }),
      });

      // Query 1: 1min granularity across all sessions -> 3 distinct minute buckets (10:00, 10:02, 10:04).
      const all1m = await store.query({ scope: "all", granularityMinutes: 1 });
      assert.equal(all1m.buckets.length, 3);
      assert.equal(all1m.totals.callCount, 3);
      assert.equal(all1m.totals.errorCount, 1);
      assert.equal(all1m.totals.inputTokens, 8_000);
      assert.equal(all1m.totals.cacheHitTokens, 6_200);
      assert.equal(all1m.totals.cacheMissTokens, 1_800);
      assert.equal(all1m.totals.outputTokens, 900);
      assert.equal(all1m.totals.reasoningTokens, 40);
      assert.equal(all1m.totals.totalDurationMs, 1_400);
      assert.deepEqual(
        all1m.bySession.map((s) => s.sessionKey),
        ["beta", "alpha"]
      );
      assert.deepEqual(
        all1m.byModel.map((m) => m.model),
        ["gpt-5.2", "deepseek-flash"]
      );

      // Query 2: lossless roll-up from 1min stored rows to 5min & 1h view.
      const all5m = await store.query({ scope: "all", granularityMinutes: 5 });
      assert.equal(all5m.buckets.length, 1);
      assert.equal(all5m.buckets[0]!.bucketStartMs, baseMs);
      assert.equal(all5m.buckets[0]!.inputTokens, 8_000);
      assert.equal(all5m.buckets[0]!.outputTokens, 900);

      // Query 3: single session isolation.
      const onlyAlpha = await store.query({
        scope: "session",
        sessionKey: "alpha",
        granularityMinutes: 60,
      });
      assert.equal(onlyAlpha.totals.callCount, 2);
      assert.equal(onlyAlpha.totals.errorCount, 1);
      assert.equal(onlyAlpha.totals.inputTokens, 3_000);
      assert.equal(onlyAlpha.bySession.length, 1);
      assert.equal(onlyAlpha.bySession[0]!.sessionKey, "alpha");

      // Disabling stops new recording immediately while retaining historical data.
      await store.updateSettings({ enabled: false });
      store.recordObserverEvent({
        sessionKey: "alpha",
        coreSessionId: "core-a",
        event: makeModelAfter({
          at: baseMs + 6 * 60_000,
          operationId: "op-ignored-when-disabled",
          inputTokens: 9_999,
          outputTokens: 999,
        }),
      });
      const afterDisable = await store.query({ scope: "all", granularityMinutes: 60 });
      assert.equal(afterDisable.enabled, false);
      assert.equal(afterDisable.totals.inputTokens, 8_000);
    } finally {
      await store.close();
    }

    // Reopen fresh store from same dataDir to verify SQLite durability.
    const reopened = createTokenUsageStore({
      dataDir,
      enabled: true,
      bucketMinutes: 60,
    });
    try {
      const persisted = await reopened.query({ scope: "all", granularityMinutes: 60 });
      assert.equal(persisted.totals.inputTokens, 8_000);
      assert.equal(persisted.totals.outputTokens, 900);
      assert.equal(persisted.bySession.length, 2);

      // Clearing single session preserves the other session.
      const clearedAlpha = await reopened.clear("alpha");
      assert.ok(clearedAlpha.deleted >= 2);
      const remaining = await reopened.query({ scope: "all", granularityMinutes: 60 });
      assert.deepEqual(
        remaining.bySession.map((s) => s.sessionKey),
        ["beta"]
      );
      assert.equal(remaining.totals.inputTokens, 5_000);
    } finally {
      await reopened.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("exposes settings, query, and clear HTTP routes and persists settings to config.json", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-token-routes-"));
    const { config } = await loadControlPlaneConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      requireToken: false,
    });
    const app = await createControlPlaneApp({
      config,
      modules: [],
    });
    const server = createControlPlaneServer({
      config,
      routes: app.routes,
      streamTickets: app.streamTickets,
      health: () => app.health(),
    });
    const address = await server.start();
    try {
      // Defaults: enabled=true, bucketMinutes=60 (1h).
      const getInit = await fetch(`${address.url}/api/v1/settings/token-usage`);
      assert.equal(getInit.status, 200);
      assert.deepEqual(await getInit.json(), { enabled: true, bucketMinutes: 60 });

      // Update granularity to 5min and verify persistence in config.json.
      const put5m = await fetch(`${address.url}/api/v1/settings/token-usage`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "tu-1",
        },
        body: JSON.stringify({ bucketMinutes: 5 }),
      });
      assert.equal(put5m.status, 200);
      assert.deepEqual(await put5m.json(), { enabled: true, bucketMinutes: 5 });

      const diskConfig = JSON.parse(
        await readFile(join(dataDir, "config.json"), "utf8")
      ) as { tokenUsage?: { enabled?: boolean; bucketMinutes?: number } };
      assert.deepEqual(diskConfig.tokenUsage, { enabled: true, bucketMinutes: 5 });

      // Record one sample through app.tokenUsage and query over HTTP.
      const t0 = Date.UTC(2026, 11, 10, 12, 7, 30);
      app.tokenUsage.recordObserverEvent({
        sessionKey: "s-demo",
        coreSessionId: "core-demo",
        event: makeModelAfter({
          at: t0,
          operationId: "op-http-1",
          inputTokens: 1_200,
          cacheReadTokens: 900,
          outputTokens: 150,
        }),
      });

      const queryAll = await fetch(`${address.url}/api/v1/token-usage?scope=all&granularity=5`);
      assert.equal(queryAll.status, 200);
      const body = (await queryAll.json()) as {
        totals: { inputTokens: number; outputTokens: number };
        buckets: Array<{ bucketStartMs: number; inputTokens: number }>;
      };
      assert.equal(body.totals.inputTokens, 1_200);
      assert.equal(body.totals.outputTokens, 150);
      assert.equal(body.buckets.length, 1);
      assert.equal(body.buckets[0]!.bucketStartMs, Date.UTC(2026, 11, 10, 12, 5, 0));

      // Clear via DELETE.
      const delRes = await fetch(`${address.url}/api/v1/token-usage`, {
        method: "DELETE",
        headers: { "idempotency-key": "tu-del-1" },
      });
      assert.equal(delRes.status, 200);
      const afterClear = (await (
        await fetch(`${address.url}/api/v1/token-usage?scope=all`)
      ).json()) as { totals: { callCount: number } };
      assert.equal(afterClear.totals.callCount, 0);

      // Validation errors return 400.
      const badGran = await fetch(`${address.url}/api/v1/settings/token-usage`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "tu-bad-1",
        },
        body: JSON.stringify({ bucketMinutes: 7 }),
      });
      assert.equal(badGran.status, 400);

      const badScope = await fetch(`${address.url}/api/v1/token-usage?scope=session`);
      assert.equal(badScope.status, 400);
    } finally {
      await server.close();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("checkpoints WAL periodically on upsert batches and truncates WAL cleanly on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-token-wal-"));
    try {
      let now = 1_700_000_000_000;
      const dbPath = join(dir, "token-usage.sqlite");
      const db = new TokenUsageDatabase(dbPath, {
        clock: () => now,
        checkpointBatchInterval: 3,
        checkpointIntervalMs: 60_000,
      });
      const makeDelta = (index: number) => ({
        sessionKey: `s-${index}`,
        bucketStartMs: 1_700_000_000_000 + index * 60_000,
        bucketMinutes: 5 as const,
        providerId: "deepseek",
        model: "deepseek-chat",
        callCount: 1,
        errorCount: 0,
        inputTokens: 1_000,
        cacheHitTokens: 800,
        cacheMissTokens: 200,
        outputTokens: 100,
        reasoningTokens: 0,
        totalDurationMs: 250,
        updatedAtMs: now,
      });

      // Two batches grow the WAL before hitting checkpointBatchInterval=3.
      db.upsertBatch([makeDelta(1)]);
      db.upsertBatch([makeDelta(2)]);
      const walBefore = await stat(`${dbPath}-wal`).then((s) => s.size, () => 0);
      assert.ok(walBefore > 0, "WAL should contain uncheckpointed frames before threshold");

      // Third batch triggers PASSIVE checkpoint; main db persists all 3 batches.
      db.upsertBatch([makeDelta(3)]);
      // Fourth batch advances clock past checkpointIntervalMs to exercise time trigger.
      now += 61_000;
      db.upsertBatch([makeDelta(4)]);

      // Close runs PRAGMA wal_checkpoint(TRUNCATE) so no stale WAL remains.
      db.close();
      const walAfterClose = await stat(`${dbPath}-wal`).then((s) => s.size, () => 0);
      assert.equal(walAfterClose, 0, "WAL must be truncated/removed on clean close");

      // Reopen and verify all 4 batches survived in the main SQLite file.
      const reopened = new TokenUsageDatabase(dbPath);
      const queried = reopened.query({ scope: "all", granularityMinutes: 5 });
      assert.equal(queried.totals.callCount, 4);
      reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flows providerId and reasoningTokens end-to-end from wrapModelProvider through HookManager into TokenUsageStore", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-token-e2e-"));
    const atMs = Date.UTC(2026, 11, 10, 14, 15, 0);
    const store = createTokenUsageStore({
      dataDir,
      enabled: true,
      bucketMinutes: 5,
      flushIntervalMs: 25,
    });
    const hooks = createHookManager();
    hooks.register({
      id: "to-token-usage",
      events: HOOK_EVENT_NAMES,
      timeoutMs: 1_000,
      handle: async (envelope) => {
        store.recordObserverEvent({
          sessionKey: "e2e-session",
          coreSessionId: envelope.sessionId,
          event: {
            kind: envelope.event,
            eventId: envelope.eventId,
            operationId: envelope.operationId,
            at: envelope.occurredAt,
            payload: envelope.payload as unknown as Record<string, unknown>,
          },
        });
      },
    });
    try {
      let calls = 0;
      const provider: ModelProvider = {
        id: "openrouter-main",
        async generate() {
          calls += 1;
          if (calls === 2) {
            throw Object.assign(new Error("timeout"), { code: "timeout" });
          }
          return {
            content: "ok",
            finishReason: "stop",
            usage: {
              inputTokens: 2_000,
              outputTokens: 300,
              totalTokens: 2_300,
              cacheReadTokens: 1_500,
              cacheMissTokens: 500,
              reasoningTokens: 180,
            },
            metadata: {
              providerId: "openrouter-main",
              model: "deepseek-chat",
            },
          };
        },
      };
      const wrapped = wrapModelProvider(provider, {
        hooks,
        clock: () => atMs,
      });
      await wrapped.generate({
        requestId: "mc_ok",
        model: "deepseek-chat",
        messages: [],
        tools: [],
        maxOutputTokens: 512,
        metadata: { sessionId: "core-e2e" },
      });
      await assert.rejects(
        wrapped.generate({
          requestId: "mc_err",
          model: "deepseek-chat",
          messages: [],
          tools: [],
          maxOutputTokens: 512,
          metadata: { sessionId: "core-e2e" },
        })
      );
      await hooks.flush({ deadlineAt: Date.now() + 1_000 });

      const result = await store.query({
        scope: "session",
        sessionKey: "e2e-session",
        granularityMinutes: 5,
      });
      assert.equal(result.totals.callCount, 1);
      assert.equal(result.totals.errorCount, 1);
      assert.equal(result.totals.reasoningTokens, 180);
      assert.equal(result.byModel.length, 1);
      assert.equal(result.byModel[0]?.providerId, "openrouter-main");
      assert.equal(result.byModel[0]?.model, "deepseek-chat");
      assert.equal(result.byModel[0]?.reasoningTokens, 180);
    } finally {
      await store.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("wires live session providerId fallback and records reasoningTokens through ControlPlaneApp", async () => {
    const providerFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-reason",
          model: "fast-model",
          choices: [{ message: { content: "done" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 400,
            completion_tokens: 120,
            total_tokens: 520,
            prompt_tokens_details: { cached_tokens: 250 },
            completion_tokens_details: { reasoning_tokens: 77 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    const harness = await startApp({ providerFetch });
    try {
      assert.equal(
        (
          await harness.app.lifecycle.install("ludens.gridworld", {
            actorId: "test",
            source: "test",
          })
        ).ok,
        true
      );
      assert.equal(
        (
          await harness.app.lifecycle.enable("ludens.gridworld", {
            actorId: "test",
            source: "test",
          })
        ).ok,
        true
      );
      await harness.app.providers.create(
        {
          providerId: "openai",
          kind: "openai-compatible",
          baseUrl: "https://example.test/v1",
        },
        { apiKey: "sk-test" }
      );
      await harness.app.profiles.create(profileDraft() as AgentProfileDraft);
      await harness.app.profiles.setSecret("alpha", { apiKey: "sk-test" });

      const createRes = await postJson(harness.url, "/api/v1/sessions", {
        session: {
          sessionKey: "s-live-tu",
          profileId: "alpha",
          profileRevision: 1,
          packageId: "ludens.gridworld",
          connection: { seed: 1 },
          worldKey: "world-tu",
          limits: {},
          grants: { allowedNamespaces: ["gridworld"] },
          driver: { idleHeartbeatSeconds: 0 },
        },
      });
      assert.equal(createRes.status, 201);

      const startRes = await postJson(
        harness.url,
        "/api/v1/sessions/s-live-tu/start",
        {}
      );
      assert.equal(startRes.status, 200);

      // Wait for the opening Run's model:after event to land in tokenUsage.
      const deadline = Date.now() + 10_000;
      let live = await harness.app.tokenUsage.query({
        scope: "session",
        sessionKey: "s-live-tu",
      });
      while (live.totals.callCount < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        live = await harness.app.tokenUsage.query({
          scope: "session",
          sessionKey: "s-live-tu",
        });
      }
      assert.equal(live.totals.callCount, 1);
      assert.equal(live.totals.reasoningTokens, 77);
      assert.equal(live.byModel[0]?.providerId, "openai");
      assert.equal(live.byModel[0]?.model, "fast-model");

      // An event omitting providerId on the attached session still resolves via resolveProviderId.
      harness.app.tokenUsage.recordObserverEvent({
        sessionKey: "s-live-tu",
        coreSessionId: "core-live",
        event: {
          kind: "model:after",
          at: Date.now(),
          operationId: "op-no-provider-live",
          payload: {
            model: "fast-model",
            durationMs: 50,
            outcome: { outcome: "error", errorCode: "timeout" },
          },
        },
      });
      const withFallback = await harness.app.tokenUsage.query({
        scope: "session",
        sessionKey: "s-live-tu",
      });
      assert.equal(withFallback.byModel.length, 1);
      assert.equal(withFallback.byModel[0]?.providerId, "openai");
      assert.equal(withFallback.byModel[0]?.errorCount, 1);

      // Stopping the session detaches and removes the cached session provider mapping.
      const stopRes = await postJson(
        harness.url,
        "/api/v1/sessions/s-live-tu/stop",
        {}
      );
      assert.equal(stopRes.status, 200);

      harness.app.tokenUsage.recordObserverEvent({
        sessionKey: "s-live-tu",
        coreSessionId: "core-live",
        event: {
          kind: "model:after",
          at: Date.now(),
          operationId: "op-no-provider-stopped",
          payload: {
            model: "fast-model",
            durationMs: 50,
            outcome: { outcome: "error", errorCode: "timeout" },
          },
        },
      });
      const afterStop = await harness.app.tokenUsage.query({
        scope: "session",
        sessionKey: "s-live-tu",
      });
      assert.ok(
        afterStop.byModel.some((entry) => entry.providerId === "unknown"),
        "stopped session must clear its cached providerId mapping"
      );
      // Verify authenticated HTTP query reflects the same totals.
      const httpRes = await fetch(
        `${harness.url}/api/v1/token-usage?scope=session&sessionKey=s-live-tu`,
        { headers: AUTH }
      );
      assert.equal(httpRes.status, 200);
      const httpBody = (await httpRes.json()) as {
        totals: { reasoningTokens: number };
      };
      assert.equal(httpBody.totals.reasoningTokens, 77);
    } finally {
      await stopApp(harness);
    }
  });
});

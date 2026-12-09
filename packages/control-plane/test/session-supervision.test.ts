import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { GameAdapterHost, GameAdapterModule } from "@ludensagent/composition/adapter-module";
import type { SupervisorTimer } from "@ludensagent/composition/session-supervisor";
import { createControlPlaneApp } from "@ludensagent/control-plane/app";
import { createAuditLog } from "@ludensagent/control-plane/audit";
import { loadControlPlaneConfig } from "@ludensagent/control-plane/config";
import { createControlPlaneServer } from "@ludensagent/control-plane/server";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";

function createControllableTimer(initialNow = 100_000): {
  readonly clock: () => number;
  readonly timer: SupervisorTimer;
  advance(ms: number): Promise<void>;
} {
  let now = initialNow;
  let seq = 1;
  const tasks: Array<{
    readonly id: number;
    readonly dueAt: number;
    readonly callback: () => void;
    cancelled: boolean;
  }> = [];
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  };
  return {
    clock: () => now,
    timer: {
      schedule(delayMs, callback) {
        const task = {
          id: seq++,
          dueAt: now + Math.max(0, delayMs),
          callback,
          cancelled: false,
        };
        tasks.push(task);
        return () => {
          task.cancelled = true;
        };
      },
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = tasks
          .filter((entry) => !entry.cancelled && entry.dueAt <= target)
          .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0];
        if (next === undefined) {
          break;
        }
        next.cancelled = true;
        now = next.dueAt;
        next.callback();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for supervision condition");
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("control-plane Session supervision end-to-end", { timeout: 30_000 }, () => {
  it("auto-reconnects on disconnect, audits system:supervisor, emits SSE, and cancels backoff on operator stop", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-cp-sup-"));
    const fake = createControllableTimer(100_000);
    let failCreateHost = false;
    let disconnectHost = false;

    const baseModule = createGridworldAdapterModule();
    const controllableModule: GameAdapterModule = {
      ...baseModule,
      async createHost(input) {
        if (failCreateHost) {
          throw new Error("ECONNREFUSED game server offline");
        }
        const inner = await baseModule.createHost(input);
        const wrapped: GameAdapterHost = {
          openLease: (binding) => inner.openLease(binding),
          ...(inner.eventSource === undefined ? {} : { eventSource: inner.eventSource }),
          ...(inner.spatialFacts === undefined ? {} : { spatialFacts: inner.spatialFacts }),
          ...(inner.subscribeObservations === undefined
            ? {}
            : { subscribeObservations: (l) => inner.subscribeObservations!(l) }),
          readEnvironmentIdentity: () => inner.readEnvironmentIdentity(),
          readHealth: () =>
            disconnectHost
              ? { state: "disconnected", since: fake.clock(), detail: "kicked" }
              : inner.readHealth(),
          async reconnect() {
            if (failCreateHost) {
              throw new Error("reconnect refused");
            }
            disconnectHost = false;
            (inner as unknown as { reconnect?: () => void }).reconnect?.();
          },
          shutdown: () => inner.shutdown(),
        };
        return wrapped;
      },
    };

    const { config } = await loadControlPlaneConfig({
      dataDir,
      port: 0,
      requireToken: false,
      readFile: async () => null,
    });
    const audit = createAuditLog({
      filePath: config.auditFile,
      maxBytes: config.auditMaxBytes,
    });
    const app = await createControlPlaneApp({
      config,
      modules: [controllableModule],
      audit,
      clock: fake.clock,
      supervisorTimer: fake.timer,
      providerFetch: async () =>
        new Response(
          JSON.stringify({
            id: "cmpl-1",
            object: "chat.completion",
            created: 1,
            model: "fast",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        ),
    });
    const server = createControlPlaneServer({
      config,
      routes: app.routes,
      audit,
      streamTickets: app.streamTickets,
      health: () => app.health(),
    });
    const { url } = await server.start();
    let idemp = 1;
    const req = async (method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = {};
      if (method !== "GET") {
        headers["idempotency-key"] = `k-${idemp++}`;
        headers["content-type"] = "application/json";
      }
      return fetch(`${url}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    };

    const sseEvents: Array<{ type: string; data: unknown }> = [];
    const unsub = app.events.subscribe({
      sessions: ["s1"],
      onEvent: (event) => {
        sseEvents.push({ type: event.type, data: event.data });
      },
    });

    try {
      assert.equal(
        (await app.lifecycle.install("ludens.gridworld", { actorId: "t", source: "t" })).ok,
        true
      );
      assert.equal(
        (await app.lifecycle.enable("ludens.gridworld", { actorId: "t", source: "t" })).ok,
        true
      );
      await app.providers.create(
        {
          providerId: "openai",
          kind: "openai-compatible",
          baseUrl: "https://example.test/v1",
        },
        { apiKey: "sk-test" }
      );
      await app.profiles.create({
        profileId: "alpha",
        displayName: "Alpha",
        persona: "Patient.",
        models: {
          provider: { providerId: "openai" },
          fast: "fast",
          deliberate: "deliberate",
        },
        memoryScope: "per_world",
      });

      const created = await req("POST", "/api/v1/sessions", {
        session: {
          sessionKey: "s1",
          profileId: "alpha",
          profileRevision: 1,
          packageId: "ludens.gridworld",
          connection: { seed: 1 },
          worldKey: "world-1",
          limits: {},
          grants: { allowedNamespaces: ["gridworld"] },
          driver: { idleHeartbeatSeconds: 0 },
          supervision: {
            enabled: true,
            healthCheckIntervalSeconds: 5,
            initialBackoffSeconds: 2,
            maxBackoffSeconds: 16,
            maxAttempts: 5,
            stableResetSeconds: 30,
          },
        },
      });
      assert.equal(created.status, 201);

      const started = await req("POST", "/api/v1/sessions/s1/start", {});
      assert.equal(started.status, 200);

      // Editing supervision while live must be rejected (Option B).
      const liveEdit = await req("PUT", "/api/v1/sessions/s1", {
        session: { supervision: { enabled: false } },
      });
      assert.equal(liveEdit.status, 409);

      // Simulate adapter disconnect -> health check detects -> auto-reconnect restores running.
      disconnectHost = true;
      await fake.advance(5_000);
      await waitFor(
        async () =>
          (await app.sessions.get("s1"))?.phase === "degraded" &&
          app.supervisor.status("s1")?.state === "backoff"
      );

      await fake.advance(2_000);
      await waitFor(
        async () =>
          (await app.sessions.get("s1"))?.phase === "running" &&
          app.supervisor.status("s1")?.state === "monitoring"
      );
      const afterReconnect = await req("GET", "/api/v1/sessions/s1");
      assert.equal(afterReconnect.status, 200);
      const detail = (await afterReconnect.json()) as {
        state: { phase: string };
        supervision?: { state: string; totalRecoveries: number };
      };
      assert.equal(detail.state.phase, "running");
      assert.equal(detail.supervision?.state, "monitoring");
      assert.equal(detail.supervision?.totalRecoveries, 1);
      assert.ok(
        sseEvents.some((e) => e.type === "session.supervision"),
        "expected session.supervision SSE event"
      );

      // Audit log must attribute automatic recovery to system:supervisor.
      await waitFor(async () => {
        const text = await readFile(config.auditFile, "utf8").catch(() => "");
        return text.includes("supervisor reconnected");
      });
      const auditText = await readFile(config.auditFile, "utf8");
      assert.match(auditText, /"actor":"system:supervisor"/);
      assert.match(auditText, /supervisor reconnected/);

      // Now simulate hard failure -> enters backoff -> operator clicks Stop -> backoff cancelled!
      disconnectHost = true;
      failCreateHost = true;
      await fake.advance(5_000);
      await waitFor(
        async () =>
          (await app.sessions.get("s1"))?.phase === "degraded" &&
          app.supervisor.status("s1")?.state === "backoff"
      );

      const stopped = await req("POST", "/api/v1/sessions/s1/stop", {});
      assert.equal(stopped.status, 200);
      assert.equal((await app.sessions.get("s1"))?.phase, "stopped");

      failCreateHost = false;
      disconnectHost = false;
      await fake.advance(60_000);
      assert.equal(
        (await app.sessions.get("s1"))?.phase,
        "stopped",
        "stopped Session must never be auto-restarted"
      );

      // While stopped, editing supervision is allowed.
      const editStopped = await req("PUT", "/api/v1/sessions/s1", {
        session: { supervision: { enabled: false } },
      });
      assert.equal(editStopped.status, 200);
    } finally {
      unsub();
      await server.close();
      await app.close();
      await audit.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

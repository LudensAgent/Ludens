import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AgentProfileDraft } from "@ludensagent/composition/profiles";
import {
  AUTH,
  postJson,
  profileDraft,
  startApp,
  stopApp,
  type AppHarness,
} from "./app-harness.ts";

const PACKAGE_ID = "ludens.gridworld";

const MODEL_FETCH: typeof fetch = async () =>
  new Response(
    JSON.stringify({
      id: "resp-1",
      model: "fast",
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

interface Frame {
  readonly id: number;
  readonly type: string;
  readonly data: Record<string, unknown>;
}

function parseFrame(block: string): Frame | null {
  let id = 0;
  let type: string | undefined;
  let data: Record<string, unknown> = {};
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const field = line.slice(0, colon);
    const value = line.slice(colon + 1).trimStart();
    if (field === "id") id = Number(value);
    if (field === "event") type = value;
    if (field === "data") data = JSON.parse(value) as Record<string, unknown>;
  }
  return type === undefined ? null : { id, type, data };
}

function startFrameReader(response: Response) {
  const frames: Frame[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = parseFrame(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + 2);
          if (frame !== null) frames.push(frame);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // The caller cancels the reader at the end of the test.
    }
  })();
  return {
    frames,
    async waitFor(type: string, predicate: (frame: Frame) => boolean = () => true) {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const frame = frames.find(
          (candidate) => candidate.type === type && predicate(candidate)
        );
        if (frame !== undefined) return frame;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(
        `timed out waiting for ${type}; saw ${JSON.stringify(
          frames.map((frame) => frame.type)
        )}`
      );
    },
    async close() {
      await reader.cancel().catch(() => undefined);
      await pump;
    },
  };
}

async function prepare(harness: AppHarness): Promise<void> {
  const installed = await harness.app.lifecycle.install(PACKAGE_ID, {
    actorId: "test",
    source: "test",
  });
  assert.equal(installed.ok, true);
  const enabled = await harness.app.lifecycle.enable(PACKAGE_ID, {
    actorId: "test",
    source: "test",
  });
  assert.equal(enabled.ok, true);
  await harness.app.providers.create({
    providerId: "openai",
    kind: "openai-compatible",
    baseUrl: "https://example.test/v1",
  });
  await harness.app.profiles.create(profileDraft() as AgentProfileDraft);
}

async function waitForIdle(harness: AppHarness): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${harness.url}/api/v1/sessions/s1`, {
      headers: AUTH,
    });
    const body = (await response.json()) as {
      state: { briefDelivered: boolean };
      counters: { activeRun: unknown };
    };
    if (
      body.counters.activeRun === null &&
      body.state.briefDelivered === true
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the opening Run did not settle");
}

async function createSession(harness: AppHarness): Promise<void> {
  const response = await postJson(harness.url, "/api/v1/sessions", {
    session: {
      sessionKey: "s1",
      profileId: "alpha",
      profileRevision: 1,
      packageId: PACKAGE_ID,
      connection: { seed: 1 },
      worldKey: "world-1",
      limits: {},
      grants: { allowedNamespaces: ["gridworld"] },
      driver: { idleHeartbeatSeconds: 0 },
    },
  });
  assert.equal(response.status, 201);
}

async function openStream(harness: AppHarness) {
  const ticketResponse = await postJson(
    harness.url,
    "/api/v1/stream-ticket",
    { sessions: ["s1"] }
  );
  assert.equal(ticketResponse.status, 200);
  const ticket = (await ticketResponse.json()) as { ticket: string };
  const controller = new AbortController();
  const requestedAt = Date.now();
  const response = await fetch(
    `${harness.url}/api/v1/stream?ticket=${encodeURIComponent(ticket.ticket)}&sessions=s1`,
    { signal: controller.signal }
  );
  assert.equal(response.status, 200);
  // Headers must arrive without waiting for the first keepalive. The test
  // stream's keepalive is 60 s; 5 s leaves room for a loaded CI machine.
  assert.ok(
    Date.now() - requestedAt < 5_000,
    `stream headers took ${Date.now() - requestedAt} ms`
  );
  const frames = startFrameReader(response);
  return {
    ...frames,
    async close() {
      controller.abort();
      await frames.close();
    },
  };
}

describe("console integration", { timeout: 30_000 }, () => {
  it("projects the first Run with correlation over HTTP and SSE", async () => {
    const harness = await startApp({
      providerFetch: MODEL_FETCH,
      streamHeartbeatMs: 60_000,
      runPollMs: 10,
    });
    try {
      await prepare(harness);
      await createSession(harness);
      const stream = await openStream(harness);
      try {
        const started = await postJson(
          harness.url,
          "/api/v1/sessions/s1/start",
          {}
        );
        assert.equal(started.status, 200);

        const runStarted = await stream.waitFor("run.started");
        const runId = runStarted.data["runId"];
        assert.equal(typeof runId, "string");

        const before = await stream.waitFor(
          "model.call",
          (frame) => frame.data["phase"] === "before"
        );
        assert.equal(before.data["runId"], runId);
        assert.equal(typeof before.data["operationId"], "string");
        assert.equal(typeof before.data["eventId"], "string");

        const after = await stream.waitFor(
          "model.call",
          (frame) => frame.data["phase"] === "after"
        );
        assert.equal(after.data["operationId"], before.data["operationId"]);

        const context = await stream.waitFor("context.built");
        assert.equal(context.data["runId"], runId);
        assert.equal(context.data["operationId"], before.data["operationId"]);

        const ingest = await stream.waitFor("world.ingest");
        assert.ok(
          Number(ingest.data["accepted"]) > 0,
          `world.ingest did not count accepted items: ${JSON.stringify(ingest.data)}`
        );

        const finished = await stream.waitFor("run.finished");
        assert.equal(finished.data["runId"], runId);

        const indexOf = (
          type: string,
          predicate: (frame: Frame) => boolean = () => true
        ) => stream.frames.findIndex(
          (frame) => frame.type === type && predicate(frame)
        );
        const runningIndex = indexOf(
          "session.state",
          (frame) => frame.data["phase"] === "running"
        );
        const healthIndex = indexOf("adapter.health");
        const runStartedIndex = indexOf("run.started");
        assert.ok(runningIndex >= 0 && runningIndex < runStartedIndex);
        assert.ok(healthIndex >= 0 && healthIndex < runStartedIndex);
      } finally {
        await stream.close();
      }
    } finally {
      await stopApp(harness);
    }
  });

  it("returns the start receipt before the opening Run completes", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedFetch: typeof fetch = async (input, init) => {
      await gate;
      return MODEL_FETCH(input, init);
    };
    const harness = await startApp({
      providerFetch: gatedFetch,
      streamHeartbeatMs: 60_000,
      runPollMs: 10,
    });
    try {
      await prepare(harness);
      await createSession(harness);
      const startPromise = postJson(
        harness.url,
        "/api/v1/sessions/s1/start",
        {}
      );
      const early = await Promise.race([
        startPromise.then(() => "started" as const),
        new Promise<"timeout">((resolve) =>
          setTimeout(() => resolve("timeout"), 2_000)
        ),
      ]);
      assert.equal(early, "started", "start waited for the opening Run");
      release();
      const started = await startPromise;
      assert.equal(started.status, 200);

      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const detail = await fetch(`${harness.url}/api/v1/sessions/s1`, {
          headers: AUTH,
        });
        const body = (await detail.json()) as {
          counters: { activeRun: unknown };
        };
        if (body.counters.activeRun === null) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail("the opening Run did not finish after release");
    } finally {
      release();
      await stopApp(harness);
    }
  });

  it("reattaches projection after a stopped Session starts again", async () => {
    const harness = await startApp({
      providerFetch: MODEL_FETCH,
      streamHeartbeatMs: 60_000,
      runPollMs: 10,
    });
    try {
      await prepare(harness);
      await createSession(harness);
      const first = await postJson(
        harness.url,
        "/api/v1/sessions/s1/start",
        {}
      );
      assert.equal(first.status, 200);
      const firstRun = (await first.json()) as { coreSessionId?: string };
      assert.equal(typeof firstRun.coreSessionId, "string");
      await waitForIdle(harness);

      const stopped = await postJson(
        harness.url,
        "/api/v1/sessions/s1/stop",
        {}
      );
      assert.equal(stopped.status, 200);

      const stream = await openStream(harness);
      try {
        const restarted = await postJson(
          harness.url,
          "/api/v1/sessions/s1/start",
          {}
        );
        assert.equal(restarted.status, 200);
        // The restarted Session keeps the delivered brief and has no idle
        // heartbeat, so an operator message is the explicit next trigger.
        const message = await postJson(
          harness.url,
          "/api/v1/sessions/s1/messages",
          { content: "please continue" }
        );
        assert.equal(message.status, 202);
        await stream.waitFor("run.started");
        await stream.waitFor(
          "model.call",
          (frame) => frame.data["phase"] === "before"
        );
        await stream.waitFor("run.finished");
      } finally {
        await stream.close();
      }
    } finally {
      await stopApp(harness);
    }
  });
});

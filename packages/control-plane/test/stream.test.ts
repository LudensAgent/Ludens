import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AgentProfileDraft } from "@ludensagent/composition/profiles";
import {
  AUTH,
  errorCodeOf,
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

const SESSION = {
  sessionKey: "s1",
  profileId: "alpha",
  profileRevision: 1,
  packageId: PACKAGE_ID,
  connection: { seed: 1 },
  worldKey: "world-1",
  limits: {},
  grants: { allowedNamespaces: ["gridworld"] },
  driver: { idleHeartbeatSeconds: 0 },
};

interface SseEvent {
  readonly id?: number;
  readonly event: string;
  readonly data: unknown;
}

function sseEvents(response: Response) {
  const events: SseEvent[] = [];
  const waiters: Array<() => void> = [];
  const decoder = new TextDecoder();
  const reader = response.body!.getReader();
  let buffer = "";
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const parsed: { id?: number; event?: string; data?: string } = {};
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) {
            continue;
          }
          const separator = line.indexOf(":");
          if (separator < 0) {
            continue;
          }
          const key = line.slice(0, separator);
          const raw = line.slice(separator + 1).trimStart();
          if (key === "id") {
            parsed.id = Number(raw);
          } else if (key === "event") {
            parsed.event = raw;
          } else if (key === "data") {
            parsed.data = raw;
          }
        }
        if (parsed.event !== undefined) {
          let data: unknown = undefined;
          try {
            data = parsed.data === undefined ? undefined : JSON.parse(parsed.data);
          } catch {
            data = parsed.data;
          }
          events.push({
            ...(parsed.id === undefined ? {} : { id: parsed.id }),
            event: parsed.event,
            data,
          });
          for (const wake of [...waiters]) {
            wake();
          }
        }
        index = buffer.indexOf("\n\n");
      }
    }
  })().catch(() => undefined);
  return {
    events,
    async waitFor(
      predicate: (event: SseEvent) => boolean,
      timeoutMs = 10_000
    ): Promise<SseEvent> {
      const started = Date.now();
      for (;;) {
        const found = events.find(predicate);
        if (found !== undefined) {
          return found;
        }
        if (Date.now() - started > timeoutMs) {
          throw new Error(
            `timed out waiting for SSE event; saw ${events
              .map((event) => event.event)
              .join(",")}`
          );
        }
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 25);
        });
      }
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
  const created = await postJson(harness.url, "/api/v1/sessions", {
    session: SESSION,
  });
  assert.equal(created.status, 201);
}

async function issueTicket(
  harness: AppHarness,
  sessions: readonly string[]
): Promise<string> {
  const response = await postJson(
    harness.url,
    "/api/v1/stream-ticket",
    { sessions }
  );
  assert.equal(response.status, 200);
  return ((await response.json()) as { ticket: string }).ticket;
}

async function openStream(
  harness: AppHarness,
  ticket: string,
  options: { readonly since?: number; readonly sessions?: string } = {}
) {
  const query = new URLSearchParams({ ticket });
  if (options.sessions !== undefined) {
    query.set("sessions", options.sessions);
  }
  const response = await fetch(
    `${harness.url}/api/v1/stream?${query.toString()}`,
    {
      headers:
        options.since === undefined
          ? { accept: "text/event-stream" }
          : {
              accept: "text/event-stream",
              "last-event-id": String(options.since),
            },
    }
  );
  return { response, client: sseEvents(response) };
}

describe("SSE stream", { timeout: 30_000 }, () => {
  it("projects session, model and world events over a ticket stream", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH, streamHeartbeatMs: 500, runPollMs: 50 });
    try {
      await prepare(harness);
      const ticket = await issueTicket(harness, ["s1"]);
      const { response, client } = await openStream(harness, ticket);
      assert.equal(response.status, 200);
      assert.match(
        response.headers.get("content-type") ?? "",
        /text\/event-stream/
      );
      try {
        await postJson(harness.url, "/api/v1/sessions/s1/start", {});
        const state = await client.waitFor(
          (event) =>
            event.event === "session.state" &&
            (event.data as Record<string, unknown>)["phase"] === "running"
        );
        assert.equal(typeof state.id, "number");
        await postJson(harness.url, "/api/v1/sessions/s1/messages", {
          content: "hello",
        });
        const finished = await client.waitFor(
          (event) => event.event === "run.finished"
        );
        assert.equal(typeof finished.id, "number");
        await client.waitFor((event) => event.event === "model.call");
        await client.waitFor((event) => event.event === "context.built");
        assert.equal(
          client.events.some((event) => event.event === "execution.result"),
          false
        );
      } finally {
        await client.close();
      }
    } finally {
      await stopApp(harness);
    }
  });

  it("replays events after Last-Event-ID", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH, streamHeartbeatMs: 500, runPollMs: 50 });
    try {
      await prepare(harness);
      const firstTicket = await issueTicket(harness, ["s1"]);
      const first = await openStream(harness, firstTicket);
      let lastId: number;
      try {
        const startResponse = await postJson(
          harness.url,
          "/api/v1/sessions/s1/start",
          {}
        );
        assert.equal(startResponse.status, 200);
        const state = await first.client.waitFor(
          (event) =>
            event.event === "session.state" &&
            (event.data as Record<string, unknown>)["phase"] === "running"
        );
        lastId = state.id!;
      } finally {
        await first.client.close();
      }
      const pausedResponse = await postJson(
        harness.url,
        "/api/v1/sessions/s1/pause",
        {}
      );
      assert.equal(pausedResponse.status, 200);
      const secondTicket = await issueTicket(harness, ["s1"]);
      const second = await openStream(harness, secondTicket, {
        since: lastId,
      });
      try {
        const paused = await second.client.waitFor(
          (event) =>
            event.event === "session.state" &&
            (event.data as Record<string, unknown>)["phase"] === "paused"
        );
        assert.ok(paused.id! > lastId);
      } finally {
        await second.client.close();
      }
    } finally {
      await stopApp(harness);
    }
  });

  it("reports a gap when the ring buffer overflowed", async () => {
    const harness = await startApp({
      providerFetch: MODEL_FETCH,
      eventBufferSize: 2,
      streamHeartbeatMs: 500,
      runPollMs: 50,
    });
    try {
      await prepare(harness);
      const ticket = await issueTicket(harness, ["s1"]);
      const first = await openStream(harness, ticket);
      let lastId: number;
      try {
        await postJson(harness.url, "/api/v1/sessions/s1/start", {});
        const state = await first.client.waitFor(
          (event) => event.event === "session.state"
        );
        lastId = state.id!;
      } finally {
        await first.client.close();
      }
      await postJson(harness.url, "/api/v1/sessions/s1/pause", {});
      await postJson(harness.url, "/api/v1/sessions/s1/resume", {});
      await postJson(harness.url, "/api/v1/sessions/s1/stop", {});
      const secondTicket = await issueTicket(harness, ["s1"]);
      const second = await openStream(harness, secondTicket, {
        since: lastId,
      });
      try {
        const gap = await second.client.waitFor(
          (event) => event.event === "gap"
        );
        assert.equal(typeof gap.id, "number");
        assert.equal((gap.data as Record<string, unknown>)["since"], lastId);
      } finally {
        await second.client.close();
      }
    } finally {
      await stopApp(harness);
    }
  });

  it("requires bearer auth and a fresh ticket", async () => {
    const harness = await startApp({ providerFetch: MODEL_FETCH, streamHeartbeatMs: 500, runPollMs: 50 });
    try {
      const unauth = await fetch(`${harness.url}/api/v1/stream-ticket`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(unauth.status, 401);
      await prepare(harness);
      const missing = await postJson(
        harness.url,
        "/api/v1/stream-ticket",
        { sessions: ["missing"] }
      );
      assert.equal(missing.status, 404);
      assert.equal(errorCodeOf(await missing.json()), "session_not_found");
      for (const sessions of [
        "s1",
        [1],
        Array.from({ length: 21 }, (_, index) => `s${index}`),
      ]) {
        const invalid = await postJson(
          harness.url,
          "/api/v1/stream-ticket",
          { sessions }
        );
        assert.equal(invalid.status, 400);
        assert.equal(errorCodeOf(await invalid.json()), "invalid_input");
      }
      const noTicket = await fetch(`${harness.url}/api/v1/stream`);
      assert.equal(noTicket.status, 401);
      const globalTicket = await postJson(
        harness.url,
        "/api/v1/stream-ticket",
        {}
      );
      assert.equal(globalTicket.status, 200);
      assert.deepEqual(
        ((await globalTicket.json()) as { sessions: unknown[] }).sessions,
        []
      );
      const ticket = await issueTicket(harness, ["s1"]);
      const reused = await openStream(harness, ticket);
      assert.equal(reused.response.status, 200);
      await reused.client.close();
      const again = await fetch(
        `${harness.url}/api/v1/stream?ticket=${ticket}`
      );
      assert.equal(again.status, 401);
      const scoped = await issueTicket(harness, ["s1"]);
      const denied = await openStream(harness, scoped, { sessions: "other" });
      assert.equal(denied.response.status, 403);
      await denied.client.close();
      const cursorTicket = await issueTicket(harness, ["s1"]);
      const badCursor = await fetch(
        `${harness.url}/api/v1/stream?ticket=${cursorTicket}&since=abc`
      );
      assert.equal(badCursor.status, 400);
      assert.equal(errorCodeOf(await badCursor.json()), "invalid_cursor");
    } finally {
      await stopApp(harness);
    }
  });
});

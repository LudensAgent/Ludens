import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SessionService } from "@ludensagent/composition/session-service";
import { createEventHub } from "@ludensagent/control-plane/event-hub";
import {
  createRouteTable,
  HttpError,
  type RequestContext,
} from "@ludensagent/control-plane/http";
import { createStreamRoutes } from "@ludensagent/control-plane/stream-routes";
import { createStreamTicketStore } from "@ludensagent/control-plane/stream-tickets";

function context(
  response: unknown,
  options: { readonly since?: string; readonly ticket?: boolean } = {}
): RequestContext {
  return {
    method: "GET",
    pathname: "/api/v1/stream",
    url: new URL(
      `http://localhost/api/v1/stream${
        options.since === undefined ? "" : `?since=${options.since}`
      }`
    ),
    params: {},
    body: undefined,
    rawBody: "",
    headers: {},
    requestId: "req",
    actor: "operator",
    ...(response === undefined
      ? {}
      : { response: response as RequestContext["response"] }),
    ...(options.ticket === false
      ? {}
      : { streamTicket: { sessions: ["s1"] } }),
  };
}

function fakeResponse(overrides: Record<string, unknown> = {}) {
  const state = {
    writeHeadCalls: 0,
    flushHeadersCalls: 0,
    writes: [] as string[],
    ended: 0,
    destroyed: 0,
    listeners: new Map<string, () => void>(),
  };
  const response = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    socket: null,
    writeHead() {
      state.writeHeadCalls += 1;
    },
    flushHeaders() {
      state.flushHeadersCalls += 1;
    },
    write(chunk: string) {
      state.writes.push(chunk);
      return true;
    },
    end() {
      state.ended += 1;
      response.writableEnded = true;
    },
    destroy() {
      state.destroyed += 1;
      response.destroyed = true;
    },
    on(event: string, listener: () => void) {
      state.listeners.set(event, listener);
    },
    ...overrides,
  };
  return { response, state };
}

function routes(
  hub = createEventHub({ bufferSize: 2 }),
  maxStreams?: number
) {
  const tickets = createStreamTicketStore({ generateId: () => "ticket" });
  const sessions = {
    async get() {
      return null;
    },
  } as unknown as SessionService;
  const table = createRouteTable(
    createStreamRoutes({
      hub,
      tickets,
      sessions,
      heartbeatMs: 1_000,
      ...(maxStreams === undefined ? {} : { maxStreams }),
    })
  );
  const match = table.match("GET", "/api/v1/stream");
  assert.equal(match.kind, "matched");
  if (match.kind !== "matched") {
    throw new Error("route missing");
  }
  return { hub, handler: match.route.handler };
}

describe("stream route edges", () => {
  it("rejects missing ticket scope or response", async () => {
    const { handler } = routes();
    await assert.rejects(
      async () => handler(context(undefined)),
      (error: unknown) =>
        error instanceof HttpError && error.code === "invalid_ticket"
    );
    await assert.rejects(
      async () => handler(context(fakeResponse().response, { ticket: false })),
      (error: unknown) =>
        error instanceof HttpError && error.code === "invalid_ticket"
    );
    await assert.rejects(
      async () => handler(context(fakeResponse().response, { since: "bad" })),
      (error: unknown) =>
        error instanceof HttpError && error.code === "invalid_cursor"
    );
  });

  it("disconnects a slow client and ignores ended responses", async () => {
    const { hub, handler } = routes();
    const slow = fakeResponse({ writableLength: 2_000_000 });
    const result = await handler(context(slow.response));
    assert.deepEqual(result, { status: 0, streaming: true });
    assert.equal(slow.state.flushHeadersCalls, 1);
    hub.publish("session.state", { phase: "running" }, { sessionKey: "s1" });
    assert.equal(slow.state.destroyed, 1);

    const ended = fakeResponse({ writableEnded: true });
    await handler(context(ended.response));
    hub.publish("session.state", { phase: "paused" }, { sessionKey: "s1" });
    assert.equal(ended.state.writes.length, 0);
  });

  it("emits a gap without writing to an ended response", async () => {
    const hub = createEventHub({ bufferSize: 1 });
    const { handler } = routes(hub);
    for (let index = 0; index < 4; index += 1) {
      hub.publish("driver.tick", { index }, { sessionKey: "s1" });
    }
    const ended = fakeResponse({ writableEnded: true });
    await handler(context(ended.response, { since: "0" }));
    assert.equal(ended.state.writes.length, 0);
  });

  it("removes the hub listener when replay trips the backlog cutoff", async () => {
    let unsubscribed = 0;
    const fakeHub = {
      publish() {
        return undefined;
      },
      subscribe(subscriber: {
        onEvent: (event: unknown) => void;
      }) {
        subscriber.onEvent({
          id: 1,
          type: "driver.tick",
          at: 1,
          data: {},
        });
        return () => {
          unsubscribed += 1;
        };
      },
      history() {
        return [];
      },
      publishedCount() {
        return 1;
      },
      lastId() {
        return 1;
      },
    } as unknown as ReturnType<typeof createEventHub>;
    const tickets = createStreamTicketStore({ generateId: () => "ticket" });
    const sessions = {
      async get() {
        return null;
      },
    } as unknown as SessionService;
    const table = createRouteTable(
      createStreamRoutes({
        hub: fakeHub,
        tickets,
        sessions,
        heartbeatMs: 1_000,
        maxStreams: 2,
      })
    );
    const match = table.match("GET", "/api/v1/stream");
    assert.equal(match.kind, "matched");
    if (match.kind !== "matched") {
      throw new Error("route missing");
    }
    const slow = fakeResponse({ writableLength: 2_000_000 });
    await match.route.handler(context(slow.response, { since: "0" }));
    assert.equal(unsubscribed, 1);
  });

  it("survives a backlog cutoff during synchronous replay", async () => {
    const hub = createEventHub({ bufferSize: 5 });
    for (let index = 0; index < 3; index += 1) {
      hub.publish("driver.tick", { index }, { sessionKey: "s1" });
    }
    const { handler } = routes(hub, 1);
    const slow = fakeResponse({ writableLength: 2_000_000 });
    const result = await handler(context(slow.response, { since: "0" }));
    assert.deepEqual(result, { status: 0, streaming: true });
    assert.equal(slow.state.destroyed, 1);
    assert.equal(slow.state.ended, 1);
  });

  it("bounds concurrent streams", async () => {
    const { handler } = routes(undefined, 1);
    const first = fakeResponse();
    await handler(context(first.response));
    await assert.rejects(
      async () => handler(context(fakeResponse().response)),
      (error: unknown) =>
        error instanceof HttpError && error.code === "too_many_streams"
    );
    const close = first.state.listeners.get("close");
    close?.();
    await handler(context(fakeResponse().response));
  });

  it("cleans up once on repeated close events", async () => {
    const { handler } = routes();
    const fake = fakeResponse();
    await handler(context(fake.response));
    const close = fake.state.listeners.get("close");
    assert.ok(close !== undefined);
    close!();
    close!();
    assert.equal(fake.state.ended, 1);
  });
});

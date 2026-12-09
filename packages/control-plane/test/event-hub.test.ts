import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createEventHub } from "@ludensagent/control-plane/event-hub";
import { createStreamTicketStore } from "@ludensagent/control-plane/stream-tickets";

describe("event hub", () => {
  it("filters by Session, replays and reports gaps", () => {
    let now = 1_000;
    const hub = createEventHub({ bufferSize: 3, clock: () => now });
    const received: string[] = [];
    const unsubscribe = hub.subscribe({
      sessions: ["s1"],
      onEvent: (event) => received.push(`${event.id}:${event.type}`),
    });
    hub.publish("session.state", { phase: "created" }, { sessionKey: "s1" });
    hub.publish("session.state", { phase: "running" }, { sessionKey: "s2" });
    hub.publish("package.lifecycle", { state: "installed" });
    assert.deepEqual(received, ["1:session.state", "3:package.lifecycle"]);
    unsubscribe();

    const replayed: number[] = [];
    hub.subscribe({
      sessions: ["s1"],
      since: 1,
      onEvent: (event) => replayed.push(event.id),
    });
    assert.deepEqual(replayed, [3]);

    for (let index = 0; index < 5; index += 1) {
      hub.publish("driver.tick", { index }, { sessionKey: "s1" });
    }
    const gaps: number[] = [];
    const replay = hub.subscribe({
      sessions: ["s1"],
      since: 1,
      onEvent: () => undefined,
      onGap: (since) => gaps.push(since),
    });
    replay();
    assert.deepEqual(gaps, [1]);

    now += 5;
    hub.publish("driver.tick", { reason: "idle" }, { sessionKey: "s1" });
    assert.equal(hub.history({ sessionKey: "s1" }).length, 3);
    assert.ok(hub.publishedCount() > 0);
    assert.equal(hub.lastId(), 9);

    const isolated = createEventHub({ bufferSize: 2 });
    const sessionNamedGlobal: number[] = [];
    isolated.subscribe({
      sessions: ["s1"],
      onEvent: (event) => sessionNamedGlobal.push(event.id),
    });
    isolated.publish("session.state", { phase: "created" }, {
      sessionKey: "__global__",
    });
    assert.deepEqual(sessionNamedGlobal, []);
    isolated.publish("session.state", { phase: "running" }, { sessionKey: "s1" });
    assert.equal(sessionNamedGlobal.length, 1);

    const bounded = createEventHub({ maxScopes: 1, bufferSize: 2 });
    bounded.publish("session.state", { phase: "created" }, { sessionKey: "a" });
    bounded.publish("session.state", { phase: "created" }, { sessionKey: "b" });
    assert.deepEqual(bounded.history({ sessionKey: "a" }), []);
    assert.equal(bounded.history({ sessionKey: "b" }).length, 1);
  });
});

describe("stream tickets", () => {
  it("issues one-time tickets with a ttl", () => {
    let now = 1_000;
    const tickets = createStreamTicketStore({
      ttlMs: 100,
      clock: () => now,
      generateId: () => "ticket-1",
    });
    const issued = tickets.issue(["s1"]);
    assert.equal(issued.ticket, "ticket-1");
    assert.deepEqual(tickets.redeem("ticket-1"), ["s1"]);
    assert.equal(tickets.redeem("ticket-1"), null);
    assert.equal(tickets.size(), 0);

    const expired = tickets.issue(["s2"]);
    now += 200;
    assert.equal(tickets.redeem(expired.ticket), null);
  });

  it("bounds the store", () => {
    let counter = 0;
    const tickets = createStreamTicketStore({
      maxTickets: 2,
      clock: () => 1_000,
      generateId: () => `ticket-${++counter}`,
    });
    tickets.issue(["s1"]);
    tickets.issue(["s2"]);
    tickets.issue(["s3"]);
    assert.equal(tickets.size(), 2);
    assert.equal(tickets.redeem("ticket-1"), null);
  });
});

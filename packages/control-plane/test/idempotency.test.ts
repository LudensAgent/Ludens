import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createIdempotencyStore } from "@ludensagent/control-plane/idempotency";

function store(overrides: { ttlMs?: number; maxEntries?: number } = {}) {
  let now = 1_000;
  const created = createIdempotencyStore({
    ttlMs: overrides.ttlMs ?? 1_000,
    maxEntries: overrides.maxEntries ?? 10,
    clock: () => now,
  });
  return {
    store: created,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("idempotency store", () => {
  it("replays the first response for the same fingerprint", () => {
    const { store: idempotency } = store();
    assert.deepEqual(idempotency.begin("k", "fp"), { kind: "new" });
    assert.deepEqual(idempotency.begin("k", "fp"), { kind: "in_flight" });
    idempotency.complete("k", "fp", {
      status: 201,
      body: { ok: true },
      headers: { location: "/x" },
    });
    assert.deepEqual(idempotency.begin("k", "fp"), {
      kind: "replay",
      response: {
        status: 201,
        body: { ok: true },
        headers: { location: "/x" },
      },
    });
  });

  it("rejects a different fingerprint and keeps the first response", () => {
    const { store: idempotency } = store();
    idempotency.begin("k", "fp-1");
    idempotency.complete("k", "fp-1", { status: 200, body: { first: true } });
    idempotency.complete("k", "fp-1", { status: 500, body: { second: true } });
    assert.deepEqual(idempotency.begin("k", "fp-2"), { kind: "conflict" });
    assert.deepEqual(idempotency.begin("k", "fp-1"), {
      kind: "replay",
      response: { status: 200, body: { first: true } },
    });
  });

  it("ignores completion for an unknown or mismatched key", () => {
    const { store: idempotency } = store();
    idempotency.complete("missing", "fp", { status: 200 });
    idempotency.begin("k", "fp");
    idempotency.complete("k", "other", { status: 200 });
    assert.deepEqual(idempotency.begin("k", "fp"), { kind: "in_flight" });
  });

  it("aborts a pending reservation so a transient failure can retry", () => {
    const { store: idempotency } = store();
    idempotency.begin("k", "fp");
    idempotency.abort("k", "fp");
    assert.deepEqual(idempotency.begin("k", "fp"), { kind: "new" });
    idempotency.begin("k", "fp");
    idempotency.complete("k", "fp", { status: 200 });
    idempotency.abort("k", "fp");
    assert.equal(idempotency.begin("k", "fp").kind, "replay");
    idempotency.abort("missing", "fp");
  });

  it("expires completed entries after the ttl but keeps in-flight ones", () => {
    const { store: idempotency, advance } = store({ ttlMs: 1_000 });
    idempotency.begin("pending", "fp");
    idempotency.begin("done", "fp");
    idempotency.complete("done", "fp", { status: 200, body: {} });
    advance(2_000);
    assert.deepEqual(idempotency.begin("pending", "fp"), { kind: "in_flight" });
    assert.deepEqual(idempotency.begin("done", "fp"), { kind: "new" });
  });

  it("evicts the oldest entry beyond the bound", () => {
    const { store: idempotency } = store({ maxEntries: 2 });
    idempotency.begin("a", "fp");
    idempotency.complete("a", "fp", { status: 200 });
    idempotency.begin("b", "fp");
    idempotency.complete("b", "fp", { status: 200 });
    idempotency.begin("c", "fp");
    idempotency.complete("c", "fp", { status: 200 });
    assert.deepEqual(idempotency.begin("a", "fp"), { kind: "new" });
    assert.deepEqual(idempotency.begin("b", "fp"), { kind: "new" });
    idempotency.complete("a", "fp", { status: 200 });
    assert.deepEqual(idempotency.begin("a", "fp"), {
      kind: "replay",
      response: { status: 200 },
    });
  });

  it("never evicts an in-flight reservation", () => {
    const { store: idempotency } = store({ maxEntries: 1 });
    assert.deepEqual(idempotency.begin("a", "fp"), { kind: "new" });
    assert.deepEqual(idempotency.begin("b", "fp"), { kind: "new" });
    assert.deepEqual(idempotency.begin("a", "fp"), { kind: "in_flight" });
    assert.deepEqual(idempotency.begin("b", "fp"), { kind: "in_flight" });
    idempotency.complete("a", "fp", { status: 201 });
    assert.deepEqual(idempotency.begin("c", "fp"), { kind: "new" });
    assert.deepEqual(idempotency.begin("b", "fp"), { kind: "in_flight" });
  });
});

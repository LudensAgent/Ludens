import assert from "node:assert/strict";
import test from "node:test";

import {
  createProjectionDecisionStore,
  DEFAULT_MAX_PROJECTION_DECISIONS,
} from "@ludensagent/core/context/projection-decisions.ts";
import type { ContextProjectionEntry } from "@ludensagent/core/context/types.ts";

function entry(messageId: string): ContextProjectionEntry {
  return {
    sourceMessageId: messageId,
    sourceSequence: 1,
    sourceContentHash: `sha256:${"a".repeat(64)}`,
    presentation: "reference",
    artifactRef: "ctx-artifact:test",
  };
}

test("projection decisions evict the least recently used message", () => {
  const store = createProjectionDecisionStore(DEFAULT_MAX_PROJECTION_DECISIONS);
  for (let index = 0; index < DEFAULT_MAX_PROJECTION_DECISIONS; index += 1) {
    store.set(`msg_${index}`, entry(`msg_${index}`));
  }
  assert.equal(store.get("msg_missing"), undefined);
  assert.ok(store.get("msg_0") !== undefined);

  store.set("msg_new", entry("msg_new"));
  assert.ok(store.get("msg_0") !== undefined, "read promoted msg_0");
  assert.equal(store.get("msg_1"), undefined, "oldest untouched entry evicted");
  assert.ok(store.get("msg_new") !== undefined);
});

test("updating an existing decision does not evict another entry", () => {
  const store = createProjectionDecisionStore(2);
  store.set("msg_a", entry("msg_a"));
  store.set("msg_b", entry("msg_b"));
  store.set("msg_a", entry("msg_a"));
  assert.ok(store.get("msg_a") !== undefined);
  assert.ok(store.get("msg_b") !== undefined);

  // The reads above promoted msg_b, so msg_a is now the least recent.
  store.set("msg_c", entry("msg_c"));
  assert.equal(store.get("msg_a"), undefined);
  assert.ok(store.get("msg_b") !== undefined);
});

test("projection decision stores validate their bound", () => {
  assert.throws(
    () => createProjectionDecisionStore(0),
    (error: unknown) => error instanceof RangeError
  );
  assert.throws(
    () => createProjectionDecisionStore(1.5),
    (error: unknown) => error instanceof RangeError
  );
  const store = createProjectionDecisionStore(1);
  store.set("msg_a", entry("msg_a"));
  store.set("msg_b", entry("msg_b"));
  assert.equal(store.get("msg_a"), undefined);
  assert.ok(store.get("msg_b") !== undefined);
});

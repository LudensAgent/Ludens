import assert from "node:assert/strict";
import test from "node:test";

import { withLock } from "@ludensagent/core/session/locks.ts";

test("withLock serializes work and continues after a failure", async () => {
  const locks = new Map<string, Promise<void>>();
  const order: string[] = [];

  const first = withLock(locks, "session", async () => {
    order.push("first");
    throw new Error("boom");
  }).catch(() => "failed");
  const second = withLock(locks, "session", async () => {
    order.push("second");
    return "ok";
  });

  assert.deepEqual(await Promise.all([first, second]), ["failed", "ok"]);
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(locks.size, 0);
});

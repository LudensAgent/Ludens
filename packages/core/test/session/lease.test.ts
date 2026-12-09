import assert from "node:assert/strict";
import test from "node:test";

import { SessionError } from "@ludensagent/core/session/errors.ts";
import {
  createInMemorySessionLeaseStore,
  createSessionLeaseOwnerId,
  SessionLeaseError,
} from "@ludensagent/core/session/lease.ts";

function isInvalidInput(error: unknown): boolean {
  return error instanceof SessionError && error.code === "invalid_input";
}

function expectInvalidInput(promise: Promise<unknown>): Promise<void> {
  return assert.rejects(promise, isInvalidInput);
}

function createStore(start = 1_000): {
  store: ReturnType<typeof createInMemorySessionLeaseStore>;
  now: () => number;
  advance: (ms: number) => void;
} {
  let value = start;
  return {
    store: createInMemorySessionLeaseStore({ clock: () => value }),
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

test("only one owner can acquire a live lease", async () => {
  const { store } = createStore();
  const first = await store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 1_000,
  });
  assert.equal(first.acquired, true);
  assert.equal(first.lease.fencingToken, 1);

  const second = await store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_b",
    ttlMs: 1_000,
  });
  assert.equal(second.acquired, false);
  assert.equal(second.lease.ownerId, "runtime_a");
  assert.equal(second.lease.fencingToken, 1);

  const repeated = await store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 1_000,
  });
  assert.equal(repeated.acquired, true);
  assert.equal(repeated.lease.fencingToken, 2);
  assert.equal(
    (
      await store.renew({
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: first.lease.fencingToken,
        ttlMs: 1_000,
      })
    ).renewed,
    false
  );
});

test("an expired lease is taken over with a higher fencing token", async () => {
  const clock = createStore();
  const first = await clock.store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 100,
  });
  clock.advance(100);
  const second = await clock.store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_b",
    ttlMs: 100,
  });
  assert.equal(second.acquired, true);
  assert.equal(second.lease.ownerId, "runtime_b");
  assert.equal(
    second.lease.fencingToken,
    first.lease.fencingToken + 1
  );

  const staleRenew = await clock.store.renew({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    fencingToken: first.lease.fencingToken,
    ttlMs: 100,
  });
  assert.equal(staleRenew.renewed, false);

  assert.equal(
    (
      await clock.store.release({
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: first.lease.fencingToken,
      })
    ).released,
    false
  );
  assert.equal(
    (
      await clock.store.release({
        sessionId: "ses_1",
        ownerId: "runtime_b",
        fencingToken: second.lease.fencingToken,
      })
    ).released,
    true
  );
  const third = await clock.store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 100,
  });
  assert.equal(third.acquired, true);
  assert.equal(
    third.lease.fencingToken,
    second.lease.fencingToken + 1
  );
});

test("renew requires the matching owner and fencing token", async () => {
  const clock = createStore();
  const acquired = await clock.store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 100,
  });
  clock.advance(50);
  const renewed = await clock.store.renew({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    fencingToken: acquired.lease.fencingToken,
    ttlMs: 100,
  });
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.lease?.expiresAt, 1_150);

  assert.equal(
    (
      await clock.store.renew({
        sessionId: "ses_1",
        ownerId: "runtime_b",
        fencingToken: acquired.lease.fencingToken,
        ttlMs: 100,
      })
    ).renewed,
    false
  );
  assert.equal(
    (
      await clock.store.renew({
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: 99,
        ttlMs: 100,
      })
    ).renewed,
    false
  );

  clock.advance(100);
  assert.equal(
    (
      await clock.store.renew({
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: acquired.lease.fencingToken,
        ttlMs: 100,
      })
    ).renewed,
    false
  );
});

test("withFence serializes the write against a takeover", async () => {
  const clock = createStore();
  const first = await clock.store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 100,
  });
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taskDone = false;
  let enteredFence: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredFence = resolve;
  });
  const fenced = clock.store.withFence(
    {
      sessionId: "ses_1",
      ownerId: "runtime_a",
      fencingToken: first.lease.fencingToken,
      ttlMs: 100,
    },
    async () => {
      enteredFence?.();
      await gate;
      taskDone = true;
    }
  );
  await entered;
  clock.advance(200);
  let acquired: Awaited<
    ReturnType<typeof clock.store.acquire>
  > | undefined;
  const takeover = clock.store
    .acquire({
      sessionId: "ses_1",
      ownerId: "runtime_b",
      ttlMs: 100,
    })
    .then((result) => {
      acquired = result;
      return result;
    });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(acquired, undefined);

  release?.();
  await fenced;
  const result = await takeover;
  assert.equal(taskDone, true);
  assert.equal(result.acquired, true);
  assert.equal(result.lease.ownerId, "runtime_b");
  assert.equal(
    result.lease.fencingToken,
    first.lease.fencingToken + 1
  );
  await assert.rejects(
    clock.store.withFence(
      {
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: first.lease.fencingToken,
        ttlMs: 100,
      },
      async () => undefined
    ),
    (error: unknown) => {
      assert.ok(error instanceof SessionLeaseError);
      assert.equal(error.code, "lease_lost");
      return true;
    }
  );
});

test("withFence rejects an expired lease", async () => {
  const clock = createStore();
  const acquired = await clock.store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 100,
  });
  clock.advance(100);
  await assert.rejects(
    clock.store.withFence(
      {
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: acquired.lease.fencingToken,
        ttlMs: 100,
      },
      async () => undefined
    ),
    (error: unknown) => {
      assert.ok(error instanceof SessionLeaseError);
      assert.equal(error.code, "lease_expired");
      return true;
    }
  );
});

test("release is idempotent and never releases another owner's lease", async () => {
  const { store } = createStore();
  const acquired = await store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 1_000,
  });
  assert.equal(
    (
      await store.release({
        sessionId: "ses_1",
        ownerId: "runtime_b",
        fencingToken: acquired.lease.fencingToken,
      })
    ).released,
    false
  );
  assert.equal(
    (
      await store.release({
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: acquired.lease.fencingToken,
      })
    ).released,
    true
  );
  assert.equal(
    (
      await store.release({
        sessionId: "ses_1",
        ownerId: "runtime_a",
        fencingToken: acquired.lease.fencingToken,
      })
    ).released,
    true
  );
  assert.equal(await store.inspect("ses_1"), null);
});

test("concurrent acquires have exactly one winner", async () => {
  const { store } = createStore();
  const results = await Promise.all([
    store.acquire({
      sessionId: "ses_1",
      ownerId: "runtime_a",
      ttlMs: 1_000,
    }),
    store.acquire({
      sessionId: "ses_1",
      ownerId: "runtime_b",
      ttlMs: 1_000,
    }),
  ]);
  assert.equal(
    results.filter((result) => result.acquired).length,
    1
  );
  assert.equal(
    (await store.inspect("ses_1"))?.ownerId,
    results.find((result) => result.acquired)?.lease.ownerId
  );
});

test("generated owner ids are unique per Runtime", () => {
  const first = createSessionLeaseOwnerId();
  const second = createSessionLeaseOwnerId();
  assert.match(first, /^runtime_/);
  assert.notEqual(first, second);
});

test("lease store options and missing renewal are validated", async () => {
  assert.throws(
    () => createInMemorySessionLeaseStore(null as never),
    isInvalidInput
  );
  assert.throws(
    () =>
      createInMemorySessionLeaseStore({
        clock: "not a function",
      } as never),
    isInvalidInput
  );
  const { store } = createStore();
  assert.deepEqual(
    await store.renew({
      sessionId: "ses_missing",
      ownerId: "runtime_a",
      fencingToken: 1,
      ttlMs: 10,
    }),
    { renewed: false, reason: "lease does not exist" }
  );
});

test("lease inputs are validated and clear removes state", async () => {
  const { store } = createStore();
  await expectInvalidInput(
    store.acquire({ sessionId: "", ownerId: "a", ttlMs: 1 })
  );
  await expectInvalidInput(
    store.acquire({ sessionId: "s", ownerId: "", ttlMs: 1 })
  );
  await expectInvalidInput(
    store.acquire({ sessionId: "s", ownerId: "a", ttlMs: 0 })
  );
  await expectInvalidInput(
    store.renew({
      sessionId: "s",
      ownerId: "a",
      fencingToken: 0,
      ttlMs: 1,
    })
  );
  await expectInvalidInput(
    store.release({
      sessionId: "s",
      ownerId: "a",
      fencingToken: 0,
    })
  );
  await expectInvalidInput(store.inspect(""));
  await expectInvalidInput(
    store.withFence(
      {
        sessionId: "s",
        ownerId: "a",
        fencingToken: 1,
        ttlMs: 1,
      },
      null as never
    )
  );

  await store.acquire({
    sessionId: "ses_1",
    ownerId: "runtime_a",
    ttlMs: 1_000,
  });
  await store.clear?.();
  assert.equal(await store.inspect("ses_1"), null);
});

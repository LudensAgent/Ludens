import assert from "node:assert/strict";
import test from "node:test";

import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import {
  createInMemorySessionLeaseStore,
  SessionLeaseError,
  type SessionLeaseFenceInput,
} from "@ludensagent/core/session/lease.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import {
  createFakeProvider,
  textResponse,
} from "../agent/helpers.ts";
import {
  createRuntimeHarness,
  expectRuntimeError,
  runtimePrompts,
} from "./helpers.ts";

async function flushMicrotasks(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await Promise.resolve();
  }
}

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

test("a second Runtime cannot compose an owned Session", async (t) => {
  const store = createInMemorySessionLeaseStore();
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { lease: { store } }
  );
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeB.shutdown());
  const session = await runtimeA.createSession({
    worldSessionId: "world_lease_owner",
  });

  await assert.rejects(
    runtimeB.restoreSession(session.id),
    expectRuntimeError("session_busy", "owned by another runtime")
  );

  await runtimeA.shutdown();
  assert.equal(await store.inspect(session.id), null);
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, true);
  await runtimeB.closeSession(session.id);
});

test("an expired lease is taken over and the old runtime cannot write", async (t) => {
  let now = 1_000;
  const clock = () => now;
  const store = createInMemorySessionLeaseStore({ clock });
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { clock, lease: { store, ttlMs: 100 } }
  );
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeA.shutdown());
  t.after(() => runtimeB.shutdown());

  const session = await runtimeA.createSession({
    worldSessionId: "world_lease_expiry",
  });
  now += 200;
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, true);

  await assert.rejects(
    runtimeA.run({
      trigger: { type: "user_input", content: "stale write" },
    }),
    expectRuntimeError("lease_lost", "old runtime write")
  );
  await runtimeB.closeSession(session.id);
});

test("an expired lease without a new owner blocks writes", async (t) => {
  let now = 1_000;
  const clock = () => now;
  const store = createInMemorySessionLeaseStore({ clock });
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { clock, lease: { store, ttlMs: 100 } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await runtime.createSession({
    worldSessionId: "world_lease_expired_owner",
  });
  now += 200;
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "expired" },
    }),
    expectRuntimeError("lease_lost", "expired lease")
  );
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "after loss" },
    }),
    expectRuntimeError("lease_lost", "lost lease")
  );
});

test("a near-expiry write renews the lease", async (t) => {
  let now = 1_000;
  const clock = () => now;
  const store = createInMemorySessionLeaseStore({ clock });
  const harness = await createRuntimeHarness(
    createFakeProvider([textResponse("renewed")]),
    profiles,
    { clock, lease: { store, ttlMs: 1_000 } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_lease_renew",
  });
  now += 600;
  await runtime.run({
    trigger: { type: "user_input", content: "renew" },
  });
  assert.equal(
    (await store.inspect(session.id))?.expiresAt,
    2_600
  );
  await runtime.closeSession(session.id);
});

test("a release store failure is reported without hiding close success", async (t) => {
  const base = createInMemorySessionLeaseStore();
  const store = {
    acquire: base.acquire.bind(base),
    withFence: base.withFence.bind(base),
    renew: base.renew.bind(base),
    inspect: base.inspect.bind(base),
    async release() {
      throw new Error("release down");
    },
  };
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { lease: { store } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_lease_release_failure",
  });
  await assert.rejects(
    runtime.closeSession(session.id),
    expectRuntimeError("storage_unavailable", "release failure")
  );
  assert.equal(
    (await harness.storage.read((stores) =>
      stores.sessions.get(session.id)
    ))?.status,
    "closed"
  );
});

test("the renewal timer extends the lease", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_000;
  const clock = () => now;
  const store = createInMemorySessionLeaseStore({ clock });
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { clock, lease: { store, ttlMs: 1_000 } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_lease_timer",
  });
  now = 1_600;
  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(
    (await store.inspect(session.id))?.expiresAt,
    2_600
  );
  await runtime.closeSession(session.id);
  await runtime.shutdown();
  t.mock.timers.reset();
});

test("a renewal store failure marks the lease lost", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_000;
  const clock = () => now;
  const base = createInMemorySessionLeaseStore({ clock });
  let renewCalls = 0;
  const store = {
    acquire: base.acquire.bind(base),
    withFence: base.withFence.bind(base),
    inspect: base.inspect.bind(base),
    release: base.release.bind(base),
    async renew(input: Parameters<typeof base.renew>[0]) {
      renewCalls += 1;
      throw new Error("renew down");
    },
  };
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { clock, lease: { store, ttlMs: 1_000 } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_lease_renew_failure",
  });
  now = 1_600;
  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(renewCalls, 1);
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "after renew failure" },
    }),
    expectRuntimeError("lease_lost", "renew failure")
  );
  await runtime.shutdown();
  t.mock.timers.reset();
});

test("a renewal after takeover reports the lost lease", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_000;
  const clock = () => now;
  const base = createInMemorySessionLeaseStore({ clock });
  let renewCalls = 0;
  const store = {
    acquire: base.acquire.bind(base),
    withFence: base.withFence.bind(base),
    inspect: base.inspect.bind(base),
    release: base.release.bind(base),
    async renew(input: Parameters<typeof base.renew>[0]) {
      renewCalls += 1;
      return base.renew(input);
    },
  };
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { clock, lease: { store, ttlMs: 1_000 } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_lease_renew_takeover",
  });
  now = 2_500;
  const takeover = await base.acquire({
    sessionId: session.id,
    ownerId: "runtime_b",
    ttlMs: 1_000,
  });
  assert.equal(takeover.acquired, true);
  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(renewCalls, 1);
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "after takeover" },
    }),
    expectRuntimeError("lease_lost", "takeover")
  );
  await runtime.shutdown();
  t.mock.timers.reset();
});

test("a rejected lease release is reported", async (t) => {
  const base = createInMemorySessionLeaseStore();
  const store = {
    acquire: base.acquire.bind(base),
    withFence: base.withFence.bind(base),
    renew: base.renew.bind(base),
    inspect: base.inspect.bind(base),
    async release() {
      return {
        released: false,
        reason: "another runtime owns it",
      };
    },
  };
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { lease: { store } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_lease_release_rejected",
  });
  await assert.rejects(
    runtime.closeSession(session.id),
    expectRuntimeError("lease_lost", "release rejection")
  );
});

test("a lease store acquisition failure fails creation closed", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    {
      lease: {
        store: {
          async acquire() {
            throw new Error("lease down");
          },
          async withFence() {
            throw new Error("unused");
          },
          async renew() {
            return { renewed: false };
          },
          async release() {
            return { released: true };
          },
          async inspect() {
            return null;
          },
        },
      },
    }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({
      worldSessionId: "world_lease_down",
    }),
    expectRuntimeError("storage_unavailable", "lease down")
  );
  const existing = await harness.storage.read((stores) =>
    stores.sessions.findByWorldSession("world_lease_down")
  );
  assert.equal(existing, null);
});

test("a lease store fence failure fails writes closed", async (t) => {
  const base = createInMemorySessionLeaseStore();
  let fail = false;
  const store = {
    acquire: base.acquire.bind(base),
    renew: base.renew.bind(base),
    release: base.release.bind(base),
    inspect: base.inspect.bind(base),
    async withFence<T>(
      input: SessionLeaseFenceInput,
      task: () => Promise<T>
    ): Promise<T> {
      if (fail) {
        throw new SessionLeaseError(
          "lease_store_unavailable",
          "lease store unavailable"
        );
      }
      return base.withFence(input, task);
    },
  };
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { lease: { store } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await runtime.createSession({
    worldSessionId: "world_lease_inspect_failure",
  });
  fail = true;
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "write" },
    }),
    expectRuntimeError("storage_unavailable", "lease store unavailable")
  );
});

test("a lease takeover waits for an in-flight Session write", async (t) => {
  let now = 1_000;
  const clock = () => now;
  const baseStore = createInMemorySessionLeaseStore({ clock });
  let acquireCalls = 0;
  let acquireEntered: (() => void) | undefined;
  const enteredAcquire = new Promise<void>((resolve) => {
    acquireEntered = resolve;
  });
  const store = {
    ...baseStore,
    acquire(input: Parameters<typeof baseStore.acquire>[0]) {
      acquireCalls += 1;
      if (acquireCalls === 2) {
        acquireEntered?.();
      }
      return baseStore.acquire(input);
    },
  };
  const base = createInMemorySessionStorage();
  await base.init();
  let gateNextWrite = false;
  let enteredWrite: (() => void) | undefined;
  const entered = new Promise<void>((resolve) => {
    enteredWrite = resolve;
  });
  let releaseWrite: (() => void) | undefined;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const storage: SessionStorage = {
    ...base,
    async transaction(sessionId, task) {
      if (gateNextWrite) {
        gateNextWrite = false;
        enteredWrite?.();
        await writeGate;
      }
      return base.transaction(sessionId, task);
    },
  };
  const options = {
    model: createFakeProvider([textResponse("noted")]),
    storage,
    prompts: runtimePrompts,
    profiles,
    clock,
    lease: { store, ttlMs: 100 },
  };
  const runtimeA = createMindRuntimeInst(options);
  const runtimeB = createMindRuntimeInst({
    ...options,
    model: createFakeProvider([]),
  });
  try {
    const session = await runtimeA.createSession({
      worldSessionId: "world_lease_inflight_write",
    });
    gateNextWrite = true;
    const write = runtimeA.publishEvent({
      signal: {
        id: "evt_lease_write",
        sessionId: session.id,
        gameId: "game_1",
        source: "adapter_1",
        category: "world",
        type: "entity_spotted",
        urgency: "high",
        summary: "A wolf is visible.",
        timestamp: 1_000,
        payload: {},
        evidence: { source: "direct_observation" },
      },
    });
    await entered;

    now += 200;
    let restoredReady: boolean | undefined;
    const restore = runtimeB
      .restoreSession(session.id)
      .then((result) => {
        restoredReady = result.ready;
        return result;
      });
    await enteredAcquire;
    await Promise.resolve();
    assert.equal(
      restoredReady,
      undefined,
      "takeover must wait for the in-flight write"
    );

    releaseWrite?.();
    await write;
    const restored = await restore;
    assert.equal(restored.ready, true);
    await assert.rejects(
      runtimeA.run({
        trigger: { type: "user_input", content: "after takeover" },
      }),
      expectRuntimeError("lease_lost", "old runtime is fenced")
    );
    await runtimeB.closeSession(session.id);
  } finally {
    releaseWrite?.();
    await runtimeA.shutdown().catch(() => undefined);
    await runtimeB.shutdown().catch(() => undefined);
    await base.close();
  }
});

test("different Sessions can be owned concurrently", async (t) => {
  const store = createInMemorySessionLeaseStore();
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { lease: { store } }
  );
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeA.shutdown());
  t.after(() => runtimeB.shutdown());

  const first = await runtimeA.createSession({
    worldSessionId: "world_lease_first",
  });
  const second = await runtimeB.createSession({
    worldSessionId: "world_lease_second",
  });
  assert.notEqual(first.id, second.id);
  const firstLease = await store.inspect(first.id);
  const secondLease = await store.inspect(second.id);
  assert.equal(firstLease?.ownerId === undefined, false);
  assert.equal(secondLease?.ownerId === undefined, false);
  assert.notEqual(firstLease?.ownerId, secondLease?.ownerId);
  await runtimeA.closeSession(first.id);
  await runtimeB.closeSession(second.id);
});

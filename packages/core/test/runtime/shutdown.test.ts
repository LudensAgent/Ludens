import assert from "node:assert/strict";
import test from "node:test";

import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type { ResourceBinding } from "@ludensagent/core/extensions/types.ts";
import { createHookManager } from "@ludensagent/core/hooks/manager.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { createInMemorySessionLeaseStore } from "@ludensagent/core/session/lease.ts";
import {
  createFakeProvider,
  textResponse,
} from "../agent/helpers.ts";
import {
  createRuntimeHarness,
  expectRuntimeError,
  readSessionRecords,
  waitFor,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

const binding: ResourceBinding = {
  adapterId: "adapter_a",
  worldKey: "world_1",
  executionBindingKey: "exec_binding_1",
};

function minimalAdapter(
  shutdown?: () => Promise<void>
): GameAdapterPort {
  return {
    manifest: {
      adapterId: "adapter_a",
      gameId: "game_1",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: [],
    },
    getResourceProviders: () => [],
    ...(shutdown === undefined ? {} : { shutdown }),
  };
}

test("shutdown returns a structured completed report", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_shutdown_ok",
  });
  const [report, concurrent] = await Promise.all([
    runtime.shutdown(),
    runtime.shutdown(),
  ]);
  assert.equal(concurrent, report);
  assert.equal(report.status, "completed");
  assert.equal(report.retryable, false);
  assert.deepEqual(report.activeRuns, []);
  assert.deepEqual(report.activeExecutions, []);
  assert.deepEqual(report.pendingNotices, []);
  assert.equal(report.completedAt !== undefined, true);
  const names = report.completed.map((item) => item.name);
  for (const name of [
    "admission",
    "run_drain",
    "delivery_drain",
    "event_manager",
    "hooks",
    "lease",
  ]) {
    assert.ok(names.includes(name), name);
  }
  // The lease was released, so another Runtime may compose the Session.
  const other = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  const restored = await other.restoreSession(session.id);
  assert.equal(restored.ready, true);
  await other.shutdown();
});

test("a shutdown deadline reports an active Run as pending", async (t) => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const provider = createFakeProvider([
    () => gate.then(() => textResponse("done")),
  ]);
  let now = 1_000;
  const clock = () => now;
  const harness = await createRuntimeHarness(provider, profiles, {
    clock,
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_shutdown_deadline",
  });
  const controller = new AbortController();
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
    signal: controller.signal,
  });
  await waitFor(
    () => provider.requests.length === 1,
    "active Run model call"
  );
  const runId = (await runtime.getSessionStatus(session.id))
    .activeRun?.runId;
  assert.ok(runId);

  const report = await runtime.shutdown({
    timeoutMs: 1,
    runPolicy: "wait",
  });
  assert.equal(report.status, "timed_out");
  assert.equal(report.retryable, true);
  assert.ok(
    report.pending.some((item) => item.name === "run_drain")
  );
  assert.deepEqual(report.activeRuns, [runId]);
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.runs[0]?.status, "running");

  controller.abort();
  await running;
  release?.();
  const retry = await runtime.shutdown({
    timeoutMs: 1_000,
    runPolicy: "abort",
  });
  assert.equal(retry.status, "completed");
  assert.deepEqual(retry.activeRuns, []);
});

test("a cleanup failure is reported, retried, and then idempotent", async (t) => {
  let shutdowns = 0;
  let failFirst = true;
  const adapter = minimalAdapter(async () => {
    shutdowns += 1;
    if (failFirst) {
      failFirst = false;
      throw new Error("adapter cleanup failed");
    }
  });
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { adapter: { adapter, binding, principalKey: "user_1" } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({
    worldSessionId: "world_shutdown_retry",
  });

  const first = await runtime.shutdown();
  assert.equal(first.status, "completed_with_errors");
  assert.equal(first.retryable, true);
  assert.equal(
    first.failed.some((failure) => failure.name === "adapter"),
    true
  );
  assert.equal(
    first.pending.some((item) => item.name === "lease"),
    true
  );
  assert.equal(
    first.completed.some((item) => item.name === "lease"),
    false
  );
  assert.equal(shutdowns, 1);

  const second = await runtime.shutdown();
  assert.equal(second.status, "completed");
  assert.equal(second.failed.length, 0);
  assert.equal(
    second.completed.some((item) => item.name === "adapter"),
    true
  );
  assert.equal(
    second.completed.some((item) => item.name === "lease"),
    true
  );
  assert.equal(shutdowns, 2);

  const third = await runtime.shutdown();
  assert.equal(third, second);
  assert.equal(shutdowns, 2);
});

test("a shutdown lease release failure is reported and retried", async (t) => {
  const base = createInMemorySessionLeaseStore();
  let releaseCalls = 0;
  let fail = true;
  const store = {
    acquire: base.acquire.bind(base),
    withFence: base.withFence.bind(base),
    renew: base.renew.bind(base),
    inspect: base.inspect.bind(base),
    async release(input: Parameters<typeof base.release>[0]) {
      releaseCalls += 1;
      if (fail) {
        fail = false;
        throw new Error("release down");
      }
      return base.release(input);
    },
  };
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { lease: { store } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({
    worldSessionId: "world_shutdown_lease_retry",
  });

  const first = await runtime.shutdown();
  assert.equal(first.status, "completed_with_errors");
  assert.equal(
    first.failed.some((failure) => failure.name === "lease"),
    true
  );
  assert.equal(releaseCalls, 1);

  const second = await runtime.shutdown();
  assert.equal(second.status, "completed");
  assert.equal(second.failed.length, 0);
  assert.equal(releaseCalls, 2);
});

test("a timed-out Run shutdown stops lease renewal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 1_000;
  const clock = () => now;
  const base = createInMemorySessionLeaseStore({ clock });
  let renews = 0;
  let resolveRenew: (() => void) | undefined;
  const store = {
    acquire: base.acquire.bind(base),
    withFence: base.withFence.bind(base),
    inspect: base.inspect.bind(base),
    release: base.release.bind(base),
    renew(input: Parameters<typeof base.renew>[0]) {
      renews += 1;
      return new Promise<Awaited<
        ReturnType<typeof base.renew>
      >>((resolve, reject) => {
        resolveRenew = () => {
          base.renew(input).then(resolve, reject);
        };
      });
    },
  };
  const provider = createFakeProvider([
    () =>
      new Promise<never>(() => {
        // Wait for the caller abort; the model never responds.
      }),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    clock,
    lease: { store, ttlMs: 3_000 },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({
    worldSessionId: "world_shutdown_stop_renewal",
  });
  const controller = new AbortController();
  const running = runtime.run({
    trigger: { type: "user_input", content: "slow" },
    signal: controller.signal,
  });
  for (
    let attempt = 0;
    attempt < 100 && provider.requests.length === 0;
    attempt += 1
  ) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(provider.requests.length, 1);

  // Fire the renewal timer so a renewal is in flight when shutdown times out.
  t.mock.timers.tick(1_000);
  assert.equal(renews, 1);
  const shutdownPromise = runtime.shutdown({
    timeoutMs: 1,
    runPolicy: "wait",
  });
  t.mock.timers.tick(1);
  const report = await shutdownPromise;
  assert.equal(report.status, "timed_out");

  // A late renewal result must not reschedule renewal after retention.
  resolveRenew?.();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await Promise.resolve();
  }
  t.mock.timers.tick(3_000);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await Promise.resolve();
  }
  assert.equal(renews, 1);

  controller.abort();
  await running;
  const retry = await runtime.shutdown({
    timeoutMs: 1_000,
    runPolicy: "abort",
  });
  assert.equal(retry.status, "completed");
  t.mock.timers.reset();
});

test("a hung adapter cleanup returns timed_out and retains ownership", async (t) => {
  const adapter = minimalAdapter(
    () => new Promise<void>(() => undefined)
  );
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { adapter: { adapter, binding, principalKey: "user_1" } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({
    worldSessionId: "world_shutdown_hung_adapter",
  });

  const report = await runtime.shutdown({ timeoutMs: 20 });
  assert.equal(report.status, "timed_out");
  assert.equal(report.retryable, true);
  assert.ok(
    report.pending.some((item) => item.name === "adapter")
  );
  assert.ok(
    report.pending.some((item) => item.name === "composition")
  );
  assert.ok(
    report.pending.some((item) => item.name === "lease")
  );
  assert.equal(
    report.completed.some((item) => item.name === "lease"),
    false
  );
});

test("a shutdown retry waits for in-flight adapter cleanup", async (t) => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const adapter = minimalAdapter(async () => {
    calls += 1;
    await gate;
  });
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { adapter: { adapter, binding, principalKey: "user_1" } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({
    worldSessionId: "world_shutdown_inflight_adapter",
  });

  const first = await runtime.shutdown({ timeoutMs: 20 });
  assert.equal(first.status, "timed_out");
  assert.equal(first.retryable, true);
  assert.equal(calls, 1);
  assert.ok(
    first.pending.some((item) => item.name === "adapter")
  );

  const retry = runtime.shutdown({ timeoutMs: 1_000 });
  release?.();
  const second = await retry;
  assert.equal(second.status, "completed");
  // A second adapter shutdown call anywhere before completion would raise this.
  assert.equal(calls, 1);
  assert.equal(
    second.completed.some((item) => item.name === "adapter"),
    true
  );
  await runtime.shutdown();
});

test("caller-owned hooks and storage are not disposed", async (t) => {
  const hooks = createHookManager();
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { observability: { hooks } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_shutdown_borrowed",
  });
  const report = await runtime.shutdown();
  assert.equal(report.status, "completed");
  // The runtime does not own the caller's HookManager.
  hooks.register({
    id: "after-shutdown",
    events: ["session:ready"],
    timeoutMs: 1_000,
    async handle() {
      return undefined;
    },
  });
  const stored = await harness.storage.read((stores) =>
    stores.sessions.get(session.id)
  );
  assert.equal(stored?.status, "active");
});

test("shutdown options are validated", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  await assert.rejects(
    runtime.shutdown({ timeoutMs: 0 }),
    expectRuntimeError("invalid_input", "timeout")
  );
  await assert.rejects(
    runtime.shutdown({ deadlineAt: Number.NaN }),
    expectRuntimeError("invalid_input", "deadline")
  );
  await assert.rejects(
    runtime.shutdown({ runPolicy: "stop" as never }),
    expectRuntimeError("invalid_input", "run policy")
  );
  await runtime.shutdown();
});

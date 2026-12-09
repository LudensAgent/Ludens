import assert from "node:assert/strict";
import test from "node:test";

import type { ContextPromptSource } from "@ludensagent/core/context/types.ts";
import { createHookManager } from "@ludensagent/core/hooks/manager.ts";
import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import { createDefaultModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import { createInMemoryReasoningRequestStore } from "@ludensagent/core/reasoning/pending-requests.ts";
import {
  createMindRuntimeInst,
  isMindRuntimeError,
} from "@ludensagent/core/runtime/index.ts";
import type { MindRuntimeErrorCode } from "@ludensagent/core/runtime/errors.ts";
import type { MindRuntimeInstOptions } from "@ludensagent/core/runtime/types.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import {
  createInMemorySessionStorage,
} from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import { createFakeProvider } from "../agent/helpers.ts";
import { createClock } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

const prompts: ContextPromptSource = {
  systemPrompt: () => "SYSTEM",
  runtimeInstructions: () => "",
};

interface Harness {
  storage: SessionStorage;
  options: MindRuntimeInstOptions;
  cleanup(): Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const storage = createInMemorySessionStorage();
  await storage.init();
  return {
    storage,
    options: {
      model: createFakeProvider([]),
      storage,
      prompts,
      profiles,
      clock: createClock(),
    },
    cleanup: async () => {
      await storage.close();
    },
  };
}

function expectRuntimeError(
  code: MindRuntimeErrorCode,
  label: string
): (error: unknown) => true {
  return (error: unknown) => {
    assert.ok(isMindRuntimeError(error), label);
    assert.equal(error.code, code, label);
    return true;
  };
}

test("factory rejects invalid configuration before creating state", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const duplicateInitialTool = testTool({ name: "test__one" });

  const cases: Array<{ name: string; options: unknown }> = [
    { name: "options is not an object", options: null },
    {
      name: "missing model provider",
      options: { ...harness.options, model: undefined },
    },
    {
      name: "model provider without an id",
      options: {
        ...harness.options,
        model: { generate: async () => ({}) },
      },
    },
    {
      name: "storage without transaction",
      options: { ...harness.options, storage: { init: async () => {} } },
    },
    {
      name: "prompts without runtimeInstructions",
      options: { ...harness.options, prompts: { systemPrompt: () => "s" } },
    },
    {
      name: "missing profiles",
      options: { ...harness.options, profiles: undefined },
    },
    {
      name: "invalid profiles",
      options: {
        ...harness.options,
        profiles: { fast: {}, deliberate: {} },
      },
    },
    {
      name: "clock is not a function",
      options: { ...harness.options, clock: 1 },
    },
    {
      name: "generateId is not a function",
      options: { ...harness.options, generateId: 1 },
    },
    {
      name: "owned hook options conflict with a supplied hook manager",
      options: {
        ...harness.options,
        observability: {
          hooks: createHookManager(),
          hookOptions: {},
        },
      },
    },
    {
      name: "owned metrics options conflict with a supplied collector",
      options: {
        ...harness.options,
        observability: {
          metrics: { record() {}, snapshot() {}, reset() {} },
          metricsOptions: {},
        },
      },
    },
    {
      name: "tools is not an object",
      options: { ...harness.options, tools: 1 },
    },
    {
      name: "initial tools is not an array",
      options: { ...harness.options, tools: { initial: {} } },
    },
    {
      name: "tool timeout is not positive",
      options: {
        ...harness.options,
        tools: { defaultTimeoutMs: 0 },
      },
    },
    {
      name: "tool access policy is not an object",
      options: {
        ...harness.options,
        tools: { accessPolicy: 1 },
      },
    },
    {
      name: "initial tools contain a duplicate",
      options: {
        ...harness.options,
        tools: {
          initial: [duplicateInitialTool, duplicateInitialTool],
        },
      },
    },
    {
      name: "initial tools conflict with a runtime system tool",
      options: {
        ...harness.options,
        tools: {
          initial: [testTool({ name: "reasoning__request_mode" })],
        },
      },
    },
    {
      name: "context is not an object",
      options: { ...harness.options, context: 1 },
    },
    {
      name: "context ports is not an object",
      options: {
        ...harness.options,
        context: { ports: 1 },
      },
    },
    {
      name: "reasoning is not an object",
      options: { ...harness.options, reasoning: 1 },
    },
    {
      name: "reasoning policy is invalid",
      options: {
        ...harness.options,
        reasoning: { policy: {} },
      },
    },
    {
      name: "pending store is invalid",
      options: {
        ...harness.options,
        reasoning: { pendingStore: {} },
      },
    },
    {
      name: "request rate limit is not an object",
      options: {
        ...harness.options,
        reasoning: { requestRateLimit: 1 },
      },
    },
    {
      name: "request rate limit values are invalid",
      options: {
        ...harness.options,
        reasoning: { requestRateLimit: { cooldownMs: -1 } },
      },
    },
    {
      name: "observability is not an object",
      options: { ...harness.options, observability: 1 },
    },
    ...[
      "memory",
      "knowledge",
      "worldState",
      "spatial",
      "cognitive",
      "capability",
    ].map(
      (source) => ({
        name: `${source} port without required methods`,
        options: {
          ...harness.options,
          context: { ports: { [source]: {} } },
        },
      })
    ),
    ...["knowledge", "capability"].map((source) => ({
      name: `${source} port read is not a function`,
      options: {
        ...harness.options,
        context: {
          ports: {
            [source]: {
              search: async () => ({ entries: [], references: [] }),
              read: 1,
            },
          },
        },
      },
    })),
    {
      name: "events is not an object",
      options: { ...harness.options, events: 1 },
    },
    {
      name: "event sources is not an array",
      options: { ...harness.options, events: { sources: {} } },
    },
    {
      name: "event source is invalid",
      options: {
        ...harness.options,
        events: {
          sources: [
            { source: {}, normalizer: { normalize() {} } },
          ],
        },
      },
    },
    {
      name: "event normalizer is invalid",
      options: {
        ...harness.options,
        events: {
          sources: [{ source: { subscribe() {} }, normalizer: {} }],
        },
      },
    },
    {
      name: "max events per process is not positive",
      options: {
        ...harness.options,
        events: { maxEventsPerProcess: 0 },
      },
    },
    {
      name: "wakeup rate limit is not an object",
      options: {
        ...harness.options,
        events: { wakeupRateLimit: 1 },
      },
    },
    {
      name: "wakeup window is invalid",
      options: {
        ...harness.options,
        events: {
          wakeupRateLimit: { windowMs: 0, maxWakeups: 1 },
        },
      },
    },
    {
      name: "wakeup max is invalid",
      options: {
        ...harness.options,
        events: {
          wakeupRateLimit: { windowMs: 1_000, maxWakeups: -1 },
        },
      },
    },
    {
      name: "event error sink is invalid",
      options: {
        ...harness.options,
        events: { onError: 1 },
      },
    },
    {
      name: "state snapshot is not an object",
      options: { ...harness.options, stateSnapshot: 1 },
    },
    {
      name: "state snapshot online is not a function",
      options: { ...harness.options, stateSnapshot: { online: true } },
    },
    {
      name: "state snapshot declaration is not an object",
      options: {
        ...harness.options,
        stateSnapshot: { declaration: [] },
      },
    },
    {
      name: "state snapshot self subject kind is unsupported",
      options: {
        ...harness.options,
        stateSnapshot: {
          declaration: { selfSubject: { kind: "player", id: "x" } },
        },
      },
    },
    {
      name: "state snapshot self subject id is empty",
      options: {
        ...harness.options,
        stateSnapshot: {
          declaration: { selfSubject: { kind: "object", id: "" } },
        },
      },
    },
    {
      name: "state snapshot field is unknown",
      options: {
        ...harness.options,
        stateSnapshot: { declaration: { fields: { mood: "self.mood" } } },
      },
    },
    {
      name: "state snapshot field property is empty",
      options: {
        ...harness.options,
        stateSnapshot: { declaration: { fields: { position: "" } } },
      },
    },
    {
      name: "state snapshot declaration key is unknown",
      options: {
        ...harness.options,
        stateSnapshot: { declaration: { extra: true } },
      },
    },
  ];

  for (const item of cases) {
    assert.throws(
      () => createMindRuntimeInst(item.options as never),
      expectRuntimeError("invalid_configuration", item.name),
      item.name
    );
  }
});

test("invalid Hook or Metrics options are reported as configuration errors", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);

  assert.throws(
    () =>
      createMindRuntimeInst({
        ...harness.options,
        observability: {
          hookOptions: { maxQueuedEvents: 0 },
        },
      }),
    expectRuntimeError("invalid_configuration", "invalid hook options")
  );
  assert.throws(
    () =>
      createMindRuntimeInst({
        ...harness.options,
        observability: {
          metricsOptions: { maxDedupeKeys: 0 },
        },
      }),
    expectRuntimeError("invalid_configuration", "invalid metrics options")
  );
});

test("composition options are accepted and wired into owned state", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);

  class AllPorts {
    async search() {
      return { entries: [], references: [] };
    }
    async read() {
      return null;
    }
    async getCurrentState() {
      return { entries: [], references: [] };
    }
    async overview() {
      return { entries: [], references: [] };
    }
    async query() {
      return { entries: [], references: [] };
    }
  }
  class ClassPolicy {
    async check() {
      return { allowed: true as const };
    }
  }
  class ClassPrompts {
    systemPrompt() {
      return "SYSTEM";
    }
    runtimeInstructions() {
      return "";
    }
  }

  const ports = new AllPorts();
  let issued = 0;
  const runtime = createMindRuntimeInst({
    ...harness.options,
    prompts: new ClassPrompts(),
    tools: {
      initial: [testTool({ name: "test__initial" })],
      accessPolicy: new ClassPolicy(),
      defaultTimeoutMs: 1_000,
    },
    context: {
      ports: {
        memory: ports,
        knowledge: ports,
        worldState: ports,
        spatial: ports,
        cognitive: ports,
        capability: ports,
      },
    },
    reasoning: {
      policy: createDefaultModePolicy(),
      pendingStore: createInMemoryReasoningRequestStore(),
      requestRateLimit: { cooldownMs: 0 },
    },
    observability: {
      hooks: createHookManager(),
      metrics: createMetricsCollector(),
    },
    clock: () => 1_000,
    generateId: (prefix) => {
      issued += 1;
      return `${prefix}_${issued}`;
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_options",
  });
  assert.equal(session.id, "ses_1");
  await runtime.closeSession(session.id);
});

test("partial Context ports without optional reads are accepted", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    context: {
      ports: {
        memory: {
          async search() {
            return { entries: [], references: [] };
          },
        },
        knowledge: {
          async search() {
            return { entries: [], references: [] };
          },
        },
        capability: {
          async search() {
            return { entries: [], references: [] };
          },
        },
      },
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_partial_ports",
  });
  await runtime.closeSession(session.id);
});

test("session status reflects a persisted reasoning mode", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_mode",
  });
  let ids = 0;
  const external = createSessionManager({
    storage: harness.storage,
    clock: createClock(),
    generateId: (prefix) => `${prefix}_external_${++ids}`,
  });
  await external.restore(session.id);
  await external.setReasoningMode(session.id, "deliberate");

  const status = await runtime.getSessionStatus(session.id);
  assert.equal(status.currentReasoningMode, "deliberate");
  await runtime.closeSession(session.id);
});

test("validated tool and policy configuration is pinned", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);

  const initial = [testTool({ name: "test__pinned" })];
  const policy: {
    check: () => Promise<{ allowed: true }>;
  } = {
    async check() {
      return { allowed: true };
    },
  };
  const runtime = createMindRuntimeInst({
    ...harness.options,
    tools: { initial, accessPolicy: policy },
  });
  t.after(() => runtime.shutdown());

  // Post-validation mutation must not reach the composed Session.
  initial.push(initial[0]);
  policy.check = 1 as never;

  const session = await runtime.createSession({
    worldSessionId: "world_pinned",
  });
  assert.equal(session.status, "active");
  await runtime.closeSession(session.id);
});

test("default clock and id generator are usable", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    clock: undefined,
    generateId: undefined,
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_defaults",
  });
  assert.equal(session.id.startsWith("ses_"), true);
  await runtime.closeSession(session.id);
});

test("each instance owns isolated session state", async (t) => {
  const first = await createHarness();
  const second = await createHarness();
  t.after(first.cleanup);
  t.after(second.cleanup);

  const a = createMindRuntimeInst(first.options);
  const b = createMindRuntimeInst(second.options);
  t.after(() => a.shutdown());
  t.after(() => b.shutdown());

  const sessionA = await a.createSession({
    worldSessionId: "world_shared",
  });
  const sessionB = await b.createSession({
    worldSessionId: "world_shared",
  });

  assert.notEqual(sessionA.id, sessionB.id);
  assert.equal(sessionA.gameAdapterId, undefined);
  assert.equal(sessionB.gameAdapterId, undefined);

  const statusA = await a.getSessionStatus(sessionA.id);
  const statusB = await b.getSessionStatus(sessionB.id);
  assert.equal(statusA.runtimeState, "active");
  assert.equal(statusB.runtimeState, "active");
  assert.equal(statusA.adapterId, undefined);
  assert.equal(statusB.adapterId, undefined);

  await assert.rejects(
    b.getSessionStatus(sessionA.id),
    expectRuntimeError("session_not_found", "foreign session status")
  );
});

test("session lifecycle is ordered and repeated terminal calls are no-ops", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_lifecycle",
  });

  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_other" }),
    expectRuntimeError("session_busy", "second active session")
  );

  assert.equal(
    (await runtime.getSessionStatus(session.id)).runtimeState,
    "active"
  );

  await runtime.suspendSession(session.id);
  assert.equal(
    (await runtime.getSessionStatus(session.id)).sessionStatus,
    "suspended"
  );
  await runtime.suspendSession(session.id);

  const restored = await runtime.restoreSession(session.id);
  assert.equal(restored.session.status, "active");
  assert.equal(restored.ready, true);
  assert.deepEqual(restored.issues, [
    "session repair session_activated: suspended session activated",
  ]);

  await runtime.closeSession(session.id);
  assert.equal(
    (await runtime.getSessionStatus(session.id)).sessionStatus,
    "closed"
  );
  await runtime.closeSession(session.id);
  await runtime.suspendSession(session.id);
  await assert.rejects(
    runtime.restoreSession(session.id),
    expectRuntimeError("session_closed", "restore closed session")
  );

  const next = await runtime.createSession({ worldSessionId: "world_next" });
  assert.equal(next.status, "active");
  await runtime.closeSession(next.id);
});

test("an invalid generated session id is rejected before composition", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    generateId: (prefix) => (prefix === "ses" ? "" : `${prefix}_1`),
  });
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_bad_session_id" }),
    expectRuntimeError("invalid_input", "invalid generated session id")
  );
});

test("duplicate world sessions are reported as runtime conflicts", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_duplicate",
  });
  await runtime.closeSession(session.id);
  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_duplicate" }),
    expectRuntimeError("session_conflict", "duplicate world session")
  );
});

test("a second instance restores a persisted session and reports not_loaded first", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);

  const first = createMindRuntimeInst(harness.options);
  const session = await first.createSession({
    worldSessionId: "world_restore",
  });
  await first.shutdown();

  const second = createMindRuntimeInst(harness.options);
  t.after(() => second.shutdown());

  const before = await second.getSessionStatus(session.id);
  assert.equal(before.runtimeState, "not_loaded");
  assert.equal(before.sessionStatus, "active");

  const restored = await second.restoreSession(session.id);
  assert.equal(restored.ready, true);
  assert.deepEqual(restored.issues, []);
  assert.equal(restored.adapter, null);
  assert.equal(restored.session.id, session.id);
  assert.equal(restored.session.gameAdapterId, undefined);
  assert.equal(
    (await second.getSessionStatus(session.id)).runtimeState,
    "active"
  );

  await second.closeSession(session.id);
});

test("non-composed sessions are rejected for restore, suspend, and close", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);

  const owner = createMindRuntimeInst(harness.options);
  const other = createMindRuntimeInst(harness.options);
  t.after(() => owner.shutdown());
  t.after(() => other.shutdown());

  const active = await owner.createSession({
    worldSessionId: "world_owner",
  });
  const foreign = await other.createSession({
    worldSessionId: "world_foreign",
  });
  await other.shutdown();

  await assert.rejects(
    owner.restoreSession(foreign.id),
    expectRuntimeError("session_busy", "restore a foreign session")
  );
  await assert.rejects(
    owner.suspendSession(foreign.id),
    expectRuntimeError("session_not_active", "suspend a foreign session")
  );
  await assert.rejects(
    owner.closeSession(foreign.id),
    expectRuntimeError("session_not_active", "close a foreign session")
  );

  // The owner can recover after another instance closes its active Session.
  const remote = createMindRuntimeInst(harness.options);
  t.after(() => remote.shutdown());
  await remote.restoreSession(active.id);
  await remote.closeSession(active.id);

  // The owner still believes the Session is active. Creating the next
  // Session clears the stale composed state without reopening the closed one.
  const replacement = await owner.createSession({
    worldSessionId: "world_replacement",
  });
  assert.equal(replacement.status, "active");
  await owner.closeSession(replacement.id);
});

test("closing an externally closed active session clears stale state", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);

  const owner = createMindRuntimeInst(harness.options);
  const remote = createMindRuntimeInst(harness.options);
  t.after(() => owner.shutdown());
  t.after(() => remote.shutdown());

  const session = await owner.createSession({
    worldSessionId: "world_remote_close",
  });
  await remote.restoreSession(session.id);
  await remote.closeSession(session.id);

  await owner.closeSession(session.id);
  assert.equal(
    (await owner.getSessionStatus(session.id)).sessionStatus,
    "closed"
  );

  const next = await owner.createSession({
    worldSessionId: "world_after_remote_close",
  });
  assert.equal(next.status, "active");
  await owner.closeSession(next.id);
});

test("missing sessions and invalid identifiers are reported clearly", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const cases: Array<{
    name: string;
    code: MindRuntimeErrorCode;
    invoke: () => Promise<unknown>;
  }> = [
    {
      name: "missing status",
      code: "session_not_found",
      invoke: () => runtime.getSessionStatus("ses_missing"),
    },
    {
      name: "missing restore",
      code: "session_not_found",
      invoke: () => runtime.restoreSession("ses_missing"),
    },
    {
      name: "missing suspend",
      code: "session_not_found",
      invoke: () => runtime.suspendSession("ses_missing"),
    },
    {
      name: "missing close",
      code: "session_not_found",
      invoke: () => runtime.closeSession("ses_missing"),
    },
    {
      name: "empty status id",
      code: "invalid_input",
      invoke: () => runtime.getSessionStatus(""),
    },
    {
      name: "empty world session id",
      code: "invalid_input",
      invoke: () => runtime.createSession({ worldSessionId: "" }),
    },
    {
      name: "empty adapter id",
      code: "invalid_input",
      invoke: () =>
        runtime.createSession({
          worldSessionId: "world_bad_adapter",
          adapterId: "",
        }),
    },
  ];

  for (const item of cases) {
    await assert.rejects(
      item.invoke(),
      expectRuntimeError(item.code, item.name),
      item.name
    );
  }
});

test("event input is validated at the runtime boundary", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.publishEvent({ event: {} as never }),
    expectRuntimeError("invalid_input", "invalid event input")
  );
});

test("shutdown is idempotent and preserves read-only inspection", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    observability: { hookOptions: {}, metricsOptions: {} },
  });

  const session = await runtime.createSession({
    worldSessionId: "world_shutdown",
  });
  await runtime.shutdown();
  await runtime.shutdown();

  const status = await runtime.getSessionStatus(session.id);
  assert.equal(status.sessionStatus, "active");
  assert.equal(status.runtimeState, "not_loaded");

  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_after_shutdown" }),
    expectRuntimeError("runtime_shutdown", "create after shutdown")
  );
  await assert.rejects(
    runtime.run({
      trigger: { type: "user_input", content: "hello" },
    }),
    expectRuntimeError("runtime_shutdown", "run after shutdown")
  );
});

test("shutdown drains an in-flight admitted mutation", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const delayedStorage: SessionStorage = {
    ...harness.storage,
    async writeGlobal(fn) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return harness.storage.writeGlobal(fn);
    },
  };
  const runtime = createMindRuntimeInst({
    ...harness.options,
    storage: delayedStorage,
  });

  const creating = runtime.createSession({
    worldSessionId: "world_drain",
  });
  // Let the create pass admission and block inside the storage write.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const stopping = runtime.shutdown();
  const results = await Promise.allSettled([creating, stopping]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "fulfilled");
  if (results[0].status !== "fulfilled") {
    return;
  }

  // The committed Session remains inspectable and is not composed afterward.
  const status = await runtime.getSessionStatus(results[0].value.id);
  assert.equal(status.sessionStatus, "active");
  assert.equal(status.runtimeState, "not_loaded");
});

test("session:ready is emitted only after completed setup", async (t) => {
  const harness = await createHarness();
  t.after(harness.cleanup);
  const hooks = createHookManager();
  const ready: string[] = [];
  hooks.register({
    id: "ready-recorder",
    events: ["session:ready"],
    timeoutMs: 1_000,
    async handle(event) {
      const payload = event.payload as { worldSessionId?: unknown };
      ready.push(String(payload.worldSessionId));
    },
  });
  const runtime = createMindRuntimeInst({
    ...harness.options,
    observability: { hooks },
  });
  t.after(() => runtime.shutdown());
  const flush = (): Promise<unknown> =>
    hooks.flush({ deadlineAt: Date.now() + 1_000 });

  const session = await runtime.createSession({
    worldSessionId: "world_ready",
  });
  await flush();
  assert.deepEqual(ready, ["world_ready"]);

  await runtime.suspendSession(session.id);
  await runtime.restoreSession(session.id);
  await flush();
  assert.deepEqual(ready, ["world_ready", "world_ready"]);

  // A repeated restore of an already-composed active Session does not
  // re-emit readiness.
  await runtime.restoreSession(session.id);
  await flush();
  assert.deepEqual(ready, ["world_ready", "world_ready"]);

  await runtime.closeSession(session.id);
});

import assert from "node:assert/strict";
import test from "node:test";

import type { GameAdapterPort } from "@ludens/core/extensions/adapter-registry.ts";
import type { ResourceBinding } from "@ludens/core/extensions/types.ts";
import { createHookManager } from "@ludens/core/hooks/manager.ts";
import {
  createMindRuntimeInst,
  isMindRuntimeError,
} from "@ludens/core/runtime/index.ts";
import type { MindRuntimeInstOptions } from "@ludens/core/runtime/types.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludens/core/reasoning/profiles.ts";
import { createInMemorySessionStorage } from "@ludens/core/session/in-memory-storage.ts";
import type { SessionStorage } from "@ludens/core/session/storage.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
  type FakeProvider,
} from "../agent/helpers.ts";
import {
  createExperienceMemoryProvider,
  createWikiProvider,
} from "../extensions/fixtures/reference-providers.ts";
import { createClock } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  createRuntimeHarness,
  expectRuntimeError,
  runtimePrompts,
  type RuntimeHarness,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 4,
    retrievalPlan: {
      sources: ["knowledge", "memory"],
      query: "furnace",
      limit: 4,
    },
  },
});

const binding: ResourceBinding = {
  adapterId: "adapter_a",
  worldKey: "world_1",
  executionBindingKey: "exec_binding_1",
};

function createReferenceAdapter(
  options: {
    adapterId?: string;
    initialize?: () => Promise<void>;
    onShutdown?: () => void;
    shutdownError?: Error;
  } = {}
): GameAdapterPort {
  const wiki = createWikiProvider();
  const adapterId = options.adapterId ?? "adapter_a";
  return {
    manifest: {
      adapterId,
      gameId: "game_1",
      extensionVersion: "1.0.0",
      capabilities: ["knowledge", "look"],
      eventTypes: [],
    },
    getResourceProviders: () => [wiki],
    getToolProviders: () => [
      {
        getTools: () => [
          testTool({
            name: "game__look",
            description: "Look around the current location.",
            async handler() {
              return {
                status: "completed",
                content: "You see a furnace.",
              };
            },
          }),
        ],
      },
    ],
    async getInitialContext() {
      return {
        summary: "A test world with a furnace.",
        capabilities: ["look"],
        gameVersion: "1.0",
      };
    },
    ...(options.initialize === undefined
      ? {}
      : { initialize: options.initialize }),
    ...(options.shutdownError !== undefined
      ? {
          async shutdown() {
            throw options.shutdownError;
          },
        }
      : options.onShutdown === undefined
        ? {}
        : {
            async shutdown() {
              options.onShutdown?.();
            },
          }),
  };
}

async function createHarness(
  provider: FakeProvider,
  adapter?: GameAdapterPort,
  overrides: Partial<MindRuntimeInstOptions> = {}
): Promise<RuntimeHarness> {
  return createRuntimeHarness(provider, profiles, {
    ...overrides,
    ...(adapter === undefined
      ? {}
      : {
          adapter: {
            adapter,
            binding,
            principalKey: "user_1",
          },
        }),
  });
}

test("adapter knowledge, tools and initial context compose into a Run", async (t) => {
  const provider = createFakeProvider([
    toolResponse([{ id: "call_look", name: "game__look" }]),
    textResponse("done"),
  ]);
  const harness = await createHarness(
    provider,
    createReferenceAdapter()
  );
  t.after(harness.cleanup);
  const callerKnowledge = {
    async search() {
      return {
        entries: [
          {
            id: "caller_knowledge",
            type: "knowledge" as const,
            source: "knowledge" as const,
            content: "caller knowledge must not win",
            createdAt: 1,
            provenance: "source" as const,
            freshness: "historical" as const,
          },
        ],
        references: [],
      };
    },
  };
  const resourceOnlyMemory = {
    ...createExperienceMemoryProvider(),
    id: "memory_view",
    async search() {
      return {
        entries: [
          {
            id: "view_1",
            type: "memory" as const,
            source: "memory" as const,
            content: "resource-only memory must not win",
            createdAt: 1,
            provenance: "source" as const,
            freshness: "historical" as const,
          },
        ],
        references: [],
        completeness: "complete" as const,
        issues: [],
        truncated: false,
      };
    },
  };
  const runtime = createMindRuntimeInst({
    ...harness.options,
    adapter: {
      ...harness.options.adapter!,
      generalProviders: [createExperienceMemoryProvider()],
      resourceOnlyProviders: [resourceOnlyMemory],
      adapterInitializeTimeoutMs: 100,
    },
    context: {
      ports: {
        memory: {
          async search() {
            return {
              entries: [
                {
                  id: "caller_memory",
                  type: "memory" as const,
                  source: "memory" as const,
                  content: "caller memory must not win",
                  createdAt: 1,
                  provenance: "source" as const,
                  freshness: "historical" as const,
                },
              ],
              references: [],
            };
          },
        },
        knowledge: callerKnowledge,
      },
    },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_adapter",
  });

  const before = await runtime.getSessionStatus(session.id);
  assert.equal(before.adapterView?.adapterId, "adapter_a");
  assert.equal(before.adapterView?.providerIds.includes("wiki"), true);
  assert.equal(
    before.adapterView?.providerIds.includes("experience_memory"),
    true
  );
  assert.equal(
    before.adapterView?.providerIds.includes("memory_view"),
    true,
    "resource-only providers stay in the explicit resource view"
  );
  assert.equal(
    before.adapterView?.toolNames.includes("game__look"),
    true
  );
  assert.equal(
    before.adapterView?.toolNames.includes("resource__query"),
    true
  );
  assert.equal(
    before.adapterInitialContext?.summary,
    "A test world with a furnace."
  );

  const result = await runtime.run({
    trigger: { type: "user_input", content: "look around" },
  });
  assert.equal(result.status, "completed", result.endReason);

  const request = provider.requests[0];
  assert.equal(
    request?.messages.some(
      (message) =>
        message.content?.includes("eight cobblestone") === true
    ),
    true,
    "adapter knowledge retrieval must reach the model request"
  );
  assert.equal(
    request?.messages.some(
      (message) =>
        message.content?.includes("A test world with a furnace.") === true
    ),
    true,
    "adapter initial context must reach the model request"
  );
  assert.equal(
    request?.messages.some(
      (message) =>
        message.content?.includes("old base") === true
    ),
    true,
    "adapter memory retrieval must reach the model request"
  );
  assert.equal(
    request?.messages.some(
      (message) =>
        message.content?.includes("caller knowledge must not win") === true
    ),
    false,
    "adapter knowledge must take precedence over caller knowledge"
  );
  assert.equal(
    request?.messages.some(
      (message) =>
        message.content?.includes("caller memory must not win") === true
    ),
    false,
    "adapter memory must take precedence over caller memory"
  );
  assert.equal(
    request?.messages.some(
      (message) =>
        message.content?.includes("resource-only memory must not win") ===
        true
    ),
    false,
    "resource-only providers must not serve automatic retrieval"
  );

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const look = transcript.find(
    (entry) => entry.message.toolCallId === "call_look"
  );
  assert.equal(
    look?.message.metadata?.toolResultStatus,
    "completed"
  );

  const after = await runtime.getSessionStatus(session.id);
  assert.equal(
    after.adapterView?.generation,
    before.adapterView?.generation,
    "the committed adapter view must remain pinned"
  );
  await runtime.closeSession(session.id);
});

test("adapter knowledge is queryable and readable through P7 tools", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_query",
        name: "resource__query",
        arguments: { source: "knowledge", query: "furnace" },
      },
    ]),
    (request) => {
      const result = [...request.messages]
        .reverse()
        .find((message) => message.toolCallId === "call_query");
      assert.ok(result?.content !== undefined);
      const payload = JSON.parse(result.content) as {
        references?: Array<{
          ref?: { providerId?: string; documentId?: string };
        }>;
      };
      const reference = payload.references?.find(
        (item) =>
          item.ref?.providerId !== undefined &&
          item.ref?.documentId !== undefined
      );
      assert.ok(
        reference?.ref !== undefined,
        "query must return a readable reference"
      );
      return toolResponse([
        {
          id: "call_read",
          name: "resource__read",
          arguments: {
            providerId: reference.ref.providerId,
            documentId: reference.ref.documentId,
            mode: "latest",
          },
        },
      ]);
    },
    textResponse("done"),
  ]);
  const harness = await createHarness(
    provider,
    createReferenceAdapter()
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_adapter_resources",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "query the rules" },
  });
  assert.equal(result.status, "completed", result.endReason);

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const read = transcript.find(
    (entry) => entry.message.toolCallId === "call_read"
  );
  assert.equal(read?.message.metadata?.toolResultStatus, "completed");
  assert.equal(
    read?.message.content?.includes("eight cobblestone"),
    true
  );
  await runtime.closeSession(session.id);
});

test("adapter identity is enforced at Session admission", async (t) => {
  const harness = await createHarness(
    createFakeProvider([]),
    createReferenceAdapter()
  );
  t.after(harness.cleanup);

  const runtime = createMindRuntimeInst(harness.options);
  await assert.rejects(
    runtime.createSession({
      worldSessionId: "world_wrong_adapter",
      adapterId: "adapter_b",
    }),
    expectRuntimeError("binding_mismatch", "wrong adapter")
  );
  await runtime.shutdown();

  const withoutAdapter = createMindRuntimeInst({
    ...harness.options,
    adapter: undefined,
  });
  await assert.rejects(
    withoutAdapter.createSession({
      worldSessionId: "world_no_adapter",
      adapterId: "adapter_a",
    }),
    expectRuntimeError("adapter_unavailable", "missing adapter")
  );
  await withoutAdapter.shutdown();
});

test("a restored Session re-activates its adapter", async (t) => {
  const harness = await createHarness(
    createFakeProvider([]),
    createReferenceAdapter()
  );
  t.after(harness.cleanup);

  const first = createMindRuntimeInst(harness.options);
  const session = await first.createSession({
    worldSessionId: "world_adapter_restore",
  });
  await first.shutdown();

  let initialized = 0;
  const secondAdapter = createReferenceAdapter({
    initialize: async () => {
      initialized += 1;
    },
  });
  const second = createMindRuntimeInst({
    ...harness.options,
    adapter: {
      adapter: secondAdapter,
      binding,
      principalKey: "user_1",
    },
  });
  t.after(() => second.shutdown());

  const restored = await second.restoreSession(session.id);
  assert.equal(restored.ready, true);
  assert.equal(restored.adapter?.adapterId, "adapter_a");
  assert.equal(initialized, 1);
  await second.closeSession(session.id);
});

test("restoring an adapter-bound Session without its adapter fails", async (t) => {
  const harness = await createHarness(
    createFakeProvider([]),
    createReferenceAdapter()
  );
  t.after(harness.cleanup);

  const first = createMindRuntimeInst(harness.options);
  const session = await first.createSession({
    worldSessionId: "world_adapter_missing",
  });
  await first.shutdown();

  const withoutAdapter = createMindRuntimeInst({
    ...harness.options,
    adapter: undefined,
  });
  t.after(() => withoutAdapter.shutdown());
  await assert.rejects(
    withoutAdapter.restoreSession(session.id),
    expectRuntimeError("adapter_unavailable", "restore without adapter")
  );
});

test("restoring with a different configured adapter is rejected", async (t) => {
  const harness = await createHarness(
    createFakeProvider([]),
    createReferenceAdapter()
  );
  t.after(harness.cleanup);

  const first = createMindRuntimeInst(harness.options);
  const session = await first.createSession({
    worldSessionId: "world_wrong_restore",
  });
  await first.shutdown();

  const other = createMindRuntimeInst({
    ...harness.options,
    adapter: {
      adapter: createReferenceAdapter({ adapterId: "adapter_b" }),
      binding: { ...binding, adapterId: "adapter_b" },
      principalKey: "user_1",
    },
  });
  t.after(() => other.shutdown());

  await assert.rejects(
    other.restoreSession(session.id),
    expectRuntimeError("binding_mismatch", "wrong restore adapter")
  );
});

test("adapter cleanup failure is reported on close", async (t) => {
  const adapter = createReferenceAdapter({
    shutdownError: new Error("shutdown failed"),
  });
  const harness = await createHarness(
    createFakeProvider([]),
    adapter
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);

  const session = await runtime.createSession({
    worldSessionId: "world_cleanup_failure",
  });
  await assert.rejects(
    runtime.closeSession(session.id),
    expectRuntimeError("cleanup_failed", "adapter cleanup")
  );
  assert.equal(
    (await runtime.getSessionStatus(session.id)).sessionStatus,
    "closed"
  );
  await runtime.shutdown();
});

test("shutdown reports adapter cleanup failure", async (t) => {
  const adapter = createReferenceAdapter({
    shutdownError: new Error("shutdown failed"),
  });
  const harness = await createHarness(
    createFakeProvider([]),
    adapter,
    { observability: { hookOptions: {} } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);

  await runtime.createSession({
    worldSessionId: "world_shutdown_cleanup",
  });
  const report = await runtime.shutdown();
  assert.equal(report.status, "completed_with_errors");
  assert.equal(report.retryable, true);
  assert.equal(
    report.failed.some((failure) => failure.name === "adapter"),
    true
  );
  assert.equal(
    report.completed.some((item) => item.name === "event_manager"),
    true
  );
  assert.equal(
    report.pending.some((item) => item.name === "lease"),
    true
  );
  assert.equal(
    report.pending.some((item) => item.name === "composition"),
    true
  );
});

test("session:ready reports the activated adapter", async (t) => {
  const hooks = createHookManager();
  const events: Array<{ adapterId?: string }> = [];
  hooks.register({
    id: "ready-recorder",
    events: ["session:ready"],
    timeoutMs: 1_000,
    async handle(event) {
      events.push({
        adapterId: (event.payload as { adapterId?: string }).adapterId,
      });
    },
  });
  const harness = await createHarness(
    createFakeProvider([]),
    createReferenceAdapter(),
    { observability: { hooks } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_adapter_ready",
  });
  await hooks.flush({ deadlineAt: Date.now() + 1_000 });
  assert.deepEqual(events, [{ adapterId: "adapter_a" }]);
  await runtime.closeSession(session.id);
});

test("adapter configuration is validated", async (t) => {
  const harness = await createHarness(
    createFakeProvider([]),
    createReferenceAdapter()
  );
  t.after(harness.cleanup);
  const valid = harness.options.adapter!;
  const cases: Array<{ name: string; adapter: unknown }> = [
    { name: "adapter is not an object", adapter: 1 },
    {
      name: "adapter.adapter is not an object",
      adapter: { ...valid, adapter: {} },
    },
    {
      name: "adapter.adapter is not a record",
      adapter: { ...valid, adapter: 1 },
    },
    {
      name: "adapter manifest is invalid",
      adapter: {
        ...valid,
        adapter: { ...valid.adapter, manifest: 1 },
      },
    },
    {
      name: "adapter binding is not an object",
      adapter: { ...valid, binding: 1 },
    },
    {
      name: "binding adapter id is empty",
      adapter: {
        ...valid,
        binding: { ...valid.binding, adapterId: "" },
      },
    },
    {
      name: "binding execution key is empty",
      adapter: {
        ...valid,
        binding: { ...valid.binding, executionBindingKey: "" },
      },
    },
    {
      name: "manifest identity is missing",
      adapter: {
        ...valid,
        adapter: {
          ...valid.adapter,
          manifest: { ...valid.adapter.manifest, adapterId: "" },
        },
      },
    },
    {
      name: "binding is invalid",
      adapter: {
        ...valid,
        binding: { ...valid.binding, worldKey: "" },
      },
    },
    {
      name: "manifest and binding differ",
      adapter: {
        ...valid,
        binding: { ...valid.binding, adapterId: "adapter_b" },
      },
    },
    {
      name: "principal key is missing",
      adapter: { ...valid, principalKey: "" },
    },
    {
      name: "general providers is not an array",
      adapter: { ...valid, generalProviders: {} },
    },
    {
      name: "resource only providers is not an array",
      adapter: { ...valid, resourceOnlyProviders: {} },
    },
    {
      name: "resource only provider repeats a general provider",
      adapter: {
        ...valid,
        generalProviders: [createWikiProvider()],
        resourceOnlyProviders: [createWikiProvider()],
      },
    },
    {
      name: "initialize timeout is invalid",
      adapter: { ...valid, adapterInitializeTimeoutMs: 0 },
    },
  ];

  for (const item of cases) {
    assert.throws(
      () =>
        createMindRuntimeInst({
          ...harness.options,
          adapter: item.adapter as never,
        }),
      expectRuntimeError("invalid_configuration", item.name),
      item.name
    );
  }
});

test("duplicate general and adapter providers are rejected", async (t) => {
  const harness = await createHarness(
    createFakeProvider([]),
    createReferenceAdapter()
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst({
    ...harness.options,
    adapter: {
      ...harness.options.adapter!,
      generalProviders: [createWikiProvider()],
    },
  });
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({
      worldSessionId: "world_duplicate_provider",
    }),
    expectRuntimeError("invalid_configuration", "duplicate provider")
  );
});

test("adapter initial context failure is reported", async (t) => {
  const adapter = {
    ...createReferenceAdapter(),
    async getInitialContext() {
      throw new Error("context failed");
    },
  };
  const harness = await createHarness(
    createFakeProvider([]),
    adapter
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({
      worldSessionId: "world_initial_context_failure",
    }),
    (error: unknown) => {
      assert.ok(isMindRuntimeError(error));
      assert.equal(error.code, "adapter_unavailable");
      assert.match(error.message, /context failed/);
      return true;
    }
  );
});

test("adapter initial context is bounded", async (t) => {
  const longSummary = "x".repeat(1_500);
  const adapter = {
    ...createReferenceAdapter(),
    async getInitialContext() {
      return { summary: longSummary };
    },
  };
  const provider = createFakeProvider([textResponse("done")]);
  const harness = await createHarness(provider, adapter);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_long_context",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "hello" },
  });

  const text = (provider.requests[0]?.messages ?? [])
    .map((message) => message.content ?? "")
    .join("\n");
  assert.equal(text.includes("x".repeat(1_000)), false);
  assert.equal(text.includes(`${"x".repeat(997)}...`), true);
  await runtime.closeSession(session.id);
});

test("adapter activation failure is reported and cleaned up", async (t) => {
  let shutdowns = 0;
  const adapter = createReferenceAdapter({
    initialize: async () => {
      throw new Error("init failed");
    },
    onShutdown: () => {
      shutdowns += 1;
    },
  });
  const harness = await createHarness(
    createFakeProvider([]),
    adapter
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_init_failure" }),
    (error: unknown) => {
      assert.ok(isMindRuntimeError(error));
      assert.equal(error.code, "adapter_unavailable");
      assert.match(error.message, /init failed/);
      return true;
    }
  );
  assert.equal(shutdowns, 1);

  const orphan = await harness.storage.read((stores) =>
    stores.sessions.findByWorldSession("world_init_failure")
  );
  assert.equal(
    orphan,
    null,
    "a failed composition must not persist an orphan Session"
  );

  const working = createMindRuntimeInst({
    ...harness.options,
    adapter: {
      ...harness.options.adapter!,
      adapter: createReferenceAdapter(),
    },
  });
  const session = await working.createSession({
    worldSessionId: "world_init_failure",
  });
  assert.equal(session.status, "active");
  await working.closeSession(session.id);
  await working.shutdown();
});

test("a storage failure after composition does not persist a Session", async (t) => {
  const base = createInMemorySessionStorage();
  await base.init();
  t.after(() => base.close());
  const storage: SessionStorage = {
    ...base,
    async writeGlobal() {
      throw new Error("create failed");
    },
  };
  const runtime = createMindRuntimeInst({
    model: createFakeProvider([]),
    storage,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
  });
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_storage_failure" }),
    /create failed/
  );
  const existing = await base.read((stores) =>
    stores.sessions.findByWorldSession("world_storage_failure")
  );
  assert.equal(existing, null);
});

test("cleanup failure after a composition error is reported", async (t) => {
  const base = createInMemorySessionStorage();
  await base.init();
  t.after(() => base.close());
  const storage: SessionStorage = {
    ...base,
    async writeGlobal() {
      throw new Error("create failed");
    },
  };
  const runtime = createMindRuntimeInst({
    model: createFakeProvider([]),
    storage,
    prompts: runtimePrompts,
    profiles,
    clock: createClock(),
    adapter: {
      adapter: createReferenceAdapter({
        shutdownError: new Error("shutdown failed"),
      }),
      binding,
      principalKey: "user_1",
    },
  });
  t.after(() => runtime.shutdown());

  await assert.rejects(
    runtime.createSession({
      worldSessionId: "world_cleanup_after_error",
    }),
    (error: unknown) => {
      assert.ok(isMindRuntimeError(error));
      assert.equal(error.code, "cleanup_failed");
      assert.match(error.message, /create failed/);
      assert.match(error.message, /cleanup/);
      return true;
    }
  );
  const existing = await base.read((stores) =>
    stores.sessions.findByWorldSession("world_cleanup_after_error")
  );
  assert.equal(existing, null);
});

test("adapter tools without authorization fail closed", async (t) => {
  const provider = createFakeProvider([
    toolResponse([{ id: "call_act", name: "game__act" }]),
    textResponse("done"),
  ]);
  const adapter = {
    ...createReferenceAdapter(),
    getToolProviders: () => [
      {
        getTools: () => [
          testTool({
            name: "game__act",
            description: "Act on the world.",
            sideEffect: "external",
            permissions: ["game:act"],
            async handler() {
              return { status: "completed", content: "acted" };
            },
          }),
        ],
      },
    ],
  };
  const harness = await createHarness(provider, adapter);
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_permissions",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "act" },
  });
  assert.equal(result.status, "completed", result.endReason);

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const act = transcript.find(
    (entry) => entry.message.toolCallId === "call_act"
  );
  const metadata = act?.message.metadata as
    | Record<string, unknown>
    | undefined;
  assert.equal(metadata?.toolResultStatus, "failed");
  assert.equal(metadata?.errorCode, "permission_denied");
  await runtime.closeSession(session.id);
});

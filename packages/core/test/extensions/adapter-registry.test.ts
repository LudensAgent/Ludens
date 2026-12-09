import assert from "node:assert/strict";
import test from "node:test";

import {
  createGameExtensionRegistry,
  type ExtensionChange,
  type ExtensionLifecycleGuard,
  type GameAdapterPort,
} from "@ludensagent/core/extensions/adapter-registry.ts";
import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
import type { ExtensionErrorCode } from "@ludensagent/core/extensions/errors.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import type {
  ExecutionPort,
  ExternalExecutionEvent,
} from "@ludensagent/core/execution/types.ts";
import type {
  GameEventNormalizer,
  GameEventSource,
} from "@ludensagent/core/events/types.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { testTool } from "../tools/helpers.ts";
import {
  capabilityDescriptor,
  capabilityProvider,
  completeResult,
  knowledgeEntry,
  knowledgeProvider,
  memoryProvider,
  TEST_ACCESS,
} from "./helpers.ts";
import { TEST_LIMITS } from "./resource-helpers.ts";

const EXECUTION_BINDING = { portId: "port_1", scopeId: "scope_1" };
const BOUND_ACCESS = {
  sessionId: "ses_1",
  principalKey: "user_1",
  binding: {
    adapterId: "adapter_a",
    worldKey: "world_1",
    executionBindingKey:
      deriveExecutionBindingKey(EXECUTION_BINDING),
  },
};

function allowGuard(): {
  guard: ExtensionLifecycleGuard;
  changes: ExtensionChange[];
} {
  const changes: ExtensionChange[] = [];
  return {
    changes,
    guard: {
      async tryExclusive(change, commit) {
        changes.push(change);
        return { status: "applied", value: await commit() };
      },
    },
  };
}

function blockedGuard(
  blockers = [
    {
      kind: "active_run" as const,
      reason: "a Run is active",
    },
  ]
): ExtensionLifecycleGuard {
  return {
    async tryExclusive() {
      return { status: "blocked", blockers };
    },
  };
}

function createAdapter(
  overrides: Partial<GameAdapterPort> = {}
): GameAdapterPort {
  return {
    manifest: {
      adapterId: "adapter_a",
      gameId: "game_1",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: [],
    },
    ...overrides,
  };
}

function fakeExecutionPort(
  binding = EXECUTION_BINDING
): ExecutionPort {
  return {
    binding,
    async start() {
      return { kind: "rejected", code: "unsupported", reason: "test" };
    },
    async getStatus() {
      return { kind: "unknown", reason: "test" };
    },
    async cancel() {
      return { kind: "unsupported", reason: "test" };
    },
    subscribe(_listener: (event: ExternalExecutionEvent) => void) {
      return () => undefined;
    },
  };
}

function fakeEventSource(): GameEventSource {
  return {
    id: "source_1",
    async subscribe() {
      return () => undefined;
    },
  };
}

function fakeNormalizer(): GameEventNormalizer {
  return {
    normalize() {
      return null;
    },
  };
}

function adapterResourceProvider() {
  return knowledgeProvider({
    id: "adapter_knowledge",
    scope: "adapter",
    adapterId: "adapter_a",
    async search() {
      return completeResult({ entries: [knowledgeEntry()] });
    },
  });
}

function registryWith(options: {
  access?: typeof TEST_ACCESS | typeof BOUND_ACCESS;
  guard?: ExtensionLifecycleGuard | null;
  tools?: ReturnType<typeof createToolRegistry>;
} = {}) {
  const tools = options.tools ?? createToolRegistry();
  let guard: ExtensionLifecycleGuard | undefined;
  let changes: ExtensionChange[] = [];
  if (options.guard === undefined) {
    const allowed = allowGuard();
    guard = allowed.guard;
    changes = allowed.changes;
  } else if (options.guard !== null) {
    guard = options.guard;
  }
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: options.access ?? BOUND_ACCESS,
    tools,
    limits: TEST_LIMITS,
    ...(guard === undefined ? {} : { lifecycleGuard: guard }),
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    adapterInitializeTimeoutMs: 100,
  });
  return { registry, tools, changes };
}

async function expectError(
  promise: Promise<unknown>,
  code: ExtensionErrorCode,
  label: string
): Promise<ExtensionError> {
  let captured: ExtensionError | undefined;
  await assert.rejects(
    promise,
    (error: unknown) => {
      assert.ok(isExtensionError(error), label);
      assert.equal(error.code, code, label);
      captured = error;
      return true;
    },
    label
  );
  return captured!;
}

test("providers require matching scope and unique identity", async () => {
  const { registry } = registryWith();
  await expectError(
    registry.registerProvider(
      knowledgeProvider({
        id: "other_knowledge",
        scope: "adapter",
        adapterId: "adapter_b",
      })
    ),
    "binding_mismatch",
    "wrong adapter provider"
  );
  await registry.registerProvider(adapterResourceProvider());
  await expectError(
    registry.registerProvider(adapterResourceProvider()),
    "invalid_input",
    "duplicate provider"
  );
  const ports = registry.getContextPorts();
  assert.notEqual(ports.knowledge, undefined);
  assert.equal(ports.memory, undefined);
});

test("activation stages tools, providers, events, and execution", async () => {
  let initialized = 0;
  let shutdown = 0;
  const source = fakeEventSource();
  const normalizer = fakeNormalizer();
  const executionPort = fakeExecutionPort();
  const adapter = createAdapter({
    async initialize() {
      initialized += 1;
    },
    async shutdown() {
      shutdown += 1;
    },
    getToolProviders() {
      return [
        {
          getTools: () => [testTool({ name: "game__mine" })],
        },
      ];
    },
    getResourceProviders() {
      return [adapterResourceProvider()];
    },
    getEventSource() {
      return source;
    },
    getEventNormalizer() {
      return normalizer;
    },
    getExecutionPort() {
      return executionPort;
    },
  });
  const { registry, tools, changes } = registryWith();
  await registry.registerAdapter(adapter);
  assert.equal(initialized, 0, "registration must not initialize");

  const info = await registry.activate("adapter_a");
  assert.equal(initialized, 1);
  assert.equal(info.adapterId, "adapter_a");
  assert.equal(info.worldKey, "world_1");
  assert.ok(info.providerIds.includes("adapter_knowledge"));
  assert.ok(info.toolNames.includes("game__mine"));
  assert.equal(tools.get("game__mine") !== undefined, true);
  assert.equal(registry.getEventSource(), source);
  assert.equal(registry.getEventNormalizer(), normalizer);
  assert.equal(registry.getExecutionPort(), executionPort);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].releasesAdapter, true);

  const knowledge = registry.getContextPorts().knowledge;
  assert.notEqual(knowledge, undefined);
  const result = await knowledge!.search({ query: "rules" });
  assert.equal(result.entries.length, 1);

  const generation = registry.getActive()?.generation;
  await registry.deactivate();
  assert.equal(shutdown, 1);
  assert.equal(tools.get("game__mine"), undefined);
  assert.equal(registry.getEventSource(), null);
  assert.equal(registry.getEventNormalizer(), null);
  assert.equal(registry.getExecutionPort(), null);
  assert.equal(registry.getActive()?.adapterId, undefined);
  assert.ok((registry.getActive()?.generation ?? 0) > (generation ?? 0));
});

test("preflight rejects incomplete or conflicting adapter contracts", async () => {
  const cases: Array<{
    name: string;
    prepare?: (tools: ReturnType<typeof createToolRegistry>) => Promise<void>;
    adapter: (tools: ReturnType<typeof createToolRegistry>) => GameAdapterPort;
    code: ExtensionErrorCode;
  }> = [
    {
      name: "event source without normalizer",
      adapter: () =>
        createAdapter({
          getEventSource: () => fakeEventSource(),
        }),
      code: "activation_failed",
    },
    {
      name: "normalizer without source",
      adapter: () =>
        createAdapter({
          getEventNormalizer: () => fakeNormalizer(),
        }),
      code: "activation_failed",
    },
    {
      name: "long-running tool without execution port",
      adapter: () =>
        createAdapter({
          getToolProviders: () => [
            {
              getTools: () => [
                testTool({
                  name: "game__long",
                  executionMode: "long_running",
                  sideEffect: "external",
                  externalExecutionOwner: "p6",
                }),
              ],
            },
          ],
        }),
      code: "activation_failed",
    },
    {
      name: "execution binding mismatch",
      adapter: () =>
        createAdapter({
          getExecutionPort: () =>
            fakeExecutionPort({ portId: "port_2", scopeId: "scope_2" }),
        }),
      code: "binding_mismatch",
    },
    {
      name: "tool name conflict",
      prepare: async (tools) => {
        tools.register(testTool({ name: "game__mine" }));
      },
      adapter: () =>
        createAdapter({
          getToolProviders: () => [
            {
              getTools: () => [testTool({ name: "game__mine" })],
            },
          ],
        }),
      code: "tool_name_conflict",
    },
    {
      name: "provider id conflict",
      adapter: () =>
        createAdapter({
          getResourceProviders: () => [adapterResourceProvider()],
        }),
      code: "invalid_input",
    },
  ];

  for (const item of cases) {
    const { registry, tools } = registryWith();
    if (item.name === "provider id conflict") {
      await registry.registerProvider(adapterResourceProvider());
    } else {
      await item.prepare?.(tools);
    }
    await registry.registerAdapter(item.adapter(tools));
    await expectError(
      registry.activate("adapter_a"),
      item.code,
      item.name
    );
    if (item.name === "tool name conflict") {
      assert.equal(tools.get("game__mine")?.handler !== undefined, true);
    }
  }
});

test("initialize failure and a blocked guard clean up the candidate", async () => {
  let shutdown = 0;
  const failing = createAdapter({
    async initialize() {
      throw new Error("init failed");
    },
    async shutdown() {
      shutdown += 1;
    },
  });
  const failingRun = registryWith();
  await failingRun.registry.registerAdapter(failing);
  await expectError(
    failingRun.registry.activate("adapter_a"),
    "activation_failed",
    "initialize failure"
  );
  assert.equal(shutdown, 1);
  await failingRun.registry.unregisterAdapter("adapter_a");
  assert.equal(shutdown, 1);

  const guarded = registryWith({ guard: blockedGuard() });
  await guarded.registry.registerAdapter(
    createAdapter({
      async shutdown() {
        shutdown += 1;
      },
      getToolProviders: () => [
        {
          getTools: () => [testTool({ name: "game__mine" })],
        },
      ],
    })
  );
  const error = await expectError(
    guarded.registry.activate("adapter_a"),
    "activation_blocked",
    "blocked guard"
  );
  assert.equal(
    (error.details?.blockers as unknown[]).length,
    1
  );
  assert.equal(shutdown, 2);
  assert.equal(guarded.tools.get("game__mine"), undefined);
  await guarded.registry.unregisterAdapter("adapter_a");
  assert.equal(shutdown, 2);
});

test("a structural change without a guard is refused", async () => {
  const { registry, tools } = registryWith({ guard: null });
  await registry.registerProvider(memoryProvider());
  const registration = await expectError(
    registry.registerProvider(memoryProvider({ id: "memory_2" })),
    "activation_blocked",
    "committed view without a guard"
  );
  const registrationBlockers =
    registration.details?.blockers as Array<{ kind: string }>;
  assert.equal(registrationBlockers[0].kind, "inspection_incomplete");
  await registry.registerAdapter(createAdapter());
  const activation = await expectError(
    registry.activate("adapter_a"),
    "activation_blocked",
    "no lifecycle guard"
  );
  const activationBlockers =
    activation.details?.blockers as Array<{ kind: string }>;
  assert.equal(activationBlockers[0].kind, "inspection_incomplete");
  assert.equal(tools.get("game__mine"), undefined);
});

test("activation rejects a manifest identity changed after registration", async () => {
  const { registry } = registryWith();
  const adapter = createAdapter();
  await registry.registerAdapter(adapter);
  adapter.manifest.adapterId = "adapter_b";
  await expectError(
    registry.activate("adapter_a"),
    "binding_mismatch",
    "mutated manifest identity"
  );
  assert.equal(registry.getActive(), null);
});

test("an in-flight query blocks structural changes", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = memoryProvider({
    async search() {
      await gate;
      return completeResult({ entries: [] });
    },
  });
  const { registry } = registryWith();
  await registry.registerProvider(slow);
  const pending = registry.query(
    { source: "memory", query: "q" },
    registry.createCallContext()
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  await expectError(
    registry.registerProvider(memoryProvider({ id: "memory_2" })),
    "activation_blocked",
    "inflight query"
  );
  release?.();
  await pending;
});

test("an active adapter blocks replacement and unregistration", async () => {
  const { registry } = registryWith();
  await registry.registerAdapter(createAdapter());
  await registry.registerAdapter(
    createAdapter({
      manifest: {
        adapterId: "adapter_b",
        gameId: "game_1",
        extensionVersion: "1.0.0",
        capabilities: [],
        eventTypes: [],
      },
    })
  );
  await registry.activate("adapter_a");
  await expectError(
    registry.activate("adapter_b"),
    "activation_blocked",
    "replace active adapter"
  );
  await expectError(
    registry.unregisterAdapter("adapter_a"),
    "activation_blocked",
    "unregister active adapter"
  );
  await registry.deactivate();
  await registry.unregisterAdapter("adapter_a");
});

test("cleanup failures are recorded and retryable", async () => {
  let failShutdown = true;
  let shutdownCalls = 0;
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        shutdownCalls += 1;
        if (failShutdown) {
          throw new Error("shutdown failed");
        }
      },
    })
  );
  await registry.activate("adapter_a");
  await expectError(
    registry.deactivate(),
    "cleanup_failed",
    "shutdown failure"
  );
  failShutdown = false;
  await registry.unregisterAdapter("adapter_a");
  assert.equal(shutdownCalls, 2);
});

test("deactivation never removes a tool replaced by another owner", async () => {
  const { registry, tools } = registryWith();
  const original = testTool({ name: "game__mine" });
  await registry.registerAdapter(
    createAdapter({
      getToolProviders: () => [
        { getTools: () => [original] },
      ],
    })
  );
  await registry.activate("adapter_a");
  tools.unregister("game__mine");
  const replacement = testTool({
    name: "game__mine",
    handler: async () => ({
      status: "completed",
      content: "replacement",
    }),
  });
  tools.register(replacement);
  await expectError(
    registry.deactivate(),
    "cleanup_failed",
    "ownership mismatch"
  );
  assert.equal(
    tools.get("game__mine")?.handler,
    replacement.handler
  );
});

test("shutdown closes admission and is idempotent", async () => {
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      getResourceProviders: () => [adapterResourceProvider()],
    })
  );
  await registry.activate("adapter_a");
  await registry.shutdown();
  await registry.shutdown();
  await expectError(
    registry.query(
      { source: "knowledge", query: "q" },
      registry.createCallContext()
    ),
    "activation_blocked",
    "query after shutdown"
  );
  await expectError(
    registry.registerProvider(memoryProvider()),
    "activation_blocked",
    "registration after shutdown"
  );
});

function expectSyncError(
  run: () => unknown,
  code: ExtensionErrorCode,
  label: string
): void {
  assert.throws(
    run,
    (error: unknown) => {
      assert.ok(isExtensionError(error), label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("registry options and adapter manifests are validated", async () => {
  const tools = createToolRegistry();
  const base = {
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools,
  };
  const cases: Array<{ name: string; options: unknown }> = [
    { name: "not an object", options: null },
    {
      name: "missing session",
      options: { ...base, sessionId: "" },
    },
    {
      name: "missing principal",
      options: {
        ...base,
        access: { sessionId: "ses_1", principalKey: "" },
      },
    },
    { name: "missing tools", options: { ...base, tools: {} } },
    {
      name: "session mismatch",
      options: {
        ...base,
        access: { ...BOUND_ACCESS, sessionId: "ses_2" },
      },
    },
    {
      name: "invalid init timeout",
      options: { ...base, adapterInitializeTimeoutMs: 0 },
    },
    {
      name: "excluded provider ids is not an array",
      options: { ...base, contextPortExcludedProviderIds: "memory_view" },
    },
    {
      name: "excluded provider id is empty",
      options: { ...base, contextPortExcludedProviderIds: [""] },
    },
  ];
  for (const item of cases) {
    expectSyncError(
      () => createGameExtensionRegistry(item.options as never),
      "invalid_input",
      item.name
    );
  }

  const { registry } = registryWith();
  const manifests: Array<{ name: string; adapter: GameAdapterPort }> = [
    {
      name: "manifest is not an object",
      adapter: createAdapter({
        manifest: null as never,
      }),
    },
    {
      name: "missing adapter id",
      adapter: createAdapter({
        manifest: {
          adapterId: "",
          gameId: "game_1",
          extensionVersion: "1.0.0",
          capabilities: [],
          eventTypes: [],
        },
      }),
    },
    {
      name: "invalid game version",
      adapter: createAdapter({
        manifest: {
          adapterId: "adapter_a",
          gameId: "game_1",
          gameVersion: 1 as never,
          extensionVersion: "1.0.0",
          capabilities: [],
          eventTypes: [],
        },
      }),
    },
    {
      name: "invalid capabilities",
      adapter: createAdapter({
        manifest: {
          adapterId: "adapter_a",
          gameId: "game_1",
          extensionVersion: "1.0.0",
          capabilities: "no" as never,
          eventTypes: [],
        },
      }),
    },
  ];
  for (const item of manifests) {
    await expectError(
      registry.registerAdapter(item.adapter),
      "invalid_input",
      item.name
    );
  }
});

test("activation rejects missing bindings and unknown adapters", async () => {
  const general = registryWith({
    access: { sessionId: "ses_1", principalKey: "user_1" },
  });
  await general.registry.registerAdapter(createAdapter());
  await expectError(
    general.registry.activate("adapter_a"),
    "binding_mismatch",
    "general access activation"
  );
  const bound = registryWith();
  await expectError(
    bound.registry.activate("missing"),
    "adapter_not_found",
    "unknown adapter"
  );
  await bound.registry.registerAdapter(
    createAdapter({
      manifest: {
        adapterId: "adapter_b",
        gameId: "game_1",
        extensionVersion: "1.0.0",
        capabilities: [],
        eventTypes: [],
      },
    })
  );
  await expectError(
    bound.registry.activate("adapter_b"),
    "binding_mismatch",
    "wrong adapter binding"
  );
  await bound.registry.registerAdapter(createAdapter());
  await expectError(
    bound.registry.registerAdapter(createAdapter()),
    "invalid_input",
    "duplicate adapter"
  );
});

test("preflight rejects malformed provider/tool/event/execution shapes", async () => {
  const malformed: Array<{
    name: string;
    adapter: GameAdapterPort;
    code: ExtensionErrorCode;
  }> = [
    {
      name: "resource providers not an array",
      code: "activation_failed",
      adapter: createAdapter({
        getResourceProviders: () => "no" as never,
      }),
    },
    {
      name: "provider from another adapter",
      code: "binding_mismatch",
      adapter: createAdapter({
        getResourceProviders: () => [
          knowledgeProvider({
            id: "other_provider",
            scope: "adapter",
            adapterId: "adapter_b",
          }),
        ],
      }),
    },
    {
      name: "duplicate provider ids",
      code: "invalid_input",
      adapter: createAdapter({
        getResourceProviders: () => [
          adapterResourceProvider(),
          adapterResourceProvider(),
        ],
      }),
    },
    {
      name: "tool providers not an array",
      code: "activation_failed",
      adapter: createAdapter({
        getToolProviders: () => "no" as never,
      }),
    },
    {
      name: "tool provider without getTools",
      code: "activation_failed",
      adapter: createAdapter({
        getToolProviders: () => [{} as never],
      }),
    },
    {
      name: "tool provider is not an object",
      code: "activation_failed",
      adapter: createAdapter({
        getToolProviders: () => ["no" as never],
      }),
    },
    {
      name: "event source is not an object",
      code: "activation_failed",
      adapter: createAdapter({
        getEventSource: () => "no" as never,
        getEventNormalizer: () => fakeNormalizer(),
      }),
    },
    {
      name: "getTools not an array",
      code: "activation_failed",
      adapter: createAdapter({
        getToolProviders: () => [
          { getTools: () => "no" as never },
        ],
      }),
    },
    {
      name: "invalid tool definition",
      code: "tool_name_conflict",
      adapter: createAdapter({
        getToolProviders: () => [
          {
            getTools: () => [
              { name: "game__bad" } as never,
            ],
          },
        ],
      }),
    },
    {
      name: "too many tools",
      code: "activation_failed",
      adapter: createAdapter({
        getToolProviders: () => [
          {
            getTools: () =>
              Array.from({ length: 129 }, (_, index) =>
                testTool({ name: `game__tool_${index}` })
              ),
          },
        ],
      }),
    },
    {
      name: "event source without subscribe",
      code: "activation_failed",
      adapter: createAdapter({
        getEventSource: () => ({ id: "source" } as never),
        getEventNormalizer: () => fakeNormalizer(),
      }),
    },
    {
      name: "normalizer without normalize",
      code: "activation_failed",
      adapter: createAdapter({
        getEventSource: () => fakeEventSource(),
        getEventNormalizer: () => ({}) as never,
      }),
    },
    {
      name: "execution port without methods",
      code: "activation_failed",
      adapter: createAdapter({
        getExecutionPort: () =>
          ({ binding: EXECUTION_BINDING } as never),
      }),
    },
  ];
  for (const item of malformed) {
    const { registry } = registryWith();
    await registry.registerAdapter(item.adapter);
    await expectError(
      registry.activate("adapter_a"),
      item.code,
      item.name
    );
  }
});

test("preflight exceptions, initialize timeouts, and commit races fail closed", async () => {
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      getResourceProviders() {
        throw new Error("provider enumeration failed");
      },
    })
  );
  await expectError(
    registry.activate("adapter_a"),
    "activation_failed",
    "preflight exception"
  );

  const timeoutRegistry = registryWith();
  await timeoutRegistry.registry.registerAdapter(
    createAdapter({
      initialize: () => new Promise<void>(() => undefined),
    })
  );
  await expectError(
    timeoutRegistry.registry.activate("adapter_a"),
    "activation_failed",
    "initialize timeout"
  );

  const tools = createToolRegistry();
  const raceGuard: ExtensionLifecycleGuard = {
    async tryExclusive(_change, commit) {
      tools.register(testTool({ name: "game__mine" }));
      return { status: "applied", value: await commit() };
    },
  };
  const race = registryWith({ guard: raceGuard, tools });
  await race.registry.registerAdapter(
    createAdapter({
      getToolProviders: () => [
        { getTools: () => [testTool({ name: "game__mine" })] },
      ],
    })
  );
  await expectError(
    race.registry.activate("adapter_a"),
    "activation_failed",
    "commit tool race"
  );
  assert.equal(race.tools.get("game__mine") !== undefined, true);
});

test("cleanup callbacks, unregisterProvider, and inactive unregistration work", async () => {
  let cleanupFailures = 0;
  const tools = createToolRegistry();
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools,
    limits: TEST_LIMITS,
    lifecycleGuard: allowGuard().guard,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    onCleanupFailure() {
      cleanupFailures += 1;
    },
  });
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        throw new Error("shutdown failed");
      },
    })
  );
  await registry.activate("adapter_a");
  await expectError(
    registry.deactivate(),
    "cleanup_failed",
    "cleanup callback"
  );
  assert.equal(cleanupFailures, 1);

  await registry.registerProvider(memoryProvider());
  assert.notEqual(registry.getContextPorts().memory, undefined);
  await registry.unregisterProvider("memory_1");
  assert.equal(registry.getContextPorts().memory, undefined);
  await registry.unregisterProvider("missing");

  const unregisterRegistry = registryWith();
  await unregisterRegistry.registry.registerAdapter(
    createAdapter({
      async shutdown() {
        throw new Error("shutdown failed");
      },
    })
  );
  await expectError(
    unregisterRegistry.registry.unregisterAdapter("adapter_a"),
    "cleanup_failed",
    "inactive unregister cleanup"
  );
  await unregisterRegistry.registry.unregisterAdapter("missing");
});

test("resource-only providers stay queryable but out of automatic ports", async () => {
  const tools = createToolRegistry();
  let viewCalls = 0;
  let coreCalls = 0;
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools,
    limits: TEST_LIMITS,
    lifecycleGuard: allowGuard().guard,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    contextPortExcludedProviderIds: ["memory_view"],
  });
  await registry.registerProvider(
    memoryProvider({
      id: "memory_view",
      async search() {
        viewCalls += 1;
        return completeResult();
      },
    })
  );
  await registry.registerProvider(
    memoryProvider({
      id: "memory_core",
      async search() {
        coreCalls += 1;
        return completeResult();
      },
    })
  );

  const ports = registry.getContextPorts();
  assert.notEqual(ports.memory, undefined);
  await ports.memory!.search({ query: "torch" });
  assert.equal(coreCalls, 1);
  assert.equal(
    viewCalls,
    0,
    "excluded providers must not serve automatic retrieval"
  );

  const explicit = await registry.query(
    { source: "memory", query: "torch" },
    registry.createCallContext()
  );
  assert.equal(explicit.completeness, "complete");
  assert.equal(viewCalls, 1, "explicit queries still reach resource-only providers");
  assert.equal(coreCalls, 2);
});

test("read, capability listing, and gated query paths are usable", async () => {
  const tools = createToolRegistry();
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools,
    limits: TEST_LIMITS,
    lifecycleGuard: allowGuard().guard,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
  const knowledge = knowledgeProvider({
    async read(request) {
      return {
        ref: {
          providerId: "knowledge_1",
          documentId: request.ref.documentId,
        },
        entry: knowledgeEntry({ sourceId: request.ref.documentId }),
        references: [],
        truncated: false,
      };
    },
  });
  const capability = capabilityProvider({
    async list() {
      return {
        items: [capabilityDescriptor()],
        truncated: false,
      };
    },
    async search() {
      return completeResult();
    },
  });
  await registry.registerProvider(knowledge);
  await registry.registerProvider(capability);

  const read = await registry.read(
    {
      ref: { providerId: "knowledge_1", documentId: "doc" },
      mode: "latest",
    },
    registry.createCallContext()
  );
  assert.notEqual(read, null);
  const page = await registry.listCapabilities(
    {},
    registry.createCallContext()
  );
  assert.equal(page.items.length, 1);
});

test("capability listing applies the configured availability resolver", async () => {
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools: createToolRegistry(),
    limits: TEST_LIMITS,
    lifecycleGuard: allowGuard().guard,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    resolveCapability: (descriptor) => ({
      ...descriptor,
      availability: "unavailable",
      unavailableReason: "resolver denied",
    }),
  });
  await registry.registerProvider(
    capabilityProvider({
      async list() {
        return {
          items: [capabilityDescriptor()],
          truncated: false,
        };
      },
    })
  );
  const page = await registry.listCapabilities(
    {},
    registry.createCallContext()
  );
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].availability, "unavailable");
  assert.equal(page.items[0].unavailableReason, "resolver denied");
});

test("a failed query still releases the inflight slot", async () => {
  const failing = memoryProvider({
    async search() {
      throw new Error("query failed");
    },
  });
  const { registry } = registryWith();
  await registry.registerProvider(failing);
  await expectError(
    registry.query(
      { source: "memory", query: "q" },
      registry.createCallContext()
    ),
    "provider_unavailable",
    "failed query"
  );
  await registry.registerProvider(memoryProvider({ id: "memory_2" }));
});

test("deactivation can be blocked and is a no-op without an adapter", async () => {
  let allow = true;
  const guard: ExtensionLifecycleGuard = {
    async tryExclusive(_change, commit) {
      return allow
        ? { status: "applied", value: await commit() }
        : {
            status: "blocked",
            blockers: [
              { kind: "active_run", reason: "a Run is active" },
            ],
          };
    },
  };
  let starts = 0;
  let cancels = 0;
  const executionPort: ExecutionPort = {
    binding: EXECUTION_BINDING,
    async start() {
      starts += 1;
      return { kind: "rejected", code: "unsupported", reason: "test" };
    },
    async getStatus() {
      return { kind: "unknown", reason: "test" };
    },
    async cancel() {
      cancels += 1;
      return { kind: "unsupported", reason: "test" };
    },
    subscribe() {
      return () => undefined;
    },
  };
  const { registry } = registryWith({ guard });
  await registry.deactivate();
  await registry.registerAdapter(
    createAdapter({ getExecutionPort: () => executionPort })
  );
  await registry.activate("adapter_a");
  allow = false;
  await expectError(
    registry.deactivate(),
    "activation_blocked",
    "blocked deactivation"
  );
  assert.equal(registry.getActive()?.adapterId, "adapter_a");
  assert.equal(registry.getExecutionPort(), executionPort);
  assert.equal(starts, 0);
  assert.equal(cancels, 0);
});

test("shutdown reports inactive adapter cleanup failures", async () => {
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        throw new Error("shutdown failed");
      },
    })
  );
  await expectError(
    registry.shutdown(),
    "cleanup_failed",
    "shutdown cleanup"
  );
  await expectError(
    registry.query(
      { source: "memory", query: "q" },
      registry.createCallContext()
    ),
    "activation_blocked",
    "closed after failed shutdown"
  );
});

test("shutdown records and retries an active adapter cleanup failure", async () => {
  let fail = true;
  let shutdownCalls = 0;
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        shutdownCalls += 1;
        if (fail) {
          throw new Error("shutdown failed");
        }
      },
    })
  );
  await registry.activate("adapter_a");
  const error = await expectError(
    registry.shutdown(),
    "cleanup_failed",
    "active shutdown cleanup"
  );
  assert.deepEqual(error.details?.adapterIds, ["adapter_a"]);
  assert.equal(shutdownCalls, 1);
  await expectError(
    registry.query(
      { source: "memory", query: "q" },
      registry.createCallContext()
    ),
    "activation_blocked",
    "closed after active cleanup failure"
  );
  fail = false;
  await registry.retryCleanup();
  assert.equal(shutdownCalls, 2);
});

test("retryCleanup reports remaining failures", async () => {
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        throw new Error("shutdown failed");
      },
    })
  );
  await registry.activate("adapter_a");
  await expectError(
    registry.deactivate(),
    "cleanup_failed",
    "initial cleanup"
  );
  await expectError(
    registry.retryCleanup(),
    "cleanup_failed",
    "remaining cleanup"
  );
});

test("deactivation tolerates an already removed tool", async () => {
  const { registry, tools } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      getToolProviders: () => [
        { getTools: () => [testTool({ name: "game__mine" })] },
      ],
    })
  );
  await registry.activate("adapter_a");
  tools.unregister("game__mine");
  await registry.deactivate();
  assert.equal(tools.get("game__mine"), undefined);
});

test("initial and general-only views expose expected metadata", async () => {
  const { registry } = registryWith();
  assert.equal(registry.getActive(), null);
  await registry.registerProvider(memoryProvider());
  const active = registry.getActive();
  assert.notEqual(active, null);
  assert.equal(active?.adapterId, undefined);
  assert.deepEqual(active?.providerIds, ["memory_1"]);
  assert.equal(active?.generation, 1);
});

test("context ports are stable per generation and pin their view", async () => {
  const { registry } = registryWith();
  await registry.registerProvider(memoryProvider());
  const first = registry.getContextPorts();
  assert.equal(registry.getContextPorts(), first);
  assert.notEqual(first.memory, undefined);
  assert.equal(first.knowledge, undefined);

  await registry.registerProvider(
    knowledgeProvider({
      async search() {
        return completeResult({ entries: [knowledgeEntry()] });
      },
    })
  );
  const second = registry.getContextPorts();
  assert.notEqual(second, first);
  assert.notEqual(second.knowledge, undefined);
  assert.equal(first.knowledge, undefined);
});

test("initialize cleanup failures stay pending exactly once", async () => {
  let cleanupFailures = 0;
  let shutdownCalls = 0;
  let failShutdown = true;
  const tools = createToolRegistry();
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools,
    limits: TEST_LIMITS,
    lifecycleGuard: allowGuard().guard,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    onCleanupFailure() {
      cleanupFailures += 1;
    },
  });
  await registry.registerAdapter(
    createAdapter({
      async initialize() {
        throw new Error("init failed");
      },
      async shutdown() {
        shutdownCalls += 1;
        if (failShutdown) {
          throw new Error("shutdown failed");
        }
      },
    })
  );
  await expectError(
    registry.activate("adapter_a"),
    "activation_failed",
    "initialize cleanup"
  );
  assert.equal(cleanupFailures, 1);
  await expectError(
    registry.activate("adapter_a"),
    "activation_failed",
    "activation waits for pending cleanup"
  );
  await expectError(
    registry.unregisterAdapter("adapter_a"),
    "cleanup_failed",
    "unregister cleanup"
  );
  assert.equal(shutdownCalls, 2);
  await expectError(
    registry.registerAdapter(createAdapter()),
    "activation_failed",
    "pending cleanup re-registration"
  );
  await expectError(
    registry.retryCleanup(),
    "cleanup_failed",
    "cleanup still pending"
  );
  assert.equal(shutdownCalls, 3);
  failShutdown = false;
  await registry.retryCleanup();
  assert.equal(shutdownCalls, 4);
  const later = createAdapter({
    async shutdown() {
      shutdownCalls += 1;
    },
  });
  await registry.registerAdapter(later);
  await registry.unregisterAdapter("adapter_a");
  assert.equal(shutdownCalls, 5);
});

test("a blocked activation records shutdown cleanup failures", async () => {
  const { registry } = registryWith({ guard: blockedGuard() });
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        throw new Error("shutdown failed");
      },
    })
  );
  await expectError(
    registry.activate("adapter_a"),
    "activation_blocked",
    "blocked with cleanup failure"
  );
  await expectError(
    registry.unregisterAdapter("adapter_a"),
    "cleanup_failed",
    "cleanup after block"
  );
  await expectError(
    registry.registerAdapter(createAdapter()),
    "activation_failed",
    "pending after block"
  );
});

test("shutdown blocked by deactivation stays open and can be retried", async () => {
  let allow = true;
  let shutdownCalls = 0;
  const guard: ExtensionLifecycleGuard = {
    async tryExclusive(_change, commit) {
      return allow
        ? { status: "applied", value: await commit() }
        : {
            status: "blocked",
            blockers: [
              { kind: "active_run", reason: "a Run is active" },
            ],
          };
    },
  };
  const { registry } = registryWith({ guard });
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        shutdownCalls += 1;
      },
    })
  );
  await registry.activate("adapter_a");
  allow = false;
  await expectError(
    registry.shutdown(),
    "activation_blocked",
    "shutdown blocked deactivate"
  );
  assert.equal(registry.getActive()?.adapterId, "adapter_a");
  assert.equal(shutdownCalls, 0);
  allow = true;
  await registry.shutdown();
  assert.equal(shutdownCalls, 1);
  await expectError(
    registry.query(
      { source: "memory", query: "q" },
      registry.createCallContext()
    ),
    "activation_blocked",
    "closed after retried shutdown"
  );
});

test("tool unregistration refusal is retried without losing ownership", async () => {
  const tools = createToolRegistry();
  const originalUnregister = tools.unregister.bind(tools);
  let deny = false;
  tools.unregister = (name: string) => (deny ? false : originalUnregister(name));
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools,
    limits: TEST_LIMITS,
    lifecycleGuard: allowGuard().guard,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
  });
  await registry.registerAdapter(
    createAdapter({
      getToolProviders: () => [
        { getTools: () => [testTool({ name: "game__mine" })] },
      ],
    })
  );
  await registry.activate("adapter_a");
  deny = true;
  await expectError(
    registry.deactivate(),
    "cleanup_failed",
    "unregister refusal"
  );
  assert.equal(tools.get("game__mine") !== undefined, true);
  deny = false;
  await registry.retryCleanup();
  assert.equal(tools.get("game__mine"), undefined);
});

test("a successful adapter shutdown is not repeated while tools retry", async () => {
  const cases: Array<{
    name: string;
    finish: (
      registry: ReturnType<typeof registryWith>["registry"]
    ) => Promise<void>;
  }> = [
    {
      name: "shutdown",
      async finish(registry) {
        await expectError(
          registry.shutdown(),
          "cleanup_failed",
          "shutdown with pending tool cleanup"
        );
      },
    },
    {
      name: "unregisterAdapter",
      async finish(registry) {
        await expectError(
          registry.unregisterAdapter("adapter_a"),
          "cleanup_failed",
          "unregister with pending tool cleanup"
        );
      },
    },
  ];

  for (const item of cases) {
    const tools = createToolRegistry();
    const originalUnregister = tools.unregister.bind(tools);
    let deny = true;
    tools.unregister = (name: string) =>
      deny ? false : originalUnregister(name);
    let shutdownCalls = 0;
    const { registry } = registryWith({ tools });
    await registry.registerAdapter(
      createAdapter({
        getToolProviders: () => [
          { getTools: () => [testTool({ name: "game__mine" })] },
        ],
        async shutdown() {
          shutdownCalls += 1;
        },
      })
    );
    await registry.activate("adapter_a");
    await expectError(
      registry.deactivate(),
      "cleanup_failed",
      `${item.name}: tool removal failed`
    );
    assert.equal(shutdownCalls, 1, `${item.name}: first shutdown`);
    await item.finish(registry);
    assert.equal(shutdownCalls, 1, `${item.name}: no repeated shutdown`);
    deny = false;
    await registry.retryCleanup();
    assert.equal(shutdownCalls, 1, `${item.name}: retry skips shutdown`);
    assert.equal(tools.get("game__mine"), undefined, item.name);
  }
});

test("registration rejects non-object adapters and active duplicate providers", async () => {
  const { registry } = registryWith();
  await expectError(
    registry.registerAdapter(null as never),
    "invalid_input",
    "adapter is not an object"
  );
  await registry.registerAdapter(
    createAdapter({
      manifest: {
        adapterId: "adapter_a",
        gameId: "game_1",
        gameVersion: "1.0.0",
        extensionVersion: "1.0.0",
        capabilities: [],
        eventTypes: [],
      },
      getResourceProviders: () => [adapterResourceProvider()],
    })
  );
  await registry.activate("adapter_a");
  await expectError(
    registry.registerProvider(adapterResourceProvider()),
    "invalid_input",
    "duplicate active provider"
  );
  await registry.deactivate();
  await registry.registerProvider(adapterResourceProvider());
});

test("an incomplete rollback keeps admission closed", async () => {
  const tools = createToolRegistry();
  tools.unregister = () => false;
  const guard: ExtensionLifecycleGuard = {
    async tryExclusive(_change, commit) {
      tools.register(testTool({ name: "game__b" }));
      return { status: "applied", value: await commit() };
    },
  };
  const { registry } = registryWith({ guard, tools });
  await registry.registerAdapter(
    createAdapter({
      getToolProviders: () => [
        {
          getTools: () => [
            testTool({ name: "game__a" }),
            testTool({ name: "game__b" }),
          ],
        },
      ],
    })
  );
  await expectError(
    registry.activate("adapter_a"),
    "rollback_failed",
    "rollback failure"
  );
  assert.equal(tools.get("game__a") !== undefined, true);
  await expectError(
    registry.query(
      { source: "memory", query: "q" },
      registry.createCallContext()
    ),
    "activation_blocked",
    "admission closed after rollback failure"
  );
});

test("default clock and request ids are usable", () => {
  const registry = createGameExtensionRegistry({
    sessionId: "ses_1",
    access: BOUND_ACCESS,
    tools: createToolRegistry(),
    limits: TEST_LIMITS,
    lifecycleGuard: allowGuard().guard,
  });
  const call = registry.createCallContext();
  assert.equal(typeof call.requestId, "string");
  assert.ok(call.requestId.length > 0);
});

test("cleanup can be retried after shutdown", async () => {
  let fail = true;
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        if (fail) {
          throw new Error("shutdown failed");
        }
      },
    })
  );
  await expectError(
    registry.shutdown(),
    "cleanup_failed",
    "shutdown cleanup"
  );
  fail = false;
  await registry.retryCleanup();
});

test("shutdown reports pending cleanup instead of claiming success", async () => {
  let fail = true;
  const { registry } = registryWith();
  await registry.registerAdapter(
    createAdapter({
      async shutdown() {
        if (fail) {
          throw new Error("shutdown failed");
        }
      },
    })
  );
  await registry.activate("adapter_a");
  await expectError(
    registry.deactivate(),
    "cleanup_failed",
    "pending cleanup"
  );
  const error = await expectError(
    registry.shutdown(),
    "cleanup_failed",
    "pending cleanup blocks clean shutdown"
  );
  assert.deepEqual(error.details?.adapterIds, ["adapter_a"]);
  await expectError(
    registry.query(
      { source: "memory", query: "q" },
      registry.createCallContext()
    ),
    "activation_blocked",
    "closed with pending cleanup"
  );
  fail = false;
  await registry.retryCleanup();
});

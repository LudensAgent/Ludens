import assert from "node:assert/strict";
import test from "node:test";

import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type {
  CapabilityProvider,
  ResourceBinding,
} from "@ludensagent/core/extensions/types.ts";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludensagent/core/reasoning/profiles.ts";
import { isMindRuntimeError } from "@ludensagent/core/runtime/errors.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import {
  TOOL_PACKAGE_TOOL_NAMES,
  createReferenceToolPackages,
} from "@ludensagent/core/tool-packages/index.ts";
import {
  createFakeProvider,
  metadataOf,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { createWikiProvider } from "../extensions/fixtures/reference-providers.ts";
import { testTool } from "../tools/helpers.ts";
import { createRuntimeHarness } from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 6,
  },
});

const adapterBinding: ResourceBinding = {
  adapterId: "adapter_ref",
  worldKey: "world_ref",
  executionBindingKey: "exec_ref",
};

function createReferenceAdapter(): GameAdapterPort {
  const wiki = createWikiProvider();
  return {
    manifest: {
      adapterId: "adapter_ref",
      gameId: "game_ref",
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
                content: "You see a reference room.",
              };
            },
          }),
        ],
      },
    ],
  };
}

function gameAccessPackage() {
  return {
    manifest: {
      id: "game-access",
      version: "1.0.0",
      title: "Game access",
      description: "Reference package exposing the look tool.",
      tags: ["game"],
      toolNames: ["game__look"],
      quickGuide: "game__look observes the current location.",
      documents: [],
    },
    documents: [],
  };
}

function toolNamesOf(requestIndex: number, requests: Array<{ tools: Array<{ name: string }> }>): string[] {
  return (requests[requestIndex]?.tools ?? []).map((tool) => tool.name);
}

test("a capability descriptor leads discovery to its tool package", async (t) => {
  const discoveryProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 7,
    },
  });
  const capability: CapabilityProvider = {
    id: "reference_capabilities",
    kind: "capability",
    scope: "general",
    async search() {
      return {
        entries: [],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
    async list() {
      return {
        items: [
          {
            id: "look_skill",
            ownerId: "reference_capabilities",
            providerId: "reference_capabilities",
            name: "Look",
            description: "Observe the current location.",
            kind: "tool",
            availability: "available",
            usage: { type: "tool", executionToolName: "game__look" },
          },
        ],
        truncated: false,
      };
    },
  };
  const model = createFakeProvider([
    toolResponse([
      {
        id: "call_discover_capability",
        name: TOOL_PACKAGE_TOOL_NAMES.discover,
        arguments: { query: "capability" },
      },
    ]),
    toolResponse([
      {
        id: "call_load_capability",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "capability-access" },
      },
    ]),
    toolResponse([
      {
        id: "call_list",
        name: "capability__list",
        arguments: { query: "look" },
      },
    ]),
    toolResponse([
      {
        id: "call_discover_tool",
        name: TOOL_PACKAGE_TOOL_NAMES.discover,
        arguments: { query: "game__look" },
      },
    ]),
    toolResponse([
      {
        id: "call_load_work",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "game-access" },
      },
    ]),
    toolResponse([
      { id: "call_look", name: "game__look", arguments: {} },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(model, discoveryProfiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
      generalProviders: [capability],
    },
    toolPackages: {
      mode: "progressive",
      packages: [
        ...createReferenceToolPackages(),
        gameAccessPackage(),
      ],
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_ref",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.status, "completed");
  assert.equal(model.requests.length, 7);
  for (const index of [0, 1, 2, 3, 4]) {
    assert.equal(
      toolNamesOf(index, model.requests).includes("game__look"),
      false,
      `game__look must be undisclosed before its package loads (${index})`
    );
  }

  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const toolResult = (toolName: string) =>
    transcript.find(
      (entry) =>
        entry.message.role === "tool" &&
        metadataOf(entry.message).toolName === toolName
    )?.message;
  const capabilityList = JSON.parse(
    toolResult("capability__list")?.content ?? ""
  ) as {
    items: Array<{
      usage: { type: string; executionToolName?: string };
    }>;
  };
  assert.equal(
    capabilityList.items[0]?.usage.executionToolName,
    "game__look"
  );
  // The last discover result is the tool-name lookup; the first found the
  // capability package.
  const toolDiscovery = (
    transcript.filter(
      (entry) =>
        entry.message.role === "tool" &&
        metadataOf(entry.message).toolName ===
          TOOL_PACKAGE_TOOL_NAMES.discover
    )
  ).at(-1)?.message;
  const parsedToolDiscovery = JSON.parse(
    toolDiscovery?.content ?? ""
  ) as {
    items: Array<{ id: string; matchedBy: string }>;
  };
  assert.deepEqual(
    parsedToolDiscovery.items.map((item) => item.id),
    ["game-access"]
  );
  assert.equal(parsedToolDiscovery.items[0]?.matchedBy, "fields");

  assert.ok(toolNamesOf(5, model.requests).includes("game__look"));
  assert.match(
    toolResult("game__look")?.content ?? "",
    /reference room/
  );
});

test("progressive disclosure discovers, loads, and uses P7 resources", async (t) => {
  const model = createFakeProvider([
    toolResponse([
      {
        id: "call_discover",
        name: TOOL_PACKAGE_TOOL_NAMES.discover,
        arguments: { query: "resource" },
      },
    ]),
    toolResponse([
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "resource-access" },
      },
    ]),
    toolResponse([
      {
        id: "call_query",
        name: "resource__query",
        arguments: { source: "knowledge", query: "furnace" },
      },
    ]),
    toolResponse([
      {
        id: "call_read",
        name: "resource__read",
        arguments: {
          providerId: "wiki",
          documentId: "rules",
          version: "2.0",
          section: "overview",
          contentHash: "hash_v2.0",
        },
      },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(model, profiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      residentToolNames: ["game__look"],
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_ref",
  });

  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.modelCallCount, 5);

  const first = toolNamesOf(0, model.requests);
  for (const name of Object.values(TOOL_PACKAGE_TOOL_NAMES)) {
    assert.ok(first.includes(name), name);
  }
  assert.ok(first.includes("game__look"));
  assert.equal(first.includes("resource__query"), false);
  assert.equal(first.includes("capability__list"), false);

  const afterLoad = toolNamesOf(2, model.requests);
  assert.ok(afterLoad.includes("resource__query"));
  assert.ok(afterLoad.includes("resource__read"));
  assert.equal(afterLoad.includes("capability__list"), false);

  const guidance = (model.requests[2]?.messages ?? [])
    .map((message) => message.content ?? "")
    .join("\n");
  assert.match(guidance, /\[resource-access@1\.1\.0\]/);
  assert.match(guidance, /resource__query takes a source/);

  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const toolMessage = (toolName: string) =>
    transcript.find(
      (entry) =>
        entry.message.role === "tool" &&
        metadataOf(entry.message).toolName === toolName
    )?.message;
  assert.equal(
    metadataOf(toolMessage(TOOL_PACKAGE_TOOL_NAMES.discover)!).toolResultStatus,
    "completed"
  );
  assert.equal(
    metadataOf(toolMessage(TOOL_PACKAGE_TOOL_NAMES.load)!).toolResultStatus,
    "completed"
  );
  assert.match(toolMessage("resource__query")?.content ?? "", /furnace/);
  assert.match(
    toolMessage("resource__read")?.content ?? "",
    /Version 2 rule/
  );
});

test("all mode preserves the registered tool view", async (t) => {
  const model = createFakeProvider([textResponse("done")]);
  const harness = await createRuntimeHarness(model, profiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({ worldSessionId: "world_ref" });
  await runtime.run({ trigger: { type: "user_input", content: "go" } });

  const names = toolNamesOf(0, model.requests);
  assert.ok(names.includes("resource__query"));
  assert.ok(names.includes("game__look"));
  assert.equal(names.includes(TOOL_PACKAGE_TOOL_NAMES.load), false);
  assert.equal(
    (model.requests[0]?.messages ?? []).some((message) =>
      (message.content ?? "").includes("System tool packages:")
    ),
    false
  );
});

test("progressive mode without a resource provider reports unavailable tools", async (t) => {
  const model = createFakeProvider([
    toolResponse([
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "resource-access" },
      },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(model, profiles, {
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_no_adapter",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.status, "completed");
  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const loadMessage = transcript.find(
    (entry) =>
      entry.message.role === "tool" &&
      metadataOf(entry.message).toolName === TOOL_PACKAGE_TOOL_NAMES.load
  )?.message;
  assert.ok(loadMessage !== undefined);
  assert.equal(metadataOf(loadMessage).toolResultStatus, "failed");
  assert.equal(metadataOf(loadMessage).errorCode, "unavailable");
});

test("toolPackages configuration is validated eagerly", async () => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  const invalidCases: Array<{ name: string; toolPackages: unknown }> = [
    { name: "non-object", toolPackages: "progressive" },
    { name: "null mode", toolPackages: { mode: null } },
    { name: "null packages", toolPackages: { mode: "progressive", packages: null } },
    {
      name: "null residents",
      toolPackages: { mode: "progressive", residentToolNames: null },
    },
    {
      name: "null preloads",
      toolPackages: { mode: "progressive", preloadedPackageIds: null },
    },
    {
      name: "empty preload id",
      toolPackages: { mode: "progressive", preloadedPackageIds: [""] },
    },
    {
      name: "oversized preload id",
      toolPackages: {
        mode: "progressive",
        preloadedPackageIds: ["x".repeat(65)],
      },
    },
    {
      name: "all mode with packages",
      toolPackages: {
        mode: "all",
        packages: createReferenceToolPackages(),
      },
    },
    { name: "invalid mode", toolPackages: { mode: "sometimes" } },
    {
      name: "invalid package",
      toolPackages: {
        mode: "progressive",
        packages: [{ manifest: {}, documents: [] }],
      },
    },
    {
      name: "invalid limits",
      toolPackages: {
        mode: "progressive",
        limits: { maxVisibleTools: 0 },
      },
    },
    {
      name: "invalid residents",
      toolPackages: {
        mode: "progressive",
        residentToolNames: "resident",
      },
    },
    {
      name: "invalid preloads",
      toolPackages: {
        mode: "progressive",
        preloadedPackageIds: "alpha",
      },
    },
  ];

  try {
    for (const { name, toolPackages } of invalidCases) {
      assert.throws(
        () =>
          createMindRuntimeInst({
            model: createFakeProvider([]),
            storage,
            prompts: {
              systemPrompt: () => "SYSTEM",
              runtimeInstructions: () => "",
            },
            profiles,
            toolPackages: toolPackages as never,
          }),
        (error: unknown) => {
          assert.ok(isMindRuntimeError(error), name);
          assert.equal(error.code, "invalid_configuration", name);
          return true;
        },
        name
      );
    }
  } finally {
    await storage.close();
  }
});

test("explicit all mode without package configuration is accepted", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { toolPackages: { mode: "all" } }
  );
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  assert.ok(runtime !== undefined);
});

test("loading a package does not grant execution permission", async (t) => {
  let acts = 0;
  const wiki = createWikiProvider();
  const adapter: GameAdapterPort = {
    manifest: {
      adapterId: "adapter_ref",
      gameId: "game_ref",
      extensionVersion: "1.0.0",
      capabilities: ["knowledge", "act"],
      eventTypes: [],
    },
    getResourceProviders: () => [wiki],
    getToolProviders: () => [
      {
        getTools: () => [
          testTool({
            name: "game__act",
            description: "Perform a session side effect.",
            sideEffect: "session",
            handler: async () => {
              acts += 1;
              return { status: "completed", content: "acted" };
            },
          }),
        ],
      },
    ],
  };
  const model = createFakeProvider([
    toolResponse([
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "action-access" },
      },
    ]),
    toolResponse([{ id: "call_act", name: "game__act" }]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(model, profiles, {
    adapter: {
      adapter,
      binding: adapterBinding,
      principalKey: "user_ref",
    },
    toolPackages: {
      mode: "progressive",
      packages: [
        {
          manifest: {
            id: "action-access",
            version: "1.0.0",
            title: "Action access",
            description: "Reference package exposing a session tool.",
            tags: ["action"],
            toolNames: ["game__act"],
            quickGuide: "game__act performs a session side effect.",
            documents: [],
          },
          documents: [],
        },
      ],
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_ref",
  });
  await runtime.run({ trigger: { type: "user_input", content: "go" } });

  assert.equal(acts, 0);
  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const actMessage = transcript.find(
    (entry) =>
      entry.message.role === "tool" &&
      metadataOf(entry.message).toolName === "game__act"
  )?.message;
  assert.ok(actMessage !== undefined);
  assert.equal(metadataOf(actMessage).errorCode, "permission_denied");
});

test("caller access policy overrides built-in management authorization", async (t) => {
  const model = createFakeProvider([
    toolResponse([
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "resource-access" },
      },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(model, profiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
    },
    tools: {
      accessPolicy: {
        async check({ tool }) {
          return tool.name === TOOL_PACKAGE_TOOL_NAMES.load
            ? {
                allowed: false as const,
                code: "permission_denied" as const,
                reason: "caller denied package loading",
              }
            : { allowed: true as const };
        },
      },
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      residentToolNames: ["game__look"],
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_ref",
  });
  await runtime.run({ trigger: { type: "user_input", content: "go" } });

  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const loadMessage = transcript.find(
    (entry) =>
      entry.message.role === "tool" &&
      metadataOf(entry.message).toolName === TOOL_PACKAGE_TOOL_NAMES.load
  )?.message;
  assert.ok(loadMessage !== undefined);
  assert.equal(metadataOf(loadMessage).errorCode, "permission_denied");
  assert.equal(
    toolNamesOf(1, model.requests).includes("resource__query"),
    false
  );
});

test("preloaded packages are visible on the first model call", async (t) => {
  const model = createFakeProvider([textResponse("done")]);
  const harness = await createRuntimeHarness(model, profiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      residentToolNames: ["game__look"],
      preloadedPackageIds: ["resource-access"],
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({ worldSessionId: "world_ref" });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.status, "completed");
  const names = toolNamesOf(0, model.requests);
  assert.ok(names.includes("resource__query"));
  assert.ok(names.includes("resource__read"));
  const guidance = (model.requests[0]?.messages ?? [])
    .map((message) => message.content ?? "")
    .join("\n");
  assert.match(guidance, /\[resource-access@1\.1\.0\]/);
});

test("valid disclosure limits are applied by the controller", async (t) => {
  const model = createFakeProvider([]);
  const harness = await createRuntimeHarness(model, profiles, {
    toolPackages: {
      mode: "progressive",
      packages: [],
      limits: { maxVisibleTools: 3 },
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  await runtime.createSession({ worldSessionId: "world_no_adapter" });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.endReason, "internal_error");
  assert.equal(model.requests.length, 0);
});

test("progressive keeps the default request bounded and the same knowledge result", (t) => {
  const estimateRequest = (request: {
    tools: Array<{
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    }>;
    messages: Array<{ content?: string }>;
  }) => {
    const estimator = createTokenEstimator();
    const schemaTokens = request.tools.reduce(
      (total, tool) => total + estimator.estimateTool(tool),
      0
    );
    const messageTokens = request.messages.reduce(
      (total, message) =>
        total + estimator.estimateText(message.content ?? ""),
      0
    );
    const guidanceMessage = request.messages.find((message) =>
      (message.content ?? "").includes("System tool packages:")
    )?.content;
    return {
      toolCount: request.tools.length,
      schemaTokens,
      messageTokens,
      guidanceChars: guidanceMessage?.length ?? 0,
      guidanceTokens:
        guidanceMessage === undefined
          ? 0
          : estimator.estimateText(guidanceMessage),
    };
  };

  const allModel = createFakeProvider([
    toolResponse([
      {
        id: "call_query",
        name: "resource__query",
        arguments: { source: "knowledge", query: "furnace" },
      },
    ]),
    toolResponse([
      {
        id: "call_read",
        name: "resource__read",
        arguments: {
          providerId: "wiki",
          documentId: "rules",
          version: "2.0",
          section: "overview",
          contentHash: "hash_v2.0",
        },
      },
    ]),
    textResponse("done"),
  ]);
  const progressiveModel = createFakeProvider([
    toolResponse([
      {
        id: "call_discover",
        name: TOOL_PACKAGE_TOOL_NAMES.discover,
        arguments: { query: "resource" },
      },
    ]),
    toolResponse([
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "resource-access" },
      },
    ]),
    toolResponse([
      {
        id: "call_query",
        name: "resource__query",
        arguments: { source: "knowledge", query: "furnace" },
      },
    ]),
    toolResponse([
      {
        id: "call_read",
        name: "resource__read",
        arguments: {
          providerId: "wiki",
          documentId: "rules",
          version: "2.0",
          section: "overview",
          contentHash: "hash_v2.0",
        },
      },
    ]),
    textResponse("done"),
  ]);

  return (async () => {
    const allHarness = await createRuntimeHarness(allModel, profiles, {
      adapter: {
        adapter: createReferenceAdapter(),
        binding: adapterBinding,
        principalKey: "user_ref",
      },
    });
    const progressiveHarness = await createRuntimeHarness(
      progressiveModel,
      profiles,
      {
        adapter: {
          adapter: createReferenceAdapter(),
          binding: adapterBinding,
          principalKey: "user_ref",
        },
        toolPackages: {
          mode: "progressive",
          packages: createReferenceToolPackages(),
        },
      }
    );
    let allRuntime: ReturnType<typeof createMindRuntimeInst> | undefined;
    let progressiveRuntime:
      | ReturnType<typeof createMindRuntimeInst>
      | undefined;
    try {
      allRuntime = createMindRuntimeInst(allHarness.options);
      const allSession = await allRuntime.createSession({
        worldSessionId: "world_ref",
      });
      const allResult = await allRuntime.run({
        trigger: { type: "user_input", content: "go" },
      });

      progressiveRuntime = createMindRuntimeInst(progressiveHarness.options);
      const progressiveSession = await progressiveRuntime.createSession({
        worldSessionId: "world_ref",
      });
      const progressiveResult = await progressiveRuntime.run({
        trigger: { type: "user_input", content: "go" },
      });

      const allFirst = estimateRequest(allModel.requests[0]!);
      const progressiveFirst = estimateRequest(
        progressiveModel.requests[0]!
      );
      const allTotalInput = allModel.requests.reduce((total, request) => {
        const cost = estimateRequest(request);
        return total + cost.schemaTokens + cost.messageTokens;
      }, 0);
      const progressiveTotalInput = progressiveModel.requests.reduce(
        (total, request) => {
          const cost = estimateRequest(request);
          return total + cost.schemaTokens + cost.messageTokens;
        },
        0
      );

      assert.ok(progressiveFirst.toolCount < allFirst.toolCount);
      assert.equal(
        allModel.requests[0]?.tools.some(
          (tool) => tool.name === "resource__query"
        ),
        true
      );
      assert.equal(
        progressiveModel.requests[0]?.tools.some(
          (tool) => tool.name === "resource__query"
        ),
        false
      );
      assert.ok(progressiveFirst.guidanceChars > 0);
      assert.equal(allResult.modelCallCount, 3);
      assert.equal(progressiveResult.modelCallCount, 5);

      const allTranscript = await allHarness.storage.read(async (stores) =>
        stores.transcript.read(allSession.id)
      );
      const progressiveTranscript = await progressiveHarness.storage.read(
        async (stores) => stores.transcript.read(progressiveSession.id)
      );
      const toolMessageOf = (
        transcript: typeof allTranscript,
        toolName: string
      ) =>
        transcript.find(
          (entry) =>
            entry.message.role === "tool" &&
            metadataOf(entry.message).toolName === toolName
        )?.message;
      const allQuery = toolMessageOf(allTranscript, "resource__query");
      const progressiveQuery = toolMessageOf(
        progressiveTranscript,
        "resource__query"
      );
      const allRead = toolMessageOf(allTranscript, "resource__read");
      const progressiveRead = toolMessageOf(
        progressiveTranscript,
        "resource__read"
      );
      const discoverResult = toolMessageOf(
        progressiveTranscript,
        TOOL_PACKAGE_TOOL_NAMES.discover
      );
      const normalizeScopedHandles = (content: string | undefined): string =>
        (content ?? "").replace(/\b(doc|cur|sk)_[0-9a-f]{4}_(\d+)\b/g, "$1_<scope>_$2");
      assert.match(allQuery?.content ?? "", /furnace/);
      assert.match(allQuery?.content ?? "", /\bdoc_[0-9a-f]{4}_1\b/);
      assert.equal(
        normalizeScopedHandles(progressiveQuery?.content),
        normalizeScopedHandles(allQuery?.content)
      );
      assert.match(allRead?.content ?? "", /Version 2 rule/);
      assert.equal(
        normalizeScopedHandles(progressiveRead?.content),
        normalizeScopedHandles(allRead?.content)
      );

      t.diagnostic(
        JSON.stringify({
          allFirst,
          progressiveFirst,
          allTotalSchemaAndTextEstimate: allTotalInput,
          progressiveTotalSchemaAndTextEstimate: progressiveTotalInput,
          allModelCalls: allResult.modelCallCount,
          progressiveModelCalls: progressiveResult.modelCallCount,
          allToolCalls: allResult.toolCallCount,
          progressiveToolCalls: progressiveResult.toolCallCount,
          discoverResponseChars: discoverResult?.content?.length ?? 0,
          readResponseChars: progressiveRead?.content?.length ?? 0,
          loadStatus: (() => {
            const load = toolMessageOf(
              progressiveTranscript,
              TOOL_PACKAGE_TOOL_NAMES.load
            );
            return load === undefined
              ? null
              : metadataOf(load).toolResultStatus;
          })(),
          sameKnowledgeResult:
            progressiveQuery?.content === allQuery?.content &&
            progressiveRead?.content === allRead?.content,
        })
      );
    } finally {
      await progressiveRuntime?.shutdown();
      await allRuntime?.shutdown();
      await progressiveHarness.cleanup();
      await allHarness.cleanup();
    }
  })();
});

test("a new all-mode instance rolls back without rewriting history", async (t) => {
  const progressiveModel = createFakeProvider([textResponse("first")]);
  const harness = await createRuntimeHarness(progressiveModel, profiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      residentToolNames: ["game__look"],
    },
  });
  let progressive: ReturnType<typeof createMindRuntimeInst> | undefined;
  let rolledBack: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await rolledBack?.shutdown();
    } finally {
      try {
        await progressive?.shutdown();
      } finally {
        await harness.cleanup();
      }
    }
  });
  progressive = createMindRuntimeInst(harness.options);
  const session = await progressive.createSession({
    worldSessionId: "world_ref",
  });
  await progressive.run({
    trigger: { type: "user_input", content: "before rollback" },
  });
  const before = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  await progressive.shutdown();

  const allModel = createFakeProvider([
    toolResponse([{ id: "call_look", name: "game__look" }]),
    textResponse("second"),
  ]);
  rolledBack = createMindRuntimeInst({
    ...harness.options,
    model: allModel,
    toolPackages: undefined,
  });
  const restored = await rolledBack.restoreSession(session.id);
  assert.equal(restored.ready, true);
  await rolledBack.run({
    trigger: { type: "user_input", content: "after rollback" },
  });

  const names = toolNamesOf(0, allModel.requests);
  assert.ok(names.includes("resource__query"));
  assert.ok(names.includes("game__look"));
  assert.equal(names.includes(TOOL_PACKAGE_TOOL_NAMES.load), false);

  const after = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  assert.ok(after.length > before.length);
  assert.deepEqual(
    after.slice(0, before.length),
    before,
    "rollback appends without rewriting the prior transcript prefix"
  );
  assert.ok(
    after.some(
      (entry) =>
        entry.message.role === "user" &&
        entry.message.content === "before rollback"
    )
  );
  assert.ok(
    after.some(
      (entry) =>
        entry.message.role === "assistant" &&
        entry.message.content === "first"
    )
  );
  const lookResult = after.find(
    (entry) =>
      entry.message.role === "tool" &&
      metadataOf(entry.message).toolName === "game__look"
  )?.message;
  assert.match(lookResult?.content ?? "", /reference room/);
});

test("load is rejected when the Run tool-definition limit is tighter", async (t) => {
  const tightProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 2,
      context: {
        ...DEFAULT_FAST_REASONING_TEMPLATE.context,
        maxToolDefinitions: 4,
      },
    },
  });
  const model = createFakeProvider([
    toolResponse([
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "game-access" },
      },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(model, tightProfiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
    },
    toolPackages: {
      mode: "progressive",
      packages: [gameAccessPackage()],
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_ref",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.status, "completed");
  assert.equal(model.requests.length, 2);
  assert.equal(toolNamesOf(1, model.requests).length, 4);
  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const loadMessage = transcript.find(
    (entry) =>
      entry.message.role === "tool" &&
      metadataOf(entry.message).toolName === TOOL_PACKAGE_TOOL_NAMES.load
  )?.message;
  assert.ok(loadMessage !== undefined);
  assert.equal(metadataOf(loadMessage).errorCode, "budget_exceeded");
});

test("Run fixed-token derivation rejects an oversized package", async (t) => {
  const probeTools = Array.from({ length: 8 }, (_, index) =>
    testTool({ name: `probe__tool${index}` })
  );
  const tokenProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 2,
      maxOutputTokens: 200,
      context: {
        ...DEFAULT_FAST_REASONING_TEMPLATE.context,
        budget: {
          ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
          maxInputTokens: 4_000,
          maxOutputTokens: 200,
        },
      },
    },
  });
  const model = createFakeProvider([
    toolResponse([
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "probe-access" },
      },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(model, tokenProfiles, {
    prompts: {
      systemPrompt: () => "S".repeat(8_000),
      runtimeInstructions: () => "",
    },
    adapter: {
      adapter: {
        manifest: {
          adapterId: "adapter_probe",
          gameId: "game_probe",
          extensionVersion: "1.0.0",
          capabilities: [],
          eventTypes: [],
        },
        getToolProviders: () => [{ getTools: () => probeTools }],
      },
      binding: {
        ...adapterBinding,
        adapterId: "adapter_probe",
      },
      principalKey: "user_probe",
    },
    toolPackages: {
      mode: "progressive",
      packages: [
        {
          manifest: {
            id: "probe-access",
            version: "1.0.0",
            title: "Probe access",
            description: "Package with many tool schemas.",
            tags: ["probe"],
            toolNames: probeTools.map((tool) => tool.name),
            quickGuide: "Use the probe tools.",
            documents: [],
          },
          documents: [],
        },
      ],
    },
  });
  let runtime: ReturnType<typeof createMindRuntimeInst> | undefined;
  t.after(async () => {
    try {
      await runtime?.shutdown();
    } finally {
      await harness.cleanup();
    }
  });
  runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_probe",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });

  assert.equal(result.status, "completed");
  assert.equal(model.requests.length, 2);
  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const loadMessage = transcript.find(
    (entry) =>
      entry.message.role === "tool" &&
      metadataOf(entry.message).toolName === TOOL_PACKAGE_TOOL_NAMES.load
  )?.message;
  assert.ok(loadMessage !== undefined);
  const metadata = metadataOf(loadMessage);
  assert.equal(metadata.errorCode, "budget_exceeded");
  const details = metadata.details as Record<string, unknown>;
  assert.equal(typeof details.fixedTokens, "number");
  assert.equal(typeof details.maxInputTokens, "number");
});

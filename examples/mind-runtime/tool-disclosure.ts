import type { ContextPromptSource } from "../../packages/core/src/context/types.ts";
import type { DocumentReference } from "../../packages/core/src/context/types.ts";
import type {
  KnowledgeProvider,
  ResourceReadRequest,
} from "../../packages/core/src/extensions/types.ts";
import type { ModelResponse } from "../../packages/core/src/protocol/model.ts";
import type { ModelProvider } from "../../packages/core/src/providers/model-provider.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "../../packages/core/src/reasoning/profiles.ts";
import { createMindRuntimeInst } from "../../packages/core/src/runtime/index.ts";
import { createInMemorySessionStorage } from "../../packages/core/src/session/in-memory-storage.ts";
import {
  TOOL_PACKAGE_TOOL_NAMES,
  createReferenceToolPackages,
} from "../../packages/core/src/tool-packages/index.ts";
import type { RegisteredTool } from "../../packages/core/src/tools/types.ts";

const prompts: ContextPromptSource = {
  systemPrompt: () =>
    "You are a reference agent. Discover and use system tools when needed.",
  runtimeInstructions: () => "",
};

const reference: DocumentReference = {
  id: "ref_rules",
  source: "knowledge",
  documentId: "rules",
  version: "1.0",
  contentHash: "hash_v1",
};

const knowledge: KnowledgeProvider = {
  id: "reference_wiki",
  kind: "knowledge",
  scope: "general",
  async search() {
    return {
      entries: [
        {
          id: "rules_1",
          type: "knowledge",
          source: "knowledge",
          sourceId: "rules",
          sourceVersion: "1.0",
          contentHash: "hash_v1",
          content: "A reference furnace needs eight cobblestone.",
          title: "Reference rules",
          createdAt: 1_000,
          provenance: "source",
          freshness: "historical",
          references: ["rules"],
        },
      ],
      references: [reference],
      completeness: "complete",
      issues: [],
      truncated: false,
    };
  },
  async read(request: ResourceReadRequest) {
    if (request.ref.documentId !== "rules") {
      return null;
    }
    return {
      ref: {
        providerId: "reference_wiki",
        documentId: "rules",
        version: "1.0",
        contentHash: "hash_v1",
      },
      entry: {
        id: "rules_1",
        type: "knowledge",
        source: "knowledge",
        sourceId: "rules",
        sourceVersion: "1.0",
        contentHash: "hash_v1",
        content: "A reference furnace needs eight cobblestone.",
        title: "Reference rules",
        createdAt: 1_000,
        provenance: "source",
        freshness: "historical",
        references: ["rules"],
      },
      references: [reference],
      truncated: false,
    };
  },
};

const lookTool: RegisteredTool = {
  name: "game__look",
  description: "Look around the current location.",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  category: "information",
  executionMode: "immediate",
  sideEffect: "none",
  availability: "available",
  version: "1",
  permissions: [],
  async handler() {
    return {
      status: "completed",
      content: "You see a reference room with a furnace.",
    };
  },
};

const responses: ModelResponse[] = [
  {
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "call_discover",
        name: TOOL_PACKAGE_TOOL_NAMES.discover,
        arguments: { query: "resource" },
      },
    ],
    metadata: { providerId: "fake", model: "fast-model" },
  },
  {
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "call_load",
        name: TOOL_PACKAGE_TOOL_NAMES.load,
        arguments: { packageId: "resource-access" },
      },
    ],
    metadata: { providerId: "fake", model: "fast-model" },
  },
  {
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "call_query",
        name: "resource__query",
        arguments: { source: "knowledge", query: "furnace" },
      },
    ],
    metadata: { providerId: "fake", model: "fast-model" },
  },
  {
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "call_read",
        name: "resource__read",
        arguments: {
          providerId: "reference_wiki",
          documentId: "rules",
          version: "1.0",
          contentHash: "hash_v1",
        },
      },
    ],
    metadata: { providerId: "fake", model: "fast-model" },
  },
  {
    finishReason: "stop",
    content: "The reference rules were read through the loaded package.",
    metadata: { providerId: "fake", model: "fast-model" },
  },
];

let responseIndex = 0;
const model: ModelProvider = {
  id: "fake",
  async generate() {
    const response = responses[responseIndex];
    responseIndex += 1;
    if (response === undefined) {
      throw new Error("the example exhausted its fake model responses");
    }
    return response;
  },
};

const storage = createInMemorySessionStorage();
await storage.init();

const runtime = createMindRuntimeInst({
  model,
  storage,
  prompts,
  profiles: buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 6,
    },
  }),
  adapter: {
    adapter: {
      manifest: {
        adapterId: "reference_adapter",
        gameId: "reference_game",
        extensionVersion: "1.0.0",
        capabilities: ["knowledge", "look"],
        eventTypes: [],
      },
      getResourceProviders: () => [knowledge],
      getToolProviders: () => [{ getTools: () => [lookTool] }],
    },
    binding: {
      adapterId: "reference_adapter",
      worldKey: "reference_world",
      executionBindingKey: "reference_execution",
    },
    principalKey: "reference_user",
  },
  toolPackages: {
    mode: "progressive",
    packages: createReferenceToolPackages(),
    residentToolNames: ["game__look"],
  },
});

try {
  const session = await runtime.createSession({
    worldSessionId: "reference_world",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "Read the reference rules." },
  });
  const transcript = await storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const lastTool = [...transcript]
    .reverse()
    .find((entry) => entry.message.role === "tool");
  console.log(
    JSON.stringify({
      status: result.status,
      endReason: result.endReason,
      modelCalls: result.modelCallCount,
      toolCalls: result.toolCallCount,
      lastTool: lastTool?.message.content,
    })
  );
} finally {
  const cleanup = await runtime.shutdown();
  if (cleanup.status !== "completed" || cleanup.pending.length > 0) {
    process.stderr.write(
      `shutdown incomplete: ${JSON.stringify({
        status: cleanup.status,
        pending: cleanup.pending,
        failed: cleanup.failed,
      })}\n`
    );
    process.exitCode = 1;
  } else {
    await storage.close();
  }
}

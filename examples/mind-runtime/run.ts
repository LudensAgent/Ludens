import type { ContextPromptSource } from "../../packages/core/src/context/types.ts";
import type { KnowledgeProvider } from "../../packages/core/src/extensions/types.ts";
import type { ModelResponse } from "../../packages/core/src/protocol/model.ts";
import type { ModelProvider } from "../../packages/core/src/providers/model-provider.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "../../packages/core/src/reasoning/profiles.ts";
import {
  createMindRuntimeInst,
} from "../../packages/core/src/runtime/index.ts";
import { createInMemorySessionStorage } from "../../packages/core/src/session/in-memory-storage.ts";
import type { RegisteredTool } from "../../packages/core/src/tools/types.ts";

const prompts: ContextPromptSource = {
  systemPrompt: () => "You are a game agent. Use tools to observe the world.",
  runtimeInstructions: () => "",
};

const knowledge: KnowledgeProvider = {
  id: "reference_wiki",
  kind: "knowledge",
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
    toolCalls: [{ id: "call_look", name: "game__look", arguments: {} }],
    metadata: { providerId: "fake", model: "fast-model" },
  },
  {
    finishReason: "stop",
    content: "I see a reference room with a furnace.",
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
      maxModelCalls: 4,
    },
  }),
  tools: {
    accessPolicy: {
      async check() {
        return { allowed: true };
      },
    },
  },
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
      async getInitialContext() {
        return {
          summary: "A reference room with a furnace.",
          capabilities: ["look"],
          gameVersion: "1.0",
        };
      },
    },
    binding: {
      adapterId: "reference_adapter",
      worldKey: "world_demo",
      executionBindingKey: "exec_demo",
    },
    principalKey: "example_user",
  },
});

try {
  const session = await runtime.createSession({
    worldSessionId: "world_demo",
  });
  const result = await runtime.run({
    trigger: {
      type: "user_input",
      content: "Look around and tell me what you see.",
    },
  });
  const status = await runtime.getSessionStatus(session.id);
  const transcript = await storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );

  console.log(
    JSON.stringify(
      {
        sessionId: session.id,
        runStatus: result.status,
        endReason: result.endReason,
        modelCalls: result.modelCallCount,
        toolCalls: result.toolCallCount,
        adapterActive: status.adapterView?.adapterId ?? null,
        transcriptMessages: transcript.length,
        finalMessage: result.finalMessage?.content ?? null,
      },
      null,
      2
    )
  );

  await runtime.closeSession(session.id);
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

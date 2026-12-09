import assert from "node:assert/strict";
import test from "node:test";

import { AgentLoopError } from "@ludensagent/core/agent/errors.ts";
import { createSimpleAgentRequestBuilder } from "@ludensagent/core/agent/request-builder.ts";
import type { SimpleAgentRequestBuilderOptions } from "@ludensagent/core/agent/request-builder.ts";
import { isProviderError } from "@ludensagent/core/protocol/errors.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { createEchoTool } from "@ludensagent/core/tools/examples/index.ts";
import {
  assistantToolCall,
  createInMemoryHarness,
  userMessage,
} from "../session/helpers.ts";

const baseBudget = {
  maxModelCalls: 2,
  maxToolCalls: 2,
  maxDurationMs: 1_000,
};

function optionsOf(
  sessions: SimpleAgentRequestBuilderOptions["sessions"],
  overrides: Partial<SimpleAgentRequestBuilderOptions> = {}
): SimpleAgentRequestBuilderOptions {
  return {
    sessions,
    model: "fake-model",
    maxOutputTokens: 128,
    ...overrides,
  };
}

test("builds a request from transcript messages and the budget", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    await harness.manager.appendMessages(session.id, [
      userMessage("msg_1", session.id),
      {
        id: "msg_2",
        role: "assistant",
        content: "hello",
        createdAt: 1001,
        metadata: { sessionId: session.id },
      },
      userMessage("msg_3", session.id),
    ]);

    let requestSequence = 0;
    const builder = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager, {
        systemPrompt: "You are Ludens.",
        reasoning: { enabled: false },
        generateRequestId: () => `mcall_${++requestSequence}`,
        clock: () => 5_000,
      })
    );

    const echo = createEchoTool();
    const request = await builder.build({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "fast",
      tools: [
        {
          name: echo.name,
          description: echo.description,
          parameters: echo.parameters,
        },
      ],
      budget: { ...baseBudget, maxOutputTokens: 99 },
    });

    assert.equal(request.requestId, "mcall_1");
    assert.equal(request.model, "fake-model");
    assert.equal(request.maxOutputTokens, 99);
    assert.deepEqual(request.reasoning, { enabled: false });
    assert.deepEqual(request.metadata, {
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "fast",
    });
    assert.equal(request.tools.length, 1);
    assert.deepEqual(
      request.messages.map((message) => message.role),
      ["system", "user", "assistant", "user"]
    );
    assert.equal(request.messages[0].content, "You are Ludens.");
    assert.equal(request.messages[0].id, `msg_system_${session.id}`);
    assert.deepEqual(
      request.messages.slice(1).map((message) => message.id),
      ["msg_1", "msg_2", "msg_3"]
    );

    const fallback = await builder.build({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "deliberate",
      tools: [],
      budget: baseBudget,
    });
    assert.equal(fallback.maxOutputTokens, 128);
    assert.equal(fallback.reasoning?.enabled, false);
  } finally {
    await harness.cleanup();
  }
});

test("merges active context with transcript messages after the anchor", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    await harness.manager.appendMessages(session.id, [
      userMessage("msg_1", session.id),
      {
        id: "msg_2",
        role: "assistant",
        content: "hello",
        createdAt: 1001,
        metadata: { sessionId: session.id },
      },
      userMessage("msg_3", session.id),
    ]);
    const transcript = await harness.manager.getTranscript(session.id);
    await harness.manager.saveActiveContext(session.id, {
      sessionId: session.id,
      version: 0,
      transcriptAnchor: 2,
      items: [
        { message: transcript[0], transcriptSequence: 1 },
        { message: transcript[1], transcriptSequence: 2 },
      ],
      documentRefs: [],
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    const builder = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager, { systemPrompt: "stable prompt" })
    );
    const request = await builder.build({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "fast",
      tools: [],
      budget: baseBudget,
    });

    assert.deepEqual(
      request.messages.map((message) => message.id),
      [`msg_system_${session.id}`, "msg_1", "msg_2", "msg_3"]
    );
    assert.ok((request.messages[0].createdAt ?? 0) > 0);
  } finally {
    await harness.cleanup();
  }
});

test("trims history without splitting tool-call groups", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    const messages: MindMessage[] = [
      userMessage("msg_user", session.id),
      {
        id: "msg_assistant_calls",
        role: "assistant",
        createdAt: 1_001,
        toolCalls: [
          { id: "call_1", name: "test__first", arguments: {} },
          { id: "call_2", name: "test__second", arguments: {} },
        ],
        metadata: { sessionId: session.id },
      },
      {
        id: "msg_tool_1",
        role: "tool",
        toolCallId: "call_1",
        content: "one",
        createdAt: 1_002,
        metadata: { sessionId: session.id, toolResultStatus: "completed" },
      },
      {
        id: "msg_tool_2",
        role: "tool",
        toolCallId: "call_2",
        content: "two",
        createdAt: 1_003,
        metadata: { sessionId: session.id, toolResultStatus: "completed" },
      },
      {
        id: "msg_final",
        role: "assistant",
        content: "final",
        createdAt: 1_004,
        metadata: { sessionId: session.id },
      },
      userMessage("msg_latest", session.id),
    ];
    await harness.manager.appendMessages(session.id, messages);

    const build = async (maxHistoryMessages: number) => {
      const builder = createSimpleAgentRequestBuilder(
        optionsOf(harness.manager, { maxHistoryMessages })
      );
      return builder.build({
        sessionId: session.id,
        turnId: "turn_1",
        runId: "run_1",
        reasoningMode: "fast",
        tools: [],
        budget: baseBudget,
      });
    };

    const cutGroup = await build(3);
    assert.deepEqual(
      cutGroup.messages.map((message) => message.id),
      ["msg_final", "msg_latest"]
    );

    const keptGroup = await build(5);
    assert.deepEqual(
      keptGroup.messages.map((message) => message.id),
      [
        "msg_assistant_calls",
        "msg_tool_1",
        "msg_tool_2",
        "msg_final",
        "msg_latest",
      ]
    );
    assert.deepEqual(
      keptGroup.messages[0].toolCalls?.map((call) => call.id),
      ["call_1", "call_2"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("applies the default history bound", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    const messages = Array.from({ length: 101 }, (_, index) =>
      userMessage(`msg_${index}`, session.id)
    );
    await harness.manager.appendMessages(session.id, messages);
    const builder = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager)
    );

    const request = await builder.build({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "fast",
      tools: [],
      budget: baseBudget,
    });

    assert.equal(request.messages.length, 100);
    assert.equal(request.messages[0].id, "msg_1");
    assert.equal(request.messages[99].id, "msg_100");
  } finally {
    await harness.cleanup();
  }
});

test("rejects requests with no session messages even with a system prompt", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    const input = {
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "fast" as const,
      tools: [],
      budget: baseBudget,
    };

    for (const builder of [
      createSimpleAgentRequestBuilder(optionsOf(harness.manager)),
      createSimpleAgentRequestBuilder(
        optionsOf(harness.manager, { systemPrompt: "sys" })
      ),
    ]) {
      await assert.rejects(
        builder.build(input),
        (error: unknown) =>
          error instanceof AgentLoopError && error.code === "invalid_input"
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("rejects an invalid budget output cap at build time", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    await harness.manager.appendMessages(session.id, [
      userMessage("msg_user", session.id),
    ]);
    const builder = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager)
    );

    await assert.rejects(
      builder.build({
        sessionId: session.id,
        turnId: "turn_1",
        runId: "run_1",
        reasoningMode: "fast",
        tools: [],
        budget: { ...baseBudget, maxOutputTokens: 0 },
      }),
      (error: unknown) =>
        error instanceof AgentLoopError && error.code === "invalid_input"
    );
  } finally {
    await harness.cleanup();
  }
});

test("rejects unpaired tool calls before the provider sees them", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    await harness.manager.appendMessages(session.id, [
      userMessage("msg_user", session.id),
      assistantToolCall("msg_assistant_call", "call_1", session.id),
    ]);
    const builder = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager)
    );

    await assert.rejects(
      builder.build({
        sessionId: session.id,
        turnId: "turn_1",
        runId: "run_1",
        reasoningMode: "fast",
        tools: [],
        budget: baseBudget,
      }),
      (error: unknown) =>
        isProviderError(error) && error.code === "invalid_request"
    );
  } finally {
    await harness.cleanup();
  }
});

test("resolves the model for each run and rejects an empty resolution", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_model_resolver");
    await harness.manager.appendMessages(session.id, [
      userMessage("msg_1", session.id),
    ]);
    const builder = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager, {
        model: (input) =>
          input.reasoningMode === "fast"
            ? "fast-model"
            : "deliberate-model",
      })
    );
    const input = {
      sessionId: session.id,
      turnId: "turn_1",
      tools: [],
      budget: baseBudget,
    };

    const fast = await builder.build({
      ...input,
      runId: "run_1",
      reasoningMode: "fast",
    });
    const deliberate = await builder.build({
      ...input,
      runId: "run_2",
      reasoningMode: "deliberate",
    });
    assert.equal(fast.model, "fast-model");
    assert.equal(deliberate.model, "deliberate-model");

    const empty = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager, { model: () => "" })
    );
    await assert.rejects(
      empty.build({
        ...input,
        runId: "run_3",
        reasoningMode: "fast",
      }),
      (error: unknown) =>
        error instanceof AgentLoopError && error.code === "invalid_input"
    );

    let seenKeys: string[] = [];
    const narrow = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager, {
        model: (resolutionInput) => {
          seenKeys = Object.keys(resolutionInput).sort();
          return "narrow-model";
        },
      })
    );
    const narrowed = await narrow.build({
      ...input,
      runId: "run_4",
      reasoningMode: "fast",
    });
    assert.equal(narrowed.model, "narrow-model");
    assert.deepEqual(seenKeys, [
      "budget",
      "reasoningMode",
      "runId",
      "sessionId",
      "turnId",
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("request builder factory validates its options", async () => {
  const harness = await createInMemoryHarness();
  try {
    const invalidOptions: Array<{
      name: string;
      overrides: Record<string, unknown>;
    }> = [
      { name: "empty model", overrides: { model: "" } },
      { name: "invalid model type", overrides: { model: 42 } },
      { name: "zero maxOutputTokens", overrides: { maxOutputTokens: 0 } },
      { name: "empty system prompt", overrides: { systemPrompt: "" } },
      {
        name: "zero maxHistoryMessages",
        overrides: { maxHistoryMessages: 0 },
      },
      {
        name: "non-function request id generator",
        overrides: { generateRequestId: "nope" },
      },
      { name: "non-function clock", overrides: { clock: "nope" } },
    ];

    for (const testCase of invalidOptions) {
      assert.throws(
        () =>
          createSimpleAgentRequestBuilder(
            optionsOf(
              harness.manager,
              testCase.overrides as Partial<SimpleAgentRequestBuilderOptions>
            )
          ),
        (error: unknown) =>
          error instanceof AgentLoopError && error.code === "invalid_input",
        testCase.name
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("simple builder rejects a cancelled signal", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_cancel");
    const builder = createSimpleAgentRequestBuilder(optionsOf(harness.manager));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      builder.build(
        {
          sessionId: session.id,
          turnId: "turn_1",
          runId: "run_1",
          reasoningMode: "fast",
          tools: [],
          budget: baseBudget,
        },
        controller.signal
      ),
      (error: unknown) =>
        error instanceof AgentLoopError && error.code === "cancelled"
    );
  } finally {
    await harness.cleanup();
  }
});

test("simple builder observes cancellation after a transcript read", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_cancel_late");
    await harness.manager.appendMessages(session.id, [
      userMessage("msg_1", session.id),
    ]);
    const controller = new AbortController();
    const sessions = {
      ...harness.manager,
      getTranscript: async (
        ...args: Parameters<typeof harness.manager.getTranscript>
      ) => {
        const result = await harness.manager.getTranscript(...args);
        controller.abort();
        return result;
      },
    };
    const builder = createSimpleAgentRequestBuilder(optionsOf(sessions));
    await assert.rejects(
      builder.build(
        {
          sessionId: session.id,
          turnId: "turn_1",
          runId: "run_1",
          reasoningMode: "fast",
          tools: [],
          budget: baseBudget,
        },
        controller.signal
      ),
      (error: unknown) =>
        error instanceof AgentLoopError && error.code === "cancelled"
    );
  } finally {
    await harness.cleanup();
  }
});

test("prepends tool guidance after the stable system prompt", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_builder");
    await harness.manager.appendMessages(session.id, [
      userMessage("msg_1", session.id),
    ]);
    const builder = createSimpleAgentRequestBuilder(
      optionsOf(harness.manager, { systemPrompt: "SYSTEM" })
    );

    const request = await builder.build({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "fast",
      tools: [],
      toolGuidance: "PACKAGE GUIDE",
      budget: baseBudget,
    });

    assert.deepEqual(
      request.messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      [
        { role: "system", content: "SYSTEM" },
        { role: "system", content: "PACKAGE GUIDE" },
        { role: "user", content: "hello" },
      ]
    );

    const empty = await builder.build({
      sessionId: session.id,
      turnId: "turn_1",
      runId: "run_1",
      reasoningMode: "fast",
      tools: [],
      toolGuidance: "",
      budget: baseBudget,
    });
    assert.deepEqual(
      empty.messages.map((message) => message.content),
      ["SYSTEM", "hello"]
    );
  } finally {
    await harness.cleanup();
  }
});

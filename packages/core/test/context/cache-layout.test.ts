import assert from "node:assert/strict";
import { Hash } from "node:crypto";
import test from "node:test";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { resolveWatermarks } from "@ludensagent/core/context/profile.ts";
import { historyWindowStart } from "@ludensagent/core/context/tail.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextBuildRequest,
  ContextBuildResult,
  ContextEngine,
  ContextEngineDeps,
  ContextProfile,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { MindSession } from "@ludensagent/core/session/types.ts";
import { assistantToolCall, createInMemoryHarness, toolResultMessage } from "../session/helpers.ts";
import { LARGE_CONTENT, acceptingVerifier, plan } from "./projection-helpers.ts";

const estimator = createTokenEstimator({
  asciiCharsPerToken: 4,
  cjkCharsPerToken: 1,
  digitCharsPerToken: 1,
  punctuationCharsPerToken: 1,
  jsonCharsPerToken: 1,
  otherCharsPerToken: 1,
  messageOverhead: 0,
  toolOverhead: 0,
  safetyRatio: 1,
});

const profile: ContextProfile = {
  mode: "fast",
  budget: { maxInputTokens: 10_000, maxOutputTokens: 100 },
  maxHistoryMessages: 20,
  maxDynamicEntries: 10,
  retrieval: "minimal",
};

const tool: ToolDefinition = {
  name: "inspect",
  description: "inspect something",
  parameters: { type: "object", properties: {} },
};

const user = (id = "msg_user", content = "go"): MindMessage => ({
  id,
  role: "user",
  content,
  createdAt: 1,
});

const assistant = (id = "msg_assistant", content = "done"): MindMessage => ({
  id,
  role: "assistant",
  content,
  createdAt: 2,
});

interface ExpectedDivergence {
  firstDivergent:
    | "none"
    | "model"
    | "system1"
    | "system2"
    | "tools"
    | "history"
    | "tail";
  firstDivergentHistoryIndex?: number;
}

interface CacheHarness {
  manager: SessionManager;
  session: MindSession;
  engine: ContextEngine;
  build(overrides?: Partial<ContextBuildRequest>): Promise<ContextBuildResult>;
  cleanup(): Promise<void>;
}

async function createHarness(
  prompts: { systemPrompt: string; runtimeInstructions: string } = {
    systemPrompt: "SYSTEM PROMPT",
    runtimeInstructions: "RUNTIME INSTRUCTIONS",
  },
  messages: MindMessage[] = [user(), assistant()],
  options: Pick<
    ContextEngineDeps,
    "ports" | "projectionVerifier" | "resolveExecutionStatus" | "tokenCalibration"
  > = {}
): Promise<CacheHarness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  if (messages.length > 0) {
    await base.manager.appendMessages(session.id, messages);
  }
  let sequence = 0;
  const engine = createContextEngine({
    sessions: base.manager,
    ...options,
    prompts: {
      systemPrompt: () => prompts.systemPrompt,
      runtimeInstructions: () => prompts.runtimeInstructions,
    },
    validateModelRequest,
    tokenEstimator: estimator,
    clock: (() => {
      let value = 5000;
      return () => {
        value += 1;
        return value;
      };
    })(),
    generateMessageId: (prefix) => `${prefix}_${++sequence}`,
  });
  let call = 0;
  return {
    manager: base.manager,
    session,
    engine,
    build: (overrides = {}) => {
      call += 1;
      return engine.buildRequest({
        sessionId: session.id,
        turnId: `turn_${call}`,
        runId: "run_1",
        modelCallId: `mcall_${call}`,
        model: "fake-model",
        profile,
        trigger: { type: "scheduled", reason: "tick" },
        focus: {},
        ...overrides,
      });
    },
    cleanup: base.cleanup,
  };
}

function allSegmentHashes(result: ContextBuildResult): string[] {
  const segments = result.trace.cache!.segments;
  return [
    segments.model,
    segments.system1,
    ...(segments.system2 === undefined ? [] : [segments.system2]),
    segments.tools,
    ...segments.history,
    ...(segments.tail === undefined ? [] : [segments.tail]),
  ];
}

function tokensBeforeTail({ request }: ContextBuildResult, factor = 1): number {
  assert.ok(request.messages.at(-1)?.content?.startsWith("<runtime_context>"));
  const messages = request.messages.slice(0, -1).map((message) => estimator.estimateMessage(message));
  const tools = request.tools.map((tool) => estimator.estimateTool(tool));
  return [...messages, ...tools].reduce((total, tokens) => total + Math.ceil(tokens * factor), 0);
}

async function appendEpochPair({ manager, session }: CacheHarness, runId: string, step = runId) {
  const owner = { metadata: { runId } };
  await manager.appendMessages(session.id, [
    assistantToolCall(`assistant_${step}`, `call_${step}`, undefined, owner),
    toolResultMessage(`result_${step}`, `call_${step}`, undefined, owner),
  ]);
}

const epochCatalog = {
  id: "catalog", kind: "observation", summary: "known locations ".repeat(140), createdAt: 1,
} as const;

async function createRecallHarness(messages = [user()]) {
  let searches = 0;
  const harness = await createHarness(undefined, messages, {
    ports: {
      memory: {
        async search() {
          searches += 1;
          const documentId = `doc_${searches}`;
          return {
            entries: [{
              id: "memory:note", type: "memory", source: "memory", content: `Observation ${searches}`,
              createdAt: 1, provenance: "source", freshness: "recent", references: [documentId],
            }],
            references: [{ id: `ref_${searches}`, source: "knowledge", documentId, contentHash: `hash_${searches}` }],
          };
        },
      },
    },
  });
  return { ...harness, searches: () => searches };
}

test("an unchanged prefix reuses canonical message and tool-list fingerprints across cloned requests", async (t) => {
  const harness = await createHarness(undefined, [
    user(), assistantToolCall("msg_call", "call_1"), toolResultMessage("msg_result", "call_1"),
  ]);
  t.after(harness.cleanup);
  const parameters = { type: "object", properties: { at: { type: "string" } } };
  const tools = [{ ...tool, parameters }];
  const first = await harness.build({ tools });
  const returnedCall = first.request.messages.find((message) => message.id === "msg_call")!.toolCalls![0];
  returnedCall.arguments.changed = true;
  const encode = t.mock.method(JSON, "stringify");
  const digest = t.mock.method(Hash.prototype, "digest");
  const second = await harness.build({ tools });
  const encodings = encode.mock.calls.map((call) => call.arguments[0]);
  const messages = encodings.filter((value) =>
    Array.isArray(value) && value.length === 5 && Array.isArray(value[4])
  );
  const catalogs = encodings.filter((value) =>
    Array.isArray(value) && Array.isArray(value[0]) && value[0][0] === tool.name
  );
  assert.deepEqual(second.trace.cache?.segments, first.trace.cache?.segments);
  assert.deepEqual([messages.length, catalogs.length], [0, 0], "unchanged canonical segments encoded");
  assert.equal(digest.mock.callCount(), 0, "identical prompt bytes reuse every SHA-256 digest");

  parameters.properties.at.type = "number";
  const changed = await harness.build({ tools });
  assert.equal(changed.trace.cache?.previous?.firstDivergent, "tools");
  assert.equal(changed.trace.cache?.previous?.toolsChange, "modify");
  assert.equal(digest.mock.callCount(), 1, "a same-length nested edit rehashes only the tools");
  assert.deepEqual(first.request.tools[0].parameters, {
    type: "object", properties: { at: { type: "string" } },
  }, "the returned tool definition owns its schema snapshot");
  assert.notEqual(changed.trace.cache?.segments.tools, first.trace.cache?.segments.tools);
});

test("cache attribution distinguishes the first divergent request segment", async () => {
  const cases: Array<{
    name: string;
    mutate: (harness: CacheHarness) =>
      | Promise<{
          overrides: Partial<ContextBuildRequest>;
          expected: ExpectedDivergence;
        }>
      | {
          overrides: Partial<ContextBuildRequest>;
          expected: ExpectedDivergence;
        };
  }> = [
    {
      name: "identical rebuild",
      mutate: () => ({
        overrides: {},
        expected: { firstDivergent: "none" },
      }),
    },
    {
      name: "focus changes",
      mutate: () => ({
        overrides: { focus: { stateSummary: "moved to the cave" } },
        expected: { firstDivergent: "tail" },
      }),
    },
    {
      name: "tools change",
      mutate: () => ({
        overrides: { tools: [tool] },
        expected: { firstDivergent: "tools" },
      }),
    },
    {
      name: "history appends",
      mutate: async (harness) => {
        await harness.manager.appendMessages(harness.session.id, [
          assistant("msg_assistant_2", "still here"),
        ]);
        return {
          overrides: {},
          expected: { firstDivergent: "history", firstDivergentHistoryIndex: 2 },
        };
      },
    },
    {
      name: "model changes",
      mutate: () => ({
        overrides: { model: "another-model" },
        expected: { firstDivergent: "model" },
      }),
    },
    {
      name: "thinking mode changes",
      mutate: () => ({
        overrides: { reasoning: { enabled: true, effort: "high" } },
        expected: { firstDivergent: "model" },
      }),
    },
    {
      name: "runtime guidance changes",
      mutate: () => ({
        overrides: { runtimeGuidance: "PACKAGE GUIDE" },
        expected: { firstDivergent: "system2" },
      }),
    },
    {
      name: "run trigger changes within the same mindset",
      mutate: () => ({
        overrides: {
          trigger: {
            type: "execution_completed",
            externalExecutionId: "exec_1",
            result: { status: "completed" },
          },
        },
        expected: { firstDivergent: "tail" },
      }),
    },
    {
      name: "reasoning profile changes without a mode note",
      mutate: () => ({
        overrides: {
          profile: {
            ...profile,
            mode: "deliberate",
            budget: { maxInputTokens: 64_000, maxOutputTokens: 100 },
          },
        },
        expected: { firstDivergent: "none" },
      }),
    },
  ];

  for (const { name, mutate } of cases) {
    const harness = await createHarness();
    try {
      const baseline = await harness.build();
      const baselineCache = baseline.trace.cache;
      assert.ok(baselineCache !== undefined, name);
      assert.equal(baselineCache.previous, undefined, name);
      assert.equal(baselineCache.cacheablePrefixTokens, 0, name);
      assert.equal(baselineCache.cacheablePrefixRatio, 0, name);

      const { overrides, expected } = await mutate(harness);
      const result = await harness.build(overrides);
      const cache = result.trace.cache;
      assert.ok(cache !== undefined, name);
      assert.ok(cache.previous !== undefined, name);
      assert.equal(cache.previous.firstDivergent, expected.firstDivergent, name);
      assert.equal(
        cache.previous.firstDivergentHistoryIndex,
        expected.firstDivergentHistoryIndex,
        name
      );
      assert.ok(cache.totalTokens > 0, name);
      assert.ok(cache.cacheablePrefixRatio >= 0, name);
      assert.ok(cache.cacheablePrefixRatio <= 1, name);
      if (expected.firstDivergent === "none") {
        assert.equal(cache.cacheablePrefixTokens, cache.totalTokens, name);
        assert.equal(cache.cacheablePrefixRatio, 1, name);
      } else if (expected.firstDivergent === "model") {
        assert.equal(
          cache.cacheablePrefixTokens,
          0,
          `${name}: a different model starts a separate cache`
        );
      } else {
        assert.ok(cache.cacheablePrefixTokens > 0, name);
        assert.ok(cache.cacheablePrefixTokens < cache.totalTokens, name);
      }
      const serializedRequest = JSON.stringify(result.request);
      for (const hash of allSegmentHashes(result)) {
        assert.equal(
          serializedRequest.includes(hash),
          false,
          `${name}: request fingerprints are trace-only`
        );
      }
    } finally {
      await harness.cleanup();
    }
  }
});

test("cache attribution reports prompt-segment token loss with known content", async () => {
  const prompts = {
    systemPrompt: "SYSTEM PROMPT",
    runtimeInstructions: "RUNTIME INSTRUCTIONS",
  };
  const harness = await createHarness(prompts);
  const bare = await createHarness(prompts, []);
  try {
    const baseline = await harness.build({ tools: [tool] });

    const changed = await harness.build({
      tools: [tool],
      focus: { stateSummary: "moved to the cave" },
    });
    assert.equal(changed.trace.cache?.previous?.firstDivergent, "tail");
    assert.ok(
      (changed.trace.cache?.cacheablePrefixTokens ?? 0) >
        changed.breakdown.system + changed.breakdown.runtime,
      "a tail change preserves the tools and history prefix"
    );
    assert.ok(
      (changed.trace.cache?.cacheablePrefixTokens ?? 0) <
        (changed.trace.cache?.totalTokens ?? 0)
    );

    await bare.build();
    const bareChanged = await bare.build({
      focus: { stateSummary: "moved to the cave" },
    });
    assert.equal(bareChanged.trace.cache?.previous?.firstDivergent, "tail");
    assert.equal(
      bareChanged.trace.cache?.cacheablePrefixTokens,
      9,
      "without tools or history, only system1 (4) and system2 (5) remain"
    );

    await harness.manager.appendMessages(harness.session.id, [
      assistant("msg_assistant_2", "still here"),
    ]);
    const historyChange = await harness.build({
      tools: [tool],
      focus: { stateSummary: "moved to the cave" },
    });
    assert.equal(historyChange.trace.cache?.previous?.firstDivergent, "history");
    assert.equal(
      historyChange.trace.cache?.previous?.firstDivergentHistoryIndex,
      2
    );

    prompts.systemPrompt = "SYSTEM PROMPT v2";
    const systemChange = await harness.build({
      tools: [tool],
      focus: { stateSummary: "moved to the cave" },
    });
    assert.equal(systemChange.trace.cache?.previous?.firstDivergent, "system1");
    assert.equal(systemChange.trace.cache?.cacheablePrefixTokens, 0);

    prompts.runtimeInstructions = "RUNTIME INSTRUCTIONS v2";
    const runtimeChange = await harness.build({
      tools: [tool],
      focus: { stateSummary: "moved to the cave" },
    });
    assert.equal(runtimeChange.trace.cache?.previous?.firstDivergent, "system2");
    assert.equal(
      runtimeChange.trace.cache?.cacheablePrefixTokens,
      5,
      'only the system message matches: 15 ASCII chars at 0.25 plus one digit at 1.0 = 4.75, rounded up'
    );

    assert.ok(baseline.trace.cache !== undefined);
  } finally {
    await harness.cleanup();
    await bare.cleanup();
  }
});

test("cache fingerprints ignore local ids, timestamps, and metadata", async () => {
  const first = await createHarness(undefined, [
    user("msg_a", "go"),
    assistant("msg_b", "done"),
  ]);
  const second = await createHarness(undefined, [
    {
      ...user("msg_c", "go"),
      createdAt: 99,
      metadata: { source: "operator" },
    },
    { ...assistant("msg_d", "done"), createdAt: 100 },
  ]);
  try {
    const firstBuild = await first.build();
    const secondBuild = await second.build();
    const firstSegments = firstBuild.trace.cache!.segments;
    const secondSegments = secondBuild.trace.cache!.segments;
    assert.equal(firstSegments.model, secondSegments.model);
    assert.equal(firstSegments.system1, secondSegments.system1);
    assert.equal(firstSegments.system2, secondSegments.system2);
    assert.equal(firstSegments.tail, secondSegments.tail);
    assert.equal(firstSegments.tools, secondSegments.tools);
    assert.deepEqual(firstSegments.history, secondSegments.history);
  } finally {
    await first.cleanup();
    await second.cleanup();
  }
});

test("cache fingerprints cover tool calls and retained raw arguments", async () => {
  const toolCall = (rawArguments?: string): MindMessage => ({
    id: "msg_call",
    role: "assistant",
    createdAt: 3,
    toolCalls: [
      {
        id: "call_1",
        name: "inspect",
        arguments: {},
        ...(rawArguments === undefined
          ? {}
          : { rawArguments, argumentsError: "invalid JSON" }),
      },
    ],
  });
  const toolResult: MindMessage = {
    id: "msg_tool",
    role: "tool",
    toolCallId: "call_1",
    content: "observed",
    createdAt: 4,
  };

  const withRaw = await createHarness(undefined, [
    user(),
    toolCall("{\"broken\""),
    toolResult,
  ]);
  const sameRaw = await createHarness(undefined, [
    user("msg_user_2", "go"),
    { ...toolCall("{\"broken\""), id: "msg_call_2", createdAt: 30 },
    { ...toolResult, id: "msg_tool_2", createdAt: 40 },
  ]);
  const otherRaw = await createHarness(undefined, [
    user("msg_user_3", "go"),
    { ...toolCall("{\"other\""), id: "msg_call_3", createdAt: 30 },
    { ...toolResult, id: "msg_tool_3", createdAt: 40 },
  ]);
  const errorWithoutRaw = await createHarness(undefined, [
    user("msg_user_4", "go"),
    {
      id: "msg_call_4",
      role: "assistant",
      createdAt: 3,
      toolCalls: [
        {
          id: "call_4",
          name: "inspect",
          arguments: {},
          argumentsError: "invalid JSON",
        },
      ],
    },
    { ...toolResult, id: "msg_tool_4", toolCallId: "call_4", createdAt: 4 },
  ]);
  const normalCall = await createHarness(undefined, [
    user("msg_user_5", "go"),
    {
      id: "msg_call_5",
      role: "assistant",
      createdAt: 3,
      toolCalls: [
        { id: "call_5", name: "inspect", arguments: { radius: 1 } },
      ],
    },
    { ...toolResult, id: "msg_tool_5", toolCallId: "call_5", createdAt: 4 },
  ]);
  try {
    assert.equal(
      (await errorWithoutRaw.build()).trace.cache?.segments.history.length,
      3,
      "an arguments error without retained raw text still fingerprints"
    );
    assert.equal(
      (await normalCall.build()).trace.cache?.segments.history.length,
      3,
      "a well-formed tool call is fingerprinted from its parsed arguments"
    );
    const withRawBuild = await withRaw.build();
    assert.equal(withRawBuild.trace.cache?.segments.history.length, 3);
    assert.deepEqual(
      withRawBuild.trace.cache?.segments.history,
      (await sameRaw.build()).trace.cache?.segments.history,
      "local ids and timestamps do not change a tool-call fingerprint"
    );
    assert.notDeepEqual(
      withRawBuild.trace.cache?.segments.history,
      (await otherRaw.build()).trace.cache?.segments.history,
      "retained raw arguments are part of the provider-visible message"
    );
  } finally {
    await withRaw.cleanup();
    await sameRaw.cleanup();
    await otherRaw.cleanup();
    await errorWithoutRaw.cleanup();
    await normalCall.cleanup();
  }
});

test("cache attribution compares every history position", async () => {
  const narrow: ContextProfile = { ...profile, maxHistoryMessages: 2 };
  const harness = await createHarness(undefined, [
    user("msg_user_1", "x"),
    user("msg_user_2", "x"),
  ]);
  const shifted = await createHarness(undefined, [
    user("msg_user_1", "a"),
    user("msg_user_2", "b"),
  ]);
  try {
    await harness.build({ profile: narrow });
    await harness.manager.appendMessages(harness.session.id, [
      user("msg_user_3", "y"),
    ]);
    const result = await harness.build({ profile: narrow });
    assert.equal(result.trace.cache?.previous?.firstDivergent, "history");
    assert.equal(
      result.trace.cache?.previous?.firstDivergentHistoryIndex,
      1,
      "the first message still matches and the second one changed"
    );

    await shifted.build({ profile: narrow });
    await shifted.manager.appendMessages(shifted.session.id, [
      user("msg_user_3", "c"),
    ]);
    const shiftedResult = await shifted.build({ profile: narrow });
    assert.equal(
      shiftedResult.trace.cache?.previous?.firstDivergentHistoryIndex,
      0,
      "a window shift that replaces the first message diverges at history@0"
    );
  } finally {
    await harness.cleanup();
    await shifted.cleanup();
  }
});

test("cache attribution handles an empty runtime instruction segment", async () => {
  const prompts = {
    systemPrompt: "SYSTEM PROMPT",
    runtimeInstructions: "",
  };
  const harness = await createHarness(prompts);
  try {
    await harness.build();
    const result = await harness.build();
    assert.equal(result.trace.cache?.segments.system2, undefined);
    assert.equal(result.trace.cache?.previous?.firstDivergent, "none");
    assert.equal(
      result.trace.cache?.cacheablePrefixTokens,
      result.trace.cache?.totalTokens
    );

    prompts.runtimeInstructions = "RUNTIME INSTRUCTIONS";
    const withRuntime = await harness.build();
    assert.equal(withRuntime.trace.cache?.previous?.firstDivergent, "system2");
    assert.equal(
      withRuntime.trace.cache?.cacheablePrefixTokens,
      4,
      "only the system prompt remains in the common prefix"
    );
  } finally {
    await harness.cleanup();
  }
});

test("cache fingerprints include reasoning content and omit an absent dynamic segment", async () => {
  const harness = await createHarness(undefined, [
    user(),
    {
      id: "msg_reasoning",
      role: "assistant",
      content: "answer",
      reasoningContent: "private thinking",
      createdAt: 2,
    },
  ]);
  const differentReasoning = await createHarness(undefined, [
    user("msg_user_2", "go"),
    {
      id: "msg_reasoning_2",
      role: "assistant",
      content: "answer",
      reasoningContent: "different thinking",
      createdAt: 2,
    },
  ]);
  try {
    const trigger = { type: "user_input" as const, content: "go" };
    const first = await harness.build({ trigger });
    assert.equal(
      first.trace.cache?.segments.tail,
      undefined,
      "a user-input trigger without focus has no ephemeral tail"
    );
    assert.equal(first.trace.cache?.segments.history.length, 2);
    const second = await harness.build({ trigger });
    assert.equal(second.trace.cache?.previous?.firstDivergent, "none");

    const different = await differentReasoning.build({ trigger });
    assert.notDeepEqual(
      first.trace.cache?.segments.history,
      different.trace.cache?.segments.history,
      "reasoning content is part of the provider-visible message"
    );
  } finally {
    await harness.cleanup();
    await differentReasoning.cleanup();
  }
});

test("watermarks subtract active items and clamp to a readable window", () => {
  const cases: Array<{
    name: string;
    input: [number, number | undefined, number];
    expected: { high: number; low: number };
  }> = [
    {
      name: "no active items",
      input: [80, 56, 0],
      expected: { high: 80, low: 56 },
    },
    {
      name: "active items reduce both watermarks",
      input: [80, 56, 10],
      expected: { high: 70, low: 46 },
    },
    {
      name: "active items larger than the window keep one readable message",
      input: [4, 2, 10],
      expected: { high: 1, low: 1 },
    },
    {
      name: "missing low watermark keeps the sliding fallback",
      input: [4, undefined, 0],
      expected: { high: 4, low: 4 },
    },
  ];
  for (const { name, input, expected } of cases) {
    assert.deepEqual(resolveWatermarks(...input), expected, name);
  }

  // A zero low watermark must still leave the newest message readable; the
  // block start is clamped to the last sequence instead of pointing past it.
  const start = historyWindowStart({
    anchor: 0,
    lastSequence: 9,
    highWatermark: 8,
    lowWatermark: 0,
  });
  assert.equal(start, 9, "zero low watermark clamps to the last message");
});

test("history window advances in blocks and holds its start between blocks", async () => {
  const narrow: ContextProfile = {
    ...profile,
    maxHistoryMessages: 4,
    historyRetainMessages: 2,
  };
  const harness = await createHarness(undefined, [
    user("m1", "a"),
    user("m2", "b"),
    user("m3", "c"),
  ]);
  const historyIds = (result: ContextBuildResult): string[] =>
    result.request.messages
      .map((message) => message.id)
      .filter((id) => id.startsWith("m"));
  try {
    const seen: Array<{
      total: number;
      ids: string[];
      unread?: string;
    }> = [];
    const expectAt = async (
      total: number,
      ids: string[],
      expectedIndex?: number
    ): Promise<void> => {
      const result = await harness.build({ profile: narrow });
      assert.deepEqual(historyIds(result), ids, `total ${total}`);
      if (expectedIndex !== undefined) {
        assert.equal(
          result.trace.cache?.previous?.firstDivergent,
          "history",
          `total ${total} diverges in history`
        );
        assert.equal(
          result.trace.cache?.previous?.firstDivergentHistoryIndex,
          expectedIndex,
          `total ${total} divergence index`
        );
      }
      seen.push({
        total,
        ids,
        ...(result.trace.unreadHistory === undefined
          ? {}
          : {
              unread: `${result.trace.unreadHistory.fromSequence}-${result.trace.unreadHistory.toSequence}`,
            }),
      });
    };

    await expectAt(3, ["m1", "m2", "m3"]);
    await harness.manager.appendMessages(harness.session.id, [user("m4", "d")]);
    await expectAt(4, ["m1", "m2", "m3", "m4"]);
    await harness.manager.appendMessages(harness.session.id, [user("m5", "e")]);
    await expectAt(5, ["m4", "m5"], 0);
    await harness.manager.appendMessages(harness.session.id, [user("m6", "f")]);
    await expectAt(6, ["m4", "m5", "m6"], 2);
    await harness.manager.appendMessages(harness.session.id, [user("m7", "g")]);
    await expectAt(7, ["m6", "m7"], 0);
    await harness.manager.appendMessages(harness.session.id, [user("m8", "h")]);
    await expectAt(8, ["m6", "m7", "m8"], 2);
    await harness.manager.appendMessages(harness.session.id, [user("m9", "i")]);
    await expectAt(9, ["m8", "m9"], 0);

    assert.deepEqual(
      seen.map((item) => item.ids[0]),
      ["m1", "m1", "m4", "m4", "m6", "m6", "m8"],
      "the window start moves once per two-message block"
    );
    assert.deepEqual(
      seen.map((item) => item.unread),
      [undefined, undefined, "1-3", "1-3", "1-5", "1-5", "1-7"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("a Run sample does not require an Epoch or carry over to a different Run", async (t) => {
  const harness = await createHarness(undefined, []);
  t.after(harness.cleanup);
  const sample = { id: "sample", kind: "observation", anchorScope: "run", summary: "Latest measurement", createdAt: 1 } as const;
  const first = await harness.build({ signals: [sample] });
  assert.match(first.request.messages.at(-2)!.content!, /Latest measurement/);
  await appendEpochPair(harness, "run_1");
  const second = await harness.build({ signals: [sample] });
  assert.equal(second.trace.cache!.cacheablePrefixTokens, tokensBeforeTail(first));
  const next = await harness.build({ runId: "run_2" });
  assert.doesNotMatch(next.request.messages.map(message => message.content).join(""), /Latest measurement|\(cleared/);
});

test("run observations reuse the current Run prefix without rotating or pinning across 20 Runs", async (t) => {
  const harness = await createHarness(undefined, [user()]);
  t.after(harness.cleanup);
  let previous: ContextBuildResult | undefined;
  let epoch: string | undefined;
  for (let index = 0; index < 20; index++) {
    const runId = `sample_${index}`;
    const summary = `reading #${index} ${"x".repeat(8_000)}`;
    const build = (reading = summary) => harness.build({
      runId,
      profile: { ...profile, maxHistoryMessages: 160, budget: { ...profile.budget, maxInputTokens: 60_000 } },
      focus: { stateBody: "Stable project" },
      signals: [
        { id: "adapter:test:initial_context", kind: "observation", summary: "Stable reference", createdAt: 1 },
        { id: "sample", kind: "observation", anchorScope: "run", summary: reading, createdAt: index + 1 },
        { id: "meter", kind: "observation", anchorScope: "volatile", summary: "Live counter", createdAt: index + 1 },
      ],
    });
    const first = await build();
    const messages = first.request.messages;
    epoch ??= messages[3]!.content;
    assert.match(epoch!, /Stable reference/);
    assert.match(epoch!, /Stable project/);
    assert.doesNotMatch(epoch!, /reading #|Live counter/);
    assert.equal(messages[3]?.content, epoch, runId);
    assert.equal(messages.length, 6 + index * 2, `${runId} accumulated an overlay`);
    assert.ok(messages.at(-2)?.content?.includes(summary), runId);
    assert.match(messages.at(-1)!.content!, /Live counter/);
    if (previous) {
      assert.deepEqual(allSegmentHashes(first).slice(0, -2), allSegmentHashes(previous).slice(0, -4)
        .concat(allSegmentHashes(previous).slice(-3, -1)), runId);
      assert.equal(first.trace.cache!.previous!.firstDivergentHistoryIndex, index * 2, runId);
      assert.doesNotMatch(messages.map(message => message.content).join(""), /\(cleared —/);
    }
    await appendEpochPair(harness, runId);
    const second = await build();
    assert.equal(second.trace.cache!.cacheablePrefixTokens, tokensBeforeTail(first), runId);
    assert.equal(second.request.messages.at(-4)?.content, messages.at(-2)?.content, runId);
    assert.equal(second.request.messages.length, messages.length + 2, runId);
    assert.doesNotMatch(second.request.messages.at(-1)!.content!, /reading #/);
    previous = second;
    if (index === 19) {
      await appendEpochPair(harness, runId, "last");
      const refreshed = await build("updated after tool");
      assert.match(refreshed.request.messages.at(-2)!.content!, /updated after tool/);
      assert.doesNotMatch(refreshed.request.messages.map(message => message.content).join(""), /reading #/);
    }
  }
});

test("a slid-history excerpt stays in the epoch anchor as history appends", async (t) => {
  const harness = await createHarness(undefined, [
    user("old_1"), assistant("old_2", "I checked the index."), user("old_3"),
    assistant("old_4", "The record was missing."), user("old_5"),
    user("kept_6"), assistant("kept_7"), user("kept_8"), assistant("kept_9"),
  ]);
  t.after(harness.cleanup);
  const bridge = "[signal:session.slid-history-bridge]";
  const settings = {
    profile: { ...profile, maxHistoryMessages: 8, historyRetainMessages: 4 },
  };
  const opening = await harness.build(settings);
  const anchor = opening.request.messages.at(-2)?.content;
  assert.ok(anchor?.includes(bridge));

  let previous = opening;
  for (const step of [10, 11]) {
    const message = { ...assistant(`step_${step}`), metadata: { runId: "run_1" } };
    await harness.manager.appendMessages(harness.session.id, [message]);
    const built = await harness.build(settings);
    assert.deepEqual(built.trace.unreadHistory, { fromSequence: 1, toSequence: 5 }, `step ${step}`);
    assert.equal(built.request.messages[6]?.content, anchor, `step ${step} reuses the same anchor`);
    assert.equal(built.request.messages.filter(({ content }) => content?.includes(bridge)).length, 1);
    assert.equal(built.trace.cache?.previous?.firstDivergentHistoryIndex, step - 5);
    assert.equal(built.trace.cache?.cacheablePrefixTokens, tokensBeforeTail(previous));
    previous = built;
  }
});

test("block advancement preserves current scheduled-turn tool evidence", async (t) => {
  const turnId = "turn_active";
  const activeToolPairs = Array.from({ length: 11 }, (_, index) => [
    assistantToolCall(`msg_call_${index}`, `call_${index}`, undefined, {
      metadata: { turnId },
    }),
    toolResultMessage(`msg_result_${index}`, `call_${index}`, undefined, {
      content: "observation: [123,-456,789]",
      metadata: { turnId },
    }),
  ]).flat();
  const harness = await createHarness(undefined, [
    ...Array.from({ length: 27 }, (_, index) => assistant(`msg_old_${index}`)),
    ...activeToolPairs.slice(0, -2),
  ]);
  t.after(harness.cleanup);
  const sharedProfile = {
    ...profile,
    maxHistoryMessages: 48,
    historyRetainMessages: 16,
  };
  const persistedPairs = activeToolPairs.map((message) => ({
    ...message,
    metadata: { ...message.metadata, sessionId: harness.session.id },
  }));
  const before = await harness.build({ turnId, profile: sharedProfile });
  assert.deepEqual(
    before.request.messages.slice(-21, -1),
    persistedPairs.slice(0, -2)
  );

  await harness.manager.appendMessages(harness.session.id, activeToolPairs.slice(-2));
  const after = await harness.build({
    turnId,
    profile: { ...sharedProfile, mode: "deliberate" },
  });
  assert.deepEqual(after.request.messages.slice(2, 2 + persistedPairs.length), persistedPairs);
  assert.deepEqual(after.trace.unreadHistory, {
    fromSequence: 1,
    toSequence: 27,
  });

  const again = await harness.build({ turnId, profile: sharedProfile });
  assert.deepEqual(
    again.trace.cache?.segments.history,
    after.trace.cache?.segments.history
  );
  assert.equal(again.trace.cache?.previous?.firstDivergent, "none");

  await assert.rejects(
    harness.build({
      turnId,
      profile: {
        ...sharedProfile,
        budget: { ...sharedProfile.budget, maxInputTokens: 200 },
      },
    }),
    { code: "budget_exhausted", message: /current turn/ }
  );
});

test("context profiles reject an inverted watermark and an invalid tail ratio", async () => {
  const harness = await createHarness();
  try {
    const cases: Array<{ name: string; profile: ContextProfile }> = [
      {
        name: "retain above high watermark",
        profile: { ...profile, maxHistoryMessages: 4, historyRetainMessages: 5 },
      },
      {
        name: "zero tail ratio",
        profile: { ...profile, tailBudgetRatio: 0 },
      },
      {
        name: "tail ratio above one",
        profile: { ...profile, tailBudgetRatio: 1.5 },
      },
    ];
    for (const { name, profile: invalid } of cases) {
      await assert.rejects(
        harness.build({ profile: invalid }),
        (error: unknown) =>
          error instanceof ContextError && error.code === "invalid_request",
        name
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("cache attribution evicts the least recently built session baseline", async () => {
  const harness = await createHarness();
  try {
    await harness.build();
    for (let index = 0; index < 64; index += 1) {
      const session = await harness.manager.create(`evict_world_${index}`);
      await harness.manager.appendMessages(session.id, [
        user(`msg_user_${index}`, "go"),
      ]);
      await harness.engine.buildRequest({
        sessionId: session.id,
        turnId: `turn_${index}`,
        runId: "run_other",
        modelCallId: `mcall_${index}`,
        model: "fake-model",
        profile,
        trigger: { type: "scheduled", reason: "tick" },
        focus: {},
      });
    }
    const again = await harness.build();
    assert.equal(
      again.trace.cache?.previous,
      undefined,
      "the oldest baseline is evicted after 64 newer sessions"
    );
  } finally {
    await harness.cleanup();
  }
});

test("cache attribution is scoped to the owning session", async () => {
  const harness = await createHarness();
  try {
    await harness.build();
    const other = await harness.manager.create("world_2");
    await harness.manager.appendMessages(other.id, [user("msg_user_2", "go")]);
    const otherBuild = await harness.engine.buildRequest({
      sessionId: other.id,
      turnId: "turn_other",
      runId: "run_other",
      modelCallId: "mcall_other",
      model: "fake-model",
      profile,
      trigger: { type: "scheduled", reason: "tick" },
      focus: {},
    });
    assert.equal(
      otherBuild.trace.cache?.previous,
      undefined,
      "another session must not inherit the prefix baseline"
    );
  } finally {
    await harness.cleanup();
  }
});

test("tool additions are attributed as appends and reorders separately", async () => {
  const harness = await createHarness();
  const added: ToolDefinition = {
    name: "observe",
    description: "observe the world",
    parameters: { type: "object", properties: {} },
  };
  try {
    const first = await harness.build({ tools: [tool] });
    assert.equal(first.trace.cache?.previous, undefined);

    const appended = await harness.build({ tools: [tool, added] });
    assert.equal(appended.trace.cache?.previous?.firstDivergent, "tools");
    assert.equal(appended.trace.cache?.previous?.toolsChange, "append");

    const reordered = await harness.build({ tools: [added, tool] });
    assert.equal(reordered.trace.cache?.previous?.firstDivergent, "tools");
    assert.equal(reordered.trace.cache?.previous?.toolsChange, "reorder");

    const modified = await harness.build({
      tools: [{ ...added, description: "observe carefully" }, tool],
    });
    assert.equal(modified.trace.cache?.previous?.firstDivergent, "tools");
    assert.equal(modified.trace.cache?.previous?.toolsChange, "modify");

    const changed = await harness.build({
      tools: [
        { ...added, description: "observe carefully" },
        { ...tool, name: "inspect_other" },
      ],
    });
    assert.equal(changed.trace.cache?.previous?.firstDivergent, "tools");
    assert.equal(changed.trace.cache?.previous?.toolsChange, "change");

    const unchanged = await harness.build({
      tools: [
        { ...added, description: "observe carefully" },
        { ...tool, name: "inspect_other" },
      ],
    });
    assert.equal(unchanged.trace.cache?.previous?.firstDivergent, "none");
  } finally {
    await harness.cleanup();
  }
});

test("multi-step Run pins semi-static context and keeps live state and focus in the final tail", async () => {
  const harness = await createHarness(undefined, [user("msg_u1", "mine oak")]);
  const stableWorkspace = "Active workspace ws_1: gather 16 oak_log and craft planks.";
  try {
    // Step 1 (Call 1 of run_multi): simulate a provider retry before any assistant
    // message is appended — Attempt 2 of Call 1 must overwrite Attempt 1's snapshot!
    await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_multi",
      runId: "run_multi",
      modelCallId: "mcall_s1_discarded",
      model: "fake-model",
      profile,
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateSummary: "Stale discarded attempt 1 workspace." },
      signals: [{ id: "storage.overworld", kind: "observation", summary: "Discarded storage reading", createdAt: 1 }],
      tools: [tool],
    });
    const step1 = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_multi",
      runId: "run_multi",
      modelCallId: "mcall_s1",
      model: "fake-model",
      profile,
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateBody: "Goal: inspect east bank", stateSummary: stableWorkspace },
      signals: [
        { id: "session.state-inventory", kind: "observation", source: "world", summary: "inventory: empty", createdAt: 10 },
        {
          id: "session.state-snapshot",
          kind: "observation",
          source: "world",
          summary: "position: 0,64,0",
          createdAt: 10,
        },
        {
          id: "storage.overworld",
          kind: "observation",
          summary: "Chest@(2,64,2): cobblestone x64, torch x32",
          createdAt: 10,
        },
      ],
      tools: [tool],
    });
    const call1Tail = step1.request.messages.at(-1)?.content ?? "";
    assert.match(call1Tail, /gather 16 oak_log/);
    const anchor = step1.request.messages[3]?.content ?? "";
    assert.match(anchor, /\[state:workspace-body\][^\n]*\nGoal: inspect east bank/);
    assert.match(anchor, /Chest@\(2,64,2\)/);
    assert.match(anchor, /\[signal:session.state-inventory\][^\n]*\ninventory: empty/);
    assert.doesNotMatch(anchor, /state:summary|state-snapshot|trigger:|Active focus/);
    assert.doesNotMatch(call1Tail, /session.state-inventory/);

    // Append intra-Run tool call & result (tagged with runId: "run_multi", matching AgentLoop).
    await harness.manager.appendMessages(harness.session.id, [
      {
        id: "msg_asst_s1",
        role: "assistant",
        createdAt: 11,
        toolCalls: [{ id: "call_s1", name: "inspect", arguments: {} }],
        metadata: { turnId: "turn_multi", runId: "run_multi" },
      },
      {
        id: "msg_tool_s1",
        role: "tool",
        toolCallId: "call_s1",
        content: "inspected",
        createdAt: 12,
        metadata: { turnId: "turn_multi", runId: "run_multi" },
      },
    ]);

    // The anchored inventory stays byte-identical; the volatile pose still
    // reaches the model after the new tool result.
    const step2 = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_multi",
      runId: "run_multi",
      modelCallId: "mcall_s2",
      model: "fake-model",
      profile,
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateBody: "Goal: inspect east bank", stateSummary: stableWorkspace },
      signals: [
        { id: "session.state-inventory", kind: "observation", source: "world", summary: "inventory: empty", createdAt: 11 },
        {
          id: "session.state-snapshot",
          kind: "observation",
          source: "world",
          summary: "position: 0,64,0",
          createdAt: 10,
        },
        {
          id: "storage.overworld",
          kind: "observation",
          summary: "Chest@(2,64,2): cobblestone x64, torch x32",
          createdAt: 10,
        },
      ],
      tools: [tool],
    });
    assert.equal(step2.request.messages.at(-2)?.id, "msg_tool_s1");
    const step2Validation = await harness.engine.validate({
      sessionId: harness.session.id,
      request: step2.request,
      turnId: "turn_multi",
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateSummary: stableWorkspace },
      profile,
      dynamicEntries: [{ id: "state:workspace-body", type: "state", source: "runtime", origin: "runtime", content: "Goal: inspect east bank", createdAt: 1, freshness: "current", provenance: "source" }],
    });
    assert.deepEqual(step2Validation, { valid: true, issues: [] });

    // Append Step 2 tool call & result, and mutate state-snapshot for Step 3.
    await harness.manager.appendMessages(harness.session.id, [
      {
        id: "msg_asst_s2",
        role: "assistant",
        createdAt: 13,
        toolCalls: [{ id: "call_s2", name: "inspect", arguments: {} }],
        metadata: { turnId: "turn_multi", runId: "run_multi" },
      },
      {
        id: "msg_tool_s2",
        role: "tool",
        toolCallId: "call_s2",
        content: "moved",
        createdAt: 14,
        metadata: { turnId: "turn_multi", runId: "run_multi" },
      },
    ]);

    const step3 = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_multi",
      runId: "run_multi",
      modelCallId: "mcall_s3",
      model: "fake-model",
      profile,
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateBody: "Goal: inspect west bank", stateSummary: stableWorkspace },
      signals: [
        { id: "session.state-inventory", kind: "observation", source: "world", summary: "inventory: oak_log x4", createdAt: 12 },
        {
          id: "session.state-snapshot",
          kind: "observation",
          source: "world",
          summary: "position: 8,64,3",
          createdAt: 15,
        },
        {
          id: "storage.overworld",
          kind: "observation",
          summary: "Chest@(2,64,2): cobblestone x64, torch x32",
          createdAt: 10,
        },
      ],
      tools: [tool],
    });
    for (const { name, result, inventory, inventoryInTail } of [
      { name: "opening", result: step1, inventory: "inventory: empty", inventoryInTail: false },
      { name: "unchanged state", result: step2, inventory: "inventory: empty", inventoryInTail: false },
      { name: "changed state", result: step3, inventory: "inventory: oak_log x4", inventoryInTail: true },
    ]) {
      assert.equal(result.request.messages[3]?.content, anchor, name);
      const tail = result.request.messages.at(-1)!.content!;
      const text = result.request.messages.map((message) => message.content).join("\n");
      assert.equal(text.match(/\[state:summary\]/g)?.length, 1, name);
      assert.equal(text.match(/\[signal:session.state-snapshot\]/g)?.length, 1, name);
      assert.equal(
        text.match(/\[signal:session.state-inventory\]/g)?.length,
        inventoryInTail ? 2 : 1,
        name
      );
      if (inventoryInTail) {
        assert.ok(tail.includes(inventory), name);
      } else {
        assert.doesNotMatch(tail, /session.state-inventory/, name);
      }
      assert.doesNotMatch(text, /Discarded storage reading|Stale discarded attempt/, name);
      assert.doesNotMatch(tail, /Chest@\(2,64,2\)/, name);
      if (result === step3) {
        assert.match(tail, /Goal: inspect west bank/);
      } else {
        assert.doesNotMatch(tail, /state:workspace-body/, name);
      }
      assert.match(tail, /session.state-snapshot[^\n]*\n[^\n]*position:/, name);
      assert.match(tail, /Active focus [^\n]+\n\n\[state:summary\]/, name);
      assert.ok(tail.endsWith(stableWorkspace + "\n</runtime_context>"), name);
    }
    for (const [previous, next, historyIndex, firstNew] of [
      [step1, step2, 2, "msg_asst_s1"],
      [step2, step3, 4, "msg_asst_s2"],
    ] as const) {
      const comparison = next.trace.cache?.previous;
      assert.equal(comparison?.firstDivergent, "history", firstNew);
      assert.equal(comparison?.firstDivergentHistoryIndex, historyIndex, firstNew);
      assert.equal(next.request.messages[2 + historyIndex]?.id, firstNew);
      assert.equal(comparison?.commonPrefixMessages, 2 + historyIndex, firstNew);
      assert.equal(comparison?.commonPrefixTokens, tokensBeforeTail(previous), firstNew);
      const prefix = allSegmentHashes(previous).slice(0, -1);
      assert.deepEqual(allSegmentHashes(next).slice(0, prefix.length), prefix, firstNew);
      assert.match(next.request.messages.at(-1)!.content!, /Updated runtime context/);
    }
    const step3Validation = await harness.engine.validate({
      sessionId: harness.session.id,
      request: step3.request,
      turnId: "turn_multi",
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateSummary: stableWorkspace },
      profile,
      dynamicEntries: [],
    });
    assert.deepEqual(step3Validation, { valid: true, issues: [] });

    // Step 4: If an anchored signal is removed mid-Run, engine falls back cleanly without stale facts.
    const step4Removed = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_multi",
      runId: "run_multi",
      modelCallId: "mcall_s4",
      model: "fake-model",
      profile,
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateSummary: stableWorkspace },
      signals: [
        {
          id: "session.state-snapshot",
          kind: "observation",
          summary: "position: 0,70,0 (the_nether) | inventory: oak_log x4",
          createdAt: 16,
        },
      ],
      tools: [tool],
    });
    const fullRequestText = step4Removed.request.messages
      .map((m) => m.content ?? "")
      .join("\n");
    assert.doesNotMatch(
      fullRequestText,
      /Chest@\(2,64,2\)/,
      "removed signal must not linger in a frozen Run anchor"
    );

    // Also verify empty pre-Run history (splitHistoryAt === 0) + empty-tail retry cleanup.
    const bareRun = await createHarness(undefined, []);
    try {
      const bareFocus = `Autonomous run workspace: ${"gather resources, check perimeter, maintain torches; ".repeat(8)}`;
      const bareSignals = [
        { id: "session.active-skill-handles", kind: "observation" as const, summary: "Available skill handles", createdAt: 1 },
        { id: "session.state-snapshot", kind: "observation" as const, summary: "Original position", createdAt: 1 },
      ];
      const bareStep1 = await bareRun.engine.buildRequest({
        sessionId: bareRun.session.id,
        turnId: "turn_bare",
        runId: "run_bare",
        modelCallId: "mcall_bare_1",
        model: "fake-model",
        profile,
        trigger: { type: "scheduled", reason: "tick" },
        focus: { stateSummary: bareFocus },
        signals: bareSignals,
      });
      const bareAnchor = bareStep1.request.messages[2]?.content ?? "";
      assert.match(bareAnchor, /Available skill handles/);
      assert.doesNotMatch(bareAnchor, /state:summary|trigger:scheduled|state-snapshot/);
      await bareRun.manager.appendMessages(bareRun.session.id, [
        {
          id: "msg_bare_a1",
          role: "assistant",
          createdAt: 1,
          toolCalls: [{ id: "tc_b1", name: "inspect", arguments: {} }],
          metadata: { runId: "run_bare" },
        },
        {
          id: "msg_bare_t1",
          role: "tool",
          toolCallId: "tc_b1",
          content: "ok",
          createdAt: 2,
          metadata: { runId: "run_bare" },
        },
      ]);
      const bareStep2 = await bareRun.engine.buildRequest({
        sessionId: bareRun.session.id,
        turnId: "turn_bare",
        runId: "run_bare",
        modelCallId: "mcall_bare_2",
        model: "fake-model",
        profile,
        trigger: { type: "scheduled", reason: "tick" },
        focus: { stateSummary: bareFocus },
        signals: bareSignals,
      });
      assert.equal(bareStep2.request.messages[2]?.content, bareAnchor);
      assert.equal(bareStep2.trace.cache?.previous?.firstDivergentHistoryIndex, 1);
      assert.equal(bareStep2.trace.cache?.cacheablePrefixTokens, tokensBeforeTail(bareStep1));
      await bareRun.manager.appendMessages(bareRun.session.id, [
        {
          id: "msg_bare_a2",
          role: "assistant",
          content: "done step",
          createdAt: 3,
          metadata: { runId: "run_bare" },
        },
      ]);
      const bareNextRun = await bareRun.engine.buildRequest({
        sessionId: bareRun.session.id,
        turnId: "turn_bare_2",
        runId: "run_bare_2",
        modelCallId: "mcall_bare_2_1",
        model: "fake-model",
        profile,
        trigger: { type: "game_event", event: "dawn", payload: {} },
        focus: { stateSummary: "Revised checklist. ".repeat(90).trimEnd() },
        signals: [bareSignals[0], { ...bareSignals[1], summary: "New coordinates. ".repeat(90).trimEnd() }],
      });
      assert.equal(bareNextRun.request.messages[2]?.content, bareAnchor);
      const nextRunText = bareNextRun.request.messages.map((message) => message.content).join("\n");
      assert.doesNotMatch(nextRunText, /Original position|Autonomous run workspace|\[trigger:scheduled\]|\(cleared/);
      assert.equal(nextRunText.match(/\[state:summary\]/g)?.length, 1);
      assert.equal(nextRunText.match(/\[signal:session.state-snapshot\]/g)?.length, 1);
      assert.match(nextRunText, /New coordinates[\s\S]*Active focus [\s\S]*Revised checklist\.\n<\/runtime_context>$/);
      assert.equal(
        bareNextRun.trace.cache?.cacheablePrefixTokens,
        tokensBeforeTail(bareStep2),
        "large volatile changes alone preserve the empty-history epoch across Runs"
      );

      // Retrying a new Run's Call 1 when dynamicEntries becomes empty clears any prior snapshot
      // so Step 2 of that Run cannot pin the discarded Attempt 1 focus.
      const emptyRetry = await createHarness(undefined, [
        user("msg_er_u1", "mine oak"),
      ]);
      try {
        const erAttempt1 = await emptyRetry.engine.buildRequest({
          sessionId: emptyRetry.session.id,
          turnId: "turn_empty_retry",
          runId: "run_empty_retry",
          modelCallId: "mcall_er1",
          model: "fake-model",
          profile,
          trigger: { type: "user_input", content: "mine oak" },
          focus: { stateSummary: "Temporary focus" },
          signals: [bareSignals[0]],
        });
        assert.match(
          erAttempt1.request.messages.at(-1)?.content ?? "",
          /Temporary focus/
        );
        const erAttempt2 = await emptyRetry.engine.buildRequest({
          sessionId: emptyRetry.session.id,
          turnId: "turn_empty_retry",
          runId: "run_empty_retry",
          modelCallId: "mcall_er2",
          model: "fake-model",
          profile,
          trigger: { type: "user_input", content: "mine oak" },
          focus: {},
        });
        assert.equal(
          erAttempt2.request.messages.length,
          3,
          "retried Call 1 with trailing matching user_input and empty focus has no runtime_context tail"
        );
        await emptyRetry.manager.appendMessages(emptyRetry.session.id, [
          {
            id: "msg_er_a1",
            role: "assistant",
            createdAt: 20,
            toolCalls: [{ id: "tc_er1", name: "inspect", arguments: {} }],
            metadata: { runId: "run_empty_retry" },
          },
          {
            id: "msg_er_t1",
            role: "tool",
            toolCallId: "tc_er1",
            content: "ok",
            createdAt: 21,
            metadata: { runId: "run_empty_retry" },
          },
        ]);
        const erStep2 = await emptyRetry.engine.buildRequest({
          sessionId: emptyRetry.session.id,
          turnId: "turn_empty_retry",
          runId: "run_empty_retry",
          modelCallId: "mcall_er3",
          model: "fake-model",
          profile,
          trigger: { type: "user_input", content: "mine oak" },
          focus: { stateSummary: "Post-retry step 2 focus" },
          signals: [bareSignals[0]],
        });
        const erStep2Joined = erStep2.request.messages
          .map((m) => m.content ?? "")
          .join("\n");
        assert.doesNotMatch(
          erStep2Joined,
          /Temporary focus/,
          "discarded Call 1 attempt snapshot must be deleted when retried Call 1 has empty tail"
        );
        const erStep2Tail = erStep2.request.messages.at(-1)?.content ?? "";
        assert.equal(erStep2.request.messages[3]?.id, "msg_er_a1");
        assert.match(
          erStep2Tail,
          /This is the runtime state snapshot for this Model Call/
        );
        assert.doesNotMatch(
          erStep2Tail,
          /Updated runtime context for this Model Call/
        );
        assert.match(erStep2Tail, /Post-retry step 2 focus/);
      } finally {
        await emptyRetry.cleanup();
      }
    } finally {
      await bareRun.cleanup();
    }
  } finally {
    await harness.cleanup();
  }
});

test("cross-Run retention prices the selected tool result while live executions clear", async (t) => {
  for (const { name, projected, reading, pinned } of [
    { name: "full tool result pays for a small delta", projected: false, reading: "Updated", pinned: true },
    { name: "compact reference falls below the anchor cost", projected: true, reading: "Updated", pinned: false },
    { name: "full tool result falls below four large deltas", projected: false, reading: "2".repeat(650), pinned: false },
  ]) {
    await t.test(name, async (t) => {
      const harness = await createHarness(undefined, [], {
        projectionVerifier: acceptingVerifier,
        tokenCalibration: { factor: () => 1.25 },
        resolveExecutionStatus: async () => {
          throw new Error("journal unavailable");
        },
      });
      t.after(harness.cleanup);
      const { manager, session } = harness;
      const turn = await manager.createTurn(session.id, { type: "scheduled", reason: "tick" });
      const run = await manager.createRun(session.id, turn.id, "fast");
      const owner = { metadata: { turnId: turn.id, runId: run.id } };
      await manager.appendMessages(session.id, [
        assistantToolCall("start", "call_start", undefined, owner),
        toolResultMessage("receipt", "call_start", undefined, {
          content: "running",
          metadata: { ...owner.metadata, toolResultStatus: "running", externalExecutionId: "exec_scan" },
        }),
      ]);
      const execution = {
        externalExecutionId: "exec_scan",
        sessionId: session.id,
        ...owner.metadata,
        toolCallId: "call_start",
        capability: "query_state",
        startedAt: 1,
        updatedAt: 1,
      };
      await manager.recordExecutionRef({ ...execution, status: "running" });

      // The anchor costs more than the compact reference and less than the
      // full 1,000-digit tool result with this estimator.
      const focus = { stateSummary: "Current checklist" };
      const signals = [
        { id: "scan.catalog", kind: "observation" as const, summary: "1".repeat(650), createdAt: 1 },
        { id: "scan.notice", kind: "observation" as const, summary: "Temporary reading", createdAt: 1 },
      ];
      const opening = await harness.build({ runId: "run_A", focus, signals });
      const anchorIndex = opening.request.messages.length - 2;
      const anchor = opening.request.messages[anchorIndex]?.content ?? "";
      assert.match(anchor, /Temporary reading/);
      assert.doesNotMatch(anchor, /exec_scan/);
      assert.match(opening.request.messages.at(-1)!.content!, /exec_scan is running/);
      const step = { metadata: { runId: "run_A" } };
      await manager.appendMessages(session.id, [
        assistantToolCall("msg_assistant", "call_scan", undefined, step),
        toolResultMessage("msg_tool", "call_scan", undefined, {
          content: LARGE_CONTENT,
          metadata: { ...step.metadata, toolResultStatus: "completed" },
        }),
      ]);
      const projection = projected ? plan({ sourceSequence: 4 }) : undefined;
      const previous = await harness.build({ runId: "run_A", focus, signals, projection });
      assert.equal(previous.request.messages.at(-2)?.id, "msg_tool");
      await manager.recordExecutionRef({ ...execution, status: "completed", updatedAt: 2 });
      const next = await harness.build({
        runId: "run_B",
        focus,
        signals: [{ ...signals[0], summary: reading }],
        projection,
      });
      const tail = next.request.messages.at(-1)?.content ?? "";
      assert.doesNotMatch(tail, /exec_scan/);
      if (projected) {
        assert.equal(next.trace.projection?.applied, 1);
      }
      if (pinned) {
        assert.equal(next.request.messages[anchorIndex]?.content, anchor);
        assert.equal(next.trace.cache?.cacheablePrefixTokens, tokensBeforeTail(previous, 1.25));
        assert.match(tail, /\[signal:scan.notice\] \(cleared/);
        assert.ok(tail.includes(reading));
      } else {
        assert.equal(next.request.messages[anchorIndex]?.id, "msg_assistant");
        assert.match(tail, /This is the runtime state snapshot/);
        assert.ok(next.request.messages.at(-2)?.content?.includes(reading));
      }
    });
  }
});

test("the Epoch Anchor pins unconfirmed executions and reports changes in the tail", async (t) => {
  let fourthUnconfirmed = false;
  const harness = await createHarness(undefined, [], {
    resolveExecutionStatus: async (id) =>
      id === "live" || (id === "fourth" && !fourthUnconfirmed) ? "running" : "unknown",
  });
  t.after(harness.cleanup);
  const { manager, session } = harness;
  const turn = await manager.createTurn(session.id, { type: "scheduled", reason: "tick" });
  const run = await manager.createRun(session.id, turn.id, "fast");
  const owner = { metadata: { turnId: turn.id, runId: run.id } };
  for (const [index, id] of ["first", "second", "third", "fourth", "live"].entries()) {
    const toolCallId = `call_${id}`;
    await manager.appendMessages(session.id, [
      assistantToolCall(`start_${id}`, toolCallId, undefined, owner),
      toolResultMessage(`receipt_${id}`, toolCallId, undefined, owner),
    ]);
    await manager.recordExecutionRef({
      externalExecutionId: id, sessionId: session.id, ...owner.metadata, toolCallId,
      capability: "inspect", status: "running", startedAt: index + 1, updatedAt: index + 1,
    });
  }
  const opening = await harness.build({ runId: run.id });
  const anchorIndex = opening.request.messages.length - 2;
  const anchor = opening.request.messages[anchorIndex]!.content!;
  assert.match(anchor, /External execution second is unknown/);
  assert.match(anchor, /External execution third is unknown/);
  assert.match(anchor, /1 older unconfirmed execution.*latest: first/);
  assert.doesNotMatch(anchor, /External execution (live|fourth) is running/);
  await manager.appendMessages(session.id, [
    assistantToolCall("refresh", "call_refresh", undefined, owner),
    toolResultMessage("refresh_result", "call_refresh", undefined, owner),
  ]);
  const unchanged = await harness.build({ runId: run.id });
  assert.equal(unchanged.request.messages[anchorIndex]?.content, anchor);
  for (const result of [opening, unchanged]) {
    const tail = result.request.messages.at(-1)!.content!;
    assert.match(tail, /External execution live is running/);
    assert.match(tail, /External execution fourth is running/);
    assert.doesNotMatch(tail, /unconfirmed|is unknown/i);
  }
  fourthUnconfirmed = true;
  const changed = await harness.build({ runId: run.id });
  assert.equal(changed.request.messages[anchorIndex]?.content, anchor);
  const tail = changed.request.messages.at(-1)!.content!;
  assert.match(tail, /External execution fourth is unknown/);
  assert.match(tail, /2 older unconfirmed execution.*latest: first, second/);
  assert.match(tail, /\[execution:second\] \(cleared/);
  assert.match(tail, /External execution live is running/);
  assert.doesNotMatch(tail, /External execution third is unknown/);
});

test("Epoch rotation follows consecutive byte-identical signal deltas within and across Runs", async (t) => {
  // Four history messages precede call three, leaving four calls before a 12-message trim.
  for (const [label, sameRun, versions, maxHistoryMessages, rotates, historyDigits = 1_000] of [
    ["cross-Run stable drift pins as an append-only overlay without rotating the anchor", false, [1, 2, 2, 2], 80, false],
    ["cross-Run stable drift stays in the tail with four calls before trim", false, [1, 2, 2, 2], 12, false],
    ["cross-Run stable drift keeps expensive history at the eight-call cap", false, [1, 2, 2, 2], 80, false, 1_900],
    ["cross-Run per-call churn stays in the tail", false, [1, 2, 3, 4], 80, false],
    ["same-Run stable drift pins as an append-only overlay without rotating the anchor", true, [1, 2, 2, 2], 80, false],
    ["same-Run stable drift stays in the tail when history costs more", true, [1, 2, 2, 2], 80, false, 1_900],
    ["same-Run nonconsecutive repeats keep the prefix", true, [1, 2, 3, 2], 80, false],
  ] as const) {
    await t.test(label, async (t) => {
      const harness = await createHarness(undefined, []);
      t.after(harness.cleanup);
      const catalog = "known locations ".repeat(200);
      let anchor = "";
      let anchorIndex = 2;
      for (const [step, version] of versions.entries()) {
        const call = step + 1;
        const runId = sameRun ? "run_1" : `run_${call}`;
        const readings = [
          { id: "remembered_storage", summary: `storage ${version}: ${"1".repeat(200)}` },
          { id: "spatial_memory", summary: `location ${version}: ${"2".repeat(200)}` },
        ];
        const { request } = await harness.build({
          runId,
          profile: { ...profile, maxHistoryMessages },
          signals: [{ id: "catalog", summary: catalog }, ...readings].map((reading) => ({
            ...reading, kind: "observation", createdAt: 1,
          })),
        });
        if (call === 1 || (rotates && call === 3)) {
          anchorIndex = request.messages.length - 2;
          anchor = request.messages[anchorIndex]!.content!;
        }
        assert.equal(request.messages[anchorIndex]?.content, anchor, `call ${call} anchor position`);
        assert.ok(anchor.includes(catalog.trimEnd()), `call ${call} catalog`);
        const readingsPinned = call === 1 || (rotates && call >= 3);
        // A repeated byte-identical delta becomes an append-only overlay pin
        // inside history; a fresh delta stays in the final volatile tail.
        const stableRepeat = call >= 3 && versions[call - 1] === versions[call - 2];
        const pinnedAsOverlay = !readingsPinned && !rotates && stableRepeat;
        for (const { id, summary } of readings) {
          assert.equal(anchor.includes(summary), readingsPinned, `call ${call} anchor ${id}`);
          const holders = request.messages.filter(
            (message, index) => index !== anchorIndex && (message.content ?? "").includes(summary)
          );
          assert.equal(holders.length, readingsPinned ? 0 : 1, `call ${call} holder ${id}`);
          if (readingsPinned) {
            continue;
          }
          const holder = holders[0]!;
          assert.ok(holder.content?.includes(`[signal:${id}]`), `call ${call} delta ${id}`);
          assert.equal(
            holder === request.messages.at(-1),
            !pinnedAsOverlay,
            `call ${call} ${pinnedAsOverlay ? "overlay pin" : "tail"} ${id}`
          );
        }
        if (call < 4) {
          const owner = { metadata: { runId } };
          await harness.manager.appendMessages(harness.session.id, [
            assistantToolCall(`assistant_${call}`, `tool_${call}`, undefined, owner),
            toolResultMessage(`result_${call}`, `tool_${call}`, undefined, {
              ...owner, content: "3".repeat(historyDigits),
            }),
          ]);
        }
      }
    });
  }
});

test("activating a reflex mid-Run replaces its idle anchor once as the countdown changes", async (t) => {
  const harness = await createHarness(undefined, []);
  t.after(harness.cleanup);
  const catalog = { id: "catalog", kind: "observation", summary: "Reference catalog", createdAt: 1 } as const;
  const owner = { metadata: { runId: "run_1" } };
  const calls = [
    ["Standing reflexes: none active.", 2, true],
    ["Standing reflexes: ttl=30s", 4, false],
    ["Standing reflexes: ttl=25s", 4, false],
  ] as const;
  for (const [step, [summary, anchorIndex, pinned]] of calls.entries()) {
    if (step > 0) {
      await harness.manager.appendMessages(harness.session.id, [
        assistantToolCall(`ask_${step}`, `tool_${step}`, undefined, owner),
        toolResultMessage(`result_${step}`, `tool_${step}`, undefined, owner),
      ]);
    }
    const { request } = await harness.build({
      runId: owner.metadata.runId,
      signals: [catalog, { id: "session:reflexes", kind: "observation", summary, createdAt: step }],
    });
    const anchor = request.messages[anchorIndex]?.content ?? "";
    assert.ok(anchor.includes(catalog.summary), `${summary} should keep the catalog at message ${anchorIndex}`);
    assert.equal(anchor.includes("[signal:session:reflexes]"), pinned, summary);
    assert.equal(request.messages.at(-1)?.content?.includes(summary), !pinned, summary);
  }
});

test("an Epoch opened with empty history survives a temporary mid-Run budget fallback", async (t) => {
  const harness = await createHarness(undefined, []);
  t.after(harness.cleanup);
  const focus = { stateSummary: "Original focus" };
  const signals = [{
    id: "catalog", kind: "observation" as const, summary: "Original observation. ".repeat(24), createdAt: 1,
  }];
  const opening = await harness.build({ focus, signals });
  const anchor = opening.request.messages[2]?.content;
  assert.match(anchor ?? "", /Original observation/);
  const run = { metadata: { runId: "run_1" } };
  await harness.manager.appendMessages(harness.session.id, [
    assistantToolCall("first_reply", "call_1", undefined, run),
    toolResultMessage("first_tool", "call_1", undefined, run),
  ]);

  const changedSignals = [...signals, {
    id: "reading", kind: "observation" as const, summary: "A new reading", createdAt: 2,
  }];
  const changed = await harness.build({ focus, signals: changedSignals });
  assert.equal(changed.request.messages[2]?.content, anchor);
  assert.match(changed.request.messages.at(-1)?.content ?? "", /A new reading/);
  const fallback = await harness.build({
    focus: { stateSummary: "Temporary change" },
    signals,
    profile: {
      ...profile,
      tailBudgetRatio: 0.75,
      budget: { ...profile.budget, maxInputTokens: opening.breakdown.total },
    },
  });
  assert.equal(fallback.request.messages[2]?.id, "first_reply");
  assert.match(fallback.request.messages.at(-1)?.content ?? "", /Original observation/);
  assert.match(fallback.request.messages.at(-1)?.content ?? "", /Temporary change/);
  const nextRun = await harness.build({ runId: "run_2", focus, signals: changedSignals });
  assert.equal(nextRun.request.messages[2]?.content, anchor, "a fallback breaks consecutive delta observations");
  assert.match(nextRun.request.messages.at(-1)?.content ?? "", /A new reading/);
  const resumed = await harness.build({ focus, signals });
  assert.equal(resumed.request.messages[2]?.content, anchor, "the original anchor still precedes history");
  assert.equal(resumed.request.messages.at(-2)?.id, "first_tool");
});

test("an anchorable-only opening tail is counted when the next call pins it inside history", async (t) => {
  const harness = await createHarness(undefined, [user()]);
  t.after(harness.cleanup);
  const input = {
    tools: [tool],
    trigger: { type: "user_input" as const, content: "go" },
    signals: [{ id: "catalog", kind: "observation" as const, summary: "Available handles", createdAt: 1 }],
  };
  const first = await harness.build(input);
  const anchor = first.request.messages.at(-1)!.content!;
  assert.match(anchor, /Available handles/);
  assert.equal(first.trace.cache?.segments.history.length, 1);
  const owner = { metadata: { runId: "run_1" } };
  await harness.manager.appendMessages(harness.session.id, [
    assistantToolCall("step", "call", undefined, owner),
    toolResultMessage("result", "call", undefined, owner),
  ]);
  const next = await harness.build({ ...input, focus: { stateSummary: "Current checklist" } });
  assert.equal(next.request.messages[3]?.content, anchor);
  assert.equal(next.request.messages[4]?.id, "step");
  assert.equal(next.trace.cache?.previous?.firstDivergent, "history");
  assert.equal(next.trace.cache?.previous?.firstDivergentHistoryIndex, 2);
  assert.equal(next.trace.cache?.cacheablePrefixTokens, first.breakdown.total);
});

test("a mid-Run history reset pins its fresh anchor on the next call and across Runs", async (t) => {
  const cases = [
    { name: "history window trim", trim: true },
    { name: "retry after a history window trim", trim: true, retry: true },
    { name: "Active Context version bump with the same first message", trim: false },
    { name: "retry clears the entire tail after a version bump", trim: false, retry: true, clear: true },
  ];
  for (const { name, trim, retry, clear } of cases) {
    await t.test(name, async (t) => {
      const history = [
        user("old_1"), assistant("old_2"), user("old_3"), assistant("old_4"), user("old_5"),
      ];
      let searches = 0;
      const harness = await createHarness(undefined, history, {
        ports: {
          memory: {
            async search() {
              searches += 1;
              return {
                entries: [{
                  id: "memory:note",
                  type: "memory",
                  source: "memory",
                  content: "Remembered observation",
                  createdAt: 1,
                  provenance: "source",
                  freshness: "recent",
                  references: ["doc_note"],
                }],
                references: [{
                  id: "ref_note",
                  source: "knowledge",
                  documentId: "doc_note",
                  contentHash: "hash_note",
                }],
                diagnostics: {
                  completeness: "partial",
                  failedProviderIds: ["archive"],
                  notQueriedProviderIds: [],
                  truncated: false,
                  issues: [{
                    providerId: "archive",
                    code: "provider_unavailable",
                    retryable: true,
                    message: "Archive unavailable",
                  }],
                },
              };
            },
          },
        },
      });
      t.after(harness.cleanup);
      const build = (
        stateSummary: string | undefined,
        overrides: Partial<ContextBuildRequest> = {}
      ) => harness.build({
        runId: "run_A",
        turnId: "turn_A",
        profile: trim
          ? { ...profile, maxHistoryMessages: 8, historyRetainMessages: 4 }
          : profile,
        focus: { stateSummary },
        retrievalPlan: { sources: [] },
        ...overrides,
      });
      const run = { metadata: { turnId: "turn_A", runId: "run_A" } };
      const appendStep = (step: number) => harness.manager.appendMessages(harness.session.id, [
        assistantToolCall(`assistant_${step}`, `call_${step}`, undefined, run),
        toolResultMessage(`tool_${step}`, `call_${step}`, undefined, run),
      ]);

      const signals = [{ id: "catalog", kind: "observation" as const, summary: "Original catalog", createdAt: 1 }];
      const call1 = await build("Original state", { signals });
      await appendStep(1);
      const call2 = await build("Original state", { signals });
      assert.equal(call2.trace.cache?.cacheablePrefixTokens, tokensBeforeTail(call1));
      await appendStep(2);
      if (!trim) {
        const active = await harness.manager.getActiveContext(harness.session.id);
        await harness.manager.saveActiveContext(harness.session.id, {
          ...active,
          transcriptAnchor: 1,
          items: [{ message: history[0], transcriptSequence: 1 }],
        });
      }

      const firstAttempt = await build(retry ? "Discarded state" : "New state", {
        retrievalPlan: { sources: ["memory"] },
      });
      assert.equal(firstAttempt.retrievalDiagnostics?.[0]?.completeness, "partial");
      if (clear) {
        const empty = await build(undefined, {
          trigger: { type: "user_input", content: "go" },
          retrievalPlan: undefined,
        });
        assert.equal(empty.trace.cache?.segments.tail, undefined);
        await appendStep(3);
        const resumed = await build("New state");
        assert.ok(!resumed.selectedEntryIds.includes("memory:note"));
        assert.match(resumed.request.messages.at(-1)?.content ?? "", /This is the runtime state snapshot/);
        return;
      }
      const call3 = retry ? await build("New state") : firstAttempt;
      if (trim) {
        assert.deepEqual(call3.trace.unreadHistory, { fromSequence: 1, toSequence: 5 });
        assert.deepEqual(
          call3.request.messages.slice(2, -2).map((message) => message.id),
          ["assistant_1", "tool_1", "assistant_2", "tool_2"]
        );
      } else {
        assert.equal(call3.trace.activeContextVersion, 1);
        assert.equal(call3.request.messages[2]?.id, "old_1");
      }
      const anchorIndex = call3.request.messages.length - 2;
      const anchorText = call3.request.messages[anchorIndex]?.content ?? "";
      assert.match(call3.request.messages.at(-1)!.content!, /This is the runtime state snapshot[\s\S]*New state/);
      assert.doesNotMatch(anchorText, /Original catalog|Discarded state|New state/);
      assert.match(anchorText, /Remembered observation/);
      assert.match(anchorText, /memory results are incomplete/);
      assert.ok(call3.documentRefs.some((ref) => ref.documentId === "doc_note"));
      await appendStep(3);
      const call4 = await build("New state");
      assert.equal(call4.request.messages[anchorIndex]?.content, anchorText);
      const prefix = allSegmentHashes(call3).slice(0, -1);
      assert.deepEqual(allSegmentHashes(call4).slice(0, prefix.length), prefix);
      assert.equal(call4.trace.cache?.cacheablePrefixTokens, tokensBeforeTail(call3));

      await harness.manager.appendMessages(harness.session.id, [
        { ...assistant("final_A"), ...run },
      ]);
      const nextRun = await build("New state", { runId: "run_B", turnId: "turn_B" });
      assert.equal(nextRun.request.messages[anchorIndex]?.content, anchorText);
      assert.equal(nextRun.trace.cache?.cacheablePrefixTokens, tokensBeforeTail(call4));
      assert.equal(nextRun.retrievalDiagnostics, undefined);
      assert.equal(searches, 1, "the retry and subsequent calls keep retrieval warm");
    });
  }
});

test("Session Epoch Anchor preserves cross-Run prefixes and warm memories and rotates for a large delta after short history", async () => {
  const base = await createInMemoryHarness();
  let memorySearchCalls = 0;
  let memorySummary = "Remembered sheep flock at (-120, 68, 45) and river farmland at (-98, 63, 30).";
  try {
    const session = await base.manager.create("world_epoch_continuity");
    await base.manager.appendMessages(session.id, [
      {
        ...user("msg_epoch_u0", "establish surface farm and animal pen"),
        metadata: { turnId: "turn_A", runId: "run_A", source: "user" },
      },
    ]);
    let nextCtx = 0;
    const engine = createContextEngine({
      sessions: base.manager,
      prompts: {
        systemPrompt: () => "Stable system identity.",
        runtimeInstructions: () => "Stable runtime instructions.",
      },
      ports: {
        memory: {
          async search() {
            memorySearchCalls += 1;
            return {
              entries: [
                {
                  id: "memory:farm_notes",
                  type: "memory",
                  source: "memory",
                  sourceId: "doc_farm_notes",
                  title: "Farm Notes",
                  content: memorySummary,
                  createdAt: 5,
                  provenance: "source",
                  freshness: "recent",
                  references: ["doc_farm_notes"],
                },
              ],
              references: [
                {
                  id: "ref_farm_notes",
                  source: "knowledge",
                  documentId: "doc_farm_notes",
                  contentHash: "hash_farm_notes",
                  title: "Farm Notes",
                },
              ],
            };
          },
        },
      },
      tokenEstimator: estimator,
      validateModelRequest,
      clock: () => 100,
      generateMessageId: (prefix) => `${prefix}_ep_${++nextCtx}`,
    });

    const longStableWorkspace =
      `Workspace ws_farm (revision 4, open): ${"Fence livestock pen near (-120,68,45), craft wooden hoe, plant 24 wheat seeds by river, light corners with torches. ".repeat(6)}`;
    const baseSignals = (pos: string) => [
      {
        id: "session.state-snapshot",
        kind: "observation" as const,
        summary: `position: ${pos} | inventory: oak_fence x24, wheat_seeds x16`,
        createdAt: 10,
      },
      {
        id: "session.active-skill-handles",
        kind: "observation" as const,
        summary: `Active skills: ${"move.travel_to, block.place, block.till, entity.lure, craft.recipe, ".repeat(5)}`,
        createdAt: 10,
      },
    ];

    // Run A (deliberate, user_input with metadata.runId="run_A" already on msg_epoch_u0):
    // Verify a discarded Call-1 retry overwrites cleanly and Call 1 still captures Epoch_1 + warm memories.
    await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_A",
      runId: "run_A",
      modelCallId: "mcall_A1_discarded",
      model: "shared-model",
      profile: { ...profile, mode: "fast", retrieval: "minimal" },
      trigger: { type: "user_input", content: "establish surface farm and animal pen" },
      focus: { stateSummary: "Stale discarded Call 1 focus." },
      signals: [],
      retrievalPlan: { sources: [] },
      tools: [tool],
    });
    const runA1 = await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_A",
      runId: "run_A",
      modelCallId: "mcall_A1",
      model: "shared-model",
      profile: { ...profile, mode: "deliberate", retrieval: "full" },
      trigger: { type: "user_input", content: "establish surface farm and animal pen" },
      focus: { stateSummary: longStableWorkspace },
      signals: baseSignals("-100,64,32"),
      retrievalPlan: { sources: ["memory"], query: "farm sheep" },
      tools: [tool],
    });
    assert.equal(memorySearchCalls, 1);
    assert.equal(runA1.trace.retrievalSnapshotStatus, "fresh");
    assert.ok(runA1.selectedEntryIds.includes("memory:farm_notes"));
    assert.equal(runA1.documentRefs.some((r) => r.documentId === "doc_farm_notes"), true);
    const epoch1AnchorText = runA1.request.messages.at(-2)?.content ?? "";
    assert.match(epoch1AnchorText, /Remembered sheep flock/);

    // Run A appends tool turn + final assistant text.
    await base.manager.appendMessages(session.id, [
      {
        id: "msg_A_asst1",
        role: "assistant",
        createdAt: 11,
        toolCalls: [{ id: "tc_A1", name: "inspect", arguments: {} }],
        metadata: { turnId: "turn_A", runId: "run_A" },
      },
      {
        id: "msg_A_tool1",
        role: "tool",
        toolCallId: "tc_A1",
        content: "inspected river bank",
        createdAt: 12,
        metadata: { turnId: "turn_A", runId: "run_A" },
      },
      {
        id: "msg_A_asst2",
        role: "assistant",
        content: "Heading to sheep flock next.",
        createdAt: 13,
        metadata: { turnId: "turn_A", runId: "run_A" },
      },
    ]);

    // Run B (fast, retrievalPlan: { sources: [] }) Call 1:
    // 1) Zero memory port calls; 2) memory:farm_notes stays warm in Epoch_1 anchor (no cleared tombstone);
    // 3) Epoch_1 stays pinned at messages[3] so 100% of Run A's history stays inside the KV-cached prefix!
    const runB1 = await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_B",
      runId: "run_B",
      modelCallId: "mcall_B1",
      model: "shared-model",
      profile: { ...profile, mode: "fast", retrieval: "minimal" },
      trigger: { type: "scheduled", reason: "wakeup" },
      focus: { stateSummary: longStableWorkspace },
      signals: baseSignals("-108,65,38"),
      reasoning: { enabled: false },
      retrievalPlan: { sources: [] },
      tools: [tool],
    });
    assert.equal(memorySearchCalls, 1, "fast Run with { sources: [] } must not query external memory");
    assert.equal(runB1.trace.retrievalSnapshotStatus, undefined);
    assert.ok(runB1.selectedEntryIds.includes("memory:farm_notes"));
    assert.equal(runB1.documentRefs.some((r) => r.documentId === "doc_farm_notes"), true);
    assert.equal(runB1.request.messages[3]?.content, epoch1AnchorText);
    assert.equal(
      runB1.trace.cache?.cacheablePrefixTokens,
      tokensBeforeTail(runA1),
      "Run B Call 1 reuses the complete prefix through the first Epoch anchor"
    );
    const runB1Delta = runB1.request.messages.at(-1)?.content ?? "";
    assert.match(runB1Delta, /-108,65,38/);
    assert.doesNotMatch(runB1Delta, /farm_notes.*cleared/);
    assert.doesNotMatch(runB1Delta, /Remembered sheep flock/);

    // Run B Step 2: appends tool turn in Run B -> Run A's entire history + Epoch_1 are now in cached prefix!
    await base.manager.appendMessages(session.id, [
      {
        id: "msg_B_asst1",
        role: "assistant",
        createdAt: 20,
        toolCalls: [{ id: "tc_B1", name: "inspect", arguments: {} }],
        metadata: { turnId: "turn_B", runId: "run_B" },
      },
      {
        id: "msg_B_tool1",
        role: "tool",
        toolCallId: "tc_B1",
        content: "reached (-120,68,45)",
        createdAt: 21,
        metadata: { turnId: "turn_B", runId: "run_B" },
      },
    ]);
    const runB2 = await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_B",
      runId: "run_B",
      modelCallId: "mcall_B2",
      model: "shared-model",
      profile: { ...profile, mode: "fast", retrieval: "minimal" },
      trigger: { type: "scheduled", reason: "wakeup" },
      focus: { stateSummary: longStableWorkspace },
      signals: baseSignals("-120,68,45"),
      retrievalPlan: { sources: [] },
      tools: [tool],
    });
    assert.equal(
      runB2.trace.cache?.cacheablePrefixTokens,
      tokensBeforeTail(runB1),
      "Run B Step 2 hits 100% of system + Epoch_1 + Run A history"
    );

    await base.manager.appendMessages(session.id, [
      {
        id: "msg_B_asst2",
        role: "assistant",
        content: "Sheep enclosed.",
        createdAt: 22,
        metadata: { turnId: "turn_B", runId: "run_B" },
      },
    ]);

    // Run C (user_input with metadata.runId="run_C" pre-appended, fresh retrieval while keeping Epoch_1 pinned)
    // updates warm memories for Run D (fast).
    await base.manager.appendMessages(session.id, [
      {
        ...user("msg_C_u0", "now irrigate wheat plot"),
        metadata: { turnId: "turn_C", runId: "run_C", source: "user" },
      },
    ]);
    memorySummary = "Remembered sheep enclosed at (-120, 68, 45); next irrigate wheat plot.";
    const runC1 = await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_C",
      runId: "run_C",
      modelCallId: "mcall_C1",
      model: "shared-model",
      profile: { ...profile, mode: "deliberate", retrieval: "full" },
      trigger: { type: "user_input", content: "now irrigate wheat plot" },
      focus: { stateSummary: longStableWorkspace },
      signals: baseSignals("-120,68,45"),
      retrievalPlan: { sources: ["memory"], query: "wheat plot" },
      tools: [tool],
    });
    assert.equal(memorySearchCalls, 2);
    assert.equal(runC1.request.messages[3]?.content, epoch1AnchorText);
    assert.match(
      runC1.request.messages.at(-1)?.content ?? "",
      /Runtime context \([\s\S]*state-snapshot[\s\S]*Retrieved context \([\s\S]*next irrigate wheat plot[\s\S]*Active focus \([\s\S]*\[state:summary\]/
    );

    await base.manager.appendMessages(session.id, [
      {
        id: "msg_C_asst1",
        role: "assistant",
        content: "Moving to river plot.",
        createdAt: 25,
        metadata: { turnId: "turn_C", runId: "run_C" },
      },
    ]);

    // Run D sees Run C's updated memory. Its short post-anchor history allows
    // the delta over 65% to start a new Epoch.
    const completelyNewStageWorkspace =
      `Workspace ws_stage_2 (revision 1, open): ${"Irrigate 9x9 riverbank plot at (-98,63,30), till hydrated soil, plant 16 wheat seeds, add scarecrow torches. ".repeat(6)}`;
    const mutatedSignals = [
      {
        id: "session.state-snapshot",
        kind: "observation" as const,
        summary: "position: -98,63,30 | inventory: stone_hoe x1, wheat_seeds x16, bucket x1",
        createdAt: 30,
      },
      {
        id: "session.active-skill-handles",
        kind: "observation" as const,
        summary: `Active skills: ${"water.collect, water.place, block.till, crop.plant, torch.place, ".repeat(5)}`,
        createdAt: 30,
      },
    ];
    const runD1Rotated = await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_D",
      runId: "run_D",
      modelCallId: "mcall_D1",
      model: "shared-model",
      profile: { ...profile, mode: "fast", retrieval: "minimal" },
      trigger: { type: "scheduled", reason: "wakeup" },
      focus: { stateSummary: completelyNewStageWorkspace },
      signals: mutatedSignals,
      retrievalPlan: { sources: [] },
      tools: [tool],
    });
    assert.equal(memorySearchCalls, 2, "Run D fast still makes 0 external retrieval calls");
    const runD1Joined = runD1Rotated.request.messages.map((m) => m.content ?? "").join("\n");
    assert.doesNotMatch(
      runD1Joined,
      /Workspace ws_farm|entity\.lure|Remembered sheep flock/,
      "a delta over 65% rotates the Epoch when the post-anchor history costs less than the anchor"
    );
    assert.match(runD1Joined, /next irrigate wheat plot/);
    const epoch2Index = runD1Rotated.request.messages.length - 2;
    const epoch2AnchorText = runD1Rotated.request.messages[epoch2Index]!.content!;
    assert.match(epoch2AnchorText, /water\.collect/);
    assert.doesNotMatch(epoch2AnchorText, /state:summary|state-snapshot|trigger:/);

    // Run D Step 2 pins the newly rotated Epoch_2 anchor!
    await base.manager.appendMessages(session.id, [
      {
        id: "msg_D_asst1",
        role: "assistant",
        createdAt: 31,
        toolCalls: [{ id: "tc_D1", name: "inspect", arguments: {} }],
        metadata: { turnId: "turn_D", runId: "run_D" },
      },
      {
        id: "msg_D_tool1",
        role: "tool",
        toolCallId: "tc_D1",
        content: "tilled 4 blocks",
        createdAt: 32,
        metadata: { turnId: "turn_D", runId: "run_D" },
      },
    ]);
    const runD2 = await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_D",
      runId: "run_D",
      modelCallId: "mcall_D2",
      model: "shared-model",
      profile: { ...profile, mode: "fast", retrieval: "minimal" },
      trigger: { type: "scheduled", reason: "wakeup" },
      focus: { stateSummary: completelyNewStageWorkspace },
      signals: mutatedSignals,
      retrievalPlan: { sources: [] },
      tools: [tool],
    });
    assert.equal(
      runD2.trace.cache?.cacheablePrefixTokens,
      tokensBeforeTail(runD1Rotated),
      "Step 2 after Epoch rotation reuses 100% of rotated Epoch_2 prefix"
    );
    assert.equal(runD2.request.messages[epoch2Index]?.content, epoch2AnchorText);

    // Switching to a different model/reasoning cache bucket rotates cleanly on Call 1 while keeping warm memory.
    const runE1DifferentModel = await engine.buildRequest({
      sessionId: session.id,
      turnId: "turn_E",
      runId: "run_E",
      modelCallId: "mcall_E1",
      model: "other-provider-model",
      profile: { ...profile, mode: "fast", retrieval: "minimal" },
      trigger: { type: "scheduled", reason: "wakeup" },
      focus: { stateSummary: completelyNewStageWorkspace },
      signals: mutatedSignals,
      retrievalPlan: { sources: [] },
      tools: [tool],
    });
    assert.equal(
      runE1DifferentModel.request.messages.filter((m) =>
        (m.content ?? "").includes("<runtime_context>")
      ).length,
      2,
      "a new model bucket opens with its anchor and volatile tail after the selected history"
    );
    assert.equal(runE1DifferentModel.request.messages.at(-2)?.content, epoch2AnchorText);
    assert.equal(runE1DifferentModel.trace.cache?.previous?.firstDivergent, "model");
    assert.ok(runE1DifferentModel.selectedEntryIds.includes("memory:farm_notes"));
  } finally {
    await base.cleanup();
  }
});

test("high → max → high → max restores each anchor and frozen overlay at its original position", async (t) => {
  const harness = await createHarness(undefined, [user()]);
  t.after(harness.cleanup);
  const build = (effort: "high" | "max", runId: string, version: number) => harness.build({
    runId,
    reasoning: { enabled: true, effort },
    signals: [
      epochCatalog,
      { id: "reading", kind: "observation", summary: `${effort} v${version} ${"7".repeat(240)}`, createdAt: 1 },
    ],
  });
  const pin = async (effort: "high" | "max") => {
    await build(effort, effort, 1);
    await appendEpochPair(harness, effort, `${effort}_1`);
    await build(effort, effort, 2);
    await appendEpochPair(harness, effort, `${effort}_2`);
    const pinned = await build(effort, effort, 2);
    await appendEpochPair(harness, effort, `${effort}_3`);
    return pinned;
  };
  const high = await pin("high");
  const max = await pin("max");

  // Two system messages and one user precede high. Each run then appends three tool pairs.
  for (const [effort, previous, anchorIndex, pinIndex] of [
    ["high", high, 3, 8],
    ["max", max, 9, 14],
  ] as const) {
    const resumed = await build(effort, `resume_${effort}`, 2);
    const anchor = previous.request.messages[anchorIndex]!.content!;
    const overlay = previous.request.messages[pinIndex]!.content!;
    assert.ok(anchor.includes(`${effort} v1`), effort);
    assert.ok(overlay.includes(`${effort} v2`), effort);
    assert.equal(resumed.request.messages[anchorIndex]?.content, anchor, effort);
    assert.equal(resumed.request.messages[pinIndex]?.content, overlay, effort);
    assert.equal(resumed.request.messages[pinIndex + 1]?.id, `assistant_${effort}_3`, effort);
    // Session diagnostics compare adjacent calls. Compare the same effort's segments across the switch.
    assert.equal(resumed.trace.cache?.previous?.firstDivergent, "model", effort);
    const before = allSegmentHashes(previous);
    const firstDivergent = allSegmentHashes(resumed).findIndex((hash, index) => hash !== before[index]);
    assert.equal(firstDivergent, before.length - 1, `${effort} matches through its pin before the old tail`);
    assert.doesNotMatch(resumed.request.messages.at(-1)!.content!, /signal:reading/, effort);
  }
});

test("fast calls keep their anchor and the latest deliberate recall across repeated zero-source builds", async (t) => {
  const harness = await createRecallHarness();
  t.after(harness.cleanup);
  const fast = (runId: string) => harness.build({
    runId, signals: [epochCatalog], reasoning: { enabled: true, effort: "high" },
    profile: { ...profile, mode: "fast", retrieval: "minimal" }, retrievalPlan: { sources: [] },
  });
  const deliberate = (runId: string, effort: "low" | "max") => harness.build({
    runId, signals: [epochCatalog], reasoning: { enabled: true, effort },
    profile: { ...profile, mode: "deliberate", retrieval: "full" }, retrievalPlan: { sources: ["memory"] },
  });
  await deliberate("seed", "low");
  const opening = await fast("fast");
  const anchor = opening.request.messages[3]!.content!;
  assert.match(anchor, /Observation 1/);
  await appendEpochPair(harness, "fast");
  const recalled = await deliberate("deliberate", "max");
  assert.equal(recalled.trace.retrievalSnapshotStatus, "fresh");
  await appendEpochPair(harness, "deliberate");
  // An omitted plan is not a warm read, and its empty snapshot must not mask the latest memory.
  const empty = await harness.build({
    runId: "empty", signals: [epochCatalog], reasoning: { enabled: true, effort: "medium" },
  });
  assert.ok(!empty.selectedEntryIds.includes("memory:note"));

  for (const runId of ["resume", "repeat"]) {
    const result = await fast(runId);
    assert.equal(result.request.messages[3]?.content, anchor, runId);
    assert.match(result.request.messages.at(-1)!.content!, /Observation 2/, runId);
    assert.ok(result.selectedEntryIds.includes("memory:note"), runId);
    assert.deepEqual(result.documentRefs.map(ref => ref.documentId), ["doc_2"], runId);
    assert.equal(result.trace.retrievalSnapshotStatus, undefined, runId);
    assert.equal(harness.searches(), 2, runId);
    await appendEpochPair(harness, runId);
  }
});

test("a Call 1 retry across keys suppresses warm recall without discarding the returning key's layout", async (t) => {
  const harness = await createRecallHarness();
  t.after(harness.cleanup);
  const high = {
    reasoning: { enabled: true, effort: "high" }, signals: [epochCatalog],
  } satisfies Partial<ContextBuildRequest>;
  const opening = await harness.build({ ...high, runId: "original" });
  await appendEpochPair(harness, "original");
  await harness.build({
    runId: "retry", reasoning: { enabled: true, effort: "max" }, retrievalPlan: { sources: ["memory"] },
  });
  await harness.build({
    runId: "other", reasoning: { enabled: true, effort: "low" }, signals: [epochCatalog],
  });
  const result = await harness.build({ ...high, runId: "retry", retrievalPlan: { sources: [] } });
  assert.equal(result.request.messages[3]?.content, opening.request.messages[3]?.content);
  assert.ok(!result.selectedEntryIds.includes("memory:note"));
  assert.deepEqual(result.documentRefs, []);
  assert.equal(harness.searches(), 1);
});

test("history trims and Active Context changes retire stale sibling anchors", async (t) => {
  for (const [label, trim, replace, expectedRefs] of [
    ["trim with a new anchor", true, true, ["doc_3"]],
    ["new Active Context with the same first message", false, true, ["doc_3"]],
    ["trim without a replacement anchor", true, false, []],
  ] as const) {
    await t.test(label, async (t) => {
      const history = [user("old"), user("current")];
      const harness = await createRecallHarness(history);
      t.after(harness.cleanup);
      const efforts = ["high", "low"] as const;
      for (const effort of efforts) {
        await harness.build({
          runId: `old_${effort}`, reasoning: { enabled: true, effort }, retrievalPlan: { sources: ["memory"] },
        });
      }
      if (!trim) {
        const active = await harness.manager.getActiveContext(harness.session.id);
        await harness.manager.saveActiveContext(harness.session.id, {
          ...active, transcriptAnchor: 1, items: [{ message: history[0], transcriptSequence: 1 }],
        });
      }
      const window = trim ? { ...profile, maxHistoryMessages: 1 } : profile;
      const reset = await harness.build({
        runId: "reset", profile: window, reasoning: { enabled: true, effort: "max" },
        retrievalPlan: replace ? { sources: ["memory"] } : undefined,
      });
      assert.equal(reset.request.messages[2]?.id, trim ? "current" : "old");
      for (const effort of efforts) {
        // An unpruned origin would suppress the new recall as a retry. Without a
        // replacement, a fresh run would instead pick up the stale memory.
        const resumed = await harness.build({
          runId: replace ? `old_${effort}` : `fresh_${effort}`,
          profile: window, reasoning: { enabled: true, effort }, retrievalPlan: { sources: [] },
        });
        assert.deepEqual(resumed.documentRefs.map(ref => ref.documentId), expectedRefs, effort);
      }
    });
  }
});

test("a fourth cache key evicts the least recently used anchor after a reuse", async (t) => {
  const harness = await createHarness(undefined, [user()]);
  t.after(harness.cleanup);
  // Each new anchor follows the user and all preceding tool pairs.
  const calls = [
    ["high", 3], ["max", 5], ["low", 7], ["high", 3],
    ["medium", 11], ["low", 7], ["high", 3], ["max", 17],
  ] as const;
  for (const [step, [effort, expectedIndex]] of calls.entries()) {
    const runId = `run_${step}`;
    const { request } = await harness.build({
      runId,
      reasoning: { enabled: true, effort },
      signals: [epochCatalog],
    });
    const index = request.messages.findIndex(message => message.content?.includes("signal:catalog"));
    assert.equal(index, expectedIndex, `step ${step} (${effort})`);
    await appendEpochPair(harness, runId);
  }
});

test("reusing an anchor protects its session when the 65th session opens", async (t) => {
  const harness = await createRecallHarness();
  t.after(harness.cleanup);
  const idle = await harness.manager.create("idle");
  for (const sessionId of [harness.session.id, idle.id]) {
    await harness.build({ sessionId, runId: "seed", retrievalPlan: { sources: ["memory"] } });
  }
  await appendEpochPair(harness, "seed");
  const openSession = async (index: number) => {
    const session = await harness.manager.create(`world_epoch_${index}`);
    await harness.build({ sessionId: session.id, signals: [epochCatalog] });
  };
  for (let index = 3; index <= 64; index += 1) await openSession(index);
  const reused = await harness.build({ runId: "reuse", retrievalPlan: { sources: [] } });
  assert.match(reused.request.messages[3]?.content ?? "", /Observation 1/);
  await openSession(65);

  for (const [sessionId, expectedRefs] of [[harness.session.id, ["doc_1"]], [idle.id, []]] as const) {
    const result = await harness.build({ sessionId, runId: "resume", retrievalPlan: { sources: [] } });
    assert.deepEqual(result.documentRefs.map(ref => ref.documentId), expectedRefs, sessionId);
  }
});

test("an anchorless Call 1 drops only the selected key when the window is unchanged", async (t) => {
  const harness = await createHarness(undefined, [user()]);
  t.after(harness.cleanup);
  const build = (effort: "high" | "max", runId: string) => harness.build({
    runId, reasoning: { enabled: true, effort }, signals: [epochCatalog],
  });
  await build("high", "original");
  await appendEpochPair(harness, "original");
  await build("max", "sibling");
  await appendEpochPair(harness, "sibling");
  const cleared = await harness.build({ runId: "clear", reasoning: { enabled: true, effort: "high" } });
  assert.equal(cleared.request.messages.at(-2)?.id, "result_sibling");
  for (const [effort, expectedIndex] of [["max", 5], ["high", 7]] as const) {
    const { request } = await build(effort, `resume_${effort}`);
    assert.match(request.messages[expectedIndex]?.content ?? "", /signal:catalog/, effort);
  }
});

test("a temporary mid-Run fallback interrupts only the active key's delta observations", async (t) => {
  const harness = await createHarness(undefined, []);
  t.after(harness.cleanup);
  const reading = { id: "reading", kind: "observation", summary: "7".repeat(240), createdAt: 2 } as const;
  const efforts = ["high", "max"] as const;
  for (const effort of efforts) {
    await harness.build({ reasoning: { enabled: true, effort }, signals: [epochCatalog] });
  }
  await appendEpochPair(harness, "run_1");
  const changed = (effort: "high" | "max") => harness.build({
    reasoning: { enabled: true, effort }, signals: [epochCatalog, reading],
  });
  for (const effort of efforts) {
    const first = await changed(effort);
    assert.match(first.request.messages.at(-1)!.content!, /signal:reading/, effort);
  }
  const fallback = await harness.build({ reasoning: { enabled: true, effort: "high" } });
  assert.equal(fallback.request.messages[2]?.id, "assistant_run_1");
  for (const [effort, pinned] of [["high", false], ["max", true]] as const) {
    const { request } = await changed(effort);
    assert.match(request.messages[2]?.content ?? "", /signal:catalog/, effort);
    assert.equal(request.messages.at(-1)!.content!.includes("signal:reading"), !pinned, effort);
    assert.equal(request.messages.at(-2)!.content!.includes("signal:reading"), pinned, effort);
  }
});

test("switching fast thinkingGuidance on and off with shared low reasoning preserves 100% of cached prefix", async () => {
  const guidance =
    "Keep internal thinking concise (~60-150 words): verify current facts, constraints, prior errors, and exact parameter semantics.";
  const harness = await createHarness(undefined, [user("msg_u1", "start"), assistant("msg_a1", "ready")], {
    ports: {
      memory: {
        search: async () => ({
          entries: [
            {
              id: "memory:shaft",
              type: "memory",
              source: "memory",
              title: "Mine shaft",
              content: "Staircase entrance at (-172, 66, -11) heading north.",
              createdAt: 10,
              provenance: "source",
              freshness: "recent",
            },
          ],
          references: [],
        }),
      },
    },
  });
  try {
    const sharedSignals = [
      {
        id: "session.active-skill-handles",
        kind: "observation" as const,
        summary: "Active skills: block.excavate, move.travel_to",
        createdAt: 10,
      },
      {
        id: "session.state-snapshot",
        kind: "observation" as const,
        summary: "position: -172,66,-11",
        createdAt: 10,
      },
    ];

    // Run 1: deliberate mode (reasoning low, no thinkingGuidance) opens the Epoch.
    const deliberateRun = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_1",
      runId: "run_delib_1",
      modelCallId: "mcall_1",
      model: "deepseek-flash",
      profile: {
        ...profile,
        mode: "deliberate",
        retrieval: "full",
      },
      trigger: { type: "scheduled", reason: "session_start" },
      focus: { stateSummary: "Stage: inspect mine shaft" },
      signals: sharedSignals,
      retrievalPlan: { sources: ["memory"], limit: 2 },
      reasoning: { enabled: true, effort: "low" },
      tools: [tool],
    });
    const deliberateTail = deliberateRun.request.messages.at(-1)?.content ?? "";
    assert.equal(deliberateTail.includes(guidance), false);
    const anchorContent = deliberateRun.request.messages.at(-2)?.content ?? "";
    assert.match(anchorContent, /Mine shaft/);

    await harness.manager.appendMessages(harness.session.id, [
      {
        id: "msg_d1_a",
        role: "assistant",
        content: "Entering shaft.",
        createdAt: 11,
        metadata: { turnId: "turn_1", runId: "run_delib_1" },
      },
      {
        id: "msg_d1_u",
        role: "user",
        content: "continue",
        createdAt: 12,
        metadata: { turnId: "turn_2", runId: "run_fast_2" },
      },
    ]);

    // Run 2: fast mode (same reasoning low + thinkingGuidance) reuses the Epoch anchor and injects guidance in volatile tail.
    const fastRun = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_2",
      runId: "run_fast_2",
      modelCallId: "mcall_2",
      model: "deepseek-flash",
      profile: { ...profile, mode: "fast", retrieval: "full" },
      trigger: { type: "user_input", content: "continue" },
      focus: { stateSummary: "Stage: descend mine shaft" },
      signals: sharedSignals,
      retrievalPlan: { sources: [] },
      reasoning: { enabled: true, effort: "low" },
      thinkingGuidance: guidance,
      tools: [tool],
    });
    assert.equal(
      fastRun.request.messages.some((m) => m.content === anchorContent),
      true
    );
    const fastTail = fastRun.request.messages.at(-1)?.content ?? "";
    assert.ok(fastTail.includes(guidance));
    assert.doesNotMatch(fastTail, /cleared — no longer active/);

    // Run 3: switch back to deliberate (thinkingGuidance omitted) without any history change -> firstDivergent is strictly "tail"!
    const deliberateAgain = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_2",
      runId: "run_delib_3",
      modelCallId: "mcall_3",
      model: "deepseek-flash",
      profile: { ...profile, mode: "deliberate", retrieval: "full" },
      trigger: { type: "user_input", content: "continue" },
      focus: { stateSummary: "Stage: descend mine shaft" },
      signals: sharedSignals,
      retrievalPlan: { sources: ["memory"], limit: 2 },
      reasoning: { enabled: true, effort: "low" },
      tools: [tool],
    });
    assert.equal(
      deliberateAgain.trace.cache?.previous?.firstDivergent,
      "tail"
    );
    assert.equal(
      deliberateAgain.trace.cache?.cacheablePrefixTokens,
      tokensBeforeTail(deliberateAgain)
    );
    const deliberateAgainTail =
      deliberateAgain.request.messages.at(-1)?.content ?? "";
    assert.equal(deliberateAgainTail.includes(guidance), false);
    assert.doesNotMatch(deliberateAgainTail, /cleared — no longer active/);

    // Disabled reasoning ignores thinkingGuidance; malformed thinkingGuidance throws invalid_request.
    const disabledReasoning = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_2",
      runId: "run_fast_disabled",
      modelCallId: "mcall_4",
      model: "deepseek-flash",
      profile: { ...profile, mode: "fast", retrieval: "full" },
      trigger: { type: "user_input", content: "continue" },
      focus: { stateSummary: "Stage: descend mine shaft" },
      signals: sharedSignals,
      retrievalPlan: { sources: [] },
      reasoning: { enabled: false },
      thinkingGuidance: guidance,
      tools: [tool],
    });
    assert.equal(
      disabledReasoning.request.messages
        .map((m) => m.content ?? "")
        .join("\n")
        .includes(guidance),
      false
    );

    await assert.rejects(
      () =>
        harness.engine.buildRequest({
          sessionId: harness.session.id,
          turnId: "turn_2",
          runId: "run_bad",
          modelCallId: "mcall_5",
          model: "deepseek-flash",
          profile,
          trigger: { type: "user_input", content: "continue" },
          focus: {},
          thinkingGuidance: "x".repeat(1_001),
        }),
      (err: unknown) =>
        err instanceof ContextError && err.code === "invalid_request"
    );
    await assert.rejects(
      () =>
        harness.engine.buildRequest({
          sessionId: harness.session.id,
          turnId: "turn_2",
          runId: "run_bad_type",
          modelCallId: "mcall_6",
          model: "deepseek-flash",
          profile,
          trigger: { type: "user_input", content: "continue" },
          focus: {},
          thinkingGuidance: 99 as unknown as string,
        }),
      (err: unknown) =>
        err instanceof ContextError && err.code === "invalid_request"
    );
  } finally {
    await harness.cleanup();
  }
});

test("inventory anchors and splits from the pose snapshot when the dynamic entry cap is full", async (t) => {
  const harness = await createHarness(undefined, [user("msg_u1", "go")]);
  t.after(harness.cleanup);
  const signals = [
    { id: "session.state-inventory", kind: "observation" as const, source: "world" as const, summary: "inventory: empty", createdAt: 10 },
    { id: "session.state-snapshot", kind: "observation" as const, source: "world" as const, summary: "position: 0,64,0", createdAt: 10 },
    { id: "storage.overworld", kind: "observation" as const, summary: "Chest: cobblestone x64", createdAt: 1 },
    { id: "weather", kind: "observation" as const, summary: "clear skies", createdAt: 1 },
  ];
  const capped = { ...profile, maxDynamicEntries: 2 };
  const opening = await harness.build({ profile: capped, signals });
  const anchorIndex = opening.request.messages.length - 2;
  const anchor = opening.request.messages[anchorIndex]!.content!;
  const openingTail = opening.request.messages.at(-1)!.content!;
  // The pair was admitted as one observation, then split even though the
  // entry cap was already full.
  assert.match(anchor, /inventory: empty/);
  assert.doesNotMatch(anchor, /position: 0,64,0/);
  assert.match(openingTail, /position: 0,64,0/);
  assert.doesNotMatch(openingTail, /inventory: empty/);
  const openingText = opening.request.messages.map((message) => message.content ?? "").join("\n");
  assert.equal(openingText.match(/\[signal:session.state-inventory\]/g)?.length, 1);
  assert.equal(openingText.match(/\[signal:session.state-snapshot\]/g)?.length, 1);

  // The anchored inventory is not re-sent while it stays byte-identical.
  await harness.manager.appendMessages(harness.session.id, [
    assistantToolCall("msg_inv_a1", "call_inv_1", undefined, { metadata: { runId: "run_1" } }),
    toolResultMessage("msg_inv_t1", "call_inv_1", undefined, { metadata: { runId: "run_1" } }),
  ]);
  const next = await harness.build({ profile: capped, signals });
  assert.equal(next.request.messages[anchorIndex]?.content, anchor);
  const nextTail = next.request.messages.at(-1)!.content!;
  assert.match(nextTail, /position: 0,64,0/);
  assert.doesNotMatch(nextTail, /inventory: empty/);
});

test("a repeated mid-Epoch delta is frozen as an overlay pin without invalidating the cached prefix", async (t) => {
  const harness = await createHarness(undefined, [
    user("msg_u1", "go"),
    assistant("msg_a1", "3".repeat(2_000)),
  ]);
  t.after(harness.cleanup);
  const catalog = { id: "catalog", kind: "observation" as const, summary: "known locations ".repeat(300), createdAt: 1 };
  const live = { id: "session.state-snapshot", kind: "observation" as const, source: "world" as const, summary: "position: 0,64,0", createdAt: 1 };
  const handles = (version: string) => ({
    id: "session.active-skill-handles", kind: "observation" as const,
    summary: `skills ${version}: ${"h".repeat(900)}`, createdAt: 1,
  });
  const owner = { metadata: { runId: "run_1" } };
  const appendPair = async (index: number) => {
    await harness.manager.appendMessages(harness.session.id, [
      assistantToolCall(`msg_pin_a${index}`, `call_pin_${index}`, undefined, owner),
      toolResultMessage(`msg_pin_t${index}`, `call_pin_${index}`, undefined, {
        ...owner,
        content: "3".repeat(900),
      }),
    ]);
  };

  const call1 = await harness.build({ signals: [catalog, handles("v1"), live] });
  const anchorIndex = call1.request.messages.length - 2;
  const anchor = call1.request.messages[anchorIndex]!.content!;
  assert.match(anchor, /skills v1/);

  await appendPair(1);
  const call2 = await harness.build({ signals: [catalog, handles("v2"), live] });
  assert.match(call2.request.messages.at(-1)!.content!, /skills v2/);
  assert.doesNotMatch(call2.request.messages.at(-1)!.content!, /skills v1/);

  await appendPair(2);
  const call3 = await harness.build({ signals: [catalog, handles("v2"), live] });
  const pinMessage = call3.request.messages.find((message) => message.content?.includes("skills v2"));
  assert.ok(pinMessage, "the repeated delta is pinned");
  const pinIndex = call3.request.messages.indexOf(pinMessage);
  assert.equal(pinIndex, call3.request.messages.length - 2);
  assert.match(pinMessage.content!, /^<runtime_context>\nUpdated runtime context/);
  assert.equal(call3.request.messages[anchorIndex]?.content, anchor);
  assert.doesNotMatch(call3.request.messages.at(-1)!.content!, /active-skill-handles/);

  await appendPair(3);
  const call4 = await harness.build({ signals: [catalog, handles("v2"), live] });
  const pin4 = call4.request.messages.find((message) => message.content?.includes("skills v2"));
  assert.ok(pin4);
  assert.equal(call4.request.messages.indexOf(pin4), pinIndex, "the pin keeps its wire position");
  assert.doesNotMatch(call4.request.messages.at(-1)!.content!, /active-skill-handles/);
  // The frozen pin is part of the reused prefix: only the appended history breaks.
  assert.equal(call4.trace.cache?.previous?.firstDivergent, "history");
  assert.equal(call4.trace.cache?.cacheablePrefixTokens, tokensBeforeTail(call3));
  const call3History = call3.trace.cache!.segments.history;
  assert.deepEqual(
    call4.trace.cache!.segments.history.slice(0, call3History.length),
    call3History
  );

  await appendPair(4);
  const call5 = await harness.build({ signals: [catalog, handles("v3"), live] });
  assert.match(call5.request.messages.at(-1)!.content!, /skills v3/);
});

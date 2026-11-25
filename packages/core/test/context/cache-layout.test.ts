import assert from "node:assert/strict";
import test from "node:test";

import { createContextEngine } from "@ludens/core/context/context-engine.ts";
import { ContextError } from "@ludens/core/context/errors.ts";
import { resolveWatermarks } from "@ludens/core/context/profile.ts";
import { historyWindowStart } from "@ludens/core/context/tail.ts";
import { createTokenEstimator } from "@ludens/core/context/token-estimator.ts";
import type {
  ContextBuildRequest,
  ContextBuildResult,
  ContextEngine,
  ContextProfile,
} from "@ludens/core/context/types.ts";
import type { MindMessage } from "@ludens/core/protocol/message.ts";
import type { ToolDefinition } from "@ludens/core/protocol/model.ts";
import { validateModelRequest } from "@ludens/core/protocol/validation.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type { MindSession } from "@ludens/core/session/types.ts";
import { createInMemoryHarness } from "../session/helpers.ts";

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
  messages: MindMessage[] = [user(), assistant()]
): Promise<CacheHarness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  if (messages.length > 0) {
    await base.manager.appendMessages(session.id, messages);
  }
  let sequence = 0;
  const engine = createContextEngine({
    sessions: base.manager,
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

test("multi-step Run pins Call 1 runtime_context in the cached prefix and emits only changed step deltas", async () => {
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
      signals: [],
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
      focus: { stateSummary: stableWorkspace },
      signals: [
        {
          id: "session.state-snapshot",
          kind: "observation",
          summary: "position: 0,64,0 | inventory: empty",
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
    assert.match(call1Tail, /Chest@\(2,64,2\)/);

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

    // Step 2 (Call 2 of run_multi, unchanged signals after read-only inspect):
    // Call 1's entire <runtime_context> stays in the cached prefix; trailing delta is omitted.
    const step2 = await harness.engine.buildRequest({
      sessionId: harness.session.id,
      turnId: "turn_multi",
      runId: "run_multi",
      modelCallId: "mcall_s2",
      model: "fake-model",
      profile,
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateSummary: stableWorkspace },
      signals: [
        {
          id: "session.state-snapshot",
          kind: "observation",
          summary: "position: 0,64,0 | inventory: empty",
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
    assert.equal(step2.request.messages[3]?.content, call1Tail);
    assert.equal(step2.request.messages.at(-1)?.id, "msg_tool_s1");
    assert.equal(step2.trace.cache?.segments.tail, undefined);
    // Prefix tokens on Step 2 must include Call 1's entire <runtime_context> anchor!
    assert.equal(
      step2.trace.cache?.cacheablePrefixTokens,
      step1.trace.cache?.totalTokens,
      "Step 2 reuses 100% of Step 1 (including the Run-start runtime_context) as cached prefix"
    );
    const step2Validation = await harness.engine.validate({
      sessionId: harness.session.id,
      request: step2.request,
      turnId: "turn_multi",
      trigger: { type: "user_input", content: "mine oak" },
      focus: { stateSummary: stableWorkspace },
      profile,
      dynamicEntries: [],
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
      focus: { stateSummary: stableWorkspace },
      signals: [
        {
          id: "session.state-snapshot",
          kind: "observation",
          summary: "position: 8,64,3 | inventory: oak_log x4",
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
    assert.equal(step3.request.messages[3]?.content, call1Tail);
    const step3Delta = step3.request.messages.at(-1)?.content ?? "";
    assert.match(step3Delta, /Updated runtime context for this Model Call/);
    assert.match(step3Delta, /oak_log x4/);
    assert.doesNotMatch(step3Delta, /Chest@\(2,64,2\)/);
    assert.doesNotMatch(step3Delta, /gather 16 oak_log/);
    assert.equal(
      step3.trace.cache?.cacheablePrefixTokens,
      step2.trace.cache?.totalTokens,
      "Step 3 reuses Step 2's full prefix (including Run-start anchor and Step 1 tool turn)"
    );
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
      const bareStep1 = await bareRun.engine.buildRequest({
        sessionId: bareRun.session.id,
        turnId: "turn_bare",
        runId: "run_bare",
        modelCallId: "mcall_bare_1",
        model: "fake-model",
        profile,
        trigger: { type: "scheduled", reason: "tick" },
        focus: { stateSummary: "Autonomous run workspace." },
      });
      const bareCall1Tail = bareStep1.request.messages.at(-1)?.content ?? "";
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
        focus: { stateSummary: "Autonomous run workspace." },
      });
      assert.equal(bareStep2.request.messages[2]?.content, bareCall1Tail);
      assert.equal(
        bareStep2.trace.cache?.cacheablePrefixTokens,
        bareStep1.trace.cache?.totalTokens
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

import assert from "node:assert/strict";
import test from "node:test";

import { ContextError } from "@ludensagent/core/context/errors.ts";
import {
  createTokenEstimator,
  DEFAULT_TOKEN_ESTIMATOR_OPTIONS,
} from "@ludensagent/core/context/token-estimator.ts";
import {
  applyTrackerSections,
  createContextTracker,
  createTokenBreakdown,
} from "@ludensagent/core/context/tracker.ts";
import type { ContextEntry } from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";

const UNIT_OPTIONS = {
  asciiCharsPerToken: 4,
  cjkCharsPerToken: 1,
  digitCharsPerToken: 1,
  punctuationCharsPerToken: 1,
  jsonCharsPerToken: 1,
  otherCharsPerToken: 1,
  messageOverhead: 0,
  toolOverhead: 0,
  safetyRatio: 1,
};

const userMessage = (content: string): MindMessage => ({
  id: "msg_user",
  role: "user",
  content,
  createdAt: 1,
});

const toolDefinition = (
  overrides: Partial<ToolDefinition> = {}
): ToolDefinition => ({
  name: "inspect",
  description: "inspect something",
  parameters: { type: "object", properties: {} },
  ...overrides,
});

test("token estimation distinguishes ASCII, CJK, digits, and punctuation", () => {
  const estimator = createTokenEstimator(UNIT_OPTIONS);
  const cases: Array<{ name: string; text: string; expected: number }> = [
    { name: "empty", text: "", expected: 0 },
    { name: "four ASCII chars", text: "abcd", expected: 1 },
    { name: "eight ASCII chars", text: "abcdefgh", expected: 2 },
    { name: "two CJK chars", text: "中文", expected: 2 },
    { name: "mixed CJK and ASCII", text: "中文abc", expected: 3 },
    { name: "eight digits", text: "12345678", expected: 8 },
    { name: "JSON object", text: '{"a":1}', expected: 7 },
    { name: "non-identifier symbol", text: "🙂", expected: 1 },
    { name: "ASCII whitespace and underscore", text: " \t\r\n_", expected: 2 },
    { name: "other whitespace", text: "\v\f\u00a0", expected: 3 },
    { name: "adjacent astral CJK, emoji and punctuation", text: "𠀀🧠!🙂", expected: 4 },
    { name: "unpaired high and low surrogates", text: "\ud800a\udc00", expected: 3 },
    { name: "100 ASCII chars", text: "a".repeat(100), expected: 25 },
  ];

  for (const { name, text, expected } of cases) {
    assert.equal(estimator.estimateText(text), expected, name);
  }
  const fractional = createTokenEstimator({ ...UNIT_OPTIONS, asciiCharsPerToken: 10, cjkCharsPerToken: 0.5 });
  assert.equal(fractional.estimateText("a".repeat(30)), 4, "round after accumulating each fractional weight");
  assert.equal(fractional.estimateText("𠀀🙂"), 3, "astral CJK and emoji use distinct weights");
});

test("estimator reuses unchanged text and observes edits to mutable messages and schemas", (t) => {
  const estimator = createTokenEstimator(UNIT_OPTIONS);
  const message = userMessage("abcdefgh");
  const codePoints = t.mock.method(String.prototype, "codePointAt");
  assert.equal(estimator.estimateMessage(message), 2);
  const firstScan = codePoints.mock.callCount();
  assert.equal(estimator.estimateMessage(message), 2);
  assert.equal(codePoints.mock.callCount(), firstScan, "unchanged body is not scanned again");
  message.content = "中🙂";
  message.reasoningContent = "abcde";
  assert.equal(estimator.estimateMessage(message), 4);
  message.toolCallId = "123";
  assert.equal(estimator.estimateMessage(message), 7);
  const args = { nested: { text: "x" } };
  message.toolCalls = [{ id: "a", name: "b", arguments: args }];
  assert.equal(estimator.estimateMessage(message), 30);
  args.nested.text = "longer";
  assert.equal(estimator.estimateMessage(message), 35);
  message.toolCalls[0].argumentsError = "malformed";
  message.toolCalls[0].rawArguments = "x";
  assert.equal(estimator.estimateMessage(message), 8);

  const definition = Object.freeze({ name: "a", description: "b", parameters: args });
  assert.equal(estimator.estimateTool(definition), 29);
  args.nested.text = "";
  assert.equal(estimator.estimateTool(definition), 23);
});

test("default estimation does not collapse CJK to four chars per token", () => {
  const estimator = createTokenEstimator();
  const cjk = estimator.estimateText("中".repeat(1_000));
  const ascii = estimator.estimateText("a".repeat(1_000));

  assert.ok(cjk >= 1_000, `expected at least 1000 tokens, got ${cjk}`);
  assert.ok(cjk > ascii, `CJK ${cjk} should exceed ASCII ${ascii}`);
  assert.equal(
    DEFAULT_TOKEN_ESTIMATOR_OPTIONS.cjkCharsPerToken,
    1,
    "CJK default must be conservative"
  );
});

test("safety ratio scales estimates upward", () => {
  const estimator = createTokenEstimator({
    ...UNIT_OPTIONS,
    safetyRatio: 2,
  });

  assert.equal(estimator.estimateText("abcd"), 2);
  assert.equal(estimator.estimateText("abcd".repeat(10)), 20);
});

test("message and tool estimates include fixed protocol overhead", () => {
  const estimator = createTokenEstimator({
    ...UNIT_OPTIONS,
    asciiCharsPerToken: 100,
    digitCharsPerToken: 100,
    punctuationCharsPerToken: 100,
    jsonCharsPerToken: 100,
    messageOverhead: 5,
    toolOverhead: 7,
  });

  assert.equal(estimator.estimateMessage(userMessage("abc")), 6);
  assert.equal(
    estimator.estimateMessage({
      ...userMessage("abc"),
      metadata: { sessionId: "ses_1" },
    }),
    6,
    "local metadata is not part of the model input estimate"
  );
  assert.equal(estimator.estimateTool(toolDefinition()), 8);
  assert.ok(
    estimator.estimateMessage({
      id: "msg_assistant",
      role: "assistant",
      createdAt: 2,
      toolCalls: [
        { id: "call_1", name: "inspect", arguments: { target: "x" } },
      ],
    }) > 5,
    "tool-call fields add cost"
  );
  assert.equal(
    estimator.estimateMessage({
      id: "msg_assistant",
      role: "assistant",
      content: "abcd",
      reasoningContent: "abcd",
      createdAt: 2,
    }),
    6,
    "reasoning content is counted"
  );
  assert.equal(
    estimator.estimateMessage({
      id: "msg_tool",
      role: "tool",
      toolCallId: "call_1",
      content: "abcd",
      createdAt: 3,
    }),
    6,
    "tool call correlation is counted"
  );
});

test("JSON arguments use the JSON ratio and preserve malformed raw payloads", () => {
  const estimator = createTokenEstimator({
    ...UNIT_OPTIONS,
    asciiCharsPerToken: 100,
    jsonCharsPerToken: 2,
  });
  const base = {
    id: "msg_assistant",
    role: "assistant" as const,
    createdAt: 2,
  };

  assert.equal(
    estimator.estimateMessage({
      ...base,
      toolCalls: [
        { id: "c", name: "t", arguments: { a: 1 } },
      ],
    }),
    4,
    "7-character JSON at 2 chars per token, plus tiny ids"
  );
  assert.equal(
    estimator.estimateMessage({
      ...base,
      toolCalls: [
        {
          id: "c",
          name: "t",
          arguments: {},
          argumentsError: "invalid JSON",
          rawArguments: "x".repeat(100),
        },
      ],
    }),
    51,
    "the provider sends retained raw arguments when parsing failed"
  );
});

test("safety ratio also covers fixed overhead", () => {
  const estimator = createTokenEstimator({
    ...UNIT_OPTIONS,
    asciiCharsPerToken: 4,
    messageOverhead: 5,
    safetyRatio: 2,
  });

  // Raw cost is one token of text plus five tokens of overhead; the margin
  // must apply to the whole message, not just the text.
  assert.equal(estimator.estimateMessage(userMessage("abcd")), 12);
});

test("invalid estimator options fail as invalid requests", () => {
  const cases: Array<{
    name: string;
    options: Parameters<typeof createTokenEstimator>[0];
  }> = [
    { name: "zero ASCII ratio", options: { ...UNIT_OPTIONS, asciiCharsPerToken: 0 } },
    { name: "negative CJK ratio", options: { ...UNIT_OPTIONS, cjkCharsPerToken: -1 } },
    { name: "infinite digit ratio", options: { ...UNIT_OPTIONS, digitCharsPerToken: Infinity } },
    { name: "zero punctuation ratio", options: { ...UNIT_OPTIONS, punctuationCharsPerToken: 0 } },
    { name: "zero JSON ratio", options: { ...UNIT_OPTIONS, jsonCharsPerToken: 0 } },
    { name: "zero other ratio", options: { ...UNIT_OPTIONS, otherCharsPerToken: 0 } },
    { name: "negative message overhead", options: { ...UNIT_OPTIONS, messageOverhead: -1 } },
    { name: "negative tool overhead", options: { ...UNIT_OPTIONS, toolOverhead: -1 } },
    { name: "safety below one", options: { ...UNIT_OPTIONS, safetyRatio: 0.5 } },
    {
      name: "explicit null ratio",
      options: {
        ...UNIT_OPTIONS,
        asciiCharsPerToken: null as unknown as number,
      },
    },
    {
      name: "non-object options",
      options: null as unknown as Parameters<typeof createTokenEstimator>[0],
    },
    {
      name: "array options",
      options: [] as unknown as Parameters<typeof createTokenEstimator>[0],
    },
  ];

  for (const { name, options } of cases) {
    assert.throws(
      () => createTokenEstimator(options),
      (error: unknown) => {
        assert.ok(error instanceof ContextError, name);
        assert.equal(error.code, "invalid_request", name);
        return true;
      },
      name
    );
  }

  const estimator = createTokenEstimator(UNIT_OPTIONS);
  assert.throws(
    () => estimator.estimateText(1 as unknown as string),
    (error: unknown) =>
      error instanceof ContextError && error.code === "invalid_request"
  );
  assert.throws(
    () => estimator.estimateMessage(null as unknown as MindMessage),
    (error: unknown) =>
      error instanceof ContextError && error.code === "invalid_request"
  );
  assert.throws(
    () => estimator.estimateTool(null as unknown as ToolDefinition),
    (error: unknown) =>
      error instanceof ContextError && error.code === "invalid_request"
  );
});

test("context tracker records inclusion evidence without copying bodies", () => {
  const tracker = createContextTracker();
  const entry: ContextEntry = {
    id: "entry_1",
    type: "knowledge",
    source: "knowledge",
    sourceId: "doc_1",
    sourceVersion: "v1",
    content: "secret body",
    contentHash: "hash_1",
    createdAt: 10,
    tokenCount: 12,
    provenance: "source",
    freshness: "current",
    references: ["document:doc_1"],
  };

  tracker.recordEntry(entry, {
    included: true,
    reason: "required focus",
    tokenCount: 12,
  });
  tracker.recordEntry(
    { ...entry, id: "entry_2", sourceVersion: undefined },
    { included: false, reason: "over budget", tokenCount: 3 }
  );
  tracker.recordEntry(
    {
      ...entry,
      id: "entry_3",
      contentHash: undefined,
      tokenCount: undefined,
      sourceVersion: undefined,
    },
    { included: false, reason: "no source metadata", tokenCount: 4 }
  );
  tracker.recordDroppedTool("inspect", "tool budget");
  tracker.recordDroppedTool("inspect", "duplicate record");
  tracker.recordSelectedGroup("group_1");
  tracker.recordDroppedGroup("group_0", "trimmed");
  tracker.recordRetrieval({
    source: "memory",
    status: "ok",
    entryCount: 1,
    durationMs: 4,
  });

  const snapshot = tracker.snapshot();
  assert.deepEqual(snapshot.entries, [
    {
      entryId: "entry_1",
      source: "knowledge",
      sourceVersion: "v1",
      contentHash: "hash_1",
      tokenCount: 12,
      included: true,
      reason: "required focus",
    },
    {
      entryId: "entry_2",
      source: "knowledge",
      contentHash: "hash_1",
      tokenCount: 3,
      included: false,
      reason: "over budget",
    },
    {
      entryId: "entry_3",
      source: "knowledge",
      tokenCount: 4,
      included: false,
      reason: "no source metadata",
    },
  ]);
  assert.deepEqual(snapshot.droppedToolNames, ["inspect"]);
  assert.deepEqual(snapshot.droppedTools, [
    { name: "inspect", reason: "tool budget" },
  ]);
  assert.deepEqual(snapshot.selectedGroupIds, ["group_1"]);
  assert.deepEqual(snapshot.droppedGroups, [
    { groupId: "group_0", reason: "trimmed" },
  ]);
  assert.deepEqual(snapshot.retrieval, [
    { source: "memory", status: "ok", entryCount: 1, durationMs: 4 },
  ]);
  assert.equal("content" in snapshot.entries[0], false);

  tracker.recordSelectedGroup("group_1");
  assert.deepEqual(tracker.snapshot().selectedGroupIds, ["group_1"]);

  snapshot.entries[0].included = false;
  snapshot.selectedGroupIds.push("group_2");
  assert.equal(tracker.snapshot().entries[0].included, true);
  assert.deepEqual(tracker.snapshot().selectedGroupIds, ["group_1"]);
});

test("tracker sections attach to a build trace and token totals add up", () => {
  const tracker = createContextTracker();
  tracker.recordSelectedGroup("group_1");

  const trace = applyTrackerSections(tracker, {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    modelCallId: "mcall_1",
    profileMode: "fast",
    activeContextVersion: 0,
    transcriptAnchor: 0,
    budget: { maxInputTokens: 100, maxOutputTokens: 10 },
    breakdown: createTokenBreakdown({
      system: 10,
      runtime: 5,
      dynamic: 15,
      history: 20,
      tools: 30,
      budget: 100,
    }),
    builtAt: 100,
    durationMs: 2,
  });

  assert.deepEqual(trace.selectedGroupIds, ["group_1"]);
  assert.deepEqual(trace.entries, []);
  assert.deepEqual(trace.droppedTools, []);
  assert.equal(trace.breakdown.total, 80);
  assert.equal(trace.breakdown.budget, 100);
});

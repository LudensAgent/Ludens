import assert from "node:assert/strict";
import test from "node:test";

import { ContextError } from "@ludensagent/core/context/errors.ts";
import { createTruncatingExtractor } from "@ludensagent/core/context/extractor.ts";
import { groupMessages } from "@ludensagent/core/context/groups.ts";
import { pruneEntries } from "@ludensagent/core/context/pruner.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextEntry,
  PruneOptions,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";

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

const user = (
  id: string,
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "user",
  content: "hello",
  createdAt: 1,
  ...overrides,
});

const assistant = (
  id: string,
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "assistant",
  content: "done",
  createdAt: 2,
  ...overrides,
});

const assistantCall = (
  id: string,
  callIds: string[],
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "assistant",
  createdAt: 2,
  toolCalls: callIds.map((callId) => ({
    id: callId,
    name: "inspect",
    arguments: {},
  })),
  ...overrides,
});

const toolResult = (
  id: string,
  toolCallId: string,
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "tool",
  toolCallId,
  content: "ok",
  createdAt: 3,
  ...overrides,
});

const summary = (id: string): MindMessage => ({
  id,
  role: "assistant",
  content: "summary",
  createdAt: 4,
  metadata: { synthetic: true, kind: "summary" },
});

const at = (message: MindMessage, sequence: number) => ({
  message,
  transcriptSequence: sequence,
});

function expectContextError(
  fn: () => unknown,
  code: ContextError["code"],
  label: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(error instanceof ContextError, label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("message grouping keeps each tool-call group complete", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      at(user("msg_user"), 1),
      at(assistantCall("msg_call", ["c1", "c2"]), 2),
      at(toolResult("msg_t1", "c1"), 3),
      at(toolResult("msg_t2", "c2"), 4),
      at(assistant("msg_final"), 5),
    ],
  });

  assert.equal(groups.length, 3);
  assert.deepEqual(
    groups[1].messages.map((message) => message.id),
    ["msg_call", "msg_t1", "msg_t2"]
  );
  assert.equal(groups[1].complete, true);
  assert.equal(groups[1].firstSequence, 2);
  assert.equal(groups[1].lastSequence, 4);
  assert.equal(groups[0].complete, true);
});

test("history groups budget reasoning relative to the latest real user message", () => {
  const prior = assistant("msg_prior", { reasoningContent: "abcdabcd" });
  const active = assistant("msg_active", { reasoningContent: "abcd" });
  const synthetic = user("msg_synthetic", {
    metadata: { synthetic: true, source: "context" },
  });
  const real = user("msg_real");
  for (const { name, messages, tokens } of [
    { name: "real user between turns", messages: [prior, real, active, synthetic], tokens: [1, 2, 2, 2] },
    { name: "synthetic context alone", messages: [prior, synthetic, active], tokens: [3, 2, 2] },
  ]) {
    const groups = groupMessages({
      estimator,
      entries: messages.map((message, index) => at(message, index + 1)),
    });
    assert.deepEqual(groups.map((group) => group.tokenCount), tokens, name);
    assert.deepEqual(groups.flatMap((group) => group.messages), messages, name);
  }
  assert.equal(estimator.estimateMessage(prior), 3);
});

test("an unresolved tool-call group is incomplete, never complete history", () => {
  const interrupted = groupMessages({
    estimator,
    entries: [
      at(assistantCall("msg_call", ["c1"]), 1),
      at(user("msg_user"), 2),
    ],
  });

  assert.equal(interrupted[0].complete, false);
  assert.deepEqual(
    interrupted[0].messages.map((message) => message.id),
    ["msg_call"]
  );
  assert.equal(interrupted[1].complete, true);

  const trailing = groupMessages({
    estimator,
    entries: [at(assistantCall("msg_call", ["c1"]), 1)],
  });
  assert.equal(trailing[0].complete, false);
});

test("message grouping rejects orphans, unknown results, duplicates, and disorder", () => {
  const cases: Array<{
    name: string;
    entries: Array<{
      message: MindMessage;
      transcriptSequence?: number;
    }>;
  }> = [
    {
      name: "orphan tool result",
      entries: [at(toolResult("msg_t", "c1"), 1)],
    },
    {
      name: "unknown tool result",
      entries: [
        at(assistantCall("msg_call", ["c1"]), 1),
        at(toolResult("msg_t", "c2"), 2),
      ],
    },
    {
      name: "duplicate tool call id",
      entries: [at(assistantCall("msg_call", ["c1", "c1"]), 1)],
    },
    {
      name: "tool message without a call id",
      entries: [
        at(assistantCall("msg_call", ["c1"]), 1),
        at(
          {
            id: "msg_t",
            role: "tool",
            content: "ok",
            createdAt: 3,
          },
          2
        ),
      ],
    },
    {
      name: "duplicate message id",
      entries: [at(user("msg_user"), 1), at(user("msg_user"), 2)],
    },
    {
      name: "out-of-order sequence",
      entries: [at(user("msg_a"), 2), at(user("msg_b"), 1)],
    },
    {
      name: "non-positive sequence",
      entries: [at(user("msg_user"), 0)],
    },
  ];

  for (const { name, entries } of cases) {
    expectContextError(
      () => groupMessages({ estimator, entries }),
      "invalid_context",
      name
    );
  }
});

test("grouping pins the current turn and the last user turn", () => {
  const byTurn = groupMessages({
    estimator,
    currentTurnId: "turn_1",
    entries: [
      at(user("msg_u1", { metadata: { turnId: "turn_0" } }), 1),
      at(user("msg_u2", { metadata: { turnId: "turn_1" } }), 2),
      at(assistant("msg_a2", { metadata: { turnId: "turn_1" } }), 3),
    ],
  });
  assert.deepEqual(
    byTurn.map((group) => group.pinned),
    [false, true, true]
  );

  const byTrigger = groupMessages({
    estimator,
    trigger: { type: "user_input", content: "hello" },
    entries: [
      at(user("msg_u1"), 1),
      at(assistant("msg_a1"), 2),
      at(user("msg_u2"), 3),
      at(assistant("msg_a2"), 4),
    ],
  });
  assert.deepEqual(
    byTrigger.map((group) => group.pinned),
    [false, false, true, true]
  );
  assert.equal(byTrigger[2].freshness, "current");
  assert.equal(byTrigger[0].freshness, "recent");
});

test("summary items become singleton groups with their coverage", () => {
  const groups = groupMessages({
    estimator,
    entries: [
      {
        message: summary("sum_1"),
        coversSequences: { fromSequence: 1, toSequence: 3 },
      },
      at(user("msg_user"), 4),
      { message: summary("sum_2") },
      {
        message: {
          id: "sum_3",
          role: "assistant",
          content: "prefix summary",
          createdAt: 4,
          metadata: { synthetic: true },
        },
      },
    ],
  });

  assert.equal(groups[0].id, "group:summary:sum_1");
  assert.equal(groups[0].complete, true);
  assert.deepEqual(groups[0].coversSequences, {
    fromSequence: 1,
    toSequence: 3,
  });
  assert.equal(groups[0].freshness, "historical");
  assert.equal(groups[2].coversSequences, undefined);
  assert.equal(groups[3].id, "group:summary:sum_3");
});

test("grouping handles missing sequences and an empty user-turn pin", () => {
  const withoutSequence = groupMessages({
    estimator,
    entries: [{ message: user("msg_no_sequence") }],
  });
  assert.equal(withoutSequence[0].id, "group:msg:msg_no_sequence");
  assert.equal(withoutSequence[0].firstSequence, undefined);

  const noUser = groupMessages({
    estimator,
    trigger: { type: "user_input", content: "hello" },
    entries: [at(assistant("msg_a"), 1)],
  });
  assert.equal(noUser[0].pinned, false);

  const toolWithoutSequence = groupMessages({
    estimator,
    entries: [
      at(assistantCall("msg_call", ["c1"]), 1),
      { message: toolResult("msg_tool", "c1") },
    ],
  });
  assert.deepEqual(
    toolWithoutSequence[0].messages.map((message) => message.id),
    ["msg_call", "msg_tool"]
  );
  assert.equal(toolWithoutSequence[0].lastSequence, 1);
});

function entry(
  id: string,
  overrides: Partial<ContextEntry> = {}
): ContextEntry {
  return {
    id,
    type: "observation",
    source: "memory",
    content: id,
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
    ...overrides,
  };
}

const PRUNE_PRESERVE: PruneOptions["preserve"] = {
  goals: true,
  constraints: true,
  activeExecutions: true,
  decisions: true,
  references: true,
};

const pruneOptions = (overrides: Partial<PruneOptions> = {}): PruneOptions => ({
  now: 100,
  maxEntries: 100,
  preserve: PRUNE_PRESERVE,
  ...overrides,
});

test("pruning removes duplicates, expiry, and superseded state", () => {
  const duplicate = pruneEntries(
    [
      entry("old", { sourceId: "obj", contentHash: "h", type: "observation" }),
      entry("new", {
        sourceId: "obj",
        contentHash: "h",
        type: "decision",
      }),
    ],
    pruneOptions()
  );
  assert.deepEqual(duplicate.entries.map((item) => item.id), ["new"]);
  assert.deepEqual(duplicate.dropped, [
    { id: "old", reason: "duplicate" },
  ]);

  const expired = pruneEntries(
    [
      entry("expired", { expiresAt: 10 }),
      entry("decision", { type: "decision", expiresAt: 10 }),
      entry("execution", {
        type: "execution",
        freshness: "recent",
        expiresAt: 10,
      }),
      entry("constraint", {
        references: ["constraint:g1:0"],
        expiresAt: 10,
      }),
    ],
    pruneOptions()
  );
  assert.deepEqual(
    expired.entries.map((item) => item.id),
    ["decision", "execution", "constraint"]
  );
  assert.deepEqual(expired.dropped, [
    { id: "expired", reason: "expired" },
  ]);

  const superseded = pruneEntries(
    [
      entry("old", {
        type: "state",
        source: "world",
        sourceId: "world_1",
        contentHash: "h1",
        createdAt: 1,
      }),
      entry("new", {
        type: "state",
        source: "world",
        sourceId: "world_1",
        contentHash: "h2",
        createdAt: 2,
      }),
    ],
    pruneOptions()
  );
  assert.deepEqual(superseded.entries.map((item) => item.id), ["new"]);
  assert.deepEqual(superseded.dropped, [
    { id: "old", reason: "superseded" },
  ]);

  const sameTime = pruneEntries(
    [
      entry("first", {
        type: "state",
        source: "world",
        sourceId: "world_2",
        contentHash: "h1",
        createdAt: 5,
      }),
      entry("second", {
        type: "state",
        source: "world",
        sourceId: "world_2",
        contentHash: "h2",
        createdAt: 5,
      }),
    ],
    pruneOptions()
  );
  assert.deepEqual(sameTime.entries.map((item) => item.id), ["second"]);

  const bothDuplicates = pruneEntries(
    [
      entry("first", { sourceId: "obj", contentHash: "h" }),
      entry("second", { sourceId: "obj", contentHash: "h" }),
    ],
    pruneOptions()
  );
  assert.deepEqual(bothDuplicates.entries.map((item) => item.id), ["first"]);
  assert.deepEqual(bothDuplicates.dropped, [
    { id: "second", reason: "duplicate" },
  ]);

  const singleState = pruneEntries(
    [
      entry("single", {
        type: "state",
        sourceId: "obj",
        contentHash: "h",
      }),
    ],
    pruneOptions()
  );
  assert.deepEqual(singleState.entries.map((item) => item.id), ["single"]);
});

test("pruning never removes preserved evidence to resolve supersession", () => {
  const result = pruneEntries(
    [
      entry("goal", {
        type: "state",
        source: "world",
        sourceId: "world_1",
        contentHash: "h1",
        createdAt: 1,
        references: ["goal:g1"],
      }),
      entry("newer", {
        type: "state",
        source: "world",
        sourceId: "world_1",
        contentHash: "h2",
        createdAt: 2,
      }),
    ],
    pruneOptions()
  );
  assert.deepEqual(result.entries.map((item) => item.id), ["goal", "newer"]);
});

test("pruning drops explicit low value and then trims over-limit entries", () => {
  const result = pruneEntries(
    [
      entry("low", { importance: 0, freshness: "current", createdAt: 3 }),
      entry("older", { importance: 1, freshness: "recent", createdAt: 1 }),
      entry("newer", { importance: 1, freshness: "current", createdAt: 2 }),
    ],
    pruneOptions({ maxEntries: 1 })
  );

  assert.deepEqual(result.entries.map((item) => item.id), ["newer"]);
  assert.deepEqual(result.dropped, [
    { id: "low", reason: "low_value" },
    { id: "older", reason: "over_limit" },
  ]);
});

test("over-limit ties are broken by input order", () => {
  const result = pruneEntries(
    [
      entry("first", { createdAt: 1 }),
      entry("second", { createdAt: 1 }),
      entry("third", { createdAt: 1 }),
    ],
    pruneOptions({ maxEntries: 1 })
  );

  assert.deepEqual(result.entries.map((item) => item.id), ["third"]);
  assert.deepEqual(result.dropped, [
    { id: "first", reason: "over_limit" },
    { id: "second", reason: "over_limit" },
  ]);
});

test("preserved entries survive a zero limit", () => {
  const result = pruneEntries(
    [
      entry("decision", { type: "decision" }),
      entry("optional"),
    ],
    pruneOptions({ maxEntries: 0 })
  );

  assert.deepEqual(result.entries.map((item) => item.id), ["decision"]);
  assert.deepEqual(result.dropped, [
    { id: "optional", reason: "over_limit" },
  ]);
});

test("pruning validates its boundary options", () => {
  const cases: Array<{ name: string; options: unknown }> = [
    { name: "null options", options: null },
    { name: "negative limit", options: pruneOptions({ maxEntries: -1 }) },
    {
      name: "non-object preservation",
      options: { ...pruneOptions(), preserve: null },
    },
    {
      name: "non-boolean preservation",
      options: {
        ...pruneOptions(),
        preserve: { ...PRUNE_PRESERVE, goals: "yes" },
      },
    },
    { name: "non-finite clock", options: { ...pruneOptions(), now: Infinity } },
  ];

  for (const { name, options } of cases) {
    assert.throws(
      () => pruneEntries([], options as PruneOptions),
      (error: unknown) => {
        assert.ok(error instanceof ContextError, name);
        assert.equal(error.code, "invalid_request", name);
        return true;
      },
      name
    );
  }

  assert.throws(
    () => pruneEntries(null as unknown as ContextEntry[], pruneOptions()),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "invalid_request");
      return true;
    }
  );
});

const docEntry = (overrides: Partial<ContextEntry> = {}): ContextEntry =>
  entry("doc_entry", {
    type: "knowledge",
    source: "knowledge",
    sourceId: "doc_1",
    sourceVersion: "v1",
    contentHash: "hash_1",
    title: "Doc title",
    content: "a".repeat(100),
    references: ["document:doc_1"],
    metadata: { status: "completed" },
    ...overrides,
  });

test("extraction keeps fitting entries and exposes document references", async () => {
  const extractor = createTruncatingExtractor(estimator);
  const result = await extractor.extract({
    entries: [
      docEntry(),
      docEntry({
        id: "doc_plain",
        sourceId: "doc_2",
        contentHash: "hash_2",
        sourceVersion: undefined,
        title: undefined,
      }),
      entry("memory_entry", { content: "small" }),
    ],
    targetTokens: 100,
    preserveReferences: true,
  });

  assert.deepEqual(result.entries[0], docEntry());
  assert.deepEqual(result.references, [
    {
      id: "docref:doc_entry",
      source: "knowledge",
      documentId: "doc_1",
      version: "v1",
      contentHash: "hash_1",
      summary: "Doc title",
    },
    {
      id: "docref:doc_plain",
      source: "knowledge",
      documentId: "doc_2",
      contentHash: "hash_2",
    },
  ]);
  assert.deepEqual(result.droppedEntryIds, []);
});

test("extraction truncates content while preserving evidence", async () => {
  const extractor = createTruncatingExtractor(estimator);
  const result = await extractor.extract({
    entries: [docEntry()],
    targetTokens: 12,
    preserveReferences: true,
  });

  const extracted = result.entries[0];
  assert.equal(extracted.provenance, "extracted");
  assert.equal(extracted.synthetic, true);
  assert.match(extracted.content, /\[…truncated…\]/);
  assert.ok(extracted.content.startsWith("a"));
  assert.ok(extracted.content.endsWith("a"));
  assert.ok(
    estimator.estimateText(extracted.content) <= 12,
    "truncated content must fit the target"
  );
  assert.equal(extracted.sourceId, "doc_1");
  assert.equal(extracted.contentHash, "hash_1");
  assert.deepEqual(extracted.references, ["document:doc_1"]);
  assert.deepEqual(extracted.metadata, { status: "completed" });
});

test("extraction drops truncated entries without references unless allowed", async () => {
  const extractor = createTruncatingExtractor(estimator);
  const unreferenced = entry("unreferenced", {
    type: "knowledge",
    source: "knowledge",
    content: "b".repeat(100),
  });

  const dropped = await extractor.extract({
    entries: [unreferenced],
    targetTokens: 12,
    preserveReferences: true,
  });
  assert.deepEqual(dropped.entries, []);
  assert.deepEqual(dropped.droppedEntryIds, ["unreferenced"]);
  assert.deepEqual(dropped.dropped, [
    { id: "unreferenced", reason: "unreferenced" },
  ]);

  const allowed = await extractor.extract({
    entries: [unreferenced],
    targetTokens: 12,
    preserveReferences: false,
  });
  assert.equal(allowed.entries.length, 1);
  assert.equal(allowed.entries[0].provenance, "extracted");
  assert.deepEqual(allowed.dropped, []);
});

test("extraction keeps a source-id-only entry by adding provenance", async () => {
  const extractor = createTruncatingExtractor(estimator);
  const result = await extractor.extract({
    entries: [
      entry("source_only", {
        type: "knowledge",
        source: "knowledge",
        sourceId: "doc_3",
        content: "c".repeat(100),
      }),
    ],
    targetTokens: 12,
    preserveReferences: true,
  });

  assert.equal(result.entries.length, 1);
  assert.deepEqual(result.entries[0].references, ["source:knowledge:doc_3"]);
  assert.deepEqual(result.references, []);
});

test("extraction drops entries when the target cannot fit content", async () => {
  const extractor = createTruncatingExtractor(estimator);
  for (const targetTokens of [0, 1]) {
    const result = await extractor.extract({
      entries: [docEntry(), docEntry({ id: "second" })],
      targetTokens,
      preserveReferences: true,
    });

    assert.deepEqual(result.entries, [], `target ${targetTokens}`);
    assert.deepEqual(
      result.droppedEntryIds,
      ["doc_entry", "second"],
      `target ${targetTokens}`
    );
    assert.deepEqual(
      result.dropped,
      [
        { id: "doc_entry", reason: "over_limit" },
        { id: "second", reason: "over_limit" },
      ],
      `target ${targetTokens}`
    );
  }
});

test("extraction validates input and honors cancellation", async () => {
  const extractor = createTruncatingExtractor(estimator);
  const cases: Array<{ name: string; request: unknown }> = [
    { name: "null request", request: null },
    {
      name: "non-array entries",
      request: { entries: "no", targetTokens: 1, preserveReferences: true },
    },
    {
      name: "negative target",
      request: { entries: [], targetTokens: -1, preserveReferences: true },
    },
    {
      name: "non-boolean reference flag",
      request: { entries: [], targetTokens: 1, preserveReferences: "yes" },
    },
  ];
  for (const { name, request } of cases) {
    await assert.rejects(
      extractor.extract(request as never),
      (error: unknown) => {
        assert.ok(error instanceof ContextError, name);
        assert.equal(error.code, "invalid_request", name);
        return true;
      },
      name
    );
  }

  await assert.rejects(
    extractor.extract(
      { entries: [], targetTokens: 1, preserveReferences: true },
      {} as AbortSignal
    ),
    (error: unknown) => {
      assert.ok(error instanceof ContextError, "invalid signal");
      assert.equal(error.code, "invalid_request", "invalid signal");
      return true;
    },
    "invalid signal"
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    extractor.extract(
      { entries: [docEntry()], targetTokens: 5, preserveReferences: true },
      controller.signal
    ),
    (error: unknown) => {
      assert.ok(error instanceof ContextError, "cancelled extraction");
      assert.equal(error.code, "cancelled", "cancelled extraction");
      return true;
    },
    "cancelled extraction"
  );
});

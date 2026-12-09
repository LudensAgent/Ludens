import assert from "node:assert/strict";
import test from "node:test";

import { parseActiveContextSnapshot } from "@ludensagent/core/session/active-context-store.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import {
  parseStoredMessage,
  parseStoredToolCalls,
} from "@ludensagent/core/session/stored-message.ts";
import {
  normalizeSearchLimit,
  normalizeTranscriptRange,
  pendingAfter,
  snippetFor,
} from "@ludensagent/core/session/transcript-utils.ts";

function expectError(fn: () => unknown, code: SessionError["code"]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.code, code);
    return true;
  });
}

test("parses stored messages and tool calls", () => {
  assert.deepEqual(
    parseStoredMessage(
      {
        id: "msg_1",
        role: "assistant",
        content: "hi",
        reasoningContent: "thought",
        toolCalls: [
          {
            id: "call_1",
            name: "query",
            arguments: { a: 1 },
            rawArguments: "{}",
            argumentsError: "warn",
          },
        ],
        createdAt: 1,
        metadata: { sessionId: "ses_1", source: "model" },
      },
      "message"
    ),
    {
      id: "msg_1",
      role: "assistant",
      content: "hi",
      reasoningContent: "thought",
      toolCalls: [
        {
          id: "call_1",
          name: "query",
          arguments: { a: 1 },
          rawArguments: "{}",
          argumentsError: "warn",
        },
      ],
      createdAt: 1,
      metadata: { sessionId: "ses_1", source: "model" },
    }
  );

  assert.deepEqual(
    parseStoredToolCalls(
      [{ id: "call_1", name: "query", arguments: {} }],
      "message"
    ),
    [{ id: "call_1", name: "query", arguments: {} }]
  );

  const preserved = parseStoredMessage(
    {
      id: "msg_1",
      role: "user",
      content: "x",
      createdAt: 1,
      metadata: { sessionId: "ses_1", futureField: "kept" },
    },
    "message"
  );
  assert.equal(
    (preserved.metadata as Record<string, unknown>).futureField,
    "kept"
  );
});

test("rejects malformed stored messages", () => {
  const cases: Array<{ name: string; value: unknown; code: SessionError["code"] }> = [
    { name: "not an object", value: null, code: "session_corrupt" },
    { name: "missing id", value: { role: "user", createdAt: 1 }, code: "session_corrupt" },
    { name: "invalid role", value: { id: "msg_1", role: "x", createdAt: 1 }, code: "session_corrupt" },
    { name: "invalid createdAt", value: { id: "msg_1", role: "user", createdAt: -1 }, code: "session_corrupt" },
    { name: "non-string content", value: { id: "msg_1", role: "user", content: 1, createdAt: 1 }, code: "session_corrupt" },
    { name: "non-string reasoning", value: { id: "msg_1", role: "assistant", reasoningContent: 1, createdAt: 1 }, code: "session_corrupt" },
    { name: "non-string toolCallId", value: { id: "msg_1", role: "tool", toolCallId: 1, createdAt: 1 }, code: "session_corrupt" },
    { name: "non-object metadata", value: { id: "msg_1", role: "user", metadata: 1, createdAt: 1 }, code: "session_corrupt" },
    { name: "empty metadata session", value: { id: "msg_1", role: "user", metadata: { sessionId: "" }, createdAt: 1 }, code: "session_corrupt" },
    { name: "invalid metadata source", value: { id: "msg_1", role: "user", metadata: { source: 1 }, createdAt: 1 }, code: "session_corrupt" },
    { name: "invalid metadata refs", value: { id: "msg_1", role: "user", metadata: { contextRefs: [1] }, createdAt: 1 }, code: "session_corrupt" },
    { name: "invalid metadata synthetic", value: { id: "msg_1", role: "user", metadata: { synthetic: "yes" }, createdAt: 1 }, code: "session_corrupt" },
    { name: "invalid metadata kind", value: { id: "msg_1", role: "user", metadata: { kind: "other" }, createdAt: 1 }, code: "session_corrupt" },
    { name: "invalid metadata tool status", value: { id: "msg_1", role: "tool", toolCallId: "call_1", content: "x", metadata: { toolResultStatus: "weird" }, createdAt: 1 }, code: "session_corrupt" },
    { name: "non-array toolCalls", value: { id: "msg_1", role: "assistant", toolCalls: {}, createdAt: 1 }, code: "session_corrupt" },
  ];
  for (const testCase of cases) {
    expectError(
      () => parseStoredMessage(testCase.value, testCase.name),
      testCase.code
    );
  }

  const callCases: unknown[] = [
    {},
    { id: "", name: "x", arguments: {} },
    { id: "call_1", name: "", arguments: {} },
    { id: "call_1", name: "x", arguments: [] },
    { id: "call_1", name: "x", arguments: {}, rawArguments: 1 },
    { id: "call_1", name: "x", arguments: {}, argumentsError: 1 },
  ];
  for (const call of callCases) {
    expectError(
      () => parseStoredToolCalls([call], "message"),
      "session_corrupt"
    );
  }
});

test("parses active context snapshots", () => {
  const snapshot = parseActiveContextSnapshot({
    sessionId: "ses_1",
    version: 1,
    transcriptAnchor: 2,
    items: [
      {
        message: { id: "msg_1", role: "user", content: "x", createdAt: 1 },
        transcriptSequence: 1,
      },
      {
        message: {
          id: "sum_1",
          role: "assistant",
          content: "summary",
          createdAt: 2,
          metadata: { synthetic: true, kind: "summary" },
        },
        coversSequences: { fromSequence: 2, toSequence: 2 },
      },
    ],
    documentRefs: [
      {
        id: "ref_1",
        source: "knowledge",
        documentId: "doc_1",
        section: "s",
        version: "v",
        contentHash: "h",
        summary: "sum",
        relevance: "rel",
      },
    ],
    tokenCount: 1,
    budgetTokens: 10,
    createdAt: 1,
    updatedAt: 1,
    checkpointId: "ckpt_1",
  });
  assert.equal(snapshot.items.length, 2);
  assert.equal(snapshot.documentRefs[0].source, "knowledge");
});

test("rejects malformed active context snapshots", () => {
  const base = {
    sessionId: "ses_1",
    version: 1,
    transcriptAnchor: 1,
    items: [],
    documentRefs: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const cases: Array<{ name: string; value: unknown }> = [
    { name: "not an object", value: null },
    { name: "missing sessionId", value: { ...base, sessionId: "" } },
    { name: "invalid version", value: { ...base, version: -1 } },
    { name: "invalid anchor", value: { ...base, transcriptAnchor: -1 } },
    { name: "items not array", value: { ...base, items: {} } },
    { name: "documentRefs not array", value: { ...base, documentRefs: {} } },
    { name: "invalid createdAt", value: { ...base, createdAt: -1 } },
    { name: "invalid updatedAt", value: { ...base, updatedAt: -1 } },
    { name: "invalid tokenCount", value: { ...base, tokenCount: -1 } },
    { name: "invalid budgetTokens", value: { ...base, budgetTokens: -1 } },
    { name: "invalid checkpointId", value: { ...base, checkpointId: "" } },
    {
      name: "item not object",
      value: { ...base, items: [1] },
    },
    {
      name: "item message not object",
      value: { ...base, items: [{ message: 1 }] },
    },
    {
      name: "invalid transcriptSequence",
      value: {
        ...base,
        items: [{ message: { id: "m", role: "user", content: "x", createdAt: 1 }, transcriptSequence: -1 }],
      },
    },
    {
      name: "invalid coversSequences",
      value: {
        ...base,
        items: [
          {
            message: { id: "m", role: "user", content: "x", createdAt: 1 },
            coversSequences: { fromSequence: 1, toSequence: -1 },
          },
        ],
      },
    },
    {
      name: "documentRef not object",
      value: { ...base, documentRefs: [1] },
    },
    {
      name: "documentRef missing id",
      value: {
        ...base,
        documentRefs: [{ source: "knowledge", documentId: "d", contentHash: "h" }],
      },
    },
    {
      name: "documentRef invalid source",
      value: {
        ...base,
        documentRefs: [{ id: "r", source: "x", documentId: "d", contentHash: "h" }],
      },
    },
    {
      name: "documentRef missing documentId",
      value: {
        ...base,
        documentRefs: [{ id: "r", source: "knowledge", documentId: "", contentHash: "h" }],
      },
    },
    {
      name: "documentRef missing contentHash",
      value: {
        ...base,
        documentRefs: [{ id: "r", source: "knowledge", documentId: "d", contentHash: "" }],
      },
    },
    {
      name: "documentRef invalid optional",
      value: {
        ...base,
        documentRefs: [
          {
            id: "r",
            source: "knowledge",
            documentId: "d",
            contentHash: "h",
            section: 1,
          },
        ],
      },
    },
  ];
  for (const testCase of cases) {
    expectError(
      () => parseActiveContextSnapshot(testCase.value),
      "session_corrupt"
    );
  }
});

test("normalizes transcript ranges and search limits", () => {
  assert.deepEqual(normalizeTranscriptRange(), {});
  assert.deepEqual(
    normalizeTranscriptRange({
      fromSequence: 1,
      toSequence: 2,
      limit: 3,
    }),
    { fromSequence: 1, toSequence: 2, limit: 3 }
  );
  for (const range of [
    { fromSequence: -1 },
    { toSequence: -1 },
    { fromSequence: 3, toSequence: 1 },
    { limit: 0 },
    { limit: -1 },
  ]) {
    expectError(() => normalizeTranscriptRange(range), "invalid_input");
  }

  assert.equal(normalizeSearchLimit(), 50);
  assert.equal(normalizeSearchLimit(200), 200);
  for (const limit of [0, -1, 201]) {
    expectError(() => normalizeSearchLimit(limit), "invalid_input");
  }
});

test("builds snippets and pending sets", () => {
  assert.equal(snippetFor("hello world", "world"), "hello world");
  assert.equal(snippetFor("hello world", "missing"), "");
  const long = `${"a".repeat(60)}needle${"b".repeat(60)}`;
  const snippet = snippetFor(long, "needle");
  assert.ok(snippet.startsWith("…"));
  assert.ok(snippet.endsWith("…"));
  assert.match(snippet, /needle/);

  assert.deepEqual(pendingAfter(["a", "b"], ["a"]), ["b"]);
  assert.deepEqual(pendingAfter(["a"], []), ["a"]);
});

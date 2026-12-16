import assert from "node:assert/strict";
import test from "node:test";

import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import {
  checkToolPairing,
  validateMessageBatch,
} from "@ludensagent/core/session/message-validation.ts";
import type { MessageValidationState } from "@ludensagent/core/session/message-validation.ts";
import {
  validateExecutionRef,
  validateFailureInfo,
  validateMindTrigger,
  validateReasoningMode,
  validateRunCounterDelta,
} from "@ludensagent/core/session/session-validation.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import {
  assistantToolCall,
  summaryMessage,
  toolResultMessage,
  userMessage,
} from "./helpers.ts";

const sessionId: SessionId = "ses_1";

function emptyState(): MessageValidationState {
  return {
    sessionId,
    seenMessageIds: new Set(),
    pendingToolCalls: new Set(),
    knownToolCallIds: new Set(),
  };
}

function expectInvalid(fn: () => unknown, code: SessionError["code"]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.code, code);
    return true;
  });
}

test("validates message batches and tracks tool call lifecycle", () => {
  const validBatches: Array<{
    name: string;
    messages: unknown;
    state?: MessageValidationState;
    expectedAdded: string[];
    expectedResolved: string[];
  }> = [
    {
      name: "user message",
      messages: [userMessage("msg_1", sessionId)],
      expectedAdded: [],
      expectedResolved: [],
    },
    {
      name: "assistant with content and empty toolCalls",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          content: "hi",
          toolCalls: [],
          createdAt: 1,
        },
      ],
      expectedAdded: [],
      expectedResolved: [],
    },
    {
      name: "assistant tool call with tail pending",
      messages: [assistantToolCall("msg_1", "call_1", sessionId)],
      expectedAdded: ["call_1"],
      expectedResolved: [],
    },
    {
      name: "assistant tool call and result in one batch",
      messages: [
        assistantToolCall("msg_1", "call_1", sessionId),
        toolResultMessage("msg_2", "call_1", sessionId),
      ],
      expectedAdded: ["call_1"],
      expectedResolved: ["call_1"],
    },
    {
      name: "resolves a pending call from a previous batch",
      messages: [toolResultMessage("msg_2", "call_1", sessionId)],
      state: {
        ...emptyState(),
        pendingToolCalls: new Set(["call_1"]),
        knownToolCallIds: new Set(["call_1"]),
      },
      expectedAdded: [],
      expectedResolved: ["call_1"],
    },
    {
      name: "runtime notice is accepted when synthetic",
      messages: [
        {
          id: "msg_1",
          role: "tool",
          toolCallId: "call_1",
          content: "unknown",
          createdAt: 1000,
          metadata: {
            sessionId,
            synthetic: true,
            kind: "runtime_notice",
            toolResultStatus: "unknown",
          },
        } as MindMessage,
      ],
      state: {
        ...emptyState(),
        pendingToolCalls: new Set(["call_1"]),
        knownToolCallIds: new Set(["call_1"]),
      },
      expectedAdded: [],
      expectedResolved: ["call_1"],
    },
  ];

  for (const testCase of validBatches) {
    const result = validateMessageBatch(
      testCase.messages,
      testCase.state ?? emptyState()
    );
    assert.deepEqual(
      result.addedToolCallIds,
      testCase.expectedAdded,
      testCase.name
    );
    assert.deepEqual(
      result.resolvedToolCallIds,
      testCase.expectedResolved,
      testCase.name
    );
    assert.equal(
      result.messages.length,
      (testCase.messages as unknown[]).length,
      testCase.name
    );
  }

  const preserved = validateMessageBatch(
    [
      userMessage("msg_extra", sessionId, {
        metadata: {
          sessionId,
          futureField: "kept",
        } as never,
      }),
    ],
    emptyState()
  );
  assert.equal(
    (preserved.messages[0].metadata as Record<string, unknown>).futureField,
    "kept"
  );
});

test("batch validation checks lifetime IDs by membership and leaves state intact on failure", (t) => {
  const state = {
    sessionId,
    seenMessageIds: new Set(["original"]),
    knownToolCallIds: new Set(["pending", "resolved"]),
    pendingToolCalls: new Set(["pending"]),
  };
  for (const ids of [state.seenMessageIds, state.knownToolCallIds]) {
    t.mock.method(ids, Symbol.iterator, () => assert.fail("enumerated lifetime IDs"));
  }
  const prefix = [
    toolResultMessage("result", "pending"),
    assistantToolCall("assistant", "new"),
    toolResultMessage("new-result", "new"),
  ];
  for (const [last, code] of [
    [userMessage("original"), "duplicate_message"],
    [userMessage("assistant"), "duplicate_message"],
    [assistantToolCall("again", "resolved"), "tool_pairing"],
    [assistantToolCall("again", "new"), "tool_pairing"],
  ] as const) {
    expectInvalid(() => validateMessageBatch([...prefix, last], state), code);
    assert.deepEqual(Array.from(state.seenMessageIds.values()), ["original"]);
    assert.deepEqual(Array.from(state.knownToolCallIds.values()), ["pending", "resolved"]);
    assert.deepEqual([...state.pendingToolCalls], ["pending"]);
  }
  const retry = validateMessageBatch(prefix, state);
  assert.deepEqual(retry.messageIds, ["result", "assistant", "new-result"]);
  assert.deepEqual(retry.addedToolCallIds, ["new"]);
  assert.deepEqual(retry.resolvedToolCallIds, ["pending", "new"]);
});

test("rejects invalid message batches", () => {
  const cases: Array<{
    name: string;
    messages: unknown;
    state?: MessageValidationState;
    code: SessionError["code"];
  }> = [
    {
      name: "empty batch",
      messages: [],
      code: "invalid_message",
    },
    {
      name: "invalid role",
      messages: [{ id: "msg_1", role: "narrator", content: "x", createdAt: 1 }],
      code: "invalid_message",
    },
    {
      name: "duplicate message id",
      messages: [
        userMessage("msg_1", sessionId),
        userMessage("msg_1", sessionId),
      ],
      code: "duplicate_message",
    },
    {
      name: "seen message id",
      messages: [userMessage("msg_1", sessionId)],
      state: {
        ...emptyState(),
        seenMessageIds: new Set(["msg_1"]),
      },
      code: "duplicate_message",
    },
    {
      name: "system empty content",
      messages: [
        { id: "msg_1", role: "system", content: "", createdAt: 1 },
      ],
      code: "invalid_message",
    },
    {
      name: "assistant without content or toolCalls",
      messages: [
        { id: "msg_1", role: "assistant", createdAt: 1 },
      ],
      code: "invalid_message",
    },
    {
      name: "tool without toolCallId",
      messages: [
        { id: "msg_1", role: "tool", content: "x", createdAt: 1 },
      ],
      code: "invalid_message",
    },
    {
      name: "orphan tool result",
      messages: [toolResultMessage("msg_1", "call_1", sessionId)],
      code: "tool_pairing",
    },
    {
      name: "non-tool message before pending result",
      messages: [userMessage("msg_1", sessionId)],
      state: {
        ...emptyState(),
        pendingToolCalls: new Set(["call_1"]),
        knownToolCallIds: new Set(["call_1"]),
      },
      code: "tool_pairing",
    },
    {
      name: "duplicate tool call id",
      messages: [
        assistantToolCall("msg_1", "call_1", sessionId),
        toolResultMessage("msg_2", "call_1", sessionId),
        assistantToolCall("msg_3", "call_1", sessionId),
      ],
      code: "tool_pairing",
    },
    {
      name: "invalid tool call arguments",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          createdAt: 1,
          toolCalls: [
            { id: "call_1", name: "x", arguments: [] },
          ],
        },
      ],
      code: "invalid_message",
    },
    {
      name: "tool call arguments date",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          createdAt: 1,
          toolCalls: [{ id: "call_1", name: "x", arguments: new Date() }],
        },
      ],
      code: "invalid_message",
    },
    {
      name: "tool call arguments custom prototype",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          createdAt: 1,
          toolCalls: [
            {
              id: "call_1",
              name: "x",
              arguments: Object.create({}),
            },
          ],
        },
      ],
      code: "invalid_message",
    },
    {
      name: "metadata session mismatch",
      messages: [userMessage("msg_1", "ses_other")],
      code: "invalid_message",
    },
    {
      name: "summary in transcript",
      messages: [summaryMessage("sum_1")],
      code: "invalid_message",
    },
    {
      name: "toolResultStatus on user message",
      messages: [
        userMessage("msg_1", sessionId, {
          metadata: { sessionId, toolResultStatus: "completed" },
        }),
      ],
      code: "invalid_message",
    },
    {
      name: "modelCallId on user message",
      messages: [
        userMessage("msg_1", sessionId, {
          metadata: { sessionId, modelCallId: "mcall_1" },
        }),
      ],
      code: "invalid_message",
    },
    {
      name: "runtime notice without synthetic",
      messages: [
        {
          id: "msg_1",
          role: "tool",
          toolCallId: "call_1",
          content: "x",
          createdAt: 1,
          metadata: { sessionId, kind: "runtime_notice" },
        },
      ],
      state: {
        ...emptyState(),
        pendingToolCalls: new Set(["call_1"]),
        knownToolCallIds: new Set(["call_1"]),
      },
      code: "invalid_message",
    },
    {
      name: "invalid createdAt",
      messages: [
        { id: "msg_1", role: "user", content: "x", createdAt: -1 },
      ],
      code: "invalid_message",
    },
    {
      name: "empty message id",
      messages: [{ id: "", role: "user", content: "x", createdAt: 1 }],
      code: "invalid_message",
    },
    {
      name: "user with toolCalls",
      messages: [
        {
          id: "msg_1",
          role: "user",
          content: "x",
          createdAt: 1,
          toolCalls: [{ id: "call_1", name: "x", arguments: {} }],
        },
      ],
      code: "invalid_message",
    },
    {
      name: "assistant with toolCallId",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          content: "x",
          toolCallId: "call_1",
          createdAt: 1,
        },
      ],
      code: "invalid_message",
    },
    {
      name: "tool with toolCalls",
      messages: [
        {
          id: "msg_1",
          role: "tool",
          toolCallId: "call_1",
          content: "x",
          toolCalls: [{ id: "call_2", name: "x", arguments: {} }],
          createdAt: 1,
        },
      ],
      state: {
        ...emptyState(),
        pendingToolCalls: new Set(["call_1"]),
        knownToolCallIds: new Set(["call_1"]),
      },
      code: "invalid_message",
    },
    {
      name: "tool without string content",
      messages: [
        {
          id: "msg_1",
          role: "tool",
          toolCallId: "call_1",
          createdAt: 1,
        },
      ],
      state: {
        ...emptyState(),
        pendingToolCalls: new Set(["call_1"]),
        knownToolCallIds: new Set(["call_1"]),
      },
      code: "invalid_message",
    },
    {
      name: "reasoningContent on user",
      messages: [
        userMessage("msg_1", sessionId, {
          reasoningContent: "x",
        }),
      ],
      code: "invalid_message",
    },
    {
      name: "assistant content non-string",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          content: 1,
          createdAt: 1,
          toolCalls: [{ id: "call_1", name: "x", arguments: {} }],
        },
      ],
      code: "invalid_message",
    },
    {
      name: "metadata not object",
      messages: [
        { id: "msg_1", role: "user", content: "x", createdAt: 1, metadata: 1 },
      ],
      code: "invalid_message",
    },
    {
      name: "metadata turnId empty",
      messages: [
        userMessage("msg_1", sessionId, {
          metadata: { sessionId, turnId: "" },
        }),
      ],
      code: "invalid_message",
    },
    {
      name: "metadata source non-string",
      messages: [
        {
          id: "msg_1",
          role: "user",
          content: "x",
          createdAt: 1,
          metadata: { sessionId, source: 1 },
        },
      ],
      code: "invalid_message",
    },
    {
      name: "metadata contextRefs non-array",
      messages: [
        {
          id: "msg_1",
          role: "user",
          content: "x",
          createdAt: 1,
          metadata: { sessionId, contextRefs: ["ok", 1] },
        },
      ],
      code: "invalid_message",
    },
    {
      name: "metadata synthetic non-boolean",
      messages: [
        {
          id: "msg_1",
          role: "user",
          content: "x",
          createdAt: 1,
          metadata: { sessionId, synthetic: "yes" },
        },
      ],
      code: "invalid_message",
    },
    {
      name: "metadata kind invalid",
      messages: [
        {
          id: "msg_1",
          role: "user",
          content: "x",
          createdAt: 1,
          metadata: { sessionId, kind: "observation" },
        },
      ],
      code: "invalid_message",
    },
    {
      name: "metadata toolResultStatus invalid",
      messages: [
        {
          id: "msg_1",
          role: "tool",
          toolCallId: "call_1",
          content: "x",
          createdAt: 1,
          metadata: { sessionId, toolResultStatus: "weird" },
        },
      ],
      state: {
        ...emptyState(),
        pendingToolCalls: new Set(["call_1"]),
        knownToolCallIds: new Set(["call_1"]),
      },
      code: "invalid_message",
    },
    {
      name: "metadata externalExecutionId on user",
      messages: [
        {
          id: "msg_1",
          role: "user",
          content: "x",
          createdAt: 1,
          metadata: { sessionId, externalExecutionId: "exec_1" },
        },
      ],
      code: "invalid_message",
    },
    {
      name: "toolCallId non-string",
      messages: [
        {
          id: "msg_1",
          role: "tool",
          toolCallId: 1,
          content: "x",
          createdAt: 1,
        },
      ],
      code: "invalid_message",
    },
    {
      name: "tool call rawArguments non-string",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          createdAt: 1,
          toolCalls: [
            {
              id: "call_1",
              name: "x",
              arguments: {},
              rawArguments: 1,
            },
          ],
        },
      ],
      code: "invalid_message",
    },
    {
      name: "tool call name empty",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          createdAt: 1,
          toolCalls: [{ id: "call_1", name: "", arguments: {} }],
        },
      ],
      code: "invalid_message",
    },
    {
      name: "tool call not an object",
      messages: [
        {
          id: "msg_1",
          role: "assistant",
          createdAt: 1,
          toolCalls: [1],
        },
      ],
      code: "invalid_message",
    },
  ];

  for (const testCase of cases) {
    expectInvalid(
      () =>
        validateMessageBatch(
          testCase.messages,
          testCase.state ?? emptyState()
        ),
      testCase.code
    );
  }
});

test("checks tool pairing inside active context items", () => {
  const cases: Array<{
    name: string;
    items: Array<{ message: MindMessage }>;
    valid: boolean;
  }> = [
    {
      name: "paired",
      items: [
        { message: assistantToolCall("msg_1", "call_1", sessionId) },
        { message: toolResultMessage("msg_2", "call_1", sessionId) },
      ],
      valid: true,
    },
    {
      name: "missing result",
      items: [
        { message: assistantToolCall("msg_1", "call_1", sessionId) },
      ],
      valid: false,
    },
    {
      name: "orphan result",
      items: [{ message: toolResultMessage("msg_2", "call_1", sessionId) }],
      valid: false,
    },
    {
      name: "duplicate tool call",
      items: [
        { message: assistantToolCall("msg_1", "call_1", sessionId) },
        { message: toolResultMessage("msg_2", "call_1", sessionId) },
        { message: assistantToolCall("msg_3", "call_1", sessionId) },
      ],
      valid: false,
    },
    {
      name: "non-tool message before pending",
      items: [
        { message: assistantToolCall("msg_1", "call_1", sessionId) },
        { message: userMessage("msg_2", sessionId) },
      ],
      valid: false,
    },
  ];

  for (const testCase of cases) {
    const result = checkToolPairing(testCase.items);
    assert.equal(result.valid, testCase.valid, testCase.name);
  }
});

test("rejects malformed validation inputs", () => {
  expectInvalid(() => validateMindTrigger(null), "invalid_input");
  expectInvalid(
    () => validateMindTrigger({ type: "game_event", event: "", payload: 1 }),
    "invalid_input"
  );
  expectInvalid(
    () =>
      validateMindTrigger({
        type: "execution_completed",
        externalExecutionId: "",
        result: 1,
      }),
    "invalid_input"
  );
  expectInvalid(
    () =>
      validateMindTrigger({
        type: "execution_failed",
        externalExecutionId: "",
        error: 1,
      }),
    "invalid_input"
  );
  expectInvalid(
    () => validateMindTrigger({ type: "game_event", event: "x", payload: NaN }),
    "invalid_input"
  );
  expectInvalid(
    () =>
      validateMindTrigger({
        type: "game_event",
        event: "x",
        payload: new Date(),
      }),
    "invalid_input"
  );
  let deep: unknown = 1;
  for (let index = 0; index < 102; index += 1) {
    deep = [deep];
  }
  assert.doesNotThrow(() =>
    validateMindTrigger({
      type: "game_event",
      event: "x",
      payload: deep,
    })
  );

  expectInvalid(() => validateFailureInfo(null), "invalid_input");
  expectInvalid(
    () => validateFailureInfo({ message: "x", code: "" }),
    "invalid_input"
  );

  expectInvalid(() => validateExecutionRef(null), "invalid_input");
  for (const field of [
    "externalExecutionId",
    "sessionId",
    "turnId",
    "runId",
    "toolCallId",
    "capability",
  ]) {
    expectInvalid(
      () =>
        validateExecutionRef({
          externalExecutionId: "exec_1",
          sessionId,
          turnId: "turn_1",
          runId: "run_1",
          toolCallId: "call_1",
          capability: "move_to",
          status: "running",
          startedAt: 1,
          updatedAt: 2,
          [field]: "",
        }),
      "invalid_input"
    );
  }
  expectInvalid(
    () =>
      validateExecutionRef({
        externalExecutionId: "exec_1",
        sessionId,
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "call_1",
        capability: "move_to",
        status: "running",
        startedAt: -1,
        updatedAt: 2,
      }),
    "invalid_input"
  );
  expectInvalid(
    () =>
      validateExecutionRef({
        externalExecutionId: "exec_1",
        sessionId,
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "call_1",
        capability: "move_to",
        status: "running",
        startedAt: 1,
        updatedAt: -1,
      }),
    "invalid_input"
  );

  expectInvalid(() => validateRunCounterDelta(null), "invalid_input");
  expectInvalid(
    () => validateRunCounterDelta({ toolCalls: -1 }),
    "invalid_input"
  );
  expectInvalid(() => validateReasoningMode(null), "invalid_input");
});

test("validates triggers, failures, execution refs, counters, and modes", () => {
  const validTriggers: unknown[] = [
    { type: "user_input", content: "hello" },
    { type: "game_event", event: "block_break", payload: { block: "stone" } },
    {
      type: "execution_completed",
      externalExecutionId: "exec_1",
      result: { ok: true },
    },
    {
      type: "execution_failed",
      externalExecutionId: "exec_1",
      error: "boom",
    },
    { type: "scheduled", reason: "tick" },
  ];
  for (const trigger of validTriggers) {
    assert.doesNotThrow(() => validateMindTrigger(trigger));
  }

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const invalidTriggers: unknown[] = [
    { type: "user_input", content: "" },
    { type: "game_event", event: "x", payload: cyclic },
    { type: "game_event", event: "x", payload: () => undefined },
    { type: "game_event", event: "x", payload: 1n },
    { type: "scheduled", reason: "" },
    { type: "other" },
  ];
  for (const trigger of invalidTriggers) {
    expectInvalid(() => validateMindTrigger(trigger), "invalid_input");
  }

  assert.deepEqual(validateFailureInfo({ message: "boom", code: "E" }), {
    message: "boom",
    code: "E",
  });
  expectInvalid(() => validateFailureInfo({ message: "" }), "invalid_input");

  const ref = {
    externalExecutionId: "exec_1",
    sessionId,
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    capability: "move_to",
    status: "running",
    startedAt: 1,
    updatedAt: 2,
  };
  assert.deepEqual(validateExecutionRef(ref), ref);
  assert.deepEqual(
    validateExecutionRef({ ...ref, status: "unknown" }),
    { ...ref, status: "unknown" }
  );
  expectInvalid(
    () => validateExecutionRef({ ...ref, updatedAt: 0 }),
    "invalid_transition"
  );
  expectInvalid(
    () => validateExecutionRef({ ...ref, status: "bogus" }),
    "invalid_input"
  );

  assert.deepEqual(validateRunCounterDelta({ modelCalls: 1 }), {
    modelCalls: 1,
  });
  expectInvalid(() => validateRunCounterDelta({}), "invalid_input");
  expectInvalid(
    () => validateRunCounterDelta({ modelCalls: -1 }),
    "invalid_input"
  );

  assert.equal(validateReasoningMode("fast"), "fast");
  expectInvalid(() => validateReasoningMode("deep"), "invalid_input");
});

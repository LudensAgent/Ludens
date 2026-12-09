import assert from "node:assert/strict";
import test from "node:test";

import { assembleContext } from "@ludensagent/core/context/assembler.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import { createContextValidator } from "@ludensagent/core/context/validator.ts";
import type {
  ContextProfile,
  ContextValidationInput,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ToolDefinition,
} from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  MindSession,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";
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

const profile = (
  maxInputTokens = 10_000
): ContextProfile => ({
  mode: "fast",
  budget: { maxInputTokens, maxOutputTokens: 100 },
  maxHistoryMessages: 10,
  maxDynamicEntries: 10,
  retrieval: "minimal",
});

const user = (
  id = "msg_user",
  content = "go",
  overrides: Partial<MindMessage> = {}
): MindMessage => ({
  id,
  role: "user",
  content,
  createdAt: 1000,
  ...overrides,
});

const assistant = (
  id = "msg_assistant",
  content = "done"
): MindMessage => ({
  id,
  role: "assistant",
  content,
  createdAt: 1001,
});

function request(
  messages: MindMessage[],
  tools: ToolDefinition[] = [],
  systemPrompt = "SYSTEM PROMPT"
): ModelRequest {
  return assembleContext({
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    modelCallId: "mcall_1",
    model: "fake-model",
    profile: profile(),
    systemPrompt,
    runtimeInstructions: "",
    history: messages,
    dynamicEntries: [],
    tools,
    estimator,
    validateModelRequest,
    generateMessageId: (() => {
      let sequence = 0;
      return () => `ctx_${++sequence}`;
    })(),
    now: 100,
  }).request;
}

interface Harness {
  manager: SessionManager;
  session: MindSession;
  entries: TranscriptEntry[];
  cleanup(): Promise<void>;
}

async function createHarness(
  messages: MindMessage[] = [user(), assistant()]
): Promise<Harness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  await base.manager.appendMessages(session.id, messages);
  const entries = await base.manager.getTranscriptEntries(session.id);
  return {
    manager: base.manager,
    session,
    entries,
    cleanup: base.cleanup,
  };
}

function validationInput(
  sessionId: string,
  requestValue: ModelRequest,
  overrides: Partial<ContextValidationInput> = {}
): ContextValidationInput {
  return {
    sessionId,
    request: requestValue,
    turnId: "turn_1",
    trigger: { type: "user_input", content: "go" },
    focus: {},
    profile: profile(),
    dynamicEntries: [],
    documentRefs: [],
    ...overrides,
  };
}

function createValidator(sessions: SessionManager) {
  return createContextValidator({
    sessions,
    tokenEstimator: estimator,
    validateModelRequest,
  });
}

test("validator accepts a valid request and session", async () => {
  const harness = await createHarness();
  try {
    const result = await createValidator(harness.manager).validate(
      validationInput(
        harness.session.id,
        request([user(), assistant()])
      )
    );
    assert.deepEqual(result, { valid: true, issues: [] });
  } finally {
    await harness.cleanup();
  }
});

test("validator reports request and reference defects", async () => {
  const harness = await createHarness();
  try {
    const validator = createValidator(harness.manager);
    const validRequest = request([user(), assistant()]);
    const ghost: MindMessage = {
      id: "msg_ghost",
      role: "user",
      content: "ghost",
      createdAt: 1002,
    };
    const orphanRequest: ModelRequest = {
      requestId: "mcall_orphan",
      model: "fake-model",
      messages: [
        {
          id: "ctx_orphan",
          role: "system",
          content: "SYSTEM PROMPT",
          createdAt: 100,
          metadata: { synthetic: true },
        },
        user(),
        {
          id: "msg_tool",
          role: "tool",
          toolCallId: "call_missing",
          content: "ok",
          createdAt: 1003,
        },
      ],
      tools: [],
      maxOutputTokens: 100,
    };

    const cases: Array<{
      name: string;
      request: ModelRequest;
      overrides?: Partial<ContextValidationInput>;
      issue: RegExp;
    }> = [
      {
        name: "duplicate request id",
        request: {
          ...validRequest,
          messages: [...validRequest.messages, validRequest.messages[2]],
        },
        issue: /duplicates message id/,
      },
      {
        name: "ghost request message",
        request: request([user(), assistant(), ghost]),
        issue: /is not present in the transcript/,
      },
      {
        name: "changed request message",
        request: request([{ ...user(), content: "changed" }, assistant()]),
        issue: /content does not match the transcript/,
      },
      {
        name: "orphan tool result",
        request: orphanRequest,
        issue: /request validation failed/,
      },
      {
        name: "missing current input",
        request: validRequest,
        overrides: { trigger: { type: "user_input", content: "other" } },
        issue: /current user input is missing/,
      },
      {
        name: "missing trigger evidence",
        request: validRequest,
        overrides: {
          trigger: { type: "game_event", event: "rain", payload: {} },
        },
        issue: /current game_event trigger fact is missing/,
      },
      {
        name: "missing focus execution",
        request: validRequest,
        overrides: {
          focus: { activeExternalExecutionIds: ["exec_missing"] },
        },
        issue: /focus execution exec_missing is not preserved/,
      },
      {
        name: "missing focus goal",
        request: validRequest,
        overrides: {
          focus: { goal: { id: "goal_1", description: "reach" } },
        },
        issue: /focus goal goal_1 is not preserved/,
      },
      {
        name: "goal reference prefix collision",
        request: request([user(), assistant()], [], "goal:goal_10"),
        overrides: {
          focus: { goal: { id: "goal_1", description: "reach" } },
        },
        issue: /focus goal goal_1 is not preserved/,
      },
      {
        name: "missing focus constraint",
        request: request(
          [user(), assistant()],
          [],
          "goal:goal_1"
        ),
        overrides: {
          focus: {
            goal: {
              id: "goal_1",
              description: "reach",
              constraints: ["safe"],
            },
          },
        },
        issue: /focus constraint constraint:goal_1:0 is not preserved/,
      },
      {
        name: "missing focus decision",
        request: validRequest,
        overrides: {
          focus: {
            importantDecisions: [{ id: "decision_1", summary: "choose" }],
          },
        },
        issue: /focus decision decision_1 is not preserved/,
      },
      {
        name: "missing preserved reference",
        request: request([user(), assistant()], [], "goal:goal_1"),
        overrides: {
          focus: { goal: { id: "goal_1", description: "reach" } },
          preservedReferences: [],
        },
        issue: /preservedReferences is missing required goal:goal_1/,
      },
      {
        name: "duplicate preserved reference",
        request: validRequest,
        overrides: {
          preservedReferences: ["goal:goal_1", "goal:goal_1"],
        },
        issue: /preservedReferences\[1\] duplicates goal:goal_1/,
      },
      {
        name: "invalid preserved reference",
        request: validRequest,
        overrides: {
          preservedReferences: [""],
        },
        issue: /preservedReferences\[0\] is invalid/,
      },
      {
        name: "invalid document reference",
        request: validRequest,
        overrides: {
          documentRefs: [
            {
              id: "ref_1",
              source: "knowledge",
              documentId: "doc_1",
              contentHash: "",
            },
          ],
        },
        issue: /documentRefs\[0\] is invalid/,
      },
      {
        name: "unused document reference",
        request: validRequest,
        overrides: {
          documentRefs: [
            {
              id: "ref_1",
              source: "knowledge",
              documentId: "doc_1",
              contentHash: "hash",
            },
          ],
        },
        issue: /document reference ref_1 is not used/,
      },
      {
        name: "document id prefix collision",
        request: request([user(), assistant()], [], "doc_10"),
        overrides: {
          documentRefs: [
            {
              id: "ref_1",
              source: "knowledge",
              documentId: "doc_1",
              contentHash: "hash",
            },
          ],
        },
        issue: /document reference ref_1 is not used/,
      },
      {
        name: "duplicate document reference",
        request: validRequest,
        overrides: {
          documentRefs: [
            {
              id: "ref_1",
              source: "knowledge",
              documentId: "doc_1",
              contentHash: "hash",
            },
            {
              id: "ref_1",
              source: "knowledge",
              documentId: "doc_1",
              contentHash: "hash",
            },
          ],
          dynamicEntries: [
            {
              id: "retrieved:1",
              type: "knowledge",
              source: "knowledge",
              origin: "retrieval",
              content: "doc_1",
              createdAt: 1,
              provenance: "source",
              freshness: "recent",
              references: ["document:doc_1"],
            },
          ],
        },
        issue: /documentRefs\[1\] duplicates ref_1/,
      },
      {
        name: "budget overrun",
        request: validRequest,
        overrides: { profile: profile(1) },
        issue: /exceed the budget/,
      },
    ];

    for (const { name, request: requestValue, overrides, issue } of cases) {
      const result = await validator.validate(
        validationInput(harness.session.id, requestValue, overrides)
      );
      assert.equal(result.valid, false, name);
      assert.ok(
        result.issues.some((candidate) => issue.test(candidate)),
        `${name}: ${result.issues.join(" | ")}`
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("validator accepts text-backed references and tool definitions", async () => {
  const harness = await createHarness();
  try {
    const referenceText =
      "goal:goal_1 constraint:goal_1:0 decision:decision_1 doc_1 exec_1";
    const toolRequest = request(
      [user(), assistant()],
      [
        {
          name: "inspect",
          description: "inspect something",
          parameters: { type: "object" },
        },
      ],
      referenceText
    );
    const result = await createValidator(harness.manager).validate(
      validationInput(harness.session.id, toolRequest, {
        trigger: {
          type: "execution_completed",
          externalExecutionId: "exec_1",
          result: {},
        },
        focus: {
          goal: {
            id: "goal_1",
            description: "reach",
            constraints: ["safe"],
          },
          importantDecisions: [{ id: "decision_1", summary: "choose" }],
          activeTaskIds: ["task_1"],
        },
        dynamicEntries: undefined,
        documentRefs: [
          {
            id: "ref_1",
            source: "knowledge",
            documentId: "doc_1",
            contentHash: "hash",
          },
        ],
        preservedReferences: [
          "goal:goal_1",
          "constraint:goal_1:0",
          "decision:decision_1",
        ],
      })
    );
    assert.deepEqual(result, { valid: true, issues: [] });
  } finally {
    await harness.cleanup();
  }
});

test("validator accepts trigger evidence from dynamic entries", async () => {
  const harness = await createHarness();
  try {
    const validator = createValidator(harness.manager);
    const validRequest = request([user(), assistant()]);
    const cases: Array<{
      name: string;
      overrides: Partial<ContextValidationInput>;
      valid: boolean;
    }> = [
      {
        name: "game event via trigger entry",
        overrides: {
          trigger: { type: "game_event", event: "rain", payload: {} },
          dynamicEntries: [
            {
              id: "trigger:event",
              type: "event",
              source: "event",
              origin: "trigger",
              content: "Game event: rain",
              createdAt: 1,
              provenance: "source",
              freshness: "current",
            },
          ],
        },
        valid: true,
      },
      {
        name: "execution via entry reference",
        overrides: {
          trigger: {
            type: "execution_completed",
            externalExecutionId: "exec_1",
            result: {},
          },
          dynamicEntries: [
            {
              id: "execution:exec_1",
              type: "execution",
              source: "execution",
              origin: "focus",
              content: "External execution exec_1 is running.",
              createdAt: 1,
              provenance: "source",
              freshness: "current",
              references: ["execution:exec_1"],
            },
          ],
        },
        valid: true,
      },
      {
        name: "execution via entry id",
        overrides: {
          trigger: {
            type: "execution_completed",
            externalExecutionId: "exec_2",
            result: {},
          },
          dynamicEntries: [
            {
              id: "execution:exec_2",
              type: "execution",
              source: "execution",
              origin: "focus",
              content: "running",
              createdAt: 1,
              provenance: "source",
              freshness: "current",
            },
          ],
        },
        valid: true,
      },
      {
        name: "scheduled via trigger entry",
        overrides: {
          trigger: { type: "scheduled", reason: "maintenance" },
          dynamicEntries: [
            {
              id: "trigger:scheduled",
              type: "event",
              source: "runtime",
              origin: "trigger",
              content: "Scheduled trigger: maintenance",
              createdAt: 1,
              provenance: "source",
              freshness: "current",
            },
          ],
        },
        valid: true,
      },
      {
        name: "focus goal via entry reference",
        overrides: {
          focus: { goal: { id: "goal_1", description: "reach" } },
          dynamicEntries: [
            {
              id: "goal:goal_1",
              type: "state",
              source: "cognitive",
              origin: "focus",
              content: "Goal: reach",
              createdAt: 1,
              provenance: "source",
              freshness: "current",
              references: ["goal:goal_1"],
            },
          ],
        },
        valid: true,
      },
      {
        name: "missing execution",
        overrides: {
          trigger: {
            type: "execution_failed",
            externalExecutionId: "exec_missing",
            error: {},
          },
        },
        valid: false,
      },
      {
        name: "optional inputs omitted",
        overrides: {
          trigger: { type: "scheduled", reason: "SYSTEM" },
          focus: undefined,
          profile: undefined,
          dynamicEntries: undefined,
          documentRefs: undefined,
          preservedReferences: undefined,
        },
        valid: true,
      },
    ];

    for (const { name, overrides, valid } of cases) {
      const result = await validator.validate(
        validationInput(harness.session.id, validRequest, overrides)
      );
      assert.equal(result.valid, valid, `${name}: ${result.issues.join(" | ")}`);
    }
  } finally {
    await harness.cleanup();
  }
});

test("validator checks summary coverage, sources, and references", async () => {
  const harness = await createHarness();
  try {
    const validator = createValidator(harness.manager);
    const validRequest = request([user(), assistant()]);
    const baseSummary = {
      messageId: "sum_1",
      covers: { fromSequence: 1, toSequence: 2 },
      sourceMessageIds: ["msg_user", "msg_assistant"],
      preservedReferences: [] as string[],
    };

    const valid = await validator.validate(
      validationInput(harness.session.id, validRequest, {
        summary: baseSummary,
      })
    );
    assert.deepEqual(valid, { valid: true, issues: [] });

    const rich = await validator.validate(
      validationInput(
        harness.session.id,
        request([user(), assistant()], [], "goal:goal_1"),
        {
          focus: { goal: { id: "goal_1", description: "reach" } },
          summary: {
            ...baseSummary,
            preservedReferences: [
              "goal:goal_1",
              "document:doc_1",
              "document:ref_1",
            ],
          },
          documentRefs: [
            {
              id: "ref_1",
              source: "knowledge",
              documentId: "doc_1",
              contentHash: "hash",
            },
          ],
        }
      )
    );
    assert.deepEqual(rich, { valid: true, issues: [] });

    const cases: Array<{
      name: string;
      summary: ContextValidationInput["summary"];
      overrides?: Partial<ContextValidationInput>;
      issue: RegExp;
    }> = [
      {
        name: "invalid summary prefix",
        summary: { ...baseSummary, messageId: "msg_sum" },
        issue: /summary\.messageId must use the sum_ prefix/,
      },
      {
        name: "inverted summary coverage",
        summary: {
          ...baseSummary,
          covers: { fromSequence: 2, toSequence: 1 },
        },
        issue: /summary coverage is inverted/,
      },
      {
        name: "summary coverage beyond transcript",
        summary: {
          ...baseSummary,
          covers: { fromSequence: 1, toSequence: 3 },
        },
        issue: /summary coverage is beyond the transcript/,
      },
      {
        name: "missing summary source",
        summary: { ...baseSummary, sourceMessageIds: ["msg_missing"] },
        issue: /summary source msg_missing is missing/,
      },
      {
        name: "summary source outside coverage",
        summary: {
          ...baseSummary,
          covers: { fromSequence: 1, toSequence: 1 },
        },
        issue: /summary source msg_assistant is outside the coverage/,
      },
      {
        name: "duplicate summary source",
        summary: {
          ...baseSummary,
          sourceMessageIds: ["msg_user", "msg_user"],
        },
        issue: /summary\.sourceMessageIds duplicates msg_user/,
      },
      {
        name: "duplicate summary reference",
        summary: {
          ...baseSummary,
          preservedReferences: ["goal:goal_1", "goal:goal_1"],
        },
        issue: /summary\.preservedReferences duplicates goal:goal_1/,
      },
      {
        name: "invalid summary reference",
        summary: {
          ...baseSummary,
          preservedReferences: [""],
        },
        issue: /summary\.preservedReferences contains an invalid entry/,
      },
      {
        name: "missing required summary reference",
        summary: baseSummary,
        overrides: {
          focus: { goal: { id: "goal_1", description: "reach" } },
        },
        issue: /summary\.preservedReferences is missing required goal:goal_1/,
      },
      {
        name: "missing summary document reference",
        summary: {
          ...baseSummary,
          preservedReferences: ["document:doc_1"],
        },
        issue: /summary references missing document doc_1/,
      },
    ];

    for (const { name, summary, overrides, issue } of cases) {
      const result = await validator.validate(
        validationInput(harness.session.id, validRequest, {
          summary,
          ...overrides,
        })
      );
      assert.equal(result.valid, false, name);
      assert.ok(
        result.issues.some((candidate) => issue.test(candidate)),
        `${name}: ${result.issues.join(" | ")}`
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("validator correlates the current turn when no trigger is supplied", async () => {
  const turnUser = user("msg_user", "go", {
    metadata: { turnId: "turn_1" },
  });
  const harness = await createHarness([turnUser, assistant()]);
  try {
    const validator = createValidator(harness.manager);
    const turnRequest = request([turnUser, assistant()]);

    const matched = await validator.validate(
      validationInput(harness.session.id, turnRequest, {
        trigger: undefined,
        turnId: "turn_1",
      })
    );
    assert.deepEqual(matched, { valid: true, issues: [] });

    const contentMatch = await validator.validate(
      validationInput(harness.session.id, turnRequest, {
        trigger: { type: "user_input", content: "go" },
        turnId: "turn_2",
      })
    );
    assert.deepEqual(contentMatch, { valid: true, issues: [] });

    const missing = await validator.validate(
      validationInput(harness.session.id, turnRequest, {
        trigger: undefined,
        turnId: "turn_2",
      })
    );
    assert.equal(missing.valid, false);
    assert.ok(
      missing.issues.some((issue) =>
        /current turn turn_2 input is missing/.test(issue)
      )
    );
  } finally {
    await harness.cleanup();
  }
});

test("validator validates boundary input", async () => {
  const harness = await createHarness();
  try {
    const validator = createValidator(harness.manager);
    const validRequest = request([user(), assistant()]);
    const base = validationInput(harness.session.id, validRequest);
    const cases: Array<{ name: string; value: unknown }> = [
      { name: "null input", value: null },
      { name: "empty session id", value: { ...base, sessionId: "" } },
      { name: "null request", value: { ...base, request: null } },
      {
        name: "messages not an array",
        value: { ...base, request: { ...validRequest, messages: "x" } },
      },
      {
        name: "empty messages",
        value: { ...base, request: { ...validRequest, messages: [] } },
      },
      {
        name: "invalid message item",
        value: { ...base, request: { ...validRequest, messages: [null] } },
      },
      {
        name: "invalid message role",
        value: {
          ...base,
          request: {
            ...validRequest,
            messages: [{ id: "m", role: "invalid", createdAt: 1 }],
          },
        },
      },
      {
        name: "tools not an array",
        value: { ...base, request: { ...validRequest, tools: "x" } },
      },
      {
        name: "invalid tool item",
        value: { ...base, request: { ...validRequest, tools: [null] } },
      },
      {
        name: "invalid trigger",
        value: { ...base, trigger: null },
      },
      {
        name: "invalid trigger type",
        value: { ...base, trigger: { type: 1 } },
      },
      {
        name: "unknown trigger type",
        value: { ...base, trigger: { type: "other" } },
      },
      {
        name: "empty user input",
        value: { ...base, trigger: { type: "user_input", content: "" } },
      },
      {
        name: "empty game event",
        value: { ...base, trigger: { type: "game_event", event: "" } },
      },
      {
        name: "empty execution id",
        value: {
          ...base,
          trigger: { type: "execution_completed", externalExecutionId: "" },
        },
      },
      {
        name: "empty scheduled reason",
        value: { ...base, trigger: { type: "scheduled", reason: "" } },
      },
      {
        name: "invalid turn id",
        value: { ...base, turnId: 1 },
      },
      {
        name: "invalid focus",
        value: { ...base, focus: null },
      },
      {
        name: "invalid focus goal",
        value: { ...base, focus: { goal: { id: "g" } } },
      },
      {
        name: "invalid focus constraints",
        value: {
          ...base,
          focus: { goal: { id: "g", description: "d", constraints: "x" } },
        },
      },
      {
        name: "invalid active ids",
        value: {
          ...base,
          focus: { activeExternalExecutionIds: [1] },
        },
      },
      {
        name: "decisions not an array",
        value: {
          ...base,
          focus: { importantDecisions: "x" },
        },
      },
      {
        name: "invalid decisions",
        value: {
          ...base,
          focus: { importantDecisions: [{ id: "d" }] },
        },
      },
      {
        name: "dynamic entries not an array",
        value: { ...base, dynamicEntries: "x" },
      },
      {
        name: "invalid dynamic entry",
        value: { ...base, dynamicEntries: [null] },
      },
      {
        name: "invalid dynamic origin",
        value: {
          ...base,
          dynamicEntries: [
            {
              id: "d",
              content: "x",
              origin: "other",
            },
          ],
        },
      },
      {
        name: "invalid dynamic references",
        value: {
          ...base,
          dynamicEntries: [
            {
              id: "d",
              content: "x",
              references: [1],
            },
          ],
        },
      },
      {
        name: "document refs not an array",
        value: { ...base, documentRefs: "x" },
      },
      {
        name: "preserved refs not an array",
        value: { ...base, preservedReferences: "x" },
      },
      {
        name: "invalid preserved ref item",
        value: { ...base, preservedReferences: [1] },
      },
      {
        name: "invalid summary",
        value: { ...base, summary: null },
      },
      {
        name: "invalid summary id",
        value: {
          ...base,
          summary: {
            messageId: "",
            covers: { fromSequence: 1, toSequence: 1 },
            sourceMessageIds: [],
            preservedReferences: [],
          },
        },
      },
      {
        name: "invalid summary coverage",
        value: {
          ...base,
          summary: {
            messageId: "sum_1",
            covers: null,
            sourceMessageIds: [],
            preservedReferences: [],
          },
        },
      },
      {
        name: "invalid summary coverage values",
        value: {
          ...base,
          summary: {
            messageId: "sum_1",
            covers: { fromSequence: 0, toSequence: 1 },
            sourceMessageIds: [],
            preservedReferences: [],
          },
        },
      },
      {
        name: "invalid summary sources",
        value: {
          ...base,
          summary: {
            messageId: "sum_1",
            covers: { fromSequence: 1, toSequence: 1 },
            sourceMessageIds: "x",
            preservedReferences: [],
          },
        },
      },
      {
        name: "invalid summary references",
        value: {
          ...base,
          summary: {
            messageId: "sum_1",
            covers: { fromSequence: 1, toSequence: 1 },
            sourceMessageIds: [],
            preservedReferences: "x",
          },
        },
      },
      {
        name: "invalid profile",
        value: { ...base, profile: null },
      },
      {
        name: "zero input budget",
        value: {
          ...base,
          profile: {
            ...profile(),
            budget: { maxInputTokens: 0, maxOutputTokens: 100 },
          },
        },
      },
      {
        name: "fractional input budget",
        value: {
          ...base,
          profile: {
            ...profile(),
            budget: { maxInputTokens: 1.5, maxOutputTokens: 100 },
          },
        },
      },
      {
        name: "zero output budget",
        value: {
          ...base,
          profile: {
            ...profile(),
            budget: { maxInputTokens: 100, maxOutputTokens: 0 },
          },
        },
      },
    ];

    for (const { name, value } of cases) {
      await assert.rejects(
        validator.validate(value as never),
        (error: unknown) => {
          assert.ok(error instanceof Error, name);
          assert.equal(
            (error as { code?: string }).code,
            "invalid_request",
            name
          );
          return true;
        },
        name
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("validator handles missing sessions and unavailable transcripts", async () => {
  const harness = await createHarness();
  try {
    const validRequest = request([user(), assistant()]);
    const validator = createValidator(harness.manager);
    const missing = await validator.validate(
      validationInput("ses_missing", validRequest)
    );
    assert.equal(missing.valid, false);
    assert.ok(missing.issues[0].includes("does not exist"));

    const failing = createValidator({
      ...harness.manager,
      get: async () => {
        throw new Error("lookup down");
      },
    });
    const failed = await failing.validate(
      validationInput(harness.session.id, validRequest)
    );
    assert.equal(failed.valid, false);
    assert.ok(failed.issues[0].includes("lookup failed"));

    const transcriptFailing = createValidator({
      ...harness.manager,
      getTranscriptEntries: async () => {
        throw new Error("transcript down");
      },
    });
    const transcriptFailed = await transcriptFailing.validate(
      validationInput(harness.session.id, validRequest)
    );
    assert.equal(transcriptFailed.valid, false);
    assert.ok(transcriptFailed.issues[0].includes("transcript is unavailable"));
  } finally {
    await harness.cleanup();
  }
});

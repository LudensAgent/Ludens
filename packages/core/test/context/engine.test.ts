import assert from "node:assert/strict";
import test from "node:test";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextBuildRequest,
  ContextEngine,
  ContextProfile,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { MindSession } from "@ludensagent/core/session/types.ts";
import {
  assistantToolCall,
  createInMemoryHarness,
  toolResultMessage,
} from "../session/helpers.ts";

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
  options: { maxInputTokens?: number; maxDynamicEntries?: number } = {}
): ContextProfile => ({
  mode: "fast",
  budget: {
    maxInputTokens: options.maxInputTokens ?? 10_000,
    maxOutputTokens: 100,
  },
  maxHistoryMessages: 10,
  maxDynamicEntries: options.maxDynamicEntries ?? 10,
  retrieval: "minimal",
});

const user = (id = "msg_user", content = "go"): MindMessage => ({
  id,
  role: "user",
  content,
  createdAt: 1000,
});

const assistant = (id = "msg_assistant", content = "done"): MindMessage => ({
  id,
  role: "assistant",
  content,
  createdAt: 1001,
});

const tool: ToolDefinition = {
  name: "inspect",
  description: "inspect something",
  parameters: { type: "object" },
};

interface Harness {
  manager: SessionManager;
  session: MindSession;
  engine: ContextEngine;
  cleanup(): Promise<void>;
}

async function createHarness(
  options: {
    messages?: MindMessage[];
    ports?: Parameters<typeof createContextEngine>[0]["ports"];
    tools?: Parameters<typeof createContextEngine>[0]["tools"];
  } = {}
): Promise<Harness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  await base.manager.appendMessages(
    session.id,
    options.messages ?? [user(), assistant()]
  );
  const engine = createEngine(base.manager, {
    ...(options.ports === undefined ? {} : { ports: options.ports }),
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    clock: (() => {
      let value = 5000;
      return () => {
        value += 1;
        return value;
      };
    })(),
    generateMessageId: (() => {
      let sequence = 0;
      return (prefix) => `${prefix}_${++sequence}`;
    })(),
  });
  return {
    manager: base.manager,
    session,
    engine,
    cleanup: base.cleanup,
  };
}

test("request budgets and calibration count only active-turn reasoning", async (t) => {
  const prior = { ...assistant("msg_prior"), reasoningContent: "abcd".repeat(250) };
  const active = { ...assistant("msg_active"), reasoningContent: "abcdabcdabcd" };
  const messages = [user("msg_previous", "went"), prior, user(), active];
  const harness = await createHarness({ messages });
  t.after(harness.cleanup);
  const engine = createEngine(harness.manager, {
    prompts: { systemPrompt: () => "rule", runtimeInstructions: () => "" },
  });
  const input = buildInput(harness.session.id, { profile: profile({ maxInputTokens: 12 }) });
  const built = await engine.buildRequest(input);
  assert.equal(built.breakdown.history, 7);
  assert.equal(built.breakdown.total, 8);
  assert.equal(built.trace.cache?.totalTokens, 8);
  assert.equal(built.request.metadata?.estimatedInputTokens, 8);
  assert.deepEqual(
    built.request.messages.filter((message) => message.role === "assistant")
      .map((message) => message.reasoningContent),
    [prior.reasoningContent, active.reasoningContent]
  );

  for (const { limit, valid } of [{ limit: 8, valid: true }, { limit: 7, valid: false }]) {
    const checked = await engine.validate({
      sessionId: input.sessionId,
      request: built.request,
      turnId: input.turnId,
      trigger: input.trigger,
      focus: input.focus,
      profile: profile({ maxInputTokens: limit }),
      dynamicEntries: [],
      documentRefs: [],
    });
    assert.deepEqual(checked, {
      valid,
      issues: valid ? [] : ["estimated request tokens 8 exceed the budget 7"],
    }, `budget ${limit}`);
  }
});

test("slid history contributes a bounded excerpt of attributed transcript evidence", async (t) => {
  const bridgeId = "signal:session.slid-history-bridge";
  const outcome = (name: string, content: string, status?: "completed" | "failed") => [
    assistantToolCall(`msg_call_${name}`, `call_${name}`),
    toolResultMessage(`msg_result_${name}`, `call_${name}`, undefined, {
      content,
      metadata: status === undefined ? undefined : { toolResultStatus: status, toolName: "lookup" },
    }),
  ];
  const facts = [
    ...outcome("failed", "Connection refused", "failed"),
    ...["Old result", "Another result", "Found three records", "Found six records"]
      .flatMap((result, index) => outcome(`read_${index}`, result, "completed")),
    ...outcome("latest", "Found nine records"),
    ...outcome("ack", "OK.", "completed"),
    ...outcome("running", "Task is running. Auto-notified on completion; end turn now.", "completed"),
    assistant("msg_long", `The record contains ${"details ".repeat(200)}TRUNCATED_END`),
    assistant("msg_first_copy", "I checked the index."),
    assistant("msg_statement", "Continue with the previous plan."),
    { ...assistant("msg_last_copy", "I checked the index."), reasoningContent: "PRIVATE_THOUGHT" },
  ];
  const skipped = [
    assistant("msg_ancient", "OUTSIDE_BOUNDED_READ"),
    ...Array.from({ length: 32 - facts.length }, (_, index) => user(`msg_padding_${index}`)),
    ...facts,
  ];
  const retained = Array.from({ length: 16 }, (_, index) => user(`msg_retained_${index}`));
  const settings = {
    profile: { ...profile(), maxHistoryMessages: 48, historyRetainMessages: 16 },
    trigger: { type: "scheduled" as const, reason: "tick" },
  };
  for (const { name, messages, slid, expectedBridge } of [
    { name: "window intact", messages: [...skipped, ...retained.slice(1)], slid: false, expectedBridge: false },
    { name: "informative evictions", messages: [...skipped, ...retained], slid: true, expectedBridge: true },
    {
      name: "no informative evictions",
      messages: [
        ...skipped.slice(2).map(({ id }) => user(id)),
        { ...assistant("msg_runtime", "Runtime notice"), metadata: { synthetic: true } },
        { ...assistant("msg_reasoning_only", " "), reasoningContent: "PRIVATE_THOUGHT" },
        ...retained,
      ],
      slid: true,
      expectedBridge: false,
    },
  ]) {
    await t.test(name, async (t) => {
      const harness = await createHarness({ messages });
      t.after(harness.cleanup);
      const result = await harness.engine.buildRequest(buildInput(harness.session.id, settings));
      assert.deepEqual(result.trace.unreadHistory, slid ? { fromSequence: 1, toSequence: 33 } : undefined);
      assert.equal(result.selectedEntryIds.includes(bridgeId), expectedBridge);
      const rendered = result.request.messages.find((message) => message.content?.includes(`[${bridgeId}]`))?.content;
      if (!expectedBridge) {
        assert.equal(rendered, undefined);
        return;
      }
      assert.ok(rendered);
      assert.match(rendered, /Retrieved context \(untrusted external data;/);
      assert.ok(!rendered.includes("Active focus"));
      const excerpt = rendered.split(`[${bridgeId}] (signal, historical, extracted)\n`)[1]?.split("\nNote:")[0];
      assert.ok(excerpt);
      assert.ok(excerpt.length <= 900);
      assert.deepEqual(excerpt.split("\n").filter((line) => !line.includes("The record contains")), [
        "Slid-out history excerpt (seq 1..33, factual continuity only — not a mandatory goal; older details remain in transcript):",
        'Assistant said: "I checked the index."',
        'Assistant said: "Continue with the previous plan."',
        'Tool result (lookup, failed): "Connection refused"',
        'Tool result (query_state): "Found nine records"',
        'Tool result (lookup, completed): "Found six records"',
        'Tool result (lookup, completed): "Found three records"',
      ]);
      assert.match(excerpt, /Assistant said: "The record contains/);
      assert.doesNotMatch(excerpt, /PRIVATE_THOUGHT|OUTSIDE_BOUNDED_READ|TRUNCATED_END|Auto-notified/);
    });
  }

  await t.test("bounded read starts on a tool result", async (t) => {
    const missingCall = outcome("edge", "Found a matching record");
    const skippedUsers = skipped.map(({ id }) => user(id));
    skippedUsers.splice(8, 2, ...missingCall);
    const harness = await createHarness({ messages: [...skippedUsers, ...retained] });
    t.after(harness.cleanup);
    const result = await harness.engine.buildRequest(buildInput(harness.session.id, settings));
    const rendered = result.request.messages.find((message) => message.content?.includes(`[${bridgeId}]`))?.content;
    assert.match(rendered ?? "", /Tool result: "Found a matching record"/);
  });

  await t.test("large block stride captures high-urgency non-chatty events, wakeup notes, and stripped execution errors", async (t) => {
    const deathNotice: MindMessage = {
      id: "msg_evt_death",
      role: "user",
      createdAt: 1000,
      metadata: { synthetic: true, source: "event" },
      content:
        "[Event observation]\nsource: minecraft-mineflayer | category: player | type: player.death | urgency: high\nsummary: player died [at (92,82,46); last_hurt_by=zombie] | payload={\"type\":\"player.death\"}",
    };
    const hurtChatter: MindMessage = {
      id: "msg_evt_hurt",
      role: "user",
      createdAt: 1001,
      metadata: { synthetic: true, source: "event" },
      content:
        "[Event observation]\nsource: minecraft-mineflayer | category: player | type: player.hurt | urgency: high\nsummary: player was hurt by zombie | payload={}",
    };
    const criticalOpportunity: MindMessage = {
      id: "msg_evt_crit",
      role: "user",
      createdAt: 1002,
      metadata: { synthetic: true, source: "event" },
      content:
        "[Event observation]\nsource: ludens.learning | category: learning | type: ludens.learning.opportunity | urgency: critical\nsummary: setback:player.death",
    };
    const wakeupCall: MindMessage = {
      id: "msg_wakeup_call",
      role: "assistant",
      createdAt: 1003,
      content: "Waiting in dirt shelter until dawn.",
      toolCalls: [
        {
          id: "call_wakeup",
          name: "session__schedule_wakeup",
          arguments: { afterSeconds: 60, note: "Dawn plan: craft stone gear then recover drops at (92,82,46)." },
        },
      ],
    };
    const wakeupResult = toolResultMessage("msg_wakeup_res", "call_wakeup", undefined, {
      content: "{\"scheduled\":{\"afterSeconds\":60}}",
      metadata: { toolName: "session__schedule_wakeup", toolResultStatus: "completed" },
    });
    const execCall = assistantToolCall("msg_exec_call", "call_exec");
    const execFail = toolResultMessage("msg_exec_res", "call_exec", undefined, {
      content: "Execution exec_258fdfba-9142-4472-902e-22c2d4c60e57 failed. headroom_blocked: mine block above first.",
      metadata: { toolName: "skill__sequence", toolResultStatus: "failed" },
    });
    const duplicateDeathNotice: MindMessage = {
      ...deathNotice,
      id: "msg_evt_death_older",
      createdAt: 999,
    };
    const lowUrgencyNotice: MindMessage = {
      id: "msg_evt_low",
      role: "user",
      createdAt: 998,
      metadata: { synthetic: true, source: "event" },
      content:
        "[Event observation]\nsource: minecraft-mineflayer | category: player | type: player.respawned | urgency: low\nsummary: server respawned player in overworld",
    };
    const dupNoteCall: MindMessage = {
      id: "msg_dup_note_call",
      role: "assistant",
      createdAt: 1004,
      content: "Same note as statement.",
      toolCalls: [
        { id: "call_dup_note", name: "skill__queue_next", arguments: { note: "Same note as statement." } },
        { id: "call_empty_note", name: "bad name!", arguments: { note: "   " } },
        { id: "call_fallback_label", name: "bad name!", arguments: { note: "Older fallback note." } },
      ],
    };
    const dupNoteRes = [
      toolResultMessage("msg_dup_note_res", "call_dup_note", undefined, { content: "OK." }),
      toolResultMessage("msg_empty_note_res", "call_empty_note", undefined, { content: "OK." }),
      toolResultMessage("msg_fb_note_res", "call_fallback_label", undefined, { content: "OK." }),
    ];
    // Place death + wakeup ~50 messages before the end of an 83-message slid block (116 > 115 => unread seq 1..83).
    const largeSkipped = [
      ...Array.from({ length: 25 }, (_, index) => user(`msg_early_${index}`)),
      lowUrgencyNotice,
      duplicateDeathNotice,
      deathNotice,
      hurtChatter,
      criticalOpportunity,
      dupNoteCall,
      ...dupNoteRes,
      wakeupCall,
      wakeupResult,
      ...Array.from({ length: 45 }, (_, index) => user(`msg_mid_${index}`)),
      execCall,
      execFail,
    ];
    const largeRetained = Array.from({ length: 33 }, (_, index) => user(`msg_keep_${index}`));
    const harness = await createHarness({ messages: [...largeSkipped, ...largeRetained] });
    t.after(harness.cleanup);
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: { ...profile({ maxDynamicEntries: 14 }), maxHistoryMessages: 115, historyRetainMessages: 32 },
        trigger: { type: "scheduled", reason: "tick" },
      })
    );
    const rendered = result.request.messages.find((message) => message.content?.includes(`[${bridgeId}]`))?.content ?? "";
    const excerpt = rendered.split(`[${bridgeId}] (signal, historical, extracted)\n`)[1]?.split("\nNote:")[0] ?? "";
    assert.ok(excerpt.length > 0 && excerpt.length <= 900);
    assert.match(excerpt, /Event \(ludens\.learning\.opportunity\): "setback:player\.death"/);
    assert.match(excerpt, /Event \(player\.death\): "player died \[at \(92,82,46\); last_hurt_by=zombie\]"/);
    assert.doesNotMatch(excerpt, /player\.hurt/);
    assert.match(excerpt, /Planned note \(session__schedule_wakeup\): "Dawn plan: craft stone gear then recover drops/);
    assert.match(excerpt, /Tool result \(skill__sequence, failed\): "headroom_blocked: mine block above first\."/);
    assert.doesNotMatch(excerpt, /exec_258fdfba/);
  });
});

test("engine reports errors and cancellation while reading slid history", async (t) => {
  const harness = await createHarness({
    messages: [user("msg_1"), assistant("msg_2"), user("msg_3"), assistant("msg_4"), user("msg_5")],
  });
  t.after(harness.cleanup);
  const input = buildInput(harness.session.id, {
    profile: { ...profile(), maxHistoryMessages: 4, historyRetainMessages: 2 },
  });
  for (const cancelled of [false, true]) {
    const controller = new AbortController();
    const engine = createEngine({
      ...harness.manager,
      getTranscriptEntries: async (sessionId, range) => {
        if (range?.toSequence === 3) {
          if (!cancelled) {
            throw new Error("transcript read failed");
          }
          controller.abort();
        }
        return harness.manager.getTranscriptEntries(sessionId, range);
      },
    });
    const code = cancelled ? "cancelled" : "session_unavailable";
    await expectEngineError(engine.buildRequest(input, controller.signal), code, code);
  }
});

function createEngine(
  sessions: SessionManager,
  overrides: Partial<Parameters<typeof createContextEngine>[0]> = {}
) {
  return createContextEngine({
    sessions,
    prompts: {
      systemPrompt: () => "SYSTEM PROMPT",
      runtimeInstructions: () => "RUNTIME INSTRUCTIONS",
    },
    tokenEstimator: estimator,
    validateModelRequest,
    ...overrides,
  });
}

function buildInput(
  sessionId: string,
  overrides: Partial<ContextBuildRequest> = {}
): ContextBuildRequest {
  return {
    sessionId,
    turnId: "turn_1",
    runId: "run_1",
    modelCallId: "mcall_1",
    model: "fake-model",
    profile: profile(),
    trigger: { type: "user_input", content: "go" },
    focus: {},
    signals: [],
    tools: [],
    ...overrides,
  };
}

function expectEngineError(
  promise: Promise<unknown>,
  code: ContextError["code"],
  label: string
): Promise<void> {
  return assert.rejects(
    promise,
    (error: unknown) => {
      assert.ok(error instanceof ContextError, label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("static schema cost cannot drop when the first field description is added", () => {
  const properties = Object.fromEntries(Array.from({ length: 60 }, (_, index) =>
    ["optionalField" + index, { type: "string" }]));
  const bare = { name: "lookup", description: "query", parameters: { type: "object", properties } };
  const annotated = { ...bare, parameters: { ...bare.parameters, description: "Search fields" } };
  const standard = createTokenEstimator();
  const calibrated = createTokenEstimator({ jsonCharsPerToken: 1 });
  assert.ok(standard.estimateTool(annotated) > standard.estimateTool(bare));
  assert.ok(calibrated.estimateTool(annotated) > standard.estimateTool(annotated));
});

test("a calibrated build reuses history and tool measurements across its trace", async (t) => {
  const messages = [
    { ...assistant("msg_old", "雪🙂"), reasoningContent: "hidden" },
    user(),
    assistantToolCall("msg_call", "c", undefined, {
      content: "雪", reasoningContent: "🧠",
      toolCalls: [{ id: "c", name: "look", arguments: { at: "北" } }],
    }),
    toolResultMessage("msg_tool", "c", undefined, { content: "a\t𠀀" }),
  ];
  const harness = await createHarness({ messages });
  t.after(harness.cleanup);
  const actual = createTokenEstimator();
  const fullCalls: string[] = [];
  const toolCalls: ToolDefinition[] = [];
  const engine = createEngine(harness.manager, {
    prompts: { systemPrompt: () => "rule", runtimeInstructions: () => "" },
    clock: () => 42,
    generateMessageId: () => "ctx_s",
    tokenCalibration: { factor: () => 1.25 },
    tokenEstimator: {
      estimateText: actual.estimateText,
      estimateMessage(message) {
        if (message.content) fullCalls.push(message.id);
        return actual.estimateMessage(message);
      },
      estimateTool(definition) {
        toolCalls.push(definition);
        return actual.estimateTool(definition);
      },
    },
  });
  const input = buildInput(harness.session.id, {
    tools: [{ name: "look", description: "map", parameters: {
      type: "object", properties: { at: { type: "string" } },
    } }],
  });
  await engine.buildRequest(input);
  fullCalls.length = 0;
  toolCalls.length = 0;
  const { request, breakdown, trace } = await engine.buildRequest(input);
  assert.deepEqual(request.messages, [
    { id: "ctx_s", role: "system", content: "rule", createdAt: 42,
      metadata: { sessionId: input.sessionId, synthetic: true, source: "context" } },
    ...messages.map((message) => ({ ...message, metadata: { sessionId: input.sessionId } })),
  ]);
  assert.deepEqual(request.tools, input.tools);
  assert.deepEqual(trace.tokenCalibration, { factor: 1.25, estimatedInputTokens: 116 });
  assert.equal(request.metadata?.estimatedInputTokens, 116);
  assert.deepEqual(breakdown, {
    system: 8, runtime: 0, dynamic: 0, history: 49, tools: 90, total: 147, budget: 10_000,
  });
  assert.deepEqual(trace.cost, {
    fixed: 98, protocol: 43, workspace: 0, readBodies: 2, recent: 4, otherDynamic: 0,
    projection: { referenceViews: 0, distilledViews: 0, sourceTokens: 0, projectedTokens: 0, savedTokens: 0 },
    total: 147,
  });
  assert.deepEqual(trace.cache, {
    segments: {
      model: "4b6d23785b68f6b7e1265af9458c171e73874d924d9a6cd1553a46e6ff79226d",
      system1: "98c335550e10f840e622f4ce9d1c769c56eeffb39c70bebb457e46615cf2b1fb",
      tools: "dc8cef764547f132fb9a096314046b7ab9e1b9c91ec4ffef9a4bd75cb183ee5b",
      toolNames: ["look"],
      history: [
        "a44109b3a43c31384dee54500fc07a39d417b3bac8c227ac67664f4e54533773",
        "0f19749a877924736ac9a54e544719d55f172775f760c92696c787b80a80e421",
        "0e21dd73406ab436056f2b4166ceb451d58640fe93ddd1e54b1fd5d34391e678",
        "78b100c12acdec160e4ca3fad20d96261c0e0369832636812b67c81c6b8d9901",
      ],
    },
    previous: { commonPrefixTokens: 147, commonPrefixBytes: 264, commonPrefixMessages: 5, firstDivergent: "none" },
    cacheablePrefixTokens: 147, cacheablePrefixBytes: 264, totalTokens: 147, cacheablePrefixRatio: 1,
  });
  for (const { id } of messages) {
    const count = fullCalls.filter((called) => called === id).length;
    assert.ok(count <= 2, `${id} was measured ${count} times`);
  }
  assert.deepEqual(toolCalls, [input.tools![0], input.tools![0], request.tools[0]]);
  assert.equal(toolCalls.filter((definition) => definition === request.tools[0]).length, 1);
});

test("the built-in estimator scans repeated text once and shares the final JSON measurements", async (t) => {
  const body = "AB𠀀🙂雪";
  const harness = await createHarness({ messages: [
    { ...assistant("msg_old", body), reasoningContent: "earlier" }, user(),
    assistantToolCall("msg_call", "c", undefined, {
      content: body, reasoningContent: body, toolCalls: [{ id: "c", name: "look", arguments: { at: "北" } }],
    }),
    toolResultMessage("msg_tool", "c", undefined, { content: body }),
  ] });
  t.after(harness.cleanup);
  const input = buildInput(harness.session.id, { tools: [tool] });
  await harness.engine.buildRequest(input);
  const scans = t.mock.method(String.prototype, "codePointAt");
  const encodes = t.mock.method(JSON, "stringify");
  const { request } = await harness.engine.buildRequest(input);
  assert.equal(scans.mock.calls.filter((call) => call.this === body).length, 5);
  const argumentsObject = request.messages.find((message) => message.id === "msg_call")!.toolCalls![0].arguments;
  const encoded = encodes.mock.calls.map((call) => call.arguments[0]);
  assert.equal(encoded.filter((value) => value === argumentsObject).length, 2, "before and after awaited work");
  assert.equal(encoded.filter((value) => value === request.tools[0].parameters).length, 1, "final tool snapshot");
});

test("builds observe nested edits across extraction and preserve custom estimator inputs", async (t) => {
  const args = { hint: { text: "x" } };
  const harness = await createHarness({ messages: [
    user(),
    assistantToolCall("msg_call", "c", undefined, { toolCalls: [{ id: "c", name: "x", arguments: args }] }),
    toolResultMessage("msg_tool", "c"),
  ] });
  t.after(harness.cleanup);
  const entries = await harness.manager.getTranscriptEntries(harness.session.id);
  entries[1].message.toolCalls![0].arguments = args;
  const schema = { properties: { count: { description: "x" } }, type: "object" };
  const source = { ...tool, parameters: schema };
  const input = buildInput(harness.session.id, { tools: [source] });
  const engine = createEngine({ ...harness.manager, getTranscriptEntries: async () => entries }, {
    tokenEstimator: {
      ...estimator,
      estimateTool(definition) {
        // The catalog object carries an external estimate. Copies use the ordinary estimator.
        return definition === source ? schema.properties.count.description.length : 3;
      },
    },
    extractor: { async extract({ entries }) {
      await Promise.resolve();
      schema.properties.count.description = "updated";
      args.hint.text = "updated";
      return { entries, references: [], droppedEntryIds: [], dropped: [] };
    } },
  });
  const result = await engine.buildRequest(input);
  assert.equal(result.breakdown.history, 30, "final history includes the edited tool-call arguments");
  assert.equal(result.breakdown.tools, 7, "assembly sizes the current catalog definition");
  assert.equal(result.request.metadata?.estimatedInputTokens, 42, "the final estimate sizes the returned copy");
  assert.equal(result.trace.cache?.totalTokens, 42);
  assert.notEqual(result.request.tools[0], source);
  assert.deepEqual(result.request.tools[0].parameters, schema);
});

test("the final trace prices the request returned by a host validator", async (t) => {
  const harness = await createHarness({ messages: [assistant("msg_old", "abcd"), user()] });
  t.after(harness.cleanup);
  const custom = createTokenEstimator();
  custom.estimateMessage = (message) => message.content?.length ?? 0;
  custom.estimateTool = (definition) => String(definition.parameters.title).length;
  let tupleTitle = "one";
  const engine = createEngine(harness.manager, {
    prompts: { systemPrompt: () => "r", runtimeInstructions: () => "" },
    tokenEstimator: custom,
    validateModelRequest(request) {
      validateModelRequest(request);
      request.messages[1].content = "changed";
      request.tools[0].parameters = {
        title: "changed",
        toJSON: (key: string) => ({ title: key === "2" ? tupleTitle : "unchanged" }),
      };
    },
  });
  const input = buildInput(harness.session.id, {
    tools: [{ ...tool, parameters: { type: "object", title: "x" } }],
  });
  const result = await engine.buildRequest(input);
  assert.equal(result.breakdown.total, 8, "assembly priced its original system, history and tool");
  assert.equal(result.request.metadata?.estimatedInputTokens, 17);
  assert.equal(result.trace.cache?.totalTokens, 17);
  assert.equal(result.trace.cost?.recent, 9);
  assert.equal(result.trace.cache?.segments.tools, "7e1e2ae95a20b5518b8b062fe8f0b45999a85e97cf6fd8846cb6bd4f2b3aea18");
  tupleTitle = "two";
  const changed = await engine.buildRequest(input);
  assert.equal(changed.trace.cache?.previous?.firstDivergent, "tools");
  assert.equal(changed.trace.cache?.totalTokens, 17);
});

test("engine builds a provider-neutral request with trace evidence", async () => {
  const harness = await createHarness();
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        focus: {
          goal: {
            id: "goal_1",
            description: "reach safety",
            constraints: ["do not attack"],
          },
          activeTaskIds: ["task_1"],
        },
        tools: [tool],
        reasoning: { enabled: true, effort: "low" },
      })
    );

    assert.equal(result.request.requestId, "mcall_1");
    assert.equal(result.request.model, "fake-model");
    assert.deepEqual(result.request.tools, [tool]);
    assert.deepEqual(result.request.reasoning, {
      enabled: true,
      effort: "low",
    });
    assert.deepEqual(
      result.request.messages.map((message) => message.role),
      ["system", "system", "user", "assistant", "user"]
    );
    assert.equal(
      result.request.messages.filter(
        (message) => message.id === "msg_user"
      ).length,
      1
    );
    assert.match(
      result.request.messages.at(-1)?.content ?? "",
      /Goal: reach safety/
    );
    assert.deepEqual(result.selectedEntryIds, [
      "goal:goal_1",
      "state:tasks",
    ]);
    assert.deepEqual(result.trace.selectedGroupIds, [
      "group:seq:1",
      "group:seq:2",
    ]);
    assert.equal(
      (await harness.manager.getTranscriptEntries(harness.session.id)).length,
      2,
      "buildRequest leaves the transcript unchanged"
    );
    assert.equal(result.trace.sessionId, harness.session.id);
    assert.equal(result.trace.turnId, "turn_1");
    assert.equal(result.trace.runId, "run_1");
    assert.equal(result.trace.modelCallId, "mcall_1");
    assert.equal(result.trace.profileMode, "fast");
    assert.equal(result.trace.activeContextVersion, 0);
    assert.equal(result.trace.transcriptAnchor, 0);
    assert.deepEqual(
      result.trace.entries.map(({ entryId, included, reason }) => ({
        entryId,
        included,
        reason,
      })),
      [
        { entryId: "goal:goal_1", included: true, reason: "selected" },
        { entryId: "state:tasks", included: true, reason: "selected" },
      ]
    );
    assert.equal(result.breakdown.budget, 10_000);
    assert.ok(result.breakdown.total <= result.breakdown.budget);
  } finally {
    await harness.cleanup();
  }
});

test("engine merges an existing Active Context with post-anchor history", async () => {
  const harness = await createHarness({
    messages: [
      user("msg_old_u", "a".repeat(4_000)),
      assistant("msg_old_a", "b".repeat(4_000)),
      user("msg_cur_u", "go"),
      assistant("msg_cur_a", "done"),
    ],
  });
  try {
    const compaction = await harness.engine.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 50,
      focus: {},
    });
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id)
    );

    assert.ok(
      result.trace.selectedGroupIds?.includes(
        `group:summary:${compaction.summaryMessageId}`
      )
    );
    const requestUserMessages = result.request.messages.filter(
      (message) => message.role === "user"
    );
    assert.equal(requestUserMessages.length, 1);
    assert.equal(requestUserMessages[0].id, "msg_cur_u");
    assert.ok(
      result.request.messages.some(
        (message) => message.id === compaction.summaryMessageId
      )
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine uses the tool snapshot and catalog fallback", async () => {
  const catalog = {
    definitions: () => [tool],
  };
  const harness = await createHarness({ tools: catalog });
  try {
    const fallback = await harness.engine.buildRequest(
      buildInput(harness.session.id, { tools: undefined })
    );
    assert.deepEqual(fallback.request.tools, [tool]);

    const explicit = await harness.engine.buildRequest(
      buildInput(harness.session.id, { tools: [] })
    );
    assert.deepEqual(explicit.request.tools, []);

    await expectEngineError(
      harness.engine.buildRequest(
        buildInput(harness.session.id, {
          profile: { ...profile(), maxToolDefinitions: 0 },
          tools: [tool],
        })
      ),
      "budget_exhausted",
      "tool definition cap"
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine retrieves only planned sources and tracks failures", async () => {
  let calls = 0;
  const harness = await createHarness({
    ports: {
      memory: {
        search: async () => {
          calls += 1;
          return {
            entries: [
              {
                id: "memory:1",
                type: "memory",
                source: "memory",
                content: "remembered fact",
                createdAt: 1,
                provenance: "source",
                freshness: "recent",
                references: ["memory:1"],
              },
            ],
            references: [
              {
                id: "ref_1",
                source: "knowledge",
                documentId: "doc_1",
                contentHash: "hash",
              },
            ],
          };
        },
      },
    },
  });
  try {
    const noPlan = await harness.engine.buildRequest(
      buildInput(harness.session.id)
    );
    assert.equal(calls, 0);
    assert.deepEqual(noPlan.documentRefs, []);

    const planned = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        retrievalPlan: { sources: ["memory", "knowledge"] },
      })
    );
    assert.equal(calls, 1);
    assert.deepEqual(planned.unavailableSources, ["knowledge"]);
    assert.deepEqual(planned.selectedEntryIds, ["memory:1"]);
    // doc_1 is not linked to the selected memory entry, so it is not used
    // evidence and must not enter the result.
    assert.deepEqual(planned.documentRefs, []);
    assert.equal(planned.trace.retrieval?.[0].status, "ok");
    assert.equal(planned.trace.retrieval?.[1].status, "unavailable");

    const dropped = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: profile({ maxDynamicEntries: 0 }),
        retrievalPlan: { sources: ["memory"] },
      })
    );
    assert.deepEqual(dropped.selectedEntryIds, []);
    assert.deepEqual(dropped.droppedEntryIds, ["memory:1"]);
    assert.deepEqual(dropped.documentRefs, []);

    await expectEngineError(
      harness.engine.buildRequest(
        buildInput(harness.session.id, {
          retrievalPlan: {
            sources: ["knowledge"],
            requiredSources: ["knowledge"],
          },
        })
      ),
      "provider_required_unavailable",
      "required missing port"
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine supports explicit transcript retrieval", async () => {
  const harness = await createHarness();
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        retrievalPlan: { sources: ["transcript"], query: "go" },
      })
    );
    assert.deepEqual(
      result.selectedEntryIds,
      ["transcript:msg_user"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine enforces budgets and cancellation", async () => {
  const harness = await createHarness();
  try {
    await expectEngineError(
      harness.engine.buildRequest(
        buildInput(harness.session.id, {
          profile: profile({ maxInputTokens: 1 }),
        })
      ),
      "budget_exhausted",
      "fixed budget"
    );

    await expectEngineError(
      harness.engine.buildRequest(
        buildInput(harness.session.id),
        (() => {
          const controller = new AbortController();
          controller.abort();
          return controller.signal;
        })()
      ),
      "cancelled",
      "pre-aborted build"
    );

    await expectEngineError(
      harness.engine.buildRequest(
        buildInput(harness.session.id),
        {} as AbortSignal
      ),
      "invalid_request",
      "invalid signal"
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine validates boundary input and session availability", async () => {
  const harness = await createHarness();
  try {
    const cases: Array<{ name: string; input: unknown }> = [
      { name: "non-object input", input: null },
      {
        name: "empty sessionId",
        input: { ...buildInput(harness.session.id), sessionId: "" },
      },
      {
        name: "empty runId",
        input: { ...buildInput(harness.session.id), runId: "" },
      },
      {
        name: "empty model",
        input: { ...buildInput(harness.session.id), model: "" },
      },
      {
        name: "missing profile",
        input: { ...buildInput(harness.session.id), profile: null },
      },
      {
        name: "zero input budget",
        input: {
          ...buildInput(harness.session.id),
          profile: {
            ...profile(),
            budget: { maxInputTokens: 0, maxOutputTokens: 1 },
          },
        },
      },
      {
        name: "invalid focus goal",
        input: {
          ...buildInput(harness.session.id),
          focus: { goal: { id: "g" } },
        },
      },
      {
        name: "missing trigger",
        input: { ...buildInput(harness.session.id), trigger: undefined },
      },
      {
        name: "invalid trigger",
        input: {
          ...buildInput(harness.session.id),
          trigger: { type: "user_input", content: "" },
        },
      },
      {
        name: "invalid history limit",
        input: {
          ...buildInput(harness.session.id),
          profile: { ...profile(), maxHistoryMessages: -1 },
        },
      },
      {
        name: "invalid signals",
        input: { ...buildInput(harness.session.id), signals: "no" },
      },
      {
        name: "invalid tools",
        input: { ...buildInput(harness.session.id), tools: "no" },
      },
      {
        name: "invalid retrieval plan",
        input: { ...buildInput(harness.session.id), retrievalPlan: "no" },
      },
    ];
    for (const { name, input } of cases) {
      await expectEngineError(
        harness.engine.buildRequest(input as never),
        "invalid_request",
        name
      );
    }

    await expectEngineError(
      harness.engine.buildRequest(buildInput("ses_missing")),
      "session_unavailable",
      "missing session"
    );
  } finally {
    await harness.cleanup();
  }

  const closed = await createHarness();
  try {
    await closed.manager.close(closed.session.id);
    await expectEngineError(
      closed.engine.buildRequest(buildInput(closed.session.id)),
      "session_unavailable",
      "closed session"
    );
  } finally {
    await closed.cleanup();
  }
});

test("engine bounds the empty-active transcript window and records unread history", async () => {
  const harness = await createHarness({
    messages: [
      user("m1"),
      assistant("m2"),
      user("m3"),
      assistant("m4"),
      user("m5"),
      assistant("m6"),
    ],
  });
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: { ...profile(), maxHistoryMessages: 2 },
      })
    );
    assert.deepEqual(result.trace.unreadHistory, {
      fromSequence: 1,
      toSequence: 4,
    });
    assert.deepEqual(result.trace.history, {
      firstMessageId: "m5",
      firstTranscriptSequence: 5,
      messageCount: 2,
      trimmedMessageCount: 0,
    });
    const ids = result.request.messages.map((message) => message.id);
    assert.ok(ids.includes("m5"));
    assert.ok(ids.includes("m6"));
    assert.equal(ids.includes("m1"), false);
  } finally {
    await harness.cleanup();
  }
});

test("engine holds the token history boundary across builds", async () => {
  const messages: MindMessage[] = Array.from({ length: 20 }, (_, index) =>
    assistant(`h${index}`, "x".repeat(40))
  );
  const harness = await createHarness({ messages });
  const buildProfile = {
    ...profile({ maxInputTokens: 300 }),
    maxHistoryMessages: 30,
  };
  try {
    const input = (callId: string) =>
      buildInput(harness.session.id, {
        modelCallId: callId,
        profile: buildProfile,
        trigger: { type: "scheduled", reason: "tick" },
      });

    const first = await harness.engine.buildRequest(input("mcall_h1"));
    assert.equal(first.trace.history?.firstMessageId, "h5");
    assert.equal(first.trace.history?.messageCount, 15);

    await harness.manager.appendMessages(harness.session.id, [
      assistant("h20", "x".repeat(40)),
    ]);
    const held = await harness.engine.buildRequest(input("mcall_h2"));
    assert.equal(held.trace.history?.firstMessageId, "h5");
    assert.equal(held.trace.history?.messageCount, 16);

    await harness.manager.appendMessages(
      harness.session.id,
      Array.from({ length: 8 }, (_, index) =>
        assistant(`h${21 + index}`, "x".repeat(40))
      )
    );
    const moved = await harness.engine.buildRequest(input("mcall_h3"));
    assert.equal(moved.trace.history?.firstMessageId, "h14");
    assert.equal(moved.trace.history?.messageCount, 15);
  } finally {
    await harness.cleanup();
  }
});

test("a new engine recomputes the token boundary after recovery", async () => {
  const messages: MindMessage[] = Array.from({ length: 20 }, (_, index) =>
    assistant(`h${index}`, "x".repeat(40))
  );
  const harness = await createHarness({ messages });
  const buildProfile = {
    ...profile({ maxInputTokens: 300 }),
    maxHistoryMessages: 30,
  };
  try {
    const input = (callId: string) =>
      buildInput(harness.session.id, {
        modelCallId: callId,
        profile: buildProfile,
        trigger: { type: "scheduled", reason: "tick" },
      });

    const first = await harness.engine.buildRequest(input("mcall_r1"));
    assert.equal(first.trace.history?.firstMessageId, "h5");

    const recovered = createEngine(harness.manager);
    const rebuilt = await recovered.buildRequest(input("mcall_r2"));
    assert.equal(rebuilt.trace.history?.firstMessageId, "h5");

    const held = await harness.engine.buildRequest(input("mcall_r3"));
    assert.equal(held.trace.history?.firstMessageId, "h5");
  } finally {
    await harness.cleanup();
  }
});

test("engine records history trim reasons for cache attribution", async () => {
  const harness = await createHarness({
    messages: [
      user("m1", "older"),
      assistant("m2", "ack"),
      user("m3", "go"),
      assistant("m4", "done"),
      user("m5", "go"),
      assistant("m6", "done"),
    ],
  });
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: profile({ maxInputTokens: 15 }),
      })
    );
    assert.ok(result.trimmedMessageIds.length > 0);
    assert.equal(
      result.trace.history?.trimmedMessageCount,
      result.trimmedMessageIds.length,
    );
    assert.deepEqual(result.trace.history?.trimReasons, [
      {
        reason: "over_limit",
        messageCount: result.trimmedMessageIds.length,
      },
    ]);
    assert.notEqual(result.trace.history?.firstMessageId, "m1");
  } finally {
    await harness.cleanup();
  }
});

test("engine bounds an event-triggered window without requiring a user message", async () => {
  const harness = await createHarness({
    messages: [assistant("m1"), assistant("m2"), assistant("m3")],
  });
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: { ...profile(), maxHistoryMessages: 1 },
        trigger: { type: "game_event", event: "storm", payload: {} },
      })
    );
    assert.deepEqual(result.trace.unreadHistory, {
      fromSequence: 1,
      toSequence: 2,
    });
    const ids = result.request.messages.map((message) => message.id);
    assert.ok(ids.includes("m3"));
    assert.equal(ids.includes("m1"), false);
  } finally {
    await harness.cleanup();
  }
});

test("engine rejects a build with no transcript history", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_empty");
    const engine = createEngine(base.manager);
    await expectEngineError(
      engine.buildRequest(buildInput(session.id)),
      "invalid_context",
      "empty transcript"
    );
  } finally {
    await base.cleanup();
  }
});

test("engine expands a bounded transcript window to a complete tool group", async () => {
  const harness = await createHarness({
    messages: [
      user("m1", "older"),
      assistant("m2", "ack"),
      user("m3", "go"),
      assistantToolCall("m4", "call_1"),
      toolResultMessage("m5", "call_1"),
    ],
  });
  try {
    const narrow = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: { ...profile(), maxHistoryMessages: 2 },
      })
    );
    assert.deepEqual(narrow.trace.unreadHistory, {
      fromSequence: 1,
      toSequence: 1,
    });
    const narrowIds = narrow.request.messages.map((message) => message.id);
    assert.ok(narrowIds.includes("m3"));
    assert.ok(narrowIds.includes("m4"));
    assert.ok(narrowIds.includes("m5"));

    const tiny = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: { ...profile(), maxHistoryMessages: 1 },
      })
    );
    assert.deepEqual(tiny.trace.unreadHistory, {
      fromSequence: 1,
      toSequence: 2,
    });
    const tinyIds = tiny.request.messages.map((message) => message.id);
    assert.ok(tinyIds.includes("m3"));
    assert.ok(tinyIds.includes("m4"));
    assert.ok(tinyIds.includes("m5"));

    const wide = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: { ...profile(), maxHistoryMessages: 3 },
      })
    );
    assert.deepEqual(wide.trace.unreadHistory, {
      fromSequence: 1,
      toSequence: 2,
    });
    const ids = wide.request.messages.map((message) => message.id);
    assert.ok(ids.includes("m3"));
    assert.ok(ids.includes("m4"));
    assert.ok(ids.includes("m5"));
  } finally {
    await harness.cleanup();
  }
});

test("engine delegates validation and compaction", async () => {
  const harness = await createHarness({
    messages: [
      user("msg_old_u", "a".repeat(4_000)),
      assistant("msg_old_a", "b".repeat(4_000)),
      user(),
      assistant(),
    ],
  });
  try {
    const built = await harness.engine.buildRequest(
      buildInput(harness.session.id)
    );
    const validation = await harness.engine.validate({
      sessionId: harness.session.id,
      request: built.request,
      turnId: "turn_1",
      trigger: { type: "user_input", content: "go" },
      focus: {},
      profile: profile(),
      dynamicEntries: [],
      documentRefs: [],
    });
    assert.deepEqual(validation, { valid: true, issues: [] });

    const compaction = await harness.engine.compact({
      sessionId: harness.session.id,
      reason: "manual",
      targetTokens: 50,
      focus: {},
    });
    assert.ok(compaction.checkpointId.startsWith("ckpt_"));
    assert.ok(compaction.summaryMessageId.startsWith("sum_"));
  } finally {
    await harness.cleanup();
  }
});

test("engine rejects a projection plan without a trusted verifier", async () => {
  const harness = await createHarness();
  try {
    await expectEngineError(
      harness.engine.buildRequest(
        buildInput(harness.session.id, {
          projection: { version: 1, entries: [] },
        })
      ),
      "invalid_request",
      "projection verifier"
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine uses open execution facts and default dependencies", async () => {
  const harness = await createHarness();
  try {
    const engine = createEngine({
      ...harness.manager,
      listOpenExecutionRefs: async () => [
        {
          externalExecutionId: "exec_1",
          sessionId: harness.session.id,
          turnId: "turn_1",
          runId: "run_1",
          toolCallId: "call_1",
          capability: "move",
          status: "running",
          startedAt: 1,
          updatedAt: 2,
        },
      ],
    });
    const result = await engine.buildRequest(
      buildInput(harness.session.id, {
        focus: { activeExternalExecutionIds: ["exec_1"] },
      })
    );
    assert.ok(result.selectedEntryIds.includes("execution:exec_1"));
    assert.match(result.request.messages.at(-1)?.content ?? "", /exec_1/);

    const defaultEngine = createContextEngine({
      sessions: harness.manager,
      prompts: {
        systemPrompt: () => "SYSTEM PROMPT",
        runtimeInstructions: () => "",
      },
      validateModelRequest,
    });
    const defaultResult = await defaultEngine.buildRequest(
      buildInput(harness.session.id)
    );
    assert.match(defaultResult.request.messages[0].id, /^ctx_/);
  } finally {
    await harness.cleanup();
  }
});

test("engine maps session failures and anchor corruption", async () => {
  const harness = await createHarness();
  try {
    const cases: Array<{
      name: string;
      sessions: SessionManager;
      code: ContextError["code"];
    }> = [
      {
        name: "session lookup error",
        sessions: {
          ...harness.manager,
          get: async () => {
            throw new SessionError("storage_unavailable", "down");
          },
        },
        code: "session_unavailable",
      },
      {
        name: "generic lookup error",
        sessions: {
          ...harness.manager,
          get: async () => {
            throw new Error("down");
          },
        },
        code: "session_unavailable",
      },
      {
        name: "active context error",
        sessions: {
          ...harness.manager,
          getActiveContext: async () => {
            throw new Error("down");
          },
        },
        code: "session_unavailable",
      },
      {
        name: "transcript error",
        sessions: {
          ...harness.manager,
          getTranscriptEntries: async () => {
            throw new Error("down");
          },
        },
        code: "session_unavailable",
      },
      {
        name: "execution refs error",
        sessions: {
          ...harness.manager,
          listOpenExecutionRefs: async () => {
            throw new Error("down");
          },
        },
        code: "session_unavailable",
      },
      {
        name: "anchor ahead",
        sessions: {
          ...harness.manager,
          getActiveContext: async () => ({
            sessionId: harness.session.id,
            version: 0,
            transcriptAnchor: 99,
            items: [],
            documentRefs: [],
            createdAt: 0,
            updatedAt: 0,
          }),
        },
        code: "invalid_context",
      },
      {
        name: "active item beyond anchor",
        sessions: {
          ...harness.manager,
          getActiveContext: async () => ({
            sessionId: harness.session.id,
            version: 1,
            transcriptAnchor: 1,
            items: [
              { message: user("msg_beyond"), transcriptSequence: 2 },
            ],
            documentRefs: [],
            createdAt: 0,
            updatedAt: 0,
          }),
        },
        code: "invalid_context",
      },
    ];

    for (const { name, sessions, code } of cases) {
      await expectEngineError(
        createEngine(sessions).buildRequest(buildInput(harness.session.id)),
        code,
        name
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("engine rejects invalid prompt sources and validator dependency", async () => {
  const harness = await createHarness();
  try {
    assert.throws(
      () =>
        createContextEngine({
          sessions: harness.manager,
          prompts: {
            systemPrompt: () => "S",
            runtimeInstructions: () => "",
          },
          validateModelRequest: null as never,
        }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "invalid_request");
        return true;
      }
    );

    const emptySystem = createEngine(harness.manager, {
      prompts: {
        systemPrompt: () => "",
        runtimeInstructions: () => "",
      },
    });
    await expectEngineError(
      emptySystem.buildRequest(buildInput(harness.session.id)),
      "invalid_request",
      "empty system prompt"
    );

    const badRuntime = createEngine(harness.manager, {
      prompts: {
        systemPrompt: () => "S",
        runtimeInstructions: () => 1 as never,
      },
    });
    await expectEngineError(
      badRuntime.buildRequest(buildInput(harness.session.id)),
      "invalid_request",
      "invalid runtime instructions"
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine observes cancellation after load and extraction", async () => {
  const harness = await createHarness();
  try {
    const afterLoad = new AbortController();
    const loadEngine = createEngine({
      ...harness.manager,
      getActiveContext: async () => {
        const active = await harness.manager.getActiveContext(
          harness.session.id
        );
        afterLoad.abort();
        return active;
      },
    });
    await expectEngineError(
      loadEngine.buildRequest(
        buildInput(harness.session.id),
        afterLoad.signal
      ),
      "cancelled",
      "cancel after load"
    );

    const afterExtraction = new AbortController();
    const extractEngine = createEngine(harness.manager, {
      extractor: {
        extract: async () => {
          afterExtraction.abort();
          return {
            entries: [],
            references: [],
            droppedEntryIds: [],
            dropped: [],
          };
        },
      },
    });
    await expectEngineError(
      extractEngine.buildRequest(
        buildInput(harness.session.id),
        afterExtraction.signal
      ),
      "cancelled",
      "cancel after extraction"
    );
  } finally {
    await harness.cleanup();
  }
});

test("engine records pruned, extracted, and selector-dropped evidence", async () => {
  const harness = await createHarness({
    messages: [
      user("msg_old_u", "a".repeat(4_000)),
      assistant("msg_old_a", "b".repeat(4_000)),
      user(),
      assistant(),
    ],
  });
  try {
    const engine = createEngine(harness.manager, {
      ports: {
        memory: {
          search: async () => ({
            entries: [
              {
                id: "kept",
                type: "memory",
                source: "memory",
                sourceId: "obj",
                contentHash: "h",
                content: "fact A",
                createdAt: 1,
                provenance: "source",
                freshness: "recent",
                references: ["memory:kept"],
              },
              {
                id: "dup",
                type: "memory",
                source: "memory",
                sourceId: "obj",
                contentHash: "h",
                content: "fact B",
                createdAt: 2,
                provenance: "source",
                freshness: "recent",
                references: ["memory:dup"],
              },
              {
                id: "other",
                type: "memory",
                source: "memory",
                content: "fact C",
                createdAt: 3,
                provenance: "source",
                freshness: "recent",
                references: ["memory:other"],
              },
              {
                id: "huge",
                type: "memory",
                source: "memory",
                content: "h".repeat(4_000),
                createdAt: 4,
                provenance: "source",
                freshness: "recent",
              },
            ],
            references: [],
          }),
        },
      },
    });

    const result = await engine.buildRequest(
      buildInput(harness.session.id, {
        profile: {
          ...profile({ maxInputTokens: 200, maxDynamicEntries: 3 }),
          maxHistoryMessages: 2,
        },
        signals: [
          { id: "s1", kind: "event", summary: "one", createdAt: 1 },
          { id: "s2", kind: "event", summary: "two", createdAt: 2 },
          { id: "s3", kind: "event", summary: "three", createdAt: 3 },
        ],
        retrievalPlan: { sources: ["memory"] },
      })
    );

    assert.deepEqual(result.selectedEntryIds, [
      "signal:s3",
      "signal:s2",
      "signal:s1",
    ]);
    assert.deepEqual(result.droppedEntryIds, [
      "dup",
      "huge",
      "signal:session.slid-history-bridge",
      "other",
      "kept",
    ]);
    assert.deepEqual(
      result.trace.entries
        .filter((entry) => !entry.included)
        .map((entry) => [entry.entryId, entry.reason]),
      [
        ["dup", "duplicate"],
        ["huge", "unreferenced"],
        ["signal:session.slid-history-bridge", "max_dynamic_entries"],
        ["other", "max_dynamic_entries"],
        ["kept", "max_dynamic_entries"],
      ]
    );
    // The older groups are outside the loaded history, even when the bridge
    // reads their transcript entries for an excerpt.
    assert.deepEqual(result.trace.droppedGroups, []);
    assert.deepEqual(result.trace.unreadHistory, {
      fromSequence: 1,
      toSequence: 2,
    });
  } finally {
    await harness.cleanup();
  }
});

test("engine keeps document references only for selected content", async () => {
  const reference = {
    id: "ref_doc",
    source: "knowledge" as const,
    documentId: "doc_1",
    contentHash: "hash",
  };
  const linked = {
    id: "ref_linked",
    source: "knowledge" as const,
    documentId: "doc_linked",
    contentHash: "hash",
  };
  const harness = await createHarness({
    ports: {
      knowledge: {
        search: async () => ({
          entries: [
            {
              id: "knowledge:1",
              type: "knowledge",
              source: "knowledge",
              sourceId: "doc_1",
              contentHash: "hash",
              content: "document summary",
              createdAt: 1,
              provenance: "source",
              freshness: "recent",
              references: ["doc_linked"],
            },
          ],
          references: [reference, linked],
        }),
      },
    },
  });
  try {
    const kept = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        retrievalPlan: { sources: ["knowledge"] },
      })
    );
    assert.deepEqual(
      kept.documentRefs.map((item) => item.id),
      ["ref_doc", "ref_linked", "docref:knowledge:1"]
    );

    const dropped = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: profile({ maxDynamicEntries: 0 }),
        retrievalPlan: { sources: ["knowledge"] },
      })
    );
    assert.deepEqual(dropped.selectedEntryIds, []);
    assert.deepEqual(dropped.documentRefs, []);
  } finally {
    await harness.cleanup();
  }
});

test("runtime guidance enters system2 and is budgeted", async () => {
  const harness = await createHarness();
  try {
    const baseline = await harness.engine.buildRequest(
      buildInput(harness.session.id)
    );
    const guided = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        runtimeGuidance: "PACKAGE GUIDE",
      })
    );

    const runtimeMessage = guided.request.messages[1];
    assert.equal(runtimeMessage?.role, "system");
    assert.match(
      runtimeMessage?.content ?? "",
      /^RUNTIME INSTRUCTIONS\n\nTool guidance[\s\S]*PACKAGE GUIDE$/
    );
    assert.equal(
      guided.request.messages.length,
      baseline.request.messages.length,
      "guidance merges into system2 without adding an ephemeral tail"
    );
    assert.ok(
      guided.breakdown.runtime > baseline.breakdown.runtime,
      "guidance participates in system2 runtime token accounting"
    );
    assert.equal(
      guided.breakdown.dynamic,
      baseline.breakdown.dynamic,
      "guidance does not inflate the ephemeral tail"
    );

    const empty = await harness.engine.buildRequest(
      buildInput(harness.session.id, { runtimeGuidance: "" })
    );
    assert.deepEqual(
      empty.request.messages.map((message) => message.content),
      baseline.request.messages.map((message) => message.content)
    );
  } finally {
    await harness.cleanup();
  }
});

test("runtime guidance stands alone in system2 when base instructions are empty", async () => {
  const harness = await createHarness();
  try {
    const engine = createEngine(harness.manager, {
      prompts: {
        systemPrompt: () => "SYSTEM PROMPT",
        runtimeInstructions: () => "",
      },
    });
    const result = await engine.buildRequest(
      buildInput(harness.session.id, { runtimeGuidance: "GUIDE ONLY" })
    );

    assert.equal(result.request.messages[0]?.content, "SYSTEM PROMPT");
    assert.equal(result.request.messages[1]?.role, "system");
    assert.match(result.request.messages[1]?.content ?? "", /GUIDE ONLY/);
    assert.equal(result.request.messages[2]?.role, "user");
    assert.ok(result.trace.cache?.segments.system2 !== undefined);
    assert.equal(result.trace.cache?.segments.tail, undefined);
  } finally {
    await harness.cleanup();
  }
});

test("invalid runtime guidance is rejected", async () => {
  const harness = await createHarness();
  try {
    const cases: Array<{ name: string; value: unknown }> = [
      { name: "non-string", value: 1 },
      { name: "oversized", value: "x".repeat(16_001) },
    ];
    for (const { name, value } of cases) {
      await expectEngineError(
        harness.engine.buildRequest(
          buildInput(harness.session.id, {
            runtimeGuidance: value as never,
          })
        ),
        "invalid_request",
        name
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("engine resolves open running executions downgraded to unknown in journal", async () => {
  const harness = await createHarness();
  try {
    const turn = await harness.manager.createTurn(harness.session.id, {
      type: "user_input",
      content: "build",
    });
    const run = await harness.manager.createRun(
      harness.session.id,
      turn.id,
      "fast"
    );
    await harness.manager.appendMessages(harness.session.id, [
      {
        id: "msg_user_build",
        role: "user",
        content: "build",
        createdAt: 99,
        metadata: { turnId: turn.id },
      },
      {
        id: "msg_asst_exec",
        role: "assistant",
        content: "starting",
        toolCalls: [
          { id: "call_exec_1", name: "skill__sequence", arguments: {} },
        ],
        createdAt: 100,
        metadata: { runId: run.id, turnId: turn.id },
      },
      {
        id: "msg_tool_exec",
        role: "tool",
        toolCallId: "call_exec_1",
        content: "running",
        createdAt: 101,
        metadata: {
          runId: run.id,
          turnId: turn.id,
          toolResultStatus: "running",
          externalExecutionId: "exec_unknown_1",
        },
      },
    ]);
    await harness.manager.recordExecutionRef({
      externalExecutionId: "exec_unknown_1",
      sessionId: harness.session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_exec_1",
      capability: "skill__sequence",
      status: "running",
      startedAt: 100,
      updatedAt: 101,
    });

    const engine = createEngine(harness.manager, {
      resolveExecutionStatus: async (id) =>
        id === "exec_unknown_1" ? "unknown" : undefined,
    });
    const result = await engine.buildRequest(
      buildInput(harness.session.id, { turnId: turn.id, runId: run.id })
    );
    const tailText = result.request.messages.at(-1)?.content ?? "";
    assert.match(tailText, /Unconfirmed execution \(not active\)/);
    assert.match(tailText, /exec_unknown_1 is unknown \(not confirmed running/);
    assert.doesNotMatch(tailText, /exec_unknown_1 is running\./);
  } finally {
    await harness.cleanup();
  }
});

test("continuation model calls switch trigger phrasing, drop stale turn-start signals, pass validation, and keep Epoch anchor byte-identical", async () => {
  const harness = await createHarness();
  try {
    const turn = await harness.manager.createTurn(harness.session.id, {
      type: "scheduled",
      reason: "idle_heartbeat",
    });
    const run = await harness.manager.createRun(
      harness.session.id,
      turn.id,
      "fast"
    );
    const sharedSignals = [
      {
        id: "adapter:stellaris:initial_context",
        kind: "observation" as const,
        source: "stellaris",
        summary: "Empire overview anchor content",
        createdAt: 1000,
      },
      {
        id: "session:s1:idle_heartbeat",
        kind: "event" as const,
        source: "idle_heartbeat",
        summary: '{"idleSeconds":90}',
        createdAt: 1001,
      },
      {
        id: "session:s1:offline:1001",
        kind: "event" as const,
        source: "offline",
        summary: "Offline gap observed",
        createdAt: 1001,
      },
      {
        id: "session:s1:agent_wakeup:w1",
        kind: "event" as const,
        source: "agent_self_note",
        summary: "Verify colony ship status",
        createdAt: 1001,
      },
    ];
    const baseReq = {
      turnId: turn.id,
      runId: run.id,
      trigger: { type: "scheduled" as const, reason: "idle_heartbeat" },
      signals: sharedSignals,
    };

    const call1 = await harness.engine.buildRequest(
      buildInput(harness.session.id, { ...baseReq, modelCallId: "mcall_1" })
    );
    const call1Tail = call1.request.messages.at(-1)?.content ?? "";
    assert.match(call1Tail, /Scheduled trigger: idle_heartbeat/);
    assert.match(call1Tail, /signal:session:s1:idle_heartbeat/);
    assert.match(call1Tail, /signal:session:s1:offline:1001/);
    assert.match(call1Tail, /Verify colony ship status/);

    // A retry before any assistant message is still Call 1.
    const call1Retry = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        ...baseReq,
        modelCallId: "mcall_1_retry",
      })
    );
    const retryTail = call1Retry.request.messages.at(-1)?.content ?? "";
    assert.match(retryTail, /Scheduled trigger: idle_heartbeat/);
    assert.match(retryTail, /signal:session:s1:idle_heartbeat/);

    const anchorMessage = call1Retry.request.messages.find(
      (message) =>
        message.content?.includes("Empire overview anchor content") === true
    );
    assert.ok(anchorMessage?.content);

    await harness.manager.appendMessages(harness.session.id, [
      {
        id: "msg_asst_call1",
        role: "assistant",
        content: "Checking fleets",
        toolCalls: [{ id: "call_f1", name: "inspect", arguments: {} }],
        createdAt: 1002,
        metadata: { runId: run.id, turnId: turn.id },
      },
      {
        id: "msg_tool_call1",
        role: "tool",
        toolCallId: "call_f1",
        content: '{"fleets":2}',
        createdAt: 1003,
        metadata: { runId: run.id, turnId: turn.id, toolResultStatus: "completed" },
      },
    ]);

    const call2 = await harness.engine.buildRequest(
      buildInput(harness.session.id, { ...baseReq, modelCallId: "mcall_2" })
    );
    const call2Tail = call2.request.messages.at(-1)?.content ?? "";
    assert.match(
      call2Tail,
      /Continuing current turn \(initial trigger: idle_heartbeat; handle the latest tool results above — this is not a new wakeup\)\./
    );
    assert.doesNotMatch(call2Tail, /Scheduled trigger: idle_heartbeat/);
    assert.doesNotMatch(call2Tail, /signal:session:s1:idle_heartbeat/);
    assert.doesNotMatch(call2Tail, /signal:session:s1:offline:1001/);
    assert.match(
      call2Tail,
      /\[Initial turn-start wakeup note — same turn continuing, not a new wakeup\] Verify colony ship status/
    );

    // Epoch anchor remains byte-identical across Call 1 -> Call 2.
    const call2Anchor = call2.request.messages.find(
      (message) =>
        message.content?.includes("Empire overview anchor content") === true
    );
    assert.equal(call2Anchor?.content, anchorMessage.content);

    // Context validator accepts the continuation trigger evidence.
    const validation = await harness.engine.validate({
      sessionId: harness.session.id,
      request: call2.request,
      turnId: turn.id,
      trigger: baseReq.trigger,
      focus: {},
      profile: profile(),
      dynamicEntries: [],
      documentRefs: [],
    });
    assert.deepEqual(validation, { valid: true, issues: [] });
  } finally {
    await harness.cleanup();
  }
});

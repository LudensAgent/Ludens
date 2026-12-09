import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createGoalSnapshotWorkingContextStore,
  extractActionThought,
  goalSnapshotFromWorkingContext,
  sanitizeAndTruncateThought,
  wrapModelProviderForActionThought,
  type AgentThoughtEventData,
} from "@ludensagent/composition/action-thought";
import {
  createContinuationQueue,
  createQueueNextTool,
} from "@ludensagent/composition/continuation";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import type { ContextPromptInput } from "@ludensagent/core/context";
import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  type WorkingContext,
} from "@ludensagent/core/context-state";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol";

function makeResponse(patch: Partial<ModelResponse> = {}): ModelResponse {
  return {
    finishReason: "stop",
    metadata: { providerId: "test", model: "test-model" },
    ...patch,
  };
}

function makeRequest(patch: Partial<ModelRequest> = {}): ModelRequest {
  return {
    requestId: "call_1",
    model: "test-model",
    messages: [],
    tools: [],
    maxOutputTokens: 256,
    metadata: { runId: "run_1", turnId: "turn_1" },
    ...patch,
  };
}

describe("Action Thought sanitization, extraction, prompt caching, and pre-execution wrapper", () => {
  it("sanitizes and truncates thoughts within maxChars across Unicode, punctuation, and Markdown cases", () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly input: string;
      readonly maxChars?: number;
      readonly assertOutput: (output: string) => void;
    }> = [
      {
        name: "short plain text unchanged",
        input: "先砍几棵橡树做工作台。",
        assertOutput: (out) => assert.equal(out, "先砍几棵橡树做工作台。"),
      },
      {
        name: "strips markdown and control characters",
        input: "## **Going**\n\t`north`\u0000 to scout\r\nnow",
        assertOutput: (out) => assert.equal(out, "Going north to scout now"),
      },
      {
        name: "prefers sentence punctuation when >=50% retained",
        input:
          "我先去北边树林砍些木头准备搭工作台。然后顺路看看附近有没有煤矿和铁矿顺便做把石镐回来继续盖房子",
        maxChars: 30,
        assertOutput: (out) => {
          assert.equal(out, "我先去北边树林砍些木头准备搭工作台。");
          assert.ok(Array.from(out).length <= 30);
        },
      },
      {
        name: "truncates at clause punctuation with ellipsis when >=50% retained",
        input:
          "先回营地整理一下背包里的原木和圆石，然后再顺着河岸往东边继续寻找铁矿脉",
        maxChars: 24,
        assertOutput: (out) => {
          assert.equal(out, "先回营地整理一下背包里的原木和圆石…");
          assert.ok(Array.from(out).length <= 24);
        },
      },
      {
        name: "hard truncates with ellipsis when no punctuation nearby",
        input: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        maxChars: 20,
        assertOutput: (out) => {
          assert.equal(Array.from(out).length, 20);
          assert.ok(out.endsWith("…"));
        },
      },
      {
        name: "does not split surrogate-pair emoji",
        input: "🪓🌲".repeat(30),
        maxChars: 10,
        assertOutput: (out) => {
          assert.equal(Array.from(out).length, 10);
          assert.equal(out, `${"🪓🌲".repeat(4)}🪓…`);
        },
      },
      {
        name: "returns empty string for blank or code-block-only input",
        input: "```ts\nconst x = 1;\n```   \n\t",
        assertOutput: (out) => assert.equal(out, ""),
      },
      {
        name: "maxChars=1 yields single ellipsis when truncating",
        input: "hello",
        maxChars: 1,
        assertOutput: (out) => assert.equal(out, "…"),
      },
      {
        name: "ignores sentence/clause punctuation too early (<50% retained) and hard-truncates",
        input: "好。然后这里是一段很长很长完全没有标点符号的连续中文说明文字用于测试截断行为",
        maxChars: 20,
        assertOutput: (out) => {
          assert.equal(Array.from(out).length, 20);
          assert.ok(out.endsWith("…"));
        },
      },
      {
        name: "ignores clause punctuation followed by spaces when below minRetain",
        input: "ab,       cdefghijklmnopqrstuvwxyz",
        maxChars: 10,
        assertOutput: (out) => {
          assert.equal(Array.from(out).length, 10);
          assert.ok(out.endsWith("…"));
        },
      },
    ];

    for (const testCase of cases) {
      const output = sanitizeAndTruncateThought(
        testCase.input,
        testCase.maxChars
      );
      testCase.assertOutput(output);
    }
  });

  it("extracts thought with tool_thought priority, assistant_content fallback, and never leaks reasoningContent", () => {
    const resolveSkillHandle = (handle: string) =>
      handle === "sk_chop"
        ? {
            namespace: "minecraft",
            skillId: "chop_tree",
            version: "1.0.0",
            contentHash: "sha256:1",
          }
        : undefined;

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly response: ModelResponse;
      readonly emitOnTextOnlyStep?: boolean;
      readonly expected: ReturnType<typeof extractActionThought>;
    }> = [
      {
        name: "prefers skill__execute thought over assistant content",
        response: makeResponse({
          content: "Fallback text",
          reasoningContent: "SECRET CHAIN OF THOUGHT",
          toolCalls: [
            {
              id: "tc_1",
              name: "skill__execute",
              arguments: {
                skill: "sk_chop",
                inputs: {},
                thought: "砍眼前这棵橡树。",
              },
            },
          ],
        }),
        expected: {
          thought: "砍眼前这棵橡树。",
          action: "skill__execute:minecraft/chop_tree@1.0.0",
          source: "tool_thought",
        },
      },
      {
        name: "extracts thought from skill__sequence and skill__queue_next",
        response: makeResponse({
          toolCalls: [
            {
              id: "tc_2",
              name: "skill__sequence",
              arguments: {
                steps: [
                  { id: "s1", skill: "sk_chop", inputs: {} },
                  { id: "s2", skill: "sk_chop", inputs: {} },
                ],
                thought: "连续砍两棵树。",
              },
            },
          ],
        }),
        expected: {
          thought: "连续砍两棵树。",
          action: "skill__sequence:minecraft/chop_tree@1.0.0+1",
          source: "tool_thought",
        },
      },
      {
        name: "falls back to assistant.content when action tool omits thought",
        response: makeResponse({
          content: "去拿点石头。",
          reasoningContent: "INTERNAL REASONING",
          toolCalls: [
            {
              id: "tc_3",
              name: "skill__queue_next",
              arguments: { skill: "sk_chop", inputs: {} },
            },
          ],
        }),
        expected: {
          thought: "去拿点石头。",
          action: "skill__queue_next:minecraft/chop_tree@1.0.0",
          source: "assistant_content",
        },
      },
      {
        name: "never leaks reasoningContent when thought and content are absent",
        response: makeResponse({
          reasoningContent: "Hidden reasoning that must never appear",
          toolCalls: [
            {
              id: "tc_4",
              name: "skill__execute",
              arguments: { skill: "sk_chop", inputs: {} },
            },
          ],
        }),
        expected: null,
      },
      {
        name: "emits assistant.content on text-only step by default",
        response: makeResponse({ content: "重新规划下一步目标。" }),
        expected: {
          thought: "重新规划下一步目标。",
          action: null,
          source: "assistant_content",
        },
      },
      {
        name: "suppresses text-only step when emitOnTextOnlyStep is false",
        response: makeResponse({ content: "纯文本规划。" }),
        emitOnTextOnlyStep: false,
        expected: null,
      },
      {
        name: "skips malformed tool arguments and falls through to next action call",
        response: makeResponse({
          toolCalls: [
            {
              id: "tc_bad_1",
              name: "skill__execute",
              arguments: "not-object" as unknown as Record<string, unknown>,
            },
            {
              id: "tc_bad_2",
              name: "skill__execute",
              arguments: { skill: "   ", thought: 123 },
            },
            {
              id: "tc_bad_3",
              name: "skill__execute",
              arguments: { skill: "sk_unknown", thought: "   " },
            },
            {
              id: "tc_ok",
              name: "skill__sequence",
              arguments: {
                steps: [{ skill: "sk_unknown" }],
                thought: "单步序列。",
              },
            },
          ],
        }),
        expected: {
          thought: "单步序列。",
          action: "skill__sequence:sk_unknown",
          source: "tool_thought",
        },
      },
      {
        name: "falls back to bare tool name when skill argument or steps are malformed",
        response: makeResponse({
          content: "继续执行。",
          toolCalls: [
            {
              id: "tc_nonobj",
              name: "skill__execute",
              arguments: null as unknown as Record<string, unknown>,
            },
          ],
        }),
        expected: {
          thought: "继续执行。",
          action: "skill__execute",
          source: "assistant_content",
        },
      },
      {
        name: "handles invalid skill record and non-record sequence step cleanly",
        response: makeResponse({
          toolCalls: [
            {
              id: "tc_seq_bad",
              name: "skill__sequence",
              arguments: { steps: ["bad-step"], thought: "尝试序列。" },
            },
          ],
        }),
        expected: {
          thought: "尝试序列。",
          action: "skill__sequence",
          source: "tool_thought",
        },
      },
      {
        name: "handles invalid skill object on skill__execute",
        response: makeResponse({
          toolCalls: [
            {
              id: "tc_exec_bad",
              name: "skill__execute",
              arguments: { skill: { namespace: "only" }, thought: "执行。" },
            },
          ],
        }),
        expected: {
          thought: "执行。",
          action: "skill__execute",
          source: "tool_thought",
        },
      },
      {
        name: "returns null for blank text-only response or non-action tool calls without content",
        response: makeResponse({
          content: "   ",
          toolCalls: [{ id: "tc_obs", name: "memory__read", arguments: {} }],
        }),
        expected: null,
      },
      {
        name: "returns null when action tool has no thought and response.content is blank",
        response: makeResponse({
          content: "  ",
          toolCalls: [
            { id: "tc_empty", name: "skill__execute", arguments: { skill: "sk_chop" } },
          ],
        }),
        expected: null,
      },
    ];

    for (const testCase of cases) {
      const result = extractActionThought(testCase.response, {
        ...(testCase.emitOnTextOnlyStep === undefined
          ? {}
          : { emitOnTextOnlyStep: testCase.emitOnTextOnlyStep }),
        resolveSkillHandle,
      });
      assert.deepEqual(result, testCase.expected, testCase.name);
    }

    // Default options call (no second argument) and goalSnapshotFromWorkingContext edge cases.
    assert.deepEqual(
      extractActionThought(makeResponse({ content: "Default options work." })),
      {
        thought: "Default options work.",
        action: null,
        source: "assistant_content",
      }
    );
    assert.deepEqual(goalSnapshotFromWorkingContext(null), {
      goal: null,
      nextStep: null,
    });
    assert.deepEqual(goalSnapshotFromWorkingContext(undefined), {
      goal: null,
      nextStep: null,
    });
    assert.deepEqual(
      goalSnapshotFromWorkingContext({
        workspaceId: "ws",
        sessionId: "ses",
        revision: 1,
        lifecycle: "open",
        summary: "",
        goal: "   ",
        checklist: [{ id: "c1", text: "done item", status: "done", updatedAt: 1 }],
        findings: [],
        constraints: [],
        uncertainties: [],
        conflicts: [],
        pendingQueries: [],
        decisionRefs: [],
        evidenceRefs: [],
        artifactRefs: [],
        createdAt: 1,
        updatedAt: 1,
      }),
      { goal: null, nextStep: null }
    );
    assert.deepEqual(
      goalSnapshotFromWorkingContext({
        workspaceId: "ws_active",
        sessionId: "ses",
        revision: 2,
        lifecycle: "open",
        summary: "",
        goal: "Advance stage",
        checklist: [
          { id: "c1", text: "Blocked step", status: "blocked", updatedAt: 1 },
          { id: "c2", text: "Pending step", status: "pending", updatedAt: 2 },
          { id: "c3", text: "Active step", status: "active", updatedAt: 3 },
        ],
        findings: [],
        constraints: [],
        uncertainties: [],
        conflicts: [],
        pendingQueries: [],
        decisionRefs: [],
        evidenceRefs: [],
        artifactRefs: [],
        createdAt: 1,
        updatedAt: 3,
      }),
      { goal: "Advance stage", nextStep: "Active step" }
    );
  });

  it("emits thought synchronously before generate() resolves to caller and isolates errors", async () => {
    const timeline: string[] = [];
    const emitted: AgentThoughtEventData[] = [];
    const baseResponse = makeResponse({
      toolCalls: [
        {
          id: "tc_1",
          name: "skill__execute",
          arguments: {
            skill: {
              namespace: "game",
              skillId: "walk",
              version: "1.0.0",
              contentHash: "sha256:x",
            },
            inputs: {},
            thought: "往前走两步探路。",
          },
        },
      ],
    });
    const baseProvider: ModelProvider = {
      id: "stub",
      async generate() {
        timeline.push("provider.generate");
        return baseResponse;
      },
    };
    const workspace: WorkingContext = {
      workspaceId: "ws_1",
      sessionId: "ses_1",
      revision: 1,
      lifecycle: "open",
      summary: "Summary",
      goal: "Build a shelter",
      checklist: [
        { id: "c1", text: "Collect wood", status: "done", updatedAt: 1 },
        { id: "c2", text: "Craft planks", status: "pending", updatedAt: 2 },
      ],
      findings: [],
      constraints: [],
      uncertainties: [],
      conflicts: [],
      pendingQueries: [],
      decisionRefs: [],
      evidenceRefs: [],
      artifactRefs: [],
      createdAt: 1,
      updatedAt: 2,
    };

    const wrapped = wrapModelProviderForActionThought(baseProvider, {
      config: { enabled: true, maxChars: 50 },
      readGoalSnapshot: () => goalSnapshotFromWorkingContext(workspace),
      onThought: (event) => {
        timeline.push("onThought");
        emitted.push(event);
      },
    });

    const response = await wrapped.generate(makeRequest());
    timeline.push("dispatchTools");
    assert.strictEqual(response, baseResponse);
    assert.deepEqual(timeline, [
      "provider.generate",
      "onThought",
      "dispatchTools",
    ]);
    assert.deepEqual(emitted, [
      {
        thought: "往前走两步探路。",
        goal: "Build a shelter",
        nextStep: "Craft planks",
        action: "skill__execute:game/walk@1.0.0",
        source: "tool_thought",
        runId: "run_1",
        turnId: "turn_1",
      },
    ]);

    // Throwing observer or goal reader must never break provider.generate().
    const throwingWrapped = wrapModelProviderForActionThought(baseProvider, {
      config: { enabled: true },
      readGoalSnapshot: () => {
        throw new Error("snapshot boom");
      },
      onThought: () => {
        throw new Error("observer boom");
      },
    });
    const safeResponse = await throwingWrapped.generate(makeRequest());
    assert.strictEqual(safeResponse, baseResponse);

    // Provider with capabilities, missing metadata, null goal snapshot, and empty response.
    const capProvider: ModelProvider = {
      id: "cap",
      capabilities: {
        promptCacheKey: true,
        user: false,
      },
      async generate(request) {
        return request.requestId === "empty"
          ? makeResponse()
          : makeResponse({ content: "No metadata step." });
      },
    };
    const capEmitted: AgentThoughtEventData[] = [];
    const capWrapped = wrapModelProviderForActionThought(capProvider, {
      config: { enabled: true },
      resolveSkillHandle: () => undefined,
      readGoalSnapshot: () => null,
      onThought: (event) => capEmitted.push(event),
    });
    assert.deepEqual(capWrapped.capabilities, capProvider.capabilities);
    await capWrapped.generate(makeRequest({ requestId: "empty" }));
    assert.equal(capEmitted.length, 0);
    await capWrapped.generate(makeRequest({ metadata: {} }));
    assert.deepEqual(capEmitted, [
      {
        thought: "No metadata step.",
        goal: null,
        nextStep: null,
        action: null,
        source: "assistant_content",
      },
    ]);

    // Disabled config returns the original provider reference untouched.
    const disabled = wrapModelProviderForActionThought(baseProvider, {
      config: { enabled: false },
      onThought: () => {
        throw new Error("must not be called");
      },
    });
    assert.strictEqual(disabled, baseProvider);
  });

  it("keeps createCompositionPrompts byte-identical when disabled and cache-stable when enabled", () => {
    const fastInput = { profile: { mode: "fast" } } as ContextPromptInput;
    const deliberateInput = {
      profile: { mode: "deliberate" },
    } as ContextPromptInput;
    const baseline = createCompositionPrompts("Explorer").systemPrompt(fastInput);
    const disabled = createCompositionPrompts("Explorer", {
      actionThought: { enabled: false, maxChars: 40, promptGuidance: "Ignored" },
    }).systemPrompt(fastInput);
    assert.equal(disabled, baseline);

    const enabled = createCompositionPrompts("Explorer", {
      actionThought: {
        enabled: true,
        maxChars: 50,
        promptGuidance: "Speak in concise first-person Chinese.",
      },
    });
    const fastPrompt = enabled.systemPrompt(fastInput);
    const deliberatePrompt = enabled.systemPrompt(deliberateInput);
    assert.equal(fastPrompt, deliberatePrompt);
    assert.match(fastPrompt, /Action thought output rule:/);
    assert.match(fastPrompt, /at most 50 characters/);
    assert.match(fastPrompt, /Speak in concise first-person Chinese\./);
  });

  it("allows optional thought on skill__queue_next without leaking into staged inputs", async () => {
    const queue = createContinuationQueue();
    const skill = {
      namespace: "game",
      skillId: "mine",
      version: "1.0.0",
      contentHash: "sha256:m",
    };
    const defaultTool = createQueueNextTool({
      queue,
      sessionKey: "s1",
      resolveHandle: () => skill,
      validateSkill: async () => ({ ok: true }),
      currentScopeEpoch: () => "ep1",
      hasActiveExecution: async () => true,
    });
    assert.equal(
      "thought" in (defaultTool.parameters.properties as Record<string, unknown>),
      false
    );

    const tool = createQueueNextTool({
      queue,
      sessionKey: "s1",
      resolveHandle: () => skill,
      validateSkill: async () => ({ ok: true }),
      currentScopeEpoch: () => "ep1",
      hasActiveExecution: async () => true,
      includeThoughtArgument: true,
    });
    const props = tool.parameters.properties as Record<
      string,
      { readonly description?: string }
    >;
    assert.ok("thought" in props);
    assert.match(props.thought?.description ?? "", /<= 50 chars/);

    const customMaxTool = createQueueNextTool({
      queue,
      sessionKey: "s1",
      resolveHandle: () => skill,
      validateSkill: async () => ({ ok: true }),
      currentScopeEpoch: () => "ep1",
      hasActiveExecution: async () => true,
      includeThoughtArgument: true,
      thoughtMaxChars: 100,
    });
    const customProps = customMaxTool.parameters.properties as Record<
      string,
      { readonly description?: string }
    >;
    assert.match(customProps.thought?.description ?? "", /<= 100 chars/);

    const res = await tool.handler(
      {
        skill: "sk_mine",
        inputs: { target: "stone" },
        thought: "Next I will mine stone.",
      },
      {
        sessionId: "ses_1",
        turnId: "t1",
        runId: "r1",
        toolCallId: "tc1",
        signal: new AbortController().signal,
      }
    );
    assert.equal(res.status, "completed");
    const staged = queue.peek("s1");
    assert.ok(staged !== null);
    assert.deepEqual(staged.inputs, { target: "stone" });
    assert.equal("thought" in staged, false);
  });

  it("tracks active open workspace goal/nextStep without resurrecting closed or inactive workspaces", async () => {
    const rawStore = createWorkingContextStore({
      persistence: createInMemoryWorkingContextPersistence(),
    });
    const { store, readGoalSnapshot } =
      createGoalSnapshotWorkingContextStore(rawStore);

    assert.deepEqual(readGoalSnapshot(), { goal: null, nextStep: null });

    const ws1 = await store.create({
      sessionId: "ses_1",
      summary: "Main workspace",
      goal: "Build shelter",
      checklist: ["Gather wood"],
    });
    assert.deepEqual(readGoalSnapshot(), {
      goal: "Build shelter",
      nextStep: "Gather wood",
    });

    // Creating an unselected workspace must not overwrite the active cache.
    const ws2 = await store.create({
      sessionId: "ses_1",
      summary: "Side workspace",
      goal: "Explore cave",
      select: false,
    });
    assert.deepEqual(readGoalSnapshot(), {
      goal: "Build shelter",
      nextStep: "Gather wood",
    });
    assert.ok((await store.get("ses_1", ws1.workspaceId)) !== null);
    assert.equal((await store.list("ses_1")).length, 2);

    // Updating the active workspace refreshes the cached snapshot.
    const updated1 = await store.update({
      sessionId: "ses_1",
      workspaceId: ws1.workspaceId,
      expectedRevision: ws1.revision,
      operationId: "op_upd_1",
      goal: "Build oak shelter",
      revisionReason: "refined shelter material",
      checklistOps: [{ op: "add", text: "Craft planks" }],
    });
    assert.deepEqual(readGoalSnapshot(), {
      goal: "Build oak shelter",
      nextStep: "Gather wood",
    });

    // Closing the active workspace clears the cache; updating an inactive
    // workspace afterwards must NOT resurrect a stale goal.
    await store.setLifecycle({
      sessionId: "ses_1",
      workspaceId: ws1.workspaceId,
      expectedRevision: updated1.revision,
      operationId: "op_close_1",
      lifecycle: "closed",
    });
    assert.deepEqual(readGoalSnapshot(), { goal: null, nextStep: null });

    await store.update({
      sessionId: "ses_1",
      workspaceId: ws2.workspaceId,
      expectedRevision: ws2.revision,
      operationId: "op_upd_2",
      goal: "Explore deep cave",
    });
    assert.deepEqual(readGoalSnapshot(), { goal: null, nextStep: null });

    // Selecting and reading active re-synchronizes the cache; candidate methods pass through cleanly.
    const selected2 = await store.select("ses_1", ws2.workspaceId);
    assert.deepEqual(readGoalSnapshot(), {
      goal: "Explore deep cave",
      nextStep: null,
    });
    assert.equal((await store.getActive("ses_1"))?.workspaceId, ws2.workspaceId);

    const submitted = await store.submitCandidate({
      sessionId: "ses_1",
      workspaceId: ws2.workspaceId,
      operationId: "op_1",
      expectedRevision: selected2.revision,
      draft: {
        workspaceId: ws2.workspaceId,
        expectedRevision: selected2.revision,
        summary: "Distilled",
        findings: [],
        constraints: [],
        uncertainties: [],
        coverage: { reviewedRefs: [], omittedRefs: [], unresolved: [] },
      },
    });
    assert.ok((await store.getCandidate("ses_1", ws2.workspaceId, "op_1")) !== null);
    assert.equal(await store.hasPublishedOperation("ses_1", ws2.workspaceId, "op_1"), false);
    await store.publishCandidate("ses_1", ws2.workspaceId, "op_1", {
      status: submitted.status,
      ...(submitted.status === "accepted_pending_commit"
        ? { candidateId: submitted.candidateId }
        : {}),
      workspaceId: ws2.workspaceId,
      revision: selected2.revision,
    });
    assert.equal(await store.hasPublishedOperation("ses_1", ws2.workspaceId, "op_1"), true);
    assert.deepEqual(readGoalSnapshot(), {
      goal: "Explore deep cave",
      nextStep: null,
    });

    // carryOverSession forwards to inner store and refreshes cachedActive when count > 0,
    // while keeping cachedActive unchanged when count === 0.
    const carriedCount = await store.carryOverSession?.("ses_1", "ses_2");
    assert.equal(carriedCount, 1);
    assert.deepEqual(readGoalSnapshot(), {
      goal: "Explore deep cave",
      nextStep: null,
    });
    assert.equal(await store.carryOverSession?.("ses_1", "ses_2"), 0);
    assert.deepEqual(readGoalSnapshot(), {
      goal: "Explore deep cave",
      nextStep: null,
    });

    // Carrying over a session whose only open workspace is unselected clears cachedActive to null.
    await store.create({
      sessionId: "ses_3",
      goal: "Unselected goal",
      select: false,
    });
    assert.equal(await store.carryOverSession?.("ses_3", "ses_4"), 1);
    assert.deepEqual(readGoalSnapshot(), { goal: null, nextStep: null });
  });
});

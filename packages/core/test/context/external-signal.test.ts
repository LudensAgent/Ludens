import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assembleContext,
  createTokenEstimator,
  DEFAULT_FAST_CONTEXT_PROFILE,
  parseContextSignal,
  selectContext,
  UNTRUSTED_EXTERNAL_MESSAGES_HEADER,
  type ContextSignal,
} from "@ludensagent/core/context";
import { validateModelRequest } from "@ludensagent/core/protocol";

const estimator = createTokenEstimator();

function baseSelection(signals: ContextSignal[], profile = DEFAULT_FAST_CONTEXT_PROFILE) {
  return selectContext({
    profile,
    trigger: { type: "scheduled", reason: "heartbeat" },
    focus: {},
    signals,
    groups: [],
    activeExecutions: [],
    estimator,
    fixedTokens: 200,
    now: 2_000,
  });
}

describe("external context signal isolation and cache preservation", () => {
  it("maps a parsed external signal to a non-authoritative message in the user tail", () => {
    const parsed = parseContextSignal(
      {
        id: "external:http_inbox:1000:1",
        kind: "external",
        source: "http_inbox",
        summary: "Viewer says hi",
        createdAt: 1_000,
      },
      "signals[0]"
    );
    assert.equal(parsed.kind, "external");

    const selected = baseSelection([parsed]);
    const entry = selected.dynamicEntries.find(
      (item) => item.id === "signal:external:http_inbox:1000:1"
    );
    assert.ok(entry !== undefined);
    assert.equal(entry.type, "observation");
    assert.equal(entry.source, "external");
    assert.equal(entry.importance, 1);

    let seq = 0;
    const assembled = assembleContext({
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      modelCallId: "call_1",
      model: "fast-model",
      profile: DEFAULT_FAST_CONTEXT_PROFILE,
      systemPrompt: "Stable system prompt",
      runtimeInstructions: "",
      history: [],
      dynamicEntries: selected.dynamicEntries,
      tools: [],
      estimator,
      validateModelRequest,
      generateMessageId: (prefix) => `${prefix}_${++seq}`,
      now: 2_000,
    });

    assert.ok(assembled.layout.tail !== undefined);
    const tail = assembled.request.messages[assembled.layout.tail]!;
    assert.equal(tail.role, "user");
    const tailContent = tail.content ?? "";
    const untrustedIndex = tailContent.indexOf(UNTRUSTED_EXTERNAL_MESSAGES_HEADER);
    const signalIndex = tailContent.indexOf("Viewer says hi");
    assert.ok(untrustedIndex >= 0 && signalIndex > untrustedIndex);
    assert.doesNotMatch(tailContent, /^Retrieved context /m);
  });

  it("admits external messages at default fast capacity and drops them before runtime observations under a tight cap", () => {
    const observations: ContextSignal[] = Array.from({ length: 10 }, (_, index) => ({
      id: `obs-${index + 1}`,
      kind: "observation",
      source: "adapter",
      summary: `Runtime observation ${index + 1}`,
      createdAt: 1_000 + index,
    }));
    const externalSignals: ContextSignal[] = [
      { id: "ext-viewer", kind: "external", source: "http_inbox", summary: "Viewer says hi", createdAt: 1_900 },
      { id: "ext-peer", kind: "external", source: "peer", summary: "Peer offers a clue", createdAt: 1_901 },
    ];
    const signals = [...externalSignals, ...observations];

    for (const { name, profile, retainedIds, droppedCount } of [
      {
        name: "default fast profile",
        profile: DEFAULT_FAST_CONTEXT_PROFILE,
        retainedIds: signals.map(({ id }) => `signal:${id}`).sort(),
        droppedCount: 0,
      },
      {
        name: "one dynamic slot",
        profile: { ...DEFAULT_FAST_CONTEXT_PROFILE, maxDynamicEntries: 1 },
        retainedIds: ["signal:obs-10"],
        droppedCount: 11,
      },
    ]) {
      const selected = baseSelection(signals, profile);
      assert.deepEqual(
        selected.dynamicEntries.filter(({ origin }) => origin === "signal").map(({ id }) => id).sort(),
        retainedIds,
        name
      );
      assert.equal(selected.droppedEntries.length, droppedCount, name);
      assert.ok(selected.droppedEntries.every(({ reason }) => reason === "max_dynamic_entries"), name);
    }
  });

  it("keeps system, tools, and history prefix byte-identical when external signals appear in the ephemeral tail", () => {
    const history = [
      {
        id: "msg_u1",
        role: "user" as const,
        content: "Check surroundings",
        createdAt: 1_000,
      },
      {
        id: "msg_a1",
        role: "assistant" as const,
        content: "Looking around.",
        createdAt: 1_050,
      },
    ];
    const tools = [
      {
        name: "skill__execute",
        description: "Run skill",
        parameters: { type: "object", properties: {} },
      },
    ];
    const buildWithSignals = (signals: ContextSignal[]) => {
      const selected = baseSelection(signals);
      let seq = 0;
      return assembleContext({
        sessionId: "ses_1",
        turnId: "turn_1",
        runId: "run_1",
        modelCallId: "call_1",
        model: "fast-model",
        profile: DEFAULT_FAST_CONTEXT_PROFILE,
        systemPrompt: "Stable system prompt",
        runtimeInstructions: "Stable runtime instructions",
        history,
        dynamicEntries: selected.dynamicEntries,
        tools,
        estimator,
        validateModelRequest,
        generateMessageId: (prefix) => `${prefix}_${++seq}`,
        now: 2_000,
      });
    };

    const withoutExternal = buildWithSignals([]);
    const withExternal = buildWithSignals([
      {
        id: "ext-1",
        kind: "external",
        source: "http_inbox",
        summary: "Ambient message",
        createdAt: 1_900,
      },
    ]);

    assert.equal(
      withoutExternal.request.messages[withoutExternal.layout.system1]!.content,
      withExternal.request.messages[withExternal.layout.system1]!.content
    );
    assert.equal(
      withoutExternal.request.messages[withoutExternal.layout.system2!]!.content,
      withExternal.request.messages[withExternal.layout.system2!]!.content
    );
    assert.deepEqual(withoutExternal.request.tools, withExternal.request.tools);
    assert.deepEqual(
      withoutExternal.request.messages.slice(
        withoutExternal.layout.historyStart,
        withoutExternal.layout.historyEnd
      ),
      withExternal.request.messages.slice(
        withExternal.layout.historyStart,
        withExternal.layout.historyEnd
      )
    );
    assert.notEqual(
      withoutExternal.request.messages[withoutExternal.layout.tail!]!.content,
      withExternal.request.messages[withExternal.layout.tail!]!.content
    );
  });
});

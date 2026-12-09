import assert from "node:assert/strict";
import test from "node:test";

import { ReasoningError } from "@ludensagent/core/reasoning/errors.ts";
import { createReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createReasoningModeRequestTool } from "@ludensagent/core/reasoning/request-tool.ts";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { createInMemoryHarness } from "../session/helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "test-provider",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

async function createHarness(
  options: { cooldownMs?: number } = {}
) {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_tool");
  const turn = await base.manager.createTurn(session.id, {
    type: "user_input",
    content: "go",
  });
  const run = await base.manager.createRun(session.id, turn.id, "fast");
  let requestSequence = 0;
  const manager = createReasoningModeManager({
    sessions: base.manager,
    profiles,
    clock: () => 2000,
    generateRequestId: () => `mreq_${++requestSequence}`,
    ...(options.cooldownMs === undefined
      ? {}
      : { requestRateLimit: { cooldownMs: options.cooldownMs } }),
  });
  const tool = createReasoningModeRequestTool({ manager });
  const registry = createToolRegistry();
  registry.register(tool);
  const dispatcher = createToolDispatcher({ registry });
  const context = {
    sessionId: session.id,
    turnId: turn.id,
    runId: run.id,
    signal: new AbortController().signal,
  };
  return {
    base,
    session,
    turn,
    run,
    manager,
    tool,
    dispatcher,
    context,
    cleanup: base.cleanup,
  };
}

test("request tool records a pending request without switching", async () => {
  const h = await createHarness();
  try {
    assert.deepEqual(
      {
        name: h.tool.name,
        category: h.tool.category,
        executionMode: h.tool.executionMode,
        sideEffect: h.tool.sideEffect,
        availability: h.tool.availability,
        version: h.tool.version,
        permissions: h.tool.permissions,
        timeoutMs: h.tool.timeoutMs,
        metadata: h.tool.metadata,
      },
      {
        name: "reasoning__request_mode",
        category: "cognition",
        executionMode: "immediate",
        sideEffect: "none",
        availability: "available",
        version: "1.0.0",
        permissions: [],
        timeoutMs: 5_000,
        metadata: { origin: "p4", tags: ["reasoning", "control"] },
      }
    );

    const [result] = await h.dispatcher.dispatch(
      [
        {
          id: "call_1",
          name: "reasoning__request_mode",
          arguments: { mode: "deliberate", reason: "plan the next step" },
        },
      ],
      h.context
    );
    assert.equal(result.status, "completed");
    assert.match(result.content, /request recorded: deliberate/i);
    assert.match(result.content, /current Run is unchanged/i);
    assert.deepEqual(result.metadata?.requestId, "mreq_1");
    assert.equal(result.metadata?.mode, "deliberate");

    assert.equal(await h.manager.getMode(h.session.id), "fast");
    assert.equal(
      (await h.base.manager.get(h.session.id))?.currentReasoningMode,
      undefined
    );
    assert.deepEqual(await h.base.manager.getTranscriptEntries(h.session.id), []);
    assert.deepEqual(
      await h.base.storage.read((stores) =>
        stores.sessions.listRuns(h.session.id)
      ),
      [h.run]
    );
    assert.deepEqual(
      await h.manager.peekPendingRequest(h.session.id),
      {
        id: "mreq_1",
        sessionId: h.session.id,
        mode: "deliberate",
        reason: "plan the next step",
        source: "agent",
        scope: "turn",
        turnId: h.turn.id,
        runId: h.run.id,
        requestedAt: 2000,
      }
    );

    const [sessionScoped] = await h.dispatcher.dispatch(
      [
        {
          id: "call_2",
          name: "reasoning__request_mode",
          arguments: {
            mode: "fast",
            reason: "stay fast",
            scope: "session",
          },
        },
      ],
      h.context
    );
    assert.equal(sessionScoped.status, "completed");
    assert.match(sessionScoped.content, /scope session/);
    assert.equal(
      (await h.manager.peekPendingRequest(h.session.id))?.scope,
      "session"
    );
  } finally {
    await h.cleanup();
  }
});

test("request tool returns failed evidence for manager errors", async () => {
  const h = await createHarness({ cooldownMs: 1_000 });
  try {
    const call = {
      id: "call_1",
      name: "reasoning__request_mode",
      arguments: { mode: "deliberate", reason: "first" },
    };
    const [first] = await h.dispatcher.dispatch([call], h.context);
    assert.equal(first.status, "completed");

    const [limited] = await h.dispatcher.dispatch(
      [{ ...call, id: "call_2" }],
      h.context
    );
    assert.equal(limited.status, "failed");
    assert.equal(limited.metadata?.errorCode, "request_rate_limited");
    assert.match(limited.content, /rate limited/i);

    const [invalid] = await h.dispatcher.dispatch(
      [
        {
          id: "call_3",
          name: "reasoning__request_mode",
          arguments: { mode: "deliberate", reason: "" },
        },
      ],
      h.context
    );
    assert.equal(invalid.status, "failed");
    assert.equal(invalid.metadata?.errorCode, "invalid_input");
  } finally {
    await h.cleanup();
  }
});

test("request tool honors cancellation and schema validation", async () => {
  const h = await createHarness();
  try {
    const controller = new AbortController();
    const direct: ToolCallContext = {
      ...h.context,
      toolCallId: "call_direct",
      signal: controller.signal,
    };
    controller.abort();

    const cancelled = await h.tool.handler(
      { mode: "fast", reason: "too late" },
      direct
    );
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.metadata?.errorCode, "aborted");
    assert.equal(await h.manager.peekPendingRequest(h.session.id), null);

    const [invalidMode] = await h.dispatcher.dispatch(
      [
        {
          id: "call_1",
          name: "reasoning__request_mode",
          arguments: { mode: "turbo", reason: "bad" },
        },
      ],
      h.context
    );
    assert.equal(invalidMode.status, "failed");
    assert.equal(invalidMode.metadata?.errorCode, "invalid_arguments");
    assert.equal(await h.manager.peekPendingRequest(h.session.id), null);
  } finally {
    await h.cleanup();
  }
});

test("request tool reports cancellation observed after submission", async () => {
  const controller = new AbortController();
  const tool = createReasoningModeRequestTool({
    manager: {
      async requestMode() {
        controller.abort();
        return {
          requestId: "mreq_9",
          sessionId: "ses_1",
          mode: "deliberate",
          requestedAt: 1000,
        };
      },
    },
  });
  const result = await tool.handler(
    { mode: "deliberate", reason: "late" },
    {
      sessionId: "ses_1",
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_1",
      signal: controller.signal,
    }
  );
  assert.equal(result.status, "cancelled");
  assert.equal(result.metadata?.errorCode, "aborted");
  assert.equal(result.metadata?.requestId, "mreq_9");
  assert.match(result.content, /may already be recorded/i);
});

test("request tool does not disguise unrelated failures as mode errors", async () => {
  const tool = createReasoningModeRequestTool({
    manager: {
      async requestMode() {
        throw new Error("storage explosion");
      },
    },
  });
  await assert.rejects(
    tool.handler(
      { mode: "fast", reason: "test" },
      {
        sessionId: "ses_1",
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "call_1",
        signal: new AbortController().signal,
      }
    ),
    /storage explosion/
  );
});

test("request tool factory rejects malformed options", () => {
  const cases: Array<{ name: string; options: unknown }> = [
    { name: "null options", options: null },
    { name: "missing manager", options: {} },
    {
      name: "non-function request mode",
      options: { manager: { requestMode: "nope" } },
    },
    {
      name: "empty name",
      options: { manager: { requestMode: async () => undefined }, name: "" },
    },
    {
      name: "non-string name",
      options: { manager: { requestMode: async () => undefined }, name: 42 },
    },
  ];
  for (const testCase of cases) {
    assert.throws(
      () => createReasoningModeRequestTool(testCase.options as never),
      (error: unknown) =>
        error instanceof ReasoningError && error.code === "invalid_input",
      testCase.name
    );
  }
});

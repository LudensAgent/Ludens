import assert from "node:assert/strict";
import test from "node:test";

import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import { createContextAgentRequestBuilder } from "@ludensagent/core/agent/context-request-builder.ts";
import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { toAgentRunBudget } from "@ludensagent/core/reasoning/profiles.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import type { ReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  MindTrigger,
  MindTurn,
  SessionId,
} from "@ludensagent/core/session/types.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createEchoTool } from "@ludensagent/core/tools/examples/index.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { createClock, createInMemoryHarness, userMessage } from "../session/helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "test-provider",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

const fastReasoning = profiles.fast.reasoning;
const fastPlan = profiles.fast.retrievalPlan;
const deliberateReasoning = profiles.deliberate.reasoning;
const deliberatePlan = profiles.deliberate.retrievalPlan;
if (
  fastReasoning === undefined ||
  fastPlan === undefined ||
  deliberateReasoning === undefined ||
  deliberatePlan === undefined
) {
  throw new Error("default profiles must define reasoning and retrieval plans");
}

/**
 * Stands in for the composition layer: consumes one pending request through
 * peek -> evaluate -> switch -> acknowledge, then reports the effective mode.
 */
async function consumePendingRequest(
  manager: ReasoningModeManager,
  sessionId: SessionId
): Promise<void> {
  const pending = await manager.peekPendingRequest(sessionId);
  if (pending === null) {
    return;
  }
  const decision = await manager.evaluate({
    currentMode: await manager.getMode(sessionId),
    suggestedMode: pending.mode,
    suggestionSource: pending.source === "agent" ? "agent" : "runtime",
    suggestionReason: pending.reason,
  });
  if (decision.changed) {
    await manager.switchMode(sessionId, decision.mode, decision.reason, {
      source: decision.source,
      requestId: pending.id,
    });
  }
  await manager.acknowledgePendingRequest(sessionId, pending.id);
}

async function createTurn(
  sessions: SessionManager,
  sessionId: SessionId,
  content: string
): Promise<MindTurn> {
  const turn = await sessions.createTurn(sessionId, {
    type: "user_input",
    content,
  });
  await sessions.updateTurnStatus(sessionId, turn.id, "running");
  await sessions.appendMessages(sessionId, [
    userMessage(`msg_${turn.id}`, sessionId, { content }),
  ]);
  return turn;
}

test("mode requests, profile resolution, and run execution stay consistent", async () => {
  const base = await createInMemoryHarness();
  const generatedIds: string[] = [];
  let requestSequence = 0;
  const manager = createReasoningModeManager({
    sessions: base.manager,
    profiles,
    clock: createClock(),
    generateRequestId: () => `mreq_${++requestSequence}`,
  });
  const session = await base.manager.create("world_integration");
  const provider = createFakeProvider([
    toolResponse([
      { id: "call_1", name: "example__echo", arguments: { text: "hi" } },
    ]),
    textResponse("deliberate answer"),
    textResponse("fast answer"),
  ]);
  const registry = createToolRegistry();
  registry.register(createEchoTool());
  const dispatcher = createToolDispatcher({ registry });
  const engine = createContextEngine({
    sessions: base.manager,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "",
    },
    validateModelRequest,
  });
  const clock = createClock(5000);
  const profileModes: string[] = [];
  const loop = createAgentLoop({
    sessions: base.manager,
    tools: registry,
    dispatcher,
    provider,
    clock,
    generateMessageId: () => {
      const id = `msg_gen_${generatedIds.length + 1}`;
      generatedIds.push(id);
      return id;
    },
    requestBuilder: createContextAgentRequestBuilder({
      engine,
      model: (input) =>
        input.reasoningMode === "fast" ? "fast-model" : "deliberate-model",
      profile: (input) =>
        input.reasoningMode === "fast"
          ? profiles.fast.context
          : profiles.deliberate.context,
      trigger: (): MindTrigger => ({ type: "user_input", content: "go" }),
      reasoning: (input) =>
        input.reasoningMode === "fast" ? fastReasoning : deliberateReasoning,
      retrievalPlan: (input) =>
        input.reasoningMode === "fast" ? fastPlan : deliberatePlan,
      onBuild: (result) => {
        profileModes.push(result.trace.profileMode);
      },
    }),
  });

  try {
    assert.equal(await manager.getMode(session.id), "fast");
    const requested = await manager.requestMode({
      sessionId: session.id,
      mode: "deliberate",
      reason: "the next step needs planning",
      source: "agent",
    });
    assert.equal(requested.requestId, "mreq_1");
    assert.equal(await manager.getMode(session.id), "fast");
    assert.deepEqual(
      await base.storage.read((stores) =>
        stores.sessions.listTurns(session.id)
      ),
      []
    );

    await consumePendingRequest(manager, session.id);
    assert.equal(await manager.getMode(session.id), "deliberate");
    assert.equal(await manager.peekPendingRequest(session.id), null);

    const deliberateProfile = await manager.getProfile(session.id);
    assert.equal(deliberateProfile.mode, "deliberate");
    const deliberateTurn = await createTurn(
      base.manager,
      session.id,
      "go"
    );
    const deliberateRun = await base.manager.createRun(
      session.id,
      deliberateTurn.id,
      deliberateProfile.mode
    );
    assert.equal(deliberateRun.reasoningMode, "deliberate");

    const deliberateResult = await loop.run(
      {
        sessionId: session.id,
        turnId: deliberateTurn.id,
        runId: deliberateRun.id,
        reasoningMode: deliberateProfile.mode,
        budget: toAgentRunBudget(deliberateProfile),
      },
      new AbortController().signal
    );
    assert.equal(deliberateResult.status, "completed");
    assert.equal(provider.requests.length, 2);
    for (const request of provider.requests) {
      assert.equal(request.model, "deliberate-model");
      assert.deepEqual(request.reasoning, { enabled: true });
      assert.equal(request.maxOutputTokens, 8_000);
    }
    assert.deepEqual(profileModes, ["deliberate", "deliberate"]);
    assert.ok(
      provider.requests[1].messages.some((message) => message.role === "tool")
    );

    const switched = await manager.switchMode(
      session.id,
      "fast",
      "the decision phase completed",
      { source: "runtime" }
    );
    assert.equal(switched.changed, true);

    const runsAfterSwitch = await base.storage.read((stores) =>
      stores.sessions.listRuns(session.id)
    );
    assert.equal(
      runsAfterSwitch.find((run) => run.id === deliberateRun.id)?.reasoningMode,
      "deliberate"
    );

    const fastProfile = await manager.getProfile(session.id);
    assert.equal(fastProfile.mode, "fast");
    const fastTurn = await createTurn(base.manager, session.id, "go");
    const fastRun = await base.manager.createRun(
      session.id,
      fastTurn.id,
      fastProfile.mode
    );
    const fastResult = await loop.run(
      {
        sessionId: session.id,
        turnId: fastTurn.id,
        runId: fastRun.id,
        reasoningMode: fastProfile.mode,
        budget: toAgentRunBudget(fastProfile),
      },
      new AbortController().signal
    );
    assert.equal(fastResult.status, "completed");
    const fastRequest = provider.requests[2];
    assert.equal(fastRequest.model, "fast-model");
    assert.deepEqual(fastRequest.reasoning, { enabled: false });
    assert.equal(fastRequest.maxOutputTokens, 2_000);
    assert.deepEqual(profileModes, ["deliberate", "deliberate", "fast"]);

    assert.equal(
      (await base.manager.getByWorldSession("world_integration"))?.id,
      session.id
    );
    assert.equal(
      (await base.storage.read((stores) =>
        stores.sessions.listRuns(session.id)
      )).find((run) => run.id === fastRun.id)?.reasoningMode,
      "fast"
    );
  } finally {
    await base.cleanup();
  }
});

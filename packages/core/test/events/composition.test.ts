import assert from "node:assert/strict";
import test from "node:test";

import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import { createContextAgentRequestBuilder } from "@ludensagent/core/agent/context-request-builder.ts";
import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import type { ContextRetrievalPlan } from "@ludensagent/core/context/types.ts";
import { createEventManager } from "@ludensagent/core/events/event-manager.ts";
import type { MindEvent } from "@ludensagent/core/events/types.ts";
import {
  createSessionWakeupPort,
  type SessionWakeupStartInput,
} from "@ludensagent/core/events/wakeup.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { createReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import type {
  ModePolicy,
} from "@ludensagent/core/reasoning/policy.ts";
import { createDefaultModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import {
  buildReasoningProfiles,
  toAgentRunBudget,
} from "@ludensagent/core/reasoning/profiles.ts";
import type { ModeEvaluationInput } from "@ludensagent/core/reasoning/types.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import {
  createFakeProvider,
  textResponse,
} from "../agent/helpers.ts";
import {
  createClock,
  createInMemoryHarness,
} from "../session/helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "test-provider",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`${label} must be defined`);
  }
  return value;
}

const fastReasoning = required(
  profiles.fast.reasoning,
  "fast reasoning"
);
const fastPlan = required(
  profiles.fast.retrievalPlan,
  "fast retrieval plan"
);
const deliberateReasoning = required(
  profiles.deliberate.reasoning,
  "deliberate reasoning"
);
const deliberatePlan = required(
  profiles.deliberate.retrievalPlan,
  "deliberate retrieval plan"
);

function mergePlans(
  profilePlan: ContextRetrievalPlan,
  eventPlan: ContextRetrievalPlan | undefined
): ContextRetrievalPlan {
  if (eventPlan === undefined) {
    return profilePlan;
  }
  return {
    sources: [
      ...new Set([...profilePlan.sources, ...eventPlan.sources]),
    ],
    ...(eventPlan.query === undefined
      ? profilePlan.query === undefined
        ? {}
        : { query: profilePlan.query }
      : { query: eventPlan.query }),
    ...(profilePlan.limit === undefined
      ? eventPlan.limit === undefined
        ? {}
        : { limit: eventPlan.limit }
      : { limit: profilePlan.limit }),
    ...(profilePlan.requiredSources === undefined
      ? {}
      : { requiredSources: profilePlan.requiredSources }),
  };
}

function event(overrides: Partial<MindEvent> = {}): MindEvent {
  return {
    id: "evt_1",
    sessionId: "ses_1",
    source: "adapter_1",
    gameId: "game_1",
    category: "world",
    type: "entity_spotted",
    urgency: "critical",
    summary: "A wolf is visible.",
    payload: { entityId: "wolf_1" },
    createdAt: 1_000,
    evidence: { source: "direct_observation" },
    contextRequirements: { memory: ["wolf"] },
    ...overrides,
  };
}

interface CompositionRunner {
  startTurn(
    input: SessionWakeupStartInput
  ): Promise<{ started: boolean; runId?: string; reason?: string }>;
  modes: ReturnType<typeof createReasoningModeManager>;
  runModes: string[];
  builtModes: string[];
  evaluations: ModeEvaluationInput[];
  provider: ReturnType<typeof createFakeProvider>;
}

/**
 * Stands in for the application composition layer. It consumes an Agent
 * pending request first, then evaluates the event suggestion, reads the final
 * profile, creates the P1 Run, and starts P2 with the production Context
 * RequestBuilder. Runtime hard constraints are enforced before wakeup by the
 * P5 policy.
 */
async function createCompositionRunner(
  sessions: SessionManager,
  options: { runAgent: boolean }
): Promise<CompositionRunner> {
  const evaluations: ModeEvaluationInput[] = [];
  const defaultPolicy = createDefaultModePolicy();
  const policy: ModePolicy = {
    evaluate(input) {
      evaluations.push(input);
      return defaultPolicy.evaluate(input);
    },
  };
  const modes = createReasoningModeManager({
    sessions,
    profiles,
    policy,
    clock: createClock(),
    generateRequestId: () => "mreq_1",
  });

  const registry = createToolRegistry();
  const dispatcher = createToolDispatcher({ registry });
  const engine = createContextEngine({
    sessions,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "",
    },
    validateModelRequest,
  });
  const provider = createFakeProvider([
    textResponse("I will watch the wolf."),
  ]);
  const runModes: string[] = [];
  const builtModes: string[] = [];
  let generated = 0;

  const startTurn = async (
    input: SessionWakeupStartInput
  ): Promise<{ started: boolean; runId?: string; reason?: string }> => {
    const pending = await modes.peekPendingRequest(input.sessionId);
    if (pending !== null) {
      const agentDecision = await modes.evaluate({
        currentMode: await modes.getMode(input.sessionId),
        suggestedMode: pending.mode,
        suggestionSource:
          pending.source === "agent" ? "agent" : "runtime",
        suggestionReason: pending.reason,
        trigger: input.turn.trigger,
        budgetPressure: false,
      });
      if (agentDecision.changed) {
        await modes.switchMode(
          input.sessionId,
          agentDecision.mode,
          agentDecision.reason,
          {
            source: agentDecision.source,
            requestId: pending.id,
          }
        );
      }

      if (input.decision.suggestedMode !== undefined) {
        const eventDecision = await modes.evaluate({
          currentMode: await modes.getMode(input.sessionId),
          suggestedMode: input.decision.suggestedMode,
          suggestionSource: "event",
          suggestionReason: input.decision.reason,
          trigger: input.turn.trigger,
          budgetPressure: false,
        });
        if (eventDecision.changed) {
          await modes.switchMode(
            input.sessionId,
            eventDecision.mode,
            eventDecision.reason,
            { source: eventDecision.source }
          );
        }
      }

      await modes.acknowledgePendingRequest(
        input.sessionId,
        pending.id
      );
    } else if (input.decision.suggestedMode !== undefined) {
      const eventDecision = await modes.evaluate({
        currentMode: await modes.getMode(input.sessionId),
        suggestedMode: input.decision.suggestedMode,
        suggestionSource: "event",
        suggestionReason: input.decision.reason,
        trigger: input.turn.trigger,
        budgetPressure: false,
      });
      if (eventDecision.changed) {
        await modes.switchMode(
          input.sessionId,
          eventDecision.mode,
          eventDecision.reason,
          { source: eventDecision.source }
        );
      }
    }

    const profile = await modes.getProfile(input.sessionId);
    runModes.push(profile.mode);
    await sessions.updateTurnStatus(
      input.sessionId,
      input.turn.id,
      "running"
    );
    const run = await sessions.createRun(
      input.sessionId,
      input.turn.id,
      profile.mode
    );

    if (!options.runAgent) {
      await sessions.updateRunStatus(
        input.sessionId,
        run.id,
        "running"
      );
      await sessions.updateTurnStatus(
        input.sessionId,
        input.turn.id,
        "completed"
      );
      await sessions.updateRunStatus(
        input.sessionId,
        run.id,
        "completed"
      );
      return { started: true, runId: run.id };
    }

    const fallbackPlan =
      profile.mode === "fast" ? fastPlan : deliberatePlan;
    const plan = mergePlans(
      profile.retrievalPlan ?? fallbackPlan,
      input.contextRetrievalPlan
    );
    const loop = createAgentLoop({
      sessions,
      tools: registry,
      dispatcher,
      provider,
      clock: createClock(7_000),
      generateMessageId: () => `msg_agent_${++generated}`,
      requestBuilder: createContextAgentRequestBuilder({
        engine,
        model: (runInput) =>
          runInput.reasoningMode === "fast"
            ? "fast-model"
            : "deliberate-model",
        profile: (runInput) =>
          runInput.reasoningMode === "fast"
            ? profiles.fast.context
            : profiles.deliberate.context,
        trigger: () => input.turn.trigger,
        reasoning: (runInput) =>
          runInput.reasoningMode === "fast"
            ? fastReasoning
            : deliberateReasoning,
        retrievalPlan: () => plan,
        onBuild: (result) =>
          builtModes.push(result.trace.profileMode),
      }),
    });

    const result = await loop.run(
      {
        sessionId: input.sessionId,
        turnId: input.turn.id,
        runId: run.id,
        reasoningMode: profile.mode,
        budget: toAgentRunBudget(profile),
      },
      input.signal ?? new AbortController().signal
    );
    const status =
      result.status === "completed" ? "completed" : "failed";
    await sessions.updateTurnStatus(
      input.sessionId,
      input.turn.id,
      status
    );
    return {
      started: true,
      runId: run.id,
      ...(status === "completed" ? {} : { reason: result.endReason }),
    };
  };

  return {
    startTurn,
    modes,
    runModes,
    builtModes,
    evaluations,
    provider,
  };
}

test("plan merging preserves profile constraints", () => {
  const profilePlan: ContextRetrievalPlan = {
    sources: ["memory"],
    query: "profile query",
    limit: 5,
    requiredSources: ["memory"],
  };
  const eventPlan: ContextRetrievalPlan = {
    sources: ["worldState", "memory"],
    query: "event query",
    requiredSources: ["worldState"],
  };

  assert.deepEqual(mergePlans(profilePlan, eventPlan), {
    sources: ["memory", "worldState"],
    query: "event query",
    limit: 5,
    requiredSources: ["memory"],
  });
  assert.equal(mergePlans(profilePlan, undefined), profilePlan);
});

test("an event wakes the same Session and composes P4, P1, P3, and P2", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_event_compose");
    const composition = await createCompositionRunner(
      base.manager,
      { runAgent: true }
    );
    const modes = composition.modes;
    await modes.requestMode({
      sessionId: session.id,
      mode: "deliberate",
      reason: "the Agent wants planning",
      source: "agent",
    });

    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createSessionWakeupPort({
        sessions: base.manager,
        startTurn: composition.startTurn,
      }),
      clock: createClock(10_000),
      generateMessageId: () => "msg_observation",
    });

    await manager.publish(
      event({ sessionId: session.id, urgency: "high" })
    );
    const processed = await manager.process(session.id, {
      sessionId: session.id,
      now: 10_000,
      sessionStatus: "active",
    });

    assert.equal(
      processed.wakeup?.started,
      true,
      processed.wakeup?.reason
    );
    assert.equal(processed.observations.length, 1);
    assert.equal(await modes.getMode(session.id), "deliberate");
    assert.equal(
      (await base.manager.get(session.id))?.currentReasoningMode,
      "deliberate"
    );
    assert.equal(await modes.peekPendingRequest(session.id), null);
    assert.deepEqual(
      composition.evaluations.map(
        (input) => input.suggestionSource
      ),
      ["agent", "event"]
    );
    assert.equal(
      composition.evaluations[1]?.suggestedMode,
      "fast"
    );

    const runs = await base.storage.read((stores) =>
      stores.sessions.listRuns(session.id)
    );
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.id, processed.wakeup?.runId);
    assert.equal(runs[0]?.reasoningMode, "deliberate");
    assert.equal(runs[0]?.status, "completed");

    const turns = await base.storage.read((stores) =>
      stores.sessions.listTurns(session.id)
    );
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.status, "completed");
    assert.equal(turns[0]?.trigger.type, "game_event");

    assert.deepEqual(composition.runModes, ["deliberate"]);
    assert.deepEqual(composition.builtModes, ["deliberate"]);
    assert.equal(
      composition.provider.requests[0]?.model,
      "deliberate-model"
    );
    assert.equal(
      composition.provider.requests[0]?.messages.some((message) =>
        message.content?.includes("[Event observation]")
      ),
      true
    );

    const transcript = await base.manager.getTranscript(session.id);
    assert.equal(
      transcript.filter(
        (message) => message.metadata?.source === "event"
      ).length,
      1
    );
    assert.equal(
      (await base.manager.getByWorldSession("world_event_compose"))
        ?.id,
      session.id
    );
  } finally {
    await base.cleanup();
  }
});

test("event suggestions remain advisory and P4 keeps fast mode", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_event_advisory");
    const composition = await createCompositionRunner(
      base.manager,
      { runAgent: false }
    );
    const modes = composition.modes;
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createSessionWakeupPort({
        sessions: base.manager,
        startTurn: composition.startTurn,
      }),
      clock: createClock(10_000),
      generateMessageId: () => "msg_observation",
    });

    await manager.publish(event({ sessionId: session.id }));
    const processed = await manager.process(session.id, {
      sessionId: session.id,
      now: 10_000,
      sessionStatus: "active",
    });

    assert.equal(processed.wakeup?.started, true);
    assert.equal(await modes.getMode(session.id), "fast");
    assert.deepEqual(composition.runModes, ["fast"]);
    assert.deepEqual(
      composition.evaluations.map(
        (input) => input.suggestionSource
      ),
      ["event"]
    );
    const runs = await base.storage.read((stores) =>
      stores.sessions.listRuns(session.id)
    );
    assert.equal(runs[0]?.reasoningMode, "fast");
    assert.equal(
      (await base.manager.getTranscript(session.id)).filter(
        (message) => message.metadata?.source === "event"
      ).length,
      1
    );
  } finally {
    await base.cleanup();
  }
});

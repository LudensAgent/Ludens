import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import { createContextAgentRequestBuilder } from "@ludensagent/core/agent/context-request-builder.ts";
import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import type { ContextRetrievalPlan } from "@ludensagent/core/context/types.ts";
import { createEventManager } from "@ludensagent/core/events/event-manager.ts";
import {
  createSessionWakeupPort,
  type SessionWakeupStartInput,
} from "@ludensagent/core/events/wakeup.ts";
import { createExecutionCloseGuard } from "@ludensagent/core/execution/close-guard.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import { createExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import { createExecutionNoticeBridge } from "@ludensagent/core/execution/notice-bridge.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import { createFileExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type {
  ExecutionPort,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
} from "@ludensagent/core/execution/types.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { createReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import { createDefaultModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import {
  buildReasoningProfiles,
  toAgentRunBudget,
} from "@ludensagent/core/reasoning/profiles.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { createFakeProvider, textResponse, toolResponse } from "../agent/helpers.ts";
import {
  createClock,
  createInMemoryHarness,
  userMessage,
} from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";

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

function createFakePort(): {
  port: ExecutionPort;
  starts: ExternalExecutionRequest[];
  emit(event: ExternalExecutionEvent): void;
  listenerCount(): number;
} {
  const listeners = new Set<
    (event: ExternalExecutionEvent) => void
  >();
  const starts: ExternalExecutionRequest[] = [];
  return {
    starts,
    port: {
      binding: { portId: "fake_port", scopeId: "scope_1" },
      async start(request) {
        starts.push(request);
        return {
          kind: "accepted",
          snapshot: {
            executionId: request.executionId,
            status: "running",
            revision: 1,
            observedAt: 1_000,
            summary: "accepted",
          },
        };
      },
      async getStatus(executionId) {
        return { kind: "unknown", reason: `no status for ${executionId}` };
      },
      async cancel() {
        return { kind: "requested" };
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emit(event) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function composition(
  sessions: SessionManager,
  options: {
    provider: ReturnType<typeof createFakeProvider>;
    registry: ReturnType<typeof createToolRegistry>;
    dispatcher: ReturnType<typeof createToolDispatcher>;
    clock: () => number;
  }
): {
  events: ReturnType<typeof createEventManager>;
  modes: ReturnType<typeof createReasoningModeManager>;
  runModes: string[];
  builtModes: string[];
} {
  const runModes: string[] = [];
  const builtModes: string[] = [];
  const modes = createReasoningModeManager({
    sessions,
    profiles,
    policy: createDefaultModePolicy(),
    clock: createClock(9_000),
    generateRequestId: () => "mreq_1",
  });
  const engine = createContextEngine({
    sessions,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "",
    },
    validateModelRequest,
  });
  let messageSequence = 0;

  const startTurn = async (
    input: SessionWakeupStartInput
  ): Promise<{ started: boolean; runId?: string; reason?: string }> => {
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
    const plan: ContextRetrievalPlan =
      profile.retrievalPlan ??
      required(
        profile.mode === "fast"
          ? profiles.fast.retrievalPlan
          : profiles.deliberate.retrievalPlan,
        "retrieval plan"
      );
    const reasoning =
      profile.mode === "fast"
        ? required(profiles.fast.reasoning, "fast reasoning")
        : required(profiles.deliberate.reasoning, "deliberate reasoning");
    const loop = createAgentLoop({
      sessions,
      tools: options.registry,
      dispatcher: options.dispatcher,
      provider: options.provider,
      clock: options.clock,
      generateMessageId: () =>
        `msg_integration_${++messageSequence}`,
      requestBuilder: createContextAgentRequestBuilder({
        engine,
        model: () => "fast-model",
        profile: (input) =>
          input.reasoningMode === "fast"
            ? profiles.fast.context
            : profiles.deliberate.context,
        trigger: () => input.turn.trigger,
        reasoning: () => reasoning,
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
    await sessions.updateTurnStatus(
      input.sessionId,
      input.turn.id,
      result.status === "completed" ? "completed" : "failed"
    );
    return {
      started: true,
      runId: run.id,
      ...(result.status === "completed"
        ? {}
        : { reason: result.endReason }),
    };
  };

  const wakeup = createSessionWakeupPort({
    sessions,
    async startTurn(input) {
      return startTurn(input);
    },
  });
  let sequence = 0;
  const events = createEventManager({
    sessions,
    wakeup,
    clock: options.clock,
    generateMessageId: () => `msg_event_${++sequence}`,
    generateObservationId: (event) => `msg_obs_${event.id}`,
  });
  return { events, modes, runModes, builtModes };
}

test("execution feedback starts a normal Run and survives a journal rebuild", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-execution-"));
  const base = await createInMemoryHarness();
  try {
    const clock = createClock(5_000);
    const session = await base.manager.create("world_integration");
    const turn = await base.manager.createTurn(session.id, {
      type: "user_input",
      content: "start the long task",
    });
    await base.manager.updateTurnStatus(
      session.id,
      turn.id,
      "running"
    );
    const run = await base.manager.createRun(
      session.id,
      turn.id,
      "fast"
    );
    await base.manager.appendMessages(session.id, [
      userMessage("msg_user_1", session.id, {
        createdAt: 5_000,
        metadata: {
          sessionId: session.id,
          turnId: turn.id,
          runId: run.id,
        },
      }),
    ]);

    const journal = createFileExecutionJournal({ dataDir });
    const port = createFakePort();
    const runtime = createExecutionRuntime({
      port: port.port,
      journal,
      originValidator: {
        async validate() {
          return { valid: true };
        },
      },
      sessions: base.manager,
      clock,
      generateExecutionId: (() => {
        let next = 0;
        return () => `exec_int_${++next}`;
      })(),
    });

    const registry = createToolRegistry();
    registry.register(
      testTool({
        name: "test__long_task",
        executionMode: "long_running",
        sideEffect: "external",
        externalExecutionOwner: "p6",
        handler: createLongRunningToolHandler({
          runtime,
          toolName: "test__long_task",
        }),
      })
    );
    const dispatcher = createToolDispatcher({
      registry,
      accessPolicy: {
        async check() {
          return { allowed: true };
        },
      },
    });

    const provider = createFakeProvider([
      toolResponse([
        { id: "call_1", name: "test__long_task", arguments: { value: "north" } },
      ]),
      textResponse("The execution finished while I was idle."),
    ]);
    const composed = composition(base.manager, {
      provider,
      registry,
      dispatcher,
      clock,
    });

    const loop = createAgentLoop({
      sessions: base.manager,
      tools: registry,
      dispatcher,
      provider,
      clock,
      generateMessageId: (() => {
        let next = 0;
        return () => `msg_first_${++next}`;
      })(),
      requestBuilder: createContextAgentRequestBuilder({
        engine: createContextEngine({
          sessions: base.manager,
          prompts: {
            systemPrompt: () => "SYSTEM",
            runtimeInstructions: () => "",
          },
          validateModelRequest,
        }),
        model: () => "fast-model",
        profile: () => profiles.fast.context,
        trigger: () => turn.trigger,
        reasoning: () => required(profiles.fast.reasoning, "reasoning"),
        retrievalPlan: () => required(profiles.fast.retrievalPlan, "plan"),
      }),
    });
    const first = await loop.run(
      {
        sessionId: session.id,
        turnId: turn.id,
        runId: run.id,
        reasoningMode: "fast",
        budget: toAgentRunBudget(profiles.fast),
      },
      new AbortController().signal
    );
    assert.equal(first.endReason, "external_handoff");
    assert.equal(port.starts.length, 1);

    const executionId = port.starts[0].executionId;
    port.emit({
      eventId: "evt_completed",
      executionId,
      revision: 2,
      occurredAt: 6_000,
      type: "completed",
      summary: "Reached the target.",
      snapshot: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: 6_000,
        summary: "Reached the target.",
      },
    });
    await flush();

    const persisted = await journal.get(executionId);
    assert.equal(persisted?.lastKnown?.status, "completed");
    assert.equal(persisted?.notifications.length, 1);
    assert.equal(
      persisted?.notifications[0].stage,
      "pending_observation"
    );

    // Rebuild the runtime from the local persistent journal.
    const rebuiltJournal = createFileExecutionJournal({ dataDir });
    const rebuiltPort = createFakePort();
    const rebuilt = createExecutionRuntime({
      port: rebuiltPort.port,
      journal: rebuiltJournal,
      originValidator: {
        async validate() {
          return { valid: true };
        },
      },
      sessions: base.manager,
      clock,
    });
    const recovery = await rebuilt.recover({
      sessionId: session.id,
    });
    assert.equal(recovery.reconciled, 0);
    assert.equal(recovery.pendingDelivery, 1);
    assert.equal(rebuiltPort.starts.length, 0);
    assert.equal(
      (await rebuilt.getStatus(executionId, {
        sessionId: session.id,
        actor: "agent",
      })).status,
      "completed"
    );
    await rebuilt.shutdown();

    const notice = persisted?.notifications[0].notice;
    assert.notEqual(notice, undefined);
    const barrier = createExecutionReceiptBarrier({
      sessions: base.manager,
    });
    assert.deepEqual(await barrier.inspect(notice!.origin), {
      state: "settled",
      receiptMessageId: (
        await base.manager.getTranscript(session.id)
      ).find((message) => message.toolCallId === "call_1")?.id,
      receiptStatus: "running",
      externalExecutionId: "exec_int_1",
    });
    const bridge = createExecutionNoticeBridge({
      journal,
      barrier,
      events: composed.events,
      context: async (sessionId, now) => {
        const current = await base.manager.get(sessionId);
        return {
          sessionId,
          now,
          sessionStatus: current?.status ?? "active",
        };
      },
      clock,
    });
    const delivery = await bridge.deliver(notice!);
    assert.equal(delivery.stage, "observed");
    if (delivery.stage === "observed") {
      assert.equal(delivery.wakeup.state, "started");
      assert.equal(delivery.observationMessageIds.length, 1);
    }
    assert.deepEqual(composed.runModes, ["fast"]);
    assert.deepEqual(composed.builtModes, ["fast"]);
    const wakeRequest = provider.requests[1];
    assert.notEqual(wakeRequest, undefined);
    assert.equal(
      wakeRequest.messages.some(
        (message) =>
          message.content?.includes("Reached the target.") === true ||
          message.metadata?.contextRefs?.includes(notice!.id) === true
      ),
      true
    );

    const transcript = await base.manager.getTranscript(session.id);
    const observation = transcript.find((message) =>
      message.metadata?.contextRefs?.includes(notice!.id)
    );
    assert.equal(observation?.metadata?.kind, "runtime_notice");
    assert.match(
      observation?.content ?? "",
      /Execution .* completed/
    );
    const settled = await journal.get(executionId);
    assert.equal(settled?.notifications[0].stage, "settled");
    assert.equal(settled?.refSync, "synced");
    assert.deepEqual(
      await base.manager.listOpenExecutionRefs(session.id),
      []
    );
    assert.equal(port.starts.length, 1);

    await runtime.shutdown();
  } finally {
    await base.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("notice bridge settles when a concurrent P5 processor consumes the queued execution notice", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-p6-race-"));
  const base = await createInMemoryHarness();
  try {
    const clock = createClock(5_000);
    const session = await base.manager.create("world_race");
    const turn = await base.manager.createTurn(session.id, {
      type: "user_input",
      content: "start the racing task",
    });
    await base.manager.updateTurnStatus(session.id, turn.id, "running");
    const run = await base.manager.createRun(session.id, turn.id, "fast");
    await base.manager.appendMessages(session.id, [
      userMessage("msg_user_race", session.id, {
        createdAt: 5_000,
        metadata: {
          sessionId: session.id,
          turnId: turn.id,
          runId: run.id,
        },
      }),
    ]);

    const journal = createFileExecutionJournal({ dataDir });
    const port = createFakePort();
    const runtime = createExecutionRuntime({
      port: port.port,
      journal,
      originValidator: {
        async validate() {
          return { valid: true };
        },
      },
      sessions: base.manager,
      clock,
      generateExecutionId: () => "exec_race_1",
    });

    const registry = createToolRegistry();
    registry.register(
      testTool({
        name: "test__long_task",
        executionMode: "long_running",
        sideEffect: "external",
        externalExecutionOwner: "p6",
        handler: createLongRunningToolHandler({
          runtime,
          toolName: "test__long_task",
        }),
      })
    );
    const dispatcher = createToolDispatcher({
      registry,
      accessPolicy: {
        async check() {
          return { allowed: true };
        },
      },
    });
    const provider = createFakeProvider([
      toolResponse([
        { id: "call_race_1", name: "test__long_task", arguments: { value: "east" } },
      ]),
      textResponse("Observed completed task after concurrent drain."),
    ]);
    const composed = composition(base.manager, {
      provider,
      registry,
      dispatcher,
      clock,
    });
    const loop = createAgentLoop({
      sessions: base.manager,
      tools: registry,
      dispatcher,
      provider,
      clock,
      generateMessageId: (() => {
        let next = 0;
        return () => `msg_race_${++next}`;
      })(),
      requestBuilder: createContextAgentRequestBuilder({
        engine: createContextEngine({
          sessions: base.manager,
          prompts: {
            systemPrompt: () => "SYSTEM",
            runtimeInstructions: () => "",
          },
          validateModelRequest,
        }),
        model: () => "fast-model",
        profile: () => profiles.fast.context,
        trigger: () => turn.trigger,
        reasoning: () => required(profiles.fast.reasoning, "reasoning"),
        retrievalPlan: () => required(profiles.fast.retrievalPlan, "plan"),
      }),
    });
    const first = await loop.run(
      {
        sessionId: session.id,
        turnId: turn.id,
        runId: run.id,
        reasoningMode: "fast",
        budget: toAgentRunBudget(profiles.fast),
      },
      new AbortController().signal
    );
    assert.equal(first.endReason, "external_handoff");

    port.emit({
      eventId: "evt_race_completed",
      executionId: "exec_race_1",
      revision: 2,
      occurredAt: 6_000,
      type: "completed",
      summary: "Reached sector-7.",
      snapshot: {
        executionId: "exec_race_1",
        status: "completed",
        revision: 2,
        observedAt: 6_000,
        summary: "Reached sector-7.",
      },
    });
    await flush();

    const persisted = await journal.get("exec_race_1");
    const notice = persisted?.notifications[0]?.notice;
    assert.notEqual(notice, undefined);

    const barrier = createExecutionReceiptBarrier({
      sessions: base.manager,
    });
    const eventContext = async (sessionId: string, now: number) => {
      const current = await base.manager.get(sessionId);
      return {
        sessionId,
        now,
        sessionStatus: current?.status ?? "active",
      };
    };
    const racingEvents: Pick<
      typeof composed.events,
      "publish" | "process" | "evaluate" | "wakeup"
    > = {
      async publish(event) {
        const result = await composed.events.publish(event);
        // Simulate another event loop draining P5 between publish() and process().
        await composed.events.process(
          session.id,
          await eventContext(session.id, clock())
        );
        return result;
      },
      process: (...args) => composed.events.process(...args),
      evaluate: (...args) => composed.events.evaluate(...args),
      wakeup: (...args) => composed.events.wakeup(...args),
    };
    const bridge = createExecutionNoticeBridge({
      journal,
      barrier,
      events: racingEvents,
      context: eventContext,
      clock,
    });

    const delivered = await bridge.deliver(notice!);
    assert.equal(delivered.stage, "observed");
    if (delivered.stage === "observed") {
      assert.equal(delivered.observationMessageIds.length, 1);
      assert.deepEqual(delivered.wakeup, {
        state: "not_required",
        reason: "the queued notice was already consumed",
      });
    }
    const settled = await journal.get("exec_race_1");
    assert.equal(settled?.notifications[0]?.stage, "settled");

    const closeGuard = createExecutionCloseGuard({ journal });
    const closeCheck = await closeGuard.inspect(session.id);
    assert.equal(closeCheck.canClose, true);
    assert.deepEqual(closeCheck.issues, []);

    await runtime.shutdown();
  } finally {
    await base.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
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
import type { MindEventContext } from "@ludensagent/core/events/types.ts";
import {
  createGameExtensionRegistry,
  type ExtensionLifecycleGuard,
} from "@ludensagent/core/extensions/adapter-registry.ts";
import { createResourceTools } from "@ludensagent/core/extensions/resource-tools.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import { createExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import { createExecutionNoticeBridge } from "@ludensagent/core/execution/notice-bridge.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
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
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { ToolProviderPort } from "@ludensagent/core/tools/types.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import {
  createClock,
  createInMemoryHarness,
  userMessage,
} from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  createSkillCatalogProvider,
  createWikiProvider,
} from "./fixtures/reference-providers.ts";
import {
  completeResult,
  knowledgeProvider,
  memoryProvider,
  resourceEntry,
} from "./helpers.ts";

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

async function waitForNotice(
  journal: ReturnType<typeof createInMemoryExecutionJournal>,
  executionId: string
): Promise<NonNullable<Awaited<ReturnType<typeof journal.get>>>> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const persisted = await journal.get(executionId);
    if (persisted?.notifications[0]?.notice !== undefined) {
      return persisted;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`notice for ${executionId} did not arrive`);
}

function allowGuard(): ExtensionLifecycleGuard {
  return {
    async tryExclusive(_change, commit) {
      return { status: "applied", value: await commit() };
    },
  };
}

function createFakePort(
  binding: { portId: string; scopeId: string } = {
    portId: "fake_port",
    scopeId: "scope_1",
  }
) {
  const listeners = new Set<
    (event: ExternalExecutionEvent) => void
  >();
  const starts: ExternalExecutionRequest[] = [];
  let cancelled = 0;
  const port: ExecutionPort = {
    binding,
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
      cancelled += 1;
      return { kind: "requested" };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    port,
    starts,
    get cancelled() {
      return cancelled;
    },
    emit(event: ExternalExecutionEvent) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

function unpairedToolCallIds(messages: MindMessage[]): string[] {
  const counts = new Map<string, number>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      counts.set(call.id, (counts.get(call.id) ?? 0) + 1);
    }
    if (message.toolCallId !== undefined) {
      counts.set(
        message.toolCallId,
        (counts.get(message.toolCallId) ?? 0) + 1
      );
    }
  }
  return [...counts]
    .filter(([, count]) => count !== 2)
    .map(([id, count]) => `${id}:${count}`);
}

test("P7 closes the loop from resources to a long action and back to the same session", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_e2e", "adapter_a");
    const clock = createClock(5_000);
    const journal = createInMemoryExecutionJournal();
    const fakePort = createFakePort();
    const otherPort = createFakePort({
      portId: "fake_port_b",
      scopeId: "scope_2",
    });
    const runtime = createExecutionRuntime({
      port: fakePort.port,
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
        return () => `exec_e2e_${++next}`;
      })(),
    });

    const tools = createToolRegistry();
    const executionBindingKey = deriveExecutionBindingKey(
      fakePort.port.binding
    );
    const extensions = createGameExtensionRegistry({
      sessionId: session.id,
      access: {
        sessionId: session.id,
        principalKey: "user_1",
        binding: {
          adapterId: "adapter_a",
          worldKey: "world_e2e",
          executionBindingKey,
        },
      },
      tools,
      lifecycleGuard: allowGuard(),
      clock,
      generateRequestId: (() => {
        let next = 0;
        return () => `res_e2e_${++next}`;
      })(),
      adapterInitializeTimeoutMs: 100,
    });

    await extensions.registerProvider(createWikiProvider());
    await extensions.registerProvider(createSkillCatalogProvider());

    const longTool = testTool({
      name: "game__mine",
      description: "Start a bounded mining execution.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      executionMode: "long_running",
      sideEffect: "external",
      externalExecutionOwner: "p6",
      handler: createLongRunningToolHandler({
        runtime,
        toolName: "game__mine",
        resourceKeys: ["rock:stone"],
      }),
    });
    const toolProvider: ToolProviderPort = {
      getTools: () => [longTool],
    };
    let liveExecutionPort = fakePort.port;
    await extensions.registerAdapter({
      manifest: {
        adapterId: "adapter_a",
        gameId: "game_e2e",
        extensionVersion: "1.0.0",
        capabilities: ["mine"],
        eventTypes: ["execution_completed"],
      },
      getToolProviders: () => [toolProvider],
      getExecutionPort: () => liveExecutionPort,
    });
    await extensions.activate("adapter_a");
    // A later getter answer must not rebind the active execution identity.
    liveExecutionPort = otherPort.port;
    assert.equal(extensions.getExecutionPort(), fakePort.port);
    for (const tool of createResourceTools({ service: extensions })) {
      tools.register(tool);
    }

    const dispatcher = createToolDispatcher({
      registry: tools,
      accessPolicy: {
        async check() {
          return { allowed: true };
        },
      },
    });
    const engine = createContextEngine({
      sessions: base.manager,
      prompts: {
        systemPrompt: () => "SYSTEM",
        runtimeInstructions: () => "",
      },
      ports: extensions.getContextPorts(),
      validateModelRequest,
      clock,
    });
    const plan: ContextRetrievalPlan = {
      sources: ["knowledge"],
      query: "furnace",
    };

    const runModes: string[] = [];
    const builtModes: string[] = [];
    let messageSequence = 0;
    const provider = createFakeProvider([
      toolResponse([
        {
          id: "call_capability",
          name: "resource__query",
          arguments: { source: "capability", query: "explore" },
        },
      ]),
      (request) => {
        const result = [...request.messages]
          .reverse()
          .find((message) => message.toolCallId === "call_capability");
        assert.ok(
          result?.content !== undefined,
          "capability query result must be present"
        );
        const payload = JSON.parse(result.content) as {
          references?: Array<{
            ref?: string;
            summary?: string;
          }>;
        };
        const guide = payload.references?.find(
          (reference) => typeof reference.ref === "string"
        );
        assert.ok(
          guide?.ref !== undefined,
          "capability query must return a readable guide handle"
        );
        return toolResponse([
          {
            id: "call_read",
            name: "resource__read",
            arguments: {
              ref: guide.ref,
              mode: "latest",
            },
          },
        ]);
      },
      toolResponse([
        {
          id: "call_mine",
          name: "game__mine",
          arguments: {},
        },
      ]),
      textResponse("The mining execution completed while I was idle."),
    ]);

    const modes = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      policy: createDefaultModePolicy(),
      clock: createClock(9_000),
      generateRequestId: () => "mreq_e2e",
    });

    const startTurn = async (
      input: SessionWakeupStartInput
    ): Promise<{ started: boolean; runId?: string; reason?: string }> => {
      const profile = await modes.getProfile(input.sessionId);
      runModes.push(profile.mode);
      await base.manager.updateTurnStatus(
        input.sessionId,
        input.turn.id,
        "running"
      );
      const run = await base.manager.createRun(
        input.sessionId,
        input.turn.id,
        profile.mode
      );
      const loop = createAgentLoop({
        sessions: base.manager,
        tools,
        dispatcher,
        provider,
        clock,
        generateMessageId: () =>
          `msg_e2e_${++messageSequence}`,
        requestBuilder: createContextAgentRequestBuilder({
          engine,
          model: () => "fast-model",
          profile: () => profiles.fast.context,
          trigger: () => input.turn.trigger,
          reasoning: () => required(profiles.fast.reasoning, "reasoning"),
          retrievalPlan: () => plan,
          onBuild: (result) => builtModes.push(result.trace.profileMode),
        }),
      });
      const result = await loop.run(
        {
          sessionId: input.sessionId,
          turnId: input.turn.id,
          runId: run.id,
          reasoningMode: profile.mode,
          budget: {
            ...toAgentRunBudget(profile),
            maxModelCalls: 8,
            maxToolCalls: 8,
            maxDurationMs: 60_000,
          },
        },
        input.signal ?? new AbortController().signal
      );
      await base.manager.updateTurnStatus(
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
      sessions: base.manager,
      async startTurn(input) {
        return startTurn(input);
      },
    });
    let eventSequence = 0;
    const events = createEventManager({
      sessions: base.manager,
      wakeup,
      clock,
      generateMessageId: () => `msg_event_${++eventSequence}`,
      generateObservationId: (event) => `msg_obs_${event.id}`,
    });
    const contextFor = async (
      sessionId: string,
      now: number
    ): Promise<MindEventContext> => {
      const current = await base.manager.get(sessionId);
      return {
        sessionId,
        now,
        sessionStatus: current?.status ?? "active",
      };
    };
    const bridge = createExecutionNoticeBridge({
      journal,
      barrier: createExecutionReceiptBarrier({ sessions: base.manager }),
      events,
      context: contextFor,
      clock,
    });

    const turn = await base.manager.createTurn(session.id, {
      type: "user_input",
      content: "Find a skill, read it, then mine stone.",
    });
    await base.manager.appendMessages(session.id, [
      userMessage("msg_user", session.id, {
        content: "Find a skill, read it, then mine stone.",
      }),
    ]);
    const first = await startTurn({
      sessionId: session.id,
      turn,
      events: [],
      decision: {
        wakeup: true,
        handling: "fast_wakeup",
        urgency: "normal",
        interruptCurrentRun: false,
        deferred: false,
        eventIds: [],
        reason: "user input",
      },
      signal: new AbortController().signal,
    });
    assert.equal(first.started, true);
    assert.equal(
      first.reason,
      undefined,
      `first run ended: ${String(first.reason)}`
    );
    assert.equal(fakePort.starts.length, 1);

    const executionId = fakePort.starts[0].executionId;
    // While the original execution is unresolved, an event from another
    // binding must not be forwarded into this Session's execution.
    otherPort.emit({
      eventId: "evt_other_binding",
      executionId,
      revision: 2,
      occurredAt: 5_500,
      type: "completed",
      summary: "Mined stone on another binding.",
      snapshot: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: 5_500,
        summary: "Mined stone on another binding.",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(
      (await journal.get(executionId))?.lastKnown?.status,
      "running"
    );
    assert.equal(otherPort.starts.length, 0);

    fakePort.emit({
      eventId: "evt_completed",
      executionId,
      revision: 2,
      occurredAt: 6_000,
      type: "completed",
      summary: "Mined eight stone.",
      snapshot: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: 6_000,
        summary: "Mined eight stone.",
      },
    });
    const persisted = await waitForNotice(journal, executionId);
    assert.equal(persisted.lastKnown?.status, "completed");
    const notice = persisted.notifications[0]?.notice;
    assert.ok(notice !== undefined, "completion notice must be persisted");
    const delivery = await bridge.deliver(notice);
    assert.equal(delivery.stage, "observed");
    assert.equal(delivery.wakeup.state, "started");
    assert.ok(delivery.wakeup.state === "started");
    const secondRunId = delivery.wakeup.runId;
    assert.notEqual(secondRunId, first.runId);

    // Run 1: knowledge retrieval must be present, the full guide body must not.
    const firstRequest = provider.requests[0];
    const firstText = JSON.stringify(firstRequest.messages);
    assert.match(firstText, /Version 1 rule/);
    assert.match(firstText, /Version 2 rule/);
    assert.equal(/mark the return path/.test(firstText), false);

    // The capability query result must contain the selected guide.
    const queryRequest = provider.requests[1];
    const queryText = JSON.stringify(queryRequest.messages);
    assert.match(queryText, /Explore Guide/);
    assert.match(queryText, /skill_catalog/);

    const readRequest = provider.requests[2];
    const readCall = readRequest.messages
      .flatMap((message) => message.toolCalls ?? [])
      .find((call) => call.id === "call_read");
    assert.ok(readCall !== undefined, "read call must be recorded");
    assert.deepEqual(readCall.arguments, {
      ref: "doc_1",
      mode: "latest",
    });
    const readText = JSON.stringify(readRequest.messages);
    assert.match(readText, /mark the return path/);

    // Run 2 sees the execution notice and keeps the same Session.
    const wakeRequest = provider.requests[3];
    assert.match(
      JSON.stringify(wakeRequest.messages),
      /Mined eight stone/
    );
    assert.match(
      JSON.stringify(wakeRequest.messages),
      /mark the return path/
    );
    assert.equal(provider.requests.length, 4);
    assert.deepEqual(runModes, ["fast", "fast"]);
    assert.deepEqual(builtModes, ["fast", "fast", "fast", "fast"]);
    assert.equal(fakePort.cancelled, 0);
    assert.equal(otherPort.cancelled, 0);

    const transcript = await base.manager.getTranscript(session.id);
    assert.deepEqual(unpairedToolCallIds(transcript), []);
    const toolResult = (callId: string) => {
      const message = transcript.find(
        (item) => item.toolCallId === callId
      );
      assert.ok(message !== undefined, callId);
      return message;
    };
    const queryResult = toolResult("call_capability");
    assert.equal(queryResult.metadata?.toolResultStatus, "completed");
    assert.match(queryResult.content ?? "", /Explore Guide/);
    const readResult = toolResult("call_read");
    assert.equal(readResult.metadata?.toolResultStatus, "completed");
    assert.match(readResult.content ?? "", /"source":"skill"/);
    assert.match(
      readResult.content ?? "",
      /"resourceProviderId":"skill_catalog"/
    );
    const mineResult = toolResult("call_mine");
    assert.equal(mineResult.metadata?.toolResultStatus, "running");
    assert.equal(
      mineResult.metadata?.externalExecutionId,
      executionId
    );
    assert.equal(
      transcript.some(
        (message) =>
          message.role === "assistant" &&
          message.content ===
            "The mining execution completed while I was idle."
      ),
      true
    );
    const reloaded = await base.manager.get(session.id);
    assert.equal(reloaded?.status, "active");
    assert.equal(
      transcript.filter(
        (message) => message.metadata?.kind === "runtime_notice"
      ).length,
      1
    );

    await extensions.shutdown();
    await runtime.shutdown();
    await events.dispose();
  } finally {
    await base.cleanup();
  }
});

test("a pending resource query blocks activation and drops a late aborted response", async () => {
  const tools = createToolRegistry();
  const access = {
    sessionId: "ses_deferred",
    principalKey: "user_1",
    binding: {
      adapterId: "adapter_a",
      worldKey: "world_deferred",
      executionBindingKey: deriveExecutionBindingKey({
        portId: "port_1",
        scopeId: "scope_1",
      }),
    },
  };
  const registry = createGameExtensionRegistry({
    sessionId: access.sessionId,
    access,
    tools,
    lifecycleGuard: allowGuard(),
    clock: createClock(2_000),
    generateRequestId: () => "req_deferred",
  });

  let released = false;
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = () => {
      released = true;
      resolve();
    };
  });
  let started = (): void => undefined;
  const startedSignal = new Promise<void>((resolve) => {
    started = resolve;
  });
  let calls = 0;
  await registry.registerProvider(
    memoryProvider({
      async search() {
        calls += 1;
        if (calls === 1) {
          started();
          await gate;
          return completeResult({
            entries: [
              resourceEntry({
                id: "late_entry",
                content: "late response",
              }),
            ],
          });
        }
        return completeResult({
          entries: [
            resourceEntry({
              id: "fresh_entry",
              content: "fresh response",
            }),
          ],
        });
      },
    })
  );

  const controller = new AbortController();
  const pending = registry.query(
    { source: "memory", query: "slow" },
    registry.createCallContext(controller.signal)
  );
  await startedSignal;
  await assert.rejects(
    registry.registerProvider(memoryProvider({ id: "memory_2" })),
    (error: unknown) => {
      assert.equal(
        (error as { code?: string }).code,
        "activation_blocked"
      );
      return true;
    }
  );

  controller.abort();
  await assert.rejects(
    pending,
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "cancelled");
      return true;
    }
  );
  // The query settled while the first provider response was still blocked.
  assert.equal(released, false, "query settled before the late response");
  assert.equal(calls, 1, "late provider response is still blocked");
  release();
  await registry.registerProvider(memoryProvider({ id: "memory_2" }));
  const fresh = await registry.query(
    { source: "memory", query: "again" },
    registry.createCallContext()
  );
  assert.equal(calls, 2);
  const content = fresh.entries.map((entry) => entry.content).join("|");
  assert.match(content, /fresh response/);
  assert.equal(/late response/.test(content), false);
});

test("a build-scoped guard keeps sequential port calls on one generation", async () => {
  let allow = true;
  const guard: ExtensionLifecycleGuard = {
    async tryExclusive(_change, commit) {
      return allow
        ? { status: "applied", value: await commit() }
        : {
            status: "blocked",
            blockers: [
              { kind: "active_run", reason: "a context build is active" },
            ],
          };
    },
  };
  const registry = createGameExtensionRegistry({
    sessionId: "ses_build",
    access: {
      sessionId: "ses_build",
      principalKey: "user_1",
      binding: {
        adapterId: "adapter_a",
        worldKey: "world_build",
        executionBindingKey: deriveExecutionBindingKey({
          portId: "port_1",
          scopeId: "scope_1",
        }),
      },
    },
    tools: createToolRegistry(),
    lifecycleGuard: guard,
    clock: createClock(3_000),
    generateRequestId: () => "req_build",
  });
  await registry.registerProvider(
    memoryProvider({
      async search() {
        return completeResult({
          entries: [
            resourceEntry({ id: "build_entry", content: "build response" }),
          ],
        });
      },
    })
  );

  const ports = registry.getContextPorts();
  assert.equal(ports.knowledge, undefined);
  allow = false;
  const first = await ports.memory?.search({ query: "one" });
  assert.equal(first?.entries.length, 1);
  await assert.rejects(
    registry.registerProvider(
      knowledgeProvider({
        async search() {
          return completeResult();
        },
      })
    ),
    (error: unknown) => {
      assert.equal(
        (error as { code?: string }).code,
        "activation_blocked"
      );
      return true;
    }
  );
  assert.equal(registry.getActive()?.generation, 1);
  const second = await ports.memory?.search({ query: "two" });
  assert.equal(second?.entries.length, 1);
  assert.equal(ports.knowledge, undefined);
  assert.equal(registry.getContextPorts(), ports);

  allow = true;
  await registry.registerProvider(
    knowledgeProvider({
      async search() {
        return completeResult();
      },
    })
  );
  assert.equal(registry.getActive()?.generation, 2);
  const nextPorts = registry.getContextPorts();
  assert.notEqual(nextPorts, ports);
  assert.notEqual(nextPorts.knowledge, undefined);
});

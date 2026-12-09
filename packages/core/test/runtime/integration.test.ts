import assert from "node:assert/strict";
import test from "node:test";

import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import type {
  ExecutionBinding,
  ExecutionPort,
  ExecutionRuntime,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
} from "@ludensagent/core/execution/types.ts";
import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type { ResourceBinding } from "@ludensagent/core/extensions/types.ts";
import {
  createMindRuntimeInst,
} from "@ludensagent/core/runtime/index.ts";
import type { MindRuntimeInst } from "@ludensagent/core/runtime/types.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning/profiles.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { createWikiProvider } from "../extensions/fixtures/reference-providers.ts";
import { createClock } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  createRuntimeHarness,
  type RuntimeHarness,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 4,
  },
});

const adapterBinding: ResourceBinding = {
  adapterId: "adapter_ref",
  worldKey: "world_ref",
  executionBindingKey: "exec_ref",
};

const allowAll = {
  async check() {
    return { allowed: true as const };
  },
};

function createReferenceAdapter(): GameAdapterPort {
  const wiki = createWikiProvider();
  return {
    manifest: {
      adapterId: "adapter_ref",
      gameId: "game_ref",
      extensionVersion: "1.0.0",
      capabilities: ["knowledge", "look"],
      eventTypes: [],
    },
    getResourceProviders: () => [wiki],
    getToolProviders: () => [
      {
        getTools: () => [
          testTool({
            name: "game__look",
            description: "Look around the current location.",
            async handler() {
              return {
                status: "completed",
                content: "You see a reference room.",
              };
            },
          }),
        ],
      },
    ],
    async getInitialContext() {
      return {
        summary: "A reference room with a furnace.",
        capabilities: ["look"],
        gameVersion: "1.0",
      };
    },
  };
}

async function createAdapterHarness(
  provider: ReturnType<typeof createFakeProvider>
): Promise<RuntimeHarness> {
  return createRuntimeHarness(provider, profiles, {
    adapter: {
      adapter: createReferenceAdapter(),
      binding: adapterBinding,
      principalKey: "user_ref",
    },
    tools: { accessPolicy: allowAll },
  });
}

const executionBinding: ExecutionBinding = {
  portId: "integration_port",
  scopeId: "scope_1",
};

function createIntegrationPort(): {
  port: ExecutionPort;
  starts: ExternalExecutionRequest[];
  listeners: () => number;
} {
  const listeners = new Set<
    (event: ExternalExecutionEvent) => void
  >();
  const starts: ExternalExecutionRequest[] = [];
  return {
    starts,
    port: {
      binding: executionBinding,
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
        return {
          kind: "unknown",
          reason: `no status for ${executionId}`,
        };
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
    listeners: () => listeners.size,
  };
}

function longTaskTool(runtime: ExecutionRuntime) {
  return [
    testTool({
      name: "test__long_task",
      description: "Start a long external task.",
      executionMode: "long_running",
      sideEffect: "external",
      externalExecutionOwner: "p6",
      permissions: ["task:start"],
      handler: createLongRunningToolHandler({
        runtime,
        toolName: "test__long_task",
      }),
    }),
  ];
}

test("an adapter-backed runtime completes, restores and closes with preserved state", async (t) => {
  const clock = createClock(10_000);
  const providerA = createFakeProvider([
    toolResponse([{ id: "call_look", name: "game__look" }]),
    textResponse("done"),
  ]);
  const harness = await createAdapterHarness(providerA);
  let first: MindRuntimeInst | undefined;
  let second: MindRuntimeInst | undefined;
  t.after(async () => {
    try {
      await second?.shutdown();
    } finally {
      try {
        await first?.shutdown();
      } finally {
        await harness.cleanup();
      }
    }
  });
  first = createMindRuntimeInst({
    ...harness.options,
    clock,
  });
  const session = await first.createSession({
    worldSessionId: "world_ref",
  });
  const beforeRun = await first.getSessionStatus(session.id);
  assert.equal(beforeRun.adapterView?.adapterId, "adapter_ref");

  const result = await first.run({
    trigger: { type: "user_input", content: "look around" },
  });
  assert.equal(result.status, "completed");
  const afterRun = await first.getSessionStatus(session.id);
  assert.equal(
    afterRun.adapterView?.adapterId,
    beforeRun.adapterView?.adapterId,
    "the adapter view stays pinned across the Run"
  );
  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  assert.ok(
    transcript.some(
      (entry) =>
        entry.message.role === "tool" &&
        entry.message.content?.includes("reference room") === true
    ),
    "the adapter tool result is persisted"
  );
  await first.shutdown();

  second = createMindRuntimeInst({
    ...harness.options,
    clock,
    model: createFakeProvider([textResponse("after restore")]),
  });
  const notLoaded = await second.getSessionStatus(session.id);
  assert.equal(notLoaded.runtimeState, "not_loaded");
  const restored = await second.restoreSession(session.id);
  assert.equal(restored.ready, true);
  assert.equal(restored.adapter?.adapterId, "adapter_ref");

  const restoredRun = await second.run({
    trigger: { type: "user_input", content: "continue" },
  });
  assert.equal(restoredRun.status, "completed");
  await second.closeSession(session.id);
  await second.closeSession(session.id);
  await second.suspendSession(session.id);
  assert.equal(
    (await second.getSessionStatus(session.id)).sessionStatus,
    "closed"
  );
  await second.shutdown();

  const preserved = await harness.storage.read(async (stores) => ({
    session: await stores.sessions.get(session.id),
    messages: await stores.transcript.read(session.id),
  }));
  assert.equal(preserved.session?.status, "closed");
  assert.ok(preserved.messages.length > transcript.length);
});

test("shutdown preserves external execution recovery state without rerunning it", async (t) => {
  const clock = createClock(10_500);
  const journal = createInMemoryExecutionJournal();
  const port = createIntegrationPort();
  const harness = await createRuntimeHarness(
    createFakeProvider([
      toolResponse([
        {
          id: "call_long",
          name: "test__long_task",
          arguments: { value: "north" },
        },
      ]),
    ]),
    profiles,
    {
      clock,
      tools: { accessPolicy: allowAll },
      execution: {
        journal,
        port: port.port,
        tools: longTaskTool,
      },
    }
  );
  let first: MindRuntimeInst | undefined;
  let second: MindRuntimeInst | undefined;
  t.after(async () => {
    try {
      await second?.shutdown();
    } finally {
      try {
        await first?.shutdown();
      } finally {
        await harness.cleanup();
      }
    }
  });
  first = createMindRuntimeInst(harness.options);
  const session = await first.createSession({
    worldSessionId: "world_recovery_state",
  });
  await first.run({
    trigger: { type: "user_input", content: "start a long task" },
  });
  assert.equal(port.starts.length, 1);
  const executionId = port.starts[0]!.executionId;
  await first.shutdown();
  assert.equal(port.listeners(), 0, "shutdown unsubscribes the execution port");

  second = createMindRuntimeInst({
    ...harness.options,
    clock,
    model: createFakeProvider([]),
  });
  const restored = await second.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.equal(
    restored.recovery.stages.find(
      (stage) => stage.name === "execution"
    )?.status,
    "partial"
  );
  assert.ok(restored.executionRecovery !== null);
  assert.ok(restored.executionRecovery.checked >= 1);
  assert.equal(
    port.starts.length,
    1,
    "restore must not start a duplicate external execution"
  );
  const record = await journal.get(executionId);
  assert.ok(record, "the journal record survives shutdown");
  assert.equal(record.notifications.length, 0);
  await second.shutdown();
  assert.equal(
    (await journal.get(executionId))?.executionId,
    executionId,
    "the journal remains readable after shutdown"
  );
});

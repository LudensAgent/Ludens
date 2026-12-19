import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import {
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import type {
  ExecutionBinding,
  ExecutionControlRecord,
  ExecutionOrigin,
  ExecutionPort,
  ExecutionRuntime,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
  NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";
import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type { ResourceBinding } from "@ludensagent/core/extensions/types.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import { createHookManager } from "@ludensagent/core/hooks/manager.ts";
import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning/profiles.ts";
import {
  createMindRuntimeInst,
  isMindRuntimeError,
} from "@ludensagent/core/runtime/index.ts";
import type {
  MindRuntimeExecutionOptions,
  MindRuntimeInstOptions,
} from "@ludensagent/core/runtime/types.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createInMemoryResearchArtifactStore } from "@ludensagent/core/subagents/artifact-store.ts";
import { SUBAGENT_COMPUTE_BINDING } from "@ludensagent/core/subagents/execution-port.ts";
import type {
  DelegatedResearchResources,
  SharedAdmissionWindow,
} from "@ludensagent/core/subagents/types.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
  type FakeProvider,
} from "../agent/helpers.ts";
import { createClock } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  createRuntimeHarness,
  expectRuntimeError,
  readSessionRecords,
  waitFor,
  type RuntimeHarness,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 6,
  },
});

const binding: ExecutionBinding = {
  portId: "fake_port",
  scopeId: "scope_1",
};

const allowAll = {
  async check() {
    return { allowed: true as const };
  },
};

function createFakePort(): {
  port: ExecutionPort;
  starts: ExternalExecutionRequest[];
  statusCalls: string[];
  emit(event: ExternalExecutionEvent): void;
} {
  const listeners = new Set<
    (event: ExternalExecutionEvent) => void
  >();
  const starts: ExternalExecutionRequest[] = [];
  const statusCalls: string[] = [];
  return {
    starts,
    statusCalls,
    port: {
      binding,
      async start(request) {
        starts.push(request);
        return {
          kind: "accepted",
          snapshot: {
            executionId: request.executionId,
            status: "running",
            revision: 1,
            observedAt: request.validity?.observedAt ?? 1_000,
            summary: "accepted",
          },
        };
      },
      async getStatus(executionId) {
        statusCalls.push(executionId);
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
    emit(event) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

function completedEvent(
  executionId: string,
  occurredAt: number
): ExternalExecutionEvent {
  return {
    eventId: `evt_${executionId}`,
    executionId,
    revision: 2,
    occurredAt,
    type: "completed",
    summary: "the long task finished",
    snapshot: {
      executionId,
      status: "completed",
      revision: 2,
      observedAt: occurredAt,
      summary: "the long task finished",
    },
  };
}

async function createHarness(
  provider: FakeProvider,
  overrides: Partial<MindRuntimeInstOptions> = {}
): Promise<RuntimeHarness> {
  return createRuntimeHarness(provider, profiles, overrides);
}

function preparedRecord(input: {
  executionId: string;
  origin: ExecutionOrigin;
  createdAt: number;
  key?: string;
  fingerprint?: string;
  refSync?: "none" | "pending" | "synced";
  binding?: ExecutionBinding;
  capability?: string;
}): ExecutionControlRecord {
  return {
    executionId: input.executionId,
    origin: input.origin,
    binding: input.binding ?? binding,
    capability: input.capability ?? "test__long_task",
    idempotencyKey: input.key ?? `key_${input.executionId}`,
    requestFingerprint:
      input.fingerprint ?? `fingerprint_${input.executionId}`,
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    knowledge: "known",
    refSync: input.refSync ?? "none",
    notifications: [],
  };
}

async function toolExecutionIds(
  harness: RuntimeHarness,
  sessionId: string
): Promise<string[]> {
  const transcript = await harness.storage.read(async (stores) =>
    stores.transcript.read(sessionId)
  );
  return transcript.flatMap((entry) => {
    const message = entry.message;
    const externalExecutionId =
      message.metadata?.externalExecutionId;
    return message.role === "tool" &&
      typeof externalExecutionId === "string"
      ? [externalExecutionId]
      : [];
  });
}

async function seedPreparedPages(input: {
  journal: ExecutionJournal;
  sessionId: string;
  turnId: string;
  runId: string;
  count: number;
  createdAt: number;
  prefix: string;
  binding: ExecutionBinding;
  capability: string;
}): Promise<void> {
  for (let index = 0; index < input.count; index += 1) {
    await input.journal.reserve(
      preparedRecord({
        executionId: `exec_${input.prefix}_${index}`,
        origin: {
          sessionId: input.sessionId,
          turnId: input.turnId,
          runId: input.runId,
          toolCallId: `call_${input.prefix}_${index}`,
        },
        createdAt: input.createdAt + index,
        binding: input.binding,
        capability: input.capability,
        key: `key_${input.prefix}_${index}`,
        fingerprint: `fp_${input.prefix}_${index}`,
      })
    );
  }
}

function noticeDelivery(input: {
  executionId: string;
  id: string;
  origin: ExecutionOrigin;
  occurredAt: number;
  summary: string;
  stage: "pending_observation" | "settled";
  attempts: number;
}): NoticeDeliveryRecord {
  return {
    notice: {
      id: input.id,
      executionId: input.executionId,
      origin: input.origin,
      revision: 2,
      type: "completed",
      occurredAt: input.occurredAt,
      summary: input.summary,
      resultRefs: [],
    },
    stage: input.stage,
    attempts: input.attempts,
  };
}

/** Seeds a terminal snapshot and pending notice without a live Port event. */
async function seedTerminalNotice(
  journal: ExecutionJournal,
  executionId: string,
  occurredAt: number,
  summary: string,
  attempts = 0
): Promise<void> {
  const record = await journal.get(executionId);
  assert.ok(record, "the execution record must exist");
  // Mirrors P6's persisted notice id derivation so recovery recognizes the
  // seeded terminal notice instead of appending a repair notice.
  const canonicalId = `execnotice_${createHash("sha256")
    .update(`${executionId}:2:completed`)
    .digest("hex")
    .slice(0, 32)}`;
  await journal.compareAndSet(
    {
      ...record,
      version: record.version + 1,
      updatedAt: occurredAt,
      phase: "accepted",
      knowledge: "known",
      lastKnown: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: occurredAt,
        summary,
      },
      notifications: [
        ...record.notifications,
        noticeDelivery({
          executionId,
          id: canonicalId,
          origin: record.origin,
          occurredAt,
          summary,
          stage: "pending_observation",
          attempts,
        }),
      ],
    },
    record.version
  );
}

function composeRuntime(
  context: { after(fn: () => unknown): void },
  harness: RuntimeHarness
) {
  context.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  context.after(() => runtime.shutdown());
  return runtime;
}

function longRunningTools(runtime: ExecutionRuntime) {
  return [
    testTool({
      name: "test__long_task",
      description: "Start a long external task.",
      executionMode: "long_running",
      sideEffect: "external",
      externalExecutionOwner: "p6",
      permissions: ["task:start"],
      parameters: {
        type: "object",
        properties: { value: { type: "string" } },
        additionalProperties: false,
      },
      handler: createLongRunningToolHandler({
        runtime,
        toolName: "test__long_task",
      }),
    }),
  ];
}

test("external execution composes, waits for the receipt barrier, and wakes through the same loop", async (t) => {
  const clock = createClock(1_000);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_long",
        name: "test__long_task",
        arguments: { value: "north" },
      },
    ]),
    textResponse("started"),
    textResponse("noticed"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  const runtime = composeRuntime(t, harness);

  const session = await runtime.createSession({
    worldSessionId: "world_execution",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "start a long task" },
  });
  assert.equal(result.status, "completed");
  assert.equal(port.starts.length, 1);
  const executionId = port.starts[0]!.executionId;
  assert.equal(port.starts[0]!.binding.portId, binding.portId);

  // A running execution blocks close.
  await assert.rejects(
    runtime.closeSession(session.id),
    expectRuntimeError("session_busy", "running execution blocks close")
  );

  port.emit(completedEvent(executionId, clock()));
  // The new-terminal trigger delivers without an explicit call and wakes the
  // same single AgentLoop. The first Run made exactly one model call.
  assert.equal(provider.requests.length, 1);
  await waitFor(
    () => provider.requests.length === 2,
    "notice wakeup after the terminal snapshot"
  );
  const afterDelivery = await journal.get(executionId);
  assert.equal(afterDelivery?.notifications[0]?.stage, "settled");
  assert.ok(afterDelivery?.notifications[0]?.turnId !== undefined);
  assert.ok(afterDelivery?.notifications[0]?.runId !== undefined);

  // A settled notice is not delivered twice.
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  assert.equal(provider.requests.length, 2);

  await runtime.closeSession(session.id);
  const status = await runtime.getSessionStatus(session.id);
  assert.equal(status.sessionStatus, "closed");
});

test("shutdown reports open external executions without canceling them", async (t) => {
  const clock = createClock(2_000);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_shutdown_exec",
        name: "test__long_task",
        arguments: { value: "east" },
      },
    ]),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_shutdown_execution",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "start" },
  });
  const executionId = port.starts[0]!.executionId;

  const report = await runtime.shutdown();
  assert.equal(report.status, "completed");
  assert.deepEqual(report.activeExecutions, [executionId]);
  assert.equal(port.starts.length, 1);
  assert.equal(
    port.statusCalls.length,
    0,
    "shutdown must not probe or cancel external executions"
  );
});

test("Run finalization delivers a notice that was pending before the Run", async (t) => {
  const clock = createClock(1_250);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_long",
        name: "test__long_task",
        arguments: { value: "west" },
      },
    ]),
    textResponse("acknowledged"),
    textResponse("noticed"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  const runtime = composeRuntime(t, harness);

  const session = await runtime.createSession({
    worldSessionId: "world_post_run_delivery",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "start a long task" },
  });
  // Drain the post-Run check from the first Run before seeding; the seeded
  // notice must only be delivered by the next Run's finalization.
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  const executionId = port.starts[0]!.executionId;
  await seedTerminalNotice(
    journal,
    executionId,
    clock(),
    "completed while idle"
  );

  assert.equal(provider.requests.length, 1);
  await runtime.run({
    trigger: { type: "user_input", content: "acknowledge" },
  });
  await waitFor(
    () => provider.requests.length === 3,
    "post-Run notice wakeup"
  );
  const record = await journal.get(executionId);
  assert.equal(record?.notifications[0]?.stage, "settled");
  assert.ok(record?.notifications[0]?.turnId !== undefined);
  assert.ok(record?.notifications[0]?.runId !== undefined);
});

test("restore recovers execution evidence and delivers pending notices without rerunning work", async (t) => {
  const clock = createClock(1_500);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const providerA = createFakeProvider([
    toolResponse([
      {
        id: "call_restore",
        name: "test__long_task",
        arguments: { value: "south" },
      },
    ]),
  ]);
  const harness = await createHarness(providerA, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_restore",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "start a long task" },
  });
  const executionId = port.starts[0]!.executionId;
  await runtimeA.deliverPendingNotices(session.id);
  await seedTerminalNotice(
    journal,
    executionId,
    clock(),
    "completed before restart"
  );

  // A prepared record that was never dispatched must be reported, not rerun.
  const history = await readSessionRecords(harness.storage, session.id);
  const now = clock();
  await journal.reserve(
    preparedRecord({
      executionId: "exec_prepared",
      origin: {
        sessionId: session.id,
        turnId: history.turns[0]!.id,
        runId: history.runs[0]!.id,
        toolCallId: "call_prepared",
      },
      createdAt: now,
      key: "key_prepared",
      fingerprint: "fingerprint_prepared",
    })
  );
  await runtimeA.shutdown();

  const providerB = createFakeProvider([textResponse("noticed")]);
  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: providerB,
  });
  t.after(() => runtimeB.shutdown());

  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.ok(
    restored.issues.some((issue) =>
      issue.includes("prepared_not_dispatched")
    ),
    "restore issues must report the prepared record"
  );
  assert.equal(restored.observedNotices, 1);
  assert.ok(restored.executionRecovery !== null);
  assert.ok(restored.executionRecovery.checked >= 2);
  assert.ok(
    restored.executionRecovery.issues.some(
      (issue) => issue.code === "prepared_not_dispatched"
    ),
    "the recovery report must carry prepared_not_dispatched"
  );
  assert.equal(
    restored.recovery.stages.find(
      (stage) => stage.name === "execution"
    )?.status,
    "partial"
  );
  // Wakeup cannot start while lifecycle state is changing; the persisted
  // stage is pending_wakeup, not a lost notice.
  assert.equal(
    (await journal.get(executionId))?.notifications[0]?.stage,
    "pending_wakeup"
  );
  assert.equal(providerB.requests.length, 0);

  assert.equal(await runtimeB.deliverPendingNotices(session.id), 1);
  await waitFor(
    () => providerB.requests.length === 1,
    "notice wakeup request"
  );
  assert.equal(providerB.requests.length, 1);
  assert.equal(
    (await journal.get(executionId))?.notifications[0]?.stage,
    "settled"
  );
  assert.equal(
    port.starts.length,
    1,
    "recovery must not start another external execution"
  );
});

test("a wakeup Run that fails still settles the delivered notice", async (t) => {
  const clock = createClock(9_500);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const providerA = createFakeProvider([
    toolResponse([
      {
        id: "call_wakeup_retry",
        name: "test__long_task",
        arguments: { value: "wakeup" },
      },
    ]),
  ]);
  const harness = await createHarness(providerA, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_wakeup_retry",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "start" },
  });
  assert.equal(await runtimeA.deliverPendingNotices(session.id), 0);
  const executionId = port.starts[0]!.executionId;
  await seedTerminalNotice(
    journal,
    executionId,
    clock(),
    "completed for wakeup retry"
  );
  await runtimeA.shutdown();

  // No model response: the wakeup Run fails, and the notice stays pending.
  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeB.shutdown());
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.equal(await runtimeB.deliverPendingNotices(session.id), 1);
  const record = await journal.get(executionId);
  // The wakeup Run started and then failed; the notice was observed and its
  // wakeup is settled, so it must not be redelivered.
  assert.equal(record?.notifications[0]?.stage, "settled");
});

test("shutdown completes with a pending retry timer", async (t) => {
  const clock = createClock(9_875);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const providerA = createFakeProvider([
    toolResponse([
      {
        id: "call_shutdown_timer",
        name: "test__long_task",
        arguments: { value: "shutdown" },
      },
    ]),
  ]);
  const harness = await createHarness(providerA, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_shutdown_timer",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "start" },
  });
  assert.equal(await runtimeA.deliverPendingNotices(session.id), 0);
  const executionId = port.starts[0]!.executionId;
  await seedTerminalNotice(
    journal,
    executionId,
    clock(),
    "completed for shutdown"
  );
  await runtimeA.shutdown();

  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeB.shutdown());
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.observedNotices, 1);
  // Restore left a pending_wakeup retry timer. Shutdown disposes the
  // composition, which clears the timer; the cleared timer is not externally
  // observable, so this is a shutdown-path regression test.
  await runtimeB.shutdown();
});

test("restore reports a non-retryable pending notice as partial", async (t) => {
  const clock = createClock(7_000);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_exhausted_notice",
        name: "test__long_task",
        arguments: { value: "north" },
      },
    ]),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_exhausted_notice",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "start" },
  });
  const executionId = port.starts[0]!.executionId;
  await seedTerminalNotice(
    journal,
    executionId,
    clock(),
    "completed but delivery exhausted",
    5
  );
  await runtime.shutdown();

  const reopened = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => reopened.shutdown());
  const restored = await reopened.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.equal(
    restored.recovery.stages.find(
      (stage) => stage.name === "notice"
    )?.status,
    "partial"
  );
  assert.equal(
    restored.issues.some((issue) =>
      issue.includes("no automatic retry")
    ),
    true
  );
});

test("restore without a P6 runtime reports unreconciled open external executions", async (t) => {
  const clock = createClock(6_500);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const providerA = createFakeProvider([
    toolResponse([
      {
        id: "call_open",
        name: "test__long_task",
        arguments: { value: "east" },
      },
    ]),
  ]);
  const harness = await createHarness(providerA, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_open_ref",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "start a long task" },
  });
  assert.equal(port.starts.length, 1);
  await runtimeA.shutdown();

  const { execution: _execution, ...withoutExecution } = harness.options;
  const runtimeB = createMindRuntimeInst({
    ...withoutExecution,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeB.shutdown());
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.equal(
    restored.recovery.stages.find(
      (stage) => stage.name === "execution"
    )?.status,
    "blocked"
  );
  assert.ok(
    restored.issues.some((issue) =>
      issue.includes("have no P6 runtime for their binding")
    ),
    "an open ref without a runtime must be reported"
  );
  await assert.rejects(
    runtimeB.closeSession(session.id),
    expectRuntimeError(
      "session_busy",
      "an open external execution ref blocks close"
    )
  );
});

test("restore keeps each execution port on its own binding", async (t) => {
  const clock = createClock(5_500);
  const gamePort = createFakePort();
  const gameJournal = createInMemoryExecutionJournal();
  const researchJournal = createInMemoryExecutionJournal();
  const artifacts = createInMemoryResearchArtifactStore();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_game",
        name: "test__long_task",
        arguments: { value: "north" },
      },
      {
        id: "call_research",
        name: "subagent__research",
        arguments: { task: "binding isolation" },
      },
    ]),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal: gameJournal,
      port: gamePort.port,
      tools: longRunningTools,
    },
    subagents: {
      runner: {
        run() {
          // Never settles: the research execution stays running.
          return new Promise(() => undefined);
        },
      },
      resolveWork(request) {
        return researchWorkSpec(request.sessionId);
      },
      artifacts,
      journal: researchJournal,
    },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_binding_isolation",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "start both" },
  });
  assert.equal(gamePort.starts.length, 1);
  const gameId = gamePort.starts[0]!.executionId;

  await waitFor(async () => {
    const page = await researchJournal.listPending({
      sessionId: session.id,
      limit: 10,
    });
    return page.records.length > 0;
  }, "accepted research record");
  const researchId = (
    await researchJournal.listPending({
      sessionId: session.id,
      limit: 10,
    })
  ).records[0]!.executionId;

  await runtimeA.shutdown();
  gamePort.statusCalls.length = 0;
  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([textResponse("noticed")]),
  });
  t.after(() => runtimeB.shutdown());
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.ok(gamePort.statusCalls.includes(gameId));
  assert.ok(
    !gamePort.statusCalls.includes(researchId),
    "the game port must never be asked about a research execution"
  );
  assert.equal(
    (await researchJournal.get(researchId))?.binding.portId,
    SUBAGENT_COMPUTE_BINDING.portId
  );
});

test("restore reports recovery and delivery failures without claiming readiness", async (t) => {
  // Recovery uses its default page size (50); composition delivery uses 100.
  const cases = [
    { label: "recovery", failLimit: 50 },
    { label: "delivery", failLimit: 100 },
  ];
  for (const item of cases) {
    await t.test(item.label, async (t2) => {
      const base = createInMemoryExecutionJournal();
      const journal: ExecutionJournal = {
        reserve: (record) => base.reserve(record),
        get: (executionId) => base.get(executionId),
        findByKey: (binding, sessionId, key) =>
          base.findByKey(binding, sessionId, key),
        compareAndSet: (record, expectedVersion) =>
          base.compareAndSet(record, expectedVersion),
        async listPending(input) {
          if (input.limit === item.failLimit) {
            throw new Error("journal unavailable");
          }
          return base.listPending(input);
        },
      };
      const storage = createInMemorySessionStorage();
      await storage.init();
      t2.after(() => storage.close());
      const deliveryErrors: unknown[] = [];
      const options: MindRuntimeInstOptions = {
        model: createFakeProvider([textResponse("one")]),
        storage,
        prompts: {
          systemPrompt: () => "SYSTEM",
          runtimeInstructions: () => "",
        },
        profiles,
        clock: createClock(7_000),
        events: {
          onError(error) {
            deliveryErrors.push(error);
          },
        },
        execution: { journal, port: createFakePort().port },
      };
      const runtimeA = createMindRuntimeInst(options);
      const session = await runtimeA.createSession({
        worldSessionId: `world_failure_${item.label}`,
      });
      await runtimeA.run({
        trigger: { type: "user_input", content: "hello" },
      });
      await runtimeA.shutdown();

      const runtimeB = createMindRuntimeInst({
        ...options,
        model: createFakeProvider([textResponse("two")]),
      });
      t2.after(() => runtimeB.shutdown());
      const restored = await runtimeB.restoreSession(session.id);
      assert.equal(restored.ready, false);
      assert.ok(
        restored.issues.some((issue) =>
          item.label === "recovery"
            ? issue.includes("recovery failed")
            : issue.includes("notice delivery failed")
        ),
        `${item.label} failure must be reported`
      );
      if (item.label === "delivery") {
        assert.ok(
          deliveryErrors.length >= 1,
          "scheduled delivery failures reach events.onError"
        );
      }
    });
  }
});

test("restore reports P1 interrupted-run repairs", async (t) => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  t.after(() => storage.close());
  const seedClock = createClock(8_000);
  const seed = createSessionManager({
    storage,
    clock: seedClock,
    generateId: (prefix) => `${prefix}_seed`,
  });
  const session = await seed.create("world_interrupted");
  const turn = await seed.createTurn(session.id, {
    type: "user_input",
    content: "crash",
  });
  await seed.updateTurnStatus(session.id, turn.id, "running");
  const run = await seed.createRun(session.id, turn.id, "fast");
  await seed.updateRunStatus(session.id, run.id, "running");

  const runtime = createMindRuntimeInst({
    model: createFakeProvider([]),
    storage,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "",
    },
    profiles,
    clock: createClock(8_100),
  });
  t.after(() => runtime.shutdown());
  const restored = await runtime.restoreSession(session.id);
  assert.equal(restored.ready, true);
  assert.ok(
    restored.issues.some((issue) =>
      issue.includes("P1 repaired interrupted runs")
    ),
    "interrupted runs must be reported as a P1 repair"
  );
});

test("execution runtime cleanup failure is reported on close", async (t) => {
  const clock = createClock(8_500);
  const journal = createInMemoryExecutionJournal();
  const port = createFakePort();
  const throwingPort: ExecutionPort = {
    ...port.port,
    subscribe(listener) {
      const unsubscribe = port.port.subscribe(listener);
      return () => {
        unsubscribe();
        throw new Error("unsubscribe failed");
      };
    },
  };
  const harness = await createHarness(createFakeProvider([]), {
    clock,
    execution: { journal, port: throwingPort },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_cleanup_failure",
  });
  await assert.rejects(
    runtime.closeSession(session.id),
    /unsubscribe failed/
  );
});

test("execution origin must belong to the current tool call and run", async (t) => {
  const clock = createClock(1_750);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const observed: string[] = [];
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_forged",
        name: "test__forged_start",
        arguments: {},
      },
    ]),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: (runtime) => [
        testTool({
          name: "test__forged_start",
          executionMode: "long_running",
          sideEffect: "external",
          externalExecutionOwner: "p6",
          permissions: ["task:start"],
          async handler(_args, context) {
            for (const [toolCallId, runId] of [
              ["call_unknown", context.runId],
              [context.toolCallId, "run_wrong"],
            ] as const) {
              try {
                await runtime.start(
                  {
                    sessionId: context.sessionId,
                    turnId: context.turnId,
                    runId,
                    toolCallId,
                    capability: "test__forged_start",
                    arguments: {},
                  },
                  { sessionId: context.sessionId, actor: "agent" },
                  context.signal
                );
                observed.push("accepted");
              } catch (error) {
                observed.push(
                  error instanceof Error
                    ? error.message
                    : "unknown rejection"
                );
              }
            }
            return {
              status: "failed",
              content: "forged origins were rejected",
            };
          },
        }),
      ],
    },
  });
  const runtime = composeRuntime(t, harness);

  const session = await runtime.createSession({
    worldSessionId: "world_forged",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "try a forged start" },
  });
  assert.equal(observed.length, 2);
  assert.match(observed[0] ?? "", /no assistant message/);
  assert.match(observed[1] ?? "", /another run or turn/);
  assert.equal(port.starts.length, 0);
  assert.equal(
    (await journal.listPending({ sessionId: session.id, limit: 10 }))
      .records.length,
    0
  );
});

test("the receipt barrier keeps an orphan notice pending and retries at the persisted stage", async (t) => {
  const clock = createClock(2_000);
  const journal = createInMemoryExecutionJournal();
  const port = createFakePort();
  const provider = createFakeProvider([textResponse("idle")]);
  const harness = await createHarness(provider, {
    clock,
    execution: { journal, port: port.port },
  });
  const runtime = composeRuntime(t, harness);

  const session = await runtime.createSession({
    worldSessionId: "world_orphan",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "say idle" },
  });

  const history = await readSessionRecords(
    harness.storage,
    session.id
  );
  const turn = history.turns[0]!;
  const run = history.runs[0]!;
  const executionId = "exec_orphan";
  const origin = {
    sessionId: session.id,
    turnId: turn.id,
    runId: run.id,
    toolCallId: "call_missing",
  };
  const now = clock();
  const reserved = await journal.reserve(
    preparedRecord({
      executionId,
      origin,
      createdAt: now,
      key: "key_orphan",
      fingerprint: "fingerprint_orphan",
      refSync: "synced",
    })
  );
  assert.equal(reserved.kind, "created");
  await journal.compareAndSet(
    {
      ...reserved.record,
      version: 1,
      phase: "accepted",
      lastKnown: {
        executionId,
        status: "completed",
        revision: 2,
        observedAt: now,
        summary: "orphan completion",
      },
      notifications: [
        noticeDelivery({
          executionId,
          id: "notice_orphan",
          origin,
          occurredAt: now,
          summary: "orphan completion",
          stage: "pending_observation",
          attempts: 0,
        }),
      ],
    },
    0
  );

  await assert.rejects(
    runtime.closeSession(session.id),
    expectRuntimeError(
      "session_busy",
      "an unsettled notice blocks close"
    )
  );

  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  const first = await journal.get(executionId);
  assert.equal(first?.notifications[0]?.stage, "pending_observation");
  assert.equal(first?.notifications[0]?.attempts, 1);
  assert.match(
    first?.notifications[0]?.lastError ?? "",
    /no assistant message/
  );

  // A second pass retries from the journaled stage instead of starting over.
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  const second = await journal.get(executionId);
  assert.equal(second?.notifications[0]?.attempts, 2);

  // A settled notice on a record that is still pending for Ref sync is not
  // delivered again.
  const settled = await journal.reserve(
    preparedRecord({
      executionId: "exec_settled",
      origin: { ...origin, toolCallId: "call_settled" },
      createdAt: now,
      key: "key_settled",
      fingerprint: "fingerprint_settled",
    })
  );
  assert.equal(settled.kind, "created");
  await journal.compareAndSet(
    {
      ...settled.record,
      version: 1,
      phase: "accepted",
      lastKnown: {
        executionId: "exec_settled",
        status: "completed",
        revision: 2,
        observedAt: now,
        summary: "already delivered",
      },
      refSync: "pending",
      notifications: [
        noticeDelivery({
          executionId: "exec_settled",
          id: "notice_settled",
          origin: { ...origin, toolCallId: "call_settled" },
          occurredAt: now,
          summary: "already delivered",
          stage: "settled",
          attempts: 1,
        }),
      ],
    },
    0
  );
  const settledBefore = await journal.get("exec_settled");
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  assert.deepEqual(
    (await journal.get("exec_settled"))?.notifications,
    settledBefore?.notifications
  );
});

test("a transient delivery failure retries on the bounded timer", async (t) => {
  const clock = createClock(2_500);
  const journal = createInMemoryExecutionJournal();
  const port = createFakePort();
  let releaseGate!: (value: ReturnType<typeof textResponse>) => void;
  const gate = new Promise<ReturnType<typeof textResponse>>(
    (resolve) => {
      releaseGate = resolve;
    }
  );
  let gateEntered = false;
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_timer",
        name: "test__long_task",
        arguments: { value: "timer" },
      },
    ]),
    () => {
      gateEntered = true;
      return gate;
    },
    textResponse("noticed"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_retry_timer",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "start" },
  });
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  const executionId = port.starts[0]!.executionId;

  // A terminal notice arrives while another Run is still active. P5 defers
  // it; the composition must retry on its bounded timer.
  const activeRun = runtime.run({
    trigger: { type: "user_input", content: "wait" },
  });
  await waitFor(() => gateEntered, "active Run model call");
  port.emit(completedEvent(executionId, clock()));

  await waitFor(async () => {
    const record = await journal.get(executionId);
    return (record?.notifications[0]?.attempts ?? 0) >= 1;
  }, "first deferred delivery attempt");
  const first = await journal.get(executionId);
  assert.equal(first?.notifications[0]?.stage, "pending_observation");
  assert.match(
    first?.notifications[0]?.lastError ?? "",
    /run is active/
  );

  const deadline = Date.now() + 2_500;
  let current: ExecutionControlRecord | null = first;
  while (
    (current?.notifications[0]?.attempts ?? 0) < 2 &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    current = await journal.get(executionId);
  }
  assert.ok(
    (current?.notifications[0]?.attempts ?? 0) >= 2,
    "the bounded retry timer must retry a deferred notice"
  );

  releaseGate(textResponse("released"));
  await activeRun;
  await waitFor(async () => {
    const record = await journal.get(executionId);
    return record?.notifications[0]?.stage === "settled";
  }, "notice settles after the Run");
});

test("a contended Journal update retries on the bounded timer", async (t) => {
  const clock = createClock(9_500);
  const base = createInMemoryExecutionJournal();
  let failWrites = false;
  const journal: ExecutionJournal = {
    reserve: (record) => base.reserve(record),
    get: (executionId) => base.get(executionId),
    findByKey: (binding, sessionId, key) =>
      base.findByKey(binding, sessionId, key),
    compareAndSet: async (record, expectedVersion) => {
      if (failWrites) {
        throw new ExecutionError(
          "stale_snapshot",
          "journal write was contended"
        );
      }
      return base.compareAndSet(record, expectedVersion);
    },
    listPending: (input) => base.listPending(input),
  };
  const port = createFakePort();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_contended",
        name: "test__long_task",
        arguments: { value: "contended" },
      },
    ]),
    textResponse("noticed"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_contended_delivery",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "start" },
  });
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  const executionId = port.starts[0]!.executionId;
  await seedTerminalNotice(
    journal,
    executionId,
    clock(),
    "completed for contention"
  );

  failWrites = true;
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  failWrites = false;

  const deadline = Date.now() + 2_500;
  let record = await journal.get(executionId);
  while (
    (record?.notifications[0]?.attempts ?? 0) < 1 &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    record = await journal.get(executionId);
  }
  assert.ok(
    (record?.notifications[0]?.attempts ?? 0) >= 1,
    "the bounded timer must retry a contended delivery"
  );
  assert.equal(record?.notifications[0]?.stage, "settled");
});

test("observability wrappers are installed once and metrics do not double-count", async (t) => {
  const metrics = createMetricsCollector({ clock: createClock(3_000) });
  const provider = createFakeProvider([
    textResponse("hello"),
    textResponse("again"),
  ]);
  const harness = await createHarness(provider, {
    observability: { metrics },
  });
  const runtime = composeRuntime(t, harness);

  await runtime.createSession({ worldSessionId: "world_metrics" });
  await runtime.run({
    trigger: { type: "user_input", content: "hello" },
  });
  assert.equal(metrics.snapshot().byKind.model.calls, 1);
  assert.equal(provider.requests.length, 1);

  await runtime.run({
    trigger: { type: "user_input", content: "again" },
  });
  // One fact per model call; a second wrapper would double this to 4.
  assert.equal(metrics.snapshot().byKind.model.calls, 2);
});

test("a failing hook does not fail the Run or suppress metrics", async (t) => {
  const hooks = createHookManager();
  t.after(() => hooks.dispose());
  hooks.register({
    id: "failing",
    events: ["model:before"],
    timeoutMs: 1_000,
    async handle() {
      throw new Error("hook failed");
    },
  });
  const metrics = createMetricsCollector({ clock: createClock(3_500) });
  const provider = createFakeProvider([textResponse("hello")]);
  const harness = await createHarness(provider, {
    observability: { hooks, metrics },
  });
  const runtime = composeRuntime(t, harness);

  await runtime.createSession({ worldSessionId: "world_hook_failure" });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "hello" },
  });
  assert.equal(result.status, "completed");
  assert.equal(metrics.snapshot().byKind.model.calls, 1);
  const drained = await hooks.flush({
    deadlineAt: Date.now() + 2_000,
  });
  assert.ok(drained.failed >= 1);
});

function researchOutcome(taskId: string, now: number) {
  return {
    taskId,
    status: "completed" as const,
    report: {
      summary:
        "A furnace needs eight cobblestone. " + "C".repeat(600),
      conclusions: [
        {
          statement: "A furnace needs eight cobblestone.",
          kind: "supported" as const,
          evidenceIds: ["ev_1"],
        },
      ],
      limitations: [
        `L1-${"a".repeat(350)}`,
        `L2-${"b".repeat(350)}`,
        `L3-${"c".repeat(350)}`,
      ],
    },
    evidence: [
      {
        id: "ev_1",
        source: "tool_result" as const,
        exposure: "snippet" as const,
        retrievedAt: now,
        excerpt: "fact",
        contentHash: "hash",
      },
    ],
    references: [],
    completeness: "complete" as const,
    truncated: false,
    modelCalls: 1,
    toolCalls: 0,
    durationMs: 5,
    usage: {
      usageReportedCalls: 1,
      usageMissingCalls: 0,
      unsettledCalls: 0,
    },
  };
}

function researchWorkSpec(sessionId: string) {
  const resources: DelegatedResearchResources = {
    childSessionId: "ses_child_research",
    delegationId: "delegation_1",
    generation: 1,
    tools: createToolRegistry(),
    isActive: () => true,
    async release() {},
  };
  return {
    profile: {
      mode: "fast" as const,
      provider: "fake",
      model: "fast-model",
      maxModelCalls: 2,
      maxToolCalls: 1,
      maxDurationMs: 5_000,
      maxOutputTokens: 100,
      context: {
        mode: "fast" as const,
        budget: { maxInputTokens: 2_000, maxOutputTokens: 100 },
        maxHistoryMessages: 10,
        maxDynamicEntries: 4,
        retrieval: "minimal" as const,
      },
    },
    budget: {
      maxModelCalls: 2,
      maxToolCalls: 1,
      maxDurationMs: 5_000,
      maxInputTokensPerCall: 2_000,
      maxOutputTokensPerCall: 100,
      maxTotalInputTokens: 4_000,
      maxTotalOutputTokens: 400,
      maxResultBytes: 12_000,
      maxEvidenceItems: 4,
    },
    grant: {
      delegationId: "delegation_1",
      ownerSessionId: sessionId,
      principalKey: "principal",
      providerIds: ["knowledge_1"],
      toolNames: ["resource__query"],
      expiresAt: 100_000,
      authorizationVersion: "v1",
    },
    resources,
  };
}

test("subagent composition registers bounded research tools and releases its admission lease", async (t) => {
  const clock = createClock(4_000);
  const researchJournal = createInMemoryExecutionJournal();
  const artifacts = createInMemoryResearchArtifactStore();
  const leases: string[] = [];
  const released: string[] = [];
  const admission: SharedAdmissionWindow = {
    acquireReadLease(input) {
      const lease = {
        id: `lease_${leases.length + 1}`,
        ownerSessionId: input.ownerSessionId,
        kind: input.kind,
      };
      leases.push(lease.id);
      return { kind: "acquired", lease, nested: false };
    },
    releaseReadLease(lease) {
      released.push(lease.id);
      return true;
    },
    async submitStructuralChange(input) {
      return { kind: "committed", value: await input.commit() };
    },
    snapshot() {
      return {
        readLeases: leases.length - released.length,
        committing: false,
        byOwner: {},
      };
    },
  };
  let resolvedSessionId: string | undefined;
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_research",
        name: "subagent__research",
        arguments: {
          task: "How many cobblestone does a furnace need?",
        },
      },
    ]),
    textResponse("research started"),
    textResponse("research noticed"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal: createInMemoryExecutionJournal(),
      port: createFakePort().port,
    },
    subagents: {
      runner: {
        async run(input) {
          await input.resources.release();
          // A second release must be a no-op for the composition lease.
          await input.resources.release();
          return researchOutcome(input.config.taskId, clock());
        },
      },
      resolveWork(request) {
        resolvedSessionId = request.sessionId;
        return researchWorkSpec(request.sessionId);
      },
      artifacts,
      journal: researchJournal,
      admission,
    },
  });
  const runtime = composeRuntime(t, harness);

  const session = await runtime.createSession({
    worldSessionId: "world_research",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "research this" },
  });
  assert.equal(result.status, "completed");
  assert.equal(resolvedSessionId, session.id);
  assert.deepEqual(leases, ["lease_1"]);

  const executionId = (
    await toolExecutionIds(harness, session.id)
  )[0];
  assert.ok(executionId, "the tool result carries the execution id");

  await waitFor(async () => {
    const record = await researchJournal.get(executionId);
    return (
      record?.lastKnown?.status === "completed" &&
      record.notifications.length === 1
    );
  }, "research completion and notice");
  const record = await researchJournal.get(executionId);
  assert.ok(record);
  assert.equal(record.origin.sessionId, session.id);
  assert.equal(record.binding.portId, SUBAGENT_COMPUTE_BINDING.portId);
  assert.deepEqual(
    released,
    ["lease_1"],
    "the runner releases the admission lease when it finishes"
  );

  const callsBeforeNotice = provider.requests.length;
  assert.equal(callsBeforeNotice, 1);
  // The post-Run delivery starts its wakeup Run without blocking the caller.
  await waitFor(
    () => provider.requests.length === 2,
    "research notice wakeup"
  );
  await waitFor(async () => {
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    return records.turns.every(
      (turn) =>
        turn.status === "completed" ||
        turn.status === "interrupted" ||
        turn.status === "failed"
    );
  }, "research wakeup completion");
  // An explicit call after the wakeup Run is idempotent.
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  const settled = await researchJournal.get(executionId);
  assert.equal(settled?.notifications[0]?.stage, "settled");
  assert.equal(provider.requests.length, 2);

  // P8 §9.5: the research observation carries status, conclusion,
  // completeness, evidence ids, and the report reference.
  const deliveredTranscript = await harness.storage.read(
    async (stores) => stores.transcript.read(session.id)
  );
  const noticeId = settled?.notifications[0]?.notice.id;
  const observations = deliveredTranscript.filter((entry) =>
    entry.message.metadata?.contextRefs?.includes(noticeId ?? "")
  );
  assert.equal(observations.length, 1);
  const content = observations[0]!.message.content ?? "";
  assert.match(content, /completeness=complete/);
  assert.match(content, /evidence=ev_1/);
  assert.match(content, /limitations=3:/);
  assert.match(content, /report=research:/);
  assert.ok(content.includes(`Research completed ${executionId}`));
  assert.ok(content.includes(`research:${executionId}`));
  assert.ok(content.includes("A furnace needs eight cobblestone."));
});

test("a failed research observation includes the execution id and status", async (t) => {
  const clock = createClock(9_800);
  const journal = createInMemoryExecutionJournal();
  const artifacts = createInMemoryResearchArtifactStore();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_failed_research",
        name: "subagent__research",
        arguments: { task: "research fails" },
      },
    ]),
    textResponse("noticed"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    subagents: {
      runner: {
        async run(input) {
          await input.resources.release();
          return {
            taskId: input.config.taskId,
            status: "failed",
            evidence: [],
            references: [],
            completeness: "partial",
            truncated: true,
            modelCalls: 1,
            toolCalls: 0,
            durationMs: 5,
            usage: {
              usageReportedCalls: 1,
              usageMissingCalls: 0,
              unsettledCalls: 0,
            },
            failure: {
              code: "research_failed",
              message: "the research provider failed",
            },
          };
        },
      },
      resolveWork(request) {
        return researchWorkSpec(request.sessionId);
      },
      artifacts,
      journal,
    },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_failed_research",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "research" },
  });
  const executionId = (
    await toolExecutionIds(harness, session.id)
  )[0];
  assert.ok(executionId);

  await waitFor(async () => {
    const record = await journal.get(executionId);
    return record?.notifications[0]?.stage === "settled";
  }, "failed research notice");
  const noticeId = (await journal.get(executionId))?.notifications[0]
    ?.notice.id;
  const delivered = await harness.storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const observation = delivered.find((entry) =>
    entry.message.metadata?.contextRefs?.includes(noticeId ?? "")
  );
  const content = observation?.message.content ?? "";
  assert.ok(content.includes(`Research failed ${executionId}`));
  assert.match(content, /completeness=partial/);
  assert.match(content, /report=none/);
});

test("invalid subagent work is rejected before any research runs", async (t) => {
  const blockedAdmission: SharedAdmissionWindow = {
    acquireReadLease() {
      return {
        kind: "blocked",
        blockers: [
          {
            kind: "structural_update",
            id: "change_1",
            reason: "a structural update is committing",
          },
        ],
      };
    },
    releaseReadLease() {
      return true;
    },
    async submitStructuralChange(input) {
      return { kind: "committed", value: await input.commit() };
    },
    snapshot() {
      return { readLeases: 0, committing: true, byOwner: {} };
    },
  };
  const cases = [
    {
      label: "grant owner does not match the parent Session",
      slug: "owner",
      owner: "ses_other",
      blocked: false,
      runs: false,
      sameChild: false,
      releaseThrows: false,
    },
    {
      label: "shared admission blocks the child run",
      slug: "blocked",
      owner: "parent",
      blocked: true,
      runs: false,
      sameChild: false,
      releaseThrows: false,
    },
    {
      label: "child Session equals the parent Session",
      slug: "same_child",
      owner: "parent",
      blocked: false,
      runs: false,
      sameChild: true,
      releaseThrows: false,
    },
    {
      label: "resource release failure is reported",
      slug: "release_failure",
      owner: "ses_other",
      blocked: false,
      runs: false,
      sameChild: false,
      releaseThrows: true,
    },
    {
      label: "delegation without an admission window runs once",
      slug: "no_admission",
      owner: "parent",
      blocked: false,
      runs: true,
      sameChild: false,
      releaseThrows: false,
    },
  ];
  for (const item of cases) {
    await t.test(item.label, async (t2) => {
      const clock = createClock(4_500);
      const journal = createInMemoryExecutionJournal();
      const artifacts = createInMemoryResearchArtifactStore();
      let releases = 0;
      let runnerCalls = 0;
      const provider = createFakeProvider([
        toolResponse([
          {
            id: "call_research",
            name: "subagent__research",
            arguments: { task: "unbounded research" },
          },
        ]),
      ]);
      const harness = await createHarness(provider, {
        clock,
        tools: { accessPolicy: allowAll },
        subagents: {
          runner: {
            async run(input) {
              runnerCalls += 1;
              if (!item.runs) {
                throw new Error("the runner must not start");
              }
              await input.resources.release();
              return researchOutcome(input.config.taskId, clock());
            },
          },
          resolveWork(request) {
            const spec = researchWorkSpec(request.sessionId);
            return {
              ...spec,
              grant: {
                ...spec.grant,
                ownerSessionId:
                  item.owner === "parent"
                    ? request.sessionId
                    : item.owner,
              },
              resources: {
                ...spec.resources,
                ...(item.sameChild
                  ? { childSessionId: request.sessionId }
                  : {}),
                async release() {
                  releases += 1;
                  if (item.releaseThrows) {
                    throw new Error("resource lease leak");
                  }
                },
              },
            };
          },
          artifacts,
          journal,
          ...(item.blocked ? { admission: blockedAdmission } : {}),
        },
      });
      const runtime = composeRuntime(t2, harness);

      const session = await runtime.createSession({
        worldSessionId: `world_invalid_${item.slug}`,
      });
      await runtime.run({
        trigger: { type: "user_input", content: "research" },
      });
      if (item.runs) {
        await waitFor(
          () => runnerCalls === 1 && releases === 1,
          "research run"
        );
        assert.ok(
          (await toolExecutionIds(harness, session.id)).length > 0,
          `${item.label}: the accepted execution id must be in the tool result`
        );
      } else {
        assert.equal(runnerCalls, 0);
        assert.equal(releases, 1);
        assert.equal(
          (
            await journal.listPending({
              sessionId: session.id,
              limit: 10,
            })
          ).records.length,
          0
        );
        if (item.releaseThrows) {
          const transcript = await harness.storage.read(
            async (stores) => stores.transcript.read(session.id)
          );
          const content = transcript
            .map((entry) => entry.message)
            .filter((message) => message.role === "tool")
            .map((message) => message.content)
            .join("\n");
          assert.match(content, /resource release failed/);
        }
      }
    });
  }
});

test("composed execution configuration is rejected before a Session is persisted", async (t) => {
  const cases = [
    {
      label: "no execution port",
      execution: () => {
        const journal = createInMemoryExecutionJournal();
        return { journal };
      },
    },
    {
      label: "execution tool conflicts with a runtime tool",
      execution: () => ({
        journal: createInMemoryExecutionJournal(),
        port: createFakePort().port,
        tools: () => [
          testTool({ name: "reasoning__request_mode" }),
        ],
      }),
    },
  ];
  for (const item of cases) {
    await t.test(item.label, async (t2) => {
      const harness = await createHarness(
        createFakeProvider([]),
        { execution: item.execution() }
      );
      const runtime = composeRuntime(t2, harness);
      await assert.rejects(
        runtime.createSession({
          worldSessionId: `world_invalid_${item.label}`,
        }),
        expectRuntimeError("invalid_configuration", item.label)
      );
    });
  }
});

test("notice delivery is rejected while a Run is active", async (t) => {
  let release!: (value: ReturnType<typeof textResponse>) => void;
  const gate = new Promise<ReturnType<typeof textResponse>>(
    (resolve) => {
      release = resolve;
    }
  );
  let entered = false;
  const provider = createFakeProvider([
    () => {
      entered = true;
      return gate;
    },
  ]);
  const harness = await createHarness(provider);
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_busy_delivery",
  });

  const running = runtime.run({
    trigger: { type: "user_input", content: "wait" },
  });
  await waitFor(() => entered, "model call");
  await assert.rejects(
    runtime.deliverPendingNotices(session.id),
    expectRuntimeError("session_busy", "delivery during a Run")
  );
  release(textResponse("done"));
  assert.equal((await running).status, "completed");
});

test("an adapter execution port without an explicit Journal is rejected", async (t) => {
  const port = createFakePort();
  const adapter: GameAdapterPort = {
    manifest: {
      adapterId: "adapter_exec",
      gameId: "game_1",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: [],
    },
    getExecutionPort: () => port.port,
  };
  const resourceBinding: ResourceBinding = {
    adapterId: "adapter_exec",
    worldKey: "world_1",
    executionBindingKey: deriveExecutionBindingKey(binding),
  };
  const provider = createFakeProvider([textResponse("hello")]);
  const harness = await createHarness(provider, {
    adapter: {
      adapter,
      binding: resourceBinding,
      principalKey: "user_1",
    },
  });
  const runtime = composeRuntime(t, harness);

  await assert.rejects(
    runtime.createSession({ worldSessionId: "world_no_journal" }),
    expectRuntimeError(
      "invalid_configuration",
      "an adapter execution port requires a Journal"
    )
  );
});

test("execution and subagent options are validated at construction", async (t) => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  t.after(() => storage.close());
  const journal = createInMemoryExecutionJournal();
  const base: MindRuntimeInstOptions = {
    model: createFakeProvider([]),
    storage,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "",
    },
    profiles,
    clock: createClock(9_900),
  };
  const validRunner = {
    async run() {
      throw new Error("unused");
    },
  };
  const validResolve = () => {
    throw new Error("unused");
  };
  const cases: Array<{
    label: string;
    build: () => MindRuntimeInstOptions;
  }> = [
    {
      label: "originValidator",
      build: () => ({
        ...base,
        execution: { journal, originValidator: {} as never },
      }),
    },
    {
      label: "versionGuard",
      build: () => ({
        ...base,
        execution: { journal, versionGuard: {} as never },
      }),
    },
    {
      label: "execution tools",
      build: () => ({
        ...base,
        execution: {
          journal,
          port: createFakePort().port,
          tools: 1 as never,
        },
      }),
    },
    {
      label: "port binding",
      build: () => ({
        ...base,
        execution: {
          journal,
          port: {
            ...createFakePort().port,
            binding: { portId: "", scopeId: "s" },
          } as never,
        },
      }),
    },
    {
      label: "subagents object",
      build: () => ({ ...base, subagents: 1 as never }),
    },
    {
      label: "maxResultBytes",
      build: () => ({
        ...base,
        subagents: {
          runner: validRunner,
          resolveWork: validResolve,
          maxResultBytes: 511,
        },
      }),
    },
    {
      label: "runner",
      build: () => ({
        ...base,
        subagents: {
          runner: {} as never,
          resolveWork: validResolve,
        },
      }),
    },
    {
      label: "admission",
      build: () => ({
        ...base,
        subagents: {
          runner: validRunner,
          resolveWork: validResolve,
          admission: {} as never,
        },
      }),
    },
    {
      label: "resolveWork",
      build: () => ({
        ...base,
        subagents: {
          runner: validRunner,
          resolveWork: 1 as never,
        },
      }),
    },
    {
      label: "artifacts",
      build: () => ({
        ...base,
        subagents: {
          runner: validRunner,
          resolveWork: validResolve,
          artifacts: {} as never,
        },
      }),
    },
    {
      label: "subagents journal",
      build: () => ({
        ...base,
        subagents: {
          runner: validRunner,
          resolveWork: validResolve,
          journal: {} as never,
        },
      }),
    },
    {
      label: "execution journal methods",
      build: () => ({
        ...base,
        execution: { journal: {} as never },
      }),
    },
    {
      label: "execution port methods",
      build: () => ({
        ...base,
        execution: {
          journal,
          port: { binding } as never,
        },
      }),
    },
  ];
  for (const item of cases) {
    await t.test(item.label, () => {
      let thrown: unknown;
      try {
        createMindRuntimeInst(item.build());
      } catch (error) {
        thrown = error;
      }
      assert.ok(
        isMindRuntimeError(thrown),
        `${item.label} must fail with a runtime error`
      );
      assert.equal(thrown.code, "invalid_configuration");
    });
  }
});

test("restore pages through more than one recovery page", async (t) => {
  const clock = createClock(9_700);
  const journal = createInMemoryExecutionJournal();
  const port = createFakePort();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_legacy",
        name: "test__legacy",
        arguments: {},
      },
    ]),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: {
      accessPolicy: allowAll,
      initial: [
        testTool({
          name: "test__legacy",
          executionMode: "long_running",
          sideEffect: "external",
          async handler() {
            return {
              status: "running",
              content: "legacy execution is running",
              externalExecutionId: "exec_legacy",
            };
          },
        }),
      ],
    },
    execution: { journal, port: port.port },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_recovery_pages",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "hello" },
  });
  const history = await readSessionRecords(harness.storage, session.id);
  const turn = history.turns[0]!;
  const run = history.runs[0]!;
  const now = clock();
  await seedPreparedPages({
    journal,
    sessionId: session.id,
    turnId: turn.id,
    runId: run.id,
    count: 51,
    createdAt: now,
    prefix: "page",
    binding,
    capability: "test__long_task",
  });
  await runtimeA.shutdown();

  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeB.shutdown());
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.ok(restored.executionRecovery !== null);
  assert.ok(
    restored.executionRecovery.checked >= 51,
    "recovery must page past the first 50 records"
  );
  assert.ok(
    restored.executionRecovery.issues.filter(
      (issue) => issue.code === "prepared_not_dispatched"
    ).length >= 51
  );
  assert.equal(
    restored.executionRecovery.issues.filter(
      (issue) =>
        issue.code === "legacy_execution_ref" &&
        issue.executionId === "exec_legacy"
    ).length,
    1,
    "a legacy ref must be scanned once across recovery pages"
  );
  assert.equal(
    port.statusCalls.filter((id) => id === "exec_legacy").length,
    1,
    "a legacy ref port query must not repeat on later pages"
  );
});

test("subagent-only recovery pages are fully merged into the public report", async (t) => {
  const clock = createClock(9_850);
  const journal = createInMemoryExecutionJournal();
  const artifacts = createInMemoryResearchArtifactStore();
  const provider = createFakeProvider([textResponse("hello")]);
  const harness = await createHarness(provider, {
    clock,
    subagents: {
      runner: {
        async run() {
          throw new Error("unused");
        },
      },
      resolveWork() {
        throw new Error("unused");
      },
      artifacts,
      journal,
    },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_subagent_recovery_pages",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "hello" },
  });
  const history = await readSessionRecords(harness.storage, session.id);
  const turn = history.turns[0]!;
  const run = history.runs[0]!;
  const now = clock();
  await seedPreparedPages({
    journal,
    sessionId: session.id,
    turnId: turn.id,
    runId: run.id,
    count: 51,
    createdAt: now,
    prefix: "sub_page",
    binding: SUBAGENT_COMPUTE_BINDING,
    capability: "subagent__research",
  });
  await runtimeA.shutdown();

  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeB.shutdown());
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.ok(restored.executionRecovery !== null);
  assert.ok(
    restored.executionRecovery.checked >= 51,
    "a subagent-only report must merge every page"
  );
  assert.ok(
    restored.executionRecovery.issues.filter(
      (issue) => issue.code === "prepared_not_dispatched"
    ).length >= 51
  );
});

test("a failed game recovery falls back to the subagent report", async (t) => {
  const clock = createClock(9_900);
  const baseGame = createInMemoryExecutionJournal();
  const gameJournal: ExecutionJournal = {
    reserve: (record) => baseGame.reserve(record),
    get: (executionId) => baseGame.get(executionId),
    findByKey: (binding, sessionId, key) =>
      baseGame.findByKey(binding, sessionId, key),
    compareAndSet: (record, expectedVersion) =>
      baseGame.compareAndSet(record, expectedVersion),
    async listPending() {
      throw new Error("game journal unavailable");
    },
  };
  const researchJournal = createInMemoryExecutionJournal();
  const artifacts = createInMemoryResearchArtifactStore();
  const provider = createFakeProvider([textResponse("hello")]);
  const harness = await createHarness(provider, {
    clock,
    execution: { journal: gameJournal, port: createFakePort().port },
    subagents: {
      runner: {
        async run() {
          throw new Error("unused");
        },
      },
      resolveWork() {
        throw new Error("unused");
      },
      artifacts,
      journal: researchJournal,
    },
  });
  t.after(harness.cleanup);
  const runtimeA = createMindRuntimeInst(harness.options);
  const session = await runtimeA.createSession({
    worldSessionId: "world_recovery_fallback",
  });
  await runtimeA.run({
    trigger: { type: "user_input", content: "hello" },
  });
  const history = await readSessionRecords(harness.storage, session.id);
  await seedPreparedPages({
    journal: researchJournal,
    sessionId: session.id,
    turnId: history.turns[0]!.id,
    runId: history.runs[0]!.id,
    count: 51,
    createdAt: clock(),
    prefix: "fallback_page",
    binding: SUBAGENT_COMPUTE_BINDING,
    capability: "subagent__research",
  });
  await runtimeA.shutdown();

  const runtimeB = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  t.after(() => runtimeB.shutdown());
  const restored = await runtimeB.restoreSession(session.id);
  assert.equal(restored.ready, false);
  assert.ok(
    restored.issues.some((issue) =>
      issue.includes("execution recovery failed")
    ),
    "the game recovery failure must be reported"
  );
  assert.ok(restored.executionRecovery !== null);
  assert.ok(
    restored.executionRecovery.checked >= 51,
    "the subagent report is used when game recovery fails"
  );
  assert.ok(
    restored.executionRecovery.issues.some(
      (issue) => issue.code === "prepared_not_dispatched"
    )
  );
});

test("a shared execution and subagent Journal is rejected", async (t) => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  t.after(() => storage.close());
  const journal = createInMemoryExecutionJournal();
  assert.throws(
    () =>
      createMindRuntimeInst({
        model: createFakeProvider([]),
        storage,
        prompts: {
          systemPrompt: () => "SYSTEM",
          runtimeInstructions: () => "",
        },
        profiles,
        execution: { journal },
        subagents: {
          runner: {
            async run() {
              throw new Error("unused");
            },
          },
          resolveWork() {
            throw new Error("unused");
          },
          journal,
        },
      }),
    (error: unknown) => {
      assert.ok(isMindRuntimeError(error));
      assert.equal(error.code, "invalid_configuration");
      return true;
    }
  );
});

test("execution configuration without a Journal is rejected before composition", async (t) => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  t.after(() => storage.close());
  const invalidExecution = {
    port: createFakePort().port,
  } as unknown as MindRuntimeExecutionOptions;
  assert.throws(
    () =>
      createMindRuntimeInst({
        model: createFakeProvider([]),
        storage,
        prompts: {
          systemPrompt: () => "SYSTEM",
          runtimeInstructions: () => "",
        },
        profiles,
        execution: invalidExecution,
      }),
    (error: unknown) => {
      assert.ok(isMindRuntimeError(error));
      assert.equal(error.code, "invalid_configuration");
      return true;
    }
  );
});

test("closeSession settles persisted pending_wakeup notices on confirmed terminal executions while still blocking unconfirmed ones", async (t) => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  t.after(() => storage.close());
  const journal = createInMemoryExecutionJournal();
  const { port } = createFakePort();
  const runtime = createMindRuntimeInst({
    model: createFakeProvider([]),
    storage,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "",
    },
    profiles,
    execution: { port, journal },
  });
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_close_wakeup",
  });
  const now = 2_000;
  const origin = {
    sessionId: session.id,
    turnId: "turn_stop",
    runId: "run_stop",
    toolCallId: "call_stop",
  };
  const executionId = "exec_cancelled_pending_wakeup";
  await journal.reserve(
    preparedRecord({
      executionId,
      origin,
      createdAt: now,
      key: "key_stop",
      fingerprint: "fp_stop",
    })
  );
  const prepared = await journal.get(executionId);
  assert.ok(prepared !== null);
  await journal.compareAndSet(
    {
      ...prepared,
      version: 1,
      updatedAt: now + 1,
      phase: "accepted",
      refSync: "synced",
      lastKnown: {
        executionId,
        status: "cancelled",
        revision: 2,
        observedAt: now + 1,
        summary: "cancelled on operator stop",
      },
      notifications: [
        {
          notice: {
            id: "notice_cancelled_wakeup",
            executionId,
            origin,
            revision: 2,
            type: "cancelled",
            occurredAt: now + 1,
            summary: "cancelled on operator stop",
            resultRefs: [],
          },
          stage: "pending_wakeup",
          observationMessageIds: ["msg_obs_1"],
          attempts: 1,
        },
      ],
    },
    0
  );

  // Add a second execution that is still running: closeSession MUST reject
  // with session_busy AND leave the first execution's pending_wakeup intact.
  const blockingId = "exec_still_running";
  await journal.reserve(
    preparedRecord({
      executionId: blockingId,
      origin: { ...origin, toolCallId: "call_running" },
      createdAt: now,
      key: "key_running",
      fingerprint: "fp_running",
    })
  );
  const blockingPrepared = await journal.get(blockingId);
  assert.ok(blockingPrepared !== null);
  await journal.compareAndSet(
    {
      ...blockingPrepared,
      version: 1,
      updatedAt: now + 1,
      phase: "accepted",
      refSync: "synced",
      lastKnown: {
        executionId: blockingId,
        status: "running",
        revision: 1,
        observedAt: now + 1,
        summary: "still running",
      },
    },
    0
  );

  await assert.rejects(
    runtime.closeSession(session.id),
    expectRuntimeError("session_busy", "active execution blocks close")
  );
  assert.equal(
    (await journal.get(executionId))?.notifications[0]?.stage,
    "pending_wakeup",
    "a failed closeSession must not mutate pending_wakeup notices"
  );

  // Once the blocking execution confirms completion, closeSession settles the
  // unnecessary pending_wakeup notice and closes cleanly.
  const blockingCurrent = await journal.get(blockingId);
  assert.ok(blockingCurrent !== null);
  await journal.compareAndSet(
    {
      ...blockingCurrent,
      version: blockingCurrent.version + 1,
      updatedAt: now + 2,
      lastKnown: {
        executionId: blockingId,
        status: "completed",
        revision: 2,
        observedAt: now + 2,
        summary: "finished",
      },
    },
    blockingCurrent.version
  );

  await runtime.closeSession(session.id);

  const afterClose = await journal.get(executionId);
  assert.equal(afterClose?.notifications[0]?.stage, "settled");
  assert.match(
    afterClose?.notifications[0]?.settledReason ?? "",
    /session closing/
  );
});

test("runtime populates runningExecutionIds for event policy, suppressing superseded execution wakeups while another game execution is running", async (t) => {
  const clock = createClock(9_000);
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  const extraRunning = new Set<string>();
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_long_1",
        name: "test__long_task",
        arguments: { value: "east" },
      },
    ]),
    textResponse("handled active completion wakeup"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: longRunningTools,
    },
    events: {
      getRunningExecutionIds: () => [...extraRunning],
    },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_superseded_wakeup",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "begin" },
  });
  assert.equal(port.starts.length, 1);
  assert.equal(provider.requests.length, 1);

  // While another game execution is still running (`extraRunning`), the older
  // execution's completion defers in the queue without waking a redundant Run;
  // once the active execution finishes, both notices coalesce into a single
  // wakeup Run with full observation evidence preserved.
  const firstId = port.starts[0]!.executionId;
  extraRunning.add("exec_newer_2");
  port.emit(completedEvent(firstId, clock()));
  await waitFor(
    async () => {
      const processed = await runtime.processPendingEvents(session.id);
      return processed.deferred === true;
    },
    "superseded notice defers while another execution is running"
  );
  assert.equal(provider.requests.length, 1);

  // Once the newer execution finishes, the deferred notice wakes a single Run
  // and commits its observation to the transcript without losing evidence.
  extraRunning.clear();
  await waitFor(
    async () => {
      await runtime.processPendingEvents(session.id).catch(() => undefined);
      return provider.requests.length >= 2;
    },
    "deferred completion notice wakes once execution finishes"
  );
  assert.equal(provider.requests.length, 2);
  const transcriptAfter = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  assert.ok(
    transcriptAfter.some((entry) =>
      (entry.message.content ?? "").includes("the long task finished")
    ),
    "deferred execution notice must commit its observation once delivered"
  );
});

test("ExecutionToolsContext.hasPendingUrgentEvent filters by urgency, sinceMs, and degrades safely when disposed", async (t) => {
  let now = 2_000;
  const clock = () => now;
  const port = createFakePort();
  const journal = createInMemoryExecutionJournal();
  let capturedHasUrgent:
    | ((sessionId: string, sinceMs: number) => Promise<boolean>)
    | undefined;
  let releaseTool: (() => void) | undefined;
  let holdEntered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    holdEntered = resolve;
  });

  const provider = createFakeProvider([
    toolResponse([{ id: "call_hold", name: "test__hold_turn", arguments: {} }]),
    textResponse("done"),
  ]);
  const harness = await createHarness(provider, {
    clock,
    tools: { accessPolicy: allowAll },
    execution: {
      journal,
      port: port.port,
      tools: (_exec, ctx) => {
        capturedHasUrgent = ctx?.hasPendingUrgentEvent;
        return [
          testTool({
            name: "test__hold_turn",
            description: "Holds a turn open while pending events are inspected.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
              holdEntered();
              await new Promise<void>((done) => {
                releaseTool = done;
              });
              return { status: "completed", content: "released" };
            },
          }),
        ];
      },
    },
  });
  const runtime = composeRuntime(t, harness);
  const session = await runtime.createSession({
    worldSessionId: "world_urgent_peek",
  });
  assert.ok(capturedHasUrgent !== undefined, "runtime must provide hasPendingUrgentEvent");

  const activeRun = runtime.run({
    trigger: { type: "user_input", content: "hold" },
  });
  await enteredPromise;

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly eventId: string;
    readonly urgency: "normal" | "high" | "critical";
    readonly eventAt: number;
    readonly sinceMs: number;
    readonly expected: boolean;
  }> = [
    {
      label: "normal event at sinceMs does not trigger urgent yield",
      eventId: "evt_norm",
      urgency: "normal",
      eventAt: 2_000,
      sinceMs: 2_000,
      expected: false,
    },
    {
      label: "stale high event older than sinceMs does not trigger urgent yield",
      eventId: "evt_stale_high",
      urgency: "high",
      eventAt: 1_900,
      sinceMs: 2_000,
      expected: false,
    },
    {
      label: "new high event at or after sinceMs triggers urgent yield",
      eventId: "evt_new_high",
      urgency: "high",
      eventAt: 2_050,
      sinceMs: 2_000,
      expected: true,
    },
    {
      label: "new critical event after sinceMs triggers urgent yield",
      eventId: "evt_new_crit",
      urgency: "critical",
      eventAt: 2_100,
      sinceMs: 2_080,
      expected: true,
    },
  ];

  for (const entry of cases) {
    now = entry.eventAt;
    await runtime.publishEvent({
      signal: {
        id: entry.eventId,
        sessionId: session.id,
        gameId: "game_1",
        source: "test_adapter",
        category: "world",
        type: "combat.alert",
        urgency: entry.urgency,
        timestamp: entry.eventAt,
        summary: entry.label,
        payload: {},
        evidence: { source: "direct_observation" },
      },
    });
    const actual = await capturedHasUrgent(session.id, entry.sinceMs);
    assert.equal(actual, entry.expected, entry.label);
  }

  releaseTool?.();
  await activeRun;
  await runtime.shutdown();
  assert.equal(
    await capturedHasUrgent(session.id, 0),
    false,
    "disposed event manager degrades safely to false"
  );
});

test("multi-step Run yields after a tool batch only when a higher-priority urgent event is waiting in the priority queue", async (t) => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly runTrigger:
      | { readonly type: "user_input"; readonly content: string }
      | {
          readonly type: "game_event";
          readonly event: string;
          readonly payload: { readonly urgency: "high" | "critical" };
        };
    readonly urgency: "normal" | "high" | "critical";
    readonly expectYieldAfterFirstTool: boolean;
  }> = [
    {
      label: "normal event does not interrupt a multi-step Run between tool batches",
      runTrigger: { type: "user_input", content: "do multi-step work" },
      urgency: "normal",
      expectYieldAfterFirstTool: false,
    },
    {
      label: "high event yields a user_input Run after the tool batch and delivers immediately on wakeup",
      runTrigger: { type: "user_input", content: "do multi-step work" },
      urgency: "high",
      expectYieldAfterFirstTool: true,
    },
    {
      label: "critical event yields a user_input Run after the tool batch and delivers immediately on wakeup",
      runTrigger: { type: "user_input", content: "do multi-step work" },
      urgency: "critical",
      expectYieldAfterFirstTool: true,
    },
    {
      label: "another high event does not cut short an active high game_event Run (allows retry/counterattack)",
      runTrigger: {
        type: "game_event",
        event: "player.hurt",
        payload: { urgency: "high" },
      },
      urgency: "high",
      expectYieldAfterFirstTool: false,
    },
    {
      label: "critical event still yields an active high game_event Run between tool batches",
      runTrigger: {
        type: "game_event",
        event: "player.hurt",
        payload: { urgency: "high" },
      },
      urgency: "critical",
      expectYieldAfterFirstTool: true,
    },
    {
      label: "critical event does not cut short an active critical game_event Run between tool batches",
      runTrigger: {
        type: "game_event",
        event: "player.death",
        payload: { urgency: "critical" },
      },
      urgency: "critical",
      expectYieldAfterFirstTool: false,
    },
  ];

  for (const entry of cases) {
    let now = 5_000;
    const clock = () => now;
    const port = createFakePort();
    const journal = createInMemoryExecutionJournal();
    let runtimeRef: ReturnType<typeof composeRuntime> | undefined;
    let sessionId = "";
    const provider = createFakeProvider([
      toolResponse([{ id: "call_step1", name: "test__step_tool", arguments: {} }]),
      textResponse("step2_or_wakeup"),
    ]);
    const harness = await createHarness(provider, {
      clock,
      tools: { accessPolicy: allowAll },
      execution: {
        journal,
        port: port.port,
        tools: () => [
          testTool({
            name: "test__step_tool",
            description: "Publishes an event mid-tool to test between-batch urgent yielding.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
              now += 100;
              await runtimeRef!.publishEvent({
                signal: {
                  id: `evt_${entry.urgency}`,
                  sessionId,
                  gameId: "game_1",
                  source: "test_adapter",
                  category: "world",
                  type: "player.hurt",
                  urgency: entry.urgency,
                  timestamp: now,
                  summary: `urgent test (${entry.urgency})`,
                  payload: { damage: 4 },
                  evidence: { source: "direct_observation" },
                },
              });
              return { status: "completed", content: "step1 done" };
            },
          }),
        ],
      },
    });
    const runtime = composeRuntime(t, harness);
    runtimeRef = runtime;
    const session = await runtime.createSession({
      worldSessionId: `world_midrun_${entry.urgency}`,
    });
    sessionId = session.id;

    const firstRun = await runtime.run({
      trigger: entry.runTrigger,
    });
    assert.equal(firstRun.status, "completed", entry.label);

    if (entry.expectYieldAfterFirstTool) {
      assert.equal(
        firstRun.endReason,
        "task_report",
        `${entry.label}: first Run must yield after committing step1 tool batch`
      );
      assert.equal(
        provider.requests.length,
        1,
        `${entry.label}: first Run must not issue a second model call before draining urgent event`
      );
      await runtime.processPendingEvents(session.id);
      await waitFor(
        () => provider.requests.length >= 2,
        `${entry.label}: wakeup Run delivers queued ${entry.urgency} event`
      );
      const secondReqText = JSON.stringify(provider.requests[1]);
      assert.ok(
        secondReqText.includes(`urgent test (${entry.urgency})`),
        `${entry.label}: wakeup Run must receive the ${entry.urgency} event observation`
      );
    } else {
      assert.equal(
        firstRun.endReason,
        "final_response",
        `${entry.label}: first Run continues to its second model call without yielding`
      );
      assert.equal(provider.requests.length, 2, entry.label);
    }
    await runtime.shutdown();
  }
});

test("multi-step non-urgent Run yields after a completed tool batch when a terminal execution notice is waiting, without cutting short urgent runs or non-terminal notices", async (t) => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly runTrigger:
      | { readonly type: "user_input"; readonly content: string }
      | {
          readonly type: "game_event";
          readonly event: string;
          readonly payload: { readonly urgency: "high" };
        };
    readonly eventType:
      | "execution_completed"
      | "execution_failed"
      | "execution_cancelled"
      | "execution_important_event";
    readonly expectYieldAfterFirstTool: boolean;
  }> = [
    {
      label: "pending execution_completed yields non-urgent Run between tool batches",
      runTrigger: { type: "user_input", content: "inspect then act" },
      eventType: "execution_completed",
      expectYieldAfterFirstTool: true,
    },
    {
      label: "pending execution_failed yields non-urgent Run between tool batches",
      runTrigger: { type: "user_input", content: "inspect then act" },
      eventType: "execution_failed",
      expectYieldAfterFirstTool: true,
    },
    {
      label: "pending execution_cancelled yields non-urgent Run between tool batches",
      runTrigger: { type: "user_input", content: "inspect then act" },
      eventType: "execution_cancelled",
      expectYieldAfterFirstTool: true,
    },
    {
      label: "pending execution_completed does not cut short an active high-urgency game_event Run",
      runTrigger: { type: "game_event", event: "player.hurt", payload: { urgency: "high" } },
      eventType: "execution_completed",
      expectYieldAfterFirstTool: false,
    },
    {
      label: "non-terminal normal execution_important_event does not force early yield",
      runTrigger: { type: "user_input", content: "inspect then act" },
      eventType: "execution_important_event",
      expectYieldAfterFirstTool: false,
    },
  ];

  for (const entry of cases) {
    let now = 10_000;
    const clock = () => now;
    const port = createFakePort();
    const journal = createInMemoryExecutionJournal();
    let runtimeRef: ReturnType<typeof composeRuntime> | undefined;
    let sessionId = "";
    const provider = createFakeProvider([
      toolResponse([{ id: "call_step1", name: "test__exec_yield_tool", arguments: {} }]),
      textResponse("step2_or_wakeup"),
    ]);
    const harness = await createHarness(provider, {
      clock,
      tools: { accessPolicy: allowAll },
      execution: {
        journal,
        port: port.port,
        tools: () => [
          testTool({
            name: "test__exec_yield_tool",
            description: "Publishes an execution notice mid-tool.",
            parameters: { type: "object", properties: {} },
            handler: async () => {
              now += 100;
              await runtimeRef!.publishEvent({
                signal: {
                  id: `evt_term_${entry.eventType}`,
                  sessionId,
                  gameId: "game_1",
                  source: "execution",
                  category: "execution",
                  type: entry.eventType,
                  urgency: "normal",
                  handlingHint: "fast_wakeup",
                  timestamp: now,
                  summary: `Execution exec_bg_1 ${entry.eventType}`,
                  payload: { executionId: "exec_bg_1" },
                  evidence: { source: "direct_observation" },
                },
              });
              return { status: "completed", content: "step1 result" };
            },
          }),
        ],
      },
    });
    const runtime = composeRuntime(t, harness);
    runtimeRef = runtime;
    const session = await runtime.createSession({
      worldSessionId: `world_exec_yield_${entry.eventType}_${entry.runTrigger.type}`,
    });
    sessionId = session.id;

    const firstRun = await runtime.run({ trigger: entry.runTrigger });
    assert.equal(firstRun.status, "completed", entry.label);

    if (entry.expectYieldAfterFirstTool) {
      assert.equal(firstRun.endReason, "task_report", entry.label);
      assert.equal(provider.requests.length, 1, entry.label);
      await runtime.processPendingEvents(session.id);
      await waitFor(() => provider.requests.length >= 2, entry.label);
      assert.ok(
        JSON.stringify(provider.requests[1]).includes(`Execution exec_bg_1 ${entry.eventType}`),
        `${entry.label}: wakeup Run must deliver pending terminal execution notice`
      );
    } else {
      assert.equal(firstRun.endReason, "final_response", entry.label);
      assert.equal(provider.requests.length, 2, entry.label);
    }
    await runtime.shutdown();
  }
});

test("high/critical event preempts an in-flight model call on a non-urgent Run but never preempts an already-urgent Run", async (t) => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly startMode: "scheduled" | "user_input" | "high_wakeup";
    readonly expectPreempted: boolean;
  }> = [
    {
      label: "non-urgent scheduled Run is preempted mid-generation by incoming high event",
      startMode: "scheduled",
      expectPreempted: true,
    },
    {
      label: "user_input Run is not preempted mid-generation by incoming high event",
      startMode: "user_input",
      expectPreempted: false,
    },
    {
      label: "publishEvent-triggered high wakeup Run is not preempted by another high event (no abort loop)",
      startMode: "high_wakeup",
      expectPreempted: false,
    },
  ];

  for (const entry of cases) {
    let now = 8_000;
    const clock = () => now;
    const port = createFakePort();
    const journal = createInMemoryExecutionJournal();
    let callCount = 0;
    let firstCallSignalAborted = false;
    let firstCallEntered!: () => void;
    const firstCallPromise = new Promise<void>((resolve) => {
      firstCallEntered = resolve;
    });
    let releaseFirstCall: (() => void) | undefined;
    const seenRequests: Parameters<FakeProvider["generate"]>[0][] = [];
    const provider: FakeProvider = {
      id: "preempt-test-provider",
      requests: seenRequests,
      async generate(req, signal) {
        callCount += 1;
        seenRequests.push(req);
        if (callCount === 1) {
          firstCallEntered();
          await new Promise<void>((resolve) => {
            releaseFirstCall = resolve;
            signal?.addEventListener(
              "abort",
              () => {
                firstCallSignalAborted = true;
                resolve();
              },
              { once: true }
            );
          });
          if (signal?.aborted) {
            throw new Error("model call preempted");
          }
          return textResponse("first run finished normally");
        }
        return textResponse("handled urgent wakeup");
      },
    };
    const harness = await createHarness(provider, {
      clock,
      tools: { accessPolicy: allowAll },
      execution: { journal, port: port.port },
    });
    const runtime = composeRuntime(t, harness);
    const session = await runtime.createSession({
      worldSessionId: `world_preempt_${entry.startMode}`,
    });

    const firstRunPromise =
      entry.startMode === "high_wakeup"
        ? runtime.publishEvent({
            signal: {
              id: "evt_initial_hurt",
              sessionId: session.id,
              gameId: "game_1",
              source: "test_adapter",
              category: "world",
              type: "player.hurt",
              urgency: "high",
              timestamp: now,
              summary: "initial damage wakeup",
              payload: { damage: 2 },
              evidence: { source: "direct_observation" },
            },
          })
        : runtime.run({
            trigger:
              entry.startMode === "scheduled"
                ? { type: "scheduled", reason: "idle_heartbeat" }
                : { type: "user_input", content: "explicit request" },
          });
    await firstCallPromise;

    now += 100;
    await runtime.publishEvent({
      signal: {
        id: `evt_hurt_${entry.startMode}`,
        sessionId: session.id,
        gameId: "game_1",
        source: "test_adapter",
        category: "world",
        type: "player.hurt",
        urgency: "high",
        timestamp: now,
        summary: "player hurt mid-thought",
        payload: { damage: 4 },
        evidence: { source: "direct_observation" },
      },
    });

    if (!entry.expectPreempted) {
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        firstCallSignalAborted,
        false,
        `${entry.label}: urgent Run model signal must not be aborted`
      );
      releaseFirstCall?.();
    }
    const firstResult = await firstRunPromise;
    if (entry.expectPreempted) {
      assert.equal(firstCallSignalAborted, true, entry.label);
      assert.equal((firstResult as { status: string }).status, "interrupted", entry.label);
      assert.equal((firstResult as { endReason: string }).endReason, "interrupted", entry.label);
      await waitFor(
        () => seenRequests.length >= 2,
        `${entry.label}: urgent wakeup Run must start immediately after preemption`
      );
      assert.ok(
        JSON.stringify(seenRequests[1]).includes("player hurt mid-thought"),
        `${entry.label}: wakeup Run must include the urgent event observation`
      );
    } else if (entry.startMode !== "high_wakeup") {
      assert.equal((firstResult as { status: string }).status, "completed", entry.label);
      assert.equal((firstResult as { endReason: string }).endReason, "final_response", entry.label);
    }
    await runtime.shutdown();
  }
});

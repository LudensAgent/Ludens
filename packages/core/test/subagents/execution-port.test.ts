import assert from "node:assert/strict";
import test from "node:test";

import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type { ExecutionAccessContext } from "@ludensagent/core/execution/types.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import {
  createInMemoryResearchArtifactStore,
  type ResearchArtifactStore,
  type ResearchExecutionRecord,
} from "@ludensagent/core/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_COMPUTE_BINDING,
  SUBAGENT_RESEARCH_CAPABILITY,
} from "@ludensagent/core/subagents/execution-port.ts";
import type {
  DelegatedResearchResources,
  IsolatedResearchRunner,
  ResearchRunOutcome,
} from "@ludensagent/core/subagents/types.ts";

type RunInput = Parameters<IsolatedResearchRunner["run"]>[0];

function budget() {
  return {
    maxModelCalls: 4,
    maxToolCalls: 4,
    maxDurationMs: 5_000,
    maxInputTokensPerCall: 4_000,
    maxOutputTokensPerCall: 100,
    maxTotalInputTokens: 10_000,
    maxTotalOutputTokens: 1_000,
    maxResultBytes: 20_000,
    maxEvidenceItems: 8,
  };
}

function profile() {
  return {
    mode: "fast" as const,
    provider: "fake",
    model: "model-a",
    maxModelCalls: 4,
    maxToolCalls: 4,
    maxDurationMs: 5_000,
    maxOutputTokens: 100,
    context: {
      mode: "fast" as const,
      budget: { maxInputTokens: 4_000, maxOutputTokens: 100 },
      maxHistoryMessages: 20,
      maxDynamicEntries: 8,
      retrieval: "minimal" as const,
    },
  };
}

function grant() {
  return {
    delegationId: "delegation_1",
    ownerSessionId: "ses_parent",
    principalKey: "principal_1",
    providerIds: ["knowledge_1"],
    toolNames: ["resource__query"],
    expiresAt: 1_000_000,
    authorizationVersion: "auth_v1",
  };
}

function resources(
  onRelease: () => void = () => undefined
): DelegatedResearchResources {
  return {
    childSessionId: "task_1",
    delegationId: "delegation_1",
    generation: 3,
    tools: createToolRegistry(),
    isActive: () => true,
    async release() {
      onRelease();
    },
  };
}

function completedOutcome(
  overrides: Partial<ResearchRunOutcome> = {}
): ResearchRunOutcome {
  return {
    taskId: "task_1",
    status: "completed",
    report: {
      summary: "Eight cobblestone.",
      conclusions: [
        {
          statement: "A furnace needs eight cobblestone.",
          kind: "supported",
          evidenceIds: ["ev_1"],
        },
      ],
      limitations: [],
    },
    evidence: [
      {
        id: "ev_1",
        source: "tool_result",
        exposure: "snippet",
        retrievedAt: 1_000,
        excerpt: "fact",
        contentHash: "hash",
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
    completeness: "complete",
    truncated: false,
    modelCalls: 2,
    toolCalls: 1,
    durationMs: 10,
    usage: {
      reportedInputTokens: 10,
      reportedOutputTokens: 5,
      usageReportedCalls: 2,
      usageMissingCalls: 0,
      unsettledCalls: 0,
    },
    ...overrides,
  };
}

function cancelledOutcome(): ResearchRunOutcome {
  return completedOutcome({
    status: "cancelled",
    report: undefined,
    failure: { code: "cancelled", message: "cancelled" },
  });
}

interface ControlledRunner extends IsolatedResearchRunner {
  calls: RunInput[];
  resolveNext(outcome: ResearchRunOutcome): void;
  rejectNext(error: unknown): void;
}

function controlledRunner(options: { honorAbort?: boolean } = {}): ControlledRunner {
  const calls: RunInput[] = [];
  const pending: Array<{
    resolve: (outcome: ResearchRunOutcome) => void;
  }> = [];
  return {
    calls,
    resolveNext(outcome) {
      pending.shift()?.resolve(outcome);
    },
    rejectNext(error) {
      const entry = pending.shift();
      if (entry !== undefined) {
        entry.resolve(
          completedOutcome({
            status: "failed",
            report: undefined,
            failure: {
              code: "worker_error",
              message: String(error),
            },
          })
        );
      }
    },
    run(input) {
      calls.push(input);
      return new Promise<ResearchRunOutcome>((resolve) => {
        pending.push({ resolve });
        if (options.honorAbort === true) {
          if (input.signal.aborted) {
            resolve(cancelledOutcome());
            return;
          }
          input.signal.addEventListener(
            "abort",
            () => resolve(cancelledOutcome()),
            { once: true }
          );
        }
      });
    },
  };
}

function startRequest(overrides: Record<string, unknown> = {}) {
  return {
    executionId: "task_1",
    sessionId: "ses_parent",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    capability: SUBAGENT_RESEARCH_CAPABILITY,
    arguments: { task: "How many cobblestone?" },
    binding: SUBAGENT_COMPUTE_BINDING,
    idempotencyKey: "key_1",
    requestFingerprint: "fp_1",
    ...overrides,
  } as never;
}

function makePort(
  runner: IsolatedResearchRunner,
  options: {
    artifacts?: ResearchArtifactStore;
    onRelease?: () => void;
  } = {}
) {
  let sequence = 0;
  return createSubagentExecutionPort({
    runner,
    artifacts:
      options.artifacts ?? createInMemoryResearchArtifactStore(),
    resolveWork: () => ({
      profile: profile(),
      budget: budget(),
      grant: grant(),
      resources: resources(options.onRelease),
    }),
    clock: () => 1_000,
    generateId: () => `id_${++sequence}`,
    generateEpoch: () => "epoch_current",
  });
}

test("start accepts quickly and terminal results are stored before events", async () => {
  const runner = controlledRunner();
  const artifacts = createInMemoryResearchArtifactStore();
  const port = makePort(runner, { artifacts });
  const events: string[] = [];
  port.subscribe((event) => events.push(`${event.type}:${event.revision}`));

  const started = await port.start(startRequest());
  assert.equal(started.kind, "accepted");
  if (started.kind !== "accepted") {
    return;
  }
  assert.equal(started.snapshot.status, "running");
  assert.equal(started.snapshot.revision, 1);
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].task.task, "How many cobblestone?");
  assert.equal(runner.calls[0].config.taskId, "task_1");
  assert.equal(runner.calls[0].config.generation, 3);
  assert.equal(
    (await port.getStatus("task_1")).kind,
    "known"
  );

  runner.resolveNext(completedOutcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  const status = await port.getStatus("task_1");
  assert.equal(status.kind, "known");
  if (status.kind === "known") {
    assert.equal(status.snapshot.status, "completed");
    assert.equal(status.snapshot.resultRefs?.length, 1);
  }
  const record = await artifacts.get("task_1");
  assert.equal(record?.status, "completed");
  assert.equal(record?.artifact?.report?.summary, "Eight cobblestone.");
  assert.equal(
    /^[a-f0-9]{64}$/.test(record?.artifact?.contentHash ?? ""),
    true
  );
  assert.equal(record?.resultRef, "research:task_1:2");
  assert.equal(events.some((entry) => entry.startsWith("completed:2")), true);
});

test("duplicate starts reuse the manifest and reject fingerprint changes", async () => {
  const runner = controlledRunner();
  const port = makePort(runner);
  const first = await port.start(startRequest());
  assert.equal(first.kind, "accepted");
  const duplicate = await port.start(startRequest());
  assert.equal(duplicate.kind, "accepted");
  assert.equal(runner.calls.length, 1);
  const changed = await port.start(
    startRequest({ requestFingerprint: "fp_2" })
  );
  assert.deepEqual(changed, {
    kind: "rejected",
    code: "fingerprint_mismatch",
    reason: "execution id was admitted with another request fingerprint",
  });
  runner.resolveNext(completedOutcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test("invalid starts are rejected before a worker runs", async () => {
  const runner = controlledRunner();
  let releases = 0;
  const port = makePort(runner, {
    onRelease: () => {
      releases += 1;
    },
  });
  const cases: Array<{
    name: string;
    request: unknown;
    code: string;
  }> = [
    {
      name: "bad capability",
      request: startRequest({ capability: "other" }),
      code: "invalid_capability",
    },
    {
      name: "bad binding",
      request: startRequest({
        binding: { portId: "other", scopeId: "compute" },
      }),
      code: "binding_mismatch",
    },
    {
      name: "bad task",
      request: startRequest({ arguments: { task: "" } }),
      code: "invalid_task",
    },
  ];
  for (const item of cases) {
    const result = await port.start(item.request as never);
    assert.equal(result.kind, "rejected", item.name);
    if (result.kind === "rejected") {
      assert.equal(result.code, item.code, item.name);
    }
  }
  assert.equal(runner.calls.length, 0);

  const invalidSpecPort = createSubagentExecutionPort({
    runner,
    artifacts: createInMemoryResearchArtifactStore(),
    resolveWork: () => ({
      profile: profile(),
      budget: { ...budget(), maxModelCalls: 0 },
      grant: grant(),
      resources: resources(() => {
        releases += 1;
      }),
    }),
    clock: () => 1_000,
  });
  const invalidBudget = await invalidSpecPort.start(startRequest());
  assert.equal(invalidBudget.kind, "rejected");
  if (invalidBudget.kind === "rejected") {
    assert.equal(invalidBudget.code, "invalid_profile");
  }
  assert.equal(releases, 1);
  assert.equal(runner.calls.length, 0);
});

test("acceptance store failures reject and release resources", async () => {
  const runner = controlledRunner();
  const base = createInMemoryResearchArtifactStore();
  let releases = 0;
  const failing: ResearchArtifactStore = {
    async get(taskId) {
      return base.get(taskId);
    },
    async put() {
      throw new Error("store unavailable");
    },
  };
  const port = makePort(runner, {
    artifacts: failing,
    onRelease: () => {
      releases += 1;
    },
  });
  const result = await port.start(startRequest());
  assert.deepEqual(result, {
    kind: "rejected",
    code: "result_store_failed",
    reason: "research acceptance could not be stored",
  });
  assert.equal(releases, 1);
  assert.equal(runner.calls.length, 0);
});

test("cancel aborts the worker and a late report cannot become success", async () => {
  const runner = controlledRunner({ honorAbort: true });
  const port = makePort(runner);
  await port.start(startRequest());
  const cancel = await port.cancel("task_1", {
    requestId: "cancel_1",
    reason: "operator cancelled",
  });
  assert.equal(cancel.kind, "requested");
  await new Promise((resolve) => setTimeout(resolve, 5));
  const status = await port.getStatus("task_1");
  assert.equal(status.kind, "known");
  if (status.kind === "known") {
    assert.equal(status.snapshot.status, "cancelled");
  }

  const lateRunner = controlledRunner({ honorAbort: false });
  const latePort = makePort(lateRunner);
  await latePort.start(startRequest());
  await latePort.cancel("task_1", {
    requestId: "cancel_2",
    reason: "operator cancelled",
  });
  lateRunner.resolveNext(completedOutcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  const late = await latePort.getStatus("task_1");
  assert.equal(late.kind, "known");
  if (late.kind === "known") {
    assert.equal(late.snapshot.status, "cancelled");
    assert.equal(late.snapshot.resultRefs, undefined);
  }
});

test("terminal cancel returns the terminal snapshot", async () => {
  const runner = controlledRunner();
  const port = makePort(runner);
  await port.start(startRequest());
  runner.resolveNext(completedOutcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  const cancel = await port.cancel("task_1", {
    requestId: "cancel_1",
    reason: "done",
  });
  assert.equal(cancel.kind, "terminal");
  if (cancel.kind === "terminal") {
    assert.equal(cancel.snapshot.status, "completed");
  }
});

test("orphaned workers stay unknown until loss is confirmed and are not rerun", async () => {
  const runner = controlledRunner();
  const artifacts = createInMemoryResearchArtifactStore();
  const portA = makePort(runner, { artifacts });
  await portA.start(startRequest());
  assert.equal(runner.calls.length, 1);

  let sequence = 0;
  const portB = createSubagentExecutionPort({
    runner,
    artifacts,
    resolveWork: () => ({
      profile: profile(),
      budget: budget(),
      grant: grant(),
      resources: resources(),
    }),
    generateId: () => `id_${++sequence}`,
    generateEpoch: () => "epoch_restart",
  });
  const orphan = await portB.getStatus("task_1");
  assert.equal(orphan.kind, "unknown");
  const cancel = await portB.cancel("task_1", {
    requestId: "cancel_1",
    reason: "restart",
  });
  assert.equal(cancel.kind, "unsupported");
  assert.equal(
    await portB.declareWorkerLost("task_1", "wrong_epoch"),
    null
  );
  const lost = await portB.declareWorkerLost("task_1", "epoch_current");
  assert.equal(lost?.status, "failed");
  assert.equal(lost?.error?.code, "worker_lost");
  assert.equal(runner.calls.length, 1);
  const status = await portB.getStatus("task_1");
  assert.equal(status.kind, "known");
});

test("artifact store failure yields a failed terminal without a resultRef", async () => {
  const runner = controlledRunner();
  const base = createInMemoryResearchArtifactStore();
  let puts = 0;
  const failingArtifact: ResearchArtifactStore = {
    async get(taskId) {
      return base.get(taskId);
    },
    async put(record: ResearchExecutionRecord) {
      puts += 1;
      if (record.artifact !== undefined) {
        throw new Error("artifact store failed");
      }
      await base.put(record);
    },
  };
  const port = makePort(runner, { artifacts: failingArtifact });
  await port.start(startRequest());
  runner.resolveNext(completedOutcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  const status = await port.getStatus("task_1");
  assert.equal(status.kind, "known");
  if (status.kind === "known") {
    assert.equal(status.snapshot.status, "failed");
    assert.equal(status.snapshot.error?.code, "result_store_failed");
    assert.equal(status.snapshot.resultRefs, undefined);
  }
  assert.equal(puts >= 2, true);
});

test("timeout and budget outcomes map to failed with their codes", async () => {
  const runner = controlledRunner();
  const port = makePort(runner);
  await port.start(startRequest());
  runner.resolveNext(
    completedOutcome({
      status: "timeout",
      report: undefined,
      failure: { code: "timeout", message: "timed out" },
    })
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  const status = await port.getStatus("task_1");
  assert.equal(status.kind, "known");
  if (status.kind === "known") {
    assert.equal(status.snapshot.status, "failed");
    assert.equal(status.snapshot.error?.code, "timeout");
  }
});

test("listeners are isolated and unsubscription stops delivery", async () => {
  const runner = controlledRunner();
  const port = makePort(runner);
  const received: string[] = [];
  const off = port.subscribe(() => {
    throw new Error("listener failed");
  });
  port.subscribe((event) => received.push(event.type));
  await port.start(startRequest());
  runner.resolveNext(completedOutcome());
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(received, ["completed"]);
  off();
});

test("the port works with the real P6 runtime, Journal, and binding filter", async () => {
  const runner = controlledRunner({ honorAbort: true });
  const port = makePort(runner);
  const journal = createInMemoryExecutionJournal();
  const refs = new Map<string, unknown>();
  let executionSequence = 0;
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef(ref) {
        refs.set(ref.toolCallId, ref);
      },
      async listOpenExecutionRefs() {
        return [];
      },
    },
    generateExecutionId: () => `exec_${++executionSequence}`,
    clock: () => 1_000,
  });
  const access: ExecutionAccessContext = {
    sessionId: "ses_parent",
    actor: "agent",
  };

  const started = await runtime.start(
    {
      sessionId: "ses_parent",
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_1",
      capability: SUBAGENT_RESEARCH_CAPABILITY,
      arguments: { task: "How many cobblestone?" },
    },
    access
  );
  assert.equal(started.kind, "accepted");
  const executionId = started.executionId;
  const running = await runtime.getStatus(executionId, access);
  assert.equal(running.status, "running");

  runner.resolveNext(completedOutcome({ taskId: executionId }));
  let completed;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    completed = await runtime.getStatus(executionId, access);
    if (completed.status === "completed") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(completed?.status, "completed");
  assert.equal(completed?.resultRefs?.length, 1);
  const persisted = await journal.get(executionId);
  assert.equal(persisted?.lastKnown?.status, "completed");
  assert.equal(persisted?.binding.scopeId, "compute");

  const otherBindingRuntime = createExecutionRuntime({
    port: {
      ...port,
      binding: { ...SUBAGENT_COMPUTE_BINDING, scopeId: "other" },
    },
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef() {},
      async listOpenExecutionRefs() {
        return [];
      },
    },
    generateExecutionId: () => "other",
    clock: () => 1_000,
  });
  await assert.rejects(
    otherBindingRuntime.getStatus(executionId, access),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      (error as { code: string }).code === "binding_mismatch"
  );

  const cancelled = await runtime.start(
    {
      sessionId: "ses_parent",
      turnId: "turn_2",
      runId: "run_2",
      toolCallId: "call_2",
      capability: SUBAGENT_RESEARCH_CAPABILITY,
      arguments: { task: "Second task" },
    },
    access
  );
  assert.equal(cancelled.kind, "accepted");
  const cancelReply = await runtime.cancel(
    cancelled.executionId,
    { requestId: "cancel_1", reason: "operator cancelled" },
    access
  );
  assert.equal(cancelReply.kind, "requested");
  let cancelledStatus;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    cancelledStatus = await runtime.getStatus(
      cancelled.executionId,
      access
    );
    if (cancelledStatus.status === "cancelled") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(cancelledStatus?.status, "cancelled");
});

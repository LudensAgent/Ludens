import assert from "node:assert/strict";
import test from "node:test";

import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import { createSimpleAgentRequestBuilder } from "@ludensagent/core/agent/request-builder.ts";
import { createEventManager } from "@ludensagent/core/events/event-manager.ts";
import { createExecutionNoticeBridge } from "@ludensagent/core/execution/notice-bridge.ts";
import { createExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type { ExecutionAccessContext } from "@ludensagent/core/execution/types.ts";
import type { ModelResponse } from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import {
  createInMemoryResearchArtifactStore,
} from "@ludensagent/core/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_COMPUTE_BINDING,
  SUBAGENT_RESEARCH_CAPABILITY,
} from "@ludensagent/core/subagents/execution-port.ts";
import { createResearchTools } from "@ludensagent/core/subagents/tools.ts";
import type {
  DelegatedResearchResources,
  IsolatedResearchRunner,
  ResearchRunOutcome,
} from "@ludensagent/core/subagents/types.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";

type RunInput = Parameters<IsolatedResearchRunner["run"]>[0];

function runner(): IsolatedResearchRunner & {
  calls: RunInput[];
  resolveNext(outcome: ResearchRunOutcome): void;
} {
  const calls: RunInput[] = [];
  const pending: Array<(outcome: ResearchRunOutcome) => void> = [];
  return {
    calls,
    resolveNext(outcome) {
      pending.shift()?.(outcome);
    },
    run(input) {
      calls.push(input);
      return new Promise((resolve) => {
        pending.push(resolve);
        if (input.signal.aborted) {
          resolve({
            ...completedOutcome(),
            status: "cancelled",
            report: undefined,
          });
          return;
        }
        input.signal.addEventListener(
          "abort",
          () =>
            resolve({
              ...completedOutcome(),
              status: "cancelled",
              report: undefined,
            }),
          { once: true }
        );
      });
    },
  };
}

function completedOutcome(): ResearchRunOutcome {
  return {
    taskId: "research",
    status: "completed",
    report: {
      summary: "A furnace needs eight cobblestone.",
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
    references: [],
    completeness: "complete",
    truncated: false,
    modelCalls: 2,
    toolCalls: 1,
    durationMs: 5,
    usage: {
      usageReportedCalls: 2,
      usageMissingCalls: 0,
      unsettledCalls: 0,
    },
  };
}

function workSpec(sessionId: string) {
  const resources: DelegatedResearchResources = {
    childSessionId: "child",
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
    },
    budget: {
      maxModelCalls: 4,
      maxToolCalls: 4,
      maxDurationMs: 5_000,
      maxInputTokensPerCall: 4_000,
      maxOutputTokensPerCall: 100,
      maxTotalInputTokens: 10_000,
      maxTotalOutputTokens: 1_000,
      maxResultBytes: 20_000,
      maxEvidenceItems: 8,
    },
    grant: {
      delegationId: "delegation_1",
      ownerSessionId: sessionId,
      principalKey: "principal",
      providerIds: ["knowledge_1"],
      toolNames: ["resource__query"],
      expiresAt: 1_000_000,
      authorizationVersion: "v1",
    },
    resources,
  };
}

test("main tools hand off research, return owned results, and cancel explicitly", async () => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  let ids = 0;
  const sessions = createSessionManager({
    storage,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++ids}`,
  });
  const session = await sessions.create("world_1");
  const turn = await sessions.createTurn(session.id, {
    type: "user_input",
    content: "research",
  });
  await sessions.updateTurnStatus(session.id, turn.id, "running");
  await sessions.appendMessages(session.id, [
    {
      id: "msg_user",
      role: "user",
      content: "research",
      createdAt: 1_000,
      metadata: { sessionId: session.id },
    },
  ]);
  const run = await sessions.createRun(session.id, turn.id, "fast");

  const artifacts = createInMemoryResearchArtifactStore();
  const computeJournal = createInMemoryExecutionJournal();
  const computeRunner = runner();
  let executionSequence = 0;
  const port = createSubagentExecutionPort({
    runner: computeRunner,
    artifacts,
    resolveWork: () => workSpec(session.id),
    clock: () => 1_000,
    generateId: () => `id_${++ids}`,
    generateEpoch: () => "epoch_compute",
  });
  const runtime = createExecutionRuntime({
    port,
    journal: computeJournal,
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
    generateExecutionId: () => `exec_${++executionSequence}`,
    clock: () => 1_000,
  });
  const tools = createResearchTools({ runtime, artifacts });
  const registry = createToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  const dispatcher = createToolDispatcher({
    registry,
    accessPolicy: {
      async check() {
        return { allowed: true };
      },
    },
  });
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      return {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "call_research",
            name: SUBAGENT_RESEARCH_CAPABILITY,
            arguments: { task: "How many cobblestone does a furnace need?" },
          },
        ],
        metadata: { providerId: "fake", model: "model-a" },
      };
    },
  };
  const loop = createAgentLoop({
    sessions,
    tools: registry,
    dispatcher,
    provider,
    requestBuilder: createSimpleAgentRequestBuilder({
      sessions,
      model: "model-a",
      maxOutputTokens: 100,
      generateRequestId: () => "mc_1",
      clock: () => 1_000,
    }),
    clock: () => 1_000,
    generateMessageId: () => `msg_${++ids}`,
  });
  const runResult = await loop.run(
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      reasoningMode: "fast",
      budget: {
        maxModelCalls: 2,
        maxToolCalls: 2,
        maxDurationMs: 5_000,
      },
    },
    new AbortController().signal
  );
  assert.equal(runResult.endReason, "external_handoff");
  assert.equal(computeRunner.calls.length, 1);
  const transcript = await sessions.getTranscript(session.id);
  const toolMessage = transcript.find(
    (message) => message.role === "tool"
  );
  assert.equal(toolMessage?.metadata?.toolResultStatus, "running");
  const executionId = toolMessage?.metadata?.externalExecutionId;
  assert.equal(typeof executionId, "string");

  computeRunner.resolveNext({
    ...completedOutcome(),
    taskId: String(executionId),
  });
  let status;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    status = await runtime.getStatus(String(executionId), {
      sessionId: session.id,
      actor: "agent",
    });
    if (status.status === "completed") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(status?.status, "completed");

  const resultTool = registry.get("subagent__result")!;
  const result = await resultTool.handler(
    { taskId: executionId },
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_result",
      signal: new AbortController().signal,
    }
  );
  assert.equal(result.status, "completed");
  const parsed = JSON.parse(result.content) as Record<string, unknown>;
  assert.equal(parsed.executionStatus, "completed");
  assert.equal(
    (parsed.report as Record<string, unknown>).summary,
    "A furnace needs eight cobblestone."
  );

  const foreignResult = await resultTool.handler(
    { taskId: executionId },
    {
      sessionId: "foreign",
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_foreign",
      signal: new AbortController().signal,
    }
  );
  assert.equal(foreignResult.status, "failed");
  assert.equal(foreignResult.metadata?.errorCode, "execution_not_found");

  const ownedRecord = await artifacts.get(String(executionId));
  if (ownedRecord === null) {
    throw new Error("expected an owned research record");
  }
  const ownershipCases = [
    {
      taskId: "wrong_binding",
      record: {
        ...ownedRecord,
        taskId: "wrong_binding",
        binding: { portId: "game_port", scopeId: "game" },
      },
    },
    {
      taskId: "wrong_capability",
      record: {
        ...ownedRecord,
        taskId: "wrong_capability",
        capability: "game_action",
      },
    },
  ];
  for (const testCase of ownershipCases) {
    await artifacts.put(testCase.record);
    const rejected = await resultTool.handler(
      { taskId: testCase.taskId },
      {
        sessionId: session.id,
        turnId: turn.id,
        runId: run.id,
        toolCallId: `call_${testCase.taskId}`,
        signal: new AbortController().signal,
      }
    );
    assert.equal(
      rejected.metadata?.errorCode,
      "execution_not_found",
      testCase.taskId
    );
  }

  const researchTool = registry.get(SUBAGENT_RESEARCH_CAPABILITY)!;
  const second = await researchTool.handler(
    { task: "Second research task" },
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_research_2",
      signal: new AbortController().signal,
    }
  );
  assert.equal(second.status, "running");
  const secondId = second.externalExecutionId;
  const runningResult = await resultTool.handler(
    { taskId: secondId },
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_result_2",
      signal: new AbortController().signal,
    }
  );
  assert.equal(runningResult.status, "completed");
  assert.equal(
    (JSON.parse(runningResult.content) as Record<string, unknown>)
      .executionStatus,
    "running"
  );

  const cancelTool = registry.get("subagent__cancel")!;
  const cancel = await cancelTool.handler(
    { taskId: secondId },
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_cancel",
      signal: new AbortController().signal,
    }
  );
  assert.equal(cancel.status, "completed");
  assert.equal(
    (JSON.parse(cancel.content) as Record<string, unknown>).kind,
    "requested"
  );

  const foreignCancel = await cancelTool.handler(
    { taskId: secondId },
    {
      sessionId: "foreign",
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_foreign_cancel",
      signal: new AbortController().signal,
    }
  );
  assert.equal(foreignCancel.status, "failed");
  assert.equal(
    foreignCancel.metadata?.errorCode,
    "permission_denied"
  );

  const emptyResult = await resultTool.handler(
    { taskId: "" },
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_empty",
      signal: new AbortController().signal,
    }
  );
  assert.equal(emptyResult.metadata?.errorCode, "invalid_arguments");
  const emptyCancel = await cancelTool.handler(
    { taskId: "" },
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_empty_cancel",
      signal: new AbortController().signal,
    }
  );
  assert.equal(emptyCancel.metadata?.errorCode, "invalid_arguments");
  const unknownCancel = await cancelTool.handler(
    { taskId: "missing" },
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_unknown_cancel",
      signal: new AbortController().signal,
    }
  );
  assert.equal(unknownCancel.status, "failed");
  assert.equal(
    unknownCancel.metadata?.errorCode,
    "execution_not_found"
  );

  const gameRuntime = createExecutionRuntime({
    port: {
      binding: { portId: "game_port", scopeId: "game" },
      async start(): Promise<never> {
        throw new Error("unused");
      },
      async getStatus() {
        return { kind: "unknown", reason: "unused" };
      },
      async cancel() {
        return { kind: "unsupported", reason: "unused" };
      },
      subscribe() {
        return () => {};
      },
    },
    journal: computeJournal,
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
    clock: () => 1_000,
  });
  await assert.rejects(
    gameRuntime.getStatus(String(executionId), {
      sessionId: session.id,
      actor: "agent",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      (error as { code: string }).code === "binding_mismatch"
  );
});

test("a completed research notice is delivered once through P5", async () => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  let ids = 0;
  const sessions = createSessionManager({
    storage,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++ids}`,
  });
  const session = await sessions.create("world_1");
  const turn = await sessions.createTurn(session.id, {
    type: "user_input",
    content: "research",
  });
  await sessions.updateTurnStatus(session.id, turn.id, "running");
  const journal = createInMemoryExecutionJournal();
  const artifacts = createInMemoryResearchArtifactStore();
  const computeRunner = runner();
  const port = createSubagentExecutionPort({
    runner: computeRunner,
    artifacts,
    resolveWork: () => workSpec(session.id),
    clock: () => 1_000,
    generateId: () => `id_${++ids}`,
    generateEpoch: () => "epoch_compute",
  });
  let executionSequence = 0;
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions,
    generateExecutionId: () => `exec_${++executionSequence}`,
    clock: () => 1_000,
  });
  const access: ExecutionAccessContext = {
    sessionId: session.id,
    actor: "agent",
  };
  const started = await runtime.start(
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: "run_1",
      toolCallId: "call_research",
      capability: SUBAGENT_RESEARCH_CAPABILITY,
      arguments: { task: "research" },
    },
    access
  );
  const executionId = started.executionId;
  await sessions.appendMessages(session.id, [
    {
      id: "msg_assistant",
      role: "assistant",
      toolCalls: [
        {
          id: "call_research",
          name: SUBAGENT_RESEARCH_CAPABILITY,
          arguments: { task: "research" },
        },
      ],
      createdAt: 1_000,
      metadata: {
        sessionId: session.id,
        turnId: turn.id,
        runId: "run_1",
      },
    },
    {
      id: "msg_tool",
      role: "tool",
      toolCallId: "call_research",
      content: `Execution ${executionId} is running.`,
      createdAt: 1_000,
      metadata: {
        sessionId: session.id,
        toolResultStatus: "running",
        externalExecutionId: executionId,
      },
    },
  ]);
  computeRunner.resolveNext({
    ...completedOutcome(),
    taskId: executionId,
  });
  let record;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    record = await journal.get(executionId);
    if (record?.notifications.length === 1) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const notice = record?.notifications[0]?.notice;
  assert.notEqual(notice, undefined);

  let observations = 0;
  const events = createEventManager({
    sessions,
    wakeup: {
      async wake() {
        observations += 1;
        return {
          sessionId: session.id,
          started: true,
          turnId: "turn_wake",
          runId: "run_wake",
        };
      },
    },
    clock: () => 1_000,
    generateMessageId: () => `msg_event_${++ids}`,
    generateObservationId: (event) => `msg_obs_${event.id}`,
  });
  const barrier = createExecutionReceiptBarrier({ sessions });
  const bridge = createExecutionNoticeBridge({
    journal,
    barrier,
    events,
    context: async (sessionId, now) => ({
      sessionId,
      now,
      sessionStatus: "active",
    }),
    clock: () => 1_000,
  });
  const delivery = await bridge.deliver(notice!);
  assert.equal(delivery.stage, "observed");
  if (delivery.stage === "observed") {
    assert.equal(delivery.observationMessageIds.length, 1);
    assert.equal(delivery.wakeup.state, "started");
  }
  assert.equal(observations, 1);
  const transcript = await sessions.getTranscript(session.id);
  assert.equal(
    transcript.filter((message: MindMessage) =>
      message.metadata?.contextRefs?.includes(notice!.id)
    ).length,
    1
  );
  const again = await bridge.deliver(notice!);
  assert.equal(again.stage, "observed");
  const after = await sessions.getTranscript(session.id);
  assert.equal(
    after.filter((message: MindMessage) =>
      message.metadata?.contextRefs?.includes(notice!.id)
    ).length,
    1
  );
});

test("result tools are bounded and report storage failures", async () => {
  const artifacts = createInMemoryResearchArtifactStore();
  const baseRecord = {
    taskId: "large",
    fingerprint: "fp",
    origin: {
      sessionId: "ses_main",
      turnId: "turn",
      runId: "run",
      toolCallId: "call",
    },
    binding: SUBAGENT_COMPUTE_BINDING,
    capability: SUBAGENT_RESEARCH_CAPABILITY,
    acceptedAt: 1,
    updatedAt: 1,
    revision: 3,
    status: "completed" as const,
    workerEpoch: "epoch",
    specDigest: "digest",
    generation: 1,
    grantDelegationId: "delegation_1",
    grantAuthorizationVersion: "v1",
    profileProvider: "fake",
    profileModel: "model-a",
    profileMode: "fast",
    summary: "large result",
    resultRef: "research:large:3",
    artifact: {
      taskId: "large",
      revision: 3,
      savedAt: 1,
      status: "completed" as const,
      contentHash: "hash",
      report: {
        summary: "s".repeat(8_000),
        conclusions: [
          { statement: "x", kind: "supported" as const, evidenceIds: ["ev_1"] },
        ],
        limitations: ["limitation"],
      },
      evidence: [
        {
          id: "ev_1",
          source: "tool_result" as const,
          exposure: "snippet" as const,
          retrievedAt: 1,
          excerpt: "e".repeat(2_000),
        },
      ],
      references: [],
      completeness: "complete" as const,
      truncated: false,
      modelCalls: 1,
      toolCalls: 1,
      durationMs: 1,
      usage: {
        usageReportedCalls: 1,
        usageMissingCalls: 0,
        unsettledCalls: 0,
      },
    },
  };
  await artifacts.put(baseRecord);
  const runtime = {
    async cancel() {
      return { kind: "unsupported", reason: "unused" };
    },
  } as never;
  const tools = createResearchTools({
    runtime,
    artifacts,
    maxResultBytes: 600,
  });
  const resultTool = tools.find((tool) => tool.name === "subagent__result")!;
  const result = await resultTool.handler(
    { taskId: "large" },
    {
      sessionId: "ses_main",
      turnId: "turn",
      runId: "run",
      toolCallId: "call",
      signal: new AbortController().signal,
    }
  );
  assert.equal(result.status, "completed");
  assert.equal(result.content.length <= 600, true);
  const parsed = JSON.parse(result.content) as Record<string, unknown>;
  assert.equal(parsed.truncatedForTool, true);

  const failing = createResearchTools({
    runtime,
    artifacts: {
      async get() {
        throw new Error("store failed");
      },
      async put() {},
    },
  });
  const failedResult = await failing[1].handler(
    { taskId: "large" },
    {
      sessionId: "ses_main",
      turnId: "turn",
      runId: "run",
      toolCallId: "call",
      signal: new AbortController().signal,
    }
  );
  assert.equal(failedResult.metadata?.errorCode, "result_unavailable");

  assert.throws(
    () => createResearchTools({ runtime, artifacts, maxResultBytes: 100 }),
    TypeError
  );
});

function artifactRecord(
  overrides: {
    summary?: string;
    artifact?: Record<string, unknown>;
  } = {}
) {
  return {
    taskId: "bounded",
    fingerprint: "fp",
    origin: {
      sessionId: "ses_main",
      turnId: "turn",
      runId: "run",
      toolCallId: "call",
    },
    binding: SUBAGENT_COMPUTE_BINDING,
    capability: SUBAGENT_RESEARCH_CAPABILITY,
    acceptedAt: 1,
    updatedAt: 1,
    revision: 2,
    status: "completed" as const,
    workerEpoch: "epoch",
    specDigest: "digest",
    generation: 1,
    grantDelegationId: "delegation_1",
    grantAuthorizationVersion: "v1",
    profileProvider: "fake",
    profileModel: "model-a",
    profileMode: "fast",
    summary: overrides.summary ?? "short",
    artifact: {
      taskId: "bounded",
      revision: 2,
      savedAt: 1,
      status: "completed" as const,
      contentHash: "hash",
      evidence: [],
      references: [],
      completeness: "complete" as const,
      truncated: false,
      modelCalls: 1,
      toolCalls: 1,
      durationMs: 1,
      usage: {
        usageReportedCalls: 1,
        usageMissingCalls: 0,
        unsettledCalls: 0,
      },
      ...(overrides.artifact ?? {}),
    },
  };
}

test("result truncation removes bounded units and cancel rethrows unknown errors", async () => {
  const artifacts = createInMemoryResearchArtifactStore();
  const records = [
    artifactRecord({
      artifact: {
        report: { summary: "s", conclusions: [], limitations: [] },
        evidence: [
          {
            id: "ev_big",
            source: "tool_result",
            exposure: "snippet",
            retrievedAt: 1,
            excerpt: "e".repeat(5_000),
          },
        ],
      },
    }),
    artifactRecord({
      artifact: {
        references: [
          {
            id: "ref_big",
            source: "knowledge",
            documentId: "doc",
            contentHash: "hash",
            summary: "s".repeat(5_000),
          },
        ],
      },
    }),
    artifactRecord({
      artifact: {
        report: {
          summary: "s",
          conclusions: [
            { statement: "x".repeat(2_000), kind: "inference", evidenceIds: [] },
          ],
          limitations: ["l".repeat(2_000)],
        },
      },
    }),
    artifactRecord({
      summary: "short",
      artifact: {
        report: { summary: "s".repeat(5_000), conclusions: [], limitations: [] },
      },
    }),
    artifactRecord({
      summary: "short",
      artifact: {
        report: { summary: "s".repeat(5_000), conclusions: [], limitations: [] },
      },
    }),
  ];
  for (const [index, record] of records.entries()) {
    const enriched =
      index === 0
        ? {
            ...record,
            failure: { code: "record_failed", message: "record failure" },
            artifact: {
              ...record.artifact,
              omitted: {
                conclusions: 1,
                evidence: 1,
                references: 1,
                limitations: 1,
              },
              failure: { code: "artifact_failed", message: "artifact failure" },
            },
          }
        : index === 4
          ? {
              ...record,
              failure: {
                code: "record_failed",
                message: "f".repeat(5_000),
              },
            }
          : record;
    await artifacts.put({ ...enriched, taskId: `bounded_${index}` });
  }
  const runtime = { async cancel() {} } as never;
  const context = {
    sessionId: "ses_main",
    turnId: "turn",
    runId: "run",
    toolCallId: "call",
    signal: new AbortController().signal,
  };
  const maxes = [1_200, 1_200, 1_200, 900, 520];
  for (const [index, maxResultBytes] of maxes.entries()) {
    const tools = createResearchTools({
      runtime,
      artifacts,
      maxResultBytes,
    });
    const result = await tools[1].handler(
      { taskId: `bounded_${index}` },
      context
    );
    assert.equal(result.status, "completed");
    const parsed = JSON.parse(result.content) as Record<string, unknown>;
    assert.equal(parsed.truncatedForTool, true);
    assert.equal(
      Buffer.byteLength(result.content) <= maxResultBytes,
      true
    );
    const omittedForTool = parsed.omittedForTool as Record<string, number>;
    if (index === 0) {
      assert.equal(parsed.evidence, undefined);
      assert.equal(omittedForTool.evidence, 1);
    }
    if (index === 1) {
      assert.equal(parsed.references, undefined);
      assert.equal(omittedForTool.references, 1);
    }
    if (index === 2) {
      assert.deepEqual(
        (parsed.report as Record<string, unknown>).conclusions,
        []
      );
      assert.equal(omittedForTool.conclusions, 1);
    }
    if (index === 3) {
      assert.equal(parsed.report, undefined);
      assert.equal(omittedForTool.report, true);
    }
    if (index === 4) {
      assert.equal(
        String(parsed.summary ?? "").length <= 400,
        true
      );
    }
  }

  const throwingRuntime = {
    async cancel() {
      throw new Error("unexpected cancel failure");
    },
  } as never;
  const throwingTools = createResearchTools({
    runtime: throwingRuntime,
    artifacts,
  });
  await assert.rejects(
    throwingTools[2].handler({ taskId: "bounded_0" }, context)
  );
});

test("result truncation covers limitations-only and minimal fallbacks", async () => {
  const artifacts = createInMemoryResearchArtifactStore();
  const limitationRecord = artifactRecord({
    artifact: {
      report: {
        summary: "s",
        conclusions: [],
        limitations: ["l".repeat(2_000)],
      },
    },
  });
  await artifacts.put({ ...limitationRecord, taskId: "limits_only" });
  const runtime = { async cancel() {} } as never;
  const context = {
    sessionId: "ses_main",
    turnId: "turn",
    runId: "run",
    toolCallId: "call",
    signal: new AbortController().signal,
  };
  const tools = createResearchTools({
    runtime,
    artifacts,
    maxResultBytes: 900,
  });
  const limited = await tools[1].handler(
    { taskId: "limits_only" },
    context
  );
  assert.equal(limited.status, "completed");
  const parsed = JSON.parse(limited.content) as Record<string, unknown>;
  assert.equal(
    (parsed.omittedForTool as Record<string, number>).limitations,
    1
  );
  assert.equal(Buffer.byteLength(limited.content) <= 900, true);

  const hugeId = "x".repeat(256);
  const minimalRecord = artifactRecord({
    summary: "s".repeat(400),
    artifact: {
      report: {
        summary: "s".repeat(5_000),
        conclusions: [],
        limitations: [],
      },
    },
  });
  await artifacts.put({
    ...minimalRecord,
    taskId: hugeId,
    resultRef: `research:${"r".repeat(300)}`,
    failure: { code: "failed", message: "f".repeat(300) },
    artifact: {
      ...minimalRecord.artifact,
      failure: { code: "worker_failed", message: "w".repeat(300) },
    },
  });
  const minimalTools = createResearchTools({
    runtime,
    artifacts,
    maxResultBytes: 512,
  });
  const minimal = await minimalTools[1].handler(
    { taskId: hugeId },
    context
  );
  assert.equal(minimal.status, "completed");
  assert.equal(Buffer.byteLength(minimal.content) <= 512, true);
  const minimalParsed = JSON.parse(minimal.content) as {
    failure?: { code: string } | string;
    artifactFailure?: { code: string } | string;
  };
  assert.equal(
    typeof minimalParsed.failure === "string"
      ? minimalParsed.failure
      : minimalParsed.failure?.code,
    "failed"
  );
  assert.equal(
    typeof minimalParsed.artifactFailure === "string"
      ? minimalParsed.artifactFailure
      : minimalParsed.artifactFailure?.code,
    "worker_failed"
  );

  for (let max = 512; max <= 6_000; max += 50) {
    const varyingTools = createResearchTools({
      runtime,
      artifacts,
      maxResultBytes: max,
    });
    const varying = await varyingTools[1].handler(
      { taskId: hugeId },
      context
    );
    assert.equal(
      Buffer.byteLength(varying.content) <= max,
      true,
      `max ${max}`
    );
  }

  const longCodeId = "c".repeat(256);
  await artifacts.put({
    ...artifactRecord({
      summary: "short",
      artifact: {
        report: {
          summary: "s".repeat(5_000),
          conclusions: [],
          limitations: [],
        },
        omitted: {
          conclusions: 1,
          evidence: 2,
          references: 3,
          limitations: 4,
        },
      },
    }),
    taskId: longCodeId,
    failure: { code: "f".repeat(150), message: "m".repeat(300) },
    resultRef: `research:${"r".repeat(300)}`,
  });
  const longCode = await minimalTools[1].handler(
    { taskId: longCodeId },
    context
  );
  assert.equal(Buffer.byteLength(longCode.content) <= 512, true);

  const summaryFallbackId = "y".repeat(256);
  await artifacts.put({
    ...artifactRecord({
      summary: "s".repeat(400),
      artifact: {
        report: {
          summary: "s".repeat(5_000),
          conclusions: [],
          limitations: [],
        },
      },
    }),
    taskId: summaryFallbackId,
  });
  const summaryFallback = await minimalTools[1].handler(
    { taskId: summaryFallbackId },
    context
  );
  assert.equal(Buffer.byteLength(summaryFallback.content) <= 512, true);

  const usageFallbackId = "z".repeat(32);
  await artifacts.put({
    ...artifactRecord({
      summary: "short",
      artifact: {
        report: {
          summary: "s".repeat(5_000),
          conclusions: [],
          limitations: [],
        },
      },
    }),
    taskId: usageFallbackId,
    failure: { code: "failed", message: "f".repeat(350) },
  });
  const usageTools = createResearchTools({
    runtime,
    artifacts,
    maxResultBytes: 620,
  });
  const usageFallback = await usageTools[1].handler(
    { taskId: usageFallbackId },
    context
  );
  assert.equal(Buffer.byteLength(usageFallback.content) <= 620, true);
  assert.throws(
    () => createResearchTools(null as never),
    TypeError
  );
});

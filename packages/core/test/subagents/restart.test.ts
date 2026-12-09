import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { EventProcessResult } from "@ludensagent/core/events/types.ts";
import {
  createFileExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import { createExecutionNoticeBridge } from "@ludensagent/core/execution/notice-bridge.ts";
import { createExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import type { ExecutionAccessContext } from "@ludensagent/core/execution/types.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import {
  createFileResearchArtifactStore,
  type ResearchArtifactStore,
} from "@ludensagent/core/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_RESEARCH_CAPABILITY,
} from "@ludensagent/core/subagents/execution-port.ts";
import type {
  DelegatedResearchResources,
  IsolatedResearchRunner,
  ResearchRunOutcome,
} from "@ludensagent/core/subagents/types.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";

function outcome(taskId: string): ResearchRunOutcome {
  return {
    taskId,
    status: "completed",
    report: {
      summary: "Persisted research result.",
      conclusions: [],
      limitations: [],
    },
    evidence: [
      {
        id: "ev_persisted",
        source: "tool_result",
        exposure: "snippet",
        retrievedAt: 1_000,
        excerpt: "persisted evidence",
        contentHash: "hash_persisted",
      },
    ],
    references: [],
    completeness: "complete",
    truncated: false,
    modelCalls: 1,
    toolCalls: 0,
    durationMs: 1.25,
    usage: {
      usageReportedCalls: 1,
      usageMissingCalls: 0,
      unsettledCalls: 0,
    },
  };
}

function resources(): DelegatedResearchResources {
  return {
    childSessionId: "child_restart",
    delegationId: "delegation_restart",
    generation: 1,
    tools: createToolRegistry(),
    isActive: () => true,
    async release() {},
  };
}

function workSpec(ownerSessionId: string) {
  return {
    profile: {
      mode: "fast" as const,
      provider: "fake",
      model: "model-a",
      maxModelCalls: 1,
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
      maxModelCalls: 1,
      maxToolCalls: 0,
      maxDurationMs: 5_000,
      maxInputTokensPerCall: 2_000,
      maxOutputTokensPerCall: 100,
      maxTotalInputTokens: 4_000,
      maxTotalOutputTokens: 200,
      maxResultBytes: 8_000,
      maxEvidenceItems: 4,
    },
    grant: {
      delegationId: "delegation_restart",
      ownerSessionId,
      principalKey: "principal_restart",
      providerIds: [],
      toolNames: ["resource__query"],
      expiresAt: 1_000_000,
      authorizationVersion: "v1",
    },
    resources: resources(),
  };
}

function scriptedRunner(calls: string[]): IsolatedResearchRunner {
  return {
    async run(input) {
      calls.push(input.config.taskId);
      try {
        return outcome(input.config.taskId);
      } finally {
        await input.resources.release();
      }
    },
  };
}

async function waitForCompleted(
  runtime: ReturnType<typeof createExecutionRuntime>,
  executionId: string,
  access: ExecutionAccessContext
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const snapshot = await runtime.getStatus(executionId, access);
    if (snapshot.status === "completed") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("research did not complete");
}

function settledProcess(noticeId: string): EventProcessResult {
  return {
    sessionId: "ses_restart",
    events: [
      {
        id: noticeId,
        sessionId: "ses_restart",
        source: "execution",
        category: "execution",
        type: "execution_completed",
        urgency: "normal",
        summary: "completed",
        payload: {},
        createdAt: 1_000,
      },
    ],
    decision: {
      wakeup: false,
      handling: "passive",
      urgency: "normal",
      interruptCurrentRun: false,
      deferred: false,
      eventIds: [noticeId],
      reason: "passive",
    },
    observations: [
      {
        id: "msg_observation_restart",
        role: "user",
        content: "Execution observation",
        createdAt: 1_001,
        metadata: {
          sessionId: "ses_restart",
          kind: "runtime_notice",
          contextRefs: [noticeId],
        },
      },
    ],
    wakeup: { sessionId: "ses_restart", started: false, reason: "passive" },
    consumed: true,
    deferred: false,
  } as EventProcessResult;
}

function fakeEvents(noticeId: string) {
  let published = 0;
  let processed = 0;
  return {
    counts: () => ({ published, processed }),
    events: {
      async publish(event: { id: string }) {
        published += 1;
        return {
          eventId: event.id,
          accepted: true,
          duplicate: false,
          queueSize: 1,
        };
      },
      async process() {
        processed += 1;
        return settledProcess(noticeId);
      },
      async evaluate() {
        throw new Error("unexpected evaluate");
      },
      async wakeup() {
        throw new Error("unexpected wakeup");
      },
    },
  };
}

test("file-backed rebuild delivers the stored result without rerunning research", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-restart-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
  const storage = createInMemorySessionStorage();
  await storage.init();
  let ids = 0;
  const sessions = createSessionManager({
    storage,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++ids}`,
  });
  const session = await sessions.create("world_restart");
  const turn = await sessions.createTurn(session.id, {
    type: "user_input",
    content: "start research",
  });
  await sessions.updateTurnStatus(session.id, turn.id, "running");
  const run = await sessions.createRun(session.id, turn.id, "fast");

  const journalPath = join(dataDir, "journal");
  const artifactPath = join(dataDir, "artifacts");
  const firstCalls: string[] = [];
  const firstArtifacts: ResearchArtifactStore =
    createFileResearchArtifactStore({ dataDir: artifactPath });
  let executionSequence = 0;
  const firstRuntime = createExecutionRuntime({
    port: createSubagentExecutionPort({
      runner: scriptedRunner(firstCalls),
      artifacts: firstArtifacts,
      resolveWork: () => workSpec(session.id),
      clock: () => 1_000,
      generateId: () => `id_${++ids}`,
      generateEpoch: () => "epoch_restart",
    }),
    journal: createFileExecutionJournal({ dataDir: journalPath }),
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
    generateExecutionId: () => `exec_restart_${++executionSequence}`,
    clock: () => 1_000,
  });
  const access: ExecutionAccessContext = {
    sessionId: session.id,
    actor: "agent",
  };
  const started = await firstRuntime.start(
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_restart",
      capability: SUBAGENT_RESEARCH_CAPABILITY,
      arguments: { task: "persist research" },
    },
    access
  );
  const executionId = started.executionId;
  await waitForCompleted(firstRuntime, executionId, access);
  assert.deepEqual(firstCalls, [executionId]);
  const firstResultRefs = (
    await firstRuntime.getStatus(executionId, access)
  ).resultRefs;
  assert.notEqual(firstResultRefs, undefined);

  await sessions.appendMessages(session.id, [
    {
      id: "msg_assistant_restart",
      role: "assistant",
      toolCalls: [
        {
          id: "call_restart",
          name: SUBAGENT_RESEARCH_CAPABILITY,
          arguments: { task: "persist research" },
        },
      ],
      createdAt: 1_000,
      metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
    },
    {
      id: "msg_tool_restart",
      role: "tool",
      toolCallId: "call_restart",
      content: `Execution ${executionId} is running.`,
      createdAt: 1_000,
      metadata: {
        sessionId: session.id,
        toolResultStatus: "running",
        externalExecutionId: executionId,
      },
    },
  ]);
  await firstRuntime.shutdown();

  const rebuiltCalls: string[] = [];
  let rebuiltResolveCalls = 0;
  const rebuiltJournal: ExecutionJournal = createFileExecutionJournal({
    dataDir: journalPath,
  });
  const rebuiltRuntime = createExecutionRuntime({
    port: createSubagentExecutionPort({
      runner: scriptedRunner(rebuiltCalls),
      artifacts: createFileResearchArtifactStore({ dataDir: artifactPath }),
      resolveWork: () => {
        rebuiltResolveCalls += 1;
        return workSpec(session.id);
      },
      clock: () => 1_000,
      generateId: () => `id_rebuilt_${++ids}`,
      generateEpoch: () => "epoch_rebuilt",
    }),
    journal: rebuiltJournal,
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
    generateExecutionId: () => `exec_unexpected_${++executionSequence}`,
    clock: () => 1_000,
  });
  const recovery = await rebuiltRuntime.recover({ sessionId: session.id });
  assert.equal(recovery.reconciled, 0);
  assert.equal(recovery.pendingDelivery, 1);
  assert.deepEqual(rebuiltCalls, []);
  assert.equal(
    rebuiltResolveCalls,
    0,
    "recovery must not request a new grant or work spec"
  );
  const rebuiltStatus = await rebuiltRuntime.getStatus(executionId, access);
  assert.equal(rebuiltStatus.status, "completed");
  assert.deepEqual(rebuiltStatus.resultRefs, firstResultRefs);
  assert.deepEqual(rebuiltCalls, []);

  const record = await rebuiltJournal.get(executionId);
  const notice = record?.notifications.find(
    (item) => item.stage !== "settled"
  )?.notice;
  assert.notEqual(notice, undefined);
  const events = fakeEvents(notice!.id);
  const bridge = createExecutionNoticeBridge({
    journal: rebuiltJournal,
    barrier: createExecutionReceiptBarrier({ sessions }),
    events: events.events,
    context: async (sessionId, now) => ({
      sessionId,
      now,
      sessionStatus: "active",
    }),
    clock: () => 2_000,
  });
  const delivered = await bridge.deliver(notice!);
  assert.equal(delivered.stage, "observed");
  assert.deepEqual(events.counts(), { published: 1, processed: 1 });
  const replayed = await bridge.deliver(notice!);
  assert.equal(replayed.stage, "observed");
  assert.deepEqual(events.counts(), { published: 1, processed: 1 });
  assert.deepEqual(rebuiltCalls, []);
  const settled = await rebuiltJournal.get(executionId);
  assert.equal(
    settled?.notifications.every((item) => item.stage === "settled"),
    true
  );
  await rebuiltRuntime.shutdown();
});

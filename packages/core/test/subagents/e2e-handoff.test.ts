import assert from "node:assert/strict";
import test from "node:test";

import { createAgentLoop } from "@ludens/core/agent/agent-loop.ts";
import { createSimpleAgentRequestBuilder } from "@ludens/core/agent/request-builder.ts";
import { createEventManager } from "@ludens/core/events/event-manager.ts";
import { createSessionWakeupPort } from "@ludens/core/events/wakeup.ts";
import type { ResourceView } from "@ludens/core/extensions/resources.ts";
import { createExecutionNoticeBridge } from "@ludens/core/execution/notice-bridge.ts";
import { createExecutionReceiptBarrier } from "@ludens/core/execution/receipt-barrier.ts";
import { createInMemoryExecutionJournal } from "@ludens/core/execution/journal.ts";
import { createExecutionRuntime } from "@ludens/core/execution/runtime.ts";
import type {
  ExecutionAccessContext,
  ExecutionPort,
  ExternalExecutionEvent,
} from "@ludens/core/execution/types.ts";
import type { ModelRequest } from "@ludens/core/protocol/model.ts";
import type { ModelProvider } from "@ludens/core/providers/model-provider.ts";
import { createInMemorySessionStorage } from "@ludens/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludens/core/session/session-manager.ts";
import { createInMemoryResearchArtifactStore } from "@ludens/core/subagents/artifact-store.ts";
import { createDelegatedResearchResources } from "@ludens/core/subagents/delegation.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_RESEARCH_CAPABILITY,
} from "@ludens/core/subagents/execution-port.ts";
import { REPORT_TOOL_NAME } from "@ludens/core/subagents/report-tool.ts";
import { createIsolatedResearchRunner } from "@ludens/core/subagents/runner.ts";
import type {
  DelegatedResearchResources,
  ResearchGrant,
} from "@ludens/core/subagents/types.ts";
import { createResearchTools } from "@ludens/core/subagents/tools.ts";
import { createToolDispatcher } from "@ludens/core/tools/dispatcher.ts";
import {
  createToolRegistry,
  type ToolRegistry,
} from "@ludens/core/tools/registry.ts";
import {
  completeResult,
  documentReference,
  knowledgeEntry,
  knowledgeProvider,
} from "../extensions/helpers.ts";

const CHILD_REPORT = "CHILD-ONLY-FACT: a furnace needs eight cobblestone.";
const CHILD_EXCERPT = "CHILD-ONLY-EVIDENCE: furnace entry";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function controlledView(
  entered: ReturnType<typeof deferred>,
  gate: ReturnType<typeof deferred>
): ResourceView {
  return {
    generation: 3,
    providers: [
      knowledgeProvider({
        id: "knowledge_1",
        async search() {
          entered.resolve();
          await gate.promise;
          return completeResult({
            entries: [
              knowledgeEntry({
                id: "child_entry",
                sourceId: "furnace_doc",
                content: CHILD_EXCERPT,
              }),
            ],
            references: [
              documentReference({
                id: "ref_v1",
                documentId: "furnace_doc",
                version: "1",
              }),
            ],
          });
        },
      }),
    ],
    info: {
      generation: 3,
      sessionId: "ses_child_e2e",
      providerIds: ["knowledge_1"],
      toolNames: ["resource__query"],
      catalogRevision: "3",
    },
  };
}

function parentQueryTool() {
  return {
    name: "resource__query",
    description: "query resources",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    category: "information" as const,
    executionMode: "immediate" as const,
    sideEffect: "none" as const,
    availability: "available" as const,
    version: "1",
    permissions: [],
    async handler() {
      return { status: "completed" as const, content: "parent" };
    },
  };
}

function delegation(
  ownerSessionId: string,
  view: ResourceView
): {
  grant: ResearchGrant;
  resources: DelegatedResearchResources;
  parentTools: ToolRegistry;
} {
  const grant: ResearchGrant = {
    delegationId: "delegation_e2e",
    ownerSessionId,
    principalKey: "principal_e2e",
    providerIds: ["knowledge_1"],
    toolNames: ["resource__query"],
    expiresAt: 1_000_000,
    authorizationVersion: "v1",
  };
  const parentTools = createToolRegistry();
  parentTools.register(parentQueryTool());
  const resources = createDelegatedResearchResources({
    childSessionId: "ses_child_e2e",
    grant,
    view,
    parentTools,
    approvedToolNames: ["resource__query"],
    clock: () => 1_000,
  });
  return { grant, resources, parentTools };
}

function workSpec(
  ownerSessionId: string,
  grant: ResearchGrant,
  resources: DelegatedResearchResources
) {
  return {
    profile: {
      mode: "fast" as const,
      provider: "child",
      model: "model-a",
      maxModelCalls: 4,
      maxToolCalls: 4,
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
      maxModelCalls: 4,
      maxToolCalls: 4,
      maxDurationMs: 5_000,
      maxInputTokensPerCall: 2_000,
      maxOutputTokensPerCall: 100,
      maxTotalInputTokens: 4_000,
      maxTotalOutputTokens: 200,
      maxResultBytes: 8_000,
      maxEvidenceItems: 4,
    },
    grant: { ...grant, ownerSessionId },
    resources,
  };
}

function evidenceFromMessages(request: ModelRequest): string | undefined {
  const toolMessages = request.messages.filter(
    (message) => message.role === "tool"
  );
  const last = toolMessages.at(-1)?.content;
  if (last === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(last);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "evidenceIds" in parsed &&
      Array.isArray((parsed as { evidenceIds?: unknown }).evidenceIds)
    ) {
      const first = (parsed as { evidenceIds: unknown[] }).evidenceIds[0];
      return typeof first === "string" ? first : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function childModel(): ModelProvider {
  let reported = false;
  return {
    id: "child",
    async generate(request) {
      const evidenceId = evidenceFromMessages(request);
      if (evidenceId === undefined) {
        return {
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "child_query",
              name: "resource__query",
              arguments: { source: "knowledge", query: "furnace" },
            },
          ],
          metadata: { providerId: "child", model: "model-a" },
        };
      }
      if (reported) {
        throw new Error("unexpected extra child model call");
      }
      reported = true;
      return {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "child_report",
            name: REPORT_TOOL_NAME,
            arguments: {
              summary: CHILD_REPORT,
              conclusions: [
                {
                  statement: CHILD_REPORT,
                  kind: "supported",
                  evidenceIds: [evidenceId],
                },
              ],
              limitations: ["CHILD-ONLY-LIMITATION"],
            },
          },
        ],
        metadata: { providerId: "child", model: "model-a" },
      };
    },
  };
}

function gamePort(): ExecutionPort & {
  emit(event: ExternalExecutionEvent): void;
  cancellations: number;
} {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const states = new Map<string, { status: "running" | "completed" }>();
  const port = {
    binding: { portId: "game_port", scopeId: "game" },
    cancellations: 0,
    async start(request: { executionId: string }) {
      states.set(request.executionId, { status: "running" });
      return {
        kind: "accepted" as const,
        snapshot: {
          executionId: request.executionId,
          status: "running" as const,
          revision: 1,
          observedAt: 1_000,
          summary: "game action running",
        },
      };
    },
    async getStatus(executionId: string) {
      const state = states.get(executionId);
      if (state === undefined) {
        return { kind: "unknown" as const, reason: "missing" };
      }
      return {
        kind: "known" as const,
        snapshot: {
          executionId,
          status: state.status,
          revision: state.status === "completed" ? 2 : 1,
          observedAt: 1_000,
          summary: state.status,
        },
      };
    },
    async cancel() {
      port.cancellations += 1;
      return { kind: "requested" as const };
    },
    subscribe(listener: (event: ExternalExecutionEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(event: ExternalExecutionEvent) {
      states.set(event.executionId, { status: "completed" });
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
  return port;
}

async function waitForStatus(
  runtime: ReturnType<typeof createExecutionRuntime>,
  executionId: string,
  access: ExecutionAccessContext,
  status: string
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if ((await runtime.getStatus(executionId, access)).status === status) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`execution ${executionId} did not reach ${status}`);
}

test("real research continues after main handoff without polluting the main session", async () => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  let ids = 0;
  const sessions = createSessionManager({
    storage,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++ids}`,
  });
  const session = await sessions.create("world_e2e");
  const turn = await sessions.createTurn(session.id, {
    type: "user_input",
    content: "research the furnace",
  });
  await sessions.updateTurnStatus(session.id, turn.id, "running");
  await sessions.appendMessages(session.id, [
    {
      id: "msg_user_e2e",
      role: "user",
      content: "research the furnace",
      createdAt: 1_000,
      metadata: { sessionId: session.id },
    },
  ]);
  const run = await sessions.createRun(session.id, turn.id, "fast");

  const deliveries = new Map<string, { turnId: string; runId?: string }>();
  const wakeup = createSessionWakeupPort({
    sessions,
    delivery: {
      async find(key) {
        return deliveries.get(key) ?? null;
      },
      async save(key, record) {
        deliveries.set(key, record);
      },
    },
    async startTurn(input) {
      await sessions.updateTurnStatus(
        input.sessionId,
        input.turn.id,
        "running"
      );
      const next = await sessions.createRun(
        input.sessionId,
        input.turn.id,
        "fast"
      );
      return { started: true, runId: next.id };
    },
  });
  const events = createEventManager({
    sessions,
    wakeup,
    clock: () => 1_000,
    generateMessageId: () => `msg_event_${++ids}`,
    generateObservationId: (event) => `msg_obs_${event.id}`,
  });

  const journal = createInMemoryExecutionJournal();
  const artifacts = createInMemoryResearchArtifactStore();
  const queryEntered = deferred();
  const queryGate = deferred();
  const controlled = delegation(
    session.id,
    controlledView(queryEntered, queryGate)
  );
  let executionSequence = 0;
  const computeRuntime = createExecutionRuntime({
    port: createSubagentExecutionPort({
      runner: createIsolatedResearchRunner({
        provider: childModel(),
        clock: () => 1_000,
        monotonicNow: (() => {
          let tick = 0;
          return () => (tick += 1.5);
        })(),
        generateId: () => `child_id_${++ids}`,
      }),
      artifacts,
      resolveWork: () =>
        workSpec(
          session.id,
          controlled.grant,
          controlled.resources
        ),
      clock: () => 1_000,
      generateId: () => `id_${++ids}`,
      generateEpoch: () => "epoch_compute",
    }),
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
    generateExecutionId: () => `exec_compute_${++executionSequence}`,
    clock: () => 1_000,
  });
  const game = gamePort();
  const gameRuntime = createExecutionRuntime({
    port: game,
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
    generateExecutionId: () => `exec_game_${++executionSequence}`,
    clock: () => 1_000,
  });

  const access: ExecutionAccessContext = {
    sessionId: session.id,
    actor: "agent",
  };
  const gameExecution = await gameRuntime.start(
    {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_game",
      capability: "game__mine",
      arguments: { target: "stone" },
    },
    access
  );

  const registry = createToolRegistry();
  for (const tool of createResearchTools({
    runtime: computeRuntime,
    artifacts,
  })) {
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
    generateMessageId: () => `msg_main_${++ids}`,
  });
  const mainController = new AbortController();
  const mainRun = await loop.run(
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
    mainController.signal
  );
  assert.equal(mainRun.endReason, "external_handoff");
  await queryEntered.promise;
  const transcriptAfterHandoff = await sessions.getTranscript(session.id);
  const executionId = transcriptAfterHandoff.find(
    (message) => message.metadata?.externalExecutionId !== undefined
  )?.metadata?.externalExecutionId;
  assert.notEqual(executionId, undefined);
  assert.equal(
    (await computeRuntime.getStatus(executionId!, access)).status,
    "running"
  );
  assert.equal(
    (await gameRuntime.getStatus(gameExecution.executionId, access)).status,
    "running"
  );
  assert.equal(
    transcriptAfterHandoff.some((message) =>
      message.content?.includes("CHILD-ONLY")
    ),
    false
  );

  mainController.abort();
  assert.equal(
    (await computeRuntime.getStatus(executionId!, access)).status,
    "running"
  );
  assert.equal(
    (await gameRuntime.getStatus(gameExecution.executionId, access)).status,
    "running"
  );

  await assert.rejects(
    computeRuntime.getStatus(gameExecution.executionId, access),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "binding_mismatch"
  );
  await assert.rejects(
    gameRuntime.getStatus(executionId!, access),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "binding_mismatch"
  );

  queryGate.resolve();
  await waitForStatus(computeRuntime, executionId!, access, "completed");
  const artifact = (await artifacts.get(executionId!))?.artifact;
  assert.notEqual(artifact, undefined);
  assert.equal(artifact?.report?.summary, CHILD_REPORT);
  assert.equal(
    artifact?.references.some((reference) => reference.version === "1"),
    true
  );

  const bridge = createExecutionNoticeBridge({
    journal,
    barrier: createExecutionReceiptBarrier({ sessions }),
    events,
    context: async (sessionId, now) => {
      const current = await sessions.get(sessionId);
      return {
        sessionId,
        now,
        sessionStatus: current?.status ?? "closed",
      };
    },
    eventForNotice: async (notice) => {
      const record = await artifacts.get(notice.executionId);
      const stored = record?.artifact;
      const evidenceIds = stored?.evidence.map((item) => item.id) ?? [];
      return {
        id: notice.id,
        sessionId: notice.origin.sessionId,
        source: "research",
        category: "research",
        type: `research_${notice.type}`,
        urgency: "normal",
        summary: `Research ${notice.type}: ${notice.resultRefs.join(
          ", "
        )} | completeness=${stored?.completeness ?? "unknown"} | evidence=${
          evidenceIds.length === 0 ? "none" : evidenceIds.join(",")
        }`,
        payload: {
          executionId: notice.executionId,
          completeness: stored?.completeness,
          evidenceIds,
          resultRefs: [...notice.resultRefs],
        },
        createdAt: notice.occurredAt,
        evidence: { source: "direct_observation" },
        handlingHint: "fast_wakeup",
      };
    },
    clock: () => 2_000,
  });
  const record = await journal.get(executionId!);
  const notice = record?.notifications.find(
    (item) => item.stage !== "settled"
  )?.notice;
  assert.notEqual(notice, undefined);
  const delivered = await bridge.deliver(notice!);
  assert.equal(delivered.stage, "observed");
  const settled = await journal.get(executionId!);
  assert.equal(
    settled?.notifications.every((item) => item.stage === "settled"),
    true
  );

  const transcript = await sessions.getTranscript(session.id);
  const observations = transcript.filter(
    (message) => message.metadata?.contextRefs?.includes(notice!.id) === true
  );
  assert.equal(observations.length, 1);
  assert.equal(
    observations[0].content?.includes("evidence=child_id_"),
    true
  );
  assert.equal(
    observations[0].content?.includes(`research:${executionId}`),
    true
  );
  assert.equal(
    observations[0].content?.includes("completeness=complete"),
    true
  );
  assert.equal(observations[0].content?.includes(CHILD_EXCERPT), false);
  assert.equal(
    (observations[0].content?.length ?? 0) <= 1_500,
    true
  );
  assert.equal(
    transcript.some(
      (message) =>
        message.content?.includes("CHILD-ONLY-FACT") === true ||
        message.content?.includes("CHILD-ONLY-EVIDENCE") === true
    ),
    false
  );

  game.emit({
    eventId: "evt_game_completed",
    executionId: gameExecution.executionId,
    revision: 2,
    occurredAt: 3_000,
    type: "completed",
    summary: "game action completed",
    snapshot: {
      executionId: gameExecution.executionId,
      status: "completed",
      revision: 2,
      observedAt: 3_000,
      summary: "game action completed",
    },
  });
  await waitForStatus(
    gameRuntime,
    gameExecution.executionId,
    access,
    "completed"
  );
  assert.equal(
    (await computeRuntime.getStatus(executionId!, access)).status,
    "completed"
  );
  assert.equal(game.cancellations, 0);
  await computeRuntime.shutdown();
  await gameRuntime.shutdown();
});

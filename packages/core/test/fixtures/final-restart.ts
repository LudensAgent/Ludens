import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
  createFileWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state/workspace-store.ts";
import type { WorkingContextStore } from "@ludensagent/core/context-state/workspace-types.ts";
import { createFileExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import type {
  ExecutionBinding,
  ExecutionPort,
  ExecutionRuntime,
  ExternalExecutionRequest,
} from "@ludensagent/core/execution/types.ts";
import { createFileWakeupDeliveryStore } from "@ludensagent/core/events/file-wakeup-delivery-store.ts";
import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type { ResourceBinding } from "@ludensagent/core/extensions/types.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { createReferenceToolPackages } from "@ludensagent/core/tool-packages/index.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { runtimePrompts } from "../runtime/helpers.ts";
import { testTool } from "../tools/helpers.ts";

const BULK_CONTENT = "restart evidence ".repeat(240);
const executionBinding: ExecutionBinding = {
  portId: "port_s4",
  scopeId: "scope_s4",
};
const adapterBinding: ResourceBinding = {
  adapterId: "adapter_s4",
  worldKey: "world_s4",
  executionBindingKey: deriveExecutionBindingKey(executionBinding),
};
const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 6,
    maxToolCalls: 12,
  },
});

interface FakePort {
  port: ExecutionPort;
  starts: ExternalExecutionRequest[];
  statusCalls: string[];
  cancels: string[];
}

function createFakePort(): FakePort {
  const starts: ExternalExecutionRequest[] = [];
  const statusCalls: string[] = [];
  const cancels: string[] = [];
  const port: ExecutionPort = {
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
      statusCalls.push(executionId);
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "running",
          revision: 1,
          observedAt: 1_000,
          summary: "still running",
        },
      };
    },
    async cancel(executionId) {
      cancels.push(executionId);
      return { kind: "requested" };
    },
    subscribe() {
      return () => undefined;
    },
  };
  return { port, starts, statusCalls, cancels };
}

function restartAdapter(): GameAdapterPort {
  return {
    manifest: {
      adapterId: "adapter_s4",
      gameId: "game_s4",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: [],
    },
  };
}

const bulkTool = testTool({
  name: "test__bulk",
  description: "Return persisted evidence.",
  handler: async () => ({ status: "completed", content: BULK_CONTENT }),
});

function workTool(runtime: ExecutionRuntime): RegisteredTool {
  return testTool({
    name: "fixture__work",
    description: "Start one bounded external work action.",
    executionMode: "long_running",
    sideEffect: "external",
    externalExecutionOwner: "p6",
    permissions: ["work:start"],
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      additionalProperties: false,
    },
    handler: createLongRunningToolHandler({
      runtime,
      toolName: "fixture__work",
    }),
  });
}

const accessPolicy = {
  async check({ tool }: { tool: { name: string } }) {
    return [
      "test__bulk",
      "fixture__work",
      "context__read",
      "context__commit",
    ].includes(tool.name)
      ? { allowed: true as const }
      : {
          allowed: false as const,
          code: "permission_denied" as const,
          reason: "final restart fixture tools only",
        };
  },
};

interface FileBackends {
  storage: ReturnType<typeof createFileSessionStorage>;
  workspaceStore: WorkingContextStore;
}

async function openFileBackends(dataDir: string): Promise<FileBackends> {
  await mkdir(dataDir, { recursive: true });
  const storage = createFileSessionStorage({
    dataDir: join(dataDir, "sessions"),
  });
  await storage.init();
  const workspaceStore = createWorkingContextStore({
    persistence: createFileWorkingContextPersistence({
      dataDir: join(dataDir, "workspace"),
    }),
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_file`,
  });
  return { storage, workspaceStore };
}

export interface RestartWriteResult {
  sessionId: string;
  workspaceId: string;
  artifactRef: string;
  contentHash: string;
  executionId: string;
  originalContent: string;
  workspaceRevision: number;
  findingIds: string[];
  findingEvidenceRefs: string[];
  uncertainties: string[];
  coverageReviewedRefs: string[];
  shutdownStatus: string;
  activeExecutions: string[];
  starts: number;
  cancels: string[];
}

export async function runRestartWrite(
  dataDir: string
): Promise<RestartWriteResult> {
  const { storage, workspaceStore } = await openFileBackends(dataDir);
  const fakePort = createFakePort();
  const journal = createFileExecutionJournal({
    dataDir: join(dataDir, "execution"),
  });
  const wakeup = createFileWakeupDeliveryStore({
    dataDir: join(dataDir, "wakeup"),
  });
  let workspaceId = "";
  let artifactRef = "";
  let contentHash = "";
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_work",
        name: "fixture__work",
        arguments: { value: "north" },
      },
    ]),
    toolResponse([{ id: "call_bulk", name: "test__bulk" }]),
    (request) => {
      const view = JSON.parse(
        request.messages.find(
          (message) =>
            message.role === "tool" &&
            message.toolCallId === "call_bulk"
        )?.content ?? "{}"
      ) as { artifactRef: string; contentHash: string };
      artifactRef = view.artifactRef;
      contentHash = view.contentHash;
      return toolResponse([
        {
          id: "call_read",
          name: "context__read",
          arguments: {
            artifactRef,
            contentHash,
            maxChars: 8_000,
          },
        },
      ]);
    },
    (request) => {
      const page = JSON.parse(
        request.messages.find(
          (message) =>
            message.role === "tool" &&
            message.toolCallId === "call_read"
        )?.content ?? "{}"
      ) as { page: { endOffset: number } };
      const evidence = {
        ref: artifactRef,
        contentHash,
        ranges: [{ offset: 0, endOffset: page.page.endOffset }],
      };
      return toolResponse([
        {
          id: "call_commit",
          name: "context__commit",
          arguments: {
            workspaceId,
            expectedRevision: 1,
            summary: "Restart evidence",
            findings: [
              {
                id: "f_restart",
                statement: "The persisted evidence was read.",
                kind: "extracted",
                evidenceRefs: [evidence],
              },
            ],
            constraints: [],
            uncertainties: ["Only the persisted evidence was checked."],
            coverage: {
              reviewedRefs: [evidence],
              omittedRefs: [],
              unresolved: [],
            },
            releaseCandidates: [artifactRef],
          },
        },
      ]);
    },
    textResponse("done"),
  ]);
  const runtime = createMindRuntimeInst({
    model: provider,
    storage,
    prompts: runtimePrompts,
    profiles,
    adapter: {
      adapter: restartAdapter(),
      binding: adapterBinding,
      principalKey: "user_s4",
    },
    tools: {
      initial: [bulkTool],
      accessPolicy,
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      preloadedPackageIds: ["context-management"],
      residentToolNames: ["test__bulk", "fixture__work"],
      limits: { maxSchemaTokens: 24_000 },
    },
    contextState: {
      enabled: true,
      workspace: { store: workspaceStore },
      projection: { minProjectedChars: 100 },
    },
    execution: {
      journal,
      port: fakePort.port,
      tools: (executionRuntime) => [workTool(executionRuntime)],
    },
    events: { wakeupDelivery: wakeup },
  });

  const session = await runtime.createSession({ worldSessionId: "world_s4" });
  const first = await runtime.run({
    trigger: { type: "user_input", content: "start the bounded work" },
  });
  assert.equal(first.endReason, "external_handoff");
  const executionId = fakePort.starts[0]?.executionId ?? "";
  assert.notEqual(executionId, "");

  const workspace = await workspaceStore.create({
    sessionId: session.id,
    summary: "Restart evidence",
  });
  workspaceId = workspace.workspaceId;
  const second = await runtime.run({
    trigger: { type: "user_input", content: "record the evidence" },
  });
  assert.equal(second.endReason, "final_response");

  const transcript = await storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const originalContent =
    transcript.find(
      (entry) => entry.message.toolCallId === "call_bulk"
    )?.message.content ?? "";
  assert.ok(originalContent.includes(BULK_CONTENT));
  const active = await workspaceStore.get(session.id, workspace.workspaceId);
  assert.equal(active?.revision, 2);

  const report = await runtime.shutdown();
  assert.equal(report.status, "completed");
  assert.deepEqual(report.activeExecutions, [executionId]);
  assert.equal(fakePort.starts.length, 1);
  const result: RestartWriteResult = {
    sessionId: session.id,
    workspaceId: workspace.workspaceId,
    artifactRef,
    contentHash,
    executionId,
    originalContent,
    workspaceRevision: active?.revision ?? 0,
    findingIds: active?.findings.map((finding) => finding.id) ?? [],
    findingEvidenceRefs:
      active?.findings[0]?.evidenceRefs ?? [],
    uncertainties: active?.uncertainties ?? [],
    coverageReviewedRefs:
      active?.coverage?.reviewedRefs.map((ref) => ref.ref) ?? [],
    shutdownStatus: report.status,
    activeExecutions: report.activeExecutions,
    starts: fakePort.starts.length,
    cancels: fakePort.cancels,
  };
  await storage.close();
  return result;
}

export interface RestartReadInput {
  dataDir: string;
  sessionId: string;
  workspaceId: string;
  artifactRef: string;
  contentHash: string;
}

export interface RestartReadResult {
  sessionId: string;
  restoredAt: number;
  usedCheckpointId: string | null;
  repairs: Array<{ code: string; message: string }>;
  interruptedRunIds: string[];
  interruptedTurnIds: string[];
  ready: boolean;
  stages: Array<{ name: string; status: string }>;
  issues: string[];
  openExecutionIds: string[];
  executionUnknown: number | null;
  workspaceRevision: number;
  findingIds: string[];
  findingEvidenceRefs: string[];
  uncertainties: string[];
  coverageReviewedRefs: string[];
  readContent: string;
  runStatus: string;
  runEndReason: string;
  starts: number;
  statusCalls: string[];
  cancels: string[];
}

export async function runRestartRead(
  input: RestartReadInput
): Promise<RestartReadResult> {
  const { storage, workspaceStore } = await openFileBackends(input.dataDir);
  const fakePort = createFakePort();
  const journal = createFileExecutionJournal({
    dataDir: join(input.dataDir, "execution"),
  });
  const wakeup = createFileWakeupDeliveryStore({
    dataDir: join(input.dataDir, "wakeup"),
  });
  let readContent = "";
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_reread",
        name: "context__read",
        arguments: {
          artifactRef: input.artifactRef,
          contentHash: input.contentHash,
          maxChars: 8_000,
        },
      },
    ]),
    textResponse("done"),
  ]);
  const runtime = createMindRuntimeInst({
    model: provider,
    storage,
    prompts: runtimePrompts,
    profiles,
    adapter: {
      adapter: restartAdapter(),
      binding: adapterBinding,
      principalKey: "user_s4",
    },
    tools: {
      accessPolicy,
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      preloadedPackageIds: ["context-management"],
      limits: { maxSchemaTokens: 24_000 },
    },
    contextState: {
      enabled: true,
      workspace: { store: workspaceStore },
      projection: { minProjectedChars: 100 },
    },
    execution: { journal, port: fakePort.port },
    events: { wakeupDelivery: wakeup },
  });

  const restored = await runtime.restoreSession(input.sessionId);
  const active = await workspaceStore.get(
    input.sessionId,
    input.workspaceId
  );
  assert.equal(active?.revision, 2);
  assert.deepEqual(
    active?.findings.map((finding) => finding.id),
    ["f_restart"]
  );

  const run = await runtime.run({
    trigger: { type: "user_input", content: "re-read the persisted evidence" },
  });
  assert.equal(run.endReason, "final_response");
  const transcript = await storage.read((stores) =>
    stores.transcript.read(input.sessionId)
  );
  const again = transcript.find(
    (entry) => entry.message.toolCallId === "call_reread"
  );
  const page = JSON.parse(again?.message.content ?? "{}") as {
    page?: { content?: string };
  };
  readContent = page.page?.content ?? "";
  assert.ok(readContent.includes(BULK_CONTENT));

  const result: RestartReadResult = {
    sessionId: restored.session.id,
    restoredAt: restored.report.restoredAt,
    usedCheckpointId: restored.report.usedCheckpointId ?? null,
    repairs: restored.report.repairs,
    interruptedRunIds: restored.report.interruptedRunIds,
    interruptedTurnIds: restored.report.interruptedTurnIds,
    ready: restored.ready,
    stages: restored.recovery.stages.map((stage) => ({
      name: stage.name,
      status: stage.status,
    })),
    issues: restored.issues,
    openExecutionIds: restored.report.openExternalExecutionIds,
    executionUnknown: restored.executionRecovery?.unknown ?? null,
    workspaceRevision: active?.revision ?? 0,
    findingIds: active?.findings.map((finding) => finding.id) ?? [],
    findingEvidenceRefs: active?.findings[0]?.evidenceRefs ?? [],
    uncertainties: active?.uncertainties ?? [],
    coverageReviewedRefs:
      active?.coverage?.reviewedRefs.map((ref) => ref.ref) ?? [],
    readContent,
    runStatus: run.status,
    runEndReason: run.endReason,
    starts: fakePort.starts.length,
    statusCalls: fakePort.statusCalls,
    cancels: fakePort.cancels,
  };
  await runtime.shutdown();
  await storage.close();
  return result;
}

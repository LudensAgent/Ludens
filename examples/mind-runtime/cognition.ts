import type { ContextPromptSource } from "../../packages/core/src/context/types.ts";
import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "../../packages/core/src/context-state/workspace-store.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "../../packages/core/src/context-state/types.ts";
import { createInMemoryExecutionJournal } from "../../packages/core/src/execution/journal.ts";
import { createLongRunningToolHandler } from "../../packages/core/src/execution/tool-handler.ts";
import type {
  ExecutionBinding,
  ExecutionPort,
  ExecutionRuntime,
  ExternalExecutionEvent,
} from "../../packages/core/src/execution/types.ts";
import type { GameAdapterPort } from "../../packages/core/src/extensions/adapter-registry.ts";
import type {
  CapabilityProvider,
  CognitiveProvider,
  ResourceBinding,
} from "../../packages/core/src/extensions/types.ts";
import { deriveExecutionBindingKey } from "../../packages/core/src/extensions/validation.ts";
import type { ModelRequest } from "../../packages/core/src/protocol/model.ts";
import type { ModelResponse } from "../../packages/core/src/protocol/model.ts";
import type { ModelProvider } from "../../packages/core/src/providers/model-provider.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "../../packages/core/src/reasoning/profiles.ts";
import { createMetricsCollector } from "../../packages/core/src/metrics/collector.ts";
import { createMindRuntimeInst } from "../../packages/core/src/runtime/index.ts";
import { createInMemorySessionStorage } from "../../packages/core/src/session/in-memory-storage.ts";
import {
  TOOL_PACKAGE_TOOL_NAMES,
  createReferenceToolPackages,
} from "../../packages/core/src/tool-packages/index.ts";
import type { ToolPackageInput } from "../../packages/core/src/tool-packages/types.ts";
import type { RegisteredTool } from "../../packages/core/src/tools/types.ts";

// Pure-local reference composition: fake model, fixture providers, fixture
// behavior tool, and fake execution port. It validates the mechanism, not
// real-model autonomy, game capability, or provider cost.

const prompts: ContextPromptSource = {
  systemPrompt: () =>
    "You are a reference agent. Use only authorized resources and tools. An accepted execution is not an observed outcome.",
  runtimeInstructions: () => "",
};

const executionBinding: ExecutionBinding = {
  portId: "reference_port",
  scopeId: "reference_scope",
};

const resourceBinding: ResourceBinding = {
  adapterId: "reference_adapter",
  worldKey: "reference_world",
  executionBindingKey: deriveExecutionBindingKey(executionBinding),
};

const surveyContent = "Survey evidence. ".repeat(200);
let workspaceId = "";

const cognitive: CognitiveProvider = {
  id: "reference.survey",
  kind: "cognitive",
  scope: "general",
  async query() {
    return {
      entries: [
        {
          id: "survey",
          type: "state",
          source: "cognitive",
          title: "Survey",
          content: surveyContent,
          createdAt: 1_000,
          provenance: "inferred",
          freshness: "recent",
          metadata: {
            assumptions: ["the observed area was accessible"],
            confidence: 0.6,
          },
        },
      ],
      references: [],
      completeness: "partial",
      issues: [
        {
          providerId: "reference.survey",
          code: "partial_scope",
          retryable: false,
          message: "Only the observed area was checked.",
        },
      ],
      truncated: false,
    };
  },
};

const capabilities: CapabilityProvider = {
  id: "reference.capabilities",
  kind: "capability",
  scope: "general",
  async search() {
    return {
      entries: [],
      references: [],
      completeness: "complete",
      issues: [],
      truncated: false,
    };
  },
  async list() {
    return {
      items: [
        {
          id: "work_skill",
          ownerId: "reference.capabilities",
          providerId: "reference.capabilities",
          name: "Perform work",
          description: "Start one bounded fixture work action.",
          kind: "tool",
          availability: "available",
          usage: {
            type: "tool",
            executionToolName: "fixture__perform_work",
          },
        },
      ],
      truncated: false,
    };
  },
};

const adapter: GameAdapterPort = {
  manifest: {
    adapterId: "reference_adapter",
    gameId: "reference_game",
    extensionVersion: "1.0.0",
    capabilities: ["reference"],
    eventTypes: [],
  },
  getResourceProviders: () => [cognitive, capabilities],
};

const workPackage: ToolPackageInput = {
  manifest: {
    id: "work-access",
    version: "1.0.0",
    title: "Work access",
    description: "Start one bounded fixture work action.",
    tags: ["work"],
    toolNames: ["fixture__perform_work"],
    quickGuide:
      "fixture__perform_work starts one bounded work action. It requires authorization and reports the execution id; accepted or running is not completion.",
    documents: [],
  },
  documents: [],
};

function workTool(runtime: ExecutionRuntime): RegisteredTool {
  return {
    name: "fixture__perform_work",
    description: "Start one bounded fixture work action.",
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      additionalProperties: false,
    },
    category: "action",
    executionMode: "long_running",
    sideEffect: "external",
    externalExecutionOwner: "p6",
    availability: "available",
    version: "1.0.0",
    permissions: ["work:start"],
    handler: createLongRunningToolHandler({
      runtime,
      toolName: "fixture__perform_work",
    }),
  };
}

function createFakePort(): {
  port: ExecutionPort;
  starts(): number;
  executions(): Array<{
    id: string;
    status: string;
    summary: string;
  }>;
} {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const executions: Array<{
    id: string;
    status: string;
    summary: string;
  }> = [];
  return {
    starts: () => executions.length,
    executions: () => executions,
    port: {
      binding: executionBinding,
      async start(request) {
        const summary = "fixture work completed";
        executions.push({
          id: request.executionId,
          status: "completed",
          summary,
        });
        return {
          kind: "accepted",
          snapshot: {
            executionId: request.executionId,
            status: "completed",
            revision: 1,
            observedAt: 1_000,
            summary,
          },
        };
      },
      async getStatus() {
        return { kind: "unknown", reason: "fixture has no status" };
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
  };
}

function toolCallResponse(
  id: string,
  name: string,
  args: Record<string, unknown>
): ModelResponse {
  return {
    finishReason: "tool_calls",
    toolCalls: [{ id, name, arguments: args }],
    metadata: { providerId: "fake", model: "fast-model" },
  };
}

const responses: Array<(request: ModelRequest) => ModelResponse> = [
  () =>
    toolCallResponse(
      "call_discover",
      TOOL_PACKAGE_TOOL_NAMES.discover,
      { query: "resource" }
    ),
  () =>
    toolCallResponse(
      "call_load_resource",
      TOOL_PACKAGE_TOOL_NAMES.load,
      { packageId: "resource-access" }
    ),
  () =>
    toolCallResponse("call_query", "resource__query", {
      source: "cognitive",
      query: "What remains uncertain in the surveyed area?",
    }),
  (request) => {
    const message = request.messages.find(
      (candidate) =>
        candidate.role === "tool" &&
        candidate.toolCallId === "call_query"
    );
    const view = JSON.parse(message?.content ?? "") as {
      artifactRef: string;
      contentHash: string;
    };
    return toolCallResponse("call_read", CONTEXT_STATE_TOOL_NAMES.read, {
      artifactRef: view.artifactRef,
      contentHash: view.contentHash,
      maxChars: 8_000,
    });
  },
  (request) => {
    const message = request.messages.find(
      (candidate) =>
        candidate.role === "tool" &&
        candidate.toolCallId === "call_read"
    );
    const page = JSON.parse(message?.content ?? "") as {
      artifactRef: string;
      contentHash: string;
      page: { endOffset: number };
    };
    const evidence = [
      {
        ref: page.artifactRef,
        contentHash: page.contentHash,
        ranges: [{ offset: 0, endOffset: page.page.endOffset }],
      },
    ];
    return toolCallResponse(
      "call_commit",
      CONTEXT_STATE_TOOL_NAMES.commit,
      {
        workspaceId,
        expectedRevision: 1,
        summary: "Survey committed",
        findings: [
          {
            id: "f1",
            statement: "The survey covers only the observed area.",
            kind: "inferred",
            evidenceRefs: evidence,
            assumptions: ["the observed area was accessible"],
          },
        ],
        constraints: [],
        uncertainties: ["Unexplored areas remain unknown."],
        coverage: {
          reviewedRefs: evidence,
          omittedRefs: [],
          unresolved: ["Unexplored areas"],
        },
        releaseCandidates: [page.artifactRef],
      }
    );
  },
  () =>
    toolCallResponse("call_list", "capability__list", { query: "work" }),
  () =>
    toolCallResponse(
      "call_discover_work",
      TOOL_PACKAGE_TOOL_NAMES.discover,
      { query: "fixture__perform_work" }
    ),
  () =>
    toolCallResponse(
      "call_load_work",
      TOOL_PACKAGE_TOOL_NAMES.load,
      { packageId: "work-access" }
    ),
  () =>
    toolCallResponse("call_work", "fixture__perform_work", {
      value: "north",
    }),
  (request) => {
    const work = request.messages.find(
      (candidate) =>
        candidate.role === "tool" &&
        candidate.toolCallId === "call_work"
    );
    const metadata = work?.metadata as
      | Record<string, unknown>
      | undefined;
    const denied = metadata?.toolResultStatus === "failed";
    return {
      finishReason: "stop",
      content: denied
        ? "The bounded work call was denied; no execution started. The retained survey remains available for a later decision."
        : "The survey was retained, the bounded fixture work was executed, and only the observed execution fact is reported.",
      metadata: { providerId: "fake", model: "fast-model" },
    };
  },
];

let responseIndex = 0;
const model: ModelProvider = {
  id: "fake",
  async generate(request) {
    const next = responses[responseIndex];
    responseIndex += 1;
    if (next === undefined) {
      throw new Error("the example exhausted its fake model responses");
    }
    return next(request);
  },
};

const storage = createInMemorySessionStorage();
await storage.init();
let nextWorkspaceId = 0;
const workspaceStore = createWorkingContextStore({
  persistence: createInMemoryWorkingContextPersistence(),
  clock: () => 1_000,
  generateId: (prefix) => `${prefix}_${++nextWorkspaceId}`,
});
const executionPort = createFakePort();
const packageList = [...createReferenceToolPackages(), workPackage];
const denyWork = process.argv.includes("--deny-work");
const eventTrigger = process.argv.includes("--event");
const metrics = createMetricsCollector({ clock: () => 1_000 });
let clockValue = 1_000;
const runtimeClock = () => {
  clockValue += 1;
  return clockValue;
};
let idCounter = 0;
const generateId = (prefix: string) => `${prefix}_${++idCounter}`;

const runtime = createMindRuntimeInst({
  clock: runtimeClock,
  generateId,
  observability: { metrics },
  model,
  storage,
  prompts,
  profiles: buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: responses.length,
      maxToolCalls: 12,
    },
  }),
  tools: {
    accessPolicy: {
      async check({ tool }) {
        const allowed = new Set([
          TOOL_PACKAGE_TOOL_NAMES.discover,
          TOOL_PACKAGE_TOOL_NAMES.read,
          TOOL_PACKAGE_TOOL_NAMES.load,
          TOOL_PACKAGE_TOOL_NAMES.unload,
          "resource__query",
          "resource__read",
          "capability__list",
          CONTEXT_STATE_TOOL_NAMES.read,
          CONTEXT_STATE_TOOL_NAMES.workspace,
          CONTEXT_STATE_TOOL_NAMES.commit,
          "fixture__perform_work",
        ]);
        if (denyWork && tool.name === "fixture__perform_work") {
          return {
            allowed: false as const,
            code: "permission_denied" as const,
            reason: "failure injection: --deny-work",
          };
        }
        return allowed.has(tool.name)
          ? { allowed: true as const }
          : {
              allowed: false as const,
              code: "permission_denied" as const,
              reason:
                "the reference composition allows only its documented tools",
            };
      },
    },
  },
  adapter: {
    adapter,
    binding: resourceBinding,
    principalKey: "reference_user",
  },
  toolPackages: {
    mode: "progressive",
    packages: packageList,
    // F5 context tools plus P7 resource/capability tools exceed the default
    // 8k schema guard; this reference composition raises it explicitly.
    preloadedPackageIds: ["context-management", "capability-access"],
    limits: { maxSchemaTokens: 24_000 },
  },
  contextState: {
    enabled: true,
    workspace: { store: workspaceStore },
    projection: { minProjectedChars: 100 },
  },
  execution: {
    journal: createInMemoryExecutionJournal(),
    port: executionPort.port,
    tools: (execution) => [workTool(execution)],
  },
});

try {
  const session = await runtime.createSession({
    worldSessionId: "reference_world",
  });
  const workspace = await workspaceStore.create({
    sessionId: session.id,
    summary: "Reference survey task",
  });
  workspaceId = workspace.workspaceId;

  const run = await runtime.run({
    trigger: eventTrigger
      ? {
          type: "game_event",
          event: "reference_event",
          payload: { area: "north" },
        }
      : {
          type: "user_input",
          content:
            "Inspect the surveyed area and perform one bounded fixture action.",
        },
    ...(eventTrigger
      ? {
          signals: [
            {
              id: "sig_reference",
              kind: "observation" as const,
              summary: "A reference observation is available.",
              createdAt: 1_000,
            },
          ],
        }
      : {}),
    focus: {
      goal: {
        id: "goal_reference",
        description: "Retain the survey and perform one bounded action",
      },
      stateSummary: "A reference survey is available.",
      importantDecisions: [],
    },
  });

  const transcript = await storage.read(async (stores) =>
    stores.transcript.read(session.id)
  );
  const active = await workspaceStore.get(session.id, workspaceId);
  const toolEntries = transcript.filter(
    (entry) => entry.message.role === "tool"
  );
  const snapshot = metrics.snapshot();
  const contextBuild = snapshot.byKind.context_build;
  const contextState = snapshot.byKind.context_state;
  const metadataOf = (entry: (typeof toolEntries)[number]) =>
    entry.message.metadata as Record<string, unknown> | undefined;
  const permissionDenials = toolEntries
    .filter((entry) => metadataOf(entry)?.errorCode === "permission_denied")
    .map((entry) => ({
      tool: metadataOf(entry)?.toolName,
      callId: entry.message.toolCallId,
    }));
  const errors = toolEntries
    .filter(
      (entry) =>
        entry.message.metadata?.toolResultStatus === "failed" ||
        entry.message.metadata?.toolResultStatus === "cancelled"
    )
    .map((entry) => ({
      tool: metadataOf(entry)?.toolName,
      callId: entry.message.toolCallId,
      code: metadataOf(entry)?.errorCode,
      status: metadataOf(entry)?.toolResultStatus,
    }));
  const executions = executionPort.executions();
  console.log(
    JSON.stringify(
      {
        status: run.status,
        endReason: run.endReason,
        modelCalls: run.modelCallCount,
        toolCalls: run.toolCallCount,
        trigger: eventTrigger ? "game_event" : "user_input",
        toolsUsed: toolEntries
          .map((entry) => entry.message.metadata?.toolName)
          .filter((name): name is string => typeof name === "string"),
        permissionDenials,
        errors,
        needsHuman:
          permissionDenials.length > 0 ||
          errors.length > 0 ||
          run.status !== "completed",
        finalMessage: run.finalMessage?.content,
        workspaceRevision: active?.revision,
        retainedFindings: active?.findings.map((finding) => ({
          id: finding.id,
          kind: finding.kind,
          evidence: finding.evidence,
        })),
        executions,
        executionStarts: executions.length,
        projection: {
          builds: contextBuild.calls,
          entries: contextBuild.counts?.projectionEntries ?? 0,
          applied: contextBuild.counts?.projectedResults ?? 0,
          estimatedSavedTokens:
            contextBuild.counts?.estimatedProjectionSavedTokens ?? 0,
          truncatedBuilds: contextBuild.truncatedCount,
        },
        contextState: {
          admitted: contextState.counts?.admitted ?? 0,
          reads: contextState.counts?.contextReads ?? 0,
          commits: contextState.counts?.contextCommits ?? 0,
          published: contextState.counts?.published ?? 0,
        },
        configuration: {
          model: "fake/fast-model",
          adapter: "reference_adapter@1.0.0",
          packages: packageList.map(
            (pkg) => `${pkg.manifest.id}@${pkg.manifest.version}`
          ),
          mode: "progressive",
          preloaded: ["context-management", "capability-access"],
          discovered: ["resource-access", "work-access"],
          maxSchemaTokens: 24_000,
          projectionMinChars: 100,
          accessPolicy: "explicit allowlist",
          failureInjection: denyWork
            ? "deny fixture__perform_work"
            : "none",
        },
        notes: {
          mechanism: "reference composition ran with a scripted model",
          modelEvaluation: "Not Run (fake model; no autonomy claim)",
          domainIntegration: "Not Run (fixture provider and tool)",
          cost: "Not Measured (no provider usage)",
        },
      },
      null,
      2
    )
  );
} finally {
  const cleanup = await runtime.shutdown();
  if (cleanup.status !== "completed" || cleanup.pending.length > 0) {
    process.stderr.write(
      `shutdown incomplete: ${JSON.stringify({
        status: cleanup.status,
        pending: cleanup.pending,
        failed: cleanup.failed,
      })}\n`
    );
    process.exitCode = 1;
  } else {
    await storage.close();
  }
}

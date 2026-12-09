import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state/workspace-store.ts";
import {
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import type {
  ExecutionBinding,
  ExecutionPort,
  ExecutionRuntime,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
} from "@ludensagent/core/execution/types.ts";
import type { GameAdapterPort } from "@ludensagent/core/extensions/adapter-registry.ts";
import type {
  CapabilityProvider,
  CognitiveProvider,
  ResourceBinding,
  ResourceProvider,
} from "@ludensagent/core/extensions/types.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { createReferenceToolPackages } from "@ludensagent/core/tool-packages/index.ts";
import type { ToolPackageInput } from "@ludensagent/core/tool-packages/types.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import {
  createFakeProvider,
  metadataOf,
  textResponse,
  toolResponse,
  type FakeProvider,
} from "../agent/helpers.ts";
import { createEconomicEstimateProvider } from "../extensions/fixtures/reference-providers.ts";
import { testTool } from "../tools/helpers.ts";
import { createRuntimeHarness, waitFor } from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 4,
  },
});

const executionBinding: ExecutionBinding = {
  portId: "fixture_port",
  scopeId: "scope_f6",
};

const adapterBinding: ResourceBinding = {
  adapterId: "adapter_f6",
  worldKey: "world_f6",
  executionBindingKey: deriveExecutionBindingKey(executionBinding),
};

function referenceAdapter(
  resources: ResourceProvider[] = []
): GameAdapterPort {
  return {
    manifest: {
      adapterId: "adapter_f6",
      gameId: "game_f6",
      extensionVersion: "1.0.0",
      capabilities: ["look"],
      eventTypes: ["structure_damaged"],
    },
    getResourceProviders: () => resources,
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
  };
}

function requestTextOf(provider: FakeProvider, index: number): string {
  return (provider.requests[index]?.messages ?? [])
    .map((message) => message.content ?? "")
    .join("\n");
}

function createFakePort(binding: ExecutionBinding): {
  port: ExecutionPort;
  starts: ExternalExecutionRequest[];
  emit(event: ExternalExecutionEvent): void;
} {
  const listeners = new Set<
    (event: ExternalExecutionEvent) => void
  >();
  const starts: ExternalExecutionRequest[] = [];
  return {
    starts,
    emit(event) {
      for (const listener of listeners) {
        listener(event);
      }
    },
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
            observedAt: 1_000,
            summary: "accepted",
          },
        };
      },
      async getStatus() {
        return { kind: "unknown", reason: "no status in fixture" };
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

function toolNamesAt(provider: FakeProvider, index: number): string[] {
  return (provider.requests[index]?.tools ?? []).map((tool) => tool.name);
}

function workCapability(): CapabilityProvider {
  return {
    id: "fixture_capabilities",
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
            ownerId: "fixture_capabilities",
            providerId: "fixture_capabilities",
            name: "Perform work",
            description: "Start one bounded work action.",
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
}

function workPackage(): ToolPackageInput {
  return {
    manifest: {
      id: "work-access",
      version: "1.0.0",
      title: "Work access",
      description: "Start one bounded work action through the registered tool.",
      tags: ["work"],
      toolNames: ["fixture__perform_work"],
      quickGuide:
        "fixture__perform_work starts one bounded work action. It requires authorization and reports the accepted execution id; accepted is not completion.",
      documents: [],
    },
    documents: [],
  };
}

function workTool(runtime: ExecutionRuntime): RegisteredTool {
  return testTool({
    name: "fixture__perform_work",
    description: "Start one bounded work action.",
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
      toolName: "fixture__perform_work",
    }),
  });
}

test("a simple task acts without querying cognition", async (t) => {
  let queries = 0;
  const base = createEconomicEstimateProvider();
  const cognitive: CognitiveProvider = {
    ...base,
    async query(request, call) {
      queries += 1;
      return base.query(request, call);
    },
  };
  const provider = createFakeProvider([
    toolResponse([{ id: "call_look", name: "game__look" }]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    adapter: {
      adapter: referenceAdapter([cognitive]),
      binding: adapterBinding,
      principalKey: "user_f6",
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      residentToolNames: ["game__look"],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_f6",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "look around" },
    focus: {
      goal: {
        id: "goal_1",
        description: "Inspect the reference room",
      },
      stateSummary: "Standing in the reference room",
      importantDecisions: [],
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.modelCallCount, 2);
  assert.equal(queries, 0);
  assert.equal(
    provider.requests[0]?.tools.some(
      (tool) => tool.name === "resource__query"
    ),
    false
  );
  assert.ok(
    provider.requests[0]?.tools.some((tool) => tool.name === "game__look")
  );
  assert.equal(provider.requests[0]?.tools.length, 5);
  const requestText = requestTextOf(provider, 0);
  assert.match(requestText, /Inspect the reference room/);
  assert.match(requestText, /Standing in the reference room/);
  assert.equal(requestText.includes("[resource-access@"), false);
  const messages = provider.requests[0]?.messages ?? [];
  const stable = messages.find(
    (message) => message.role === "system" && message.content === "SYSTEM"
  );
  const dynamic = messages.find(
    (message) =>
      message.content?.includes("Standing in the reference room") === true
  );
  assert.ok(stable !== undefined);
  assert.ok(dynamic !== undefined);
  assert.equal(dynamic.role, "user");
  assert.notEqual(stable, dynamic);

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const lookResult = transcript.find(
    (entry) =>
      entry.message.role === "tool" &&
      metadataOf(entry.message).toolName === "game__look"
  )?.message;
  assert.match(lookResult?.content ?? "", /reference room/);
  await runtime.closeSession(session.id);
});

test("a risk event is presented without executing behavior", async (t) => {
  let queries = 0;
  const base = createEconomicEstimateProvider();
  const cognitive: CognitiveProvider = {
    ...base,
    async query(request, call) {
      queries += 1;
      return base.query(request, call);
    },
  };
  const { port, starts } = createFakePort(executionBinding);
  const journal: ExecutionJournal = createInMemoryExecutionJournal();
  const provider = createFakeProvider([textResponse("noted")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    adapter: {
      adapter: referenceAdapter([cognitive]),
      binding: adapterBinding,
      principalKey: "user_f6",
    },
    execution: { journal, port },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_f6",
  });
  const result = await runtime.run({
    trigger: {
      type: "game_event",
      event: "structure_damaged",
      payload: { section: "north", severity: "minor" },
    },
    signals: [
      {
        id: "sig_damage",
        kind: "event",
        summary: "The north walkway is damaged.",
        source: "adapter",
        createdAt: 1_000,
      },
    ],
  });
  assert.equal(result.status, "completed");
  assert.equal(result.modelCallCount, 1);
  assert.equal(result.toolCallCount, 0);
  assert.equal(queries, 0);
  assert.equal(starts.length, 0);
  const requestText = requestTextOf(provider, 0);
  assert.match(requestText, /structure_damaged/);
  assert.match(requestText, /The north walkway is damaged\./);
  assert.match(
    requestText,
    /Payload omitted: unknown payloads are not serialized into context\./
  );
  assert.equal(requestText.includes("severity"), false);
  const messages = provider.requests[0]?.messages ?? [];
  const stable = messages.find(
    (message) => message.role === "system" && message.content === "SYSTEM"
  );
  const dynamic = messages.find(
    (message) =>
      message.content?.includes("The north walkway is damaged.") === true
  );
  assert.ok(stable !== undefined);
  assert.ok(dynamic !== undefined);
  assert.equal(dynamic.role, "user");
  assert.notEqual(stable, dynamic);
  await runtime.closeSession(session.id);
});

test("a large cognitive result is read, first projected as a reference, and preserved", async (t) => {
  const longContent = "Survey evidence. ".repeat(300);
  let queries = 0;
  let workspaceId = "";
  const cognitive: CognitiveProvider = {
    id: "cognitive_f6",
    kind: "cognitive",
    scope: "general",
    async query() {
      queries += 1;
      return {
        entries: [
          {
            id: "survey",
            type: "state",
            source: "cognitive",
            title: "Survey",
            content: longContent,
            createdAt: 1_000,
            provenance: "inferred",
            freshness: "recent",
            metadata: {
              assumptions: ["stone pickaxe is available"],
              confidence: 0.6,
            },
          },
        ],
        references: [],
        completeness: "partial",
        issues: [
          {
            providerId: "cognitive_f6",
            code: "partial_scope",
            retryable: false,
            message: "Only the surveyed area was checked.",
          },
        ],
        truncated: false,
      };
    },
  };
  const queryProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 7,
    },
  });
  let nextId = 0;
  const workspaceStore = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++nextId}`,
  });
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_discover",
        name: "system_tools__discover",
        arguments: { query: "resource" },
      },
    ]),
    toolResponse([
      {
        id: "call_load",
        name: "system_tools__load",
        arguments: { packageId: "resource-access" },
      },
    ]),
    toolResponse([
      {
        id: "call_query",
        name: "resource__query",
        arguments: {
          source: "cognitive",
          query: "Evaluate the survey scope and remaining uncertainty.",
        },
      },
    ]),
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
      return toolResponse([
        {
          id: "call_read",
          name: "context__read",
          arguments: {
            artifactRef: view.artifactRef,
            contentHash: view.contentHash,
            maxChars: 8_000,
          },
        },
      ]);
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
      return toolResponse([
        {
          id: "call_commit",
          name: "context__commit",
          arguments: {
            workspaceId,
            expectedRevision: 1,
            summary: "Survey committed",
            findings: [
              {
                id: "f1",
                statement: "The survey covers only the checked area.",
                kind: "inferred",
                evidenceRefs: evidence,
                assumptions: ["stone pickaxe is available"],
              },
            ],
            constraints: [],
            uncertainties: ["Unexamined sections remain unknown."],
            coverage: {
              reviewedRefs: evidence,
              omittedRefs: [],
              unresolved: ["Unexamined sections"],
            },
            releaseCandidates: [page.artifactRef],
          },
        },
      ]);
    },
    () =>
      toolResponse([
        {
          id: "call_workspace",
          name: "context__workspace",
          arguments: {
            operation: "update",
            workspaceId,
            expectedRevision: 2,
            addConflicts: [
              "A later observation at 2000 (sig_survey_change) reports the north walkway damaged; the survey covered only the checked area.",
            ],
            addUncertainties: [
              "The north section may have changed since the survey.",
            ],
          },
        },
      ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, queryProfiles, {
    adapter: {
      adapter: referenceAdapter([cognitive]),
      binding: adapterBinding,
      principalKey: "user_f6",
    },
    tools: {
      accessPolicy: {
        async check() {
          return { allowed: true as const };
        },
      },
    },
    toolPackages: {
      mode: "progressive",
      packages: createReferenceToolPackages(),
      preloadedPackageIds: ["context-management"],
      // F5 context tools plus P7 resource tools exceed the default 8k schema
      // guard; the reference composition raises the schema guard explicitly.
      limits: { maxSchemaTokens: 16_000 },
    },
    contextState: {
      enabled: true,
      workspace: { store: workspaceStore },
      projection: { minProjectedChars: 100 },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_f6",
  });
  const workspace = await workspaceStore.create({
    sessionId: session.id,
    summary: "Initial",
  });
  workspaceId = workspace.workspaceId;
  const result = await runtime.run({
    trigger: { type: "user_input", content: "investigate" },
    signals: [
      {
        id: "sig_survey_change",
        kind: "observation",
        summary: "The north walkway is damaged.",
        createdAt: 2_000,
      },
    ],
  });
  assert.equal(result.status, "completed");
  assert.equal(provider.requests.length, 7);
  assert.equal(queries, 1);

  const referenceView = JSON.parse(
    provider.requests[3]?.messages.find(
      (message) =>
        message.role === "tool" && message.toolCallId === "call_query"
    )?.content ?? ""
  ) as { presentation: string; artifactRef: string };
  assert.equal(referenceView.presentation, "reference");
  assert.match(referenceView.artifactRef, /^ctx-artifact:/);

  const readPage = provider.requests[4]?.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_read"
  );
  assert.ok(readPage?.content?.includes(longContent));
  assert.ok(readPage?.content?.includes("stone pickaxe is available"));
  assert.ok(readPage?.content?.includes("Only the surveyed area was checked."));
  assert.ok(readPage?.content?.includes("resourceProviderId"));
  const readBody = JSON.parse(readPage?.content ?? "") as {
    page: { content: string; endOffset: number };
  };
  const artifact = JSON.parse(readBody.page.content) as {
    completeness: string;
  };
  assert.equal(artifact.completeness, "partial");
  const active = await workspaceStore.get(session.id, workspace.workspaceId);
  assert.equal(active?.revision, 3);
  assert.deepEqual(active?.conflicts, [
    "A later observation at 2000 (sig_survey_change) reports the north walkway damaged; the survey covered only the checked area.",
  ]);
  assert.equal(active?.findings[0]?.kind, "inferred");
  const finalRequestText = requestTextOf(provider, 6);
  assert.match(
    finalRequestText,
    /\(inferred\) The survey covers only the checked area\./
  );
  assert.match(finalRequestText, /Conflicts: 1/);
  assert.equal(
    active?.uncertainties.includes(
      "The north section may have changed since the survey."
    ),
    true
  );
  assert.equal(
    active?.findings[0]?.assumptions?.[0],
    "stone pickaxe is available"
  );
  assert.deepEqual(active?.findings[0]?.evidence?.[0]?.ranges, [
    { offset: 0, endOffset: readBody.page.endOffset },
  ]);

  const secondView = JSON.parse(
    provider.requests[5]?.messages.find(
      (message) =>
        message.role === "tool" && message.toolCallId === "call_query"
    )?.content ?? ""
  ) as { presentation: string; findings?: Array<{ statement: string }> };
  // C4: the result was first projected before the commit, so the later
  // workspace revision must not rewrite the cached reference view. The
  // retained conclusion still reaches the Agent through the workspace overview.
  assert.equal(secondView.presentation, "reference");
  assert.equal(secondView.findings, undefined);
  assert.equal(
    provider.requests[5]?.messages.some(
      (message) =>
        message.role === "tool" &&
        message.content?.includes(longContent) === true
    ),
    false
  );

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const original = transcript.find(
    (entry) => entry.message.toolCallId === "call_query"
  );
  assert.equal(readBody.page.content, original?.message.content);
  await runtime.closeSession(session.id);
});

test("only an explicit authorized call starts bounded behavior", async (t) => {
  const cases = [
    {
      label: "authorized",
      allow: true,
      expectedStarts: 1,
      expectedRequests: 4,
    },
    {
      label: "denied",
      allow: false,
      expectedStarts: 0,
      expectedRequests: 5,
    },
  ];
  for (const item of cases) {
    await t.test(item.label, async (t2) => {
      const workProfiles = buildReasoningProfiles({
        provider: "fake",
        models: { fast: "fast-model", deliberate: "deliberate-model" },
        fast: {
          ...DEFAULT_FAST_REASONING_TEMPLATE,
          maxModelCalls: 5,
        },
      });
      const { port, starts } = createFakePort(executionBinding);
      const journal = createInMemoryExecutionJournal();
      const provider = createFakeProvider([
        toolResponse([
          {
            id: "call_list",
            name: "capability__list",
            arguments: { query: "work" },
          },
        ]),
        toolResponse([
          {
            id: "call_discover",
            name: "system_tools__discover",
            arguments: { query: "fixture__perform_work" },
          },
        ]),
        toolResponse([
          {
            id: "call_load",
            name: "system_tools__load",
            arguments: { packageId: "work-access" },
          },
        ]),
        toolResponse([
          {
            id: "call_work",
            name: "fixture__perform_work",
            arguments: { value: "north" },
          },
        ]),
        textResponse("done"),
      ]);
      const harness = await createRuntimeHarness(provider, workProfiles, {
        adapter: {
          adapter: referenceAdapter([workCapability()]),
          binding: adapterBinding,
          principalKey: "user_f6",
        },
        tools: {
          accessPolicy: {
            async check({ tool }) {
              if (item.allow || tool.name !== "fixture__perform_work") {
                return { allowed: true as const };
              }
              return {
                allowed: false as const,
                code: "permission_denied" as const,
                reason: "fixture policy denies work",
              };
            },
          },
        },
        execution: {
          journal,
          port,
          tools: (runtime) => [workTool(runtime)],
        },
        toolPackages: {
          mode: "progressive",
          packages: [...createReferenceToolPackages(), workPackage()],
          preloadedPackageIds: ["capability-access"],
        },
      });
      t2.after(harness.cleanup);
      const runtime = createMindRuntimeInst(harness.options);
      t2.after(() => runtime.shutdown());
      const session = await runtime.createSession({
        worldSessionId: "world_f6",
      });
      const result = await runtime.run({
        trigger: { type: "user_input", content: "do the bounded work" },
      });
      assert.equal(result.status, "completed");
      assert.equal(provider.requests.length, item.expectedRequests);
      for (const index of [0, 1, 2]) {
        assert.equal(
          toolNamesAt(provider, index).includes("fixture__perform_work"),
          false
        );
      }
      assert.ok(
        toolNamesAt(provider, 3).includes("fixture__perform_work")
      );

      const transcript = await harness.storage.read((stores) =>
        stores.transcript.read(session.id)
      );
      const toolResult = (toolName: string) =>
        transcript.find(
          (entry) =>
            entry.message.role === "tool" &&
            metadataOf(entry.message).toolName === toolName
        )?.message;
      const list = JSON.parse(
        toolResult("capability__list")?.content ?? ""
      ) as {
        items: Array<{
          usage: { type: string; executionToolName?: string };
        }>;
      };
      assert.equal(
        list.items[0]?.usage.executionToolName,
        "fixture__perform_work"
      );
      const discovery = JSON.parse(
        toolResult("system_tools__discover")?.content ?? ""
      ) as { items: Array<{ id: string }> };
      assert.deepEqual(
        discovery.items.map((entry) => entry.id),
        ["work-access"]
      );

      assert.equal(starts.length, item.expectedStarts);
      const workResult = toolResult("fixture__perform_work");
      assert.ok(workResult !== undefined);
      if (item.allow) {
        assert.equal(starts[0]?.capability, "fixture__perform_work");
        assert.equal(starts[0]?.toolCallId, "call_work");
        assert.deepEqual(starts[0]?.arguments, { value: "north" });
        assert.equal(metadataOf(workResult).toolResultStatus, "running");
        assert.equal(metadataOf(workResult).executionStatus, "running");
        assert.match(workResult.content ?? "", /is running/);
      } else {
        assert.equal(metadataOf(workResult).toolResultStatus, "failed");
        assert.equal(metadataOf(workResult).errorCode, "permission_denied");
      }
    });
  }
});

interface NoticeCase {
  label: "failed" | "completed";
  type: "failed" | "completed";
  summary: string;
  conflict?: (executionId: string) => string;
  uncertainty: (executionId: string) => string;
}

async function runNoticeScenario(
  t: TestContext,
  item: NoticeCase
): Promise<void> {
  const notifyProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 6,
      maxToolCalls: 12,
    },
  });
  let workspaceId = "";
  let executionId = "";
  let nextId = 0;
  const workspaceStore = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++nextId}`,
  });
  const execution = createFakePort(executionBinding);
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_list",
        name: "capability__list",
        arguments: { query: "work" },
      },
    ]),
    toolResponse([
      {
        id: "call_discover",
        name: "system_tools__discover",
        arguments: { query: "fixture__perform_work" },
      },
    ]),
    toolResponse([
      {
        id: "call_load",
        name: "system_tools__load",
        arguments: { packageId: "work-access" },
      },
    ]),
    toolResponse([
      {
        id: "call_work",
        name: "fixture__perform_work",
        arguments: { value: "north" },
      },
    ]),
    () =>
      toolResponse([
        {
          id: "call_reflect",
          name: "context__workspace",
          arguments: {
            operation: "update",
            workspaceId,
            expectedRevision: 1,
            ...(item.conflict === undefined
              ? {}
              : { addConflicts: [item.conflict(executionId)] }),
            addUncertainties: [item.uncertainty(executionId)],
          },
        },
      ]),
    textResponse("reflected"),
  ]);
  const harness = await createRuntimeHarness(provider, notifyProfiles, {
    adapter: {
      adapter: referenceAdapter([workCapability()]),
      binding: adapterBinding,
      principalKey: "user_f6",
    },
    tools: {
      accessPolicy: {
        async check() {
          return { allowed: true as const };
        },
      },
    },
    toolPackages: {
      mode: "progressive",
      packages: [...createReferenceToolPackages(), workPackage()],
      preloadedPackageIds: ["context-management", "capability-access"],
      limits: { maxSchemaTokens: 24_000 },
    },
    contextState: {
      enabled: true,
      workspace: { store: workspaceStore },
    },
    execution: {
      journal: createInMemoryExecutionJournal(),
      port: execution.port,
      tools: (runtime) => [workTool(runtime)],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_f6",
  });
  const workspace = await workspaceStore.create({
    sessionId: session.id,
    summary: "Work task",
  });
  workspaceId = workspace.workspaceId;

  const first = await runtime.run({
    trigger: { type: "user_input", content: "do the bounded work" },
  });
  assert.equal(first.status, "completed", item.label);
  assert.equal(first.endReason, "external_handoff", item.label);
  assert.equal(provider.requests.length, 4, item.label);
  assert.equal(execution.starts.length, 1, item.label);
  executionId = execution.starts[0]?.executionId ?? "";
  assert.notEqual(executionId, "", item.label);

  const terminal: ExternalExecutionEvent = {
    eventId: `evt_${item.type}`,
    executionId,
    revision: 2,
    occurredAt: 2_000,
    type: item.type,
    summary: item.summary,
    snapshot: {
      executionId,
      status: item.type,
      revision: 2,
      observedAt: 2_000,
      summary: item.summary,
      ...(item.type === "failed"
        ? {
            error: {
              code: "fixture_failure",
              message: "the fixture work failed",
            },
          }
        : {}),
    },
  };
  execution.emit(terminal);
  await waitFor(
    () => provider.requests.length >= 6,
    `${item.label} notice wakeup`
  );
  await waitFor(
    async () =>
      (await workspaceStore.get(session.id, workspaceId))?.revision === 2,
    `${item.label} workspace reflection update`
  );
  await waitFor(
    async () =>
      (await runtime.getSessionStatus(session.id)).activeRun === undefined,
    `${item.label} notice Run finalized`
  );

  const NOTICE_REQUEST = 4;
  const noticeText =
    provider.requests[NOTICE_REQUEST]?.messages
      .map((message) => message.content ?? "")
      .join("\n") ?? "";
  assert.ok(noticeText.includes(executionId), item.label);
  assert.ok(noticeText.includes(item.summary), item.label);
  // C3: a package loaded earlier in the Session remains disclosed across Runs.
  assert.equal(
    toolNamesAt(provider, NOTICE_REQUEST).includes("fixture__perform_work"),
    true,
    item.label
  );
  for (const toolName of ["context__workspace", "capability__list"]) {
    assert.equal(
      toolNamesAt(provider, NOTICE_REQUEST).includes(toolName),
      true,
      `${item.label}: ${toolName}`
    );
  }

  const active = await workspaceStore.get(session.id, workspaceId);
  const expectedConflict = item.conflict?.(executionId);
  assert.equal(active?.revision, 2, item.label);
  assert.deepEqual(
    active?.conflicts,
    expectedConflict === undefined ? [] : [expectedConflict],
    item.label
  );
  assert.equal(
    active?.uncertainties.includes(item.uncertainty(executionId)),
    true,
    item.label
  );

  const runs = await harness.storage.read((stores) =>
    stores.sessions.listRuns(session.id)
  );
  assert.equal(runs.length, 2, item.label);
  assert.notEqual(runs[0]?.id, runs[1]?.id, item.label);

  const requestsBeforeRedelivery = provider.requests.length;
  execution.emit(terminal);
  const redelivered = await runtime.deliverPendingNotices(session.id);
  assert.equal(redelivered, 0, item.label);
  assert.equal(execution.starts.length, 1, item.label);
  assert.equal(
    provider.requests.length,
    requestsBeforeRedelivery,
    item.label
  );
  const runsAfterRedelivery = await harness.storage.read((stores) =>
    stores.sessions.listRuns(session.id)
  );
  assert.equal(runsAfterRedelivery.length, 2, item.label);
  const afterRedelivery = await workspaceStore.get(
    session.id,
    workspaceId
  );
  assert.equal(afterRedelivery?.revision, 2, item.label);
}

test("terminal execution notices wake a new Run and update the workspace", async (t) => {
  const cases: NoticeCase[] = [
    {
      label: "failed",
      type: "failed",
      summary: "fixture work failed",
      conflict: (executionId) =>
        `Execution ${executionId} failed: fixture work failed; the goal is not proven complete.`,
      uncertainty: () => "The bounded work did not complete.",
    },
    {
      label: "completed",
      type: "completed",
      summary: "fixture work completed",
      uncertainty: (executionId) =>
        `Execution ${executionId} completed, but no goal outcome was observed.`,
    },
  ];
  for (const item of cases) {
    await t.test(item.label, async (t2) => {
      await runNoticeScenario(t2, item);
    });
  }
});

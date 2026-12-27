import assert from "node:assert/strict";
import test from "node:test";

import { createAgendaStore } from "@ludensagent/core/context-state";
import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state/workspace-store.ts";
import type {
  ContextArtifactAccess,
} from "@ludensagent/core/context-state/types.ts";
import type { WorkingContextStore } from "@ludensagent/core/context-state/workspace-types.ts";
import type { MindRuntimeRunResult } from "@ludensagent/core/runtime/types.ts";
import type {
  ToolAccessDecision,
  ToolAccessRequest,
} from "@ludensagent/core/tools/dispatcher.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning/profiles.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { createClock } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import {
  createRuntimeHarness,
  expectRuntimeError,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

function createWorkspaceStore(): WorkingContextStore {
  let next = 0;
  return createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: createClock(),
    generateId: (prefix) => `${prefix}_${++next}`,
  });
}

const allowWorkspace: {
  check(request: ToolAccessRequest): Promise<ToolAccessDecision>;
} = {
  async check(request) {
    return request.tool.name === "context__workspace"
      ? { allowed: true }
      : {
          allowed: false,
          code: "permission_denied",
          reason: "only workspace management is authorized in this test",
        };
  },
};

function dynamicContext(
  request: { messages: Array<{ role: string; content?: string }> }
): string {
  return request.messages
    .filter((message) => (message.content ?? "").includes("<runtime_context>"))
    .map((message) => message.content ?? "")
    .join("\n");
}

async function runOnce(
  runtime: ReturnType<typeof createMindRuntimeInst>,
  content = "go"
): Promise<MindRuntimeRunResult> {
  return runtime.run({ trigger: { type: "user_input", content } });
}

test("injects only the selected workspace and keeps it across Runs", async (t) => {
  const provider = createFakeProvider([
    textResponse("first"),
    textResponse("second"),
    textResponse("third"),
  ]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    contextState: { enabled: true, workspace: { store } },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ws_overview",
  });
  const alpha = await store.create({
    sessionId: session.id,
    taskRef: "task_alpha",
    summary: "Alpha task",
  });
  await store.update({
    sessionId: session.id,
    workspaceId: alpha.workspaceId,
    expectedRevision: 1,
    operationId: "setup_alpha",
    addConstraints: [{ text: "Alpha constraint" }],
  });
  const beta = await store.create({
    sessionId: session.id,
    taskRef: "task_beta",
    summary: "Beta task",
  });
  await store.update({
    sessionId: session.id,
    workspaceId: beta.workspaceId,
    expectedRevision: 1,
    operationId: "setup_beta",
    addConstraints: [{ text: "Beta constraint" }],
  });
  await store.select(session.id, alpha.workspaceId);

  assert.equal((await runOnce(runtime)).endReason, "final_response");
  const alphaContext = dynamicContext(provider.requests[0]);
  assert.match(alphaContext, /Alpha task/);
  assert.match(alphaContext, /Alpha constraint/);
  assert.match(alphaContext, /revision 2/);
  assert.doesNotMatch(alphaContext, /Beta task|Beta constraint/);

  assert.equal((await runOnce(runtime)).endReason, "final_response");
  assert.match(dynamicContext(provider.requests[1]), /Alpha task/);

  await store.select(session.id, beta.workspaceId);
  assert.equal((await runOnce(runtime)).endReason, "final_response");
  const betaContext = dynamicContext(provider.requests[2]);
  assert.match(betaContext, /Beta task/);
  assert.match(betaContext, /Beta constraint/);
  assert.doesNotMatch(betaContext, /Alpha task|Alpha constraint/);

  await runtime.closeSession(session.id);
});

test("the workspace tool creates a task visible on the next Model Call", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_ws",
        name: "context__workspace",
        arguments: {
          operation: "create",
          summary: "Runtime task",
          taskRef: "task_rt",
        },
      },
    ]),
    textResponse("done"),
  ]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { accessPolicy: allowWorkspace },
    contextState: { enabled: true, workspace: { store } },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ws_tool",
  });
  const result = await runOnce(runtime);
  assert.equal(result.endReason, "final_response");
  const context = dynamicContext(provider.requests[1]);
  assert.match(context, /Runtime task/);
  assert.match(context, /Task: task_rt/);

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const toolEntry = transcript.find(
    (entry) => entry.message.role === "tool"
  );
  assert.equal(
    toolEntry?.message.metadata?.toolResultStatus,
    "completed"
  );
  const active = await store.getActive(session.id);
  assert.equal(active?.taskRef, "task_rt");
  await runtime.closeSession(session.id);
});

test("mark_done uses this model call's carried quantities and never reuses a previous run's report", async (t) => {
  let workspaceId: string;
  let inventory: string | undefined = "sample x2 [slot1]";
  const markDone = (revision: number) => () => toolResponse([{
    id: `done_${revision}`, name: "context__workspace", arguments: {
      operation: "update", workspaceId, expectedRevision: revision,
      checklistOps: [{ op: "mark_done", id: `chk_${revision}`, evidence: "Report checked" }],
    },
  }]);
  const provider = createFakeProvider([markDone(1), textResponse("first"), markDone(2), textResponse("second")]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { accessPolicy: allowWorkspace },
    contextState: { enabled: true, workspace: { store } },
    stateSnapshot: { declaration: { selfSubject: { kind: "object", id: "self" }, fields: { inventory: "lab:inventory" } } },
    adapter: {
      binding: { adapterId: "lab", worldKey: "demo", executionBindingKey: "lab-demo" }, principalKey: "operator",
      adapter: {
        manifest: { adapterId: "lab", gameId: "lab", extensionVersion: "1.0.0", capabilities: [], eventTypes: [] },
        getResourceProviders: () => [{
          id: "world-facts", kind: "worldState", scope: "general",
          async getCurrentState() {
            return { references: [], completeness: "complete", issues: [], truncated: false,
              entries: inventory === undefined ? [] : [{
                id: "inventory", type: "state", source: "world", title: "object self · lab:inventory",
                content: `object self · lab:inventory: ${inventory}`, createdAt: 1,
                freshness: "current", provenance: "source", metadata: {
                  origin: "reported", subject: { kind: "object", objectId: "self" },
                  property: { namespace: "lab", name: "inventory" },
                },
              }] };
          },
        }],
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({ worldSessionId: "receipts" });
  ({ workspaceId } = await store.create({
    sessionId: session.id, horizon: "stage", checklist: ["Inspect", "Record"], needs: [{ resource: "sample", quantity: 5 }],
  }));
  assert.equal((await runOnce(runtime)).endReason, "final_response");
  inventory = undefined;
  assert.equal((await runOnce(runtime)).endReason, "final_response");
  const entries = await harness.storage.read((stores) => stores.transcript.read(session.id));
  const receipts = entries.filter((entry) => entry.message.role === "tool").map((entry) => entry.message.content ?? "");
  assert.match(receipts[0]!, /Reported carried shortfalls: sample short 3/);
  assert.doesNotMatch(receipts[1]!, /shortfalls:/);
  assert.match(receipts[1]!, /declaredNeeds/);
});

test("closing the active workspace removes its overview", async (t) => {
  const provider = createFakeProvider([
    textResponse("before"),
    textResponse("after"),
  ]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    contextState: { enabled: true, workspace: { store } },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ws_close",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Closing task",
  });
  assert.equal((await runOnce(runtime)).endReason, "final_response");
  assert.match(dynamicContext(provider.requests[0]), /Closing task/);

  await store.setLifecycle({
    sessionId: session.id,
    workspaceId: workspace.workspaceId,
    expectedRevision: 1,
    operationId: "close_1",
    lifecycle: "closed",
  });
  assert.equal((await runOnce(runtime)).endReason, "final_response");
  assert.equal(
    dynamicContext(provider.requests[1]).includes("Closing task"),
    false
  );
  await runtime.closeSession(session.id);
});

test("an external handoff keeps the workspace", async (t) => {
  const provider = createFakeProvider([
    toolResponse([{ id: "call_ext", name: "test__external" }]),
  ]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: {
      initial: [
        testTool({
          name: "test__external",
          async handler() {
            return {
              status: "running",
              content: "started",
              externalExecutionId: "exec_ws",
            };
          },
        }),
      ],
    },
    contextState: { enabled: true, workspace: { store } },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ws_handoff",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Handoff task",
  });
  const result = await runOnce(runtime);
  assert.equal(result.endReason, "external_handoff");
  assert.equal(
    (await store.getActive(session.id))?.workspaceId,
    workspace.workspaceId
  );
});

test("progressive mode discovers and admits the context-management package", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_discover",
        name: "system_tools__discover",
        arguments: { query: "context" },
      },
      { id: "call_load", name: "system_tools__load", arguments: { packageId: "context-management" } },
    ]),
    textResponse("done"),
  ]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    toolPackages: { mode: "progressive", packages: [] },
    contextState: { enabled: true, workspace: { store } },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ws_package",
  });
  const result = await runOnce(runtime);
  assert.equal(result.endReason, "final_response");

  const firstTools = provider.requests[0].tools.map((tool) => tool.name);
  assert.equal(firstTools.includes("context__workspace"), false);
  assert.equal(firstTools.includes("context__read"), true);
  const admitted = provider.requests[1]?.tools.find(tool => tool.name === "context__workspace");
  assert.ok(admitted, "the workspace definition fits the progressive disclosure budget");
  assert.match(admitted.description, /promoteToParent/);

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const discoverEntry = transcript.find(
    (entry) =>
      (entry.message.metadata as Record<string, unknown> | undefined)
        ?.toolName === "system_tools__discover"
  );
  assert.ok(discoverEntry !== undefined);
  assert.match(discoverEntry.message.content ?? "", /context-management/);
  await runtime.closeSession(session.id);
});

test("the workspace tool fails closed without caller authorization", async (t) => {
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_ws",
        name: "context__workspace",
        arguments: { operation: "create", summary: "Denied" },
      },
    ]),
    textResponse("done"),
  ]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    contextState: { enabled: true, workspace: { store } },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_ws_denied",
  });
  const result = await runOnce(runtime);
  assert.equal(result.endReason, "final_response");
  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const toolEntry = transcript.find(
    (entry) => entry.message.role === "tool"
  );
  assert.equal(
    toolEntry?.message.metadata?.toolResultStatus,
    "failed"
  );
  assert.equal(
    (toolEntry?.message.metadata as Record<string, unknown> | undefined)
      ?.errorCode,
    "permission_denied"
  );
  assert.equal(await store.getActive(session.id), null);
  await runtime.closeSession(session.id);
});

test("reads, commits, and publishes a revision visible on the next Model Call", async (t) => {
  const REF = "ctx-artifact:test";
  const HASH = `sha256:${"a".repeat(64)}`;
  const CONTENT = "hello world";
  const access: ContextArtifactAccess = {
    async admit() {
      return { accepted: 0, skipped: 0, issues: [] };
    },
    async describe(request, context) {
      return {
        id: request.artifactRef,
        ownerSessionId: context.sessionId,
        origin: "tool_result",
        contentHash: request.contentHash ?? HASH,
        mediaType: "text/plain",
        byteLength: CONTENT.length,
        estimatedTokens: 3,
        completeness: "complete",
        createdAt: 1,
        source: {
          messageId: "msg_fake",
          sequence: 1,
          status: "completed",
        },
      };
    },
    async read() {
      return {
        artifactRef: REF,
        contentHash: HASH,
        mediaType: "text/plain",
        byteLength: CONTENT.length,
        estimatedTokens: 3,
        source: {
          messageId: "msg_fake",
          sequence: 1,
          status: "completed",
        },
        object: { complete: true, completeness: "complete" },
        page: {
          offset: 0,
          endOffset: CONTENT.length,
          length: CONTENT.length,
          content: CONTENT,
          estimatedTokens: 3,
          truncated: false,
          truncatedByBudget: false,
        },
        coverage: { complete: true },
      };
    },
  };
  const policy = {
    async check(request: ToolAccessRequest): Promise<ToolAccessDecision> {
      return ["context__read", "context__workspace", "context__commit"].includes(
        request.tool.name
      )
        ? { allowed: true }
        : {
            allowed: false,
            code: "permission_denied",
            reason: "context tools only",
          };
    },
  };
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_read",
        name: "context__read",
        arguments: { artifactRef: REF },
      },
    ]),
    toolResponse([
      {
        id: "call_commit",
        name: "context__commit",
        arguments: {
          workspaceId: "ws_1",
          expectedRevision: 1,
          summary: "Committed summary",
          findings: [
            {
              id: "f1",
              statement: "The site is flat",
              kind: "extracted",
              evidenceRefs: [
                {
                  ref: REF,
                  contentHash: HASH,
                  ranges: [{ offset: 0, endOffset: CONTENT.length }],
                },
              ],
            },
          ],
          constraints: [
            { text: "Stay inside", evidenceRefs: [{ ref: REF }] },
          ],
          uncertainties: ["Water unknown"],
          coverage: {
            reviewedRefs: [
              {
                ref: REF,
                contentHash: HASH,
                ranges: [{ offset: 0, endOffset: CONTENT.length }],
              },
            ],
            omittedRefs: [],
            unresolved: ["Check north"],
          },
          releaseCandidates: [REF],
        },
      },
    ]),
    textResponse("done"),
  ]);
  const distillationProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 4,
      context: { ...DEFAULT_FAST_REASONING_TEMPLATE.context },
    },
  });
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(
    provider,
    distillationProfiles,
    {
      tools: { accessPolicy: policy },
      contextState: { enabled: true, access, workspace: { store } },
    }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_distill",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Initial",
  });
  const result = await runOnce(runtime);
  assert.equal(result.endReason, "final_response");
  const active = await store.get(session.id, workspace.workspaceId);
  assert.equal(active?.revision, 2);
  assert.equal(active?.summary, "Committed summary");
  assert.equal(active?.findings.length, 1);
  assert.deepEqual(active?.pendingQueries, ["Check north"]);
  assert.deepEqual(active?.releaseCandidates, [REF]);
  assert.equal(
    await store.getCandidate(
      session.id,
      workspace.workspaceId,
      "call_commit"
    ),
    null
  );
  const context = dynamicContext(provider.requests[2]);
  assert.match(context, /Committed summary/);
  assert.match(context, /Findings: 1/);
  assert.match(context, /revision 2/);
  await runtime.closeSession(session.id);
});

test("rejects invalid workspace configuration", async (t) => {
  const provider = createFakeProvider([]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {});
  t.after(harness.cleanup);
  const cases: Array<{ label: string; contextState: unknown }> = [
    {
      label: "agenda requires enabled context state",
      contextState: { enabled: false, agenda: {} },
    },
    { label: "agenda requires a configuration object", contextState: { enabled: true, agenda: 1 } },
    { label: "agenda store requires all methods", contextState: { enabled: true, agenda: { store: {} } } },
    { label: "agenda limits must be an object", contextState: { enabled: true, agenda: { limits: 1 } } },
    { label: "agenda rejects nonpositive limits", contextState: { enabled: true, agenda: { limits: { maxBatchAdd: 0 } } } },
    {
      label: "workspace without enable",
      contextState: { enabled: false, workspace: {} },
    },
    {
      label: "borrowed store with limits",
      contextState: {
        enabled: true,
        workspace: { store, limits: { maxFindings: 1 } },
      },
    },
    {
      label: "invalid default limits",
      contextState: {
        enabled: true,
        workspace: { limits: { maxFindings: 0 } },
      },
    },
    {
      label: "borrowed store missing methods",
      contextState: {
        enabled: true,
        workspace: { store: { create: async () => ({}) } },
      },
    },
    {
      label: "workspace resourceMetrics must be an object",
      contextState: {
        enabled: true,
        workspace: { resourceMetrics: "hunger" },
      },
    },
    {
      label: "workspace deferSameRunStageCreate must be a function",
      contextState: {
        enabled: true,
        workspace: { deferSameRunStageCreate: true },
      },
    },
    {
      label: "workspace hasPendingStageBoundary must be a function",
      contextState: {
        enabled: true,
        workspace: { hasPendingStageBoundary: true },
      },
    },
    {
      label: "workspace deferFastUnfinishedStageClose must be a function",
      contextState: {
        enabled: true,
        workspace: { deferFastUnfinishedStageClose: true },
      },
    },
    {
      label: "workspace onFastStageBoundaryDeferred must be a function",
      contextState: {
        enabled: true,
        workspace: { onFastStageBoundaryDeferred: true },
      },
    },
  ];
  for (const item of cases) {
    assert.throws(
      () =>
        createMindRuntimeInst({
          ...harness.options,
          contextState: item.contextState as never,
        }),
      expectRuntimeError("invalid_configuration", item.label),
      item.label
    );
  }
});

test("does not reconcile a commit receipt without the matching assistant call", async (t) => {
  const provider = createFakeProvider([textResponse("done")]);
  const store = createWorkspaceStore();
  const harness = await createRuntimeHarness(provider, profiles, {
    contextState: { enabled: true, workspace: { store } },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_reconcile_gate",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Initial",
  });
  const submitted = await store.submitCandidate({
    sessionId: session.id,
    workspaceId: workspace.workspaceId,
    expectedRevision: 1,
    operationId: "call_fake",
    draft: {
      workspaceId: workspace.workspaceId,
      expectedRevision: 1,
      summary: "Fake",
      findings: [],
      constraints: [],
      uncertainties: [],
      coverage: {
        reviewedRefs: [],
        omittedRefs: [],
        unresolved: [],
      },
    },
  });
  assert.equal(submitted.status, "accepted_pending_commit");
  const candidateId =
    submitted.status === "accepted_pending_commit"
      ? submitted.candidateId
      : "";
  await harness.storage.read((stores) =>
    stores.transcript.append(session.id, [
      {
        id: "msg_fake_assistant",
        role: "assistant",
        content: "",
        createdAt: 1,
        toolCalls: [
          { id: "call_fake", name: "other_tool", arguments: {} },
        ],
        metadata: { sessionId: session.id },
      },
      {
        id: "msg_fake_tool",
        role: "tool",
        toolCallId: "call_fake",
        content: "accepted",
        createdAt: 2,
        metadata: {
          sessionId: session.id,
          toolResultStatus: "completed",
          toolName: "context__commit",
          status: "accepted_pending_commit",
          workspaceId: workspace.workspaceId,
          revision: 1,
          candidateId,
        },
      },
    ], 0)
  );

  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.endReason, "final_response");
  assert.notEqual(
    await store.getCandidate(session.id, workspace.workspaceId, "call_fake"),
    null
  );
  assert.equal(
    (await store.get(session.id, workspace.workspaceId))?.revision,
    1
  );
  await runtime.closeSession(session.id);
});

test("reconciles a pending commit on the next Run", async (t) => {
  const REF = "ctx-artifact:reconcile";
  const HASH = `sha256:${"c".repeat(64)}`;
  const CONTENT = "reconcile body";
  const access: ContextArtifactAccess = {
    async admit() {
      return { accepted: 0, skipped: 0, issues: [] };
    },
    async describe(request, context) {
      return {
        id: request.artifactRef,
        ownerSessionId: context.sessionId,
        origin: "tool_result",
        contentHash: request.contentHash ?? HASH,
        mediaType: "text/plain",
        byteLength: CONTENT.length,
        estimatedTokens: 3,
        completeness: "complete",
        createdAt: 1,
        source: {
          messageId: "msg_fake",
          sequence: 1,
          status: "completed",
        },
      };
    },
    async read() {
      return {
        artifactRef: REF,
        contentHash: HASH,
        mediaType: "text/plain",
        byteLength: CONTENT.length,
        estimatedTokens: 3,
        source: {
          messageId: "msg_fake",
          sequence: 1,
          status: "completed",
        },
        object: { complete: true, completeness: "complete" },
        page: {
          offset: 0,
          endOffset: CONTENT.length,
          length: CONTENT.length,
          content: CONTENT,
          estimatedTokens: 3,
          truncated: false,
          truncatedByBudget: false,
        },
        coverage: { complete: true },
      };
    },
  };
  const policy = {
    async check(request: ToolAccessRequest): Promise<ToolAccessDecision> {
      return ["context__read", "context__workspace", "context__commit"].includes(
        request.tool.name
      )
        ? { allowed: true }
        : {
            allowed: false,
            code: "permission_denied",
            reason: "context tools only",
          };
    },
  };
  const baseStore = createWorkspaceStore();
  let publishFailed = false;
  const store: WorkingContextStore = {
    ...baseStore,
    async publishCandidate(sessionId, workspaceId, operationId, receipt) {
      if (!publishFailed) {
        publishFailed = true;
        throw new Error("publish unavailable");
      }
      return baseStore.publishCandidate(
        sessionId,
        workspaceId,
        operationId,
        receipt
      );
    },
  };
  const observed: unknown[] = [];
  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_read",
        name: "context__read",
        arguments: { artifactRef: REF },
      },
    ]),
    toolResponse([
      {
        id: "call_commit",
        name: "context__commit",
        arguments: {
          workspaceId: "ws_1",
          expectedRevision: 1,
          summary: "Committed summary",
          findings: [
            {
              id: "f1",
              statement: "The site is flat",
              kind: "extracted",
              evidenceRefs: [
                {
                  ref: REF,
                  contentHash: HASH,
                  ranges: [{ offset: 0, endOffset: CONTENT.length }],
                },
              ],
            },
          ],
          constraints: [
            { text: "Stay inside", evidenceRefs: [{ ref: REF }] },
          ],
          uncertainties: [],
          coverage: {
            reviewedRefs: [
              {
                ref: REF,
                contentHash: HASH,
                ranges: [{ offset: 0, endOffset: CONTENT.length }],
              },
            ],
            omittedRefs: [],
            unresolved: [],
          },
          releaseCandidates: [],
        },
      },
    ]),
    textResponse("first"),
    textResponse("second"),
  ]);
  const profilesFor = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 4,
      context: { ...DEFAULT_FAST_REASONING_TEMPLATE.context },
    },
  });
  const metrics = createMetricsCollector({ clock: () => 1_000 });
  const harness = await createRuntimeHarness(provider, profilesFor, {
    tools: { accessPolicy: policy },
    contextState: { enabled: true, access, workspace: { store } },
    observability: { metrics },
    events: {
      onError: (error, raw) => {
        observed.push({ error, raw });
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_reconcile",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Initial",
  });
  const first = await runOnce(runtime);
  assert.equal(first.endReason, "final_response");
  assert.equal(
    (await store.get(session.id, workspace.workspaceId))?.revision,
    1
  );
  assert.notEqual(
    await store.getCandidate(
      session.id,
      workspace.workspaceId,
      "call_commit"
    ),
    null
  );
  assert.equal(observed.length >= 1, true);
  assert.match(dynamicContext(provider.requests[2]), /Initial/);
  const contextMetrics = metrics.snapshot().byKind.context_state;
  assert.ok(contextMetrics.outcomes.error >= 1);
  assert.ok(contextMetrics.outcomes.success >= 1);

  const second = await runOnce(runtime);
  assert.equal(second.endReason, "final_response");
  const active = await store.get(session.id, workspace.workspaceId);
  assert.equal(active?.revision, 2);
  assert.equal(active?.summary, "Committed summary");
  assert.equal(
    await store.getCandidate(
      session.id,
      workspace.workspaceId,
      "call_commit"
    ),
    null
  );
  assert.match(
    dynamicContext(provider.requests[3]),
    /Committed summary/
  );
  await runtime.closeSession(session.id);
});

test("renders linked long-horizon project header and injected runtime progress facts in model focus", async (t) => {
  const provider = createFakeProvider([textResponse("working"), textResponse("stalled")]);
  const store = createWorkspaceStore();
  let runsSinceLastProgress = 99;
  const harness = await createRuntimeHarness(provider, profiles, {
    contextState: {
      enabled: true,
      workspace: {
        store,
        readRuntimeFacts: () => ({
          runsSinceLastProgress,
          onlineNowMs: 1_000_000,
          detourOnlineMs: 6 * 60_000,
          recentUnfinishedSwitches: 2,
          openAgendas: [{
            id: "ag_1", kind: "idea", status: "open", text: "Survey the ridge", horizon: "soon", attempts: 0,
          }],
          maxOpenAgendas: 12,
        }),
      },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_dual_horizon",
  });
  const project = await store.create({
    sessionId: session.id,
    horizon: "project",
    goal: "Build permanent base",
    milestones: ["Secure shelter", "Build crop plot"],
    select: false,
  });
  await store.create({
    sessionId: session.id,
    horizon: "stage",
    parentWorkspaceId: project.workspaceId,
    goal: "Clear plot terrain",
    checklist: ["Flatten ground"],
    summary: "Stage note",
  });
  for (const [requestIndex, row] of [
    { runs: 99 },
    { runs: 100, progress: /^Progress fact: 100 run\(s\) /m },
  ].entries()) {
    runsSinceLastProgress = row.runs;
    const label = `${row.runs} runs since progress`;
    assert.equal((await runOnce(runtime)).endReason, "final_response", label);
    const focusText = dynamicContext(provider.requests[requestIndex]);
    assert.match(focusText, /Long-horizon project ws_.*Build permanent base/, label);
    // The cached body keeps agenda entries stable across the live progress threshold.
    assert.match(focusText, /^Next-stage agenda \(open 1\/12\):\n- ag_1 \[idea, soon\]: Survey the ridge/m, label);
    assert.doesNotMatch(focusText, /^Next-stage agenda:/m, label);
    if (row.progress) assert.match(focusText, row.progress, label);
    else assert.doesNotMatch(focusText, /Progress fact:/, label);
    assert.match(focusText, /^Goal switching fact: 2 unfinished stage switch\(es\) in the last 60 run\(s\)\. Brief side-trips can use setDetour and anchors within the active stage without abandoning unfinished steps\.$/m, label);
  }
  await runtime.closeSession(session.id);
});

test("configured resident agenda tool writes future work into the next stage overview", async (t) => {
  const store = createWorkspaceStore();
  const agenda = createAgendaStore();
  const provider = createFakeProvider([
    toolResponse([{ id: "call_agenda", name: "context__agenda", arguments: { operation: "add", text: "Explore the ridge", horizon: "soon" } }]),
    textResponse("recorded"), textResponse("explicit facts"), textResponse("stage closed"),
  ]);
  let override = false;
  const harness = await createRuntimeHarness(provider, profiles, {
    contextState: {
      enabled: true,
      workspace: { store, readRuntimeFacts: () => override ? { openAgendas: [] } : { affectSummary: "curious" } },
      agenda: { store: agenda },
    },
    tools: { accessPolicy: { async check() { return { allowed: true }; } } },
    toolPackages: { mode: "progressive", residentToolNames: ["context__agenda"] },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({ worldSessionId: "agenda" });
  await store.create({ sessionId: session.id, horizon: "project", select: false, goal: "Long project" });
  const stage = await store.create({ sessionId: session.id, horizon: "stage", agendaItemId: "ag_1" });
  assert.equal((await runOnce(runtime)).endReason, "final_response");
  assert.match(dynamicContext(provider.requests[1]), /Next-stage agenda \(open 1\/12\):\n- ag_1 \[goal, soon\]: Explore the ridge/);
  assert.match(dynamicContext(provider.requests[1]), /Affect: curious/);
  override = true;
  await runOnce(runtime);
  assert.match(dynamicContext(provider.requests[2]), /Next-stage agenda: 0\/12 open/);
  assert.doesNotMatch(dynamicContext(provider.requests[2]), /ag_1 \[goal, soon\]/);
  await store.setLifecycle({ sessionId: session.id, workspaceId: stage.workspaceId, expectedRevision: 1, operationId: "close", lifecycle: "closed" });
  override = false;
  await runOnce(runtime);
  const gap = dynamicContext(provider.requests[3]);
  assert.match(gap, /No active stage workspace/);
  assert.match(gap, /Long-horizon project ws_.*Long project/);
  assert.match(gap, /Next-stage agenda \(open 1\/12\):[\s\S]*ag_1 \[goal, soon\]: Explore the ridge/);
  assert.equal(await store.getActive(session.id), null);
  assert.equal((await agenda.get("ag_1"))?.status, "open");
});

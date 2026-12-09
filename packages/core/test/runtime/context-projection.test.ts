import assert from "node:assert/strict";
import test from "node:test";

import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { createContextArtifactAccess } from "@ludensagent/core/context-state/artifact-access.ts";
import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state/workspace-store.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning/profiles.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import type {
  ToolAccessDecision,
  ToolAccessRequest,
} from "@ludensagent/core/tools/dispatcher.ts";
import { testTool } from "../tools/helpers.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createClock } from "../session/helpers.ts";
import { createRuntimeHarness } from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

const distilProfiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 4,
    context: { ...DEFAULT_FAST_REASONING_TEMPLATE.context },
  },
});

const rereadProfiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 5,
    context: { ...DEFAULT_FAST_REASONING_TEMPLATE.context },
  },
});

const sameBatchProfiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 6,
    context: {
      ...DEFAULT_FAST_REASONING_TEMPLATE.context,
      budget: {
        ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
        maxInputTokens: 32_000,
      },
    },
  },
});

function createWorkspaceStore() {
  let next = 0;
  return createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 1_000,
    generateId: (prefix: string) => `${prefix}_${++next}`,
  });
}

const BULK_CONTENT = "0123456789".repeat(200);
const BULK_HASH =
  "sha256:8839f833c2be3d33b56005727e9b5cad7dec4f4c5db0401bd6842ecef6d727a6";
const DISTILLED_CONTENT = "0123456789".repeat(300);
const DISTILLED_HASH =
  "sha256:bb291bdd4020f5b533ec332c2ab868276007893ebfcdaec5643bf21ac1852653";

const allowContext: {
  check(request: ToolAccessRequest): Promise<ToolAccessDecision>;
} = {
  async check(request) {
    return [
      "test__bulk",
      "context__read",
      "context__workspace",
      "context__commit",
    ].includes(request.tool.name)
      ? { allowed: true }
      : {
          allowed: false,
          code: "permission_denied",
          reason: "context tools only",
        };
  },
};

const bulkTool = testTool({
  name: "test__bulk",
  async handler() {
    return { status: "completed", content: BULK_CONTENT };
  },
});

const distilledBulkTool = testTool({
  name: "test__bulk",
  async handler() {
    return { status: "completed", content: DISTILLED_CONTENT };
  },
});

function requestsWithToolResult(
  requests: Array<{ messages: Array<{ role: string; toolCallId?: string; content?: string }> }>
) {
  return requests[1].messages.filter(
    (message) => message.role === "tool" && message.toolCallId === "call_bulk"
  );
}

test("a 512-entry window projects large completed results by reference", async (t) => {
  const provider = createFakeProvider([
    toolResponse([{ id: "call_bulk", name: "test__bulk" }]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [bulkTool] },
    contextState: {
      enabled: true,
      projection: { minProjectedChars: 100, maxEntries: 512 },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_projection",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.endReason, "final_response");
  assert.equal(provider.requests.length, 2);

  const projected = requestsWithToolResult(provider.requests);
  assert.equal(projected.length, 1);
  const parsed = JSON.parse(projected[0].content ?? "") as Record<
    string,
    unknown
  >;
  assert.equal(parsed.presentation, "reference");
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.contentHash, BULK_HASH);
  assert.match(String(parsed.artifactRef), /^ctx-artifact:/);
  assert.equal(parsed.readWith, "context__read");
  assert.equal(
    parsed.preview,
    BULK_CONTENT.slice(0, 400) + "..."
  );
  assert.equal(
    provider.requests[1].tools.some(
      (tool) => tool.name === "context__read"
    ),
    true
  );

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const toolEntry = transcript.find(
    (entry) => entry.message.toolCallId === "call_bulk"
  );
  assert.equal(toolEntry?.message.content, BULK_CONTENT);
  assert.equal(
    toolEntry?.message.metadata?.toolResultStatus,
    "completed"
  );
  await runtime.closeSession(session.id);
});

test("earlier projected results do not revert when a later result arrives", async (t) => {
  const multiBulk = testTool({
    name: "test__bulk",
    async handler(args) {
      return {
        status: "completed",
        content: `body-${String(args.value)}-${"x".repeat(2_000)}`,
      };
    },
  });
  const provider = createFakeProvider([
    toolResponse([
      { id: "call_a", name: "test__bulk", arguments: { value: "a" } },
    ]),
    toolResponse([
      { id: "call_b", name: "test__bulk", arguments: { value: "b" } },
    ]),
    toolResponse([
      { id: "call_c", name: "test__bulk", arguments: { value: "c" } },
    ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, distilProfiles, {
    tools: { initial: [multiBulk] },
    contextState: {
      enabled: true,
      projection: { minProjectedChars: 100, maxEntries: 3 },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_projection_window",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.endReason, "final_response");
  for (const callId of ["call_a", "call_b", "call_c"]) {
    const tool = provider.requests[3].messages.find(
      (message) =>
        message.role === "tool" && message.toolCallId === callId
    );
    const view = JSON.parse(tool?.content ?? "") as {
      presentation?: string;
    };
    assert.equal(view.presentation, "reference", callId);
  }
  await runtime.closeSession(session.id);
});

test("multi-page reads are consumed only after a covering commit", async (t) => {
  const lifecycleProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls: 6,
      context: {
        ...DEFAULT_FAST_REASONING_TEMPLATE.context,
        budget: {
          ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
          maxInputTokens: 32_000,
        },
      },
    },
  });
  const store = createWorkspaceStore();
  let workspaceId = "";
  let readRef = "";
  let readHash = "";
  let committed = false;
  let readIndex = 1;
  const step = (request: {
    messages: Array<{ role: string; toolCallId?: string; content?: string }>;
  }) => {
    const reads = request.messages.filter(
      (message) =>
        message.role === "tool" &&
        message.toolCallId?.startsWith("call_read")
    );
    const page = JSON.parse(
      reads[reads.length - 1]?.content ?? "{}"
    ) as { nextCursor?: string };
    if (page.nextCursor !== undefined) {
      readIndex += 1;
      return toolResponse([
        {
          id: `call_read_${readIndex}`,
          name: "context__read",
          arguments: {
            artifactRef: readRef,
            contentHash: readHash,
            cursor: page.nextCursor,
            maxChars: 800,
          },
        },
      ]);
    }
    if (!committed) {
      committed = true;
      return toolResponse([
        {
          id: "call_commit",
          name: "context__commit",
          arguments: {
            workspaceId,
            expectedRevision: 1,
            summary: "Multi-page summary",
            findings: [
              {
                id: "f1",
                statement: "The whole page sequence is flat",
                kind: "extracted",
                evidenceRefs: [
                  {
                    ref: readRef,
                    contentHash: readHash,
                    ranges: [{ offset: 0, endOffset: BULK_CONTENT.length }],
                  },
                ],
              },
            ],
            constraints: [],
            uncertainties: ["North is unresolved"],
            coverage: {
              reviewedRefs: [
                {
                  ref: readRef,
                  contentHash: readHash,
                  ranges: [{ offset: 0, endOffset: BULK_CONTENT.length }],
                },
              ],
              omittedRefs: [],
              unresolved: ["North is unresolved"],
            },
            releaseCandidates: [readRef],
          },
        },
      ]);
    }
    return textResponse("done");
  };
  const provider = createFakeProvider([
    toolResponse([{ id: "call_bulk", name: "test__bulk" }]),
    (request) => {
      const bulk = request.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === "call_bulk"
      );
      const view = JSON.parse(bulk?.content ?? "") as {
        artifactRef: string;
        contentHash: string;
      };
      readRef = view.artifactRef;
      readHash = view.contentHash;
      return toolResponse([
        {
          id: "call_read",
          name: "context__read",
          arguments: {
            artifactRef: readRef,
            contentHash: readHash,
            maxChars: 800,
          },
        },
      ]);
    },
    step,
    step,
    step,
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, lifecycleProfiles, {
    tools: { initial: [bulkTool], accessPolicy: allowContext },
    contextState: {
      enabled: true,
      workspace: { store },
      projection: { minProjectedChars: 100 },
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_multipage",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Initial",
  });
  workspaceId = workspace.workspaceId;
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.endReason, "final_response");
  assert.equal(provider.requests.length, 6);

  const beforeCommit = provider.requests[3].messages.filter(
    (message) =>
      message.role === "tool" &&
      message.toolCallId?.startsWith("call_read")
  );
  assert.equal(beforeCommit.length, 2);
  assert.ok(
    beforeCommit.every((message) =>
      (message.content ?? "").includes("0123456789")
    )
  );

  const finalRequest = provider.requests[5];
  const readViews = finalRequest.messages.filter(
    (message) =>
      message.role === "tool" &&
      message.toolCallId?.startsWith("call_read")
  );
  assert.equal(readViews.length, 3);
  for (const view of readViews) {
    const parsed = JSON.parse(view.content ?? "") as {
      consumed?: boolean;
      pageRange?: { offset: number; endOffset: number };
    };
    assert.equal(parsed.consumed, true);
    assert.ok(parsed.pageRange !== undefined);
    assert.equal(view.content?.includes("0123456789"), false);
  }

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const readEntries = transcript.filter(
    (entry) => entry.message.toolCallId?.startsWith("call_read")
  );
  assert.equal(readEntries.length, 3);
  assert.ok(
    readEntries.every((entry) =>
      entry.message.content?.includes("0123456789")
    )
  );
  const active = await store.get(session.id, workspace.workspaceId);
  assert.equal(active?.revision, 2);
  await runtime.closeSession(session.id);
});

test("projection disabled keeps original bodies and adds no reader", async (t) => {
  const provider = createFakeProvider([
    toolResponse([{ id: "call_bulk", name: "test__bulk" }]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [bulkTool] },
    contextState: { enabled: true },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_projection_off",
  });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.endReason, "final_response");
  const original = requestsWithToolResult(provider.requests);
  assert.equal(original.length, 1);
  assert.equal(original[0].content, BULK_CONTENT);
  await runtime.closeSession(session.id);
});

test("projection configuration rejects invalid limits and boundary options", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly projection: Record<string, unknown>;
    readonly messageMatch: string;
  }> = [
    {
      label: "maxEntries above 512",
      projection: { maxEntries: 513 },
      messageMatch: "contextState.projection.maxEntries",
    },
    {
      label: "boundaryMinProjectedChars zero",
      projection: { minProjectedChars: 4_000, boundaryMinProjectedChars: 0 },
      messageMatch: "contextState.projection.boundaryMinProjectedChars",
    },
    {
      label: "boundaryMinProjectedChars negative",
      projection: { minProjectedChars: 4_000, boundaryMinProjectedChars: -10 },
      messageMatch: "contextState.projection.boundaryMinProjectedChars",
    },
    {
      label: "boundaryMinProjectedChars fractional",
      projection: { minProjectedChars: 4_000, boundaryMinProjectedChars: 1.5 },
      messageMatch: "contextState.projection.boundaryMinProjectedChars",
    },
    {
      label: "boundaryMinProjectedChars exceeds minProjectedChars",
      projection: { minProjectedChars: 4_000, boundaryMinProjectedChars: 4_001 },
      messageMatch: "contextState.projection.boundaryMinProjectedChars",
    },
    {
      label: "boundaryKeepRecentMessages negative",
      projection: { boundaryKeepRecentMessages: -1 },
      messageMatch: "contextState.projection.boundaryKeepRecentMessages",
    },
    {
      label: "boundaryKeepRecentMessages fractional",
      projection: { boundaryKeepRecentMessages: 1.5 },
      messageMatch: "contextState.projection.boundaryKeepRecentMessages",
    },
    {
      label: "boundaryKeepRecentMessages non-number",
      projection: { boundaryKeepRecentMessages: "2" },
      messageMatch: "contextState.projection.boundaryKeepRecentMessages",
    },
  ];

  for (const testCase of cases) {
    const provider = createFakeProvider([]);
    const harness = await createRuntimeHarness(provider, profiles, {
      contextState: {
        enabled: true,
        projection: testCase.projection as never,
      },
    });
    try {
      assert.throws(
        () => createMindRuntimeInst(harness.options),
        (error: unknown) =>
          error instanceof Error &&
          (error as { code?: string }).code === "invalid_configuration" &&
          error.message.includes(testCase.messageMatch),
        testCase.label
      );
    } finally {
      await harness.cleanup();
    }
  }
});

test("a first-seen reference view stays a reference after a later commit", async (t) => {
  const content = DISTILLED_CONTENT;
  const hash = DISTILLED_HASH;
  const store = createWorkspaceStore();
  let workspaceId = "";
  let readRef = "";
  let readHash = "";
  let readEnd = 0;
  const provider = createFakeProvider([
    toolResponse([{ id: "call_bulk", name: "test__bulk" }]),
    (request) => {
      const tool = request.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === "call_bulk"
      );
      const parsed = JSON.parse(tool?.content ?? "") as {
        artifactRef: string;
        contentHash: string;
      };
      readRef = parsed.artifactRef;
      readHash = parsed.contentHash;
      return toolResponse([
        {
          id: "call_read",
          name: "context__read",
          arguments: {
            artifactRef: parsed.artifactRef,
            contentHash: parsed.contentHash,
            maxChars: 8_000,
          },
        },
      ]);
    },
    (request) => {
      const tool = request.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === "call_read"
      );
      const page = JSON.parse(tool?.content ?? "") as {
        artifactRef: string;
        contentHash: string;
        page: { endOffset: number; content: string };
      };
      if (page.page.content !== content) {
        throw new Error("read page mismatch");
      }
      readRef = page.artifactRef;
      readHash = page.contentHash;
      readEnd = page.page.endOffset;
      return toolResponse([
        {
          id: "call_commit",
          name: "context__commit",
          arguments: {
            workspaceId,
            expectedRevision: 1,
            summary: "Committed summary",
            findings: [
              {
                id: "f1",
                statement: "The source is ten digits repeated",
                kind: "extracted",
                evidenceRefs: [
                  {
                    ref: page.artifactRef,
                    contentHash: page.contentHash,
                    ranges: [{ offset: 0, endOffset: page.page.endOffset }],
                  },
                ],
              },
            ],
            constraints: [
              {
                text: "Use the committed view",
                evidenceRefs: [
                  {
                    ref: page.artifactRef,
                    contentHash: page.contentHash,
                    ranges: [
                      { offset: 0, endOffset: page.page.endOffset },
                    ],
                  },
                ],
              },
            ],
            uncertainties: [],
            coverage: {
              reviewedRefs: [
                {
                  ref: page.artifactRef,
                  contentHash: page.contentHash,
                  ranges: [{ offset: 0, endOffset: page.page.endOffset }],
                },
              ],
              omittedRefs: [],
              unresolved: [],
            },
            releaseCandidates: [page.artifactRef],
          },
        },
      ]);
    },
    () =>
      toolResponse([
        {
          id: "call_reread",
          name: "context__read",
          arguments: {
            artifactRef: readRef,
            contentHash: readHash,
            maxChars: 8_000,
          },
        },
      ]),
    textResponse("done"),
  ]);
  const metrics = createMetricsCollector({ clock: () => 1_000 });
  const harness = await createRuntimeHarness(provider, rereadProfiles, {
    tools: { initial: [distilledBulkTool], accessPolicy: allowContext },
    contextState: {
      enabled: true,
      workspace: { store },
      projection: { minProjectedChars: 100 },
    },
    observability: { metrics },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_projection_distilled",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Initial",
  });
  workspaceId = workspace.workspaceId;
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.endReason, "final_response");
  assert.equal(provider.requests.length, 5);
  assert.equal(readHash, hash);
  assert.equal(readEnd, content.length);

  const rereadRequest = provider.requests[4];
  const rereadPage = rereadRequest.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_reread"
  );
  assert.ok(rereadPage?.content?.includes(content));
  const oldPageInReread = rereadRequest.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_read"
  );
  assert.equal(
    oldPageInReread?.content?.includes(content),
    false
  );

  const firstRead = provider.requests[2].messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_read"
  );
  assert.ok(firstRead?.content?.includes(content));
  const fourth = provider.requests[3];
  const tool = fourth.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_bulk"
  );
  const projected = JSON.parse(tool?.content ?? "") as {
    presentation: string;
    artifactRef: string;
    workspaceId?: string;
    workspaceRevision?: number;
    findings?: Array<{ id: string; statement: string }>;
    constraints?: Array<{ id: string; text: string }>;
    readWith: string;
  };
  // C4: the bulk result was projected as a reference before the workspace
  // commit, so the later commit must not rewrite the cached history.
  assert.equal(projected.presentation, "reference");
  assert.equal(projected.artifactRef, readRef);
  assert.equal(projected.workspaceId, undefined);
  assert.equal(projected.workspaceRevision, undefined);
  assert.equal(projected.findings, undefined);
  assert.equal(projected.constraints, undefined);
  assert.equal(projected.readWith, "context__read");

  const readTool = fourth.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_read"
  );
  assert.ok(readTool !== undefined);
  const readView = JSON.parse(readTool.content ?? "") as {
    presentation: string;
    consumed?: boolean;
    pageRange?: { offset: number; endOffset: number };
    artifactRef?: string;
  };
  assert.equal(readView.consumed, true);
  assert.deepEqual(readView.pageRange, {
    offset: 0,
    endOffset: content.length,
  });
  assert.equal(readView.artifactRef, readRef);
  assert.equal(readTool.content?.includes(content), false);

  const fourthContext = fourth.messages
    .filter((message) => (message.content ?? "").includes("<runtime_context>"))
    .map((message) => message.content ?? "")
    .join(" ");
  assert.match(fourthContext, /The source is ten digits repeated/);
  assert.match(fourthContext, /Use the committed view/);

  const active = await store.get(session.id, workspace.workspaceId);
  assert.deepEqual(active?.releaseCandidates, [readRef]);

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const original = transcript.find(
    (entry) => entry.message.toolCallId === "call_bulk"
  );
  assert.equal(original?.message.content, content);
  const readEntry = transcript.find(
    (entry) => entry.message.toolCallId === "call_read"
  );
  assert.ok(readEntry?.message.content?.includes(content));

  const restoredManager = createSessionManager({
    storage: harness.storage,
    clock: createClock(),
    generateId: (prefix: string) => `${prefix}_restored`,
  });
  const restoredAccess = createContextArtifactAccess({
    sessions: restoredManager,
    clock: () => 2_000,
  });
  const restoredPage = await restoredAccess.read(
    { artifactRef: readRef },
    { sessionId: session.id }
  );
  assert.equal(restoredPage.page.content, content);
  assert.equal(restoredPage.source.messageId, original?.message.id);

  const summary = metrics.snapshot().byKind.context_state;
  assert.ok(summary.calls >= 3);
  assert.equal(summary.counts?.contextReads, 2);
  assert.equal(summary.counts?.contextReadCacheMisses, 1);
  assert.equal(summary.counts?.contextReadCacheHits, 1);
  assert.equal(summary.counts?.contextCommits, 1);
  assert.equal(summary.counts?.contextCommitCompleted, 1);
  assert.equal(summary.counts?.published, 1);
  assert.equal(summary.counts?.admitted, 1);
  await runtime.closeSession(session.id);
});

test("a same-batch read and commit keeps the new page until a later commit", async (t) => {
  const content = DISTILLED_CONTENT;
  const store = createWorkspaceStore();
  let workspaceId = "";
  let readRef = "";
  let readHash = "";
  const commitArguments = (
    revision: number,
    findingId: string,
    summary: string,
    statement: string
  ) => ({
    workspaceId,
    expectedRevision: revision,
    summary,
    findings: [
      {
        id: findingId,
        statement,
        kind: "extracted",
        evidenceRefs: [
          {
            ref: readRef,
            contentHash: readHash,
            ranges: [{ offset: 0, endOffset: content.length }],
          },
        ],
      },
    ],
    constraints: [],
    uncertainties: [],
    coverage: {
      reviewedRefs: [
        {
          ref: readRef,
          contentHash: readHash,
          ranges: [{ offset: 0, endOffset: content.length }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
    releaseCandidates: [readRef],
  });
  const provider = createFakeProvider([
    toolResponse([{ id: "call_bulk", name: "test__bulk" }]),
    (request) => {
      const tool = request.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === "call_bulk"
      );
      const parsed = JSON.parse(tool?.content ?? "") as {
        artifactRef: string;
        contentHash: string;
      };
      readRef = parsed.artifactRef;
      readHash = parsed.contentHash;
      return toolResponse([
        {
          id: "call_read",
          name: "context__read",
          arguments: {
            artifactRef: parsed.artifactRef,
            contentHash: parsed.contentHash,
            maxChars: 8_000,
          },
        },
      ]);
    },
    (request) => {
      const tool = request.messages.find(
        (message) =>
          message.role === "tool" && message.toolCallId === "call_read"
      );
      const page = JSON.parse(tool?.content ?? "") as {
        artifactRef: string;
        contentHash: string;
        page: { content: string };
      };
      if (page.page.content !== content) {
        throw new Error("read page mismatch");
      }
      readRef = page.artifactRef;
      readHash = page.contentHash;
      return toolResponse([
        {
          id: "call_commit_1",
          name: "context__commit",
          arguments: commitArguments(1, "f1", "First", "First conclusion"),
        },
      ]);
    },
    () =>
      toolResponse([
        {
          id: "call_batch_read",
          name: "context__read",
          arguments: {
            artifactRef: readRef,
            contentHash: readHash,
            maxChars: 8_000,
          },
        },
        {
          id: "call_commit_2",
          name: "context__commit",
          arguments: commitArguments(2, "f2", "Second", "Second conclusion"),
        },
      ]),
    () =>
      toolResponse([
        {
          id: "call_commit_3",
          name: "context__commit",
          arguments: commitArguments(3, "f3", "Third", "Third conclusion"),
        },
      ]),
    textResponse("done"),
  ]);
  const metrics = createMetricsCollector({ clock: () => 1_000 });
  const harness = await createRuntimeHarness(provider, sameBatchProfiles, {
    tools: { initial: [distilledBulkTool], accessPolicy: allowContext },
    contextState: {
      enabled: true,
      workspace: { store },
      projection: { minProjectedChars: 100 },
    },
    observability: { metrics },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  const session = await runtime.createSession({
    worldSessionId: "world_f5_projection_same_batch",
  });
  const workspace = await store.create({
    sessionId: session.id,
    summary: "Initial",
  });
  workspaceId = workspace.workspaceId;
  const result = await runtime.run({
    trigger: { type: "user_input", content: "go" },
  });
  assert.equal(result.endReason, "final_response");
  assert.equal(provider.requests.length, 6);

  const afterBatch = provider.requests[4];
  const newPage = afterBatch.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_batch_read"
  );
  assert.ok(newPage?.content?.includes(content));

  const afterLaterCommit = provider.requests[5];
  const consumedPage = afterLaterCommit.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_batch_read"
  );
  assert.equal(consumedPage?.content?.includes(content), false);
  const consumedView = JSON.parse(consumedPage?.content ?? "") as {
    consumed?: boolean;
    artifactRef?: string;
    contentHash?: string;
    pageRange?: { offset: number; endOffset: number };
  };
  assert.equal(consumedView.consumed, true);
  assert.equal(consumedView.artifactRef, readRef);
  assert.equal(consumedView.contentHash, readHash);
  assert.deepEqual(consumedView.pageRange, {
    offset: 0,
    endOffset: content.length,
  });

  const active = await store.get(session.id, workspace.workspaceId);
  assert.equal(active?.revision, 4);
  assert.deepEqual(
    active?.findings.map((finding) => finding.id),
    ["f1", "f2", "f3"]
  );

  const summary = metrics.snapshot().byKind.context_state;
  assert.equal(summary.counts?.contextReads, 2);
  assert.equal(summary.counts?.contextReadCacheMisses, 1);
  assert.equal(summary.counts?.contextReadCacheHits, 1);
  assert.equal(summary.counts?.contextCommits, 3);
  assert.equal(summary.counts?.contextCommitCompleted, 3);
  assert.equal(summary.counts?.published, 3);
  assert.equal(summary.counts?.admitted, 1);
  await runtime.closeSession(session.id);
});

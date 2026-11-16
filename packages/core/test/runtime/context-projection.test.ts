import assert from "node:assert/strict";
import test from "node:test";

import { createMetricsCollector } from "@ludens/core/metrics/collector.ts";
import { createMindRuntimeInst } from "@ludens/core/runtime/index.ts";
import { createContextArtifactAccess } from "@ludens/core/context-state/artifact-access.ts";
import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludens/core/context-state/workspace-store.ts";
import {
  buildReasoningProfiles,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludens/core/reasoning/profiles.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import type {
  ToolAccessDecision,
  ToolAccessRequest,
} from "@ludens/core/tools/dispatcher.ts";
import { testTool } from "../tools/helpers.ts";
import { createSessionManager } from "@ludens/core/session/session-manager.ts";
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

function requestsWithToolResult(
  requests: Array<{ messages: Array<{ role: string; toolCallId?: string; content?: string }> }>
) {
  return requests[1].messages.filter(
    (message) => message.role === "tool" && message.toolCallId === "call_bulk"
  );
}

test("large completed results enter the next request as a reference view", async (t) => {
  const provider = createFakeProvider([
    toolResponse([{ id: "call_bulk", name: "test__bulk" }]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: { initial: [bulkTool] },
    contextState: {
      enabled: true,
      projection: { minProjectedChars: 100 },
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

test("projection configuration rejects unbounded entries", async () => {
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    contextState: {
      enabled: true,
      projection: { maxEntries: 17 },
    },
  });
  try {
    assert.throws(
      () => createMindRuntimeInst(harness.options),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "invalid_configuration" &&
        error.message.includes("contextState.projection.maxEntries")
    );
  } finally {
    await harness.cleanup();
  }
});

test("a committed release candidate becomes a distilled next request", async (t) => {
  const content = BULK_CONTENT;
  const hash = BULK_HASH;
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
    textResponse("done"),
  ]);
  const metrics = createMetricsCollector({ clock: () => 1_000 });
  const harness = await createRuntimeHarness(provider, distilProfiles, {
    tools: { initial: [bulkTool], accessPolicy: allowContext },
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
  assert.equal(provider.requests.length, 4);
  assert.equal(readHash, hash);
  assert.equal(readEnd, content.length);

  const fourth = provider.requests[3];
  const tool = fourth.messages.find(
    (message) =>
      message.role === "tool" && message.toolCallId === "call_bulk"
  );
  const projected = JSON.parse(tool?.content ?? "") as {
    presentation: string;
    artifactRef: string;
    workspaceId: string;
    workspaceRevision: number;
    findings: Array<{ id: string; statement: string }>;
    constraints: Array<{ id: string; text: string }>;
    readWith: string;
  };
  assert.equal(projected.presentation, "distilled");
  assert.equal(projected.artifactRef, readRef);
  assert.equal(projected.workspaceId, workspace.workspaceId);
  assert.equal(projected.workspaceRevision, 2);
  assert.equal(projected.findings[0]?.statement, "The source is ten digits repeated");
  assert.equal(projected.constraints[0]?.text, "Use the committed view");
  assert.equal(projected.readWith, "context__read");
  const fourthContext = fourth.messages
    .filter((message) => message.role === "system")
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
  assert.equal(summary.counts?.contextReads, 1);
  assert.equal(summary.counts?.contextReadCacheMisses, 1);
  assert.equal(summary.counts?.contextCommits, 1);
  assert.equal(summary.counts?.contextCommitCompleted, 1);
  assert.equal(summary.counts?.published, 1);
  assert.equal(summary.counts?.admitted, 1);
  await runtime.closeSession(session.id);
});

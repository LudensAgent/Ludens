import assert from "node:assert/strict";
import test from "node:test";

import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludens/core/context-state/workspace-store.ts";
import { createInMemoryExecutionJournal } from "@ludens/core/execution/journal.ts";
import { createLongRunningToolHandler } from "@ludens/core/execution/tool-handler.ts";
import type {
  ExecutionBinding,
  ExecutionPort,
  ExecutionRuntime,
  ExternalExecutionEvent,
} from "@ludens/core/execution/types.ts";
import type { GameAdapterPort } from "@ludens/core/extensions/adapter-registry.ts";
import type {
  CognitiveProvider,
  KnowledgeProvider,
  ResourceBinding,
} from "@ludens/core/extensions/types.ts";
import { deriveExecutionBindingKey } from "@ludens/core/extensions/validation.ts";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludens/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludens/core/runtime/index.ts";
import { createReferenceToolPackages } from "@ludens/core/tool-packages/index.ts";
import type { ToolPackageInput } from "@ludens/core/tool-packages/types.ts";
import type { RegisteredTool } from "@ludens/core/tools/types.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
  type FakeProvider,
} from "../agent/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import { createRuntimeHarness, waitFor } from "./helpers.ts";

const A_CONTENT = `A_RULE_V1 the walkway is open. ${"alpha ".repeat(300)}A_RULE_END`;
const B_CONTENT = `B_RULE_V2 the walkway is closed for repairs. ${"beta ".repeat(220)}B_RULE_END`;
const C_CONTENT = `C_ESTIMATE the walkway is probably passable. ${"gamma ".repeat(220)}C_ESTIMATE_END`;
// Pinned from the reviewed fixture; guards the exact stored artifact body.
const A_ARTIFACT_LENGTH = 2_825;

const executionBinding: ExecutionBinding = {
  portId: "port_s2",
  scopeId: "scope_s2",
};
const adapterBinding: ResourceBinding = {
  adapterId: "adapter_s2",
  worldKey: "world_s2",
  executionBindingKey: deriveExecutionBindingKey(executionBinding),
};

function createFakePort(): {
  port: ExecutionPort;
  starts: Array<{ executionId: string; capability: string }>;
  emit(event: ExternalExecutionEvent): void;
} {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const starts: Array<{ executionId: string; capability: string }> = [];
  return {
    starts,
    emit(event) {
      for (const listener of listeners) {
        listener(event);
      }
    },
    port: {
      binding: executionBinding,
      async start(request) {
        starts.push({
          executionId: request.executionId,
          capability: request.capability,
        });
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

function knowledgeProvider(
  id: string,
  version: string,
  content: string,
  expiresAt: number
): KnowledgeProvider {
  return {
    id,
    kind: "knowledge",
    scope: "general",
    async search() {
      return {
        entries: [
          {
            id: "walkway_rule",
            sourceId: "walkway",
            sourceVersion: version,
            contentHash: `sha256:hash_${version}`,
            type: "knowledge",
            source: "knowledge",
            title: `Walkway rules v${version}`,
            content,
            createdAt: 1_000,
            expiresAt,
            provenance: "source",
            freshness: "historical",
            references: ["walkway"],
          },
        ],
        references: [
          {
            id: `ref_walkway_${version}`,
            source: "knowledge",
            documentId: "walkway",
            version,
            contentHash: `sha256:hash_${version}`,
          },
        ],
        completeness: "complete" as const,
        issues: [],
        truncated: false,
      };
    },
  };
}

function surveyProvider(): CognitiveProvider {
  return {
    id: "survey_c",
    kind: "cognitive",
    scope: "general",
    async query() {
      return {
        entries: [
          {
            id: "walkway_estimate",
            type: "state",
            source: "cognitive",
            title: "Walkway estimate",
            content: C_CONTENT,
            createdAt: 3_000,
            expiresAt: 9_000,
            provenance: "inferred",
            freshness: "recent",
            synthetic: true,
            metadata: {
              assumptions: ["The walkway material is unknown"],
              confidence: 0.5,
            },
          },
        ],
        references: [],
        completeness: "partial" as const,
        issues: [
          {
            providerId: "survey_c",
            code: "partial_scope",
            retryable: false,
            message: "Only the visible span was estimated.",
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
      description: "Start one bounded work action.",
      tags: ["work"],
      toolNames: ["fixture__perform_work"],
      quickGuide:
        "fixture__perform_work starts one bounded work action. Accepted is not completion.",
      documents: [],
    },
    documents: [],
  };
}

function referenceAdapter(providers: KnowledgeProvider[]): GameAdapterPort {
  return {
    manifest: {
      adapterId: "adapter_s2",
      gameId: "game_s2",
      extensionVersion: "1.0.0",
      capabilities: [],
      eventTypes: [],
    },
    getResourceProviders: () => [...providers, surveyProvider()],
    getToolProviders: () => [],
  };
}

interface ReadEnvelope {
  artifactRef: string;
  contentHash: string;
  page: { offset: number; endOffset: number; content: string };
  nextCursor?: string;
  consumed?: boolean;
  pageRange?: { offset: number; endOffset: number };
}

interface MessageLike {
  role: string;
  toolCallId?: string;
  content?: string;
}

function findToolMessage(
  messages: ReadonlyArray<MessageLike>,
  callId: string
): MessageLike {
  const message = messages.find(
    (candidate) =>
      candidate.role === "tool" && candidate.toolCallId === callId
  );
  assert.ok(message !== undefined, `missing tool result ${callId}`);
  return message;
}

function toolContent(
  request: { messages: ReadonlyArray<MessageLike> },
  callId: string
): string {
  return findToolMessage(request.messages, callId).content ?? "";
}

function toolMessage(
  provider: FakeProvider,
  requestIndex: number,
  callId: string
) {
  return findToolMessage(
    provider.requests[requestIndex]?.messages ?? [],
    callId
  );
}

function toolNamesAt(provider: FakeProvider, requestIndex: number): string[] {
  return (provider.requests[requestIndex]?.tools ?? []).map(
    (tool) => tool.name
  );
}

function requestTextOf(provider: FakeProvider, requestIndex: number): string {
  return (provider.requests[requestIndex]?.messages ?? [])
    .map((message) => message.content ?? "")
    .join("\n");
}

function createTestProfiles(maxModelCalls: number) {
  return buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
    fast: {
      ...DEFAULT_FAST_REASONING_TEMPLATE,
      maxModelCalls,
      maxToolCalls: 24,
      context: {
        ...DEFAULT_FAST_REASONING_TEMPLATE.context,
        budget: {
          ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
          maxInputTokens: 64_000,
        },
      },
    },
  });
}

function createTestWorkspaceStore() {
  let nextId = 0;
  return createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++nextId}`,
  });
}

function completedEvent(
  executionId: string,
  summary: string
): ExternalExecutionEvent {
  return {
    eventId: "evt_work_completed",
    executionId,
    revision: 2,
    occurredAt: 2_000,
    type: "completed",
    summary,
    snapshot: {
      executionId,
      status: "completed",
      revision: 2,
      observedAt: 2_000,
      summary,
    },
  };
}

test("multi-source, multi-page, conflicting evidence survives analysis and re-read", async (t) => {
  const profiles = createTestProfiles(16);
  const workspaceStore = createTestWorkspaceStore();
  let sessionId = "";
  let workspaceId = "";
  let aRef = "";
  let aHash = "";
  let bRef = "";
  let bHash = "";
  let cRef = "";
  let cHash = "";
  let aPageOne: ReadEnvelope | undefined;
  let aPageTwo: ReadEnvelope | undefined;
  let bPage: ReadEnvelope | undefined;
  let cPage: ReadEnvelope | undefined;
  let reread: ReadEnvelope | undefined;
  const REQUEST_BEFORE_LOAD = 1;
  const REQUEST_AFTER_LOAD = 2;
  const REQUEST_AFTER_QUERY_A = 3;
  const REQUEST_AFTER_QUERY_B = 6;
  const REQUEST_AFTER_COMMIT = 11;
  const REQUEST_AFTER_WORKSPACE_UPDATE = 12;
  const REQUEST_AFTER_REREAD = 13;
  const FINAL_REQUEST = 14;
  const TOTAL_REQUESTS = 15;

  const readPage = (
    id: string,
    ref: string,
    hash: string,
    maxChars: number,
    cursor?: string
  ) =>
    toolResponse([
      {
        id,
        name: "context__read",
        arguments: {
          artifactRef: ref,
          contentHash: hash,
          maxChars,
          ...(cursor === undefined ? {} : { cursor }),
        },
      },
    ]);

  const commit = (
    id: string,
    expectedRevision: number,
    findings: Array<Record<string, unknown>>,
    reviewedRefs: Array<Record<string, unknown>>
  ) =>
    toolResponse([
      {
        id,
        name: "context__commit",
        arguments: {
          workspaceId,
          expectedRevision,
          summary: "Multi-source walkway analysis",
          findings,
          constraints: [],
          uncertainties: [
            "The survey is partial and covers only the visible span.",
          ],
          coverage: {
            reviewedRefs,
            omittedRefs: [],
            unresolved: ["Unexamined walkway sections"],
          },
          releaseCandidates: [aRef, bRef],
        },
      },
    ]);

  const evidence = (
    ref: string,
    hash: string,
    ranges: Array<{ offset: number; endOffset: number }>,
    freshness: "current" | "recent" | "historical" | "unknown"
  ) => ({ ref, contentHash: hash, ranges, freshness });

  const firstCommit = (id: string, expectedRevision: number) => {
    assert.ok(aPageOne !== undefined);
    assert.ok(aPageTwo !== undefined);
    assert.ok(bPage !== undefined);
    assert.ok(cPage !== undefined);
    const aEvidence = evidence(
      aRef,
      aHash,
      [
        { offset: aPageOne.page.offset, endOffset: aPageOne.page.endOffset },
        { offset: aPageTwo.page.offset, endOffset: aPageTwo.page.endOffset },
      ],
      "historical"
    );
    const bEvidence = evidence(
      bRef,
      bHash,
      [{ offset: bPage.page.offset, endOffset: bPage.page.endOffset }],
      "historical"
    );
    const cEvidence = evidence(
      cRef,
      cHash,
      [{ offset: cPage.page.offset, endOffset: cPage.page.endOffset }],
      "recent"
    );
    return commit(
      id,
      expectedRevision,
      [
        {
          id: "f_a",
          statement: "Document A v1 states the walkway is open.",
          kind: "extracted",
          evidenceRefs: [aEvidence],
          assumptions: ["The document version is fixed as stated."],
        },
        {
          id: "f_b",
          statement: "Document B v2 states the walkway is closed.",
          kind: "extracted",
          evidenceRefs: [bEvidence],
          assumptions: ["The document version is fixed as stated."],
        },
        {
          id: "f_c",
          statement: "The survey estimates the walkway is probably passable.",
          kind: "inferred",
          evidenceRefs: [cEvidence],
          assumptions: ["The walkway material is unknown"],
        },
      ],
      [aEvidence, bEvidence, cEvidence]
    );
  };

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
        id: "call_query_a",
        name: "resource__query",
        arguments: {
          source: "knowledge",
          query: "walkway rules",
          providerIds: ["manual_a"],
        },
      },
    ]),
    (request) => {
      const view = JSON.parse(toolContent(request, "call_query_a")) as {
        artifactRef: string;
        contentHash: string;
      };
      aRef = view.artifactRef;
      aHash = view.contentHash;
      return readPage("call_read_a1", aRef, aHash, 2_000);
    },
    (request) => {
      const page = JSON.parse(
        toolContent(request, "call_read_a1")
      ) as ReadEnvelope;
      aPageOne = page;
      assert.ok(
        page.nextCursor !== undefined,
        "document A must span more than one page"
      );
      return readPage(
        "call_read_a2",
        aRef,
        aHash,
        2_000,
        page.nextCursor
      );
    },
    (request) => {
      aPageTwo = JSON.parse(toolContent(request, "call_read_a2")) as ReadEnvelope;
      return toolResponse([
        {
          id: "call_query_b",
          name: "resource__query",
          arguments: {
            source: "knowledge",
            query: "walkway rules",
            providerIds: ["manual_b"],
          },
        },
      ]);
    },
    (request) => {
      const view = JSON.parse(toolContent(request, "call_query_b")) as {
        artifactRef: string;
        contentHash: string;
      };
      bRef = view.artifactRef;
      bHash = view.contentHash;
      return readPage("call_read_b", bRef, bHash, 4_000);
    },
    (request) => {
      bPage = JSON.parse(toolContent(request, "call_read_b")) as ReadEnvelope;
      return toolResponse([
        {
          id: "call_query_c",
          name: "resource__query",
          arguments: {
            source: "cognitive",
            query: "walkway estimate",
            providerIds: ["survey_c"],
          },
        },
      ]);
    },
    (request) => {
      const view = JSON.parse(toolContent(request, "call_query_c")) as {
        artifactRef: string;
        contentHash: string;
      };
      cRef = view.artifactRef;
      cHash = view.contentHash;
      return readPage("call_read_c", cRef, cHash, 4_000);
    },
    (request) => {
      cPage = JSON.parse(toolContent(request, "call_read_c")) as ReadEnvelope;
      return firstCommit("call_commit_stale", 99);
    },
    (request) => {
      const stale = JSON.parse(toolContent(request, "call_commit_stale")) as {
        status: string;
      };
      assert.equal(stale.status, "rejected");
      for (const callId of [
        "call_query_a",
        "call_query_b",
        "call_query_c",
      ]) {
        const view = JSON.parse(toolContent(request, callId)) as {
          presentation: string;
        };
        assert.equal(view.presentation, "reference", callId);
      }
      const expectedPages: Record<string, string | undefined> = {
        call_read_a1: aPageOne?.page.content,
        call_read_a2: aPageTwo?.page.content,
        call_read_b: bPage?.page.content,
        call_read_c: cPage?.page.content,
      };
      for (const [callId, expected] of Object.entries(expectedPages)) {
        const page = JSON.parse(toolContent(request, callId)) as ReadEnvelope;
        assert.equal(page.consumed, undefined, callId);
        assert.equal(page.page.content, expected, callId);
      }
      return firstCommit("call_commit_1", 1);
    },
    () =>
      toolResponse([
        {
          id: "call_conflict",
          name: "context__workspace",
          arguments: {
            operation: "update",
            workspaceId,
            expectedRevision: 2,
            addConflicts: [
              "Document A v1 says the walkway is open; document B v2 says it is closed for repairs.",
            ],
          },
        },
      ]),
    () => readPage("call_reread_a1", aRef, aHash, 2_000),
    async (request) => {
      reread = JSON.parse(
        toolContent(request, "call_reread_a1")
      ) as ReadEnvelope;
      const beforeSecondCommit = await workspaceStore.get(
        sessionId,
        workspaceId
      );
      assert.equal(beforeSecondCommit?.revision, 3);
      assert.ok(aPageOne !== undefined);
      assert.ok(aPageTwo !== undefined);
      assert.ok(bPage !== undefined);
      assert.ok(cPage !== undefined);
      const rereadEvidence = evidence(
        aRef,
        aHash,
        [{ offset: reread.page.offset, endOffset: reread.page.endOffset }],
        "historical"
      );
      return commit(
        "call_commit_2",
        3,
        [
          {
            id: "f_re",
            statement: "Re-reading document A confirms the v1 rule is present.",
            kind: "extracted",
            evidenceRefs: [rereadEvidence],
            assumptions: ["The re-read page matches the stored artifact."],
          },
        ],
        [
          evidence(
            aRef,
            aHash,
            [
              {
                offset: aPageOne.page.offset,
                endOffset: aPageOne.page.endOffset,
              },
              {
                offset: aPageTwo.page.offset,
                endOffset: aPageTwo.page.endOffset,
              },
            ],
            "historical"
          ),
          rereadEvidence,
          evidence(
            bRef,
            bHash,
            [{ offset: bPage.page.offset, endOffset: bPage.page.endOffset }],
            "historical"
          ),
          evidence(
            cRef,
            cHash,
            [{ offset: cPage.page.offset, endOffset: cPage.page.endOffset }],
            "recent"
          ),
        ]
      );
    },
    textResponse("done"),
  ]);

  const harness = await createRuntimeHarness(provider, profiles, {
    adapter: {
      adapter: referenceAdapter([
        knowledgeProvider("manual_a", "1", A_CONTENT, 5_000),
        knowledgeProvider("manual_b", "2", B_CONTENT, 9_000),
      ]),
      binding: adapterBinding,
      principalKey: "user_s2",
    },
    tools: {
      accessPolicy: {
        async check({ tool }) {
          return ["system_tools__discover", "system_tools__load"].includes(
            tool.name
          ) ||
            ["resource__query", "context__read", "context__commit", "context__workspace"].includes(
              tool.name
            )
            ? { allowed: true as const }
            : {
                allowed: false as const,
                code: "permission_denied" as const,
                reason: "S2 fixture tools only",
              };
        },
      },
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
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({ worldSessionId: "world_s2" });
  sessionId = session.id;
  const workspace = await workspaceStore.create({
    sessionId: session.id,
    summary: "Walkway investigation",
  });
  workspaceId = workspace.workspaceId;

  const result = await runtime.run({
    trigger: { type: "user_input", content: "investigate the walkway" },
  });
  assert.equal(result.status, "completed", result.endReason);
  assert.equal(result.endReason, "final_response");
  assert.equal(provider.requests.length, TOTAL_REQUESTS);

  assert.equal(
    toolNamesAt(provider, REQUEST_BEFORE_LOAD).includes("resource__query"),
    false,
    "resource tools are hidden before load"
  );
  assert.equal(
    toolNamesAt(provider, REQUEST_AFTER_LOAD).includes("resource__query"),
    true,
    "load applies to the next Model Call"
  );
  assert.equal(toolNamesAt(provider, REQUEST_AFTER_LOAD).includes("resource__read"), true);
  const afterQueryA = JSON.parse(
    toolMessage(provider, REQUEST_AFTER_QUERY_A, "call_query_a").content ?? "{}"
  ) as { presentation: string };
  assert.equal(afterQueryA.presentation, "reference", "A query is projected");
  const afterQueryB = JSON.parse(
    toolMessage(provider, REQUEST_AFTER_QUERY_B, "call_query_b").content ?? "{}"
  ) as { presentation: string };
  assert.equal(afterQueryB.presentation, "reference", "B query is projected");
  for (const [callId, beforeIndex] of [
    ["call_query_a", REQUEST_AFTER_QUERY_A],
    ["call_query_b", REQUEST_AFTER_QUERY_B],
  ] as const) {
    assert.equal(
      toolMessage(provider, REQUEST_AFTER_COMMIT, callId).content,
      toolMessage(provider, beforeIndex, callId).content,
      `${callId} history bytes are unchanged by the workspace commit`
    );
  }
  for (const callId of ["call_query_a", "call_query_b"]) {
    const full = toolMessage(provider, REQUEST_AFTER_COMMIT, callId).content ?? "";
    const view = JSON.parse(full) as { presentation: string };
    // C4: A and B were first projected before the commit. Their reference
    // decisions stay frozen so the commit cannot rewrite the cached history;
    // the retained findings still reach the Agent through the workspace
    // overview in the tail.
    assert.equal(view.presentation, "reference", callId);
    assert.equal(full.includes(A_CONTENT), false, `${callId} hides A body`);
    assert.equal(full.includes(B_CONTENT), false, `${callId} hides B body`);
    assert.equal(full.includes(C_CONTENT), false, `${callId} hides C body`);
  }
  const partialC = toolMessage(provider, REQUEST_AFTER_COMMIT, "call_query_c").content ?? "";
  const partialView = JSON.parse(partialC) as { presentation: string };
  assert.equal(partialView.presentation, "reference");
  assert.equal(partialC.includes(C_CONTENT), false);

  const requestsContaining = (marker: string): number[] =>
    provider.requests.flatMap((request, index) =>
      request.messages.some(
        (message) =>
          typeof message.content === "string" &&
          message.content.includes(marker)
      )
        ? [index]
        : []
    );
  for (const marker of ["A_RULE_END", "B_RULE_END", "C_ESTIMATE_END"]) {
    const seen = requestsContaining(marker);
    assert.ok(seen.length > 0, `${marker} is presented at least once`);
    assert.equal(seen.includes(REQUEST_AFTER_COMMIT), false, `${marker} is consumed after commit`);
    assert.equal(seen.includes(REQUEST_AFTER_WORKSPACE_UPDATE), false, `${marker} is consumed after commit`);
    assert.equal(seen.includes(FINAL_REQUEST), false, `${marker} is consumed after commit`);
  }

  for (const marker of ["B_RULE_END", "C_ESTIMATE_END"]) {
    assert.equal(
      requestsContaining(marker).includes(REQUEST_AFTER_REREAD),
      false,
      `${marker} stays consumed when a new read arrives`
    );
  }
  for (const callId of ["call_query_a", "call_query_b"]) {
    const view = JSON.parse(
      toolMessage(provider, REQUEST_AFTER_REREAD, callId).content ?? "{}"
    ) as { presentation: string };
    assert.equal(view.presentation, "reference", callId);
  }
  const rereadRequest = provider.requests[REQUEST_AFTER_REREAD];
  const rereadResult = findToolMessage(
    rereadRequest.messages,
    "call_reread_a1"
  );
  assert.ok(rereadResult.content?.includes(A_CONTENT));
  const finalRequest = provider.requests[FINAL_REQUEST];
  const consumedReread = findToolMessage(
    finalRequest.messages,
    "call_reread_a1"
  );
  const consumedView = JSON.parse(
    consumedReread.content ?? "{}"
  ) as { consumed?: boolean; pageRange?: { offset: number; endOffset: number } };
  assert.equal(consumedView.consumed, true);
  assert.deepEqual(consumedView.pageRange, {
    offset: reread?.page.offset,
    endOffset: reread?.page.endOffset,
  });
  assert.equal(consumedReread.content?.includes(A_CONTENT), false);
  assert.match(
    requestTextOf(provider, FINAL_REQUEST),
    /Conflicts: 1/
  );

  const transcript = await harness.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const transcriptContent = (callId: string): string =>
    transcript.find((entry) => entry.message.toolCallId === callId)?.message
      .content ?? "";
  const rawA = transcriptContent("call_query_a");
  const rawB = transcriptContent("call_query_b");
  const rawC = transcriptContent("call_query_c");
  assert.ok(rawA.includes(A_CONTENT));
  assert.ok(rawB.includes(B_CONTENT));
  assert.ok(rawC.includes(C_CONTENT));
  assert.equal(rawA.length, A_ARTIFACT_LENGTH);
  assert.equal(rawA, `${aPageOne?.page.content}${aPageTwo?.page.content}`);
  assert.equal(rawB, bPage?.page.content);
  assert.equal(rawC, cPage?.page.content);
  const parsedA = JSON.parse(rawA) as {
    entries: Array<{
      id: string;
      sourceId?: string;
      sourceVersion?: string;
      expiresAt?: number;
      ref: { providerId: string; documentId: string };
      metadata: { resourceProviderId?: string };
    }>;
    references: Array<{
      ref?: { providerId: string; documentId: string; version?: string };
    }>;
  };
  const parsedB = JSON.parse(rawB) as typeof parsedA;
  assert.notEqual(parsedA.entries[0]?.id, parsedB.entries[0]?.id);
  assert.notEqual(parsedA.entries[0]?.sourceId, parsedB.entries[0]?.sourceId);
  assert.equal(parsedA.entries[0]?.metadata.resourceProviderId, "manual_a");
  assert.equal(parsedB.entries[0]?.metadata.resourceProviderId, "manual_b");
  assert.equal(parsedA.entries[0]?.ref.documentId, "walkway");
  assert.equal(parsedB.entries[0]?.ref.documentId, "walkway");
  assert.equal(parsedA.entries[0]?.sourceVersion, "1");
  assert.equal(parsedB.entries[0]?.sourceVersion, "2");
  assert.equal(parsedA.entries[0]?.expiresAt, 5_000);
  assert.equal(parsedB.entries[0]?.expiresAt, 9_000);
  assert.equal(parsedA.references[0]?.ref?.documentId, "walkway");
  assert.equal(parsedA.references[0]?.ref?.version, "1");
  assert.equal(parsedB.references[0]?.ref?.version, "2");
  const parsedC = JSON.parse(rawC) as {
    completeness: string;
    issues: Array<{ message: string }>;
    entries: Array<{
      type: string;
      source: string;
      provenance: string;
      expiresAt?: number;
      metadata: {
        resourceProviderId?: string;
        assumptions: string[];
      };
    }>;
  };
  assert.equal(parsedC.completeness, "partial");
  assert.equal(parsedC.issues[0]?.message, "Only the visible span was estimated.");
  assert.equal(parsedC.entries[0]?.provenance, "inferred");
  assert.equal(parsedC.entries[0]?.type, "state");
  assert.equal(parsedC.entries[0]?.source, "cognitive");
  assert.equal(parsedC.entries[0]?.expiresAt, 9_000);
  assert.equal(parsedC.entries[0]?.metadata.resourceProviderId, "survey_c");
  assert.deepEqual(parsedC.entries[0]?.metadata.assumptions, [
    "The walkway material is unknown",
  ]);

  const active = await workspaceStore.get(session.id, workspace.workspaceId);
  assert.equal(active?.revision, 4);
  assert.deepEqual(
    active?.findings.map((finding) => finding.id),
    ["f_a", "f_b", "f_c", "f_re"]
  );
  assert.equal(active?.conflicts.length, 1);
  assert.equal(active?.findings[2]?.kind, "inferred");
  assert.deepEqual(active?.findings[2]?.assumptions, [
    "The walkway material is unknown",
  ]);
  assert.deepEqual(active?.findings[0]?.evidence?.[0]?.ranges, [
    { offset: aPageOne?.page.offset, endOffset: aPageOne?.page.endOffset },
    { offset: aPageTwo?.page.offset, endOffset: aPageTwo?.page.endOffset },
  ]);
  assert.equal(active?.findings[0]?.evidence?.[0]?.contentHash, aHash);
  assert.equal(active?.findings[0]?.evidence?.[0]?.freshness, "historical");
  assert.deepEqual(active?.findings[0]?.assumptions, [
    "The document version is fixed as stated.",
  ]);
  assert.deepEqual(active?.findings[1]?.evidence?.[0]?.ranges, [
    { offset: bPage?.page.offset, endOffset: bPage?.page.endOffset },
  ]);
  assert.equal(active?.findings[1]?.evidence?.[0]?.contentHash, bHash);
  assert.equal(active?.findings[1]?.evidence?.[0]?.freshness, "historical");
  assert.deepEqual(active?.findings[1]?.assumptions, [
    "The document version is fixed as stated.",
  ]);
  assert.deepEqual(active?.findings[2]?.evidence?.[0]?.ranges, [
    { offset: cPage?.page.offset, endOffset: cPage?.page.endOffset },
  ]);
  assert.equal(active?.findings[2]?.evidence?.[0]?.contentHash, cHash);
  assert.equal(active?.findings[2]?.evidence?.[0]?.freshness, "recent");
  assert.deepEqual(active?.findings[3]?.evidence?.[0]?.ranges, [
    { offset: reread?.page.offset, endOffset: reread?.page.endOffset },
  ]);
  assert.equal(active?.findings[3]?.evidence?.[0]?.contentHash, aHash);
  assert.equal(active?.findings[3]?.evidence?.[0]?.freshness, "historical");
  assert.deepEqual(active?.findings[3]?.assumptions, [
    "The re-read page matches the stored artifact.",
  ]);
  await runtime.closeSession(session.id);
});

test("resource evidence feeds an authorized behavior and its terminal feedback", async (t) => {
  const profiles = createTestProfiles(12);
  const workspaceStore = createTestWorkspaceStore();
  let workspaceId = "";
  let artifactRef = "";
  let contentHash = "";
  let executionId = "";
  const REQUEST_WORK_VISIBLE = 7;
  const REQUEST_FEEDBACK = 8;
  const TOTAL_REQUESTS = 10;
  const execution = createFakePort();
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
        id: "call_load_resource",
        name: "system_tools__load",
        arguments: { packageId: "resource-access" },
      },
    ]),
    toolResponse([
      {
        id: "call_query",
        name: "resource__query",
        arguments: {
          source: "knowledge",
          query: "walkway rules",
          providerIds: ["manual_a"],
        },
      },
    ]),
    (request) => {
      const view = JSON.parse(toolContent(request, "call_query")) as {
        artifactRef: string;
        contentHash: string;
      };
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
      const page = JSON.parse(toolContent(request, "call_read")) as {
        page: { endOffset: number };
      };
      const evidence = {
        ref: artifactRef,
        contentHash,
        ranges: [{ offset: 0, endOffset: page.page.endOffset }],
        freshness: "historical" as const,
      };
      return toolResponse([
        {
          id: "call_commit",
          name: "context__commit",
          arguments: {
            workspaceId,
            expectedRevision: 1,
            summary: "Evidence before action",
            findings: [
              {
                id: "f_read_before_acting",
                statement: "The walkway rule was read before acting.",
                kind: "extracted",
                evidenceRefs: [evidence],
              },
            ],
            constraints: [],
            uncertainties: [],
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
    toolResponse([
      {
        id: "call_discover_work",
        name: "system_tools__discover",
        arguments: { query: "fixture__perform_work" },
      },
    ]),
    toolResponse([
      {
        id: "call_load_work",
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
            expectedRevision: 2,
            addConflicts: [
              `Execution ${executionId} completed, but no goal outcome was observed.`,
            ],
            addUncertainties: [
              `Execution ${executionId} completed without goal evidence.`,
            ],
          },
        },
      ]),
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    adapter: {
      adapter: referenceAdapter([
        knowledgeProvider("manual_a", "1", A_CONTENT, 5_000),
      ]),
      binding: adapterBinding,
      principalKey: "user_s2",
    },
    tools: {
      accessPolicy: {
        async check({ tool }) {
          return [
            "system_tools__discover",
            "system_tools__load",
            "resource__query",
            "context__read",
            "context__commit",
            "context__workspace",
            "fixture__perform_work",
          ].includes(tool.name)
            ? { allowed: true as const }
            : {
                allowed: false as const,
                code: "permission_denied" as const,
                reason: "full-chain fixture tools only",
              };
        },
      },
    },
    toolPackages: {
      mode: "progressive",
      packages: [...createReferenceToolPackages(), workPackage()],
      preloadedPackageIds: ["context-management"],
      limits: { maxSchemaTokens: 24_000 },
    },
    contextState: {
      enabled: true,
      workspace: { store: workspaceStore },
      projection: { minProjectedChars: 100 },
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
  const session = await runtime.createSession({ worldSessionId: "world_s2" });
  const workspace = await workspaceStore.create({
    sessionId: session.id,
    summary: "Evidence before action",
  });
  workspaceId = workspace.workspaceId;

  const first = await runtime.run({
    trigger: { type: "user_input", content: "read evidence then act" },
  });
  assert.equal(first.status, "completed", first.endReason);
  assert.equal(first.endReason, "external_handoff");
  assert.equal(provider.requests.length, REQUEST_FEEDBACK);
  assert.equal(execution.starts.length, 1);
  executionId = execution.starts[0]?.executionId ?? "";
  assert.notEqual(executionId, "");
  assert.equal(execution.starts[0]?.capability, "fixture__perform_work");
  const afterAction = await workspaceStore.get(
    session.id,
    workspace.workspaceId
  );
  assert.equal(afterAction?.revision, 2);
  assert.deepEqual(
    afterAction?.findings.map((finding) => finding.id),
    ["f_read_before_acting"]
  );
  assert.equal(toolNamesAt(provider, REQUEST_WORK_VISIBLE - 1).includes("fixture__perform_work"), false);
  assert.equal(toolNamesAt(provider, REQUEST_WORK_VISIBLE).includes("fixture__perform_work"), true);

  execution.emit(completedEvent(executionId, "fixture work completed"));
  await waitFor(
    async () =>
      (await workspaceStore.get(session.id, workspace.workspaceId))
        ?.revision === 3,
    "feedback workspace update"
  );
  await waitFor(
    async () =>
      (await runtime.getSessionStatus(session.id)).activeRun === undefined,
    "feedback Run finalized"
  );
  assert.equal(provider.requests.length, TOTAL_REQUESTS);
  const feedbackText = requestTextOf(provider, REQUEST_FEEDBACK);
  assert.ok(feedbackText.includes(executionId));
  assert.ok(feedbackText.includes("fixture work completed"));
  // C3: disclosure is monotonic for the Session lifetime. Packages loaded in
  // the first Run stay visible in the notice Run; loading is not a grant, and
  // the access policy still gates every call.
  assert.equal(toolNamesAt(provider, REQUEST_FEEDBACK).includes("fixture__perform_work"), true);
  assert.equal(toolNamesAt(provider, REQUEST_FEEDBACK).includes("resource__query"), true);
  assert.equal(toolNamesAt(provider, REQUEST_FEEDBACK).includes("resource__read"), true);
  for (const toolName of [
    "context__workspace",
    "context__read",
    "context__commit",
  ]) {
    assert.equal(
      toolNamesAt(provider, REQUEST_FEEDBACK).includes(toolName),
      true,
      toolName
    );
  }
  const reflected = await workspaceStore.get(
    session.id,
    workspace.workspaceId
  );
  assert.equal(reflected?.revision, 3);
  assert.equal(reflected?.conflicts.length, 1);
  assert.ok(reflected?.conflicts[0]?.includes(executionId));
  assert.ok(reflected?.uncertainties[0]?.includes(executionId));
  assert.equal(execution.starts.length, 1);
  const runsBeforeDuplicate = await harness.storage.read((stores) =>
    stores.sessions.listRuns(session.id)
  );
  assert.equal(runsBeforeDuplicate.length, 2);

  execution.emit(completedEvent(executionId, "fixture work completed"));
  assert.equal(await runtime.deliverPendingNotices(session.id), 0);
  assert.equal(execution.starts.length, 1);
  assert.equal(provider.requests.length, TOTAL_REQUESTS);
  assert.equal(
    (await workspaceStore.get(session.id, workspace.workspaceId))?.revision,
    3
  );
  const runsAfterDuplicate = await harness.storage.read((stores) =>
    stores.sessions.listRuns(session.id)
  );
  assert.equal(runsAfterDuplicate.length, 2);
  await runtime.closeSession(session.id);
});

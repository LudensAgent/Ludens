import assert from "node:assert/strict";
import test from "node:test";

import {
  snapshotRenderedRuntimeTail,
} from "@ludensagent/core/context/assembler.ts";
import {
  renderProjectedToolContent,
  validateProjectionPlan,
} from "@ludensagent/core/context/projection.ts";
import type { ContextEntry, ContextProjectionPlan } from "@ludensagent/core/context/types.ts";
import {
  CONTEXT_ARTIFACT_PREFIX,
  createAgendaStore,
  createAgendaTools,
  createContextArtifactAccess,
  createContextManagementPackage,
  createContextStateTools,
  createDistillationTool,
  createProjectionVerifier,
  createWorkspaceTools,
  DEFAULT_WORKING_CONTEXT_LIMITS,
} from "@ludensagent/core/context-state/index.ts";
import {
  contentHashOf,
  encodeArtifactId,
} from "@ludensagent/core/context-state/artifact-access.ts";
import { createMemoryTools } from "@ludensagent/core/extensions/memory-tools.ts";
import { createResourceTools } from "@ludensagent/core/extensions/resource-tools.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import { createToolHandleStore } from "@ludensagent/core/extensions/tool-projection.ts";
import { buildProjectionPlan } from "@ludensagent/core/runtime/projection-plan.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory";
import { resourceView, TEST_LIMITS } from "../extensions/resource-helpers.ts";
import {
  assistantToolCall,
  createClock,
  createInMemoryHarness,
  toolResultMessage,
  userMessage,
} from "../session/helpers.ts";
import { testContext } from "../tools/helpers.ts";
import { createTestStore, publishOf } from "./workspace-test-helpers.ts";

const LARGE_BODY = "artifact-evidence-line-0123456789\n".repeat(60);

async function seedLargeToolMessage(
  manager: Awaited<ReturnType<typeof createInMemoryHarness>>["manager"],
  content: string,
  options: { messageId?: string; callId?: string; sessionId?: string } = {}
) {
  const session =
    options.sessionId === undefined
      ? await manager.create(`world_b4_${Math.random().toString(36).slice(2)}`)
      : (await manager.get(options.sessionId))!;
  const callId = options.callId ?? "call_big";
  const messageId = options.messageId ?? "msg_big";
  if (options.sessionId === undefined) {
    await manager.appendMessages(session.id, [
      userMessage("msg_u", session.id),
    ]);
  }
  const appended = await manager.appendMessages(session.id, [
    assistantToolCall(`${callId}_a`, callId, session.id),
    toolResultMessage(messageId, callId, session.id, {
      content,
      metadata: {
        sessionId: session.id,
        toolName: "world__inspect",
        toolResultStatus: "completed",
      },
    }),
  ]);
  const contentHash = contentHashOf(content);
  const canonicalRef = encodeArtifactId(session.id, messageId, contentHash);
  return {
    sessionId: session.id,
    messageId,
    callId,
    sequence: appended.firstSequence + 1,
    content,
    contentHash,
    canonicalRef,
  };
}

test("short art_N handles work end-to-end across projection, context__read, and context__commit while isolating sessions", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);

  const first = await seedLargeToolMessage(harness.manager, LARGE_BODY, {
    messageId: "msg_tool_1",
    callId: "call_1",
  });
  const second = await seedLargeToolMessage(harness.manager, `${LARGE_BODY}extra`, {
    sessionId: first.sessionId,
    messageId: "msg_tool_2",
    callId: "call_2",
  });
  const foreign = await seedLargeToolMessage(harness.manager, LARGE_BODY, {
    messageId: "msg_tool_other",
    callId: "call_other",
  });

  const access = createContextArtifactAccess({
    sessions: harness.manager,
    clock: createClock(),
    limits: { minArtifactChars: 0, maxArtifacts: 2 },
  });

  // Projection plan emits stable art_N handles while preserving canonical artifactRef for verification.
  const plan1 = await buildProjectionPlan(
    {
      sessions: harness.manager,
      artifactAccess: access,
      options: { minProjectedChars: 200, maxEntries: 16 },
    },
    first.sessionId
  );
  assert.ok(plan1 !== undefined);
  validateProjectionPlan(plan1);

  const entry1 = plan1.entries.find((entry) => entry.sourceMessageId === first.messageId);
  const entry2 = plan1.entries.find((entry) => entry.sourceMessageId === second.messageId);
  assert.ok(entry1 !== undefined && entry2 !== undefined);
  assert.equal(entry1.artifactRef, first.canonicalRef);
  assert.equal(entry2.artifactRef, second.canonicalRef);
  assert.match(entry1.artifactHandle ?? "", /^art_[1-9]\d*$/);
  assert.match(entry2.artifactHandle ?? "", /^art_[1-9]\d*$/);
  assert.notEqual(entry1.artifactHandle, entry2.artifactHandle);

  // Repeated projection plan returns identical handles (KV-Cache prefix stability).
  const plan2 = await buildProjectionPlan(
    {
      sessions: harness.manager,
      artifactAccess: access,
      options: { minProjectedChars: 200, maxEntries: 16 },
    },
    first.sessionId
  );
  assert.equal(
    plan2?.entries.find((entry) => entry.sourceMessageId === first.messageId)?.artifactHandle,
    entry1.artifactHandle
  );

  // Projection verifier accepts matching handles and rejects forged handles.
  const verifier = createProjectionVerifier({ access });
  const receipt = await verifier.verify({ sessionId: first.sessionId, plan: plan1 });
  assert.equal(receipt.entries.length, plan1.entries.length);
  const forgedPlan: ContextProjectionPlan = {
    ...plan1,
    entries: plan1.entries.map((entry) =>
      entry.sourceMessageId === first.messageId
        ? { ...entry, artifactHandle: entry2.artifactHandle }
        : entry
    ),
  };
  await assert.rejects(
    verifier.verify({ sessionId: first.sessionId, plan: forgedPlan }),
    /artifactHandle does not resolve/
  );

  // validateProjectionPlan rejects malformed artifactHandle values.
  for (const badHandle of ["", "art_0", "art_-1", "doc_1", 42]) {
    assert.throws(
      () =>
        validateProjectionPlan({
          ...plan1,
          entries: [{ ...entry1, artifactHandle: badHandle as never }],
        }),
      /artifactHandle is invalid/,
      `bad artifactHandle: ${String(badHandle)}`
    );
  }

  // Rendered projected message shows short art_N handle instead of verbose base64 (both reference and distilled).
  const entries = await harness.manager.getTranscriptEntries(first.sessionId);
  const firstMsg = entries.find((e) => e.message.id === first.messageId)!.message;
  const rendered = JSON.parse(renderProjectedToolContent(entry1, firstMsg)) as {
    artifactRef: string;
    readWith: string;
  };
  assert.equal(rendered.artifactRef, entry1.artifactHandle);
  assert.equal(rendered.readWith, "context__read");
  const renderedDistilled = JSON.parse(
    renderProjectedToolContent(
      {
        ...entry1,
        presentation: "distilled",
        workspaceId: "ws_1",
        workspaceRevision: 1,
        findings: [
          {
            id: "f1",
            statement: "fact",
            kind: "extracted",
            evidenceRefs: [first.canonicalRef],
          },
        ],
        constraints: [],
        uncertainties: [],
      },
      firstMsg
    )
  ) as { artifactRef: string; presentation: string };
  assert.equal(renderedDistilled.presentation, "distilled");
  assert.equal(renderedDistilled.artifactRef, entry1.artifactHandle);

  // context__read accepts art_N handle, renders short handle to the model, shares verified page cache with canonical ref, and keeps canonical metadata.artifactId.
  const [readTool] = createContextStateTools({ access });
  const readByHandle = await readTool!.handler(
    { artifactRef: entry1.artifactHandle },
    { ...testContext(), sessionId: first.sessionId, toolCallId: "call_read_handle" }
  );
  assert.equal(readByHandle.status, "completed", readByHandle.content);
  assert.equal(readByHandle.metadata?.artifactId, first.canonicalRef);
  const pageByHandle = JSON.parse(readByHandle.content) as {
    artifactRef: string;
    artifactHandle?: string;
    page: { content: string; offset: number; endOffset: number };
    cacheHit?: boolean;
  };
  assert.equal(pageByHandle.artifactRef, entry1.artifactHandle);
  assert.equal(pageByHandle.artifactHandle, undefined);
  assert.equal(pageByHandle.page.content, LARGE_BODY);
  assert.equal(pageByHandle.cacheHit, false);

  // Direct access.read preserves canonical artifactRef alongside optional artifactHandle.
  const directPage = await access.read(
    { artifactRef: entry1.artifactHandle! },
    { sessionId: first.sessionId }
  );
  assert.equal(directPage.artifactRef, first.canonicalRef);
  assert.equal(directPage.artifactHandle, entry1.artifactHandle);
  assert.equal(directPage.cacheHit, true);

  const readByCanonical = await readTool!.handler(
    { artifactRef: first.canonicalRef },
    { ...testContext(), sessionId: first.sessionId, toolCallId: "call_read_canonical" }
  );
  assert.equal(readByCanonical.status, "completed");
  assert.equal(
    (JSON.parse(readByCanonical.content) as { cacheHit?: boolean }).cacheHit,
    true,
    "short handle and canonical ref share verified page cache"
  );

  // Cross-session isolation: Session A's art_N fails closed in Session B.
  const crossSessionRead = await readTool!.handler(
    { artifactRef: entry1.artifactHandle },
    { ...testContext(), sessionId: foreign.sessionId, toolCallId: "call_cross" }
  );
  assert.equal(crossSessionRead.status, "failed");
  assert.equal(crossSessionRead.metadata?.errorCode, "artifact_not_found");

  // Projecting a foreign session's canonical ref fails closed with access_denied.
  assert.throws(
    () => access.projectHandle?.(first.canonicalRef, { sessionId: foreign.sessionId }),
    /does not belong to the current Session/
  );

  // Cross-kind handle diagnostics in context__read.
  for (const [label, badRef, expectedPattern] of [
    ["document handle", "doc_7", /resource__read/],
    ["skill handle", "sk_3", /skill__execute/],
    ["cursor handle", "cur_2", /pagination cursor/],
    ["unknown artifact handle", "art_999", /unknown or expired context artifact handle/i],
  ] as const) {
    const res = await readTool!.handler(
      { artifactRef: badRef },
      { ...testContext(), sessionId: first.sessionId, toolCallId: `call_${label}` }
    );
    assert.equal(res.status, "failed", label);
    assert.match(res.content, expectedPattern, `${label}: ${res.content}`);
  }

  // Persist the context__read page message into Transcript and verify context__commit accepts art_N handles.
  await harness.manager.appendMessages(first.sessionId, [
    assistantToolCall("msg_read_a", "call_read_handle", first.sessionId),
    toolResultMessage("msg_read_1", "call_read_handle", first.sessionId, {
      content: readByHandle.content,
      metadata: {
        sessionId: first.sessionId,
        toolResultStatus: "completed",
        ...readByHandle.metadata,
      },
    }),
  ]);
  const { store } = createTestStore();
  const ws = await store.create({ sessionId: first.sessionId });
  const [commitTool] = createDistillationTool({
    store,
    access,
    sessions: harness.manager,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
  });
  const commitRes = await commitTool!.handler(
    {
      workspaceId: ws.workspaceId,
      expectedRevision: 1,
      summary: "Verified via short handle",
      findings: [
        {
          id: "f1",
          statement: "Observed artifact evidence",
          kind: "extracted",
          evidenceRefs: [
            {
              ref: entry1.artifactHandle,
              contentHash: first.contentHash,
              ranges: [{ offset: 0, endOffset: Array.from(LARGE_BODY).length }],
            },
          ],
        },
      ],
      constraints: [
        { text: "Bounded fact", evidenceRefs: [{ ref: entry1.artifactHandle }] },
      ],
      uncertainties: [],
      coverage: {
        reviewedRefs: [
          {
            ref: entry1.artifactHandle,
            contentHash: first.contentHash,
            ranges: [{ offset: 0, endOffset: Array.from(LARGE_BODY).length }],
          },
        ],
        omittedRefs: [entry2.artifactHandle],
        unresolved: [],
      },
      releaseCandidates: [entry1.artifactHandle],
    },
    { ...testContext(), sessionId: first.sessionId, toolCallId: "call_commit_short" }
  );
  assert.equal(commitRes.status, "completed", commitRes.content);
  const published = await publishOf(store, first.sessionId, ws.workspaceId, "call_commit_short");
  assert.deepEqual(published.findings[0]?.evidenceRefs, [first.canonicalRef]);
  assert.deepEqual(published.releaseCandidates, [first.canonicalRef]);

  // Unknown art_N in context__commit fails closed instead of silently becoming an unverified external ref.
  const badCommit = await commitTool!.handler(
    {
      workspaceId: ws.workspaceId,
      expectedRevision: published.revision,
      summary: "Unknown handle",
      findings: [
        {
          id: "f2",
          statement: "Bad",
          kind: "extracted",
          evidenceRefs: [{ ref: "art_999" }],
        },
      ],
      constraints: [],
      uncertainties: [],
      coverage: { reviewedRefs: [], omittedRefs: [], unresolved: [] },
    },
    { ...testContext(), sessionId: first.sessionId, toolCallId: "call_commit_unknown" }
  );
  assert.equal(badCommit.status, "failed");
  assert.equal(badCommit.metadata?.errorCode, "unread_evidence");

  // Unknown art_N in releaseCandidates fails closed with release_not_eligible.
  const badReleaseCommit = await commitTool!.handler(
    {
      workspaceId: ws.workspaceId,
      expectedRevision: published.revision,
      summary: "Unknown release handle",
      findings: [
        {
          id: "f3",
          statement: "Ok",
          kind: "extracted",
          evidenceRefs: [{ ref: entry1.artifactHandle }],
        },
      ],
      constraints: [],
      uncertainties: [],
      coverage: { reviewedRefs: [], omittedRefs: ["art_999"], unresolved: [] },
      releaseCandidates: ["art_999"],
    },
    { ...testContext(), sessionId: first.sessionId, toolCallId: "call_commit_bad_rel" }
  );
  assert.equal(badReleaseCommit.status, "failed");
  assert.equal(badReleaseCommit.metadata?.errorCode, "release_not_eligible");

  // resolveHandle passes canonical refs through and returns undefined for unrelated strings.
  assert.equal(
    access.resolveHandle?.(first.canonicalRef, { sessionId: first.sessionId }),
    first.canonicalRef
  );
  assert.equal(
    access.resolveHandle?.("not-a-ref", { sessionId: first.sessionId }),
    undefined
  );
  assert.equal(
    access.resolveHandle?.("", { sessionId: first.sessionId }),
    undefined
  );
  assert.throws(
    () => access.projectHandle?.("", { sessionId: first.sessionId }),
    /artifactRef is invalid/
  );

  // Bounding handle session tables: exceeding 64 sessions evicts the oldest session table cleanly.
  const boundedAccess = createContextArtifactAccess({
    sessions: harness.manager,
    clock: createClock(),
  });
  const firstSessionRef = encodeArtifactId(
    "ses_evict_0",
    "msg_0",
    contentHashOf("body-0")
  );
  assert.equal(
    boundedAccess.projectHandle?.(firstSessionRef, { sessionId: "ses_evict_0" }),
    "art_1"
  );
  for (let i = 1; i <= 64; i += 1) {
    const sid = `ses_evict_${i}`;
    const ref = encodeArtifactId(sid, `msg_${i}`, contentHashOf(`body-${i}`));
    assert.equal(boundedAccess.projectHandle?.(ref, { sessionId: sid }), "art_1");
  }
  assert.equal(
    boundedAccess.resolveHandle?.("art_1", { sessionId: "ses_evict_0" }),
    undefined
  );
  assert.equal(
    boundedAccess.resolveHandle?.("art_1", { sessionId: "ses_evict_64" }),
    encodeArtifactId("ses_evict_64", "msg_64", contentHashOf("body-64"))
  );

  // Eviction under maxArtifacts=2 evicts oldest handle, never reuses its ID,
  // and does not leak the evicted handle on a verified pageCache hit.
  await access.read(
    { artifactRef: entry2.artifactHandle! },
    { sessionId: first.sessionId }
  );
  // Refresh entry1 so entry2 is strictly the LRU handle to be evicted next.
  access.resolveHandle?.(entry1.artifactHandle!, { sessionId: first.sessionId });
  const third = await seedLargeToolMessage(harness.manager, `${LARGE_BODY}third`, {
    sessionId: first.sessionId,
    messageId: "msg_tool_3",
    callId: "call_3",
  });
  const handle3 = access.projectHandle?.(third.canonicalRef, { sessionId: first.sessionId });
  assert.equal(handle3, "art_3");
  assert.equal(
    access.resolveHandle?.(entry2.artifactHandle!, { sessionId: first.sessionId }),
    undefined
  );
  const evictedRead = await readTool!.handler(
    { artifactRef: entry2.artifactHandle },
    { ...testContext(), sessionId: first.sessionId, toolCallId: "call_evicted" }
  );
  assert.equal(evictedRead.status, "failed");
  assert.equal(evictedRead.metadata?.errorCode, "artifact_not_found");
  // Reading the evicted artifact by canonical ref hits pageCache without leaking the dead handle.
  const postEvictDirect = await access.read(
    { artifactRef: second.canonicalRef },
    { sessionId: first.sessionId }
  );
  assert.equal(postEvictDirect.cacheHit, true);
  assert.equal(postEvictDirect.artifactHandle, undefined);
  const postEvictTool = await readTool!.handler(
    { artifactRef: second.canonicalRef },
    { ...testContext(), sessionId: first.sessionId, toolCallId: "call_post_evict_canonical" }
  );
  assert.equal(postEvictTool.status, "completed");
  assert.equal(
    (JSON.parse(postEvictTool.content) as { artifactRef: string }).artifactRef,
    second.canonicalRef
  );
});

test("resource__read redirects art_N and ctx-artifact refs to context__read", async () => {
  const service = createResourceService({
    access: { sessionId: "ses_1", principalKey: "agent:test" },
    view: () => resourceView([]),
    limits: TEST_LIMITS,
  });
  const handles = createToolHandleStore();
  const tools = createResourceTools({ service, handles });
  const readTool = tools.find((tool) => tool.name === "resource__read")!;

  for (const [label, args] of [
    ["art handle in ref", { ref: "art_4" }],
    ["canonical artifact in ref", { ref: `${CONTEXT_ARTIFACT_PREFIX}eyJ2IjoxfQ` }],
    ["art handle in documentRef", { documentRef: "art_12" }],
  ] as const) {
    const res = await readTool.handler(args, {
      ...testContext(),
      sessionId: "ses_1",
      toolCallId: `tc_res_${label}`,
    });
    assert.equal(res.status, "failed", label);
    assert.equal(res.metadata?.errorCode, "invalid_input", label);
    assert.match(res.content, /context__read/, `${label}: ${res.content}`);
  }
});

test("context__workspace and context__agenda return actionable diagnostics while preserving fast stage-boundary guards", async () => {
  const { store } = createTestStore();
  let deferredKind: string | undefined;
  const [wsTool] = createWorkspaceTools({
    store,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
    currentFacts: () => ({ reasoningMode: "fast" }),
    deferFastUnfinishedStageClose: () => true,
    deferSameRunStageCreate: () => true,
    onFastStageBoundaryDeferred: (_ctx, kind) => {
      deferredKind = kind;
    },
  });
  const wsCtx = { ...testContext(), sessionId: "ses_1", runId: "run_fast", toolCallId: "tc_ws" };

  // Schema descriptions explicitly mark setApproach/reaffirmApproach as project-only.
  const props = wsTool!.parameters.properties as Record<string, { description?: string }>;
  assert.match(props.setApproach?.description ?? "", /horizon:'project'/);
  assert.match(props.reaffirmApproach?.description ?? "", /horizon:'project'/);

  // Quick guide documents fast-mode stage deferral.
  const pkg = createContextManagementPackage({ workspace: true, agenda: true });
  assert.match(pkg.manifest.quickGuide ?? "", /fast mode.*deliberate/i);

  // Missing/unknown operation and invalid checklist/milestone ops list valid enum values.
  for (const [label, args, pattern] of [
    ["missing operation", {}, /create, select, read, update, suspend, close, list/],
    ["unknown operation", { operation: "archive" }, /create, select, read, update, suspend, close, list/],
    [
      "invalid checklist op",
      { operation: "update", workspaceId: "ws_1", expectedRevision: 1, checklistOps: [{ op: "complete", id: "chk_1" }] },
      /add, activate, mark_done, mark_blocked, reopen, drop/,
    ],
    [
      "invalid milestone op",
      { operation: "update", workspaceId: "ws_1", expectedRevision: 1, milestoneOps: [{ op: "finish", id: "ms_1" }] },
      /add, activate, mark_done, defer, drop/,
    ],
  ] as const) {
    if (args.workspaceId === "ws_1" && (await store.get("ses_1", "ws_1")) === null) {
      await store.create({
        sessionId: "ses_1",
        horizon: "stage",
        goal: "Stage 1",
        checklist: ["step 1", "step 2"],
      });
    }
    const res = await wsTool!.handler(args, { ...wsCtx, toolCallId: `tc_${label}` });
    assert.equal(res.status, "failed", label);
    assert.equal(res.metadata?.errorCode, "invalid_request", label);
    assert.match(res.content, pattern, `${label}: ${res.content}`);
  }

  // Fast-mode unfinished stage close guard remains intact.
  const deferredClose = await wsTool!.handler(
    { operation: "close", workspaceId: "ws_1", expectedRevision: 1, summary: "stopping early" },
    { ...wsCtx, toolCallId: "tc_close_early" }
  );
  assert.equal(deferredClose.status, "failed");
  assert.equal(deferredKind, "close");
  assert.match(deferredClose.content, /deliberate mode/i);

  // context__agenda catches hallucinated operations/batch fields and lists valid enums.
  const [agendaTool] = createAgendaTools({ store: createAgendaStore() });
  for (const [label, args, pattern] of [
    ["hallucinated operations key", { operation: "batch", operations: [{ op: "add", text: "x" }] }, /ops/],
    ["hallucinated batch key", { batch: [{ op: "add", text: "x" }] }, /operation: "batch".*ops/],
    ["missing operation", { text: "x" }, /add, update, done, drop, batch, list/],
    ["unknown operation", { operation: "remove", id: "ag_1" }, /add, update, done, drop, batch, list/],
    ["batch missing ops", { operation: "batch" }, /ops array/],
    ["unknown batch op", { operation: "batch", ops: [{ op: "complete", id: "ag_1" }] }, /add, update, done, drop/],
  ] as const) {
    const res = await agendaTool!.handler(args, { ...testContext(), toolCallId: `tc_ag_${label}` });
    assert.equal(res.status, "failed", label);
    assert.equal(res.metadata?.errorCode, "invalid_request", label);
    const decodedMessage = (JSON.parse(res.content) as { message: string }).message;
    assert.match(decodedMessage, pattern, `${label}: ${decodedMessage}`);
  }
});

test("memory recall highlights doc_... handles in assembler and memory__retire names target accurately", async () => {
  const memoryWithDoc: ContextEntry = {
    id: "mem_1",
    type: "memory",
    source: "memory",
    origin: "retrieval",
    title: "Depot coordinates",
    content: "North depot is at (10, 64, -20).",
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
    references: ["doc_12"],
  };
  const memoryLegacyRef: ContextEntry = {
    id: "mem_2",
    type: "memory",
    source: "memory",
    origin: "retrieval",
    title: "Legacy note",
    content: "Legacy ref format.",
    createdAt: 1,
    provenance: "source",
    freshness: "recent",
    references: ["memory:note_1"],
  };
  const { entriesById } = snapshotRenderedRuntimeTail([memoryWithDoc, memoryLegacyRef]);
  assert.match(
    entriesById.get("mem_1")?.rendered ?? "",
    /Refs: doc_12 \(use with memory__retire or memory__record\.supersedes\)/
  );
  assert.match(
    entriesById.get("mem_2")?.rendered ?? "",
    /Refs: memory:note_1$/
  );

  const scope: ResourceScope = { type: "agent", agentId: "agent-1" };
  const provider: MemoryProvider = {
    identity: {
      providerId: "memory:test",
      domain: "memory",
      contractVersion: "0.2.0",
      implementationVersion: "1.0.0",
    },
    async health() {
      return { status: "healthy" };
    },
    async store() {
      throw new Error("unused");
    },
    async read() {
      return null;
    },
    async retrieve() {
      return {
        items: [],
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
      };
    },
    async retire() {
      return { retiredCount: 0, retiredResourceIds: [] };
    },
  };
  const [recordTool, retireTool] = createMemoryTools({
    provider,
    scope,
    handles: createToolHandleStore(),
  });
  const badSupersedes = await recordTool!.handler(
    {
      kind: "semantic",
      claim: "fact",
      category: "route",
      content: "Updated route",
      supersedes: "mem_123",
    },
    { ...testContext(), sessionId: "ses_1", toolCallId: "tc_record_bad" }
  );
  assert.equal(badSupersedes.status, "failed");
  assert.match(badSupersedes.content, /supersedes string must be a current memory handle \(doc_\.\.\.\)/);

  const badTarget = await retireTool!.handler(
    { target: "mem_123", reason: "outdated" },
    { ...testContext(), sessionId: "ses_1", toolCallId: "tc_retire_bad" }
  );
  assert.equal(badTarget.status, "failed");
  assert.match(badTarget.content, /target string must be a current memory handle \(doc_\.\.\.\)/);
  assert.doesNotMatch(badTarget.content, /supersedes string/);
});

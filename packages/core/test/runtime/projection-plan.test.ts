import assert from "node:assert/strict";
import test from "node:test";

import {
  contentHashOf,
  encodeArtifactId,
} from "@ludensagent/core/context-state/artifact-access.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludensagent/core/context-state/types.ts";
import type {
  WorkingContext,
  WorkingContextStore,
} from "@ludensagent/core/context-state/workspace-types.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  MindSession,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";
import { createProjectionDecisionStore } from "@ludensagent/core/context/projection-decisions.ts";
import { renderProjectedToolContent } from "@ludensagent/core/context/projection.ts";
import type {
  ContextProjectionDecisionStore,
  ContextProjectionEntry,
} from "@ludensagent/core/context/types.ts";
import {
  buildProjectionPlan,
  createProjectionBoundaryTracker,
  ProjectionPlanLimitError,
} from "@ludensagent/core/runtime/projection-plan.ts";

const SESSION = "ses_plan" as SessionId;

const LARGE = "0123456789".repeat(150);

function toolMessage(
  id: string,
  content: string,
  metadata: Record<string, unknown> = {}
): MindMessage {
  return {
    id,
    role: "tool",
    toolCallId: `call_${id}`,
    content,
    createdAt: 1,
    metadata: { toolResultStatus: "completed", ...metadata },
  };
}

function commitMessage(
  id: string,
  workspaceId: string,
  callId: string
): MindMessage {
  return {
    id,
    role: "tool",
    toolCallId: callId,
    content: "accepted",
    createdAt: 1,
    metadata: {
      toolResultStatus: "completed",
      toolName: "context__commit",
      status: "accepted_pending_commit",
      workspaceId,
      revision: 1,
      candidateId: "dc_1",
    },
  };
}

function commitAssistant(id: string, callId: string): MindMessage {
  return {
    id,
    role: "assistant",
    content: "",
    createdAt: 1,
    toolCalls: [
      { id: callId, name: CONTEXT_STATE_TOOL_NAMES.commit, arguments: {} },
    ],
  };
}

function entry(sequence: number, message: MindMessage): TranscriptEntry {
  return { sequence, message, appendedAt: 1 };
}

function sessionsOf(entries: TranscriptEntry[]): Pick<
  SessionManager,
  "get" | "getTranscriptEntries" | "getActiveContext"
> {
  return {
    async get() {
      return { transcriptVersion: entries.length } as MindSession;
    },
    async getTranscriptEntries() {
      return entries;
    },
    async getActiveContext() {
      return {
        sessionId: SESSION,
        version: 0,
        transcriptAnchor: 0,
        items: [],
        documentRefs: [],
        createdAt: 0,
        updatedAt: 0,
      };
    },
  };
}

function refOf(messageId: string, content: string): string {
  return encodeArtifactId(
    SESSION,
    messageId,
    contentHashOf(content)
  );
}

function workspaceOf(
  ref: string,
  overrides: Partial<WorkingContext> = {}
): WorkingContext {
  return {
    workspaceId: "wsp_1",
    sessionId: SESSION,
    revision: 2,
    lifecycle: "open",
    summary: "summary",
    findings: [
      {
        id: "f1",
        statement: "The source is large",
        kind: "extracted",
        evidenceRefs: [ref],
        assumptions: ["assumption"],
        applicability: ["applicability"],
        createdAt: 1,
      },
    ],
    constraints: [
      { id: "c1", text: "Stay inside", evidenceRefs: [ref] },
    ],
    uncertainties: ["Water unknown"],
    conflicts: [],
    pendingQueries: [],
    decisionRefs: [],
    evidenceRefs: [ref],
    artifactRefs: [ref],
    releaseCandidates: [ref],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function workspaceStore(
  workspace: WorkingContext | null
): Pick<WorkingContextStore, "getActive" | "hasPublishedOperation"> {
  return {
    async getActive() {
      return workspace;
    },
    async hasPublishedOperation() {
      return true;
    },
  };
}

test("skips small, failed, page, and context-management results", async () => {
  const entries = [
    entry(1, {
      id: "msg_user",
      role: "user",
      content: "x".repeat(100),
      createdAt: 1,
    }),
    entry(2, toolMessage("msg_small", "short")),
    entry(
      3,
      toolMessage("msg_failed", LARGE, { toolResultStatus: "failed" })
    ),
    entry(
      4,
      toolMessage("msg_page", LARGE, { contextArtifactPage: true })
    ),
    entry(
      5,
      toolMessage("msg_workspace", LARGE, { toolName: "context__workspace" })
    ),
    entry(
      6,
      toolMessage("msg_read", LARGE, { toolName: "context__read" })
    ),
    entry(
      7,
      toolMessage("msg_commit", LARGE, { toolName: "context__commit" })
    ),
  ];
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: sessionsOf(entries),
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: sessionsOf([]),
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: {
          async get() {
            return null;
          },
          async getTranscriptEntries() {
            return [];
          },
          async getActiveContext() {
            return {
              sessionId: SESSION,
              version: 0,
              transcriptAnchor: 0,
              items: [],
              documentRefs: [],
              createdAt: 0,
              updatedAt: 0,
            };
          },
        },
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
});

test("builds a reference view for a large completed result", async () => {
  const message = toolMessage("msg_bulk", LARGE, { toolName: "test__bulk" });
  const plan = await buildProjectionPlan(
    {
      sessions: sessionsOf([entry(1, message)]),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(plan !== undefined);
  assert.equal(plan.entries.length, 1);
  const projected = plan.entries[0];
  assert.equal(projected.presentation, "reference");
  assert.equal(projected.sourceMessageId, "msg_bulk");
  assert.equal(projected.sourceSequence, 1);
  assert.equal(projected.sourceContentHash, contentHashOf(LARGE));
  assert.equal(projected.artifactRef, refOf("msg_bulk", LARGE));
  assert.equal(projected.readTool, "context__read");
  assert.equal(plan.workspaceId, undefined);
});

test("uses a distilled view for a release candidate with conclusions", async () => {
  const message = toolMessage("msg_bulk", LARGE);
  const ref = refOf("msg_bulk", LARGE);
  const plan = await buildProjectionPlan(
    {
      sessions: sessionsOf([entry(1, message)]),
      workspace: workspaceStore(workspaceOf(ref)),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(plan !== undefined);
  assert.equal(plan.workspaceId, "wsp_1");
  assert.equal(plan.workspaceRevision, 2);
  const projected = plan.entries[0];
  assert.equal(projected.presentation, "distilled");
  assert.equal(projected.workspaceId, "wsp_1");
  assert.equal(projected.workspaceRevision, 2);
  assert.deepEqual(projected.findings, [
    {
      id: "f1",
      statement: "The source is large",
      kind: "extracted",
      evidenceRefs: [ref],
      evidence: [{ ref }],
      assumptions: ["assumption"],
      applicability: ["applicability"],
    },
  ]);
  assert.deepEqual(projected.constraints, [
    {
      id: "c1",
      text: "Stay inside",
      evidenceRefs: [ref],
      evidence: [{ ref }],
    },
  ]);
  assert.deepEqual(projected.uncertainties, ["Water unknown"]);
});

test("projects per-conclusion evidence ranges and freshness", async () => {
  const HASH = `sha256:${"a".repeat(64)}`;
  const body = LARGE.repeat(3);
  const message = toolMessage("msg_bulk", body);
  const ref = refOf("msg_bulk", body);
  const plan = await buildProjectionPlan(
    {
      sessions: sessionsOf([entry(1, message)]),
      workspace: workspaceStore(
        workspaceOf(ref, {
          findings: [
            {
              id: "f1",
              statement: "First range",
              kind: "extracted",
              evidenceRefs: [ref],
              evidence: [
                {
                  ref,
                  contentHash: HASH,
                  ranges: [{ offset: 0, endOffset: 10 }],
                  freshness: "current",
                },
              ],
              createdAt: 1,
            },
            {
              id: "f2",
              statement: "Second range",
              kind: "extracted",
              evidenceRefs: [ref],
              evidence: [
                {
                  ref,
                  contentHash: HASH,
                  ranges: [{ offset: 10, endOffset: 20 }],
                },
              ],
              createdAt: 1,
            },
          ],
          constraints: [],
        })
      ),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(plan !== undefined);
  assert.deepEqual(
    plan.entries[0].findings?.[0].evidence,
    [
      {
        ref,
        contentHash: HASH,
        ranges: [{ offset: 0, endOffset: 10 }],
        freshness: "current",
      },
    ]
  );
  assert.deepEqual(
    plan.entries[0].findings?.[1].evidence,
    [
      {
        ref,
        contentHash: HASH,
        ranges: [{ offset: 10, endOffset: 20 }],
      },
    ]
  );
  const rendered = JSON.parse(
    renderProjectedToolContent(plan.entries[0], message)
  ) as {
    findings: Array<{ evidence?: unknown }>;
  };
  assert.deepEqual(
    rendered.findings[0].evidence,
    plan.entries[0].findings?.[0].evidence
  );
});

test("falls back to reference when a distilled view is not smaller", async () => {
  const message = toolMessage("msg_bulk", LARGE);
  const ref = refOf("msg_bulk", LARGE);
  const findings = Array.from({ length: 6 }, (_, index) => ({
    id: `f${index}`,
    statement: "x".repeat(2_000),
    kind: "extracted" as const,
    evidenceRefs: [ref],
    createdAt: 1,
  }));
  const plan = await buildProjectionPlan(
    {
      sessions: sessionsOf([entry(1, message)]),
      workspace: workspaceStore(
        workspaceOf(ref, {
          findings,
          constraints: [],
          uncertainties: [],
        })
      ),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(plan !== undefined);
  assert.equal(plan.entries[0].presentation, "reference");
});

test("skips a projection that would not shrink the body", async () => {
  const message = toolMessage("msg_small", "x".repeat(100));
  const plan = await buildProjectionPlan(
    {
      sessions: sessionsOf([entry(1, message)]),
      options: { minProjectedChars: 1, maxEntries: 8 },
    },
    SESSION
  );
  assert.equal(plan, undefined);
});

test("includes every eligible result and fails explicitly above the limit", async () => {
  const entries = [
    entry(1, toolMessage("msg_1", LARGE)),
    entry(2, toolMessage("msg_2", LARGE)),
    entry(3, toolMessage("msg_3", LARGE)),
  ];
  const plan = await buildProjectionPlan(
    {
      sessions: sessionsOf(entries),
      options: { minProjectedChars: 10, maxEntries: 3 },
    },
    SESSION
  );
  assert.ok(plan !== undefined);
  assert.deepEqual(
    plan.entries.map((item) => item.sourceMessageId),
    ["msg_3", "msg_2", "msg_1"]
  );
  await assert.rejects(
    buildProjectionPlan(
      {
        sessions: sessionsOf(entries),
        options: { minProjectedChars: 10, maxEntries: 2 },
      },
      SESSION
    ),
    (error: unknown) =>
      error instanceof ProjectionPlanLimitError &&
      error.code === "projection_limit" &&
      error.eligible === 3 &&
      error.limit === 2
  );
});

test("covers Active Context results outside the tail window", async () => {
  const oldMessage = toolMessage("msg_old", LARGE);
  const newMessage = toolMessage("msg_new", LARGE);
  const sessions = {
    async get() {
      return { transcriptVersion: 2 } as MindSession;
    },
    async getTranscriptEntries() {
      return [entry(2, newMessage)];
    },
    async getActiveContext() {
      return {
        sessionId: SESSION,
        version: 1,
        transcriptAnchor: 1,
        items: [
          { message: oldMessage, transcriptSequence: 1 },
          {
            message: toolMessage("msg_no_sequence", LARGE),
            transcriptSequence: undefined,
          },
        ],
        documentRefs: [],
        createdAt: 0,
        updatedAt: 0,
      };
    },
  };
  const plan = await buildProjectionPlan(
    {
      sessions,
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(plan !== undefined);
  assert.deepEqual(
    plan.entries.map((item) => item.sourceMessageId),
    ["msg_new", "msg_old"]
  );
});

test("projects a consumed Reader page only when published coverage covers it", async () => {
  const HASH = `sha256:${"d".repeat(64)}`;
  const REF = "ctx-artifact:page";
  const pageContent = JSON.stringify({
    artifactRef: REF,
    contentHash: HASH,
    page: {
      offset: 0,
      endOffset: 10,
      content: "x".repeat(2_000),
    },
  });
  const page = toolMessage("msg_page", pageContent, {
    toolName: "context__read",
    contextArtifactPage: true,
    artifactId: REF,
    contentHash: HASH,
    pageOffset: 0,
    pageEndOffset: 10,
    pageReachedEnd: false,
  });
  const workspace = workspaceOf(REF, {
    coverage: {
      reviewedRefs: [
        {
          ref: REF,
          contentHash: HASH,
          ranges: [{ offset: 0, endOffset: 10 }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  });
  const covered = await buildProjectionPlan(
    {
      sessions: sessionsOf([
        entry(1, page),
        entry(2, commitAssistant("msg_commit_call", "call_commit")),
        entry(3, commitMessage("msg_commit", "wsp_1", "call_commit")),
      ]),
      workspace: workspaceStore(workspace),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(covered !== undefined);
  const projected = covered.entries[0];
  assert.equal(projected.presentation, "distilled");
  assert.equal(projected.artifactRef, REF);
  assert.equal(projected.artifactContentHash, HASH);
  assert.deepEqual(projected.pageRange, { offset: 0, endOffset: 10 });
  assert.equal(projected.consumedAfterSequence, 2);
  assert.equal(projected.workspaceId, "wsp_1");
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: sessionsOf([
          entry(1, page),
          entry(2, commitAssistant("msg_commit_call", "call_commit")),
          entry(3, commitMessage("msg_commit", "wsp_1", "call_commit")),
        ]),
        workspace: workspaceStore(
          workspaceOf(REF, {
            coverage: {
              reviewedRefs: [],
              omittedRefs: [],
              unresolved: [],
            },
          })
        ),
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
  const reference = await buildProjectionPlan(
    {
      sessions: sessionsOf([
        entry(1, page),
        entry(2, commitAssistant("msg_commit_call", "call_commit")),
        entry(3, commitMessage("msg_commit", "wsp_1", "call_commit")),
      ]),
      workspace: workspaceStore(
        workspaceOf(REF, {
          findings: [],
          constraints: [],
          coverage: {
            reviewedRefs: [
              {
                ref: REF,
                contentHash: HASH,
                ranges: [{ offset: 0, endOffset: 10 }],
              },
            ],
            omittedRefs: [],
            unresolved: [],
          },
        })
      ),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(reference !== undefined);
  assert.equal(reference.entries[0].presentation, "reference");
  assert.equal(reference.entries[0].artifactContentHash, HASH);
  assert.equal(reference.entries[0].consumedAfterSequence, 2);
});

test("a pending commit candidate does not consume a page", async () => {
  const HASH = `sha256:${"d".repeat(64)}`;
  const REF = "ctx-artifact:page";
  const pageContent = JSON.stringify({
    artifactRef: REF,
    contentHash: HASH,
    page: { offset: 0, endOffset: 10, content: "x".repeat(2_000) },
  });
  const page = toolMessage("msg_page", pageContent, {
    toolName: "context__read",
    contextArtifactPage: true,
    artifactId: REF,
    contentHash: HASH,
    pageOffset: 0,
    pageEndOffset: 10,
    pageReachedEnd: false,
  });
  const workspace = workspaceOf(REF, {
    findings: [],
    constraints: [],
    coverage: {
      reviewedRefs: [
        {
          ref: REF,
          contentHash: HASH,
          ranges: [{ offset: 0, endOffset: 10 }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  });
  const pendingStore: Pick<
    WorkingContextStore,
    "getActive" | "hasPublishedOperation"
  > = {
    async getActive() {
      return workspace;
    },
    async hasPublishedOperation() {
      return false;
    },
  };
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: sessionsOf([
          entry(1, page),
          entry(2, commitAssistant("msg_commit_call", "call_commit")),
          entry(3, commitMessage("msg_commit", "wsp_1", "call_commit")),
        ]),
        workspace: pendingStore,
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
});

test("a commit result without its Assistant Tool Call does not consume a page", async () => {
  const HASH = `sha256:${"d".repeat(64)}`;
  const REF = "ctx-artifact:page";
  const pageContent = JSON.stringify({
    artifactRef: REF,
    contentHash: HASH,
    page: { offset: 0, endOffset: 10, content: "x".repeat(2_000) },
  });
  const page = toolMessage("msg_page", pageContent, {
    toolName: "context__read",
    contextArtifactPage: true,
    artifactId: REF,
    contentHash: HASH,
    pageOffset: 0,
    pageEndOffset: 10,
    pageReachedEnd: false,
  });
  const workspace = workspaceOf(REF, {
    findings: [],
    constraints: [],
    coverage: {
      reviewedRefs: [
        {
          ref: REF,
          contentHash: HASH,
          ranges: [{ offset: 0, endOffset: 10 }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  });
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: sessionsOf([
          entry(1, page),
          entry(2, commitMessage("msg_commit", "wsp_1", "call_commit")),
        ]),
        workspace: workspaceStore(workspace),
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
});

test("a new read after the last commit stays full until a later commit", async () => {
  const HASH = `sha256:${"d".repeat(64)}`;
  const REF = "ctx-artifact:page";
  const pageContent = JSON.stringify({
    artifactRef: REF,
    contentHash: HASH,
    page: { offset: 0, endOffset: 10, content: "x".repeat(2_000) },
  });
  const page = toolMessage("msg_page", pageContent, {
    toolName: "context__read",
    contextArtifactPage: true,
    artifactId: REF,
    contentHash: HASH,
    pageOffset: 0,
    pageEndOffset: 10,
    pageReachedEnd: false,
  });
  const workspace = workspaceOf(REF, {
    findings: [],
    constraints: [],
    coverage: {
      reviewedRefs: [
        {
          ref: REF,
          contentHash: HASH,
          ranges: [{ offset: 0, endOffset: 10 }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  });
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: sessionsOf([
          entry(1, commitAssistant("msg_commit_call_1", "call_1")),
          entry(2, commitMessage("msg_commit_1", "wsp_1", "call_1")),
          entry(3, page),
        ]),
        workspace: workspaceStore(workspace),
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
  const later = await buildProjectionPlan(
    {
      sessions: sessionsOf([
        entry(1, commitAssistant("msg_commit_call_1", "call_1")),
        entry(2, commitMessage("msg_commit_1", "wsp_1", "call_1")),
        entry(3, page),
        entry(4, commitAssistant("msg_commit_call_2", "call_2")),
        entry(5, commitMessage("msg_commit_2", "wsp_1", "call_2")),
        entry(6, commitAssistant("msg_commit_call_3", "call_3")),
        entry(7, commitMessage("msg_commit_3", "wsp_1", "call_3")),
      ]),
      workspace: workspaceStore(workspace),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(later !== undefined);
  assert.equal(later.entries[0].consumedAfterSequence, 6);
});

test("a same-batch read and commit does not consume the new page", async () => {
  const HASH = `sha256:${"d".repeat(64)}`;
  const REF = "ctx-artifact:page";
  const pageContent = JSON.stringify({
    artifactRef: REF,
    contentHash: HASH,
    page: { offset: 0, endOffset: 10, content: "x".repeat(2_000) },
  });
  const page = toolMessage("msg_page", pageContent, {
    toolName: "context__read",
    contextArtifactPage: true,
    artifactId: REF,
    contentHash: HASH,
    pageOffset: 0,
    pageEndOffset: 10,
    pageReachedEnd: false,
  });
  const workspace = workspaceOf(REF, {
    findings: [],
    constraints: [],
    coverage: {
      reviewedRefs: [
        {
          ref: REF,
          contentHash: HASH,
          ranges: [{ offset: 0, endOffset: 10 }],
        },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  });
  const batchCall: MindMessage = {
    id: "msg_batch_call",
    role: "assistant",
    content: "",
    createdAt: 1,
    toolCalls: [
      { id: "call_batch_read", name: "context__read", arguments: {} },
      {
        id: "call_batch_commit",
        name: CONTEXT_STATE_TOOL_NAMES.commit,
        arguments: {},
      },
    ],
  };
  assert.equal(
    await buildProjectionPlan(
      {
        sessions: sessionsOf([
          entry(1, batchCall),
          entry(2, page),
          entry(3, commitMessage("msg_commit", "wsp_1", "call_batch_commit")),
        ]),
        workspace: workspaceStore(workspace),
        options: { minProjectedChars: 10, maxEntries: 8 },
      },
      SESSION
    ),
    undefined
  );
  const later = await buildProjectionPlan(
    {
      sessions: sessionsOf([
        entry(1, batchCall),
        entry(2, page),
        entry(3, commitMessage("msg_commit", "wsp_1", "call_batch_commit")),
        entry(4, commitAssistant("msg_later_call", "call_later")),
        entry(5, commitMessage("msg_later_commit", "wsp_1", "call_later")),
      ]),
      workspace: workspaceStore(workspace),
      options: { minProjectedChars: 10, maxEntries: 8 },
    },
    SESSION
  );
  assert.ok(later !== undefined);
  assert.equal(later.entries[0].consumedAfterSequence, 4);
});

function buildPlan(
  entries: TranscriptEntry[],
  workspace: WorkingContext | null,
  decisions?: ContextProjectionDecisionStore
) {
  return buildProjectionPlan(
    {
      sessions: sessionsOf(entries),
      workspace: workspaceStore(workspace),
      options: {
        minProjectedChars: 10,
        maxEntries: 8,
        ...(decisions === undefined ? {} : { decisions }),
      },
    },
    SESSION
  );
}

test("a first-seen distilled decision survives workspace revisions", async () => {
  const message = toolMessage("msg_bulk", LARGE, { toolName: "test__bulk" });
  const ref = refOf("msg_bulk", LARGE);
  let workspace = workspaceOf(ref);
  const decisions = createProjectionDecisionStore();
  const build = () => buildPlan([entry(1, message)], workspace, decisions);

  const first = await build();
  const firstEntry = first?.entries[0];
  assert.equal(firstEntry?.presentation, "distilled");
  assert.equal(firstEntry?.workspaceRevision, 2);

  workspace = workspaceOf(ref, {
    revision: 3,
    findings: [
      ...workspaceOf(ref).findings,
      {
        id: "f2",
        statement: "Another conclusion",
        kind: "extracted",
        evidenceRefs: [ref],
        createdAt: 2,
      },
    ],
  });
  const second = await build();
  const secondEntry = second?.entries[0];
  assert.equal(secondEntry?.presentation, "distilled");
  assert.deepEqual(secondEntry?.findings, firstEntry?.findings);
  assert.equal(secondEntry?.workspaceRevision, 3);
  assert.equal(
    renderProjectedToolContent(secondEntry!, message),
    renderProjectedToolContent(firstEntry!, message)
  );
});

test("a first-seen reference decision does not flip to distilled", async () => {
  const message = toolMessage("msg_bulk", LARGE, { toolName: "test__bulk" });
  const ref = refOf("msg_bulk", LARGE);
  let workspace = workspaceOf(ref, {
    revision: 1,
    findings: [],
    constraints: [],
    uncertainties: [],
    releaseCandidates: [],
  });
  const decisions = createProjectionDecisionStore();
  const build = () => buildPlan([entry(1, message)], workspace, decisions);

  const first = await build();
  assert.equal(first?.entries[0]?.presentation, "reference");

  workspace = workspaceOf(ref);
  const second = await build();
  assert.equal(second?.entries[0]?.presentation, "reference");

  const stateless = await buildPlan([entry(1, message)], workspace);
  assert.equal(stateless?.entries[0]?.presentation, "distilled");
});

test("a frozen decision that no longer verifies is replaced", async () => {
  const message = toolMessage("msg_bulk", LARGE, { toolName: "test__bulk" });
  const ref = refOf("msg_bulk", LARGE);
  let workspace = workspaceOf(ref);
  const decisions = createProjectionDecisionStore();
  const build = () => buildPlan([entry(1, message)], workspace, decisions);

  const first = await build();
  assert.equal(first?.entries[0]?.presentation, "distilled");

  workspace = workspaceOf(ref, {
    revision: 3,
    findings: [],
    constraints: [],
    uncertainties: [],
    releaseCandidates: [ref],
  });
  const second = await build();
  assert.equal(second?.entries[0]?.presentation, "reference");
});

test("a frozen distilled decision falls back without an active workspace", async () => {
  const message = toolMessage("msg_bulk", LARGE, { toolName: "test__bulk" });
  const ref = refOf("msg_bulk", LARGE);
  const decisions = createProjectionDecisionStore();
  const first = await buildPlan([entry(1, message)], workspaceOf(ref), decisions);
  assert.equal(first?.entries[0]?.presentation, "distilled");

  const second = await buildPlan([entry(1, message)], null, decisions);
  assert.equal(second?.entries[0]?.presentation, "reference");
});

test("a frozen distilled decision falls back when its release is withdrawn", async () => {
  const message = toolMessage("msg_bulk", LARGE, { toolName: "test__bulk" });
  const ref = refOf("msg_bulk", LARGE);
  const decisions = createProjectionDecisionStore();
  const first = await buildPlan([entry(1, message)], workspaceOf(ref), decisions);
  assert.equal(first?.entries[0]?.presentation, "distilled");

  const second = await buildPlan(
    [entry(1, message)],
    workspaceOf(ref, { revision: 3, releaseCandidates: [] }),
    decisions
  );
  assert.equal(second?.entries[0]?.presentation, "reference");
});

test("a frozen page decision falls back when coverage is withdrawn", async () => {
  const HASH = `sha256:${"d".repeat(64)}`;
  const REF = "ctx-artifact:page";
  const pageContent = JSON.stringify({
    artifactRef: REF,
    contentHash: HASH,
    page: { offset: 0, endOffset: 10, content: "x".repeat(2_000) },
  });
  const page = toolMessage("msg_page", pageContent, {
    toolName: "context__read",
    contextArtifactPage: true,
    artifactId: REF,
    contentHash: HASH,
    pageOffset: 0,
    pageEndOffset: 10,
  });
  const entries = [
    entry(1, commitAssistant("msg_commit_call_1", "call_1")),
    entry(2, commitMessage("msg_commit_1", "wsp_1", "call_1")),
    entry(3, page),
    entry(4, commitAssistant("msg_commit_call_2", "call_2")),
    entry(5, commitMessage("msg_commit_2", "wsp_1", "call_2")),
  ];
  const covered = workspaceOf(REF, {
    coverage: {
      reviewedRefs: [
        { ref: REF, contentHash: HASH, ranges: [{ offset: 0, endOffset: 10 }] },
      ],
      omittedRefs: [],
      unresolved: [],
    },
  });
  const decisions = createProjectionDecisionStore();
  const first = await buildPlan(entries, covered, decisions);
  assert.equal(first?.entries[0]?.presentation, "distilled");

  const withdrawn = workspaceOf(REF, {
    revision: 3,
    coverage: { reviewedRefs: [], omittedRefs: [], unresolved: [] },
  });
  const second = await buildPlan(entries, withdrawn, decisions);
  assert.equal(second, undefined);
});

test("a frozen page reference refreshes its verification revision", async () => {
  const HASH = `sha256:${"e".repeat(64)}`;
  const REF = "ctx-artifact:page";
  const pageContent = JSON.stringify({
    artifactRef: REF,
    contentHash: HASH,
    page: { offset: 0, endOffset: 10, content: "x".repeat(2_000) },
  });
  const page = toolMessage("msg_page", pageContent, {
    toolName: "context__read",
    contextArtifactPage: true,
    artifactId: REF,
    contentHash: HASH,
    pageOffset: 0,
    pageEndOffset: 10,
  });
  const entries = [
    entry(1, commitAssistant("msg_commit_call_1", "call_1")),
    entry(2, commitMessage("msg_commit_1", "wsp_1", "call_1")),
    entry(3, page),
    entry(4, commitAssistant("msg_commit_call_2", "call_2")),
    entry(5, commitMessage("msg_commit_2", "wsp_1", "call_2")),
  ];
  const coverage = {
    reviewedRefs: [
      { ref: REF, contentHash: HASH, ranges: [{ offset: 0, endOffset: 10 }] },
    ],
    omittedRefs: [],
    unresolved: [],
  };
  const decisions = createProjectionDecisionStore();
  const build = (revision: number) =>
    buildPlan(
      entries,
      workspaceOf(REF, {
        revision,
        findings: [],
        constraints: [],
        coverage,
      }),
      decisions
    );

  const first = await build(2);
  assert.equal(first?.entries[0]?.presentation, "reference");
  assert.equal(first?.entries[0]?.workspaceRevision, 2);

  const second = await build(3);
  assert.equal(second?.entries[0]?.presentation, "reference");
  assert.equal(second?.entries[0]?.workspaceRevision, 3);
  assert.equal(
    renderProjectedToolContent(second!.entries[0]!, page),
    renderProjectedToolContent(first!.entries[0]!, page)
  );
});

test("boundary projection keeps medium tool results inline mid-window and folds them only at window shifts or cold restore", async () => {
  const MEDIUM = "m".repeat(3_000);
  const tracker = createProjectionBoundaryTracker();
  const decisions = createProjectionDecisionStore();

  const pairEntries = (pairCount: number): TranscriptEntry[] => {
    const out: TranscriptEntry[] = [];
    for (let idx = 1; idx <= pairCount; idx += 1) {
      const seqA = (idx - 1) * 2 + 1;
      const seqT = seqA + 1;
      out.push(
        entry(seqA, {
          id: `msg_a_${idx}`,
          role: "assistant",
          content: "",
          createdAt: idx,
          toolCalls: [
            { id: `call_msg_${idx}`, name: "world__status", arguments: {} },
          ],
        }),
        entry(
          seqT,
          toolMessage(`msg_${idx}`, MEDIUM, { toolName: "world__status" })
        )
      );
    }
    return out;
  };

  const windowSessionsOf = (entries: TranscriptEntry[]) => ({
    ...sessionsOf(entries),
    async getTranscriptEntries(
      _sessionId: SessionId,
      options?: { fromSequence?: number }
    ) {
      const from = options?.fromSequence ?? 1;
      return entries.filter((item) => item.sequence >= from);
    },
  });

  const buildAt = (
    pairCount: number,
    options: { maxHistoryMessages?: number; historyRetainMessages?: number } = {}
  ) => {
    const entries = pairEntries(pairCount);
    return buildProjectionPlan(
      {
        sessions: windowSessionsOf(entries),
        options: {
          minProjectedChars: 8_192,
          boundary: {
            minProjectedChars: 2_400,
            keepRecentMessages: 2,
            tracker,
          },
          maxEntries: 64,
          decisions,
        },
        window: {
          maxHistoryMessages: options.maxHistoryMessages ?? 8,
          historyRetainMessages: options.historyRetainMessages ?? 6,
        },
      },
      SESSION
    );
  };

  // Within initial window (4 pairs = 8 messages <= high=8): windowStart stays 1 -> no boundary fold.
  assert.equal(await buildAt(3), undefined);
  assert.equal(await buildAt(4), undefined);

  // At 5 pairs (10 messages > high=8, low=6): windowStart advances to 4 (pair 2 tool),
  // readTail expands back to seq 3 (pair 2 assistant). Cutoff = 10 - 2 = 8 -> msg_2..msg_4 fold; msg_5 stays inline.
  const atShift = await buildAt(5);
  assert.deepEqual(
    atShift?.entries.map((item) => item.sourceMessageId).sort(),
    ["msg_2", "msg_3", "msg_4"]
  );

  // Use high=10, low=6 (block step = 4) on a fresh tracker to verify mid-block stability across appends.
  const midTracker = createProjectionBoundaryTracker();
  const midDecisions = createProjectionDecisionStore();
  const buildMid = (pairCount: number, maxH = 10, retH = 6) => {
    const entries = pairEntries(pairCount);
    return buildProjectionPlan(
      {
        sessions: windowSessionsOf(entries),
        options: {
          minProjectedChars: 8_192,
          boundary: {
            minProjectedChars: 2_400,
            keepRecentMessages: 2,
            tracker: midTracker,
          },
          maxEntries: 64,
          decisions: midDecisions,
        },
        window: { maxHistoryMessages: maxH, historyRetainMessages: retH },
      },
      SESSION
    );
  };
  assert.equal(await buildMid(5), undefined); // 10 msgs <= 10 -> windowStart = 1
  const shifted = await buildMid(6); // 12 msgs > 10 -> windowStart = 5 (pair 3..6), cutoff = 10 -> msg_3, msg_4, msg_5 fold
  assert.deepEqual(
    shifted?.entries.map((item) => item.sourceMessageId).sort(),
    ["msg_3", "msg_4", "msg_5"]
  );
  // Appending pair 7 (14 msgs, still inside block starting at 5 since 14 - 5 + 1 = 10 <= 10):
  // cutoff stays frozen at 10, so msg_6 must NOT fold mid-window!
  const midBlock = await buildMid(7);
  assert.deepEqual(
    midBlock?.entries.map((item) => item.sourceMessageId).sort(),
    ["msg_3", "msg_4", "msg_5"]
  );
  // Switching to a wider reasoning mode (high=20, low=14) whose window has NOT shifted:
  // - with a shared session decision store, previously projected messages (msg_3..msg_5)
  //   stay projected monotonically so cross-mode switches never un-fold them back to inline
  //   and bust the shared KV-cache prefix, while unprojected messages (msg_1, msg_2, msg_6, msg_7)
  //   remain inline under high=20's independent cutoff (0).
  const widerShared = await buildMid(7, 20, 14);
  assert.deepEqual(
    widerShared?.entries.map((item) => item.sourceMessageId).sort(),
    ["msg_3", "msg_4", "msg_5"]
  );
  // - with an independent decision store (e.g. separate model cache), high=20's own cutoff
  //   remains 0 so fast-mode shifts never fold messages in an unrelated cache.
  const widerIndependent = await buildProjectionPlan(
    {
      sessions: windowSessionsOf(pairEntries(7)),
      options: {
        minProjectedChars: 8_192,
        boundary: {
          minProjectedChars: 2_400,
          keepRecentMessages: 2,
          tracker: midTracker,
        },
        maxEntries: 64,
        decisions: createProjectionDecisionStore(),
      },
      window: { maxHistoryMessages: 20, historyRetainMessages: 14 },
    },
    SESSION
  );
  assert.equal(widerIndependent, undefined);
  // Returning to fast (high=10, low=6) preserves its monotonic cutoff at 10.
  const backToFast = await buildMid(7, 10, 6);
  assert.deepEqual(
    backToFast?.entries.map((item) => item.sourceMessageId).sort(),
    ["msg_3", "msg_4", "msg_5"]
  );

  // Cold restore (fresh tracker) when windowStart > 1 folds older messages beyond keepRecent immediately.
  const restoredEntries = pairEntries(6);
  const restored = await buildProjectionPlan(
    {
      sessions: windowSessionsOf(restoredEntries),
      options: {
        minProjectedChars: 8_192,
        boundary: {
          minProjectedChars: 2_400,
          keepRecentMessages: 2,
          tracker: createProjectionBoundaryTracker(),
        },
        maxEntries: 64,
        decisions: createProjectionDecisionStore(),
      },
      window: { maxHistoryMessages: 10, historyRetainMessages: 6 },
    },
    SESSION
  );
  assert.deepEqual(
    restored?.entries.map((item) => item.sourceMessageId).sort(),
    ["msg_3", "msg_4", "msg_5"]
  );

  // Boundary tracker evicts least-recently-used entry beyond 64 keys.
  const lruTracker = createProjectionBoundaryTracker();
  assert.equal(
    lruTracker.resolveCutoff({
      sessionId: "ses_0" as SessionId,
      highWatermark: 10,
      windowStartSequence: 1,
      lastSequence: 10,
      keepRecentMessages: 2,
    }),
    0
  );
  for (let idx = 1; idx <= 64; idx += 1) {
    lruTracker.resolveCutoff({
      sessionId: `ses_${idx}` as SessionId,
      highWatermark: 10,
      windowStartSequence: 1,
      lastSequence: 10,
      keepRecentMessages: 2,
    });
  }
  // ses_0 was evicted; re-entering at windowStartSequence > 1 treats it as a fresh cold start.
  assert.equal(
    lruTracker.resolveCutoff({
      sessionId: "ses_0" as SessionId,
      highWatermark: 10,
      windowStartSequence: 5,
      lastSequence: 12,
      keepRecentMessages: 2,
    }),
    10
  );
});

test("buildProjectionPlan forwards currentTurnId so tail rewind keeps current-turn tool results", async () => {
  const turnId = "turn_active";
  const activeTool = toolMessage("active_tool_1", LARGE, {
    toolName: "test__bulk",
  });
  const entries: TranscriptEntry[] = [
    entry(1, { id: "old_1", role: "assistant", content: "old 1", createdAt: 1 }),
    entry(2, { id: "old_2", role: "assistant", content: "old 2", createdAt: 2 }),
    entry(3, {
      id: "active_call_1",
      role: "assistant",
      content: "step 1",
      createdAt: 3,
      metadata: { turnId },
    }),
    entry(4, {
      ...activeTool,
      createdAt: 4,
      metadata: { ...activeTool.metadata, turnId },
    }),
    entry(5, {
      id: "active_call_2",
      role: "assistant",
      content: "step 2",
      createdAt: 5,
      metadata: { turnId },
    }),
    entry(6, {
      id: "active_call_3",
      role: "assistant",
      content: "step 3",
      createdAt: 6,
      metadata: { turnId },
    }),
    entry(7, {
      id: "active_call_4",
      role: "assistant",
      content: "step 4",
      createdAt: 7,
      metadata: { turnId },
    }),
  ];
  const rangedSessions: Pick<
    SessionManager,
    "get" | "getTranscriptEntries" | "getActiveContext"
  > = {
    ...sessionsOf(entries),
    async getTranscriptEntries(_sessionId, options) {
      const from = options?.fromSequence ?? 1;
      const to = options?.toSequence ?? entries.length;
      return entries.filter(
        (item) => item.sequence >= from && item.sequence <= to
      );
    },
  };
  const withTurn = await buildProjectionPlan(
    {
      sessions: rangedSessions,
      options: { minProjectedChars: 10, maxEntries: 8 },
      window: {
        maxHistoryMessages: 6,
        historyRetainMessages: 2,
        currentTurnId: turnId,
      },
    },
    SESSION
  );
  assert.deepEqual(
    withTurn?.entries.map((item) => item.sourceMessageId),
    ["active_tool_1"]
  );

  const withoutTurn = await buildProjectionPlan(
    {
      sessions: rangedSessions,
      options: { minProjectedChars: 10, maxEntries: 8 },
      window: {
        maxHistoryMessages: 6,
        historyRetainMessages: 2,
      },
    },
    SESSION
  );
  assert.equal(withoutTurn, undefined);
});

test("stored projections remain monotonic when effectiveMinChars rises unless verification fails", async () => {
  const medium = "x".repeat(4_000);
  const decisions = createProjectionDecisionStore();
  const baseMsg = toolMessage("msg_keep", medium, { toolName: "spatial__query" });
  const staleMsg = toolMessage("msg_stale", medium, { toolName: "spatial__query" });
  const unprojectedMsg = toolMessage("msg_inline", "y".repeat(4_000), {
    toolName: "spatial__query",
  });

  // First build projects msg_keep (and msg_stale) under a lower minProjectedChars threshold.
  const first = await buildProjectionPlan(
    {
      sessions: sessionsOf([entry(1, baseMsg), entry(2, staleMsg)]),
      options: { minProjectedChars: 1_000, maxEntries: 8, decisions },
    },
    SESSION
  );
  assert.deepEqual(
    first?.entries.map((item) => item.sourceMessageId).sort(),
    ["msg_keep", "msg_stale"]
  );

  // Subsequent build raises minProjectedChars above 4_000 (simulating mode switch
  // without boundary cutoff): msg_keep stays projected, msg_stale (mutated hash)
  // is not blindly reused, and never-projected msg_inline stays inline.
  const mutatedStale = toolMessage("msg_stale", `${medium}!`, {
    toolName: "spatial__query",
  });
  const second = await buildProjectionPlan(
    {
      sessions: sessionsOf([
        entry(1, baseMsg),
        entry(2, mutatedStale),
        entry(3, unprojectedMsg),
      ]),
      options: { minProjectedChars: 16_384, maxEntries: 8, decisions },
    },
    SESSION
  );
  assert.deepEqual(
    second?.entries.map((item) => item.sourceMessageId),
    ["msg_keep"]
  );
  assert.equal(second?.entries[0]?.presentation, "reference");
});

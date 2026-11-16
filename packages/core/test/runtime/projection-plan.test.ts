import assert from "node:assert/strict";
import test from "node:test";

import {
  contentHashOf,
  encodeArtifactId,
} from "@ludens/core/context-state/artifact-access.ts";
import type {
  WorkingContext,
  WorkingContextStore,
} from "@ludens/core/context-state/workspace-types.ts";
import type { SessionId } from "@ludens/core/protocol/ids.ts";
import type { MindMessage } from "@ludens/core/protocol/message.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type {
  MindSession,
  TranscriptEntry,
} from "@ludens/core/session/types.ts";
import { buildProjectionPlan } from "@ludens/core/runtime/projection-plan.ts";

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

function entry(sequence: number, message: MindMessage): TranscriptEntry {
  return { sequence, message, appendedAt: 1 };
}

function sessionsOf(entries: TranscriptEntry[]): Pick<
  SessionManager,
  "get" | "getTranscriptEntries"
> {
  return {
    async get() {
      return { transcriptVersion: entries.length } as MindSession;
    },
    async getTranscriptEntries() {
      return entries;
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
): Pick<WorkingContextStore, "getActive"> {
  return {
    async getActive() {
      return workspace;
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
      assumptions: ["assumption"],
      applicability: ["applicability"],
    },
  ]);
  assert.deepEqual(projected.constraints, [
    { id: "c1", text: "Stay inside", evidenceRefs: [ref] },
  ]);
  assert.deepEqual(projected.uncertainties, ["Water unknown"]);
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

test("caps entries and scans newest first", async () => {
  const entries = [
    entry(1, toolMessage("msg_1", LARGE)),
    entry(2, toolMessage("msg_2", LARGE)),
    entry(3, toolMessage("msg_3", LARGE)),
  ];
  const plan = await buildProjectionPlan(
    {
      sessions: sessionsOf(entries),
      options: { minProjectedChars: 10, maxEntries: 2 },
    },
    SESSION
  );
  assert.ok(plan !== undefined);
  assert.deepEqual(
    plan.entries.map((item) => item.sourceMessageId),
    ["msg_3", "msg_2"]
  );
});

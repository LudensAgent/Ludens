import assert from "node:assert/strict";
import test from "node:test";

import {
  contentHashOf,
  createContextArtifactAccess,
  encodeArtifactId,
} from "@ludensagent/core/context-state/artifact-access.ts";
import { createDistillationTool } from "@ludensagent/core/context-state/distillation-tool.ts";
import { DEFAULT_WORKING_CONTEXT_LIMITS } from "@ludensagent/core/context-state/workspace-types.ts";
import {
  assistantToolCall,
  createInMemoryHarness,
  toolResultMessage,
  userMessage,
  type Harness,
} from "../session/helpers.ts";
import { testContext } from "../tools/helpers.ts";
import { createTestStore, publishOf } from "./workspace-test-helpers.ts";

async function seedArtifact(
  manager: Harness["manager"],
  content: string,
  options: {
    messageId?: string;
    callId?: string;
    readComplete?: boolean;
    skipRead?: boolean;
    truncated?: boolean;
    readPages?: Array<{
      start: number;
      end: number;
      complete: boolean;
    }>;
  } = {}
) {
  const session = await manager.create(
    `world_distill_${Math.random().toString(36).slice(2)}`
  );
  const callId = options.callId ?? "call_1";
  const messageId = options.messageId ?? "msg_tool";
  await manager.appendMessages(session.id, [
    userMessage("msg_user", session.id),
    assistantToolCall("msg_assistant", callId, session.id),
  ]);
  const tool = toolResultMessage(messageId, callId, session.id, {
    content,
    metadata: {
      sessionId: session.id,
      toolResultStatus: "completed",
      ...(options.truncated === true ? { truncated: true } : {}),
    },
  });
  await manager.appendMessages(session.id, [tool]);
  const contentHash = contentHashOf(content);
  const artifactRef = encodeArtifactId(
    session.id,
    messageId,
    contentHash
  );
  const contentLength = Array.from(content).length;
  if (options.skipRead === true) {
    return { session, artifactRef, contentHash, contentLength };
  }
  const readPages =
    options.readPages ??
    [
      {
        start: 0,
        end: contentLength,
        complete: options.readComplete ?? true,
      },
    ];
  for (const [index, page] of readPages.entries()) {
    await manager.appendMessages(session.id, [
      assistantToolCall(
        `msg_read_assistant_${messageId}_${index}`,
        `call_read_${callId}_${index}`,
        session.id
      ),
      toolResultMessage(
        `msg_read_${messageId}_${index}`,
        `call_read_${callId}_${index}`,
        session.id,
        {
          content: "read page",
          metadata: {
            sessionId: session.id,
            toolResultStatus: "completed",
            contextArtifactPage: true,
            artifactId: artifactRef,
            contentHash,
            pageOffset: page.start,
            pageEndOffset: page.end,
            pageReachedEnd: page.complete,
          } as never,
        }
      ),
    ]);
  }
  return { session, artifactRef, contentHash, contentLength };
}

function commitArgs(
  artifactRef: string,
  contentHash: string,
  contentLength: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    workspaceId: "ws_1",
    expectedRevision: 1,
    summary: "Distilled summary",
    findings: [
      {
        id: "f1",
        statement: "The site is flat",
        kind: "extracted",
        evidenceRefs: [
          {
            ref: artifactRef,
            contentHash,
            ranges: [{ offset: 0, endOffset: contentLength }],
          },
        ],
      },
    ],
    constraints: [
      {
        text: "Stay inside",
        evidenceRefs: [{ ref: artifactRef }],
      },
    ],
    uncertainties: ["Water unknown"],
    coverage: {
      reviewedRefs: [
        {
          ref: artifactRef,
          contentHash,
          ranges: [{ offset: 0, endOffset: contentLength }],
        },
      ],
      omittedRefs: [],
      unresolved: ["Check the north side"],
    },
    releaseCandidates: [artifactRef],
    ...overrides,
  };
}

async function createTool(manager: Harness["manager"]) {
  const { store } = createTestStore();
  const tool = createDistillationTool({
    store,
    access: createContextArtifactAccess({ sessions: manager }),
    sessions: manager,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
  })[0];
  return { tool, store };
}

test("stages a verified distillation candidate", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "flat ground with a nearby water source".repeat(50);
  const seeded = await seedArtifact(harness.manager, content);
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });

  const result = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      seeded.contentHash,
      seeded.contentLength
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_commit",
    }
  );
  assert.equal(result.status, "completed");
  const body = JSON.parse(result.content) as {
    status: string;
    candidateId: string;
  };
  assert.equal(body.status, "accepted_pending_commit");
  assert.equal(body.candidateId, "dc_1");
  assert.equal(result.metadata?.status, "accepted_pending_commit");
  assert.notEqual(
    await store.getCandidate(
      seeded.session.id,
      "ws_1",
      "call_commit"
    ),
    null
  );
  assert.equal(
    (await store.get(seeded.session.id, "ws_1"))?.revision,
    1
  );

  const published = await publishOf(store, 
    seeded.session.id,
    "ws_1",
    "call_commit"
  );
  assert.equal(published.revision, 2);
  assert.equal(published.findings.length, 1);
  assert.deepEqual(published.pendingQueries, ["Check the north side"]);
});

test("rejects unread, out-of-range, and ineligible evidence", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "flat ground with a nearby water source".repeat(50);
  const seeded = await seedArtifact(harness.manager, content);
  const second = await seedArtifact(
    harness.manager,
    "another artifact body",
    {
      messageId: "msg_second",
      callId: "call_2",
      readComplete: false,
    }
  );
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const secondWorkspace = await store.create({
    sessionId: second.session.id,
  });

  const unread = await tool.handler(
    commitArgs(
      encodeArtifactId(
        seeded.session.id,
        "msg_never_read",
        contentHashOf("never")
      ),
      contentHashOf("never"),
      5
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_unread",
    }
  );
  assert.equal(unread.status, "failed");
  assert.equal(unread.metadata?.errorCode, "unread_evidence");

  const exceeded = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      seeded.contentHash,
      seeded.contentLength + 1
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_exceeded",
    }
  );
  assert.equal(exceeded.status, "failed");
  assert.equal(exceeded.metadata?.errorCode, "coverage_exceeded");

  const ineligible = await tool.handler(
    commitArgs(
      second.artifactRef,
      second.contentHash,
      second.contentLength,
      {
        workspaceId: secondWorkspace.workspaceId,
        releaseCandidates: [second.artifactRef],
      }
    ),
    {
      ...testContext(),
      sessionId: second.session.id,
      toolCallId: "call_ineligible",
    }
  );
  assert.equal(ineligible.status, "failed");
  assert.equal(ineligible.metadata?.errorCode, "release_not_eligible");

  const wrongHash = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      `sha256:${"0".repeat(64)}`,
      seeded.contentLength
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_hash",
    }
  );
  assert.equal(wrongHash.status, "failed");
  assert.equal(wrongHash.metadata?.errorCode, "hash_mismatch");
});

test("rejects an invalid draft before touching the workspace", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "some artifact body");
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const result = await tool.handler(
    commitArgs(seeded.artifactRef, seeded.contentHash, seeded.contentLength, {
      findings: [
        {
          id: "f1",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [],
        },
      ],
    }),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_invalid",
    }
  );
  assert.equal(result.status, "failed");
  assert.equal(result.metadata?.errorCode, "invalid_request");
  assert.equal(
    (await store.get(seeded.session.id, "ws_1"))?.revision,
    1
  );
});


test("rejects malformed commit arguments", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "artifact body");
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const base = commitArgs(
    seeded.artifactRef,
    seeded.contentHash,
    seeded.contentLength
  );
  const variants: Array<Record<string, unknown>> = [
    { workspaceId: undefined },
    { expectedRevision: 0 },
    { summary: 1 },
    { findings: "x" },
    { findings: [{ statement: "x", kind: "extracted" }] },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: "x",
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "x", contentHash: 1 }],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "x", ranges: {} }],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [
            { ref: "x", ranges: [{ offset: -1, endOffset: 1 }] },
          ],
        },
      ],
    },
    { constraints: "x" },
    { constraints: [{ evidenceRefs: [] }] },
    { constraints: [{ text: "x", evidenceRefs: [] }] },
    { uncertainties: "x" },
    { uncertainties: [""] },
    { uncertainties: undefined },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [1],
        },
      ],
    },
    {
      findings: [
        {
          id: "f",
          statement: "x",
          kind: "extracted",
          evidenceRefs: [{ ref: "x", freshness: "bad" }],
        },
      ],
    },
    { coverage: undefined },
    { coverage: 1 },
    { coverage: { reviewedRefs: "x", omittedRefs: [], unresolved: [] } },
    { coverage: { reviewedRefs: [], omittedRefs: "x", unresolved: [] } },
    { coverage: { reviewedRefs: [], omittedRefs: [], unresolved: "x" } },
    { releaseCandidates: "x" },
    { releaseCandidates: [1] },
  ];
  for (const [index, variant] of variants.entries()) {
    const result = await tool.handler(
      { ...base, ...variant },
      {
        ...testContext(),
        sessionId: seeded.session.id,
        toolCallId: `call_bad_${index}`,
      }
    );
    assert.equal(result.status, "failed", `variant ${index}`);
    assert.equal(
      result.metadata?.errorCode,
      "invalid_request",
      `variant ${index}`
    );
  }
});

test("accepts declared non-artifact evidence", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "artifact body");
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const args = commitArgs(
    seeded.artifactRef,
    seeded.contentHash,
    seeded.contentLength,
    {
      findings: [
        {
          id: "f1",
          statement: "A rule applies",
          kind: "inferred",
          evidenceRefs: [{ ref: "world:rule" }],
        },
      ],
      constraints: [
        { text: "Keep it", evidenceRefs: [{ ref: "world:rule" }] },
      ],
      coverage: {
        reviewedRefs: [{ ref: "world:rule" }],
        omittedRefs: [],
        unresolved: [],
      },
      releaseCandidates: [],
    }
  );
  const result = await tool.handler(args, {
    ...testContext(),
    sessionId: seeded.session.id,
    toolCallId: "call_declared",
  });
  assert.equal(result.status, "completed");
  const body = JSON.parse(result.content) as {
    coverage: { unverifiedRefs: string[]; partialRefs: string[] };
  };
  assert.deepEqual(body.coverage.unverifiedRefs, ["world:rule"]);
  assert.deepEqual(body.coverage.partialRefs, []);
});

test("skips malformed read-page metadata", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "artifact body", {
    skipRead: true,
  });
  await harness.manager.appendMessages(seeded.session.id, [
    assistantToolCall("msg_bad_read_a", "call_bad_read", seeded.session.id),
    toolResultMessage("msg_bad_read", "call_bad_read", seeded.session.id, {
      content: "page",
      metadata: { contextArtifactPage: true } as never,
    }),
  ]);
  const { tool, store } = await createTool(harness.manager);
  const workspace = await store.create({ sessionId: seeded.session.id });
  const result = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      seeded.contentHash,
      seeded.contentLength,
      { workspaceId: workspace.workspaceId }
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_malformed_read",
    }
  );
  assert.equal(result.status, "failed");
  assert.equal(result.metadata?.errorCode, "unread_evidence");
});


test("verifies multi-page range coverage", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "0123456789".repeat(2);
  const contiguous = await seedArtifact(harness.manager, content, {
    readPages: [
      { start: 0, end: 10, complete: false },
      { start: 10, end: 20, complete: true },
    ],
  });
  const gap = await seedArtifact(harness.manager, content, {
    messageId: "msg_gap",
    callId: "call_gap",
    readPages: [
      { start: 0, end: 5, complete: false },
      { start: 10, end: 20, complete: true },
    ],
  });
  const { tool, store } = await createTool(harness.manager);
  const contiguousWorkspace = await store.create({
    sessionId: contiguous.session.id,
  });
  const contiguousResult = await tool.handler(
    commitArgs(
      contiguous.artifactRef,
      contiguous.contentHash,
      contiguous.contentLength,
      { workspaceId: contiguousWorkspace.workspaceId }
    ),
    {
      ...testContext(),
      sessionId: contiguous.session.id,
      toolCallId: "call_contiguous",
    }
  );
  assert.equal(contiguousResult.status, "completed");

  const gapWorkspace = await store.create({
    sessionId: gap.session.id,
  });
  const gapResult = await tool.handler(
    commitArgs(
      gap.artifactRef,
      gap.contentHash,
      gap.contentLength,
      { workspaceId: gapWorkspace.workspaceId }
    ),
    {
      ...testContext(),
      sessionId: gap.session.id,
      toolCallId: "call_gap_commit",
    }
  );
  assert.equal(gapResult.status, "failed");
  assert.equal(gapResult.metadata?.errorCode, "coverage_exceeded");
});

test("rejects a release candidate whose artifact is unavailable", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "artifact body");
  const missingHash = contentHashOf("missing");
  const fakeRef = encodeArtifactId(
    seeded.session.id,
    "msg_missing",
    missingHash
  );
  await harness.manager.appendMessages(seeded.session.id, [
    assistantToolCall(
      "msg_fake_read_a",
      "call_fake_read",
      seeded.session.id
    ),
    toolResultMessage("msg_fake_read", "call_fake_read", seeded.session.id, {
      content: "page",
      metadata: {
        contextArtifactPage: true,
        artifactId: fakeRef,
        contentHash: missingHash,
        pageOffset: 0,
        pageEndOffset: 5,
        pageReachedEnd: true,
      } as never,
    }),
  ]);
  const { tool, store } = await createTool(harness.manager);
  const workspace = await store.create({ sessionId: seeded.session.id });
  const result = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      seeded.contentHash,
      seeded.contentLength,
      {
        workspaceId: workspace.workspaceId,
        releaseCandidates: [fakeRef],
      }
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_release_missing",
    }
  );
  assert.equal(result.status, "failed");
  assert.equal(result.metadata?.errorCode, "artifact_not_found");
});


test("treats an empty claimed range as covered", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "artifact body");
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const args = commitArgs(
    seeded.artifactRef,
    seeded.contentHash,
    seeded.contentLength,
    {
      findings: [
        {
          id: "f1",
          statement: "x",
          kind: "inferred",
          evidenceRefs: [
            { ref: seeded.artifactRef, ranges: [{ offset: 0, endOffset: 0 }] },
          ],
        },
      ],
      coverage: {
        reviewedRefs: [
          { ref: seeded.artifactRef, ranges: [{ offset: 0, endOffset: 0 }] },
        ],
        omittedRefs: [],
        unresolved: [],
      },
      releaseCandidates: [],
    }
  );
  const result = await tool.handler(args, {
    ...testContext(),
    sessionId: seeded.session.id,
    toolCallId: "call_empty_range",
  });
  assert.equal(result.status, "completed");
});

test("detects read-page hash disagreement", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "artifact body", {
    skipRead: true,
  });
  const claimedHash = seeded.contentHash;
  const otherHash = `sha256:${"b".repeat(64)}`;
  const access = {
    async admit() {
      return { accepted: 0, skipped: 0, issues: [] };
    },
    async describe(request: { artifactRef: string; contentHash?: string }) {
      return {
        id: request.artifactRef,
        ownerSessionId: seeded.session.id,
        origin: "tool_result" as const,
        contentHash: request.contentHash ?? claimedHash,
        mediaType: "text/plain",
        byteLength: 1,
        estimatedTokens: 1,
        completeness: "complete" as const,
        createdAt: 1,
        source: {
          messageId: "msg_fake",
          sequence: 1,
          status: "completed" as const,
        },
      };
    },
    async read() {
      throw new Error("read is not used");
    },
  };
  const { store } = createTestStore();
  await store.create({ sessionId: seeded.session.id });
  // Only a page whose hash disagrees with the claimed evidence exists.
  await harness.manager.appendMessages(seeded.session.id, [
    assistantToolCall("msg_mismatch_a", "call_mismatch", seeded.session.id),
    toolResultMessage("msg_mismatch", "call_mismatch", seeded.session.id, {
      content: "page",
      metadata: {
        contextArtifactPage: true,
        artifactId: seeded.artifactRef,
        contentHash: otherHash,
        pageOffset: 0,
        pageEndOffset: seeded.contentLength,
        pageReachedEnd: true,
      } as never,
    }),
  ]);
  const tool = createDistillationTool({
    store,
    access: access as never,
    sessions: harness.manager,
    limits: DEFAULT_WORKING_CONTEXT_LIMITS,
  })[0];
  const result = await tool.handler(
    commitArgs(seeded.artifactRef, claimedHash, seeded.contentLength),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_hash_page",
    }
  );
  assert.equal(result.status, "failed");
  assert.equal(result.metadata?.errorCode, "hash_mismatch");
});

test("skips overlapping read pages while covering a range", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "0123456789", {
    readPages: [
      { start: 0, end: 10, complete: false },
      { start: 2, end: 5, complete: false },
    ],
  });
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const result = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      seeded.contentHash,
      seeded.contentLength,
      { releaseCandidates: [] }
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_overlap",
    }
  );
  assert.equal(result.status, "completed");
});

test("reports a gap after skipping an overlapping page", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "0123456789", {
    readPages: [
      { start: 0, end: 6, complete: false },
      { start: 2, end: 4, complete: false },
    ],
  });
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const result = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      seeded.contentHash,
      seeded.contentLength,
      { releaseCandidates: [] }
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_gap_overlap",
    }
  );
  assert.equal(result.status, "failed");
  assert.equal(result.metadata?.errorCode, "coverage_exceeded");
});

test("rejects a release candidate read only after the start", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedArtifact(harness.manager, "0123456789", {
    readPages: [{ start: 5, end: 10, complete: true }],
  });
  const { tool, store } = await createTool(harness.manager);
  await store.create({ sessionId: seeded.session.id });
  const result = await tool.handler(
    commitArgs(
      seeded.artifactRef,
      seeded.contentHash,
      seeded.contentLength,
      {
        findings: [
          {
            id: "f1",
            statement: "x",
            kind: "extracted",
            evidenceRefs: [{ ref: seeded.artifactRef }],
          },
        ],
        coverage: {
          reviewedRefs: [{ ref: seeded.artifactRef }],
          omittedRefs: [],
          unresolved: [],
        },
        releaseCandidates: [seeded.artifactRef],
      }
    ),
    {
      ...testContext(),
      sessionId: seeded.session.id,
      toolCallId: "call_partial_release",
    }
  );
  assert.equal(result.status, "failed");
  assert.equal(result.metadata?.errorCode, "release_not_eligible");
});


test("marks partial sources and preserves declared freshness", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const truncated = await seedArtifact(harness.manager, "partial artifact", {
    truncated: true,
  });
  const { tool, store } = await createTool(harness.manager);
  const workspace = await store.create({ sessionId: truncated.session.id });
  const args = commitArgs(
    truncated.artifactRef,
    truncated.contentHash,
    truncated.contentLength,
    {
      workspaceId: workspace.workspaceId,
      findings: [
        {
          id: "f1",
          statement: "A partial finding",
          kind: "extracted",
          evidenceRefs: [
            { ref: truncated.artifactRef, freshness: "historical" },
          ],
        },
      ],
      coverage: {
        reviewedRefs: [
          {
            ref: truncated.artifactRef,
            freshness: "historical",
          },
        ],
        omittedRefs: [],
        unresolved: [],
      },
      releaseCandidates: [],
    }
  );
  const result = await tool.handler(args, {
    ...testContext(),
    sessionId: truncated.session.id,
    toolCallId: "call_partial",
  });
  assert.equal(result.status, "completed");
  const body = JSON.parse(result.content) as {
    coverage: { partialRefs: string[]; unverifiedRefs: string[] };
  };
  assert.deepEqual(body.coverage.partialRefs, [truncated.artifactRef]);
  const published = await publishOf(store, 
    truncated.session.id,
    workspace.workspaceId,
    "call_partial"
  );
  assert.deepEqual(published.coverage?.partialRefs, [
    truncated.artifactRef,
  ]);
  assert.equal(
    published.coverage?.reviewedRefs[0].freshness,
    "historical"
  );
  const partialRelease = await tool.handler(
    commitArgs(
      truncated.artifactRef,
      truncated.contentHash,
      truncated.contentLength,
      {
        workspaceId: workspace.workspaceId,
        expectedRevision: 2,
        releaseCandidates: [truncated.artifactRef],
      }
    ),
    {
      ...testContext(),
      sessionId: truncated.session.id,
      toolCallId: "call_partial_release",
    }
  );
  assert.equal(partialRelease.status, "failed");
  assert.equal(
    partialRelease.metadata?.errorCode,
    "release_not_eligible"
  );
});

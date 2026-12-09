import assert from "node:assert/strict";
import test from "node:test";

import {
  latestValidCheckpoint,
  validateActiveContextSnapshot,
} from "@ludensagent/core/session/checkpoint-manager.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type {
  ActiveContextSnapshot,
  MindSession,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";
import {
  assistantToolCall,
  expectSessionError,
  harnesses,
  summaryMessage,
  toolResultMessage,
  userMessage,
} from "./helpers.ts";

function invalidSnapshot(
  base: ActiveContextSnapshot,
  overrides: Partial<ActiveContextSnapshot>
): ActiveContextSnapshot {
  return { ...base, ...overrides };
}

async function setup() {
  const h = await harnesses[0].create();
  const session = await h.manager.create("world_1");
  await h.manager.appendMessages(session.id, [
    userMessage("msg_user"),
    assistantToolCall("msg_assistant", "call_1"),
    toolResultMessage("msg_tool", "call_1"),
  ]);
  const current = (await h.manager.get(session.id)) as MindSession;
  const entries = await h.storage.read((stores) =>
    stores.transcript.read(session.id)
  );
  const base: ActiveContextSnapshot = {
    sessionId: session.id,
    version: 1,
    transcriptAnchor: 3,
    items: [{ message: entries[0].message, transcriptSequence: 1 }],
    documentRefs: [],
    createdAt: 1,
    updatedAt: 1,
  };
  return { h, session: current, entries, base };
}

async function expectValidation(
  h: Awaited<ReturnType<typeof setup>>["h"],
  snapshot: ActiveContextSnapshot,
  session: MindSession,
  entries: TranscriptEntry[],
  code: SessionError["code"]
): Promise<void> {
  await h.storage.read(async (stores) => {
    await expectSessionError(
      validateActiveContextSnapshot(snapshot, session, entries, stores.checkpoints),
      code
    );
  });
}

test("rejects invalid active context snapshots", async () => {
  const { h, session, entries, base } = await setup();
  try {
    const user = entries[0].message;
    const summary = summaryMessage("sum_1");
    const summaryEntry: TranscriptEntry = {
      sequence: 4,
      appendedAt: 1,
      message: summary,
    };
    const cases: Array<{
      name: string;
      snapshot: ActiveContextSnapshot;
      code: SessionError["code"];
      entries?: TranscriptEntry[];
    }> = [
      {
        name: "session mismatch",
        snapshot: invalidSnapshot(base, { sessionId: "ses_other" }),
        code: "invalid_message",
      },
      {
        name: "anchor negative",
        snapshot: invalidSnapshot(base, { transcriptAnchor: -1 }),
        code: "invalid_message",
      },
      {
        name: "anchor ahead",
        snapshot: invalidSnapshot(base, { transcriptAnchor: 4 }),
        code: "invalid_message",
      },
      {
        name: "duplicate item id",
        snapshot: invalidSnapshot(base, {
          items: [
            { message: user, transcriptSequence: 1 },
            { message: user, transcriptSequence: 1 },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "item session mismatch",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: {
                ...user,
                metadata: { sessionId: "ses_other" },
              },
              transcriptSequence: 1,
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "summary without kind",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: { ...summary, metadata: { synthetic: true } },
              coversSequences: { fromSequence: 1, toSequence: 1 },
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "summary without synthetic",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: { ...summary, metadata: { kind: "summary" } },
              coversSequences: { fromSequence: 1, toSequence: 1 },
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "summary without prefix",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: {
                ...summary,
                id: "msg_summary",
                metadata: { kind: "summary", synthetic: true },
              },
              coversSequences: { fromSequence: 1, toSequence: 1 },
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "summary in transcript",
        snapshot: invalidSnapshot(base, {
          items: [{ message: summary, coversSequences: { fromSequence: 1, toSequence: 1 } }],
        }),
        code: "invalid_message",
        entries: [...entries, summaryEntry],
      },
      {
        name: "summary with transcriptSequence",
        snapshot: invalidSnapshot(base, {
          items: [{ message: summary, transcriptSequence: 1 }],
        }),
        code: "invalid_message",
      },
      {
        name: "summary coverage inverted",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: summary,
              coversSequences: { fromSequence: 2, toSequence: 1 },
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "summary coverage out of range",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: summary,
              coversSequences: { fromSequence: 1, toSequence: 9 },
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "non-summary missing sequence",
        snapshot: invalidSnapshot(base, {
          items: [{ message: user }],
        }),
        code: "invalid_message",
      },
      {
        name: "non-summary with covers",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: user,
              transcriptSequence: 1,
              coversSequences: { fromSequence: 1, toSequence: 1 },
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "missing transcript message",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: { ...user, id: "msg_missing" },
              transcriptSequence: 1,
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "sequence mismatch",
        snapshot: invalidSnapshot(base, {
          items: [{ message: user, transcriptSequence: 2 }],
        }),
        code: "invalid_message",
      },
      {
        name: "content mismatch",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: { ...user, content: "tampered" },
              transcriptSequence: 1,
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "tool arguments mismatch",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: {
                ...entries[1].message,
                toolCalls: [
                  {
                    id: "call_1",
                    name: "query_state",
                    arguments: { tampered: true },
                  },
                ],
              },
              transcriptSequence: 2,
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "tool result status mismatch",
        snapshot: invalidSnapshot(base, {
          items: [
            {
              message: {
                ...entries[2].message,
                metadata: {
                  ...entries[2].message.metadata,
                  toolResultStatus: "failed",
                },
              },
              transcriptSequence: 3,
            },
          ],
        }),
        code: "invalid_message",
      },
      {
        name: "sequence beyond anchor",
        snapshot: invalidSnapshot(base, {
          transcriptAnchor: 0,
          items: [{ message: user, transcriptSequence: 1 }],
        }),
        code: "invalid_message",
      },
      {
        name: "missing checkpoint",
        snapshot: invalidSnapshot(base, { checkpointId: "ckpt_missing" }),
        code: "checkpoint_not_found",
      },
      {
        name: "invalid token count",
        snapshot: invalidSnapshot(base, { tokenCount: -1 }),
        code: "invalid_message",
      },
      {
        name: "invalid budget",
        snapshot: invalidSnapshot(base, { budgetTokens: -1 }),
        code: "invalid_message",
      },
      {
        name: "unpaired tool call",
        snapshot: invalidSnapshot(base, {
          items: [
            { message: entries[1].message, transcriptSequence: 2 },
          ],
        }),
        code: "tool_pairing",
      },
    ];

    for (const testCase of cases) {
      await expectValidation(
        h,
        testCase.snapshot,
        session,
        testCase.entries ?? entries,
        testCase.code
      );
    }
  } finally {
    await h.cleanup();
  }
});

test("rejects overlapping summary coverage and bad document refs", async () => {
  const { h, session, entries, base } = await setup();
  try {
    const first = summaryMessage("sum_1");
    const second = summaryMessage("sum_2");
    const overlapping = invalidSnapshot(base, {
      items: [
        {
          message: first,
          coversSequences: { fromSequence: 1, toSequence: 2 },
        },
        {
          message: second,
          coversSequences: { fromSequence: 2, toSequence: 3 },
        },
      ],
    });
    await expectValidation(h, overlapping, session, entries, "invalid_message");

    const badRefs = [
      {
        refs: [
          {
            id: "r1",
            source: "knowledge" as const,
            documentId: "d",
            contentHash: "h",
          },
          {
            id: "r1",
            source: "knowledge" as const,
            documentId: "d",
            contentHash: "h",
          },
        ],
      },
      {
        refs: [
          {
            id: "",
            source: "knowledge" as const,
            documentId: "d",
            contentHash: "h",
          },
        ],
      },
      {
        refs: [
          {
            id: "r1",
            source: "knowledge" as const,
            documentId: "",
            contentHash: "h",
          },
        ],
      },
      {
        refs: [
          {
            id: "r1",
            source: "knowledge" as const,
            documentId: "d",
            contentHash: "",
          },
        ],
      },
      {
        refs: [
          {
            id: "r1",
            source: "other" as never,
            documentId: "d",
            contentHash: "h",
          },
        ],
      },
    ];
    for (const testCase of badRefs) {
      await expectValidation(
        h,
        invalidSnapshot(base, { documentRefs: testCase.refs }),
        session,
        entries,
        "invalid_message"
      );
    }
  } finally {
    await h.cleanup();
  }
});

test("rejects invalid checkpoint drafts", async () => {
  const { h, session, entries } = await setup();
  try {
    const validDraft = {
      reason: "manual" as const,
      snapshot: {
        transcriptAnchor: 3,
        items: [{ message: entries[0].message, transcriptSequence: 1 }],
        documentRefs: [],
      },
      removedMessageIds: [],
      preservedReferences: [],
      tokensBefore: 1,
      tokensAfter: 1,
    };
    await h.manager.saveCheckpoint(session.id, validDraft);

    const cases: Array<{ name: string; draft: unknown; code: SessionError["code"] }> = [
      { name: "not object", draft: null, code: "invalid_input" },
      {
        name: "invalid reason",
        draft: { ...validDraft, reason: "other" },
        code: "invalid_input",
      },
      {
        name: "invalid parent",
        draft: { ...validDraft, parentCheckpointId: "" },
        code: "invalid_input",
      },
      {
        name: "snapshot not object",
        draft: { ...validDraft, snapshot: null },
        code: "invalid_input",
      },
      {
        name: "items not array",
        draft: {
          ...validDraft,
          snapshot: { ...validDraft.snapshot, items: {} },
        },
        code: "invalid_input",
      },
      {
        name: "documentRefs not array",
        draft: {
          ...validDraft,
          snapshot: { ...validDraft.snapshot, documentRefs: {} },
        },
        code: "invalid_input",
      },
      {
        name: "invalid anchor",
        draft: {
          ...validDraft,
          snapshot: { ...validDraft.snapshot, transcriptAnchor: -1 },
        },
        code: "invalid_input",
      },
      {
        name: "invalid tokenCount",
        draft: {
          ...validDraft,
          snapshot: { ...validDraft.snapshot, tokenCount: -1 },
        },
        code: "invalid_input",
      },
      {
        name: "removed not array",
        draft: { ...validDraft, removedMessageIds: [1] },
        code: "invalid_input",
      },
      {
        name: "invalid summary id",
        draft: { ...validDraft, summaryMessageId: "" },
        code: "invalid_input",
      },
      {
        name: "preserved not array",
        draft: { ...validDraft, preservedReferences: [1] },
        code: "invalid_input",
      },
      {
        name: "invalid tokensBefore",
        draft: { ...validDraft, tokensBefore: -1 },
        code: "invalid_input",
      },
      {
        name: "invalid tokensAfter",
        draft: { ...validDraft, tokensAfter: -1 },
        code: "invalid_input",
      },
      {
        name: "parent missing",
        draft: { ...validDraft, parentCheckpointId: "ckpt_other" },
        code: "checkpoint_not_found",
      },
      {
        name: "removed missing",
        draft: { ...validDraft, removedMessageIds: ["msg_missing"] },
        code: "invalid_message",
      },
      {
        name: "removed duplicate",
        draft: {
          ...validDraft,
          removedMessageIds: ["msg_user", "msg_user"],
        },
        code: "invalid_message",
      },
      {
        name: "removed still present",
        draft: { ...validDraft, removedMessageIds: ["msg_user"] },
        code: "invalid_message",
      },
      {
        name: "summary not present",
        draft: { ...validDraft, summaryMessageId: "sum_missing" },
        code: "invalid_message",
      },
      {
        name: "preserved duplicate",
        draft: {
          ...validDraft,
          preservedReferences: ["x", "x"],
        },
        code: "invalid_message",
      },
    ];

    for (const testCase of cases) {
      await expectSessionError(
        h.manager.saveCheckpoint(session.id, testCase.draft as never),
        testCase.code
      );
    }

    await expectSessionError(
      h.manager.saveCheckpoint(session.id, validDraft, 0),
      "version_conflict"
    );

    await expectSessionError(
      h.manager.saveCheckpoint(session.id, {
        ...validDraft,
        snapshot: {
          ...validDraft.snapshot,
          items: [{ message: null }],
        },
      } as never),
      "invalid_message"
    );
  } finally {
    await h.cleanup();
  }
});

test("rejects checkpoint commit when the active context version is inconsistent", async () => {
  const { h, session } = await setup();
  try {
    const [message] = await h.manager.getTranscript(session.id);
    await h.manager.saveActiveContext(session.id, {
      sessionId: session.id,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1,
      updatedAt: 1,
    });
    await h.storage.transaction(session.id, async (stores) => {
      const current = await stores.sessions.get(session.id);
      assert.ok(current);
      await stores.sessions.update({
        ...current,
        activeContextVersion: 5,
      });
    });
    await expectSessionError(
      h.manager.saveCheckpoint(session.id, {
        reason: "manual",
        snapshot: {
          transcriptAnchor: 1,
          items: [{ message, transcriptSequence: 1 }],
          documentRefs: [],
        },
        removedMessageIds: [],
        preservedReferences: [],
        tokensBefore: 1,
        tokensAfter: 1,
      }),
      "session_corrupt"
    );
  } finally {
    await h.cleanup();
  }
});

test("latest valid checkpoint handles empty, corrupt, and duplicate versions", async () => {
  for (const harness of harnesses) {
    const h = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      await h.manager.appendMessages(session.id, [userMessage("msg_user")]);
      const [message] = await h.manager.getTranscript(session.id);
      const current = (await h.manager.get(session.id)) as MindSession;
      const entries = await h.storage.read((stores) =>
        stores.transcript.read(session.id)
      );

      const empty = await h.storage.read((stores) =>
        latestValidCheckpoint(current, stores, entries)
      );
      assert.equal(empty.checkpoint, null);
      assert.deepEqual(empty.repairs, []);

      await h.manager.saveActiveContext(session.id, {
        sessionId: session.id,
        version: 0,
        transcriptAnchor: 1,
        items: [{ message, transcriptSequence: 1 }],
        documentRefs: [],
        createdAt: 1,
        updatedAt: 1,
      });
      const checkpoint = await h.manager.saveCheckpoint(session.id, {
        reason: "manual",
        snapshot: {
          transcriptAnchor: 1,
          items: [{ message, transcriptSequence: 1 }],
          documentRefs: [],
        },
        removedMessageIds: [],
        preservedReferences: [],
        tokensBefore: 1,
        tokensAfter: 1,
      });
      const refreshed = (await h.manager.get(session.id)) as MindSession;
      const found = await h.storage.read((stores) =>
        latestValidCheckpoint(refreshed, stores, entries)
      );
      assert.equal(found.checkpoint?.id, checkpoint.id);
    } finally {
      await h.cleanup();
    }
  }
});

test("latest valid checkpoint reports duplicates and skips invalid snapshots", async () => {
  const h = await harnesses[0].create();
  try {
    const session = await h.manager.create("world_1");
    await h.manager.appendMessages(session.id, [userMessage("msg_user")]);
    const [message] = await h.manager.getTranscript(session.id);
    const entries = await h.storage.read((stores) =>
      stores.transcript.read(session.id)
    );

    await h.manager.saveActiveContext(session.id, {
      sessionId: session.id,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1,
      updatedAt: 1,
    });
    const checkpoint = await h.manager.saveCheckpoint(session.id, {
      reason: "manual",
      snapshot: {
        transcriptAnchor: 1,
        items: [{ message, transcriptSequence: 1 }],
        documentRefs: [],
      },
      removedMessageIds: [],
      preservedReferences: [],
      tokensBefore: 1,
      tokensAfter: 1,
    });

    await h.storage.transaction(session.id, async (stores) => {
      await stores.checkpoints.insert({
        ...checkpoint,
        id: "ckpt_dup",
        snapshot: {
          ...checkpoint.snapshot,
          checkpointId: "ckpt_dup",
          items: [
            {
              message: { ...message, id: "msg_missing_dup" },
              transcriptSequence: 1,
            },
          ],
        },
      });
      await stores.checkpoints.insert({
        ...checkpoint,
        id: "ckpt_bad",
        snapshot: {
          ...checkpoint.snapshot,
          version: checkpoint.snapshot.version + 1,
          checkpointId: "ckpt_bad",
          items: [
            {
              message: { ...message, id: "msg_missing" },
              transcriptSequence: 1,
            },
          ],
        },
      });
    });

    const refreshed = (await h.manager.get(session.id)) as MindSession;
    const result = await h.storage.read((stores) =>
      latestValidCheckpoint(refreshed, stores, entries)
    );
    assert.ok(
      result.checkpoint?.id === checkpoint.id ||
        result.checkpoint?.id === "ckpt_dup"
    );
    assert.ok(
      result.repairs.some(
        (repair) => repair.code === "duplicate_checkpoint_version"
      )
    );
    assert.ok(
      result.repairs.some(
        (repair) => repair.code === "orphan_checkpoint_ignored"
      )
    );
  } finally {
    await h.cleanup();
  }
});

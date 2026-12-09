import assert from "node:assert/strict";
import test from "node:test";

import {
  createContextCompactor,
  type ContextCompactor,
} from "@ludensagent/core/context/compactor.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { createDeterministicSummaryGenerator } from "@ludensagent/core/context/summary.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import { truncateTextToTokens } from "@ludensagent/core/context/truncate.ts";
import type {
  ContextSummaryGenerator,
  ContextSummaryInput,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  MindSession,
  TranscriptEntry,
} from "@ludensagent/core/session/types.ts";
import { createInMemoryHarness } from "../session/helpers.ts";

const estimator = createTokenEstimator({
  asciiCharsPerToken: 4,
  cjkCharsPerToken: 1,
  digitCharsPerToken: 1,
  punctuationCharsPerToken: 1,
  jsonCharsPerToken: 1,
  otherCharsPerToken: 1,
  messageOverhead: 0,
  toolOverhead: 0,
  safetyRatio: 1,
});

const user = (
  id: string,
  content: string,
  createdAt = 1
): MindMessage => ({
  id,
  role: "user",
  content,
  createdAt,
});

const assistant = (
  id: string,
  content: string,
  createdAt = 2
): MindMessage => ({
  id,
  role: "assistant",
  content,
  createdAt,
});

const tool = (
  id: string,
  toolCallId: string,
  content: string,
  createdAt = 3,
  metadata: Record<string, unknown> = { toolResultStatus: "completed" }
): MindMessage => ({
  id,
  role: "tool",
  toolCallId,
  content,
  createdAt,
  metadata: metadata as MindMessage["metadata"],
});

interface Harness {
  manager: SessionManager;
  session: MindSession;
  entries: TranscriptEntry[];
  cleanup(): Promise<void>;
}

async function createHarness(messages: MindMessage[]): Promise<Harness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  await base.manager.appendMessages(session.id, messages);
  const entries = await base.manager.getTranscriptEntries(session.id);
  return {
    manager: base.manager,
    session,
    entries,
    cleanup: base.cleanup,
  };
}

function createCompactor(
  sessions: SessionManager,
  overrides: {
    summaryGenerator?: ContextSummaryGenerator;
    clock?: () => number;
    generateMessageId?: (prefix: "sum") => string;
  } = {}
): ContextCompactor {
  let summarySequence = 0;
  let clockValue = 5000;
  return createContextCompactor({
    sessions,
    tokenEstimator: estimator,
    summaryGenerator:
      overrides.summaryGenerator ??
      createDeterministicSummaryGenerator(estimator),
    clock:
      overrides.clock ??
      (() => {
        clockValue += 1;
        return clockValue;
      }),
    generateMessageId:
      overrides.generateMessageId ??
      ((prefix) => `${prefix}_${++summarySequence}`),
  });
}

const baseMessages = (): MindMessage[] => [
  user("msg_old_u", "a".repeat(4_000), 1),
  assistant("msg_old_a", "b".repeat(4_000), 2),
  user("msg_cur_u", "current question", 3),
  assistant("msg_cur_a", "current answer", 4),
];

test("compaction summarizes a removable prefix and preserves the current turn", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const compactor = createCompactor(harness.manager);
    const result = await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 50,
      focus: {},
    });

    assert.equal(result.checkpointId, "ckpt_1");
    assert.equal(result.summaryMessageId, "sum_1");
    assert.deepEqual(result.removedMessageIds, ["msg_old_u", "msg_old_a"]);
    assert.ok(result.tokensAfter < result.tokensBefore);
    assert.ok(result.tokensAfter <= 50);

    const active = await harness.manager.getActiveContext(harness.session.id);
    assert.equal(active.items.length, 3);
    assert.equal(active.items[0].message.id, "sum_1");
    assert.deepEqual(active.items[0].coversSequences, {
      fromSequence: 1,
      toSequence: 2,
    });
    assert.equal(active.transcriptAnchor, 4);
    assert.equal(
      (await harness.manager.getTranscript(harness.session.id)).length,
      4
    );

    const checkpoint = await harness.manager.getCheckpoint(
      harness.session.id,
      result.checkpointId
    );
    assert.equal(checkpoint?.reason, "compaction");
    assert.equal(checkpoint?.summaryMessageId, "sum_1");
    assert.deepEqual(checkpoint?.removedMessageIds, [
      "msg_old_u",
      "msg_old_a",
    ]);
    assert.deepEqual(result.trace?.removedGroupIds, [
      "group:seq:1",
      "group:seq:2",
    ]);
    assert.deepEqual(result.trace?.retainedGroupIds, [
      "group:seq:3",
      "group:seq:4",
    ]);
    assert.equal(result.trace?.summaryMessageId, "sum_1");
    assert.deepEqual(
      active.items[0].message.metadata?.contextRefs,
      ["msg_old_u", "msg_old_a"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction keeps tool-call groups whole", async () => {
  const harness = await createHarness([
    user("msg_old_u", "a".repeat(400), 1),
    {
      id: "msg_call",
      role: "assistant",
      createdAt: 2,
      toolCalls: [
        { id: "call_1", name: "inspect", arguments: {} },
        { id: "call_2", name: "inspect", arguments: {} },
      ],
    },
    tool("msg_t1", "call_1", "one", 3),
    tool("msg_t2", "call_2", "two", 4),
    user("msg_cur_u", "current question", 5),
    assistant("msg_cur_a", "current answer", 6),
  ]);
  try {
    const compactor = createCompactor(harness.manager);
    const result = await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 36,
      focus: {},
    });

    const removed = new Set(result.removedMessageIds);
    assert.deepEqual(
      ["msg_call", "msg_t1", "msg_t2"].filter((id) => removed.has(id)),
      ["msg_call", "msg_t1", "msg_t2"]
    );

    const active = await harness.manager.getActiveContext(harness.session.id);
    const retainedIds = active.items
      .filter((item) => !item.message.id.startsWith("sum_"))
      .map((item) => item.message.id);
    assert.deepEqual(retainedIds, ["msg_cur_u", "msg_cur_a"]);
  } finally {
    await harness.cleanup();
  }
});

test("compaction preserves focus and execution references", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const compactor = createCompactor(harness.manager);
    const result = await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 400,
      focus: {
        goal: {
          id: "goal_1",
          description: "reach safety",
          status: "active",
          constraints: ["do not attack"],
        },
        stateSummary: "near the gate",
        activeTaskIds: ["task_1"],
        activeExternalExecutionIds: ["exec_1"],
        importantDecisions: [
          {
            id: "decision_1",
            summary: "avoid the north road",
            references: ["goal:goal_1"],
          },
        ],
      },
    });

    for (const reference of [
      "goal:goal_1",
      "constraint:goal_1:0",
      "execution:exec_1",
      "decision:decision_1",
    ]) {
      assert.ok(
        result.preservedReferences.includes(reference),
        `${reference} is preserved`
      );
    }
    const active = await harness.manager.getActiveContext(harness.session.id);
    const summary = active.items[0].message.content ?? "";
    assert.match(summary, /Goal: reach safety/);
    assert.match(summary, /do not attack/);
    assert.match(summary, /Current state: near the gate/);
    assert.match(summary, /Active tasks: task_1/);
    assert.match(summary, /decision_1/);
    assert.match(summary, /goal:goal_1/);
    assert.match(summary, /exec_1/);
    assert.match(summary, /Outcome: unknown/);
    assert.match(summary, /Unresolved \/ unknown/);
  } finally {
    await harness.cleanup();
  }
});

test("compaction preserves active document references", async () => {
  const harness = await createHarness(baseMessages());
  try {
    await harness.manager.saveActiveContext(harness.session.id, {
      sessionId: harness.session.id,
      version: 0,
      transcriptAnchor: 0,
      items: [],
      documentRefs: [
        {
          id: "ref_1",
          source: "knowledge",
          documentId: "doc_1",
          contentHash: "hash",
        },
      ],
      createdAt: 0,
      updatedAt: 0,
    });

    const compactor = createCompactor(harness.manager);
    const result = await compactor.compact({
      sessionId: harness.session.id,
      reason: "maintenance",
      targetTokens: 100,
      focus: {},
    });
    assert.ok(result.preservedReferences.includes("document:ref_1"));
    const active = await harness.manager.getActiveContext(harness.session.id);
    assert.deepEqual(active.documentRefs, [
      {
        id: "ref_1",
        source: "knowledge",
        documentId: "doc_1",
        contentHash: "hash",
      },
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a second compaction replaces the previous summary coverage", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const compactor = createCompactor(harness.manager);
    await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 50,
      focus: {},
    });
    await harness.manager.appendMessages(harness.session.id, [
      user("msg_new_u", "new question", 5),
      assistant("msg_new_a", "new answer", 6),
    ]);

    const result = await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 30,
      focus: {},
    });

    const active = await harness.manager.getActiveContext(harness.session.id);
    const summaries = active.items.filter((item) =>
      item.message.id.startsWith("sum_")
    );
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].message.id, result.summaryMessageId);
    assert.notEqual(result.summaryMessageId, "sum_1");
    assert.ok(summaries[0].coversSequences !== undefined);
    assert.equal(summaries[0].coversSequences.fromSequence, 1);
  } finally {
    await harness.cleanup();
  }
});

test("compaction fails closed without a safe cut or budget reduction", async () => {
  const harness = await createHarness([
    user("msg_u", "a".repeat(400), 1),
    assistant("msg_a", "b".repeat(400), 2),
  ]);
  try {
    const compactor = createCompactor(harness.manager);
    await assert.rejects(
      compactor.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 10,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        return true;
      }
    );

    const active = await harness.manager.getActiveContext(harness.session.id);
    assert.deepEqual(active.items, []);
  } finally {
    await harness.cleanup();
  }

  const within = await createHarness(baseMessages());
  try {
    const compactor = createCompactor(within.manager);
    await assert.rejects(
      compactor.compact({
        sessionId: within.session.id,
        reason: "budget",
        targetTokens: 100_000,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        assert.match(error.message, /already within/);
        return true;
      }
    );
  } finally {
    await within.cleanup();
  }
});

test("compaction is atomic on checkpoint failure and conflict", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const conflict = createCompactor({
      ...harness.manager,
      saveCheckpoint: async () => {
        throw new SessionError("version_conflict", "conflict");
      },
    });
    await assert.rejects(
      conflict.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "checkpoint_conflict");
        return true;
      }
    );
    assert.deepEqual(
      (await harness.manager.getActiveContext(harness.session.id)).items,
      []
    );

    const failing = createCompactor({
      ...harness.manager,
      saveCheckpoint: async () => {
        throw new SessionError("invalid_message", "bad checkpoint");
      },
    });
    await assert.rejects(
      failing.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction honors cancellation before saving", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const controller = new AbortController();
    controller.abort();
    const compactor = createCompactor(harness.manager);
    await assert.rejects(
      compactor.compact(
        {
          sessionId: harness.session.id,
          reason: "budget",
          targetTokens: 50,
          focus: {},
        },
        controller.signal
      ),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "cancelled");
        return true;
      }
    );

    const live = new AbortController();
    let calls = 0;
    const aborting: ContextSummaryGenerator = {
      generate: async () => {
        calls += 1;
        live.abort();
        throw new ContextError("cancelled", "stop");
      },
    };
    const abortingCompactor = createCompactor(harness.manager, {
      summaryGenerator: aborting,
    });
    await assert.rejects(
      abortingCompactor.compact(
        {
          sessionId: harness.session.id,
          reason: "budget",
          targetTokens: 50,
          focus: {},
        },
        live.signal
      ),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "cancelled");
        return true;
      }
    );
    assert.ok(calls > 0);
    assert.deepEqual(
      (await harness.manager.getActiveContext(harness.session.id)).items,
      []
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction validates boundary input and signals", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const compactor = createCompactor(harness.manager);
    const cases: unknown[] = [
      null,
      { sessionId: "", reason: "budget", targetTokens: 1, focus: {} },
      {
        sessionId: harness.session.id,
        reason: "other",
        targetTokens: 1,
        focus: {},
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 0,
        focus: {},
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 1.5,
        focus: {},
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 1,
        focus: null,
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: { goal: { id: "g" } },
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {
          goal: { id: "g", description: "d", constraints: "x" },
        },
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: { activeExternalExecutionIds: "exec_1" },
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: { importantDecisions: [{ id: "d" }] },
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: { stateSummary: 1 },
      },
      {
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
        turnId: 1,
      },
    ];
    for (const input of cases) {
      await assert.rejects(
        compactor.compact(input as never),
        (error: unknown) => {
          assert.ok(error instanceof ContextError);
          assert.equal(error.code, "invalid_request");
          return true;
        }
      );
    }
    await assert.rejects(
      compactor.compact(
        {
          sessionId: harness.session.id,
          reason: "budget",
          targetTokens: 50,
          focus: {},
        },
        {} as AbortSignal
      ),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "invalid_request");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction maps session and checkpoint lookup failures", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const missing = createCompactor({
      ...harness.manager,
      get: async () => null,
    });
    await assert.rejects(
      missing.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "session_unavailable");
        return true;
      }
    );

    const contextFailing = createCompactor({
      ...harness.manager,
      getActiveContext: async () => {
        throw new Error("context down");
      },
    });
    await assert.rejects(
      contextFailing.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "session_unavailable");
        return true;
      }
    );

    const transcriptFailing = createCompactor({
      ...harness.manager,
      getTranscriptEntries: async () => {
        throw new Error("transcript down");
      },
    });
    await assert.rejects(
      transcriptFailing.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "session_unavailable");
        return true;
      }
    );

    const refsFailing = createCompactor({
      ...harness.manager,
      listOpenExecutionRefs: async () => {
        throw new Error("refs down");
      },
    });
    await assert.rejects(
      refsFailing.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "session_unavailable");
        return true;
      }
    );

    const compactor = createCompactor(harness.manager);
    await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 50,
      focus: {},
    });
    const checkpointFailing = createCompactor({
      ...harness.manager,
      getCheckpoint: async () => {
        throw new Error("checkpoint down");
      },
    });
    await assert.rejects(
      checkpointFailing.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "session_unavailable");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction maps checkpoint save errors", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const closed = createCompactor({
      ...harness.manager,
      saveCheckpoint: async () => {
        throw new SessionError("session_closed", "closed");
      },
    });
    await assert.rejects(
      closed.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "session_unavailable");
        return true;
      }
    );

    const generic = createCompactor({
      ...harness.manager,
      saveCheckpoint: async () => {
        throw new Error("save down");
      },
    });
    await assert.rejects(
      generic.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction supports manual reason and assistant-only history", async () => {
  const manualHarness = await createHarness(baseMessages());
  try {
    const compactor = createCompactor(manualHarness.manager);
    const result = await compactor.compact({
      sessionId: manualHarness.session.id,
      reason: "manual",
      targetTokens: 50,
      focus: {},
    });
    const checkpoint = await manualHarness.manager.getCheckpoint(
      manualHarness.session.id,
      result.checkpointId
    );
    assert.equal(checkpoint?.reason, "manual");
  } finally {
    await manualHarness.cleanup();
  }

  const assistantHarness = await createHarness([
    assistant("msg_a1", "a".repeat(4_000), 1),
    assistant("msg_a2", "b".repeat(4_000), 2),
    assistant("msg_a3", "current", 3),
  ]);
  try {
    const compactor = createCompactor(assistantHarness.manager);
    const result = await compactor.compact({
      sessionId: assistantHarness.session.id,
      reason: "budget",
      targetTokens: 50,
      focus: {},
    });
    assert.ok(result.tokensAfter <= 50);
    const active = await assistantHarness.manager.getActiveContext(
      assistantHarness.session.id
    );
    assert.equal(active.transcriptAnchor, 3);
    assert.deepEqual(
      active.items
        .filter((item) => !item.message.id.startsWith("sum_"))
        .map((item) => item.message.id),
      ["msg_a3"]
    );
  } finally {
    await assistantHarness.cleanup();
  }
});

test("compaction protects groups correlated with the current turn", async () => {
  const harness = await createHarness([
    assistant("msg_old", "a".repeat(4_000), 1),
    {
      id: "msg_cur",
      role: "assistant",
      content: "current",
      createdAt: 2,
      metadata: { turnId: "turn_1" },
    },
    assistant("msg_after", "after", 3),
  ]);
  try {
    const compactor = createCompactor(harness.manager);
    const result = await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 50,
      focus: {},
      turnId: "turn_1",
    });
    const active = await harness.manager.getActiveContext(harness.session.id);
    assert.deepEqual(
      active.items
        .filter((item) => !item.message.id.startsWith("sum_"))
        .map((item) => item.message.id),
      ["msg_cur", "msg_after"]
    );
    assert.deepEqual(result.removedMessageIds, ["msg_old"]);
  } finally {
    await harness.cleanup();
  }
});

test("compaction fails on an unresolved retained tool call", async () => {
  const harness = await createHarness([
    user("msg_old_u", "a".repeat(4_000), 1),
    assistant("msg_old_a", "b".repeat(4_000), 2),
    user("msg_cur_u", "current question", 3),
    assistant("msg_cur_a", "current answer", 4),
    {
      id: "msg_pending",
      role: "assistant",
      createdAt: 5,
      toolCalls: [{ id: "call_1", name: "inspect", arguments: {} }],
    },
  ]);
  try {
    const compactor = createCompactor(harness.manager);
    await assert.rejects(
      compactor.compact({
        sessionId: harness.session.id,
        reason: "budget",
        targetTokens: 60,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        assert.match(error.message, /unresolved tool call/);
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction protects open external executions", async () => {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_exec");
  const turn = await base.manager.createTurn(session.id, {
    type: "scheduled",
    reason: "x",
  });
  await base.manager.updateTurnStatus(session.id, turn.id, "running");
  const run = await base.manager.createRun(session.id, turn.id, "fast");
  await base.manager.updateRunStatus(session.id, run.id, "running");
  await base.manager.appendMessages(session.id, [
    user("msg_old_u", "a".repeat(4_000), 1),
    assistant("msg_old_a", "b".repeat(4_000), 2),
    {
      id: "msg_call",
      role: "assistant",
      createdAt: 3,
      metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
      toolCalls: [{ id: "call_1", name: "move", arguments: {} }],
    },
    tool("msg_tool", "call_1", "started", 4, {
      toolResultStatus: "running",
      externalExecutionId: "exec_1",
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
    }),
    user("msg_cur_u", "current question", 5),
    assistant("msg_cur_a", "current answer", 6),
  ]);
  await base.manager.recordExecutionRef({
    externalExecutionId: "exec_1",
    sessionId: session.id,
    turnId: turn.id,
    runId: run.id,
    toolCallId: "call_1",
    capability: "move",
    status: "running",
    startedAt: 1,
    updatedAt: 2,
  });

  try {
    const compactor = createCompactor(base.manager);
    const result = await compactor.compact({
      sessionId: session.id,
      reason: "budget",
      targetTokens: 150,
      focus: { activeExternalExecutionIds: ["exec_1"] },
    });
    assert.ok(result.preservedReferences.includes("execution:exec_1"));
    const active = await base.manager.getActiveContext(session.id);
    const retained = active.items
      .filter((item) => !item.message.id.startsWith("sum_"))
      .map((item) => item.message.id);
    assert.deepEqual(retained, [
      "msg_call",
      "msg_tool",
      "msg_cur_u",
      "msg_cur_a",
    ]);
    assert.match(active.items[0].message.content ?? "", /exec_1/);
  } finally {
    await base.cleanup();
  }
});

test("compaction fails on unusable previous summaries or missing sequences", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const summary = (id: string): MindMessage => ({
      id,
      role: "assistant",
      content: "old summary",
      createdAt: 1,
      metadata: { synthetic: true, kind: "summary" },
    });
    const withActive = (active: unknown): SessionManager => ({
      ...harness.manager,
      getActiveContext: async () => active as never,
    });
    const cases: Array<{
      name: string;
      active: unknown;
      targetTokens: number;
    }> = [
      {
        name: "summary without coverage",
        targetTokens: 120,
        active: {
          sessionId: harness.session.id,
          version: 0,
          transcriptAnchor: 4,
          items: [
            { message: summary("sum_old") },
            { message: user("msg_old_u", "a".repeat(400), 1), transcriptSequence: 1 },
            {
              message: assistant("msg_old_a", "b".repeat(400), 2),
              transcriptSequence: 2,
            },
            {
              message: user("msg_cur_u", "current", 3),
              transcriptSequence: 3,
            },
            {
              message: assistant("msg_cur_a", "answer", 4),
              transcriptSequence: 4,
            },
          ],
          documentRefs: [],
          createdAt: 0,
          updatedAt: 0,
        },
      },
      {
        name: "retained summary",
        targetTokens: 25,
        active: {
          sessionId: harness.session.id,
          version: 0,
          transcriptAnchor: 4,
          items: [
            { message: user("msg_old_u", "a".repeat(400), 1), transcriptSequence: 1 },
            {
              message: assistant("msg_old_a", "b".repeat(400), 2),
              transcriptSequence: 2,
            },
            {
              message: summary("sum_old"),
              coversSequences: { fromSequence: 1, toSequence: 2 },
            },
            {
              message: user("msg_cur_u", "current", 3),
              transcriptSequence: 3,
            },
            {
              message: assistant("msg_cur_a", "answer", 4),
              transcriptSequence: 4,
            },
          ],
          documentRefs: [],
          createdAt: 0,
          updatedAt: 0,
        },
      },
      {
        name: "removed message without sequence",
        targetTokens: 120,
        active: {
          sessionId: harness.session.id,
          version: 0,
          transcriptAnchor: 4,
          items: [
            { message: user("msg_old_u", "a".repeat(400), 1) },
            {
              message: assistant("msg_old_a", "b".repeat(400), 2),
              transcriptSequence: 2,
            },
            {
              message: user("msg_cur_u", "current", 3),
              transcriptSequence: 3,
            },
            {
              message: assistant("msg_cur_a", "answer", 4),
              transcriptSequence: 4,
            },
          ],
          documentRefs: [],
          createdAt: 0,
          updatedAt: 0,
        },
      },
      {
        name: "sequence gap",
        targetTokens: 100,
        active: {
          sessionId: harness.session.id,
          version: 0,
          transcriptAnchor: 5,
          items: [
            { message: user("msg_old_u", "a".repeat(400), 1), transcriptSequence: 1 },
            {
              message: assistant("msg_old_a", "b".repeat(400), 3),
              transcriptSequence: 3,
            },
            {
              message: user("msg_cur_u", "current", 4),
              transcriptSequence: 4,
            },
            {
              message: assistant("msg_cur_a", "answer", 5),
              transcriptSequence: 5,
            },
          ],
          documentRefs: [],
          createdAt: 0,
          updatedAt: 0,
        },
      },
      {
        name: "retained message without sequence",
        targetTokens: 120,
        active: {
          sessionId: harness.session.id,
          version: 0,
          transcriptAnchor: 4,
          items: [
            { message: user("msg_old_u", "a".repeat(400), 1), transcriptSequence: 1 },
            {
              message: assistant("msg_old_a", "b".repeat(400), 2),
              transcriptSequence: 2,
            },
            { message: user("msg_cur_u", "current", 3) },
            {
              message: assistant("msg_cur_a", "answer", 4),
              transcriptSequence: 4,
            },
          ],
          documentRefs: [],
          createdAt: 0,
          updatedAt: 0,
        },
      },
    ];

    for (const { name, active, targetTokens } of cases) {
      const compactor = createCompactor(withActive(active));
      await assert.rejects(
        compactor.compact({
          sessionId: harness.session.id,
          reason: "budget",
          targetTokens,
          focus: {},
        }),
        (error: unknown) => {
          assert.ok(error instanceof ContextError, name);
          assert.equal(error.code, "compaction_failed", name);
          return true;
        }
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("compaction rejects invalid or unusable summary generators", async () => {
  const harness = await createHarness(baseMessages());
  try {
    const baseInput = {
      sessionId: harness.session.id,
      reason: "budget" as const,
      targetTokens: 50,
      focus: {},
    };

    const badId = createCompactor(harness.manager, {
      generateMessageId: () => "bad",
    });
    await assert.rejects(
      badId.compact(baseInput),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "summary_failed");
        return true;
      }
    );

    const emptyContent = createCompactor(harness.manager, {
      summaryGenerator: {
        generate: async () => ({ content: "", preservedReferences: [] }),
      },
    });
    await assert.rejects(
      emptyContent.compact(baseInput),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        return true;
      }
    );

    const hugeContent = createCompactor(harness.manager, {
      summaryGenerator: {
        generate: async () => ({
          content: "a".repeat(4_000),
          preservedReferences: [],
        }),
      },
    });
    await assert.rejects(
      hugeContent.compact(baseInput),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        return true;
      }
    );

    const missingRefs = createCompactor(harness.manager, {
      summaryGenerator: {
        generate: async () => ({ content: "ok", preservedReferences: [] }),
      },
    });
    await assert.rejects(
      missingRefs.compact({
        ...baseInput,
        focus: { goal: { id: "goal_1", description: "reach" } },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "summary_failed");
        assert.match(error.message, /missing required references/);
        return true;
      }
    );

    const throwing = createCompactor(harness.manager, {
      summaryGenerator: {
        generate: async () => {
          throw new Error("generator down");
        },
      },
    });
    await assert.rejects(
      throwing.compact(baseInput),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "summary_failed");
        return true;
      }
    );

    const summaryError = createCompactor(harness.manager, {
      summaryGenerator: {
        generate: async () => {
          throw new ContextError("summary_failed", "summary down");
        },
      },
    });
    await assert.rejects(
      summaryError.compact(baseInput),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "summary_failed");
        return true;
      }
    );

    const controller = new AbortController();
    const aborting = createCompactor(harness.manager, {
      summaryGenerator: {
        generate: async () => {
          controller.abort();
          return { content: "ok", preservedReferences: [] };
        },
      },
    });
    await assert.rejects(
      aborting.compact(baseInput, controller.signal),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "cancelled");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("compaction fails with no messages and handles late cancellation", async () => {
  const empty = await createInMemoryHarness();
  const emptySession = await empty.manager.create("world_empty");
  try {
    const compactor = createCompactor(empty.manager);
    await assert.rejects(
      compactor.compact({
        sessionId: emptySession.id,
        reason: "budget",
        targetTokens: 50,
        focus: {},
      }),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "compaction_failed");
        assert.match(error.message, /no messages/);
        return true;
      }
    );
  } finally {
    await empty.cleanup();
  }

  const harness = await createHarness(baseMessages());
  try {
    const afterLoad = new AbortController();
    const afterLoadCompactor = createCompactor({
      ...harness.manager,
      getActiveContext: async () => {
        const active = await harness.manager.getActiveContext(
          harness.session.id
        );
        afterLoad.abort();
        return active;
      },
    });
    await assert.rejects(
      afterLoadCompactor.compact(
        {
          sessionId: harness.session.id,
          reason: "budget",
          targetTokens: 50,
          focus: {},
        },
        afterLoad.signal
      ),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "cancelled");
        return true;
      }
    );

    const loopHarness = await createHarness([
      user("msg_o1", "a".repeat(4_000), 1),
      assistant("msg_o2", "b".repeat(4_000), 2),
      user("msg_m1", "c".repeat(4_000), 3),
      assistant("msg_m2", "d".repeat(4_000), 4),
      user("msg_c1", "current question", 5),
      assistant("msg_c2", "current answer", 6),
    ]);
    try {
      const inLoop = new AbortController();
      const inLoopCompactor = createCompactor(loopHarness.manager, {
        summaryGenerator: {
          generate: async () => ({
            content: "a".repeat(4_000),
            preservedReferences: [],
          }),
        },
        generateMessageId: () => {
          inLoop.abort();
          return "sum_loop";
        },
      });
      await assert.rejects(
        inLoopCompactor.compact(
          {
            sessionId: loopHarness.session.id,
            reason: "budget",
            targetTokens: 2_100,
            focus: {},
          },
          inLoop.signal
        ),
        (error: unknown) => {
          assert.ok(error instanceof ContextError);
          assert.equal(error.code, "cancelled");
          return true;
        }
      );
    } finally {
      await loopHarness.cleanup();
    }

    const beforeSave = new AbortController();
    const beforeSaveCompactor = createCompactor(harness.manager, {
      summaryGenerator: {
        generate: async () => ({ content: "ok", preservedReferences: [] }),
      },
      generateMessageId: () => {
        beforeSave.abort();
        return "sum_save";
      },
    });
    await assert.rejects(
      beforeSaveCompactor.compact(
        {
          sessionId: harness.session.id,
          reason: "budget",
          targetTokens: 50,
          focus: {},
        },
        beforeSave.signal
      ),
      (error: unknown) => {
        assert.ok(error instanceof ContextError);
        assert.equal(error.code, "cancelled");
        return true;
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("summary generation observes cancellation during truncation", async () => {
  const controller = new AbortController();
  let aborted = false;
  const abortingEstimator = {
    ...estimator,
    estimateText: (text: string) => {
      const tokens = estimator.estimateText(text);
      if (!aborted) {
        aborted = true;
        controller.abort();
      }
      return tokens;
    },
  };
  const generator = createDeterministicSummaryGenerator(abortingEstimator);
  const input: ContextSummaryInput = {
    sessionId: "ses_1",
    reason: "budget",
    focus: {},
    activeExecutions: [],
    preservedReferences: [],
    documentRefs: [],
    previousSummaries: [],
    removedMessages: [user("msg_u", "a".repeat(400), 1)],
    retainedMessages: [],
    covers: { fromSequence: 1, toSequence: 1 },
    targetTokens: 40,
  };
  await assert.rejects(
    generator.generate(input, controller.signal),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "cancelled");
      return true;
    }
  );
});

test("compaction uses the default clock when none is injected", async () => {
  const harness = await createHarness(baseMessages());
  try {
    let summarySequence = 0;
    const compactor = createContextCompactor({
      sessions: harness.manager,
      tokenEstimator: estimator,
      summaryGenerator: createDeterministicSummaryGenerator(estimator),
      generateMessageId: (prefix) => `${prefix}_${++summarySequence}`,
    });
    const result = await compactor.compact({
      sessionId: harness.session.id,
      reason: "budget",
      targetTokens: 50,
      focus: {},
    });
    assert.ok(result.summaryMessageId.startsWith("sum_"));
  } finally {
    await harness.cleanup();
  }
});

test("truncation keeps fitting text and marks cut text", () => {
  assert.deepEqual(truncateTextToTokens("abcd", 10, estimator), {
    content: "abcd",
    tokenCount: 1,
  });
  assert.equal(truncateTextToTokens("abcd", 0, estimator), null);
  assert.equal(truncateTextToTokens("a".repeat(400), 1, estimator), null);
  const cut = truncateTextToTokens("a".repeat(400), 12, estimator);
  assert.ok(cut !== null);
  assert.match(cut.content, /\[…truncated…\]/);
  assert.ok(estimator.estimateText(cut.content) <= 12);
});

test("deterministic summary includes facts, evidence, and references", async () => {
  const generator = createDeterministicSummaryGenerator(estimator);
  const input: ContextSummaryInput = {
    sessionId: "ses_1",
    reason: "budget",
    focus: {
      goal: {
        id: "goal_1",
        description: "reach safety",
        status: "active",
        constraints: ["do not attack"],
      },
      stateSummary: "near the gate",
      activeTaskIds: ["task_1"],
      importantDecisions: [
        {
          id: "decision_1",
          summary: "avoid north",
          references: ["goal:goal_1"],
        },
        { id: "decision_2", summary: "no references" },
      ],
    },
    activeExecutions: [
      {
        externalExecutionId: "exec_run",
        status: "running",
        capability: "move",
      },
      { externalExecutionId: "exec_unknown", status: "unknown" },
      { externalExecutionId: "exec_done", status: "completed" },
    ],
    preservedReferences: ["goal:goal_0"],
    documentRefs: [
      {
        id: "ref_1",
        source: "knowledge",
        documentId: "doc_1",
        contentHash: "hash",
      },
    ],
    previousSummaries: [
      {
        messageId: "sum_0",
        content: "previous summary",
        covers: { fromSequence: 1, toSequence: 2 },
      },
    ],
    removedMessages: [
      user("msg_u", "old question", 1),
      {
        id: "msg_call",
        role: "assistant",
        createdAt: 2,
        toolCalls: [{ id: "call_1", name: "inspect", arguments: {} }],
      },
      tool("msg_t", "call_1", "failed", 3, {
        toolResultStatus: "failed",
        externalExecutionId: "exec_run",
        errorCode: "E1",
      }),
      tool("msg_t2", "call_2", "pending", 4, {
        toolResultStatus: "unknown",
      }),
      {
        id: "msg_empty_calls",
        role: "assistant",
        content: "no calls",
        createdAt: 5,
        toolCalls: [],
      },
    ],
    retainedMessages: [],
    covers: { fromSequence: 1, toSequence: 3 },
    targetTokens: 500,
  };

  const draft = await generator.generate(input);
  assert.match(draft.content, /Goal: reach safety/);
  assert.match(draft.content, /do not attack/);
  assert.match(draft.content, /Current state: near the gate/);
  assert.match(draft.content, /Active tasks: task_1/);
  assert.match(draft.content, /decision_1/);
  assert.match(draft.content, /goal:goal_1/);
  assert.match(draft.content, /External execution exec_run: running/);
  assert.match(draft.content, /Outcome: unknown/);
  assert.match(draft.content, /Previous summary sum_0/);
  assert.match(draft.content, /Removed transcript evidence \(quoted facts\)/);
  assert.match(draft.content, /Unresolved \/ unknown/);
  assert.match(draft.content, /Tool result msg_t2: unknown/);
  assert.match(draft.content, /Tool calls: call_1 \(inspect\)/);
  assert.match(draft.content, /Result status: failed/);
  assert.match(draft.content, /Error code: E1/);
  assert.match(draft.content, /References:/);
  assert.ok(draft.preservedReferences.includes("goal:goal_0"));
  assert.ok(draft.preservedReferences.includes("goal:goal_1"));
  assert.ok(draft.preservedReferences.includes("constraint:goal_1:0"));
  assert.ok(draft.preservedReferences.includes("decision:decision_1"));
  assert.ok(draft.preservedReferences.includes("execution:exec_run"));
  assert.ok(draft.preservedReferences.includes("document:ref_1"));

  const truncated = await generator.generate({
    ...input,
    targetTokens: 400,
  });
  assert.match(truncated.content, /\[…truncated…\]/);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    generator.generate(input, controller.signal),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "cancelled");
      return true;
    }
  );

  await assert.rejects(
    generator.generate({ ...input, targetTokens: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof ContextError);
      assert.equal(error.code, "summary_failed");
      return true;
    }
  );

  const minimal = await generator.generate({
    sessionId: "ses_1",
    reason: "manual",
    focus: {
      goal: { id: "goal_min", description: "minimal", constraints: [] },
      activeTaskIds: [],
      importantDecisions: [],
    },
    activeExecutions: [],
    preservedReferences: [],
    documentRefs: [],
    previousSummaries: [],
    removedMessages: [],
    retainedMessages: [],
    covers: { fromSequence: 1, toSequence: 1 },
    targetTokens: 200,
  });
  assert.match(minimal.content, /Goal: minimal/);
  assert.equal(minimal.content.includes("Constraints:"), false);
  assert.equal(minimal.content.includes("Active tasks:"), false);
  assert.equal(minimal.content.includes("External executions:"), false);
  assert.equal(minimal.content.includes("Decisions:"), false);
  assert.equal(minimal.content.includes("Previous summary"), false);
  assert.equal(minimal.content.includes("Removed transcript evidence"), false);

  const constantEstimator = {
    estimateText: () => 100,
    estimateMessage: () => 1,
    estimateTool: () => 1,
  };
  const constantGenerator =
    createDeterministicSummaryGenerator(constantEstimator);
  const omitted = await constantGenerator.generate({
    sessionId: "ses_1",
    reason: "budget",
    focus: {},
    activeExecutions: [],
    preservedReferences: [],
    documentRefs: [],
    previousSummaries: [],
    removedMessages: [user("msg_u", "x", 1)],
    retainedMessages: [],
    covers: { fromSequence: 1, toSequence: 1 },
    targetTokens: 10_000,
  });
  assert.match(omitted.content, /\[content omitted\]/);

  const penaltyEstimator = {
    ...estimator,
    estimateText: (text: string) =>
      estimator.estimateText(text) +
      (text.includes("Context summary") &&
      text.includes("[…truncated…]")
        ? 50
        : 0),
  };
  const penaltyGenerator =
    createDeterministicSummaryGenerator(penaltyEstimator);
  const fallback = await penaltyGenerator.generate({
    sessionId: "ses_1",
    reason: "budget",
    focus: { goal: { id: "goal_fallback", description: "keep facts" } },
    activeExecutions: [],
    preservedReferences: [],
    documentRefs: [],
    previousSummaries: [],
    removedMessages: [user("msg_long", "a".repeat(400), 1)],
    retainedMessages: [],
    covers: { fromSequence: 1, toSequence: 1 },
    targetTokens: 100,
  });
  assert.match(fallback.content, /Goal: keep facts/);
  assert.equal(
    fallback.content.includes("Removed transcript evidence"),
    false
  );
});

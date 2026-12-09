import assert from "node:assert/strict";
import test from "node:test";

import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { Harness } from "./helpers.ts";
import {
  assistantToolCall,
  createClock,
  createIds,
  createInMemoryHarness,
  expectSessionError,
  harnesses,
  summaryMessage,
  toolResultMessage,
  userMessage,
} from "./helpers.ts";

for (const harness of harnesses) {
  test(`${harness.name}: session lifecycle and world-session uniqueness`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1", "adapter_1");
      assert.equal(session.status, "active");
      assert.equal(session.worldSessionId, "world_1");
      assert.equal(session.gameAdapterId, "adapter_1");
      assert.equal(session.currentGoalRef, undefined);

      assert.equal((await h.manager.get(session.id))?.id, session.id);
      assert.equal(
        (await h.manager.getByWorldSession("world_1"))?.id,
        session.id
      );
      assert.equal(await h.manager.get("ses_unknown"), null);
      assert.equal(await h.manager.getByWorldSession("world_unknown"), null);

      await expectSessionError(
        h.manager.create("world_1"),
        "session_already_exists"
      );
      await expectSessionError(
        h.manager.get("../escape"),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.create(""),
        "invalid_input"
      );

      await h.manager.suspend(session.id);
      assert.equal((await h.manager.get(session.id))?.status, "suspended");
      await h.manager.suspend(session.id);
      const restored = await h.manager.restore(session.id);
      assert.equal(restored.session.status, "active");

      await h.manager.close(session.id);
      assert.equal((await h.manager.get(session.id))?.status, "closed");
      await h.manager.close(session.id);
      await expectSessionError(
        h.manager.restore(session.id),
        "session_closed"
      );
      await expectSessionError(
        h.manager.create("world_1"),
        "session_already_exists"
      );
      await expectSessionError(
        h.manager.appendMessages(session.id, [userMessage("msg_1")]),
        "session_not_loaded"
      );
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: session writes require restore and reject active runs`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const otherManager = createSessionManager({
        storage: h.storage,
        clock: createClock(),
        generateId: createIds(),
      });
      await expectSessionError(
        otherManager.appendMessages(session.id, [userMessage("msg_1")]),
        "session_not_loaded"
      );

      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "go",
      });
      await h.manager.updateTurnStatus(session.id, turn.id, "running");
      await h.manager.createRun(session.id, turn.id, "fast");
      await expectSessionError(
        h.manager.suspend(session.id),
        "session_busy"
      );
      await expectSessionError(h.manager.close(session.id), "session_busy");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: transcript append, metadata, pairing, and search`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const appended = await h.manager.appendMessages(session.id, [
        userMessage("msg_user"),
        assistantToolCall("msg_assistant", "call_1"),
        toolResultMessage("msg_tool", "call_1"),
      ]);
      assert.deepEqual(appended, {
        firstSequence: 1,
        lastSequence: 3,
        version: 3,
      });

      const messages = await h.manager.getTranscript(session.id);
      assert.equal(messages.length, 3);
      assert.equal(messages[0].metadata?.sessionId, session.id);
      assert.equal(messages[1].metadata?.sessionId, session.id);

      const entries = await h.manager.getTranscriptEntries(session.id);
      assert.deepEqual(
        entries.map((entry) => entry.sequence),
        [1, 2, 3]
      );
      assert.deepEqual(
        entries.map((entry) => entry.message.id),
        ["msg_user", "msg_assistant", "msg_tool"]
      );
      assert.equal(new Set(entries.map((entry) => entry.appendedAt)).size, 1);

      const entryRange = await h.manager.getTranscriptEntries(session.id, {
        fromSequence: 2,
        toSequence: 2,
      });
      assert.deepEqual(
        entryRange.map((entry) => [entry.sequence, entry.message.id]),
        [[2, "msg_assistant"]]
      );

      const range = await h.manager.getTranscript(session.id, {
        fromSequence: 2,
        toSequence: 3,
      });
      assert.deepEqual(
        range.map((message) => message.id),
        ["msg_assistant", "msg_tool"]
      );

      const search = await h.manager.searchTranscript(session.id, "HELLO");
      assert.equal(search.length, 1);
      assert.equal(search[0].messageId, "msg_user");

      const emptySearch = await h.manager.searchTranscript(
        session.id,
        "   "
      );
      assert.deepEqual(emptySearch, []);

      await expectSessionError(
        h.manager.appendMessages(session.id, [
          summaryMessage("sum_1"),
        ]),
        "invalid_message"
      );
      await expectSessionError(
        h.manager.appendMessages(session.id, [
          toolResultMessage("msg_orphan", "call_missing"),
        ]),
        "tool_pairing"
      );
      await expectSessionError(
        h.manager.getTranscript(session.id, {
          fromSequence: 3,
          toSequence: 1,
        }),
        "invalid_input"
      );
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: limited transcript search stops matching after the first results`, async (t) => {
    const h = await harness.create();
    t.after(h.cleanup);
    const { id } = await h.manager.create("search");
    const contents = ["unrelated", "First HIT", "hit again", "unvisited suffix"];
    await h.manager.appendMessages(id, contents.map((content, index) =>
      userMessage(`msg_${index}`, id, { content })
    ));
    const lower = String.prototype.toLowerCase;
    t.mock.method(String.prototype, "toLowerCase", function (this: string) {
      assert.notEqual(this, "unvisited suffix", "search scanned past its limit");
      return lower.call(this);
    });
    const matches = await h.manager.searchTranscript(id, " HiT ", 2);
    assert.deepEqual(matches.map(({ sequence, snippet }) => [sequence, snippet]), [
      [2, "First HIT"], [3, "hit again"],
    ]);
  });

  test(`${harness.name}: pending tool calls block new non-tool messages`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      await h.manager.appendMessages(session.id, [
        assistantToolCall("msg_assistant", "call_1"),
      ]);
      await expectSessionError(
        h.manager.appendMessages(session.id, [
          userMessage("msg_user"),
        ]),
        "tool_pairing"
      );
      await h.manager.appendMessages(session.id, [
        toolResultMessage("msg_tool", "call_1"),
      ]);
      await h.manager.appendMessages(session.id, [
        userMessage("msg_user"),
      ]);
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: active context versioning and validation`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      await h.manager.appendMessages(session.id, [
        userMessage("msg_user"),
      ]);
      const [message] = await h.manager.getTranscript(session.id);

      const empty = await h.manager.getActiveContext(session.id);
      assert.equal(empty.version, 0);
      assert.deepEqual(empty.items, []);

      const saved = await h.manager.saveActiveContext(
        session.id,
        {
          sessionId: session.id,
          version: 0,
          transcriptAnchor: 1,
          items: [{ message, transcriptSequence: 1 }],
          documentRefs: [
            {
              id: "ref_1",
              source: "knowledge",
              documentId: "doc_1",
              contentHash: "hash",
            },
          ],
          tokenCount: 10,
          budgetTokens: 20,
          createdAt: 5000,
          updatedAt: 5000,
        },
        0
      );
      assert.equal(saved.version, 1);
      assert.equal(saved.createdAt, saved.updatedAt);
      assert.equal(saved.updatedAt, (await h.manager.get(session.id))?.updatedAt);

      await expectSessionError(
        h.manager.saveActiveContext(
          session.id,
          { ...saved, items: [{ message, transcriptSequence: 1 }] },
          0
        ),
        "version_conflict"
      );
      await expectSessionError(
        h.manager.saveActiveContext(session.id, {
          ...saved,
          transcriptAnchor: 2,
          items: [],
        }),
        "invalid_message"
      );
      await expectSessionError(
        h.manager.saveActiveContext(session.id, {
          ...saved,
          items: [
            {
              message: { ...message, id: "msg_missing" },
              transcriptSequence: 1,
            },
          ],
        }),
        "invalid_message"
      );

      const summary = summaryMessage("sum_1");
      const summarized = await h.manager.saveActiveContext(session.id, {
        ...saved,
        items: [
          {
            message: summary,
            coversSequences: { fromSequence: 1, toSequence: 1 },
          },
        ],
      });
      assert.equal(summarized.version, 2);
      assert.equal(summarized.items[0].message.id, "sum_1");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: checkpoints store lineage and removed transcript ids`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      await h.manager.appendMessages(session.id, [
        userMessage("msg_user"),
      ]);
      const [message] = await h.manager.getTranscript(session.id);
      const active = await h.manager.saveActiveContext(session.id, {
        sessionId: session.id,
        version: 0,
        transcriptAnchor: 1,
        items: [{ message, transcriptSequence: 1 }],
        documentRefs: [],
        createdAt: 1000,
        updatedAt: 1000,
      });

      const first = await h.manager.saveCheckpoint(session.id, {
        reason: "initial",
        snapshot: {
          transcriptAnchor: 1,
          items: [{ message, transcriptSequence: 1 }],
          documentRefs: [],
        },
        removedMessageIds: [],
        preservedReferences: [],
        tokensBefore: 10,
        tokensAfter: 10,
      });
      assert.equal(first.snapshot.version, active.version + 1);
      assert.equal(first.snapshot.checkpointId, first.id);

      const summary = summaryMessage("sum_1");
      const second = await h.manager.saveCheckpoint(session.id, {
        reason: "compaction",
        snapshot: {
          transcriptAnchor: 1,
          items: [
            {
              message: summary,
              coversSequences: { fromSequence: 1, toSequence: 1 },
            },
          ],
          documentRefs: [],
        },
        removedMessageIds: ["msg_user"],
        summaryMessageId: "sum_1",
        preservedReferences: ["knowledge:doc_1"],
        tokensBefore: 10,
        tokensAfter: 4,
      });
      assert.equal(second.snapshot.version, first.snapshot.version + 1);
      assert.equal(second.parentCheckpointId, first.id);

      const listed = await h.manager.listCheckpoints(session.id);
      assert.deepEqual(
        listed.map((checkpoint) => checkpoint.id),
        [first.id, second.id]
      );
      assert.equal(
        (await h.manager.getCheckpoint(session.id, first.id))?.id,
        first.id
      );
      assert.equal(
        await h.manager.getCheckpoint(session.id, "ckpt_missing"),
        null
      );

      const transcript = await h.manager.getTranscript(session.id);
      assert.equal(transcript.length, 1);

      await expectSessionError(
        h.manager.saveCheckpoint(session.id, {
          reason: "manual",
          snapshot: {
            transcriptAnchor: 1,
            items: [],
            documentRefs: [],
          },
          removedMessageIds: ["msg_missing"],
          preservedReferences: [],
          tokensBefore: 1,
          tokensAfter: 1,
        }),
        "invalid_message"
      );
      await expectSessionError(
        h.manager.saveCheckpoint(session.id, {
          reason: "manual",
          parentCheckpointId: "ckpt_missing",
          snapshot: {
            transcriptAnchor: 1,
            items: [],
            documentRefs: [],
          },
          removedMessageIds: [],
          preservedReferences: [],
          tokensBefore: 1,
          tokensAfter: 1,
        }),
        "checkpoint_not_found"
      );
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: turns, runs, counters, and transitions`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const turn = await h.manager.createTurn(session.id, {
        type: "scheduled",
        reason: "tick",
      });
      assert.equal(turn.status, "queued");

      await expectSessionError(
        h.manager.updateTurnStatus(session.id, turn.id, "completed"),
        "invalid_transition"
      );
      await h.manager.updateTurnStatus(session.id, turn.id, "running");
      const run = await h.manager.createRun(session.id, turn.id, "deliberate");
      assert.equal(run.reasoningMode, "deliberate");
      assert.equal(run.status, "queued");

      await expectSessionError(
        h.manager.createRun(session.id, turn.id, "fast"),
        "session_busy"
      );
      await h.manager.updateRunStatus(session.id, run.id, "running");
      const counted = await h.manager.incrementRunCounters(
        session.id,
        run.id,
        { modelCalls: 2, toolCalls: 1 }
      );
      assert.equal(counted.modelCallCount, 2);
      assert.equal(counted.toolCallCount, 1);

      await expectSessionError(
        h.manager.updateRunStatus(session.id, run.id, "completed", {
          message: "not failed",
        }),
        "invalid_transition"
      );
      await h.manager.updateRunStatus(session.id, run.id, "waiting_tool");
      await h.manager.updateRunStatus(session.id, run.id, "running");
      await h.manager.updateRunStatus(session.id, run.id, "completed");
      await expectSessionError(
        h.manager.incrementRunCounters(session.id, run.id, {
          modelCalls: 1,
        }),
        "invalid_transition"
      );
      await h.manager.updateTurnStatus(session.id, turn.id, "completed");
      await expectSessionError(
        h.manager.updateRunStatus(session.id, run.id, "completed"),
        "invalid_transition"
      );
      await expectSessionError(
        h.manager.updateTurnStatus(session.id, turn.id, "completed"),
        "invalid_transition"
      );
      const secondTurn = await h.manager.createTurn(session.id, {
        type: "scheduled",
        reason: "second",
      });
      const secondRun = await h.manager.createRun(
        session.id,
        secondTurn.id,
        "fast"
      );
      await expectSessionError(
        h.manager.updateRunStatus(session.id, secondRun.id, "completed"),
        "invalid_transition"
      );
      await expectSessionError(
        h.manager.createRun(session.id, turn.id, "fast"),
        "invalid_transition"
      );
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: read-only Turn and Run facts for delivery recovery`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_facts");
      const gameTurn = await h.manager.createTurn(session.id, {
        type: "game_event",
        event: "entity_spotted",
        payload: { eventIds: ["evt_1"] },
      });
      const scheduledTurn = await h.manager.createTurn(session.id, {
        type: "scheduled",
        reason: "tick",
      });
      await h.manager.updateTurnStatus(
        session.id,
        gameTurn.id,
        "running"
      );
      const run = await h.manager.createRun(
        session.id,
        gameTurn.id,
        "fast"
      );

      assert.equal(
        (await h.manager.getTurn(session.id, gameTurn.id))?.id,
        gameTurn.id
      );
      assert.equal(
        await h.manager.getTurn(session.id, "turn_missing"),
        null
      );
      assert.equal(
        (await h.manager.getRun(session.id, run.id))?.id,
        run.id
      );
      assert.equal(
        await h.manager.getRun(session.id, "run_missing"),
        null
      );
      assert.equal(
        (await h.manager.findRunByTurn(session.id, gameTurn.id))?.id,
        run.id
      );
      assert.equal(
        await h.manager.findRunByTurn(session.id, scheduledTurn.id),
        null
      );
      assert.equal(
        (await h.manager.findTurnByEvent(session.id, "evt_1"))?.id,
        gameTurn.id
      );
      assert.equal(
        await h.manager.findTurnByEvent(session.id, "evt_missing"),
        null
      );

      await expectSessionError(
        h.manager.getTurn("", gameTurn.id),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.getTurn(session.id, ""),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.getRun("", run.id),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.getRun(session.id, ""),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.findRunByTurn("", gameTurn.id),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.findRunByTurn(session.id, ""),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.findTurnByEvent("", "evt_1"),
        "invalid_input"
      );
      await expectSessionError(
        h.manager.findTurnByEvent(session.id, ""),
        "invalid_input"
      );
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: execution ownership and snapshot saves leave unrelated transcript data uncopied`, async (t) => {
    const h = await harness.create();
    t.after(h.cleanup);
    const { id } = await h.manager.create("lookup");
    const turn = await h.manager.createTurn(id, { type: "user_input", content: "go" });
    const run = await h.manager.createRun(id, turn.id, "fast");
    const message = userMessage("keep", id);
    await h.manager.appendMessages(id, [
      userMessage("old", id, { metadata: { source: "unrelated-history-marker" } }),
      message,
      assistantToolCall("start", "call", id, { metadata: { runId: run.id, turnId: turn.id } }),
    ]);
    const clone = globalThis.structuredClone;
    t.mock.method(globalThis, "structuredClone", (value: unknown) => {
      assert.doesNotMatch(JSON.stringify(value), /unrelated-history-marker/);
      return clone(value);
    });
    const ref = {
      sessionId: id, turnId: turn.id, runId: run.id, externalExecutionId: "exec", toolCallId: "call",
      capability: "query_state", status: "running" as const, startedAt: 2, updatedAt: 2,
    };
    await h.manager.recordExecutionRef(ref);
    assert.deepEqual(await h.manager.listOpenExecutionRefs(id), [ref]);
    const snapshot = {
      sessionId: id, version: 0, createdAt: 1, updatedAt: 1, transcriptAnchor: 3,
      items: [{ message, transcriptSequence: 2 }], documentRefs: [],
    };
    assert.deepEqual((await h.manager.saveActiveContext(id, snapshot)).items, snapshot.items);
    const draft = {
      reason: "manual" as const, snapshot, removedMessageIds: ["old"], preservedReferences: [],
      tokensBefore: 2, tokensAfter: 1,
    };
    assert.deepEqual((await h.manager.saveCheckpoint(id, draft)).removedMessageIds, ["old"]);
    await expectSessionError(h.manager.saveCheckpoint(id, { ...draft, removedMessageIds: ["absent"] }), "invalid_message");
    await expectSessionError(h.manager.saveActiveContext(id, {
      ...snapshot, items: [{ message: { ...message, content: "changed" }, transcriptSequence: 2 }],
    }), "invalid_message");
  });

  test(`${harness.name}: execution refs are recorded, scoped, and never polled`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "go",
      });
      const run = await h.manager.createRun(session.id, turn.id, "fast");
      await h.manager.appendMessages(session.id, [
        assistantToolCall("msg_assistant", "call_1", undefined, {
          metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
        }),
      ]);

      const ref = {
        externalExecutionId: "exec_1",
        sessionId: session.id,
        turnId: turn.id,
        runId: run.id,
        toolCallId: "call_1",
        capability: "move_to",
        status: "running" as const,
        startedAt: 10,
        updatedAt: 10,
      };
      await h.manager.recordExecutionRef(ref);
      assert.equal(
        (await h.manager.listOpenExecutionRefs(session.id)).length,
        1
      );

      await h.manager.recordExecutionRef({
        ...ref,
        status: "completed",
        updatedAt: 11,
      });
      assert.equal(
        (await h.manager.listOpenExecutionRefs(session.id)).length,
        0
      );
      await expectSessionError(
        h.manager.recordExecutionRef({
          ...ref,
          status: "running",
          updatedAt: 12,
        }),
        "invalid_transition"
      );
      await expectSessionError(
        h.manager.recordExecutionRef({
          ...ref,
          externalExecutionId: "exec_2",
          toolCallId: "call_missing",
          status: "running",
        }),
        "invalid_input"
      );

      await h.manager.recordExecutionRef({
        ...ref,
        externalExecutionId: "exec_2",
        status: "running",
        updatedAt: 13,
      });
      await h.manager.updateRunStatus(session.id, run.id, "running");
      await h.manager.updateRunStatus(session.id, run.id, "completed");
      await h.manager.updateTurnStatus(session.id, turn.id, "running");
      await h.manager.updateTurnStatus(session.id, turn.id, "completed");
      await h.manager.suspend(session.id);
      const refs = await h.manager.listOpenExecutionRefs(session.id);
      assert.equal(refs.length, 1);
      assert.equal(refs[0].externalExecutionId, "exec_2");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: unresolved tool calls close only when explicitly requested`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "go",
      });
      const run = await h.manager.createRun(session.id, turn.id, "fast");
      await h.manager.appendMessages(session.id, [
        assistantToolCall("msg_assistant", "call_1", undefined, {
          metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
        }),
      ]);
      await expectSessionError(
        h.manager.closeUnresolvedToolCalls(session.id, run.id, "too early"),
        "invalid_transition"
      );
      await h.manager.updateRunStatus(session.id, run.id, "interrupted");

      const before = await h.manager.getTranscript(session.id);
      assert.equal(before.length, 1);

      const closed = await h.manager.closeUnresolvedToolCalls(
        session.id,
        run.id,
        "test ended"
      );
      assert.equal(closed.length, 1);
      assert.equal(closed[0].role, "tool");
      assert.equal(closed[0].metadata?.synthetic, true);
      assert.equal(closed[0].metadata?.kind, "runtime_notice");
      assert.equal(closed[0].metadata?.toolResultStatus, "unknown");
      assert.match(closed[0].content ?? "", /No result was observed/);

      const after = await h.manager.getTranscript(session.id);
      assert.equal(after.length, 2);

      const empty = await h.manager.closeUnresolvedToolCalls(
        session.id,
        run.id,
        "again"
      );
      assert.deepEqual(empty, []);
    } finally {
      await h.cleanup();
    }
  });


  test(`${harness.name}: waiting_external does not hold the only run`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "move far",
      });
      const firstRun = await h.manager.createRun(session.id, turn.id, "fast");
      await h.manager.appendMessages(session.id, [
        assistantToolCall("msg_assistant", "call_1", undefined, {
          metadata: {
            sessionId: session.id,
            turnId: turn.id,
            runId: firstRun.id,
          },
        }),
      ]);
      await h.manager.updateRunStatus(session.id, firstRun.id, "running");
      await h.manager.updateRunStatus(
        session.id,
        firstRun.id,
        "waiting_external"
      );
      await h.manager.recordExecutionRef({
        externalExecutionId: "exec_move",
        sessionId: session.id,
        turnId: turn.id,
        runId: firstRun.id,
        toolCallId: "call_1",
        capability: "move_to",
        status: "running",
        startedAt: 1,
        updatedAt: 2,
      });

      await h.manager.updateRunStatus(session.id, firstRun.id, "completed");
      const secondRun = await h.manager.createRun(
        session.id,
        turn.id,
        "fast"
      );
      assert.equal(secondRun.status, "queued");

      const open = await h.manager.listOpenExecutionRefs(session.id);
      assert.equal(open.length, 1);
      assert.equal(open[0].externalExecutionId, "exec_move");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: execution refs require tool call run/turn ownership`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const firstTurn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "first",
      });
      const firstRun = await h.manager.createRun(
        session.id,
        firstTurn.id,
        "fast"
      );
      await h.manager.appendMessages(session.id, [
        assistantToolCall("msg_assistant", "call_1", undefined, {
          metadata: {
            sessionId: session.id,
            turnId: firstTurn.id,
            runId: firstRun.id,
          },
        }),
      ]);
      await h.manager.updateRunStatus(session.id, firstRun.id, "running");
      await h.manager.updateRunStatus(session.id, firstRun.id, "completed");

      const secondTurn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "second",
      });
      const secondRun = await h.manager.createRun(
        session.id,
        secondTurn.id,
        "fast"
      );

      await expectSessionError(
        h.manager.recordExecutionRef({
          externalExecutionId: "exec_wrong_owner",
          sessionId: session.id,
          turnId: secondTurn.id,
          runId: secondRun.id,
          toolCallId: "call_1",
          capability: "move_to",
          status: "running",
          startedAt: 1,
          updatedAt: 2,
        }),
        "invalid_input"
      );
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: no implicit goal, summary, or execution changes`, async () => {
    const h: Harness = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      assert.equal(
        (await h.manager.get(session.id))?.currentGoalRef,
        undefined
      );

      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "go",
      });
      const run = await h.manager.createRun(session.id, turn.id, "deliberate");
      assert.equal(run.reasoningMode, "deliberate");

      await h.manager.appendMessages(session.id, [
        userMessage("msg_user"),
      ]);
      const before = await h.manager.getTranscript(session.id);
      await h.manager.restore(session.id);
      const after = await h.manager.getTranscript(session.id);
      assert.deepEqual(
        after.map((message) => message.id),
        before.map((message) => message.id)
      );

      const active = await h.manager.getActiveContext(session.id);
      assert.deepEqual(active.items, []);
    } finally {
      await h.cleanup();
    }
  });
}

test("session managers accept transcript stores with only the original read interface", async (t) => {
  const h = await createInMemoryHarness();
  t.after(h.cleanup);
  const manager = createSessionManager({
    clock: createClock(), generateId: createIds(),
    storage: {
      ...h.storage,
      transaction(id, work) {
        return h.storage.transaction(id, (stores) => work({
          ...stores, transcript: { ...stores.transcript, lookup: undefined },
        }));
      },
    },
  });
  const { id } = await manager.create("legacy");
  const message = userMessage("keep", id);
  await manager.appendMessages(id, [message, userMessage("removed")]);
  const draft = {
    reason: "manual" as const,
    snapshot: { transcriptAnchor: 2, items: [{ message, transcriptSequence: 1 }], documentRefs: [] },
    removedMessageIds: ["removed"], preservedReferences: [], tokensBefore: 2, tokensAfter: 1,
  };
  const saved = await manager.saveCheckpoint(id, draft);
  assert.deepEqual(saved.snapshot.items, draft.snapshot.items);
  await expectSessionError(manager.saveCheckpoint(id, { ...draft, removedMessageIds: ["missing"] }), "invalid_message");
});

test("raw in-memory transcripts retain malformed tool calls for derived-state validation", async (t) => {
  const h = await createInMemoryHarness();
  t.after(h.cleanup);
  const { id } = await h.manager.create("corrupt");
  await h.storage.transaction(id, async ({ transcript }) => {
    await transcript.append(id, [userMessage("valid")], 1);
    const malformed = { ...assistantToolCall("bad", "call"), toolCalls: 7 } as unknown as MindMessage;
    assert.deepEqual(await transcript.append(id, [userMessage("second"), malformed], 2), {
      firstSequence: 2, lastSequence: 3, version: 3,
    });
    assert.equal((await transcript.read(id, { fromSequence: 3 }))[0].message.id, "bad");
    await expectSessionError(transcript.loadDerivedState(id), "transcript_corrupt");
  });
});

test("in-memory run history revisions follow the sessions affected by a turn or run write", async (t) => {
  const h = await createInMemoryHarness();
  t.after(h.cleanup);
  const { id } = await h.manager.create("first");
  const other = await h.manager.create("second");
  const revision = (sessionId: string) => h.storage.read(async ({ sessions }) => {
    assert.ok(sessions.runHistoryRevision);
    return sessions.runHistoryRevision(sessionId);
  });
  const initial = await revision(id);
  const turn = await h.manager.createTurn(id, { type: "user_input", content: "go" });
  const withTurn = await revision(id);
  assert.notEqual(withTurn, initial);
  const run = await h.manager.createRun(id, turn.id, "fast");
  const withRun = await revision(id);
  assert.notEqual(withRun, withTurn);
  assert.equal(await revision(other.id), initial);
  const destination = await h.manager.createTurn(other.id, { type: "user_input", content: "continue" });
  const beforeMove = await revision(other.id);
  await h.storage.transaction(id, ({ sessions }) =>
    sessions.updateRun({ ...run, sessionId: other.id, turnId: destination.id })
  );
  assert.notEqual(await revision(id), withRun);
  const moved = await revision(other.id);
  assert.notEqual(moved, beforeMove);
  await h.manager.appendMessages(other.id, [userMessage("unrelated")]);
  assert.equal(await revision(other.id), moved);
});

test("session error carries a code and cause", () => {
  const cause = new Error("root");
  const error = new SessionError("session_corrupt", "bad", { cause });
  assert.equal(error.name, "SessionError");
  assert.equal(error.code, "session_corrupt");
  assert.equal(error.cause, cause);
  assert.ok(error instanceof Error);
});

test("unknown session operations fail with session_not_found", async () => {
  for (const harness of harnesses) {
    const h = await harness.create();
    try {
      await expectSessionError(
        h.manager.restore("ses_missing"),
        "session_not_found"
      );
      await expectSessionError(
        h.manager.suspend("ses_missing"),
        "session_not_found"
      );
      await expectSessionError(
        h.manager.close("ses_missing"),
        "session_not_found"
      );
      await expectSessionError(
        h.manager.diagnose("ses_missing"),
        "session_not_found"
      );
    } finally {
      await h.cleanup();
    }
  }
});

test("message metadata remains serializable through the manager", async () => {
  const h = await harnessCreate();
  try {
    const session = await h.manager.create("world_1");
    const message: MindMessage = {
      id: "msg_1",
      role: "user",
      content: "hello",
      createdAt: 1,
      metadata: {
        sessionId: session.id,
        source: "adapter",
        contextRefs: ["knowledge:doc_1"],
        futureField: "kept",
      } as never,
    };
    await h.manager.appendMessages(session.id, [message]);
    const [stored] = await h.manager.getTranscript(session.id);
    const storedMetadata = stored.metadata as Record<string, unknown>;
    assert.equal(storedMetadata.sessionId, session.id);
    assert.equal(storedMetadata.source, "adapter");
    assert.deepEqual(storedMetadata.contextRefs, ["knowledge:doc_1"]);
    assert.equal(storedMetadata.futureField, "kept");
  } finally {
    await h.cleanup();
  }
});

async function harnessCreate(): Promise<Harness> {
  return harnesses[0].create();
}

import assert from "node:assert/strict";
import test from "node:test";

import { SessionError } from "@ludensagent/core/session/errors.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { ExecutionRef } from "@ludensagent/core/session/types.ts";
import {
  assistantToolCall,
  createClock,
  expectSessionError,
  harnesses,
} from "./helpers.ts";

test("rejects unsafe generated ids and empty adapter ids", async () => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  try {
    const manager = createSessionManager({
      storage,
      clock: createClock(),
      generateId: () => "../bad",
    });
    await expectSessionError(manager.create("world_1"), "invalid_input");
  } finally {
    await storage.close();
  }

  const h = await harnesses[0].create();
  try {
    await expectSessionError(
      h.manager.create("world_2", ""),
      "invalid_input"
    );
  } finally {
    await h.cleanup();
  }
});

test("rejects invalid turn, run, execution, and checkpoint inputs", async () => {
  const h = await harnesses[0].create();
  try {
    const session = await h.manager.create("world_1");
    await expectSessionError(
      h.manager.getCheckpoint(session.id, "../bad"),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.saveActiveContext(session.id, {
        sessionId: session.id,
        version: 0,
        transcriptAnchor: 0,
        items: [{ message: null }],
        documentRefs: [],
        createdAt: 1,
        updatedAt: 1,
      } as never),
      "invalid_message"
    );
    await expectSessionError(
      h.manager.saveActiveContext(session.id, {
        sessionId: "ses_other",
        version: 0,
        transcriptAnchor: 0,
        items: [],
        documentRefs: [],
        createdAt: 1,
        updatedAt: 1,
      }),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.createTurn(session.id, { type: "other" } as never),
      "invalid_input"
    );

    const turn = await h.manager.createTurn(session.id, {
      type: "scheduled",
      reason: "x",
    });
    await expectSessionError(
      h.manager.updateTurnStatus(session.id, "turn_missing", "running"),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.updateTurnStatus(session.id, turn.id, "running", {
        message: "not failed",
      }),
      "invalid_transition"
    );
    await expectSessionError(
      h.manager.createRun(session.id, "turn_missing", "fast"),
      "invalid_input"
    );
    const run = await h.manager.createRun(session.id, turn.id, "fast");
    await expectSessionError(
      h.manager.updateRunStatus(session.id, "run_missing", "running"),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.updateRunStatus(session.id, run.id, "running", {
        message: "not failed",
      }),
      "invalid_transition"
    );
    await expectSessionError(
      h.manager.incrementRunCounters(session.id, run.id, {}),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.incrementRunCounters(session.id, "run_missing", {
        modelCalls: 1,
      }),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.closeUnresolvedToolCalls(session.id, run.id, ""),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.closeUnresolvedToolCalls(session.id, "run_missing", "x"),
      "invalid_input"
    );

    await h.manager.appendMessages(session.id, [
      assistantToolCall("msg_assistant", "call_1", undefined, {
        metadata: { sessionId: session.id, turnId: turn.id, runId: run.id },
      }),
    ]);
    const baseRef: ExecutionRef = {
      externalExecutionId: "exec_1",
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_1",
      capability: "move_to",
      status: "running",
      startedAt: 1,
      updatedAt: 2,
    };
    await expectSessionError(
      h.manager.recordExecutionRef({
        ...baseRef,
        runId: "run_missing",
      }),
      "invalid_input"
    );
    await expectSessionError(
      h.manager.recordExecutionRef({
        ...baseRef,
        turnId: "turn_other",
      }),
      "invalid_input"
    );
    await h.manager.recordExecutionRef(baseRef);
  } finally {
    await h.cleanup();
  }
});

test("rejects writes after an external close", async () => {
  const h = await harnesses[0].create();
  try {
    const session = await h.manager.create("world_1");
    const turn = await h.manager.createTurn(session.id, {
      type: "scheduled",
      reason: "x",
    });
    const run = await h.manager.createRun(session.id, turn.id, "fast");
    await h.storage.transaction(session.id, async (stores) => {
      const current = await stores.sessions.get(session.id);
      assert.ok(current);
      await stores.sessions.update({
        ...current,
        status: "closed",
        closedAt: 10,
      });
    });

    await expectSessionError(
      h.manager.createTurn(session.id, { type: "scheduled", reason: "x" }),
      "session_closed"
    );
    await expectSessionError(
      h.manager.updateTurnStatus(session.id, turn.id, "running"),
      "session_closed"
    );
    await expectSessionError(
      h.manager.updateRunStatus(session.id, run.id, "running"),
      "session_closed"
    );
    await expectSessionError(
      h.manager.incrementRunCounters(session.id, run.id, { modelCalls: 1 }),
      "session_closed"
    );
  } finally {
    await h.cleanup();
  }
});

test("rejects active context reads when the stored version is missing", async () => {
  const h = await harnesses[0].create();
  try {
    const session = await h.manager.create("world_1");
    await h.storage.transaction(session.id, async (stores) => {
      const current = await stores.sessions.get(session.id);
      assert.ok(current);
      await stores.sessions.update({
        ...current,
        activeContextVersion: 1,
      });
    });
    await expectSessionError(
      h.manager.getActiveContext(session.id),
      "session_corrupt"
    );
  } finally {
    await h.cleanup();
  }
});

test("session errors are plain SessionError instances", () => {
  const error = new SessionError("session_busy", "busy");
  assert.equal(error.code, "session_busy");
  assert.equal(error.message, "busy");
});

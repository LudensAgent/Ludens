import assert from "node:assert/strict";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createFileActiveContextStore } from "@ludensagent/core/session/active-context-store.ts";
import { createFileCheckpointStore } from "@ludensagent/core/session/checkpoint-store.ts";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createFileSessionStore } from "@ludensagent/core/session/session-store.ts";
import { createSessionIo } from "@ludensagent/core/session/session-io.ts";
import type { SessionIo } from "@ludensagent/core/session/session-io.ts";
import { createFileTranscriptStore } from "@ludensagent/core/session/transcript-store.ts";
import {
  assistantToolCall,
  createClock,
  createIds,
  expectSessionError,
  toolResultMessage,
  userMessage,
} from "./helpers.ts";

function sessionEnvelope(session: unknown): string {
  return JSON.stringify({ formatVersion: 1, session });
}

function recordLine(record: unknown): string {
  return `${JSON.stringify({ formatVersion: 1, record })}\n`;
}

interface Fixture {
  dataDir: string;
  io: SessionIo;
  sessionId: string;
  cleanup(): Promise<void>;
}

async function createFixture(): Promise<Fixture> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-corruption-"));
  const storage = createFileSessionStorage({ dataDir });
  await storage.init();
  const manager = createSessionManager({
    storage,
    clock: createClock(),
    generateId: createIds(),
  });
  const session = await manager.create("world_1");
  await manager.appendMessages(session.id, [
    userMessage("msg_user"),
    assistantToolCall("msg_assistant", "call_1"),
    toolResultMessage("msg_tool", "call_1"),
  ]);
  const transcript = await manager.getTranscript(session.id);
  await manager.saveActiveContext(session.id, {
    sessionId: session.id,
    version: 0,
    transcriptAnchor: 3,
    items: [{ message: transcript[0], transcriptSequence: 1 }],
    documentRefs: [],
    createdAt: 1,
    updatedAt: 1,
  });
  await manager.saveCheckpoint(session.id, {
    reason: "manual",
    snapshot: {
      transcriptAnchor: 3,
      items: [
        { message: transcript[0], transcriptSequence: 1 },
        { message: transcript[1], transcriptSequence: 2 },
        { message: transcript[2], transcriptSequence: 3 },
      ],
      documentRefs: [],
    },
    removedMessageIds: [],
    preservedReferences: [],
    tokensBefore: 1,
    tokensAfter: 1,
  });

  return {
    dataDir,
    io: createSessionIo({ dataDir }),
    sessionId: session.id,
    cleanup: async () => {
      await storage.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

test("parses and rejects malformed session.json records", async () => {
  const fixture = await createFixture();
  try {
    const store = createFileSessionStore(fixture.io, fixture.sessionId);
    const base = {
      id: fixture.sessionId,
      worldSessionId: "world_1",
      status: "active",
      transcriptVersion: 3,
      activeContextVersion: 2,
      createdAt: 1,
      updatedAt: 1,
    };
    const variants: unknown[] = [
      null,
      {},
      { formatVersion: 2, session: base },
      { formatVersion: 1, session: null },
      { formatVersion: 1, session: { ...base, id: "ses_other" } },
      { formatVersion: 1, session: { ...base, worldSessionId: "" } },
      { formatVersion: 1, session: { ...base, gameAdapterId: "" } },
      { formatVersion: 1, session: { ...base, status: "unknown" } },
      { formatVersion: 1, session: { ...base, transcriptVersion: -1 } },
      { formatVersion: 1, session: { ...base, activeContextVersion: -1 } },
      { formatVersion: 1, session: { ...base, currentGoalRef: 1 } },
      { formatVersion: 1, session: { ...base, currentReasoningMode: "turbo" } },
      { formatVersion: 1, session: { ...base, createdAt: -1 } },
      { formatVersion: 1, session: { ...base, updatedAt: -1 } },
      { formatVersion: 1, session: { ...base, closedAt: -1 } },
      { formatVersion: 1, session: { ...base, status: "closed" } },
      { formatVersion: 1, session: { ...base, closedAt: 1 } },
    ];
    for (const variant of variants) {
      await writeFile(
        fixture.io.sessionJson(fixture.sessionId),
        JSON.stringify(variant),
        "utf8"
      );
      await expectSessionError(
        store.get(fixture.sessionId),
        "session_corrupt"
      );
    }

    await writeFile(
      fixture.io.sessionJson(fixture.sessionId),
      sessionEnvelope(base),
      "utf8"
    );
    assert.equal((await store.get(fixture.sessionId))?.id, fixture.sessionId);
    await expectSessionError(
      store.get("../escape"),
      "invalid_input"
    );
  } finally {
    await fixture.cleanup();
  }
});

test("parses and rejects malformed turn, run, and execution records", async () => {
  const fixture = await createFixture();
  try {
    const store = createFileSessionStore(fixture.io, fixture.sessionId);
    const validTurn = {
      id: "turn_1",
      sessionId: fixture.sessionId,
      trigger: { type: "scheduled" as const, reason: "x" },
      status: "queued" as const,
      createdAt: 1,
    };
    const turnVariants: unknown[] = [
      null,
      {
        id: "",
        sessionId: fixture.sessionId,
        trigger: validTurn.trigger,
        status: "queued",
        createdAt: 1,
      },
      { ...validTurn, sessionId: "ses_other" },
      { ...validTurn, status: "unknown" },
      { ...validTurn, createdAt: -1 },
      { ...validTurn, startedAt: -1 },
      { ...validTurn, completedAt: -1 },
      { ...validTurn, trigger: { type: "other" } },
      { ...validTurn, failure: { message: "" } },
    ];
    for (const variant of turnVariants) {
      await writeFile(
        fixture.io.turnsJsonl(fixture.sessionId),
        recordLine(variant),
        "utf8"
      );
      await expectSessionError(
        store.listTurns(fixture.sessionId),
        "session_corrupt"
      );
    }

    const validRun = {
      id: "run_1",
      sessionId: fixture.sessionId,
      turnId: "turn_1",
      reasoningMode: "fast",
      status: "queued",
      modelCallCount: 0,
      toolCallCount: 0,
      createdAt: 1,
    };
    const runVariants: unknown[] = [
      null,
      { ...validRun, id: "" },
      { ...validRun, sessionId: "ses_other" },
      { ...validRun, turnId: "" },
      { ...validRun, status: "unknown" },
      { ...validRun, reasoningMode: "deep" },
      { ...validRun, modelCallCount: -1 },
      { ...validRun, toolCallCount: -1 },
      { ...validRun, createdAt: -1 },
      { ...validRun, startedAt: -1 },
      { ...validRun, finishedAt: -1 },
      { ...validRun, failure: { message: "" } },
    ];
    for (const variant of runVariants) {
      await writeFile(
        fixture.io.runsJsonl(fixture.sessionId),
        recordLine(variant),
        "utf8"
      );
      await expectSessionError(
        store.listRuns(fixture.sessionId),
        "session_corrupt"
      );
    }

    const validRef = {
      externalExecutionId: "exec_1",
      sessionId: fixture.sessionId,
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_1",
      capability: "move_to",
      status: "running",
      startedAt: 1,
      updatedAt: 2,
    };
    const refVariants: unknown[] = [
      null,
      { ...validRef, sessionId: "ses_other" },
      { ...validRef, capability: "" },
      { ...validRef, status: "unknown" },
      { ...validRef, updatedAt: 0 },
    ];
    for (const variant of refVariants) {
      await writeFile(
        fixture.io.executionsJsonl(fixture.sessionId),
        recordLine(variant),
        "utf8"
      );
      await expectSessionError(
        store.listExecutions(fixture.sessionId),
        "session_corrupt"
      );
    }

    await writeFile(
      fixture.io.turnsJsonl(fixture.sessionId),
      recordLine(validTurn),
      "utf8"
    );
    assert.equal((await store.getTurn("turn_1"))?.id, "turn_1");
    assert.equal(await store.getTurn("turn_missing"), null);
    await expectSessionError(
      store.updateTurn({ ...validTurn, id: "turn_missing" }),
      "invalid_input"
    );
  } finally {
    await fixture.cleanup();
  }
});

test("rejects malformed checkpoint files and skips them in list/latest", async () => {
  const fixture = await createFixture();
  try {
    const store = createFileCheckpointStore(fixture.io);
    const checkpointId = "ckpt_1";
    const path = fixture.io.checkpointFile(
      fixture.sessionId,
      2,
      checkpointId
    );
    const valid = JSON.parse(await readFile(path, "utf8")) as {
      formatVersion: number;
      checkpoint: Record<string, unknown> & {
        snapshot: Record<string, unknown>;
      };
    };
    const variants: unknown[] = [
      null,
      { formatVersion: 2, checkpoint: valid.checkpoint },
      { formatVersion: 1, checkpoint: null },
      { formatVersion: 1, checkpoint: { ...valid.checkpoint, id: "" } },
      {
        formatVersion: 1,
        checkpoint: {
          ...valid.checkpoint,
          id: "ckpt_other",
          snapshot: {
            ...valid.checkpoint.snapshot,
            checkpointId: "ckpt_other",
          },
        },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, sessionId: "ses_other" },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, reason: "other" },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, parentCheckpointId: "" },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, snapshot: null },
      },
      {
        formatVersion: 1,
        checkpoint: {
          ...valid.checkpoint,
          snapshot: {
            ...valid.checkpoint.snapshot,
            sessionId: "ses_other",
          },
        },
      },
      {
        formatVersion: 1,
        checkpoint: {
          ...valid.checkpoint,
          snapshot: { ...valid.checkpoint.snapshot, version: 3 },
        },
      },
      {
        formatVersion: 1,
        checkpoint: {
          ...valid.checkpoint,
          snapshot: {
            ...valid.checkpoint.snapshot,
            checkpointId: "ckpt_other",
          },
        },
      },
      {
        formatVersion: 1,
        checkpoint: {
          ...valid.checkpoint,
          removedMessageIds: [1],
        },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, summaryMessageId: "" },
      },
      {
        formatVersion: 1,
        checkpoint: {
          ...valid.checkpoint,
          preservedReferences: [1],
        },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, tokensBefore: -1 },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, tokensAfter: -1 },
      },
      {
        formatVersion: 1,
        checkpoint: { ...valid.checkpoint, createdAt: -1 },
      },
    ];

    for (const variant of variants) {
      await writeFile(path, JSON.stringify(variant), "utf8");
      await expectSessionError(
        store.get(fixture.sessionId, checkpointId),
        "checkpoint_invalid"
      );
      assert.deepEqual(await store.list(fixture.sessionId), []);
      assert.equal(await store.latest(fixture.sessionId), null);
    }

    await writeFile(path, JSON.stringify(valid), "utf8");
    assert.equal(
      (await store.get(fixture.sessionId, checkpointId))?.id,
      checkpointId
    );
    await expectSessionError(
      store.insert(valid.checkpoint as never),
      "checkpoint_invalid"
    );
  } finally {
    await fixture.cleanup();
  }
});

test("rejects malformed active context files", async () => {
  const fixture = await createFixture();
  try {
    const store = createFileActiveContextStore(fixture.io);
    const path = fixture.io.activeContextJson(fixture.sessionId);
    const valid = JSON.parse(await readFile(path, "utf8")) as {
      formatVersion: number;
      snapshot: Record<string, unknown>;
    };
    const variants: unknown[] = [
      null,
      { formatVersion: 2, snapshot: valid.snapshot },
      { formatVersion: 1, snapshot: null },
      {
        formatVersion: 1,
        snapshot: { ...valid.snapshot, sessionId: "ses_other" },
      },
    ];
    for (const variant of variants) {
      await writeFile(path, JSON.stringify(variant), "utf8");
      await expectSessionError(
        store.load(fixture.sessionId),
        "session_corrupt"
      );
    }
  } finally {
    await fixture.cleanup();
  }
});

test("rejects malformed transcript files", async () => {
  const fixture = await createFixture();
  try {
    const store = createFileTranscriptStore(fixture.io);
    const path = fixture.io.transcriptJsonl(fixture.sessionId);
    const firstLine = (await readFile(path, "utf8")).split("\n")[0];
    const entry = JSON.parse(firstLine) as Record<string, unknown>;
    const variants: Array<Record<string, unknown>[]> = [
      [{ ...entry, formatVersion: 2 }],
      [{ ...entry, sequence: 0 }],
      [{ ...entry, appendedAt: -1 }],
      [{ ...entry, sequence: 3 }],
      [{ formatVersion: 1, sequence: 1, appendedAt: 1, message: null }],
    ];
    for (const variant of variants) {
      await writeFile(
        path,
        `${variant.map((item) => JSON.stringify(item)).join("\n")}\n`,
        "utf8"
      );
      await expectSessionError(
        store.loadDerivedState(fixture.sessionId),
        "transcript_corrupt"
      );
    }

    await writeFile(path, "", "utf8");
    assert.equal(await store.lastSequence(fixture.sessionId), 0);
    await expectSessionError(
      store.append(fixture.sessionId, [], 1),
      "invalid_message"
    );
    await expectSessionError(
      store.search(fixture.sessionId, "x", 201),
      "invalid_input"
    );
    await expectSessionError(
      store.read(fixture.sessionId, { fromSequence: 2, toSequence: 1 }),
      "invalid_input"
    );
  } finally {
    await fixture.cleanup();
  }
});

test("file session store skips temp and non-directory entries", async () => {
  const fixture = await createFixture();
  try {
    const store = createFileSessionStore(fixture.io);
    await fixture.io.fileOps.mkdir(
      join(fixture.io.sessionsDir, ".tmp-orphan"),
      { recursive: true }
    );
    await writeFile(
      join(fixture.io.sessionsDir, "stray-file"),
      "x",
      "utf8"
    );
    assert.equal(
      (await store.findByWorldSession("world_1"))?.id,
      fixture.sessionId
    );
    assert.equal(await store.findByWorldSession("world_missing"), null);
  } finally {
    await fixture.cleanup();
  }
});

test("in-memory stores reject duplicates and missing updates", async () => {
  const { createInMemorySessionStorage } = await import(
    "@ludensagent/core/session/in-memory-storage.ts"
  );
  const storage = createInMemorySessionStorage();
  await storage.init();
  try {
    const manager = createSessionManager({
      storage,
      clock: createClock(),
      generateId: createIds(),
    });
    const session = await manager.create("world_1");
    await storage.transaction(session.id, async (stores) => {
      await expectSessionError(
        stores.sessions.insert(session),
        "session_already_exists"
      );
      await expectSessionError(
        stores.sessions.update({ ...session, id: "ses_missing" }),
        "session_not_found"
      );
      const turn = {
        id: "turn_1",
        sessionId: session.id,
        trigger: { type: "scheduled" as const, reason: "x" },
        status: "queued" as const,
        createdAt: 1,
      };
      await stores.sessions.insertTurn(turn);
      await expectSessionError(
        stores.sessions.insertTurn(turn),
        "invalid_input"
      );
      await expectSessionError(
        stores.sessions.updateTurn({ ...turn, id: "turn_missing" }),
        "invalid_input"
      );
      const run = {
        id: "run_1",
        sessionId: session.id,
        turnId: turn.id,
        reasoningMode: "fast" as const,
        status: "queued" as const,
        modelCallCount: 0,
        toolCallCount: 0,
        createdAt: 1,
      };
      await stores.sessions.insertRun(run);
      await expectSessionError(
        stores.sessions.insertRun(run),
        "invalid_input"
      );
      await expectSessionError(
        stores.sessions.updateRun({ ...run, id: "run_missing" }),
        "invalid_input"
      );
      await expectSessionError(
        stores.transcript.append(session.id, [], 1),
        "invalid_message"
      );
      await expectSessionError(
        stores.transcript.search(session.id, "x", 201),
        "invalid_input"
      );
      await expectSessionError(
        stores.transcript.read(session.id, {
          fromSequence: 2,
          toSequence: 1,
        }),
        "invalid_input"
      );
    });
  } finally {
    await storage.close();
  }
});

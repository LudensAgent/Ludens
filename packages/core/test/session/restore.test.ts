import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { SessionError } from "@ludensagent/core/session/errors.ts";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { nodeFileOps, type FileOps } from "@ludensagent/core/session/session-io.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  MindMessage,
  MindSession,
  RestoreResult,
} from "@ludensagent/core/session/types.ts";
import {
  createClock,
  createIds,
  expectSessionError,
  userMessage,
} from "./helpers.ts";

interface FileContext {
  dataDir: string;
  sessionsDir: string;
  createManager(): Promise<SessionManager>;
  reopenManager(): Promise<SessionManager>;
  cleanup(): Promise<void>;
}

async function createFileContext(fileOps?: FileOps): Promise<FileContext> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-restore-"));
  const sessionsDir = join(dataDir, "sessions");
  let storage = createFileSessionStorage({ dataDir, fileOps });
  await storage.init();

  const closeStorage = async (): Promise<void> => {
    await storage.close();
  };

  return {
    dataDir,
    sessionsDir,
    async createManager() {
      return createSessionManager({
        storage,
        clock: createClock(),
        generateId: createIds(),
      });
    },
    async reopenManager() {
      await closeStorage();
      storage = createFileSessionStorage({ dataDir, fileOps });
      await storage.init();
      return createSessionManager({
        storage,
        clock: createClock(5000),
        generateId: createIds(),
      });
    },
    async cleanup() {
      await closeStorage();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function sessionFile(ctx: FileContext, sessionId: string): string {
  return join(ctx.sessionsDir, sessionId, "session.json");
}

function activeContextFile(ctx: FileContext, sessionId: string): string {
  return join(ctx.sessionsDir, sessionId, "active-context.json");
}

function transcriptFile(ctx: FileContext, sessionId: string): string {
  return join(ctx.sessionsDir, sessionId, "transcript.jsonl");
}

async function readSessionJson(
  ctx: FileContext,
  sessionId: string
): Promise<{ formatVersion: number; session: MindSession }> {
  return JSON.parse(await readFile(sessionFile(ctx, sessionId), "utf8")) as {
    formatVersion: number;
    session: MindSession;
  };
}

async function writeSessionJson(
  ctx: FileContext,
  sessionId: string,
  value: { formatVersion: number; session: MindSession }
): Promise<void> {
  await writeFile(sessionFile(ctx, sessionId), JSON.stringify(value), "utf8");
}

async function seedSession(
  ctx: FileContext
): Promise<{ manager: SessionManager; sessionId: string }> {
  const manager = await ctx.createManager();
  const session = await manager.create("world_1");
  await manager.appendMessages(session.id, [userMessage("msg_user")]);
  return { manager, sessionId: session.id };
}

test("restores transcript and active context after a restart", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const [message] = await manager.getTranscript(sessionId);
    await manager.saveActiveContext(sessionId, {
      sessionId,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    await manager.saveCheckpoint(sessionId, {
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

    const reopened = await ctx.reopenManager();
    const restored = await reopened.restore(sessionId);
    assert.equal(restored.report.transcriptVersion, 1);
    assert.equal(restored.report.activeContextVersion, 2);
    assert.deepEqual(restored.report.repairs, []);
    assert.equal((await reopened.getTranscript(sessionId)).length, 1);
    assert.equal((await reopened.getActiveContext(sessionId)).version, 2);

    const again = await reopened.restore(sessionId);
    assert.deepEqual(again.report.repairs, []);
    assert.deepEqual(again.report.interruptedRunIds, []);
    assert.deepEqual(again.report.interruptedTurnIds, []);
  } finally {
    await ctx.cleanup();
  }
});

test("ignores and repairs a trailing partial transcript line", async () => {
  const ctx = await createFileContext();
  try {
    const { sessionId } = await seedSession(ctx);
    await appendFile(transcriptFile(ctx, sessionId), '{"formatVersion":1', "utf8");

    const reopened = await ctx.reopenManager();
    const restored = await reopened.restore(sessionId);
    assert.equal(
      restored.report.repairs.some(
        (repair) => repair.code === "trailing_partial_line_ignored"
      ),
      true
    );
    assert.equal((await reopened.getTranscript(sessionId)).length, 1);

    await reopened.appendMessages(sessionId, [
      userMessage("msg_after"),
    ]);
    const messages = await reopened.getTranscript(sessionId);
    assert.deepEqual(
      messages.map((message) => message.id),
      ["msg_user", "msg_after"]
    );
  } finally {
    await ctx.cleanup();
  }
});

test("advances a lagging transcript version and rejects an ahead version", async () => {
  const ctx = await createFileContext();
  try {
    const { sessionId } = await seedSession(ctx);
    const sessionJson = await readSessionJson(ctx, sessionId);
    sessionJson.session.transcriptVersion = 0;
    await writeSessionJson(ctx, sessionId, sessionJson);

    const reopened = await ctx.reopenManager();
    const restored = await reopened.restore(sessionId);
    assert.equal(
      restored.report.repairs.some(
        (repair) => repair.code === "transcript_version_advanced"
      ),
      true
    );
    assert.equal(restored.report.transcriptVersion, 1);

    const ahead = await readSessionJson(ctx, sessionId);
    ahead.session.transcriptVersion = 5;
    await writeSessionJson(ctx, sessionId, ahead);

    const reopenedAhead = await ctx.reopenManager();
    await expectSessionError(
      reopenedAhead.restore(sessionId),
      "session_corrupt"
    );
  } finally {
    await ctx.cleanup();
  }
});

test("restores a missing active context from a checkpoint", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const [message] = await manager.getTranscript(sessionId);
    await manager.saveActiveContext(sessionId, {
      sessionId,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    const checkpoint = await manager.saveCheckpoint(sessionId, {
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
    await unlink(activeContextFile(ctx, sessionId));

    const reopened = await ctx.reopenManager();
    const restored = await reopened.restore(sessionId);
    assert.equal(restored.report.usedCheckpointId, checkpoint.id);
    assert.equal(restored.report.activeContextVersion, 3);
    assert.equal(
      restored.report.repairs.some(
        (repair) =>
          repair.code === "active_context_restored_from_checkpoint"
      ),
      true
    );
    assert.equal((await reopened.getActiveContext(sessionId)).version, 3);
  } finally {
    await ctx.cleanup();
  }
});

test("rejects a missing active context when no checkpoint exists", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const [message] = await manager.getTranscript(sessionId);
    await manager.saveActiveContext(sessionId, {
      sessionId,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    await unlink(activeContextFile(ctx, sessionId));

    const reopened = await ctx.reopenManager();
    await expectSessionError(
      reopened.restore(sessionId),
      "session_corrupt"
    );
  } finally {
    await ctx.cleanup();
  }
});

test("repairs an active context that is one version ahead", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const [message] = await manager.getTranscript(sessionId);
    await manager.saveActiveContext(sessionId, {
      sessionId,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });

    const active = JSON.parse(
      await readFile(activeContextFile(ctx, sessionId), "utf8")
    ) as { formatVersion: number; snapshot: { version: number } };
    active.snapshot.version = 2;
    await writeFile(
      activeContextFile(ctx, sessionId),
      JSON.stringify(active),
      "utf8"
    );

    const reopened = await ctx.reopenManager();
    const restored = await reopened.restore(sessionId);
    assert.equal(restored.report.activeContextVersion, 2);
    assert.equal(
      restored.report.repairs.some(
        (repair) => repair.code === "active_context_version_advanced"
      ),
      true
    );
  } finally {
    await ctx.cleanup();
  }
});

test("restores from a checkpoint when the active context is corrupt", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const [message] = await manager.getTranscript(sessionId);
    await manager.saveActiveContext(sessionId, {
      sessionId,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    const checkpoint = await manager.saveCheckpoint(sessionId, {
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
    await writeFile(activeContextFile(ctx, sessionId), "{", "utf8");

    const reopened = await ctx.reopenManager();
    const restored = await reopened.restore(sessionId);
    assert.equal(restored.report.usedCheckpointId, checkpoint.id);
    assert.equal((await reopened.getActiveContext(sessionId)).version, 3);

    const [recoveredMessage] = await reopened.getTranscript(sessionId);
    const next = await reopened.saveCheckpoint(sessionId, {
      reason: "recovery",
      snapshot: {
        transcriptAnchor: 1,
        items: [{ message: recoveredMessage, transcriptSequence: 1 }],
        documentRefs: [],
      },
      removedMessageIds: [],
      preservedReferences: [],
      tokensBefore: 1,
      tokensAfter: 1,
    });
    assert.equal(next.snapshot.version, 4);
  } finally {
    await ctx.cleanup();
  }
});


test("version allocation skips corrupt high-version checkpoint files", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const [message] = await manager.getTranscript(sessionId);
    await manager.saveActiveContext(sessionId, {
      sessionId,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    await manager.saveCheckpoint(sessionId, {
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
    await writeFile(
      join(
        ctx.sessionsDir,
        sessionId,
        "checkpoints",
        "000000000009-ckpt_corrupt.json"
      ),
      "{",
      "utf8"
    );

    const next = await manager.saveCheckpoint(sessionId, {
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
    assert.equal(next.snapshot.version, 10);
  } finally {
    await ctx.cleanup();
  }
});

test("interrupts stale runs and turns on cold restore", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const turn = await manager.createTurn(sessionId, {
      type: "user_input",
      content: "go",
    });
    await manager.updateTurnStatus(sessionId, turn.id, "running");
    const run = await manager.createRun(sessionId, turn.id, "fast");
    await manager.updateRunStatus(sessionId, run.id, "running");

    const reopened = await ctx.reopenManager();
    const restored = await reopened.restore(sessionId);
    assert.deepEqual(restored.report.interruptedRunIds, [run.id]);
    assert.deepEqual(restored.report.interruptedTurnIds, [turn.id]);
    assert.equal(
      restored.report.repairs.some(
        (repair) => repair.code === "run_interrupted"
      ),
      true
    );
  } finally {
    await ctx.cleanup();
  }
});

interface ActiveRunSeed {
  manager: SessionManager;
  sessionId: string;
  turnId: string;
  runId: string;
}

async function seedActiveRun(
  ctx: FileContext
): Promise<ActiveRunSeed> {
  const manager = await ctx.createManager();
  const session = await manager.create("world_1");
  await manager.appendMessages(session.id, [userMessage("msg_user")]);
  const turn = await manager.createTurn(session.id, {
    type: "user_input",
    content: "go",
  });
  await manager.updateTurnStatus(session.id, turn.id, "running");
  const run = await manager.createRun(session.id, turn.id, "fast");
  await manager.updateRunStatus(session.id, run.id, "running");
  return {
    manager,
    sessionId: session.id,
    turnId: turn.id,
    runId: run.id,
  };
}

async function coldRestore(
  ctx: FileContext,
  sessionId: string
): Promise<{ reopened: SessionManager; restored: RestoreResult }> {
  const reopened = await ctx.reopenManager();
  return { reopened, restored: await reopened.restore(sessionId) };
}

function assistantWithCalls(
  seed: ActiveRunSeed,
  calls: Array<{ id: string; name: string }>,
  metadata: { turnId: string; runId: string }
): MindMessage {
  return {
    id: `msg_assistant_${calls[0].id}`,
    role: "assistant",
    createdAt: 1_001,
    toolCalls: calls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: {},
    })),
    metadata: {
      sessionId: seed.sessionId,
      turnId: metadata.turnId,
      runId: metadata.runId,
    },
  };
}

function acceptedToolResult(
  seed: ActiveRunSeed,
  toolCallId: string,
  metadata: {
    turnId?: string;
    runId?: string;
    externalExecutionId?: string;
  },
  createdAt = 1_002
): MindMessage {
  return {
    id: `msg_tool_${toolCallId}`,
    role: "tool",
    toolCallId,
    content: "accepted",
    createdAt,
    metadata: {
      sessionId: seed.sessionId,
      toolResultStatus: "running",
      ...(metadata.turnId === undefined ? {} : { turnId: metadata.turnId }),
      ...(metadata.runId === undefined ? {} : { runId: metadata.runId }),
      ...(metadata.externalExecutionId === undefined
        ? {}
        : { externalExecutionId: metadata.externalExecutionId }),
    },
  };
}

test("cold restore recovers execution refs from running tool results", async () => {
  const ctx = await createFileContext();
  try {
    const seed = await seedActiveRun(ctx);
    await seed.manager.appendMessages(seed.sessionId, [
      assistantWithCalls(
        seed,
        [{ id: "call_1", name: "test__external_start" }],
        { turnId: seed.turnId, runId: seed.runId }
      ),
      acceptedToolResult(seed, "call_1", {
        turnId: seed.turnId,
        runId: seed.runId,
        externalExecutionId: "exec_1",
      }),
    ]);

    const { reopened, restored } = await coldRestore(ctx, seed.sessionId);
    assert.equal(
      restored.report.repairs.some(
        (repair) => repair.code === "execution_ref_recovered"
      ),
      true
    );
    assert.deepEqual(restored.report.openExternalExecutionIds, ["exec_1"]);

    const refs = await reopened.listOpenExecutionRefs(seed.sessionId);
    assert.equal(refs.length, 1);
    assert.deepEqual(
      {
        externalExecutionId: refs[0].externalExecutionId,
        sessionId: refs[0].sessionId,
        turnId: refs[0].turnId,
        runId: refs[0].runId,
        toolCallId: refs[0].toolCallId,
        capability: refs[0].capability,
        status: refs[0].status,
        startedAt: refs[0].startedAt,
        updatedAt: refs[0].updatedAt,
      },
      {
        externalExecutionId: "exec_1",
        sessionId: seed.sessionId,
        turnId: seed.turnId,
        runId: seed.runId,
        toolCallId: "call_1",
        capability: "test__external_start",
        status: "running",
        startedAt: 1_002,
        updatedAt: 1_002,
      }
    );

    const reopenedAgain = await ctx.reopenManager();
    const again = await reopenedAgain.restore(seed.sessionId);
    assert.equal(
      again.report.repairs.some(
        (repair) => repair.code === "execution_ref_recovered"
      ),
      false
    );
    assert.equal(
      (await reopenedAgain.listOpenExecutionRefs(seed.sessionId)).length,
      1
    );
  } finally {
    await ctx.cleanup();
  }
});

interface InvalidExecutionCase {
  name: string;
  expectedCode: string;
  buildMessages: (seed: ActiveRunSeed) => MindMessage[];
}

const invalidExecutionCases: InvalidExecutionCase[] = [
  {
    name: "missing external execution id",
    expectedCode: "execution_ref_missing_evidence",
    buildMessages: (seed) => [
      assistantWithCalls(seed, [{ id: "call_1", name: "test__first" }], {
        turnId: seed.turnId,
        runId: seed.runId,
      }),
      acceptedToolResult(seed, "call_1", {
        turnId: seed.turnId,
        runId: seed.runId,
      }),
    ],
  },
  {
    name: "missing run and turn metadata",
    expectedCode: "execution_ref_missing_correlation",
    buildMessages: (seed) => [
      assistantWithCalls(seed, [{ id: "call_1", name: "test__first" }], {
        turnId: seed.turnId,
        runId: seed.runId,
      }),
      acceptedToolResult(seed, "call_1", {
        externalExecutionId: "exec_2",
      }),
    ],
  },
  {
    name: "missing run and turn records",
    expectedCode: "execution_ref_invalid_correlation",
    buildMessages: (seed) => [
      assistantWithCalls(seed, [{ id: "call_1", name: "test__first" }], {
        turnId: "turn_missing",
        runId: "run_missing",
      }),
      acceptedToolResult(seed, "call_1", {
        turnId: "turn_missing",
        runId: "run_missing",
        externalExecutionId: "exec_3",
      }),
    ],
  },
  {
    name: "assistant owner correlation mismatch",
    expectedCode: "execution_ref_invalid_correlation",
    buildMessages: (seed) => [
      assistantWithCalls(seed, [{ id: "call_1", name: "test__first" }], {
        turnId: seed.turnId,
        runId: "run_missing",
      }),
      acceptedToolResult(seed, "call_1", {
        turnId: seed.turnId,
        runId: seed.runId,
        externalExecutionId: "exec_4",
      }),
    ],
  },
];

test("cold restore rejects running tool results with invalid execution evidence", async (t) => {
  for (const testCase of invalidExecutionCases) {
    await t.test(testCase.name, async () => {
      const ctx = await createFileContext();
      try {
        const seed = await seedActiveRun(ctx);
        await seed.manager.appendMessages(
          seed.sessionId,
          testCase.buildMessages(seed)
        );
        const { reopened, restored } = await coldRestore(ctx, seed.sessionId);
        assert.equal(
          restored.report.repairs.some(
            (repair) => repair.code === testCase.expectedCode
          ),
          true,
          testCase.expectedCode
        );
        assert.equal(
          (await reopened.listOpenExecutionRefs(seed.sessionId)).length,
          0
        );
      } finally {
        await ctx.cleanup();
      }
    });
  }
});

test("listTurns reads ordered turns from a cold manager and validates the session ID", async () => {
  const ctx = await createFileContext();
  try {
    const manager = await ctx.createManager();
    const session = await manager.create("world_turns");
    assert.deepEqual(await manager.listTurns(session.id), []);
    const first = await manager.createTurn(session.id, {
      type: "user_input",
      content: "first",
    });
    const second = await manager.createTurn(session.id, {
      type: "user_input",
      content: "second",
    });
    const reopened = await ctx.reopenManager();
    assert.deepEqual(await reopened.listTurns(session.id), [first, second]);
    await expectSessionError(reopened.listTurns("../escape"), "invalid_input");
  } finally {
    await ctx.cleanup();
  }
});

test("cold restore reuses bulk reads and detects a conflict with a newly recovered execution", async () => {
  const reads = new Map<string, number>();
  const ctx = await createFileContext({
    ...nodeFileOps,
    readFile(path, encoding) {
      const file = basename(path);
      reads.set(file, (reads.get(file) ?? 0) + 1);
      return nodeFileOps.readFile(path, encoding);
    },
  });
  try {
    const seed = await seedActiveRun(ctx);
    const correlation = { turnId: seed.turnId, runId: seed.runId };
    const calls = Array.from({ length: 14 }, (_, index) => ({
      id: `call_${index}`,
      name: "test__external_start",
    }));
    await seed.manager.appendMessages(seed.sessionId, [
      assistantWithCalls(seed, calls, correlation),
      ...calls.map((call, index) =>
        acceptedToolResult(seed, call.id, {
          ...correlation,
          externalExecutionId: `exec_${index === 13 ? 12 : index}`,
        })
      ),
    ]);
    for (const [index, call] of calls.slice(0, 12).entries()) {
      await seed.manager.recordExecutionRef({
        ...correlation,
        sessionId: seed.sessionId,
        externalExecutionId: `exec_${index}`,
        toolCallId: call.id,
        capability: call.name,
        status: "running",
        startedAt: 1_002,
        updatedAt: 1_002,
      });
    }
    await seed.manager.updateRunStatus(
      seed.sessionId,
      seed.runId,
      "interrupted"
    );

    const reopened = await ctx.reopenManager();
    reads.clear();
    const { report } = await reopened.restore(seed.sessionId);
    assert.deepEqual(
      report.repairs.filter((repair) =>
        repair.code.startsWith("execution_ref_")
      ),
      [
        {
          code: "execution_ref_recovered",
          message: "execution exec_12 was recovered from a running tool result",
          refs: ["exec_12", "msg_tool_call_12"],
        },
        {
          code: "execution_ref_conflict",
          message: "execution exec_12 is bound to different facts",
          refs: ["exec_12", "msg_tool_call_13"],
        },
      ]
    );
    assert.equal(report.openExternalExecutionIds.length, 13);
    assert.equal(reads.get("runs.jsonl"), 1);
    assert.equal(reads.get("turns.jsonl"), 1);
    // The lookup warms the cache, and the recovered execution updates it.
    assert.equal(reads.get("executions.jsonl"), 1);
  } finally {
    await ctx.cleanup();
  }
});

test("cold restore does not overwrite conflicting execution refs", async () => {
  const ctx = await createFileContext();
  try {
    const seed = await seedActiveRun(ctx);
    await seed.manager.appendMessages(seed.sessionId, [
      assistantWithCalls(
        seed,
        [
          { id: "call_1", name: "test__first" },
          { id: "call_2", name: "test__second" },
        ],
        { turnId: seed.turnId, runId: seed.runId }
      ),
    ]);
    await seed.manager.recordExecutionRef({
      externalExecutionId: "exec_3",
      sessionId: seed.sessionId,
      turnId: seed.turnId,
      runId: seed.runId,
      toolCallId: "call_2",
      capability: "test__second",
      status: "running",
      startedAt: 1_000,
      updatedAt: 1_000,
    });
    await seed.manager.appendMessages(seed.sessionId, [
      acceptedToolResult(seed, "call_1", {
        turnId: seed.turnId,
        runId: seed.runId,
        externalExecutionId: "exec_3",
      }),
    ]);

    const { reopened, restored } = await coldRestore(ctx, seed.sessionId);
    assert.equal(
      restored.report.repairs.some(
        (repair) => repair.code === "execution_ref_conflict"
      ),
      true
    );

    const refs = await reopened.listOpenExecutionRefs(seed.sessionId);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].toolCallId, "call_2");
    assert.equal(refs[0].capability, "test__second");
  } finally {
    await ctx.cleanup();
  }
});

test("rejects restore of a closed session", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    await manager.close(sessionId);
    const reopened = await ctx.reopenManager();
    await expectSessionError(
      reopened.restore(sessionId),
      "session_closed"
    );
  } finally {
    await ctx.cleanup();
  }
});

test("restore does not append observations", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const before = await manager.getTranscript(sessionId);
    const reopened = await ctx.reopenManager();
    await reopened.restore(sessionId);
    const after = await reopened.getTranscript(sessionId);
    assert.deepEqual(
      after.map((message) => message.id),
      before.map((message) => message.id)
    );
  } finally {
    await ctx.cleanup();
  }
});

test("session corruption is not hidden behind an empty context", async () => {
  const ctx = await createFileContext();
  try {
    const { manager, sessionId } = await seedSession(ctx);
    const [message] = await manager.getTranscript(sessionId);
    await manager.saveActiveContext(sessionId, {
      sessionId,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    const active = JSON.parse(
      await readFile(activeContextFile(ctx, sessionId), "utf8")
    ) as { formatVersion: number; snapshot: { version: number } };
    active.snapshot.version = 9;
    await writeFile(
      activeContextFile(ctx, sessionId),
      JSON.stringify(active),
      "utf8"
    );

    const reopened = await ctx.reopenManager();
    await expectSessionError(
      reopened.restore(sessionId),
      "session_corrupt"
    );
  } finally {
    await ctx.cleanup();
  }
});

test("unknown session restore fails with session_not_found", async () => {
  const ctx = await createFileContext();
  try {
    const manager = await ctx.createManager();
    await expectSessionError(
      manager.restore("ses_missing"),
      "session_not_found"
    );
  } finally {
    await ctx.cleanup();
  }
});

test("SessionError exposes its code", () => {
  const error = new SessionError("session_corrupt", "bad");
  assert.equal(error.code, "session_corrupt");
});

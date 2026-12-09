import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import { createClock, createIds } from "./helpers.ts";

async function runWithStorage(
  createStorage: () => SessionStorage,
  cleanup?: () => Promise<void>
): Promise<void> {
  const storage = createStorage();
  await storage.init();
  try {
    const manager = createSessionManager({
      storage,
      clock: createClock(),
      generateId: createIds(),
    });

    const session = await manager.create("world_1");
    assert.equal(session.status, "active");
    assert.equal(session.worldSessionId, "world_1");

    const found = await manager.getByWorldSession("world_1");
    assert.equal(found?.id, session.id);

    const append = await manager.appendMessages(session.id, [
      {
        id: "msg_1",
        role: "user",
        content: "hello",
        createdAt: 1000,
      },
    ]);
    assert.deepEqual(append, {
      firstSequence: 1,
      lastSequence: 1,
      version: 1,
    });

    const restored = await manager.restore(session.id);
    assert.equal(restored.report.transcriptVersion, 1);
    assert.deepEqual(restored.report.repairs, []);

    const messages = await manager.getTranscript(session.id);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].metadata?.sessionId, session.id);

    const active = await manager.getActiveContext(session.id);
    assert.equal(active.version, 0);
    assert.deepEqual(active.items, []);

    const saved = await manager.saveActiveContext(session.id, {
      sessionId: session.id,
      version: 0,
      transcriptAnchor: 1,
      items: [
        {
          message: messages[0],
          transcriptSequence: 1,
        },
      ],
      documentRefs: [],
      createdAt: 1000,
      updatedAt: 1000,
    });
    assert.equal(saved.version, 1);
    assert.equal(saved.items.length, 1);

    const checkpoint = await manager.saveCheckpoint(session.id, {
      reason: "manual",
      snapshot: {
        transcriptAnchor: 1,
        items: [
          {
            message: messages[0],
            transcriptSequence: 1,
          },
        ],
        documentRefs: [],
        tokenCount: 10,
        budgetTokens: 100,
      },
      removedMessageIds: [],
      preservedReferences: [],
      tokensBefore: 10,
      tokensAfter: 10,
    });
    assert.equal(checkpoint.snapshot.version, 2);
    assert.equal(checkpoint.snapshot.checkpointId, checkpoint.id);

    const turn = await manager.createTurn(session.id, {
      type: "user_input",
      content: "hi",
    });
    assert.equal(turn.status, "queued");
    const runningTurn = await manager.updateTurnStatus(
      session.id,
      turn.id,
      "running"
    );
    assert.equal(runningTurn.status, "running");

    const run = await manager.createRun(session.id, turn.id, "fast");
    assert.equal(run.status, "queued");
    const runningRun = await manager.updateRunStatus(
      session.id,
      run.id,
      "running"
    );
    assert.equal(runningRun.status, "running");
    const counted = await manager.incrementRunCounters(session.id, run.id, {
      modelCalls: 1,
    });
    assert.equal(counted.modelCallCount, 1);
    const completedRun = await manager.updateRunStatus(
      session.id,
      run.id,
      "completed"
    );
    assert.equal(completedRun.status, "completed");
    const completedTurn = await manager.updateTurnStatus(
      session.id,
      turn.id,
      "completed"
    );
    assert.equal(completedTurn.status, "completed");

    const diagnosis = await manager.diagnose(session.id);
    assert.equal(
      diagnosis.issues.filter((issue) => issue.severity === "error").length,
      0
    );

    await manager.close(session.id);
    const closed = await manager.get(session.id);
    assert.equal(closed?.status, "closed");
  } finally {
    await storage.close();
    if (cleanup) {
      await cleanup();
    }
  }
}

test("in-memory session manager happy path", async () => {
  await runWithStorage(() => createInMemorySessionStorage());
});

test("file session manager happy path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-session-"));
  await runWithStorage(
    () => createFileSessionStorage({ dataDir: dir }),
    () => rm(dir, { recursive: true, force: true })
  );
});

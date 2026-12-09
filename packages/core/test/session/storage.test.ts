import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SessionError } from "@ludensagent/core/session/errors.ts";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import {
  createClock,
  createIds,
  expectSessionError,
  harnesses,
  userMessage,
} from "./helpers.ts";

for (const harness of harnesses) {
  test(`${harness.name}: serializes concurrent appends and preserves order`, async () => {
    const h = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          h.manager.appendMessages(session.id, [
            userMessage(`msg_${index}`),
          ])
        )
      );
      assert.deepEqual(
        results.map((result) => result.firstSequence).sort((a, b) => a - b),
        [1, 2, 3, 4, 5]
      );
      const messages = await h.manager.getTranscript(session.id);
      assert.equal(messages.length, 5);
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: expectedVersion conflicts under concurrency`, async () => {
    const h = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      await h.manager.appendMessages(session.id, [userMessage("msg_user")]);
      const [message] = await h.manager.getTranscript(session.id);
      const snapshot = {
        sessionId: session.id,
        version: 0,
        transcriptAnchor: 1,
        items: [{ message, transcriptSequence: 1 }],
        documentRefs: [],
        createdAt: 1,
        updatedAt: 1,
      };
      const results = await Promise.allSettled([
        h.manager.saveActiveContext(session.id, snapshot, 0),
        h.manager.saveActiveContext(session.id, snapshot, 0),
      ]);
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1
      );
      const rejected = results.find(
        (result) => result.status === "rejected"
      );
      assert.ok(rejected && rejected.status === "rejected");
      assert.ok(rejected.reason instanceof SessionError);
      assert.equal(rejected.reason.code, "version_conflict");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: concurrent creates keep world sessions unique`, async () => {
    const h = await harness.create();
    try {
      const results = await Promise.allSettled([
        h.manager.create("world_1"),
        h.manager.create("world_1"),
      ]);
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1
      );
      const rejected = results.find(
        (result) => result.status === "rejected"
      );
      assert.ok(rejected && rejected.status === "rejected");
      assert.equal(rejected.reason.code, "session_already_exists");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: concurrent runs allow only one active run`, async () => {
    const h = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "go",
      });
      const results = await Promise.allSettled([
        h.manager.createRun(session.id, turn.id, "fast"),
        h.manager.createRun(session.id, turn.id, "fast"),
      ]);
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1
      );
      const rejected = results.find(
        (result) => result.status === "rejected"
      );
      assert.ok(rejected && rejected.status === "rejected");
      assert.equal(rejected.reason.code, "session_busy");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: reads do not expose mutable storage state`, async () => {
    const h = await harness.create();
    try {
      const session = await h.manager.create("world_1");
      await h.manager.appendMessages(session.id, [userMessage("msg_user")]);
      const first = await h.manager.getTranscript(session.id);
      first[0].content = "mutated";
      const second = await h.manager.getTranscript(session.id);
      assert.equal(second[0].content, "hello");
    } finally {
      await h.cleanup();
    }
  });

  test(`${harness.name}: inspect reports missing directories`, async () => {
    const h = await harness.create();
    try {
      const inspection = await h.storage.inspect("ses_missing");
      assert.equal(inspection.directoryExists, false);
    } finally {
      await h.cleanup();
    }
  });
}

test("in-memory transcript state and checkpoint inspection", async () => {
  const storage = createInMemorySessionStorage();
  await storage.init();
  try {
    const manager = createSessionManager({
      storage,
      clock: createClock(),
      generateId: createIds(),
    });
    const badSession = await manager.create("world_bad");
    await storage.transaction(badSession.id, async (stores) => {
      assert.equal(
        await stores.transcript.lastSequence(badSession.id),
        0
      );
      assert.equal(await stores.checkpoints.latest(badSession.id), null);
      await stores.transcript.append(
        badSession.id,
        [
          {
            id: "msg_bad",
            role: "narrator",
            content: "x",
            createdAt: 1,
          } as never,
        ],
        1
      );
      await expectSessionError(
        stores.transcript.loadDerivedState(badSession.id),
        "transcript_corrupt"
      );
    });

    const session = await manager.create("world_1");
    await manager.appendMessages(session.id, [userMessage("msg_user")]);
    const [message] = await manager.getTranscript(session.id);
    await manager.saveActiveContext(session.id, {
      sessionId: session.id,
      version: 0,
      transcriptAnchor: 1,
      items: [{ message, transcriptSequence: 1 }],
      documentRefs: [],
      createdAt: 1,
      updatedAt: 1,
    });
    const checkpoint = await manager.saveCheckpoint(session.id, {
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

    const inspection = await storage.inspect(session.id);
    assert.equal(inspection.checkpointFiles.length, 1);
    assert.equal(inspection.checkpointFiles[0].valid, true);

    await storage.transaction(session.id, async (stores) => {
      assert.equal(
        (await stores.checkpoints.latest(session.id))?.id,
        checkpoint.id
      );
      await expectSessionError(
        stores.checkpoints.insert(checkpoint),
        "checkpoint_invalid"
      );
      const second = {
        ...checkpoint,
        id: "ckpt_2",
        snapshot: {
          ...checkpoint.snapshot,
          version: checkpoint.snapshot.version + 1,
          checkpointId: "ckpt_2",
        },
      };
      await stores.checkpoints.insert(second);
      assert.equal(
        (await stores.checkpoints.latest(session.id))?.id,
        "ckpt_2"
      );
    });
  } finally {
    await storage.close();
  }
});

test("in-memory storage requires init and rejects use after close", async () => {
  const storage = createInMemorySessionStorage();
  const read = () => storage.read(async () => undefined);
  await assert.rejects(read(), (error: unknown) =>
    error instanceof SessionError && error.code === "storage_unavailable"
  );
  await storage.init();
  await read();
  await storage.close();
  await assert.rejects(read(), (error: unknown) =>
    error instanceof SessionError && error.code === "storage_unavailable"
  );
});

test("file storage requires init and rejects use after close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-storage-"));
  try {
    const storage = createFileSessionStorage({ dataDir: dir });
    const read = () => storage.read(async () => undefined);
    await assert.rejects(read(), (error: unknown) =>
      error instanceof SessionError && error.code === "storage_unavailable"
    );
    await storage.init();
    await read();
    await storage.close();
    await assert.rejects(read(), (error: unknown) =>
      error instanceof SessionError && error.code === "storage_unavailable"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("store-only access requires a session-bound view", async () => {
  const storages: SessionStorage[] = [];
  const memory = createInMemorySessionStorage();
  await memory.init();
  storages.push(memory);
  const dir = await mkdtemp(join(tmpdir(), "ludens-store-bound-"));
  const file = createFileSessionStorage({ dataDir: dir });
  await file.init();
  storages.push(file);
  try {
    for (const storage of storages) {
      const manager = createSessionManager({
        storage,
        clock: createClock(),
        generateId: createIds(),
      });
      const session = await manager.create("world_1");
      await storage.read(async (stores) => {
        await expectSessionError(
          stores.sessions.getTurn("turn_missing"),
          "session_not_loaded"
        );
        await expectSessionError(
          stores.sessions.getRun("run_missing"),
          "session_not_loaded"
        );
        await expectSessionError(
          stores.sessions.getExecution("exec_missing"),
          "session_not_loaded"
        );
        assert.ok(await stores.sessions.get(session.id));
      });
    }
  } finally {
    await memory.close();
    await file.close();
    await rm(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { ReasoningMode } from "@ludensagent/core/session/types.ts";
import {
  createClock,
  createIds,
  expectSessionError,
  harnesses,
} from "./helpers.ts";

for (const harness of harnesses) {
  test(`${harness.name}: session current reasoning mode`, async () => {
    const h = await harness.create();
    try {
      const session = await h.manager.create("world_mode");
      assert.equal(session.currentReasoningMode, undefined);

      const deliberate = await h.manager.setReasoningMode(
        session.id,
        "deliberate"
      );
      assert.equal(deliberate.currentReasoningMode, "deliberate");
      assert.ok(deliberate.updatedAt > session.updatedAt);
      assert.equal(
        (await h.manager.get(session.id))?.currentReasoningMode,
        "deliberate"
      );

      const unchanged = await h.manager.setReasoningMode(
        session.id,
        "deliberate"
      );
      assert.equal(unchanged.updatedAt, deliberate.updatedAt);

      assert.deepEqual(
        await h.storage.read((stores) =>
          stores.sessions.listTurns(session.id)
        ),
        []
      );
      assert.deepEqual(
        await h.storage.read((stores) =>
          stores.sessions.listRuns(session.id)
        ),
        []
      );
      const afterSwitch = await h.manager.get(session.id);
      assert.equal(afterSwitch?.transcriptVersion, 0);
      assert.equal(afterSwitch?.activeContextVersion, 0);
      const activeContext = await h.manager.getActiveContext(session.id);
      assert.equal(activeContext.version, 0);
      assert.deepEqual(activeContext.items, []);
      assert.deepEqual(activeContext.documentRefs, []);

      const turn = await h.manager.createTurn(session.id, {
        type: "user_input",
        content: "go",
      });
      const run = await h.manager.createRun(
        session.id,
        turn.id,
        "deliberate"
      );
      await h.manager.setReasoningMode(session.id, "fast");

      const runs = await h.storage.read((stores) =>
        stores.sessions.listRuns(session.id)
      );
      assert.equal(runs.find((item) => item.id === run.id)?.reasoningMode, "deliberate");
      assert.equal(
        (await h.manager.get(session.id))?.currentReasoningMode,
        "fast"
      );

      const beforeInvalid = await h.manager.get(session.id);
      await expectSessionError(
        h.manager.setReasoningMode(
          session.id,
          "turbo" as unknown as ReasoningMode
        ),
        "invalid_input"
      );
      const afterInvalid = await h.manager.get(session.id);
      assert.equal(afterInvalid?.currentReasoningMode, "fast");
      assert.equal(afterInvalid?.updatedAt, beforeInvalid?.updatedAt);
      await expectSessionError(
        h.manager.setReasoningMode("ses_missing", "fast"),
        "session_not_loaded"
      );

      const unloaded = createSessionManager({
        storage: h.storage,
        clock: createClock(2000),
        generateId: createIds(),
      });
      await expectSessionError(
        unloaded.setReasoningMode(session.id, "deliberate"),
        "session_not_loaded"
      );

      await h.manager.updateRunStatus(session.id, run.id, "running");
      await h.manager.updateRunStatus(session.id, run.id, "completed");

      const observer = createSessionManager({
        storage: h.storage,
        clock: createClock(3000),
        generateId: createIds(),
      });
      await observer.restore(session.id);
      await h.manager.close(session.id);
      await expectSessionError(
        observer.setReasoningMode(session.id, "deliberate"),
        "session_closed"
      );
      await expectSessionError(
        h.manager.setReasoningMode(session.id, "fast"),
        "session_not_loaded"
      );
    } finally {
      await h.cleanup();
    }
  });
}

test("file: reasoning mode survives restart and legacy sessions stay readable", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-mode-"));
  let storage = createFileSessionStorage({ dataDir });
  await storage.init();
  try {
    let manager: SessionManager = createSessionManager({
      storage,
      clock: createClock(),
      generateId: createIds(),
    });
    const session = await manager.create("world_restart");
    await manager.setReasoningMode(session.id, "deliberate");

    const legacy = await manager.create("world_legacy_file");
    const legacyPath = join(dataDir, "sessions", legacy.id, "session.json");
    const legacyBefore = await readFile(legacyPath, "utf8");

    await storage.close();
    storage = createFileSessionStorage({ dataDir });
    await storage.init();
    manager = createSessionManager({
      storage,
      clock: createClock(5000),
      generateId: createIds(),
    });

    assert.equal(
      (await manager.get(session.id))?.currentReasoningMode,
      "deliberate"
    );
    const restored = await manager.restore(session.id);
    assert.equal(restored.session.currentReasoningMode, "deliberate");

    const sessionPath = join(dataDir, "sessions", session.id, "session.json");
    const sessionBytes = await readFile(sessionPath, "utf8");
    await manager.setReasoningMode(session.id, "deliberate");
    assert.equal(await readFile(sessionPath, "utf8"), sessionBytes);

    const legacyLoaded = await manager.get(legacy.id);
    assert.equal(legacyLoaded?.currentReasoningMode, undefined);
    assert.equal(legacyLoaded?.updatedAt, legacy.updatedAt);
    assert.equal(await readFile(legacyPath, "utf8"), legacyBefore);

    const legacyRestored = await manager.restore(legacy.id);
    assert.equal(legacyRestored.session.currentReasoningMode, undefined);
    assert.equal(await readFile(legacyPath, "utf8"), legacyBefore);
  } finally {
    await storage.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

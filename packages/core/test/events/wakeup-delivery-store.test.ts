import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { EventError } from "@ludens/core/events/errors.ts";
import { createFileWakeupDeliveryStore } from "@ludens/core/events/file-wakeup-delivery-store.ts";
import type {
  EventDecision,
  MindEvent,
} from "@ludens/core/events/types.ts";
import {
  createSessionWakeupPort,
  type WakeupRequest,
} from "@ludens/core/events/wakeup.ts";
import { createInMemoryHarness } from "../session/helpers.ts";

async function withStore(
  run: (
    store: ReturnType<typeof createFileWakeupDeliveryStore>,
    dataDir: string
  ) => Promise<void>
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-wakeup-"));
  try {
    await run(createFileWakeupDeliveryStore({ dataDir }), dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function isInvalidInput(error: unknown): boolean {
  return error instanceof EventError && error.code === "invalid_input";
}

test("the file store persists delivery records across instances", async () => {
  await withStore(async (store, dataDir) => {
    await store.save("execnotice_1", {
      turnId: "turn_2",
      runId: "run_2",
    });
    assert.deepEqual(await store.find("execnotice_1"), {
      turnId: "turn_2",
      runId: "run_2",
    });

    const reopened = createFileWakeupDeliveryStore({ dataDir });
    assert.deepEqual(await reopened.find("execnotice_1"), {
      turnId: "turn_2",
      runId: "run_2",
    });
    assert.equal(await store.find("execnotice_other"), null);
  });
});

test("the file store rejects invalid input and corrupt records", async () => {
  assert.throws(
    () => createFileWakeupDeliveryStore({ dataDir: "" }),
    isInvalidInput
  );
  await withStore(async (store, dataDir) => {
    await assert.rejects(store.find(""), isInvalidInput);
    await assert.rejects(
      store.save("", { turnId: "turn_1" }),
      isInvalidInput
    );
    await assert.rejects(
      store.save("execnotice_1", { turnId: "" }),
      isInvalidInput
    );

    await store.save("execnotice_1", { turnId: "turn_1" });
    const directory = join(dataDir, "wakeup-delivery");
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const recordPath = join(directory, files[0]);
    await writeFile(recordPath, "not json", "utf8");
    await assert.rejects(store.find("execnotice_1"));

    await rm(recordPath);
    await mkdir(recordPath);
    await assert.rejects(store.find("execnotice_1"));
  });
});

test("a failed save removes its temporary file", async () => {
  await withStore(async (store, dataDir) => {
    await store.save("execnotice_1", { turnId: "turn_1" });
    const directory = join(dataDir, "wakeup-delivery");
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const target = join(directory, files[0]);
    await rm(target);
    await mkdir(target);
    await assert.rejects(
      store.save("execnotice_1", { turnId: "turn_2" })
    );
    const after = await readdir(directory);
    assert.deepEqual(after, [files[0]]);
  });
});

test("a delivery key reuses the accepted Turn through the file store", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-wakeup-port-"));
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_file_delivery");
    const store = createFileWakeupDeliveryStore({ dataDir });
    let starts = 0;
    const port = createSessionWakeupPort({
      sessions: base.manager,
      delivery: store,
      async startTurn() {
        starts += 1;
        return { started: true, runId: "run_1" };
      },
    });
    const event: MindEvent = {
      id: "evt_1",
      sessionId: session.id,
      source: "adapter",
      gameId: "game",
      category: "execution",
      type: "execution_completed",
      urgency: "normal",
      summary: "execution completed",
      payload: {},
      createdAt: 1_000,
    };
    const decision: EventDecision = {
      wakeup: true,
      handling: "fast_wakeup",
      urgency: "normal",
      interruptCurrentRun: false,
      deferred: false,
      eventIds: ["evt_1"],
      reason: "execution completed",
    };
    const request = (): WakeupRequest => ({
      sessionId: session.id,
      deliveryKey: "execnotice_1",
      events: [event],
      decision,
      trigger: {
        type: "game_event",
        event: "execution_completed",
        payload: { eventIds: ["evt_1"] },
      },
    });

    const first = await port.wake(request());
    const second = await port.wake(request());
    assert.equal(first.started, true);
    assert.equal(second.started, true);
    assert.equal(second.turnId, first.turnId);
    assert.equal(second.runId, "run_1");
    assert.equal(starts, 1);

    let reopenedStarts = 0;
    const reopened = createSessionWakeupPort({
      sessions: base.manager,
      delivery: createFileWakeupDeliveryStore({ dataDir }),
      async startTurn() {
        reopenedStarts += 1;
        return { started: true, runId: "run_2" };
      },
    });
    const third = await reopened.wake(request());
    assert.equal(third.started, true);
    assert.equal(third.turnId, first.turnId);
    assert.equal(third.runId, "run_1");
    assert.equal(reopenedStarts, 0);

    const turns = await base.storage.read((stores) =>
      stores.sessions.listTurns(session.id)
    );
    assert.equal(turns.length, 1);
  } finally {
    await base.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

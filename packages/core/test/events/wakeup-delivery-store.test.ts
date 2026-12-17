import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

import { EventError } from "@ludensagent/core/events/errors.ts";
import { createFileWakeupDeliveryStore } from "@ludensagent/core/events/file-wakeup-delivery-store.ts";
import type {
  EventDecision,
  MindEvent,
} from "@ludensagent/core/events/types.ts";
import {
  createInMemoryWakeupDeliveryStore,
  createSessionWakeupPort,
  createWakeupDeliveryKey,
  validateWakeupDeliveryRecord,
  type WakeupDeliveryRecord,
  type WakeupRequest,
} from "@ludensagent/core/events/wakeup.ts";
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

function deliveryRecord(
  deliveryKey: string,
  sessionId: string,
  overrides: Partial<WakeupDeliveryRecord> = {}
): WakeupDeliveryRecord {
  return {
    deliveryKey,
    sessionId,
    stage: "delivered",
    eventId: "evt_1",
    sourceId: "adapter",
    updatedAt: 1_000,
    attempts: 1,
    ...overrides,
  };
}

test("the file store persists delivery records across instances", async () => {
  await withStore(async (store, dataDir) => {
    await store.save(
      "ses_1:execnotice_1",
      deliveryRecord("ses_1:execnotice_1", "ses_1", {
        turnId: "turn_2",
        runId: "run_2",
      })
    );
    assert.deepEqual(await store.find("ses_1:execnotice_1"), {
      deliveryKey: "ses_1:execnotice_1",
      sessionId: "ses_1",
      stage: "delivered",
      eventId: "evt_1",
      sourceId: "adapter",
      updatedAt: 1_000,
      attempts: 1,
      turnId: "turn_2",
      runId: "run_2",
    });

    const reopened = createFileWakeupDeliveryStore({ dataDir });
    assert.deepEqual(await reopened.find("ses_1:execnotice_1"), {
      deliveryKey: "ses_1:execnotice_1",
      sessionId: "ses_1",
      stage: "delivered",
      eventId: "evt_1",
      sourceId: "adapter",
      updatedAt: 1_000,
      attempts: 1,
      turnId: "turn_2",
      runId: "run_2",
    });
    assert.equal(await store.find("ses_1:execnotice_other"), null);
  });
});

test("the file store lists and clears only one Session", async () => {
  await withStore(async (store) => {
    await store.save(
      "ses_1:a",
      deliveryRecord("ses_1:a", "ses_1", {
        turnId: "turn_1",
      })
    );
    await store.save(
      "ses_1:b",
      deliveryRecord("ses_1:b", "ses_1", {
        stage: "turn_created",
        turnId: "turn_2",
      })
    );
    await store.save(
      "ses_2:a",
      deliveryRecord("ses_2:a", "ses_2", {
        turnId: "turn_3",
      })
    );

    const listed = await store.list?.("ses_1");
    assert.deepEqual(
      listed?.map((item) => item.deliveryKey).sort(),
      ["ses_1:a", "ses_1:b"]
    );
    await store.clearSession?.("ses_1");
    assert.deepEqual(await store.list?.("ses_1"), []);
    assert.equal(
      (await store.list?.("ses_2"))?.length,
      1
    );
  });
});

test("delivery record validation rejects each invalid field", () => {
  const valid = deliveryRecord("ses_1:record", "ses_1");
  const cases: Array<{ name: string; value: unknown }> = [
    { name: "not an object", value: null },
    { name: "empty delivery key", value: { ...valid, deliveryKey: "" } },
    { name: "empty session id", value: { ...valid, sessionId: "" } },
    { name: "unknown stage", value: { ...valid, stage: "unknown" } },
    { name: "empty event id", value: { ...valid, eventId: "" } },
    { name: "empty source id", value: { ...valid, sourceId: "" } },
    {
      name: "non-finite update time",
      value: { ...valid, updatedAt: Number.NaN },
    },
    { name: "fractional attempts", value: { ...valid, attempts: 1.5 } },
    { name: "negative attempts", value: { ...valid, attempts: -1 } },
    { name: "empty turn id", value: { ...valid, turnId: "" } },
    { name: "empty run id", value: { ...valid, runId: "" } },
    { name: "empty last error", value: { ...valid, lastError: "" } },
    {
      name: "unknown failure kind",
      value: { ...valid, failureKind: "unknown" },
    },
    {
      name: "non-finite next attempt",
      value: { ...valid, nextAttemptAt: Number.NaN },
    },
  ];
  for (const { name, value } of cases) {
    assert.throws(
      () => validateWakeupDeliveryRecord(value),
      isInvalidInput,
      name
    );
  }
  assert.deepEqual(validateWakeupDeliveryRecord(valid), valid);
});

test("the session-scoped delivery key is collision-free and validated", () => {
  assert.equal(
    createWakeupDeliveryKey("ses_1", "evt_1"),
    "5:ses_1evt_1"
  );
  assert.throws(
    () => createWakeupDeliveryKey("", "evt_1"),
    isInvalidInput
  );
  assert.throws(
    () => createWakeupDeliveryKey("ses_1", ""),
    isInvalidInput
  );
});

test("the in-memory store validates keys, records, and cleanup input", async () => {
  const store = createInMemoryWakeupDeliveryStore();
  await assert.rejects(store.find(""), isInvalidInput);
  await assert.rejects(
    store.save("", deliveryRecord("", "ses_1")),
    isInvalidInput
  );
  await assert.rejects(
    store.save(
      "ses_1:record",
      deliveryRecord("ses_1:other", "ses_1")
    ),
    isInvalidInput
  );
  await assert.rejects(store.list!(""), isInvalidInput);
  await assert.rejects(store.clearSession!(""), isInvalidInput);

  await store.save(
    "ses_1:record",
    deliveryRecord("ses_1:record", "ses_1")
  );
  assert.equal((await store.list?.("ses_1"))?.length, 1);
  await store.clearSession?.("ses_1");
  assert.equal(await store.find("ses_1:record"), null);
});

test("the file store handles missing directories and invalid cleanup input", async () => {
  await withStore(async (store) => {
    await assert.rejects(store.list!(""), isInvalidInput);
    await assert.rejects(store.clearSession!(""), isInvalidInput);
    assert.deepEqual(await store.list?.("ses_1"), []);
    await store.clearSession?.("ses_1");
  });
});

test("the file store ignores non-record files", async () => {
  await withStore(async (store, dataDir) => {
    const directory = join(dataDir, "wakeup-delivery");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "notes.txt"), "ignore", "utf8");
    await writeFile(join(directory, "partial.tmp"), "ignore", "utf8");
    assert.deepEqual(await store.list?.("ses_1"), []);
    await store.clearSession?.("ses_1");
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
      store.save("", deliveryRecord("", "ses_1")),
      isInvalidInput
    );
    await assert.rejects(
      store.save(
        "ses_1:record",
        deliveryRecord("ses_1:record", "ses_1", {
          turnId: "",
        })
      ),
      isInvalidInput
    );
    await assert.rejects(
      store.save(
        "ses_1:record",
        deliveryRecord("ses_1:other", "ses_1")
      ),
      isInvalidInput
    );
    await assert.rejects(
      store.save(
        "ses_1:record",
        deliveryRecord("ses_1:record", "ses_1", {
          stage: "unknown" as never,
        })
      ),
      isInvalidInput
    );

    await store.save(
      "ses_1:record",
      deliveryRecord("ses_1:record", "ses_1")
    );
    const directory = join(dataDir, "wakeup-delivery");
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const recordPath = join(directory, files[0]);
    await writeFile(recordPath, "not json", "utf8");
    await assert.rejects(store.find("ses_1:record"));

    await rm(recordPath);
    await mkdir(recordPath);
    await assert.rejects(store.find("ses_1:record"));
  });
});

test("the file store lists many records in filename order and rejects corrupt records", async () => {
  await withStore(async (store, dataDir) => {
    const recordsByFile = new Map<string, WakeupDeliveryRecord>();
    for (let index = 0; index < 80; index++) {
      const deliveryKey = `ses_1:record_${index}`;
      const record = deliveryRecord(deliveryKey, "ses_1");
      await store.save(deliveryKey, record);
      const hash = createHash("sha256")
        .update(deliveryKey)
        .digest("hex");
      recordsByFile.set(`${hash}.json`, record);
    }
    const names = [...recordsByFile.keys()].sort();
    const reopened = createFileWakeupDeliveryStore({ dataDir });
    assert.ok(reopened.list);
    assert.deepEqual(
      await reopened.list("ses_1"),
      names.map((name) => recordsByFile.get(name))
    );

    await writeFile(
      join(dataDir, "wakeup-delivery", names[40]),
      "{not-json",
      "utf8"
    );
    await assert.rejects(reopened.list("ses_1"), {
      name: "EventError",
      code: "invalid_input",
      message: "wakeup delivery record is corrupt",
    });
  });
});

test("a failed save removes its temporary file", async () => {
  await withStore(async (store, dataDir) => {
    await store.save(
      "ses_1:record",
      deliveryRecord("ses_1:record", "ses_1")
    );
    const directory = join(dataDir, "wakeup-delivery");
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    const target = join(directory, files[0]);
    await rm(target);
    await mkdir(target);
    await assert.rejects(
      store.save(
        "ses_1:record",
        deliveryRecord("ses_1:record", "ses_1", {
          stage: "turn_created",
          turnId: "turn_2",
        })
      )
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
    let acceptedRunId = "";
    const port = createSessionWakeupPort({
      sessions: base.manager,
      delivery: store,
      async startTurn(input) {
        starts += 1;
        await base.manager.updateTurnStatus(
          session.id,
          input.turn.id,
          "running"
        );
        const run = await base.manager.createRun(
          session.id,
          input.turn.id,
          "fast"
        );
        acceptedRunId = run.id;
        await input.onAccepted?.({
          turnId: input.turn.id,
          runId: run.id,
        });
        return { started: true, runId: run.id };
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
    assert.equal(second.runId, acceptedRunId);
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
    assert.equal(third.runId, acceptedRunId);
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

test("the file wakeup delivery store prunes expired delivered and permanent-failed records while preserving active stages", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-wakeup-retain-"));
  try {
    assert.throws(
      () => createFileWakeupDeliveryStore({ dataDir, retentionMs: -1 }),
      isInvalidInput
    );
    assert.throws(
      () => createFileWakeupDeliveryStore({ dataDir, pruneIntervalMs: -1 }),
      isInvalidInput
    );

    const day = 24 * 60 * 60 * 1_000;
    const retentionMs = 7 * day;
    let now = 1_700_000_000_000;
    const store = createFileWakeupDeliveryStore({
      dataDir,
      retentionMs,
      pruneIntervalMs: 0,
      clock: () => now,
    });

    await store.save(
      "ses_1:old_delivered",
      deliveryRecord("ses_1:old_delivered", "ses_1", {
        stage: "delivered",
        updatedAt: now,
      })
    );
    await store.save(
      "ses_1:old_perm_failed",
      deliveryRecord("ses_1:old_perm_failed", "ses_1", {
        stage: "failed",
        failureKind: "permanent",
        lastError: "rejected",
        updatedAt: now,
      })
    );
    await store.save(
      "ses_1:old_run_accepted",
      deliveryRecord("ses_1:old_run_accepted", "ses_1", {
        stage: "run_accepted",
        updatedAt: now,
      })
    );
    await store.save(
      "ses_1:old_retryable",
      deliveryRecord("ses_1:old_retryable", "ses_1", {
        stage: "failed",
        failureKind: "retryable",
        lastError: "busy",
        updatedAt: now,
      })
    );

    now += retentionMs + 1_000;
    await store.save(
      "ses_1:fresh_delivered",
      deliveryRecord("ses_1:fresh_delivered", "ses_1", {
        stage: "delivered",
        updatedAt: now,
      })
    );

    assert.equal(await store.find("ses_1:old_delivered"), null);
    assert.equal(await store.find("ses_1:old_perm_failed"), null);
    assert.ok(await store.find("ses_1:old_run_accepted"));
    assert.ok(await store.find("ses_1:old_retryable"));
    assert.ok(await store.find("ses_1:fresh_delivered"));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

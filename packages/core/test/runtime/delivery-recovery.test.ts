import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { createFileWakeupDeliveryStore } from "@ludensagent/core/events/file-wakeup-delivery-store.ts";
import type { GameSignal } from "@ludensagent/core/events/types.ts";
import {
  createInMemoryWakeupDeliveryStore,
  createWakeupDeliveryKey,
  type WakeupDeliveryRecord,
  type WakeupDeliveryStore,
} from "@ludensagent/core/events/wakeup.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import {
  createMindRuntimeInst,
} from "@ludensagent/core/runtime/index.ts";
import type { MindRuntimeInstOptions } from "@ludensagent/core/runtime/types.ts";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { nodeFileOps } from "@ludensagent/core/session/session-io.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import {
  createFakeProvider,
  textResponse,
} from "../agent/helpers.ts";
import { createClock, createIds } from "../session/helpers.ts";
import {
  createRuntimeHarness,
  readSessionRecords,
  waitFor,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

function signal(
  sessionId: string,
  id = "evt_1"
): GameSignal {
  return {
    id,
    sessionId,
    gameId: "game_1",
    source: "adapter_1",
    category: "world",
    type: "entity_spotted",
    urgency: "high",
    summary: "A wolf is visible.",
    timestamp: 1_000,
    payload: { entityId: "wolf_1" },
    evidence: { source: "direct_observation" },
  };
}

function record(
  deliveryKey: string,
  sessionId: string,
  overrides: Partial<WakeupDeliveryRecord> = {}
): WakeupDeliveryRecord {
  return {
    deliveryKey,
    sessionId,
    stage: "received",
    eventId: "evt_manual",
    sourceId: "adapter_1",
    updatedAt: 1_000,
    attempts: 1,
    ...overrides,
  };
}

test("restore uses one bulk read per index for delivered, accepted, and created wakeups", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const reads = new Map<string, number>();
  let failRunRead = false;
  const storage = createFileSessionStorage({
    dataDir,
    fileOps: {
      ...nodeFileOps,
      readFile(path, encoding) {
        const file = basename(path);
        reads.set(file, (reads.get(file) ?? 0) + 1);
        if (failRunRead && file === "runs.jsonl") {
          return Promise.reject(new Error("runs unavailable"));
        }
        return nodeFileOps.readFile(path, encoding);
      },
    },
  });
  const store = createInMemoryWakeupDeliveryStore();
  const harness = await createRuntimeHarness(createFakeProvider([]), profiles, {
    events: { wakeupDelivery: store },
  });
  const runtime = createMindRuntimeInst({ ...harness.options, storage });
  t.after(async () => {
    await runtime.shutdown();
    await storage.close();
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  });
  await storage.init();
  const session = await runtime.createSession({ worldSessionId: "world_bulk" });

  reads.clear();
  const emptyRestore = await runtime.restoreSession(session.id);
  assert.equal(emptyRestore.wakeupRecovery?.checked, 0);
  assert.equal(reads.get("turns.jsonl"), undefined);
  assert.equal(reads.get("runs.jsonl"), undefined);

  const side = createSessionManager({
    storage,
    clock: createClock(),
    generateId: createIds(),
  });
  await side.restore(session.id);
  const stages = ["delivered", "run_accepted", "turn_created"] as const;
  const stagesToSeed = Array.from(
    { length: 12 },
    (_, index) => stages[index % stages.length]
  );
  const expectedRuns = new Map<string, string>();
  for (const [index, stage] of stagesToSeed.entries()) {
    const eventId = `evt_bulk_${index}`;
    const turn = await side.createTurn(session.id, {
      type: "game_event",
      event: "entity_spotted",
      payload: { eventIds: [eventId] },
    });
    const run = await side.createRun(session.id, turn.id, "fast");
    await side.updateRunStatus(session.id, run.id, "interrupted");
    if (stage === "turn_created") {
      const laterRun = await side.createRun(session.id, turn.id, "fast");
      await side.updateRunStatus(session.id, laterRun.id, "interrupted");
    }
    const key = createWakeupDeliveryKey(session.id, eventId);
    await store.save(
      key,
      record(key, session.id, {
        stage,
        eventId,
        turnId: turn.id,
        ...(stage === "turn_created" ? {} : { runId: run.id }),
      })
    );
    expectedRuns.set(key, run.id);
  }

  reads.clear();
  const restored = await runtime.restoreSession(session.id);
  assert.deepEqual(restored.wakeupRecovery, {
    checked: 12,
    delivered: 12,
    pending: 0,
    failed: 0,
    updated: 8,
    issues: [],
  });
  for (const [key, runId] of expectedRuns) {
    const delivery = await store.find(key);
    assert.equal(delivery?.stage, "delivered", key);
    assert.equal(delivery?.runId, runId, key);
  }
  assert.equal(reads.get("turns.jsonl"), 1);
  assert.equal(reads.get("runs.jsonl"), 1);

  const createdKey = createWakeupDeliveryKey(session.id, "evt_bulk_2");
  const created = await store.find(createdKey);
  assert.ok(created);
  await store.save(createdKey, { ...created, stage: "turn_created" });
  const referenceFreeKey = createWakeupDeliveryKey(session.id, "evt_bulk_no_refs");
  await store.save(
    referenceFreeKey,
    record(referenceFreeKey, session.id, { stage: "delivered" })
  );
  failRunRead = true;
  reads.clear();
  const withReadFailure = await runtime.restoreSession(session.id);
  assert.equal(withReadFailure.wakeupRecovery?.delivered, 1);
  assert.equal(withReadFailure.wakeupRecovery?.issues.length, 12);
  assert.ok(
    withReadFailure.wakeupRecovery?.issues.every(
      ({ code, blocking }) => code === "inspection_failed" && blocking
    )
  );
  assert.equal(reads.get("runs.jsonl"), 1);
});

test("a restart reconciles delivered wakeups without a duplicate Run", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([textResponse("noted")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_restart",
    });
    await runtime.publishEvent({
      signal: signal(session.id, "evt_restart"),
    });
    const before = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(before.turns.length, 1);
    assert.equal(before.runs.length, 1);
    await runtime.shutdown();

    const reopened = createMindRuntimeInst({
      ...harness.options,
      events: {
        ...harness.options.events,
        wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
      },
    });
    try {
      const restored = await reopened.restoreSession(session.id);
      assert.equal(restored.ready, true);
      assert.equal(restored.wakeupRecovery?.checked, 1);
      assert.equal(restored.wakeupRecovery?.delivered, 1);
      assert.equal(restored.wakeupRecovery?.pending, 0);
      const after = await readSessionRecords(
        harness.storage,
        session.id
      );
      assert.equal(after.turns.length, 1);
      assert.equal(after.runs.length, 1);
      assert.equal(provider.requests.length, 1);
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("run_accepted is reconciled to delivered from the authoritative Run", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([textResponse("done")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_run_accepted",
    });
    await runtime.run({
      trigger: { type: "user_input", content: "work" },
    });
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    const turn = records.turns[0];
    const run = records.runs[0];
    const store = createFileWakeupDeliveryStore({ dataDir });
    const key = `${session.id}:execnotice_manual`;
    await store.save(
      key,
      record(key, session.id, {
        stage: "run_accepted",
        turnId: turn.id,
        runId: run.id,
      })
    );
    await runtime.shutdown();

    const reopened = createMindRuntimeInst({
      ...harness.options,
      events: {
        ...harness.options.events,
        wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
      },
    });
    try {
      const restored = await reopened.restoreSession(session.id);
      assert.equal(restored.wakeupRecovery?.delivered, 1);
      assert.equal(restored.wakeupRecovery?.updated, 1);
      assert.equal((await store.find(key))?.stage, "delivered");
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a turn_created record without a Run stays pending after restore", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_turn_only",
    });
    const side = createSessionManager({
      storage: harness.storage,
      clock: createClock(),
      generateId: createIds(),
    });
    await side.restore(session.id);
    const turn = await side.createTurn(session.id, {
      type: "game_event",
      event: "entity_spotted",
      payload: { eventIds: ["evt_manual"] },
    });
    const store = createFileWakeupDeliveryStore({ dataDir });
    const key = `${session.id}:evt_manual`;
    await store.save(
      key,
      record(key, session.id, {
        stage: "turn_created",
        turnId: turn.id,
      })
    );
    await runtime.shutdown();

    const reopened = createMindRuntimeInst({
      ...harness.options,
      events: {
        ...harness.options.events,
        wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
      },
    });
    try {
      const restored = await reopened.restoreSession(session.id);
      assert.equal(restored.wakeupRecovery?.pending, 1);
      assert.equal(restored.wakeupRecovery?.delivered, 0);
      assert.equal(restored.ready, false);
      assert.equal(
        restored.recovery.stages.find(
          (stage) => stage.name === "wakeup"
        )?.status,
        "partial"
      );
      assert.equal(
        restored.issues.some((issue) =>
          issue.includes("awaiting_redelivery")
        ),
        true
      );
      assert.equal((await store.find(key))?.stage, "turn_created");
      assert.equal(
        (
          await readSessionRecords(harness.storage, session.id)
        ).runs.length,
        0
      );
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a run_accepted store failure is reported and not hidden", async () => {
  const provider = createFakeProvider([]);
  const base = createInMemoryWakeupDeliveryStore();
  const store: WakeupDeliveryStore = {
    find: (deliveryKey) => base.find(deliveryKey),
    async save(deliveryKey, record) {
      if (record.stage === "run_accepted") {
        throw new Error("run_accepted unavailable");
      }
      await base.save(deliveryKey, record);
    },
    ...(base.list === undefined
      ? {}
      : { list: (sessionId: string) => base.list!(sessionId) }),
    ...(base.clearSession === undefined
      ? {}
      : {
          clearSession: (sessionId: string) =>
            base.clearSession!(sessionId),
        }),
  };
  const reported: unknown[] = [];
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: store,
      onError(error) {
        reported.push(error);
        throw new Error("observer failed");
      },
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_run_accepted_failure",
    });
    const processed = await runtime.publishEvent({
      signal: signal(session.id, "evt_store_failure"),
    });
    assert.equal(processed.wakeup?.started, true);
    assert.match(
      processed.wakeup?.reason ?? "",
      /run_accepted unavailable/
    );
    await waitFor(
      () => reported.length === 1,
      "wakeup Run failure report"
    );
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(records.turns.length, 1);
    assert.equal(records.turns[0].status, "failed");
    assert.equal(records.runs.length, 1);
    assert.equal(records.runs[0].status, "failed");
    const stored = await base.list?.(session.id);
    assert.equal(stored?.[0]?.stage, "delivered");
    assert.match(
      stored?.[0]?.lastError ?? "",
      /run_accepted unavailable/
    );
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
  }
});

test("a delivery store failure fails the wakeup closed", async () => {
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: {
        async find() {
          return null;
        },
        async save() {
          throw new Error("disk full");
        },
      },
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_store_failure",
    });
    const processed = await runtime.publishEvent({
      signal: signal(session.id, "evt_failure"),
    });
    assert.equal(processed.decision?.wakeup, true);
    assert.equal(processed.wakeup?.started, false);
    assert.match(
      processed.wakeup?.reason ?? "",
      /delivery store failed/
    );
    assert.equal(processed.observations.length, 1);
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(records.turns.length, 0);
    assert.equal(records.runs.length, 0);
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
  }
});

test("unresolved and failed delivery stages are reported as partial", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_unresolved",
    });
    const store = createFileWakeupDeliveryStore({ dataDir });
    const received = `${session.id}:evt_received`;
    const failed = `${session.id}:evt_failed`;
    await store.save(
      received,
      record(received, session.id, { stage: "received" })
    );
    await store.save(
      failed,
      record(failed, session.id, {
        stage: "failed",
        lastError: "policy failed",
        failureKind: "retryable",
        nextAttemptAt: 2_000,
      })
    );
    await runtime.shutdown();

    const reopened = createMindRuntimeInst({
      ...harness.options,
      events: {
        ...harness.options.events,
        wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
      },
    });
    try {
      const restored = await reopened.restoreSession(session.id);
      assert.equal(restored.ready, false);
      assert.equal(restored.wakeupRecovery?.pending, 1);
      assert.equal(restored.wakeupRecovery?.failed, 1);
      assert.equal(
        restored.recovery.stages.find(
          (stage) => stage.name === "wakeup"
        )?.status,
        "partial"
      );
      assert.equal(
        restored.issues.some((issue) =>
          issue.includes("awaiting_redelivery")
        ),
        true
      );
      assert.equal(
        restored.issues.some((issue) =>
          issue.includes(
            "previous_failure: policy failed (retryable; next attempt at 2000)"
          )
        ),
        true
      );
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("inconsistent delivery records block readiness", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_inconsistent",
    });
    const store = createFileWakeupDeliveryStore({ dataDir });
    const seeds: Array<[string, WakeupDeliveryRecord]> = [
      [
        "missing_turn",
        record(`${session.id}:missing_turn`, session.id, {
          stage: "delivered",
          turnId: "turn_missing",
        }),
      ],
      [
        "missing_run",
        record(`${session.id}:missing_run`, session.id, {
          stage: "delivered",
          runId: "run_missing",
        }),
      ],
      [
        "accepted_without_run_id",
        record(`${session.id}:accepted_without_run_id`, session.id, {
          stage: "run_accepted",
        }),
      ],
      [
        "turn_created_without_turn_id",
        record(
          `${session.id}:turn_created_without_turn_id`,
          session.id,
          { stage: "turn_created" }
        ),
      ],
      [
        "turn_created_missing_turn",
        record(`${session.id}:turn_created_missing_turn`, session.id, {
          stage: "turn_created",
          turnId: "turn_missing",
        }),
      ],
    ];
    for (const [key, value] of seeds) {
      await store.save(`${session.id}:${key}`, value);
    }
    await runtime.shutdown();

    const reopened = createMindRuntimeInst({
      ...harness.options,
      events: {
        ...harness.options.events,
        wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
      },
    });
    try {
      const restored = await reopened.restoreSession(session.id);
      assert.equal(restored.ready, false);
      assert.equal(restored.wakeupRecovery?.checked, seeds.length);
      assert.equal(
        restored.wakeupRecovery?.issues.filter((issue) => issue.blocking)
          .length,
        seeds.length
      );
      assert.equal(
        restored.recovery.stages.find(
          (stage) => stage.name === "wakeup"
        )?.status,
        "blocked"
      );
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a terminal Turn without a Run is recorded as failed", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_terminal_turn",
    });
    const side = createSessionManager({
      storage: harness.storage,
      clock: createClock(),
      generateId: createIds(),
    });
    await side.restore(session.id);
    const turn = await side.createTurn(session.id, {
      type: "game_event",
      event: "entity_spotted",
      payload: {},
    });
    await side.updateTurnStatus(session.id, turn.id, "running");
    await side.updateTurnStatus(session.id, turn.id, "failed", {
      message: "start failed",
    });
    const store = createFileWakeupDeliveryStore({ dataDir });
    const key = `${session.id}:evt_terminal`;
    await store.save(
      key,
      record(key, session.id, {
        stage: "turn_created",
        turnId: turn.id,
      })
    );
    await runtime.shutdown();

    const reopened = createMindRuntimeInst({
      ...harness.options,
      events: {
        ...harness.options.events,
        wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
      },
    });
    try {
      const restored = await reopened.restoreSession(session.id);
      assert.equal(restored.ready, false);
      assert.equal(restored.wakeupRecovery?.failed, 1);
      assert.equal((await store.find(key))?.stage, "failed");
    } finally {
      await reopened.shutdown();
    }
  } finally {
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a delivered record with a non-terminal Run stays pending", async (t) => {
  const store = createInMemoryWakeupDeliveryStore();
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    { events: { wakeupDelivery: store } }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  const session = await runtime.createSession({
    worldSessionId: "world_delivered_active_run",
  });

  const side = createSessionManager({
    storage: harness.storage,
    clock: createClock(),
    generateId: createIds(),
  });
  await side.restore(session.id);
  const turn = await side.createTurn(session.id, {
    type: "game_event",
    event: "entity_spotted",
    payload: { eventIds: ["evt_delivered_active"] },
  });
  await side.updateTurnStatus(session.id, turn.id, "running");
  const run = await side.createRun(session.id, turn.id, "fast");
  const key = createWakeupDeliveryKey(
    session.id,
    "evt_delivered_active"
  );
  await store.save(
    key,
    record(key, session.id, {
      stage: "delivered",
      eventId: "evt_delivered_active",
      turnId: turn.id,
      runId: run.id,
    })
  );

  const restored = await runtime.restoreSession(session.id);
  assert.equal(restored.wakeupRecovery?.pending, 1);
  assert.equal(restored.wakeupRecovery?.delivered, 0);
  assert.equal(
    restored.wakeupRecovery?.issues.some(
      (issue) => issue.code === "run_still_active"
    ),
    true
  );
  assert.equal(
    restored.recovery.stages.find(
      (stage) => stage.name === "wakeup"
    )?.status,
    "partial"
  );
  assert.equal(restored.ready, false);
  const records = await readSessionRecords(
    harness.storage,
    session.id
  );
  assert.equal(records.runs.length, 1);
});

test("a delivery listing failure blocks readiness", async () => {
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: {
        async find() {
          return null;
        },
        async save() {
          // unused
        },
        async list() {
          throw new Error("list unavailable");
        },
      },
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_list_failure",
    });
    const restored = await runtime.restoreSession(session.id);
    assert.equal(restored.ready, false);
    assert.equal(
      restored.wakeupRecovery?.issues[0]?.code,
      "list_failed"
    );
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
  }
});

test("a received record is resumed by a re-delivered event", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([textResponse("received")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_received",
    });
    const store = createFileWakeupDeliveryStore({ dataDir });
    const key = createWakeupDeliveryKey(session.id, "evt_received");
    await store.save(
      key,
      record(key, session.id, {
        stage: "received",
        eventId: "evt_received",
      })
    );

    const processed = await runtime.publishEvent({
      signal: signal(session.id, "evt_received"),
    });
    assert.equal(processed.wakeup?.started, true);
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(records.turns.length, 1);
    assert.equal(records.runs.length, 1);
    assert.equal((await store.find(key))?.stage, "delivered");
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("an observation_persisted record is resumed by a re-delivered event", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([textResponse("resumed")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_observation",
    });
    const store = createFileWakeupDeliveryStore({ dataDir });
    const key = createWakeupDeliveryKey(session.id, "evt_resume");
    await store.save(
      key,
      record(key, session.id, {
        stage: "observation_persisted",
        eventId: "evt_resume",
      })
    );

    const processed = await runtime.publishEvent({
      signal: signal(session.id, "evt_resume"),
    });
    assert.equal(processed.wakeup?.started, true);
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(records.turns.length, 1);
    assert.equal(records.runs.length, 1);
    assert.equal((await store.find(key))?.stage, "delivered");
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("observation_persisted does not duplicate a Turn created before the record", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([textResponse("resumed")]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_observation_turn",
    });
    const side = createSessionManager({
      storage: harness.storage,
      clock: createClock(),
      generateId: createIds(),
    });
    await side.restore(session.id);
    const turn = await side.createTurn(session.id, {
      type: "game_event",
      event: "entity_spotted",
      payload: { eventIds: ["evt_resume"] },
    });
    const store = createFileWakeupDeliveryStore({ dataDir });
    const key = createWakeupDeliveryKey(session.id, "evt_resume");
    await store.save(
      key,
      record(key, session.id, {
        stage: "observation_persisted",
        eventId: "evt_resume",
      })
    );

    const processed = await runtime.publishEvent({
      signal: signal(session.id, "evt_resume"),
    });
    assert.equal(processed.wakeup?.turnId, turn.id);
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(records.turns.length, 1);
    assert.equal(records.runs.length, 1);
    assert.equal((await store.find(key))?.stage, "delivered");
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a store without listing blocks readiness", async () => {
  const provider = createFakeProvider([]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: {
        async find() {
          return null;
        },
        async save() {
          // unused
        },
      },
    },
  });
  const runtime = createMindRuntimeInst(harness.options);
  try {
    const session = await runtime.createSession({
      worldSessionId: "world_delivery_no_list",
    });
    const restored = await runtime.restoreSession(session.id);
    assert.equal(restored.ready, false);
    assert.equal(
      restored.wakeupRecovery?.issues[0]?.code,
      "list_unsupported"
    );
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
  }
});

test("the same event id in different Sessions does not share delivery state", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-delivery-"));
  const provider = createFakeProvider([
    textResponse("first"),
    textResponse("second"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    events: {
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const options = (): MindRuntimeInstOptions => ({
    ...harness.options,
    events: {
      ...harness.options.events,
      wakeupDelivery: createFileWakeupDeliveryStore({ dataDir }),
    },
  });
  const firstRuntime = createMindRuntimeInst(options());
  const secondRuntime = createMindRuntimeInst(options());
  try {
    const first = await firstRuntime.createSession({
      worldSessionId: "world_same_event_a",
    });
    const second = await secondRuntime.createSession({
      worldSessionId: "world_same_event_b",
    });
    await firstRuntime.publishEvent({
      signal: signal(first.id, "evt_same"),
    });
    await secondRuntime.publishEvent({
      signal: signal(second.id, "evt_same"),
    });
    assert.equal(
      (await readSessionRecords(harness.storage, first.id)).turns
        .length,
      1
    );
    assert.equal(
      (await readSessionRecords(harness.storage, second.id)).turns
        .length,
      1
    );
  } finally {
    await firstRuntime.shutdown();
    await secondRuntime.shutdown();
    await harness.cleanup();
    await rm(dataDir, { recursive: true, force: true });
  }
});

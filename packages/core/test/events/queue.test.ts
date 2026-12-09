import assert from "node:assert/strict";
import test from "node:test";

import { EventError } from "@ludensagent/core/events/errors.ts";
import type { MindEvent } from "@ludensagent/core/events/types.ts";
import {
  createInMemoryEventQueue,
  type EventQueue,
} from "@ludensagent/core/events/queue.ts";
import {
  EVENT_LIMITS,
  validateMindEvent,
} from "@ludensagent/core/events/validation.ts";

function event(overrides: Partial<MindEvent> = {}): MindEvent {
  return {
    id: "evt_1",
    sessionId: "ses_1",
    source: "adapter_1",
    gameId: "game_1",
    category: "world",
    type: "entity_spotted",
    urgency: "normal",
    summary: "A wolf is visible.",
    payload: { entityId: "wolf_1" },
    createdAt: 1000,
    ...overrides,
  };
}

function createQueue(
  options: Parameters<typeof createInMemoryEventQueue>[0] = {}
): EventQueue {
  let now = 2_000;
  return createInMemoryEventQueue({
    maxEventsPerSession: 8,
    clock: () => now++,
    ...options,
  });
}

function expectInvalidInput(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof EventError);
    assert.equal(error.code, "invalid_input");
    return true;
  });
}

async function expectRejectedInput(
  promise: Promise<unknown>
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof EventError);
    assert.equal(error.code, "invalid_input");
    return true;
  });
}

test("queues are isolated per session and dedupe by event id", async () => {
  const queue = createQueue();

  assert.equal((await queue.enqueue(event())).accepted, true);
  assert.equal(
    (await queue.enqueue(event({ sessionId: "ses_2" }))).accepted,
    true
  );

  const duplicate = await queue.enqueue(event());
  assert.deepEqual(duplicate, {
    eventId: "evt_1",
    accepted: false,
    duplicate: true,
    queueSize: 1,
  });
  assert.equal(await queue.size("ses_1"), 1);
  assert.equal(await queue.size("ses_2"), 1);
  assert.equal(await queue.size("ses_missing"), 0);
});

test("coalescing keeps the newest representative and the full history", async () => {
  const queue = createQueue();

  await queue.enqueue(
    event({
      id: "evt_1",
      summary: "A wolf is visible.",
      urgency: "low",
      createdAt: 100,
      coalesceKey: "wolf:north",
      evidence: { source: "inference", confidence: 0.4 },
      contextRequirements: { memory: ["wolf"] },
      handlingHint: "passive",
    })
  );
  const second = await queue.enqueue(
    event({
      id: "evt_2",
      summary: "A wolf moved closer.",
      urgency: "high",
      createdAt: 200,
      coalesceKey: "wolf:north",
      evidence: {
        source: "direct_observation",
        confidence: 0.9,
        observedAt: 190,
      },
      contextRequirements: {
        memory: ["wolf", "north"],
        transcript: ["recent"],
      },
      handlingHint: "fast_wakeup",
    })
  );

  assert.deepEqual(second, {
    eventId: "evt_2",
    accepted: true,
    duplicate: false,
    coalescedWith: "evt_1",
    coalescedEventIds: ["evt_1"],
    coalesceCount: 2,
    queueSize: 1,
  });

  const third = await queue.enqueue(
    event({
      id: "evt_3",
      summary: "The wolf is at the north gate.",
      urgency: "critical",
      createdAt: 300,
      coalesceKey: "wolf:north",
    })
  );
  assert.deepEqual(third.coalescedEventIds, ["evt_2", "evt_1"]);
  assert.equal(third.coalesceCount, 3);

  const [merged] = await queue.peekBatch("ses_1", 10);
  assert.equal(merged.id, "evt_3");
  assert.equal(merged.summary, "The wolf is at the north gate.");
  assert.equal(merged.createdAt, 300);
  assert.equal(merged.firstSeenAt, 2_000);
  assert.equal(merged.urgency, "critical");
  assert.equal(merged.coalesceCount, 3);
  assert.deepEqual(merged.contextRequirements, {
    memory: ["wolf", "north"],
    transcript: ["recent"],
  });
  assert.deepEqual(merged.coalescedEventIds, ["evt_2", "evt_1"]);
});

test("coalescing never upgrades evidence and keeps the missing value unknown", async () => {
  const queue = createQueue();

  await queue.enqueue(
    event({
      id: "evt_direct",
      coalesceKey: "same",
      evidence: {
        source: "direct_observation",
        confidence: 0.8,
        observedAt: 100,
      },
    })
  );
  await queue.enqueue(
    event({
      id: "evt_inferred",
      coalesceKey: "same",
      evidence: {
        source: "inference",
        confidence: 0.4,
        observedAt: 200,
      },
    })
  );

  const [merged] = await queue.peekBatch("ses_1", 1);
  assert.deepEqual(merged.evidence, {
    source: "inference",
    observedAt: 200,
  });
});

test("unkeyed ambient events retain their history, urgency and evidence in a full queue", async () => {
  const queue = createQueue({ maxEventsPerSession: 2, coalesceUnkeyedByType: {} });
  const urgent = event({ id: "evt_urgent", urgency: "high" });
  await queue.enqueue(urgent);
  await queue.enqueue(event({
    id: "evt_1",
    urgency: "low",
    evidence: { source: "game_event", confidence: 0.4, observedAt: 100 },
  }));
  await queue.enqueue(event({
    id: "evt_2",
    urgency: "normal",
    evidence: { source: "game_event", confidence: 0.9, observedAt: 200 },
  }));
  const [, second] = await queue.peekBatch("ses_1", 2);
  assert.deepEqual(second.evidence, {
    source: "game_event",
    confidence: 0.4,
    observedAt: 200,
  });

  const latest = event({
    id: "evt_3",
    urgency: "low",
    summary: "The state changed again.",
    evidence: { source: "inference", confidence: 0.8, observedAt: 150 },
  });
  assert.deepEqual(await queue.enqueue(latest), {
    eventId: "evt_3",
    accepted: true,
    duplicate: false,
    coalescedWith: "evt_2",
    coalescedEventIds: ["evt_2", "evt_1"],
    coalesceCount: 3,
    queueSize: 2,
  });
  assert.deepEqual(await queue.peekBatch("ses_1", 2), [
    { ...urgent, firstSeenAt: 2_000 },
    {
      ...latest,
      urgency: "normal",
      evidence: { source: "inference", observedAt: 200 },
      firstSeenAt: 2_001,
      coalescedEventIds: ["evt_2", "evt_1"],
      coalesceCount: 3,
    },
  ]);
  assert.equal((await queue.enqueue(event({ id: "evt_1" }))).duplicate, true);
});

test("unkeyed coalescing respects event identity, urgency and category", async (t) => {
  const cases: Array<{
    name: string;
    queued?: Partial<MindEvent>;
    incoming?: Partial<MindEvent>;
    maxUrgency?: "low" | "normal";
    merges?: boolean;
  }> = [
    { name: "different source", incoming: { source: "adapter_2" } },
    { name: "different category", incoming: { category: "environment" } },
    { name: "different type", incoming: { type: "state_changed" } },
    { name: "keyed then unkeyed", queued: { coalesceKey: "group" } },
    { name: "unkeyed then keyed", incoming: { coalesceKey: "group" } },
    ...(["high", "critical"] as const).flatMap((urgency) => [
      { name: `two ${urgency} events`, queued: { urgency }, incoming: { urgency } },
      { name: `${urgency} then normal`, queued: { urgency } },
      { name: `normal then ${urgency}`, incoming: { urgency } },
    ]),
    ...["execution", "learning", "user", "system", "audit"].map((category) => ({
      name: `excluded category ${category}`, queued: { category }, incoming: { category },
    })),
    { name: "low then normal at low ceiling", maxUrgency: "low", queued: { urgency: "low" } },
    { name: "normal then low at low ceiling", maxUrgency: "low", incoming: { urgency: "low" } },
    {
      name: "two low events at low ceiling", maxUrgency: "low",
      queued: { urgency: "low" }, incoming: { urgency: "low" }, merges: true,
    },
    {
      name: "explicit key on critical system events", merges: true,
      queued: { coalesceKey: "group", category: "system", urgency: "critical" },
      incoming: { coalesceKey: "group", category: "system", urgency: "critical" },
    },
  ];

  for (const { name, queued, incoming, maxUrgency, merges } of cases) {
    await t.test(name, async () => {
      const queue = createQueue({
        coalesceUnkeyedByType: { maxUrgency, excludeCategories: ["audit"] },
      });
      await queue.enqueue(event({ ...queued, id: "evt_first" }));
      const result = await queue.enqueue(event({ ...incoming, id: "evt_next" }));
      assert.equal(result.accepted, true);
      assert.equal(result.coalescedWith, merges ? "evt_first" : undefined);
      assert.equal(result.queueSize, merges ? 1 : 2);
    });
  }
});

test("different sources, categories, types, or keys do not coalesce", async (t) => {
  const queue = createQueue();
  await queue.enqueue(event({ id: "evt_base", coalesceKey: "k" }));

  const cases: Array<{
    name: string;
    incoming: MindEvent;
  }> = [
    {
      name: "different source",
      incoming: event({
        id: "evt_other_source",
        source: "adapter_2",
        coalesceKey: "k",
      }),
    },
    {
      name: "different category",
      incoming: event({
        id: "evt_other_category",
        category: "inventory",
        coalesceKey: "k",
      }),
    },
    {
      name: "different type",
      incoming: event({
        id: "evt_other_type",
        type: "entity_lost",
        coalesceKey: "k",
      }),
    },
    {
      name: "different key",
      incoming: event({ id: "evt_other_key", coalesceKey: "other" }),
    },
    {
      name: "missing key",
      incoming: event({ id: "evt_no_key" }),
    },
  ];

  for (const { name, incoming } of cases) {
    await t.test(name, async () => {
      const result = await queue.enqueue(incoming);
      assert.equal(result.coalescedWith, undefined);
      assert.equal(result.accepted, true);
      assert.equal(await queue.size("ses_1"), 2);
      await queue.remove("ses_1", [incoming.id]);
    });
  }
});

test("peekBatch and drain order by urgency, entry time, then id", async () => {
  const queue = createInMemoryEventQueue({ clock: () => 2_000 });
  await queue.enqueue(event({ id: "evt_b", urgency: "normal" }));
  await queue.enqueue(event({ id: "evt_a", urgency: "normal" }));
  await queue.enqueue(event({ id: "evt_high", urgency: "high" }));
  await queue.enqueue(event({ id: "evt_low", urgency: "low" }));
  await queue.enqueue(event({ id: "evt_critical", urgency: "critical" }));

  const peeked = await queue.peekBatch("ses_1", 10);
  assert.deepEqual(
    peeked.map((item) => item.id),
    ["evt_critical", "evt_high", "evt_a", "evt_b", "evt_low"]
  );
  assert.equal(await queue.size("ses_1"), 5);

  const drained = await queue.drain("ses_1", 2);
  assert.deepEqual(
    drained.map((item) => item.id),
    ["evt_critical", "evt_high"]
  );
  assert.equal(await queue.size("ses_1"), 3);
});

test("a bounded queue drops the lowest-priority oldest event and reports it", async () => {
  const queue = createQueue({ maxEventsPerSession: 2 });

  await queue.enqueue(event({ id: "evt_low", urgency: "low" }));
  await queue.enqueue(event({ id: "evt_normal", urgency: "normal" }));

  const replaced = await queue.enqueue(
    event({ id: "evt_high", urgency: "high" })
  );
  assert.deepEqual(replaced, {
    eventId: "evt_high",
    accepted: true,
    duplicate: false,
    dropped: ["evt_low"],
    queueSize: 2,
  });

  const rejected = await queue.enqueue(
    event({ id: "evt_normal_2", urgency: "normal" })
  );
  assert.deepEqual(rejected, {
    eventId: "evt_normal_2",
    accepted: false,
    duplicate: false,
    dropped: ["evt_normal_2"],
    queueSize: 2,
  });

  const criticalQueue = createQueue({ maxEventsPerSession: 1 });
  await criticalQueue.enqueue(
    event({ id: "evt_critical_1", urgency: "critical" })
  );
  const criticalRejected = await criticalQueue.enqueue(
    event({ id: "evt_critical_2", urgency: "critical" })
  );
  assert.equal(criticalRejected.accepted, false);
  assert.deepEqual(criticalRejected.dropped, ["evt_critical_2"]);

  const normalRejected = await criticalQueue.enqueue(
    event({ id: "evt_normal_3", urgency: "normal" })
  );
  assert.equal(normalRejected.accepted, false);
  assert.deepEqual(normalRejected.dropped, ["evt_normal_3"]);
  assert.deepEqual(
    (await criticalQueue.peekBatch("ses_1", 10)).map((item) => item.id),
    ["evt_critical_1"]
  );

  const coalescedQueue = createQueue({ maxEventsPerSession: 2 });
  await coalescedQueue.enqueue(
    event({ id: "evt_old", urgency: "low", coalesceKey: "k" })
  );
  await coalescedQueue.enqueue(
    event({ id: "evt_old_2", urgency: "low", coalesceKey: "k" })
  );
  await coalescedQueue.enqueue(
    event({ id: "evt_fill", urgency: "normal" })
  );
  const coalescedReplaced = await coalescedQueue.enqueue(
    event({ id: "evt_new_high", urgency: "high" })
  );
  assert.equal(coalescedReplaced.accepted, true);
  assert.deepEqual(
    coalescedReplaced.dropped,
    ["evt_old_2", "evt_old"],
    "dropping a coalesced entry reports its full absorbed history"
  );
});

test("coalescing never crosses session partitions", async () => {
  const queue = createQueue();
  await queue.enqueue(
    event({ id: "evt_1", sessionId: "ses_1", coalesceKey: "k" })
  );
  const other = await queue.enqueue(
    event({ id: "evt_2", sessionId: "ses_2", coalesceKey: "k" })
  );
  assert.equal(other.coalescedWith, undefined);
  assert.equal(await queue.size("ses_1"), 1);
  assert.equal(await queue.size("ses_2"), 1);
});

test("replaying an absorbed event id is a duplicate", async () => {
  const queue = createQueue();
  await queue.enqueue(event({ id: "evt_1", coalesceKey: "k" }));
  await queue.enqueue(event({ id: "evt_2", coalesceKey: "k" }));

  const replay = await queue.enqueue(
    event({ id: "evt_1", coalesceKey: "k", summary: "replay" })
  );
  assert.deepEqual(replay, {
    eventId: "evt_1",
    accepted: false,
    duplicate: true,
    queueSize: 1,
  });

  const [merged] = await queue.peekBatch("ses_1", 1);
  assert.equal(merged.coalesceCount, 2);
});

test("inconsistent coalesce bookkeeping is rejected", async (t) => {
  const queue = createQueue();
  const cases: Array<{ name: string; input: MindEvent }> = [
    {
      name: "representative id in history",
      input: event({ id: "evt_1", coalescedEventIds: ["evt_1"] }),
    },
    {
      name: "count without history",
      input: event({ id: "evt_1", coalesceCount: 2 }),
    },
    {
      name: "history without count",
      input: event({ id: "evt_1", coalescedEventIds: ["evt_0"] }),
    },
  ];

  for (const { name, input } of cases) {
    await t.test(name, async () => {
      await assert.rejects(queue.enqueue(input), (error: unknown) => {
        assert.ok(error instanceof EventError);
        assert.equal(error.code, "invalid_input");
        return true;
      });
      assert.equal(await queue.size("ses_1"), 0);
    });
  }
});

test("history ids from a queued group are rejected, not double-counted", async () => {
  const queue = createQueue();
  await queue.enqueue(event({ id: "evt_1", coalesceKey: "k" }));
  await queue.enqueue(event({ id: "evt_2", coalesceKey: "k" }));

  const overlapping = event({
    id: "evt_3",
    coalesceKey: "k",
    coalescedEventIds: ["evt_1"],
    coalesceCount: 2,
  });
  await assert.rejects(queue.enqueue(overlapping), (error: unknown) => {
    assert.ok(error instanceof EventError);
    assert.equal(error.code, "invalid_input");
    return true;
  });

  const otherKey = await queue.enqueue(
    event({
      id: "evt_4",
      coalesceKey: "other",
      coalescedEventIds: ["evt_1"],
      coalesceCount: 2,
    })
  ).catch((error: unknown) => error);
  assert.ok(otherKey instanceof EventError);
  assert.equal(otherKey.code, "invalid_input");

  const [merged] = await queue.peekBatch("ses_1", 1);
  assert.equal(merged.id, "evt_2");
  assert.equal(merged.coalesceCount, 2);
  assert.deepEqual(merged.coalescedEventIds, ["evt_1"]);
  assert.equal(await queue.size("ses_1"), 1);
});

test("coalescing merges optional fields conservatively", async () => {
  const empty = createQueue();
  await empty.enqueue(event({ id: "evt_1", coalesceKey: "k" }));
  await empty.enqueue(event({ id: "evt_2", coalesceKey: "k" }));
  const [emptyMerged] = await empty.peekBatch("ses_1", 1);
  assert.equal(emptyMerged.evidence, undefined);
  assert.equal(emptyMerged.contextRequirements, undefined);

  const added = createQueue();
  await added.enqueue(
    event({ id: "evt_1", coalesceKey: "k", urgency: "high" })
  );
  await added.enqueue(
    event({
      id: "evt_2",
      coalesceKey: "k",
      urgency: "low",
      evidence: {
        source: "direct_observation",
        observedAt: 50,
      },
      contextRequirements: { memory: ["track"] },
    })
  );
  const [addedMerged] = await added.peekBatch("ses_1", 1);
  assert.equal(addedMerged.urgency, "high");
  assert.deepEqual(addedMerged.evidence, {
    source: "direct_observation",
    observedAt: 50,
  });
  assert.deepEqual(addedMerged.contextRequirements, {
    memory: ["track"],
  });

  const unknownConfidence = createQueue();
  await unknownConfidence.enqueue(
    event({
      id: "evt_1",
      coalesceKey: "k",
      evidence: { source: "direct_observation", confidence: 0.9 },
    })
  );
  await unknownConfidence.enqueue(
    event({
      id: "evt_2",
      coalesceKey: "k",
      evidence: { source: "direct_observation" },
    })
  );
  const [unknownMerged] = await unknownConfidence.peekBatch(
    "ses_1",
    1
  );
  assert.deepEqual(unknownMerged.evidence, {
    source: "direct_observation",
  });

  const laterObservation = createQueue();
  await laterObservation.enqueue(
    event({
      id: "evt_1",
      coalesceKey: "k",
      evidence: { source: "game_event" },
    })
  );
  await laterObservation.enqueue(
    event({
      id: "evt_2",
      coalesceKey: "k",
      evidence: { source: "game_event", observedAt: 75 },
    })
  );
  const [laterMerged] = await laterObservation.peekBatch("ses_1", 1);
  assert.deepEqual(laterMerged.evidence, {
    source: "game_event",
    observedAt: 75,
  });

  const sameSource = createQueue();
  await sameSource.enqueue(
    event({
      id: "evt_1",
      coalesceKey: "k",
      evidence: {
        source: "game_event",
        confidence: 0.6,
        observedAt: 30,
      },
    })
  );
  await sameSource.enqueue(
    event({
      id: "evt_2",
      coalesceKey: "k",
      evidence: {
        source: "game_event",
        confidence: 0.9,
      },
    })
  );
  const [sameMerged] = await sameSource.peekBatch("ses_1", 1);
  assert.deepEqual(sameMerged.evidence, {
    source: "game_event",
    confidence: 0.6,
    observedAt: 30,
  });
});

test("equal-priority drop candidates use entry time and then id", async () => {
  const timed = createQueue({ maxEventsPerSession: 2 });
  await timed.enqueue(event({ id: "evt_old", urgency: "normal" }));
  await timed.enqueue(event({ id: "evt_new", urgency: "normal" }));
  const timedRejected = await timed.enqueue(
    event({ id: "evt_newest", urgency: "normal" })
  );
  assert.equal(timedRejected.accepted, false);
  assert.deepEqual(timedRejected.dropped, ["evt_newest"]);

  const sameTime = createInMemoryEventQueue({
    maxEventsPerSession: 2,
    clock: () => 2_000,
  });
  await sameTime.enqueue(event({ id: "evt_b", urgency: "normal" }));
  await sameTime.enqueue(event({ id: "evt_a", urgency: "normal" }));
  const idRejected = await sameTime.enqueue(
    event({ id: "evt_c", urgency: "normal" })
  );
  assert.equal(idRejected.accepted, false);
  assert.deepEqual(idRejected.dropped, ["evt_c"]);

  const reverseOrder = createInMemoryEventQueue({
    maxEventsPerSession: 2,
    clock: () => 2_000,
  });
  await reverseOrder.enqueue(
    event({ id: "evt_a", urgency: "normal" })
  );
  await reverseOrder.enqueue(
    event({ id: "evt_b", urgency: "normal" })
  );
  const reverseRejected = await reverseOrder.enqueue(
    event({ id: "evt_c", urgency: "normal" })
  );
  assert.equal(reverseRejected.accepted, false);
  assert.deepEqual(reverseRejected.dropped, ["evt_c"]);
  assert.deepEqual(
    (await reverseOrder.peekBatch("ses_1", 10)).map(
      (item) => item.id
    ),
    ["evt_a", "evt_b"]
  );

  const replacement = createInMemoryEventQueue({
    maxEventsPerSession: 2,
    clock: () => 2_000,
  });
  await replacement.enqueue(
    event({ id: "evt_b", urgency: "normal" })
  );
  await replacement.enqueue(
    event({ id: "evt_a", urgency: "normal" })
  );
  const replaced = await replacement.enqueue(
    event({ id: "evt_high", urgency: "high" })
  );
  assert.equal(replaced.accepted, true);
  assert.deepEqual(replaced.dropped, ["evt_a"]);
  assert.deepEqual(
    (await replacement.peekBatch("ses_1", 10)).map(
      (item) => item.id
    ),
    ["evt_high", "evt_b"]
  );
});

test("coalescing keeps evidence supplied by a later event", async () => {
  const queue = createQueue();
  await queue.enqueue(event({ id: "evt_1", coalesceKey: "k" }));
  await queue.enqueue(
    event({
      id: "evt_2",
      coalesceKey: "k",
      evidence: { source: "game_event", confidence: 0.5 },
    })
  );

  const [merged] = await queue.peekBatch("ses_1", 1);
  assert.deepEqual(merged.evidence, {
    source: "game_event",
    confidence: 0.5,
  });
});

test("remove and drain are explicit destructive operations", async () => {
  const queue = createQueue();
  await queue.enqueue(event({ id: "evt_1" }));
  await queue.enqueue(event({ id: "evt_2" }));
  await queue.enqueue(event({ id: "evt_3" }));

  await queue.remove("ses_1", ["evt_2", "evt_unknown"]);
  assert.deepEqual(
    (await queue.peekBatch("ses_1", 10)).map((item) => item.id),
    ["evt_1", "evt_3"]
  );

  assert.deepEqual(
    (await queue.drain("ses_1")).map((item) => item.id),
    ["evt_1", "evt_3"]
  );
  assert.equal(await queue.size("ses_1"), 0);
  assert.deepEqual(await queue.drain("ses_1"), []);
  assert.deepEqual(await queue.peekBatch("ses_missing", 1), []);
  await queue.remove("ses_missing", ["evt_1"]);

  await queue.enqueue(event({ id: "evt_4" }));
  await queue.remove("ses_1", ["evt_4"]);
  assert.equal(await queue.size("ses_1"), 0);

  await expectRejectedInput(queue.peekBatch("ses_1", 0));
  await expectRejectedInput(queue.drain("ses_1", 0));
  await expectRejectedInput(queue.drain("ses_1", -1));
});

test("enqueue validates events, stamps entry time, and isolates reads", async () => {
  const queue = createQueue();

  await assert.rejects(
    queue.enqueue({ ...event(), summary: "" }),
    (error: unknown) => {
      assert.ok(error instanceof EventError);
      assert.equal(error.code, "invalid_input");
      return true;
    }
  );
  assert.equal(await queue.size("ses_1"), 0);

  await queue.enqueue(
    event({
      id: "evt_1",
      coalesceKey: "k",
      firstSeenAt: 500,
    })
  );
  await queue.enqueue(
    event({
      id: "evt_2",
      coalesceKey: "k",
      payload: { nested: { value: 1 } },
      evidence: {
        source: "game_event",
        confidence: 0.5,
        observedAt: 10,
      },
      contextRequirements: { memory: ["track"] },
    })
  );

  const [stored] = await queue.peekBatch("ses_1", 1);
  assert.equal(stored.id, "evt_2");
  assert.equal(stored.firstSeenAt, 2_000);

  stored.summary = "mutated";
  const history = stored.coalescedEventIds;
  assert.ok(history);
  history.push("evt_bad");
  const evidence = stored.evidence;
  assert.ok(evidence);
  evidence.confidence = 0.1;
  const requirements = stored.contextRequirements;
  assert.ok(requirements?.memory);
  requirements.memory.push("bad");
  assert.ok(
    typeof stored.payload === "object" && stored.payload !== null
  );
  (
    stored.payload as { nested: { value: number } }
  ).nested.value = 99;

  const [again] = await queue.peekBatch("ses_1", 1);
  assert.equal(again.summary, "A wolf is visible.");
  assert.deepEqual(again.coalescedEventIds, ["evt_1"]);
  assert.deepEqual(again.evidence, {
    source: "game_event",
    confidence: 0.5,
    observedAt: 10,
  });
  assert.deepEqual(again.contextRequirements, {
    memory: ["track"],
  });
  assert.deepEqual(again.payload, { nested: { value: 1 } });
});

test("the default queue clock stamps entry time", async () => {
  const queue = createInMemoryEventQueue();
  await queue.enqueue(event({ id: "evt_default_clock" }));
  const [stored] = await queue.peekBatch("ses_1", 1);
  assert.equal(
    typeof stored.firstSeenAt === "number" &&
      Number.isInteger(stored.firstSeenAt) &&
      stored.firstSeenAt >= 0,
    true
  );
});

test("queue construction rejects invalid capacity and clock values", async () => {
  expectInvalidInput(() =>
    createInMemoryEventQueue({ maxEventsPerSession: 0 })
  );
  expectInvalidInput(() =>
    createInMemoryEventQueue({ maxEventsPerSession: 1.5 })
  );

  const queue = createInMemoryEventQueue({ clock: () => -1 });
  await assert.rejects(
    queue.enqueue(event()),
    (error: unknown) => {
      assert.ok(error instanceof EventError);
      assert.equal(error.code, "invalid_input");
      return true;
    }
  );
});

test("queue construction rejects invalid unkeyed coalescing options", async (t) => {
  const cases = [
    { name: "null options", value: null },
    { name: "boolean options", value: false },
    { name: "array options", value: [] },
    { name: "non-record options", value: new Set() },
    { name: "high ceiling", value: { maxUrgency: "high" } },
    { name: "critical ceiling", value: { maxUrgency: "critical" } },
    { name: "null ceiling", value: { maxUrgency: null } },
    { name: "non-array exclusions", value: { excludeCategories: "audit" } },
    { name: "null exclusions", value: { excludeCategories: null } },
    { name: "empty category", value: { excludeCategories: ["audit", ""] } },
    { name: "non-string category", value: { excludeCategories: [42] } },
    { name: "missing category", value: { excludeCategories: Array(1) } },
  ];
  for (const { name, value } of cases) {
    await t.test(name, () => {
      expectInvalidInput(() =>
        createInMemoryEventQueue({ coalesceUnkeyedByType: value as never })
      );
    });
  }
});

test("coalescing beyond maxCoalescedEventIds bounds history while keeping coalesceCount valid", async () => {
  const queue = createQueue();
  const total = EVENT_LIMITS.maxCoalescedEventIds + 20;
  for (let i = 1; i <= total; i += 1) {
    await queue.enqueue(
      event({
        id: `evt_burst_${i}`,
        coalesceKey: "burst",
        createdAt: 1_000 + i,
      })
    );
  }

  const [merged] = await queue.peekBatch("ses_1", 1);
  assert.equal(merged.id, `evt_burst_${total}`);
  assert.equal(merged.coalesceCount, total);
  assert.equal(
    merged.coalescedEventIds?.length,
    EVENT_LIMITS.maxCoalescedEventIds
  );
  assert.equal(merged.coalescedEventIds?.[0], `evt_burst_${total - 1}`);
  // Must remain valid for downstream policy/wakeup validation.
  const validated = validateMindEvent(merged);
  assert.equal(validated.coalesceCount, total);
  assert.equal(
    validated.coalescedEventIds?.length,
    EVENT_LIMITS.maxCoalescedEventIds
  );

  // Re-enqueuing a capped event into a fresh queue accepts count >= max + 1,
  // while rejecting an impossibly small count below max + 1.
  const fresh = createQueue();
  const reaccepted = await fresh.enqueue(validated);
  assert.equal(reaccepted.accepted, true);
  await expectRejectedInput(
    createQueue().enqueue({
      ...validated,
      coalesceCount: EVENT_LIMITS.maxCoalescedEventIds,
    })
  );
});

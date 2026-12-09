import assert from "node:assert/strict";
import test from "node:test";

import { createEventManager } from "@ludensagent/core/events/event-manager.ts";
import { EventError } from "@ludensagent/core/events/errors.ts";
import { createEventIngress } from "@ludensagent/core/events/ingress.ts";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
  MindEvent,
  PublishResult,
  WakeupResult,
} from "@ludensagent/core/events/types.ts";
import {
  createSessionWakeupPort,
  type SessionWakeupStartInput,
  type WakeupPort,
} from "@ludensagent/core/events/wakeup.ts";
import { createInMemoryEventQueue } from "@ludensagent/core/events/queue.ts";
import { createInMemoryHarness } from "../session/helpers.ts";
import {
  createFakeEventSource,
  createFakeNormalizer,
} from "./helpers.ts";

function createPublisher(): {
  publisher: { publishSignal(signal: GameSignal): Promise<PublishResult> };
  signals: GameSignal[];
  failFor: Set<string>;
} {
  const signals: GameSignal[] = [];
  const failFor = new Set<string>();
  return {
    signals,
    failFor,
    publisher: {
      async publishSignal(signal) {
        if (failFor.has(signal.id)) {
          throw new Error(`publish failed for ${signal.id}`);
        }
        signals.push(signal);
        return {
          eventId: signal.id,
          accepted: true,
          duplicate: false,
          queueSize: signals.length,
        };
      },
    },
  };
}

function mindEvent(overrides: Partial<MindEvent> = {}): MindEvent {
  return {
    id: "evt_1",
    sessionId: "ses_1",
    source: "fake-source",
    gameId: "fake-game",
    category: "world",
    type: "entity_spotted",
    urgency: "high",
    summary: "A wolf is visible.",
    payload: {},
    createdAt: 1_000,
    ...overrides,
  };
}

function createWakeupPort(calls: string[]): WakeupPort {
  return {
    async wake(request) {
      calls.push(request.sessionId);
      return {
        sessionId: request.sessionId,
        started: true,
        turnId: "turn_1",
        runId: "run_1",
      } satisfies WakeupResult;
    },
  };
}

test("ingress subscribes once and stops publishing after stop", async () => {
  const fake = createFakeEventSource();
  const { publisher, signals } = createPublisher();
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher,
  });

  await ingress.start();
  await ingress.start();
  assert.equal(fake.subscribeCount, 1);
  assert.equal(ingress.isRunning(), true);

  await fake.emit({
    id: "evt_1",
    type: "entity_spotted",
    payload: {},
  });
  assert.deepEqual(signals.map((signal) => signal.id), ["evt_1"]);

  await ingress.stop();
  assert.equal(fake.unsubscribeCount, 1);
  assert.equal(ingress.isRunning(), false);
  await fake.emit({
    id: "evt_2",
    type: "entity_spotted",
    payload: {},
  });
  assert.deepEqual(signals.map((signal) => signal.id), ["evt_1"]);
});

test("ingress rejects a source without an unsubscribe function", async () => {
  const { publisher } = createPublisher();
  const source: GameEventSource = {
    id: "bad-source",
    async subscribe() {
      return undefined as unknown as () => void;
    },
  };
  const ingress = createEventIngress({
    source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher,
  });

  await assert.rejects(
    ingress.start(),
    (error: unknown) =>
      error instanceof EventError && error.code === "invalid_input"
  );
  assert.equal(ingress.isRunning(), false);
  await ingress.stop();
});

test("ingress reconnect replaces the subscription without duplicates", async () => {
  const fake = createFakeEventSource({ retainListener: true });
  const { publisher, signals } = createPublisher();
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher,
  });

  await ingress.start();
  await ingress.reconnect();
  assert.equal(fake.subscribeCount, 2);
  assert.equal(fake.unsubscribeCount, 1);

  await fake.emit({
    id: "evt_1",
    type: "entity_spotted",
    payload: {},
  });
  assert.deepEqual(signals.map((signal) => signal.id), ["evt_1"]);

  await ingress.dispose();
  assert.equal(ingress.isRunning(), false);
});

test("ingress handles multiple signals and ignores normalizer nulls", async () => {
  const fake = createFakeEventSource();
  const { publisher, signals } = createPublisher();
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher,
  });
  await ingress.start();

  await fake.emit({ ignored: true });
  await fake.emit([
    { id: "evt_1", type: "entity_spotted", payload: {} },
    { id: "evt_2", type: "entity_lost", payload: {} },
  ]);

  assert.deepEqual(
    signals.map((signal) => signal.id),
    ["evt_1", "evt_2"]
  );
  await ingress.stop();
});

test("ingress reports normalization and publish failures without stopping", async () => {
  const fake = createFakeEventSource();
  const { publisher, signals, failFor } = createPublisher();
  failFor.add("evt_2");
  const errors: unknown[] = [];
  const normalizer: GameEventNormalizer = {
    normalize(raw) {
      if (
        typeof raw === "object" &&
        raw !== null &&
        (raw as { fail?: boolean }).fail === true
      ) {
        throw new Error("normalize failed");
      }
      return createFakeNormalizer({ sessionId: "ses_1" }).normalize(
        raw
      );
    },
  };
  const ingress = createEventIngress({
    source: fake.source,
    normalizer,
    publisher,
    onError: (error) => errors.push(error),
  });
  await ingress.start();

  await fake.emit({ fail: true });
  await fake.emit([
    { id: "evt_1", type: "entity_spotted", payload: {} },
    { id: "evt_2", type: "entity_spotted", payload: {} },
  ]);

  assert.equal(errors.length, 2);
  assert.deepEqual(signals.map((signal) => signal.id), ["evt_1"]);
  assert.equal(ingress.isRunning(), true);
  await ingress.stop();
});

test("ingress tolerates failures without an error observer", async () => {
  const fake = createFakeEventSource();
  const { publisher, signals, failFor } = createPublisher();
  failFor.add("evt_1");
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher,
  });
  await ingress.start();
  await fake.emit({
    id: "evt_1",
    type: "entity_spotted",
    payload: {},
  });
  assert.deepEqual(signals, []);
  assert.equal(ingress.isRunning(), true);
  await ingress.stop();
  await ingress.stop();
  assert.equal(ingress.isRunning(), false);
});

test("an error observer failure cannot break ingress", async () => {
  const fake = createFakeEventSource();
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: {
      normalize() {
        throw new Error("normalize failed");
      },
    },
    publisher: createPublisher().publisher,
    onError() {
      throw new Error("observer failed");
    },
  });
  await ingress.start();
  await fake.emit({ id: "evt_1" });
  assert.equal(ingress.isRunning(), true);
  await ingress.stop();
});

test("stopping during a multi-signal batch stops later signals", async () => {
  const fake = createFakeEventSource();
  const signals: string[] = [];
  let stop: (() => Promise<void>) | undefined;
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher: {
      async publishSignal(signal) {
        signals.push(signal.id);
        if (signals.length === 1) {
          await stop?.();
        }
        return {
          eventId: signal.id,
          accepted: true,
          duplicate: false,
          queueSize: signals.length,
        };
      },
    },
  });
  stop = ingress.stop;
  await ingress.start();
  await fake.emit([
    { id: "evt_1", type: "entity_spotted", payload: {} },
    { id: "evt_2", type: "entity_spotted", payload: {} },
  ]);
  assert.deepEqual(signals, ["evt_1"]);
  assert.equal(ingress.isRunning(), false);
});

test("ingress accepts backlog delivered during subscribe", async () => {
  const fake = createFakeEventSource({
    backlog: [
      { id: "evt_backlog", type: "entity_spotted", payload: {} },
    ],
  });
  const { publisher, signals } = createPublisher();
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher,
  });
  await ingress.start();
  assert.deepEqual(
    signals.map((signal) => signal.id),
    ["evt_backlog"]
  );
  assert.equal(ingress.isRunning(), true);
  await ingress.dispose();
});

test("ingress dispose is terminal", async () => {
  const fake = createFakeEventSource();
  const { publisher, signals } = createPublisher();
  const ingress = createEventIngress({
    source: fake.source,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher,
  });
  await ingress.start();
  await ingress.dispose();
  await ingress.dispose();
  assert.equal(ingress.isRunning(), false);
  await assert.rejects(ingress.start(), /disposed/);
  await assert.rejects(ingress.reconnect(), /disposed/);
  await fake.emit({
    id: "evt_after_dispose",
    type: "entity_spotted",
    payload: {},
  });
  assert.deepEqual(signals, []);
});

test("ingress survives subscribe and unsubscribe failures", async () => {
  const errors: unknown[] = [];
  const failingSubscribe: GameEventSource = {
    id: "failing",
    async subscribe() {
      throw new Error("subscribe failed");
    },
  };
  const ingress = createEventIngress({
    source: failingSubscribe,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher: createPublisher().publisher,
    onError: (error) => errors.push(error),
  });
  await assert.rejects(ingress.start(), /subscribe failed/);
  assert.equal(ingress.isRunning(), false);

  const removeFails: GameEventSource = {
    id: "remove-fails",
    async subscribe() {
      return () => {
        throw new Error("unsubscribe failed");
      };
    },
  };
  const second = createEventIngress({
    source: removeFails,
    normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
    publisher: createPublisher().publisher,
    onError: (error) => errors.push(error),
  });
  await second.start();
  await assert.rejects(second.stop(), /unsubscribe failed/);
  assert.equal(second.isRunning(), false);
  assert.equal(errors.length, 1);
});

test("ingress options are validated", () => {
  const publisher = createPublisher().publisher;
  assert.throws(
    () => createEventIngress(null as never),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createEventIngress({
        source: {} as never,
        normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
        publisher,
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createEventIngress({
        source: createFakeEventSource().source,
        normalizer: {} as never,
        publisher,
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createEventIngress({
        source: createFakeEventSource().source,
        normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
        publisher: {} as never,
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () =>
      createEventIngress({
        source: createFakeEventSource().source,
        normalizer: createFakeNormalizer({ sessionId: "ses_1" }),
        publisher,
        onError: 1 as never,
      }),
    (error: unknown) =>
      error instanceof EventError &&
      error.code === "invalid_input"
  );
});

test("fake adapter reaches Observation and Wakeup through the Event Manager", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_fake_adapter");
    const startTurn = async (
      input: SessionWakeupStartInput
    ): Promise<{ started: boolean; runId?: string }> => {
      await base.manager.updateTurnStatus(
        input.sessionId,
        input.turn.id,
        "running"
      );
      const run = await base.manager.createRun(
        input.sessionId,
        input.turn.id,
        "fast"
      );
      await base.manager.updateRunStatus(
        input.sessionId,
        run.id,
        "running"
      );
      await base.manager.updateTurnStatus(
        input.sessionId,
        input.turn.id,
        "completed"
      );
      await base.manager.updateRunStatus(
        input.sessionId,
        run.id,
        "completed"
      );
      return { started: true, runId: run.id };
    };
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createSessionWakeupPort({
        sessions: base.manager,
        startTurn,
      }),
      clock: () => 5_000,
      generateMessageId: () => "msg_observation",
    });
    const fake = createFakeEventSource();
    const ingress = createEventIngress({
      source: fake.source,
      normalizer: createFakeNormalizer({
        sessionId: session.id,
        source: "fake-source",
        gameId: "fake-game",
      }),
      publisher: manager,
    });
    await ingress.start();

    await fake.emit({
      id: "evt_1",
      type: "entity_spotted",
      urgency: "high",
      summary: "A wolf is visible.",
      payload: { secret: "RAW_PAYLOAD_SENTINEL" },
      contextRequirements: { memory: ["wolf"] },
    });
    const result = await manager.process(session.id, {
      sessionId: session.id,
      now: 5_000,
      sessionStatus: "active",
    });

    assert.equal(result.wakeup?.started, true);
    assert.equal(result.wakeup?.turnId, "turn_1");
    assert.equal(result.wakeup?.runId, "run_1");
    assert.equal(result.observations.length, 1);
    const transcript = await base.manager.getTranscript(session.id);
    assert.equal(
      transcript.filter(
        (message) => message.metadata?.source === "event"
      ).length,
      1
    );
    assert.equal(
      transcript[0]?.content?.includes("RAW_PAYLOAD_SENTINEL"),
      false
    );
    assert.equal(
      (
        await base.storage.read((stores) =>
          stores.sessions.listTurns(session.id)
        )
      ).length,
      1
    );
    assert.equal(
      (
        await base.storage.read((stores) =>
          stores.sessions.listRuns(session.id)
        )
      ).length,
      1
    );

    await ingress.dispose();
    await manager.dispose();
    await fake.emit({
      id: "evt_2",
      type: "entity_spotted",
      payload: {},
    });
    assert.equal(
      (await base.manager.getTranscript(session.id)).length,
      1
    );
  } finally {
    await base.cleanup();
  }
});

test("closing a Session rejects new work and cleanup is explicit", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_close_cleanup");
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createWakeupPort([]),
    });
    await manager.publish(
      mindEvent({ id: "evt_1", sessionId: session.id })
    );
    await base.manager.close(session.id);

    await assert.rejects(
      manager.process(session.id, {
        sessionId: session.id,
        now: 5_000,
        sessionStatus: "active",
      }),
      (error: unknown) =>
        error instanceof EventError &&
        error.code === "session_not_active"
    );
    assert.deepEqual(
      await manager.clearSessionState(session.id),
      ["evt_1"]
    );
    assert.deepEqual(await manager.consume(session.id), []);
    await assert.rejects(
      manager.publish(
        mindEvent({
          id: "evt_2",
          sessionId: session.id,
          summary: "ignored",
        })
      ),
      (error: unknown) =>
        error instanceof EventError &&
        error.code === "session_not_active"
    );
  } finally {
    await base.cleanup();
  }
});

test("clearSessionState resets the wakeup rate window", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_rate_cleanup");
    const wakeupCalls: string[] = [];
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createWakeupPort(wakeupCalls),
      clock: () => 5_000,
      wakeupRateLimit: { windowMs: 60_000, maxWakeups: 1 },
    });
    const facts = {
      sessionId: session.id,
      now: 5_000,
      sessionStatus: "active" as const,
    };

    await manager.publish(
      mindEvent({ id: "evt_1", sessionId: session.id })
    );
    assert.equal(
      (await manager.process(session.id, facts)).wakeup?.started,
      true
    );

    await manager.publish(
      mindEvent({ id: "evt_2", sessionId: session.id })
    );
    assert.equal(
      (await manager.process(session.id, facts)).deferred,
      true
    );

    assert.deepEqual(
      await manager.clearSessionState(session.id),
      ["evt_2"]
    );

    await manager.publish(
      mindEvent({ id: "evt_3", sessionId: session.id })
    );
    assert.equal(
      (await manager.process(session.id, facts)).wakeup?.started,
      true
    );
    assert.equal(wakeupCalls.length, 2);
  } finally {
    await base.cleanup();
  }
});

test("a full queue drops and reports events through the manager", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_queue_full");
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createWakeupPort([]),
      clock: () => 5_000,
      queue: createInMemoryEventQueue({
        maxEventsPerSession: 2,
        clock: () => 5_000,
      }),
    });
    await manager.publish(
      mindEvent({
        id: "evt_low",
        sessionId: session.id,
        urgency: "low",
      })
    );
    await manager.publish(
      mindEvent({
        id: "evt_normal",
        sessionId: session.id,
        urgency: "normal",
      })
    );
    const replaced = await manager.publish(
      mindEvent({
        id: "evt_high",
        sessionId: session.id,
        urgency: "high",
      })
    );

    assert.deepEqual(replaced.dropped, ["evt_low"]);
    const remaining = await manager.consume(session.id);
    assert.deepEqual(
      remaining.map((event) => event.id),
      ["evt_high", "evt_normal"]
    );
  } finally {
    await base.cleanup();
  }
});

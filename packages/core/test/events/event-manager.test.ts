import assert from "node:assert/strict";
import test from "node:test";

import {
  createEventManager,
  type EventManagerOptions,
} from "@ludensagent/core/events/event-manager.ts";
import { EventError } from "@ludensagent/core/events/errors.ts";
import type { EventPolicyEngine } from "@ludensagent/core/events/policy.ts";
import { createInMemoryEventQueue } from "@ludensagent/core/events/queue.ts";
import type {
  EventDecision,
  GameSignal,
  MindEvent,
  MindEventContext,
  WakeupResult,
} from "@ludensagent/core/events/types.ts";
import {
  buildEventContextQuery,
  buildGameEventTrigger,
  type RunInterruptPort,
  type WakeupPort,
  type WakeupRequest,
} from "@ludensagent/core/events/wakeup.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import { createInMemoryHarness } from "../session/helpers.ts";

function event(overrides: Partial<MindEvent> = {}): MindEvent {
  return {
    id: "evt_1",
    sessionId: "ses_1",
    source: "adapter_1",
    gameId: "game_1",
    category: "world",
    type: "entity_spotted",
    urgency: "high",
    summary: "A wolf is visible.",
    payload: { entityId: "wolf_1" },
    createdAt: 1_000,
    ...overrides,
  };
}

function signal(overrides: Partial<GameSignal> = {}): GameSignal {
  return {
    id: "evt_signal",
    sessionId: "ses_1",
    gameId: "game_1",
    source: "adapter_1",
    category: "world",
    type: "entity_spotted",
    urgency: "high",
    summary: "A wolf is visible.",
    timestamp: 2_000,
    payload: { entityId: "wolf_1" },
    ...overrides,
  };
}

function context(
  overrides: Partial<MindEventContext> = {}
): MindEventContext {
  return {
    sessionId: "ses_1",
    now: 10_000,
    sessionStatus: "active",
    ...overrides,
  };
}

function createClock(start = 10_000): {
  now: () => number;
  advance: (ms: number) => void;
} {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

function createWakeupRecorder(
  handler?: (request: WakeupRequest) => Promise<WakeupResult>
): { port: WakeupPort; calls: WakeupRequest[] } {
  const calls: WakeupRequest[] = [];
  const port: WakeupPort = {
    async wake(request) {
      calls.push(request);
      if (handler !== undefined) {
        return handler(request);
      }
      return {
        sessionId: request.sessionId,
        started: true,
        turnId: "turn_1",
        runId: "run_1",
      };
    },
  };
  return { port, calls };
}

function createInterruptRecorder(
  beforeResolve?: () => void
): {
  port: RunInterruptPort;
  calls: Array<{ sessionId: string; runId: string; reason: string }>;
} {
  const calls: Array<{
    sessionId: string;
    runId: string;
    reason: string;
  }> = [];
  return {
    calls,
    port: {
      async interrupt(sessionId, runId, reason) {
        calls.push({ sessionId, runId, reason });
        beforeResolve?.();
      },
    },
  };
}

async function setup(overrides: Partial<EventManagerOptions> = {}): Promise<{
  base: Awaited<ReturnType<typeof createInMemoryHarness>>;
  manager: ReturnType<typeof createEventManager>;
  sessionId: string;
  wakeup: { port: WakeupPort; calls: WakeupRequest[] };
  clock: ReturnType<typeof createClock>;
  cleanup: () => Promise<void>;
}> {
  const base = await createInMemoryHarness();
  const wakeup = createWakeupRecorder();
  const clock = createClock();
  let sequence = 0;
  const manager = createEventManager({
    sessions: base.manager,
    wakeup: wakeup.port,
    clock: clock.now,
    generateMessageId: () => `msg_${++sequence}`,
    wakeupRateLimit: { windowMs: 60_000, maxWakeups: 4 },
    ...overrides,
  });
  const session = await base.manager.create("world_events");
  return {
    base,
    manager,
    sessionId: session.id,
    wakeup,
    clock,
    cleanup: base.cleanup,
  };
}

function expectEventError(
  code: EventError["code"]
): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof EventError);
    assert.equal(error.code, code);
    return true;
  };
}

test("publish requires an active session and only enqueues", async () => {
  const harness = await setup();
  try {
    await assert.rejects(
      harness.manager.publish(event({ sessionId: "ses_missing" })),
      expectEventError("session_not_found")
    );

    const suspended = await harness.base.manager.create(
      "world_suspended"
    );
    await harness.base.manager.suspend(suspended.id);
    await assert.rejects(
      harness.manager.publish(event({ sessionId: suspended.id })),
      expectEventError("session_not_active")
    );

    const result = await harness.manager.publish(
      event({ sessionId: harness.sessionId })
    );
    assert.equal(result.accepted, true);
    assert.equal(result.queueSize, 1);
    assert.equal(
      (await harness.base.manager.getTranscript(harness.sessionId)).length,
      0
    );
    assert.equal(harness.wakeup.calls.length, 0);

    const consumed = await harness.manager.consume(harness.sessionId);
    assert.equal(consumed.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("publishSignal normalizes adapter input before enqueueing", async () => {
  const harness = await setup();
  try {
    const result = await harness.manager.publishSignal(
      signal({ sessionId: harness.sessionId })
    );
    assert.equal(result.accepted, true);

    const [stored] = await harness.manager.consume(harness.sessionId);
    assert.equal(stored.id, "evt_signal");
    assert.equal(stored.createdAt, 2_000);
    assert.equal(stored.firstSeenAt, 10_000);

    await assert.rejects(
      harness.manager.publishSignal({
        ...signal({ sessionId: harness.sessionId }),
        summary: "",
      }),
      expectEventError("invalid_input")
    );
  } finally {
    await harness.cleanup();
  }
});

test("a burst of normal unkeyed signals produces one observation with every event id", async (t) => {
  const { base, manager, sessionId, cleanup } = await setup();
  t.after(cleanup);
  const ids = Array.from({ length: 29 }, (_, i) => `evt_${i + 1}`);
  for (const id of ids) {
    await manager.publishSignal(signal({
      id,
      sessionId,
      type: "state_changed",
      urgency: "normal",
      handlingHint: "fast_wakeup",
      summary: `State update ${id}.`,
    }));
  }
  assert.equal(await manager.pendingCount(sessionId), 1);
  const pending = await manager.peekPending(sessionId);
  assert.deepEqual(pending.map((item) => item.id), ["evt_29"]);

  const processed = await manager.process(sessionId, context({ sessionId }));
  assert.equal(processed.observations.length, 1);
  assert.equal(await manager.pendingCount(sessionId), 0);
  const transcript = await base.manager.getTranscript(sessionId);
  assert.equal(transcript.length, 1);
  assert.match(
    transcript[0].content ?? "",
    /event_time: 2000 \| coalesced: 29 \| age: 8s ago\nsummary: State update evt_29\./
  );
  assert.deepEqual(transcript[0].metadata?.contextRefs, [...ids].reverse());
});

test("the manager respects unkeyed coalescing exclusions, opt-out and queue ownership", async (t) => {
  const cases: Array<{
    name: string;
    options?: Partial<EventManagerOptions>;
    category?: string;
  }> = [
    ...["execution", "learning", "user", "system"].map((category) => ({
      name: `default ${category} exclusion`, category,
    })),
    { name: "explicit opt-out", options: { coalesceUnkeyedByType: false } },
    { name: "low ceiling", options: { coalesceUnkeyedByType: { maxUrgency: "low" } } },
    {
      name: "custom exclusion",
      options: { coalesceUnkeyedByType: { excludeCategories: ["world"] } },
    },
    {
      name: "injected queue owns its policy",
      options: { queue: createInMemoryEventQueue(), coalesceUnkeyedByType: {} },
    },
  ];
  for (const { name, options, category = "world" } of cases) {
    await t.test(name, async (t) => {
      const { manager, sessionId, cleanup } = await setup(options);
      t.after(cleanup);
      const first = event({ id: "evt_first", sessionId, category, urgency: "normal" });
      await manager.publish(first);
      const result = await manager.publish({ ...first, id: "evt_second" });
      assert.equal(result.queueSize, 2);
      assert.equal(result.coalescedWith, undefined);
    });
  }
});

test("passive events are consumed without observation or wakeup", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({ sessionId: harness.sessionId, urgency: "low" })
    );
    const result = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );

    assert.equal(result.decision?.handling, "passive");
    assert.equal(result.consumed, true);
    assert.equal(result.deferred, false);
    assert.deepEqual(result.observations, []);
    assert.equal(harness.wakeup.calls.length, 0);
    assert.equal(
      (await harness.base.manager.getTranscript(harness.sessionId)).length,
      0
    );

    const empty = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );
    assert.equal(empty.decision, null);
    assert.equal(empty.consumed, false);
  } finally {
    await harness.cleanup();
  }
});

test("wakeup requests carry the original session, trigger, and plan", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({
        sessionId: harness.sessionId,
        contextRequirements: { memory: ["wolf"] },
      })
    );
    const result = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );

    assert.equal(result.consumed, true);
    assert.equal(result.observations.length, 1);
    assert.equal(harness.wakeup.calls.length, 1);
    const request = harness.wakeup.calls[0];
    assert.equal(request.sessionId, harness.sessionId);
    assert.deepEqual(request.trigger, {
      type: "game_event",
      event: "entity_spotted",
      payload: {
        eventIds: ["evt_1"],
        summary: "A wolf is visible.",
        urgency: "high",
      },
    });
    assert.deepEqual(request.contextRequirements, {
      memory: ["wolf"],
    });
    assert.deepEqual(request.contextRetrievalPlan, {
      sources: ["memory"],
      query: "world/entity_spotted: A wolf is visible.",
    });
    assert.equal(
      (await harness.base.manager.getTranscript(harness.sessionId)).length,
      1
    );
    assert.equal(
      await harness.manager.consume(harness.sessionId).then(
        (items) => items.length
      ),
      0
    );
  } finally {
    await harness.cleanup();
  }
});

test("a wakeup failure keeps the observation and consumes the event", async () => {
  const base = await createInMemoryHarness();
  try {
    const failing = createWakeupRecorder(async () => {
      throw new Error("wakeup port down");
    });
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: failing.port,
    });
    const session = await base.manager.create("world_wakeup_failure");
    await manager.publish(
      event({ sessionId: session.id, urgency: "high" })
    );

    const result = await manager.process(
      session.id,
      context({ sessionId: session.id })
    );

    assert.equal(result.consumed, true);
    assert.equal(result.wakeup?.started, false);
    assert.equal(result.wakeup?.reason, "wakeup port down");
    assert.equal(result.observations.length, 1);
    assert.equal(
      (await base.manager.getTranscript(session.id)).length,
      1
    );
    assert.deepEqual(await manager.consume(session.id), []);
  } finally {
    await base.cleanup();
  }
});

test("events defer while a run is active and resume when it ends", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({ sessionId: harness.sessionId, urgency: "high" })
    );
    const activeContext = context({
      sessionId: harness.sessionId,
      activeRunId: "run_1",
      activeRunStatus: "running",
    });
    const deferred = await harness.manager.process(
      harness.sessionId,
      activeContext
    );
    assert.equal(deferred.deferred, true);
    assert.equal(deferred.consumed, false);
    assert.equal(deferred.observations.length, 0);
    assert.equal(harness.wakeup.calls.length, 0);

    const resumed = await harness.manager.process(
      harness.sessionId,
      context({
        sessionId: harness.sessionId,
        activeRunId: "run_1",
        activeRunStatus: "completed",
      })
    );
    assert.equal(resumed.consumed, true);
    assert.equal(harness.wakeup.calls.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("authorized interrupts run before observation and wakeup", async () => {
  const base = await createInMemoryHarness();
  try {
    const log: string[] = [];
    const sessions = {
      get: base.manager.get,
      appendMessages: async (
        sessionId: string,
        messages: Parameters<typeof base.manager.appendMessages>[1]
      ) => {
        log.push("append");
        return base.manager.appendMessages(sessionId, messages);
      },
    };
    const interrupt = createInterruptRecorder(() => {
      log.push("interrupt");
    });
    const wakeup = createWakeupRecorder(async (request) => {
      log.push("wake");
      return {
        sessionId: request.sessionId,
        started: true,
      };
    });
    const manager = createEventManager({
      sessions,
      wakeup: wakeup.port,
      interrupt: interrupt.port,
    });
    const session = await base.manager.create("world_interrupt");
    await manager.publish(
      event({
        sessionId: session.id,
        urgency: "critical",
        handlingHint: "interrupt",
      })
    );

    const result = await manager.process(
      session.id,
      context({
        sessionId: session.id,
        activeRunId: "run_9",
        activeRunStatus: "running",
      })
    );

    assert.equal(result.decision?.interruptCurrentRun, true);
    assert.equal(result.observations.length, 1);
    assert.deepEqual(interrupt.calls, [
      {
        sessionId: session.id,
        runId: "run_9",
        reason: result.decision?.reason,
      },
    ]);
    assert.deepEqual(log, ["interrupt", "append", "wake"]);
  } finally {
    await base.cleanup();
  }
});

test("a fresh context factory overrides a stale interrupt target", async () => {
  const base = await createInMemoryHarness();
  try {
    const interrupt = createInterruptRecorder();
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createWakeupRecorder().port,
      interrupt: interrupt.port,
    });
    const session = await base.manager.create(
      "world_interrupt_factory"
    );
    await manager.publish(
      event({
        sessionId: session.id,
        urgency: "critical",
        handlingHint: "interrupt",
      })
    );

    const result = await manager.process(
      session.id,
      context({ sessionId: session.id }),
      undefined,
      async () =>
        context({
          sessionId: session.id,
          activeRunId: "run_fresh",
          activeRunStatus: "running",
        })
    );

    assert.equal(result.decision?.interruptCurrentRun, true);
    assert.deepEqual(
      interrupt.calls.map((call) => call.runId),
      ["run_fresh"]
    );
    assert.equal(result.observations.length, 1);
  } finally {
    await base.cleanup();
  }
});

test("an unavailable interrupt port defers without observation", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({
        sessionId: harness.sessionId,
        urgency: "critical",
        handlingHint: "interrupt",
      })
    );
    const result = await harness.manager.process(
      harness.sessionId,
      context({
        sessionId: harness.sessionId,
        activeRunId: "run_1",
        activeRunStatus: "running",
      })
    );

    assert.equal(result.deferred, true);
    assert.equal(result.consumed, false);
    assert.equal(result.observations.length, 0);
    assert.equal(harness.wakeup.calls.length, 0);
    assert.equal((await harness.manager.consume(harness.sessionId)).length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("interrupt failure retains the event and writes no observation", async () => {
  const base = await createInMemoryHarness();
  try {
    const wakeup = createWakeupRecorder();
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: wakeup.port,
      interrupt: {
        async interrupt() {
          throw new Error("run controller unavailable");
        },
      },
    });
    const session = await base.manager.create("world_interrupt_failure");
    await manager.publish(
      event({
        sessionId: session.id,
        urgency: "critical",
        handlingHint: "interrupt",
      })
    );

    await assert.rejects(
      manager.process(
        session.id,
        context({
          sessionId: session.id,
          activeRunId: "run_1",
          activeRunStatus: "running",
        })
      ),
      expectEventError("interrupt_failed")
    );
    assert.equal(
      (await base.manager.getTranscript(session.id)).length,
      0
    );
    assert.equal((await manager.consume(session.id)).length, 1);
    assert.equal(wakeup.calls.length, 0);
  } finally {
    await base.cleanup();
  }
});

test("append failure retains the event and prevents wakeup", async () => {
  const base = await createInMemoryHarness();
  try {
    const wakeup = createWakeupRecorder();
    const manager = createEventManager({
      sessions: {
        get: base.manager.get,
        async appendMessages() {
          throw new Error("transcript unavailable");
        },
      },
      wakeup: wakeup.port,
    });
    const session = await base.manager.create("world_append_failure");
    await manager.publish(
      event({ sessionId: session.id, urgency: "high" })
    );

    await assert.rejects(
      manager.process(session.id, context({ sessionId: session.id })),
      expectEventError("observation_failed")
    );
    assert.equal((await manager.consume(session.id)).length, 1);
    assert.equal(wakeup.calls.length, 0);
  } finally {
    await base.cleanup();
  }
});

test("cancellation keeps events before append and consumes after append", async () => {
  const harness = await setup();
  try {
    const before = new AbortController();
    before.abort();
    await harness.manager.publish(
      event({ id: "evt_before", sessionId: harness.sessionId })
    );
    await assert.rejects(
      harness.manager.process(
        harness.sessionId,
        context({ sessionId: harness.sessionId }),
        before.signal
      ),
      (error: unknown) => {
        expectEventError("cancelled")(error);
        assert.equal(
          (error as EventError).details?.consumed,
          false
        );
        return true;
      }
    );
    assert.equal((await harness.manager.consume(harness.sessionId)).length, 1);

    const after = new AbortController();
    const abortingSessions = {
      get: harness.base.manager.get,
      appendMessages: async (
        sessionId: string,
        messages: Parameters<
          typeof harness.base.manager.appendMessages
        >[1]
      ) => {
        const result = await harness.base.manager.appendMessages(
          sessionId,
          messages
        );
        after.abort();
        return result;
      },
    };
    const manager = createEventManager({
      sessions: abortingSessions,
      wakeup: harness.wakeup.port,
    });
    await manager.publish(
      event({ id: "evt_after", sessionId: harness.sessionId })
    );
    await assert.rejects(
      manager.process(
        harness.sessionId,
        context({ sessionId: harness.sessionId }),
        after.signal
      ),
      (error: unknown) => {
        expectEventError("cancelled")(error);
        assert.equal(
          (error as EventError).details?.consumed,
          true
        );
        return true;
      }
    );
    assert.equal(
      (await harness.base.manager.getTranscript(harness.sessionId)).length,
      1
    );
    assert.equal(harness.wakeup.calls.length, 0);
    assert.deepEqual(await manager.consume(harness.sessionId), []);
  } finally {
    await harness.cleanup();
  }
});

test("cancellation after an interrupt writes no observation", async () => {
  const base = await createInMemoryHarness();
  try {
    const controller = new AbortController();
    const wakeup = createWakeupRecorder();
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: wakeup.port,
      interrupt: createInterruptRecorder(() => controller.abort()).port,
    });
    const session = await base.manager.create("world_interrupt_cancel");
    await manager.publish(
      event({
        sessionId: session.id,
        urgency: "critical",
        handlingHint: "interrupt",
      })
    );

    await assert.rejects(
      manager.process(
        session.id,
        context({
          sessionId: session.id,
          activeRunId: "run_1",
          activeRunStatus: "running",
        }),
        controller.signal
      ),
      expectEventError("cancelled")
    );
    assert.equal(
      (await base.manager.getTranscript(session.id)).length,
      0
    );
    assert.equal((await manager.consume(session.id)).length, 1);
    assert.equal(wakeup.calls.length, 0);
  } finally {
    await base.cleanup();
  }
});

test("wakeup rate limits ordinary events but critical events bypass", async () => {
  const harness = await setup({
    wakeupRateLimit: { windowMs: 60_000, maxWakeups: 2 },
  });
  try {
    for (const id of ["evt_1", "evt_2"]) {
      await harness.manager.publish(
        event({ id, sessionId: harness.sessionId, urgency: "high" })
      );
      const result = await harness.manager.process(
        harness.sessionId,
        context({ sessionId: harness.sessionId })
      );
      assert.equal(result.wakeup?.started, true);
    }
    assert.equal(harness.wakeup.calls.length, 2);

    await harness.manager.publish(
      event({ id: "evt_3", sessionId: harness.sessionId, urgency: "high" })
    );
    const limited = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );
    assert.equal(limited.deferred, true);
    assert.equal(harness.wakeup.calls.length, 2);

    await harness.manager.publish(
      event({
        id: "evt_4",
        sessionId: harness.sessionId,
        urgency: "critical",
        evidence: { source: "direct_observation" },
      })
    );
    const critical = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );
    assert.equal(critical.wakeup?.started, true);
    assert.equal(harness.wakeup.calls.length, 3);

    await harness.manager.clearRateLimitState(harness.sessionId);
    await harness.manager.publish(
      event({ id: "evt_5", sessionId: harness.sessionId, urgency: "high" })
    );
    const cleared = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );
    assert.equal(cleared.wakeup?.started, true);
    assert.equal(harness.wakeup.calls.length, 4);
  } finally {
    await harness.cleanup();
  }
});

test("consume is an explicit destructive drain", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({ id: "evt_low", sessionId: harness.sessionId, urgency: "low" })
    );
    await harness.manager.publish(
      event({ id: "evt_high", sessionId: harness.sessionId, urgency: "high" })
    );

    const first = await harness.manager.consume(harness.sessionId, 1);
    assert.deepEqual(first.map((item) => item.id), ["evt_high"]);
    const rest = await harness.manager.consume(harness.sessionId);
    assert.deepEqual(rest.map((item) => item.id), ["evt_low"]);
    assert.deepEqual(await harness.manager.consume(harness.sessionId), []);
    await assert.rejects(
      harness.manager.consume(harness.sessionId, 0),
      expectEventError("invalid_input")
    );
  } finally {
    await harness.cleanup();
  }
});

test("concurrent process calls on one session do not duplicate observations", async () => {
  const base = await createInMemoryHarness();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let appendCount = 0;
    const sessions = {
      get: base.manager.get,
      async appendMessages(
        sessionId: string,
        messages: Parameters<typeof base.manager.appendMessages>[1]
      ) {
        appendCount += 1;
        entered();
        await gate;
        return base.manager.appendMessages(sessionId, messages);
      },
    };
    const wakeup = createWakeupRecorder();
    const manager = createEventManager({
      sessions,
      wakeup: wakeup.port,
    });
    const session = await base.manager.create("world_concurrent");
    await manager.publish(
      event({ sessionId: session.id, urgency: "high" })
    );

    const first = manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    await enteredGate;
    const second = manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    release();
    const [firstResult, secondResult] = await Promise.all([
      first,
      second,
    ]);

    assert.equal(firstResult.observations.length, 1);
    assert.equal(secondResult.decision, null);
    assert.equal(appendCount, 1);
    assert.equal(wakeup.calls.length, 1);
    assert.equal(
      (await base.manager.getTranscript(session.id)).length,
      1
    );
  } finally {
    await base.cleanup();
  }
});

test("dispose rejects new work and keeps events for explicit cleanup", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({ sessionId: harness.sessionId })
    );
    await harness.manager.dispose();

    await assert.rejects(
      harness.manager.publish(
        event({ id: "evt_2", sessionId: harness.sessionId })
      ),
      expectEventError("invalid_input")
    );
    await assert.rejects(
      harness.manager.process(
        harness.sessionId,
        context({ sessionId: harness.sessionId })
      ),
      expectEventError("invalid_input")
    );
    assert.equal(
      (await harness.manager.consume(harness.sessionId)).length,
      1
    );
    assert.deepEqual(await harness.manager.consume(harness.sessionId), []);
  } finally {
    await harness.cleanup();
  }
});

test("factory and publish validate their inputs", async () => {
  const harness = await setup();
  try {
    assert.throws(
      () => createEventManager(null as never),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: {} as never,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          interrupt: {} as never,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          maxEventsPerProcess: 0,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          wakeupRateLimit: { windowMs: 0, maxWakeups: 1 },
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          wakeupRateLimit: { windowMs: 1_000, maxWakeups: -1 },
        }),
      expectEventError("invalid_input")
    );

    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          clock: "now" as never,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          queue: {} as never,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          coalesceUnkeyedByType: null as never,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          policy: {} as never,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          observationBuilder: {} as never,
        }),
      expectEventError("invalid_input")
    );
    assert.throws(
      () =>
        createEventManager({
          sessions: harness.base.manager,
          wakeup: harness.wakeup.port,
          wakeupRateLimit: null as never,
        }),
      expectEventError("invalid_input")
    );

    await assert.rejects(
      harness.manager.publish(null as never),
      expectEventError("invalid_input")
    );
    await assert.rejects(
      harness.manager.publish({ ...event(), sessionId: "" }),
      expectEventError("invalid_input")
    );
  } finally {
    await harness.cleanup();
  }
});

test("evaluate delegates and rejects use after dispose", async () => {
  const harness = await setup();
  try {
    const decision = await harness.manager.evaluate(
      [event({ sessionId: harness.sessionId })],
      context({ sessionId: harness.sessionId })
    );
    assert.equal(decision.handling, "fast_wakeup");

    await harness.manager.dispose();
    await harness.manager.dispose();
    await assert.rejects(
      harness.manager.evaluate(
        [],
        context({ sessionId: harness.sessionId })
      ),
      expectEventError("invalid_input")
    );
  } finally {
    await harness.cleanup();
  }
});

test("inconsistent policy decisions are rejected", async () => {
  const base = await createInMemoryHarness();
  try {
    const wakeup = createWakeupRecorder();
    const session = await base.manager.create("world_bad_policy");

    const emptyWakePolicy: EventPolicyEngine = {
      async evaluate() {
        return {
          wakeup: true,
          handling: "fast_wakeup",
          urgency: "high",
          suggestedMode: "fast",
          interruptCurrentRun: false,
          deferred: false,
          eventIds: [],
          reason: "bad decision",
        };
      },
    };
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: wakeup.port,
      policy: emptyWakePolicy,
    });
    await manager.publish(event({ sessionId: session.id }));
    await assert.rejects(
      manager.process(
        session.id,
        context({ sessionId: session.id })
      ),
      expectEventError("invalid_input")
    );
    assert.equal((await manager.consume(session.id)).length, 1);

    const missingIdPolicy: EventPolicyEngine = {
      async evaluate() {
        return {
          wakeup: false,
          handling: "passive",
          urgency: "low",
          interruptCurrentRun: false,
          deferred: false,
          eventIds: ["evt_missing"],
          reason: "bad decision",
        };
      },
    };
    const second = createEventManager({
      sessions: base.manager,
      wakeup: wakeup.port,
      policy: missingIdPolicy,
    });
    await second.publish(
      event({ id: "evt_ok", sessionId: session.id, urgency: "low" })
    );
    await assert.rejects(
      second.process(
        session.id,
        context({ sessionId: session.id })
      ),
      expectEventError("invalid_input")
    );
    assert.equal((await second.consume(session.id)).length, 1);

    const contradictoryPolicy: EventPolicyEngine = {
      async evaluate() {
        return {
          wakeup: false,
          handling: "interrupt",
          urgency: "critical",
          interruptCurrentRun: true,
          deferred: false,
          eventIds: ["evt_1"],
          reason: "bad decision",
        };
      },
    };
    const third = createEventManager({
      sessions: base.manager,
      wakeup: wakeup.port,
      policy: contradictoryPolicy,
    });
    await third.publish(
      event({
        id: "evt_int",
        sessionId: session.id,
        urgency: "critical",
        handlingHint: "interrupt",
      })
    );
    await assert.rejects(
      third.process(session.id, context({ sessionId: session.id })),
      expectEventError("invalid_input")
    );
    assert.equal((await third.consume(session.id)).length, 1);
  } finally {
    await base.cleanup();
  }
});

test("an interrupt decision without a run id defers", async () => {
  const base = await createInMemoryHarness();
  try {
    const interrupt = createInterruptRecorder();
    const policy: EventPolicyEngine = {
      async evaluate() {
        return {
          wakeup: true,
          handling: "interrupt",
          urgency: "critical",
          suggestedMode: "deliberate",
          interruptCurrentRun: true,
          deferred: false,
          eventIds: ["evt_1"],
          reason: "interrupt requested",
        };
      },
    };
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createWakeupRecorder().port,
      interrupt: interrupt.port,
      policy,
    });
    const session = await base.manager.create("world_no_run");
    await manager.publish(event({ sessionId: session.id }));

    const result = await manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    assert.equal(result.deferred, true);
    assert.equal(result.consumed, false);
    assert.deepEqual(result.observations, []);
    assert.equal(interrupt.calls.length, 0);
    assert.equal((await manager.consume(session.id)).length, 1);
  } finally {
    await base.cleanup();
  }
});

test("publishing during process cannot coalesce a peeked event", async () => {
  const base = await createInMemoryHarness();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const sessions = {
      get: base.manager.get,
      async appendMessages(
        sessionId: string,
        messages: Parameters<typeof base.manager.appendMessages>[1]
      ) {
        entered();
        await gate;
        return base.manager.appendMessages(sessionId, messages);
      },
    };
    const manager = createEventManager({
      sessions,
      wakeup: createWakeupRecorder().port,
    });
    const session = await base.manager.create("world_publish_race");
    await manager.publish(
      event({ id: "evt_1", sessionId: session.id, coalesceKey: "k" })
    );

    const first = manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    await enteredGate;
    let publishSettled = false;
    const publishing = manager
      .publish(
        event({ id: "evt_2", sessionId: session.id, coalesceKey: "k" })
      )
      .then((result) => {
        publishSettled = true;
        return result;
      });
    await Promise.resolve();
    assert.equal(publishSettled, false);

    release();
    const firstResult = await first;
    const publishResult = await publishing;
    assert.equal(firstResult.observations.length, 1);
    assert.equal(publishResult.accepted, true);

    const second = await manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    assert.equal(second.observations.length, 1);
    assert.deepEqual(
      second.events.map((item) => item.id),
      ["evt_2"]
    );
    assert.equal(
      (await base.manager.getTranscript(session.id)).length,
      2
    );
  } finally {
    await base.cleanup();
  }
});

test("rate windows expire and internal counters stay authoritative", async () => {
  const harness = await setup({
    wakeupRateLimit: { windowMs: 1_000, maxWakeups: 1 },
  });
  try {
    await harness.manager.publish(
      event({ id: "evt_1", sessionId: harness.sessionId })
    );
    const first = await harness.manager.process(
      harness.sessionId,
      context({
        sessionId: harness.sessionId,
        wakeupCountInWindow: 99,
        maxWakeupsInWindow: 99,
      })
    );
    assert.equal(first.wakeup?.started, true);

    await harness.manager.publish(
      event({ id: "evt_2", sessionId: harness.sessionId })
    );
    const second = await harness.manager.process(
      harness.sessionId,
      context({
        sessionId: harness.sessionId,
        wakeupCountInWindow: 0,
        maxWakeupsInWindow: 99,
      })
    );
    assert.equal(second.deferred, true);

    harness.clock.advance(1_001);
    const third = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );
    assert.equal(third.wakeup?.started, true);
    assert.equal(harness.wakeup.calls.length, 2);
  } finally {
    await harness.cleanup();
  }
});

test("observation time follows the manager clock, not context.now", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({ sessionId: harness.sessionId })
    );
    const result = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId, now: 99_999 })
    );
    assert.equal(result.observations[0]?.createdAt, 10_000);
  } finally {
    await harness.cleanup();
  }
});

test("public wakeup requires an active session", async () => {
  const harness = await setup();
  try {
    const suspended = await harness.base.manager.create(
      "world_inactive_wakeup"
    );
    await harness.base.manager.suspend(suspended.id);
    const decision: EventDecision = {
      wakeup: true,
      handling: "fast_wakeup",
      urgency: "high",
      suggestedMode: "fast",
      interruptCurrentRun: false,
      deferred: false,
      eventIds: ["evt_1"],
      reason: "test",
    };
    await assert.rejects(
      harness.manager.wakeup(
        suspended.id,
        [event({ sessionId: suspended.id })],
        decision
      ),
      expectEventError("session_not_active")
    );
  } finally {
    await harness.cleanup();
  }
});

test("session and context mismatches are rejected", async () => {
  const harness = await setup();
  try {
    assert.throws(
      () =>
        createEventManager({
          sessions: { get: harness.base.manager.get } as never,
          wakeup: harness.wakeup.port,
        }),
      expectEventError("invalid_input")
    );

    await assert.rejects(
      harness.manager.process(
        harness.sessionId,
        context({ sessionId: "ses_other" })
      ),
      expectEventError("invalid_input")
    );
    await assert.rejects(
      harness.manager.process(
        harness.sessionId,
        null as never
      ),
      expectEventError("invalid_input")
    );

    const decision: EventDecision = {
      wakeup: true,
      handling: "fast_wakeup",
      urgency: "high",
      suggestedMode: "fast",
      interruptCurrentRun: false,
      deferred: false,
      eventIds: ["evt_missing"],
      reason: "test",
    };
    await assert.rejects(
      harness.manager.wakeup(harness.sessionId, [], decision),
      expectEventError("invalid_input")
    );
    await assert.rejects(
      harness.manager.wakeup(
        harness.sessionId,
        null as never,
        decision
      ),
      expectEventError("invalid_input")
    );
    await assert.rejects(
      harness.manager.wakeup(
        harness.sessionId,
        [{ ...event(), summary: "" }],
        decision
      ),
      expectEventError("invalid_input")
    );
    await assert.rejects(
      harness.manager.wakeup(harness.sessionId, [], {
        wakeup: false,
        handling: "passive",
        urgency: "low",
        interruptCurrentRun: false,
        deferred: false,
        eventIds: [],
        reason: "passive",
      }),
      expectEventError("invalid_input")
    );
    await assert.rejects(
      harness.manager.wakeup(
        harness.sessionId,
        [event({ sessionId: harness.sessionId })],
        {
          wakeup: false,
          handling: "passive",
          urgency: "low",
          interruptCurrentRun: false,
          deferred: false,
          eventIds: ["evt_1"],
          reason: "passive",
        }
      ),
      expectEventError("invalid_input")
    );

    const existingDecision: EventDecision = {
      ...decision,
      eventIds: ["evt_1"],
    };
    await assert.rejects(
      harness.manager.wakeup(
        harness.sessionId,
        [event({ sessionId: "ses_2" })],
        existingDecision
      ),
      expectEventError("invalid_input")
    );
  } finally {
    await harness.cleanup();
  }
});

test("trigger helpers reject decisions without events", () => {
  const passive: EventDecision = {
    wakeup: false,
    handling: "passive",
    urgency: "low",
    interruptCurrentRun: false,
    deferred: false,
    eventIds: [],
    reason: "passive",
  };
  assert.throws(
    () => buildGameEventTrigger([], passive, "ses_1"),
    expectEventError("invalid_input")
  );
  assert.throws(
    () => buildEventContextQuery([], passive, "ses_1"),
    expectEventError("invalid_input")
  );
});

test("public wakeup forwards its abort signal", async () => {
  const harness = await setup();
  try {
    const controller = new AbortController();
    const decision: EventDecision = {
      wakeup: true,
      handling: "fast_wakeup",
      urgency: "high",
      suggestedMode: "fast",
      interruptCurrentRun: false,
      deferred: false,
      eventIds: ["evt_1"],
      reason: "test",
    };
    const result = await harness.manager.wakeup(
      harness.sessionId,
      [event({ sessionId: harness.sessionId })],
      decision,
      controller.signal
    );
    assert.equal(result.started, true);
    assert.equal(harness.wakeup.calls.length, 1);
    assert.equal(
      harness.wakeup.calls[0]?.signal,
      controller.signal
    );
  } finally {
    await harness.cleanup();
  }
});

test("wakeup results are normalized to an explicit failure", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_result_shape");
    const decision: EventDecision = {
      wakeup: true,
      handling: "fast_wakeup",
      urgency: "high",
      suggestedMode: "fast",
      interruptCurrentRun: false,
      deferred: false,
      eventIds: ["evt_1"],
      reason: "test",
    };
    const events = [event({ sessionId: session.id })];

    const noReason = createEventManager({
      sessions: base.manager,
      wakeup: {
        async wake() {
          return { sessionId: session.id, started: false };
        },
      },
    });
    const noReasonResult = await noReason.wakeup(
      session.id,
      events,
      decision
    );
    assert.deepEqual(noReasonResult, {
      sessionId: session.id,
      started: false,
      reason: "wakeup port did not start the turn",
    });

    const emptyReason = createEventManager({
      sessions: base.manager,
      wakeup: {
        async wake() {
          return {
            sessionId: session.id,
            started: false,
            reason: "",
          };
        },
      },
    });
    assert.equal(
      (
        await emptyReason.wakeup(session.id, events, decision)
      ).reason,
      "wakeup port did not start the turn"
    );

    const withReason = createEventManager({
      sessions: base.manager,
      wakeup: {
        async wake() {
          return {
            sessionId: session.id,
            started: false,
            reason: "controller busy",
          };
        },
      },
    });
    assert.equal(
      (await withReason.wakeup(session.id, events, decision))
        .reason,
      "controller busy"
    );

    const foreign = createEventManager({
      sessions: base.manager,
      wakeup: {
        async wake() {
          return { sessionId: "ses_other", started: true };
        },
      },
    });
    const foreignResult = await foreign.wakeup(
      session.id,
      events,
      decision
    );
    assert.deepEqual(foreignResult, {
      sessionId: session.id,
      started: false,
      reason: "wakeup port returned an invalid result",
    });

    const badStarted = createEventManager({
      sessions: base.manager,
      wakeup: {
        async wake() {
          return { sessionId: session.id, started: 1 as never };
        },
      },
    });
    assert.deepEqual(
      await badStarted.wakeup(session.id, events, decision),
      {
        sessionId: session.id,
        started: false,
        reason: "wakeup port returned an invalid result",
      }
    );
  } finally {
    await base.cleanup();
  }
});

test("public wakeup converts port failures into an explicit result", async () => {
  const base = await createInMemoryHarness();
  try {
    const manager = createEventManager({
      sessions: base.manager,
      wakeup: createWakeupRecorder(async () => {
        throw new Error("unavailable");
      }).port,
    });
    const session = await base.manager.create("world_public_wakeup");
    const decision: EventDecision = {
      wakeup: true,
      handling: "fast_wakeup",
      urgency: "high",
      suggestedMode: "fast",
      interruptCurrentRun: false,
      deferred: false,
      eventIds: ["evt_1"],
      reason: "test",
    };
    const result = await manager.wakeup(
      session.id,
      [event({ sessionId: session.id })],
      decision
    );
    assert.equal(result.started, false);
    assert.equal(result.reason, "unavailable");
  } finally {
    await base.cleanup();
  }
});

test("wakeup requests carry a stable delivery key", async () => {
  const harness = await setup();
  try {
    await harness.manager.publish(
      event({ sessionId: harness.sessionId, id: "evt_delivery" })
    );
    const result = await harness.manager.process(
      harness.sessionId,
      context({ sessionId: harness.sessionId })
    );

    assert.equal(result.wakeup?.started, true);
    assert.equal(harness.wakeup.calls.length, 1);
    assert.equal(
      harness.wakeup.calls[0].deliveryKey,
      "evt_delivery"
    );
  } finally {
    await harness.cleanup();
  }
});

test("deterministic observation ids tolerate an appended batch", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_append_once");
    const wakeup = createWakeupRecorder();
    let appendCalls = 0;
    const manager = createEventManager({
      sessions: {
        get: base.manager.get,
        async appendMessages() {
          appendCalls += 1;
          throw new SessionError(
            "duplicate_message",
            "messages[0] duplicates message id"
          );
        },
      },
      wakeup: wakeup.port,
      generateObservationId: (item) => `msg_obs_${item.id}`,
    });
    await manager.publish(
      event({ sessionId: session.id, id: "evt_append_once", urgency: "high" })
    );

    const result = await manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    assert.equal(appendCalls, 1);
    assert.equal(result.consumed, true);
    assert.deepEqual(
      result.observations.map((message) => message.id),
      ["msg_obs_evt_append_once"]
    );
    assert.deepEqual(
      result.wakeup,
      {
        sessionId: session.id,
        started: true,
        turnId: "turn_1",
        runId: "run_1",
      }
    );
    assert.equal((await manager.consume(session.id)).length, 0);
  } finally {
    await base.cleanup();
  }
});

test("a duplicate observation without deterministic ids is a failure", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_duplicate_observation");
    const wakeup = createWakeupRecorder();
    const manager = createEventManager({
      sessions: {
        get: base.manager.get,
        async appendMessages() {
          throw new SessionError(
            "duplicate_message",
            "messages[0] duplicates message id"
          );
        },
      },
      wakeup: wakeup.port,
    });
    await manager.publish(
      event({ sessionId: session.id, id: "evt_duplicate", urgency: "high" })
    );

    await assert.rejects(
      manager.process(session.id, context({ sessionId: session.id })),
      expectEventError("observation_failed")
    );
    assert.equal(wakeup.calls.length, 0);
    assert.equal((await manager.consume(session.id)).length, 1);
  } finally {
    await base.cleanup();
  }
});

test("deterministic observation ids append only missing observations", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_partial_append");
    const wakeup = createWakeupRecorder();
    const appended: string[] = [];
    const manager = createEventManager({
      sessions: {
        get: base.manager.get,
        async appendMessages(_sessionId, messages) {
          const id = messages[0]?.id ?? "";
          if (id === "msg_obs_evt_a") {
            throw new SessionError(
              "duplicate_message",
              "messages[0] duplicates message id"
            );
          }
          appended.push(id);
          return {
            firstSequence: 1,
            lastSequence: 1,
            version: 1,
          };
        },
      },
      wakeup: wakeup.port,
      generateObservationId: (item) => `msg_obs_${item.id}`,
    });
    await manager.publish(
      event({ sessionId: session.id, id: "evt_a", urgency: "high" })
    );
    await manager.publish(
      event({ sessionId: session.id, id: "evt_b", urgency: "high" })
    );

    const result = await manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    assert.equal(result.consumed, true);
    assert.deepEqual(
      result.observations.map((message) => message.id),
      ["msg_obs_evt_a", "msg_obs_evt_b"]
    );
    assert.deepEqual(appended, ["msg_obs_evt_b"]);
    assert.equal(wakeup.calls.length, 1);
    assert.equal((await manager.consume(session.id)).length, 0);
  } finally {
    await base.cleanup();
  }
});

test("deterministic observation ids batch-append in a single call when no duplicates occur", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_batched_append");
    const wakeup = createWakeupRecorder();
    const batchSizes: number[] = [];
    const manager = createEventManager({
      sessions: {
        get: base.manager.get,
        async appendMessages(sessionId, messages) {
          batchSizes.push(messages.length);
          return base.manager.appendMessages(sessionId, messages);
        },
      },
      wakeup: wakeup.port,
      generateObservationId: (item) => `msg_obs_${item.id}`,
    });
    await manager.publish(
      event({ sessionId: session.id, id: "evt_1", urgency: "low" })
    );
    await manager.publish(
      event({
        sessionId: session.id,
        id: "evt_2",
        urgency: "low",
        type: "visibility_changed",
      })
    );
    await manager.publish(
      event({ sessionId: session.id, id: "evt_3", urgency: "high" })
    );

    const result = await manager.process(
      session.id,
      context({ sessionId: session.id })
    );
    assert.equal(result.consumed, true);
    assert.equal(result.observations.length, 3);
    assert.deepEqual(batchSizes, [3]);
    assert.equal(wakeup.calls.length, 1);
  } finally {
    await base.cleanup();
  }
});

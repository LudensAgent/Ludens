import assert from "node:assert/strict";
import test from "node:test";

import { EventError } from "@ludens/core/events/errors.ts";
import type {
  EventDecision,
  MindEvent,
} from "@ludens/core/events/types.ts";
import {
  createSessionWakeupPort,
  type SessionWakeupStartInput,
  type WakeupDeliveryRecord,
  type WakeupRequest,
} from "@ludens/core/events/wakeup.ts";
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

function decision(
  overrides: Partial<EventDecision> = {}
): EventDecision {
  return {
    wakeup: true,
    handling: "fast_wakeup",
    urgency: "high",
    suggestedMode: "fast",
    interruptCurrentRun: false,
    deferred: false,
    eventIds: ["evt_1"],
    reason: "wake on event",
    ...overrides,
  };
}

function request(
  overrides: Partial<WakeupRequest> = {}
): WakeupRequest {
  return {
    sessionId: "ses_1",
    events: [event()],
    decision: decision(),
    trigger: {
      type: "game_event",
      event: "entity_spotted",
      payload: { eventIds: ["evt_1"] },
    },
    ...overrides,
  };
}

function expectInvalidInput(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof EventError);
    assert.equal(error.code, "invalid_input");
    return true;
  });
}

test("the reference port creates a Turn in the existing Session", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_wakeup_port");
    const calls: SessionWakeupStartInput[] = [];
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn(input) {
        calls.push(input);
        return { started: true, runId: "run_1" };
      },
    });

    const signal = new AbortController().signal;
    const result = await port.wake(
      request({
        sessionId: session.id,
        deliveryKey: "execnotice_1",
        contextRetrievalPlan: { sources: ["memory"] },
        signal,
      })
    );

    assert.equal(result.started, true);
    assert.equal(result.sessionId, session.id);
    assert.equal(result.turnId, "turn_1");
    assert.equal(result.runId, "run_1");
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.contextRetrievalPlan, {
      sources: ["memory"],
    });
    assert.equal(calls[0]?.signal, signal);
    assert.equal(calls[0]?.deliveryKey, "execnotice_1");
    assert.equal(calls[0]?.turn.trigger.type, "game_event");
    assert.equal(calls[0]?.decision.eventIds[0], "evt_1");
    assert.equal(
      (await base.manager.getTranscript(session.id)).length,
      0
    );
    const turns = await base.storage.read((stores) =>
      stores.sessions.listTurns(session.id)
    );
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.status, "queued");
    assert.deepEqual(
      await base.storage.read((stores) =>
        stores.sessions.listRuns(session.id)
      ),
      []
    );
    assert.equal(
      (await base.manager.getByWorldSession("world_wakeup_port"))?.id,
      session.id
    );
  } finally {
    await base.cleanup();
  }
});

test("a successful start may omit a run id", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_no_run_id");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn() {
        return { started: true, runId: "" };
      },
    });
    const result = await port.wake(
      request({ sessionId: session.id })
    );
    assert.equal(result.started, true);
    assert.equal("runId" in result, false);
  } finally {
    await base.cleanup();
  }
});

test("a failed start marks the Turn failed and returns the reason", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_start_failure");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn() {
        return { started: false, reason: "no run capacity" };
      },
    });

    const result = await port.wake(
      request({ sessionId: session.id })
    );
    assert.equal(result.started, false);
    assert.equal(result.turnId, "turn_1");
    assert.equal(result.reason, "no run capacity");

    const turns = await base.storage.read((stores) =>
      stores.sessions.listTurns(session.id)
    );
    assert.equal(turns[0]?.status, "failed");
    assert.equal(turns[0]?.failure?.message, "no run capacity");
  } finally {
    await base.cleanup();
  }
});

test("a failed start without a reason uses a default", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_default_reason");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn() {
        return { started: false };
      },
    });
    const result = await port.wake(
      request({ sessionId: session.id })
    );
    assert.equal(result.started, false);
    assert.equal(result.reason, "turn start failed");
  } finally {
    await base.cleanup();
  }
});

test("a thrown start failure marks the Turn failed", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_start_throw");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn() {
        throw new Error("composition unavailable");
      },
    });

    const result = await port.wake(
      request({ sessionId: session.id })
    );
    assert.equal(result.started, false);
    assert.equal(result.reason, "composition unavailable");
    const turns = await base.storage.read((stores) =>
      stores.sessions.listTurns(session.id)
    );
    assert.equal(turns[0]?.status, "failed");
  } finally {
    await base.cleanup();
  }
});

test("an invalid start result marks the Turn failed", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_start_invalid");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn() {
        return { started: "yes" as never };
      },
    });

    const result = await port.wake(
      request({ sessionId: session.id })
    );
    assert.equal(result.started, false);
    assert.equal(
      result.reason,
      "startTurn returned an invalid result"
    );
  } finally {
    await base.cleanup();
  }
});

test("a failed Turn status update does not hide the start failure", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_status_failure");
    const port = createSessionWakeupPort({
      sessions: {
        createTurn: base.manager.createTurn,
        async updateTurnStatus() {
          throw new Error("session locked");
        },
      },
      async startTurn() {
        return { started: false, reason: "no capacity" };
      },
    });
    const result = await port.wake(
      request({ sessionId: session.id })
    );
    assert.equal(result.started, false);
    assert.equal(result.reason, "no capacity");
  } finally {
    await base.cleanup();
  }
});

test("Turn creation failures create no Turn or Run", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_suspended_turn");
    await base.manager.suspend(session.id);
    let startCalls = 0;
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn() {
        startCalls += 1;
        throw new Error("must not start");
      },
    });
    const result = await port.wake(
      request({ sessionId: session.id })
    );
    assert.equal(result.started, false);
    assert.equal(result.reason !== undefined, true);
    assert.equal("turnId" in result, false);
    assert.equal(startCalls, 0);
    assert.deepEqual(
      await base.storage.read((stores) =>
        stores.sessions.listTurns(session.id)
      ),
      []
    );
    assert.deepEqual(
      await base.storage.read((stores) =>
        stores.sessions.listRuns(session.id)
      ),
      []
    );
  } finally {
    await base.cleanup();
  }
});

test("invalid wakeup requests are rejected", async (t) => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_bad_request");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      async startTurn() {
        return { started: true };
      },
    });

    const cases: Array<{ name: string; input: WakeupRequest }> = [
      {
        name: "empty session id",
        input: request({ sessionId: "" }),
      },
      {
        name: "non-array events",
        input: request({
          sessionId: session.id,
          events: null as never,
        }),
      },
      {
        name: "non-string session id",
        input: request({ sessionId: null as never }),
      },
      {
        name: "null trigger",
        input: request({
          sessionId: session.id,
          trigger: null as never,
        }),
      },
      {
        name: "non-object trigger",
        input: request({
          sessionId: session.id,
          trigger: {} as never,
        }),
      },
      {
        name: "semantically invalid trigger",
        input: request({
          sessionId: session.id,
          trigger: { type: "game_event" } as never,
        }),
      },
      {
        name: "malformed event",
        input: request({
          sessionId: session.id,
          events: [{ ...event(), summary: "" }],
        }),
      },
      {
        name: "passive decision",
        input: request({
          sessionId: session.id,
          decision: decision({
            wakeup: false,
            handling: "passive",
            eventIds: ["evt_1"],
          }),
        }),
      },
      {
        name: "deferred decision",
        input: request({
          sessionId: session.id,
          decision: decision({
            wakeup: false,
            handling: "passive",
            deferred: true,
            eventIds: ["evt_1"],
          }),
        }),
      },
    ];

    for (const { name, input } of cases) {
      await t.test(name, async () => {
        await assert.rejects(
          port.wake(input),
          (error: unknown) => {
            assert.ok(error instanceof EventError);
            assert.equal(error.code, "invalid_input");
            return true;
          }
        );
      });
    }
  } finally {
    await base.cleanup();
  }
});

test("port options are validated", () => {
  expectInvalidInput(() =>
    createSessionWakeupPort(null as never)
  );
  expectInvalidInput(() =>
    createSessionWakeupPort({
      sessions: {} as never,
      startTurn: async () => ({ started: true }),
    })
  );
  expectInvalidInput(() =>
    createSessionWakeupPort({
      sessions: {
        createTurn: async () => ({}) as never,
        updateTurnStatus: async () => ({}) as never,
      },
      startTurn: "start" as never,
    })
  );
});

test("a delivery key reuses the accepted Turn and Run", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_delivery_key");
    const accepted = new Map<string, WakeupDeliveryRecord>();
    const calls: SessionWakeupStartInput[] = [];
    const port = createSessionWakeupPort({
      sessions: base.manager,
      delivery: {
        async find(deliveryKey) {
          return accepted.get(deliveryKey) ?? null;
        },
        async save(deliveryKey, record) {
          accepted.set(deliveryKey, record);
        },
      },
      async startTurn(input) {
        calls.push(input);
        return { started: true, runId: "run_1" };
      },
    });

    const first = await port.wake(
      request({ sessionId: session.id, deliveryKey: "execnotice_1" })
    );
    const second = await port.wake(
      request({ sessionId: session.id, deliveryKey: "execnotice_1" })
    );

    assert.equal(first.started, true);
    assert.equal(second.started, true);
    assert.equal(second.turnId, first.turnId);
    assert.equal(second.runId, "run_1");
    assert.equal(calls.length, 1);
    assert.deepEqual(accepted.get("execnotice_1"), {
      turnId: first.turnId,
      runId: "run_1",
    });
    const turns = await base.storage.read((stores) =>
      stores.sessions.listTurns(session.id)
    );
    assert.equal(turns.length, 1);
  } finally {
    await base.cleanup();
  }
});

test("a delivery store failure is reported without starting a Turn", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_delivery_failure");
    let started = 0;
    const port = createSessionWakeupPort({
      sessions: base.manager,
      delivery: {
        async find() {
          throw new Error("store unavailable");
        },
        async save() {
          // unused
        },
      },
      async startTurn() {
        started += 1;
        return { started: true };
      },
    });

    const result = await port.wake(
      request({ sessionId: session.id, deliveryKey: "execnotice_1" })
    );
    assert.equal(result.started, false);
    assert.equal(result.reason, "store unavailable");
    assert.equal(started, 0);
    assert.deepEqual(
      await base.storage.read((stores) =>
        stores.sessions.listTurns(session.id)
      ),
      []
    );
  } finally {
    await base.cleanup();
  }
});

test("an invalid delivery record is not treated as accepted", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_delivery_invalid");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      delivery: {
        async find() {
          return { turnId: "" };
        },
        async save() {
          // unused
        },
      },
      async startTurn() {
        return { started: true };
      },
    });

    const result = await port.wake(
      request({ sessionId: session.id, deliveryKey: "execnotice_1" })
    );
    assert.equal(result.started, false);
    assert.equal(result.reason, "delivery record is invalid");
  } finally {
    await base.cleanup();
  }
});

test("the delivery store shape is validated", async () => {
  const base = await createInMemoryHarness();
  try {
    assert.throws(
      () =>
        createSessionWakeupPort({
          sessions: base.manager,
          delivery: { find: "nope" } as never,
          async startTurn() {
            return { started: true };
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof EventError);
        assert.equal(error.code, "invalid_input");
        return true;
      }
    );
  } finally {
    await base.cleanup();
  }
});

test("a delivery save failure still reports the started run", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_delivery_save");
    const port = createSessionWakeupPort({
      sessions: base.manager,
      delivery: {
        async find() {
          return null;
        },
        async save() {
          throw new Error("store unavailable");
        },
      },
      async startTurn() {
        return { started: true, runId: "run_1" };
      },
    });

    const result = await port.wake(
      request({ sessionId: session.id, deliveryKey: "execnotice_1" })
    );
    assert.equal(result.started, true);
    assert.equal(result.runId, "run_1");
  } finally {
    await base.cleanup();
  }
});

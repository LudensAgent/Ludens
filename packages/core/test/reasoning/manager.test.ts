import assert from "node:assert/strict";
import test from "node:test";

import { ReasoningError } from "@ludensagent/core/reasoning/errors.ts";
import {
  createReasoningModeManager,
  MAX_MODE_REQUEST_REASON_LENGTH,
} from "@ludensagent/core/reasoning/mode-manager.ts";
import { createInMemoryReasoningRequestStore } from "@ludensagent/core/reasoning/pending-requests.ts";
import type { ModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import type { ModeChangeRecord } from "@ludensagent/core/reasoning/types.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import type { MindSession } from "@ludensagent/core/session/types.ts";
import {
  createIds,
  createInMemoryHarness,
  expectSessionError,
} from "../session/helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "test-provider",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

interface Harness {
  sessions: SessionManager;
  storage: SessionStorage;
  session: MindSession;
  changes: ModeChangeRecord[];
  manager: ReturnType<typeof createReasoningModeManager>;
  clock: { now(): number; advance(ms: number): void };
  cleanup(): Promise<void>;
}

function manualClock(start = 1000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => {
      value += ms;
    },
  };
}

async function createHarness(
  options: {
    policy?: ModePolicy;
    requestRateLimit?: Parameters<
      typeof createReasoningModeManager
    >[0]["requestRateLimit"];
    generateRequestId?: () => string;
  } = {}
): Promise<Harness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_reasoning");
  const clock = manualClock();
  const changes: ModeChangeRecord[] = [];
  let sequence = 0;
  const manager = createReasoningModeManager({
    sessions: base.manager,
    profiles,
    clock: () => clock.now(),
    generateRequestId:
      options.generateRequestId ?? (() => `mreq_${++sequence}`),
    onModeChange: (record) => {
      changes.push(record);
    },
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    ...(options.requestRateLimit === undefined
      ? {}
      : { requestRateLimit: options.requestRateLimit }),
  });
  return {
    sessions: base.manager,
    storage: base.storage,
    session,
    changes,
    manager,
    clock,
    cleanup: base.cleanup,
  };
}

function expectReasoningError(
  promise: Promise<unknown>,
  code: ReasoningError["code"]
): Promise<void> {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ReasoningError);
    assert.equal(error.code, code);
    return true;
  });
}

test("resolves the stored session mode and its profile", async () => {
  const h = await createHarness();
  try {
    assert.equal(await h.manager.getMode(h.session.id), "fast");
    assert.deepEqual(await h.manager.getProfile(h.session.id), profiles.fast);
    assert.deepEqual(
      h.manager.getProfileFor("deliberate"),
      profiles.deliberate
    );

    await h.sessions.setReasoningMode(h.session.id, "deliberate");
    assert.equal(await h.manager.getMode(h.session.id), "deliberate");
    assert.deepEqual(
      await h.manager.getProfile(h.session.id),
      profiles.deliberate
    );

    assert.throws(
      () => h.manager.getProfileFor("turbo" as never),
      (error: unknown) =>
        error instanceof ReasoningError && error.code === "invalid_input"
    );
    await expectReasoningError(
      h.manager.getMode("ses_missing"),
      "session_not_found"
    );
  } finally {
    await h.cleanup();
  }
});

test("evaluate never mutates or switches the session", async () => {
  const h = await createHarness();
  try {
    const before = await h.sessions.get(h.session.id);
    const decision = await h.manager.evaluate({
      currentMode: "fast",
      progressStatus: "stalled",
    });
    assert.equal(decision.changed, true);
    assert.equal(decision.mode, "deliberate");

    const after = await h.sessions.get(h.session.id);
    assert.equal(after?.currentReasoningMode, undefined);
    assert.equal(after?.updatedAt, before?.updatedAt);
    assert.equal(await h.manager.getMode(h.session.id), "fast");
  } finally {
    await h.cleanup();
  }
});

test("evaluate normalizes policy decisions and rejects invalid ones", async () => {
  const h = await createHarness();
  try {
    const decision = await h.manager.evaluate({
      currentMode: "fast",
      progressStatus: "stalled",
    });
    assert.deepEqual(
      {
        mode: decision.mode,
        previousMode: decision.previousMode,
        changed: decision.changed,
        source: decision.source,
      },
      {
        mode: "deliberate",
        previousMode: "fast",
        changed: true,
        source: "policy",
      }
    );

    const invalidPolicies: ModePolicy[] = [
      { evaluate: () => null as never },
      {
        evaluate: () => ({
          mode: "turbo" as never,
          previousMode: "fast",
          changed: false,
          reason: "bad",
          source: "policy",
        }),
      },
      {
        evaluate: () => ({
          mode: "fast",
          previousMode: "fast",
          changed: false,
          reason: "",
          source: "policy",
        }),
      },
      {
        evaluate: () => ({
          mode: "fast",
          previousMode: "fast",
          changed: false,
          reason: "bad",
          source: "sensor" as never,
        }),
      },
      {
        evaluate: () => ({
          mode: "fast",
          previousMode: "fast",
          changed: false,
          reason: "bad",
          source: "policy",
          confidence: 2,
        }),
      },
      {
        evaluate: () => ({
          mode: "fast",
          previousMode: "fast",
          changed: false,
          reason: "bad",
          source: "policy",
          confidence: Number.NaN,
        }),
      },
    ];
    for (const policy of invalidPolicies) {
      const invalid = await createHarness({ policy });
      try {
        await expectReasoningError(
          invalid.manager.evaluate({ currentMode: "fast" }),
          "invalid_input"
        );
      } finally {
        await invalid.cleanup();
      }
    }

    await expectReasoningError(
      h.manager.evaluate({ currentMode: "turbo" } as never),
      "invalid_input"
    );
  } finally {
    await h.cleanup();
  }
});

test("switches the stored mode and audits only real changes", async () => {
  const h = await createHarness();
  try {
    const before = await h.sessions.get(h.session.id);
    const noop = await h.manager.switchMode(h.session.id, "fast", "already fast");
    assert.equal(noop.changed, false);
    assert.equal(noop.source, "manual");
    assert.equal(
      (await h.sessions.get(h.session.id))?.updatedAt,
      before?.updatedAt
    );
    assert.deepEqual(h.changes, []);

    const switched = await h.manager.switchMode(
      h.session.id,
      "deliberate",
      "task needs planning",
      { source: "agent_request", requestId: "mreq_9" }
    );
    assert.deepEqual(
      {
        previousMode: switched.previousMode,
        mode: switched.mode,
        changed: switched.changed,
        reason: switched.reason,
        source: switched.source,
        requestId: switched.requestId,
      },
      {
        previousMode: "fast",
        mode: "deliberate",
        changed: true,
        reason: "task needs planning",
        source: "agent_request",
        requestId: "mreq_9",
      }
    );
    assert.equal(
      (await h.sessions.get(h.session.id))?.currentReasoningMode,
      "deliberate"
    );
    assert.deepEqual(
      await h.storage.read((stores) =>
        stores.sessions.listTurns(h.session.id)
      ),
      []
    );
    assert.deepEqual(
      await h.storage.read((stores) =>
        stores.sessions.listRuns(h.session.id)
      ),
      []
    );
    assert.deepEqual(h.changes, [
      {
        sessionId: h.session.id,
        previousMode: "fast",
        nextMode: "deliberate",
        source: "agent_request",
        reason: "task needs planning",
        changedAt: switched.switchedAt,
        requestId: "mreq_9",
      },
    ]);

    const noSink = createReasoningModeManager({
      sessions: h.sessions,
      profiles,
      clock: () => 5000,
    });
    const longReason = "x".repeat(600);
    const noSinkResult = await noSink.switchMode(
      h.session.id,
      "fast",
      longReason
    );
    assert.equal(noSinkResult.changed, true);
    assert.equal(noSinkResult.reason, longReason);

    await expectReasoningError(
      h.manager.switchMode("ses_missing", "fast", "no session"),
      "session_not_found"
    );
    await expectReasoningError(
      h.manager.switchMode(h.session.id, "fast", ""),
      "invalid_input"
    );
    await expectReasoningError(
      h.manager.switchMode(h.session.id, "turbo" as never, "bad"),
      "invalid_input"
    );
    await expectReasoningError(
      h.manager.switchMode(h.session.id, "fast", "bad source", {
        source: "sensor" as never,
      }),
      "invalid_input"
    );
    await expectReasoningError(
      h.manager.switchMode(h.session.id, "fast", "bad request", {
        requestId: "",
      }),
      "invalid_input"
    );
    await expectReasoningError(
      h.manager.switchMode(
        h.session.id,
        "fast",
        "bad options",
        null as never
      ),
      "invalid_input"
    );
    await expectReasoningError(
      h.manager.switchMode("../escape", "fast", "bad id"),
      "invalid_input"
    );
  } finally {
    await h.cleanup();
  }
});

test("a throwing audit sink does not invert a committed switch", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_audit_failure");
    const syncErrors: Array<{
      error: unknown;
      record: ModeChangeRecord;
    }> = [];
    const manager = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      clock: () => 1000,
      onModeChange: () => {
        throw new Error("logger unavailable");
      },
      onModeChangeError: (error, record) => {
        syncErrors.push({ error, record });
      },
    });

    const result = await manager.switchMode(
      session.id,
      "deliberate",
      "audit failure test"
    );
    assert.equal(result.changed, true);
    assert.equal(result.mode, "deliberate");
    assert.equal(syncErrors.length, 1);
    assert.match(String(syncErrors[0].error), /logger unavailable/);
    assert.deepEqual(
      {
        sessionId: syncErrors[0].record.sessionId,
        previousMode: syncErrors[0].record.previousMode,
        nextMode: syncErrors[0].record.nextMode,
      },
      {
        sessionId: session.id,
        previousMode: "fast",
        nextMode: "deliberate",
      }
    );
    assert.equal(
      (await base.manager.get(session.id))?.currentReasoningMode,
      "deliberate"
    );

    const asyncErrors: unknown[] = [];
    const asyncSink = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      clock: () => 2000,
      onModeChange: async () => {
        throw new Error("async logger unavailable");
      },
      onModeChangeError: (error) => {
        asyncErrors.push(error);
      },
    });
    const asyncResult = await asyncSink.switchMode(
      session.id,
      "fast",
      "async audit failure test"
    );
    assert.equal(asyncResult.changed, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(asyncErrors.length, 1);
    assert.match(String(asyncErrors[0]), /async logger unavailable/);

    const hostileHook = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      clock: () => 3000,
      onModeChange: () => {
        throw new Error("sink");
      },
      onModeChangeError: () => {
        throw new Error("monitor");
      },
    });
    const hostileResult = await hostileHook.switchMode(
      session.id,
      "deliberate",
      "hostile audit hook"
    );
    assert.equal(hostileResult.changed, true);

    const noErrorHook = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      clock: () => 4000,
      onModeChange: () => {
        throw new Error("no error hook");
      },
    });
    const noErrorHookResult = await noErrorHook.switchMode(
      session.id,
      "fast",
      "without error hook"
    );
    assert.equal(noErrorHookResult.changed, true);

    const asyncHostileHook = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      clock: () => 5000,
      onModeChange: () => {
        throw new Error("sink");
      },
      onModeChangeError: async () => {
        throw new Error("async monitor");
      },
    });
    const asyncHostileResult = await asyncHostileHook.switchMode(
      session.id,
      "deliberate",
      "async hostile hook"
    );
    assert.equal(asyncHostileResult.changed, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    await base.cleanup();
  }
});

test("concurrent switches are serialized per session", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_switch_race");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    const slowSessions = {
      ...base.manager,
      get: (sessionId: string) => base.manager.get(sessionId),
      setReasoningMode: async (
        sessionId: string,
        mode: "fast" | "deliberate"
      ) => {
        writes += 1;
        await gate;
        return base.manager.setReasoningMode(sessionId, mode);
      },
    };
    const changes: ModeChangeRecord[] = [];
    const manager = createReasoningModeManager({
      sessions: slowSessions,
      profiles,
      clock: () => 1000,
      onModeChange: (record) => {
        changes.push(record);
      },
    });

    const first = manager.switchMode(session.id, "deliberate", "first");
    const second = manager.switchMode(session.id, "deliberate", "second");
    release();
    const results = await Promise.all([first, second]);
    assert.equal(results[0].changed, true);
    assert.equal(results[1].changed, false);
    assert.equal(writes, 1);
    assert.equal(changes.length, 1);
  } finally {
    await base.cleanup();
  }
});

test("request admission is serialized per session", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_race");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let puts = 0;
    const store = {
      async put() {
        puts += 1;
        await gate;
      },
      async peek() {
        return null;
      },
      async acknowledge() {
        return false;
      },
    };
    const manager = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      pendingStore: store,
      requestRateLimit: { cooldownMs: 1_000 },
      clock: () => 1000,
      generateRequestId: () => `mreq_${puts + 1}`,
    });

    const first = manager.requestMode({
      sessionId: session.id,
      mode: "deliberate",
      reason: "first",
      source: "agent",
    });
    const second = manager.requestMode({
      sessionId: session.id,
      mode: "fast",
      reason: "second",
      source: "agent",
    });
    release();
    assert.equal((await first).requestId, "mreq_1");
    await expectReasoningError(second, "request_rate_limited");
    assert.equal(puts, 1);
  } finally {
    await base.cleanup();
  }
});

test("clearing rate-limit state allows a new request", async () => {
  const h = await createHarness({
    requestRateLimit: { cooldownMs: 1_000 },
  });
  try {
    await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "deliberate",
      reason: "first",
      source: "agent",
    });
    await expectReasoningError(
      h.manager.requestMode({
        sessionId: h.session.id,
        mode: "fast",
        reason: "limited",
        source: "agent",
      }),
      "request_rate_limited"
    );

    const other = await h.sessions.create("world_other");
    await h.manager.requestMode({
      sessionId: other.id,
      mode: "fast",
      reason: "other session",
      source: "agent",
    });
    await expectReasoningError(
      h.manager.requestMode({
        sessionId: other.id,
        mode: "fast",
        reason: "other limited",
        source: "agent",
      }),
      "request_rate_limited"
    );

    const pendingBefore = await h.manager.peekPendingRequest(h.session.id);
    assert.equal(pendingBefore?.id, "mreq_1");
    await h.manager.clearRateLimitState(h.session.id);
    assert.deepEqual(
      await h.manager.peekPendingRequest(h.session.id),
      pendingBefore
    );
    await expectReasoningError(
      h.manager.requestMode({
        sessionId: other.id,
        mode: "fast",
        reason: "other still limited",
        source: "agent",
      }),
      "request_rate_limited"
    );

    const accepted = await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "fast",
      reason: "after clear",
      source: "agent",
    });
    assert.equal(accepted.requestId, "mreq_3");

    await h.manager.clearRateLimitState("ses_unknown");
    await expectReasoningError(
      h.manager.clearRateLimitState("../escape"),
      "invalid_input"
    );
  } finally {
    await h.cleanup();
  }
});

test("pending requests are advisory newest-wins across sources", async () => {
  const h = await createHarness();
  try {
    const runtime = await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "deliberate",
      reason: "runtime suggestion",
      source: "runtime",
    });
    const agent = await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "fast",
      reason: "agent suggestion",
      source: "agent",
    });

    const pending = await h.manager.peekPendingRequest(h.session.id);
    assert.equal(pending?.id, agent.requestId);
    assert.equal(pending?.source, "agent");
    assert.equal(
      await h.manager.acknowledgePendingRequest(
        h.session.id,
        runtime.requestId
      ),
      false
    );
    assert.equal(
      (await h.manager.peekPendingRequest(h.session.id))?.id,
      agent.requestId
    );
  } finally {
    await h.cleanup();
  }
});

test("pending requests are lost across managers while the mode persists", async () => {
  const h = await createHarness();
  try {
    await h.manager.switchMode(
      h.session.id,
      "deliberate",
      "manual override",
      { source: "manual" }
    );
    const request = await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "fast",
      reason: "try a faster pass",
      source: "agent",
    });
    assert.equal(
      (await h.manager.peekPendingRequest(h.session.id))?.id,
      request.requestId
    );

    // A restarted manager constructs a fresh default in-memory store.
    const restarted = createReasoningModeManager({
      sessions: h.sessions,
      profiles,
    });
    assert.equal(
      await restarted.peekPendingRequest(h.session.id),
      null,
      "pending requests do not survive manager recreation with the default in-memory store"
    );
    assert.equal(
      await restarted.getMode(h.session.id),
      "deliberate",
      "the session's current mode remains visible to a new manager"
    );
  } finally {
    await h.cleanup();
  }
});

test("a failed switch does not delete the pending request", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_pending_failure");
    const store = createInMemoryReasoningRequestStore();
    const active = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      pendingStore: store,
      clock: () => 1000,
      generateRequestId: () => "mreq_1",
    });
    await active.requestMode({
      sessionId: session.id,
      mode: "deliberate",
      reason: "keep me",
      source: "agent",
    });

    const freshSessions = createSessionManager({
      storage: base.storage,
      clock: () => 2000,
      generateId: createIds(),
    });
    const fresh = createReasoningModeManager({
      sessions: freshSessions,
      profiles,
      pendingStore: store,
    });
    const pending = await fresh.peekPendingRequest(session.id);
    assert.equal(pending?.id, "mreq_1");
    await expectSessionError(
      fresh.switchMode(session.id, "deliberate", "not loaded"),
      "session_not_loaded"
    );
    assert.deepEqual(await fresh.peekPendingRequest(session.id), pending);
  } finally {
    await base.cleanup();
  }
});

test("records pending requests without switching or creating runs", async () => {
  const h = await createHarness();
  try {
    const first = await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "deliberate",
      reason: "plan the next step",
      source: "agent",
      turnId: "turn_1",
      runId: "run_1",
    });
    assert.deepEqual(first, {
      requestId: "mreq_1",
      sessionId: h.session.id,
      mode: "deliberate",
      requestedAt: 1000,
    });
    assert.equal(await h.manager.getMode(h.session.id), "fast");
    assert.equal(
      (await h.sessions.get(h.session.id))?.currentReasoningMode,
      undefined
    );
    assert.deepEqual(
      await h.sessions.getTranscriptEntries(h.session.id),
      []
    );
    assert.deepEqual(
      await h.storage.read((stores) =>
        stores.sessions.listTurns(h.session.id)
      ),
      []
    );
    assert.deepEqual(
      await h.storage.read((stores) =>
        stores.sessions.listRuns(h.session.id)
      ),
      []
    );
    const activeContext = await h.sessions.getActiveContext(h.session.id);
    assert.equal(activeContext.version, 0);
    assert.deepEqual(activeContext.items, []);

    const pending = await h.manager.peekPendingRequest(h.session.id);
    assert.deepEqual(pending, {
      id: "mreq_1",
      sessionId: h.session.id,
      mode: "deliberate",
      reason: "plan the next step",
      source: "agent",
      scope: "turn",
      turnId: "turn_1",
      runId: "run_1",
      requestedAt: 1000,
    });
    assert.deepEqual(await h.manager.peekPendingRequest(h.session.id), pending);

    assert.equal(
      await h.manager.acknowledgePendingRequest(h.session.id, "mreq_other"),
      false
    );
    assert.deepEqual(await h.manager.peekPendingRequest(h.session.id), pending);
    assert.equal(
      await h.manager.acknowledgePendingRequest(h.session.id, "mreq_1"),
      true
    );
    assert.equal(await h.manager.peekPendingRequest(h.session.id), null);

    const second = await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "fast",
      reason: "use the faster mode",
      source: "runtime",
    });
    const third = await h.manager.requestMode({
      sessionId: h.session.id,
      mode: "deliberate",
      reason: "reconsider",
      source: "agent",
    });
    assert.equal(second.requestId, "mreq_2");
    assert.equal(third.requestId, "mreq_3");
    assert.equal(
      await h.manager.acknowledgePendingRequest(h.session.id, second.requestId),
      false
    );
    assert.equal(
      (await h.manager.peekPendingRequest(h.session.id))?.id,
      third.requestId
    );

    assert.deepEqual(
      await h.sessions.getTranscriptEntries(h.session.id),
      []
    );
  } finally {
    await h.cleanup();
  }
});

test("pending request store returns copies and preserves newer requests", async () => {
  const store = createInMemoryReasoningRequestStore();
  const request = {
    id: "req_1",
    sessionId: "ses_1",
    mode: "deliberate" as const,
    reason: "one",
    source: "agent" as const,
    requestedAt: 1000,
  };
  await store.put(request);
  const peeked = await store.peek("ses_1");
  assert.ok(peeked !== null);
  assert.deepEqual({ ...peeked }, request);
  peeked.mode = "fast";
  peeked.reason = "mutated";
  assert.deepEqual(await store.peek("ses_1"), request);

  await store.put({ ...request, id: "req_2", mode: "fast", reason: "two" });
  assert.equal(await store.acknowledge("ses_1", "req_1"), false);
  assert.equal((await store.peek("ses_1"))?.id, "req_2");
  assert.equal(await store.acknowledge("ses_1", "req_2"), true);
  assert.equal(await store.peek("ses_1"), null);
  assert.equal(await store.acknowledge("ses_1", "req_2"), false);
});

test("rejects malformed mode requests", async () => {
  const h = await createHarness();
  try {
    const cases: Array<{ name: string; input: unknown }> = [
      { name: "non-object", input: null },
      {
        name: "missing session",
        input: {
          sessionId: "ses_missing",
          mode: "fast",
          reason: "x",
          source: "agent",
        },
      },
      {
        name: "invalid mode",
        input: {
          sessionId: h.session.id,
          mode: "turbo",
          reason: "x",
          source: "agent",
        },
      },
      {
        name: "empty reason",
        input: {
          sessionId: h.session.id,
          mode: "fast",
          reason: "",
          source: "agent",
        },
      },
      {
        name: "long reason",
        input: {
          sessionId: h.session.id,
          mode: "fast",
          reason: "x".repeat(MAX_MODE_REQUEST_REASON_LENGTH + 1),
          source: "agent",
        },
      },
      {
        name: "invalid source",
        input: {
          sessionId: h.session.id,
          mode: "fast",
          reason: "x",
          source: "manual",
        },
      },
      {
        name: "invalid scope",
        input: {
          sessionId: h.session.id,
          mode: "fast",
          reason: "x",
          source: "agent",
          scope: "forever",
        },
      },
      {
        name: "empty turn id",
        input: {
          sessionId: h.session.id,
          mode: "fast",
          reason: "x",
          source: "agent",
          turnId: "",
        },
      },
      {
        name: "empty run id",
        input: {
          sessionId: h.session.id,
          mode: "fast",
          reason: "x",
          source: "agent",
          runId: "",
        },
      },
    ];

    for (const testCase of cases) {
      await expectReasoningError(
        h.manager.requestMode(testCase.input as never),
        testCase.name === "missing session"
          ? "session_not_found"
          : "invalid_input"
      );
    }
    const noId = await createHarness({ generateRequestId: () => "" });
    try {
      await expectReasoningError(
        noId.manager.requestMode({
          sessionId: noId.session.id,
          mode: "fast",
          reason: "no id",
          source: "agent",
        }),
        "invalid_input"
      );
    } finally {
      await noId.cleanup();
    }

    await expectReasoningError(
      h.manager.peekPendingRequest(""),
      "invalid_input"
    );
    await expectReasoningError(
      h.manager.acknowledgePendingRequest(h.session.id, ""),
      "invalid_input"
    );
  } finally {
    await h.cleanup();
  }
});

test("request cooldown and window limits do not overwrite pending requests", async () => {
  const cooldown = await createHarness({
    requestRateLimit: { cooldownMs: 1_000 },
  });
  try {
    const first = await cooldown.manager.requestMode({
      sessionId: cooldown.session.id,
      mode: "deliberate",
      reason: "first",
      source: "agent",
    });
    cooldown.clock.advance(500);
    await expectReasoningError(
      cooldown.manager.requestMode({
        sessionId: cooldown.session.id,
        mode: "fast",
        reason: "too soon",
        source: "agent",
      }),
      "request_rate_limited"
    );
    assert.equal(
      (await cooldown.manager.peekPendingRequest(cooldown.session.id))?.id,
      first.requestId
    );

    cooldown.clock.advance(500);
    const second = await cooldown.manager.requestMode({
      sessionId: cooldown.session.id,
      mode: "fast",
      reason: "allowed",
      source: "agent",
    });
    assert.equal(second.requestId, "mreq_2");
  } finally {
    await cooldown.cleanup();
  }

  const window = await createHarness({
    requestRateLimit: { windowMs: 1_000, maxRequests: 2 },
  });
  try {
    const accept = async (reason: string) =>
      window.manager.requestMode({
        sessionId: window.session.id,
        mode: "fast",
        reason,
        source: "agent",
      });
    await accept("one");
    window.clock.advance(100);
    await accept("two");
    window.clock.advance(100);
    await expectReasoningError(accept("three"), "request_rate_limited");
    window.clock.advance(900);
    assert.equal((await accept("four")).requestId, "mreq_3");
  } finally {
    await window.cleanup();
  }
});

test("a failed pending write does not consume the rate limit", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_failure");
    let failOn: number | null = 1;
    let puts = 0;
    let sequence = 0;
    const store = {
      async put() {
        puts += 1;
        if (puts === failOn) {
          failOn = null;
          throw new Error("storage unavailable");
        }
      },
      async peek() {
        return null;
      },
      async acknowledge() {
        return false;
      },
    };
    const manager = createReasoningModeManager({
      sessions: base.manager,
      profiles,
      pendingStore: store,
      requestRateLimit: { windowMs: 1_000, maxRequests: 2 },
      clock: () => 1000,
      generateRequestId: () => `mreq_${++sequence}`,
    });

    const request = (reason: string) =>
      manager.requestMode({
        sessionId: session.id,
        mode: "fast",
        reason,
        source: "agent",
      });

    await assert.rejects(request("first fails"), /storage unavailable/);
    assert.equal((await request("first succeeds")).requestId, "mreq_2");

    failOn = 3;
    await assert.rejects(request("second fails"), /storage unavailable/);
    assert.equal((await request("second succeeds")).requestId, "mreq_4");
    assert.equal(puts, 4);
  } finally {
    await base.cleanup();
  }
});

test("manager initialization validates its dependencies", async () => {
  const base = await createInMemoryHarness();
  try {
    const session = await base.manager.create("world_init");
    const invalidProfiles = {
      fast: profiles.fast,
      deliberate: { ...profiles.deliberate, maxOutputTokens: 1 },
    } as never;
    const invalid: Array<{ name: string; deps: unknown }> = [
      { name: "null dependencies", deps: null },
      {
        name: "missing setReasoningMode",
        deps: { profiles, sessions: { get: base.manager.get } },
      },
      {
        name: "missing profiles",
        deps: { sessions: base.manager },
      },
      {
        name: "policy without evaluate",
        deps: { sessions: base.manager, profiles, policy: {} },
      },
      {
        name: "incomplete pending store",
        deps: { sessions: base.manager, profiles, pendingStore: {} },
      },
      {
        name: "non-function audit hook",
        deps: { sessions: base.manager, profiles, onModeChange: "log" },
      },
      {
        name: "non-function audit error hook",
        deps: {
          sessions: base.manager,
          profiles,
          onModeChangeError: "alert",
        },
      },
      {
        name: "null rate limit",
        deps: { sessions: base.manager, profiles, requestRateLimit: null },
      },
      {
        name: "negative cooldown",
        deps: {
          sessions: base.manager,
          profiles,
          requestRateLimit: { cooldownMs: -1 },
        },
      },
      {
        name: "window without max",
        deps: {
          sessions: base.manager,
          profiles,
          requestRateLimit: { windowMs: 1_000 },
        },
      },
      {
        name: "max without window",
        deps: {
          sessions: base.manager,
          profiles,
          requestRateLimit: { maxRequests: 1 },
        },
      },
      {
        name: "zero window and max",
        deps: {
          sessions: base.manager,
          profiles,
          requestRateLimit: { windowMs: 0, maxRequests: 0 },
        },
      },
      {
        name: "non-function clock",
        deps: { sessions: base.manager, profiles, clock: "now" },
      },
      {
        name: "non-function id generator",
        deps: {
          sessions: base.manager,
          profiles,
          generateRequestId: "id",
        },
      },
      {
        name: "invalid profiles",
        deps: { sessions: base.manager, profiles: invalidProfiles },
      },
    ];
    for (const testCase of invalid) {
      assert.throws(
        () => createReasoningModeManager(testCase.deps as never),
        (error: unknown) =>
          error instanceof ReasoningError && error.code === "invalid_input",
        testCase.name
      );
    }
    const manager = createReasoningModeManager({
      sessions: base.manager,
      profiles,
    });
    assert.equal(await manager.getMode(session.id), "fast");
    const recorded = await manager.requestMode({
      sessionId: session.id,
      mode: "fast",
      reason: "default clock and id",
      source: "agent",
    });
    assert.match(recorded.requestId, /^mreq_/);
    assert.ok(recorded.requestedAt > 0);
    const pending = await manager.peekPendingRequest(session.id);
    assert.equal(pending?.id, recorded.requestId);
    assert.equal(
      await manager.acknowledgePendingRequest(session.id, recorded.requestId),
      true
    );
  } finally {
    await base.cleanup();
  }
});

test("switchMode requires the session to be restored in this manager", async () => {
  const h = await createHarness();
  try {
    const freshSessions = createSessionManager({
      storage: h.storage,
      clock: () => 5000,
      generateId: createIds(),
    });
    const fresh = createReasoningModeManager({
      sessions: freshSessions,
      profiles,
    });
    assert.equal(await fresh.getMode(h.session.id), "fast");
    await expectSessionError(
      fresh.switchMode(h.session.id, "deliberate", "needs restore"),
      "session_not_loaded"
    );
  } finally {
    await h.cleanup();
  }
});

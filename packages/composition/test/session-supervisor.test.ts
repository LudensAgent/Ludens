import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createAdapterCatalog,
  createAdmissionGate,
  createPackageLifecycle,
  createPackageStateStore,
  type GameAdapterHost,
  type GameAdapterModule,
} from "@ludensagent/composition";
import { createSessionDriver } from "@ludensagent/composition/driver";
import {
  createProfileStore,
  createSessionSpecStore,
  validateSessionSpec,
  type PersistedSessionSpec,
  type SessionSpec,
} from "@ludensagent/composition/profiles";
import {
  createSessionService,
  SessionServiceError,
} from "@ludensagent/composition/session-service";
import {
  createSessionStateStore,
  type SessionStateRecord,
} from "@ludensagent/composition/session-state";
import {
  createSessionSupervisor,
  isNonRetryableSupervisionError,
  type SessionSupervisionEvent,
  type SupervisorDriverPort,
  type SupervisorServicePort,
  type SupervisorTimer,
} from "@ludensagent/composition/session-supervisor";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { createWakeupStore } from "@ludensagent/composition/wakeups";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";

interface ScheduledTask {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

function createFakeTimer(initialNow = 10_000): {
  readonly clock: () => number;
  readonly timer: SupervisorTimer;
  advance(ms: number): Promise<void>;
  pendingCount(): number;
} {
  let now = initialNow;
  let nextId = 1;
  const tasks: ScheduledTask[] = [];
  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };
  return {
    clock: () => now,
    timer: {
      schedule(delayMs, callback) {
        const task: ScheduledTask = {
          id: nextId++,
          dueAt: now + Math.max(0, delayMs),
          callback,
          cancelled: false,
        };
        tasks.push(task);
        return () => {
          task.cancelled = true;
        };
      },
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = tasks
          .filter((task) => !task.cancelled && task.dueAt <= target)
          .sort((a, b) => a.dueAt - b.dueAt || a.id - b.id)[0];
        if (next === undefined) {
          break;
        }
        next.cancelled = true;
        now = next.dueAt;
        next.callback();
        await flushMicrotasks();
      }
      now = target;
      await flushMicrotasks();
    },
    pendingCount: () => tasks.filter((task) => !task.cancelled).length,
  };
}

function baseSpec(
  overrides: Partial<SessionSpec> = {}
): SessionSpec {
  return {
    sessionKey: "s1",
    profileId: "alpha",
    profileRevision: 1,
    packageId: "ludens.gridworld",
    connection: { seed: 1 },
    worldKey: "world-1",
    limits: {},
    grants: { allowedNamespaces: ["gridworld"] },
    driver: { idleHeartbeatSeconds: 0 },
    ...overrides,
  };
}

function persistedSpecOf(spec: SessionSpec): PersistedSessionSpec {
  return {
    ...spec,
    memoryPartition: {
      kind: "world",
      profileId: spec.profileId,
      worldKey: spec.worldKey,
    },
    createdAt: "2026-11-24T00:00:00.000Z",
    revision: 1,
  };
}

function makeState(
  overrides: Partial<SessionStateRecord> = {}
): SessionStateRecord {
  return {
    sessionKey: "s1",
    phase: "running",
    coreSessionId: "ses_1",
    profileId: "alpha",
    profileRevision: 1,
    packageId: "ludens.gridworld",
    worldKey: "world-1",
    memoryPartition: {
      kind: "world",
      profileId: "alpha",
      worldKey: "world-1",
    },
    world: {
      worldKey: "world-1",
      worldId: "world-1",
      generation: "default",
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    lastObservedAt: 1_000,
    pausedIntervals: [],
    offlineIntervals: [],
    briefDelivered: true,
    ...overrides,
  };
}

describe("SessionSupervisionConfig validation", () => {
  it("accepts valid supervision specs and rejects invalid values", () => {
    const valid = validateSessionSpec(
      baseSpec({
        supervision: {
          enabled: true,
          healthCheckIntervalSeconds: 5,
          initialBackoffSeconds: 2,
          maxBackoffSeconds: 60,
          maxAttempts: 5,
          stableResetSeconds: 30,
          restartOnDriverLimit: true,
        },
      })
    );
    assert.deepEqual(valid.supervision, {
      enabled: true,
      healthCheckIntervalSeconds: 5,
      initialBackoffSeconds: 2,
      maxBackoffSeconds: 60,
      maxAttempts: 5,
      stableResetSeconds: 30,
      restartOnDriverLimit: true,
    });

    const unlimited = validateSessionSpec(
      baseSpec({ supervision: { enabled: true, maxAttempts: 0 } })
    );
    assert.equal(unlimited.supervision?.maxAttempts, 0);

    const invalidCases: Array<{ name: string; supervision: unknown }> = [
      { name: "non-object", supervision: true },
      { name: "unknown key", supervision: { enabled: true, extra: 1 } },
      { name: "missing enabled", supervision: {} },
      { name: "health interval too small", supervision: { enabled: true, healthCheckIntervalSeconds: 1 } },
      { name: "initial backoff > max backoff", supervision: { enabled: true, initialBackoffSeconds: 30, maxBackoffSeconds: 10 } },
      { name: "maxAttempts negative", supervision: { enabled: true, maxAttempts: -1 } },
      { name: "maxAttempts > 100", supervision: { enabled: true, maxAttempts: 101 } },
      { name: "stableResetSeconds too small", supervision: { enabled: true, stableResetSeconds: 5 } },
      { name: "restartOnDriverLimit non-boolean", supervision: { enabled: true, restartOnDriverLimit: "yes" } },
    ];
    for (const entry of invalidCases) {
      assert.throws(
        () =>
          validateSessionSpec({
            ...baseSpec(),
            supervision: entry.supervision,
          }),
        entry.name
      );
    }
  });
});

describe("SessionSupervisor state machine", () => {
  it("detects adapter disconnect, executes Stage 1 in-place reconnect, and resets after stable period", async () => {
    const fake = createFakeTimer(10_000);
    let record = makeState({ phase: "running" });
    let healthState: "ready" | "disconnected" | "failed" = "ready";
    let reconnectCalls = 0;
    let driverStarts = 0;
    let driverStops = 0;
    const events: SessionSupervisionEvent[] = [];
    const stateChanges: string[] = [];

    const spec = persistedSpecOf(
      baseSpec({
        supervision: {
          enabled: true,
          healthCheckIntervalSeconds: 5,
          initialBackoffSeconds: 3,
          maxBackoffSeconds: 30,
          maxAttempts: 3,
          stableResetSeconds: 20,
        },
      })
    );

    const service: SupervisorServicePort = {
      get: async () => record,
      spec: async () => spec,
      checkHealth: async () => {
        if (record.phase === "running" && healthState !== "ready") {
          record = { ...record, phase: "degraded" };
        }
        return record;
      },
      adapterHealth: () => ({ state: healthState, since: fake.clock() }),
      canReconnect: () => true,
      reconnect: async () => {
        reconnectCalls += 1;
        healthState = "ready";
        record = { ...record, phase: "running", lastError: undefined };
        return record;
      },
      restartFromError: async () => {
        throw new Error("should not reach Stage 2 when Stage 1 succeeds");
      },
    };

    const driver: SupervisorDriverPort = {
      start: async () => {
        driverStarts += 1;
      },
      stop: async () => {
        driverStops += 1;
      },
      status: () => ({
        active: true,
        limited: false,
        lastRunEndedAt: null,
        pendingMissedWakeups: 0,
        runsThisWindow: 0,
        lastError: null,
      }),
    };

    const supervisor = createSessionSupervisor({
      service,
      driver,
      serialize: (_key, fn) => fn(),
      onSessionState: (_state, change) => {
        stateChanges.push(change);
      },
      onEvent: (event) => events.push(event),
      clock: fake.clock,
      timer: fake.timer,
    });

    await supervisor.arm("s1");
    assert.equal(supervisor.status("s1")?.state, "monitoring");

    healthState = "disconnected";
    await fake.advance(5_000);
    assert.equal(record.phase, "degraded");
    assert.equal(supervisor.status("s1")?.state, "backoff");
    assert.equal(supervisor.status("s1")?.attempt, 1);

    await fake.advance(3_000);
    assert.equal(reconnectCalls, 1);
    assert.equal(driverStops, 1);
    assert.equal(driverStarts, 1);
    assert.equal(record.phase, "running");
    assert.equal(supervisor.status("s1")?.state, "monitoring");
    assert.equal(supervisor.status("s1")?.totalRecoveries, 1);
    assert.equal(supervisor.status("s1")?.attempt, 1);
    assert.deepEqual(stateChanges, ["health", "auto_reconnect"]);

    await fake.advance(20_000);
    assert.equal(supervisor.status("s1")?.attempt, 0);
    assert.ok(events.some((e) => e.event === "stable_reset"));

    await supervisor.close();
  });

  it("falls back to Stage 2 rebuild and Stage 3 cold start, and respects backoff & maxAttempts", async () => {
    const fake = createFakeTimer(20_000);
    let record = makeState({ phase: "failed", coreSessionId: "ses_1", lastError: "socket closed" });
    const restartCalls: Array<boolean | undefined> = [];
    let liveAttached = 0;
    const events: SessionSupervisionEvent[] = [];

    const spec = persistedSpecOf(
      baseSpec({
        supervision: {
          enabled: true,
          initialBackoffSeconds: 2,
          maxBackoffSeconds: 8,
          maxAttempts: 3,
        },
      })
    );

    const service: SupervisorServicePort = {
      get: async () => record,
      spec: async () => spec,
      checkHealth: async () => record,
      adapterHealth: () => ({ state: "failed", since: fake.clock(), detail: "crash" }),
      canReconnect: () => false,
      reconnect: async () => {
        throw new Error("unsupported");
      },
      restartFromError: async (_key, opts) => {
        restartCalls.push(opts?.preserveCoreSession);
        if (restartCalls.length === 1) {
          throw Object.assign(new Error("core session ses_1 not found"), {
            code: "session_not_found",
          });
        }
        if (restartCalls.length === 2) {
          // Stage 3 fallback succeeds!
          record = { ...record, phase: "running", coreSessionId: "ses_2", lastError: undefined };
          return record;
        }
        throw new Error("ECONNREFUSED");
      },
    };

    const driver: SupervisorDriverPort = {
      start: async () => undefined,
      stop: async () => undefined,
      status: () => null,
    };

    const supervisor = createSessionSupervisor({
      service,
      driver,
      serialize: (_key, fn) => fn(),
      onSessionLive: () => {
        liveAttached += 1;
      },
      onEvent: (e) => events.push(e),
      clock: fake.clock,
      timer: fake.timer,
    });

    await supervisor.notifyError("s1", new Error("ECONNREFUSED"));
    assert.equal(supervisor.status("s1")?.state, "backoff");
    assert.equal(supervisor.status("s1")?.attempt, 1);

    // Trigger attempt 1 -> Stage 2 fails with session_not_found -> Stage 3 succeeds.
    await fake.advance(2_000);
    assert.deepEqual(restartCalls, [true, false]);
    assert.equal(liveAttached, 1);
    assert.equal(record.phase, "running");
    assert.equal(supervisor.status("s1")?.totalRecoveries, 1);

    // Now fail again repeatedly until maxAttempts (3) is exhausted.
    record = { ...record, phase: "failed", lastError: "server offline" };
    await fake.advance(5_000); // health check detects failed -> schedules attempt 2 (4s)
    assert.equal(supervisor.status("s1")?.attempt, 2);
    await fake.advance(4_000); // attempt 2 fails -> schedules attempt 3 (8s)
    assert.equal(supervisor.status("s1")?.attempt, 3);
    await fake.advance(8_000); // attempt 3 fails -> exhausted!
    assert.equal(supervisor.status("s1")?.state, "exhausted");
    assert.ok(events.some((e) => e.event === "exhausted"));

    await supervisor.close();
  });

  it("aborts immediately on non-retryable configuration errors without retrying", async () => {
    const fake = createFakeTimer(30_000);
    const events: SessionSupervisionEvent[] = [];
    const spec = persistedSpecOf(
      baseSpec({ supervision: { enabled: true, maxAttempts: 5 } })
    );
    const record = makeState({ phase: "failed" });
    let restartCount = 0;

    const supervisor = createSessionSupervisor({
      service: {
        get: async () => record,
        spec: async () => spec,
        checkHealth: async () => record,
        adapterHealth: () => null,
        canReconnect: () => false,
        reconnect: async () => record,
        restartFromError: async () => {
          restartCount += 1;
          return record;
        },
      },
      driver: {
        start: async () => undefined,
        stop: async () => undefined,
        status: () => null,
      },
      serialize: (_key, fn) => fn(),
      onEvent: (e) => events.push(e),
      clock: fake.clock,
      timer: fake.timer,
    });

    const nonRetryable = new SessionServiceError(
      "connection_invalid",
      "bad host"
    );
    assert.equal(isNonRetryableSupervisionError(nonRetryable), true);

    const packageErrorCases: readonly {
      readonly label: string;
      readonly error: unknown;
      readonly expected: boolean;
    }[] = [
      {
        label: "direct digest_mismatch",
        error: Object.assign(new Error("package activation denied: digest_mismatch"), {
          code: "digest_mismatch",
        }),
        expected: true,
      },
      {
        label: "direct allowlist_denied",
        error: Object.assign(new Error("package activation denied: allowlist_denied"), {
          code: "allowlist_denied",
        }),
        expected: true,
      },
      {
        label: "direct identity_mismatch",
        error: Object.assign(new Error("package activation denied: identity_mismatch"), {
          code: "identity_mismatch",
        }),
        expected: true,
      },
      {
        label: "direct integrity_mismatch",
        error: Object.assign(new Error("package activation denied: integrity_mismatch"), {
          code: "integrity_mismatch",
        }),
        expected: true,
      },
      {
        label: "restore_failed wrapping digest_mismatch cause",
        error: new SessionServiceError(
          "restore_failed",
          "package activation denied: digest_mismatch",
          {
            cause: Object.assign(new Error("digest changed"), {
              code: "digest_mismatch",
            }),
          }
        ),
        expected: true,
      },
      {
        label: "transient restore_failed without non-retryable cause",
        error: new SessionServiceError("restore_failed", "socket hangup", {
          cause: new Error("ECONNRESET"),
        }),
        expected: false,
      },
      {
        label: "cyclic error cause terminates safely",
        error: (() => {
          const err = new Error("cycle") as Error & { cause?: unknown };
          err.cause = err;
          return err;
        })(),
        expected: false,
      },
    ];
    for (const tc of packageErrorCases) {
      assert.equal(
        isNonRetryableSupervisionError(tc.error),
        tc.expected,
        tc.label
      );
    }

    await supervisor.notifyError("s1", nonRetryable);
    assert.equal(supervisor.status("s1")?.state, "exhausted");
    assert.equal(supervisor.status("s1")?.nonRetryable, true);
    assert.equal(fake.pendingCount(), 0);

    await fake.advance(60_000);
    assert.equal(restartCount, 0);
    assert.ok(events.some((e) => e.event === "non_retryable"));
    await supervisor.close();
  });

  it("respects operator stop/pause, passive mode (enabled=false), and restartOnDriverLimit flag", async () => {
    const fake = createFakeTimer(40_000);
    let record = makeState({ phase: "running" });
    let healthState: "ready" | "disconnected" = "ready";
    let driverLimited = true;
    let driverFailureLimited = true;
    let restarts = 0;

    // Case 1: supervision disabled -> detects degraded passively, NEVER restarts.
    let spec = persistedSpecOf(baseSpec({ supervision: { enabled: false } }));
    const service: SupervisorServicePort = {
      get: async () => record,
      spec: async () => spec,
      checkHealth: async () => {
        if (record.phase === "running" && healthState !== "ready") {
          record = { ...record, phase: "degraded" };
        }
        return record;
      },
      adapterHealth: () => ({ state: healthState, since: fake.clock() }),
      canReconnect: () => false,
      reconnect: async () => record,
      restartFromError: async () => {
        restarts += 1;
        record = { ...record, phase: "running" };
        return record;
      },
    };
    const driver: SupervisorDriverPort = {
      start: async () => undefined,
      stop: async () => undefined,
      status: () => ({
        active: true,
        limited: driverLimited,
        failureLimited: driverFailureLimited,
        lastRunEndedAt: null,
        pendingMissedWakeups: 0,
        runsThisWindow: 0,
        lastError: "provider error",
      }),
    };

    const supervisor = createSessionSupervisor({
      service,
      driver,
      serialize: (_key, fn) => fn(),
      clock: fake.clock,
      timer: fake.timer,
    });

    await supervisor.arm("s1");
    healthState = "disconnected";
    await fake.advance(5_000);
    assert.equal(record.phase, "degraded");
    await fake.advance(60_000);
    assert.equal(restarts, 0, "disabled supervision must never auto-restart");

    // Case 2: enabled=true, restartOnDriverLimit=false -> driver limit does NOT restart.
    healthState = "ready";
    record = makeState({ phase: "running" });
    spec = persistedSpecOf(
      baseSpec({
        supervision: {
          enabled: true,
          initialBackoffSeconds: 2,
          restartOnDriverLimit: false,
        },
      })
    );
    await supervisor.arm("s1");
    await fake.advance(30_000);
    assert.equal(restarts, 0, "driver limit should not restart when restartOnDriverLimit is false");

    // Case 3: operator disarm cancels pending backoff timer.
    record = makeState({ phase: "failed" });
    await supervisor.notifyError("s1", new Error("transient"));
    assert.equal(supervisor.status("s1")?.state, "backoff");
    supervisor.disarm("s1");
    assert.equal(supervisor.status("s1")?.state, "idle");
    await fake.advance(60_000);
    assert.equal(restarts, 0, "disarmed session must never restart");

    // Case 4a: hourly quota limit (limited=true, failureLimited=false) MUST NOT restart.
    record = makeState({ phase: "running" });
    driverLimited = true;
    driverFailureLimited = false;
    spec = persistedSpecOf(
      baseSpec({
        supervision: {
          enabled: true,
          healthCheckIntervalSeconds: 5,
          initialBackoffSeconds: 2,
          restartOnDriverLimit: true,
        },
      })
    );
    await supervisor.arm("s1");
    await fake.advance(15_000);
    assert.equal(restarts, 0, "hourly run quota must not trigger supervision restart");

    // Case 4b: consecutive failure limit (failureLimited=true) DOES trigger guarded restart.
    driverFailureLimited = true;
    await fake.advance(5_000);
    assert.equal(supervisor.status("s1")?.state, "backoff");
    await fake.advance(2_000);
    assert.equal(restarts, 1);

    await supervisor.close();
  });

  it("handles self-healing during backoff, precise Stage 3 fallback matching, and close awaiting in-flight recovery", async () => {
    const fake = createFakeTimer(50_000);
    const events: SessionSupervisionEvent[] = [];

    // Subcase A: adapter self-heals to running before backoff expires -> resumes without teardown.
    let record = makeState({ phase: "degraded", coreSessionId: "ses_1" });
    let reconnectCalls = 0;
    let restartCalls: Array<boolean | undefined> = [];
    const spec = persistedSpecOf(
      baseSpec({
        supervision: {
          enabled: true,
          healthCheckIntervalSeconds: 5,
          initialBackoffSeconds: 2,
          maxAttempts: 5,
        },
      })
    );
    let selfHealed = true;
    const supervisorA = createSessionSupervisor({
      service: {
        get: async () => record,
        spec: async () => spec,
        checkHealth: async () => {
          if (selfHealed) {
            record = { ...record, phase: "running", lastError: undefined };
          }
          return record;
        },
        adapterHealth: () => ({ state: selfHealed ? "ready" : "disconnected", since: fake.clock() }),
        canReconnect: () => true,
        reconnect: async () => {
          reconnectCalls += 1;
          return record;
        },
        restartFromError: async (_key, opts) => {
          restartCalls.push(opts?.preserveCoreSession);
          return record;
        },
      },
      driver: {
        start: async () => undefined,
        stop: async () => undefined,
        status: () => null,
      },
      serialize: (_key, fn) => fn(),
      onEvent: (e) => events.push(e),
      clock: fake.clock,
      timer: fake.timer,
    });

    await supervisorA.notifyError("s1", new Error("temporary blip"));
    await fake.advance(2_000);
    assert.equal(reconnectCalls, 0, "self-healed session should not call reconnect()");
    assert.equal(restartCalls.length, 0, "self-healed session should not rebuild");
    assert.equal(supervisorA.status("s1")?.state, "monitoring");
    assert.equal(supervisorA.status("s1")?.totalRecoveries, 1);
    assert.ok(events.some((e) => e.event === "reconnected"));
    await supervisorA.close();

    // Subcase B: transient "core session lock timeout" must NOT fall back to Stage 3,
    // while "core session ses_1 closed" DOES fall back to Stage 3.
    record = makeState({ phase: "failed", coreSessionId: "ses_1" });
    restartCalls = [];
    let releaseInFlight!: () => void;
    let inFlightStarted = false;
    let inFlightFinished = false;
    const supervisorB = createSessionSupervisor({
      service: {
        get: async () => record,
        spec: async () => spec,
        checkHealth: async () => record,
        adapterHealth: () => null,
        canReconnect: () => false,
        reconnect: async () => record,
        restartFromError: async (_key, opts) => {
          restartCalls.push(opts?.preserveCoreSession);
          if (restartCalls.length === 1) {
            throw new Error("core session lock timeout");
          }
          if (restartCalls.length === 2) {
            throw new Error("core session ses_1 closed");
          }
          if (restartCalls.length === 3) {
            inFlightStarted = true;
            await new Promise<void>((resolve) => {
              releaseInFlight = resolve;
            });
            inFlightFinished = true;
            record = { ...record, phase: "running", coreSessionId: "ses_2" };
            return record;
          }
          return record;
        },
      },
      driver: {
        start: async () => undefined,
        stop: async () => undefined,
        status: () => null,
      },
      serialize: (_key, fn) => fn(),
      clock: fake.clock,
      timer: fake.timer,
    });

    await supervisorB.notifyError("s1", new Error("transient"));
    await fake.advance(2_000);
    assert.deepEqual(
      restartCalls,
      [true],
      "transient message mentioning 'core session' must not trigger Stage 3 cold reset"
    );
    assert.equal(supervisorB.status("s1")?.state, "backoff");

    // Attempt 2: Stage 2 throws 'core session ses_1 closed' -> enters Stage 3 -> pause in-flight.
    const advancePromise = fake.advance(4_000);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(inFlightStarted, true);
    assert.deepEqual(restartCalls, [true, true, false]);

    // close() must wait for the in-flight recovery task to settle.
    let closeResolved = false;
    const closePromise = supervisorB.close().then(() => {
      closeResolved = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(closeResolved, false, "close() must await in-flight recovery");
    releaseInFlight();
    await Promise.all([advancePromise, closePromise]);
    assert.equal(inFlightFinished, true);
    assert.equal(closeResolved, true);
  });
});

describe("SessionService reconnect and restartFromError integration", { timeout: 30_000 }, () => {
  it("preserves coreSessionId on reconnect and restartFromError while recording offlineIntervals", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-sup-svc-"));
    let now = 100_000;
    const clock = () => {
      now += 1_000;
      return now;
    };
    const hosts: Array<
      GameAdapterHost & {
        disconnect: () => void;
        setKeepDisconnectedOnReconnect: (value: boolean) => void;
      }
    > = [];
    let failNextHost = false;
    const baseModule = createGridworldAdapterModule();
    const wrappedModule: GameAdapterModule = {
      ...baseModule,
      async createHost(input) {
        if (failNextHost) {
          failNextHost = false;
          throw new Error("simulated createHost outage");
        }
        const inner = await baseModule.createHost(input);
        let disconnected = false;
        let keepDisconnectedOnReconnect = false;
        const wrapped: GameAdapterHost & {
          disconnect: () => void;
          setKeepDisconnectedOnReconnect: (value: boolean) => void;
        } = {
          openLease: (binding) => inner.openLease(binding),
          ...(inner.eventSource === undefined ? {} : { eventSource: inner.eventSource }),
          ...(inner.spatialFacts === undefined ? {} : { spatialFacts: inner.spatialFacts }),
          ...(inner.subscribeObservations === undefined
            ? {}
            : { subscribeObservations: (l) => inner.subscribeObservations!(l) }),
          readEnvironmentIdentity: () => inner.readEnvironmentIdentity(),
          readHealth: () =>
            disconnected
              ? { state: "disconnected", since: now, detail: "simulated drop" }
              : inner.readHealth(),
          async reconnect() {
            if (!keepDisconnectedOnReconnect) {
              disconnected = false;
              (inner as unknown as { reconnect?: () => void }).reconnect?.();
            }
          },
          shutdown: () => inner.shutdown(),
          disconnect() {
            disconnected = true;
          },
          setKeepDisconnectedOnReconnect(value: boolean) {
            keepDisconnectedOnReconnect = value;
          },
        };
        hosts.push(wrapped);
        return wrapped;
      },
    };

    const catalog = await createAdapterCatalog([wrappedModule]);
    const stores = await createDeploymentStores({ dataDir, clock });
    const stateStore = createPackageStateStore({
      path: join(dataDir, "deployment", "packages.json"),
    });
    await stateStore.open();
    const gate = createAdmissionGate();
    const lifecycle = createPackageLifecycle({
      catalog,
      stateStore,
      stores,
      providerIdFor: (id) => `${id}:knowledge`,
      gate,
      isPackageInUse: async () => false,
      clock,
    });
    const profiles = createProfileStore({ dataDir, clock });
    const specs = createSessionSpecStore({ dataDir, clock });
    const states = createSessionStateStore({ dataDir });
    const service = createSessionService({
      dataDir,
      stores,
      profiles,
      specs,
      states,
      catalog,
      lifecycle,
      clock,
      worldIdentityFor: ({ worldKey }) => ({
        worldKey,
        worldId: worldKey,
        generation: "gen-1",
      }),
      modelFor: () => ({
        id: "stub",
        async generate() {
          return {
            content: "ok",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            metadata: { providerId: "stub", model: "fast" },
          };
        },
      }),
    });

    try {
      assert.equal(
        (await lifecycle.install("ludens.gridworld", { actorId: "t", source: "t" })).ok,
        true
      );
      assert.equal(
        (await lifecycle.enable("ludens.gridworld", { actorId: "t", source: "t" })).ok,
        true
      );
      await profiles.create({
        profileId: "alpha",
        displayName: "Alpha",
        persona: "Curious.",
        models: {
          provider: { providerId: "stub" },
          fast: "fast",
          deliberate: "deliberate",
        },
        memoryScope: "per_world",
      });
      await service.createSession(
        baseSpec({
          supervision: { enabled: true, initialBackoffSeconds: 2 },
        })
      );
      const started = await service.start("s1");
      assert.equal(started.phase, "running");
      const originalCoreId = started.coreSessionId;
      assert.ok(originalCoreId !== undefined);
      assert.equal(service.canReconnect("s1"), true);

      // Simulate disconnect -> checkHealth -> failed reconnect (still unhealthy)
      // must preserve lastObservedAt, then succeeding reconnect restores running.
      const observedBeforeDisconnect = started.lastObservedAt;
      hosts[0]!.disconnect();
      const degraded = await service.checkHealth("s1");
      assert.equal(degraded.phase, "degraded");
      assert.equal(degraded.lastObservedAt, observedBeforeDisconnect);
      assert.equal(degraded.offlineIntervals.length, 1);
      assert.equal(degraded.offlineIntervals[0]!.to, undefined);

      hosts[0]!.setKeepDisconnectedOnReconnect(true);
      await assert.rejects(
        () => service.reconnect("s1"),
        (error: unknown) =>
          error instanceof SessionServiceError &&
          error.code === "activation_failed"
      );
      const afterFailedReconnect = await service.get("s1");
      assert.equal(afterFailedReconnect?.phase, "degraded");
      assert.equal(
        afterFailedReconnect?.lastObservedAt,
        observedBeforeDisconnect,
        "failed reconnect (non-ready health) must preserve lastObservedAt"
      );
      hosts[0]!.setKeepDisconnectedOnReconnect(false);

      const reconnected = await service.reconnect("s1");
      assert.equal(reconnected.phase, "running");
      assert.equal(reconnected.coreSessionId, originalCoreId);
      assert.ok(reconnected.offlineIntervals[0]!.to !== undefined);
      const reconnectSignals = service.drainSignals("s1");
      assert.ok(
        reconnectSignals.some((s) => s.source === "adapter_health"),
        "expected adapter_reconnected signal"
      );

      // Simulate failed Stage 2 attempt: lastObservedAt must NOT advance on failure.
      hosts[0]!.disconnect();
      const degradedBeforeFail = await service.checkHealth("s1");
      const observedBeforeFail = degradedBeforeFail.lastObservedAt;
      failNextHost = true;
      await assert.rejects(
        () => service.restartFromError("s1", { preserveCoreSession: true }),
        /simulated createHost outage/
      );
      const afterFailedRestart = await service.get("s1");
      assert.equal(afterFailedRestart?.phase, "failed");
      assert.equal(
        afterFailedRestart?.lastObservedAt,
        observedBeforeFail,
        "failed restartFromError must preserve lastObservedAt for accurate offline intervals"
      );

      // Next Stage 2 attempt succeeds and preserves coreSessionId.
      const rebuilt = await service.restartFromError("s1", {
        preserveCoreSession: true,
      });
      assert.equal(rebuilt.phase, "running");
      assert.equal(rebuilt.coreSessionId, originalCoreId);
      assert.equal(hosts.length, 2, "Stage 2 must create a fresh adapter host");
      assert.equal(rebuilt.offlineIntervals.length, 2);
      assert.ok(rebuilt.offlineIntervals[1]!.to !== undefined);
      assert.equal(
        rebuilt.offlineIntervals[1]!.from,
        reconnected.lastObservedAt,
        "offline interval must start at the true lastObservedAt before disconnect"
      );
      const rebuildSignals = service.drainSignals("s1");
      assert.ok(
        rebuildSignals.some(
          (s) => s.source === "session_offline" && s.summary.includes('"gameStateChange":"unknown"')
        ),
        "expected session_not_observing signal with unknown gameStateChange"
      );

      // Operator stop -> restartFromError must reject stopped phase!
      await service.stop("s1");
      await assert.rejects(
        () => service.restartFromError("s1"),
        (error: unknown) =>
          error instanceof SessionServiceError && error.code === "invalid_phase"
      );

      // Editing supervision while stopped works; null is rejected.
      await service.updateSession("s1", {
        supervision: { enabled: false },
      });
      assert.equal((await service.spec("s1"))?.supervision?.enabled, false);
      await assert.rejects(
        () =>
          service.updateSession("s1", {
            supervision: null as unknown as undefined,
          }),
        (error: unknown) =>
          error instanceof SessionServiceError &&
          error.code === "invalid_configuration"
      );
    } finally {
      await service.close();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("SessionDriver distinguishes failureLimited from hourly quota and resets counters on start()", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-drv-flim-"));
    let now = 200_000;
    const clock = () => now;
    let failModel = false;
    const baseModule = createGridworldAdapterModule();
    const catalog = await createAdapterCatalog([baseModule]);
    const stores = await createDeploymentStores({ dataDir, clock });
    const stateStore = createPackageStateStore({
      path: join(dataDir, "deployment", "packages.json"),
    });
    await stateStore.open();
    const gate = createAdmissionGate();
    const lifecycle = createPackageLifecycle({
      catalog,
      stateStore,
      stores,
      providerIdFor: (id) => `${id}:knowledge`,
      gate,
      isPackageInUse: async () => false,
      clock,
    });
    const profiles = createProfileStore({ dataDir, clock });
    const specs = createSessionSpecStore({ dataDir, clock });
    const states = createSessionStateStore({ dataDir });
    const wakeups = createWakeupStore({ dataDir });
    const service = createSessionService({
      dataDir,
      stores,
      profiles,
      specs,
      states,
      catalog,
      lifecycle,
      wakeups,
      clock,
      worldIdentityFor: ({ worldKey }) => ({
        worldKey,
        worldId: worldKey,
        generation: "gen-1",
      }),
      modelFor: () => ({
        id: "stub",
        async generate() {
          if (failModel) {
            throw new Error("provider 503");
          }
          return {
            content: "ok",
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            metadata: { providerId: "stub", model: "fast" },
          };
        },
      }),
    });
    const driver = createSessionDriver({
      service,
      wakeups,
      clock,
      timer: { schedule: () => () => undefined },
    });

    try {
      assert.equal(
        (await lifecycle.install("ludens.gridworld", { actorId: "t", source: "t" })).ok,
        true
      );
      assert.equal(
        (await lifecycle.enable("ludens.gridworld", { actorId: "t", source: "t" })).ok,
        true
      );
      await profiles.create({
        profileId: "alpha",
        displayName: "Alpha",
        persona: "Steady.",
        models: {
          provider: { providerId: "stub" },
          fast: "fast",
          deliberate: "deliberate",
        },
        memoryScope: "per_world",
      });

      // Part 1: hourly quota limit sets limited=true but failureLimited=false.
      await service.createSession(
        baseSpec({
          sessionKey: "s-quota",
          limits: { maxRunsPerHour: 1, maxConsecutiveFailedRuns: 3 },
          driver: { idleHeartbeatSeconds: 1 },
        })
      );
      await service.start("s-quota");
      await driver.start("s-quota", { waitForFirstRun: true });
      now += 5_000;
      await driver.tick("s-quota");
      const quotaStatus = driver.status("s-quota");
      assert.equal(quotaStatus?.limited, true);
      assert.equal(quotaStatus?.failureLimited, false);
      await driver.stop("s-quota");
      await service.stop("s-quota");

      // Part 2: consecutive run failures set failureLimited=true, and driver.start() resets it.
      failModel = true;
      await service.createSession(
        baseSpec({
          sessionKey: "s-fail",
          limits: { maxRunsPerHour: 20, maxConsecutiveFailedRuns: 1 },
          driver: { idleHeartbeatSeconds: 1 },
        })
      );
      await service.start("s-fail");
      await driver.start("s-fail", { waitForFirstRun: true }).catch(() => undefined);
      now += 5_000;
      await driver.tick("s-fail").catch(() => undefined);
      const failStatus = driver.status("s-fail");
      assert.equal(failStatus?.limited, true);
      assert.equal(failStatus?.failureLimited, true);

      // Restarting the driver clears consecutiveFailures/limited/failureLimited.
      await driver.stop("s-fail");
      failModel = false;
      await driver.start("s-fail", { waitForFirstRun: true });
      const resetStatus = driver.status("s-fail");
      assert.equal(resetStatus?.limited, false);
      assert.equal(resetStatus?.failureLimited, false);
      await driver.stop("s-fail");
    } finally {
      await driver.stop("s-quota").catch(() => undefined);
      await driver.stop("s-fail").catch(() => undefined);
      await service.close();
      await stores.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

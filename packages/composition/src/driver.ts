/**
 * Session Driver (F3-T3).
 *
 * The Driver answers exactly one question: should the Agent get a thinking
 * opportunity now? Its inputs are facts (Run state, pending events, open
 * executions, the Agent's own wakeup, adapter health, Session limits). Its
 * outputs are `run(trigger)` or nothing. It never chooses a goal, never calls
 * a Skill, and never edits a standing plan.
 */

import type { ContextSignal } from "@ludens/core/context";
import type { MindRuntimeRunInput } from "@ludens/core/runtime";
import type { SessionService } from "@ludens/composition/session-service";
import {
  DEFAULT_IDLE_HEARTBEAT_SECONDS,
  DEFAULT_MAX_IDLE_HEARTBEAT_SECONDS,
  DEFAULT_SESSION_LIMITS,
} from "@ludens/composition/profiles";
import type {
  ScheduledWakeup,
  WakeupStore,
} from "@ludens/composition/wakeups";

export interface DriverTimer {
  /** Runs `callback` after `delayMs`; returns a cancellation function. */
  schedule(delayMs: number, callback: () => void): () => void;
}

/** Narrow service surface the Driver needs; SessionService satisfies it. */
export type DriverServicePort = Pick<
  SessionService,
  | "get"
  | "spec"
  | "driverPort"
  | "openingRunInput"
  | "markOpeningDelivered"
  | "recordRunFinished"
  | "subscribeReflexTriggers"
  | "adapterHealth"
  | "flushLearning"
>;

export interface SessionDriverOptions {
  readonly service: DriverServicePort;
  readonly wakeups: WakeupStore;
  readonly clock?: () => number;
  readonly timer?: DriverTimer;
}

export interface DriverStatus {
  readonly active: boolean;
  readonly limited: boolean;
  readonly lastRunEndedAt: number | null;
  readonly pendingMissedWakeups: number;
  readonly runsThisWindow: number;
  readonly lastError: string | null;
}

export interface SessionDriver {
  /**
   * Starts the Driver. By default the opening Run is awaited. Callers that
   * need an early start receipt can pass `waitForFirstRun: false`; the first
   * Run then continues in the background after it has started.
   */
  start(
    sessionKey: string,
    options?: { readonly waitForFirstRun?: boolean }
  ): Promise<void>;
  stop(sessionKey: string): Promise<void>;
  /** One deterministic evaluation, used by tests and by the timer. */
  tick(sessionKey: string): Promise<void>;
  /** Wakes a fast Run to report a standing-order result (reflex). */
  notifyReflexResult(sessionKey: string): Promise<void>;
  status(sessionKey: string): DriverStatus | null;
}

interface DriverSession {
  active: boolean;
  limited: boolean;
  cancelTimer?: () => void;
  unsubscribe?: () => void;
  unsubscribeObserver?: () => void;
  unsubscribeReflex?: () => void;
  tickChain: Promise<void> | undefined;
  lastError: string | null;
  consecutiveFailures: number;
  running: Promise<unknown> | undefined;
  lastRunEndedAt: number | null;
  startedAt: number;
  heartbeatIntervalMs: number;
  nextHeartbeatAt: number | null;
  pendingSignals: ContextSignal[];
  pendingExecutions: PendingExecution[];
  seenExecutionIds: Set<string>;
  runTimestamps: number[];
}

/** One terminal L4 execution waiting for the Agent's next thinking turn. */
interface PendingExecution {
  readonly kind:
    | "execution_completed"
    | "execution_failed"
    | "execution_cancelled";
  readonly executionId: string;
  readonly status: string;
  readonly summary: string;
  readonly fact: Readonly<Record<string, unknown>>;
}

const MAX_PENDING_EXECUTIONS = 32;
const MAX_SEEN_EXECUTIONS = 256;

const defaultTimer: DriverTimer = {
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    return () => clearTimeout(handle);
  },
};

function signal(input: {
  readonly sessionKey: string;
  readonly kind: string;
  readonly source: string;
  readonly summary: string;
  readonly createdAt: number;
}): ContextSignal {
  return {
    id: `session:${input.sessionKey}:${input.kind}:${input.createdAt}`,
    kind: "event",
    source: input.source,
    summary: input.summary,
    createdAt: input.createdAt,
  };
}

export function createSessionDriver(
  options: SessionDriverOptions
): SessionDriver {
  const clock = options.clock ?? Date.now;
  const timer = options.timer ?? defaultTimer;
  const sessions = new Map<string, DriverSession>();
  const driverRef: SessionDriver = {
    start: async () => undefined,
    stop: async () => undefined,
    tick: async () => undefined,
    notifyReflexResult: async () => undefined,
    status: () => null,
  };

  const stateFor = (sessionKey: string): DriverSession => {
    const existing = sessions.get(sessionKey);
    if (existing !== undefined) {
      return existing;
    }
    const created: DriverSession = {
      active: false,
      limited: false,
      running: undefined,
      lastRunEndedAt: null,
      startedAt: clock(),
      heartbeatIntervalMs: DEFAULT_IDLE_HEARTBEAT_SECONDS * 1_000,
      nextHeartbeatAt: null,
      pendingSignals: [],
      pendingExecutions: [],
      seenExecutionIds: new Set(),
      runTimestamps: [],
      tickChain: undefined,
      lastError: null,
      consecutiveFailures: 0,
    };
    sessions.set(sessionKey, created);
    return created;
  };

  const pruneRuns = (state: DriverSession, now: number): void => {
    state.runTimestamps = state.runTimestamps.filter(
      (timestamp) => now - timestamp < 3_600_000
    );
  };

  const runOnce = async (
    sessionKey: string,
    input: MindRuntimeRunInput
  ): Promise<string> => {
    const state = stateFor(sessionKey);
    const port = await options.service.driverPort(sessionKey);
    if (port === null) {
      throw new Error(`session ${sessionKey} is not running`);
    }
    const now = clock();
    pruneRuns(state, now);
    state.runTimestamps.push(now);
    const serviceSignals = port.drainSignals();
    const task = (async () => {
      try {
        const result = await port.runtime.run({
          ...input,
          signals: [
            ...(input.signals ?? []),
            ...state.pendingSignals,
            ...serviceSignals,
          ],
        });
        state.pendingSignals.length = 0;
        state.consecutiveFailures =
          result.status === "failed" ? state.consecutiveFailures + 1 : 0;
        state.lastRunEndedAt = clock();
        await options.service.recordRunFinished(sessionKey);
        return result.status;
      } catch (error) {
        state.pendingSignals.push(...serviceSignals);
        throw error;
      }
    })();
    state.running = task;
    try {
      return await task;
    } finally {
      state.running = undefined;
    }
  };

  const canRun = (
    state: DriverSession,
    maxRuns: number,
    maxConsecutiveFailures: number,
    now: number
  ): boolean => {
    pruneRuns(state, now);
    return (
      state.runTimestamps.length < maxRuns &&
      state.consecutiveFailures < maxConsecutiveFailures
    );
  };

  const evaluate = async (sessionKey: string): Promise<void> => {
    const state = stateFor(sessionKey);
    if (!state.active) {
      return;
    }
    const record = await options.service.get(sessionKey);
    if (record === null) {
      return;
    }
    if (record.phase !== "running") {
      return;
    }
    await options.service.flushLearning?.(sessionKey);
    const spec = await options.service.spec(sessionKey);
    const now = clock();
    const maxRuns =
      spec?.limits.maxRunsPerHour ?? DEFAULT_SESSION_LIMITS.maxRunsPerHour;
    const maxConsecutiveFailures =
      spec?.limits.maxConsecutiveFailedRuns ??
      DEFAULT_SESSION_LIMITS.maxConsecutiveFailedRuns;
    const port = await options.service.driverPort(sessionKey);
    if (port === null) {
      return;
    }
    const status = await port.runtime.getSessionStatus(port.sessionId);
    if (status.activeRun !== undefined) {
      return;
    }
    if (!record.briefDelivered) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
        return;
      }
      const opening = await options.service.openingRunInput(sessionKey);
      if (opening !== null) {
        try {
          const runStatus = await runOnce(sessionKey, opening);
          if (runStatus !== "failed") {
            await options.service.markOpeningDelivered(sessionKey);
          }
        } catch (error) {
          state.pendingSignals.push(...(opening.signals ?? []));
          throw error;
        }
        return;
      }
    }

    // A terminal L4 execution is a fact-derived thinking opportunity. It does
    // not choose a goal: the Agent decides what, if anything, to do with it.
    const execution = state.pendingExecutions.shift();
    if (execution !== undefined) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.pendingExecutions.unshift(execution);
        state.limited = true;
        return;
      }
      state.limited = false;
      try {
        await runOnce(sessionKey, {
          trigger:
            execution.kind === "execution_completed"
              ? {
                  type: "execution_completed",
                  externalExecutionId: execution.executionId,
                  result: execution.fact,
                }
              : execution.kind === "execution_failed"
                ? {
                    type: "execution_failed",
                    externalExecutionId: execution.executionId,
                    error: execution.fact,
                  }
                : { type: "scheduled", reason: "execution_cancelled" },
          signals: [
            signal({
              sessionKey,
              kind: execution.kind,
              source: "execution",
              summary: `${execution.executionId} ${execution.status}: ${execution.summary}`,
              createdAt: now,
            }),
          ],
        });
      } catch (error) {
        // Keep the fact for a later bounded attempt; the seen set only
        // suppresses duplicate observer events, not this queue.
        state.pendingExecutions.unshift(execution);
        throw error;
      }
      return;
    }

    const wakeup = await options.wakeups.read(sessionKey);
    if (wakeup !== null && wakeup.at <= now) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
        return;
      }
      state.limited = false;
      // `wakeup.mode` is the Agent's recorded preference; the core default
      // mapping routes it as an Agent suggestion.
      const signals: ContextSignal[] =
        wakeup.note === undefined
          ? []
          : [
              {
                id: `session:${sessionKey}:agent_wakeup:${wakeup.id}`,
                kind: "event",
                source: "agent_self_note",
                summary: wakeup.note,
                createdAt: now,
              },
            ];
      await runOnce(sessionKey, {
        trigger: {
          type: "scheduled",
          reason: "agent_wakeup",
          ...(wakeup.mode === undefined ? {} : { mode: wakeup.mode }),
        },
        signals,
      });
      {
        const current = await options.wakeups.read(sessionKey);
        if (current !== null && current.id === wakeup.id) {
          await options.wakeups.clear(sessionKey);
        }
        const baseSeconds =
          spec?.driver.idleHeartbeatSeconds ??
          DEFAULT_IDLE_HEARTBEAT_SECONDS;
        state.heartbeatIntervalMs = baseSeconds * 1_000;
        state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
      }
      return;
    }

    const pendingEvents = await port.runtime.getPendingEventCount(
      port.sessionId
    );
    const idleSeconds = Math.max(
      0,
      Math.floor((now - (state.lastRunEndedAt ?? state.startedAt)) / 1_000)
    );
    const heartbeatSeconds =
      spec?.driver.idleHeartbeatSeconds ?? DEFAULT_IDLE_HEARTBEAT_SECONDS;
    if (
      heartbeatSeconds <= 0 ||
      wakeup !== null ||
      pendingEvents > 0 ||
      status.openExecutionIds.length > 0 ||
      state.nextHeartbeatAt === null ||
      now < state.nextHeartbeatAt ||
      now - (state.lastRunEndedAt ?? state.startedAt) <
        heartbeatSeconds * 1_000 ||
      !canRun(state, maxRuns, maxConsecutiveFailures, now)
    ) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
      }
      return;
    }
    state.limited = false;
    const health = options.service.adapterHealth(sessionKey);
    const facts = {
      idleSeconds,
      lastRunEndedAt:
        state.lastRunEndedAt === null
          ? null
          : new Date(state.lastRunEndedAt).toISOString(),
      pendingExecutions: 0,
      scheduledWakeup: null,
      adapterHealth: health,
    };
    const runStatus = await runOnce(sessionKey, {
      trigger: { type: "scheduled", reason: "idle_heartbeat" },
      signals: [
        signal({
          sessionKey,
          kind: "idle_heartbeat",
          source: "idle_heartbeat",
          summary: JSON.stringify(facts),
          createdAt: now,
        }),
      ],
    });
    const maxIdleSeconds =
      spec?.driver.maxIdleHeartbeatSeconds ??
      DEFAULT_MAX_IDLE_HEARTBEAT_SECONDS;
    state.heartbeatIntervalMs = Math.min(
      state.heartbeatIntervalMs * 2,
      maxIdleSeconds * 1_000
    );
    state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
  };

  const scheduleNext = async (sessionKey: string): Promise<void> => {
    const state = stateFor(sessionKey);
    state.cancelTimer?.();
    state.cancelTimer = undefined;
    if (!state.active) {
      return;
    }
    const record = await options.service.get(sessionKey);
    if (record === null || record.phase !== "running") {
      state.cancelTimer = timer.schedule(5_000, () => {
        void tick(sessionKey).catch((error: unknown) => {
          state.lastError = error instanceof Error ? error.message : String(error);
        });
      });
      return;
    }
    const spec = await options.service.spec(sessionKey);
    const now = clock();
    if (state.nextHeartbeatAt === null) {
      state.nextHeartbeatAt =
        (state.lastRunEndedAt ?? state.startedAt) +
        (spec?.driver.idleHeartbeatSeconds === 0
          ? Number.POSITIVE_INFINITY
          : (spec?.driver.idleHeartbeatSeconds ??
              DEFAULT_IDLE_HEARTBEAT_SECONDS) * 1_000);
    }
    const wakeup = await options.wakeups.read(sessionKey);
    // A terminal execution that arrived during an active Run should get its
    // own thinking turn soon, not after a full idle heartbeat.
    const executionDue =
      state.pendingExecutions.length > 0 && !state.limited;
    const wakeupAt = wakeup?.at ?? Number.POSITIVE_INFINITY;
    const heartbeatAt = state.nextHeartbeatAt ?? Number.POSITIVE_INFINITY;
    const next = Math.min(wakeupAt, heartbeatAt);
    const delay = executionDue
      ? 250
      : next === Number.POSITIVE_INFINITY
        ? 30_000
        : Math.max(1_000, next - now);
    state.cancelTimer = timer.schedule(delay, () => {
      void tick(sessionKey).catch((error: unknown) => {
        state.lastError = error instanceof Error ? error.message : String(error);
      });
    });
  };

  const runTick = async (sessionKey: string): Promise<void> => {
    try {
      await evaluate(sessionKey);
    } finally {
      await scheduleNext(sessionKey);
    }
  };

  const tick = (sessionKey: string): Promise<void> => {
    const state = stateFor(sessionKey);
    const next = (state.tickChain ?? Promise.resolve()).then(() =>
      runTick(sessionKey)
    );
    state.tickChain = next.catch(() => undefined);
    return next;
  };

  const missedWakeup = async (
    sessionKey: string,
    startedAt: number
  ): Promise<void> => {
    const state = stateFor(sessionKey);
    const wakeup: ScheduledWakeup | null = await options.wakeups.read(sessionKey);
    if (wakeup === null || wakeup.at > startedAt) {
      return;
    }
    await options.wakeups.clear(sessionKey);
    state.pendingSignals.push(
      signal({
        sessionKey,
        kind: "missed_wakeup",
        source: "agent_wakeup",
        summary: JSON.stringify({
          fact: "missed_while_offline",
          scheduledAt: new Date(wakeup.scheduledAt).toISOString(),
          dueAt: new Date(wakeup.at).toISOString(),
          note: wakeup.note ?? null,
        }),
        createdAt: clock(),
      })
    );
  };

  const ingestExecutionEvent = (
    sessionKey: string,
    state: DriverSession,
    event: { readonly kind: string; readonly payload: unknown }
  ): void => {
    const payload =
      typeof event.payload === "object" && event.payload !== null
        ? (event.payload as Record<string, unknown>)
        : {};
    const executionId =
      typeof payload["executionId"] === "string"
        ? payload["executionId"]
        : undefined;
    if (
      executionId === undefined ||
      state.seenExecutionIds.has(executionId)
    ) {
      return;
    }
    state.seenExecutionIds.add(executionId);
    if (state.seenExecutionIds.size > MAX_SEEN_EXECUTIONS) {
      const oldest = state.seenExecutionIds.values().next().value;
      if (oldest !== undefined) {
        state.seenExecutionIds.delete(oldest);
      }
    }
    const kind =
      event.kind === "execution:completed"
        ? "execution_completed"
        : event.kind === "execution:failed"
          ? "execution_failed"
          : "execution_cancelled";
    const status =
      typeof payload["status"] === "string"
        ? payload["status"]
        : event.kind.slice("execution:".length);
    const summary =
      typeof payload["summary"] === "string"
        ? payload["summary"]
        : `${executionId} ${status}`;
    state.pendingExecutions.push({
      kind,
      executionId,
      status,
      summary,
      fact: { executionId, status, summary },
    });
    if (state.pendingExecutions.length > MAX_PENDING_EXECUTIONS) {
      state.pendingExecutions.shift();
      state.lastError = "pending execution queue overflow; dropped oldest fact";
    }
    void tick(sessionKey).catch((error: unknown) => {
      state.lastError =
        error instanceof Error ? error.message : String(error);
    });
  };

  const implementation: SessionDriver = {
    async start(sessionKey, startOptions = {}) {
      const state = stateFor(sessionKey);
      if (state.active) {
        return;
      }
      state.active = true;
      const persisted = await options.service.get(sessionKey);
      if (persisted?.lastRunEndedAt !== undefined) {
        state.lastRunEndedAt = persisted.lastRunEndedAt;
      }
      const startedAt = clock();
      state.unsubscribe = options.wakeups.subscribe((changed) => {
        if (changed === sessionKey) {
          void tick(sessionKey).catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
        }
      });
      const port = await options.service.driverPort(sessionKey);
      const baseSeconds =
        (await options.service.spec(sessionKey))?.driver
          .idleHeartbeatSeconds ?? DEFAULT_IDLE_HEARTBEAT_SECONDS;
      state.heartbeatIntervalMs = baseSeconds * 1_000;
      state.unsubscribeReflex = options.service.subscribeReflexTriggers(
        sessionKey,
        () => {
          void driverRef.notifyReflexResult(sessionKey).catch(
            (error: unknown) => {
              state.lastError =
                error instanceof Error ? error.message : String(error);
            }
          );
        }
      );
      state.unsubscribeObserver = port?.observer.subscribe((event) => {
        if (event.kind === "tool:batch_after") {
          state.heartbeatIntervalMs = baseSeconds * 1_000;
          state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
          void tick(sessionKey).catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
        } else if (event.kind === "wakeup_run_finished") {
          state.lastRunEndedAt = clock();
          state.nextHeartbeatAt =
            state.lastRunEndedAt + state.heartbeatIntervalMs;
          void options.service
            .recordRunFinished(sessionKey)
            .catch((error: unknown) => {
              state.lastError =
                error instanceof Error ? error.message : String(error);
            });
        } else if (
          event.kind === "execution:completed" ||
          event.kind === "execution:failed" ||
          event.kind === "execution:cancelled"
        ) {
          ingestExecutionEvent(sessionKey, state, event);
        }
      });
      // Replay retained terminal executions so a pause/resume or a late
      // attach does not lose a fact the runtime already observed.
      for (const event of port?.observer.history() ?? []) {
        if (
          event.kind === "execution:completed" ||
          event.kind === "execution:failed" ||
          event.kind === "execution:cancelled"
        ) {
          ingestExecutionEvent(sessionKey, state, event);
        }
      }
      await missedWakeup(sessionKey, startedAt);
      const record = await options.service.get(sessionKey);
      if (record === null || record.phase !== "running") {
        await scheduleNext(sessionKey);
        return;
      }
      if (startOptions.waitForFirstRun === false) {
        let settled = false;
        const tickPromise = tick(sessionKey);
        void tickPromise.then(
          () => {
            settled = true;
          },
          (error: unknown) => {
            settled = true;
            state.lastError =
              error instanceof Error ? error.message : String(error);
          }
        );
        // Return once the runtime reports an active Run (or the Driver
        // decided not to run). This closes the pause/stop race without
        // waiting for the Run itself.
        if (port === null) {
          return;
        }
        const deadline = Date.now() + 2_000;
        while (!settled && Date.now() < deadline) {
          let status;
          try {
            status = await port.runtime.getSessionStatus(port.sessionId);
          } catch (error) {
            state.lastError =
              error instanceof Error ? error.message : String(error);
            return;
          }
          if (status.activeRun !== undefined) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return;
      }
      await tick(sessionKey);
    },
    async stop(sessionKey) {
      const state = sessions.get(sessionKey);
      if (state === undefined) {
        return;
      }
      state.active = false;
      state.cancelTimer?.();
      state.cancelTimer = undefined;
      state.unsubscribe?.();
      state.unsubscribe = undefined;
      state.unsubscribeObserver?.();
      state.unsubscribeObserver = undefined;
      state.unsubscribeReflex?.();
      state.unsubscribeReflex = undefined;
      await state.running;
    },
    tick,
    async notifyReflexResult(sessionKey) {
      const state = sessions.get(sessionKey);
      if (state === undefined || !state.active) {
        return;
      }
      const record = await options.service.get(sessionKey);
      if (record === null || record.phase !== "running") {
        return;
      }
      await runOnce(sessionKey, {
        trigger: { type: "scheduled", reason: "reflex_result" },
      });
    },
    status(sessionKey) {
      const state = sessions.get(sessionKey);
      if (state === undefined || !state.active) {
        return null;
      }
      return {
        active: state.active,
        limited: state.limited,
        lastRunEndedAt: state.lastRunEndedAt,
        pendingMissedWakeups: state.pendingSignals.length,
        runsThisWindow: state.runTimestamps.length,
        lastError: state.lastError,
      };
    },
  };
  Object.assign(driverRef, implementation);
  return driverRef;
}

import { randomUUID } from "node:crypto";

import { EventError, invalidEventInput } from "@ludensagent/core/events/errors.ts";
import { normalizeGameSignal } from "@ludensagent/core/events/normalize.ts";
import {
  createObservationBuilder,
  type ObservationBuilder,
} from "@ludensagent/core/events/observation.ts";
import {
  createDefaultEventPolicy,
  type EventPolicyEngine,
} from "@ludensagent/core/events/policy.ts";
import {
  createInMemoryEventQueue,
  type EventQueue,
  type InMemoryEventQueueOptions,
} from "@ludensagent/core/events/queue.ts";
import type {
  EventDecision,
  EventProcessResult,
  GameSignal,
  MindEvent,
  MindEventContext,
  PublishResult,
  WakeupResult,
} from "@ludensagent/core/events/types.ts";
import { validateEventDecision } from "@ludensagent/core/events/validation.ts";
import {
  buildWakeupRequest,
  type RunInterruptPort,
  type WakeupPort,
} from "@ludensagent/core/events/wakeup.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { MessageId } from "@ludensagent/core/protocol/ids.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";

export interface WakeupRateLimitOptions {
  windowMs: number;
  maxWakeups: number;
}

export interface EventManagerOptions {
  sessions: Pick<SessionManager, "get" | "appendMessages">;
  wakeup: WakeupPort;
  interrupt?: RunInterruptPort;

  queue?: EventQueue;
  /** The built-in queue folds low/normal ambient events. Set false to require explicit keys. */
  coalesceUnkeyedByType?: InMemoryEventQueueOptions["coalesceUnkeyedByType"] | false;
  policy?: EventPolicyEngine;
  observationBuilder?: ObservationBuilder;

  wakeupRateLimit?: WakeupRateLimitOptions;

  maxEventsPerProcess?: number;
  clock?: () => number;
  generateMessageId?: () => MessageId;

  /**
   * Deterministic observation id per event. Supplying it makes observation
   * append idempotent: a duplicate Message id means the batch was already
   * appended by an earlier attempt.
   */
  generateObservationId?: (event: MindEvent) => MessageId;
}

export interface EventManager {
  publish(event: MindEvent): Promise<PublishResult>;
  publishSignal(signal: GameSignal): Promise<PublishResult>;

  evaluate(
    events: MindEvent[],
    context: MindEventContext
  ): Promise<EventDecision>;

  /** Explicit destructive drain; not a read-only peek. */
  consume(
    sessionId: SessionId,
    limit?: number
  ): Promise<MindEvent[]>;

  /**
   * `contextFactory`, when supplied, is resolved after the per-Session lock is
   * acquired. It prevents a stale `activeRunId` from deciding an interrupt.
   * `context` remains the caller's snapshot, used by wrappers for telemetry.
   */
  process(
    sessionId: SessionId,
    context: MindEventContext,
    signal?: AbortSignal,
    contextFactory?: () => Promise<MindEventContext>
  ): Promise<EventProcessResult>;

  wakeup(
    sessionId: SessionId,
    events: MindEvent[],
    decision: EventDecision,
    signal?: AbortSignal
  ): Promise<WakeupResult>;

  /** Non-destructive read of pending queued events (highest urgency first). */
  peekPending(
    sessionId: SessionId,
    limit?: number
  ): Promise<MindEvent[]>;

  /** Non-destructive count of events still queued for this Session. */
  pendingCount(sessionId: SessionId): Promise<number>;

  clearRateLimitState(sessionId: SessionId): Promise<void>;

  /**
   * Session-close cleanup: clears the rate tracker and drains that Session's
   * queue, returning the removed event ids as explicit evidence.
   */
  clearSessionState(sessionId: SessionId): Promise<string[]>;

  dispose(): Promise<void>;
}

const DEFAULT_WAKEUP_WINDOW_MS = 60_000;
const DEFAULT_MAX_WAKEUPS = 4;
const DEFAULT_MAX_EVENTS_PER_PROCESS = 32;

function assertNotAborted(
  signal: AbortSignal | undefined,
  consumed: boolean
): void {
  if (signal?.aborted === true) {
    throw new EventError(
      "cancelled",
      "event processing was cancelled",
      { details: { consumed, wakeupStarted: false } }
    );
  }
}

function hasMethods(
  value: unknown,
  methods: readonly string[]
): boolean {
  return (
    isRecord(value) &&
    methods.every((method) => typeof value[method] === "function")
  );
}

function readEventSessionId(input: unknown): SessionId {
  if (
    !isRecord(input) ||
    typeof input.sessionId !== "string" ||
    input.sessionId.length === 0
  ) {
    throw invalidEventInput(
      "event.sessionId must be a non-empty string"
    );
  }
  return input.sessionId;
}

/**
 * Per-Session event façade. It owns validation, queueing, policy evaluation,
 * Observation append, wakeup requests, and the wakeup rate tracker. It never
 * creates a Session or Run, calls a Provider, or performs a game action.
 */
export function createEventManager(
  options: EventManagerOptions
): EventManager {
  if (!isRecord(options)) {
    throw invalidEventInput("event manager options must be an object");
  }
  if (
    !hasMethods(options.sessions, ["get", "appendMessages"])
  ) {
    throw invalidEventInput(
      "event manager sessions must provide get and appendMessages"
    );
  }
  if (!hasMethods(options.wakeup, ["wake"])) {
    throw invalidEventInput(
      "event manager wakeup port must provide wake"
    );
  }
  if (
    options.interrupt !== undefined &&
    !hasMethods(options.interrupt, ["interrupt"])
  ) {
    throw invalidEventInput(
      "event manager interrupt port must provide interrupt"
    );
  }
  if (
    options.clock !== undefined &&
    typeof options.clock !== "function"
  ) {
    throw invalidEventInput("event manager clock must be a function");
  }
  if (
    options.wakeupRateLimit !== undefined &&
    !isRecord(options.wakeupRateLimit)
  ) {
    throw invalidEventInput(
      "wakeupRateLimit must be an object"
    );
  }

  const sessions = options.sessions;
  const wakeupPort = options.wakeup;
  const interrupt = options.interrupt;
  const clock = options.clock ?? Date.now;
  const { coalesceUnkeyedByType = {} } = options;
  const queue = options.queue ?? createInMemoryEventQueue({
    clock,
    coalesceUnkeyedByType:
      coalesceUnkeyedByType === false ? undefined : coalesceUnkeyedByType,
  });
  if (
    !hasMethods(queue, [
      "enqueue",
      "peekBatch",
      "remove",
      "drain",
      "size",
    ])
  ) {
    throw invalidEventInput(
      "event manager queue must provide enqueue, peekBatch, remove, drain, and size"
    );
  }
  const policy = options.policy ?? createDefaultEventPolicy();
  if (!hasMethods(policy, ["evaluate"])) {
    throw invalidEventInput(
      "event manager policy must provide evaluate"
    );
  }
  const observationBuilder =
    options.observationBuilder ?? createObservationBuilder();
  const generateObservationId = options.generateObservationId;
  if (!hasMethods(observationBuilder, ["build"])) {
    throw invalidEventInput(
      "event manager observation builder must provide build"
    );
  }

  const maxEventsPerProcess =
    options.maxEventsPerProcess ?? DEFAULT_MAX_EVENTS_PER_PROCESS;
  if (!isPositiveInteger(maxEventsPerProcess)) {
    throw invalidEventInput(
      "maxEventsPerProcess must be a positive integer"
    );
  }

  const windowMs =
    options.wakeupRateLimit?.windowMs ?? DEFAULT_WAKEUP_WINDOW_MS;
  if (!isPositiveInteger(windowMs)) {
    throw invalidEventInput(
      "wakeupRateLimit.windowMs must be a positive integer"
    );
  }
  const maxWakeups =
    options.wakeupRateLimit?.maxWakeups ?? DEFAULT_MAX_WAKEUPS;
  if (!isNonNegativeInteger(maxWakeups)) {
    throw invalidEventInput(
      "wakeupRateLimit.maxWakeups must be a non-negative integer"
    );
  }

  const generateMessageId =
    options.generateMessageId ?? (() => `msg_${randomUUID()}`);

  const rateStates = new Map<SessionId, number[]>();
  const locks = new Map<SessionId, Promise<unknown>>();
  let disposed = false;

  const assertNotDisposed = (): void => {
    if (disposed) {
      throw new EventError(
        "invalid_input",
        "event manager is disposed"
      );
    }
  };

  const requireActiveSession = async (
    sessionId: SessionId
  ): Promise<void> => {
    const session = await sessions.get(sessionId);
    if (session === null) {
      throw new EventError(
        "session_not_found",
        `session ${sessionId} does not exist`
      );
    }
    if (session.status !== "active") {
      throw new EventError(
        "session_not_active",
        `session ${sessionId} is ${session.status}`
      );
    }
  };

  const pruneRateTimestamps = (
    sessionId: SessionId,
    now: number
  ): number[] => {
    const recent = (rateStates.get(sessionId) ?? []).filter(
      (at) => now - at < windowMs
    );
    if (recent.length === 0) {
      rateStates.delete(sessionId);
    } else {
      rateStates.set(sessionId, recent);
    }
    return recent;
  };

  const effectiveContext = (
    sessionId: SessionId,
    context: MindEventContext,
    now: number
  ): MindEventContext => {
    const recent = pruneRateTimestamps(sessionId, now);
    return {
      ...context,
      wakeupCountInWindow: recent.length,
      maxWakeupsInWindow: maxWakeups,
      lastWakeupAt: recent[recent.length - 1],
    };
  };

  const recordWakeup = (sessionId: SessionId): void => {
    const now = clock();
    const recent = pruneRateTimestamps(sessionId, now);
    recent.push(now);
    rateStates.set(sessionId, recent);
  };

  const withSessionLock = <T>(
    sessionId: SessionId,
    task: () => Promise<T>
  ): Promise<T> => {
    const previous = locks.get(sessionId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    locks.set(sessionId, tail);
    void tail.finally(() => {
      if (locks.get(sessionId) === tail) {
        locks.delete(sessionId);
      }
    });
    return run;
  };

  const publish = async (
    event: MindEvent
  ): Promise<PublishResult> => {
    assertNotDisposed();
    const sessionId = readEventSessionId(event);
    return withSessionLock(sessionId, async () => {
      assertNotDisposed();
      await requireActiveSession(sessionId);
      return queue.enqueue(event);
    });
  };

  const publishSignal = async (
    signal: GameSignal
  ): Promise<PublishResult> => {
    assertNotDisposed();
    return publish(normalizeGameSignal(signal));
  };

  const evaluate = async (
    events: MindEvent[],
    context: MindEventContext
  ): Promise<EventDecision> => {
    assertNotDisposed();
    return policy.evaluate(events, context);
  };

  const consume = async (
    sessionId: SessionId,
    limit?: number
  ): Promise<MindEvent[]> => {
    return withSessionLock(sessionId, () =>
      queue.drain(sessionId, limit)
    );
  };

  /**
   * Internal wakeup path. Callers must already hold the Session lock. Ports
   * must not synchronously publish to the same Session.
   */
  const performWakeup = async (
    sessionId: SessionId,
    events: MindEvent[],
    decision: EventDecision,
    signal?: AbortSignal
  ): Promise<WakeupResult> => {
    const request = buildWakeupRequest({
      sessionId,
      events,
      decision,
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      const result = await wakeupPort.wake(request);
      if (
        !isRecord(result) ||
        result.sessionId !== sessionId ||
        typeof result.started !== "boolean"
      ) {
        return {
          sessionId,
          started: false,
          reason: "wakeup port returned an invalid result",
        };
      }
      if (!result.started) {
        return {
          sessionId,
          started: false,
          reason:
            typeof result.reason === "string" &&
            result.reason.length > 0
              ? result.reason
              : "wakeup port did not start the turn",
        };
      }
      recordWakeup(sessionId);
      return { ...result, sessionId };
    } catch (error) {
      return {
        sessionId,
        started: false,
        reason: errorMessage(error),
      };
    }
  };

  const wakeup = async (
    sessionId: SessionId,
    events: MindEvent[],
    decision: EventDecision,
    signal?: AbortSignal
  ): Promise<WakeupResult> => {
    assertNotDisposed();
    return withSessionLock(sessionId, async () => {
      assertNotDisposed();
      await requireActiveSession(sessionId);
      return performWakeup(sessionId, events, decision, signal);
    });
  };

  const process = (
    sessionId: SessionId,
    context: MindEventContext,
    signal?: AbortSignal,
    contextFactory?: () => Promise<MindEventContext>
  ): Promise<EventProcessResult> => {
    return withSessionLock(sessionId, async () => {
      assertNotDisposed();
      assertNotAborted(signal, false);
      await requireActiveSession(sessionId);
      const effective =
        contextFactory === undefined
          ? context
          : await contextFactory();
      if (!isRecord(effective)) {
        throw invalidEventInput(
          "event context must be an object"
        );
      }
      if (effective.sessionId !== sessionId) {
        throw invalidEventInput(
          "event context sessionId must match the processed session"
        );
      }

      const now = clock();
      const batch = await queue.peekBatch(
        sessionId,
        maxEventsPerProcess
      );
      if (batch.length === 0) {
        return {
          sessionId,
          events: [],
          decision: null,
          observations: [],
          consumed: false,
          deferred: false,
        };
      }

      const decision = validateEventDecision(
        await policy.evaluate(
          batch,
          effectiveContext(sessionId, effective, now)
        )
      );

      const eventsById = new Map(
        batch.map((event) => [event.id, event])
      );
      const participants: MindEvent[] = [];
      for (const eventId of decision.eventIds) {
        const event = eventsById.get(eventId);
        if (event === undefined) {
          throw invalidEventInput(
            "decision references an event outside the batch",
            { eventId }
          );
        }
        participants.push(event);
      }

      if (!decision.wakeup) {
        if (decision.deferred) {
          return {
            sessionId,
            events: participants,
            decision,
            observations: [],
            consumed: false,
            deferred: true,
          };
        }
        await queue.remove(sessionId, decision.eventIds);
        return {
          sessionId,
          events: participants,
          decision,
          observations: [],
          consumed: true,
          deferred: false,
        };
      }

      if (decision.interruptCurrentRun) {
        const runId = effective.activeRunId;
        if (interrupt === undefined || runId === undefined) {
          return {
            sessionId,
            events: participants,
            decision,
            observations: [],
            consumed: false,
            deferred: true,
          };
        }
        try {
          await interrupt.interrupt(
            sessionId,
            runId,
            decision.reason
          );
        } catch (error) {
          throw new EventError(
            "interrupt_failed",
            "run interrupt failed",
            {
              cause: error,
              details: { sessionId, runId },
            }
          );
        }
        assertNotAborted(signal, false);
      }

      assertNotAborted(signal, false);

      const observations = observationBuilder.build({
        sessionId,
        events: participants,
        decision,
        now,
        generateMessageId:
          generateObservationId ?? (() => generateMessageId()),
      });

      const appendFailure = (error: unknown): EventError =>
        new EventError(
          "observation_failed",
          "event observation append failed",
          { cause: error, details: { sessionId } }
        );
      if (observations.length > 0) {
        try {
          await sessions.appendMessages(sessionId, observations);
        } catch (error) {
          if (
            generateObservationId !== undefined &&
            error instanceof SessionError &&
            error.code === "duplicate_message"
          ) {
            // Single-observation duplicate is already persisted; only retry
            // per-observation when a multi-item batch hit a partial duplicate.
            if (observations.length > 1) {
              for (const observation of observations) {
                try {
                  await sessions.appendMessages(sessionId, [observation]);
                } catch (itemError) {
                  if (
                    itemError instanceof SessionError &&
                    itemError.code === "duplicate_message"
                  ) {
                    continue;
                  }
                  throw appendFailure(itemError);
                }
              }
            }
          } else {
            throw appendFailure(error);
          }
        }
      }

      await queue.remove(sessionId, decision.eventIds);

      assertNotAborted(signal, true);

      const wakeupResult = await performWakeup(
        sessionId,
        participants,
        decision,
        signal
      );

      return {
        sessionId,
        events: participants,
        decision,
        observations,
        wakeup: wakeupResult,
        consumed: true,
        deferred: false,
      };
    });
  };

  const clearRateLimitState = async (
    sessionId: SessionId
  ): Promise<void> => {
    return withSessionLock(sessionId, async () => {
      rateStates.delete(sessionId);
    });
  };

  const clearSessionState = async (
    sessionId: SessionId
  ): Promise<string[]> => {
    return withSessionLock(sessionId, async () => {
      rateStates.delete(sessionId);
      const removed = await queue.drain(sessionId);
      return removed.map((event) => event.id);
    });
  };

  const peekPending = (
    sessionId: SessionId,
    limit = maxEventsPerProcess
  ): Promise<MindEvent[]> => {
    assertNotDisposed();
    return queue.peekBatch(sessionId, limit);
  };

  const pendingCount = (sessionId: SessionId): Promise<number> =>
    queue.size(sessionId);

  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    rateStates.clear();
  };

  return {
    publish,
    publishSignal,
    evaluate,
    consume,
    process,
    wakeup,
    peekPending,
    pendingCount,
    clearRateLimitState,
    clearSessionState,
    dispose,
  };
}

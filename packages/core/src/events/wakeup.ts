import {
  MAX_CONTEXT_QUERY_LENGTH,
  toContextRetrievalPlan,
} from "@ludensagent/core/events/context-requirements.ts";
import { invalidEventInput } from "@ludensagent/core/events/errors.ts";
import type {
  ContextRequirements,
  EventDecision,
  MindEvent,
  WakeupResult,
} from "@ludensagent/core/events/types.ts";
import {
  validateEventDecision,
  validateMindEvent,
} from "@ludensagent/core/events/validation.ts";
import type { ContextRetrievalPlan } from "@ludensagent/core/context/types.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { isTerminalStatus } from "@ludensagent/core/session/storage.ts";
import type {
  MindTrigger,
  MindTurn,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/session/types.ts";

export interface WakeupRequest {
  sessionId: SessionId;

  /** Stable identity for retrying acceptance of this delivery. */
  deliveryKey?: string;

  /**
   * Participating events for composition-layer correlation. They retain the
   * diagnostic payload; ports must never serialize it into a Prompt or
   * Observation.
   */
  events: MindEvent[];
  decision: EventDecision;
  trigger: MindTrigger;

  contextRequirements?: ContextRequirements;
  contextRetrievalPlan?: ContextRetrievalPlan;

  signal?: AbortSignal;
}

export interface WakeupPort {
  wake(request: WakeupRequest): Promise<WakeupResult>;
}

export interface RunInterruptPort {
  /**
   * Aborts the active matching Run and resolves only after P2 safely finished
   * it. A target Run that is already terminal is an idempotent no-op; a
   * non-terminal Run that is not the active Run is rejected.
   */
  interrupt(
    sessionId: SessionId,
    runId: RunId,
    reason: string
  ): Promise<void>;
}

function primaryEvent(
  events: MindEvent[],
  decision: EventDecision,
  sessionId: SessionId
): MindEvent {
  const eventsById = new Map(
    events.map((event) => [event.id, event])
  );
  const matched: MindEvent[] = [];
  for (const eventId of decision.eventIds) {
    const event = eventsById.get(eventId);
    if (event === undefined) {
      throw invalidEventInput(
        "wakeup decision references an event outside the request",
        { eventId }
      );
    }
    if (event.sessionId !== sessionId) {
      throw invalidEventInput(
        "wakeup event sessionId does not match the wakeup session",
        { eventId }
      );
    }
    matched.push(event);
  }
  if (matched.length === 0) {
    throw invalidEventInput(
      "wakeup decision has no event ids"
    );
  }
  return matched[0];
}

/** Limited trigger metadata; the raw event payload is never included. */
export function buildGameEventTrigger(
  events: MindEvent[],
  decision: EventDecision,
  sessionId: SessionId
): MindTrigger {
  const primary = primaryEvent(events, decision, sessionId);
  return {
    type: "game_event",
    event: primary.type,
    payload: {
      eventIds: [...decision.eventIds],
      summary: primary.summary,
      urgency: decision.urgency,
    },
  };
}

/**
 * Bounded query built from event metadata only. P3 still decides whether to
 * retrieve and how much.
 */
export function buildEventContextQuery(
  events: MindEvent[],
  decision: EventDecision,
  sessionId: SessionId
): string {
  const primary = primaryEvent(events, decision, sessionId);
  return `${primary.category}/${primary.type}: ${primary.summary}`.slice(
    0,
    MAX_CONTEXT_QUERY_LENGTH
  );
}

export interface BuildWakeupRequestInput {
  sessionId: SessionId;
  events: MindEvent[];
  decision: EventDecision;
  signal?: AbortSignal;
}

export function buildWakeupRequest(
  input: BuildWakeupRequestInput
): WakeupRequest {
  if (!Array.isArray(input.events)) {
    throw invalidEventInput("wakeup events must be an array");
  }
  const events = input.events.map(validateMindEvent);
  const decision = validateEventDecision(input.decision);
  if (!decision.wakeup) {
    throw invalidEventInput(
      "wakeup requires a non-deferred wake decision"
    );
  }
  const trigger = buildGameEventTrigger(
    events,
    decision,
    input.sessionId
  );
  const contextRetrievalPlan = toContextRetrievalPlan(
    decision.contextRequirements,
    {
      query: buildEventContextQuery(
        events,
        decision,
        input.sessionId
      ),
    }
  );

  return {
    sessionId: input.sessionId,
    events,
    decision,
    deliveryKey: primaryEvent(events, decision, input.sessionId).id,
    trigger,
    ...(decision.contextRequirements === undefined
      ? {}
      : { contextRequirements: decision.contextRequirements }),
    ...(contextRetrievalPlan === undefined
      ? {}
      : { contextRetrievalPlan }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  };
}

export interface WakeupAcceptance {
  turnId: TurnId;
  runId: RunId;
}

export interface SessionWakeupStartInput {
  sessionId: SessionId;
  deliveryKey?: string;
  turn: MindTurn;
  events: MindEvent[];
  decision: EventDecision;
  contextRetrievalPlan?: ContextRetrievalPlan;

  /**
   * Called after P1 accepted the Run, before it executes. If it rejects, the
   * Run is already created: the caller sees `started: true` with a reason and
   * the port records `delivered` with `lastError`, not a clean delivery.
   */
  onAccepted?: (accepted: WakeupAcceptance) => Promise<void>;

  signal?: AbortSignal;
}

export interface SessionWakeupStartResult {
  started: boolean;
  runId?: RunId;
  reason?: string;
}

export const WAKEUP_DELIVERY_STAGES = [
  "received",
  "observation_persisted",
  "turn_created",
  "run_accepted",
  "delivered",
  "failed",
] as const;

export type WakeupDeliveryStage =
  (typeof WAKEUP_DELIVERY_STAGES)[number];

export const WAKEUP_FAILURE_KINDS = [
  "retryable",
  "permanent",
] as const;

export type WakeupFailureKind =
  (typeof WAKEUP_FAILURE_KINDS)[number];

export function isWakeupFailureKind(
  value: unknown
): value is WakeupFailureKind {
  return (
    typeof value === "string" &&
    (WAKEUP_FAILURE_KINDS as readonly string[]).includes(value)
  );
}

export function isWakeupDeliveryStage(
  value: unknown
): value is WakeupDeliveryStage {
  return (
    typeof value === "string" &&
    (WAKEUP_DELIVERY_STAGES as readonly string[]).includes(value)
  );
}

/**
 * Persisted delivery evidence. `received` and `observation_persisted` are
 * retryable entry stages; `turn_created` may resume an existing Turn;
 * `run_accepted` and `delivered` must never start another Run. A `failed`
 * record is retryable or permanent. A delivery refused before it owns a
 * record (identity reuse) is reported as `rejected:` in the result reason and
 * never overwrites the original record.
 *
 * `deliveryKey` is the store key. The runtime prefixes it with Session
 * identity; the source-defined key itself must be unique for one logical
 * delivery.
 */
export interface WakeupDeliveryRecord {
  deliveryKey: string;
  sessionId: SessionId;
  stage: WakeupDeliveryStage;
  eventId: string;
  sourceId: string;
  updatedAt: number;
  attempts: number;
  turnId?: TurnId;
  runId?: RunId;
  lastError?: string;
  failureKind?: WakeupFailureKind;
  nextAttemptAt?: number;
}

/** Composition-owned idempotent acceptance record for delivery keys. */
export interface WakeupDeliveryStore {
  find(deliveryKey: string): Promise<WakeupDeliveryRecord | null>;
  save(
    deliveryKey: string,
    record: WakeupDeliveryRecord
  ): Promise<void>;

  /**
   * Recovery support. A store without it cannot reconcile a restart, so the
   * runtime reports that limitation instead of assuming no pending delivery.
   */
  list?(sessionId: SessionId): Promise<WakeupDeliveryRecord[]>;

  /** Session-close cleanup. Shutdown deliberately keeps records. */
  clearSession?(sessionId: SessionId): Promise<void>;
}

export function turnEndedBeforeRunMessage(turn: MindTurn): string {
  return `Turn ${turn.id} ended (${turn.status}) before a Run was accepted`;
}

/**
 * Collision-free store key for one Session's delivery. Length-prefixing keeps
 * the Session/delivery boundary unambiguous when the source key contains
 * separators. Exposed so a composition can record an early `received` stage
 * before P5 observes the event.
 */
export function createWakeupDeliveryKey(
  sessionId: SessionId,
  deliveryKey: string
): string {
  if (!isNonEmptyString(sessionId) || !isNonEmptyString(deliveryKey)) {
    throw invalidEventInput(
      "wakeup delivery key requires non-empty sessionId and deliveryKey"
    );
  }
  return `${sessionId.length}:${sessionId}${deliveryKey}`;
}

export function validateWakeupDeliveryRecord(
  input: unknown
): WakeupDeliveryRecord {
  if (!isRecord(input)) {
    throw invalidEventInput("wakeup delivery record must be an object");
  }
  if (!isNonEmptyString(input.deliveryKey)) {
    throw invalidEventInput(
      "wakeup delivery record deliveryKey must be a non-empty string"
    );
  }
  if (!isNonEmptyString(input.sessionId)) {
    throw invalidEventInput(
      "wakeup delivery record sessionId must be a non-empty string"
    );
  }
  if (!isWakeupDeliveryStage(input.stage)) {
    throw invalidEventInput(
      "wakeup delivery record stage is invalid"
    );
  }
  if (!isNonEmptyString(input.eventId)) {
    throw invalidEventInput(
      "wakeup delivery record eventId must be a non-empty string"
    );
  }
  if (!isNonEmptyString(input.sourceId)) {
    throw invalidEventInput(
      "wakeup delivery record sourceId must be a non-empty string"
    );
  }
  if (
    typeof input.updatedAt !== "number" ||
    !Number.isFinite(input.updatedAt)
  ) {
    throw invalidEventInput(
      "wakeup delivery record updatedAt must be a finite number"
    );
  }
  if (
    typeof input.attempts !== "number" ||
    !Number.isInteger(input.attempts) ||
    input.attempts < 0
  ) {
    throw invalidEventInput(
      "wakeup delivery record attempts must be a non-negative integer"
    );
  }
  const turnId = input.turnId;
  const runId = input.runId;
  const lastError = input.lastError;
  const failureKind = input.failureKind;
  const nextAttemptAt = input.nextAttemptAt;
  if (turnId !== undefined && !isNonEmptyString(turnId)) {
    throw invalidEventInput(
      "wakeup delivery record turnId must be a non-empty string"
    );
  }
  if (runId !== undefined && !isNonEmptyString(runId)) {
    throw invalidEventInput(
      "wakeup delivery record runId must be a non-empty string"
    );
  }
  if (lastError !== undefined && !isNonEmptyString(lastError)) {
    throw invalidEventInput(
      "wakeup delivery record lastError must be a non-empty string"
    );
  }
  if (failureKind !== undefined && !isWakeupFailureKind(failureKind)) {
    throw invalidEventInput(
      "wakeup delivery record failureKind is invalid"
    );
  }
  if (
    nextAttemptAt !== undefined &&
    (typeof nextAttemptAt !== "number" ||
      !Number.isFinite(nextAttemptAt))
  ) {
    throw invalidEventInput(
      "wakeup delivery record nextAttemptAt must be a finite number"
    );
  }
  return {
    deliveryKey: input.deliveryKey,
    sessionId: input.sessionId,
    stage: input.stage,
    eventId: input.eventId,
    sourceId: input.sourceId,
    updatedAt: input.updatedAt,
    attempts: input.attempts,
    ...(turnId === undefined ? {} : { turnId }),
    ...(runId === undefined ? {} : { runId }),
    ...(lastError === undefined ? {} : { lastError }),
    ...(failureKind === undefined ? {} : { failureKind }),
    ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
  };
}

/** Shared store-side validation for a record about to be persisted. */
export function prepareWakeupDeliverySave(
  deliveryKey: string,
  record: WakeupDeliveryRecord
): WakeupDeliveryRecord {
  if (!isNonEmptyString(deliveryKey)) {
    throw invalidEventInput(
      "wakeup delivery key must be a non-empty string"
    );
  }
  const validated = validateWakeupDeliveryRecord(record);
  if (validated.deliveryKey !== deliveryKey) {
    throw invalidEventInput(
      "wakeup delivery record key does not match its store key"
    );
  }
  return validated;
}

export function createInMemoryWakeupDeliveryStore(): WakeupDeliveryStore {
  const records = new Map<string, WakeupDeliveryRecord>();
  return {
    async find(deliveryKey) {
      if (!isNonEmptyString(deliveryKey)) {
        throw invalidEventInput(
          "wakeup delivery key must be a non-empty string"
        );
      }
      const record = records.get(deliveryKey);
      return record === undefined ? null : { ...record };
    },
    async save(deliveryKey, record) {
      records.set(
        deliveryKey,
        prepareWakeupDeliverySave(deliveryKey, record)
      );
    },
    async list(sessionId) {
      if (!isNonEmptyString(sessionId)) {
        throw invalidEventInput(
          "wakeup delivery sessionId must be a non-empty string"
        );
      }
      return [...records.values()]
        .filter((record) => record.sessionId === sessionId)
        .map((record) => ({ ...record }));
    },
    async clearSession(sessionId) {
      if (!isNonEmptyString(sessionId)) {
        throw invalidEventInput(
          "wakeup delivery sessionId must be a non-empty string"
        );
      }
      for (const [key, record] of records) {
        if (record.sessionId === sessionId) {
          records.delete(key);
        }
      }
    },
  };
}

export interface SessionWakeupPortOptions {
  /**
   * Session facts used for delivery resume and recovery. The read methods let
   * the port verify a record instead of trusting it; they never mutate state.
   */
  sessions: Pick<
    SessionManager,
    | "createTurn"
    | "getTurn"
    | "getRun"
    | "findRunByTurn"
    | "findTurnByEvent"
    | "updateTurnStatus"
  >;

  /** Without it, delivery-key retries may create another Turn. */
  delivery?: WakeupDeliveryStore;

  /** Wall clock for persisted attempt/retry times. */
  clock?: () => number;

  /**
   * Application composition: P4 pending/event evaluation, final profile,
   * P1 Run creation, and P2/P3 startup. It must not append Observations.
   */
  startTurn(
    input: SessionWakeupStartInput
  ): Promise<SessionWakeupStartResult>;
}

/**
 * Reference WakeupPort. It creates a Turn in the existing Session and hands
 * the Turn to the application composition. It never creates a Session or Run,
 * appends an Observation, or calls a Provider.
 *
 * Delivery stages are persisted before the corresponding side effect:
 * `observation_persisted` before Turn creation (P5 calls this port after
 * appending the Observation batch), `turn_created` before Run acceptance,
 * `run_accepted` once P1 accepted the Run, and `delivered` after the start
 * call returns. `received` is reserved for a composition that records receipt
 * before the observation. A store failure is reported and never presented as
 * a completed delivery.
 */
export function createSessionWakeupPort(
  options: SessionWakeupPortOptions
): WakeupPort {
  if (
    !isRecord(options) ||
    !isRecord(options.sessions) ||
    typeof options.sessions.createTurn !== "function" ||
    typeof options.sessions.getTurn !== "function" ||
    typeof options.sessions.getRun !== "function" ||
    typeof options.sessions.findRunByTurn !== "function" ||
    typeof options.sessions.findTurnByEvent !== "function" ||
    typeof options.sessions.updateTurnStatus !== "function" ||
    typeof options.startTurn !== "function"
  ) {
    throw invalidEventInput(
      "session wakeup port requires createTurn, getTurn, getRun, findRunByTurn, findTurnByEvent, updateTurnStatus, and startTurn"
    );
  }
  if (
    options.delivery !== undefined &&
    (!isRecord(options.delivery) ||
      typeof options.delivery.find !== "function" ||
      typeof options.delivery.save !== "function")
  ) {
    throw invalidEventInput(
      "session wakeup delivery must provide find and save"
    );
  }
  if (
    options.clock !== undefined &&
    typeof options.clock !== "function"
  ) {
    throw invalidEventInput("session wakeup clock must be a function");
  }

  const sessions = options.sessions;
  const startTurn = options.startTurn;
  const delivery = options.delivery;
  const clock = options.clock ?? Date.now;

  const markTurnFailed = async (
    sessionId: SessionId,
    turnId: TurnId,
    reason: string
  ): Promise<void> => {
    try {
      await sessions.updateTurnStatus(
        sessionId,
        turnId,
        "failed",
        { message: reason }
      );
    } catch {
      // Turn status is bookkeeping; the primary failure reason is returned.
    }
  };

  return {
    async wake(request) {
      if (
        !isRecord(request) ||
        typeof request.sessionId !== "string" ||
        request.sessionId.length === 0
      ) {
        throw invalidEventInput(
          "wakeup request sessionId must be a non-empty string"
        );
      }
      if (!Array.isArray(request.events)) {
        throw invalidEventInput("wakeup request events must be an array");
      }
      if (!isRecord(request.trigger)) {
        throw invalidEventInput(
          "wakeup request trigger must be an object"
        );
      }
      const events = request.events.map(validateMindEvent);
      const decision = validateEventDecision(request.decision);
      if (!decision.wakeup) {
        throw invalidEventInput(
          "session wakeup requires a wake decision"
        );
      }

      const failed = (
        turnId: TurnId | undefined,
        reason: string
      ): WakeupResult => ({
        sessionId: request.sessionId,
        started: false,
        ...(turnId === undefined ? {} : { turnId }),
        reason,
      });
      const key = request.deliveryKey;
      const primary =
        events.find((event) => event.id === decision.eventIds[0]) ??
        events[0];
      const persist = async (
        patch: Omit<
          WakeupDeliveryRecord,
          "deliveryKey" | "sessionId" | "eventId" | "sourceId"
        >
      ): Promise<void> => {
        if (key === undefined || delivery === undefined) {
          return;
        }
        if (primary === undefined) {
          throw invalidEventInput(
            "wakeup delivery requires at least one event"
          );
        }
        await delivery.save(key, {
          deliveryKey: key,
          sessionId: request.sessionId,
          eventId: primary.id,
          sourceId: primary.source,
          ...patch,
        });
      };

      if (
        key !== undefined &&
        delivery !== undefined &&
        primary === undefined
      ) {
        return failed(
          undefined,
          "wakeup delivery requires at least one event"
        );
      }

      let attempts = 1;
      const recordFailure = async (
        turnId: TurnId | undefined,
        reason: string,
        failureKind: WakeupFailureKind
      ): Promise<WakeupResult> => {
        try {
          await persist({
            stage: "failed",
            ...(turnId === undefined ? {} : { turnId }),
            updatedAt: clock(),
            attempts,
            lastError: reason,
            failureKind,
            ...(failureKind === "retryable"
              ? { nextAttemptAt: clock() + 1_000 }
              : {}),
          });
        } catch {
          // The failure reason is returned even if it cannot persist.
        }
        return failed(turnId, reason);
      };
      const persistDelivered = async (
        turnId: TurnId,
        runId: RunId | undefined,
        lastError?: string
      ): Promise<void> => {
        await persist({
          stage: "delivered",
          turnId,
          ...(runId === undefined ? {} : { runId }),
          updatedAt: clock(),
          attempts,
          ...(lastError === undefined ? {} : { lastError }),
        });
      };
      /**
       * Reuses a Turn left by an earlier attempt. A Run fact wins over the
       * record; a terminal Turn without a Run becomes a permanent failure.
       * `undefined` means the caller may resume this Turn.
       */
      const resolveExistingTurn = async (
        turn: MindTurn
      ): Promise<WakeupResult | undefined> => {
        let run;
        try {
          run = await sessions.findRunByTurn(
            request.sessionId,
            turn.id
          );
        } catch (error) {
          return failed(
            turn.id,
            `delivery Run lookup failed: ${errorMessage(error)}`
          );
        }
        if (run !== null) {
          const stage = isTerminalStatus(run.status)
            ? "delivered"
            : "run_accepted";
          try {
            await persist({
              stage,
              turnId: turn.id,
              runId: run.id,
              updatedAt: clock(),
              attempts,
            });
          } catch (error) {
            return {
              sessionId: request.sessionId,
              started: true,
              turnId: turn.id,
              runId: run.id,
              reason: `delivery stage was not persisted: ${errorMessage(error)}`,
            };
          }
          return {
            sessionId: request.sessionId,
            started: true,
            turnId: turn.id,
            runId: run.id,
          };
        }
        if (isTerminalStatus(turn.status)) {
          return recordFailure(
            turn.id,
            turnEndedBeforeRunMessage(turn),
            "permanent"
          );
        }
        return undefined;
      };
      let resumeTurn: MindTurn | undefined;
      if (key !== undefined && delivery !== undefined) {
        let existing: unknown;
        try {
          existing = await delivery.find(key);
        } catch (error) {
          return failed(
            undefined,
            `delivery store failed: ${errorMessage(error)}`
          );
        }
        if (existing !== null) {
          let record: WakeupDeliveryRecord;
          try {
            record = validateWakeupDeliveryRecord(existing);
          } catch (error) {
            return failed(
              undefined,
              `delivery record is invalid: ${errorMessage(error)}`
            );
          }
          if (record.sessionId !== request.sessionId) {
            return failed(
              undefined,
              "delivery record belongs to another Session"
            );
          }
          if (
            primary !== undefined &&
            (record.eventId !== primary.id ||
              record.sourceId !== primary.source)
          ) {
            return failed(
              record.turnId,
              "rejected: delivery key was previously used by a different event"
            );
          }
          attempts = record.attempts + 1;
          if (
            record.stage === "failed" &&
            record.failureKind === "permanent"
          ) {
            return failed(
              record.turnId,
              `delivery previously failed permanently: ${
                record.lastError ?? "unknown"
              }`
            );
          }
          if (
            record.stage === "run_accepted" ||
            record.stage === "delivered"
          ) {
            if (
              record.stage === "run_accepted" &&
              record.runId === undefined
            ) {
              return recordFailure(
                record.turnId,
                "run_accepted record has no runId",
                "permanent"
              );
            }
            if (record.runId !== undefined) {
              let run;
              try {
                run = await sessions.getRun(
                  request.sessionId,
                  record.runId
                );
              } catch (error) {
                return failed(
                  record.turnId,
                  `delivery Run lookup failed: ${errorMessage(error)}`
                );
              }
              if (run === null) {
                return recordFailure(
                  record.turnId,
                  `delivery record references missing Run ${record.runId}`,
                  "permanent"
                );
              }
              return {
                sessionId: request.sessionId,
                started: true,
                ...(record.turnId === undefined
                  ? {}
                  : { turnId: record.turnId }),
                runId: run.id,
              };
            }
            if (record.turnId !== undefined) {
              let turn: MindTurn | null;
              try {
                turn = await sessions.getTurn(
                  request.sessionId,
                  record.turnId
                );
              } catch (error) {
                return failed(
                  record.turnId,
                  `delivery turn lookup failed: ${errorMessage(error)}`
                );
              }
              if (turn === null) {
                return recordFailure(
                  record.turnId,
                  `delivery record references missing Turn ${record.turnId}`,
                  "permanent"
                );
              }
              return {
                sessionId: request.sessionId,
                started: true,
                turnId: turn.id,
              };
            }
            return recordFailure(
              undefined,
              "delivery record has no Turn or Run",
              "permanent"
            );
          }
          if (record.turnId !== undefined) {
            let turn: MindTurn | null;
            try {
              turn = await sessions.getTurn(
                request.sessionId,
                record.turnId
              );
            } catch (error) {
              return failed(
                record.turnId,
                `delivery turn lookup failed: ${errorMessage(error)}`
              );
            }
            if (record.stage === "turn_created") {
              if (turn === null) {
                return recordFailure(
                  record.turnId,
                  "delivery record references a missing Turn",
                  "permanent"
                );
              }
              const resolved = await resolveExistingTurn(turn);
              if (resolved !== undefined) {
                return resolved;
              }
              resumeTurn = turn;
            } else if (
              record.stage === "failed" &&
              turn !== null &&
              !isTerminalStatus(turn.status)
            ) {
              resumeTurn = turn;
            }
          }
          if (
            record.turnId === undefined &&
            primary !== undefined &&
            (record.stage === "received" ||
              record.stage === "observation_persisted" ||
              record.stage === "failed")
          ) {
            // A crash after createTurn but before turn_created leaves a Turn
            // without a stored turnId. Reuse it instead of creating a second.
            let existingTurn: MindTurn | null;
            try {
              existingTurn = await sessions.findTurnByEvent(
                request.sessionId,
                primary.id
              );
            } catch (error) {
              return failed(
                undefined,
                `delivery Turn lookup failed: ${errorMessage(error)}`
              );
            }
            if (existingTurn !== null) {
              const resolved = await resolveExistingTurn(existingTurn);
              if (resolved !== undefined) {
                return resolved;
              }
              resumeTurn = existingTurn;
            }
          }
        }
      }

      let turn: MindTurn;
      if (resumeTurn !== undefined) {
        turn = resumeTurn;
        try {
          await persist({
            stage: "turn_created",
            turnId: turn.id,
            updatedAt: clock(),
            attempts,
          });
        } catch (error) {
          return failed(
            turn.id,
            `delivery store failed: ${errorMessage(error)}`
          );
        }
      } else {
        try {
          // P5 calls this port after the Observation batch was appended.
          await persist({
            stage: "observation_persisted",
            updatedAt: clock(),
            attempts,
          });
        } catch (error) {
          return failed(
            undefined,
            `delivery store failed: ${errorMessage(error)}`
          );
        }
        try {
          turn = await sessions.createTurn(
            request.sessionId,
            request.trigger
          );
        } catch (error) {
          if (
            error instanceof SessionError &&
            error.code === "invalid_input"
          ) {
            throw invalidEventInput(
              "wakeup request trigger is invalid",
              { cause: error.message }
            );
          }
          return recordFailure(
            undefined,
            errorMessage(error),
            "retryable"
          );
        }
        try {
          await persist({
            stage: "turn_created",
            turnId: turn.id,
            updatedAt: clock(),
            attempts,
          });
        } catch (error) {
          const reason = `delivery store failed: ${errorMessage(error)}`;
          await markTurnFailed(request.sessionId, turn.id, reason);
          return failed(turn.id, reason);
        }
      }

      let acceptedRunId: RunId | undefined;
      let started: SessionWakeupStartResult;
      try {
        started = await startTurn({
          sessionId: request.sessionId,
          ...(key === undefined ? {} : { deliveryKey: key }),
          turn,
          events,
          decision,
          ...(request.contextRetrievalPlan === undefined
            ? {}
            : { contextRetrievalPlan: request.contextRetrievalPlan }),
          async onAccepted(accepted) {
            // Record the accepted Run before the persistence attempt: the
            // caller must not be told the Run did not start when P1 already
            // created it.
            acceptedRunId = accepted.runId;
            try {
              await persist({
                stage: "run_accepted",
                turnId: accepted.turnId,
                runId: accepted.runId,
                updatedAt: clock(),
                attempts,
              });
            } catch (error) {
              throw invalidEventInput(
                `delivery store failed: ${errorMessage(error)}`
              );
            }
          },
          ...(request.signal === undefined
            ? {}
            : { signal: request.signal }),
        });
      } catch (error) {
        const reason = errorMessage(error);
        if (acceptedRunId !== undefined) {
          // The Run was accepted; a later failure does not make delivery
          // retryable and must not create another Run.
          try {
            await persistDelivered(turn.id, acceptedRunId, reason);
          } catch {
            // The accepted Run is the primary evidence.
          }
          return {
            sessionId: request.sessionId,
            started: true,
            turnId: turn.id,
            runId: acceptedRunId,
            reason,
          };
        }
        await markTurnFailed(request.sessionId, turn.id, reason);
        return recordFailure(turn.id, reason, "retryable");
      }

      if (
        !isRecord(started) ||
        typeof started.started !== "boolean"
      ) {
        const reason = "startTurn returned an invalid result";
        await markTurnFailed(request.sessionId, turn.id, reason);
        return recordFailure(turn.id, reason, "permanent");
      }

      if (!started.started) {
        const reason =
          typeof started.reason === "string" &&
          started.reason.length > 0
            ? started.reason
            : "turn start failed";
        await markTurnFailed(request.sessionId, turn.id, reason);
        return recordFailure(turn.id, reason, "retryable");
      }

      const runId = isNonEmptyString(started.runId)
        ? started.runId
        : acceptedRunId;
      const acceptedReason =
        typeof started.reason === "string" &&
        started.reason.length > 0
          ? started.reason
          : undefined;
      try {
        await persistDelivered(turn.id, runId, acceptedReason);
      } catch (error) {
        // The Run was accepted; only the final confirmation failed. The
        // persisted run_accepted stage still prevents a duplicate Run.
        return {
          sessionId: request.sessionId,
          started: true,
          turnId: turn.id,
          ...(runId === undefined ? {} : { runId }),
          reason: `delivery completion was not persisted: ${errorMessage(error)}`,
        };
      }

      return {
        sessionId: request.sessionId,
        started: true,
        turnId: turn.id,
        ...(runId === undefined ? {} : { runId }),
        ...(acceptedReason === undefined
          ? {}
          : { reason: acceptedReason }),
      };
    },
  };
}

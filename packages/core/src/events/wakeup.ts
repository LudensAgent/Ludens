import {
  MAX_CONTEXT_QUERY_LENGTH,
  toContextRetrievalPlan,
} from "@ludens/core/events/context-requirements.ts";
import { invalidEventInput } from "@ludens/core/events/errors.ts";
import type {
  ContextRequirements,
  EventDecision,
  MindEvent,
  WakeupResult,
} from "@ludens/core/events/types.ts";
import {
  validateEventDecision,
  validateMindEvent,
} from "@ludens/core/events/validation.ts";
import type { ContextRetrievalPlan } from "@ludens/core/context/types.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import { SessionError } from "@ludens/core/session/errors.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type {
  MindTrigger,
  MindTurn,
  RunId,
  SessionId,
  TurnId,
} from "@ludens/core/session/types.ts";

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
   * Resolves only after P2 has safely finished the Run; receiving the request
   * is not enough.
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

export interface SessionWakeupStartInput {
  sessionId: SessionId;
  deliveryKey?: string;
  turn: MindTurn;
  events: MindEvent[];
  decision: EventDecision;
  contextRetrievalPlan?: ContextRetrievalPlan;
  signal?: AbortSignal;
}

export interface SessionWakeupStartResult {
  started: boolean;
  runId?: RunId;
  reason?: string;
}

export interface WakeupDeliveryRecord {
  turnId: TurnId;
  runId?: RunId;
}

/** Composition-owned idempotent acceptance record for delivery keys. */
export interface WakeupDeliveryStore {
  find(deliveryKey: string): Promise<WakeupDeliveryRecord | null>;
  save(
    deliveryKey: string,
    record: WakeupDeliveryRecord
  ): Promise<void>;
}

export interface SessionWakeupPortOptions {
  sessions: Pick<SessionManager, "createTurn" | "updateTurnStatus">;

  /** Without it, delivery-key retries may create another Turn. */
  delivery?: WakeupDeliveryStore;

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
 */
export function createSessionWakeupPort(
  options: SessionWakeupPortOptions
): WakeupPort {
  if (
    !isRecord(options) ||
    !isRecord(options.sessions) ||
    typeof options.sessions.createTurn !== "function" ||
    typeof options.sessions.updateTurnStatus !== "function" ||
    typeof options.startTurn !== "function"
  ) {
    throw invalidEventInput(
      "session wakeup port requires createTurn, updateTurnStatus, and startTurn"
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

  const sessions = options.sessions;
  const startTurn = options.startTurn;
  const delivery = options.delivery;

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

      if (
        request.deliveryKey !== undefined &&
        delivery !== undefined
      ) {
        let existing: unknown;
        try {
          existing = await delivery.find(request.deliveryKey);
        } catch (error) {
          return failed(undefined, errorMessage(error));
        }
        if (existing !== null) {
          if (
            !isRecord(existing) ||
            !isNonEmptyString(existing.turnId)
          ) {
            return failed(undefined, "delivery record is invalid");
          }
          return {
            sessionId: request.sessionId,
            started: true,
            turnId: existing.turnId,
            ...(isNonEmptyString(existing.runId)
              ? { runId: existing.runId }
              : {}),
          };
        }
      }

      let turn: MindTurn;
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
        return failed(undefined, errorMessage(error));
      }

      let started: SessionWakeupStartResult;
      try {
        started = await startTurn({
          sessionId: request.sessionId,
          ...(request.deliveryKey === undefined
            ? {}
            : { deliveryKey: request.deliveryKey }),
          turn,
          events,
          decision,
          ...(request.contextRetrievalPlan === undefined
            ? {}
            : { contextRetrievalPlan: request.contextRetrievalPlan }),
          ...(request.signal === undefined
            ? {}
            : { signal: request.signal }),
        });
      } catch (error) {
        const reason = errorMessage(error);
        await markTurnFailed(request.sessionId, turn.id, reason);
        return failed(turn.id, reason);
      }

      if (
        !isRecord(started) ||
        typeof started.started !== "boolean"
      ) {
        const reason = "startTurn returned an invalid result";
        await markTurnFailed(request.sessionId, turn.id, reason);
        return failed(turn.id, reason);
      }

      if (!started.started) {
        const reason =
          typeof started.reason === "string" &&
          started.reason.length > 0
            ? started.reason
            : "turn start failed";
        await markTurnFailed(request.sessionId, turn.id, reason);
        return failed(turn.id, reason);
      }

      if (
        request.deliveryKey !== undefined &&
        delivery !== undefined
      ) {
        try {
          await delivery.save(request.deliveryKey, {
            turnId: turn.id,
            ...(isNonEmptyString(started.runId)
              ? { runId: started.runId }
              : {}),
          });
        } catch {
          // The Run already started; retrying the wakeup may duplicate it.
        }
      }

      return {
        sessionId: request.sessionId,
        started: true,
        turnId: turn.id,
        ...(typeof started.runId === "string" &&
        started.runId.length > 0
          ? { runId: started.runId }
          : {}),
      };
    },
  };
}

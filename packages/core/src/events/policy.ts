import { mergeContextRequirements } from "@ludensagent/core/events/context-requirements.ts";
import { invalidEventInput } from "@ludensagent/core/events/errors.ts";
import { EVENT_URGENCIES } from "@ludensagent/core/events/types.ts";
import type {
  ContextRequirements,
  EventDecision,
  EventHandling,
  EventUrgency,
  MindEvent,
  MindEventContext,
} from "@ludensagent/core/events/types.ts";
import {
  EVENT_LIMITS,
  validateMindEvent,
  validateMindEventContext,
} from "@ludensagent/core/events/validation.ts";
import {
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type {
  ReasoningMode,
  RunStatus,
} from "@ludensagent/core/session/types.ts";

export interface EventPolicyEngine {
  /**
   * Evaluates supplied facts only. Callers should pass Queue-ordered events;
   * the first `maxEventsPerDecision` events participate.
   */
  evaluate(
    events: MindEvent[],
    context: MindEventContext
  ): Promise<EventDecision>;
}

export interface DefaultEventPolicyOptions {
  /** Maximum events whose facts participate in one decision. */
  maxEventsPerDecision?: number;

  /** Allows fast wakeups for non-critical events under budget pressure. */
  allowFastWakeupUnderBudgetPressure?: boolean;

  /** Lowest urgency an explicit interrupt hint may act on. */
  interruptUrgency?: EventUrgency;

  /**
   * Defers non-critical wakeups while an execution is running and the Session
   * has no active Run. Defaults to 2,500 ms. Zero disables it.
   */
  inFlightWakeupCooldownMs?: number;
}

const DEFAULT_MAX_EVENTS_PER_DECISION = 32;
const DEFAULT_IN_FLIGHT_WAKEUP_COOLDOWN_MS = 2_500;

const HANDLING_RANK: Record<EventHandling, number> = {
  passive: 0,
  fast_wakeup: 1,
  deliberate_wakeup: 2,
  interrupt: 3,
};

const URGENCY_RANK: Record<EventUrgency, number> = {
  low: 0,
  normal: 1,
  high: 2,
  critical: 3,
};

// Run states that still occupy the Session. Mirrors P1 RunStatus.
const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "queued",
  "running",
  "waiting_tool",
  "waiting_external",
]);

interface DecisionFields {
  wakeup: boolean;
  handling: EventHandling;
  urgency: EventUrgency;
  suggestedMode?: ReasoningMode;
  interruptCurrentRun: boolean;
  deferred: boolean;
  contextRequirements?: ContextRequirements;
  eventIds: string[];
  reason: string;
}

function makeDecision(fields: DecisionFields): EventDecision {
  return {
    wakeup: fields.wakeup,
    handling: fields.handling,
    urgency: fields.urgency,
    ...(fields.suggestedMode === undefined
      ? {}
      : { suggestedMode: fields.suggestedMode }),
    interruptCurrentRun: fields.interruptCurrentRun,
    deferred: fields.deferred,
    ...(fields.contextRequirements === undefined
      ? {}
      : { contextRequirements: fields.contextRequirements }),
    eventIds: fields.eventIds,
    reason: fields.reason,
  };
}

function passiveDecision(
  fields: Omit<
    DecisionFields,
    "wakeup" | "handling" | "suggestedMode" | "interruptCurrentRun"
  >
): EventDecision {
  return makeDecision({
    ...fields,
    wakeup: false,
    handling: "passive",
    interruptCurrentRun: false,
  });
}

function maxUrgency(events: MindEvent[]): EventUrgency {
  let result: EventUrgency = "low";
  for (const event of events) {
    if (URGENCY_RANK[event.urgency] > URGENCY_RANK[result]) {
      result = event.urgency;
    }
  }
  return result;
}

function fallbackHandling(
  urgency: EventUrgency,
  hasFactualEvidence: boolean
): EventHandling {
  if (urgency === "high") {
    return "fast_wakeup";
  }
  if (urgency === "critical") {
    return hasFactualEvidence
      ? "deliberate_wakeup"
      : "fast_wakeup";
  }
  return "passive";
}

/**
 * Each event contributes its own hint or urgency fallback. The batch takes
 * the strongest effective handling, so one low-urgency passive hint cannot
 * suppress a critical factual event in the same batch.
 */
function effectiveHandling(event: MindEvent): EventHandling {
  return (
    event.handlingHint ??
    fallbackHandling(
      event.urgency,
      event.evidence !== undefined &&
        event.evidence.source !== "inference"
    )
  );
}

function hasActiveRun(context: MindEventContext): boolean {
  return (
    context.activeRunId !== undefined &&
    (context.activeRunStatus === undefined ||
      ACTIVE_RUN_STATUSES.has(context.activeRunStatus))
  );
}

/**
 * An idle Session that still has another in-flight game execution cannot admit
 * a new `skill__execute` call yet. Terminal notices from an earlier execution
 * (or async `skill__author` / `reflex__design` completions) defer in the queue
 * until the active execution finishes, so their observations are appended and
 * handled together in a single wakeup Run instead of spinning mid-execution or
 * being dropped without observation.
 */
function terminalExecutionIdOf(event: MindEvent): string | undefined {
  if (
    event.source === "execution" &&
    event.category === "execution" &&
    (event.type === "execution_completed" ||
      event.type === "execution_failed" ||
      event.type === "execution_cancelled")
  ) {
    return isRecord(event.payload) &&
      typeof event.payload.executionId === "string"
      ? event.payload.executionId
      : "";
  }
  return undefined;
}

function defersWhileOtherExecutionRunning(event: MindEvent): boolean {
  if (terminalExecutionIdOf(event) !== undefined) {
    return true;
  }
  if (
    event.category === "learning" &&
    (event.type === "ludens.learning.opportunity" ||
      event.type === "ludens.skill_author.completed" ||
      event.type === "ludens.skill_author.failed")
  ) {
    return true;
  }
  return (
    event.category === "cognition" &&
    (event.type === "ludens.reflex_design.completed" ||
      event.type === "ludens.reflex_design.cannot_fulfill" ||
      event.type === "ludens.reflex_design.failed")
  );
}

/** Only called for a non-passive, non-interrupt handling. */
function suggestedModeFor(handling: EventHandling): ReasoningMode {
  return handling === "fast_wakeup" ? "fast" : "deliberate";
}

function wakeupReason(
  handling: EventHandling,
  winningHint: EventHandling | undefined,
  urgency: EventUrgency,
  downgradedFromInterrupt: boolean
): string {
  if (downgradedFromInterrupt) {
    return "interrupt suggestion without an active run downgraded to deliberate wakeup";
  }
  if (handling === "deliberate_wakeup") {
    return winningHint === "deliberate_wakeup"
      ? "deliberate wakeup suggested by event"
      : "critical factual evidence requires deliberate wakeup";
  }
  if (winningHint === "fast_wakeup") {
    return "fast wakeup suggested by event";
  }
  return urgency === "critical"
    ? "critical urgency without factual evidence uses fast wakeup"
    : "high urgency requires fast wakeup";
}

/**
 * Deterministic event policy. It reads only the supplied events and context
 * facts; it never writes the Queue or Session, creates a Turn / Run, calls P4,
 * or executes a game action.
 */
export function createDefaultEventPolicy(
  options?: DefaultEventPolicyOptions
): EventPolicyEngine {
  const maxEventsPerDecision =
    options?.maxEventsPerDecision ??
    DEFAULT_MAX_EVENTS_PER_DECISION;
  if (
    !isPositiveInteger(maxEventsPerDecision) ||
    maxEventsPerDecision > EVENT_LIMITS.maxDecisionEventIds
  ) {
    throw invalidEventInput(
      `maxEventsPerDecision must be an integer between 1 and ${EVENT_LIMITS.maxDecisionEventIds}`
    );
  }
  const allowFastWakeupUnderBudgetPressure =
    options?.allowFastWakeupUnderBudgetPressure ?? false;
  if (typeof allowFastWakeupUnderBudgetPressure !== "boolean") {
    throw invalidEventInput(
      "allowFastWakeupUnderBudgetPressure must be a boolean"
    );
  }
  const interruptUrgency = options?.interruptUrgency ?? "critical";
  if (
    !(EVENT_URGENCIES as readonly string[]).includes(interruptUrgency)
  ) {
    throw invalidEventInput("interruptUrgency is invalid");
  }
  const { inFlightWakeupCooldownMs = DEFAULT_IN_FLIGHT_WAKEUP_COOLDOWN_MS } =
    options ?? {};
  if (!isNonNegativeInteger(inFlightWakeupCooldownMs)) {
    throw invalidEventInput(
      "inFlightWakeupCooldownMs must be a non-negative integer"
    );
  }

  const evaluate = async (
    events: MindEvent[],
    context: MindEventContext
  ): Promise<EventDecision> => {
    if (!Array.isArray(events)) {
      throw invalidEventInput("events must be an array");
    }
    const validatedContext = validateMindEventContext(context);
    const validatedEvents = events.map(validateMindEvent);
    if (
      validatedEvents.some(
        (event) => event.sessionId !== validatedContext.sessionId
      )
    ) {
      throw invalidEventInput(
        "event sessionId must match the event context sessionId"
      );
    }
    const participants = validatedEvents.slice(
      0,
      maxEventsPerDecision
    );
    const eventIds = participants.map((event) => event.id);

    if (participants.length === 0) {
      return passiveDecision({
        urgency: "low",
        deferred: false,
        eventIds,
        reason: "no events",
      });
    }

    let contextRequirements: ContextRequirements | undefined;
    for (const event of participants) {
      contextRequirements = mergeContextRequirements(
        contextRequirements,
        event.contextRequirements
      );
    }
    const urgency = maxUrgency(participants);

    if (
      participants.every(
        (event) => event.evidence?.source === "inference"
      )
    ) {
      return passiveDecision({
        urgency,
        deferred: false,
        contextRequirements,
        eventIds,
        reason: "inference-only batch",
      });
    }

    if (validatedContext.sessionStatus !== "active") {
      return passiveDecision({
        urgency,
        deferred: true,
        contextRequirements,
        eventIds,
        reason: `session is ${validatedContext.sessionStatus}`,
      });
    }

    const activeRun = hasActiveRun(validatedContext);
    const terminalIdsInBatch = new Set<string>();
    for (const event of participants) {
      const terminalId = terminalExecutionIdOf(event);
      if (terminalId !== undefined && terminalId.length > 0) {
        terminalIdsInBatch.add(terminalId);
      }
    }
    const hasOtherRunningExecution = (
      validatedContext.runningExecutionIds ?? []
    ).some((activeId) => !terminalIdsInBatch.has(activeId));

    const deferDuringExecution = validatedContext.deferNonUrgentWakeup === true &&
      (validatedContext.runningExecutionIds?.length ?? 0) > 0;
    const urgent = urgency === "high" || urgency === "critical";
    // During a mutation, urgent facts and execution notices must still reach
    // the Agent even if routine wakeups consumed the current window.
    const bypassRoutineLimits = deferDuringExecution && (
      urgent || terminalIdsInBatch.size > 0 || participants.some(event =>
        event.source === "execution" && event.category === "execution" && event.type === "execution_important_event"
      )
    );
    let handling: EventHandling = "passive";
    let winningHint: EventHandling | undefined;
    let anyDeferredByExecution = false;
    for (const event of participants) {
      const rawHandling = effectiveHandling(event);
      const deferForExecution =
        !activeRun &&
        hasOtherRunningExecution &&
        !bypassRoutineLimits &&
        rawHandling !== "passive" &&
        defersWhileOtherExecutionRunning(event);
      if (deferForExecution) {
        anyDeferredByExecution = true;
      }
      const candidate = deferForExecution ? "passive" : rawHandling;
      if (HANDLING_RANK[candidate] > HANDLING_RANK[handling]) {
        handling = candidate;
        winningHint = event.handlingHint;
      }
    }

    let interruptAuthorized = false;
    let downgradedFromInterrupt = false;

    if (handling === "interrupt") {
      if (!activeRun) {
        handling = "deliberate_wakeup";
        downgradedFromInterrupt = true;
      } else if (
        URGENCY_RANK[urgency] < URGENCY_RANK[interruptUrgency]
      ) {
        return passiveDecision({
          urgency,
          deferred: true,
          contextRequirements,
          eventIds,
          reason:
            "interrupt suggestion below the policy threshold while a run is active",
        });
      } else {
        interruptAuthorized = true;
      }
    }

    if (activeRun && !interruptAuthorized) {
      return passiveDecision({
        urgency,
        deferred: true,
        contextRequirements,
        eventIds,
        reason: "deferred while a run is active",
      });
    }

    const { lastWakeupAt, now } = validatedContext;
    if (
      inFlightWakeupCooldownMs > 0 &&
      !activeRun &&
      hasOtherRunningExecution &&
      !bypassRoutineLimits &&
      urgency !== "critical" &&
      lastWakeupAt !== undefined &&
      now >= lastWakeupAt &&
      now - lastWakeupAt < inFlightWakeupCooldownMs
    ) {
      return passiveDecision({
        urgency,
        deferred: true,
        contextRequirements,
        eventIds,
        reason: "in-flight execution wakeup cooldown active",
      });
    }

    const rateLimited =
      validatedContext.maxWakeupsInWindow !== undefined &&
      (validatedContext.wakeupCountInWindow ?? 0) >=
        validatedContext.maxWakeupsInWindow;
    if (
      !interruptAuthorized &&
      rateLimited &&
      !bypassRoutineLimits &&
      urgency !== "critical"
    ) {
      return passiveDecision({
        urgency,
        deferred: true,
        contextRequirements,
        eventIds,
        reason: "wakeup rate limit reached",
      });
    }

    const budgetBlocked =
      validatedContext.budgetPressure === true &&
      !(
        handling === "fast_wakeup" &&
        allowFastWakeupUnderBudgetPressure
      );
    if (budgetBlocked) {
      return passiveDecision({
        urgency,
        deferred: true,
        contextRequirements,
        eventIds,
        reason: "deferred under budget pressure",
      });
    }

    // Keep routine events queued without consuming a retry. An execution
    // notice can drain them in the same wakeup, even before ids are retired.
    if (
      !activeRun &&
      !interruptAuthorized &&
      validatedContext.deferNonUrgentWakeup === true &&
      !bypassRoutineLimits &&
      handling !== "passive" &&
      !urgent
    ) {
      return passiveDecision({
        urgency,
        deferred: true,
        contextRequirements,
        eventIds,
        reason: deferDuringExecution
          ? "deferred during mutating execution"
          : "deferred for pending scheduled turn",
      });
    }

    if (interruptAuthorized) {
      return makeDecision({
        wakeup: true,
        handling: "interrupt",
        urgency,
        suggestedMode: "deliberate",
        interruptCurrentRun: true,
        deferred: false,
        contextRequirements,
        eventIds,
        reason: "event requested an interrupt and policy authorized it",
      });
    }

    if (handling === "passive") {
      return passiveDecision({
        urgency,
        deferred: anyDeferredByExecution,
        contextRequirements,
        eventIds,
        reason: anyDeferredByExecution
          ? "deferred while another game execution is running"
          : "passive event",
      });
    }

    return makeDecision({
      wakeup: true,
      handling,
      urgency,
      suggestedMode: suggestedModeFor(handling),
      interruptCurrentRun: false,
      deferred: false,
      contextRequirements,
      eventIds,
      reason: wakeupReason(
        handling,
        winningHint,
        urgency,
        downgradedFromInterrupt
      ),
    });
  };

  return { evaluate };
}

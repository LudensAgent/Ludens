import {
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
} from "@ludensagent/core/protocol/guards.ts";
import {
  EventError,
  invalidEventInput,
} from "@ludensagent/core/events/errors.ts";
import {
  EVENT_EVIDENCE_SOURCES,
  EVENT_HANDLINGS,
  EVENT_URGENCIES,
} from "@ludensagent/core/events/types.ts";
import type {
  ContextRequirements,
  EventDecision,
  EventEvidence,
  EventEvidenceSource,
  EventHandling,
  EventUrgency,
  GameSignal,
  MindEvent,
  MindEventContext,
} from "@ludensagent/core/events/types.ts";
import { isReasoningMode } from "@ludensagent/core/session/types.ts";
import type {
  RunStatus,
  SessionStatus,
} from "@ludensagent/core/session/types.ts";

// Mirrors the P1 status unions; P1 does not export runtime arrays.
const SESSION_STATUSES: readonly SessionStatus[] = [
  "active",
  "suspended",
  "closed",
];

const RUN_STATUSES: readonly RunStatus[] = [
  "queued",
  "running",
  "waiting_tool",
  "waiting_external",
  "completed",
  "interrupted",
  "failed",
];

/** Ingress safety limits. They bound untrusted Adapter input, not strategy. */
export const EVENT_LIMITS = Object.freeze({
  maxIdLength: 256,
  maxSourceLength: 256,
  maxCategoryLength: 128,
  maxTypeLength: 128,
  maxSummaryLength: 2_000,
  maxCoalesceKeyLength: 256,
  maxRequirementItems: 16,
  maxRequirementLength: 256,
  maxPayloadDepth: 8,
  maxPayloadNodes: 1_000,
  maxPayloadBytes: 16_384,
  maxCoalescedEventIds: 256,
  maxDecisionEventIds: 256,
  maxReasonLength: 512,
});

const {
  maxIdLength,
  maxSourceLength,
  maxCategoryLength,
  maxTypeLength,
  maxSummaryLength,
  maxCoalesceKeyLength,
  maxRequirementItems,
  maxRequirementLength,
  maxPayloadDepth,
  maxPayloadNodes,
  maxPayloadBytes,
  maxCoalescedEventIds,
  maxDecisionEventIds,
  maxReasonLength,
} = EVENT_LIMITS;

export const CONTEXT_REQUIREMENT_FIELDS = [
  "worldState",
  "memory",
  "knowledge",
  "cognitive",
  "capabilities",
  "transcript",
] as const;

function readString(
  value: unknown,
  label: string,
  maxLength: number
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidEventInput(`${label} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw invalidEventInput(
      `${label} must be at most ${maxLength} characters`
    );
  }
  return value;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string
): T {
  if (
    typeof value !== "string" ||
    !(allowed as readonly string[]).includes(value)
  ) {
    throw invalidEventInput(`${label} is invalid`);
  }
  return value as T;
}

function readNonNegativeInteger(value: unknown, label: string): number {
  if (!isNonNegativeInteger(value)) {
    throw invalidEventInput(
      `${label} must be a non-negative finite integer`
    );
  }
  return value;
}

function readConfidence(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw invalidEventInput("evidence.confidence must be between 0 and 1");
  }
  return value;
}

function readObservedAt(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw invalidEventInput(
      "evidence.observedAt must be a non-negative finite number"
    );
  }
  return value;
}

function assertBoundedJson(
  value: unknown,
  label: string,
  depth: number,
  nodes: { count: number }
): void {
  nodes.count += 1;
  if (nodes.count > maxPayloadNodes) {
    throw invalidEventInput(
      `${label} must contain at most ${maxPayloadNodes} values`
    );
  }
  if (depth > maxPayloadDepth) {
    throw invalidEventInput(
      `${label} must be at most ${maxPayloadDepth} levels deep`
    );
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw invalidEventInput(
        `${label} must be a JSON-serializable value`
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertBoundedJson(item, label, depth + 1, nodes);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) {
      assertBoundedJson(item, label, depth + 1, nodes);
    }
    return;
  }
  throw invalidEventInput(`${label} must be a JSON-serializable value`);
}

/**
 * Payload is diagnostic-only. It is validated for JSON safety and bounded
 * size, but callers must never copy it into a Prompt or Observation.
 */
function validateEventPayload(value: unknown, label: string): unknown {
  const nodes = { count: 0 };
  try {
    assertBoundedJson(value, label, 0, nodes);
    const serialized = JSON.stringify(value);
    if (
      serialized === undefined ||
      Buffer.byteLength(serialized, "utf8") > maxPayloadBytes
    ) {
      throw invalidEventInput(
        `${label} must be at most ${maxPayloadBytes} bytes when serialized`
      );
    }
  } catch (error) {
    if (error instanceof EventError) {
      throw error;
    }
    throw invalidEventInput(
      `${label} must be a JSON-serializable value`,
      { error: error instanceof Error ? error.message : String(error) }
    );
  }
  return value;
}

function readUniqueStrings(
  input: unknown,
  label: string,
  maxLength: number,
  maxCount: number
): string[] {
  if (!Array.isArray(input)) {
    throw invalidEventInput(`${label} must be an array`);
  }
  const seen = new Set<string>();
  const items: string[] = [];
  for (const item of input) {
    const value = readString(item, label, maxLength);
    if (!seen.has(value)) {
      seen.add(value);
      items.push(value);
    }
  }
  if (items.length > maxCount) {
    throw invalidEventInput(
      `${label} must contain at most ${maxCount} entries`
    );
  }
  return items;
}

/**
 * Empty arrays are ignored. Entries are deduplicated in first-seen order;
 * they remain retrieval hints, never required sources.
 */
export function validateContextRequirements(
  input: unknown
): ContextRequirements | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!isPlainObject(input)) {
    throw invalidEventInput("contextRequirements must be an object");
  }

  const result: ContextRequirements = {};
  for (const field of CONTEXT_REQUIREMENT_FIELDS) {
    const raw = input[field];
    if (raw === undefined) {
      continue;
    }
    const items = readUniqueStrings(
      raw,
      `contextRequirements.${field}`,
      maxRequirementLength,
      maxRequirementItems
    );
    if (items.length > 0) {
      result[field] = items;
    }
  }

  return Object.keys(result).length === 0 ? undefined : result;
}

export function validateEventEvidence(input: unknown): EventEvidence {
  if (!isPlainObject(input)) {
    throw invalidEventInput("evidence must be an object");
  }
  const source = readEnum<EventEvidenceSource>(
    input.source,
    EVENT_EVIDENCE_SOURCES,
    "evidence.source"
  );
  return {
    source,
    ...(input.confidence === undefined
      ? {}
      : { confidence: readConfidence(input.confidence) }),
    ...(input.observedAt === undefined
      ? {}
      : { observedAt: readObservedAt(input.observedAt) }),
  };
}

function readCoalescedEventIds(input: unknown): string[] | undefined {
  return input === undefined
    ? undefined
    : readUniqueStrings(
        input,
        "coalescedEventIds",
        maxIdLength,
        maxCoalescedEventIds
      );
}

function readHandlingHint(value: unknown): EventHandling | undefined {
  return value === undefined
    ? undefined
    : readEnum<EventHandling>(value, EVENT_HANDLINGS, "handlingHint");
}

function readCoalesceKey(value: unknown): string | undefined {
  return value === undefined
    ? undefined
    : readString(value, "coalesceKey", maxCoalesceKeyLength);
}

function readOptionalIdentityString(
  value: unknown,
  label: string,
): string | undefined {
  return value === undefined
    ? undefined
    : readString(value, label, maxSourceLength);
}

function readOptionalSequence(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    throw invalidEventInput("sequence must be a non-negative integer");
  }
  return value;
}

function readEvidence(value: unknown): EventEvidence | undefined {
  return value === undefined ? undefined : validateEventEvidence(value);
}

/** Validates the Adapter-facing contract without parsing game semantics. */
export function validateGameSignal(input: unknown): GameSignal {
  if (!isPlainObject(input)) {
    throw invalidEventInput("game signal must be an object");
  }

  const contextRequirements = validateContextRequirements(
    input.contextRequirements
  );
  const handlingHint = readHandlingHint(input.handlingHint);
  const evidence = readEvidence(input.evidence);
  const coalesceKey = readCoalesceKey(input.coalesceKey);
  const sourceEpoch = readOptionalIdentityString(
    input.sourceEpoch,
    "sourceEpoch",
  );
  const sourceEventId = readOptionalIdentityString(
    input.sourceEventId,
    "sourceEventId",
  );
  const sequence = readOptionalSequence(input.sequence);
  const environmentBindingId = readOptionalIdentityString(
    input.environmentBindingId,
    "environmentBindingId",
  );

  return {
    id: readString(input.id, "id", maxIdLength),
    sessionId: readString(input.sessionId, "sessionId", maxIdLength),
    gameId: readString(input.gameId, "gameId", maxIdLength),
    source: readString(input.source, "source", maxSourceLength),
    category: readString(input.category, "category", maxCategoryLength),
    type: readString(input.type, "type", maxTypeLength),
    urgency: readEnum<EventUrgency>(
      input.urgency,
      EVENT_URGENCIES,
      "urgency"
    ),
    summary: readString(input.summary, "summary", maxSummaryLength),
    timestamp: readNonNegativeInteger(input.timestamp, "timestamp"),
    payload: validateEventPayload(input.payload, "payload"),
    ...(sourceEpoch === undefined ? {} : { sourceEpoch }),
    ...(sourceEventId === undefined ? {} : { sourceEventId }),
    ...(sequence === undefined ? {} : { sequence }),
    ...(environmentBindingId === undefined
      ? {}
      : { environmentBindingId }),
    ...(handlingHint === undefined ? {} : { handlingHint }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(contextRequirements === undefined ? {} : { contextRequirements }),
    ...(coalesceKey === undefined ? {} : { coalesceKey }),
  };
}

/** Validates the runtime event shape, including queue bookkeeping fields. */
export function validateMindEvent(input: unknown): MindEvent {
  if (!isPlainObject(input)) {
    throw invalidEventInput("event must be an object");
  }

  const contextRequirements = validateContextRequirements(
    input.contextRequirements
  );
  const coalescedEventIds = readCoalescedEventIds(
    input.coalescedEventIds
  );
  const handlingHint = readHandlingHint(input.handlingHint);
  const evidence = readEvidence(input.evidence);
  const coalesceKey = readCoalesceKey(input.coalesceKey);
  const sourceEpoch = readOptionalIdentityString(
    input.sourceEpoch,
    "sourceEpoch",
  );
  const sourceEventId = readOptionalIdentityString(
    input.sourceEventId,
    "sourceEventId",
  );
  const sequence = readOptionalSequence(input.sequence);
  const environmentBindingId = readOptionalIdentityString(
    input.environmentBindingId,
    "environmentBindingId",
  );
  if (
    input.coalesceCount !== undefined &&
    !isPositiveInteger(input.coalesceCount)
  ) {
    throw invalidEventInput(
      "coalesceCount must be a positive finite integer"
    );
  }

  return {
    id: readString(input.id, "id", maxIdLength),
    sessionId: readString(input.sessionId, "sessionId", maxIdLength),
    source: readString(input.source, "source", maxSourceLength),
    ...(input.gameId === undefined
      ? {}
      : { gameId: readString(input.gameId, "gameId", maxIdLength) }),
    category: readString(input.category, "category", maxCategoryLength),
    type: readString(input.type, "type", maxTypeLength),
    urgency: readEnum<EventUrgency>(
      input.urgency,
      EVENT_URGENCIES,
      "urgency"
    ),
    summary: readString(input.summary, "summary", maxSummaryLength),
    payload: validateEventPayload(input.payload, "payload"),
    ...(sourceEpoch === undefined ? {} : { sourceEpoch }),
    ...(sourceEventId === undefined ? {} : { sourceEventId }),
    ...(sequence === undefined ? {} : { sequence }),
    ...(environmentBindingId === undefined
      ? {}
      : { environmentBindingId }),
    createdAt: readNonNegativeInteger(input.createdAt, "createdAt"),
    ...(input.firstSeenAt === undefined
      ? {}
      : {
          firstSeenAt: readNonNegativeInteger(
            input.firstSeenAt,
            "firstSeenAt"
          ),
        }),
    ...(handlingHint === undefined ? {} : { handlingHint }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(contextRequirements === undefined ? {} : { contextRequirements }),
    ...(coalesceKey === undefined ? {} : { coalesceKey }),
    ...(coalescedEventIds === undefined
      ? {}
      : { coalescedEventIds }),
    ...(input.coalesceCount === undefined
      ? {}
      : { coalesceCount: input.coalesceCount }),
  };
}

/**
 * Validates the runtime facts supplied to the policy. P5 never derives these
 * values from the Agent Loop.
 */
export function validateMindEventContext(
  input: unknown
): MindEventContext {
  if (!isPlainObject(input)) {
    throw invalidEventInput("event context must be an object");
  }
  if (
    input.currentMode !== undefined &&
    !isReasoningMode(input.currentMode)
  ) {
    throw invalidEventInput("event context.currentMode is invalid");
  }
  if (
    input.budgetPressure !== undefined &&
    typeof input.budgetPressure !== "boolean"
  ) {
    throw invalidEventInput(
      "event context.budgetPressure must be a boolean"
    );
  }
  if (
    input.deferNonUrgentWakeup !== undefined &&
    typeof input.deferNonUrgentWakeup !== "boolean"
  ) {
    throw invalidEventInput(
      "event context.deferNonUrgentWakeup must be a boolean"
    );
  }

  return {
    sessionId: readString(
      input.sessionId,
      "event context.sessionId",
      maxIdLength
    ),
    now: readNonNegativeInteger(input.now, "event context.now"),
    sessionStatus: readEnum<SessionStatus>(
      input.sessionStatus,
      SESSION_STATUSES,
      "event context.sessionStatus"
    ),
    ...(input.activeTurnId === undefined
      ? {}
      : {
          activeTurnId: readString(
            input.activeTurnId,
            "event context.activeTurnId",
            maxIdLength
          ),
        }),
    ...(input.activeRunId === undefined
      ? {}
      : {
          activeRunId: readString(
            input.activeRunId,
            "event context.activeRunId",
            maxIdLength
          ),
        }),
    ...(input.activeRunStatus === undefined
      ? {}
      : {
          activeRunStatus: readEnum<RunStatus>(
            input.activeRunStatus,
            RUN_STATUSES,
            "event context.activeRunStatus"
          ),
        }),
    ...(input.runningExecutionIds === undefined
      ? {}
      : {
          runningExecutionIds: readUniqueStrings(
            input.runningExecutionIds,
            "event context.runningExecutionIds",
            maxIdLength,
            maxDecisionEventIds
          ),
        }),
    ...(input.currentMode === undefined
      ? {}
      : { currentMode: input.currentMode }),
    ...(input.wakeupCountInWindow === undefined
      ? {}
      : {
          wakeupCountInWindow: readNonNegativeInteger(
            input.wakeupCountInWindow,
            "event context.wakeupCountInWindow"
          ),
        }),
    ...(input.maxWakeupsInWindow === undefined
      ? {}
      : {
          maxWakeupsInWindow: readNonNegativeInteger(
            input.maxWakeupsInWindow,
            "event context.maxWakeupsInWindow"
          ),
        }),
    ...(input.lastWakeupAt === undefined
      ? {}
      : {
          lastWakeupAt: readNonNegativeInteger(
            input.lastWakeupAt,
            "event context.lastWakeupAt"
          ),
        }),
    ...(input.budgetPressure === undefined
      ? {}
      : { budgetPressure: input.budgetPressure }),
    ...(input.deferNonUrgentWakeup === undefined
      ? {}
      : { deferNonUrgentWakeup: input.deferNonUrgentWakeup }),
  };
}

/**
 * Validates a policy decision. It enforces the deferred/wakeup invariant but
 * cannot verify active Run presence or interrupt authorization; that belongs
 * to the policy and EventManager.
 */
export function validateEventDecision(input: unknown): EventDecision {
  if (!isPlainObject(input)) {
    throw invalidEventInput("decision must be an object");
  }
  if (typeof input.wakeup !== "boolean") {
    throw invalidEventInput("decision.wakeup must be a boolean");
  }
  if (typeof input.interruptCurrentRun !== "boolean") {
    throw invalidEventInput(
      "decision.interruptCurrentRun must be a boolean"
    );
  }
  if (typeof input.deferred !== "boolean") {
    throw invalidEventInput("decision.deferred must be a boolean");
  }
  if (input.deferred && input.wakeup) {
    throw invalidEventInput(
      "decision.deferred must not also request a wakeup"
    );
  }
  const eventIds = readUniqueStrings(
    input.eventIds,
    "decision.eventIds",
    maxIdLength,
    maxDecisionEventIds
  );
  if (input.suggestedMode !== undefined && !isReasoningMode(input.suggestedMode)) {
    throw invalidEventInput("decision.suggestedMode is invalid");
  }
  const handling = readEnum<EventHandling>(
    input.handling,
    EVENT_HANDLINGS,
    "decision.handling"
  );
  const urgency = readEnum<EventUrgency>(
    input.urgency,
    EVENT_URGENCIES,
    "decision.urgency"
  );
  if (input.wakeup && eventIds.length === 0) {
    throw invalidEventInput(
      "decision.wakeup requires at least one event id"
    );
  }
  if (input.wakeup && handling === "passive") {
    throw invalidEventInput(
      "decision.wakeup requires a non-passive handling"
    );
  }
  if (
    !input.wakeup &&
    !input.deferred &&
    handling !== "passive"
  ) {
    throw invalidEventInput(
      "decision without wakeup or deferral requires passive handling"
    );
  }
  if (
    input.interruptCurrentRun &&
    (!input.wakeup || input.deferred)
  ) {
    throw invalidEventInput(
      "decision.interruptCurrentRun requires a non-deferred wakeup"
    );
  }
  const contextRequirements = validateContextRequirements(
    input.contextRequirements
  );

  return {
    wakeup: input.wakeup,
    handling,
    urgency,
    ...(input.suggestedMode === undefined
      ? {}
      : { suggestedMode: input.suggestedMode }),
    interruptCurrentRun: input.interruptCurrentRun,
    deferred: input.deferred,
    ...(contextRequirements === undefined ? {} : { contextRequirements }),
    eventIds,
    reason: readString(input.reason, "decision.reason", maxReasonLength),
  };
}

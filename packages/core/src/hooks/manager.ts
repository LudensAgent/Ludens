import { isFinishReason } from "@ludensagent/core/protocol/model.ts";
import { TOOL_RESULT_STATUSES } from "@ludensagent/core/protocol/message.ts";
import {
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import {
  CONTEXT_CACHE_SEGMENT_KINDS,
  CONTEXT_HISTORY_TRIM_REASONS,
} from "@ludensagent/core/context/types.ts";
import {
  HookError,
  isHookEventName,
  type HookDiagnostic,
  type HookDrainReport,
  type HookEnvelope,
  type HookEventName,
  type HookHandler,
  type HookManager,
  type HookManagerStats,
  type HookRegistration,
} from "@ludensagent/core/hooks/types.ts";

export interface HookManagerOptions {
  /** Maximum queued events. */
  maxQueuedEvents?: number;
  /** Maximum serialized bytes of queued payloads. */
  maxQueuedBytes?: number;
  /** Maximum simultaneously registered handlers. */
  maxHandlers?: number;
  /**
   * Maximum unfinished calls per handler. A handler that timed out receives
   * no further events until that call settles.
   */
  maxPendingPerHandler?: number;
  /** A single payload larger than this is rejected at emit. */
  maxEventBytes?: number;
  maxPayloadStringChars?: number;
  maxPayloadArrayItems?: number;
  /** Bound for a final drain during dispose. */
  disposeDeadlineMs?: number;
  /** Diagnostic sink. Its own failures never escape or recurse. */
  onError?: (diagnostic: HookDiagnostic) => void;
}

const DEFAULT_OPTIONS = Object.freeze({
  maxQueuedEvents: 256,
  maxQueuedBytes: 1_048_576,
  maxHandlers: 32,
  maxPendingPerHandler: 8,
  maxEventBytes: 65_536,
  maxPayloadStringChars: 2_048,
  maxPayloadArrayItems: 64,
  disposeDeadlineMs: 1_000,
});

interface ResolvedOptions {
  maxQueuedEvents: number;
  maxQueuedBytes: number;
  maxHandlers: number;
  maxPendingPerHandler: number;
  maxEventBytes: number;
  maxPayloadStringChars: number;
  maxPayloadArrayItems: number;
  disposeDeadlineMs: number;
  onError?: (diagnostic: HookDiagnostic) => void;
}

interface Registration {
  id: string;
  events: ReadonlySet<HookEventName>;
  handle: HookHandler;
  timeoutMs: number;
  inFlight: number;
  /** Unfinished calls that already exceeded their deadline. */
  timedOutInFlight: number;
}

interface QueueEntry {
  envelope: HookEnvelope;
  bytes: number;
}

const TOOL_STATUS_SET: ReadonlySet<string> = new Set(TOOL_RESULT_STATUSES);
const MAX_HOOK_ID_CHARS = 256;
const MAX_SNAPSHOT_DEPTH = 6;
const MAX_SNAPSHOT_KEYS = 64;
const MAX_SNAPSHOT_KEY_CHARS = 128;
const SHORT_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const INVALID_PAYLOAD_VALUE: unique symbol = Symbol("invalid_payload_value");

type FieldRule =
  | "string"
  | "number"
  | "count"
  | "boolean"
  | "string_array"
  | "completeness"
  | "status_counts"
  | "action_summary"
  | "model_outcome"
  | "context_outcome"
  | "compaction_outcome";

interface PayloadSchema {
  required: readonly string[];
  fields: Readonly<Record<string, FieldRule>>;
}

const PAYLOAD_SCHEMAS: Readonly<Record<HookEventName, PayloadSchema>> = {
  "session:ready": {
    required: ["worldSessionId", "restored"],
    fields: {
      worldSessionId: "string",
      adapterId: "string",
      restored: "boolean",
    },
  },
  "model:before": {
    required: ["model", "messageCount", "toolCount", "maxOutputTokens"],
    fields: {
      model: "string",
      messageCount: "count",
      toolCount: "count",
      maxOutputTokens: "count",
    },
  },
  "model:after": {
    required: ["model", "durationMs", "outcome"],
    fields: {
      providerId: "string",
      model: "string",
      durationMs: "number",
      outcome: "model_outcome",
    },
  },
  "tool:batch_before": {
    required: ["callCount", "toolNames"],
    fields: { callCount: "count", toolNames: "string_array" },
  },
  "tool:batch_after": {
    required: ["callCount", "durationMs", "statusCounts"],
    fields: {
      callCount: "count",
      durationMs: "number",
      statusCounts: "status_counts",
      actionSummary: "action_summary",
    },
  },
  "context:build_after": {
    required: ["modelCallId", "durationMs", "outcome"],
    fields: {
      modelCallId: "string",
      durationMs: "number",
      outcome: "context_outcome",
    },
  },
  "context:before_compact": {
    required: ["reason", "targetTokens"],
    fields: { reason: "string", targetTokens: "count" },
  },
  "context:after_compact": {
    required: ["reason", "durationMs", "outcome"],
    fields: {
      reason: "string",
      durationMs: "number",
      outcome: "compaction_outcome",
    },
  },
  "event:decision": {
    required: [
      "eventCount",
      "eventIds",
      "handling",
      "urgency",
      "wakeup",
      "deferred",
    ],
    fields: {
      eventCount: "count",
      eventIds: "string_array",
      handling: "string",
      urgency: "string",
      wakeup: "boolean",
      deferred: "boolean",
    },
  },
  "subagent:finished": {
    required: [
      "status",
      "completeness",
      "modelCalls",
      "toolCalls",
      "durationMs",
      "reportPresent",
      "truncated",
    ],
    fields: {
      status: "string",
      completeness: "completeness",
      modelCalls: "count",
      toolCalls: "count",
      durationMs: "number",
      reportPresent: "boolean",
      truncated: "boolean",
    },
  },
};

const ACTION_SUMMARY_KEYS: ReadonlySet<string> = new Set([
  "dispatches",
  "units",
  "rejected",
]);

const OUTCOME_KEYS: ReadonlySet<string> = new Set([
  "outcome",
  "value",
  "errorCode",
  "reasonCode",
]);

const MODEL_VALUE_KEYS: ReadonlySet<string> = new Set([
  "finishReason",
  "usage",
]);

const CONTEXT_VALUE_KEYS: ReadonlySet<string> = new Set([
  "modelCallId",
  "selectedEntryCount",
  "documentRefCount",
  "estimatedInputTokens",
  "estimatedCacheablePrefixTokens",
  "cacheBreak",
  "cacheBreakIndex",
  "history",
  "truncated",
]);

const CACHE_BREAK_KINDS: ReadonlySet<string> = new Set(
  CONTEXT_CACHE_SEGMENT_KINDS
);

/** History selection reasons the context build may report. */
const HISTORY_TRIM_REASONS: ReadonlySet<string> = new Set(
  CONTEXT_HISTORY_TRIM_REASONS,
);

const HISTORY_TRIM_REASON_KEYS: ReadonlySet<string> = new Set([
  "reason",
  "messageCount",
]);

const CONTEXT_HISTORY_KEYS: ReadonlySet<string> = new Set([
  "firstMessageId",
  "firstTranscriptSequence",
  "messageCount",
  "trimmedMessageCount",
  "trimReasons",
]);

const COMPACTION_VALUE_KEYS: ReadonlySet<string> = new Set([
  "checkpointId",
  "tokensBefore",
  "tokensAfter",
]);

const TOKEN_USAGE_KEYS: ReadonlySet<string> = new Set([
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheMissTokens",
  "cacheWriteTokens",
  "reasoningTokens",
]);

function invalidConfiguration(message: string): HookError {
  return new HookError("invalid_configuration", message);
}

function readOption(
  input: Record<string, unknown>,
  field: string,
  fallback: number,
  allowZero: boolean
): number {
  const value = input[field];
  if (value === undefined) {
    return fallback;
  }
  const valid = allowZero
    ? isNonNegativeInteger(value)
    : isPositiveInteger(value);
  if (!valid) {
    throw invalidConfiguration(
      `${field} must be a ${allowZero ? "non-negative" : "positive"} integer`
    );
  }
  return value as number;
}

function resolveOptions(input: unknown): ResolvedOptions {
  if (input === undefined) {
    return { ...DEFAULT_OPTIONS };
  }
  if (!isRecord(input)) {
    throw invalidConfiguration("hook manager options must be an object");
  }
  const onError = input.onError as
    | ((diagnostic: HookDiagnostic) => void)
    | undefined;
  if (onError !== undefined && typeof onError !== "function") {
    throw invalidConfiguration("onError must be a function");
  }
  return {
    maxQueuedEvents: readOption(
      input,
      "maxQueuedEvents",
      DEFAULT_OPTIONS.maxQueuedEvents,
      false
    ),
    maxQueuedBytes: readOption(
      input,
      "maxQueuedBytes",
      DEFAULT_OPTIONS.maxQueuedBytes,
      false
    ),
    maxHandlers: readOption(
      input,
      "maxHandlers",
      DEFAULT_OPTIONS.maxHandlers,
      false
    ),
    maxPendingPerHandler: readOption(
      input,
      "maxPendingPerHandler",
      DEFAULT_OPTIONS.maxPendingPerHandler,
      false
    ),
    maxEventBytes: readOption(
      input,
      "maxEventBytes",
      DEFAULT_OPTIONS.maxEventBytes,
      false
    ),
    maxPayloadStringChars: readOption(
      input,
      "maxPayloadStringChars",
      DEFAULT_OPTIONS.maxPayloadStringChars,
      true
    ),
    maxPayloadArrayItems: readOption(
      input,
      "maxPayloadArrayItems",
      DEFAULT_OPTIONS.maxPayloadArrayItems,
      true
    ),
    disposeDeadlineMs: readOption(
      input,
      "disposeDeadlineMs",
      DEFAULT_OPTIONS.disposeDeadlineMs,
      true
    ),
    ...(onError === undefined ? {} : { onError }),
  };
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isDuration(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isBoundedId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_HOOK_ID_CHARS;
}

function isShortCode(value: unknown): value is string {
  return typeof value === "string" && SHORT_CODE_PATTERN.test(value);
}

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isHistoryTrimReasons(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        isPlainObject(item) &&
        hasOnlyKeys(item, HISTORY_TRIM_REASON_KEYS) &&
        typeof item.reason === "string" &&
        HISTORY_TRIM_REASONS.has(item.reason) &&
        isCount(item.messageCount),
    )
  );
}

function isContextHistoryValue(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, CONTEXT_HISTORY_KEYS) &&
    (value.firstMessageId === undefined ||
      typeof value.firstMessageId === "string") &&
    (value.firstTranscriptSequence === undefined ||
      isCount(value.firstTranscriptSequence)) &&
    isCount(value.messageCount) &&
    isCount(value.trimmedMessageCount) &&
    (value.trimReasons === undefined || isHistoryTrimReasons(value.trimReasons))
  );
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>
): boolean {
  for (const key in value) {
    if (Object.hasOwn(value, key) && !allowed.has(key)) {
      return false;
    }
  }
  return true;
}

function isTokenUsage(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyKeys(value, TOKEN_USAGE_KEYS)) {
    return false;
  }
  return (
    isCount(value.inputTokens) &&
    isCount(value.outputTokens) &&
    isCount(value.totalTokens) &&
    (value.cacheReadTokens === undefined || isCount(value.cacheReadTokens)) &&
    (value.cacheMissTokens === undefined || isCount(value.cacheMissTokens)) &&
    (value.cacheWriteTokens === undefined || isCount(value.cacheWriteTokens)) &&
    (value.reasoningTokens === undefined || isCount(value.reasoningTokens))
  );
}

function isStatusCounts(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false;
  }
  for (const key in value) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    if (!TOOL_STATUS_SET.has(key) || !isCount(value[key])) {
      return false;
    }
  }
  return true;
}

function isModelSuccess(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, MODEL_VALUE_KEYS) &&
    isFinishReason(value.finishReason) &&
    (value.usage === undefined || isTokenUsage(value.usage))
  );
}

function isContextSuccess(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, CONTEXT_VALUE_KEYS) &&
    typeof value.modelCallId === "string" &&
    isCount(value.selectedEntryCount) &&
    isCount(value.documentRefCount) &&
    typeof value.truncated === "boolean" &&
    (value.estimatedInputTokens === undefined ||
      isCount(value.estimatedInputTokens)) &&
    (value.estimatedCacheablePrefixTokens === undefined ||
      isCount(value.estimatedCacheablePrefixTokens)) &&
    (value.cacheBreak === undefined ||
      (typeof value.cacheBreak === "string" &&
        CACHE_BREAK_KINDS.has(value.cacheBreak))) &&
    (value.cacheBreakIndex === undefined || isCount(value.cacheBreakIndex)) &&
    (value.history === undefined || isContextHistoryValue(value.history))
  );
}

function isActionSummary(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, ACTION_SUMMARY_KEYS) &&
    isCount(value.dispatches) &&
    isCount(value.units) &&
    isCount(value.rejected)
  );
}

function isCompactionSuccess(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    hasOnlyKeys(value, COMPACTION_VALUE_KEYS) &&
    typeof value.checkpointId === "string" &&
    isCount(value.tokensBefore) &&
    isCount(value.tokensAfter)
  );
}

function isOutcome(
  value: unknown,
  success: (input: unknown) => boolean
): boolean {
  if (!isPlainObject(value) || !hasOnlyKeys(value, OUTCOME_KEYS)) {
    return false;
  }
  if (value.outcome === "success") {
    return (
      hasOnlyKeys(value, new Set(["outcome", "value"])) &&
      success(value.value)
    );
  }
  if (value.outcome === "error") {
    return (
      hasOnlyKeys(value, new Set(["outcome", "errorCode"])) &&
      isShortCode(value.errorCode)
    );
  }
  if (value.outcome === "cancelled") {
    return (
      hasOnlyKeys(value, new Set(["outcome", "reasonCode"])) &&
      (value.reasonCode === undefined || isShortCode(value.reasonCode))
    );
  }
  return false;
}

function isValidField(rule: FieldRule, value: unknown): boolean {
  switch (rule) {
    case "string":
      return typeof value === "string";
    case "number":
      return isDuration(value);
    case "count":
      return isCount(value);
    case "boolean":
      return typeof value === "boolean";
    case "string_array":
      return isStringArray(value);
    case "completeness":
      return value === "complete" || value === "partial";
    case "status_counts":
      return isStatusCounts(value);
    case "action_summary":
      return isActionSummary(value);
    case "model_outcome":
      return isOutcome(value, isModelSuccess);
    case "context_outcome":
      return isOutcome(value, isContextSuccess);
    case "compaction_outcome":
      return isOutcome(value, isCompactionSuccess);
  }
}

/**
 * Runtime payload allowlist. It mirrors HookPayloadMap and rejects any key or
 * value shape the contract does not name, so a caller cannot smuggle Prompt
 * text, arguments, or arbitrary provider data into an observation.
 */
function isValidPayload(
  event: HookEventName,
  payload: Record<string, unknown>
): boolean {
  const schema = PAYLOAD_SCHEMAS[event];
  for (const key in payload) {
    if (Object.hasOwn(payload, key) && schema.fields[key] === undefined) {
      return false;
    }
  }
  for (const key of schema.required) {
    if (payload[key] === undefined) {
      return false;
    }
  }
  for (const key in payload) {
    if (!Object.hasOwn(payload, key)) {
      continue;
    }
    const value = payload[key];
    if (value === undefined) {
      continue;
    }
    const rule = schema.fields[key];
    if (rule === undefined || !isValidField(rule, value)) {
      return false;
    }
  }
  return true;
}

function truncateString(value: string, max: number): string {
  if (max <= 0) {
    return "";
  }
  if (value.length <= max) {
    return value;
  }
  return max <= 3 ? value.slice(0, max) : `${value.slice(0, max - 3)}...`;
}

/**
 * Takes one bounded snapshot of the payload before validation. Each value is
 * read once, so a stateful getter cannot present a valid value to the
 * allowlist and a different value to the delivered copy. Unsupported values,
 * cycles, and excessive depth become an invalid marker that validation
 * rejects; explicit `undefined` optional fields are omitted.
 */
function copyPayloadValue(
  value: unknown,
  options: ResolvedOptions,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (value === null) {
    return INVALID_PAYLOAD_VALUE;
  }
  if (typeof value === "string") {
    return truncateString(value, options.maxPayloadStringChars);
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : INVALID_PAYLOAD_VALUE;
  }
  if (typeof value !== "object") {
    return INVALID_PAYLOAD_VALUE;
  }
  if (depth >= MAX_SNAPSHOT_DEPTH || seen.has(value)) {
    return INVALID_PAYLOAD_VALUE;
  }
  if (Array.isArray(value)) {
    seen.add(value);
    const copy = value
      .slice(0, options.maxPayloadArrayItems)
      .map((item) => copyPayloadValue(item, options, depth + 1, seen));
    seen.delete(value);
    return copy;
  }
  if (!isPlainObject(value)) {
    return INVALID_PAYLOAD_VALUE;
  }

  seen.add(value);
  const copy: Record<string, unknown> = {};
  let keys = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    if (keys >= MAX_SNAPSHOT_KEYS) {
      break;
    }
    const item = value[key];
    if (item === undefined) {
      continue;
    }
    copy[truncateString(key, MAX_SNAPSHOT_KEY_CHARS)] = copyPayloadValue(
      item,
      options,
      depth + 1,
      seen
    );
    keys += 1;
  }
  seen.delete(value);
  return copy;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const item of Object.values(value)) {
    deepFreeze(item);
  }
  return value;
}

type HookHeader = {
  eventId: string;
  event: HookEventName;
  operationId: string;
  scope: HookEnvelope["scope"];
  ownerSessionId: string;
  sessionId: string;
  turnId?: string;
  runId?: string;
  taskId?: string;
  occurredAt: number;
};

/** Reads each caller field once; later validation and delivery use this copy. */
function headerOf(event: HookEnvelope): Record<string, unknown> {
  return {
    eventId: event.eventId,
    event: event.event,
    operationId: event.operationId,
    scope: event.scope,
    ownerSessionId: event.ownerSessionId,
    sessionId: event.sessionId,
    turnId: event.turnId,
    runId: event.runId,
    taskId: event.taskId,
    occurredAt: event.occurredAt,
  };
}

function isValidHeader(value: Record<string, unknown>): value is HookHeader {
  if (!isBoundedId(value.eventId) || !isBoundedId(value.operationId)) {
    return false;
  }
  if (!isHookEventName(value.event)) {
    return false;
  }
  if (value.scope !== "main" && value.scope !== "subagent") {
    return false;
  }
  if (
    !isBoundedId(value.ownerSessionId) ||
    !isBoundedId(value.sessionId)
  ) {
    return false;
  }
  for (const field of ["turnId", "runId", "taskId"] as const) {
    if (value[field] !== undefined && !isBoundedId(value[field])) {
      return false;
    }
  }
  return (
    typeof value.occurredAt === "number" &&
    Number.isFinite(value.occurredAt) &&
    value.occurredAt >= 0
  );
}

function envelopeOf(
  header: HookHeader,
  payload: Readonly<Record<string, unknown>>
): HookEnvelope {
  return Object.freeze({
    eventId: header.eventId,
    event: header.event,
    operationId: header.operationId,
    scope: header.scope,
    ownerSessionId: header.ownerSessionId,
    sessionId: header.sessionId,
    ...(header.turnId === undefined ? {} : { turnId: header.turnId }),
    ...(header.runId === undefined ? {} : { runId: header.runId }),
    ...(header.taskId === undefined ? {} : { taskId: header.taskId }),
    occurredAt: header.occurredAt,
    payload,
  });
}

function registrationOf(input: HookRegistration): Registration {
  if (!isRecord(input)) {
    throw invalidConfiguration("hook registration must be an object");
  }
  if (!isBoundedId(input.id)) {
    throw invalidConfiguration("hook id must be a bounded non-empty string");
  }
  if (!Array.isArray(input.events) || input.events.length === 0) {
    throw invalidConfiguration("hook events must be a non-empty array");
  }
  const events = new Set<HookEventName>();
  for (const name of input.events) {
    if (!isHookEventName(name)) {
      throw invalidConfiguration(`unknown hook event: ${String(name)}`);
    }
    events.add(name);
  }
  if (typeof input.handle !== "function") {
    throw invalidConfiguration("hook handle must be a function");
  }
  if (!isPositiveInteger(input.timeoutMs)) {
    throw invalidConfiguration("hook timeoutMs must be a positive integer");
  }
  return {
    id: input.id,
    events,
    handle: input.handle,
    timeoutMs: input.timeoutMs,
    inFlight: 0,
    timedOutInFlight: 0,
  };
}

/**
 * Diagnostics carry a bounded standard code, never an arbitrary error message
 * or provider payload. Unrecognised codes collapse to `hook_error`.
 */
function errorCodeOf(error: unknown): string {
  try {
    if (isRecord(error) && isShortCode(error.code)) {
      return error.code;
    }
    if (isRecord(error) && isShortCode(error.name)) {
      return error.name;
    }
  } catch {
    // A throwing getter or proxy must not escape the rejection handler.
    return "hook_error";
  }
  return "hook_error";
}

/**
 * Bounded observational fan-out.
 *
 * `emit` validates a whitelisted payload, copies it into a frozen tree, and
 * enqueues it. A background drain dispatches events in enqueue order without
 * awaiting handler completion. Each handler has an independent deadline and
 * pending cap; after a timeout it receives no further events until the stuck
 * call settles. Timeout only ends the wait and signals cancellation; it does
 * not claim to terminate the handler.
 */
export function createHookManager(
  input?: HookManagerOptions
): HookManager {
  const options = resolveOptions(input);
  const registrations: Registration[] = [];
  const queue: QueueEntry[] = [];
  const resolveWaiters: Array<() => void> = [];
  const activeCancellations = new Set<(reason: unknown) => void>();

  let queuedBytes = 0;
  let totalInFlight = 0;
  let completed = 0;
  let failed = 0;
  let timedOut = 0;
  let dropped = 0;
  let lateSettled = 0;
  let disposed = false;
  let drainScheduled = false;

  const report = (): HookDrainReport => ({
    completed,
    failed,
    timedOut,
    dropped,
    pending: queue.length + totalInFlight,
  });

  const diagnose = (diagnostic: HookDiagnostic): void => {
    const sink = options.onError;
    if (sink === undefined) {
      return;
    }
    try {
      sink(diagnostic);
    } catch {
      // A diagnostic sink must never recurse into another failure report.
    }
  };

  const notifyWaiters = (): void => {
    if (queue.length > 0 || totalInFlight > 0) {
      return;
    }
    for (const resolve of resolveWaiters.splice(0)) {
      resolve();
    }
  };

  const invoke = (registration: Registration, event: HookEnvelope): void => {
    const controller = new AbortController();
    let timedOutHere = false;
    let settled = false;

    registration.inFlight += 1;
    totalInFlight += 1;

    const cancel = (reason: unknown): void => {
      if (!settled) {
        clearTimeout(timer);
        controller.abort(reason);
      }
    };
    activeCancellations.add(cancel);

    const timer = setTimeout(() => {
      timedOutHere = true;
      timedOut += 1;
      registration.timedOutInFlight += 1;
      controller.abort(new Error("hook timeout"));
      diagnose({
        kind: "hook_timeout",
        hookId: registration.id,
        event: event.event,
        operationId: event.operationId,
        errorCode: "hook_timeout",
      });
      notifyWaiters();
    }, registration.timeoutMs);

    const finish = (): void => {
      settled = true;
      clearTimeout(timer);
      activeCancellations.delete(cancel);
      registration.inFlight -= 1;
      if (timedOutHere) {
        registration.timedOutInFlight = Math.max(
          0,
          registration.timedOutInFlight - 1
        );
      }
      totalInFlight -= 1;
      notifyWaiters();
    };

    Promise.resolve()
      .then(() =>
        registration.handle(event as Readonly<HookEnvelope>, {
          signal: controller.signal,
        })
      )
      .then(
        () => {
          if (timedOutHere) {
            lateSettled += 1;
            diagnose({
              kind: "late_settled",
              hookId: registration.id,
              event: event.event,
              operationId: event.operationId,
            });
          } else {
            completed += 1;
          }
          finish();
        },
        (error) => {
          if (timedOutHere) {
            lateSettled += 1;
            diagnose({
              kind: "late_settled",
              hookId: registration.id,
              event: event.event,
              operationId: event.operationId,
              errorCode: "hook_timeout",
            });
          } else {
            failed += 1;
            diagnose({
              kind: "hook_error",
              hookId: registration.id,
              event: event.event,
              operationId: event.operationId,
              errorCode: errorCodeOf(error),
            });
          }
          finish();
        }
      );
  };

  const dispatch = (event: HookEnvelope): void => {
    for (const registration of [...registrations]) {
      if (!registration.events.has(event.event)) {
        continue;
      }
      if (registration.timedOutInFlight > 0) {
        dropped += 1;
        diagnose({
          kind: "handler_dropped",
          hookId: registration.id,
          event: event.event,
          operationId: event.operationId,
          errorCode: "paused",
        });
        continue;
      }
      if (registration.inFlight >= options.maxPendingPerHandler) {
        dropped += 1;
        diagnose({
          kind: "handler_dropped",
          hookId: registration.id,
          event: event.event,
          operationId: event.operationId,
          errorCode: "pending_limit",
        });
        continue;
      }
      invoke(registration, event);
    }
  };

  const drain = (): void => {
    drainScheduled = false;
    while (queue.length > 0) {
      const batch = queue.splice(0);
      for (const entry of batch) {
        queuedBytes -= entry.bytes;
        dispatch(entry.envelope);
      }
    }
    notifyWaiters();
  };

  const scheduleDrain = (): void => {
    if (drainScheduled) {
      return;
    }
    drainScheduled = true;
    void Promise.resolve().then(drain);
  };

  const flush = (flushInput: {
    deadlineAt: number;
    signal?: AbortSignal;
  }): Promise<HookDrainReport> => {
    if (flushInput.deadlineAt <= Date.now()) {
      return Promise.resolve(report());
    }
    if (queue.length === 0 && totalInFlight === 0) {
      return Promise.resolve(report());
    }
    return new Promise<HookDrainReport>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const settle = (): void => {
        clearTimeout(timer);
        flushInput.signal?.removeEventListener("abort", settle);
        const index = resolveWaiters.indexOf(settle);
        if (index >= 0) {
          resolveWaiters.splice(index, 1);
        }
        resolve(report());
      };

      timer = setTimeout(
        settle,
        Math.max(0, flushInput.deadlineAt - Date.now())
      );
      if (flushInput.signal !== undefined) {
        if (flushInput.signal.aborted) {
          settle();
          return;
        }
        flushInput.signal.addEventListener("abort", settle, { once: true });
      }
      resolveWaiters.push(settle);
      notifyWaiters();
    });
  };

  return {
    register(registration) {
      if (disposed) {
        throw invalidConfiguration("hook manager is disposed");
      }
      const parsed = registrationOf(registration);
      if (registrations.length >= options.maxHandlers) {
        throw invalidConfiguration(
          `at most ${options.maxHandlers} handlers may be registered`
        );
      }
      if (registrations.some((item) => item.id === parsed.id)) {
        throw invalidConfiguration(`hook already registered: ${parsed.id}`);
      }
      registrations.push(parsed);
      return () => {
        const index = registrations.indexOf(parsed);
        if (index >= 0) {
          registrations.splice(index, 1);
        }
      };
    },

    emit(event) {
      if (disposed) {
        dropped += 1;
        return { accepted: false, reason: "disposed" };
      }
      let envelope: HookEnvelope;
      let bytes: number;
      try {
        const header = headerOf(event);
        const rawPayload = event.payload;
        if (!isValidHeader(header) || !isPlainObject(rawPayload)) {
          dropped += 1;
          return { accepted: false, reason: "invalid_event" };
        }
        const snapshot = copyPayloadValue(
          rawPayload,
          options,
          0,
          new WeakSet()
        );
        if (
          !isPlainObject(snapshot) ||
          !isValidPayload(header.event, snapshot)
        ) {
          dropped += 1;
          return { accepted: false, reason: "invalid_event" };
        }
        envelope = envelopeOf(header, deepFreeze(snapshot));
        bytes = Buffer.byteLength(JSON.stringify(envelope));
      } catch {
        // A hostile getter or unserialisable value is rejected, never thrown.
        dropped += 1;
        return { accepted: false, reason: "invalid_event" };
      }
      if (bytes > options.maxEventBytes) {
        dropped += 1;
        return { accepted: false, reason: "invalid_event" };
      }
      if (
        queue.length >= options.maxQueuedEvents ||
        queuedBytes + bytes > options.maxQueuedBytes
      ) {
        dropped += 1;
        diagnose({
          kind: "hook_dropped",
          event: envelope.event,
          operationId: envelope.operationId,
          errorCode: "queue_full",
        });
        return { accepted: false, reason: "queue_full" };
      }

      queue.push({ envelope, bytes });
      queuedBytes += bytes;
      scheduleDrain();
      return { accepted: true };
    },

    flush,

    stats(): HookManagerStats {
      return {
        ...report(),
        queuedEvents: queue.length,
        queuedBytes,
        inFlight: totalInFlight,
        registeredHandlers: registrations.length,
        lateSettled,
      };
    },

    async dispose() {
      if (disposed) {
        return report();
      }
      disposed = true;
      const deadlineAt = Date.now() + options.disposeDeadlineMs;
      if (deadlineAt > Date.now()) {
        await flush({ deadlineAt });
      }
      const leftover = queue.splice(0);
      dropped += leftover.length;
      queuedBytes -= leftover.reduce((sum, entry) => sum + entry.bytes, 0);
      const cancels = [...activeCancellations];
      activeCancellations.clear();
      for (const cancel of cancels) {
        cancel(new Error("hook manager disposed"));
      }
      return report();
    },
  };
}

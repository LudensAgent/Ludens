import {
  ExecutionError,
  invalidExecutionInput,
} from "@ludens/core/execution/errors.ts";
import {
  EXECUTION_ACTORS,
  EXECUTION_KNOWLEDGE_STATES,
  EXECUTION_LAUNCH_PHASES,
  EXECUTION_REF_SYNC_STATES,
  EXECUTION_STATUSES,
  EXTERNAL_EXECUTION_EVENT_TYPES,
  NOTICE_DELIVERY_STAGES,
  isExecutionTerminalStatus,
} from "@ludens/core/execution/types.ts";
import type {
  ExecutionAccessContext,
  ExecutionActor,
  ExecutionBinding,
  ExecutionOrigin,
  ExecutionProgress,
  ExecutionSnapshot,
  ExecutionStartRequest,
  ExecutionValidity,
  ExternalCancelReply,
  ExternalExecutionEvent,
  ExternalExecutionEventType,
  ExternalExecutionRequest,
  ExternalStartReply,
  ExternalStatusReply,
  ExecutionCancelIntent,
  ExecutionControlRecord,
  ExecutionKnowledge,
  ExecutionLaunchPhase,
  ExecutionNotice,
  ExecutionRefSync,
  NoticeDeliveryRecord,
  NoticeDeliveryStage,
} from "@ludens/core/execution/types.ts";
import {
  isPlainObject,
} from "@ludens/core/protocol/guards.ts";

export const EXECUTION_LIMITS = Object.freeze({
  maxIdLength: 256,
  maxCapabilityLength: 256,
  maxSummaryLength: 2_000,
  maxResultRefs: 32,
  maxResultRefLength: 512,
  maxProgressStageLength: 128,
  maxErrorCodeLength: 128,
  maxErrorLength: 1_000,
  maxResourceKeys: 32,
  maxResourceKeyLength: 256,
  maxArgumentsDepth: 8,
  maxArgumentsNodes: 1_000,
  maxArgumentsBytes: 16_384,
  maxNotifications: 32,
  maxObservationIds: 32,
});

const {
  maxIdLength,
  maxCapabilityLength,
  maxSummaryLength,
  maxResultRefs,
  maxResultRefLength,
  maxProgressStageLength,
  maxErrorCodeLength,
  maxErrorLength,
  maxResourceKeys,
  maxResourceKeyLength,
  maxArgumentsDepth,
  maxArgumentsNodes,
  maxArgumentsBytes,
  maxNotifications,
  maxObservationIds,
} = EXECUTION_LIMITS;

function readString(
  value: unknown,
  label: string,
  maxLength: number
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidExecutionInput(
      `${label} must be a non-empty string`
    );
  }
  if (value.length > maxLength) {
    throw invalidExecutionInput(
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
    throw invalidExecutionInput(`${label} is invalid`);
  }
  return value as T;
}

function readNonNegativeNumber(
  value: unknown,
  label: string
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw invalidExecutionInput(
      `${label} must be a non-negative finite number`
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
  if (nodes.count > maxArgumentsNodes) {
    throw invalidExecutionInput(
      `${label} must contain at most ${maxArgumentsNodes} values`
    );
  }
  if (depth > maxArgumentsDepth) {
    throw invalidExecutionInput(
      `${label} must be at most ${maxArgumentsDepth} levels deep`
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
      throw invalidExecutionInput(
        `${label} must be JSON-serializable`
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
  throw invalidExecutionInput(
    `${label} must be JSON-serializable`
  );
}

export function validateExecutionArguments(
  input: unknown
): Record<string, unknown> {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution arguments must be a plain object"
    );
  }
  const nodes = { count: 0 };
  try {
    assertBoundedJson(input, "execution arguments", 0, nodes);
    const serialized = JSON.stringify(input);
    if (
      serialized === undefined ||
      Buffer.byteLength(serialized, "utf8") > maxArgumentsBytes
    ) {
      throw invalidExecutionInput(
        `execution arguments must be at most ${maxArgumentsBytes} bytes`
      );
    }
  } catch (error) {
    if (error instanceof ExecutionError) {
      throw error;
    }
    throw invalidExecutionInput(
      "execution arguments must be JSON-serializable",
      {
        error:
          error instanceof Error ? error.message : String(error),
      }
    );
  }
  return input;
}

export function validateExecutionOrigin(
  input: unknown
): ExecutionOrigin {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution origin must be an object"
    );
  }
  return {
    sessionId: readString(
      input.sessionId,
      "origin.sessionId",
      maxIdLength
    ),
    turnId: readString(input.turnId, "origin.turnId", maxIdLength),
    runId: readString(input.runId, "origin.runId", maxIdLength),
    toolCallId: readString(
      input.toolCallId,
      "origin.toolCallId",
      maxIdLength
    ),
  };
}

export function validateExecutionBinding(
  input: unknown
): ExecutionBinding {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution binding must be an object"
    );
  }
  return {
    portId: readString(
      input.portId,
      "binding.portId",
      maxIdLength
    ),
    scopeId: readString(
      input.scopeId,
      "binding.scopeId",
      maxIdLength
    ),
  };
}

export function validateExecutionAccessContext(
  input: unknown
): ExecutionAccessContext {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution access context must be an object"
    );
  }
  return {
    sessionId: readString(
      input.sessionId,
      "access.sessionId",
      maxIdLength
    ),
    actor: readEnum<ExecutionActor>(
      input.actor,
      EXECUTION_ACTORS,
      "access.actor"
    ),
    ...(input.authorizationRef === undefined
      ? {}
      : {
          authorizationRef: readString(
            input.authorizationRef,
            "access.authorizationRef",
            maxIdLength
          ),
        }),
  };
}

export function validateExecutionValidity(
  input: unknown
): ExecutionValidity | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution validity must be an object"
    );
  }
  const result: ExecutionValidity = {
    ...(input.decisionVersion === undefined
      ? {}
      : {
          decisionVersion: readString(
            input.decisionVersion,
            "validity.decisionVersion",
            maxIdLength
          ),
        }),
    ...(input.worldRevision === undefined
      ? {}
      : {
          worldRevision: readString(
            input.worldRevision,
            "validity.worldRevision",
            maxIdLength
          ),
        }),
    ...(input.observedAt === undefined
      ? {}
      : {
          observedAt: readNonNegativeNumber(
            input.observedAt,
            "validity.observedAt"
          ),
        }),
    ...(input.notAfter === undefined
      ? {}
      : {
          notAfter: readNonNegativeNumber(
            input.notAfter,
            "validity.notAfter"
          ),
        }),
  };
  return Object.keys(result).length === 0 ? undefined : result;
}

/**
 * Bounds the raw array before deduplicating in first-seen order, so a long
 * duplicate list cannot bypass the count limit.
 */
function readUniqueStrings(
  input: unknown,
  label: string,
  maxLength: number,
  maxCount: number
): string[] {
  if (!Array.isArray(input)) {
    throw invalidExecutionInput(`${label} must be an array`);
  }
  if (input.length > maxCount) {
    throw invalidExecutionInput(
      `${label} must contain at most ${maxCount} entries`
    );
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
  return items;
}

export function validateExecutionStartRequest(
  input: unknown
): ExecutionStartRequest {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution start request must be an object"
    );
  }
  const origin = validateExecutionOrigin(input);
  const validity = validateExecutionValidity(input.validity);
  const resourceKeys =
    input.resourceKeys === undefined
      ? undefined
      : readUniqueStrings(
          input.resourceKeys,
          "resourceKeys",
          maxResourceKeyLength,
          maxResourceKeys
        );

  return {
    ...origin,
    capability: readString(
      input.capability,
      "capability",
      maxCapabilityLength
    ),
    arguments: validateExecutionArguments(input.arguments),
    ...(validity === undefined ? {} : { validity }),
    ...(input.idempotencyKey === undefined
      ? {}
      : {
          idempotencyKey: readString(
            input.idempotencyKey,
            "idempotencyKey",
            maxIdLength
          ),
        }),
    ...(resourceKeys === undefined
      ? {}
      : { resourceKeys }),
  };
}

export function validateExecutionProgress(
  input: unknown
): ExecutionProgress {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution progress must be an object"
    );
  }
  let fraction: number | undefined;
  if (input.fraction !== undefined) {
    if (
      typeof input.fraction !== "number" ||
      !Number.isFinite(input.fraction) ||
      input.fraction < 0 ||
      input.fraction > 1
    ) {
      throw invalidExecutionInput(
        "progress.fraction must be between 0 and 1"
      );
    }
    fraction = input.fraction;
  }
  return {
    ...(input.stage === undefined
      ? {}
      : {
          stage: readString(
            input.stage,
            "progress.stage",
            maxProgressStageLength
          ),
        }),
    ...(fraction === undefined ? {} : { fraction }),
    summary: readString(
      input.summary,
      "progress.summary",
      maxSummaryLength
    ),
  };
}

export function validateExecutionSnapshot(
  input: unknown
): ExecutionSnapshot {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution snapshot must be an object"
    );
  }
  let progress: ExecutionProgress | undefined;
  if (input.progress !== undefined) {
    progress = validateExecutionProgress(input.progress);
  }
  let error: { code: string; message: string } | undefined;
  if (input.error !== undefined) {
    if (!isPlainObject(input.error)) {
      throw invalidExecutionInput(
        "snapshot.error must be an object"
      );
    }
    error = {
      code: readString(
        input.error.code,
        "snapshot.error.code",
        maxErrorCodeLength
      ),
      message: readString(
        input.error.message,
        "snapshot.error.message",
        maxErrorLength
      ),
    };
  }

  return {
    executionId: readString(
      input.executionId,
      "snapshot.executionId",
      maxIdLength
    ),
    status: readEnum(
      input.status,
      EXECUTION_STATUSES,
      "snapshot.status"
    ),
    ...(input.revision === undefined
      ? {}
      : {
          revision: readNonNegativeNumber(
            input.revision,
            "snapshot.revision"
          ),
        }),
    observedAt: readNonNegativeNumber(
      input.observedAt,
      "snapshot.observedAt"
    ),
    summary: readString(
      input.summary,
      "snapshot.summary",
      maxSummaryLength
    ),
    ...(input.resultRefs === undefined
      ? {}
      : {
          resultRefs: readUniqueStrings(
            input.resultRefs,
            "snapshot.resultRefs",
            maxResultRefLength,
            maxResultRefs
          ),
        }),
    ...(progress === undefined ? {} : { progress }),
    ...(error === undefined ? {} : { error }),
  };
}

export function validateExternalExecutionEvent(
  input: unknown
): ExternalExecutionEvent {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "external execution event must be an object"
    );
  }
  const type = readEnum<ExternalExecutionEventType>(
    input.type,
    EXTERNAL_EXECUTION_EVENT_TYPES,
    "event.type"
  );
  const executionId = readString(
    input.executionId,
    "event.executionId",
    maxIdLength
  );
  let snapshot: ExecutionSnapshot | undefined;
  if (input.snapshot !== undefined) {
    snapshot = validateExecutionSnapshot(input.snapshot);
    if (snapshot.executionId !== executionId) {
      throw invalidExecutionInput(
        "event.snapshot.executionId must match event.executionId"
      );
    }
    if (
      isExecutionTerminalStatus(type) &&
      snapshot.status !== type
    ) {
      throw invalidExecutionInput(
        "terminal event type must match snapshot.status"
      );
    }
    if (
      type === "progress" &&
      isExecutionTerminalStatus(snapshot.status)
    ) {
      throw invalidExecutionInput(
        "progress event cannot carry a terminal snapshot"
      );
    }
  }

  return {
    eventId: readString(
      input.eventId,
      "event.eventId",
      maxIdLength
    ),
    executionId,
    revision: readNonNegativeNumber(
      input.revision,
      "event.revision"
    ),
    occurredAt: readNonNegativeNumber(
      input.occurredAt,
      "event.occurredAt"
    ),
    type,
    summary: readString(
      input.summary,
      "event.summary",
      maxSummaryLength
    ),
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(input.resultRefs === undefined
      ? {}
      : {
          resultRefs: readUniqueStrings(
            input.resultRefs,
            "event.resultRefs",
            maxResultRefLength,
            maxResultRefs
          ),
        }),
  };
}

export function validateExternalExecutionRequest(
  input: unknown,
  expectedBinding?: ExecutionBinding
): ExternalExecutionRequest {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "external execution request must be an object"
    );
  }
  const start = validateExecutionStartRequest(input);
  const binding = validateExecutionBinding(input.binding);
  if (
    expectedBinding !== undefined &&
    (binding.portId !== expectedBinding.portId ||
      binding.scopeId !== expectedBinding.scopeId)
  ) {
    throw invalidExecutionInput(
      "external execution binding does not match the Port binding"
    );
  }
  return {
    ...start,
    executionId: readString(
      input.executionId,
      "external executionId",
      maxIdLength
    ),
    binding,
    idempotencyKey: readString(
      input.idempotencyKey,
      "external idempotencyKey",
      maxIdLength
    ),
    requestFingerprint: readString(
      input.requestFingerprint,
      "external requestFingerprint",
      maxIdLength
    ),
  };
}

function readSnapshotFor(
  input: unknown,
  expectedExecutionId: string,
  label: string
): ExecutionSnapshot {
  const snapshot = validateExecutionSnapshot(input);
  if (snapshot.executionId !== expectedExecutionId) {
    throw invalidExecutionInput(
      `${label}.executionId must match the execution`
    );
  }
  return snapshot;
}

export function validateExternalStartReply(
  input: unknown,
  expectedExecutionId: string
): ExternalStartReply {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "external start reply must be an object"
    );
  }
  switch (input.kind) {
    case "accepted": {
      const snapshot = readSnapshotFor(
        input.snapshot,
        expectedExecutionId,
        "start reply snapshot"
      );
      if (snapshot.status === "unknown") {
        throw invalidExecutionInput(
          "accepted start reply cannot carry an unknown snapshot"
        );
      }
      return { kind: "accepted", snapshot };
    }
    case "rejected":
      return {
        kind: "rejected",
        code: readString(
          input.code,
          "start reply code",
          maxErrorCodeLength
        ),
        reason: readString(
          input.reason,
          "start reply reason",
          maxErrorLength
        ),
      };
    default:
      throw invalidExecutionInput(
        "external start reply kind is invalid"
      );
  }
}

export function validateExternalStatusReply(
  input: unknown,
  expectedExecutionId: string
): ExternalStatusReply {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "external status reply must be an object"
    );
  }
  switch (input.kind) {
    case "known":
      return {
        kind: "known",
        snapshot: readSnapshotFor(
          input.snapshot,
          expectedExecutionId,
          "status reply snapshot"
        ),
      };
    case "unknown":
      return {
        kind: "unknown",
        reason: readString(
          input.reason,
          "status reply reason",
          maxErrorLength
        ),
      };
    default:
      throw invalidExecutionInput(
        "external status reply kind is invalid"
      );
  }
}

export function validateExternalCancelReply(
  input: unknown,
  expectedExecutionId: string
): ExternalCancelReply {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "external cancel reply must be an object"
    );
  }
  switch (input.kind) {
    case "requested":
      return { kind: "requested" };
    case "terminal": {
      const snapshot = readSnapshotFor(
        input.snapshot,
        expectedExecutionId,
        "cancel reply snapshot"
      );
      if (!isExecutionTerminalStatus(snapshot.status)) {
        throw invalidExecutionInput(
          "cancel terminal reply requires a terminal snapshot"
        );
      }
      return { kind: "terminal", snapshot };
    }
    case "unsupported":
      return {
        kind: "unsupported",
        reason: readString(
          input.reason,
          "cancel reply reason",
          maxErrorLength
        ),
      };
    default:
      throw invalidExecutionInput(
        "external cancel reply kind is invalid"
      );
  }
}

export function validateExecutionCancelRequest(input: unknown): {
  requestId: string;
  reason: string;
} {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution cancel request must be an object"
    );
  }
  return {
    requestId: readString(
      input.requestId,
      "cancel.requestId",
      maxIdLength
    ),
    reason: readString(
      input.reason,
      "cancel.reason",
      maxErrorLength
    ),
  };
}

function readNonNegativeInteger(
  value: unknown,
  label: string
): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw invalidExecutionInput(
      `${label} must be a non-negative finite integer`
    );
  }
  return value as number;
}

const NOTICE_TYPES = [
  "completed",
  "failed",
  "cancelled",
  "important_event",
] as const;

export function validateExecutionNotice(
  input: unknown
): ExecutionNotice {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution notice must be an object"
    );
  }
  return {
    id: readString(input.id, "notice.id", maxIdLength),
    executionId: readString(
      input.executionId,
      "notice.executionId",
      maxIdLength
    ),
    origin: validateExecutionOrigin(input.origin),
    ...(input.revision === undefined
      ? {}
      : {
          revision: readNonNegativeNumber(
            input.revision,
            "notice.revision"
          ),
        }),
    type: readEnum(input.type, NOTICE_TYPES, "notice.type"),
    occurredAt: readNonNegativeNumber(
      input.occurredAt,
      "notice.occurredAt"
    ),
    summary: readString(
      input.summary,
      "notice.summary",
      maxSummaryLength
    ),
    resultRefs: readUniqueStrings(
      input.resultRefs,
      "notice.resultRefs",
      maxResultRefLength,
      maxResultRefs
    ),
  };
}

const CANCEL_INTENT_STATES = [
  "pending",
  "requested",
  "confirmed",
  "unsupported",
] as const;

export function validateExecutionCancelIntent(
  input: unknown
): ExecutionCancelIntent {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "cancel intent must be an object"
    );
  }
  return {
    requestId: readString(
      input.requestId,
      "cancelIntent.requestId",
      maxIdLength
    ),
    reason: readString(
      input.reason,
      "cancelIntent.reason",
      maxErrorLength
    ),
    actor: readEnum<ExecutionActor>(
      input.actor,
      EXECUTION_ACTORS,
      "cancelIntent.actor"
    ),
    state: readEnum(
      input.state,
      CANCEL_INTENT_STATES,
      "cancelIntent.state"
    ),
  };
}

export function validateNoticeDeliveryRecord(
  input: unknown
): NoticeDeliveryRecord {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "notice delivery record must be an object"
    );
  }
  return {
    notice: validateExecutionNotice(input.notice),
    stage: readEnum<NoticeDeliveryStage>(
      input.stage,
      NOTICE_DELIVERY_STAGES,
      "delivery.stage"
    ),
    ...(input.observationMessageIds === undefined
      ? {}
      : {
          observationMessageIds: readUniqueStrings(
            input.observationMessageIds,
            "delivery.observationMessageIds",
            maxIdLength,
            maxObservationIds
          ),
        }),
    ...(input.turnId === undefined
      ? {}
      : {
          turnId: readString(
            input.turnId,
            "delivery.turnId",
            maxIdLength
          ),
        }),
    ...(input.runId === undefined
      ? {}
      : {
          runId: readString(
            input.runId,
            "delivery.runId",
            maxIdLength
          ),
        }),
    attempts: readNonNegativeInteger(
      input.attempts,
      "delivery.attempts"
    ),
    ...(input.nextAttemptAt === undefined
      ? {}
      : {
          nextAttemptAt: readNonNegativeNumber(
            input.nextAttemptAt,
            "delivery.nextAttemptAt"
          ),
        }),
    ...(input.settledReason === undefined
      ? {}
      : {
          settledReason: readString(
            input.settledReason,
            "delivery.settledReason",
            maxErrorLength
          ),
        }),
    ...(input.lastError === undefined
      ? {}
      : {
          lastError: readString(
            input.lastError,
            "delivery.lastError",
            maxErrorLength
          ),
        }),
  };
}

export function validateExecutionControlRecord(
  input: unknown
): ExecutionControlRecord {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "execution control record must be an object"
    );
  }
  const executionId = readString(
    input.executionId,
    "control.executionId",
    maxIdLength
  );
  const origin = validateExecutionOrigin(input.origin);
  const createdAt = readNonNegativeNumber(
    input.createdAt,
    "control.createdAt"
  );
  const updatedAt = readNonNegativeNumber(
    input.updatedAt,
    "control.updatedAt"
  );
  if (updatedAt < createdAt) {
    throw invalidExecutionInput(
      "control.updatedAt must be >= createdAt"
    );
  }

  let lastKnown: ExecutionSnapshot | undefined;
  if (input.lastKnown !== undefined) {
    lastKnown = validateExecutionSnapshot(input.lastKnown);
    if (lastKnown.executionId !== executionId) {
      throw invalidExecutionInput(
        "control.lastKnown.executionId must match control.executionId"
      );
    }
  }

  if (!Array.isArray(input.notifications)) {
    throw invalidExecutionInput(
      "control.notifications must be an array"
    );
  }
  if (input.notifications.length > maxNotifications) {
    throw invalidExecutionInput(
      `control.notifications must contain at most ${maxNotifications} entries`
    );
  }
  const notifications = input.notifications.map((item) => {
    const delivery = validateNoticeDeliveryRecord(item);
    if (delivery.notice.executionId !== executionId) {
      throw invalidExecutionInput(
        "notice.executionId must match control.executionId"
      );
    }
    if (
      delivery.notice.origin.sessionId !== origin.sessionId ||
      delivery.notice.origin.turnId !== origin.turnId ||
      delivery.notice.origin.runId !== origin.runId ||
      delivery.notice.origin.toolCallId !== origin.toolCallId
    ) {
      throw invalidExecutionInput(
        "notice.origin must match control.origin"
      );
    }
    return delivery;
  });

  let cancelIntent: ExecutionCancelIntent | undefined;
  if (input.cancelIntent !== undefined) {
    cancelIntent = validateExecutionCancelIntent(input.cancelIntent);
  }
  let lastIssue: { code: string; message: string } | undefined;
  if (input.lastIssue !== undefined) {
    if (!isPlainObject(input.lastIssue)) {
      throw invalidExecutionInput(
        "control.lastIssue must be an object"
      );
    }
    lastIssue = {
      code: readString(
        input.lastIssue.code,
        "control.lastIssue.code",
        maxErrorCodeLength
      ),
      message: readString(
        input.lastIssue.message,
        "control.lastIssue.message",
        maxErrorLength
      ),
    };
  }
  const validity = validateExecutionValidity(input.validity);

  return {
    executionId,
    origin,
    binding: validateExecutionBinding(input.binding),
    capability: readString(
      input.capability,
      "control.capability",
      maxCapabilityLength
    ),
    idempotencyKey: readString(
      input.idempotencyKey,
      "control.idempotencyKey",
      maxIdLength
    ),
    requestFingerprint: readString(
      input.requestFingerprint,
      "control.requestFingerprint",
      maxIdLength
    ),
    resourceKeys: readUniqueStrings(
      input.resourceKeys,
      "control.resourceKeys",
      maxResourceKeyLength,
      maxResourceKeys
    ),
    ...(validity === undefined ? {} : { validity }),
    version: readNonNegativeInteger(
      input.version,
      "control.version"
    ),
    phase: readEnum<ExecutionLaunchPhase>(
      input.phase,
      EXECUTION_LAUNCH_PHASES,
      "control.phase"
    ),
    createdAt,
    updatedAt,
    knowledge: readEnum<ExecutionKnowledge>(
      input.knowledge,
      EXECUTION_KNOWLEDGE_STATES,
      "control.knowledge"
    ),
    ...(lastKnown === undefined ? {} : { lastKnown }),
    refSync: readEnum<ExecutionRefSync>(
      input.refSync,
      EXECUTION_REF_SYNC_STATES,
      "control.refSync"
    ),
    ...(cancelIntent === undefined ? {} : { cancelIntent }),
    notifications,
    ...(lastIssue === undefined ? {} : { lastIssue }),
  };
}

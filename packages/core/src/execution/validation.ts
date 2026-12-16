import {
  ExecutionError,
  invalidExecutionInput,
} from "@ludensagent/core/execution/errors.ts";
import {
  EXECUTION_ACTORS,
  EXECUTION_KNOWLEDGE_STATES,
  EXECUTION_LAUNCH_PHASES,
  EXECUTION_REF_SYNC_STATES,
  EXECUTION_STATUSES,
  EXTERNAL_EXECUTION_EVENT_TYPES,
  NOTICE_DELIVERY_STAGES,
  isExecutionSnapshotSettled,
  isExecutionTerminalStatus,
  isSettledUnknownSnapshot,
} from "@ludensagent/core/execution/types.ts";
import type {
  ExecutionAccessContext,
  ExecutionActor,
  ExecutionBinding,
  ExecutionOrigin,
  ExecutionProgress,
  ExecutionProgressEvidence,
  ExecutionProgressHistory,
  ExecutionProgressOperationWatermark,
  ExecutionProgressRecord,
  ExecutionProgressReplay,
  ExecutionProgressSequenceGap,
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
} from "@ludensagent/core/execution/types.ts";
import {
  isPlainObject,
} from "@ludensagent/core/protocol/guards.ts";

export const EXECUTION_LIMITS = Object.freeze({
  maxIdLength: 256,
  maxCapabilityLength: 256,
  maxSummaryLength: 2_000,
  maxResultRefs: 32,
  maxResultRefLength: 512,
  maxProgressStageLength: 128,
  maxProgressEnvironmentLength: 256,
  maxProgressReplayPages: 8,
  maxProgressReplayEvents: 256,
  maxProgressReplayPageSize: 32,
  maxCasRetries: 3,
  /** One bound for both accepted evidence and persisted history. */
  maxProgressSummaryLength: 1_024,
  maxErrorCodeLength: 128,
  maxErrorLength: 1_000,
  maxResourceKeys: 32,
  maxResourceKeyLength: 256,
  maxArgumentsDepth: 8,
  maxArgumentsNodes: 1_000,
  maxArgumentsBytes: 16_384,
  maxNotifications: 32,
  maxObservationIds: 32,
  maxProgressHistory: 32,
  maxProgressPage: 50,
  maxProgressGaps: 4,
  maxProgressWatermarks: 64,
});

const {
  maxIdLength,
  maxCapabilityLength,
  maxSummaryLength,
  maxResultRefs,
  maxResultRefLength,
  maxProgressStageLength,
  maxProgressSummaryLength,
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
      maxProgressSummaryLength
    ),
  };
}

/** Coalescing facts shared by accepted evidence and persisted records. */
function validateProgressRangeFields(
  input: Record<string, unknown>,
  operationSequence: number,
  label: string
): {
  firstOperationSequence?: number;
  coalescedCount?: number;
  gap?: ExecutionProgressSequenceGap;
} {
  const first =
    input.firstOperationSequence === undefined
      ? undefined
      : readNonNegativeInteger(
          input.firstOperationSequence,
          `${label}.firstOperationSequence`
        );
  if (first !== undefined && (first < 1 || first > operationSequence)) {
    throw invalidExecutionInput(
      `${label}.firstOperationSequence must be within [1, operationSequence]`
    );
  }
  const coalescedCount =
    input.coalescedCount === undefined
      ? undefined
      : readNonNegativeInteger(
          input.coalescedCount,
          `${label}.coalescedCount`
        );
  if (coalescedCount !== undefined && coalescedCount < 1) {
    throw invalidExecutionInput(`${label}.coalescedCount must be at least 1`);
  }
  if (coalescedCount !== undefined && coalescedCount > 1 && first === undefined) {
    throw invalidExecutionInput(
      `${label}.firstOperationSequence is required when coalescedCount > 1`
    );
  }
  if (input.gaps !== undefined && input.gap !== undefined) {
    throw invalidExecutionInput(
      `${label}.gaps and the legacy ${label}.gap cannot both be set`
    );
  }
  const rawGaps =
    input.gaps !== undefined
      ? input.gaps
      : input.gap !== undefined
        ? [input.gap]
        : undefined;
  let gaps: readonly ExecutionProgressSequenceGap[] | undefined;
  if (rawGaps !== undefined) {
    if (!Array.isArray(rawGaps)) {
      throw invalidExecutionInput(`${label}.gaps must be an array`);
    }
    if (rawGaps.length > MAX_PROGRESS_GAPS) {
      throw invalidExecutionInput(
        `${label}.gaps must contain at most ${MAX_PROGRESS_GAPS} ranges`
      );
    }
    let previousTo = 0;
    gaps = Object.freeze(
      rawGaps.map((raw, index) => {
        const rangeLabel = `${label}.gaps[${index}]`;
        if (!isPlainObject(raw)) {
          throw invalidExecutionInput(`${rangeLabel} must be an object`);
        }
        const fromSequence = readNonNegativeInteger(
          raw.fromSequence,
          `${rangeLabel}.fromSequence`
        );
        const toSequence = readNonNegativeInteger(
          raw.toSequence,
          `${rangeLabel}.toSequence`
        );
        if (
          fromSequence < 1 ||
          fromSequence > toSequence ||
          toSequence >= operationSequence ||
          fromSequence <= previousTo ||
          (first !== undefined &&
            fromSequence < first &&
            first <= toSequence)
        ) {
          throw invalidExecutionInput(
            `${rangeLabel} must describe exact missing sequences before the record's sequence`
          );
        }
        previousTo = toSequence;
        return Object.freeze({ fromSequence, toSequence });
      })
    );
  }
  let gapSummaryTruncated: boolean | undefined;
  if (input.gapSummaryTruncated !== undefined) {
    if (typeof input.gapSummaryTruncated !== "boolean") {
      throw invalidExecutionInput(
        `${label}.gapSummaryTruncated must be a boolean`
      );
    }
    gapSummaryTruncated = input.gapSummaryTruncated;
  }
  const truncated = gapSummaryTruncated === true;
  if (truncated && gaps === undefined) {
    throw invalidExecutionInput(
      `${label}.gapSummaryTruncated requires gaps`
    );
  }
  return {
    ...(first === undefined ? {} : { firstOperationSequence: first }),
    ...(coalescedCount === undefined ? {} : { coalescedCount }),
    ...(gaps === undefined ? {} : { gaps }),
    ...(truncated ? { gapSummaryTruncated: true } : {}),
  };
}

/**
 * Validate ordinary progress evidence carried on an external event. It is
 * execution-scoped evidence, not a snapshot and not a terminal Notice.
 */
export function validateExecutionProgressEvidence(
  input: unknown
): ExecutionProgressEvidence {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput("event.progress must be an object");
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
  const operationSequence = readNonNegativeInteger(
    input.operationSequence,
    "progress.operationSequence"
  );
  return Object.freeze({
    eventId: readString(
      input.eventId,
      "progress.eventId",
      maxIdLength
    ),
    occurredAt: readNonNegativeNumber(
      input.occurredAt,
      "progress.occurredAt"
    ),
    operationId: readString(
      input.operationId,
      "progress.operationId",
      maxIdLength
    ),
    callId: readString(input.callId, "progress.callId", maxIdLength),
    path: readString(input.path, "progress.path", maxIdLength),
    operationSequence,
    ...(input.environmentRevision === undefined
      ? {}
      : {
          environmentRevision: readString(
            input.environmentRevision,
            "progress.environmentRevision",
            EXECUTION_LIMITS.maxProgressEnvironmentLength
          ),
        }),
    ...validateProgressRangeFields(input, operationSequence, "progress"),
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
      maxProgressSummaryLength
    ),
  });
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

  const status = readEnum(
    input.status,
    EXECUTION_STATUSES,
    "snapshot.status"
  );
  let settled: boolean | undefined;
  if (input.settled !== undefined) {
    if (typeof input.settled !== "boolean") {
      throw invalidExecutionInput("snapshot.settled must be a boolean");
    }
    settled = input.settled;
  }
  if (settled === true && (status === "queued" || status === "running")) {
    throw invalidExecutionInput(
      "active execution snapshot cannot be marked settled"
    );
  }
  if (settled === false && isExecutionTerminalStatus(status)) {
    throw invalidExecutionInput(
      "terminal execution snapshot cannot be marked unsettled"
    );
  }

  return {
    executionId: readString(
      input.executionId,
      "snapshot.executionId",
      maxIdLength
    ),
    status,
    ...(settled === undefined ? {} : { settled }),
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
      isExecutionSnapshotSettled(snapshot)
    ) {
      throw invalidExecutionInput(
        "progress event cannot carry a terminal snapshot"
      );
    }
  }

  let progress: ExecutionProgressEvidence | undefined;
  if (input.progress !== undefined) {
    if (type !== "progress") {
      throw invalidExecutionInput(
        "only a progress event can carry progress evidence"
      );
    }
    progress = validateExecutionProgressEvidence(input.progress);
    if (
      typeof input.revision !== "number" ||
      !Number.isInteger(input.revision) ||
      input.revision < 1
    ) {
      throw invalidExecutionInput(
        "progress event revision must be a positive integer"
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
    ...(progress === undefined ? {} : { progress }),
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
      if (
        snapshot.status === "unknown" &&
        !isSettledUnknownSnapshot(snapshot)
      ) {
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
  const progressHistory =
    input.progressHistory === undefined
      ? undefined
      : validateExecutionProgressHistory(input.progressHistory);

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
    ...(progressHistory === undefined ? {} : { progressHistory }),
    ...(lastIssue === undefined ? {} : { lastIssue }),
  };
}

const MAX_PROGRESS_HISTORY = EXECUTION_LIMITS.maxProgressHistory;
const MAX_PROGRESS_GAPS = EXECUTION_LIMITS.maxProgressGaps;
const MAX_PROGRESS_WATERMARKS = EXECUTION_LIMITS.maxProgressWatermarks;

/**
 * Validate one bounded execution progress history. Optional additive field:
 * older journals without it remain valid, and a history that exceeds the cap
 * is rejected rather than silently truncated during validation.
 */
export function validateExecutionProgressHistory(
  input: unknown
): ExecutionProgressHistory {
  if (!isPlainObject(input)) {
    throw invalidExecutionInput(
      "control.progressHistory must be an object"
    );
  }
  if (!Array.isArray(input.items)) {
    throw invalidExecutionInput(
      "control.progressHistory.items must be an array"
    );
  }
  if (input.items.length > MAX_PROGRESS_HISTORY) {
    throw invalidExecutionInput(
      `control.progressHistory.items must contain at most ${MAX_PROGRESS_HISTORY} entries`
    );
  }
  const items: ExecutionProgressRecord[] = input.items.map((raw, index) => {
    const label = `control.progressHistory.items[${index}]`;
    if (!isPlainObject(raw)) {
      throw invalidExecutionInput(`${label} must be an object`);
    }
    const fraction =
      raw.fraction === undefined
        ? undefined
        : readNonNegativeNumber(raw.fraction, `${label}.fraction`);
    if (
      fraction !== undefined &&
      (fraction > 1 || !Number.isFinite(fraction))
    ) {
      throw invalidExecutionInput(
        `${label}.fraction must be within [0, 1]`
      );
    }
    const operationSequence = readNonNegativeInteger(
      raw.operationSequence,
      `${label}.operationSequence`
    );
    return Object.freeze({
      eventId: readString(raw.eventId, `${label}.eventId`, maxIdLength),
      revision: readNonNegativeInteger(raw.revision, `${label}.revision`),
      occurredAt: readNonNegativeNumber(
        raw.occurredAt,
        `${label}.occurredAt`
      ),
      operationId: readString(
        raw.operationId,
        `${label}.operationId`,
        maxIdLength
      ),
      callId: readString(raw.callId, `${label}.callId`, maxIdLength),
      path: readString(raw.path, `${label}.path`, maxIdLength),
      operationSequence,
      ...(raw.environmentRevision === undefined
        ? {}
        : {
            environmentRevision: readString(
              raw.environmentRevision,
              `${label}.environmentRevision`,
              EXECUTION_LIMITS.maxProgressEnvironmentLength
            ),
          }),
      ...validateProgressRangeFields(raw, operationSequence, label),
      ...(raw.stage === undefined
        ? {}
        : {
            stage: readString(raw.stage, `${label}.stage`, maxProgressStageLength),
          }),
      ...(fraction === undefined ? {} : { fraction }),
      summary: readString(
        raw.summary,
        `${label}.summary`,
        maxProgressSummaryLength
      ),
    });
  });
  for (let index = 1; index < items.length; index += 1) {
    if (items[index]!.revision <= items[index - 1]!.revision) {
      throw invalidExecutionInput(
        "control.progressHistory revisions must strictly increase"
      );
    }
  }
  const firstRetainedRevision = readNonNegativeInteger(
    input.firstRetainedRevision,
    "control.progressHistory.firstRetainedRevision"
  );
  const latestRevision = readNonNegativeInteger(
    input.latestRevision,
    "control.progressHistory.latestRevision"
  );
  if (typeof input.truncated !== "boolean") {
    throw invalidExecutionInput(
      "control.progressHistory.truncated must be a boolean"
    );
  }
  if (items.length > 0) {
    if (firstRetainedRevision !== items[0]!.revision) {
      throw invalidExecutionInput(
        "control.progressHistory.firstRetainedRevision must match the first item"
      );
    }
    if (latestRevision !== items[items.length - 1]!.revision) {
      throw invalidExecutionInput(
        "control.progressHistory.latestRevision must match the last item"
      );
    }
  }
  let operationWatermarks:
    | readonly ExecutionProgressOperationWatermark[]
    | undefined;
  if (input.operationWatermarks !== undefined) {
    if (!Array.isArray(input.operationWatermarks)) {
      throw invalidExecutionInput(
        "control.progressHistory.operationWatermarks must be an array"
      );
    }
    if (input.operationWatermarks.length > MAX_PROGRESS_WATERMARKS) {
      throw invalidExecutionInput(
        `control.progressHistory.operationWatermarks must contain at most ${MAX_PROGRESS_WATERMARKS} entries`
      );
    }
    const seen = new Set<string>();
    operationWatermarks = Object.freeze(
      input.operationWatermarks.map((raw, index) => {
        const label = `control.progressHistory.operationWatermarks[${index}]`;
        if (!isPlainObject(raw)) {
          throw invalidExecutionInput(`${label} must be an object`);
        }
        const operationId = readString(
          raw.operationId,
          `${label}.operationId`,
          maxIdLength
        );
        if (seen.has(operationId)) {
          throw invalidExecutionInput(
            `${label}.operationId is duplicated`
          );
        }
        seen.add(operationId);
        const latestSequence = readNonNegativeInteger(
          raw.latestSequence,
          `${label}.latestSequence`
        );
        if (latestSequence < 1) {
          throw invalidExecutionInput(
            `${label}.latestSequence must be at least 1`
          );
        }
        return Object.freeze({
          operationId,
          latestSequence,
          latestEventId: readString(
            raw.latestEventId,
            `${label}.latestEventId`,
            maxIdLength
          ),
          latestOccurredAt: readNonNegativeNumber(
            raw.latestOccurredAt,
            `${label}.latestOccurredAt`
          ),
          ...(raw.callId === undefined
            ? {}
            : {
                callId: readString(
                  raw.callId,
                  `${label}.callId`,
                  maxIdLength
                ),
              }),
          ...(raw.path === undefined
            ? {}
            : {
                path: readString(raw.path, `${label}.path`, maxIdLength),
              }),
          ...(raw.environmentRevision === undefined
            ? {}
            : {
                environmentRevision: readString(
                  raw.environmentRevision,
                  `${label}.environmentRevision`,
                  EXECUTION_LIMITS.maxProgressEnvironmentLength
                ),
              }),
        });
      })
    );
  }
  if (operationWatermarks !== undefined) {
    const byOperation = new Map(
      operationWatermarks.map((watermark) => [
        watermark.operationId,
        watermark,
      ])
    );
    for (const item of items) {
      const watermark = byOperation.get(item.operationId);
      if (
        watermark !== undefined &&
        watermark.latestSequence < item.operationSequence
      ) {
        throw invalidExecutionInput(
          "control.progressHistory.operationWatermarks must not trail retained items"
        );
      }
    }
  }
  let watermarkState: "complete" | "legacy" | undefined;
  if (input.watermarkState !== undefined) {
    if (
      input.watermarkState !== "complete" &&
      input.watermarkState !== "legacy"
    ) {
      throw invalidExecutionInput(
        "control.progressHistory.watermarkState must be complete or legacy"
      );
    }
    watermarkState = input.watermarkState;
    if (operationWatermarks === undefined) {
      throw invalidExecutionInput(
        "control.progressHistory.watermarkState requires operationWatermarks"
      );
    }
  } else if (operationWatermarks !== undefined) {
    throw invalidExecutionInput(
      "control.progressHistory.watermarkState is required with operationWatermarks"
    );
  }
  return Object.freeze({
    items: Object.freeze(items),
    firstRetainedRevision,
    latestRevision,
    truncated: input.truncated,
    ...(operationWatermarks === undefined ? {} : { operationWatermarks }),
    ...(watermarkState === undefined ? {} : { watermarkState }),
  });
}

/**
 * Validate an Adapter replay result at the P6 boundary. Replay data is
 * untrusted like any other port reply: a foreign operation id, a sequence
 * that goes backwards, an event attributed to another environment, or an
 * oversized page must be rejected instead of being persisted.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateExecutionProgressReplay(
  value: unknown,
  expectedOperationId: string
): ExecutionProgressReplay {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw invalidExecutionInput("progress replay result must be an object");
  }
  if (value.kind !== "page") {
    if (
      value.kind !== "unknown_operation" &&
      value.kind !== "unavailable" &&
      value.kind !== "invalid_request" &&
      value.kind !== "invalid_cursor" &&
      value.kind !== "unsupported"
    ) {
      throw invalidExecutionInput("progress replay kind is invalid");
    }
    const operationId = readString(
      value.operationId,
      "progress replay operationId",
      EXECUTION_LIMITS.maxProgressEnvironmentLength
    );
    if (operationId !== expectedOperationId) {
      throw invalidExecutionInput(
        "progress replay result belongs to another operation"
      );
    }
    return Object.freeze({
      kind: value.kind,
      operationId,
      reason: readString(
        value.reason,
        "progress replay reason",
        EXECUTION_LIMITS.maxProgressSummaryLength
      ),
    }) as ExecutionProgressReplay;
  }
  if (!isRecord(value.page)) {
    throw invalidExecutionInput("progress replay page must be an object");
  }
  const raw = value.page;
  const operationId = readString(
    raw.operationId,
    "progress replay page.operationId",
    EXECUTION_LIMITS.maxProgressEnvironmentLength
  );
  if (operationId !== expectedOperationId) {
    throw invalidExecutionInput(
      "progress replay page belongs to another operation"
    );
  }
  const environmentRevision = readString(
    raw.environmentRevision,
    "progress replay page.environmentRevision",
    EXECUTION_LIMITS.maxProgressEnvironmentLength
  );
  const latestSequence = readNonNegativeInteger(
    raw.latestSequence,
    "progress replay page.latestSequence"
  );
  const firstRetainedSequence =
    raw.firstRetainedSequence === null
      ? null
      : readNonNegativeInteger(
          raw.firstRetainedSequence,
          "progress replay page.firstRetainedSequence"
        );
  if (firstRetainedSequence !== null && firstRetainedSequence > latestSequence) {
    throw invalidExecutionInput(
      "progress replay page.firstRetainedSequence exceeds latestSequence"
    );
  }
  if (typeof raw.retentionGap !== "boolean" || typeof raw.hasMore !== "boolean") {
    throw invalidExecutionInput(
      "progress replay page flags must be booleans"
    );
  }
  const nextCursor =
    raw.nextCursor === null
      ? null
      : readString(
          raw.nextCursor,
          "progress replay page.nextCursor",
          EXECUTION_LIMITS.maxProgressSummaryLength
        );
  if (raw.hasMore && nextCursor === null) {
    throw invalidExecutionInput(
      "progress replay page.hasMore requires a nextCursor"
    );
  }
  if (!Array.isArray(raw.events)) {
    throw invalidExecutionInput("progress replay page.events must be an array");
  }
  if (raw.events.length > EXECUTION_LIMITS.maxProgressReplayPageSize) {
    throw invalidExecutionInput("progress replay page is too large");
  }
  if (firstRetainedSequence === null && raw.events.length > 0) {
    throw invalidExecutionInput(
      "progress replay page with events must declare firstRetainedSequence"
    );
  }
  let previousSequence = firstRetainedSequence === null ? 0 : firstRetainedSequence - 1;
  const events = raw.events.map((entry: unknown, index: number) => {
    if (!isRecord(entry)) {
      throw invalidExecutionInput("progress replay event must be an object");
    }
    const eventOperationId = readString(
      entry.operationId,
      `progress replay event[${index}].operationId`,
      EXECUTION_LIMITS.maxProgressEnvironmentLength
    );
    if (eventOperationId !== operationId) {
      throw invalidExecutionInput(
        "progress replay event belongs to another operation"
      );
    }
    const eventEnvironment = readString(
      entry.environmentRevision,
      `progress replay event[${index}].environmentRevision`,
      EXECUTION_LIMITS.maxProgressEnvironmentLength
    );
    if (eventEnvironment !== environmentRevision) {
      throw invalidExecutionInput(
        "progress replay event environment differs from its page"
      );
    }
    const sequence = readNonNegativeInteger(
      entry.sequence,
      `progress replay event[${index}].sequence`
    );
    if (sequence <= previousSequence || sequence > latestSequence) {
      throw invalidExecutionInput(
        "progress replay events must ascend within the retained window"
      );
    }
    previousSequence = sequence;
    const fraction = entry.fraction;
    if (
      fraction !== undefined &&
      (typeof fraction !== "number" ||
        !Number.isFinite(fraction) ||
        fraction < 0 ||
        fraction > 1)
    ) {
      throw invalidExecutionInput(
        "progress replay event fraction must be within [0, 1]"
      );
    }
    return Object.freeze({
      operationId,
      sequence,
      eventId: readString(
        entry.eventId,
        `progress replay event[${index}].eventId`,
        EXECUTION_LIMITS.maxIdLength
      ),
      occurredAt: readNonNegativeNumber(
        entry.occurredAt,
        `progress replay event[${index}].occurredAt`
      ),
      environmentRevision,
      ...(entry.stage === undefined
        ? {}
        : {
            stage: readString(
              entry.stage,
              `progress replay event[${index}].stage`,
              EXECUTION_LIMITS.maxProgressStageLength
            ),
          }),
      ...(fraction === undefined ? {} : { fraction }),
      summary: readString(
        entry.summary,
        `progress replay event[${index}].summary`,
        EXECUTION_LIMITS.maxProgressSummaryLength
      ),
    });
  });
  return Object.freeze({
    kind: "page" as const,
    page: Object.freeze({
      operationId,
      environmentRevision,
      latestSequence,
      firstRetainedSequence,
      events: Object.freeze(events),
      retentionGap: raw.retentionGap,
      hasMore: raw.hasMore,
      nextCursor,
    }),
  });
}

import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { SessionError, invalidInput } from "@ludensagent/core/session/errors.ts";
import { isReasoningMode } from "@ludensagent/core/session/types.ts";
import type {
  ExecutionRef,
  ExecutionRefStatus,
  FailureInfo,
  MindTrigger,
  ReasoningMode,
  RunCounterDelta,
} from "@ludensagent/core/session/types.ts";


function isJsonValue(value: unknown, seen: Set<object>): boolean {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return false;
    }
    seen.add(value);
    for (let index = 0; index < value.length; index += 1) {
      if (!isJsonValue(value[index], seen)) {
        seen.delete(value);
        return false;
      }
    }
    seen.delete(value);
    return true;
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      return false;
    }
    seen.add(value);
    for (const item of Object.values(value)) {
      if (!isJsonValue(item, seen)) {
        seen.delete(value);
        return false;
      }
    }
    seen.delete(value);
    return true;
  }
  return false;
}

export function validateJsonValue(value: unknown, label: string): unknown {
  if (!isJsonValue(value, new Set())) {
    throw invalidInput(`${label} must be a JSON-serializable value`);
  }
  return value;
}

export function validateMindTrigger(input: unknown): MindTrigger {
  if (!isRecord(input)) {
    throw invalidInput("trigger must be an object");
  }

  switch (input.type) {
    case "user_input":
      if (!isNonEmptyString(input.content)) {
        throw invalidInput("user_input.content must be a non-empty string");
      }
      if (input.opening !== undefined && typeof input.opening !== "boolean") {
        throw invalidInput("user_input.opening must be a boolean");
      }
      return {
        type: "user_input",
        content: input.content,
        ...(input.opening === undefined ? {} : { opening: input.opening }),
      };

    case "game_event":
      if (!isNonEmptyString(input.event)) {
        throw invalidInput("game_event.event must be a non-empty string");
      }
      return {
        type: "game_event",
        event: input.event,
        payload: validateJsonValue(input.payload, "game_event.payload"),
      };

    case "execution_completed":
      if (!isNonEmptyString(input.externalExecutionId)) {
        throw invalidInput(
          "execution_completed.externalExecutionId must be a non-empty string"
        );
      }
      return {
        type: "execution_completed",
        externalExecutionId: input.externalExecutionId,
        result: validateJsonValue(
          input.result,
          "execution_completed.result"
        ),
      };

    case "execution_failed":
      if (!isNonEmptyString(input.externalExecutionId)) {
        throw invalidInput(
          "execution_failed.externalExecutionId must be a non-empty string"
        );
      }
      return {
        type: "execution_failed",
        externalExecutionId: input.externalExecutionId,
        error: validateJsonValue(input.error, "execution_failed.error"),
      };

    case "scheduled":
      if (!isNonEmptyString(input.reason)) {
        throw invalidInput("scheduled.reason must be a non-empty string");
      }
      if (input.mode !== undefined && !isReasoningMode(input.mode)) {
        throw invalidInput("scheduled.mode must be fast or deliberate");
      }
      return {
        type: "scheduled",
        reason: input.reason,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      };

    default:
      throw invalidInput("trigger.type is invalid");
  }
}

export function validateFailureInfo(input: unknown): FailureInfo {
  if (!isRecord(input)) {
    throw invalidInput("failure must be an object");
  }
  if (!isNonEmptyString(input.message)) {
    throw invalidInput("failure.message must be a non-empty string");
  }
  if (input.code !== undefined && !isNonEmptyString(input.code)) {
    throw invalidInput("failure.code must be a non-empty string");
  }
  return {
    message: input.message,
    ...(input.code === undefined ? {} : { code: input.code }),
  };
}

const EXECUTION_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);

function isExecutionStatus(value: unknown): value is ExecutionRefStatus {
  return typeof value === "string" && EXECUTION_STATUSES.has(value);
}

export function validateExecutionRef(input: unknown): ExecutionRef {
  if (!isRecord(input)) {
    throw invalidInput("execution ref must be an object");
  }

  const externalExecutionId = input.externalExecutionId;
  const sessionId = input.sessionId;
  const turnId = input.turnId;
  const runId = input.runId;
  const toolCallId = input.toolCallId;
  const capability = input.capability;

  if (!isNonEmptyString(externalExecutionId)) {
    throw invalidInput("execution ref.externalExecutionId must be a non-empty string");
  }
  if (!isNonEmptyString(sessionId)) {
    throw invalidInput("execution ref.sessionId must be a non-empty string");
  }
  if (!isNonEmptyString(turnId)) {
    throw invalidInput("execution ref.turnId must be a non-empty string");
  }
  if (!isNonEmptyString(runId)) {
    throw invalidInput("execution ref.runId must be a non-empty string");
  }
  if (!isNonEmptyString(toolCallId)) {
    throw invalidInput("execution ref.toolCallId must be a non-empty string");
  }
  if (!isNonEmptyString(capability)) {
    throw invalidInput("execution ref.capability must be a non-empty string");
  }

  if (!isExecutionStatus(input.status)) {
    throw invalidInput("execution ref.status is invalid");
  }
  if (!isNonNegativeInteger(input.startedAt)) {
    throw invalidInput("execution ref.startedAt must be a non-negative integer");
  }
  if (!isNonNegativeInteger(input.updatedAt)) {
    throw invalidInput("execution ref.updatedAt must be a non-negative integer");
  }
  if (input.updatedAt < input.startedAt) {
    throw new SessionError(
      "invalid_transition",
      "execution ref.updatedAt must be >= startedAt"
    );
  }

  return {
    externalExecutionId,
    sessionId,
    turnId,
    runId,
    toolCallId,
    capability,
    status: input.status,
    startedAt: input.startedAt,
    updatedAt: input.updatedAt,
  };
}

export function validateReasoningMode(input: unknown): ReasoningMode {
  if (!isReasoningMode(input)) {
    throw invalidInput("reasoningMode must be fast or deliberate");
  }
  return input;
}

export function validateRunCounterDelta(input: unknown): RunCounterDelta {
  if (!isRecord(input)) {
    throw invalidInput("counter delta must be an object");
  }
  if (
    input.modelCalls !== undefined &&
    !isNonNegativeInteger(input.modelCalls)
  ) {
    throw invalidInput("counter delta.modelCalls must be a non-negative integer");
  }
  if (
    input.toolCalls !== undefined &&
    !isNonNegativeInteger(input.toolCalls)
  ) {
    throw invalidInput("counter delta.toolCalls must be a non-negative integer");
  }

  const modelCalls = input.modelCalls as number | undefined;
  const toolCalls = input.toolCalls as number | undefined;
  if ((modelCalls ?? 0) === 0 && (toolCalls ?? 0) === 0) {
    throw invalidInput("counter delta must increment at least one counter");
  }

  return {
    ...(modelCalls === undefined ? {} : { modelCalls }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
  };
}

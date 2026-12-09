/**
 * Shared response and error handling for the L5.6 tool seam.
 *
 * Bounds and failure projection are transport concerns, not domain policy;
 * sharing one implementation keeps the cognitive and learning tools honest
 * about the same byte budget and error vocabulary.
 */

import type {
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import { isExtensionError } from "@ludensagent/core/extensions/errors.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type { ToolHandlerResult } from "@ludensagent/core/tools/types.ts";

export const L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES = 32_768;
export const L5_TOOL_MAX_RESPONSE_BYTES = 131_072;
export const L5_TOOL_MESSAGE_CHARS = 400;

export function boundedMessage(message: string): string {
  return message.length <= L5_TOOL_MESSAGE_CHARS
    ? message
    : `${message.slice(0, L5_TOOL_MESSAGE_CHARS - 3)}...`;
}

export function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function failureResult(
  error: unknown,
  toolName: string,
  label: string,
): ToolHandlerResult {
  if (isExtensionError(error)) {
    if (error.code === "cancelled") {
      return {
        status: "cancelled",
        content: `${label} was cancelled`,
        metadata: { toolName, errorCode: "cancelled" },
      };
    }
    return {
      status: "failed",
      content: `${label} failed: ${error.code}: ${boundedMessage(error.message)}`,
      metadata: {
        toolName,
        errorCode: error.code,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  if (
    isRecord(error) &&
    typeof error.code === "string"
  ) {
    const cancelled = error.code === "cancelled";
    const message = cancelled
      ? `${label} was cancelled`
      : `${label} failed: ${error.code}: ${boundedMessage(
          typeof error.message === "string" ? error.message : "",
        )}`;
    return {
      status: cancelled ? "cancelled" : "failed",
      content: message,
      metadata: {
        toolName,
        errorCode: error.code,
        retryable: error.retryable === true,
        ...(error.details === undefined ? {} : { details: error.details }),
      },
    };
  }
  return {
    status: "failed",
    content: `${label} failed: ${boundedMessage(errorMessage(error))}`,
    metadata: { toolName, errorCode: "handler_error" },
  };
}

/**
 * Serializes one bounded tool response. Oversize responses fail explicitly
 * instead of returning truncated JSON with silently lost meaning.
 */
export function boundedResponse(
  toolName: string,
  value: unknown,
  maxResponseBytes: number,
  metadata: Record<string, unknown>,
): ToolHandlerResult {
  const content = JSON.stringify(value);
  const actualBytes = Buffer.byteLength(content, "utf8");
  if (actualBytes > maxResponseBytes) {
    return {
      status: "failed",
      content:
        `Response exceeded the response byte budget ` +
        `(${actualBytes} > ${maxResponseBytes}); narrow the request.`,
      metadata: {
        toolName,
        errorCode: "response_budget_exceeded",
        maxBytes: maxResponseBytes,
        actualBytes,
      },
    };
  }
  return {
    status: "completed",
    content,
    metadata: { toolName, ...metadata, responseBytes: actualBytes },
  };
}

const REF_KEYS = [
  "providerId",
  "resourceType",
  "resourceId",
  "revision",
  "contentHash",
] as const;

/** Strict ref shape shared by the cognitive and learning tool arguments. */
export function readResourceRefArgument(
  value: unknown,
  label: string,
  requireAnchor = false,
): ResourceRef {
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!REF_KEYS.includes(key as (typeof REF_KEYS)[number])) {
      throw new Error(`${label}.${key} is not supported`);
    }
  }
  const providerId = value.providerId;
  const resourceType = value.resourceType;
  const resourceId = value.resourceId;
  const revision = value.revision;
  const contentHash = value.contentHash;
  if (
    typeof providerId !== "string" ||
    providerId.length === 0 ||
    typeof resourceType !== "string" ||
    resourceType.length === 0 ||
    typeof resourceId !== "string" ||
    resourceId.length === 0 ||
    (revision !== undefined &&
      (typeof revision !== "string" || revision.length === 0)) ||
    (contentHash !== undefined &&
      (typeof contentHash !== "string" || contentHash.length === 0)) ||
    (requireAnchor && revision === undefined && contentHash === undefined)
  ) {
    throw new Error(
      `${label} requires bounded ids` +
        (requireAnchor ? " and an exact revision or contentHash anchor" : ""),
    );
  }
  return {
    providerId,
    resourceType,
    resourceId,
    ...(typeof revision === "string" ? { revision } : {}),
    ...(typeof contentHash === "string" ? { contentHash } : {}),
  };
}

/**
 * A session-scoped service/port must be bound to exactly that Session. An
 * omitted binding is not a wildcard; it is a composition error.
 */
export function resolveSessionBinding(
  scope: ResourceScope,
  sessionId: string | undefined,
  label: string,
): string | undefined {
  if (scope.type !== "session") {
    return sessionId;
  }
  if (sessionId === undefined) {
    throw new Error(
      `${label} requires a bound sessionId when its trusted scope is session-scoped`,
    );
  }
  if (sessionId !== scope.sessionId) {
    throw new Error(
      `${label} sessionId does not match the trusted session scope`,
    );
  }
  return sessionId;
}

export function assertResponseLimit(value: number): number {
  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > L5_TOOL_MAX_RESPONSE_BYTES
  ) {
    throw new Error(
      `maxResponseBytes must be an integer from 1 to ${L5_TOOL_MAX_RESPONSE_BYTES}`,
    );
  }
  return value;
}

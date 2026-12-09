import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { ToolHandlerResult } from "@ludensagent/core/tools/types.ts";

const MAX_ERROR_MESSAGE_CHARS = 400;
const MAX_ERROR_CONTENT_CHARS = 1_200;

export interface ToolFailureOptions {
  toolName: string;
  failureLabel: string;
  cancelledMessage: string;
}

interface StructuredFailure {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

function bounded(message: string): string {
  return message.length <= MAX_ERROR_MESSAGE_CHARS
    ? message
    : `${message.slice(0, MAX_ERROR_MESSAGE_CHARS - 3)}...`;
}

function boundedDetails(
  details: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (details === undefined) {
    return undefined;
  }
  try {
    return JSON.stringify(details).length <= MAX_ERROR_CONTENT_CHARS
      ? details
      : undefined;
  } catch {
    return undefined;
  }
}

function failureEnvelope(
  code: string,
  message: string,
  details?: Record<string, unknown>
): string {
  const serialized = JSON.stringify({
    status: "rejected",
    reasonCode: code,
    message: bounded(message),
    ...(details === undefined ? {} : { details }),
  });
  return serialized.length <= MAX_ERROR_CONTENT_CHARS
    ? serialized
    : JSON.stringify({
        status: "rejected",
        reasonCode: code,
        message: bounded(message),
      });
}

/**
 * Reads the common structured-error shape shared by context-state errors and
 * runtime lease errors without depending on either concrete class.
 */
function structuredFailure(error: unknown): StructuredFailure | undefined {
  if (!(error instanceof Error) || !isRecord(error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") {
    return undefined;
  }
  const details = (error as { details?: unknown }).details;
  return {
    code,
    message: error.message,
    ...(isRecord(details) ? { details } : {}),
  };
}

/** Maps a failed tool handler into a bounded, evidence-preserving result. */
export function toolFailure(
  error: unknown,
  options: ToolFailureOptions
): ToolHandlerResult {
  const structured = structuredFailure(error);
  if (structured !== undefined) {
    const details = boundedDetails(structured.details);
    return {
      status: "failed",
      content: failureEnvelope(
        structured.code,
        structured.message,
        details
      ),
      metadata: {
        toolName: options.toolName,
        errorCode: structured.code,
        ...(details === undefined ? {} : { details }),
      },
    };
  }
  if (error instanceof Error && error.name === "AbortError") {
    return {
      status: "cancelled",
      content: failureEnvelope("cancelled", options.cancelledMessage),
      metadata: { toolName: options.toolName, errorCode: "cancelled" },
    };
  }
  return {
    status: "failed",
    content: failureEnvelope(
      "handler_error",
      `${options.failureLabel}: ${bounded(errorMessage(error))}`
    ),
    metadata: { toolName: options.toolName, errorCode: "handler_error" },
  };
}

/** Serializes a bounded successful tool payload with its evidence metadata. */
export function completedToolResult(
  toolName: string,
  value: unknown,
  metadata: Record<string, unknown>
): ToolHandlerResult {
  return {
    status: "completed",
    content: JSON.stringify(value),
    metadata: { toolName, ...metadata },
  };
}

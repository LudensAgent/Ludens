import {
  isNonEmptyString,
  isRecord,
  isStringArray,
} from "@ludens/core/protocol/guards.ts";
import type {
  MessageKind,
  MessageMetadata,
  ToolResultStatus,
} from "@ludens/core/protocol";
import { SessionError } from "@ludens/core/session/errors.ts";

const MESSAGE_KINDS: ReadonlySet<MessageKind> = new Set([
  "summary",
  "runtime_notice",
]);

const TOOL_RESULT_STATUSES: ReadonlySet<ToolResultStatus | "unknown"> = new Set([
  "completed",
  "running",
  "failed",
  "cancelled",
  "unknown",
]);

export function isMessageKind(value: unknown): value is MessageKind {
  return (
    typeof value === "string" &&
    MESSAGE_KINDS.has(value as MessageKind)
  );
}

export function isToolResultStatus(
  value: unknown
): value is ToolResultStatus | "unknown" {
  return (
    typeof value === "string" &&
    TOOL_RESULT_STATUSES.has(value as ToolResultStatus | "unknown")
  );
}

/**
 * Validate the known metadata fields of a persisted message. Unknown keys are
 * preserved as forward-compatible extras, as required by the session spec.
 */
export function parseStoredMetadata(
  raw: unknown,
  label: string,
  code: "session_corrupt" | "transcript_corrupt"
): MessageMetadata | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new SessionError(code, `${label}.metadata must be an object`);
  }

  const nonEmptyStringFields = [
    "sessionId",
    "turnId",
    "runId",
    "modelCallId",
    "externalExecutionId",
  ] as const;

  for (const field of nonEmptyStringFields) {
    const value = raw[field];
    if (value !== undefined && !isNonEmptyString(value)) {
      throw new SessionError(
        code,
        `${label}.metadata.${field} must be a non-empty string`
      );
    }
  }

  if (raw.source !== undefined && typeof raw.source !== "string") {
    throw new SessionError(code, `${label}.metadata.source must be a string`);
  }
  if (raw.contextRefs !== undefined && !isStringArray(raw.contextRefs)) {
    throw new SessionError(
      code,
      `${label}.metadata.contextRefs must be a string array`
    );
  }
  if (raw.synthetic !== undefined && typeof raw.synthetic !== "boolean") {
    throw new SessionError(
      code,
      `${label}.metadata.synthetic must be a boolean`
    );
  }
  if (raw.kind !== undefined && !isMessageKind(raw.kind)) {
    throw new SessionError(code, `${label}.metadata.kind is invalid`);
  }
  if (
    raw.toolResultStatus !== undefined &&
    !isToolResultStatus(raw.toolResultStatus)
  ) {
    throw new SessionError(
      code,
      `${label}.metadata.toolResultStatus is invalid`
    );
  }

  return { ...raw } as MessageMetadata;
}

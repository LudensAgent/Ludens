import {
  isNonEmptyString,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import {
  isToolResultStatus as isBaseToolResultStatus,
} from "@ludensagent/core/protocol/message.ts";
import type {
  MessageKind,
  MessageMetadata,
  ToolResultStatus,
} from "@ludensagent/core/protocol";
import { SessionError } from "@ludensagent/core/session/errors.ts";

const MESSAGE_KINDS: ReadonlySet<MessageKind> = new Set([
  "summary",
  "runtime_notice",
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
  return isBaseToolResultStatus(value) || value === "unknown";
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

import type { ToolCall } from "@ludens/core/protocol/message.ts";
import {
  isNonEmptyString,
  isPlainObject,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import { SessionError } from "@ludens/core/session/errors.ts";

export type ToolCallErrorCode =
  | "session_corrupt"
  | "transcript_corrupt"
  | "invalid_message"
  | "tool_pairing";

/**
 * Shared ToolCall shape parser for both the write path and the persisted-read
 * path. Uniqueness, pending state, and pairing stay with the caller.
 */
export function parseToolCallShape(
  raw: unknown,
  label: string,
  code: ToolCallErrorCode
): ToolCall {
  if (!isRecord(raw)) {
    throw new SessionError(code, `${label} must be an object`);
  }
  if (!isNonEmptyString(raw.id)) {
    throw new SessionError(
      code,
      `${label}.id must be a non-empty string`
    );
  }
  if (!isNonEmptyString(raw.name)) {
    throw new SessionError(
      code,
      `${label}.name must be a non-empty string`
    );
  }
  if (!isPlainObject(raw.arguments)) {
    throw new SessionError(
      code,
      `${label}.arguments must be a plain object`
    );
  }
  if (
    raw.rawArguments !== undefined &&
    typeof raw.rawArguments !== "string"
  ) {
    throw new SessionError(
      code,
      `${label}.rawArguments must be a string`
    );
  }
  if (
    raw.argumentsError !== undefined &&
    typeof raw.argumentsError !== "string"
  ) {
    throw new SessionError(
      code,
      `${label}.argumentsError must be a string`
    );
  }

  return {
    id: raw.id,
    name: raw.name,
    arguments: raw.arguments,
    ...(raw.rawArguments === undefined
      ? {}
      : { rawArguments: raw.rawArguments }),
    ...(raw.argumentsError === undefined
      ? {}
      : { argumentsError: raw.argumentsError }),
  };
}

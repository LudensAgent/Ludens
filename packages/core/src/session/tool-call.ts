import type { ToolCall } from "@ludensagent/core/protocol/message.ts";
import { readToolCallShape } from "@ludensagent/core/protocol/validation.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";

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
  const parsed = readToolCallShape(raw, label);
  if (!parsed.valid) {
    throw new SessionError(code, parsed.issue);
  }
  return parsed.value;
}

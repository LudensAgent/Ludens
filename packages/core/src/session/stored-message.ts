import type {
  MindMessage,
  ToolCall,
} from "@ludensagent/core/protocol";
import {
  isMessageRole,
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import { parseStoredMetadata } from "@ludensagent/core/session/metadata-validation.ts";
import { parseToolCallShape } from "@ludensagent/core/session/tool-call.ts";

type StoredMessageCorruptCode = "session_corrupt" | "transcript_corrupt";

function corrupt(
  code: StoredMessageCorruptCode,
  message: string
): SessionError {
  return new SessionError(code, message);
}

export function parseStoredToolCalls(
  raw: unknown,
  label: string,
  code: StoredMessageCorruptCode = "session_corrupt"
): ToolCall[] {
  if (!Array.isArray(raw)) {
    throw corrupt(code, `${label}.toolCalls must be an array`);
  }
  return raw.map((candidate, index) =>
    parseToolCallShape(candidate, `${label}.toolCalls[${index}]`, code)
  );
}

export function parseStoredMessage(
  raw: unknown,
  label: string,
  code: StoredMessageCorruptCode = "session_corrupt"
): MindMessage {
  if (!isRecord(raw)) {
    throw corrupt(code, `${label} must be an object`);
  }
  if (!isNonEmptyString(raw.id)) {
    throw corrupt(code, `${label}.id must be a non-empty string`);
  }
  if (!isMessageRole(raw.role)) {
    throw corrupt(code, `${label}.role is invalid`);
  }
  if (!isNonNegativeInteger(raw.createdAt)) {
    throw corrupt(code, `${label}.createdAt must be a non-negative integer`);
  }
  if (raw.content !== undefined && typeof raw.content !== "string") {
    throw corrupt(code, `${label}.content must be a string`);
  }
  if (
    raw.reasoningContent !== undefined &&
    typeof raw.reasoningContent !== "string"
  ) {
    throw corrupt(code, `${label}.reasoningContent must be a string`);
  }
  if (raw.toolCallId !== undefined && typeof raw.toolCallId !== "string") {
    throw corrupt(code, `${label}.toolCallId must be a string`);
  }
  return {
    id: raw.id,
    role: raw.role,
    createdAt: raw.createdAt,
    ...(raw.content === undefined ? {} : { content: raw.content }),
    ...(raw.reasoningContent === undefined
      ? {}
      : { reasoningContent: raw.reasoningContent }),
    ...(raw.toolCalls === undefined
      ? {}
      : { toolCalls: parseStoredToolCalls(raw.toolCalls, label, code) }),
    ...(raw.toolCallId === undefined
      ? {}
      : { toolCallId: raw.toolCallId }),
    ...(raw.metadata === undefined
      ? {}
      : {
          metadata: parseStoredMetadata(raw.metadata, label, code),
        }),
  };
}

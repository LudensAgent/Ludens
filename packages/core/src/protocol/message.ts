import type {
  ExternalExecutionId,
  MessageId,
  ToolCallId,
} from "./ids.ts";

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: ToolCallId;
  name: string;

  /** Parsed JSON object. Empty object when arguments cannot be parsed. */
  arguments: Record<string, unknown>;

  /** Raw arguments JSON string returned by the provider, retained for diagnostics. */
  rawArguments?: string;

  /** Set when the provider returned invalid arguments JSON; arguments is then {}. */
  argumentsError?: string;
}

export type ToolResultStatus =
  | "completed"
  | "running"
  | "failed"
  | "cancelled";

export interface MessageMetadata {
  externalExecutionId?: ExternalExecutionId;

  /** Tool outcome as reported by evidence, never inferred. */
  toolResultStatus?: ToolResultStatus | "unknown";
}

export interface MindMessage {
  id: MessageId;
  role: MessageRole;

  content?: string;

  /** Assistant reasoning content that must be round-tripped when required. */
  reasoningContent?: string;

  toolCalls?: ToolCall[];
  toolCallId?: ToolCallId;

  createdAt: number;
  metadata?: MessageMetadata;
}

export interface ToolResult {
  callId: ToolCallId;
  status: ToolResultStatus;
  content: string;
  externalExecutionId?: ExternalExecutionId;
  metadata?: Record<string, unknown>;
}

export function toolResultToMessage(
  result: ToolResult,
  messageId: MessageId,
  createdAt: number
): MindMessage {
  return {
    id: messageId,
    role: "tool",
    toolCallId: result.callId,
    content: result.content,
    createdAt,
    metadata: {
      toolResultStatus: result.status,
      ...(result.externalExecutionId
        ? { externalExecutionId: result.externalExecutionId }
        : {}),
    },
  };
}

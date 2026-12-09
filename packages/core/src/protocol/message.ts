import type {
  ExternalExecutionId,
  MessageId,
  ModelCallId,
  RunId,
  SessionId,
  ToolCallId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";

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

export const TOOL_RESULT_STATUSES = [
  "completed",
  "running",
  "failed",
  "cancelled",
] as const;

export type ToolResultStatus = (typeof TOOL_RESULT_STATUSES)[number];

export function isToolResultStatus(
  value: unknown
): value is ToolResultStatus {
  return (
    typeof value === "string" &&
    (TOOL_RESULT_STATUSES as readonly string[]).includes(value)
  );
}

/**
 * P1 kinds only. P2/P5 extend this union with interruption notices and
 * observations when those producers exist.
 */
export type MessageKind = "summary" | "runtime_notice";

export interface MessageMetadata {
  sessionId?: SessionId;
  turnId?: TurnId;
  runId?: RunId;
  modelCallId?: ModelCallId;

  /** Provenance label such as "user", "adapter", "runtime". */
  source?: string;

  /** Opaque references resolved by later context layers. */
  contextRefs?: string[];

  externalExecutionId?: ExternalExecutionId;

  /** True when produced by runtime bookkeeping, not by the model or the game. */
  synthetic?: boolean;

  kind?: MessageKind;

  /** Tool outcome as reported by evidence, never inferred. */
  toolResultStatus?: ToolResultStatus | "unknown";

  /** True when this Tool Result is a bounded read page, not a new body. */
  contextArtifactPage?: boolean;

  /** Tool that produced this result, when the producer recorded it. */
  toolName?: string;

  /** Commit receipt fields written by a successful context-state result. */
  status?: string;
  workspaceId?: string;
  revision?: number;
  candidateId?: string;

  /** Reader-page evidence recorded by the context-state Reader. */
  artifactId?: string;
  contentHash?: string;
  pageOffset?: number;
  pageEndOffset?: number;
  pageReachedEnd?: boolean;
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

/**
 * Summary messages live only in the Active Context and are identified by
 * either their metadata kind or the P1 `sum_` id convention.
 */
export function isSummaryMessage(
  message: Pick<MindMessage, "id" | "metadata">
): boolean {
  return (
    message.metadata?.kind === "summary" || message.id.startsWith("sum_")
  );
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

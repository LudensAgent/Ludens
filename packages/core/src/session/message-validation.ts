import {
  isMessageRole,
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { isSummaryMessage } from "@ludensagent/core/protocol/message.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import {
  isMessageKind,
  isToolResultStatus,
} from "@ludensagent/core/session/metadata-validation.ts";
import { parseToolCallShape } from "@ludensagent/core/session/tool-call.ts";
import type {
  ActiveContextItem,
  MessageId,
  MessageMetadata,
  MessageRole,
  MindMessage,
  PairingCheckResult,
  SessionId,
  ToolCall,
  ToolCallId,
} from "@ludensagent/core/session/types.ts";

export interface MessageValidationState {
  sessionId: SessionId;
  seenMessageIds: ReadonlySet<MessageId>;
  pendingToolCalls: ReadonlySet<ToolCallId>;
  knownToolCallIds: ReadonlySet<ToolCallId>;
}

export interface ValidatedMessageBatch {
  messages: MindMessage[];
  messageIds: MessageId[];
  addedToolCallIds: ToolCallId[];
  resolvedToolCallIds: ToolCallId[];
}

function invalid(message: string): SessionError {
  return new SessionError("invalid_message", message);
}

function pairing(message: string): SessionError {
  return new SessionError("tool_pairing", message);
}

function validateToolCalls(
  raw: unknown,
  label: string,
  known: ReadonlySet<ToolCallId>,
  pending: Set<ToolCallId>,
  added: Set<ToolCallId>
): ToolCall[] {
  if (!Array.isArray(raw)) {
    throw invalid(`${label}.toolCalls must be an array`);
  }

  const calls: ToolCall[] = [];
  for (const [index, candidate] of raw.entries()) {
    const call = parseToolCallShape(
      candidate,
      `${label}.toolCalls[${index}]`,
      "invalid_message"
    );
    if (known.has(call.id) || added.has(call.id)) {
      throw pairing(`duplicate tool call id: ${call.id}`);
    }
    added.add(call.id);
    pending.add(call.id);
    calls.push(call);
  }
  return calls;
}

function validateMetadata(
  raw: unknown,
  label: string,
  role: MessageRole,
  sessionId: SessionId,
  messageId: MessageId
): MessageMetadata {
  if (raw !== undefined && !isRecord(raw)) {
    throw invalid(`${label}.metadata must be an object`);
  }
  const metadata = raw ?? {};

  const normalized: MessageMetadata = { ...metadata, sessionId };

  if (metadata.sessionId !== undefined) {
    if (!isNonEmptyString(metadata.sessionId)) {
      throw invalid(`${label}.metadata.sessionId must be a non-empty string`);
    }
    if (metadata.sessionId !== sessionId) {
      throw invalid(
        `${label}.metadata.sessionId does not match the session`
      );
    }
  }

  const nonEmptyStringFields = [
    "turnId",
    "runId",
    "modelCallId",
    "externalExecutionId",
  ] as const;

  for (const field of nonEmptyStringFields) {
    const value = metadata[field];
    if (value === undefined) {
      continue;
    }
    if (!isNonEmptyString(value)) {
      throw invalid(`${label}.metadata.${field} must be a non-empty string`);
    }
    normalized[field] = value;
  }

  if (metadata.source !== undefined) {
    if (typeof metadata.source !== "string") {
      throw invalid(`${label}.metadata.source must be a string`);
    }
    normalized.source = metadata.source;
  }
  if (metadata.contextRefs !== undefined) {
    if (!isStringArray(metadata.contextRefs)) {
      throw invalid(`${label}.metadata.contextRefs must be a string array`);
    }
    normalized.contextRefs = metadata.contextRefs;
  }
  if (metadata.synthetic !== undefined) {
    if (typeof metadata.synthetic !== "boolean") {
      throw invalid(`${label}.metadata.synthetic must be a boolean`);
    }
    normalized.synthetic = metadata.synthetic;
  }
  if (metadata.kind !== undefined) {
    if (!isMessageKind(metadata.kind)) {
      throw invalid(`${label}.metadata.kind is invalid`);
    }
    normalized.kind = metadata.kind;
  }
  if (metadata.toolResultStatus !== undefined) {
    if (!isToolResultStatus(metadata.toolResultStatus)) {
      throw invalid(`${label}.metadata.toolResultStatus is invalid`);
    }
    normalized.toolResultStatus = metadata.toolResultStatus;
  }

  const kind = normalized.kind;
  if (
    (kind === "summary" || kind === "runtime_notice") &&
    normalized.synthetic !== true
  ) {
    throw invalid(`${label} with kind ${kind} must be synthetic`);
  }
  if (isSummaryMessage({ id: messageId, metadata: normalized })) {
    throw invalid(`${label} is a summary message and cannot enter the transcript`);
  }
  if (
    normalized.toolResultStatus !== undefined &&
    role !== "tool"
  ) {
    throw invalid(`${label}.metadata.toolResultStatus is only valid on tool messages`);
  }
  if (
    normalized.externalExecutionId !== undefined &&
    role !== "tool"
  ) {
    throw invalid(`${label}.metadata.externalExecutionId is only valid on tool messages`);
  }
  if (
    normalized.modelCallId !== undefined &&
    role !== "assistant"
  ) {
    throw invalid(`${label}.metadata.modelCallId is only valid on assistant messages`);
  }

  return normalized;
}

export function validateMessageBatch(
  input: unknown,
  state: MessageValidationState
): ValidatedMessageBatch {
  if (!Array.isArray(input) || input.length === 0) {
    throw invalid("messages must be a non-empty array");
  }

  const pending = new Set<ToolCallId>(state.pendingToolCalls);
  const messages: MindMessage[] = [];
  const addedMessageIds = new Set<MessageId>();
  const addedToolCallIds = new Set<ToolCallId>();
  const resolvedToolCallIds: ToolCallId[] = [];

  for (const [index, candidate] of input.entries()) {
    const label = `messages[${index}]`;
    if (!isRecord(candidate)) {
      throw invalid(`${label} must be an object`);
    }

    const id = candidate.id;
    if (!isNonEmptyString(id)) {
      throw invalid(`${label}.id must be a non-empty string`);
    }
    if (state.seenMessageIds.has(id) || addedMessageIds.has(id)) {
      throw new SessionError(
        "duplicate_message",
        `${label} duplicates message id ${id}`
      );
    }

    const role = candidate.role;
    if (!isMessageRole(role)) {
      throw invalid(`${label}.role is invalid`);
    }

    const createdAt = candidate.createdAt;
    if (!isNonNegativeInteger(createdAt)) {
      throw invalid(`${label}.createdAt must be a non-negative integer`);
    }

    const messageLabel = `${label} (${id})`;

    if (role !== "tool" && pending.size > 0) {
      throw pairing(
        `${messageLabel} (${role}) appears before tool results for: ${[
          ...pending,
        ].join(", ")}`
      );
    }

    const content = candidate.content;
    if (content !== undefined && typeof content !== "string") {
      throw invalid(`${messageLabel} content must be a string`);
    }

    const reasoningContent = candidate.reasoningContent;
    if (
      reasoningContent !== undefined &&
      typeof reasoningContent !== "string"
    ) {
      throw invalid(`${messageLabel} reasoningContent must be a string`);
    }
    if (reasoningContent !== undefined && role !== "assistant") {
      throw invalid(`${messageLabel} (${role}) must not have reasoningContent`);
    }

    let toolCalls: ToolCall[] | undefined;
    if (candidate.toolCalls !== undefined) {
      if (role !== "assistant") {
        throw invalid(`${messageLabel} (${role}) must not have toolCalls`);
      }
      toolCalls = validateToolCalls(
        candidate.toolCalls,
        messageLabel,
        state.knownToolCallIds,
        pending,
        addedToolCallIds
      );
    }

    let toolCallId: ToolCallId | undefined;
    if (candidate.toolCallId !== undefined) {
      if (!isNonEmptyString(candidate.toolCallId)) {
        throw invalid(`${messageLabel}.toolCallId must be a non-empty string`);
      }
      if (role !== "tool") {
        throw invalid(`${messageLabel} (${role}) must not have a toolCallId`);
      }
      toolCallId = candidate.toolCallId;
    }

    if (role === "system" || role === "user") {
      if (!isNonEmptyString(content)) {
        throw invalid(`${messageLabel} (${role}) must have non-empty content`);
      }
      if (toolCalls !== undefined) {
        throw invalid(`${messageLabel} (${role}) must not have toolCalls`);
      }
    } else if (role === "assistant") {
      const hasContent = typeof content === "string" && content.length > 0;
      const hasToolCalls = toolCalls !== undefined && toolCalls.length > 0;
      if (!hasContent && !hasToolCalls) {
        throw invalid(
          `${messageLabel} (assistant) must have content or toolCalls`
        );
      }
      if (toolCallId !== undefined) {
        throw invalid(`${messageLabel} (assistant) must not have a toolCallId`);
      }
    } else {
      if (toolCallId === undefined) {
        throw invalid(`${messageLabel} (tool) must have a toolCallId`);
      }
      if (typeof content !== "string") {
        throw invalid(`${messageLabel} (tool) must have string content`);
      }
      if (toolCalls !== undefined) {
        throw invalid(`${messageLabel} (tool) must not have toolCalls`);
      }
      if (!pending.has(toolCallId)) {
        throw pairing(
          `${messageLabel} (tool) references unknown or already resolved tool call ${toolCallId}`
        );
      }
      pending.delete(toolCallId);
      resolvedToolCallIds.push(toolCallId);
    }

    const metadata = validateMetadata(
      candidate.metadata,
      messageLabel,
      role,
      state.sessionId,
      id
    );

    addedMessageIds.add(id);

    const message: MindMessage = {
      id,
      role,
      createdAt,
      metadata,
      ...(content === undefined ? {} : { content }),
      ...(reasoningContent === undefined ? {} : { reasoningContent }),
      ...(toolCalls === undefined ? {} : { toolCalls }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
    };
    messages.push(message);
  }

  return {
    messages,
    messageIds: [...addedMessageIds],
    addedToolCallIds: [...addedToolCallIds],
    resolvedToolCallIds,
  };
}

export function checkToolPairing(
  items: ActiveContextItem[]
): PairingCheckResult {
  const pending = new Set<ToolCallId>();
  const known = new Set<ToolCallId>();
  const issues: string[] = [];

  for (const item of items) {
    const message = item.message;
    const label = `message ${message.id}`;

    if (message.role !== "tool" && pending.size > 0) {
      issues.push(`${label} appears before pending tool results`);
    }
    if (message.toolCallId !== undefined && message.role !== "tool") {
      issues.push(`${label} has a toolCallId but is not a tool message`);
    }
    if (message.role === "tool") {
      const toolCallId = message.toolCallId;
      if (toolCallId === undefined) {
        issues.push(`${label} is a tool message without toolCallId`);
      } else if (!pending.has(toolCallId)) {
        issues.push(`${label} references unknown tool call ${toolCallId}`);
      } else {
        pending.delete(toolCallId);
      }
    }
    if (message.role === "assistant" && message.toolCalls !== undefined) {
      for (const call of message.toolCalls) {
        if (known.has(call.id)) {
          issues.push(`duplicate tool call id ${call.id}`);
        }
        known.add(call.id);
        pending.add(call.id);
      }
    }
  }

  return {
    valid: issues.length === 0 && pending.size === 0,
    pendingToolCallIds: [...pending],
    issues,
  };
}

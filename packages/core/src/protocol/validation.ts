import { ProviderError } from "@ludens/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isReasoningEffort,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import type {
  ModelRequest,
  ReasoningRequest,
} from "@ludens/core/protocol/model.ts";

interface ToolCallState {
  seenIds: Set<string>;
  pending: Set<string>;
}

function invalid(message: string): ProviderError {
  return new ProviderError({
    code: "invalid_request",
    message,
    retryable: false,
  });
}

export type ReasoningRequestRead =
  | { valid: true; value: ReasoningRequest }
  | { valid: false; issue: string };

/**
 * Checks the provider-neutral reasoning shape once so every boundary uses the
 * same rules. Callers choose their own error type from the returned issue.
 */
export function readReasoningRequest(
  input: unknown,
  label = "reasoning"
): ReasoningRequestRead {
  if (!isRecord(input)) {
    return { valid: false, issue: `${label} must be an object` };
  }
  if (typeof input.enabled !== "boolean") {
    return { valid: false, issue: `${label}.enabled must be a boolean` };
  }
  if (input.effort !== undefined && !isReasoningEffort(input.effort)) {
    return {
      valid: false,
      issue: `${label}.effort must be one of low, medium, high, max`,
    };
  }
  if (input.enabled === false && input.effort !== undefined) {
    return {
      valid: false,
      issue: `${label}.effort requires reasoning.enabled to be true`,
    };
  }
  return {
    valid: true,
    value: {
      enabled: input.enabled,
      ...(input.effort === undefined ? {} : { effort: input.effort }),
    },
  };
}

function messageLabel(message: unknown, index: number): string {
  if (
    isRecord(message) &&
    typeof message.id === "string" &&
    message.id.length > 0
  ) {
    return `messages[${index}] (${message.id})`;
  }
  return `messages[${index}]`;
}

function validateTools(tools: unknown): void {
  if (!Array.isArray(tools)) {
    throw invalid("tools must be an array");
  }

  const seenNames = new Set<string>();

  for (const [index, tool] of tools.entries()) {
    if (!isRecord(tool)) {
      throw invalid(`tools[${index}] must be an object`);
    }
    if (!isNonEmptyString(tool.name)) {
      throw invalid(`tools[${index}].name must be a non-empty string`);
    }
    if (seenNames.has(tool.name)) {
      throw invalid(`duplicate tool name: ${tool.name}`);
    }
    seenNames.add(tool.name);

    if (typeof tool.description !== "string") {
      throw invalid(`tools[${index}].description must be a string`);
    }
    if (!isRecord(tool.parameters)) {
      throw invalid(`tools[${index}].parameters must be an object`);
    }
  }
}

function validateToolCall(
  call: unknown,
  label: string,
  callIndex: number,
  state: ToolCallState
): void {
  const callLabel = `${label}.toolCalls[${callIndex}]`;

  if (!isRecord(call)) {
    throw invalid(`${callLabel} must be an object`);
  }
  if (!isNonEmptyString(call.id)) {
    throw invalid(`${callLabel}.id must be a non-empty string`);
  }
  if (state.seenIds.has(call.id)) {
    throw invalid(`duplicate tool call id: ${call.id}`);
  }
  if (!isNonEmptyString(call.name)) {
    throw invalid(`${callLabel}.name must be a non-empty string`);
  }
  if (!isRecord(call.arguments)) {
    throw invalid(`${callLabel}.arguments must be an object`);
  }

  state.seenIds.add(call.id);
  state.pending.add(call.id);
}

function validateMessage(
  message: unknown,
  messageIndex: number,
  state: ToolCallState
): void {
  const label = messageLabel(message, messageIndex);

  if (!isRecord(message)) {
    throw invalid(`${label} must be an object`);
  }

  const role = message.role;

  if (
    role !== "system" &&
    role !== "user" &&
    role !== "assistant" &&
    role !== "tool"
  ) {
    throw invalid(`${label}.role is invalid`);
  }

  if (message.reasoningContent !== undefined) {
    if (typeof message.reasoningContent !== "string") {
      throw invalid(`${label}.reasoningContent must be a string`);
    }
    if (role !== "assistant") {
      throw invalid(
        `${label} (${role}) must not have reasoningContent`
      );
    }
  }

  if (role === "tool") {
    if (!isNonEmptyString(message.toolCallId)) {
      throw invalid(`${label} (tool) must have a toolCallId`);
    }
    if (!state.pending.has(message.toolCallId)) {
      throw invalid(
        `${label} (tool) references unknown or already resolved tool call ${message.toolCallId}`
      );
    }
    if (typeof message.content !== "string") {
      throw invalid(`${label} (tool) must have string content`);
    }
    state.pending.delete(message.toolCallId);
    return;
  }

  if (state.pending.size > 0) {
    throw invalid(
      `${label} (${role}) appears before tool results for: ${[
        ...state.pending,
      ].join(", ")}`
    );
  }

  if (message.toolCallId !== undefined) {
    throw invalid(`${label} (${role}) must not have a toolCallId`);
  }
  if (message.toolCalls !== undefined && role !== "assistant") {
    throw invalid(`${label} (${role}) must not have toolCalls`);
  }

  if (role === "system" || role === "user") {
    if (!isNonEmptyString(message.content)) {
      throw invalid(`${label} (${role}) must have non-empty content`);
    }
    return;
  }

  if (message.content !== undefined && typeof message.content !== "string") {
    throw invalid(`${label} (assistant) content must be a string`);
  }

  const toolCalls = message.toolCalls;
  if (toolCalls !== undefined && !Array.isArray(toolCalls)) {
    throw invalid(`${label} (assistant) toolCalls must be an array`);
  }

  const hasContent =
    typeof message.content === "string" && message.content.length > 0;
  const hasToolCalls =
    toolCalls !== undefined && toolCalls.length > 0;

  if (!hasContent && !hasToolCalls) {
    throw invalid(
      `${label} (assistant) must have content or toolCalls`
    );
  }

  if (toolCalls === undefined || toolCalls.length === 0) {
    return;
  }

  for (const [callIndex, call] of toolCalls.entries()) {
    validateToolCall(call, label, callIndex, state);
  }
}

export function validateModelRequest(
  request: unknown
): asserts request is ModelRequest {
  if (!isRecord(request)) {
    throw invalid("request must be an object");
  }
  if (!isNonEmptyString(request.requestId)) {
    throw invalid("requestId must be a non-empty string");
  }
  if (!isNonEmptyString(request.model)) {
    throw invalid("model must be a non-empty string");
  }
  if (
    typeof request.maxOutputTokens !== "number" ||
    !Number.isInteger(request.maxOutputTokens) ||
    request.maxOutputTokens <= 0
  ) {
    throw invalid("maxOutputTokens must be a positive integer");
  }
  if (request.metadata !== undefined && !isRecord(request.metadata)) {
    throw invalid("metadata must be an object");
  }
  if (request.reasoning !== undefined) {
    const reasoning = readReasoningRequest(request.reasoning);
    if (!reasoning.valid) {
      throw invalid(reasoning.issue);
    }
  }

  validateTools(request.tools);

  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw invalid("messages must be a non-empty array");
  }

  const state: ToolCallState = {
    seenIds: new Set<string>(),
    pending: new Set<string>(),
  };

  for (const [index, message] of request.messages.entries()) {
    validateMessage(message, index, state);
  }

  if (state.pending.size > 0) {
    throw invalid(
      `unpaired tool calls: ${[...state.pending].join(", ")}`
    );
  }
}

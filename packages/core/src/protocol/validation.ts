import { ProviderError } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isPlainObject,
  isReasoningEffort,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { ToolCall } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ReasoningRequest,
} from "@ludensagent/core/protocol/model.ts";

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

export type ToolCallShapeRead =
  | { valid: true; value: ToolCall }
  | { valid: false; issue: string };

/**
 * Checks the provider-neutral ToolCall shape once so every boundary uses the
 * same rules. Callers choose their own error type from the returned issue.
 */
export function readToolCallShape(
  input: unknown,
  label: string
): ToolCallShapeRead {
  if (!isRecord(input)) {
    return { valid: false, issue: `${label} must be an object` };
  }
  if (!isNonEmptyString(input.id)) {
    return {
      valid: false,
      issue: `${label}.id must be a non-empty string`,
    };
  }
  if (!isNonEmptyString(input.name)) {
    return {
      valid: false,
      issue: `${label}.name must be a non-empty string`,
    };
  }
  if (!isPlainObject(input.arguments)) {
    return {
      valid: false,
      issue: `${label}.arguments must be a plain object`,
    };
  }
  if (
    input.rawArguments !== undefined &&
    typeof input.rawArguments !== "string"
  ) {
    return {
      valid: false,
      issue: `${label}.rawArguments must be a string`,
    };
  }
  if (
    input.argumentsError !== undefined &&
    typeof input.argumentsError !== "string"
  ) {
    return {
      valid: false,
      issue: `${label}.argumentsError must be a string`,
    };
  }
  return {
    valid: true,
    value: {
      id: input.id,
      name: input.name,
      arguments: input.arguments,
      ...(input.rawArguments === undefined
        ? {}
        : { rawArguments: input.rawArguments }),
      ...(input.argumentsError === undefined
        ? {}
        : { argumentsError: input.argumentsError }),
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
  const parsed = readToolCallShape(
    call,
    `${label}.toolCalls[${callIndex}]`
  );
  if (!parsed.valid) {
    throw invalid(parsed.issue);
  }

  const callId = parsed.value.id;
  if (state.seenIds.has(callId)) {
    throw invalid(`duplicate tool call id: ${callId}`);
  }

  state.seenIds.add(callId);
  state.pending.add(callId);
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

  if (message.toolCalls !== undefined && role !== "assistant") {
    throw invalid(`${label} (${role}) must not have toolCalls`);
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
  if (
    request.timeoutMs !== undefined &&
    (typeof request.timeoutMs !== "number" ||
      !Number.isInteger(request.timeoutMs) ||
      request.timeoutMs < 1 ||
      request.timeoutMs > 2_147_483_647)
  ) {
    throw invalid("timeoutMs must be an integer between 1 and 2147483647");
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

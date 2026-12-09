import { ProviderError } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isReasoningEffort,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { ProviderId } from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage, ToolCall } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ModelResponse,
  ProviderResponseMetadata,
  ReasoningEffort,
  ReasoningRequest,
  TokenUsage,
  ToolDefinition,
} from "@ludensagent/core/protocol/model.ts";
import type {
  MaxTokensField,
  OpenAiCacheFields,
  OpenAiChatMessage,
  OpenAiChatRequest,
  OpenAiTool,
  OpenAiToolCall,
  ReasoningDialect,
} from "@ludensagent/core/providers/openai-chat-types.ts";

export interface OpenAiResponseContext {
  providerId: ProviderId;
  latencyMs: number;
  responseRequestId?: string;
}

/**
 * Internal OpenAI Chat Completions mapper.
 *
 * Authoritative validation:
 * - validateModelRequest is authoritative for provider requests.
 * - provider option validation is authoritative for configuration.
 * - these guards only protect direct mapper calls from fabricated wire values
 *   and raw TypeErrors.
 */
const OPENAI_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function protocolError(message: string, cause?: unknown): ProviderError {
  return new ProviderError({
    code: "protocol",
    message,
    retryable: false,
    cause,
  });
}

function invalidRequest(message: string): ProviderError {
  return new ProviderError({
    code: "invalid_request",
    message,
    retryable: false,
  });
}

const OPENAI_EFFORT: Record<
  Exclude<ReasoningEffort, "max">,
  "low" | "medium" | "high"
> = {
  low: "low",
  medium: "medium",
  high: "high",
};

const DEEPSEEK_EFFORT: Record<
  ReasoningEffort,
  "low" | "high" | "max"
> = {
  low: "low",
  // DeepSeek maps medium to high; low/high/max are passed through.
  medium: "high",
  high: "high",
  max: "max",
};

function toOpenAiReasoningEffort(
  effort: ReasoningEffort
): "low" | "medium" | "high" {
  if (effort === "max") {
    throw invalidRequest(
      'reasoning.effort "max" is only supported by the deepseek dialect'
    );
  }
  return OPENAI_EFFORT[effort];
}

function toDeepSeekReasoningEffort(
  effort: ReasoningEffort
): "low" | "high" | "max" {
  return DEEPSEEK_EFFORT[effort];
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : undefined;
}

function notJsonSerializable(
  callId: string,
  cause?: unknown
): ProviderError {
  return new ProviderError({
    code: "invalid_request",
    message: `Tool call ${callId} arguments are not JSON-serializable`,
    retryable: false,
    cause,
  });
}

function serializeToolArguments(call: ToolCall): string {
  if (call.argumentsError !== undefined && call.rawArguments !== undefined) {
    return call.rawArguments;
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(call.arguments);
  } catch (error) {
    throw notJsonSerializable(call.id, error);
  }

  if (serialized === undefined) {
    throw notJsonSerializable(call.id);
  }

  return serialized;
}

function toOpenAiToolCall(call: ToolCall): OpenAiToolCall {
  return {
    id: call.id,
    type: "function",
    function: {
      name: call.name,
      arguments: serializeToolArguments(call),
    },
  };
}

function toOpenAiTool(tool: ToolDefinition): OpenAiTool {
  if (!isNonEmptyString(tool.name)) {
    throw invalidRequest("tool.name must be a non-empty string");
  }
  if (!OPENAI_TOOL_NAME_PATTERN.test(tool.name)) {
    throw invalidRequest(
      `Tool name is not valid for OpenAI Chat Completions: ${tool.name}`
    );
  }
  if (typeof tool.description !== "string") {
    throw invalidRequest("tool.description must be a string");
  }
  if (!isRecord(tool.parameters)) {
    throw invalidRequest("tool.parameters must be an object");
  }

  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  };
}

function toOpenAiMessage(
  message: MindMessage,
  dialect: ReasoningDialect,
  includeReasoningContent: boolean
): OpenAiChatMessage {
  switch (message.role) {
    case "system":
      if (!isNonEmptyString(message.content)) {
        throw invalidRequest(`System message ${message.id} must have content`);
      }
      return { role: "system", content: message.content };
    case "user":
      if (!isNonEmptyString(message.content)) {
        throw invalidRequest(`User message ${message.id} must have content`);
      }
      return { role: "user", content: message.content };
    case "assistant": {
      if (
        message.content !== undefined &&
        typeof message.content !== "string"
      ) {
        throw invalidRequest(
          `Assistant message ${message.id} content must be a string`
        );
      }
      if (
        message.reasoningContent !== undefined &&
        typeof message.reasoningContent !== "string"
      ) {
        throw invalidRequest(
          `Assistant message ${message.id} reasoningContent must be a string`
        );
      }
      if (
        message.toolCalls !== undefined &&
        !Array.isArray(message.toolCalls)
      ) {
        throw invalidRequest(
          `Assistant message ${message.id} toolCalls must be an array`
        );
      }

      const hasContent =
        typeof message.content === "string" && message.content.length > 0;
      const toolCalls =
        message.toolCalls === undefined || message.toolCalls.length === 0
          ? undefined
          : message.toolCalls.map(toOpenAiToolCall);

      if (!hasContent && toolCalls === undefined) {
        throw invalidRequest(
          `Assistant message ${message.id} must have content or toolCalls`
        );
      }

      return {
        role: "assistant",
        content: message.content ?? null,
        ...(dialect !== "deepseek" ||
        !includeReasoningContent ||
        message.reasoningContent === undefined
          ? {}
          : { reasoning_content: message.reasoningContent }),
        ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
      };
    }
    case "tool":
      if (!isNonEmptyString(message.toolCallId)) {
        throw invalidRequest(`Tool message ${message.id} must have a toolCallId`);
      }
      if (typeof message.content !== "string") {
        throw invalidRequest(`Tool message ${message.id} must have content`);
      }
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        content: message.content,
      };
    default:
      throw invalidRequest(`Unknown message role: ${String(message.role)}`);
  }
}

export function toOpenAiChatRequest(
  request: ModelRequest,
  defaultReasoning?: ReasoningRequest | null,
  dialect: ReasoningDialect = "openai",
  cache?: OpenAiCacheFields,
  maxTokensField: MaxTokensField = "max_tokens"
): OpenAiChatRequest {
  if (!isRecord(request)) {
    throw invalidRequest("request must be an object");
  }
  if (!Array.isArray(request.messages)) {
    throw invalidRequest("request.messages must be an array");
  }
  if (!Array.isArray(request.tools)) {
    throw invalidRequest("request.tools must be an array");
  }
  if (!isNonEmptyString(request.model)) {
    throw invalidRequest("request.model must be a non-empty string");
  }
  if (
    typeof request.maxOutputTokens !== "number" ||
    !Number.isInteger(request.maxOutputTokens) ||
    request.maxOutputTokens <= 0
  ) {
    throw invalidRequest("request.maxOutputTokens must be a positive integer");
  }

  // DeepSeek thinking+tool-call protocol: only assistant messages in the
  // active turn (after the latest user message) should carry reasoning_content.
  // Sending historical reasoning_content from prior user turns bloats prompt
  // tokens and triggers cascading cache misses and output truncation.
  let lastUserIndex = -1;
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const candidate = request.messages[index];
    if (isRecord(candidate) && candidate.role === "user") {
      lastUserIndex = index;
      break;
    }
  }

  const body: OpenAiChatRequest = {
    model: request.model,
    messages: request.messages.map((message, index) => {
      if (!isRecord(message)) {
        throw invalidRequest(`messages[${index}] must be an object`);
      }
      return toOpenAiMessage(message, dialect, index > lastUserIndex);
    }),
    ...(maxTokensField === "max_completion_tokens"
      ? { max_completion_tokens: request.maxOutputTokens }
      : { max_tokens: request.maxOutputTokens }),
    ...(cache?.promptCacheKey === undefined
      ? {}
      : { prompt_cache_key: cache.promptCacheKey }),
    ...(cache?.user === undefined ? {} : { user: cache.user }),
  };

  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool, index) => {
      if (!isRecord(tool)) {
        throw invalidRequest(`tools[${index}] must be an object`);
      }
      return toOpenAiTool(tool);
    });
    body.tool_choice = "auto";
  }

  const reasoning = request.reasoning ?? defaultReasoning;
  if (reasoning !== undefined && reasoning !== null) {
    if (!isRecord(reasoning) || typeof reasoning.enabled !== "boolean") {
      throw invalidRequest("reasoning.enabled must be a boolean");
    }
    if (
      reasoning.effort !== undefined &&
      !isReasoningEffort(reasoning.effort)
    ) {
      throw invalidRequest(
        "reasoning.effort must be low, medium, high, or max"
      );
    }
    if (
      reasoning.enabled === false &&
      reasoning.effort !== undefined
    ) {
      throw invalidRequest(
        "reasoning.effort requires reasoning.enabled to be true"
      );
    }

    if (dialect === "deepseek") {
      if (reasoning.enabled) {
        body.thinking = { type: "enabled" };
        if (reasoning.effort !== undefined) {
          body.reasoning_effort = toDeepSeekReasoningEffort(reasoning.effort);
        }
      } else {
        body.thinking = { type: "disabled" };
      }
    } else if (reasoning.enabled) {
      if (reasoning.effort === undefined) {
        throw invalidRequest(
          "reasoning.effort is required when reasoning is enabled for the openai dialect"
        );
      }
      body.reasoning_effort = toOpenAiReasoningEffort(reasoning.effort);
    }
  }

  return body;
}

function mapContent(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw protocolError("choices[0].message.content must be a string or null");
  }
  return value;
}

interface ParsedToolArguments {
  arguments: Record<string, unknown>;
  rawArguments: string;
  argumentsError?: string;
}

function parseToolArguments(rawArguments: string): ParsedToolArguments {
  if (rawArguments.trim() === "") {
    return { arguments: {}, rawArguments };
  }

  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (isRecord(parsed)) {
      return { arguments: parsed, rawArguments };
    }
    return {
      arguments: {},
      rawArguments,
      argumentsError: "Tool arguments must be a JSON object",
    };
  } catch (error) {
    return {
      arguments: {},
      rawArguments,
      argumentsError:
        error instanceof Error ? error.message : "Invalid tool arguments JSON",
    };
  }
}

function mapToolCall(value: unknown, index: number): ToolCall {
  const callLabel = `choices[0].message.tool_calls[${index}]`;

  if (!isRecord(value)) {
    throw protocolError(`${callLabel} must be an object`);
  }
  if (typeof value.id !== "string" || value.id.length === 0) {
    throw protocolError(`${callLabel}.id must be a non-empty string`);
  }
  if (!isRecord(value.function)) {
    throw protocolError(`${callLabel}.function must be an object`);
  }
  const name = value.function.name;
  if (typeof name !== "string" || name.length === 0) {
    throw protocolError(
      `${callLabel}.function.name must be a non-empty string`
    );
  }

  const wireArguments = value.function.arguments;
  if (
    wireArguments !== undefined &&
    wireArguments !== null &&
    typeof wireArguments !== "string"
  ) {
    throw protocolError(`${callLabel}.function.arguments must be a string`);
  }

  const rawArguments = wireArguments ?? "";

  return {
    id: value.id,
    name,
    ...parseToolArguments(rawArguments),
  };
}

function mapToolCalls(value: unknown): ToolCall[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw protocolError("choices[0].message.tool_calls must be an array");
  }
  if (value.length === 0) {
    return undefined;
  }

  const seenIds = new Set<string>();
  return value.map((rawCall, index) => {
    const call = mapToolCall(rawCall, index);
    if (seenIds.has(call.id)) {
      throw protocolError(`Duplicate tool call id: ${call.id}`);
    }
    seenIds.add(call.id);
    return call;
  });
}

function resolveRequestId(
  bodyRequestId: unknown,
  headerRequestId: string | undefined
): string | undefined {
  return isNonEmptyString(bodyRequestId)
    ? bodyRequestId
    : headerRequestId;
}

function mapFinishReason(rawFinishReason: string | undefined): ModelResponse["finishReason"] {
  switch (rawFinishReason) {
    case "stop":
    case "length":
    case "tool_calls":
    case "content_filter":
      return rawFinishReason;
    default:
      return "other";
  }
}

interface UsageMapping {
  usage?: TokenUsage;
  extensions: Record<string, unknown>;
}

function mapUsage(value: unknown): UsageMapping {
  const extensions: Record<string, unknown> = {};

  if (!isRecord(value)) {
    return { extensions };
  }

  const inputTokens = finiteNumber(value.prompt_tokens);
  const outputTokens = finiteNumber(value.completion_tokens);
  if (inputTokens === undefined || outputTokens === undefined) {
    return { extensions };
  }

  const reportedTotal = finiteNumber(value.total_tokens);
  if (reportedTotal === undefined) {
    extensions.totalTokensDerived = true;
  }

  // OpenAI is the primary schema. DeepSeek-compatible cache fields are a
  // fallback for endpoints that expose the same chat completions shape.
  const openAiCached = isRecord(value.prompt_tokens_details)
    ? finiteNumber(value.prompt_tokens_details.cached_tokens)
    : undefined;
  const deepSeekCached = finiteNumber(value.prompt_cache_hit_tokens);
  const cacheReadTokens = openAiCached ?? deepSeekCached;

  if (openAiCached !== undefined && deepSeekCached !== undefined) {
    extensions.compatibilityCacheHitTokens = deepSeekCached;
  }

  const cacheMissTokens = finiteNumber(value.prompt_cache_miss_tokens);

  const reasoningTokens = isRecord(value.completion_tokens_details)
    ? finiteNumber(value.completion_tokens_details.reasoning_tokens)
    : undefined;
  if (reasoningTokens !== undefined) {
    extensions.reasoningTokens = reasoningTokens;
  }

  return {
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: reportedTotal ?? inputTokens + outputTokens,
      ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
      ...(cacheMissTokens === undefined ? {} : { cacheMissTokens }),
    },
    extensions,
  };
}

export function fromOpenAiChatResponse(
  body: unknown,
  request: ModelRequest,
  context: OpenAiResponseContext
): ModelResponse {
  if (!isRecord(body)) {
    throw protocolError("Provider response must be an object");
  }

  const choices = body.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw protocolError("Provider response must contain at least one choice");
  }

  const choice = choices[0];
  if (!isRecord(choice)) {
    throw protocolError("choices[0] must be an object");
  }

  const message = choice.message;
  if (!isRecord(message)) {
    throw protocolError("choices[0].message must be an object");
  }

  const content = mapContent(message.content);
  const toolCalls = mapToolCalls(message.tool_calls);
  const rawFinishReason =
    typeof choice.finish_reason === "string"
      ? choice.finish_reason
      : undefined;

  let finishReason = mapFinishReason(rawFinishReason);
  if (
    toolCalls !== undefined &&
    finishReason !== "length" &&
    finishReason !== "content_filter" &&
    finishReason !== "other"
  ) {
    // Keep terminal reasons: a truncated or filtered response must not look
    // like a normal tool-call response just because partial calls are present.
    finishReason = "tool_calls";
  } else if (rawFinishReason === "tool_calls") {
    throw protocolError(
      "finish_reason is tool_calls but no tool calls were returned"
    );
  }

  const usageMapping = mapUsage(body.usage);
  const usage = usageMapping.usage;
  const extensions: Record<string, unknown> = {
    ...usageMapping.extensions,
  };
  if (choices.length > 1) {
    extensions.additionalChoices = choices.length - 1;
  }

  const reasoningContent =
    typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : undefined;

  const requestId = resolveRequestId(
    body.id,
    context.responseRequestId
  );
  const metadata: ProviderResponseMetadata = {
    providerId: context.providerId,
    model:
      typeof body.model === "string" ? body.model : request.model,
    ...(requestId === undefined ? {} : { requestId }),
    latencyMs: context.latencyMs,
    ...(rawFinishReason === undefined ? {} : { rawFinishReason }),
    ...(Object.keys(extensions).length === 0 ? {} : { extensions }),
  };

  return {
    ...(content === undefined ? {} : { content }),
    ...(reasoningContent === undefined ? {} : { reasoningContent }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    finishReason,
    ...(usage === undefined ? {} : { usage }),
    metadata,
  };
}

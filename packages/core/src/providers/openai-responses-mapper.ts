import { ProviderError } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isReasoningEffort,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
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
import type { OpenAiResponseContext } from "@ludensagent/core/providers/openai-chat-mapper.ts";
import type { OpenAiCacheFields } from "@ludensagent/core/providers/openai-chat-types.ts";

const OPENAI_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const RUNTIME_CONTEXT_PREFIX = "<runtime_context>\n";

export interface OpenAiResponsesCacheBreakpoint {
  mode: "explicit";
}

export interface OpenAiResponsesInputTextPart {
  type: "input_text";
  text: string;
  prompt_cache_breakpoint?: OpenAiResponsesCacheBreakpoint;
}

export type OpenAiResponsesInputItem =
  | {
      role: "system" | "user" | "assistant";
      content: string | OpenAiResponsesInputTextPart[];
    }
  | {
      type: "function_call";
      call_id: string;
      name: string;
      arguments: string;
    }
  | {
      type: "function_call_output";
      call_id: string;
      output: string | OpenAiResponsesInputTextPart[];
    };

export interface OpenAiResponsesTool {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: false;
}

export type OpenAiServiceTier = "auto" | "default" | "flex" | "priority";

export interface OpenAiResponsesRequest {
  model: string;
  input: OpenAiResponsesInputItem[];
  max_output_tokens: number;
  store: false;
  tools?: OpenAiResponsesTool[];
  tool_choice?: "auto";
  reasoning?: { effort: "low" | "medium" | "high" };
  prompt_cache_key?: string;
  user?: string;
  service_tier?: OpenAiServiceTier;
}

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

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : undefined;
}

function serializeToolArguments(call: ToolCall): string {
  if (call.argumentsError !== undefined && call.rawArguments !== undefined) {
    return call.rawArguments;
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(call.arguments);
  } catch (error) {
    throw new ProviderError({
      code: "invalid_request",
      message: `Tool call ${call.id} arguments are not JSON-serializable`,
      retryable: false,
      cause: error,
    });
  }

  if (serialized === undefined) {
    throw invalidRequest(
      `Tool call ${call.id} arguments are not JSON-serializable`
    );
  }

  return serialized;
}

function toResponsesTool(tool: ToolDefinition): OpenAiResponsesTool {
  if (!isNonEmptyString(tool.name)) {
    throw invalidRequest("tool.name must be a non-empty string");
  }
  if (!OPENAI_TOOL_NAME_PATTERN.test(tool.name)) {
    throw invalidRequest(
      `Tool name is not valid for OpenAI Responses: ${tool.name}`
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
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  };
}

function isEphemeralRuntimeContextTail(message: MindMessage): boolean {
  if (message.role !== "user" || typeof message.content !== "string") {
    return false;
  }
  if (message.content.startsWith(RUNTIME_CONTEXT_PREFIX)) {
    return true;
  }
  return (
    isRecord(message.metadata) &&
    message.metadata.synthetic === true &&
    message.metadata.source === "context"
  );
}

function toInputTextParts(text: string): OpenAiResponsesInputTextPart[] {
  return [{ type: "input_text", text }];
}

function attachBreakpointBefore(
  items: OpenAiResponsesInputItem[],
  endExclusive: number
): void {
  // Walk backwards so we never attach an input_text breakpoint to assistant
  // or function_call items.
  for (let index = endExclusive - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    if ("type" in item) {
      if (
        item.type === "function_call_output" &&
        Array.isArray(item.output) &&
        item.output.length > 0
      ) {
        item.output[item.output.length - 1]!.prompt_cache_breakpoint = {
          mode: "explicit",
        };
        return;
      }
      continue;
    }
    if (
      (item.role === "user" || item.role === "system") &&
      Array.isArray(item.content) &&
      item.content.length > 0
    ) {
      item.content[item.content.length - 1]!.prompt_cache_breakpoint = {
        mode: "explicit",
      };
      return;
    }
  }
}

function appendResponsesInputItems(
  items: OpenAiResponsesInputItem[],
  message: MindMessage,
  useInputTextParts: boolean
): void {
  switch (message.role) {
    case "system":
      if (!isNonEmptyString(message.content)) {
        throw invalidRequest(`System message ${message.id} must have content`);
      }
      items.push({
        role: "system",
        content: useInputTextParts
          ? toInputTextParts(message.content)
          : message.content,
      });
      return;
    case "user":
      if (!isNonEmptyString(message.content)) {
        throw invalidRequest(`User message ${message.id} must have content`);
      }
      items.push({
        role: "user",
        content: useInputTextParts
          ? toInputTextParts(message.content)
          : message.content,
      });
      return;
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
          : message.toolCalls;

      if (!hasContent && toolCalls === undefined) {
        throw invalidRequest(
          `Assistant message ${message.id} must have content or toolCalls`
        );
      }

      if (hasContent) {
        items.push({ role: "assistant", content: message.content! });
      }
      if (toolCalls !== undefined) {
        for (const call of toolCalls) {
          items.push({
            type: "function_call",
            call_id: call.id,
            name: call.name,
            arguments: serializeToolArguments(call),
          });
        }
      }
      return;
    }
    case "tool":
      if (!isNonEmptyString(message.toolCallId)) {
        throw invalidRequest(`Tool message ${message.id} must have a toolCallId`);
      }
      if (typeof message.content !== "string") {
        throw invalidRequest(`Tool message ${message.id} must have content`);
      }
      items.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: useInputTextParts
          ? toInputTextParts(message.content)
          : message.content,
      });
      return;
    default:
      throw invalidRequest(`Unknown message role: ${String(message.role)}`);
  }
}

export function toOpenAiResponsesRequest(
  request: ModelRequest,
  defaultReasoning?: ReasoningRequest | null,
  cache?: OpenAiCacheFields,
  serviceTier?: OpenAiServiceTier
): OpenAiResponsesRequest {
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

  const lastMessage =
    request.messages.length >= 2
      ? request.messages[request.messages.length - 1]
      : undefined;
  // When prompt caching is enabled and Ludens appends an ephemeral
  // <runtime_context> tail, serialize breakpoint-eligible items uniformly as
  // input_text parts and mark the last stable item before the tail so GPT-6's
  // prefix cache matches the append-only history instead of falling back to
  // the system prompt.
  const useCacheBreakpoint =
    cache?.promptCacheKey !== undefined &&
    isRecord(lastMessage) &&
    isEphemeralRuntimeContextTail(lastMessage);

  const input: OpenAiResponsesInputItem[] = [];
  let anchorInputIndex: number | undefined;
  for (let index = 0; index < request.messages.length; index += 1) {
    const message = request.messages[index];
    if (!isRecord(message)) {
      throw invalidRequest(`messages[${index}] must be an object`);
    }
    if (
      useCacheBreakpoint &&
      index < request.messages.length - 1 &&
      isEphemeralRuntimeContextTail(message)
    ) {
      anchorInputIndex = input.length;
    }
    appendResponsesInputItems(input, message, useCacheBreakpoint);
  }
  if (useCacheBreakpoint) {
    attachBreakpointBefore(input, input.length - 1);
    // Also checkpoint right before a pinned mid-history Epoch runAnchor so
    // anchor rotation preserves the pre-anchor prefix instead of falling back
    // to the system prompt.
    if (anchorInputIndex !== undefined && anchorInputIndex > 0) {
      attachBreakpointBefore(input, anchorInputIndex);
    }
  }

  const body: OpenAiResponsesRequest = {
    model: request.model,
    input,
    max_output_tokens: request.maxOutputTokens,
    store: false,
    ...(cache?.promptCacheKey === undefined
      ? {}
      : { prompt_cache_key: cache.promptCacheKey }),
    ...(cache?.user === undefined ? {} : { user: cache.user }),
    ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
  };

  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool, index) => {
      if (!isRecord(tool)) {
        throw invalidRequest(`tools[${index}] must be an object`);
      }
      return toResponsesTool(tool);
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
    if (reasoning.enabled === false && reasoning.effort !== undefined) {
      throw invalidRequest(
        "reasoning.effort requires reasoning.enabled to be true"
      );
    }
    if (reasoning.enabled) {
      if (reasoning.effort === undefined) {
        throw invalidRequest(
          "reasoning.effort is required when reasoning is enabled for the openai dialect"
        );
      }
      body.reasoning = { effort: toOpenAiReasoningEffort(reasoning.effort) };
    }
  }

  return body;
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

function mapResponsesUsage(value: unknown): {
  usage?: TokenUsage;
  extensions: Record<string, unknown>;
} {
  const extensions: Record<string, unknown> = {};
  if (!isRecord(value)) {
    return { extensions };
  }

  const inputTokens = finiteNumber(value.input_tokens);
  const outputTokens = finiteNumber(value.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) {
    return { extensions };
  }

  const reportedTotal = finiteNumber(value.total_tokens);
  if (reportedTotal === undefined) {
    extensions.totalTokensDerived = true;
  }

  const cacheReadTokens = isRecord(value.input_tokens_details)
    ? finiteNumber(value.input_tokens_details.cached_tokens)
    : undefined;
  const cacheWriteTokens = isRecord(value.input_tokens_details)
    ? finiteNumber(value.input_tokens_details.cache_write_tokens)
    : undefined;
  const reasoningTokens = isRecord(value.output_tokens_details)
    ? finiteNumber(value.output_tokens_details.reasoning_tokens)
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
      ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    },
    extensions,
  };
}

export function fromOpenAiResponsesResponse(
  body: unknown,
  request: ModelRequest,
  context: OpenAiResponseContext
): ModelResponse {
  if (!isRecord(body)) {
    throw protocolError("Provider response must be an object");
  }

  const output = body.output;
  if (!Array.isArray(output)) {
    throw protocolError("Provider response must contain an output array");
  }

  const textParts: string[] = [];
  const calls: ToolCall[] = [];
  const seenCallIds = new Set<string>();
  let sawRefusal = false;

  for (let index = 0; index < output.length; index += 1) {
    const item = output[index];
    if (!isRecord(item) || typeof item.type !== "string") {
      throw protocolError(`output[${index}] must be an object with a type`);
    }
    if (item.type === "message") {
      if (!Array.isArray(item.content)) {
        throw protocolError(`output[${index}].content must be an array`);
      }
      for (let partIndex = 0; partIndex < item.content.length; partIndex += 1) {
        const part = item.content[partIndex];
        if (!isRecord(part) || typeof part.type !== "string") {
          throw protocolError(
            `output[${index}].content[${partIndex}] must be an object with a type`
          );
        }
        if (part.type === "output_text") {
          if (typeof part.text !== "string") {
            throw protocolError(
              `output[${index}].content[${partIndex}].text must be a string`
            );
          }
          textParts.push(part.text);
        } else if (part.type === "refusal") {
          sawRefusal = true;
        }
      }
    } else if (item.type === "function_call") {
      const callId = item.call_id;
      if (typeof callId !== "string" || callId.length === 0) {
        throw protocolError(
          `output[${index}].call_id must be a non-empty string`
        );
      }
      if (seenCallIds.has(callId)) {
        throw protocolError(`Duplicate tool call id: ${callId}`);
      }
      seenCallIds.add(callId);
      const name = item.name;
      if (typeof name !== "string" || name.length === 0) {
        throw protocolError(`output[${index}].name must be a non-empty string`);
      }
      const wireArguments = item.arguments;
      if (
        wireArguments !== undefined &&
        wireArguments !== null &&
        typeof wireArguments !== "string"
      ) {
        throw protocolError(`output[${index}].arguments must be a string`);
      }
      calls.push({
        id: callId,
        name,
        ...parseToolArguments(wireArguments ?? ""),
      });
    }
  }

  const content = textParts.length > 0 ? textParts.join("") : undefined;
  const toolCalls = calls.length > 0 ? calls : undefined;

  const status = typeof body.status === "string" ? body.status : undefined;
  const incompleteReason =
    isRecord(body.incomplete_details) &&
    typeof body.incomplete_details.reason === "string"
      ? body.incomplete_details.reason
      : undefined;

  let finishReason: ModelResponse["finishReason"];
  let rawFinishReason: string | undefined;
  if (status === "incomplete") {
    rawFinishReason = incompleteReason ?? "incomplete";
    if (incompleteReason === "max_output_tokens") {
      finishReason = "length";
    } else if (incompleteReason === "content_filter") {
      finishReason = "content_filter";
    } else {
      finishReason = "other";
    }
  } else if (status === "completed") {
    if (toolCalls !== undefined) {
      finishReason = "tool_calls";
      rawFinishReason = "tool_calls";
    } else if (sawRefusal && content === undefined) {
      finishReason = "content_filter";
      rawFinishReason = "refusal";
    } else {
      finishReason = "stop";
      rawFinishReason = "stop";
    }
  } else {
    finishReason = "other";
    rawFinishReason = status;
  }

  const usageMapping = mapResponsesUsage(body.usage);
  if (isNonEmptyString(body.service_tier)) {
    usageMapping.extensions.serviceTier = body.service_tier;
  }
  const requestId = isNonEmptyString(body.id)
    ? body.id
    : context.responseRequestId;
  const metadata: ProviderResponseMetadata = {
    providerId: context.providerId,
    model: typeof body.model === "string" ? body.model : request.model,
    ...(requestId === undefined ? {} : { requestId }),
    latencyMs: context.latencyMs,
    ...(rawFinishReason === undefined ? {} : { rawFinishReason }),
    ...(Object.keys(usageMapping.extensions).length === 0
      ? {}
      : { extensions: usageMapping.extensions }),
  };

  return {
    ...(content === undefined ? {} : { content }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
    finishReason,
    ...(usageMapping.usage === undefined ? {} : { usage: usageMapping.usage }),
    metadata,
  };
}

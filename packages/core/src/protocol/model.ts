import type { ModelCallId, ProviderId } from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage, ToolCall } from "@ludensagent/core/protocol/message.ts";

export interface ToolDefinition {
  name: string;
  description: string;

  /** JSON Schema object for the tool arguments. */
  parameters: Record<string, unknown>;
}

export type ReasoningEffort = "low" | "medium" | "high" | "max";

export interface ReasoningRequest {
  /**
   * Explicitly enables or disables provider reasoning.
   * If ModelRequest.reasoning is omitted, the provider-configured default applies.
   */
  enabled: boolean;

  effort?: ReasoningEffort;
}

export interface ModelRequest {
  requestId: ModelCallId;

  model: string;
  messages: MindMessage[];
  tools: ToolDefinition[];

  maxOutputTokens: number;

  /**
   * Optional local deadline in integer milliseconds (1..2_147_483_647).
   * Overrides the provider default and must never be sent to the model API.
   */
  timeoutMs?: number;

  /** Optional reasoning control. Omitted means the provider-configured default. */
  reasoning?: ReasoningRequest;

  /** Local correlation data. Providers must never send this to the model API. */
  metadata?: Record<string, unknown>;
}

export const FINISH_REASONS = [
  "stop",
  "tool_calls",
  "length",
  "content_filter",
  "other",
  "error",
] as const;

export type FinishReason = (typeof FINISH_REASONS)[number];

export function isFinishReason(value: unknown): value is FinishReason {
  return (
    typeof value === "string" &&
    (FINISH_REASONS as readonly string[]).includes(value)
  );
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;

  /** Provider-reported input tokens served from cache, when available. */
  cacheReadTokens?: number;

  /** Provider-reported input tokens that missed the cache, when available. */
  cacheMissTokens?: number;

  /** Provider-reported input tokens written to a cache, when available. */
  cacheWriteTokens?: number;

  /** Provider-reported output tokens spent on reasoning, when available. */
  reasoningTokens?: number;
}

export interface ProviderResponseMetadata {
  providerId: ProviderId;
  model: string;

  requestId?: string;
  latencyMs?: number;

  /**
   * Raw provider finish reason. Adapters must preserve it when a missing or
   * unknown wire value is normalized to "other", so consumers can distinguish
   * a genuine "other" from an unrecognized terminal state.
   */
  rawFinishReason?: string;

  /** Observational provider-specific fields. Never used for control flow. */
  extensions?: Record<string, unknown>;
}

export interface ModelResponse {
  content?: string;

  /** Provider reasoning content, preserved for round-tripping when required. */
  reasoningContent?: string;

  toolCalls?: ToolCall[];

  finishReason: FinishReason;
  usage?: TokenUsage;
  metadata: ProviderResponseMetadata;
}

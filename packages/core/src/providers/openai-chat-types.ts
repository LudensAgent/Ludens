export type ReasoningDialect = "openai" | "deepseek";
export type MaxTokensField = "max_tokens" | "max_completion_tokens";

export type OpenAiChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      /** DeepSeek-compatible reasoning round-trip. */
      reasoning_content?: string;
      tool_calls?: OpenAiToolCall[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiCacheFields {
  promptCacheKey?: string;
  user?: string;
}

export interface OpenAiChatRequest {
  model: string;
  messages: OpenAiChatMessage[];
  max_tokens?: number;
  max_completion_tokens?: number;
  tools?: OpenAiTool[];
  tool_choice?: "auto";

  /** Optional provider cache hint; only sent when explicitly enabled. */
  prompt_cache_key?: string;

  /** Optional stable end-user identity; only sent when explicitly enabled. */
  user?: string;

  /**
   * Superset for both dialects. The mapper enforces the dialect constraint:
   * openai = low/medium/high; deepseek = low/high/max.
   */
  reasoning_effort?: "low" | "medium" | "high" | "max";

  /** DeepSeek-compatible thinking toggle. */
  thinking?: { type: "enabled" | "disabled" };
}

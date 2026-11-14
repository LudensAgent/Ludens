import type {
  MessageId,
  RunId,
  SessionId,
  TurnId,
} from "@ludens/core/protocol/ids.ts";
import type { MindMessage } from "@ludens/core/protocol/message.ts";
import type {
  ModelRequest,
  ToolDefinition,
} from "@ludens/core/protocol/model.ts";
import type { ModelProvider } from "@ludens/core/providers/model-provider.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type { ReasoningMode } from "@ludens/core/session/types.ts";
import type { ToolDispatcher } from "@ludens/core/tools/dispatcher.ts";
import type { ToolRegistry } from "@ludens/core/tools/registry.ts";

export interface AgentRunBudget {
  maxModelCalls: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxOutputTokens?: number;
}

export type AgentRunEndReason =
  | "final_response"
  | "budget_exhausted"
  | "timeout"
  | "cancelled"
  | "interrupted"
  | "provider_error"
  | "tool_protocol_error"
  | "internal_error";

export interface AgentRunInput {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;

  reasoningMode: ReasoningMode;
  budget: AgentRunBudget;
}

export interface AgentRunResult {
  runId: RunId;
  status: "completed" | "budget_exhausted" | "interrupted" | "failed";
  endReason: AgentRunEndReason;

  modelCallCount: number;
  toolCallCount: number;

  finalMessage?: MindMessage;
}

/**
 * Transitional request builder seam. P3 Context Engine replaces the
 * implementation without changing the Agent Loop contract.
 */
export interface AgentRequestBuilder {
  build(
    input: {
      sessionId: SessionId;
      turnId: TurnId;
      runId: RunId;
      reasoningMode: ReasoningMode;
      tools: ToolDefinition[];
      budget: AgentRunBudget;
    },
    signal?: AbortSignal
  ): Promise<ModelRequest>;
}

export interface AgentLoopDependencies {
  sessions: SessionManager;
  tools: ToolRegistry;
  dispatcher: ToolDispatcher;
  provider: ModelProvider;

  requestBuilder: AgentRequestBuilder;

  /** Defaults to Date.now. Injectable for deterministic tests. */
  clock?: () => number;

  /** Defaults to msg_<uuid>. Injectable for deterministic tests. */
  generateMessageId?: () => MessageId;
}

export interface AgentLoop {
  run(input: AgentRunInput, signal: AbortSignal): Promise<AgentRunResult>;
}

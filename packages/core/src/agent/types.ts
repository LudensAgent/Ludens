import type {
  MessageId,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type {
  MindMessage,
  ToolCall,
  ToolResult,
} from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ToolDefinition,
} from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { FailureInfo, ReasoningMode } from "@ludensagent/core/session/types.ts";
import type { ToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";

export interface AgentRunBudget {
  maxModelCalls: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxOutputTokens?: number;
}

export type AgentRunEndReason =
  | "final_response"
  | "budget_exhausted"
  | "external_handoff"
  | "task_report"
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

  /**
   * Optional preemption signal that aborts only an in-flight Model Call (never
   * an active tool batch) so the runtime can yield a non-urgent Run and handle
   * a newly arrived urgent event immediately.
   */
  preemptSignal?: AbortSignal;
}

export interface AgentRunResult {
  runId: RunId;
  status: "completed" | "budget_exhausted" | "interrupted" | "failed";
  endReason: AgentRunEndReason;

  modelCallCount: number;
  toolCallCount: number;

  finalMessage?: MindMessage;
  failure?: FailureInfo;
}

/**
 * Run-stable fields a configuration resolver may observe. Per-call values such
 * as the current tool snapshot are intentionally excluded so a resolver cannot
 * change the model or profile in the middle of a Run.
 */
export interface AgentRunResolutionInput {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  reasoningMode: ReasoningMode;
  budget: AgentRunBudget;
  /** Cancels a per-Model-Call resolver that reads external facts. */
  signal?: AbortSignal;
}

export interface AgentBuildInput extends AgentRunResolutionInput {
  tools: ToolDefinition[];

  /**
   * Bounded usage guidance paired with `tools` by the exposure snapshot.
   * It is not a goal, strategy, or world observation.
   */
  toolGuidance?: string;
}

/**
 * A fixed model name or a resolver evaluated for each build. Resolvers must be
 * deterministic for the Run input so every Model Call in one Run uses the same
 * configuration.
 */
export type AgentModelResolution =
  | string
  | ((input: AgentRunResolutionInput) => string);

/**
 * Transitional request builder seam. P3 Context Engine replaces the
 * implementation without changing the Agent Loop contract.
 */
export interface AgentRequestBuilder {
  build(
    input: AgentBuildInput,
    signal?: AbortSignal
  ): Promise<ModelRequest>;
}

export interface ToolBatchCompletionInput {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  calls: readonly ToolCall[];
  results: readonly ToolResult[];
  deferred: number;
}

/**
 * Persisted tool results, including `running` and partial batches. The
 * messages are the exact values appended to the Transcript and carry their
 * assigned ids and sequences.
 */
export interface ToolResultPersistenceInput {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;

  /** Sequence assigned to the first persisted tool message. */
  firstSequence: number;

  /** Run cancellation signal; admission remains best-effort under abort. */
  signal: AbortSignal;

  calls: readonly ToolCall[];
  results: readonly ToolResult[];
  messages: readonly MindMessage[];
  deferred: number;
}

/**
 * Optional, default-absent completion seam. It runs only after a tool batch
 * has been fully persisted. Returning `{ endRun: true }` asks P2 to end the
 * current Run; the callback cannot execute tools, change history, or widen
 * permissions.
 */
export type ToolBatchCompletion = { endRun: true };

export interface AgentLoopDependencies {
  sessions: SessionManager;
  tools: ToolRegistry;
  dispatcher: ToolDispatcher;
  provider: ModelProvider;

  requestBuilder: AgentRequestBuilder;

  /** Maximum retries per Run for output truncated by the token limit. Defaults to zero. */
  maxLengthRetries?: number;

  /**
   * Optional ceiling for bounded `maxOutputTokens` escalation on length-limit
   * retries. Defaults to 16384; never shrinks an already-higher request limit.
   */
  lengthRetryMaxOutputTokens?: number;

  /**
   * Yield the Run once remaining wall-clock time reaches this threshold after
   * a persisted tool batch. Zero disables the guard. Defaults to 15% of the
   * Run duration (capped at 20 seconds) for budgets of at least 30 seconds,
   * and zero for shorter budgets.
   */
  minCallHeadroomMs?: number;

  afterToolBatchCommitted?: (
    input: ToolBatchCompletionInput
  ) =>
    | Promise<ToolBatchCompletion | undefined>
    | ToolBatchCompletion
    | undefined;

  /**
   * Runs at the same safe boundary as `afterToolBatchCommitted`, but never
   * ends the Run. Used to commit Run-scoped disclosure changes only after all
   * tool results are persisted.
   */
  onToolBatchCommitted?: (input: ToolBatchCompletionInput) => void;

  /**
   * Optional awaitable result-admission port. It runs after every persisted
   * tool batch, including `running` and partial batches, and never executes a
   * tool, calls a model, or changes the Run outcome. A rejection is reported
   * through `onToolResultAcceptanceError` and does not rewrite persisted
   * execution facts. Implementations must honor `input.signal` and remain
   * bounded; the loop awaits them.
   */
  acceptToolResults?: (
    input: ToolResultPersistenceInput
  ) => Promise<void> | void;

  /** Observes an admission failure without failing the Run. */
  onToolResultAcceptanceError?: (
    error: unknown,
    input: ToolResultPersistenceInput
  ) => void;

  /** Defaults to Date.now. Injectable for deterministic tests. */
  clock?: () => number;

  /** Defaults to msg_<uuid>. Injectable for deterministic tests. */
  generateMessageId?: () => MessageId;
}

export interface AgentLoop {
  run(input: AgentRunInput, signal: AbortSignal): Promise<AgentRunResult>;
}

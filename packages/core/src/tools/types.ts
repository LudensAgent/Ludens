import type {
  ExternalExecutionId,
  RunId,
  SessionId,
  ToolCallId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type { ToolResultStatus } from "@ludensagent/core/protocol/message.ts";
import type { ToolDefinition } from "@ludensagent/core/protocol/model.ts";

/** Provider-facing tool definition, re-exported from the protocol layer. */
export type { ToolDefinition };

export const TOOL_CATEGORIES = [
  "information",
  "memory",
  "knowledge",
  "cognition",
  "capability",
  "action",
] as const;

export type ToolCategory = (typeof TOOL_CATEGORIES)[number];

export const TOOL_EXECUTION_MODES = ["immediate", "long_running"] as const;

export type ToolExecutionMode = (typeof TOOL_EXECUTION_MODES)[number];

export const TOOL_AVAILABILITIES = [
  "available",
  "limited",
  "unavailable",
  "unknown",
] as const;

export type ToolAvailability = (typeof TOOL_AVAILABILITIES)[number];

export const TOOL_SIDE_EFFECTS = ["none", "session", "external"] as const;

export type ToolSideEffect = (typeof TOOL_SIDE_EFFECTS)[number];

export interface ToolContext {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  signal: AbortSignal;
}

export interface ToolCallContext extends ToolContext {
  toolCallId: ToolCallId;
}

export interface ToolHandlerResult {
  status: ToolResultStatus;
  content: string;
  externalExecutionId?: ExternalExecutionId;
  metadata?: Record<string, unknown>;
}

/**
 * Executes exactly one already-authorized bounded call.
 *
 * A handler must not select other tools, append messages, change goals, or
 * return a callId. It must honor context.signal. Error messages are forwarded
 * to the failure result, so they must not contain credentials, file contents,
 * stack traces, or other unsanitized sensitive data.
 */
export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolCallContext
) => Promise<ToolHandlerResult>;

export interface ToolArgumentIssue {
  path: string;
  message: string;
}

export type ToolArgumentValidator = (
  args: Record<string, unknown>,
  tool: RegisteredTool
) => ToolArgumentIssue[];

export interface RegisteredTool {
  /** Stable provider-facing name. Recommended: <namespace>__<name>. */
  name: string;

  /** Concise purpose, applicability, and boundary. */
  description: string;

  /** JSON Schema object for arguments. Supports the P0 schema subset. */
  parameters: Record<string, unknown>;

  category: ToolCategory;
  executionMode: ToolExecutionMode;
  sideEffect: ToolSideEffect;
  availability: ToolAvailability;

  /** Tool implementation version, for diagnostics and future migration. */
  version: string;

  /** Required permission scopes. Empty means no declared requirement. */
  permissions: string[];

  /** Per-call timeout. Falls back to the dispatcher default. */
  timeoutMs?: number;

  /** Runtime-only metadata such as origin and tags. Never sent to the model. */
  metadata?: Record<string, unknown>;

  /**
   * Who owns the running ExecutionRef for this tool. Defaults to `legacy`,
   * which keeps the P2 write path. `p6` requires an external execution
   * runtime to create and update the ref.
   */
  externalExecutionOwner?: "legacy" | "p6";

  /** Tool-specific validator, run after the schema validator passes. */
  validateArguments?: ToolArgumentValidator;

  handler: ToolHandler;
}

/**
 * Bulk registration port for future adapters, memory, knowledge,
 * cognitive-core, world-model, and capability providers.
 *
 * The composition layer owns initialization and shutdown; the registry only
 * validates and stores the tools returned by getTools().
 */
export interface ToolProviderPort {
  getTools(): RegisteredTool[];
  initialize?(): Promise<void>;
  shutdown?(): Promise<void>;
}

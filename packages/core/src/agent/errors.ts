export type AgentLoopErrorCode =
  | "invalid_input"
  | "invalid_run_state"
  | "tool_protocol_error"
  | "timeout"
  | "cancelled";

export class AgentLoopError extends Error {
  readonly code: AgentLoopErrorCode;

  constructor(
    code: AgentLoopErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "AgentLoopError";
    this.code = code;
  }
}

export function isAgentLoopError(error: unknown): error is AgentLoopError {
  return error instanceof AgentLoopError;
}

export type ToolErrorCode =
  | "invalid_tool_name"
  | "duplicate_tool"
  | "invalid_tool_definition"
  | "invalid_invocation"
  | "unknown_tool"
  | "invalid_arguments"
  | "unavailable"
  | "permission_denied"
  | "timeout"
  | "aborted"
  | "handler_error"
  | "invalid_result";

export class ToolError extends Error {
  readonly code: ToolErrorCode;

  constructor(
    code: ToolErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "ToolError";
    this.code = code;
  }
}

export function isToolError(error: unknown): error is ToolError {
  return error instanceof ToolError;
}

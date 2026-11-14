export type ContextErrorCode =
  | "budget_exhausted"
  | "invalid_context"
  | "invalid_request"
  | "session_unavailable"
  | "provider_required_unavailable"
  | "compaction_failed"
  | "summary_failed"
  | "checkpoint_conflict"
  | "cancelled";

export interface ContextErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

export class ContextError extends Error {
  readonly code: ContextErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ContextErrorCode,
    message: string,
    options: ContextErrorOptions = {}
  ) {
    super(message, options);
    this.name = "ContextError";
    this.code = code;
    this.details = options.details;
  }
}

export function isContextError(error: unknown): error is ContextError {
  return error instanceof ContextError;
}

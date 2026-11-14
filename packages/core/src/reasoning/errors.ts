export type ReasoningErrorCode =
  | "invalid_input"
  | "session_not_found"
  | "profile_not_found"
  | "mode_request_rejected"
  | "request_rate_limited"
  | "cancelled";

export class ReasoningError extends Error {
  readonly code: ReasoningErrorCode;

  constructor(
    code: ReasoningErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "ReasoningError";
    this.code = code;
  }
}

export function isReasoningError(error: unknown): error is ReasoningError {
  return error instanceof ReasoningError;
}

export function invalidReasoningInput(message: string): ReasoningError {
  return new ReasoningError("invalid_input", message);
}

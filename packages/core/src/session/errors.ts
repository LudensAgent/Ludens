export type SessionErrorCode =
  | "session_not_found"
  | "session_already_exists"
  | "session_closed"
  | "session_not_loaded"
  | "session_busy"
  | "session_corrupt"
  | "invalid_transition"
  | "invalid_message"
  | "duplicate_message"
  | "invalid_input"
  | "tool_pairing"
  | "version_conflict"
  | "checkpoint_not_found"
  | "checkpoint_invalid"
  | "transcript_corrupt"
  | "storage_unavailable";

export class SessionError extends Error {
  readonly code: SessionErrorCode;

  constructor(
    code: SessionErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "SessionError";
    this.code = code;
  }
}

export function invalidInput(message: string): SessionError {
  return new SessionError("invalid_input", message);
}

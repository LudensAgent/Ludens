export type EventErrorCode =
  | "invalid_input"
  | "session_not_found"
  | "session_not_active"
  | "observation_failed"
  | "wakeup_failed"
  | "interrupt_failed"
  | "cancelled";

export interface EventErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

export class EventError extends Error {
  readonly code: EventErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: EventErrorCode,
    message: string,
    options?: EventErrorOptions
  ) {
    super(message, { cause: options?.cause });
    this.name = "EventError";
    this.code = code;
    this.details = options?.details;
  }
}

export function isEventError(error: unknown): error is EventError {
  return error instanceof EventError;
}

export function invalidEventInput(
  message: string,
  details?: Record<string, unknown>
): EventError {
  return new EventError("invalid_input", message, { details });
}

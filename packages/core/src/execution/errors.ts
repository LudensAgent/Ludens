export type ExecutionErrorCode =
  | "invalid_input"
  | "execution_not_found"
  | "permission_denied"
  | "binding_mismatch"
  | "resource_busy"
  | "duplicate_execution"
  | "stale_decision"
  | "guard_unavailable"
  | "journal_write_failed"
  | "port_rejected"
  | "execution_start_unknown"
  | "execution_ref_sync_pending"
  | "cancellation_unconfirmed"
  | "unsupported"
  | "stale_snapshot"
  | "stale_cursor"
  | "terminal_conflict"
  | "cancelled"
  | "internal_error";

export interface ExecutionErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

export class ExecutionError extends Error {
  readonly code: ExecutionErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ExecutionErrorCode,
    message: string,
    options?: ExecutionErrorOptions
  ) {
    super(message, { cause: options?.cause });
    this.name = "ExecutionError";
    this.code = code;
    this.details = options?.details;
  }
}

/** Metadata/error code shared by the handler and the receipt barrier. */
export const EXECUTION_START_UNKNOWN_CODE =
  "execution_start_unknown" as const;

export function isExecutionError(
  error: unknown
): error is ExecutionError {
  return error instanceof ExecutionError;
}

export function invalidExecutionInput(
  message: string,
  details?: Record<string, unknown>
): ExecutionError {
  return new ExecutionError("invalid_input", message, { details });
}

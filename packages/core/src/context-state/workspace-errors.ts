export type WorkingContextErrorCode =
  | "invalid_request"
  | "workspace_not_found"
  | "no_active_workspace"
  | "workspace_closed"
  | "suspended_stage_limit_reached"
  | "revision_conflict"
  | "budget_exceeded"
  | "workspace_corrupt"
  | "storage_unavailable"
  | "candidate_not_found"
  | "coverage_exceeded"
  | "unread_evidence"
  | "release_not_eligible"
  | "hash_mismatch";

export interface WorkingContextErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

/** Structured workspace failure. Details never contain stored body copies. */
export class WorkingContextError extends Error {
  readonly code: WorkingContextErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: WorkingContextErrorCode,
    message: string,
    options: WorkingContextErrorOptions = {}
  ) {
    super(message, { cause: options.cause });
    this.name = "WorkingContextError";
    this.code = code;
    this.details = options.details;
  }
}

export function isWorkingContextError(
  error: unknown
): error is WorkingContextError {
  return error instanceof WorkingContextError;
}

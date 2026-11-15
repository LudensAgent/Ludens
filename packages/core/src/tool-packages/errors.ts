export type ToolPackageErrorCode =
  | "invalid_package"
  | "invalid_configuration"
  | "duplicate_package"
  | "not_found"
  | "version_mismatch"
  | "invalid_reference"
  | "budget_exceeded"
  | "invalid_scope"
  | "unavailable"
  | "not_active";

/**
 * Structured package/disclosure failure. Codes are semantic; callers decide
 * whether a failure is recoverable and must not synthesize missing tools.
 */
export class ToolPackageError extends Error {
  readonly code: ToolPackageErrorCode;

  /** Bounded, non-secret diagnostics for tool-result evidence. */
  readonly details?: Record<string, unknown>;

  constructor(
    code: ToolPackageErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> }
  ) {
    super(message, { cause: options?.cause });
    this.name = "ToolPackageError";
    this.code = code;
    this.details = options?.details;
  }
}

export function isToolPackageError(
  error: unknown
): error is ToolPackageError {
  return error instanceof ToolPackageError;
}

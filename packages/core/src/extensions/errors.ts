export type ExtensionErrorCode =
  | "invalid_input"
  | "provider_not_found"
  | "provider_invalid_result"
  | "provider_unavailable"
  | "provider_timeout"
  | "resource_not_found"
  | "resource_version_changed"
  | "resource_access_denied"
  | "unsupported_operation"
  | "binding_mismatch"
  | "stale_resource_view"
  | "query_budget_exceeded"
  | "adapter_not_found"
  | "activation_blocked"
  | "tool_name_conflict"
  | "activation_failed"
  | "rollback_failed"
  | "cleanup_failed"
  | "cancelled";

export interface ExtensionErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

export class ExtensionError extends Error {
  readonly code: ExtensionErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ExtensionErrorCode,
    message: string,
    options: ExtensionErrorOptions = {}
  ) {
    super(message, options);
    this.name = "ExtensionError";
    this.code = code;
    this.details = options.details;
  }
}

export function isExtensionError(
  error: unknown
): error is ExtensionError {
  return error instanceof ExtensionError;
}

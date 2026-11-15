export const MIND_RUNTIME_ERROR_CODES = [
  "invalid_configuration",
  "invalid_input",
  "session_not_found",
  "session_not_active",
  "session_busy",
  "session_closed",
  "session_conflict",
  "session_corrupt",
  "storage_unavailable",
  "binding_mismatch",
  "adapter_unavailable",
  "event_ingress_failed",
  "lease_lost",
  "runtime_shutdown",
  "cleanup_failed",
] as const;

export type MindRuntimeErrorCode = (typeof MIND_RUNTIME_ERROR_CODES)[number];

export class MindRuntimeError extends Error {
  readonly code: MindRuntimeErrorCode;

  constructor(
    code: MindRuntimeErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "MindRuntimeError";
    this.code = code;
  }
}

export function isMindRuntimeError(
  error: unknown
): error is MindRuntimeError {
  return error instanceof MindRuntimeError;
}

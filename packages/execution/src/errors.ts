/**
 * L4 execution errors.
 *
 * The codes distinguish admission, capability availability, authorization,
 * budget, Adapter operation outcomes, interpreter failure, persistence, and
 * cancellation. They are mapped to the fixed P6 status vocabulary by the
 * composition bridge; L4 never creates its own execution state machine.
 */

export const SKILL_EXECUTION_ERROR_CODES = [
  "invalid_input",
  "invalid_description",
  "unsupported_schema",
  "material_missing",
  "material_conflict",
  "stale_environment",
  "binding_mismatch",
  "binding_unavailable",
  "permission_denied",
  "budget_exhausted",
  "effect_budget_exhausted",
  "operation_rejected",
  "operation_failed",
  "operation_unknown",
  "adapter_unavailable",
  "interpreter_failure",
  "persistence_failure",
  "cancelled",
  "unresolved_condition",
  "unresolved_value",
  "limit_exceeded",
  "not_found",
  "result_unavailable",
  "stale_cursor",
] as const;

export type SkillExecutionErrorCode =
  (typeof SKILL_EXECUTION_ERROR_CODES)[number];

export interface SkillExecutionErrorDetails {
  readonly [key: string]: unknown;
}

export class SkillExecutionError extends Error {
  readonly code: SkillExecutionErrorCode;
  readonly details?: SkillExecutionErrorDetails;

  constructor(
    code: SkillExecutionErrorCode,
    message: string,
    options?: {
      cause?: unknown;
      details?: SkillExecutionErrorDetails;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : {
      cause: options.cause,
    });
    this.name = "SkillExecutionError";
    this.code = code;
    this.details = options?.details;
  }
}

export function isSkillExecutionError(
  value: unknown,
): value is SkillExecutionError {
  return value instanceof SkillExecutionError;
}

export function executionFailure(
  code: SkillExecutionErrorCode,
  message: string,
  details?: SkillExecutionErrorDetails,
): SkillExecutionError {
  return new SkillExecutionError(code, message, { details });
}

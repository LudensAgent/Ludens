/**
 * Domain provider errors. They are intentionally small and do not form a
 * second global exception framework; Core adapters map them to existing P3/P7
 * error/diagnostic channels.
 */

export const DOMAIN_PROVIDER_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "permission_denied",
  "provider_unavailable",
  "provider_degraded",
  "timeout",
  "cancelled",
  "storage_error",
  "source_unavailable",
  "stale_reference",
  "unsupported_operation",
] as const;

export type DomainProviderErrorCode =
  (typeof DOMAIN_PROVIDER_ERROR_CODES)[number];

export interface DomainProviderErrorOptions {
  readonly retryable?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

export class DomainProviderError extends Error {
  readonly code: DomainProviderErrorCode;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: DomainProviderErrorCode,
    message: string,
    options: DomainProviderErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "DomainProviderError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export function isDomainProviderError(
  error: unknown,
): error is DomainProviderError {
  return error instanceof DomainProviderError;
}

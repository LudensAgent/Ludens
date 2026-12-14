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

const DOMAIN_PROVIDER_ERROR_BRAND = Symbol.for(
  "ludens.cognitive-resources.DomainProviderError",
);

const VALID_DOMAIN_PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set(
  DOMAIN_PROVIDER_ERROR_CODES,
);

export class DomainProviderError extends Error {
  readonly [DOMAIN_PROVIDER_ERROR_BRAND] = true;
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
  if (error instanceof DomainProviderError) {
    return true;
  }
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as {
    readonly [DOMAIN_PROVIDER_ERROR_BRAND]?: unknown;
    readonly name?: unknown;
    readonly code?: unknown;
    readonly retryable?: unknown;
    readonly message?: unknown;
    readonly details?: unknown;
  };
  if (
    candidate[DOMAIN_PROVIDER_ERROR_BRAND] !== true &&
    !(error instanceof Error && candidate.name === "DomainProviderError")
  ) {
    return false;
  }
  if (
    typeof candidate.code !== "string" ||
    !VALID_DOMAIN_PROVIDER_ERROR_CODES.has(candidate.code) ||
    typeof candidate.retryable !== "boolean" ||
    typeof candidate.message !== "string"
  ) {
    return false;
  }
  return (
    candidate.details === undefined ||
    (typeof candidate.details === "object" &&
      candidate.details !== null &&
      !Array.isArray(candidate.details))
  );
}

/**
 * Returns a same-realm `DomainProviderError` when `error` is a local or
 * cross-bundle `DomainProviderError`, preserving code, message, retryability,
 * details, and cause. Returns `null` for unrelated errors.
 */
export function normalizeDomainProviderError(
  error: unknown,
): DomainProviderError | null {
  if (error instanceof DomainProviderError) {
    return error;
  }
  if (!isDomainProviderError(error)) {
    return null;
  }
  return new DomainProviderError(error.code, error.message, {
    retryable: error.retryable,
    ...(error.details === undefined ? {} : { details: error.details }),
    cause: error,
  });
}

import type { ProviderId } from "@ludensagent/core/protocol/ids.ts";

export type ProviderErrorCode =
  | "aborted"
  | "timeout"
  | "network"
  | "auth"
  | "rate_limited"
  | "invalid_request"
  | "server"
  | "protocol"
  | "configuration"
  | "provider_not_found"
  | "provider_already_registered"
  | "unknown";

export interface ProviderErrorOptions {
  code: ProviderErrorCode;
  message: string;
  retryable?: boolean;
  statusCode?: number;
  requestId?: string;
  providerId?: ProviderId;

  /** Parsed Retry-After delay, when the provider supplies one. */
  retryAfterMs?: number;

  cause?: unknown;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly requestId?: string;
  readonly providerId?: ProviderId;
  readonly retryAfterMs?: number;

  constructor(options: ProviderErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "ProviderError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.statusCode = options.statusCode;
    this.requestId = options.requestId;
    this.providerId = options.providerId;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError;
}

/** Returns an Error message without exposing a stack or non-Error details. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "unknown error";
}

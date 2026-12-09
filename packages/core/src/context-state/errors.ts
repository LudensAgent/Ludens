import type { ContextArtifactErrorCode } from "@ludensagent/core/context-state/types.ts";

export interface ContextArtifactErrorOptions {
  cause?: unknown;
  details?: Record<string, unknown>;
}

/**
 * Structured artifact access failure.
 *
 * Codes are semantic and stable for tool-result evidence. Messages and
 * details must stay bounded and must not contain raw artifact bodies.
 */
export class ContextArtifactError extends Error {
  readonly code: ContextArtifactErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ContextArtifactErrorCode,
    message: string,
    options: ContextArtifactErrorOptions = {}
  ) {
    super(message, { cause: options.cause });
    this.name = "ContextArtifactError";
    this.code = code;
    this.details = options.details;
  }
}

export function isContextArtifactError(
  error: unknown
): error is ContextArtifactError {
  return error instanceof ContextArtifactError;
}

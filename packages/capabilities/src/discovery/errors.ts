/**
 * Domain errors for L6.2 Skill discovery.
 *
 * Discovery deliberately keeps its own bounded error surface. Registry errors
 * are mapped into it with their cause preserved; Core maps the result into its
 * existing ExtensionError/ResourceIssue layers instead of sharing one
 * cross-package error hierarchy.
 */

import { RegistryError } from "@ludensagent/capabilities/registry/errors";

export type SkillDiscoveryErrorCode =
  | "invalid_input"
  | "not_found"
  | "permission_denied"
  | "stale_cursor"
  | "catalog_changed"
  | "catalog_limit_exceeded"
  | "record_changed_during_read"
  | "read_unavailable";

export interface SkillDiscoveryErrorDetail {
  readonly field?: string;
  readonly objectType?: string;
  readonly objectId?: string;
  readonly retryable?: boolean;
}

export class SkillDiscoveryError extends Error {
  readonly code: SkillDiscoveryErrorCode;
  readonly detail: SkillDiscoveryErrorDetail;

  constructor(
    code: SkillDiscoveryErrorCode,
    message: string,
    detail: SkillDiscoveryErrorDetail = {},
  ) {
    super(message);
    this.name = "SkillDiscoveryError";
    this.code = code;
    this.detail = detail;
  }
}

export function invalidDiscoveryInput(
  path: string,
  message: string,
): SkillDiscoveryError {
  return new SkillDiscoveryError("invalid_input", `${path} ${message}`, {
    field: path,
  });
}

/**
 * Map one Registry failure into discovery vocabulary. Callers decide whether
 * `not_found` means a null document or a page issue; the mapping itself never
 * turns a failure into an empty success.
 */
export function mapRegistryError(
  error: unknown,
  fallback: SkillDiscoveryErrorCode = "read_unavailable",
): SkillDiscoveryError {
  if (error instanceof RegistryError) {
    const code =
      error.code === "invalid_input" ||
      error.code === "not_found" ||
      error.code === "permission_denied"
        ? error.code
        : fallback;
    return new SkillDiscoveryError(code, error.message, {
      ...(error.detail.field === undefined
        ? {}
        : { field: error.detail.field }),
      ...(error.detail.objectType === undefined
        ? {}
        : { objectType: error.detail.objectType }),
      ...(error.detail.objectId === undefined
        ? {}
        : { objectId: error.detail.objectId }),
      retryable: error.detail.retryable,
    });
  }
  return new SkillDiscoveryError(
    fallback,
    error instanceof Error ? error.message : String(error),
  );
}

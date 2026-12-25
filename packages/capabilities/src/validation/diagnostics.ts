/**
 * Stable, bounded diagnostics for L6.3 IR validation and resolution.
 *
 * Codes describe a category of failure; paths point at the JSON location that
 * caused it. Messages are bounded and never contain credentials, raw private
 * artifacts, or game SDK payloads.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";

export type SkillValidationErrorCode =
  | "invalid_skill_ref"
  | "skill_not_found"
  | "content_identity_mismatch"
  | "unsupported_ir_format"
  | "invalid_ir"
  | "unsupported_ir_node"
  | "contract_not_found"
  | "contract_mismatch"
  | "dataflow_invalid"
  | "dependency_missing"
  | "dependency_mismatch"
  | "dependency_cycle"
  | "dependency_limit_exceeded"
  | "version_incompatible"
  | "version_unknown"
  | "namespace_denied"
  | "binding_unknown"
  | "permission_denied"
  | "budget_exceeded"
  | "environment_stale"
  | "validation_unavailable"
  | "resolver_limit_exceeded"
  | "invalid_input";

export interface SkillValidationDiagnostic {
  readonly code: SkillValidationErrorCode;
  readonly severity: "error" | "warning";
  readonly path: string;
  readonly message: string;
  readonly relatedRefs?: readonly SkillRef[];
}

const MAX_DIAGNOSTIC_MESSAGE = 1024;

function bounded(message: string): string {
  return message.length <= MAX_DIAGNOSTIC_MESSAGE
    ? message
    : `${message.slice(0, MAX_DIAGNOSTIC_MESSAGE - 3)}...`;
}

/**
 * Internal fail-fast failure. Public APIs convert it into a stable result
 * instead of leaking a thrown error.
 */
export class SkillValidationFailure extends Error {
  readonly code: SkillValidationErrorCode;
  readonly path: string;
  readonly relatedRefs: readonly SkillRef[] | undefined;

  constructor(
    code: SkillValidationErrorCode,
    path: string,
    message: string,
    relatedRefs?: readonly SkillRef[],
  ) {
    super(bounded(message));
    this.name = "SkillValidationFailure";
    this.code = code;
    this.path = path;
    this.relatedRefs = relatedRefs;
  }

  diagnostic(): SkillValidationDiagnostic {
    return {
      code: this.code,
      severity: "error",
      path: this.path,
      message: this.message,
      ...(this.relatedRefs === undefined
        ? {}
        : { relatedRefs: this.relatedRefs }),
    };
  }
}

export function failure(
  code: SkillValidationErrorCode,
  path: string,
  message: string,
  relatedRefs?: readonly SkillRef[],
): SkillValidationFailure {
  return new SkillValidationFailure(code, path, message, relatedRefs);
}


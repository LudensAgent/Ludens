/**
 * Domain errors for the L6.1 Skill Registry.
 *
 * Every failure carries a stable machine-readable code and enough context to
 * diagnose the rejected operation. `commitState` distinguishes "nothing was
 * committed" from "commit happened but the response was lost" so callers do
 * not silently retry with a new mutation id.
 */

export type RegistryErrorCode =
  | "invalid_input"
  | "not_found"
  | "identity_conflict"
  | "content_hash_mismatch"
  | "permission_denied"
  | "base_registration_forbidden"
  | "revision_conflict"
  | "mutation_conflict"
  | "candidate_state_conflict"
  | "release_conflict"
  | "evidence_missing"
  | "evidence_mismatch"
  | "dependency_validation_unavailable"
  | "dependency_validation_failed"
  | "referenced_content"
  | "storage_corrupt"
  | "unsupported_schema"
  | "storage_busy"
  | "storage_io_error";

export type CommitState = "not_committed" | "committed" | "unknown";

export interface RegistryErrorDetail {
  readonly objectType?: string;
  readonly objectId?: string;
  readonly field?: string;
  readonly expectedRevision?: number;
  readonly actualRevision?: number;
  readonly mutationId?: string;
  readonly retryable: boolean;
  readonly commitState: CommitState;
}

export class RegistryError extends Error {
  readonly code: RegistryErrorCode;
  readonly detail: RegistryErrorDetail;

  constructor(
    code: RegistryErrorCode,
    message: string,
    detail: Partial<RegistryErrorDetail> = {},
  ) {
    super(message);
    this.name = "RegistryError";
    this.code = code;
    this.detail = {
      retryable: false,
      commitState: "not_committed",
      ...detail,
    };
  }
}

export function invalidInput(path: string, message: string): RegistryError {
  return new RegistryError("invalid_input", `${path} ${message}`, {
    field: path,
  });
}

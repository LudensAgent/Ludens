/** Operator-facing descriptions for control-plane failures. */

import { isApiError } from "@ludensagent/console/api/client";
import { t, type MessageKey } from "@ludensagent/console/i18n";

const CODE_MESSAGES: Readonly<Record<string, MessageKey>> = {
  unauthorized: "error.unauthorized",
  network_error: "error.network",
  invalid_response: "error.invalid_response",
  host_not_allowed: "error.host_not_allowed",
  session_not_found: "error.session_not_found",
  session_not_live: "error.session_not_live",
  invalid_phase: "error.invalid_phase",
  invalid_transition: "error.invalid_transition",
  run_active: "error.run_active",
  no_active_run: "error.no_active_run",
  invalid_input: "error.invalid_input",
  revision_conflict: "error.revision_conflict",
  already_exists: "error.already_exists",
  profile_in_use: "error.profile_in_use",
  provider_in_use: "error.provider_in_use",
  provider_not_found: "error.provider_not_found",
  profile_not_found: "error.profile_not_found",
  package_not_found: "error.package_not_found",
  package_not_enabled: "error.package_not_enabled",
  sessions_active: "error.sessions_active",
  gate_timeout: "error.gate_timeout",
  invalid_limit: "error.invalid_limit",
  invalid_cursor: "error.invalid_cursor",
  idempotency_conflict: "error.idempotency_conflict",
  idempotency_in_progress: "error.idempotency_in_progress",
  too_many_streams: "error.too_many_streams",
  voxel_map_not_found: "error.voxel_map_not_found",
  blueprint_not_found: "error.blueprint_not_found",
  voxel_map_capacity: "error.voxel_map_capacity",
  voxel_map_unsupported: "error.voxel_map_unsupported",
  internal_error: "error.internal_error",
};

/**
 * Maps a known domain code to a stable Chinese description. Unknown codes keep
 * the raw diagnostic code and server message so an operator can report them.
 */
export function describeApiError(error: unknown): string {
  if (!isApiError(error)) {
    return error instanceof Error ? error.message : String(error);
  }
  if (error.status === 401 && error.code === "unauthorized") {
    return t("error.unauthorized");
  }
  const key = CODE_MESSAGES[error.code];
  if (key !== undefined) {
    return `${t(key)}（${error.code}）`;
  }
  return `${error.code}：${error.message}`;
}

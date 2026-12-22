/** Operator-facing descriptions for control-plane failures. */

import { isApiError } from "@ludensagent/web/api/client";
import { t, tr, type MessageKey } from "@ludensagent/web/i18n";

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
  invalid_body: "error.invalid_body",
  invalid_json: "error.invalid_json",
  payload_too_large: "error.payload_too_large",
  unsupported_media_type: "error.unsupported_media_type",
  revision_conflict: "error.revision_conflict",
  already_exists: "error.already_exists",
  not_found: "error.not_found",
  plugin_not_found: "error.plugin_not_found",
  setup_unavailable: "error.setup_unavailable",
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
  idempotency_key_required: "error.idempotency_key_required",
  idempotency_conflict: "error.idempotency_conflict",
  idempotency_in_progress: "error.idempotency_in_progress",
  invalid_ticket: "error.invalid_ticket",
  stream_scope_denied: "error.stream_scope_denied",
  run_start_failed: "error.run_start_failed",
  run_interrupt_failed: "error.run_interrupt_failed",
  external_signals_disabled: "error.external_signals_disabled",
  too_many_streams: "error.too_many_streams",
  voxel_map_not_found: "error.voxel_map_not_found",
  blueprint_not_found: "error.blueprint_not_found",
  blueprints_unsupported: "error.blueprints_unsupported",
  voxel_map_capacity: "error.voxel_map_capacity",
  voxel_map_unsupported: "error.voxel_map_unsupported",
  session_running: "error.session_running",
  maintenance_in_progress: "error.maintenance_in_progress",
  shared_memory_in_use: "error.shared_memory_in_use",
  downgrade_requires_rollback: "error.downgrade_requires_rollback",
  adapter_version_missing: "error.adapter_version_missing",
  adapter_version_not_enabled: "error.adapter_version_not_enabled",
  host_incompatible: "error.host_incompatible",
  integrity_failed: "error.integrity_failed",
  evaluation_invalid: "error.evaluation_invalid",
  not_supported: "error.not_supported",
  internal_error: "error.internal_error",
};

/**
 * Maps a known domain code to a localized operator description. Unknown codes
 * keep the raw diagnostic code and server message so an operator can report them.
 */
export function describeApiError(error: unknown): string {
  if (!isApiError(error)) {
    return error instanceof Error ? error.message : String(error);
  }
  if (error.status === 401 && error.code === "unauthorized") {
    return t("error.unauthorized");
  }
  if (error.code === "evaluation_failed") {
    const prefix = t("error.evaluation_failed");
    const detail = error.message.trim();
    return detail.length > 0
      ? tr(`${prefix}：${detail}（${error.code}）`, `${prefix}: ${detail} (${error.code})`)
      : tr(`${prefix}（${error.code}）`, `${prefix} (${error.code})`);
  }
  const key = CODE_MESSAGES[error.code];
  if (key !== undefined) {
    return tr(`${t(key)}（${error.code}）`, `${t(key)} (${error.code})`);
  }
  return tr(`${error.code}：${error.message}`, `${error.code}: ${error.message}`);
}

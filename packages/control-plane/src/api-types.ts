/**
 * Wire types shared by the control plane and the web console.
 *
 * The shapes here are transport contracts only. They carry no gameplay
 * decisions and never contain credentials.
 */

import packageJson from "../package.json" with { type: "json" };

export const API_PREFIX = "/api/v1";
export const CONTROL_PLANE_VERSION = packageJson.version;

export interface ApiErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

export interface HealthResponse {
  readonly status: "ok";
  readonly version: string;
  readonly uptimeMs: number;
  /** Opaque per-Session summaries supplied by the composition layer (F4-T3). */
  readonly sessions: readonly unknown[];
}

export interface AuditEntryBody {
  readonly at: string;
  readonly actor: string;
  readonly action: string;
  readonly target?: string;
  readonly params?: unknown;
  readonly result: { readonly ok: boolean; readonly code?: string };
  readonly requestId?: string;
}

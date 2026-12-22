/**
 * Minimal HTTP routing, body parsing and static-file serving.
 *
 * There is deliberately no web framework: JSON requests and one SSE response
 * writer are the only transport shapes the control plane needs. Parsing and
 * path decoding return typed outcomes instead of throwing, so the server
 * pipeline can map every failure to a status and an audit entry.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export const STATE_CHANGING_METHODS: ReadonlySet<HttpMethod> = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

export interface HttpResult {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** The handler owns the response (SSE); the server writes nothing more. */
  readonly streaming?: boolean;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/**
 * Domain errors keep their own code; the transport layer only chooses a
 * status. Only whitelisted domain codes cross this seam, so an arbitrary
 * thrown object (including a filesystem error such as ENOENT) cannot leak a
 * raw message to the client.
 */
export interface DomainError {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

const DOMAIN_ERROR_STATUS: Readonly<Record<string, number>> = {
  unauthorized: 401,
  allowlist_denied: 403,
  // Transport and composition input errors.
  invalid_input: 400,
  invalid_arguments: 400,
  invalid_configuration: 400,
  connection_invalid: 400,
  invalid_path: 400,
  invalid_message: 400,
  path_unsafe: 400,
  checkpoint_invalid: 400,
  tool_pairing: 400,
  // Missing resources.
  not_found: 404,
  profile_not_found: 404,
  package_not_found: 404,
  session_not_found: 404,
  checkpoint_not_found: 404,
  // State and revision conflicts.
  already_exists: 409,
  revision_conflict: 409,
  version_conflict: 409,
  profile_revision_mismatch: 409,
  registration_conflict: 409,
  duplicate_message: 409,
  digest_mismatch: 409,
  state_conflict: 409,
  invalid_state: 409,
  invalid_phase: 409,
  invalid_transition: 409,
  session_already_exists: 409,
  session_closed: 409,
  session_not_loaded: 409,
  session_not_live: 409,
  external_signals_disabled: 409,
  channel_not_pushable: 409,
  session_busy: 409,
  sessions_active: 409,
  run_active: 409,
  no_active_run: 409,
  package_not_enabled: 409,
  gate_closed: 409,
  provider_in_use: 409,
  profile_in_use: 409,
  idempotency_conflict: 409,
  idempotency_in_progress: 409,
  session_running: 409,
  maintenance_in_progress: 409,
  shared_memory_in_use: 409,
  downgrade_requires_rollback: 409,
  adapter_version_missing: 409,
  adapter_version_not_enabled: 409,
  host_incompatible: 422,
  integrity_failed: 422,
  // Semantically invalid package content.
  manifest_invalid: 422,
  integrity_mismatch: 422,
  identity_mismatch: 422,
  validation_failed: 422,
  asset_invalid: 422,
  unsupported: 422,
  not_supported: 422,
  // Core provider errors.
  aborted: 409,
  timeout: 504,
  network: 502,
  auth: 502,
  rate_limited: 429,
  invalid_request: 400,
  server: 502,
  protocol: 502,
  configuration: 500,
  provider_not_found: 404,
  provider_already_registered: 409,
  unknown: 500,
  // Core runtime errors.
  session_not_active: 409,
  session_conflict: 409,
  binding_mismatch: 409,
  adapter_unavailable: 503,
  event_ingress_failed: 502,
  lease_lost: 503,
  runtime_shutdown: 503,
  cleanup_failed: 500,
  duplicate: 409,
  // Retryable or internal failures.
  gate_timeout: 503,
  storage_unavailable: 503,
  registry_unavailable: 503,
  knowledge_ingest_failed: 500,
  activation_failed: 500,
  restore_failed: 500,
  state_corrupt: 500,
  session_corrupt: 500,
  transcript_corrupt: 500,
  corrupt: 500,
  io_error: 500,
};

export function domainErrorStatus(code: string): number {
  return DOMAIN_ERROR_STATUS[code] ?? 500;
}

export function isDomainError(value: unknown): value is DomainError {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    typeof value.code === "string" &&
    Object.prototype.hasOwnProperty.call(DOMAIN_ERROR_STATUS, value.code) &&
    "message" in value &&
    typeof value.message === "string"
  );
}

export interface RequestContext {
  readonly method: HttpMethod;
  readonly pathname: string;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly rawBody: string;
  readonly headers: IncomingHttpHeaders;
  readonly requestId: string;
  readonly actor: string;
  /** Present for routes that take over the response (SSE). */
  readonly response?: ServerResponse;
  /** Session scope redeemed from a stream ticket. */
  readonly streamTicket?: { readonly sessions: readonly string[] };
}

export type RouteHandler = (
  context: RequestContext
) => HttpResult | Promise<HttpResult>;

export interface ControlRoute {
  readonly method: HttpMethod;
  /** Segments starting with `:` capture a decoded path parameter. */
  readonly path: string;
  /**
   * Defaults to `bearer`. `stream-ticket` is only for the SSE endpoint: the
   * one-time ticket is redeemed by the server before the handler runs.
   */
  readonly auth?: "bearer" | "stream-ticket";
  /** Optional per-route body byte ceiling (overrides server default when set). */
  readonly maxBodyBytes?: number;
  /** Optional body redaction/summarizer before writing to the operator audit log. */
  readonly auditParams?: (body: unknown) => unknown;
  readonly handler: RouteHandler;
}

export type RouteMatch =
  | {
      readonly kind: "matched";
      readonly route: ControlRoute;
      readonly params: Readonly<Record<string, string>>;
    }
  | { readonly kind: "method_not_allowed"; readonly allowed: readonly HttpMethod[] }
  | { readonly kind: "invalid_path"; readonly message: string }
  | { readonly kind: "not_found" };

function segments(path: string): readonly string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function routeSegments(path: string): readonly string[] {
  if (!path.startsWith("/")) {
    throw new Error(`route path must start with "/": ${path}`);
  }
  return segments(path);
}

export interface RouteTable {
  match(method: HttpMethod, pathname: string): RouteMatch;
  readonly routes: readonly ControlRoute[];
}

export function createRouteTable(
  routes: readonly ControlRoute[]
): RouteTable {
  const compiled = routes.map((route) => ({
    route,
    segments: routeSegments(route.path),
  }));
  const seen = new Set<string>();
  for (const entry of compiled) {
    const key = `${entry.route.method} ${entry.route.path}`;
    if (seen.has(key)) {
      throw new Error(`duplicate route: ${key}`);
    }
    seen.add(key);
  }
  return {
    routes: [...routes],
    match(method, pathname) {
      const parts = segments(pathname);
      const allowed = new Set<HttpMethod>();
      for (const entry of compiled) {
        if (entry.segments.length !== parts.length) {
          continue;
        }
        const params: Record<string, string> = {};
        let matched = true;
        for (let index = 0; index < parts.length; index += 1) {
          const expected = entry.segments[index]!;
          const actual = parts[index]!;
          if (expected.startsWith(":")) {
            try {
              params[expected.slice(1)] = decodeURIComponent(actual);
            } catch {
              return {
                kind: "invalid_path",
                message: "path parameter is not valid percent-encoding",
              };
            }
            continue;
          }
          if (expected !== actual) {
            matched = false;
            break;
          }
        }
        if (!matched) {
          continue;
        }
        if (entry.route.method === method) {
          return { kind: "matched", route: entry.route, params };
        }
        allowed.add(entry.route.method);
      }
      if (allowed.size > 0) {
        return {
          kind: "method_not_allowed",
          allowed: [...allowed].sort(),
        };
      }
      return { kind: "not_found" };
    },
  };
}

export type ReadBodyOutcome =
  | { readonly ok: true; readonly raw: string; readonly body: unknown }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

/** Reads at most `maxBytes`; every failure is a typed outcome. */
export async function readJsonBody(
  request: IncomingMessage,
  maxBytes: number
): Promise<ReadBodyOutcome> {
  const declared = request.headers["content-length"];
  if (declared !== undefined) {
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length < 0) {
      return {
        ok: false,
        status: 400,
        code: "invalid_content_length",
        message: "invalid Content-Length",
      };
    }
    if (length > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: "payload_too_large",
        message: `request body exceeds ${maxBytes} bytes`,
      };
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        return {
          ok: false,
          status: 413,
          code: "payload_too_large",
          message: `request body exceeds ${maxBytes} bytes`,
        };
      }
      chunks.push(buffer);
    }
  } catch {
    return {
      ok: false,
      status: 400,
      code: "body_read_failed",
      message: "request body could not be read",
    };
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim().length === 0) {
    return { ok: true, raw, body: undefined };
  }
  const mediaType = (request.headers["content-type"] ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  if (mediaType !== "application/json" && !mediaType.endsWith("+json")) {
    return {
      ok: false,
      status: 415,
      code: "unsupported_media_type",
      message: "request body must be application/json",
    };
  }
  try {
    return { ok: true, raw, body: JSON.parse(raw) };
  } catch {
    return {
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "request body is not valid JSON",
    };
  }
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

function within(root: string, filePath: string): boolean {
  return filePath === root || filePath.startsWith(`${root}${sep}`);
}

/**
 * Serves one file under `staticDir`. Returns null when the file is absent so
 * the caller can fall back to the SPA entry point. Path traversal is rejected
 * by resolving and checking the result stays under the root.
 */
export async function serveStaticFile(
  staticDir: string,
  pathname: string
): Promise<HttpResult | null> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) {
    return null;
  }
  const root = resolve(staticDir);
  const relative = normalize(decoded).replace(/^([/\\])+/, "");
  let target = resolve(join(root, relative));
  if (!within(root, target)) {
    return null;
  }
  const realRoot = await realpath(root).catch(() => null);
  if (realRoot === null) {
    return null;
  }
  let info = await stat(target).catch(() => null);
  if (info?.isDirectory() === true) {
    target = join(target, "index.html");
    info = await stat(target).catch(() => null);
  }
  if (info?.isFile() !== true) {
    return null;
  }
  // A symlink inside the root must not escape it.
  const realTarget = await realpath(target).catch(() => null);
  if (realTarget === null || !within(realRoot, realTarget)) {
    return null;
  }
  const body = await readFile(realTarget);
  return {
    status: 200,
    body,
    headers: {
      "content-type":
        CONTENT_TYPES[extname(target).toLowerCase()] ??
        "application/octet-stream",
      // Required so the console's browser-local SQLite WASM / OPFS viewer works
      // under `ludens serve` without needing an external proxy.
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-embedder-policy": "require-corp",
    },
  };
}

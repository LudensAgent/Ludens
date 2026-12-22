/**
 * Local HTTP host for the control plane.
 *
 * The server owns transport concerns only: routing, authentication, request
 * limits, idempotent replay, audit records and static assets. Every
 * state-changing request is audited, including rejected and replayed ones.
 * Domain actions are supplied as routes by later F4 batches and delegate to
 * composition.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  API_PREFIX,
  CONTROL_PLANE_VERSION,
  type ApiErrorBody,
  type HealthResponse,
} from "@ludensagent/control-plane/api-types";
import {
  createAuditLog,
  type AuditEntry,
  type AuditLog,
} from "@ludensagent/control-plane/audit";
import { verifyBearerToken } from "@ludensagent/control-plane/auth";
import type { ControlPlaneConfig } from "@ludensagent/control-plane/config";
import {
  createRouteTable,
  domainErrorStatus,
  HttpError,
  isDomainError,
  readJsonBody,
  serveStaticFile,
  STATE_CHANGING_METHODS,
  type ControlRoute,
  type HttpMethod,
  type HttpResult,
  type RouteMatch,
} from "@ludensagent/control-plane/http";
import {
  createIdempotencyStore,
  type IdempotencyStore,
} from "@ludensagent/control-plane/idempotency";
import type { StreamTicketStore } from "@ludensagent/control-plane/stream-tickets";

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
const AUDIT_FAILED_HEADER = "x-ludens-audit-failed";

export interface ControlPlaneServerOptions {
  readonly config: ControlPlaneConfig;
  /** Required when `config.requireToken` is true. */
  readonly token?: string;
  readonly routes: readonly ControlRoute[];
  /** Extra fields merged into `GET /health` (F4-T5). */
  readonly health?: () =>
    | Promise<Record<string, unknown>>
    | Record<string, unknown>;
  readonly audit?: AuditLog;
  readonly idempotency?: IdempotencyStore;
  readonly streamTickets?: StreamTicketStore;
  readonly version?: string;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
  readonly onError?: (error: unknown) => void;
  /** How long close() lets in-flight responses finish; defaults to 5000 ms. */
  readonly shutdownDrainMs?: number;
}

export interface ServerAddress {
  readonly host: string;
  readonly port: number;
  readonly url: string;
}

export interface ControlPlaneServer {
  start(): Promise<ServerAddress>;
  close(): Promise<void>;
  readonly config: ControlPlaneConfig;
}

interface AuditContext {
  action: string;
  target: string;
  actor: string;
  params?: unknown;
}

function errorBody(
  code: string,
  message: string,
  details?: unknown
): ApiErrorBody {
  return {
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  };
}

function jsonHeaders(
  extra?: Readonly<Record<string, string>>
): Record<string, string> {
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extra,
  };
}

function staticFallbackAllowed(pathname: string): boolean {
  return !/\.[A-Za-z0-9]+$/.test(pathname);
}

function resultCode(body: unknown): string | undefined {
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "object" &&
    body.error !== null &&
    "code" in body.error &&
    typeof body.error.code === "string"
  ) {
    return body.error.code;
  }
  return undefined;
}

function urlHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

export function createControlPlaneServer(
  options: ControlPlaneServerOptions
): ControlPlaneServer {
  const clock = options.clock ?? Date.now;
  const version = options.version ?? CONTROL_PLANE_VERSION;
  const startedAt = clock();
  const generateId =
    options.generateId ??
    ((prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`);
  const ownsAudit = options.audit === undefined;
  const audit =
    options.audit ??
    createAuditLog({
      filePath: options.config.auditFile,
      maxBytes: options.config.auditMaxBytes,
    });
  const idempotency =
    options.idempotency ??
    createIdempotencyStore({
      ttlMs: options.config.idempotencyTtlMs,
      maxEntries: options.config.idempotencyMaxEntries,
      clock,
    });

  const healthRoute: ControlRoute = {
    method: "GET",
    path: `${API_PREFIX}/health`,
    handler: async () => {
      const extra = (await options.health?.()) ?? {};
      const body: HealthResponse = {
        ...extra,
        status: "ok",
        version,
        uptimeMs: Math.max(0, clock() - startedAt),
        sessions: Array.isArray(extra["sessions"]) ? extra["sessions"] : [],
      };
      return { status: 200, body };
    },
  };
  const table = createRouteTable([healthRoute, ...options.routes]);
  let server: ReturnType<typeof createServer> | undefined;
  let address: ServerAddress | undefined;
  let starting: Promise<ServerAddress> | undefined;
  let closing: Promise<void> | undefined;

  const authenticate = (authorization: string | undefined): boolean => {
    if (!options.config.requireToken) {
      return true;
    }
    const token = options.token;
    if (token === undefined || token.length === 0) {
      return false;
    }
    return verifyBearerToken(authorization, token);
  };

  const actorFor = (authorized: boolean): string => {
    if (!options.config.requireToken) {
      return "local";
    }
    return authorized ? "operator" : "anonymous";
  };

  const writeResult = (
    response: ServerResponse,
    method: HttpMethod,
    result: HttpResult,
    requestId: string
  ): void => {
    const headers: Record<string, string> = {
      ...jsonHeaders(result.headers),
      "x-request-id": requestId,
    };
    if (method === "HEAD") {
      response.writeHead(result.status, headers);
      response.end();
      return;
    }
    if (result.body === undefined) {
      response.writeHead(result.status, headers);
      response.end();
      return;
    }
    if (Buffer.isBuffer(result.body) || result.body instanceof Uint8Array) {
      const buffer = Buffer.from(result.body);
      headers["content-length"] = String(buffer.length);
      response.writeHead(result.status, headers);
      response.end(buffer);
      return;
    }
    const body = Buffer.from(JSON.stringify(result.body), "utf8");
    headers["content-length"] = String(body.length);
    response.writeHead(result.status, headers);
    response.end(body);
  };

  const mapError = (error: unknown): HttpResult => {
    if (error instanceof HttpError) {
      return {
        status: error.status,
        body: errorBody(error.code, error.message, error.details),
      };
    }
    if (isDomainError(error)) {
      return {
        status: domainErrorStatus(error.code),
        body: errorBody(error.code, error.message, error.details),
      };
    }
    return {
      status: 500,
      body: errorBody("internal_error", "the control plane failed"),
    };
  };

  const handle = async (
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> => {
    const method = (request.method ?? "GET").toUpperCase() as HttpMethod;
    const requestIdHeader = request.headers["x-request-id"];
    const requestId =
      typeof requestIdHeader === "string" && REQUEST_ID.test(requestIdHeader)
        ? requestIdHeader
        : generateId("req");
    const url = new URL(request.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    const stateChanging = STATE_CHANGING_METHODS.has(method);
    const authenticated = authenticate(request.headers.authorization);
    const actor = actorFor(authenticated);
    const auditContext: AuditContext = {
      action: `${method} ${pathname}`,
      target: pathname,
      actor,
    };
    let reservation:
      | { readonly key: string; readonly fingerprint: string }
      | undefined;

    const respond = async (
      result: HttpResult,
      finalize: { readonly replayed?: boolean; readonly actor?: string } = {}
    ): Promise<void> => {
      let final =
        finalize.replayed === true
          ? {
              ...result,
              headers: {
                ...result.headers,
                "idempotency-replayed": "true",
              },
            }
          : result;
      if (reservation !== undefined) {
        try {
          if (final.status >= 500) {
            idempotency.abort(reservation.key, reservation.fingerprint);
          } else {
            idempotency.complete(reservation.key, reservation.fingerprint, {
              status: final.status,
              body: final.body,
              ...(final.headers === undefined
                ? {}
                : { headers: final.headers }),
            });
          }
        } catch (error) {
          options.onError?.(error);
          try {
            idempotency.abort(reservation.key, reservation.fingerprint);
          } catch (nested) {
            options.onError?.(nested);
          }
          reservation = undefined;
          final = {
            status: 500,
            body: errorBody("internal_error", "the control plane failed"),
          };
        }
      }
      if (stateChanging) {
        const code = resultCode(final.body);
        const record: AuditEntry = {
          at: new Date(clock()).toISOString(),
          actor: finalize.actor ?? auditContext.actor,
          action: auditContext.action,
          target: auditContext.target,
          ...(finalize.replayed === true
            ? {
                params: {
                  idempotentReplay: true,
                  ...(auditContext.params === undefined
                    ? {}
                    : { request: auditContext.params }),
                },
              }
            : auditContext.params === undefined
              ? {}
              : { params: auditContext.params }),
          result: {
            ok: final.status >= 200 && final.status < 400,
            ...(code === undefined ? {} : { code }),
          },
          requestId,
        };
        try {
          await audit.append(record);
        } catch (error) {
          options.onError?.(error);
          final = {
            ...final,
            headers: { ...final.headers, [AUDIT_FAILED_HEADER]: "true" },
          };
        }
      }
      writeResult(response, method, final, requestId);
    };

    if (!options.config.requireToken) {
      const hostHeader = request.headers.host;
      const hostname =
        hostHeader === undefined
          ? undefined
          : hostHeader.startsWith("[")
            ? hostHeader.slice(1, hostHeader.indexOf("]"))
            : hostHeader.split(":")[0];
      const allowed = new Set([
        options.config.host,
        "127.0.0.1",
        "localhost",
        "::1",
      ]);
      if (hostname === undefined || !allowed.has(hostname)) {
        await respond({
          status: 403,
          body: errorBody(
            "host_not_allowed",
            "token authentication is disabled; the Host header must be local"
          ),
        });
        return;
      }
    }

    if (
      pathname !== API_PREFIX &&
      !pathname.startsWith(`${API_PREFIX}/`)
    ) {
      if (
        options.config.staticDir !== undefined &&
        (method === "GET" || method === "HEAD")
      ) {
        const served =
          (await serveStaticFile(options.config.staticDir, pathname)) ??
          (staticFallbackAllowed(pathname)
            ? await serveStaticFile(options.config.staticDir, "/index.html")
            : null);
        if (served !== null) {
          writeResult(response, method, served, requestId);
          return;
        }
      }
      await respond({
        status: 404,
        body: errorBody("not_found", "not found"),
      });
      return;
    }

    // The SSE endpoint authenticates with a one-time ticket redeemed by the
    // route; every other API route requires the bearer token before matching.
    const ticketPath =
      pathname === `${API_PREFIX}/stream` &&
      url.searchParams.has("ticket");
    if (!authenticated && !ticketPath) {
      await respond(
        {
          status: 401,
          body: errorBody("unauthorized", "a valid bearer token is required"),
          headers: { "www-authenticate": "Bearer" },
        },
        { actor: actorFor(false) }
      );
      return;
    }

    // HEAD reuses the GET route; the writer strips the response body.
    const lookupMethod: HttpMethod = method === "HEAD" ? "GET" : method;
    const match: RouteMatch = table.match(lookupMethod, pathname);

    if (match.kind === "invalid_path") {
      await respond({
        status: 400,
        body: errorBody("invalid_path", match.message),
      });
      return;
    }
    if (match.kind === "method_not_allowed") {
      await respond({
        status: 405,
        body: errorBody(
          "method_not_allowed",
          `${method} is not allowed for ${pathname}`
        ),
        headers: { allow: match.allowed.join(", ") },
      });
      return;
    }
    if (match.kind === "not_found") {
      await respond({
        status: 404,
        body: errorBody("not_found", `no route for ${method} ${pathname}`),
      });
      return;
    }

    const route = match.route;
    auditContext.action = `${method} ${route.path}`;
    auditContext.target =
      Object.values(match.params).join("/") || pathname;

    let ticketScope: { readonly sessions: readonly string[] } | undefined;
    if ((route.auth ?? "bearer") === "stream-ticket") {
      const ticket = url.searchParams.get("ticket");
      const sessions =
        ticket === null
          ? null
          : (options.streamTickets?.redeem(ticket) ?? null);
      if (sessions === null) {
        await respond(
          {
            status: 401,
            body: errorBody(
              "invalid_ticket",
              "a valid one-time stream ticket is required"
            ),
          },
          { actor: actorFor(false) }
        );
        return;
      }
      ticketScope = { sessions };
    }

    let body: unknown;
    let rawBody = "";
    if (stateChanging) {
      const read = await readJsonBody(
        request,
        route.maxBodyBytes ?? options.config.maxBodyBytes
      );
      if (!read.ok) {
        await respond({
          status: read.status,
          body: errorBody(read.code, read.message),
        });
        return;
      }
      body = read.body;
      rawBody = read.raw;
      auditContext.params =
        route.auditParams === undefined ? body : route.auditParams(body);
    }

    if (stateChanging) {
      const idempotencyKeyHeader = request.headers["idempotency-key"];
      const idempotencyKey =
        typeof idempotencyKeyHeader === "string"
          ? idempotencyKeyHeader.trim()
          : "";
      if (idempotencyKey.length === 0) {
        await respond({
          status: 400,
          body: errorBody(
            "idempotency_key_required",
            "state-changing requests require an Idempotency-Key header"
          ),
        });
        return;
      }
      if (idempotencyKey.length > 200) {
        await respond({
          status: 400,
          body: errorBody(
            "invalid_idempotency_key",
            "Idempotency-Key must be at most 200 characters"
          ),
        });
        return;
      }
      const fingerprint = createHash("sha256")
        .update(`${actor}\n${method}\n${pathname}${url.search}\n${rawBody}`)
        .digest("hex");
      let begun: ReturnType<IdempotencyStore["begin"]>;
      try {
        begun = idempotency.begin(idempotencyKey, fingerprint);
      } catch (error) {
        options.onError?.(error);
        await respond({
          status: 500,
          body: errorBody("internal_error", "the control plane failed"),
        });
        return;
      }
      if (begun.kind === "replay") {
        await respond(
          {
            status: begun.response.status,
            body: begun.response.body,
            ...(begun.response.headers === undefined
              ? {}
              : { headers: begun.response.headers }),
          },
          { replayed: true }
        );
        return;
      }
      if (begun.kind === "in_flight") {
        await respond({
          status: 409,
          body: errorBody(
            "idempotency_in_progress",
            "a request with this Idempotency-Key is still running"
          ),
        });
        return;
      }
      if (begun.kind === "conflict") {
        await respond({
          status: 409,
          body: errorBody(
            "idempotency_conflict",
            "Idempotency-Key was already used with a different request"
          ),
        });
        return;
      }
      reservation = { key: idempotencyKey, fingerprint };
    }

    let result: HttpResult;
    try {
      result = await route.handler({
        method,
        pathname,
        url,
        params: match.params,
        body,
        rawBody,
        headers: request.headers,
        requestId,
        actor,
        response,
        ...(ticketScope === undefined
          ? {}
          : { streamTicket: ticketScope }),
      });
    } catch (error) {
      options.onError?.(error);
      result = mapError(error);
    }
    if (result.streaming === true) {
      return;
    }
    await respond(result);
  };

  return {
    config: options.config,
    async start() {
      if (server !== undefined && address !== undefined) {
        return address;
      }
      if (starting !== undefined) {
        return starting;
      }
      const attempt = (async () => {
        const created = createServer((request, response) => {
          void handle(request, response).catch((error: unknown) => {
            options.onError?.(error);
            if (!response.headersSent) {
              const body = Buffer.from(
                JSON.stringify(
                  errorBody("internal_error", "the control plane failed")
                ),
                "utf8"
              );
              response.writeHead(500, {
                ...jsonHeaders(),
                "content-length": String(body.length),
              });
              response.end(body);
            } else {
              response.destroy();
            }
          });
        });
        created.on("clientError", (_error, socket) => {
          if (socket.writable) {
            socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
          }
        });
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => {
            created.off("listening", onListening);
            reject(error);
          };
          const onListening = (): void => {
            created.off("error", onError);
            resolve();
          };
          created.once("error", onError);
          created.once("listening", onListening);
          created.listen(options.config.port, options.config.host);
        });
        server = created;
        const info = created.address() as AddressInfo;
        address = {
          host: options.config.host,
          port: info.port,
          url: `http://${urlHost(options.config.host)}:${info.port}`,
        };
        return address;
      })();
      starting = attempt;
      try {
        return await attempt;
      } finally {
        starting = undefined;
      }
    },
    async close() {
      if (closing !== undefined) {
        return closing;
      }
      closing = (async () => {
        const active = server;
        server = undefined;
        address = undefined;
        if (active !== undefined) {
          const drained = new Promise<void>((resolve) => {
            active.close(() => resolve());
          });
          // Keep-alive idle sockets would otherwise hold close() open.
          active.closeIdleConnections();
          const timedOut = await Promise.race([
            drained.then(() => false),
            new Promise<boolean>((resolve) => {
              setTimeout(
                () => resolve(true),
                options.shutdownDrainMs ?? 5_000
              ).unref?.();
            }),
          ]);
          if (timedOut) {
            // SSE and other long-lived responses cannot drain synchronously.
            active.closeAllConnections();
          }
          await drained;
        }
        if (ownsAudit) {
          await audit.close();
        }
      })();
      return closing;
    },
  };
}

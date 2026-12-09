/**
 * SSE ticket and stream routes (F4-T4).
 *
 * `POST /stream-ticket` is bearer-authenticated and issues a one-time ticket
 * bound to the selected Sessions. `GET /stream` redeems it, replays retained
 * events after `Last-Event-ID`, then streams live events. A client that fell
 * behind receives `gap` and should fall back to REST.
 */

import type { ServerResponse } from "node:http";

import type { SessionService } from "@ludensagent/composition/session-service";
import { API_PREFIX } from "@ludensagent/control-plane/api-types";
import type { ControlEvent, EventHub } from "@ludensagent/control-plane/event-hub";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import {
  objectBody,
  requiredString,
} from "@ludensagent/control-plane/route-utils";
import type { StreamTicketStore } from "@ludensagent/control-plane/stream-tickets";

const MAX_STREAM_SESSIONS = 20;
const WRITE_BACKLOG_LIMIT = 1_000_000;

export interface StreamRoutesOptions {
  readonly hub: EventHub;
  readonly tickets: StreamTicketStore;
  readonly sessions: SessionService;
  readonly heartbeatMs?: number;
  readonly maxStreams?: number;
}

function sessionList(value: unknown): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_STREAM_SESSIONS) {
    throw new HttpError(
      400,
      "invalid_input",
      `sessions must be an array of at most ${MAX_STREAM_SESSIONS} keys`
    );
  }
  return value.map((entry) => requiredString(entry, "sessions[]"));
}

function sinceValue(
  header: string | string[] | undefined,
  query: string | null
): number | undefined {
  const raw =
    typeof header === "string"
      ? header
      : query ?? (Array.isArray(header) ? header[0] : undefined);
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(
      400,
      "invalid_cursor",
      "Last-Event-ID/since must be a non-negative integer"
    );
  }
  return parsed;
}

export function createStreamRoutes(
  options: StreamRoutesOptions
): readonly ControlRoute[] {
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxStreams = options.maxStreams ?? 64;
  let activeStreams = 0;

  const writeEvent = (
    response: ServerResponse,
    event: ControlEvent
  ): void => {
    if (response.writableEnded || response.destroyed) {
      return;
    }
    response.write(
      `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(
        event.data
      )}\n\n`
    );
  };

  return [
    {
      method: "POST",
      path: `${API_PREFIX}/stream-ticket`,
      handler: async (context) => {
        const body =
          context.body === undefined ? {} : objectBody(context.body);
        const sessions = sessionList(body["sessions"]);
        for (const sessionKey of sessions) {
          if ((await options.sessions.get(sessionKey)) === null) {
            throw new HttpError(
              404,
              "session_not_found",
              `session ${sessionKey} does not exist`
            );
          }
        }
        const issued = options.tickets.issue(sessions);
        return {
          status: 200,
          body: {
            ticket: issued.ticket,
            expiresAt: issued.expiresAt,
            sessions: issued.sessions,
          },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/stream`,
      auth: "stream-ticket",
      handler: (context) => {
        const response = context.response;
        const ticket = context.streamTicket;
        if (response === undefined || ticket === undefined) {
          throw new HttpError(
            401,
            "invalid_ticket",
            "a valid one-time stream ticket is required"
          );
        }
        const requested = context.url
          .searchParams.getAll("sessions")
          .flatMap((value) => value.split(","))
          .map((value) => value.trim())
          .filter((value) => value.length > 0);
        const sessions =
          requested.length === 0 ? ticket.sessions : requested;
        const allowed = new Set(ticket.sessions);
        if (sessions.some((sessionKey) => !allowed.has(sessionKey))) {
          throw new HttpError(
            403,
            "stream_scope_denied",
            "the ticket does not cover the requested Sessions"
          );
        }
        const since = sinceValue(
          context.headers["last-event-id"],
          context.url.searchParams.get("since")
        );
        if (activeStreams >= maxStreams) {
          throw new HttpError(
            429,
            "too_many_streams",
            "the deployment stream limit is reached"
          );
        }
        activeStreams += 1;
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        response.socket?.setNoDelay(true);
        // Send the response headers immediately. Without this, the first
        // keepalive comment (15 s by default) is what unblocks `fetch` and
        // EventSource on a quiet stream.
        response.flushHeaders();

        let closed = false;
        let unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const cleanup = (): void => {
          if (closed) {
            return;
          }
          closed = true;
          activeStreams = Math.max(0, activeStreams - 1);
          if (heartbeat !== undefined) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
          unsubscribe?.();
          unsubscribe = undefined;
          if (!response.writableEnded) {
            response.end();
          }
        };
        const write = (event: ControlEvent): void => {
          if (closed) {
            return;
          }
          if (response.writableLength > WRITE_BACKLOG_LIMIT) {
            cleanup();
            response.destroy();
            return;
          }
          writeEvent(response, event);
        };
        const onGap = (missedSince: number): void => {
          if (response.writableEnded || response.destroyed) {
            return;
          }
          response.write(
            `id: ${options.hub.lastId()}\nevent: gap\ndata: ${JSON.stringify({
              since: missedSince,
              reason: "buffer_overflow",
            })}\n\n`
          );
        };

        // Register cleanup before replay: replay is synchronous and may hit
        // the backlog limit.
        response.on("close", cleanup);
        unsubscribe = options.hub.subscribe({
          sessions,
          ...(since === undefined ? {} : { since }),
          onEvent: write,
          onGap,
        });
        if (closed) {
          // Replay hit the backlog cutoff before the subscription existed.
          unsubscribe();
          unsubscribe = undefined;
        }
        heartbeat = setInterval(() => {
          if (!response.writableEnded && !response.destroyed) {
            response.write(": keepalive\n\n");
          }
        }, heartbeatMs);
        if (closed) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        } else {
          heartbeat.unref?.();
        }
        return { status: 0, streaming: true };
      },
    },
  ];
}

/**
 * Server-sent event store for the control plane projection.
 *
 * A stream is scoped to at most one Session plus deployment-global events, so
 * every frame can be attributed to the current view. Tickets are single-use,
 * therefore native EventSource auto-reconnect is disabled: an error closes the
 * source, requests a fresh ticket, and resumes from the last applied event id
 * with `since`. Repeated ids are ignored.
 */

import { isApiError } from "@ludens/console/api/client";
import type { TicketResponse } from "@ludens/console/api/client";
import { API_PREFIX, STREAM_EVENT_TYPES } from "@ludens/console/api/contract";

const MAX_STREAM_SESSIONS = 20;
const DEFAULT_MAX_EVENTS = 1_000;
const DEFAULT_BASE_RETRY_MS = 500;
const DEFAULT_MAX_RETRY_MS = 15_000;

export interface EventSourceLike {
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export type StreamStatus =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "gap"
  | "unauthorized"
  | "failed";

export interface StreamEvent {
  readonly id: number;
  readonly type: string;
  readonly data: unknown;
  readonly at: number;
}

export interface StreamSnapshot {
  readonly status: StreamStatus;
  readonly events: readonly StreamEvent[];
  readonly lastEventId: number;
  readonly connectedAt: number | null;
  readonly lastEventAt: number | null;
  readonly lastError: string | null;
  /** Increments on every `gap`; pages use it to refetch REST views. */
  readonly gapCount: number;
  readonly sessionKeys: readonly string[];
}

export interface StreamStoreOptions {
  readonly issueTicket: (sessions: readonly string[]) => Promise<TicketResponse>;
  readonly createEventSource?: EventSourceFactory;
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
  readonly clock?: () => number;
  readonly maxEvents?: number;
  readonly baseRetryMs?: number;
  readonly maxRetryMs?: number;
}

export interface StreamStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): StreamSnapshot;
  /** Starts or re-scopes the stream. The scope is capped at 20 Sessions. */
  start(sessionKeys?: readonly string[]): void;
  /** Closes the stream and clears every buffered event. */
  stop(): void;
}

interface StreamConfiguration {
  readonly issueTicket: (sessions: readonly string[]) => Promise<TicketResponse>;
  readonly createEventSource: EventSourceFactory;
  readonly setTimeout: typeof setTimeout;
  readonly clearTimeout: typeof clearTimeout;
  readonly clock: () => number;
  readonly maxEvents: number;
  readonly baseRetryMs: number;
  readonly maxRetryMs: number;
}

function errorText(error: unknown): string {
  if (isApiError(error)) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function normalizeScope(sessionKeys: readonly string[]): readonly string[] {
  return [
    ...new Set(
      sessionKeys
        .map((key) => key.trim())
        .filter((key) => key.length > 0)
    ),
  ]
    .sort()
    .slice(0, MAX_STREAM_SESSIONS);
}

function scopeKey(keys: readonly string[]): string {
  return keys.join("\u0000");
}

function messageOf(event: Event): {
  readonly data: unknown;
  readonly lastEventId: string | undefined;
} {
  const candidate = event as Event & {
    readonly data?: unknown;
    readonly lastEventId?: string;
  };
  return {
    data: candidate.data,
    lastEventId: candidate.lastEventId,
  };
}

function parseEventId(raw: string | undefined): number | null {
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseData(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return raw;
  }
  if (raw.length === 0) {
    return null;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

const browserEventSource: EventSourceFactory = (url) => new EventSource(url);

export function createStreamStore(
  options: StreamStoreOptions
): StreamStore {
  const config: StreamConfiguration = {
    issueTicket: options.issueTicket,
    createEventSource: options.createEventSource ?? browserEventSource,
    setTimeout: options.setTimeout ?? setTimeout,
    clearTimeout: options.clearTimeout ?? clearTimeout,
    clock: options.clock ?? Date.now,
    maxEvents: options.maxEvents ?? DEFAULT_MAX_EVENTS,
    baseRetryMs: options.baseRetryMs ?? DEFAULT_BASE_RETRY_MS,
    maxRetryMs: options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS,
  };

  let snapshot: StreamSnapshot = Object.freeze({
    status: "idle" as const,
    events: Object.freeze([]) as readonly StreamEvent[],
    lastEventId: 0,
    connectedAt: null,
    lastEventAt: null,
    lastError: null,
    gapCount: 0,
    sessionKeys: Object.freeze([]) as readonly string[],
  });
  const listeners = new Set<() => void>();
  let source: EventSourceLike | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  let generation = 0;
  let scope: readonly string[] = [];
  let events: readonly StreamEvent[] = [];
  let lastEventId = 0;
  let gapCount = 0;
  /**
   * Applied-frame identities. Ids alone cannot deduplicate across a control
   * plane restart (the hub's ids start at 1 again), so the identity also
   * includes the frame type and payload. A frame whose identity was already
   * applied is ignored even when its id is within the previous range.
   */
  const appliedFrames = new Set<string>();

  const publish = (patch: Partial<StreamSnapshot>): void => {
    snapshot = Object.freeze({
      ...snapshot,
      ...patch,
    });
    for (const listener of listeners) {
      listener();
    }
  };

  const clearRetry = (): void => {
    if (retryTimer !== undefined) {
      config.clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };

  const closeSource = (): void => {
    if (source !== undefined) {
      source.onopen = null;
      source.onerror = null;
      source.close();
      source = undefined;
    }
  };

  const scheduleRetry = (currentGeneration: number, reason: string): void => {
    if (currentGeneration !== generation) {
      return;
    }
    clearRetry();
    retryAttempt += 1;
    const delay = Math.min(
      config.baseRetryMs * 2 ** Math.min(retryAttempt - 1, 16),
      config.maxRetryMs
    );
    publish({
      status: "reconnecting",
      lastError: reason,
    });
    retryTimer = config.setTimeout(() => {
      retryTimer = undefined;
      void connect(currentGeneration);
    }, delay);
  };

  const applyEvent = (
    currentGeneration: number,
    type: string,
    id: number | null,
    data: unknown,
    receivedAt: number
  ): void => {
    if (currentGeneration !== generation) {
      return;
    }
    const frameKey = `${type}:${id ?? "none"}:${
      typeof data === "string" ? data : JSON.stringify(data ?? null)
    }`;
    if (appliedFrames.has(frameKey)) {
      return;
    }
    appliedFrames.add(frameKey);
    if (appliedFrames.size > config.maxEvents * 2) {
      const oldest = appliedFrames.values().next();
      if (!oldest.done) {
        appliedFrames.delete(oldest.value);
      }
    }
    const eventId = id ?? lastEventId;
    const event: StreamEvent = {
      id: eventId,
      type,
      data: parseData(data),
      at: receivedAt,
    };
    const next = [...events, event];
    events =
      next.length > config.maxEvents
        ? next.slice(next.length - config.maxEvents)
        : next;
    if (eventId > 0) {
      // A lower id than previously seen means a restarted hub; resume from the
      // new epoch so the next reconnect can replay the new hub's history.
      lastEventId = eventId;
    }
    publish({
      status: "open",
      events,
      lastEventId,
      connectedAt: snapshot.connectedAt ?? receivedAt,
      lastEventAt: receivedAt,
      lastError: null,
    });
  };

  const applyGap = (
    currentGeneration: number,
    id: number | null,
    data: unknown,
    receivedAt: number
  ): void => {
    if (currentGeneration !== generation) {
      return;
    }
    gapCount += 1;
    const parsed = parseData(data);
    const reason =
      typeof parsed === "object" &&
      parsed !== null &&
      "reason" in parsed &&
      typeof (parsed as { reason?: unknown }).reason === "string"
        ? (parsed as { reason: string }).reason
        : "gap";
    if (id !== null) {
      lastEventId = id;
    }
    publish({
      status: "gap",
      lastEventId,
      lastEventAt: receivedAt,
      lastError: reason,
      gapCount,
    });
  };

  const connect = async (currentGeneration: number): Promise<void> => {
    if (currentGeneration !== generation) {
      return;
    }
    let ticket: TicketResponse;
    try {
      ticket = await config.issueTicket(scope);
    } catch (error) {
      if (currentGeneration !== generation) {
        return;
      }
      if (isApiError(error) && error.status === 401) {
        clearRetry();
        publish({
          status: "unauthorized",
          lastError: errorText(error),
        });
        return;
      }
      if (
        isApiError(error) &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 429
      ) {
        // A rejected scope or a deleted Session cannot be fixed by retrying.
        clearRetry();
        publish({
          status: "failed",
          lastError: errorText(error),
        });
        return;
      }
      scheduleRetry(currentGeneration, errorText(error));
      return;
    }
    if (currentGeneration !== generation) {
      return;
    }

    const params = new URLSearchParams({ ticket: ticket.ticket });
    if (scope.length > 0) {
      params.set("sessions", scope.join(","));
    }
    // A first connect asks for the retained history (`since=0`) so a reload
    // can render facts already in the server ring buffer. Later reconnects
    // resume from the last frame id.
    params.set("since", String(lastEventId));

    let created: EventSourceLike;
    try {
      created = config.createEventSource(
        `${API_PREFIX}/stream?${params.toString()}`
      );
    } catch (error) {
      scheduleRetry(currentGeneration, errorText(error));
      return;
    }
    source = created;

    created.onopen = () => {
      if (currentGeneration !== generation) {
        return;
      }
      retryAttempt = 0;
      publish({
        status: "open",
        connectedAt: config.clock(),
        lastError: null,
      });
    };
    created.onerror = () => {
      if (currentGeneration !== generation) {
        return;
      }
      closeSource();
      scheduleRetry(currentGeneration, "the event stream disconnected");
    };
    for (const type of STREAM_EVENT_TYPES) {
      created.addEventListener(type, (rawEvent) => {
        const message = messageOf(rawEvent);
        const id = parseEventId(message.lastEventId);
        const receivedAt = config.clock();
        if (type === "gap") {
          applyGap(currentGeneration, id, message.data, receivedAt);
        } else {
          applyEvent(
            currentGeneration,
            type,
            id,
            message.data,
            receivedAt
          );
        }
      });
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    start(sessionKeys = []) {
      const nextScope = normalizeScope(sessionKeys);
      if (
        scopeKey(nextScope) === scopeKey(scope) &&
        snapshot.status !== "idle" &&
        snapshot.status !== "unauthorized" &&
        snapshot.status !== "failed"
      ) {
        return;
      }
      generation += 1;
      const currentGeneration = generation;
      clearRetry();
      closeSource();
      scope = nextScope;
      events = [];
      appliedFrames.clear();
      lastEventId = 0;
      gapCount = 0;
      retryAttempt = 0;
      publish({
        status: "connecting",
        events,
        lastEventId,
        connectedAt: null,
        lastEventAt: null,
        lastError: null,
        gapCount,
        sessionKeys: scope,
      });
      void connect(currentGeneration);
    },
    stop() {
      generation += 1;
      clearRetry();
      closeSource();
      scope = [];
      events = [];
      appliedFrames.clear();
      lastEventId = 0;
      gapCount = 0;
      retryAttempt = 0;
      publish({
        status: "idle",
        events,
        lastEventId,
        connectedAt: null,
        lastEventAt: null,
        lastError: null,
        gapCount,
        sessionKeys: [],
      });
    },
  };
}

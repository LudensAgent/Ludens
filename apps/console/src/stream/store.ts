/**
 * Server-sent event store for the control plane projection.
 *
 * A stream is scoped to at most one Session plus deployment-global events, so
 * every frame can be attributed to the current view. Tickets are single-use,
 * therefore native EventSource auto-reconnect is disabled: an error closes the
 * source, requests a fresh ticket, and resumes from the last applied event id
 * with `since`. Repeated ids are ignored.
 */

import { isApiError } from "@ludensagent/console/api/client";
import type { TicketResponse } from "@ludensagent/console/api/client";
import { API_PREFIX, STREAM_EVENT_TYPES } from "@ludensagent/console/api/contract";

const MAX_STREAM_SESSIONS = 20;
const DEFAULT_MAX_EVENTS = 1_000;
const DEFAULT_BASE_RETRY_MS = 500;
const DEFAULT_MAX_RETRY_MS = 15_000;
const DEFAULT_BROWSER_BATCH_WINDOW_MS = 50;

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
  /**
   * Coalescing window (ms) for high-frequency SSE event bursts such as initial
   * history replay. Defaults to 50ms for real browser `EventSource` streams and
   * 0 (synchronous) when a custom `createEventSource` is injected.
   */
  readonly batchWindowMs?: number;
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
  readonly clock: () => number;
  readonly maxEvents: number;
  readonly baseRetryMs: number;
  readonly maxRetryMs: number;
  readonly batchWindowMs: number;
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
  // Invoke timer functions unbound (never as methods on `config`) so browser
  // `window.setTimeout` / `window.clearTimeout` never throw `Illegal invocation`.
  const scheduleTimeout = (
    callback: () => void,
    ms: number
  ): ReturnType<typeof setTimeout> =>
    options.setTimeout === undefined
      ? globalThis.setTimeout(callback, ms)
      : (0, options.setTimeout)(callback, ms);
  const cancelTimeout = (handle: ReturnType<typeof setTimeout>): void => {
    if (options.clearTimeout === undefined) {
      globalThis.clearTimeout(handle);
    } else {
      (0, options.clearTimeout)(handle);
    }
  };
  const config: StreamConfiguration = {
    issueTicket: options.issueTicket,
    createEventSource: options.createEventSource ?? browserEventSource,
    clock: options.clock ?? Date.now,
    maxEvents: options.maxEvents ?? DEFAULT_MAX_EVENTS,
    baseRetryMs: options.baseRetryMs ?? DEFAULT_BASE_RETRY_MS,
    maxRetryMs: options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS,
    batchWindowMs:
      options.batchWindowMs ??
      (options.createEventSource === undefined
        ? DEFAULT_BROWSER_BATCH_WINDOW_MS
        : 0),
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
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingEvents: StreamEvent[] = [];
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

  const clearFlush = (): void => {
    if (flushTimer !== undefined) {
      cancelTimeout(flushTimer);
      flushTimer = undefined;
    }
  };

  const resetPending = (): void => {
    clearFlush();
    pendingEvents = [];
  };

  const flushPendingEvents = (notify = true): number | null => {
    if (pendingEvents.length === 0) {
      clearFlush();
      return null;
    }
    const batch = pendingEvents;
    const firstAt = batch[0]!.at;
    const lastAt = batch.at(-1)!.at;
    resetPending();
    const combined =
      batch.length >= config.maxEvents
        ? batch.slice(batch.length - config.maxEvents)
        : events.length + batch.length > config.maxEvents
          ? [
              ...events.slice(events.length + batch.length - config.maxEvents),
              ...batch,
            ]
          : [...events, ...batch];
    events = combined;
    if (notify) {
      publish({
        status: "open",
        events,
        lastEventId,
        connectedAt: snapshot.connectedAt ?? firstAt,
        lastEventAt: lastAt,
        lastError: null,
      });
    }
    return lastAt;
  };

  const clearRetry = (): void => {
    if (retryTimer !== undefined) {
      cancelTimeout(retryTimer);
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
    const flushedAt = flushPendingEvents(false);
    retryAttempt += 1;
    const delay = Math.min(
      config.baseRetryMs * 2 ** Math.min(retryAttempt - 1, 16),
      config.maxRetryMs
    );
    publish({
      status: "reconnecting",
      events,
      lastEventId,
      ...(flushedAt === null ? {} : { lastEventAt: flushedAt }),
      lastError: reason,
    });
    retryTimer = scheduleTimeout(() => {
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
    if (eventId > 0) {
      // A lower id than previously seen means a restarted hub; resume from the
      // new epoch so the next reconnect can replay the new hub's history.
      lastEventId = eventId;
    }
    if (config.batchWindowMs > 0) {
      pendingEvents.push(event);
      if (pendingEvents.length > config.maxEvents * 2) {
        pendingEvents = pendingEvents.slice(
          pendingEvents.length - config.maxEvents
        );
      }
      if (flushTimer === undefined) {
        flushTimer = scheduleTimeout(() => {
          flushTimer = undefined;
          if (currentGeneration !== generation) {
            return;
          }
          flushPendingEvents(true);
        }, config.batchWindowMs);
      }
      return;
    }
    const next = [...events, event];
    events =
      next.length > config.maxEvents
        ? next.slice(next.length - config.maxEvents)
        : next;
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
    flushPendingEvents(false);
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
      events,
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
      resetPending();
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
      resetPending();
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

/**
 * Bounded event hub for the SSE projection (F4-T4).
 *
 * Events are facts projected from SessionObserver, operation records and
 * lifecycle actions. The hub never originates gameplay facts and never
 * decides anything. Each Session (and the deployment-global scope) keeps a
 * ring buffer; a client that fell behind receives a `gap` notice and can fall
 * back to REST.
 */

/** Internal sentinel; Session keys cannot contain ':', so this cannot collide. */
export const GLOBAL_STREAM = "deployment:global";

export type ControlEventType =
  | "session.state"
  | "run.started"
  | "run.finished"
  | "model.call"
  | "model.output"
  | "context.built"
  | "tool.batch"
  | "execution.progress"
  | "execution.result"
  | "event.decision"
  | "world.ingest"
  | "driver.tick"
  | "package.lifecycle"
  | "gate.state"
  | "adapter.health"
  | "skill.lifecycle"
  | "agent.thought"
  | "session.supervision"
  | "evaluation.updated"
  | "gap";

export interface ControlEvent {
  readonly id: number;
  readonly type: ControlEventType;
  readonly sessionKey?: string;
  readonly at: number;
  readonly data: unknown;
}

export interface EventHubSubscriber {
  readonly sessions: readonly string[];
  readonly since?: number;
  readonly onEvent: (event: ControlEvent) => void;
  readonly onGap?: (since: number) => void;
}

export interface EventHub {
  publish(
    type: ControlEventType,
    data: unknown,
    options?: { readonly sessionKey?: string; readonly at?: number }
  ): ControlEvent;
  subscribe(subscriber: EventHubSubscriber): () => void;
  /** Retained events for inspection/tests. */
  history(options?: { readonly sessionKey?: string }): readonly ControlEvent[];
  /** Cumulative published event count. */
  publishedCount(): number;
  /** Highest published event id (0 before the first event). */
  lastId(): number;
}

export interface EventHubOptions {
  readonly bufferSize?: number;
  readonly clock?: () => number;
  readonly maxScopes?: number;
}

const DEFAULT_BUFFER = 2_000;
const DEFAULT_MAX_SCOPES = 1_000;

export function createEventHub(options: EventHubOptions = {}): EventHub {
  const bufferSize = options.bufferSize ?? DEFAULT_BUFFER;
  const maxScopes = options.maxScopes ?? DEFAULT_MAX_SCOPES;
  const clock = options.clock ?? Date.now;
  const buffers = new Map<string, ControlEvent[]>();
  const trimmedScopes = new Set<string>();
  const evictedScopes = new Set<string>();
  const listeners = new Set<{
    readonly sessions: ReadonlySet<string>;
    readonly onEvent: (event: ControlEvent) => void;
  }>();
  let nextId = 1;
  let total = 0;

  const scopeFor = (sessionKey: string | undefined): string =>
    sessionKey === undefined ? GLOBAL_STREAM : `session:${sessionKey}`;

  const retains = (
    event: ControlEvent,
    sessions: ReadonlySet<string>
  ): boolean =>
    event.sessionKey === undefined
      ? sessions.has(GLOBAL_STREAM)
      : sessions.has(event.sessionKey);

  return {
    publish(type, data, publishOptions = {}) {
      const event: ControlEvent = {
        id: nextId,
        type,
        ...(publishOptions.sessionKey === undefined
          ? {}
          : { sessionKey: publishOptions.sessionKey }),
        at: publishOptions.at ?? clock(),
        data,
      };
      nextId += 1;
      total += 1;
      const scope = scopeFor(publishOptions.sessionKey);
      let buffer = buffers.get(scope);
      if (buffer === undefined) {
        if (buffers.size >= maxScopes) {
          const oldest = buffers.keys().next();
          if (oldest.done !== true) {
            buffers.delete(oldest.value);
            evictedScopes.add(oldest.value);
          }
        }
        buffer = [];
        buffers.set(scope, buffer);
      }
      buffer.push(event);
      if (buffer.length > bufferSize) {
        buffer.splice(0, buffer.length - bufferSize);
        trimmedScopes.add(scope);
      }
      for (const listener of listeners) {
        if (retains(event, listener.sessions)) {
          try {
            listener.onEvent(event);
          } catch {
            // An observer must not break the publishing Session.
          }
        }
      }
      return event;
    },
    subscribe(subscriber) {
      const sessions = new Set<string>([
        GLOBAL_STREAM,
        ...subscriber.sessions,
      ]);
      if (subscriber.since !== undefined) {
        const retained = new Map<number, ControlEvent>();
        let lost = false;
        for (const sessionKey of sessions) {
          const scope = scopeFor(
            sessionKey === GLOBAL_STREAM ? undefined : sessionKey
          );
          const buffer = buffers.get(scope);
          if (buffer === undefined || buffer.length === 0) {
            if (
              buffer === undefined &&
              evictedScopes.has(scope) &&
              subscriber.since > 0
            ) {
              lost = true;
            }
            continue;
          }
          if (
            trimmedScopes.has(scope) &&
            subscriber.since < buffer[0]!.id
          ) {
            lost = true;
          }
          for (const event of buffer) {
            if (event.id > subscriber.since) {
              retained.set(event.id, event);
            }
          }
        }
        if (lost) {
          subscriber.onGap?.(subscriber.since);
        }
        [...retained.values()]
          .sort((left, right) => left.id - right.id)
          .forEach((event) => subscriber.onEvent(event));
      }
      const listener = {
        sessions,
        onEvent: subscriber.onEvent,
      };
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    history(historyOptions = {}) {
      const scope = scopeFor(historyOptions.sessionKey);
      return [...(buffers.get(scope) ?? [])];
    },
    publishedCount() {
      return total;
    },
    lastId() {
      return nextId - 1;
    },
  };
}

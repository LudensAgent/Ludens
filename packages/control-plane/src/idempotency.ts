/**
 * Bounded in-memory Idempotency-Key store.
 *
 * A key reserves its request while the handler runs. A completed request is
 * replayed for the same fingerprint; a different fingerprint is a conflict.
 * Concurrent duplicates are reported as in-flight rather than as a conflict.
 * Replays survive only for this process lifetime; the domain operations these
 * routes cover are themselves idempotent (the F2 install saga resumes from its
 * step log), so a restart does not silently repeat an operation with different
 * inputs. Responses with a 5xx status are aborted instead of stored, so a
 * transient failure can be retried with the same key.
 *
 * Eviction only removes completed entries. Dropping an in-flight reservation
 * would let a duplicate request re-execute, so the bound may be exceeded
 * temporarily by the number of concurrent requests.
 */

export interface IdempotentResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export type IdempotencyBegin =
  | { readonly kind: "new" }
  | { readonly kind: "replay"; readonly response: IdempotentResponse }
  | { readonly kind: "in_flight" }
  | { readonly kind: "conflict" };

export interface IdempotencyStore {
  /** Reserves the key for this request or reports a replay/in-flight/conflict. */
  begin(key: string, fingerprint: string): IdempotencyBegin;
  /** Stores the first response. Later completion calls are ignored. */
  complete(key: string, fingerprint: string, response: IdempotentResponse): void;
  /** Releases a reservation whose handler failed transiently. */
  abort(key: string, fingerprint: string): void;
}

interface Entry {
  readonly fingerprint: string;
  response?: IdempotentResponse;
  readonly expiresAt: number;
}

export interface IdempotencyStoreOptions {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly clock?: () => number;
}

export function createIdempotencyStore(
  options: IdempotencyStoreOptions
): IdempotencyStore {
  const clock = options.clock ?? Date.now;
  const entries = new Map<string, Entry>();

  /** Expires completed entries only; an in-flight request still owns its key. */
  const prune = (now: number): void => {
    for (const [key, entry] of entries) {
      if (entry.response !== undefined && entry.expiresAt <= now) {
        entries.delete(key);
      }
    }
  };

  /** Evicts completed entries in insertion order; pending ones are kept. */
  const evictCompleted = (): void => {
    while (entries.size >= options.maxEntries) {
      const victim = [...entries].find(
        ([, entry]) => entry.response !== undefined
      );
      if (victim === undefined) {
        return;
      }
      entries.delete(victim[0]);
    }
  };

  return {
    begin(key, fingerprint) {
      const now = clock();
      prune(now);
      const existing = entries.get(key);
      if (existing === undefined) {
        evictCompleted();
        entries.set(key, {
          fingerprint,
          expiresAt: now + options.ttlMs,
        });
        return { kind: "new" };
      }
      if (existing.fingerprint !== fingerprint) {
        return { kind: "conflict" };
      }
      if (existing.response === undefined) {
        return { kind: "in_flight" };
      }
      // Refresh recency so a replayed key is not evicted before a live one.
      entries.delete(key);
      entries.set(key, existing);
      return { kind: "replay", response: existing.response };
    },
    complete(key, fingerprint, response) {
      const existing = entries.get(key);
      if (existing === undefined || existing.fingerprint !== fingerprint) {
        return;
      }
      if (existing.response !== undefined) {
        return;
      }
      entries.set(key, {
        fingerprint,
        response,
        expiresAt: clock() + options.ttlMs,
      });
    },
    abort(key, fingerprint) {
      const existing = entries.get(key);
      if (
        existing !== undefined &&
        existing.fingerprint === fingerprint &&
        existing.response === undefined
      ) {
        entries.delete(key);
      }
    },
  };
}

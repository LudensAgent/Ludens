import type {
  ContextRequirements,
  EventUrgency,
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
} from "@ludensagent/core/events/types.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";

export interface FakeEventSource {
  source: GameEventSource;
  emit(raw: unknown): Promise<void>;
  subscribeCount: number;
  unsubscribeCount: number;
  listenerCount(): number;
}

/**
 * In-memory Adapter source. `retainListener` models a Source that fails to
 * remove its listener on unsubscribe, so ingress must invalidate stale
 * listeners itself.
 */
export function createFakeEventSource(options?: {
  id?: string;
  retainListener?: boolean;
  /** Raw events delivered synchronously inside subscribe. */
  backlog?: unknown[];
  capabilities?: {
    sourceEpoch?: string;
    supportsReplay?: boolean;
  };
  replay?: (cursor: {
    sourceEpoch: string;
    sequence: number;
  }) => AsyncIterable<unknown>;
}): FakeEventSource {
  const id = options?.id ?? "fake-source";
  const retainListener = options?.retainListener ?? false;
  const backlog = options?.backlog ?? [];
  const listeners = new Set<
    (raw: unknown) => void | Promise<void>
  >();
  const state = {
    subscribeCount: 0,
    unsubscribeCount: 0,
  };

  return {
    source: {
      id,
      ...(options?.capabilities === undefined
        ? {}
        : { capabilities: options.capabilities }),
      async subscribe(listener) {
        state.subscribeCount += 1;
        listeners.add(listener);
        for (const raw of backlog) {
          await listener(raw);
        }
        return () => {
          state.unsubscribeCount += 1;
          if (!retainListener) {
            listeners.delete(listener);
          }
        };
      },
      ...(options?.replay === undefined
        ? {}
        : { replay: options.replay }),
    },
    async emit(raw) {
      for (const listener of [...listeners]) {
        await listener(raw);
      }
    },
    get subscribeCount() {
      return state.subscribeCount;
    },
    get unsubscribeCount() {
      return state.unsubscribeCount;
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function urgencyOf(value: unknown): EventUrgency {
  return value === "low" ||
    value === "normal" ||
    value === "high" ||
    value === "critical"
    ? value
    : "normal";
}

function fakeSignal(
  raw: unknown,
  binding: {
    sessionId: string;
    source: string;
    gameId: string;
  }
): GameSignal | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.id !== "string" || typeof raw.type !== "string") {
    return null;
  }
  return {
    id: raw.id,
    sessionId:
      typeof raw.sessionId === "string"
        ? raw.sessionId
        : binding.sessionId,
    gameId:
      typeof raw.gameId === "string" ? raw.gameId : binding.gameId,
    source:
      typeof raw.source === "string" ? raw.source : binding.source,
    category:
      typeof raw.category === "string" ? raw.category : "world",
    type: raw.type,
    urgency: urgencyOf(raw.urgency),
    summary:
      typeof raw.summary === "string"
        ? raw.summary
        : `event ${raw.id}`,
    timestamp:
      typeof raw.timestamp === "number" ? raw.timestamp : 1_000,
    payload: raw.payload,
    ...(typeof raw.sourceEpoch === "string"
      ? { sourceEpoch: raw.sourceEpoch }
      : {}),
    ...(typeof raw.sourceEventId === "string"
      ? { sourceEventId: raw.sourceEventId }
      : {}),
    ...(typeof raw.sequence === "number"
      ? { sequence: raw.sequence }
      : {}),
    ...(typeof raw.environmentBindingId === "string"
      ? { environmentBindingId: raw.environmentBindingId }
      : {}),
    ...(typeof raw.coalesceKey === "string"
      ? { coalesceKey: raw.coalesceKey }
      : {}),
    ...(isRecord(raw.contextRequirements)
      ? {
          contextRequirements:
            raw.contextRequirements as ContextRequirements,
        }
      : {}),
  };
}

/** Fake Normalizer bound to one Session and Adapter identity. */
export function createFakeNormalizer(binding: {
  sessionId: string;
  source?: string;
  gameId?: string;
}): GameEventNormalizer {
  const bound = {
    sessionId: binding.sessionId,
    source: binding.source ?? "fake-source",
    gameId: binding.gameId ?? "fake-game",
  };
  return {
    normalize(raw) {
      if (Array.isArray(raw)) {
        return raw
          .map((item) => fakeSignal(item, bound))
          .filter((signal): signal is GameSignal => signal !== null);
      }
      return fakeSignal(raw, bound);
    },
  };
}

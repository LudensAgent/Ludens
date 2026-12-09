import {
  cloneContextRequirements,
  mergeContextRequirements,
} from "@ludensagent/core/events/context-requirements.ts";
import { invalidEventInput } from "@ludensagent/core/events/errors.ts";
import type {
  EventEvidence,
  EventUrgency,
  MindEvent,
  PublishResult,
} from "@ludensagent/core/events/types.ts";
import {
  EVENT_LIMITS,
  validateMindEvent,
} from "@ludensagent/core/events/validation.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
} from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";

export interface EventQueue {
  enqueue(event: MindEvent): Promise<PublishResult>;

  /** Non-destructive read of the highest-priority events. */
  peekBatch(sessionId: SessionId, limit: number): Promise<MindEvent[]>;

  /** Removes only the given event ids. Unknown ids are ignored. */
  remove(sessionId: SessionId, eventIds: string[]): Promise<void>;

  /** Takes and removes events; callers must treat this as destructive. */
  drain(sessionId: SessionId, limit?: number): Promise<MindEvent[]>;

  size(sessionId: SessionId): Promise<number>;
}

export interface InMemoryEventQueueOptions {
  /** Bounded capacity per Session. Defaults to 256. */
  maxEventsPerSession?: number;

  /** Queue entry clock for `firstSeenAt`. Defaults to Date.now. */
  clock?: () => number;

  /** Opt in to folding unkeyed events with the same source, category and type. */
  coalesceUnkeyedByType?: {
    /** Highest eligible urgency. Defaults to "normal". */
    readonly maxUrgency?: "low" | "normal";
    /** Additional exclusions alongside execution, learning, user and system. */
    readonly excludeCategories?: readonly string[];
  };
}

type QueuedEvent = MindEvent & { firstSeenAt: number };

type CoalescedEvent = QueuedEvent & {
  coalescedEventIds: string[];
  coalesceCount: number;
};

const DEFAULT_MAX_EVENTS_PER_SESSION = 256;

const URGENCY_RANK: Record<EventUrgency, number> = {
  low: 0,
  normal: 1,
  high: 2,
  critical: 3,
};

function urgencyRank(urgency: EventUrgency): number {
  return URGENCY_RANK[urgency];
}

function readUnkeyedCoalescing(options: unknown) {
  if (options === undefined) {
    return undefined;
  }
  if (!isPlainObject(options)) {
    throw invalidEventInput("coalesceUnkeyedByType must be an object");
  }
  const { maxUrgency = "normal", excludeCategories = [] } = options;
  if (maxUrgency !== "low" && maxUrgency !== "normal") {
    throw invalidEventInput(
      "coalesceUnkeyedByType.maxUrgency must be low or normal"
    );
  }
  if (!Array.isArray(excludeCategories)) {
    throw invalidEventInput(
      "coalesceUnkeyedByType.excludeCategories must be an array"
    );
  }
  const excludedCategories = new Set(["execution", "learning", "user", "system"]);
  for (const category of excludeCategories) {
    if (!isNonEmptyString(category)) {
      throw invalidEventInput(
        "coalesceUnkeyedByType.excludeCategories entries must be non-empty strings"
      );
    }
    excludedCategories.add(category);
  }
  return { maxUrgencyRank: urgencyRank(maxUrgency), excludedCategories };
}

/** Lowest urgency first, then oldest entry, then smallest id. */
function compareForDrop(left: QueuedEvent, right: QueuedEvent): number {
  const rankDiff =
    urgencyRank(left.urgency) - urgencyRank(right.urgency);
  if (rankDiff !== 0) {
    return rankDiff;
  }
  const timeDiff = left.firstSeenAt - right.firstSeenAt;
  if (timeDiff !== 0) {
    return timeDiff;
  }
  // Event ids are unique within a Session partition.
  return left.id < right.id ? -1 : 1;
}

function compareEvents(left: QueuedEvent, right: QueuedEvent): number {
  const urgencyDiff =
    urgencyRank(right.urgency) - urgencyRank(left.urgency);
  return urgencyDiff !== 0
    ? urgencyDiff
    : compareForDrop(left, right);
}

function findDropCandidate(events: QueuedEvent[]): QueuedEvent {
  let candidate = events[0];
  for (const event of events.slice(1)) {
    if (compareForDrop(event, candidate) < 0) {
      candidate = event;
    }
  }
  return candidate;
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * The merged evidence follows the representative (incoming) event, so it can
 * never claim a stronger provenance than the summary it accompanies. When the
 * absorbed event had a different source, confidence becomes unknown to mark a
 * mixed batch; a missing confidence on either side also stays unknown.
 */
function mergeEvidence(
  existing: EventEvidence | undefined,
  incoming: EventEvidence | undefined
): EventEvidence | undefined {
  if (incoming === undefined) {
    return existing === undefined ? undefined : { ...existing };
  }
  if (existing === undefined) {
    return { ...incoming };
  }
  const confidence =
    existing.source === incoming.source &&
    existing.confidence !== undefined &&
    incoming.confidence !== undefined
      ? Math.min(existing.confidence, incoming.confidence)
      : undefined;
  const observedAt =
    existing.observedAt === undefined
      ? incoming.observedAt
      : incoming.observedAt === undefined
        ? existing.observedAt
        : Math.max(existing.observedAt, incoming.observedAt);

  return {
    source: incoming.source,
    ...(confidence === undefined ? {} : { confidence }),
    ...(observedAt === undefined ? {} : { observedAt }),
  };
}

/**
 * The incoming event becomes the representative, so its id, time, summary and
 * hints win. `firstSeenAt` keeps the earliest queue entry, urgency keeps the
 * highest level, and the absorbed ids stay in `coalescedEventIds`.
 */
function mergeEvents(
  existing: QueuedEvent,
  incoming: QueuedEvent
): CoalescedEvent {
  const history = dedupe([
    existing.id,
    ...(existing.coalescedEventIds ?? []),
    ...(incoming.coalescedEventIds ?? []),
  ])
    .filter((id) => id !== incoming.id)
    .slice(0, EVENT_LIMITS.maxCoalescedEventIds);
  const contextRequirements = mergeContextRequirements(
    existing.contextRequirements,
    incoming.contextRequirements
  );
  const evidence = mergeEvidence(existing.evidence, incoming.evidence);

  return {
    ...incoming,
    firstSeenAt: Math.min(
      existing.firstSeenAt,
      incoming.firstSeenAt
    ),
    urgency:
      urgencyRank(incoming.urgency) >= urgencyRank(existing.urgency)
        ? incoming.urgency
        : existing.urgency,
    ...(evidence === undefined ? {} : { evidence }),
    ...(contextRequirements === undefined ? {} : { contextRequirements }),
    coalescedEventIds: history,
    coalesceCount:
      (existing.coalesceCount ?? 1) + (incoming.coalesceCount ?? 1),
  };
}

function copyEvent(event: QueuedEvent): MindEvent {
  return {
    ...event,
    payload: structuredClone(event.payload),
    ...(event.evidence === undefined
      ? {}
      : { evidence: { ...event.evidence } }),
    ...(event.contextRequirements === undefined
      ? {}
      : {
          contextRequirements: cloneContextRequirements(
            event.contextRequirements
          ),
        }),
    ...(event.coalescedEventIds === undefined
      ? {}
      : { coalescedEventIds: [...event.coalescedEventIds] }),
  };
}

function assertLimit(limit: number): void {
  if (!isPositiveInteger(limit)) {
    throw invalidEventInput("event batch limit must be a positive integer");
  }
}

/**
 * Queue-produced bookkeeping is self-consistent: below the history cap, the
 * representative plus absorbed history equals `coalesceCount`; once
 * `coalescedEventIds` is capped at `maxCoalescedEventIds`, `coalesceCount`
 * must still be at least `coalescedEventIds.length + 1`.
 */
function assertBookkeeping(event: MindEvent): void {
  const history = event.coalescedEventIds ?? [];
  const count = event.coalesceCount ?? 1;
  if (history.includes(event.id)) {
    throw invalidEventInput(
      "coalescedEventIds must not include the representative id"
    );
  }
  const atCap = history.length === EVENT_LIMITS.maxCoalescedEventIds;
  if (atCap ? count < history.length + 1 : count !== history.length + 1) {
    throw invalidEventInput(
      atCap
        ? "coalesceCount must be at least coalescedEventIds length plus one when history is capped"
        : "coalesceCount must equal coalescedEventIds length plus one"
    );
  }
}

function isKnownEventId(
  events: QueuedEvent[],
  eventId: string
): boolean {
  return events.some(
    (existing) =>
      existing.id === eventId ||
      existing.coalescedEventIds?.includes(eventId) === true
  );
}

/**
 * Per-Session bounded in-memory queue. It performs deterministic id dedupe,
 * coalescing and priority ordering; it never wakes the Agent, appends
 * Observations, or interprets game semantics.
 */
export function createInMemoryEventQueue(
  options?: InMemoryEventQueueOptions
): EventQueue {
  const maxEventsPerSession =
    options?.maxEventsPerSession ?? DEFAULT_MAX_EVENTS_PER_SESSION;
  if (!isPositiveInteger(maxEventsPerSession)) {
    throw invalidEventInput(
      "maxEventsPerSession must be a positive integer"
    );
  }
  const clock = options?.clock ?? Date.now;
  const unkeyed = readUnkeyedCoalescing(options?.coalesceUnkeyedByType);
  const partitions = new Map<SessionId, QueuedEvent[]>();

  const canCoalesce = (event: MindEvent): boolean =>
    event.coalesceKey !== undefined ||
    (unkeyed !== undefined &&
      urgencyRank(event.urgency) <= unkeyed.maxUrgencyRank &&
      !unkeyed.excludedCategories.has(event.category));

  const enqueue = async (event: MindEvent): Promise<PublishResult> => {
    const validated = validateMindEvent(event);
    assertBookkeeping(validated);
    const sessionId = validated.sessionId;
    const events = partitions.get(sessionId) ?? [];

    if (isKnownEventId(events, validated.id)) {
      return {
        eventId: validated.id,
        accepted: false,
        duplicate: true,
        queueSize: events.length,
      };
    }
    if (
      validated.coalescedEventIds?.some((id) =>
        isKnownEventId(events, id)
      ) === true
    ) {
      throw invalidEventInput(
        "coalescedEventIds must not overlap queued events"
      );
    }

    const firstSeenAt = clock();
    if (!isNonNegativeInteger(firstSeenAt)) {
      throw invalidEventInput(
        "queue clock must return a non-negative finite integer"
      );
    }
    const pending: QueuedEvent = {
      ...validated,
      firstSeenAt,
      payload: structuredClone(validated.payload),
    };

    if (canCoalesce(validated)) {
      const index = events.findIndex(
        (existing) =>
          existing.coalesceKey === validated.coalesceKey &&
          existing.source === validated.source &&
          existing.category === validated.category &&
          existing.type === validated.type &&
          canCoalesce(existing)
      );
      if (index >= 0) {
        const merged = mergeEvents(events[index], pending);
        const next = [...events];
        next[index] = merged;
        partitions.set(sessionId, next);
        return {
          eventId: merged.id,
          accepted: true,
          duplicate: false,
          coalescedWith: events[index].id,
          coalescedEventIds: [...merged.coalescedEventIds],
          coalesceCount: merged.coalesceCount,
          queueSize: next.length,
        };
      }
    }

    if (events.length >= maxEventsPerSession) {
      const candidate = findDropCandidate(events);
      if (
        urgencyRank(validated.urgency) >
        urgencyRank(candidate.urgency)
      ) {
        const next = events.filter(
          (existing) => existing.id !== candidate.id
        );
        next.push(pending);
        partitions.set(sessionId, next);
        return {
          eventId: pending.id,
          accepted: true,
          duplicate: false,
          dropped: [
            candidate.id,
            ...(candidate.coalescedEventIds ?? []),
          ],
          queueSize: next.length,
        };
      }
      return {
        eventId: pending.id,
        accepted: false,
        duplicate: false,
        dropped: [pending.id],
        queueSize: events.length,
      };
    }

    const next = [...events, pending];
    partitions.set(sessionId, next);
    return {
      eventId: pending.id,
      accepted: true,
      duplicate: false,
      queueSize: next.length,
    };
  };

  const peekBatch = async (
    sessionId: SessionId,
    limit: number
  ): Promise<MindEvent[]> => {
    assertLimit(limit);
    const events = partitions.get(sessionId) ?? [];
    return [...events]
      .sort(compareEvents)
      .slice(0, limit)
      .map(copyEvent);
  };

  const remove = async (
    sessionId: SessionId,
    eventIds: string[]
  ): Promise<void> => {
    const events = partitions.get(sessionId);
    if (events === undefined) {
      return;
    }
    const removed = new Set(eventIds);
    const remaining = events.filter(
      (event) => !removed.has(event.id)
    );
    if (remaining.length === 0) {
      partitions.delete(sessionId);
    } else {
      partitions.set(sessionId, remaining);
    }
  };

  const drain = async (
    sessionId: SessionId,
    limit?: number
  ): Promise<MindEvent[]> => {
    if (limit !== undefined) {
      assertLimit(limit);
    }
    const events = partitions.get(sessionId);
    if (events === undefined) {
      return [];
    }
    const sorted = [...events].sort(compareEvents);
    const taken =
      limit === undefined ? sorted : sorted.slice(0, limit);
    const takenIds = new Set(taken.map((event) => event.id));
    const remaining = events.filter(
      (event) => !takenIds.has(event.id)
    );
    if (remaining.length === 0) {
      partitions.delete(sessionId);
    } else {
      partitions.set(sessionId, remaining);
    }
    return taken.map(copyEvent);
  };

  const size = async (sessionId: SessionId): Promise<number> => {
    return partitions.get(sessionId)?.length ?? 0;
  };

  return { enqueue, peekBatch, remove, drain, size };
}

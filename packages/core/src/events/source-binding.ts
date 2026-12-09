import { createEventIngress } from "@ludensagent/core/events/ingress.ts";
import type { EventIngress } from "@ludensagent/core/events/ingress.ts";
import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import type {
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
  PublishResult,
  SourceReplayCursor,
} from "@ludensagent/core/events/types.ts";
import { invalidEventInput } from "@ludensagent/core/events/errors.ts";
import { isPositiveInteger } from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";

export type SessionEventDiagnostic =
  | {
      readonly kind: "stale_session";
      readonly sourceId: string;
      readonly expected: SessionId;
      readonly actual: string;
    }
  | {
      readonly kind: "stale_binding";
      readonly sourceId: string;
      readonly expected: string;
      readonly actual: string;
    }
  | {
      readonly kind: "stale_epoch";
      readonly sourceId: string;
      readonly expected: string;
      readonly actual: string;
    }
  | {
      readonly kind: "stale_source";
      readonly expectedSourceId: string;
      readonly actualSourceId: string;
    }
  | {
      readonly kind: "identity_limited";
      readonly sourceId: string;
      readonly missing: readonly (
        | "sourceEpoch"
        | "sourceEventId"
        | "sequence"
      )[];
    }
  | {
      readonly kind: "duplicate_event";
      readonly sourceId: string;
      readonly sourceEpoch?: string;
      readonly sourceEventId: string;
    }
  | {
      readonly kind: "stale_sequence";
      readonly sourceId: string;
      readonly sourceEpoch?: string;
      readonly sequence: number;
      readonly lastSequence: number;
    }
  | {
      readonly kind: "sequence_gap";
      readonly sourceId: string;
      readonly sourceEpoch?: string;
      readonly expected: number;
      readonly received: number;
    }
  | {
      readonly kind: "queue_dropped";
      readonly sourceId: string;
      readonly eventIds: readonly string[];
    }
  | {
      readonly kind: "queue_coalesced";
      readonly sourceId: string;
      readonly eventIds: readonly string[];
      readonly coalesceCount: number;
    };

export interface SessionEventBindingOptions {
  readonly sessionId: SessionId;
  readonly source: GameEventSource;
  readonly normalizer: GameEventNormalizer;
  readonly publisher: Pick<EventManager, "publishSignal">;

  /** Trusted environment binding; mismatched facts are ignored. */
  readonly environmentBindingId?: string;

  /** Reports stale/duplicate/gap and queue diagnostics. */
  readonly onDiagnostic?: (diagnostic: SessionEventDiagnostic) => void;

  /** Upper bound for duplicate event-id tracking within one epoch. */
  readonly maxTrackedEventIds?: number;

  readonly onError?: (error: unknown, raw: unknown) => void;
}

export interface SessionEventRouteMetadata {
  readonly sessionId: SessionId;
  readonly sourceId: string;
  readonly sourceEpoch?: string;
  readonly environmentBindingId?: string;
  /** The source is borrowed; closing a Session must not close it. */
  readonly ownership: "borrowed-source";
}

export interface SessionEventBinding {
  start(): Promise<void>;
  stop(): Promise<void>;
  reconnect(): Promise<void>;
  dispose(): Promise<void>;
  isRunning(): boolean;
  currentEpoch(): string | undefined;
  routeMetadata(): SessionEventRouteMetadata;
  replay(cursor?: SourceReplayCursor): Promise<{
    replayed: number;
    unavailable: boolean;
    reason?: string;
  }>;
}

function boundedReport(
  result: PublishResult,
  sourceId: string,
  report: (diagnostic: SessionEventDiagnostic) => void,
): void {
  if (result.dropped !== undefined && result.dropped.length > 0) {
    report({
      kind: "queue_dropped",
      sourceId,
      eventIds: [...result.dropped],
    });
  }
  if (
    result.coalescedEventIds !== undefined &&
    result.coalescedEventIds.length > 0
  ) {
    report({
      kind: "queue_coalesced",
      sourceId,
      eventIds: [...result.coalescedEventIds],
      coalesceCount:
        result.coalesceCount ?? result.coalescedEventIds.length + 1,
    });
  }
}

/**
 * Trusted per-Session binding between one Adapter source and P5. It verifies
 * session and environment binding, keeps sourceEpoch/sourceEventId/sequence
 * identity separate from the ingress listener generation, reports gaps and
 * queue drops, and never creates a Run, chooses a Session, or starts a Skill.
 */
export function createSessionEventBinding(
  options: SessionEventBindingOptions,
): SessionEventBinding {
  const maxTracked = options.maxTrackedEventIds ?? 512;
  if (!isPositiveInteger(maxTracked)) {
    throw invalidEventInput(
      "maxTrackedEventIds must be a positive integer",
    );
  }
  const report = (diagnostic: SessionEventDiagnostic): void => {
    try {
      options.onDiagnostic?.(diagnostic);
    } catch {
      // Diagnostics must not break event ingress.
    }
  };

  let expectedEpoch: string | undefined;
  let lastSequence: number | undefined;
  let seenOrder: string[] = [];
  let seen = new Set<string>();

  const resetEpoch = (epoch: string | undefined): void => {
    expectedEpoch = epoch;
    lastSequence = undefined;
    seenOrder = [];
    seen = new Set();
  };

  const acceptSignal = (signal: GameSignal): boolean => {
    if (signal.source !== options.source.id) {
      report({
        kind: "stale_source",
        expectedSourceId: options.source.id,
        actualSourceId: signal.source,
      });
      return false;
    }
    const missingIdentity: (
      | "sourceEpoch"
      | "sourceEventId"
      | "sequence"
    )[] = [];
    if (signal.sourceEpoch === undefined) {
      missingIdentity.push("sourceEpoch");
    }
    if (signal.sourceEventId === undefined) {
      missingIdentity.push("sourceEventId");
    }
    if (signal.sequence === undefined) {
      missingIdentity.push("sequence");
    }
    if (missingIdentity.length > 0) {
      report({
        kind: "identity_limited",
        sourceId: options.source.id,
        missing: missingIdentity,
      });
    }
    if (signal.sessionId !== options.sessionId) {
      report({
        kind: "stale_session",
        sourceId: options.source.id,
        expected: options.sessionId,
        actual: signal.sessionId,
      });
      return false;
    }
    if (
      options.environmentBindingId !== undefined &&
      signal.environmentBindingId !== options.environmentBindingId
    ) {
      report({
        kind: "stale_binding",
        sourceId: options.source.id,
        expected: options.environmentBindingId,
        actual: signal.environmentBindingId ?? "(missing)",
      });
      return false;
    }
    const liveEpoch = options.source.capabilities?.sourceEpoch;
    if (liveEpoch !== undefined && liveEpoch !== expectedEpoch) {
      resetEpoch(liveEpoch);
    }
    if (signal.sourceEpoch !== undefined) {
      if (expectedEpoch === undefined) {
        expectedEpoch = signal.sourceEpoch;
      } else if (signal.sourceEpoch !== expectedEpoch) {
        report({
          kind: "stale_epoch",
          sourceId: options.source.id,
          expected: expectedEpoch,
          actual: signal.sourceEpoch,
        });
        return false;
      }
    }
    return true;
  };

  const trackingKey = (signal: GameSignal): string | undefined =>
    signal.sourceEventId !== undefined && expectedEpoch !== undefined
      ? `${expectedEpoch}\u0000${signal.environmentBindingId ?? ""}\u0000${signal.sourceEventId}`
      : undefined;

  const checkTracking = (signal: GameSignal): boolean => {
    const key = trackingKey(signal);
    if (key !== undefined && seen.has(key)) {
      report({
        kind: "duplicate_event",
        sourceId: options.source.id,
        sourceEpoch: expectedEpoch,
        sourceEventId: signal.sourceEventId!,
      });
      return false;
    }
    if (signal.sequence !== undefined && lastSequence !== undefined) {
      if (signal.sequence <= lastSequence) {
        report({
          kind: "stale_sequence",
          sourceId: options.source.id,
          sourceEpoch: expectedEpoch,
          sequence: signal.sequence,
          lastSequence,
        });
        return false;
      }
      if (signal.sequence > lastSequence + 1) {
        report({
          kind: "sequence_gap",
          sourceId: options.source.id,
          sourceEpoch: expectedEpoch,
          expected: lastSequence + 1,
          received: signal.sequence,
        });
      }
    }
    return true;
  };

  /**
   * Record identity only after the publisher accepts the fact. A publish
   * failure must not mark the source event as a duplicate.
   */
  const recordTracking = (signal: GameSignal): void => {
    const key = trackingKey(signal);
    if (key !== undefined) {
      seen.add(key);
      seenOrder.push(key);
      if (seenOrder.length > maxTracked) {
        const removed = seenOrder.shift();
        if (removed !== undefined) {
          seen.delete(removed);
        }
      }
    }
    if (signal.sequence !== undefined) {
      lastSequence = signal.sequence;
    }
  };

  const notPublished = (signal: GameSignal): PublishResult => ({
    eventId: signal.id,
    accepted: false,
    duplicate: false,
    queueSize: 0,
  });

  const deliverSignal = async (
    signal: GameSignal,
  ): Promise<{ result: PublishResult; delivered: boolean }> => {
    if (!checkTracking(signal)) {
      return { result: notPublished(signal), delivered: false };
    }
    const result = await options.publisher.publishSignal(signal);
    boundedReport(result, options.source.id, report);
    // A queue-dropped (accepted:false, duplicate:false) fact was not stored;
    // a source retry must remain deliverable.
    if (result.accepted || result.duplicate) {
      recordTracking(signal);
    }
    return { result, delivered: result.accepted };
  };

  const filteringNormalizer: GameEventNormalizer = {
    normalize(raw) {
      const normalized = options.normalizer.normalize(raw);
      if (normalized === null) {
        return null;
      }
      const signals = Array.isArray(normalized) ? normalized : [normalized];
      const accepted = signals.filter(acceptSignal);
      if (accepted.length === 0) {
        return null;
      }
      return Array.isArray(normalized) ? accepted : accepted[0]!;
    },
  };

  const reportingPublisher: Pick<EventManager, "publishSignal"> = {
    async publishSignal(signal) {
      return (await deliverSignal(signal)).result;
    },
  };

  const wrappedSource: GameEventSource = {
    id: options.source.id,
    ...(options.source.capabilities === undefined
      ? {}
      : { capabilities: options.source.capabilities }),
    async subscribe(listener) {
      resetEpoch(options.source.capabilities?.sourceEpoch);
      return options.source.subscribe(listener);
    },
    ...(options.source.replay === undefined
      ? {}
      : { replay: options.source.replay.bind(options.source) }),
  };

  const ingress: EventIngress = createEventIngress({
    source: wrappedSource,
    normalizer: filteringNormalizer,
    publisher: reportingPublisher,
    ...(options.onError === undefined
      ? {}
      : { onError: options.onError }),
  });

  let disposed = false;

  return {
    async start() {
      if (disposed) {
        throw invalidEventInput("event binding is disposed");
      }
      await ingress.start();
    },
    stop: () => ingress.stop(),
    async reconnect() {
      if (disposed) {
        throw invalidEventInput("event binding is disposed");
      }
      await ingress.reconnect();
    },
    async dispose() {
      disposed = true;
      await ingress.dispose();
    },
    isRunning: () => ingress.isRunning(),
    currentEpoch: () => expectedEpoch,
    routeMetadata: () => ({
      sessionId: options.sessionId,
      sourceId: options.source.id,
      ...(expectedEpoch === undefined
        ? {}
        : { sourceEpoch: expectedEpoch }),
      ...(options.environmentBindingId === undefined
        ? {}
        : {
            environmentBindingId: options.environmentBindingId,
          }),
      ownership: "borrowed-source",
    }),
    async replay(cursor) {
      if (disposed) {
        return {
          replayed: 0,
          unavailable: true,
          reason: "the event binding is disposed",
        };
      }
      if (ingress.isRunning()) {
        return {
          replayed: 0,
          unavailable: true,
          reason: "stop the live subscription before replay",
        };
      }
      if (options.source.capabilities?.supportsReplay === false) {
        return {
          replayed: 0,
          unavailable: true,
          reason: "the source declares that replay is unsupported",
        };
      }
      if (options.source.replay === undefined) {
        return {
          replayed: 0,
          unavailable: true,
          reason: "the source does not support replay",
        };
      }
      if (cursor === undefined) {
        return {
          replayed: 0,
          unavailable: true,
          reason: "a replay cursor is required",
        };
      }
      const liveEpoch = options.source.capabilities?.sourceEpoch;
      if (liveEpoch !== undefined) {
        if (liveEpoch !== cursor.sourceEpoch) {
          return {
            replayed: 0,
            unavailable: true,
            reason: "the requested source epoch is no longer active",
          };
        }
        if (liveEpoch !== expectedEpoch) {
          resetEpoch(liveEpoch);
        }
      } else if (
        expectedEpoch !== undefined &&
        expectedEpoch !== cursor.sourceEpoch
      ) {
        return {
          replayed: 0,
          unavailable: true,
          reason: "the requested cursor epoch is not the active epoch",
        };
      }
      expectedEpoch = cursor.sourceEpoch;
      lastSequence =
        cursor.sequence > 0 ? cursor.sequence - 1 : undefined;
      let replayed = 0;
      for await (const raw of options.source.replay(cursor)) {
        const replayEpoch = options.source.capabilities?.sourceEpoch;
        if (replayEpoch !== undefined && replayEpoch !== cursor.sourceEpoch) {
          break;
        }
        const normalized = options.normalizer.normalize(raw);
        if (normalized === null) {
          continue;
        }
        const signals = Array.isArray(normalized) ? normalized : [normalized];
        for (const signal of signals) {
          if (!acceptSignal(signal)) {
            continue;
          }
          try {
            const result = await deliverSignal(signal);
            if (result.delivered && !result.result.duplicate) {
              replayed += 1;
            }
          } catch (error) {
            try {
              options.onError?.(error, raw);
            } catch {
              // A replay error observer must not break replay.
            }
          }
        }
      }
      return { replayed, unavailable: false };
    },
  };
}

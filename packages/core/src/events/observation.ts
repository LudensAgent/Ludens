import { invalidEventInput } from "@ludens/core/events/errors.ts";
import type {
  EventDecision,
  EventEvidence,
  MindEvent,
} from "@ludens/core/events/types.ts";
import { isNonNegativeInteger } from "@ludens/core/protocol/guards.ts";
import type { MessageId } from "@ludens/core/protocol/ids.ts";
import type { MindMessage } from "@ludens/core/protocol/message.ts";
import type { SessionId } from "@ludens/core/session/types.ts";

export interface ObservationBuildInput {
  sessionId: SessionId;
  events: MindEvent[];
  decision: EventDecision;
  now: number;
  generateMessageId: (event: MindEvent) => MessageId;
}

export interface ObservationBuilder {
  build(input: ObservationBuildInput): MindMessage[];
}

function evidenceLabel(evidence: EventEvidence | undefined): string {
  if (evidence === undefined) {
    return "unspecified";
  }
  return evidence.source === "inference"
    ? "[inference]"
    : evidence.source;
}

const LINE_BREAK_CODES: ReadonlySet<number> = new Set([
  0x0a,
  0x0d,
  0x85,
  0x2028,
  0x2029,
]);

/**
 * Keeps each field on exactly one line so Adapter text cannot forge another
 * provenance line. This is structural escaping, not semantic filtering.
 */
function singleLine(value: string): string {
  let result = "";
  for (const char of value) {
    result += LINE_BREAK_CODES.has(char.charCodeAt(0))
      ? " "
      : char;
  }
  return result;
}

function buildMessage(
  event: MindEvent,
  input: ObservationBuildInput
): MindMessage {
  const coalesced = (event.coalesceCount ?? 1) > 1
    ? ` | coalesced: ${event.coalesceCount}`
    : "";
  const content = [
    "[Event observation]",
    `source: ${singleLine(event.source)} | game: ${singleLine(event.gameId ?? "unknown")} | category: ${singleLine(event.category)} | type: ${singleLine(event.type)} | urgency: ${event.urgency} | event_time: ${event.createdAt}${coalesced}`,
    `summary: ${singleLine(event.summary)}`,
    `evidence: ${evidenceLabel(event.evidence)}`,
  ].join("\n");

  return {
    id: input.generateMessageId(event),
    role: "user",
    content,
    createdAt: input.now,
    metadata: {
      sessionId: input.sessionId,
      source: "event",
      synthetic: true,
      kind: "runtime_notice",
      /** Representative id plus history, deduplicated without loss. */
      contextRefs: [
        ...new Set([
          event.id,
          ...(event.coalescedEventIds ?? []),
        ]),
      ],
    },
  };
}

/**
 * Builds synthetic runtime notices from the events that actually participated
 * in a wake decision. Passive or deferred decisions and events outside
 * `decision.eventIds` produce no message. One compact message per event
 * preserves deterministic per-event observation IDs for idempotent append
 * recovery. The Adapter summary is the only factual text; the diagnostic
 * payload is never read.
 */
export function createObservationBuilder(): ObservationBuilder {
  return {
    build(input) {
      if (typeof input.sessionId !== "string" || input.sessionId.length === 0) {
        throw invalidEventInput(
          "observation sessionId must be a non-empty string"
        );
      }
      if (!isNonNegativeInteger(input.now)) {
        throw invalidEventInput(
          "observation now must be a non-negative finite integer"
        );
      }
      if (
        !input.decision.wakeup ||
        input.decision.deferred ||
        input.decision.handling === "passive"
      ) {
        return [];
      }

      const eventsById = new Map(
        input.events.map((event) => [event.id, event])
      );
      return input.decision.eventIds.map((eventId) => {
        const event = eventsById.get(eventId);
        if (event === undefined) {
          throw invalidEventInput(
            "decision eventId is missing from the observation batch",
            { eventId }
          );
        }
        if (event.sessionId !== input.sessionId) {
          throw invalidEventInput(
            "observation event sessionId does not match the session",
            { eventId, sessionId: event.sessionId }
          );
        }
        return buildMessage(event, input);
      });
    },
  };
}

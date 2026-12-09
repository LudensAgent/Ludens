import { invalidEventInput } from "@ludensagent/core/events/errors.ts";
import type {
  EventDecision,
  EventEvidence,
  MindEvent,
} from "@ludensagent/core/events/types.ts";
import { isNonNegativeInteger, isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { MessageId } from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";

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
  const ageSeconds = Math.floor((input.now - event.createdAt) / 1000);
  const age = ageSeconds >= 5
    ? ` | age: ${ageSeconds}s ago${ageSeconds >= 30 ? " (delayed)" : ""}`
    : "";
  const fields: string[] = [];
  let remaining = 160 - "payload={}".length;
  if (isRecord(event.payload)) {
    for (const [key, value] of Object.entries(event.payload)) {
      if (!/^[\w-]{1,48}$/.test(key) || /secret|password|credential|token|authorization|cookie|api[_-]?key|private[_-]?key/i.test(key)) continue;
      if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
      const scalar = typeof value === "string"
        ? singleLine(value.length <= 40 ? value : value.slice(0, 39).replace(/[\uD800-\uDBFF]$/, "") + "…")
        : value;
      const pair = `${JSON.stringify(key)}:${JSON.stringify(scalar)}`;
      const size = pair.length + (fields.length ? 1 : 0);
      if (size > remaining) continue;
      fields.push(pair);
      remaining -= size;
    }
  }
  const content = [
    "[Event observation]",
    `source: ${singleLine(event.source)} | game: ${singleLine(event.gameId ?? "unknown")} | category: ${singleLine(event.category)} | type: ${singleLine(event.type)} | urgency: ${event.urgency} | event_time: ${event.createdAt}${coalesced}${age}`,
    `summary: ${singleLine(event.summary)}${fields.length ? ` | payload={${fields.join(",")}}` : ""}`,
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
 * recovery. A bounded scalar preview exposes event fields for declarative bindings.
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

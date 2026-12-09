import type { MindEvent } from "@ludensagent/core/events/types.ts";
import { validateGameSignal } from "@ludensagent/core/events/validation.ts";

/**
 * Maps validated Adapter output to the runtime event shape. This is an ingress
 * boundary, so the input is validated here. It does not parse game semantics,
 * infer facts from the payload, judge timestamp reliability, or set queue
 * state (`firstSeenAt` belongs to the Queue).
 */
export function normalizeGameSignal(input: unknown): MindEvent {
  const validated = validateGameSignal(input);

  return {
    id: validated.id,
    sessionId: validated.sessionId,
    source: validated.source,
    gameId: validated.gameId,
    category: validated.category,
    type: validated.type,
    urgency: validated.urgency,
    summary: validated.summary,
    payload: validated.payload,
    ...(validated.sourceEpoch === undefined
      ? {}
      : { sourceEpoch: validated.sourceEpoch }),
    ...(validated.sourceEventId === undefined
      ? {}
      : { sourceEventId: validated.sourceEventId }),
    ...(validated.sequence === undefined
      ? {}
      : { sequence: validated.sequence }),
    ...(validated.environmentBindingId === undefined
      ? {}
      : { environmentBindingId: validated.environmentBindingId }),
    createdAt: validated.timestamp,
    ...(validated.handlingHint === undefined
      ? {}
      : { handlingHint: validated.handlingHint }),
    ...(validated.evidence === undefined
      ? {}
      : { evidence: validated.evidence }),
    ...(validated.contextRequirements === undefined
      ? {}
      : { contextRequirements: validated.contextRequirements }),
    ...(validated.coalesceKey === undefined
      ? {}
      : { coalesceKey: validated.coalesceKey }),
  };
}

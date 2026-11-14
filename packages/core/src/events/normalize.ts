import type { MindEvent } from "@ludens/core/events/types.ts";
import { validateGameSignal } from "@ludens/core/events/validation.ts";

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

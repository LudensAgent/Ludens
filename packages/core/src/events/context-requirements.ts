import type {
  ContextRetrievalPlan,
  ContextRetrievalSource,
} from "@ludensagent/core/context/types.ts";
import { invalidEventInput } from "@ludensagent/core/events/errors.ts";
import type { ContextRequirements } from "@ludensagent/core/events/types.ts";
import { CONTEXT_REQUIREMENT_FIELDS } from "@ludensagent/core/events/validation.ts";
import { isPositiveInteger } from "@ludensagent/core/protocol/guards.ts";

export const MAX_CONTEXT_QUERY_LENGTH = 512;

const REQUIREMENT_SOURCES: Record<
  (typeof CONTEXT_REQUIREMENT_FIELDS)[number],
  ContextRetrievalSource
> = {
  worldState: "worldState",
  memory: "memory",
  knowledge: "knowledge",
  cognitive: "cognitive",
  capabilities: "capability",
  transcript: "transcript",
};

export interface ContextRetrievalPlanOptions {
  /** Bounded short query built by the caller from event metadata. */
  query?: string;
  limit?: number;
}

export function cloneContextRequirements(
  requirements: ContextRequirements
): ContextRequirements {
  const result: ContextRequirements = {};
  for (const field of CONTEXT_REQUIREMENT_FIELDS) {
    const items = requirements[field];
    if (items !== undefined) {
      result[field] = [...items];
    }
  }
  return result;
}

export function mergeContextRequirements(
  existing: ContextRequirements | undefined,
  incoming: ContextRequirements | undefined
): ContextRequirements | undefined {
  if (existing === undefined) {
    return incoming === undefined
      ? undefined
      : cloneContextRequirements(incoming);
  }
  if (incoming === undefined) {
    return cloneContextRequirements(existing);
  }

  const result: ContextRequirements = {};
  for (const field of CONTEXT_REQUIREMENT_FIELDS) {
    const items = [
      ...new Set([
        ...(existing[field] ?? []),
        ...(incoming[field] ?? []),
      ]),
    ];
    if (items.length > 0) {
      result[field] = items;
    }
  }
  return result;
}

function readQuery(query: string): string {
  if (query.length === 0) {
    throw invalidEventInput(
      "context retrieval query must be a non-empty string"
    );
  }
  if (query.length > MAX_CONTEXT_QUERY_LENGTH) {
    throw invalidEventInput(
      `context retrieval query must be at most ${MAX_CONTEXT_QUERY_LENGTH} characters`
    );
  }
  return query;
}

function readLimit(limit: number): number {
  if (!isPositiveInteger(limit)) {
    throw invalidEventInput(
      "context retrieval limit must be a positive integer"
    );
  }
  return limit;
}

/**
 * Maps Adapter retrieval hints to a P3 plan. Requirements stay hints: this
 * never sets `requiredSources`, and an absent or empty requirement yields no
 * plan. P3 still decides whether and how much to retrieve.
 */
export function toContextRetrievalPlan(
  requirements: ContextRequirements | undefined,
  options?: ContextRetrievalPlanOptions
): ContextRetrievalPlan | undefined {
  const query =
    options?.query === undefined ? undefined : readQuery(options.query);
  const limit =
    options?.limit === undefined ? undefined : readLimit(options.limit);

  const sources: ContextRetrievalSource[] = [];
  if (requirements !== undefined) {
    for (const field of CONTEXT_REQUIREMENT_FIELDS) {
      const items = requirements[field];
      if (items !== undefined && items.length > 0) {
        sources.push(REQUIREMENT_SOURCES[field]);
      }
    }
  }

  if (sources.length === 0) {
    return undefined;
  }

  return {
    sources,
    ...(query === undefined ? {} : { query }),
    ...(limit === undefined ? {} : { limit }),
  };
}

/**
 * Current-state projection over active World Model assertions.
 *
 * This is a bounded cognitive projection, not an authoritative world mirror.
 * Freshness policy is evaluated by the query layer; the stored projection uses
 * `unknown` freshness so a later policy cannot be mistaken for source truth.
 */

import type {
  EvidenceRef,
  Freshness,
} from "@ludensagent/cognitive-resources/contracts";
import {
  canonicalJson,
  canonicalWorldPropertyValue,
  worldPropertyKeyText,
  type WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";
import type {
  WorldFactAddress,
  WorldProjectionRecord,
  WorldStoredObservation,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  WORLD_BATCH_LIMITS,
  type WorldAssertionObservation,
  type WorldFactOrigin,
  type WorldObservationInput,
} from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldChangeKind,
  WorldFactAssertionRef,
  WorldKnowledgeState,
} from "@ludensagent/cognitive-resources/world/state";
import { worldSubjectId } from "@ludensagent/cognitive-resources/world/identity";

export type WorldProjectionCause =
  | "assertion"
  | "supersede"
  | "retraction";

const STORED_FRESHNESS: Freshness = { status: "unknown" };

type AssertionRecord = WorldStoredObservation & {
  readonly observation: WorldAssertionObservation;
};

function isAssertionRecord(
  record: WorldStoredObservation,
): record is AssertionRecord {
  return record.observation.kind === "assertion";
}

export function worldObservationSourceKey(
  observation: WorldObservationInput,
): string {
  return observation.source.sourceId ?? "anonymous";
}

/**
 * Deterministic same-source/fallback ordering. Cross-source ordering is never
 * invented, and `observedAt` is never compared to `assertedAt`; when source
 * time dimensions differ, the World Model's receive order is the fallback.
 */
export function compareWorldObservationOrder(
  left: WorldObservationInput,
  right: WorldObservationInput,
): number {
  const leftSequence = left.sourceSequence;
  const rightSequence = right.sourceSequence;
  if (
    leftSequence !== undefined &&
    rightSequence !== undefined &&
    leftSequence !== rightSequence
  ) {
    return leftSequence - rightSequence;
  }
  if (
    left.observedAt !== undefined &&
    right.observedAt !== undefined &&
    left.observedAt !== right.observedAt
  ) {
    return left.observedAt - right.observedAt;
  }
  if (
    left.assertedAt !== undefined &&
    right.assertedAt !== undefined &&
    left.assertedAt !== right.assertedAt
  ) {
    return left.assertedAt - right.assertedAt;
  }
  if (left.recordedAt !== right.recordedAt) {
    return left.recordedAt - right.recordedAt;
  }
  return left.observationId.localeCompare(right.observationId);
}

function compareRecords(
  left: WorldStoredObservation,
  right: WorldStoredObservation,
): number {
  return compareWorldObservationOrder(
    left.observation,
    right.observation,
  );
}

/** Latest active assertion per source; assertions from one source are not conflicts. */
export function latestAssertionPerSource(
  assertions: readonly WorldStoredObservation[],
): readonly AssertionRecord[] {
  const latest = new Map<string, AssertionRecord>();
  for (const record of assertions) {
    if (!isAssertionRecord(record) || !record.active) {
      continue;
    }
    const key = worldObservationSourceKey(record.observation);
    const current = latest.get(key);
    if (current === undefined || compareRecords(record, current) > 0) {
      latest.set(key, record);
    }
  }
  return [...latest.values()].sort(compareRecords);
}

function evidenceRefsFor(
  assertions: readonly WorldStoredObservation[],
): readonly EvidenceRef[] {
  const byId = new Map<string, EvidenceRef>();
  for (const record of assertions) {
    for (const evidence of record.observation.evidenceRefs) {
      if (!byId.has(evidence.id)) {
        byId.set(evidence.id, evidence);
      }
      if (byId.size >= WORLD_BATCH_LIMITS.maxEvidenceRefs) {
        return [...byId.values()];
      }
    }
  }
  return [...byId.values()];
}

export function assertionRef(record: AssertionRecord): WorldFactAssertionRef {
  const observation = record.observation;
  return {
    observationId: observation.observationId,
    sourceKind: observation.source.kind,
    ...(observation.source.sourceId === undefined
      ? {}
      : { sourceId: observation.source.sourceId }),
    ...(observation.sourceRevision === undefined
      ? {}
      : { sourceRevision: observation.sourceRevision }),
    ...(observation.sourceSequence === undefined
      ? {}
      : { sourceSequence: observation.sourceSequence }),
    origin: observation.origin,
    ...(observation.observedAt === undefined
      ? {}
      : { observedAt: observation.observedAt }),
    ...(observation.assertedAt === undefined
      ? {}
      : { assertedAt: observation.assertedAt }),
    recordedAt: observation.recordedAt,
    ...(observation.applicability === undefined
      ? {}
      : { applicability: observation.applicability }),
    ...(observation.confidence === undefined
      ? {}
      : { confidence: observation.confidence }),
    evidenceRefs: observation.evidenceRefs,
    value: observation.value,
  };
}

function lastKnownFrom(
  previous: WorldProjectionRecord | null,
): WorldPropertyValue | undefined {
  if (previous === null) {
    return undefined;
  }
  const state = previous.state;
  switch (state.status) {
    case "known":
      return state.value;
    case "stale":
      return state.lastKnown;
    case "unavailable":
    case "unknown":
      return state.lastKnown;
    case "conflict":
      return undefined;
  }
}

export interface WorldProjectionInput {
  readonly address: WorldFactAddress;
  readonly assertions: readonly WorldStoredObservation[];
  readonly previous: WorldProjectionRecord | null;
}

export function projectWorldState(
  input: WorldProjectionInput,
): WorldProjectionRecord {
  const latest = latestAssertionPerSource(input.assertions);

  if (latest.length === 0) {
    const lastKnown = lastKnownFrom(input.previous);
    return {
      scope: input.address.scope,
      worldId: input.address.worldId,
      generation: input.address.generation,
      subject: input.address.subject,
      property: input.address.property,
      state: {
        status: "unknown",
        reason:
          input.previous === null
            ? "never_observed"
            : "all_assertions_inactive",
        ...(lastKnown === undefined ? {} : { lastKnown }),
      },
    };
  }

  const values = new Set(
    latest.map((record) =>
      canonicalWorldPropertyValue(record.observation.value),
    ),
  );
  if (values.size === 1) {
    const representative = latest[latest.length - 1];
    const observation = representative.observation;
    return {
      scope: input.address.scope,
      worldId: input.address.worldId,
      generation: input.address.generation,
      subject: input.address.subject,
      property: input.address.property,
      state: {
        status: "known",
        value: observation.value,
        origin: observation.origin,
        freshness: STORED_FRESHNESS,
        confidence: observation.confidence ?? { kind: "unknown" },
        evidenceRefs: evidenceRefsFor(input.assertions),
        assertions: latest.map(assertionRef),
      },
    };
  }

  return {
    scope: input.address.scope,
    worldId: input.address.worldId,
    generation: input.address.generation,
    subject: input.address.subject,
    property: input.address.property,
    state: {
      status: "conflict",
      assertions: latest.map(assertionRef),
    },
  };
}

/**
 * Stable comparison form. Freshness is intentionally excluded so a policy
 * change does not fabricate a state-change event.
 */
export function worldStateSignature(
  state: WorldKnowledgeState<WorldPropertyValue>,
): string {
  if (state.status === "known") {
    return canonicalJson({
      ...state,
      freshness: STORED_FRESHNESS,
    });
  }
  return canonicalJson(state);
}

export function projectionChangeKind(
  before: WorldProjectionRecord | null,
  after: WorldProjectionRecord,
  cause: WorldProjectionCause,
): WorldChangeKind {
  const beforeStatus = before?.state.status;
  const afterStatus = after.state.status;
  if (beforeStatus !== "conflict" && afterStatus === "conflict") {
    return "conflict_introduced";
  }
  if (beforeStatus === "conflict" && afterStatus !== "conflict") {
    return "conflict_resolved";
  }
  if (before === null) {
    return "entity_discovered";
  }
  if (cause === "retraction") {
    return "assertion_retracted";
  }
  if (cause === "supersede") {
    return "assertion_superseded";
  }
  return "property_changed";
}

/**
 * Lower-cased searchable projection text. The in-memory and SQLite stores
 * derive `text` filtering from this one function so a backend change cannot
 * silently change which records match.
 */
export function worldProjectionSearchText(
  record: WorldProjectionRecord,
): string {
  return [
    worldSubjectId(record.subject),
    worldPropertyKeyText(record.property),
    record.subject.nativeRef?.resourceId ?? "",
    record.subject.locationRef?.resourceId ?? "",
  ]
    .join(" ")
    .toLowerCase();
}

const MAX_QUERY_TERMS = 8;
const MIN_TERM_CHARS = 2;

/**
 * Split a lexical world query into distinct lower-case terms. Dots, colons,
 * underscores, and hyphens stay inside a term so `self.position`,
 * `minecraft:self`, and `player-1` remain exact literals; leading/trailing
 * punctuation is stripped so `health.` matches. Terms shorter than two
 * characters are ignored and at most eight distinct terms are kept. An empty
 * result means the query had no usable term.
 */
export function worldProjectionQueryTerms(text: string): string[] {
  const terms = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.:-]+/u)
    .map((term) => term.replace(/^[_.:-]+|[_.:-]+$/gu, ""))
    .filter((term) => term.length >= MIN_TERM_CHARS);
  return [...new Set(terms)].slice(0, MAX_QUERY_TERMS);
}

export function worldProjectionTextMatches(
  record: WorldProjectionRecord,
  text: string | undefined,
): boolean {
  if (text === undefined) {
    return true;
  }
  if (text.trim().length === 0) {
    return true;
  }
  const terms = worldProjectionQueryTerms(text);
  if (terms.length === 0) {
    return false;
  }
  const searchText = worldProjectionSearchText(record);
  return terms.some((term) => searchText.includes(term));
}

/** Origins that may be used as a query filter for this state, without rank. */
export function worldProjectionOrigins(
  state: WorldKnowledgeState<WorldPropertyValue>,
): readonly WorldFactOrigin[] {
  if (state.status === "known") {
    return [state.origin];
  }
  if (state.status === "conflict") {
    return [...new Set(state.assertions.map((item) => item.origin))];
  }
  if (state.status === "stale" && state.origin !== undefined) {
    return [state.origin];
  }
  return [];
}

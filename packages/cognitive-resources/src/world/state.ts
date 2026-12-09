/**
 * Current-state projection, revision and change contracts.
 *
 * A knowledge state is not a bare value: origin, freshness, confidence and
 * evidence stay separate. `unknown`, `stale`, `conflict` and `unavailable`
 * are explicit outcomes; none of them is encoded as a property value.
 */

import type {
  Confidence,
  EvidenceRef,
  Freshness,
  ProvenanceKind,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  WorldApplicability,
  WorldFactOrigin,
} from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldPropertyKey,
  WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";
import type { WorldSubjectRef } from "@ludensagent/cognitive-resources/world/identity";

export const WORLD_KNOWLEDGE_STATUSES = [
  "known",
  "unknown",
  "stale",
  "conflict",
  "unavailable",
] as const;

export type WorldKnowledgeStatus =
  (typeof WORLD_KNOWLEDGE_STATUSES)[number];

export type WorldFreshnessStatus = Freshness["status"];

/**
 * Exact reference to one accepted assertion. It carries the asserted value so
 * a conflict can be explained without loading the whole observation history.
 */
export interface WorldFactAssertionRef {
  readonly observationId: string;

  /** Provenance kind plus source identity, retained for conflict explanation. */
  readonly sourceKind: ProvenanceKind;
  readonly sourceId?: string;
  readonly sourceRevision?: string;
  readonly sourceSequence?: number;

  readonly origin: WorldFactOrigin;
  readonly observedAt?: number;
  readonly assertedAt?: number;
  readonly recordedAt: number;
  readonly applicability?: WorldApplicability;
  readonly confidence?: Confidence;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly value: WorldPropertyValue;
}

export type WorldKnowledgeState<T> =
  | {
      readonly status: "known";
      readonly value: T;
      readonly origin: WorldFactOrigin;
      readonly freshness: Freshness;
      readonly confidence: Confidence;
      readonly evidenceRefs: readonly EvidenceRef[];
      readonly assertions: readonly WorldFactAssertionRef[];
    }
  | {
      readonly status: "unknown";
      readonly reason?: string;
      readonly lastKnown?: T;
    }
  | {
      readonly status: "stale";
      readonly lastKnown: T;
      readonly lastVerifiedAt?: number;
      readonly reason?: string;
      readonly origin?: WorldFactOrigin;
      readonly evidenceRefs?: readonly EvidenceRef[];
    }
  | {
      readonly status: "conflict";
      readonly assertions: readonly WorldFactAssertionRef[];
    }
  | {
      readonly status: "unavailable";
      readonly reason: string;
      readonly lastKnown?: T;
    };

export interface WorldStateItem {
  readonly subject: WorldSubjectRef;
  readonly property: WorldPropertyKey;
  readonly state: WorldKnowledgeState<WorldPropertyValue>;

  /** Exact reference to this projected state at the result revision. */
  readonly ref: ResourceRef;
}

/**
 * One revision of one World/scope partition. A revision is an opaque token
 * (`r<n>`) and is only comparable inside its partition.
 */
export interface WorldStateRevision {
  readonly worldId: string;
  readonly generation: string;
  readonly scope: ResourceScope;
  readonly revision: string;
  readonly recordedAt: number;
  readonly sourceCursor?: string;
  readonly changedRefs: readonly ResourceRef[];
}

export const WORLD_CHANGE_KINDS = [
  "entity_discovered",
  "entity_despawned",
  "entity_destroyed",
  "property_changed",
  "conflict_introduced",
  "conflict_resolved",
  "assertion_retracted",
  "assertion_superseded",
  "source_unavailable",
  "source_recovered",
  "world_generation_changed",
  "inference_superseded",
  "state_became_stale",
] as const;

export type WorldChangeKind = (typeof WORLD_CHANGE_KINDS)[number];

/**
 * A meaningful projection change. High-frequency changes may be aggregated
 * per batch, but the before/after states and evidence stay explicit.
 */
export interface WorldChangeEvent {
  readonly eventId: string;
  readonly worldId: string;
  readonly generation: string;
  readonly scope: ResourceScope;
  readonly revision: string;
  readonly kind: WorldChangeKind;
  readonly subject: WorldSubjectRef;

  /**
   * Present for property-level changes. Entity discovery/loss events are
   * subject-level and deliberately do not fabricate a property.
   */
  readonly property?: WorldPropertyKey;

  /** Omitted when the change is subject-level rather than a property state. */
  readonly before?: WorldKnowledgeState<WorldPropertyValue> | null;
  readonly after?: WorldKnowledgeState<WorldPropertyValue> | null;

  readonly evidenceRefs: readonly EvidenceRef[];
  readonly recordedAt: number;
}

export function worldRevisionToken(number: number): string {
  return `r${number}`;
}

/**
 * Internal revision decoding. Public consumers must treat the token as opaque
 * and only compare `current` vs a revision they received from this provider.
 */
export function worldRevisionNumber(token: string): number | null {
  if (!/^r(0|[1-9][0-9]*)$/.test(token)) {
    return null;
  }
  const value = Number(token.slice(1));
  return Number.isSafeInteger(value) ? value : null;
}


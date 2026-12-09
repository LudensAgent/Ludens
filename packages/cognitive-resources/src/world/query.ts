/**
 * Bounded query and ingestion result contracts.
 *
 * All external query surfaces are bounded by item count and byte budget. A
 * query never returns the whole world, a raw Adapter payload, or an unbounded
 * history.
 */

import type {
  ResourceDiagnostics,
  ResourceIssue,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  WorldIdentity,
  WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world/identity";
import type {
  WorldFactOrigin,
} from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldChangeKind,
  WorldChangeEvent,
  WorldFreshnessStatus,
  WorldKnowledgeState,
  WorldKnowledgeStatus,
  WorldStateItem,
} from "@ludensagent/cognitive-resources/world/state";
import type {
  WorldPropertyKey,
  WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";
import type { WorldEntityRef } from "@ludensagent/cognitive-resources/world/identity";

export const WORLD_QUERY_LIMITS = {
  defaultLimit: 32,
  maxLimit: 128,
  defaultMaxBytes: 64_000,
  maxMaxBytes: 256_000,
  maxTextChars: 256,
  maxCursorChars: 1_024,
  maxPropertyFilters: 32,
  maxSubjectFilters: 32,
  maxLocationRefs: 16,
  maxChangeKinds: 16,
} as const;

export const WORLD_FRESHNESS_STATUSES = [
  "current",
  "recent",
  "historical",
  "stale",
  "unknown",
] as const satisfies readonly WorldFreshnessStatus[];

const _freshnessStatusesComplete: Exclude<
  WorldFreshnessStatus,
  (typeof WORLD_FRESHNESS_STATUSES)[number]
> extends never
  ? true
  : never = true;
void _freshnessStatusesComplete;

export interface WorldStateQuery {
  readonly world: WorldIdentity;

  /** Restricts subjects by kind, intersecting with any exact subject filters. */
  readonly subjectKind?: WorldSubjectRef["kind"];
  readonly subjects?: readonly WorldSubjectRef[];
  readonly properties?: readonly WorldPropertyKey[];
  /** Exact name across namespaces, intersecting with any other filters. */
  readonly propertyName?: string;

  /**
   * Exact location/spatial references used only as filters. This module does
   * not compute spatial containment or topology.
   */
  readonly locationRefs?: readonly ResourceRef[];

  /**
   * Bounded lexical filter over subject ids and property keys. The text is
   * split into distinct terms; a record matches when any term occurs in its
   * search text. Terms shorter than 2 characters are ignored and at most 8
   * distinct terms are used. Empty or whitespace-only text matches all; a
   * non-empty text with no usable term matches none. It is not semantic
   * search and never expands the trusted scope.
   */
  readonly text?: string;

  readonly origins?: readonly WorldFactOrigin[];
  readonly freshness?: readonly WorldFreshnessStatus[];
  readonly statuses?: readonly WorldKnowledgeStatus[];

  readonly limit?: number;
  readonly cursor?: string;
  readonly maxBytes?: number;
}

export interface WorldStateQueryResult {
  readonly worldId: string;
  readonly generation: string;
  readonly revision: string;
  readonly items: readonly WorldStateItem[];
  readonly summary: string;
  readonly diagnostics: ResourceDiagnostics;
  readonly nextCursor?: string;
}

export interface WorldRevisionQuery extends WorldStateQuery {
  /** Opaque partition revision. A historical read never masquerades as current. */
  readonly revision: string;
}

export interface WorldEntityReadInput {
  readonly world: WorldIdentity;
  readonly entity: WorldEntityRef;
  readonly properties?: readonly WorldPropertyKey[];
  readonly limit?: number;
  readonly maxBytes?: number;
}

export interface WorldEntityReadResult {
  readonly entity: WorldEntityRef;
  readonly revision: string;
  readonly items: readonly WorldStateItem[];
  readonly summary: string;
  readonly diagnostics: ResourceDiagnostics;
}

export interface WorldChangeQuery {
  readonly world: WorldIdentity;

  /** Exclusive lower bound; returns changes after this revision. */
  readonly sinceRevision?: string;

  /** Inclusive upper bound. */
  readonly untilRevision?: string;

  /** Inclusive Unix-ms lower bound. */
  readonly since?: number;

  /** Inclusive Unix-ms upper bound. */
  readonly until?: number;

  readonly subjects?: readonly WorldSubjectRef[];
  readonly kinds?: readonly WorldChangeKind[];

  readonly limit?: number;
  readonly cursor?: string;
  readonly maxBytes?: number;
}

export interface WorldChangeQueryResult {
  readonly worldId: string;
  readonly generation: string;
  readonly revision: string;
  readonly changes: readonly WorldChangeEvent[];
  readonly summary: string;
  readonly diagnostics: ResourceDiagnostics;
  readonly nextCursor?: string;
}

export interface WorldUnknownQuery {
  readonly world: WorldIdentity;
  readonly subjects?: readonly WorldSubjectRef[];
  readonly properties?: readonly WorldPropertyKey[];
  readonly limit?: number;
  readonly cursor?: string;
  readonly maxBytes?: number;
}

export interface WorldUnknownItem {
  readonly subject: WorldSubjectRef;

  /**
   * Absent only when a whole subject is unknown and the caller did not name
   * properties; it never means "all properties are false".
   */
  readonly property?: WorldPropertyKey;

  readonly state: WorldKnowledgeState<WorldPropertyValue>;
}

export interface WorldUnknownQueryResult {
  readonly worldId: string;
  readonly generation: string;
  readonly revision: string;
  readonly items: readonly WorldUnknownItem[];
  readonly summary: string;
  readonly diagnostics: ResourceDiagnostics;
  readonly nextCursor?: string;
}

export const WORLD_INGESTION_STATUSES = [
  "accepted",
  "duplicate",
  "late",
  "rejected",
] as const;

export type WorldIngestionStatus =
  (typeof WORLD_INGESTION_STATUSES)[number];

export interface WorldIngestionItemResult {
  readonly observationId: string;
  readonly status: WorldIngestionStatus;

  /** Revision produced by this item, when it changed the projection. */
  readonly revision?: string;

  /** Change events produced by this item. */
  readonly changeIds?: readonly string[];

  readonly reason?: string;
  readonly issue?: ResourceIssue;
}

export interface WorldIngestionResult {
  /** Current partition revision after the batch. */
  readonly revision: string;
  readonly results: readonly WorldIngestionItemResult[];
  readonly diagnostics: ResourceDiagnostics;

  /**
   * Only returned when the whole batch was persisted (no rejected item) and
   * the caller supplied a cursor. A partial batch never advances it.
   */
  readonly nextCursor?: string;
}

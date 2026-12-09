/**
 * Internal World Model storage ports.
 *
 * The provider composition owns acceptance and projection. A store owns
 * atomic persistence of accepted assertions, current projection, changes and
 * revisions. `./world` does not import a concrete backend; the first SQLite
 * implementation lives in `./world-sqlite`.
 */

import type {
  ProviderHealth,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  worldFactScopeId,
  worldSubjectId,
  type WorldFactScope,
  type WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world/identity";
import type {
  WorldFactOrigin,
  WorldObservationInput,
} from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldChangeEvent,
  WorldChangeKind,
  WorldKnowledgeState,
  WorldKnowledgeStatus,
  WorldStateRevision,
} from "@ludensagent/cognitive-resources/world/state";
import {
  worldPropertyKeyText,
  type WorldPropertyKey,
  type WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";

export interface WorldPartition {
  readonly scope: WorldFactScope;
  readonly worldId: string;
  readonly generation: string;
}

export interface WorldFactAddress extends WorldPartition {
  readonly subject: WorldSubjectRef;
  readonly property: WorldPropertyKey;
}

export interface WorldStoredObservation {
  /** Normalized world/subject generation and trusted scope. */
  readonly observation: WorldObservationInput;
  readonly scope: WorldFactScope;
  readonly semanticHash: string;
  readonly active: boolean;
  readonly late: boolean;
  readonly supersededBy?: string;
  readonly acceptedRevision: string;
  readonly observationRef: ResourceRef;
}

export interface WorldProjectionRecord {
  readonly scope: WorldFactScope;
  readonly worldId: string;
  readonly generation: string;
  readonly subject: WorldSubjectRef;
  readonly property: WorldPropertyKey;
  readonly state: WorldKnowledgeState<WorldPropertyValue>;
}

export interface WorldRevisionState {
  readonly revision: string;
  readonly number: number;
  /** Earliest reconstructible revision after storage retention has run. */
  readonly historyFloor?: number;
}

/**
 * Internal projection listing. Location/freshness filters are applied by the
 * bounded W3 query layer with a scan cap; SQLite (W4) may push them down.
 */
export interface WorldProjectionListQuery {
  readonly partition: WorldPartition;
  readonly subjectKind?: WorldSubjectRef["kind"];
  readonly subjects?: readonly WorldSubjectRef[];
  readonly properties?: readonly WorldPropertyKey[];
  readonly propertyName?: string;
  readonly text?: string;
  readonly origins?: readonly WorldFactOrigin[];
  readonly statuses?: readonly WorldKnowledgeStatus[];
  readonly after?: string;
  readonly limit: number;
}

export interface WorldProjectionPage {
  readonly records: readonly WorldProjectionRecord[];
  readonly nextCursor?: string;
}

export interface WorldChangeListQuery {
  readonly partition: WorldPartition;

  /** Exclusive lower revision number. */
  readonly afterRevisionNumber?: number;

  /** Inclusive upper revision number. */
  readonly untilRevisionNumber?: number;

  readonly since?: number;
  readonly until?: number;
  readonly subjects?: readonly WorldSubjectRef[];
  readonly kinds?: readonly WorldChangeKind[];

  /** Opaque cursor (event id) from a previous page. */
  readonly after?: string;
  readonly limit: number;
}

export interface WorldChangePage {
  readonly changes: readonly WorldChangeEvent[];
  readonly nextCursor?: string;
}

/**
 * Read primitives used by the bounded query layer. Reads run inside
 * `WorldStore.transaction` so revision and projection/change snapshots are
 * consistent. The cost is part of the interface: the in-memory adapter clones
 * its full state per transaction, while SQLite issues bounded SQL queries.
 * Callers must not turn store reads into unbounded scans.
 */
export interface WorldStoreReadView {
  findObservation(observationId: string): WorldStoredObservation | null;

  findObservationByIdempotencyKey(
    partition: WorldPartition,
    idempotencyKey: string,
  ): WorldStoredObservation | null;

  /**
   * Highest accepted assertion for this source/fact, including inactive
   * assertions. A late observation must be compared against accepted history,
   * not only the currently active assertion.
   */
  latestSourceAssertion(
    address: WorldFactAddress,
    sourceId: string,
  ): WorldStoredObservation | null;

  listActiveAssertions(
    address: WorldFactAddress,
  ): readonly WorldStoredObservation[];

  getProjection(
    address: WorldFactAddress,
  ): WorldProjectionRecord | null;

  listProjections(
    query: WorldProjectionListQuery,
  ): WorldProjectionPage;

  listTrackedProperties(
    partition: WorldPartition,
    subject: WorldSubjectRef,
  ): readonly WorldPropertyKey[];

  getCurrentRevision(partition: WorldPartition): WorldRevisionState;

  getRevisionRecord(
    partition: WorldPartition,
    revision: string,
  ): WorldStateRevision | null;

  listChanges(query: WorldChangeListQuery): WorldChangePage;

  getSourceCursor(
    partition: WorldPartition,
    sourceId: string,
  ): string | undefined;
}

export interface WorldStoreTransaction extends WorldStoreReadView {
  appendObservation(record: WorldStoredObservation): void;

  setObservationActive(
    observationId: string,
    active: boolean,
    supersededBy?: string,
  ): void;

  putProjection(record: WorldProjectionRecord): void;

  appendChange(event: WorldChangeEvent): void;

  appendRevision(revision: WorldStateRevision): void;

  setSourceCursor(
    partition: WorldPartition,
    sourceId: string,
    cursor: string,
  ): void;
}

export interface WorldStore {
  /** Stable provider id used in state/assertion refs (for example `world:sqlite`). */
  readonly providerId: string;

  health(): Promise<ProviderHealth>;

  /**
   * Runs acceptance/projection writes atomically. The implementation checks
   * `signal` before starting and before committing; once committed it must
   * not be reported as cancelled.
   */
  transaction<T>(
    work: (tx: WorldStoreTransaction) => Promise<T> | T,
    options?: { readonly signal?: AbortSignal },
  ): Promise<T>;

  close?(): Promise<void>;
}

/**
 * Deterministic code-unit ordering. Sort keys and cursor comparisons must use
 * the same order so a mixed-case page boundary never drops or repeats items.
 */
export function compareWorldText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function worldPartitionKey(partition: WorldPartition): string {
  return `${partition.scope.type}:${worldFactScopeId(partition.scope)}\u0000${partition.worldId}\u0000${partition.generation}`;
}

export function worldFactAddressKey(address: WorldFactAddress): string {
  return `${worldPartitionKey(address)}\u0000${address.subject.kind}\u0000${worldSubjectId(address.subject)}\u0000${worldPropertyKeyText(address.property)}`;
}

/**
 * Printable subject id used by state ids and deterministic ordering. It is
 * stable within a partition and avoids control characters.
 */
export function worldSubjectResourceId(
  subject: WorldSubjectRef,
): string {
  return `${subject.kind}/${encodeURIComponent(
    worldSubjectId(subject),
  )}`;
}

/**
 * Printable resource id for a projected state. It is stable within a partition
 * and avoids control characters in public `ResourceRef.resourceId`.
 */
export function worldStateResourceId(address: WorldFactAddress): string {
  return `${worldSubjectResourceId(address.subject)}/${encodeURIComponent(
    address.property.namespace,
  )}/${encodeURIComponent(address.property.name)}`;
}

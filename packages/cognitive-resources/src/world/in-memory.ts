/**
 * In-memory World Model store for tests and first integration.
 *
 * It implements the same ports as the future SQLite store: atomic
 * transactions, append-only accepted observations, current projection,
 * revisions, changes and source cursors. It is intentionally not a second
 * persistent world database.
 */

import {
  DomainProviderError,
  type ProviderHealth,
} from "@ludens/cognitive-resources/contracts";
import {
  normalizeGeneration,
  normalizeWorldFactScope,
  worldFactScopeKey,
  worldSubjectId,
  type WorldSubjectRef,
} from "@ludens/cognitive-resources/world/identity";
import {
  worldPropertyKeyText,
  type WorldPropertyKey,
  type WorldPropertyValue,
} from "@ludens/cognitive-resources/world/property";
import type { WorldFactOrigin } from "@ludens/cognitive-resources/world/observation";
import {
  compareWorldObservationOrder,
  worldObservationSourceKey,
} from "@ludens/cognitive-resources/world/projection";
import {
  worldRevisionNumber,
  worldRevisionToken,
  type WorldChangeEvent,
  type WorldKnowledgeState,
  type WorldStateRevision,
} from "@ludens/cognitive-resources/world/state";
import {
  compareWorldText,
  worldFactAddressKey,
  worldPartitionKey,
  worldStateResourceId,
  worldSubjectResourceId,
  type WorldChangeListQuery,
  type WorldChangePage,
  type WorldFactAddress,
  type WorldPartition,
  type WorldProjectionListQuery,
  type WorldProjectionPage,
  type WorldProjectionRecord,
  type WorldRevisionState,
  type WorldStoredObservation,
  type WorldStore,
  type WorldStoreTransaction,
} from "@ludens/cognitive-resources/world/ports";

interface MemoryState {
  readonly observations: Map<string, WorldStoredObservation>;
  readonly idempotency: Map<string, string>;
  readonly projections: Map<string, WorldProjectionRecord>;
  readonly changes: WorldChangeEvent[];
  readonly revisions: Map<string, WorldRevisionState>;
  readonly revisionRecords: Map<string, WorldStateRevision>;
  readonly cursors: Map<string, string>;
}

function emptyState(): MemoryState {
  return {
    observations: new Map(),
    idempotency: new Map(),
    projections: new Map(),
    changes: [],
    revisions: new Map(),
    revisionRecords: new Map(),
    cursors: new Map(),
  };
}

function cloneState(state: MemoryState): MemoryState {
  return structuredClone(state);
}

function storageError(message: string): DomainProviderError {
  return new DomainProviderError("storage_error", message, {
    retryable: true,
  });
}

function unavailable(message: string): DomainProviderError {
  return new DomainProviderError("provider_unavailable", message);
}

function partitionKey(partition: WorldPartition): string {
  return worldPartitionKey(partition);
}

function recordPartition(
  record: WorldStoredObservation,
): WorldPartition {
  return {
    scope: record.scope,
    worldId: record.observation.world.worldId,
    generation: normalizeGeneration(
      record.observation.world.generation,
    ),
  };
}

function projectionAddress(
  record: WorldProjectionRecord,
): WorldFactAddress {
  return {
    scope: record.scope,
    worldId: record.worldId,
    generation: record.generation,
    subject: record.subject,
    property: record.property,
  };
}

function sameSubject(
  left: WorldSubjectRef,
  right: WorldSubjectRef,
): boolean {
  return (
    left.kind === right.kind &&
    worldSubjectId(left) === worldSubjectId(right)
  );
}

function sameProperty(
  left: WorldPropertyKey,
  right: WorldPropertyKey,
): boolean {
  return left.namespace === right.namespace && left.name === right.name;
}

function recordMatchesAddress(
  record: WorldStoredObservation,
  address: WorldFactAddress,
): boolean {
  return (
    worldFactScopeKey(record.scope) ===
      worldFactScopeKey(address.scope) &&
    record.observation.world.worldId === address.worldId &&
    normalizeGeneration(record.observation.world.generation) ===
      address.generation &&
    sameSubject(record.observation.subject, address.subject) &&
    sameProperty(record.observation.property, address.property)
  );
}

function recordMatchesPartition(
  record: WorldStoredObservation,
  partition: WorldPartition,
): boolean {
  return (
    worldFactScopeKey(record.scope) ===
      worldFactScopeKey(partition.scope) &&
    record.observation.world.worldId === partition.worldId &&
    normalizeGeneration(record.observation.world.generation) ===
      partition.generation
  );
}

function projectionMatchesPartition(
  record: WorldProjectionRecord,
  partition: WorldPartition,
): boolean {
  return (
    worldFactScopeKey(record.scope) ===
      worldFactScopeKey(partition.scope) &&
    record.worldId === partition.worldId &&
    record.generation === partition.generation
  );
}

function changeMatchesPartition(
  change: WorldChangeEvent,
  partition: WorldPartition,
): boolean {
  return (
    worldFactScopeKey(normalizeWorldFactScope(change.scope)) ===
      worldFactScopeKey(partition.scope) &&
    change.worldId === partition.worldId &&
    change.generation === partition.generation
  );
}

function projectionSortKey(record: WorldProjectionRecord): string {
  return worldStateResourceId(projectionAddress(record));
}

function subjectSortKey(subject: WorldSubjectRef): string {
  return worldSubjectResourceId(subject);
}

function stateOrigins(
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

function textMatches(
  record: WorldProjectionRecord,
  text: string | undefined,
): boolean {
  if (text === undefined) {
    return true;
  }
  const needle = text.toLowerCase();
  const subjectId = worldSubjectId(record.subject).toLowerCase();
  const property = worldPropertyKeyText(record.property).toLowerCase();
  const native = record.subject.nativeRef?.resourceId.toLowerCase() ?? "";
  const location =
    record.subject.locationRef?.resourceId.toLowerCase() ?? "";
  return (
    subjectId.includes(needle) ||
    property.includes(needle) ||
    native.includes(needle) ||
    location.includes(needle)
  );
}

function projectionMatchesFilters(
  record: WorldProjectionRecord,
  query: WorldProjectionListQuery,
): boolean {
  if (
    query.subjects !== undefined &&
    !query.subjects.some((subject) =>
      sameSubject(subject, record.subject),
    )
  ) {
    return false;
  }
  if (
    query.properties !== undefined &&
    !query.properties.some((property) =>
      sameProperty(property, record.property),
    )
  ) {
    return false;
  }
  if (!textMatches(record, query.text)) {
    return false;
  }
  const origins = query.origins;
  if (
    origins !== undefined &&
    !stateOrigins(record.state).some((origin) =>
      origins.includes(origin),
    )
  ) {
    return false;
  }
  if (
    query.statuses !== undefined &&
    !query.statuses.includes(record.state.status)
  ) {
    return false;
  }
  return true;
}

function revisionNumberOfChange(change: WorldChangeEvent): number {
  return worldRevisionNumber(change.revision) ?? -1;
}

function createTransaction(
  state: MemoryState,
): WorldStoreTransaction {
  return {
    findObservation(observationId) {
      return state.observations.get(observationId) ?? null;
    },

    findObservationByIdempotencyKey(partition, idempotencyKey) {
      const observationId = state.idempotency.get(
        `${partitionKey(partition)}\u0000${idempotencyKey}`,
      );
      return observationId === undefined
        ? null
        : state.observations.get(observationId) ?? null;
    },

    latestSourceAssertion(address, sourceId) {
      let latest: WorldStoredObservation | null = null;
      for (const record of state.observations.values()) {
        if (
          record.observation.kind !== "assertion" ||
          !recordMatchesAddress(record, address) ||
          worldObservationSourceKey(record.observation) !== sourceId
        ) {
          continue;
        }
        if (
          latest === null ||
          compareWorldObservationOrder(
            record.observation,
            latest.observation,
          ) > 0
        ) {
          latest = record;
        }
      }
      return latest;
    },

    listActiveAssertions(address) {
      return [...state.observations.values()]
        .filter(
          (record) =>
            record.active &&
            record.observation.kind === "assertion" &&
            recordMatchesAddress(record, address),
        )
        .sort((left, right) =>
          compareWorldObservationOrder(
            left.observation,
            right.observation,
          ),
        );
    },

    getProjection(address) {
      return state.projections.get(worldFactAddressKey(address)) ?? null;
    },

    listProjections(query) {
      const records = [...state.projections.values()]
        .filter(
          (record) =>
            projectionMatchesPartition(record, query.partition) &&
            projectionMatchesFilters(record, query),
        )
        .sort((left, right) =>
          compareWorldText(
            projectionSortKey(left),
            projectionSortKey(right),
          ),
        );
      const after = query.after;
      const filtered =
        after === undefined
          ? records
          : records.filter(
              (record) => projectionSortKey(record) > after,
            );
      const page = filtered.slice(0, query.limit);
      const nextCursor =
        filtered.length > page.length && page.length > 0
          ? projectionSortKey(page[page.length - 1])
          : undefined;
      return {
        records: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      } satisfies WorldProjectionPage;
    },

    listTrackedSubjects(partition, after, limit) {
      const subjects = new Map<string, WorldSubjectRef>();
      for (const record of state.observations.values()) {
        if (recordMatchesPartition(record, partition)) {
          subjects.set(
            subjectSortKey(record.observation.subject),
            record.observation.subject,
          );
        }
      }
      for (const record of state.projections.values()) {
        if (projectionMatchesPartition(record, partition)) {
          subjects.set(subjectSortKey(record.subject), record.subject);
        }
      }
      const sorted = [...subjects.entries()].sort(([left], [right]) =>
        compareWorldText(left, right),
      );
      const filtered =
        after === undefined
          ? sorted
          : sorted.filter(([key]) => key > after);
      const page = filtered.slice(0, limit);
      const nextCursor =
        filtered.length > page.length && page.length > 0
          ? page[page.length - 1][0]
          : undefined;
      return {
        subjects: page.map(([, subject]) => subject),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },

    listTrackedProperties(partition, subject) {
      const properties = new Map<string, WorldPropertyKey>();
      for (const record of state.observations.values()) {
        if (
          recordMatchesPartition(record, partition) &&
          sameSubject(record.observation.subject, subject)
        ) {
          properties.set(
            worldPropertyKeyText(record.observation.property),
            record.observation.property,
          );
        }
      }
      for (const record of state.projections.values()) {
        if (
          projectionMatchesPartition(record, partition) &&
          sameSubject(record.subject, subject)
        ) {
          properties.set(
            worldPropertyKeyText(record.property),
            record.property,
          );
        }
      }
      return [...properties.entries()]
        .sort(([left], [right]) => compareWorldText(left, right))
        .map(([, property]) => property);
    },

    getCurrentRevision(partition) {
      return (
        state.revisions.get(partitionKey(partition)) ?? {
          revision: worldRevisionToken(0),
          number: 0,
        }
      );
    },

    getRevisionRecord(partition, revision) {
      return (
        state.revisionRecords.get(
          `${partitionKey(partition)}\u0000${revision}`,
        ) ?? null
      );
    },

    listChanges(query: WorldChangeListQuery): WorldChangePage {
      const filtered = state.changes.filter((change) => {
        if (!changeMatchesPartition(change, query.partition)) {
          return false;
        }
        const number = revisionNumberOfChange(change);
        if (
          query.afterRevisionNumber !== undefined &&
          number <= query.afterRevisionNumber
        ) {
          return false;
        }
        if (
          query.untilRevisionNumber !== undefined &&
          number > query.untilRevisionNumber
        ) {
          return false;
        }
        if (
          query.since !== undefined &&
          change.recordedAt < query.since
        ) {
          return false;
        }
        if (
          query.until !== undefined &&
          change.recordedAt > query.until
        ) {
          return false;
        }
        if (
          query.subjects !== undefined &&
          !query.subjects.some((subject) =>
            sameSubject(subject, change.subject),
          )
        ) {
          return false;
        }
        if (
          query.kinds !== undefined &&
          !query.kinds.includes(change.kind)
        ) {
          return false;
        }
        return true;
      });

      let start = 0;
      if (query.after !== undefined) {
        const index = filtered.findIndex(
          (change) => change.eventId === query.after,
        );
        if (index === -1) {
          return { changes: [] };
        }
        start = index + 1;
      }
      const page = filtered.slice(start, start + query.limit);
      const nextCursor =
        filtered.length > start + page.length && page.length > 0
          ? page[page.length - 1].eventId
          : undefined;
      return {
        changes: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },

    getSourceCursor(partition, sourceId) {
      return state.cursors.get(
        `${partitionKey(partition)}\u0000${sourceId}`,
      );
    },

    appendObservation(record) {
      const observationId = record.observation.observationId;
      if (state.observations.has(observationId)) {
        throw storageError(
          `observation ${observationId} already exists`,
        );
      }
      state.observations.set(observationId, record);
      if (record.observation.idempotencyKey !== undefined) {
        const key = `${partitionKey(
          recordPartition(record),
        )}\u0000${record.observation.idempotencyKey}`;
        const existing = state.idempotency.get(key);
        if (existing !== undefined && existing !== observationId) {
          throw storageError(
            "idempotency key is already bound to another observation",
          );
        }
        state.idempotency.set(key, observationId);
      }
    },

    setObservationActive(observationId, active, supersededBy) {
      const existing = state.observations.get(observationId);
      if (existing === undefined) {
        throw storageError(
          `observation ${observationId} does not exist`,
        );
      }
      const { supersededBy: _previous, ...base } = existing;
      state.observations.set(observationId, {
        ...base,
        active,
        ...(supersededBy === undefined ? {} : { supersededBy }),
      });
    },

    putProjection(record) {
      state.projections.set(
        worldFactAddressKey(projectionAddress(record)),
        record,
      );
    },

    appendChange(event) {
      state.changes.push(event);
    },

    appendRevision(revision) {
      const number = worldRevisionNumber(revision.revision);
      if (number === null) {
        throw storageError("revision token is not well formed");
      }
      const scope = normalizeWorldFactScope(revision.scope);
      const key = partitionKey({
        scope,
        worldId: revision.worldId,
        generation: revision.generation,
      });
      const current = state.revisions.get(key);
      if (current !== undefined && number < current.number) {
        throw storageError("revision must not move backwards");
      }
      state.revisions.set(key, {
        revision: revision.revision,
        number,
      });
      state.revisionRecords.set(
        `${key}\u0000${revision.revision}`,
        revision,
      );
    },

    setSourceCursor(partition, sourceId, cursor) {
      state.cursors.set(
        `${partitionKey(partition)}\u0000${sourceId}`,
        cursor,
      );
    },
  };
}

export interface InMemoryWorldStoreOptions {
  /** Stable provider id used in observation/state refs. */
  readonly providerId: string;
}

export function createInMemoryWorldStore(
  options: InMemoryWorldStoreOptions,
): WorldStore {
  let state = emptyState();
  let closing = false;
  let closed = false;
  let tail: Promise<void> = Promise.resolve();

  return {
    providerId: options.providerId,

    async health(): Promise<ProviderHealth> {
      return closing || closed
        ? { status: "unavailable", reason: "provider is closing" }
        : { status: "healthy" };
    },

    transaction(work, transactionOptions) {
      if (closing) {
        return Promise.reject(unavailable("provider is closing"));
      }
      const run = tail.then(async () => {
        transactionOptions?.signal?.throwIfAborted();
        const draft = cloneState(state);
        const transaction = createTransaction(draft);
        const result = await work(transaction);
        transactionOptions?.signal?.throwIfAborted();
        state = draft;
        return result;
      });
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    async close() {
      if (closed) {
        return;
      }
      closing = true;
      await tail;
      closed = true;
    },
  };
}

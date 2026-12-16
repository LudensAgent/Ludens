/**
 * SQLite implementation of the World Model store.
 *
 * The database is the canonical L5 persistence authority for accepted
 * assertions, current projection, changes, revisions and source cursors. It
 * never stores raw Adapter payloads or a second spatial world.
 *
 * Scope and guarantees:
 * - One `DatabaseSync` connection per store, serialized write transactions.
 *   Multi-process writers are not supported; `busy_timeout` only prevents a
 *   transient lock from failing immediately.
 * - A write transaction is capped at `maxTransactionDurationMs` (default
 *   15 s). The cap is enforced at the commit checkpoint: the body is not
 *   interrupted mid-flight, because abandoning writes while the caller keeps
 *   using the transaction handle would be unsafe. Over-limit work rolls back
 *   and is reported as a retriable storage error.
 * - `close()` rejects new operations and waits for work accepted before the
 *   call. It does not time out, because an accepted transaction must finish
 *   atomically; the per-transaction cap bounds each accepted transaction.
 * - Stored JSON is parsed through the World validation contracts. A row
 *   selected by a store query whose stored JSON no longer matches the contract
 *   or its indexed columns fails closed as a non-retriable `storage_error`
 *   instead of surfacing as current state. A row moved out of the queried
 *   partition is inherently unobservable by a partition-scoped read; that is
 *   not claimed as detection.
 *
 * Node's `node:sqlite` is still experimental upstream. This adapter documents
 * that dependency instead of presenting it as stable.
 *
 * Coverage note: health failure, close failure while rejecting an
 * incompatible schema, and rollback-failure catches cannot be injected
 * through the WorldStore API. They always surface an unavailable/storage
 * error and are documented here instead of being simulated.
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import {
  DomainProviderError,
  isDomainProviderError,
  parseResourceRef,
  parseResourceScope,
  type ProviderHealth,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  normalizeGeneration,
  normalizeWorldFactScope,
  worldFactScopeId,
  worldSubjectId,
  type WorldFactScope,
  type WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world/identity";
import {
  worldPropertyKeyText,
  type WorldPropertyKey,
  type WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";
import {
  compareWorldObservationOrder,
  worldProjectionOrigins,
  worldProjectionQueryTerms,
  worldProjectionSearchText,
} from "@ludensagent/cognitive-resources/world/projection";
import {
  worldRevisionNumber,
  worldRevisionToken,
  type WorldChangeEvent,
  type WorldKnowledgeState,
  type WorldStateRevision,
} from "@ludensagent/cognitive-resources/world/state";
import type {
  WorldChangeListQuery,
  WorldChangePage,
  WorldFactAddress,
  WorldPartition,
  WorldProjectionListQuery,
  WorldProjectionPage,
  WorldProjectionRecord,
  WorldRevisionState,
  WorldStoredObservation,
  WorldStore,
  WorldStoreTransaction,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  compareWorldText,
  worldStateResourceId,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  parseStoredWorldChange,
  parseStoredWorldProjection,
  parseStoredWorldRevision,
  parseWorldObservation,
} from "@ludensagent/cognitive-resources/world/validation";
import { worldObservationSemanticHash } from "@ludensagent/cognitive-resources/world/acceptance";
import {
  applyWorldStoreSchema,
  WORLD_STORE_SCHEMA_VERSION,
} from "@ludensagent/cognitive-resources/world/sqlite/schema";

export const DEFAULT_SQLITE_WORLD_PROVIDER_ID = "world:sqlite";
export const DEFAULT_SQLITE_WORLD_WORKER_RETENTION = Object.freeze({
  maxChangesPerPartition: 3_000,
  maxRevisionsPerPartition: 3_000,
  pruneEveryWrites: 200,
  incrementalVacuumPages: 256,
});
const DEFAULT_MAX_TRANSACTION_DURATION_MS = 15_000;
const BUSY_TIMEOUT_MS = 5_000;

const FACT_COLUMNS = [
  "partition_key",
  "subject_kind",
  "subject_id",
  "property_namespace",
  "property_name",
] as const;

type Row = Record<string, unknown>;
type SqlParam = string | number;

interface SqlFilter {
  readonly sql: string;
  readonly params: readonly SqlParam[];
}

const NO_MATCH: SqlFilter = { sql: "0", params: [] };

function storageError(
  message: string,
  cause?: unknown,
  retryable = true,
): DomainProviderError {
  return new DomainProviderError("storage_error", message, {
    ...(cause === undefined ? {} : { cause }),
    retryable,
  });
}

function corrupt(field: string, cause?: unknown): DomainProviderError {
  return new DomainProviderError(
    "storage_error",
    `stored world record is invalid at ${field}`,
    {
      retryable: false,
      details: { field },
      ...(cause === undefined ? {} : { cause }),
    },
  );
}

function unavailable(message: string): DomainProviderError {
  return new DomainProviderError("provider_unavailable", message);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

function rowString(row: Row, key: string): string {
  return String(row[key]);
}

function rowNullableString(
  row: Row,
  key: string,
): string | undefined {
  const value = row[key];
  return value === null || value === undefined
    ? undefined
    : String(value);
}

function rowNumber(row: Row, key: string): number {
  return Number(row[key]);
}

function readFlag(row: Row, key: string): boolean {
  const value = row[key];
  if (value === 0) {
    return false;
  }
  if (value === 1) {
    return true;
  }
  throw corrupt(key);
}

function parseStored<T>(parse: () => T, field: string): T {
  try {
    return parse();
  } catch (error) {
    throw corrupt(field, error);
  }
}

function sqlPartitionKey(partition: WorldPartition): string {
  // `worldPartitionKey` uses NUL separators; node:sqlite truncates bound
  // strings at NUL, which would collapse every partition to its scope prefix.
  // A JSON tuple is injective and contains no NUL.
  return JSON.stringify([
    partition.scope.type,
    worldFactScopeId(partition.scope),
    partition.worldId,
    partition.generation,
  ]);
}

function addressOfRecord(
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

function addressOfStored(
  record: WorldStoredObservation,
): WorldFactAddress {
  return {
    scope: record.scope,
    worldId: record.observation.world.worldId,
    generation: normalizeGeneration(
      record.observation.world.generation,
    ),
    subject: record.observation.subject,
    property: record.observation.property,
  };
}

function changeSubjectKey(subject: WorldSubjectRef): string {
  return `${subject.kind}:${worldSubjectId(subject)}`;
}

function combineFilters(filters: readonly SqlFilter[]): SqlFilter {
  const active = filters.filter((filter) => filter.sql.length > 0);
  return {
    sql: active.map((filter) => `(${filter.sql})`).join(" AND "),
    params: active.flatMap((filter) => filter.params),
  };
}

function inFilter(
  column: string,
  values: readonly SqlParam[],
): SqlFilter {
  if (values.length === 0) {
    return NO_MATCH;
  }
  return {
    sql: `${column} IN (${values.map(() => "?").join(", ")})`,
    params: values,
  };
}

function factValues(address: WorldFactAddress): readonly string[] {
  return [
    sqlPartitionKey(address),
    address.subject.kind,
    worldSubjectId(address.subject),
    address.property.namespace,
    address.property.name,
  ];
}

function partitionFilter(partition: WorldPartition): SqlFilter {
  return { sql: "partition_key = ?", params: [sqlPartitionKey(partition)] };
}

function partitionOfChange(event: WorldChangeEvent): WorldPartition {
  return {
    scope: normalizeWorldFactScope(event.scope),
    worldId: event.worldId,
    generation: event.generation,
  };
}

function projectionFilters(
  query: WorldProjectionListQuery,
): SqlFilter[] {
  const filters: SqlFilter[] = [];
  if (query.subjectKind !== undefined) {
    filters.push({ sql: "subject_kind = ?", params: [query.subjectKind] });
  }
  if (query.subjects !== undefined) {
    filters.push(
      query.subjects.length === 0
        ? NO_MATCH
        : {
            sql: query.subjects
              .map(() => "(subject_kind = ? AND subject_id = ?)")
              .join(" OR "),
            params: query.subjects.flatMap((subject) => [
              subject.kind,
              worldSubjectId(subject),
            ]),
          },
    );
  }
  if (query.properties !== undefined) {
    filters.push(
      query.properties.length === 0
        ? NO_MATCH
        : {
            sql: query.properties
              .map(
                () => "(property_namespace = ? AND property_name = ?)",
              )
              .join(" OR "),
            params: query.properties.flatMap((property) => [
              property.namespace,
              property.name,
            ]),
          },
    );
  }
  if (query.propertyName !== undefined) {
    filters.push({ sql: "property_name = ?", params: [query.propertyName] });
  }
  if (query.text !== undefined) {
    const terms = worldProjectionQueryTerms(query.text);
    if (terms.length > 0) {
      filters.push({
        sql: `(${terms
          .map(() => "instr(search_text, ?) > 0")
          .join(" OR ")})`,
        params: terms,
      });
    } else if (query.text.trim().length > 0) {
      filters.push(NO_MATCH);
    }
  }
  if (query.origins !== undefined) {
    filters.push(
      query.origins.length === 0
        ? NO_MATCH
        : {
            sql: `EXISTS (
              SELECT 1 FROM json_each(origins_json) AS stored_origin
              WHERE stored_origin.value IN (${query.origins
                .map(() => "?")
                .join(", ")})
            )`,
            params: [...query.origins],
          },
    );
  }
  if (query.statuses !== undefined) {
    filters.push(inFilter("status", [...query.statuses]));
  }
  return filters;
}

function assertRowColumns(
  row: Row,
  expected: readonly string[],
  field: string,
): void {
  for (let index = 0; index < FACT_COLUMNS.length; index += 1) {
    const column = FACT_COLUMNS[index];
    const stored = rowString(row, column);
    const wanted = String(expected[index]);
    if (stored !== wanted) {
      throw new DomainProviderError(
        "storage_error",
        `stored world record is invalid at ${column}`,
        {
          retryable: false,
          details: { field, column, stored, expected: wanted },
        },
      );
    }
  }
}

function parseObservation(
  row: Row,
  providerId: string,
): WorldStoredObservation {
  const observation = parseStored(
    () =>
      parseWorldObservation(
        JSON.parse(rowString(row, "observation_json")),
      ),
    "observation_json",
  );
  const scope = parseStored(
    () =>
      normalizeWorldFactScope(
        parseResourceScope(
          JSON.parse(rowString(row, "scope_json")),
          "scope",
        ),
      ),
    "scope_json",
  );
  const observationRef = parseStored(
    () =>
      parseResourceRef(
        JSON.parse(rowString(row, "observation_ref_json")),
        "observationRef",
      ),
    "observation_ref_json",
  );
  const acceptedRevision = rowString(row, "accepted_revision");
  if (worldRevisionNumber(acceptedRevision) === null) {
    throw corrupt("accepted_revision");
  }
  const supersededBy = rowNullableString(row, "superseded_by");
  const record: WorldStoredObservation = {
    observation,
    scope,
    semanticHash: rowString(row, "semantic_hash"),
    active: readFlag(row, "active"),
    late: readFlag(row, "late"),
    ...(supersededBy === undefined ? {} : { supersededBy }),
    acceptedRevision,
    observationRef,
  };

  if (rowString(row, "observation_id") !== observation.observationId) {
    throw corrupt("observation_id");
  }
  if (worldObservationSemanticHash(observation) !== record.semanticHash) {
    throw corrupt("semantic_hash");
  }
  if (
    observationRef.providerId !== providerId ||
    observationRef.resourceType !== "world-assertion" ||
    observationRef.resourceId !== observation.observationId ||
    observationRef.contentHash !== record.semanticHash
  ) {
    throw corrupt("observation_ref_json");
  }
  const address = addressOfStored(record);
  assertRowColumns(row, factValues(address), "observation fact");
  if (
    rowNullableString(row, "source_id") !==
    observation.source.sourceId
  ) {
    throw corrupt("source_id");
  }
  if (
    rowNullableString(row, "source_sequence") !==
    (observation.sourceSequence === undefined
      ? undefined
      : String(observation.sourceSequence))
  ) {
    throw corrupt("source_sequence");
  }
  if (
    rowNullableString(row, "idempotency_key") !==
    observation.idempotencyKey
  ) {
    throw corrupt("idempotency_key");
  }
  return record;
}

function parseProjection(row: Row): WorldProjectionRecord {
  const record = parseStored(
    () =>
      parseStoredWorldProjection(
        JSON.parse(rowString(row, "record_json")),
      ),
    "record_json",
  );
  const address = addressOfRecord(record);
  assertRowColumns(row, factValues(address), "projection fact");
  if (rowString(row, "sort_key") !== worldStateResourceId(address)) {
    throw corrupt("sort_key");
  }
  if (rowString(row, "status") !== record.state.status) {
    throw corrupt("status");
  }
  const origins = parseStored(
    () => JSON.parse(rowString(row, "origins_json")) as unknown,
    "origins_json",
  );
  if (
    JSON.stringify(origins) !==
    JSON.stringify(worldProjectionOrigins(record.state))
  ) {
    throw corrupt("origins_json");
  }
  if (rowString(row, "search_text") !== worldProjectionSearchText(record)) {
    throw corrupt("search_text");
  }
  return record;
}

function storedPartitionKey(
  scope: ResourceScope,
  worldId: string,
  generation: string,
): string {
  try {
    return sqlPartitionKey({
      scope: normalizeWorldFactScope(scope),
      worldId,
      generation,
    });
  } catch (error) {
    throw corrupt("partition_key", error);
  }
}

function assertRevisionNumber(row: Row, token: string): void {
  if (worldRevisionNumber(token) !== rowNumber(row, "revision_number")) {
    throw corrupt("revision_number");
  }
}

function parseChange(row: Row): WorldChangeEvent {
  const change = parseStored(
    () =>
      parseStoredWorldChange(JSON.parse(rowString(row, "event_json"))),
    "event_json",
  );
  assertRevisionNumber(row, change.revision);
  if (
    rowString(row, "partition_key") !==
    storedPartitionKey(change.scope, change.worldId, change.generation)
  ) {
    throw corrupt("partition_key");
  }
  if (rowString(row, "event_id") !== change.eventId) {
    throw corrupt("event_id");
  }
  if (rowString(row, "subject_key") !== changeSubjectKey(change.subject)) {
    throw corrupt("subject_key");
  }
  if (rowString(row, "kind") !== change.kind) {
    throw corrupt("kind");
  }
  if (rowNumber(row, "recorded_at") !== change.recordedAt) {
    throw corrupt("recorded_at");
  }
  return change;
}

function parseRevision(row: Row): WorldStateRevision {
  const revision = parseStored(
    () =>
      parseStoredWorldRevision(JSON.parse(rowString(row, "record_json"))),
    "record_json",
  );
  assertRevisionNumber(row, revision.revision);
  if (
    rowString(row, "partition_key") !==
    storedPartitionKey(
      revision.scope,
      revision.worldId,
      revision.generation,
    )
  ) {
    throw corrupt("partition_key");
  }
  return revision;
}

interface PreparedStatements {
  readonly healthCheck: StatementSync;
  readonly findObservation: StatementSync;
  readonly findObservationByIdempotencyKey: StatementSync;
  readonly hasNullSequenceForFactSource: StatementSync;
  readonly hasNonNullSequenceForFactSource: StatementSync;
  readonly hasNullObservedAtForFactSource: StatementSync;
  readonly latestFactSourceAssertionsBySequence: StatementSync;
  readonly latestFactSourceAssertionsByObservedAt: StatementSync;
  readonly allFactSourceObservations: StatementSync;
  readonly listActiveAssertions: StatementSync;
  readonly getProjection: StatementSync;
  readonly listTrackedProperties: StatementSync;
  readonly getCurrentRevision: StatementSync;
  readonly getRevisionRecord: StatementSync;
  readonly getSourceCursor: StatementSync;
  readonly appendObservation: StatementSync;
  readonly setObservationActive: StatementSync;
  readonly putProjection: StatementSync;
  readonly appendChange: StatementSync;
  readonly upsertRevision: StatementSync;
  readonly upsertPartition: StatementSync;
  readonly setSourceCursor: StatementSync;
}

const FACT_WHERE_SQL =
  "partition_key = ? AND subject_kind = ? AND subject_id = ? AND property_namespace = ? AND property_name = ?";
const FACT_SOURCE_ASSERTION_WHERE_SQL =
  `${FACT_WHERE_SQL} AND COALESCE(source_id, 'anonymous') = ? AND json_extract(observation_json, '$.kind') = 'assertion'`;

function createPreparedStatements(database: DatabaseSync): PreparedStatements {
  return {
    healthCheck: database.prepare("SELECT 1"),
    findObservation: database.prepare(
      "SELECT * FROM world_observations WHERE observation_id = ?",
    ),
    findObservationByIdempotencyKey: database.prepare(
      "SELECT * FROM world_observations WHERE partition_key = ? AND idempotency_key = ?",
    ),
    hasNullSequenceForFactSource: database.prepare(
      `SELECT 1 FROM world_observations
       WHERE ${FACT_SOURCE_ASSERTION_WHERE_SQL}
         AND source_sequence IS NULL
       LIMIT 1`,
    ),
    hasNonNullSequenceForFactSource: database.prepare(
      `SELECT 1 FROM world_observations
       WHERE ${FACT_SOURCE_ASSERTION_WHERE_SQL}
         AND source_sequence IS NOT NULL
       LIMIT 1`,
    ),
    hasNullObservedAtForFactSource: database.prepare(
      `SELECT 1 FROM world_observations
       WHERE ${FACT_SOURCE_ASSERTION_WHERE_SQL}
         AND source_sequence IS NULL
         AND json_extract(observation_json, '$.observedAt') IS NULL
       LIMIT 1`,
    ),
    latestFactSourceAssertionsBySequence: database.prepare(
      `SELECT * FROM world_observations
       WHERE ${FACT_SOURCE_ASSERTION_WHERE_SQL}
       ORDER BY source_sequence DESC, json_extract(observation_json, '$.observedAt') DESC, observation_id DESC`,
    ),
    latestFactSourceAssertionsByObservedAt: database.prepare(
      `SELECT *, json_extract(observation_json, '$.observedAt') AS _observed_at
       FROM world_observations
       WHERE ${FACT_SOURCE_ASSERTION_WHERE_SQL}
         AND source_sequence IS NULL
       ORDER BY json_extract(observation_json, '$.observedAt') DESC, observation_id DESC`,
    ),
    allFactSourceObservations: database.prepare(
      `SELECT * FROM world_observations
       WHERE ${FACT_WHERE_SQL}
         AND COALESCE(source_id, 'anonymous') = ?`,
    ),
    listActiveAssertions: database.prepare(
      `SELECT * FROM world_observations
       WHERE ${FACT_WHERE_SQL}
         AND active = 1`,
    ),
    getProjection: database.prepare(
      `SELECT * FROM world_projection WHERE ${FACT_WHERE_SQL}`,
    ),
    listTrackedProperties: database.prepare(
      `SELECT property_namespace, property_name FROM world_observations
       WHERE partition_key = ? AND subject_kind = ? AND subject_id = ?
       UNION
       SELECT property_namespace, property_name FROM world_projection
       WHERE partition_key = ? AND subject_kind = ? AND subject_id = ?`,
    ),
    getCurrentRevision: database.prepare(
      `SELECT revision, world_history_floors.revision_number AS history_floor
       FROM world_partitions LEFT JOIN world_history_floors USING (partition_key)
       WHERE partition_key = ?`,
    ),
    getRevisionRecord: database.prepare(
      "SELECT * FROM world_revisions WHERE partition_key = ? AND revision = ?",
    ),
    getSourceCursor: database.prepare(
      "SELECT cursor FROM world_source_cursors WHERE partition_key = ? AND source_id = ?",
    ),
    appendObservation: database.prepare(
      `INSERT INTO world_observations(
        observation_id, partition_key, scope_json,
        subject_kind, subject_id, property_namespace, property_name,
        source_id, source_sequence, active, late, superseded_by,
        accepted_revision, semantic_hash, idempotency_key,
        observation_json, observation_ref_json
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ),
    setObservationActive: database.prepare(
      "UPDATE world_observations SET active = ?, superseded_by = ? WHERE observation_id = ?",
    ),
    putProjection: database.prepare(
      `INSERT INTO world_projection(
        partition_key, subject_kind, subject_id,
        property_namespace, property_name, sort_key, status,
        origins_json, search_text, record_json
      ) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(partition_key, subject_kind, subject_id, property_namespace, property_name)
      DO UPDATE SET sort_key = excluded.sort_key,
                    status = excluded.status,
                    origins_json = excluded.origins_json,
                    search_text = excluded.search_text,
                    record_json = excluded.record_json`,
    ),
    appendChange: database.prepare(
      `INSERT INTO world_changes(
        event_id, partition_key, revision_number, recorded_at,
        subject_key, kind, event_json
      ) VALUES(?,?,?,?,?,?,?)`,
    ),
    upsertRevision: database.prepare(
      `INSERT INTO world_revisions(partition_key, revision, revision_number, record_json)
       VALUES(?,?,?,?)
       ON CONFLICT(partition_key, revision) DO UPDATE SET record_json = excluded.record_json`,
    ),
    upsertPartition: database.prepare(
      `INSERT INTO world_partitions(partition_key, revision)
       VALUES(?,?)
       ON CONFLICT(partition_key) DO UPDATE SET revision = excluded.revision`,
    ),
    setSourceCursor: database.prepare(
      `INSERT INTO world_source_cursors(partition_key, source_id, cursor)
       VALUES(?,?,?)
       ON CONFLICT(partition_key, source_id) DO UPDATE SET cursor = excluded.cursor`,
    ),
  };
}

function createTransaction(
  database: DatabaseSync,
  statements: PreparedStatements,
  providerId: string,
): WorldStoreTransaction {
  return {
    findObservation(observationId) {
      const row = statements.findObservation.get(observationId) as
        | Row
        | undefined;
      return row === undefined ? null : parseObservation(row, providerId);
    },

    findObservationByIdempotencyKey(partition, idempotencyKey) {
      const row = statements.findObservationByIdempotencyKey.get(
        sqlPartitionKey(partition),
        idempotencyKey,
      ) as Row | undefined;
      return row === undefined ? null : parseObservation(row, providerId);
    },

    latestSourceAssertion(address, sourceId) {
      const fact = factValues(address);
      const hasNullSequence = statements.hasNullSequenceForFactSource.get(
        ...fact,
        sourceId,
      );
      let latest: WorldStoredObservation | null = null;
      if (hasNullSequence === undefined) {
        // Every assertion for this (fact, source) carries a finite
        // source_sequence, so compareWorldObservationOrder ranks strictly by
        // source_sequence first and iteration can stop once it drops.
        let bestSequence: number | undefined;
        for (const rawRow of statements.latestFactSourceAssertionsBySequence.iterate(
          ...fact,
          sourceId,
        )) {
          const row = rawRow as Row;
          if (
            bestSequence !== undefined &&
            typeof row.source_sequence === "number" &&
            row.source_sequence < bestSequence
          ) {
            break;
          }
          const record = parseObservation(row, providerId);
          if (record.observation.kind !== "assertion") {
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
            bestSequence = record.observation.sourceSequence;
          }
        }
        return latest;
      }

      const hasNonNullSequence = statements.hasNonNullSequenceForFactSource.get(
        ...fact,
        sourceId,
      );
      const hasNullObservedAt =
        hasNonNullSequence === undefined
          ? statements.hasNullObservedAtForFactSource.get(...fact, sourceId)
          : undefined;
      if (hasNonNullSequence === undefined && hasNullObservedAt === undefined) {
        // Every assertion for this (fact, source) omits source_sequence and
        // carries a finite observedAt, so compareWorldObservationOrder ranks
        // strictly by observedAt first.
        let bestObservedAt: number | undefined;
        for (const rawRow of statements.latestFactSourceAssertionsByObservedAt.iterate(
          ...fact,
          sourceId,
        )) {
          const row = rawRow as Row;
          if (
            bestObservedAt !== undefined &&
            typeof row._observed_at === "number" &&
            row._observed_at < bestObservedAt
          ) {
            break;
          }
          const record = parseObservation(row, providerId);
          if (record.observation.kind !== "assertion") {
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
            bestObservedAt = record.observation.observedAt;
          }
        }
        return latest;
      }

      const rows = statements.allFactSourceObservations.all(
        ...fact,
        sourceId,
      ) as Row[];
      for (const row of rows) {
        const record = parseObservation(row, providerId);
        if (record.observation.kind !== "assertion") {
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
      const rows = statements.listActiveAssertions.all(
        ...factValues(address),
      ) as Row[];
      return rows
        .map((row) => parseObservation(row, providerId))
        .filter((record) => record.observation.kind === "assertion")
        .sort((left, right) =>
          compareWorldObservationOrder(
            left.observation,
            right.observation,
          ),
        );
    },

    getProjection(address) {
      const row = statements.getProjection.get(...factValues(address)) as
        | Row
        | undefined;
      return row === undefined ? null : parseProjection(row);
    },

    listProjections(query: WorldProjectionListQuery) {
      if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
        return { records: [] } satisfies WorldProjectionPage;
      }
      const subjectBranches = query.subjects !== undefined &&
        (query.subjects.length === 1 || (query.subjects.length > 1 && query.properties === undefined))
        ? [...new Map(query.subjects.map((subject) => [
            JSON.stringify([subject.kind, worldSubjectId(subject)]), subject,
          ])).values()]
        : [];
      const propertyBranches = query.subjects === undefined && query.properties !== undefined
        ? [...new Map(query.properties.map((property) => [
            worldPropertyKeyText(property), property,
          ])).values()]
        : [];
      // Each disjoint branch can seek and yield rows in sort_key order.
      // SQLite can merge them without scanning the partition's order index.
      const branches = subjectBranches.length > 0
        ? subjectBranches.map((subject) => ({
            query: { ...query, subjects: [subject] },
            index: " INDEXED BY world_projection_subject",
          }))
        : propertyBranches.length > 0
          ? propertyBranches.map((property) => ({
              query: { ...query, properties: [property] },
              index: " INDEXED BY world_projection_property",
            }))
          : [{
              query,
              index: query.propertyName === undefined ? "" : " INDEXED BY world_projection_property",
            }];
      const partition = partitionFilter(query.partition);
      const after = query.after === undefined
        ? []
        : [{ sql: "sort_key > ?", params: [query.after] }];
      const selections = branches.map((branch) => {
        const where = combineFilters([partition, ...projectionFilters(branch.query), ...after]);
        return {
          sql: `SELECT * FROM world_projection${branch.index} WHERE ${where.sql}`,
          params: where.params,
        };
      });
      const rows = database
        .prepare(
          `${selections.map((selection) => selection.sql).join(" UNION ALL ")}
           ORDER BY sort_key
           LIMIT ?`,
        )
        .all(...selections.flatMap((selection) => selection.params), query.limit + 1) as Row[];
      const records = rows.map(parseProjection);
      const page = records.slice(0, query.limit);
      const nextCursor =
        records.length > query.limit
          ? worldStateResourceId(
              addressOfRecord(page[page.length - 1]),
            )
          : undefined;
      return {
        records: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      } satisfies WorldProjectionPage;
    },

    listTrackedProperties(partition, subject) {
      const partitionKey = sqlPartitionKey(partition);
      const subjectId = worldSubjectId(subject);
      const rows = statements.listTrackedProperties.all(
        partitionKey,
        subject.kind,
        subjectId,
        partitionKey,
        subject.kind,
        subjectId,
      ) as Row[];
      const properties = new Map<string, WorldPropertyKey>();
      for (const row of rows) {
        const property = {
          namespace: rowString(row, "property_namespace"),
          name: rowString(row, "property_name"),
        };
        properties.set(worldPropertyKeyText(property), property);
      }
      return [...properties.entries()]
        .sort(([left], [right]) => compareWorldText(left, right))
        .map(([, property]) => property);
    },

    getCurrentRevision(partition) {
      const row = statements.getCurrentRevision.get(
        sqlPartitionKey(partition),
      ) as Row | undefined;
      if (row === undefined) {
        return {
          revision: worldRevisionToken(0),
          number: 0,
        } satisfies WorldRevisionState;
      }
      const number = rowNumber(row, "revision");
      if (!Number.isSafeInteger(number) || number < 0) {
        throw corrupt("revision");
      }
      return {
        revision: worldRevisionToken(number),
        number,
        ...(row.history_floor === null ? {} : { historyFloor: rowNumber(row, "history_floor") }),
      } satisfies WorldRevisionState;
    },

    getRevisionRecord(partition, revision) {
      const row = statements.getRevisionRecord.get(
        sqlPartitionKey(partition),
        revision,
      ) as Row | undefined;
      return row === undefined ? null : parseRevision(row);
    },

    listChanges(query: WorldChangeListQuery): WorldChangePage {
      if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
        return { changes: [] } satisfies WorldChangePage;
      }
      const where = combineFilters([
        partitionFilter(query.partition),
        ...(query.afterRevisionNumber === undefined
          ? []
          : [
              {
                sql: "revision_number > ?",
                params: [query.afterRevisionNumber],
              },
            ]),
        ...(query.untilRevisionNumber === undefined
          ? []
          : [
              {
                sql: "revision_number <= ?",
                params: [query.untilRevisionNumber],
              },
            ]),
        ...(query.since === undefined
          ? []
          : [{ sql: "recorded_at >= ?", params: [query.since] }]),
        ...(query.until === undefined
          ? []
          : [{ sql: "recorded_at <= ?", params: [query.until] }]),
        ...(query.subjects === undefined
          ? []
          : [inFilter("subject_key", query.subjects.map(changeSubjectKey))]),
        ...(query.kinds === undefined
          ? []
          : [inFilter("kind", [...query.kinds])]),
      ]);

      let cursorRowId = 0;
      if (query.after !== undefined) {
        const cursor = database
          .prepare(
            `SELECT row_id FROM world_changes
             WHERE ${where.sql} AND event_id = ?`,
          )
          .get(...where.params, query.after) as Row | undefined;
        if (cursor === undefined) {
          return { changes: [] } satisfies WorldChangePage;
        }
        cursorRowId = rowNumber(cursor, "row_id");
      }

      const rows = database
        .prepare(
          `SELECT * FROM world_changes
           WHERE ${where.sql} AND row_id > ?
           ORDER BY row_id
           LIMIT ?`,
        )
        .all(
          ...where.params,
          cursorRowId,
          query.limit + 1,
        ) as Row[];
      const changes = rows.map(parseChange);
      const page = changes.slice(0, query.limit);
      const nextCursor =
        changes.length > query.limit
          ? page[page.length - 1].eventId
          : undefined;
      return {
        changes: page,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      } satisfies WorldChangePage;
    },

    getSourceCursor(partition, sourceId) {
      const row = statements.getSourceCursor.get(
        sqlPartitionKey(partition),
        sourceId,
      ) as Row | undefined;
      return row === undefined ? undefined : rowString(row, "cursor");
    },

    appendObservation(record) {
      try {
        statements.appendObservation.run(
          record.observation.observationId,
          sqlPartitionKey(addressOfStored(record)),
          JSON.stringify(record.scope),
          record.observation.subject.kind,
          worldSubjectId(record.observation.subject),
          record.observation.property.namespace,
          record.observation.property.name,
          record.observation.source.sourceId ?? null,
          record.observation.sourceSequence ?? null,
          record.active ? 1 : 0,
          record.late ? 1 : 0,
          record.supersededBy ?? null,
          record.acceptedRevision,
          record.semanticHash,
          record.observation.idempotencyKey ?? null,
          JSON.stringify(record.observation),
          JSON.stringify(record.observationRef),
        );
      } catch (error) {
        throw storageError(
          "could not persist world observation",
          error,
          !isConstraintError(error),
        );
      }
    },

    setObservationActive(observationId, active, supersededBy) {
      const result = statements.setObservationActive.run(
        active ? 1 : 0,
        supersededBy ?? null,
        observationId,
      );
      if (Number(result.changes) === 0) {
        throw storageError(
          `observation ${observationId} does not exist`,
          undefined,
          false,
        );
      }
    },

    putProjection(record) {
      const address = addressOfRecord(record);
      statements.putProjection.run(
        sqlPartitionKey(address),
        address.subject.kind,
        worldSubjectId(address.subject),
        address.property.namespace,
        address.property.name,
        worldStateResourceId(address),
        record.state.status,
        JSON.stringify(worldProjectionOrigins(record.state)),
        worldProjectionSearchText(record),
        JSON.stringify(record),
      );
    },

    appendChange(event) {
      const revision = worldRevisionNumber(event.revision);
      if (revision === null) {
        throw storageError(
          "change event has an invalid revision",
          undefined,
          false,
        );
      }
      try {
        statements.appendChange.run(
          event.eventId,
          sqlPartitionKey(partitionOfChange(event)),
          revision,
          event.recordedAt,
          changeSubjectKey(event.subject),
          event.kind,
          JSON.stringify(event),
        );
      } catch (error) {
        throw storageError(
          "could not persist world change",
          error,
          !isConstraintError(error),
        );
      }
    },

    appendRevision(revision) {
      const number = worldRevisionNumber(revision.revision);
      if (number === null) {
        throw storageError(
          "revision token is not well formed",
          undefined,
          false,
        );
      }
      const scope = normalizeWorldFactScope(revision.scope);
      const partition: WorldPartition = {
        scope,
        worldId: revision.worldId,
        generation: revision.generation,
      };
      const key = sqlPartitionKey(partition);
      const current = statements.getCurrentRevision.get(key) as
        | Row
        | undefined;
      if (current !== undefined && number < rowNumber(current, "revision")) {
        throw storageError(
          "revision must not move backwards",
          undefined,
          false,
        );
      }
      statements.upsertRevision.run(
        key,
        revision.revision,
        number,
        JSON.stringify(revision),
      );
      statements.upsertPartition.run(key, number);
    },

    setSourceCursor(partition, sourceId, cursor) {
      statements.setSourceCursor.run(
        sqlPartitionKey(partition),
        sourceId,
        cursor,
      );
    },
  };
}

function isConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /constraint/i.test(error.message)
  );
}

export interface SqliteWorldStoreOptions {
  readonly filePath: string;
  readonly providerId?: string;
  /** Override SQLite's automatic WAL checkpoint threshold. Zero disables it. */
  readonly walAutoCheckpointPages?: number;

  /**
   * Maximum accepted duration of one write transaction. The checkpoint runs
   * before commit, so an over-limit transaction rolls back atomically.
   */
  readonly maxTransactionDurationMs?: number;
  /**
   * Direct stores prune only on request. File-backed workers supply defaults
   * for omitted fields. Zero disables the corresponding retention operation.
   */
  readonly retention?: {
    readonly maxChangesPerPartition?: number;
    readonly maxRevisionsPerPartition?: number;
    /** Number of successful ingests between worker maintenance passes. */
    readonly pruneEveryWrites?: number;
    readonly incrementalVacuumPages?: number;
  } | undefined;
}

export function createSqliteWorldStore(
  options: SqliteWorldStoreOptions,
) {
  return openSqliteWorldStore(options).store;
}

function validateRetentionBounds(retention: {
  readonly maxChangesPerPartition: number;
  readonly maxRevisionsPerPartition: number;
  readonly pruneEveryWrites: number;
  readonly incrementalVacuumPages: number;
}): void {
  for (const [field, value, max] of [
    ["maxChangesPerPartition", retention.maxChangesPerPartition, Number.MAX_SAFE_INTEGER],
    ["maxRevisionsPerPartition", retention.maxRevisionsPerPartition, Number.MAX_SAFE_INTEGER],
    ["pruneEveryWrites", retention.pruneEveryWrites, Number.MAX_SAFE_INTEGER],
    ["incrementalVacuumPages", retention.incrementalVacuumPages, 2_147_483_647],
  ] as const) {
    if (!Number.isInteger(value) || value < 0 || value > max) {
      throw new DomainProviderError(
        "invalid_input",
        `${field} must be an integer between 0 and ${max}`,
        { details: { field: `retention.${field}` } },
      );
    }
  }
}

interface WorldHistoryPruneStats {
  readonly prunedChanges: number;
  readonly prunedRevisions: number;
  readonly prunedObservations: number;
}

function runWorldHistoryPrune(
  database: DatabaseSync,
  bounds: {
    readonly maxChangesPerPartition: number;
    readonly maxRevisionsPerPartition: number;
  },
): WorldHistoryPruneStats {
  if (bounds.maxChangesPerPartition === 0 && bounds.maxRevisionsPerPartition === 0) {
    return { prunedChanges: 0, prunedRevisions: 0, prunedObservations: 0 };
  }
  const changeCutoff = database.prepare(
    `SELECT row_id FROM world_changes WHERE partition_key = ?
     ORDER BY row_id DESC LIMIT 1 OFFSET ?`,
  );
  const removedChangeRevision = database.prepare(
    `SELECT MAX(revision_number) AS floor FROM world_changes
     WHERE partition_key = ? AND row_id < ?`,
  );
  const deleteChanges = database.prepare(
    "DELETE FROM world_changes WHERE partition_key = ? AND row_id < ?",
  );
  const revisionCutoff = database.prepare(
    `SELECT revision_number FROM world_revisions WHERE partition_key = ?
     ORDER BY revision_number DESC LIMIT 1 OFFSET ?`,
  );
  const deleteRevisions = database.prepare(
    "DELETE FROM world_revisions WHERE partition_key = ? AND revision_number < ?",
  );
  const deleteObservations = database.prepare(
    `DELETE FROM world_observations
     WHERE partition_key = ? AND active = 0
       AND accepted_revision = 'r' || CAST(substr(accepted_revision, 2) AS INTEGER)
       AND CAST(substr(accepted_revision, 2) AS INTEGER) BETWEEN 0 AND ?`,
  );
  const saveFloor = database.prepare(
    `INSERT INTO world_history_floors(partition_key, revision_number) VALUES (?, ?)
     ON CONFLICT(partition_key) DO UPDATE SET
       revision_number = MAX(revision_number, excluded.revision_number)`,
  );
  let prunedChanges = 0;
  let prunedRevisions = 0;
  let prunedObservations = 0;
  for (const partition of database.prepare("SELECT partition_key FROM world_partitions").all()) {
    const key = rowString(partition, "partition_key");
    let floor = 0;
    if (bounds.maxChangesPerPartition > 0) {
      const cutoff = changeCutoff.get(key, bounds.maxChangesPerPartition - 1);
      if (cutoff !== undefined) {
        const rowId = rowNumber(cutoff, "row_id");
        // Reconstruction rewinds changes strictly after its target.
        // The newest deleted change sets the earliest safe target.
        floor = Number(removedChangeRevision.get(key, rowId)?.floor ?? 0);
        prunedChanges += Number(deleteChanges.run(key, rowId).changes);
      }
    }
    if (bounds.maxRevisionsPerPartition > 0) {
      const cutoff = revisionCutoff.get(key, bounds.maxRevisionsPerPartition - 1);
      if (cutoff !== undefined) {
        const oldestRetained = rowNumber(cutoff, "revision_number");
        const deleted = Number(deleteRevisions.run(key, oldestRetained).changes);
        if (deleted !== 0) {
          prunedRevisions += deleted;
          floor = Math.max(floor, oldestRetained);
        }
      }
    }
    if (floor > 0) {
      saveFloor.run(key, floor);
      prunedObservations += Number(deleteObservations.run(key, floor - 1).changes);
    }
  }
  return { prunedChanges, prunedRevisions, prunedObservations };
}

function measureSqliteFileBytes(filePath: string): number {
  let total = existsSync(filePath) ? statSync(filePath).size : 0;
  const walPath = `${filePath}-wal`;
  if (existsSync(walPath)) {
    total += statSync(walPath).size;
  }
  return total;
}

export interface SqliteWorldProjectionFilterTarget {
  readonly partitionKey: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly propertyNamespace: string;
  readonly propertyName: string;
}

export interface SqliteWorldCompactionOptions {
  readonly filePath: string;
  readonly providerId?: string;
  readonly retention?: {
    readonly maxChangesPerPartition?: number;
    readonly maxRevisionsPerPartition?: number;
  };
  /**
   * Optional game-agnostic predicate selecting projection rows (and their
   * observations) to remove during offline compaction. Affected partitions
   * advance their history floor to the current revision so historical rewind
   * never reconstructs purged projections.
   */
  readonly pruneProjectionFilter?: (
    record: SqliteWorldProjectionFilterTarget,
  ) => boolean;
}

export interface SqliteWorldCompactionResult {
  readonly filePath: string;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly pageCountBefore: number;
  readonly pageCountAfter: number;
  readonly freelistBefore: number;
  readonly freelistAfter: number;
  readonly autoVacuumBefore: number;
  readonly autoVacuumAfter: number;
  readonly prunedProjections: number;
  readonly prunedChanges: number;
  readonly prunedRevisions: number;
  readonly prunedObservations: number;
}

/**
 * Offline maintenance compaction for a file-backed World Model SQLite store.
 *
 * Prunes excess history (and optional filtered projections), upgrades legacy
 * `auto_vacuum = NONE` databases to `INCREMENTAL`, runs `VACUUM` + WAL
 * truncation outside any transaction to physically reclaim disk pages, and
 * returns factual before/after storage metrics.
 */
export function compactSqliteWorldDatabase(
  options: SqliteWorldCompactionOptions,
): SqliteWorldCompactionResult {
  const filePath = options.filePath;
  if (typeof filePath !== "string" || filePath.trim().length === 0 || filePath === ":memory:") {
    throw new DomainProviderError(
      "invalid_input",
      "filePath must be a non-empty file path (not :memory:)",
      { details: { field: "filePath" } },
    );
  }
  if (!existsSync(filePath)) {
    throw new DomainProviderError(
      "invalid_input",
      "world database file does not exist",
      { details: { field: "filePath" } },
    );
  }
  const maxChangesPerPartition =
    options.retention?.maxChangesPerPartition ??
    DEFAULT_SQLITE_WORLD_WORKER_RETENTION.maxChangesPerPartition;
  const maxRevisionsPerPartition =
    options.retention?.maxRevisionsPerPartition ??
    DEFAULT_SQLITE_WORLD_WORKER_RETENTION.maxRevisionsPerPartition;
  validateRetentionBounds({
    maxChangesPerPartition,
    maxRevisionsPerPartition,
    pruneEveryWrites: 0,
    incrementalVacuumPages: 0,
  });

  const bytesBefore = measureSqliteFileBytes(filePath);
  const database = new DatabaseSync(filePath);
  let pageCountBefore = 0;
  let pageCountAfter = 0;
  let freelistBefore = 0;
  let freelistAfter = 0;
  let autoVacuumBefore = 0;
  let autoVacuumAfter = 0;
  let prunedProjections = 0;
  let prunedFilterObservations = 0;
  let historyStats: WorldHistoryPruneStats = {
    prunedChanges: 0,
    prunedRevisions: 0,
    prunedObservations: 0,
  };
  try {
    database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const metaTable = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'world_meta'")
      .get();
    if (metaTable === undefined) {
      throw storageError("file is not a Ludens world SQLite database", undefined, false);
    }
    const versionRow = database
      .prepare("SELECT value FROM world_meta WHERE key = 'schema_version'")
      .get();
    const version = versionRow === undefined ? undefined : String(versionRow.value);
    if (version !== String(WORLD_STORE_SCHEMA_VERSION)) {
      throw new DomainProviderError(
        "storage_error",
        `unsupported world store schema version ${version ?? "missing"}`,
        { details: { schemaVersion: version ?? null } },
      );
    }
    if (options.providerId !== undefined) {
      const providerRow = database
        .prepare("SELECT value FROM world_meta WHERE key = 'provider_id'")
        .get();
      const storedProviderId = providerRow === undefined ? undefined : String(providerRow.value);
      if (storedProviderId !== undefined && storedProviderId !== options.providerId) {
        throw new DomainProviderError(
          "storage_error",
          `world store belongs to provider ${storedProviderId}, not ${options.providerId}`,
          { details: { storedProviderId, providerId: options.providerId } },
        );
      }
    }

    pageCountBefore = Number(database.prepare("PRAGMA page_count").get()?.page_count ?? 0);
    freelistBefore = Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);
    autoVacuumBefore = Number(database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? 0);

    database.exec("BEGIN IMMEDIATE");
    if (options.pruneProjectionFilter !== undefined) {
      const projectionRows = database
        .prepare(
          `SELECT partition_key, subject_kind, subject_id, property_namespace, property_name
           FROM world_projection`,
        )
        .all();
      const deleteProjection = database.prepare(
        `DELETE FROM world_projection
         WHERE partition_key = ?
           AND subject_kind = ?
           AND subject_id = ?
           AND property_namespace = ?
           AND property_name = ?`,
      );
      const deleteFactObservations = database.prepare(
        `DELETE FROM world_observations
         WHERE partition_key = ?
           AND subject_kind = ?
           AND subject_id = ?
           AND property_namespace = ?
           AND property_name = ?`,
      );
      const affectedPartitions = new Set<string>();
      for (const row of projectionRows) {
        const target: SqliteWorldProjectionFilterTarget = {
          partitionKey: rowString(row, "partition_key"),
          subjectKind: rowString(row, "subject_kind"),
          subjectId: rowString(row, "subject_id"),
          propertyNamespace: rowString(row, "property_namespace"),
          propertyName: rowString(row, "property_name"),
        };
        if (!options.pruneProjectionFilter(target)) continue;
        prunedProjections += Number(
          deleteProjection.run(
            target.partitionKey,
            target.subjectKind,
            target.subjectId,
            target.propertyNamespace,
            target.propertyName,
          ).changes,
        );
        prunedFilterObservations += Number(
          deleteFactObservations.run(
            target.partitionKey,
            target.subjectKind,
            target.subjectId,
            target.propertyNamespace,
            target.propertyName,
          ).changes,
        );
        affectedPartitions.add(target.partitionKey);
      }
      if (affectedPartitions.size > 0) {
        const readPartitionRev = database.prepare(
          "SELECT revision FROM world_partitions WHERE partition_key = ?",
        );
        const saveFloor = database.prepare(
          `INSERT INTO world_history_floors(partition_key, revision_number) VALUES (?, ?)
           ON CONFLICT(partition_key) DO UPDATE SET
             revision_number = MAX(revision_number, excluded.revision_number)`,
        );
        for (const partitionKey of affectedPartitions) {
          const revRow = readPartitionRev.get(partitionKey);
          const revision = revRow === undefined ? 0 : rowNumber(revRow, "revision");
          if (revision > 0) {
            saveFloor.run(partitionKey, revision);
          }
        }
      }
    }

    historyStats = runWorldHistoryPrune(database, {
      maxChangesPerPartition,
      maxRevisionsPerPartition,
    });
    database.exec("COMMIT");

    if (autoVacuumBefore !== 2) {
      database.exec("PRAGMA auto_vacuum = INCREMENTAL");
    }
    database.exec("VACUUM");
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");

    pageCountAfter = Number(database.prepare("PRAGMA page_count").get()?.page_count ?? 0);
    freelistAfter = Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);
    autoVacuumAfter = Number(database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? 0);
  } catch (error) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure; rollback failure is secondary.
      }
    }
    if (isDomainProviderError(error)) {
      throw error;
    }
    throw storageError("world database compaction failed", error);
  } finally {
    database.close();
  }

  const bytesAfter = measureSqliteFileBytes(filePath);
  return Object.freeze({
    filePath,
    bytesBefore,
    bytesAfter,
    pageCountBefore,
    pageCountAfter,
    freelistBefore,
    freelistAfter,
    autoVacuumBefore,
    autoVacuumAfter,
    prunedProjections,
    prunedChanges: historyStats.prunedChanges,
    prunedRevisions: historyStats.prunedRevisions,
    prunedObservations: historyStats.prunedObservations + prunedFilterObservations,
  });
}

export function openSqliteWorldStore(
  options: SqliteWorldStoreOptions,
  beforeCommit?: () => void,
) {
  const providerId = options.providerId ?? DEFAULT_SQLITE_WORLD_PROVIDER_ID;
  const { walAutoCheckpointPages, retention } = options;
  const {
    maxChangesPerPartition = 0,
    maxRevisionsPerPartition = 0,
    pruneEveryWrites = 0,
    incrementalVacuumPages = 0,
  } = retention ?? {};
  validateRetentionBounds({
    maxChangesPerPartition,
    maxRevisionsPerPartition,
    pruneEveryWrites,
    incrementalVacuumPages,
  });
  if (
    walAutoCheckpointPages !== undefined &&
    (!Number.isInteger(walAutoCheckpointPages) ||
      walAutoCheckpointPages < 0 ||
      walAutoCheckpointPages > 2_147_483_647)
  ) {
    throw new DomainProviderError(
      "invalid_input",
      "walAutoCheckpointPages must be a nonnegative 32-bit integer",
      { details: { field: "walAutoCheckpointPages" } },
    );
  }
  const maxTransactionDurationMs =
    options.maxTransactionDurationMs ??
    DEFAULT_MAX_TRANSACTION_DURATION_MS;
  if (
    !Number.isSafeInteger(maxTransactionDurationMs) ||
    maxTransactionDurationMs < 1
  ) {
    throw new DomainProviderError(
      "invalid_input",
      "maxTransactionDurationMs must be a positive safe integer",
    );
  }
  if (options.filePath !== ":memory:") {
    mkdirSync(dirname(options.filePath), { recursive: true });
  }
  const database = new DatabaseSync(options.filePath);
  let statements: PreparedStatements;
  let incrementalVacuum: boolean;
  try {
    if (
      options.filePath !== ":memory:" &&
      database.prepare("PRAGMA page_count").get()?.page_count === 0
    ) {
      database.exec("PRAGMA auto_vacuum = INCREMENTAL");
    }
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (walAutoCheckpointPages !== undefined) {
      database.exec(`PRAGMA wal_autocheckpoint = ${walAutoCheckpointPages}`);
    }
    applyWorldStoreSchema(database, providerId);
    statements = createPreparedStatements(database);
    incrementalVacuum = incrementalVacuumPages > 0 &&
      database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum === 2;
  } catch (error) {
    try {
      database.close();
    } catch {
      // Preserve the schema/identity failure; close is secondary.
    }
    throw error;
  }

  let closing = false;
  let closed = false;
  let tail: Promise<void> = Promise.resolve();
  let closePromise: Promise<void> | undefined;
  function enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    if (closing) {
      return Promise.reject(unavailable("provider is closing"));
    }
    const run = tail.then(work);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  const store: WorldStore & { pruneHistory(): Promise<void> } = {
    providerId,

    async health(): Promise<ProviderHealth> {
      if (closing || closed) {
        return { status: "unavailable", reason: "provider is closing" };
      }
      try {
        statements.healthCheck.get();
        return { status: "healthy" };
      } catch {
        return {
          status: "unavailable",
          reason: "world database is not readable",
        };
      }
    },

    transaction(work, transactionOptions) {
      return enqueue(async () => {
        const startedAt = Date.now();
        try {
          transactionOptions?.signal?.throwIfAborted();
          database.exec("BEGIN IMMEDIATE");
          const result = await work(
            createTransaction(database, statements, providerId),
          );
          transactionOptions?.signal?.throwIfAborted();
          const elapsedMs = Date.now() - startedAt;
          if (elapsedMs > maxTransactionDurationMs) {
            throw new DomainProviderError(
              "storage_error",
              "world transaction exceeded its duration limit",
              {
                retryable: true,
                details: {
                  elapsedMs,
                  maxTransactionDurationMs,
                },
              },
            );
          }
          beforeCommit?.();
          database.exec("COMMIT");
          return result;
        } catch (error) {
          try {
            database.exec("ROLLBACK");
          } catch {
            // Preserve the original failure; rollback failure is secondary.
          }
          if (
            isDomainProviderError(error) ||
            isAbortError(error) ||
            transactionOptions?.signal?.aborted === true
          ) {
            throw error;
          }
          throw storageError("world transaction failed", error);
        }
      });
    },

    pruneHistory() {
      return enqueue(() => {
        if (maxChangesPerPartition === 0 && maxRevisionsPerPartition === 0 && !incrementalVacuum) {
          return;
        }
        try {
          database.exec("BEGIN IMMEDIATE");
          runWorldHistoryPrune(database, {
            maxChangesPerPartition,
            maxRevisionsPerPartition,
          });
          database.exec("COMMIT");
          if (incrementalVacuum && Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count) > 0) {
            database.exec(`PRAGMA incremental_vacuum(${incrementalVacuumPages})`);
          }
        } catch (error) {
          if (database.isTransaction) database.exec("ROLLBACK");
          throw storageError("world history maintenance failed", error);
        }
      });
    },

    close() {
      if (closePromise === undefined) {
        closing = true;
        closePromise = (async () => {
          await tail;
          database.close();
          closed = true;
        })();
      }
      return closePromise;
    },
  };
  return {
    store,
    pruneEveryWrites,
    checkpointWal() {
      const result = database.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      return result?.log === result?.checkpointed;
    },
  };
}

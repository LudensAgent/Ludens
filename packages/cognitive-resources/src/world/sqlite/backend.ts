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

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  DomainProviderError,
  isDomainProviderError,
  parseResourceRef,
  parseResourceScope,
  type ProviderHealth,
  type ResourceRef,
  type ResourceScope,
} from "@ludens/cognitive-resources/contracts";
import {
  normalizeGeneration,
  normalizeWorldFactScope,
  worldFactScopeId,
  worldSubjectId,
  type WorldFactScope,
  type WorldSubjectRef,
} from "@ludens/cognitive-resources/world/identity";
import {
  worldPropertyKeyText,
  type WorldPropertyKey,
  type WorldPropertyValue,
} from "@ludens/cognitive-resources/world/property";
import {
  compareWorldObservationOrder,
  worldProjectionOrigins,
  worldProjectionSearchText,
} from "@ludens/cognitive-resources/world/projection";
import {
  worldRevisionNumber,
  worldRevisionToken,
  type WorldChangeEvent,
  type WorldKnowledgeState,
  type WorldStateRevision,
} from "@ludens/cognitive-resources/world/state";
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
} from "@ludens/cognitive-resources/world/ports";
import {
  compareWorldText,
  worldStateResourceId,
  worldSubjectResourceId,
} from "@ludens/cognitive-resources/world/ports";
import {
  parseStoredWorldChange,
  parseStoredWorldProjection,
  parseStoredWorldRevision,
  parseWorldObservation,
} from "@ludens/cognitive-resources/world/validation";
import { worldObservationSemanticHash } from "@ludens/cognitive-resources/world/acceptance";
import { applyWorldStoreSchema } from "@ludens/cognitive-resources/world/sqlite/schema";

const DEFAULT_PROVIDER_ID = "world:sqlite";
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

function factFilter(address: WorldFactAddress): SqlFilter {
  return {
    sql: FACT_COLUMNS.map((column) => `${column} = ?`).join(" AND "),
    params: factValues(address),
  };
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
  if (query.text !== undefined) {
    filters.push({
      sql: "instr(search_text, ?) > 0",
      params: [query.text.toLowerCase()],
    });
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

function createTransaction(
  database: DatabaseSync,
  providerId: string,
): WorldStoreTransaction {
  return {
    findObservation(observationId) {
      const row = database
        .prepare(
          "SELECT * FROM world_observations WHERE observation_id = ?",
        )
        .get(observationId) as Row | undefined;
      return row === undefined ? null : parseObservation(row, providerId);
    },

    findObservationByIdempotencyKey(partition, idempotencyKey) {
      const row = database
        .prepare(
          "SELECT * FROM world_observations WHERE partition_key = ? AND idempotency_key = ?",
        )
        .get(
          sqlPartitionKey(partition),
          idempotencyKey,
        ) as Row | undefined;
      return row === undefined ? null : parseObservation(row, providerId);
    },

    latestSourceAssertion(address, sourceId) {
      const where = combineFilters([
        factFilter(address),
        {
          sql: "COALESCE(source_id, 'anonymous') = ?",
          params: [sourceId],
        },
      ]);
      const rows = database
        .prepare(
          `SELECT * FROM world_observations WHERE ${where.sql}`,
        )
        .all(...where.params) as Row[];
      let latest: WorldStoredObservation | null = null;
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
      const where = combineFilters([
        factFilter(address),
        { sql: "active = 1", params: [] },
      ]);
      const rows = database
        .prepare(
          `SELECT * FROM world_observations WHERE ${where.sql}`,
        )
        .all(...where.params) as Row[];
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
      const where = factFilter(address);
      const row = database
        .prepare(
          `SELECT * FROM world_projection WHERE ${where.sql}`,
        )
        .get(...where.params) as Row | undefined;
      return row === undefined ? null : parseProjection(row);
    },

    listProjections(query: WorldProjectionListQuery) {
      if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
        return { records: [] } satisfies WorldProjectionPage;
      }
      const where = combineFilters([
        partitionFilter(query.partition),
        ...projectionFilters(query),
        ...(query.after === undefined
          ? []
          : [{ sql: "sort_key > ?", params: [query.after] }]),
      ]);
      const rows = database
        .prepare(
          `SELECT * FROM world_projection
           WHERE ${where.sql}
           ORDER BY sort_key
           LIMIT ?`,
        )
        .all(...where.params, query.limit + 1) as Row[];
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

    listTrackedSubjects(partition, after, limit) {
      const key = sqlPartitionKey(partition);
      const observationRows = database
        .prepare(
          "SELECT * FROM world_observations WHERE partition_key = ?",
        )
        .all(key) as Row[];
      const projectionRows = database
        .prepare(
          "SELECT * FROM world_projection WHERE partition_key = ?",
        )
        .all(key) as Row[];
      const subjects = new Map<string, WorldSubjectRef>();
      for (const row of observationRows) {
        const subject = parseObservation(row, providerId).observation.subject;
        subjects.set(worldSubjectResourceId(subject), subject);
      }
      for (const row of projectionRows) {
        // Projection wins over the observation copy, matching the in-memory
        // store's last-write precedence.
        const subject = parseProjection(row).subject;
        subjects.set(worldSubjectResourceId(subject), subject);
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
      const rows = database
        .prepare(
          `SELECT property_namespace, property_name FROM world_observations
           WHERE partition_key = ? AND subject_kind = ? AND subject_id = ?
           UNION
           SELECT property_namespace, property_name FROM world_projection
           WHERE partition_key = ? AND subject_kind = ? AND subject_id = ?`,
        )
        .all(
          sqlPartitionKey(partition),
          subject.kind,
          worldSubjectId(subject),
          sqlPartitionKey(partition),
          subject.kind,
          worldSubjectId(subject),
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
      const row = database
        .prepare(
          "SELECT revision FROM world_partitions WHERE partition_key = ?",
        )
        .get(sqlPartitionKey(partition)) as Row | undefined;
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
      } satisfies WorldRevisionState;
    },

    getRevisionRecord(partition, revision) {
      const row = database
        .prepare(
          "SELECT * FROM world_revisions WHERE partition_key = ? AND revision = ?",
        )
        .get(sqlPartitionKey(partition), revision) as Row | undefined;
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
      const row = database
        .prepare(
          "SELECT cursor FROM world_source_cursors WHERE partition_key = ? AND source_id = ?",
        )
        .get(
          sqlPartitionKey(partition),
          sourceId,
        ) as Row | undefined;
      return row === undefined ? undefined : rowString(row, "cursor");
    },

    appendObservation(record) {
      try {
        database
          .prepare(
            `INSERT INTO world_observations(
              observation_id, partition_key, scope_json,
              subject_kind, subject_id, property_namespace, property_name,
              source_id, source_sequence, active, late, superseded_by,
              accepted_revision, semantic_hash, idempotency_key,
              observation_json, observation_ref_json
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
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
      const result = database
        .prepare(
          "UPDATE world_observations SET active = ?, superseded_by = ? WHERE observation_id = ?",
        )
        .run(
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
      database
        .prepare(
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
        )
        .run(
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
        database
          .prepare(
            `INSERT INTO world_changes(
              event_id, partition_key, revision_number, recorded_at,
              subject_key, kind, event_json
            ) VALUES(?,?,?,?,?,?,?)`,
          )
          .run(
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
      const current = database
        .prepare(
          "SELECT revision FROM world_partitions WHERE partition_key = ?",
        )
        .get(key) as Row | undefined;
      if (current !== undefined && number < rowNumber(current, "revision")) {
        throw storageError(
          "revision must not move backwards",
          undefined,
          false,
        );
      }
      database
        .prepare(
          `INSERT INTO world_revisions(partition_key, revision, revision_number, record_json)
           VALUES(?,?,?,?)
           ON CONFLICT(partition_key, revision) DO UPDATE SET record_json = excluded.record_json`,
        )
        .run(key, revision.revision, number, JSON.stringify(revision));
      database
        .prepare(
          `INSERT INTO world_partitions(partition_key, revision)
           VALUES(?,?)
           ON CONFLICT(partition_key) DO UPDATE SET revision = excluded.revision`,
        )
        .run(key, number);
    },

    setSourceCursor(partition, sourceId, cursor) {
      database
        .prepare(
          `INSERT INTO world_source_cursors(partition_key, source_id, cursor)
           VALUES(?,?,?)
           ON CONFLICT(partition_key, source_id) DO UPDATE SET cursor = excluded.cursor`,
        )
        .run(sqlPartitionKey(partition), sourceId, cursor);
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

  /**
   * Maximum accepted duration of one write transaction. The checkpoint runs
   * before commit, so an over-limit transaction rolls back atomically.
   */
  readonly maxTransactionDurationMs?: number;
}

export function createSqliteWorldStore(
  options: SqliteWorldStoreOptions,
): WorldStore {
  const providerId = options.providerId ?? DEFAULT_PROVIDER_ID;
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
  try {
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = FULL");
    database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    applyWorldStoreSchema(database, providerId);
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

  return {
    providerId,

    async health(): Promise<ProviderHealth> {
      if (closing || closed) {
        return { status: "unavailable", reason: "provider is closing" };
      }
      try {
        database.prepare("SELECT 1").get();
        return { status: "healthy" };
      } catch {
        return {
          status: "unavailable",
          reason: "world database is not readable",
        };
      }
    },

    transaction(work, transactionOptions) {
      if (closing) {
        return Promise.reject(unavailable("provider is closing"));
      }
      const run = tail.then(async () => {
        const startedAt = Date.now();
        try {
          transactionOptions?.signal?.throwIfAborted();
          database.exec("BEGIN IMMEDIATE");
          const result = await work(createTransaction(database, providerId));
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
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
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
}

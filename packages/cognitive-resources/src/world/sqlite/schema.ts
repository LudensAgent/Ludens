/**
 * SQLite schema for the persistent World Model store.
 *
 * Accepted observations, current projections, changes, revisions and source
 * cursors are canonical L5 records. Raw Adapter payloads are not stored here.
 * The schema version is validated before tables are touched; an unknown newer
 * database fails closed.
 */

import type { DatabaseSync } from "node:sqlite";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";

export const WORLD_STORE_SCHEMA_VERSION = 1;

const META_SQL = `
CREATE TABLE IF NOT EXISTS world_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const TABLES_SQL = `
CREATE TABLE IF NOT EXISTS world_partitions (
  partition_key TEXT PRIMARY KEY,
  revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS world_observations (
  observation_id TEXT PRIMARY KEY,
  partition_key TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  property_namespace TEXT NOT NULL,
  property_name TEXT NOT NULL,
  source_id TEXT,
  source_sequence INTEGER,
  active INTEGER NOT NULL,
  late INTEGER NOT NULL,
  superseded_by TEXT,
  accepted_revision TEXT NOT NULL,
  semantic_hash TEXT NOT NULL,
  idempotency_key TEXT,
  observation_json TEXT NOT NULL,
  observation_ref_json TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS world_observations_idempotency
  ON world_observations(partition_key, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS world_observations_fact
  ON world_observations(
    partition_key,
    subject_kind,
    subject_id,
    property_namespace,
    property_name,
    active
  );

CREATE INDEX IF NOT EXISTS world_observations_source
  ON world_observations(partition_key, source_id, source_sequence);

CREATE INDEX IF NOT EXISTS world_observations_fact_source
  ON world_observations(
    partition_key,
    subject_kind,
    subject_id,
    property_namespace,
    property_name,
    COALESCE(source_id, 'anonymous'),
    json_extract(observation_json, '$.kind'),
    source_sequence DESC,
    json_extract(observation_json, '$.observedAt') DESC,
    observation_id DESC
  );

CREATE TABLE IF NOT EXISTS world_projection (
  partition_key TEXT NOT NULL,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  property_namespace TEXT NOT NULL,
  property_name TEXT NOT NULL,
  sort_key TEXT NOT NULL,
  status TEXT NOT NULL,
  origins_json TEXT NOT NULL,
  search_text TEXT NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY(
    partition_key,
    subject_kind,
    subject_id,
    property_namespace,
    property_name
  )
);

CREATE INDEX IF NOT EXISTS world_projection_order
  ON world_projection(partition_key, sort_key);

CREATE INDEX IF NOT EXISTS world_projection_property
  ON world_projection(partition_key, property_name, sort_key);

CREATE INDEX IF NOT EXISTS world_projection_subject
  ON world_projection(partition_key, subject_kind, subject_id, sort_key);

CREATE TABLE IF NOT EXISTS world_changes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  partition_key TEXT NOT NULL,
  revision_number INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  subject_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS world_changes_order
  ON world_changes(partition_key, revision_number, row_id);

CREATE INDEX IF NOT EXISTS world_changes_time
  ON world_changes(partition_key, recorded_at, row_id);

CREATE INDEX IF NOT EXISTS world_changes_partition_row
  ON world_changes(partition_key, row_id);

CREATE INDEX IF NOT EXISTS world_changes_subject
  ON world_changes(partition_key, subject_key, row_id);

CREATE INDEX IF NOT EXISTS world_changes_kind
  ON world_changes(partition_key, kind, row_id);

CREATE TABLE IF NOT EXISTS world_revisions (
  partition_key TEXT NOT NULL,
  revision TEXT NOT NULL,
  revision_number INTEGER NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY(partition_key, revision)
);

CREATE INDEX IF NOT EXISTS world_revisions_number
  ON world_revisions(partition_key, revision_number);

CREATE TABLE IF NOT EXISTS world_history_floors (
  partition_key TEXT PRIMARY KEY,
  revision_number INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS world_source_cursors (
  partition_key TEXT NOT NULL,
  source_id TEXT NOT NULL,
  cursor TEXT NOT NULL,
  PRIMARY KEY(partition_key, source_id)
);
`;

function readMeta(database: DatabaseSync, key: string): string | undefined {
  const row = database
    .prepare("SELECT value FROM world_meta WHERE key = ?")
    .get(key);
  return row === undefined ? undefined : String(row.value);
}

function writeMeta(
  database: DatabaseSync,
  key: string,
  value: string,
): void {
  database
    .prepare(
      "INSERT INTO world_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}

export function applyWorldStoreSchema(
  database: DatabaseSync,
  providerId: string,
): void {
  database.exec(META_SQL);
  const version = readMeta(database, "schema_version");
  if (version === undefined) {
    database.exec(TABLES_SQL);
    writeMeta(database, "schema_version", String(WORLD_STORE_SCHEMA_VERSION));
    writeMeta(database, "provider_id", providerId);
    return;
  }
  if (version !== String(WORLD_STORE_SCHEMA_VERSION)) {
    throw new DomainProviderError(
      "storage_error",
      `unsupported world store schema version ${version}`,
      { details: { schemaVersion: version } },
    );
  }
  const storedProviderId = readMeta(database, "provider_id");
  if (storedProviderId !== undefined && storedProviderId !== providerId) {
    throw new DomainProviderError(
      "storage_error",
      "world store provider identity does not match this provider",
      {
        details: {
          storedProviderId,
          providerId,
        },
      },
    );
  }
  database.exec(TABLES_SQL);
  if (storedProviderId === undefined) {
    writeMeta(database, "provider_id", providerId);
  }
}

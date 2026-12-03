/**
 * SQLite schema for the first persistent Memory provider.
 *
 * Records are append-only: a revise/supersede operation writes a new row and
 * points at the old row through `supersedes`/`derived_from`. The schema
 * version is stored in `memory_meta` and validated before the record tables
 * are touched; an unknown newer version fails closed instead of being
 * silently interpreted or partially migrated.
 */

import type { DatabaseSync } from "node:sqlite";

export const MEMORY_STORE_SCHEMA_VERSION = 2;

const MEMORY_META_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const MEMORY_RECORDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_records (
  resource_id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  revision TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  kind TEXT NOT NULL,
  claim TEXT NOT NULL,
  category TEXT NOT NULL,
  content TEXT NOT NULL,
  content_media_type TEXT,
  provenance_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  applicability_json TEXT,
  related_entity_ids_json TEXT NOT NULL,
  related_goal_ids_json TEXT NOT NULL,
  confidence_json TEXT,
  freshness_json TEXT,
  supersedes_json TEXT,
  supersedes_resource_id TEXT,
  derived_from_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  idempotency_key TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_records_idempotency
  ON memory_records(scope_key, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS memory_records_scope_time
  ON memory_records(scope_key, recorded_at DESC, resource_id);

CREATE TABLE IF NOT EXISTS memory_retirements (
  resource_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  retired_at INTEGER NOT NULL,
  reason TEXT
);

CREATE INDEX IF NOT EXISTS memory_retirements_scope_resource
  ON memory_retirements(scope_key, resource_id);
`;

export function transaction<T>(database: DatabaseSync, operation: () => T, beforeCommit?: () => void): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const value = operation();
    beforeCommit?.();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled back the transaction.
    }
    throw error;
  }
}

/**
 * Applies the schema and validates the stored version. The meta table is
 * checked before the record tables are created, so an unsupported newer
 * database is not modified. The caller owns the handle and closes it when
 * this throws.
 */
export function applyMemoryStoreSchema(database: DatabaseSync): void {
  transaction(database, () => {
    database.exec(MEMORY_META_SCHEMA_SQL);
    const row = database.prepare("SELECT value FROM memory_meta WHERE key = 'schema_version'").get();
    if (row !== undefined && row.value !== "1" && row.value !== String(MEMORY_STORE_SCHEMA_VERSION)) {
      throw new Error(
        `unsupported memory store schema version ${String(row.value)}; expected ${MEMORY_STORE_SCHEMA_VERSION}`,
      );
    }
    if (row?.value === "1") {
      database.exec(`
        ALTER TABLE memory_records ADD COLUMN supersedes_resource_id TEXT;
        UPDATE memory_records SET supersedes_resource_id = json_extract(supersedes_json, '$.resourceId')
        WHERE supersedes_json IS NOT NULL;
      `);
    }
    database.exec(MEMORY_RECORDS_SCHEMA_SQL);
    database.exec(`
      CREATE INDEX IF NOT EXISTS memory_records_scope_supersedes
      ON memory_records(scope_key, supersedes_resource_id) WHERE supersedes_resource_id IS NOT NULL;
    `);
    if (row?.value !== String(MEMORY_STORE_SCHEMA_VERSION)) {
      database.prepare(`
        INSERT INTO memory_meta(key, value) VALUES('schema_version', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(MEMORY_STORE_SCHEMA_VERSION));
    }
  });
}

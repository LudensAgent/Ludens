/**
 * SQLite schema for the persistent Knowledge provider.
 *
 * Contents are content-addressed: section/chunk identity stays stable across
 * document revisions when the content is unchanged, while old revision rows
 * remain readable. The schema version is checked before any record table is
 * created; an unknown newer version fails closed.
 */

import type { DatabaseSync } from "node:sqlite";

export const KNOWLEDGE_STORE_SCHEMA_VERSION = 2;

const KNOWLEDGE_META_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS knowledge_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const KNOWLEDGE_RECORDS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS knowledge_domains (
  domain_id TEXT PRIMARY KEY,
  title TEXT,
  description TEXT,
  applicability_json TEXT,
  source_provider_ids_json TEXT,
  authority TEXT NOT NULL,
  update_policy TEXT,
  created_at INTEGER NOT NULL
);

-- Stable identity plus a current-revision denormalization. Exact reads always
-- use the revision row; these columns serve identity/listing and are refreshed
-- when the current revision changes.
CREATE TABLE IF NOT EXISTS knowledge_documents (
  document_key TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL UNIQUE,
  domain_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_provider_id TEXT,
  canonical_url TEXT,
  source_authority TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_document_revisions (
  document_key TEXT NOT NULL,
  revision TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  source_provider_id TEXT,
  canonical_url TEXT,
  source_authority TEXT NOT NULL,
  source_revision TEXT,
  fetched_at INTEGER NOT NULL,
  ingested_at INTEGER NOT NULL,
  parser_version INTEGER NOT NULL,
  applicability_json TEXT,
  verification TEXT,
  is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)),
  content TEXT NOT NULL,
  PRIMARY KEY (document_key, revision)
);

CREATE TABLE IF NOT EXISTS knowledge_section_contents (
  section_hash TEXT PRIMARY KEY,
  content TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_sections (
  section_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  document_key TEXT NOT NULL,
  parent_section_id TEXT,
  section_hash TEXT NOT NULL,
  heading_path_json TEXT NOT NULL,
  order_index INTEGER NOT NULL,
  PRIMARY KEY (section_id, revision),
  UNIQUE (document_key, revision, order_index)
);

CREATE TABLE IF NOT EXISTS knowledge_chunk_contents (
  chunk_hash TEXT PRIMARY KEY,
  content TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  chunk_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  document_key TEXT NOT NULL,
  section_id TEXT NOT NULL,
  chunk_hash TEXT NOT NULL,
  heading_path_json TEXT NOT NULL,
  order_index INTEGER NOT NULL,
  char_count INTEGER NOT NULL,
  PRIMARY KEY (chunk_id, revision),
  UNIQUE (document_key, revision, section_id, order_index)
);

CREATE TABLE IF NOT EXISTS knowledge_resource_ids (
  resource_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  document_key TEXT NOT NULL,
  PRIMARY KEY (resource_id, revision)
);

CREATE TABLE IF NOT EXISTS knowledge_source_snapshots (
  canonical_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  source_revision TEXT,
  fetched_at INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (canonical_id, content_hash)
);

CREATE UNIQUE INDEX IF NOT EXISTS knowledge_current_revision
  ON knowledge_document_revisions(document_key)
  WHERE is_current = 1;

CREATE INDEX IF NOT EXISTS knowledge_revisions_document
  ON knowledge_document_revisions(document_key, ingested_at DESC);

CREATE INDEX IF NOT EXISTS knowledge_sections_document
  ON knowledge_sections(document_key, revision);

CREATE INDEX IF NOT EXISTS knowledge_chunks_document
  ON knowledge_chunks(document_key, revision);

CREATE INDEX IF NOT EXISTS knowledge_chunks_hash
  ON knowledge_chunks(chunk_hash);

CREATE INDEX IF NOT EXISTS knowledge_resource_document
  ON knowledge_resource_ids(document_key, revision);

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunk_fts
  USING fts5(chunk_hash UNINDEXED, content);
`;

/** Raised when a database was created by an unsupported schema version. */
export class KnowledgeSchemaVersionError extends Error {}

/**
 * v1 -> v2: move revision-shaping metadata (title, source provider/url/
 * authority) onto the revision row so an old revision is read with the
 * metadata it was ingested with. Existing rows are backfilled from the
 * document row once; the version advances in the same transaction.
 */
function migrateVersion1ToVersion2(database: DatabaseSync): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(`
      ALTER TABLE knowledge_document_revisions ADD COLUMN title TEXT;
      ALTER TABLE knowledge_document_revisions ADD COLUMN source_provider_id TEXT;
      ALTER TABLE knowledge_document_revisions ADD COLUMN canonical_url TEXT;
      ALTER TABLE knowledge_document_revisions ADD COLUMN source_authority TEXT;
    `);
    database.exec(`
      UPDATE knowledge_document_revisions
      SET title = COALESCE(
            (SELECT d.title FROM knowledge_documents d
             WHERE d.document_key = knowledge_document_revisions.document_key),
            ''
          ),
          source_provider_id = (
            SELECT d.source_provider_id FROM knowledge_documents d
            WHERE d.document_key = knowledge_document_revisions.document_key
          ),
          canonical_url = (
            SELECT d.canonical_url FROM knowledge_documents d
            WHERE d.document_key = knowledge_document_revisions.document_key
          ),
          -- v1 never stored revision-level authority; the current document
          -- value may postdate the revision, so mark migrated rows unknown
          -- instead of attributing a possibly newer trust label.
          source_authority = 'unknown'
      WHERE title IS NULL;
    `);
    database
      .prepare(
        "UPDATE knowledge_meta SET value = ? WHERE key = 'schema_version'",
      )
      .run(String(KNOWLEDGE_STORE_SCHEMA_VERSION));
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The original migration failure is the useful one.
    }
    throw error;
  }
}

/**
 * Applies the schema and validates the stored version. The meta table is
 * checked before record tables are created, so an unsupported newer database
 * is not modified.
 */
export function applyKnowledgeStoreSchema(database: DatabaseSync): void {
  database.exec(KNOWLEDGE_META_SCHEMA_SQL);

  const row = database
    .prepare("SELECT value FROM knowledge_meta WHERE key = 'schema_version'")
    .get();
  if (row === undefined) {
    database
      .prepare(
        "INSERT INTO knowledge_meta(key, value) VALUES('schema_version', ?)",
      )
      .run(String(KNOWLEDGE_STORE_SCHEMA_VERSION));
  } else {
    const value = row.value;
    if (value === "1") {
      migrateVersion1ToVersion2(database);
    } else if (
      typeof value !== "string" ||
      value !== String(KNOWLEDGE_STORE_SCHEMA_VERSION)
    ) {
      throw new KnowledgeSchemaVersionError(
        `unsupported knowledge store schema version ${String(value)}; expected ${KNOWLEDGE_STORE_SCHEMA_VERSION}`,
      );
    }
  }

  database.exec(KNOWLEDGE_RECORDS_SCHEMA_SQL);
}

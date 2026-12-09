/**
 * SQLite/FTS5 implementation of the internal Knowledge ports.
 *
 * This file owns SQL, prepared statements, row mapping and the shared
 * transaction. It is not imported by the `./knowledge` contract/domain entry.
 * The public provider composes these ports and may replace any port with a
 * different backend.
 *
 * Coverage note: the health-probe failure and close failure catches are
 * failure-of-failure paths that cannot be injected through the public
 * provider API without exposing the database handle. Corrupt-row branches are
 * covered by file-level corruption tests. The residual exception is recorded
 * in the task ledger.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import type {
  Freshness,
  Provenance,
} from "@ludensagent/cognitive-resources/contracts/types";
import type {
  KnowledgeApplicability,
  KnowledgeExactRef,
  KnowledgeSearchItem,
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludensagent/cognitive-resources/knowledge/contracts";
import type {
  KnowledgeChunkDescriptor,
  KnowledgeDocumentDescriptor,
  KnowledgeSectionDescriptor,
  KnowledgeSourceIdentity,
} from "@ludensagent/cognitive-resources/knowledge/ingestion";
import type {
  KnowledgeBackend,
  KnowledgeDocumentIdentity,
  KnowledgeDocumentListEntry,
  KnowledgeDocumentListResult,
  KnowledgeDocumentQuery,
  KnowledgeDocumentRevisionRecord,
  KnowledgeDocumentStore,
  KnowledgeReadableResource,
  KnowledgeResourceLookup,
  KnowledgeRevisionCommitInput,
  KnowledgeRevisionCommitResult,
  KnowledgeSearchIndex,
  KnowledgeSearchIndexResult,
  KnowledgeSourceSnapshot,
  KnowledgeSourceSnapshotStore,
  KnowledgeStoreTransaction,
} from "@ludensagent/cognitive-resources/knowledge/ports";
import { knowledgeHash } from "@ludensagent/cognitive-resources/knowledge/hash";
import {
  KnowledgeSchemaVersionError,
  SELECT_KNOWLEDGE_FTS_CHUNKS_SQL,
  applyKnowledgeStoreSchema,
  prepareKnowledgeFtsWriter,
  readKnowledgeFtsChunks,
} from "@ludensagent/cognitive-resources/knowledge/sqlite/schema";
import { DEFAULT_KNOWLEDGE_PROVIDER_ID } from "@ludensagent/cognitive-resources/knowledge/sqlite/shared";
import type { SqliteWorkerHooks } from "../../sqlite/worker-protocol.ts";
import {
  APPLICABILITY_KEYS,
  AUTHORITIES,
  VERIFICATIONS,
  errorMessage,
  externalSourceProvenance,
  isOneOf,
} from "@ludensagent/cognitive-resources/knowledge/validation";

const SNIPPET_MAX_CHARS = 320;

export interface SqliteKnowledgeBackendOptions {
  readonly filePath: string;
  readonly providerId?: string;
}

function storageError(
  message: string,
  cause?: unknown,
  retryable = true,
): DomainProviderError {
  return new DomainProviderError("storage_error", message, {
    retryable,
    ...(cause === undefined ? {} : { cause }),
  });
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function cancelled(): DomainProviderError {
  return new DomainProviderError("cancelled", "knowledge operation cancelled");
}

function unavailable(message: string): DomainProviderError {
  return new DomainProviderError("provider_unavailable", message, {
    retryable: true,
  });
}

function corrupt(field: string): DomainProviderError {
  return new DomainProviderError(
    "storage_error",
    `stored knowledge record is invalid at ${field}`,
    { retryable: false, details: { field } },
  );
}

function readStoredString(
  row: Record<string, unknown>,
  key: string,
): string {
  const value = row[key];
  if (typeof value !== "string" || value.length === 0) {
    throw corrupt(key);
  }
  return value;
}

function readStoredNullableString(
  row: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw corrupt(key);
  }
  return value;
}

function readStoredNumber(
  row: Record<string, unknown>,
  key: string,
): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw corrupt(key);
  }
  return value;
}

function parseStoredJson(value: string, field: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw corrupt(field);
  }
}

function parseHeadingPath(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw corrupt(field);
  }
  return value.map((item) => {
    if (typeof item !== "string") {
      throw corrupt(field);
    }
    return item;
  });
}

function parseStoredApplicability(
  value: unknown,
  field: string,
): KnowledgeApplicability {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw corrupt(field);
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!(APPLICABILITY_KEYS as readonly string[]).includes(key)) {
      throw corrupt(field);
    }
  }
  const result: Record<string, string> = {};
  for (const key of APPLICABILITY_KEYS) {
    const item = object[key];
    if (item !== undefined) {
      if (typeof item !== "string" || item.length === 0) {
        throw corrupt(field);
      }
      result[key] = item;
    }
  }
  return result as KnowledgeApplicability;
}

function parseStoredAuthority(
  value: unknown,
  field: string,
): KnowledgeSourceAuthority {
  if (!isOneOf(value, AUTHORITIES)) {
    throw corrupt(field);
  }
  return value;
}

function parseStoredVerification(
  value: unknown,
  field: string,
): KnowledgeVerification | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isOneOf(value, VERIFICATIONS)) {
    throw corrupt(field);
  }
  return value;
}

function parseStoredSourceProviderIds(
  value: string | undefined,
  field: string,
): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseStoredJson(value, field);
  if (
    !Array.isArray(parsed) ||
    parsed.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw corrupt(field);
  }
  return parsed;
}

function parseStoredApplicabilityJson(
  value: string | undefined,
  field: string,
): KnowledgeApplicability | undefined {
  if (value === undefined) {
    return undefined;
  }
  return parseStoredApplicability(parseStoredJson(value, field), field);
}

function sourceProvenance(row: Record<string, unknown>): Provenance {
  const canonicalId = readStoredString(row, "canonical_id");
  const sourceRevision = readStoredNullableString(row, "source_revision");
  const sourceProviderId = readStoredNullableString(row, "source_provider_id");
  return externalSourceProvenance({
    canonicalId,
    ...(sourceProviderId === undefined ? {} : { sourceProviderId }),
    ...(sourceRevision === undefined ? {} : { sourceRevision }),
    fetchedAt: readStoredNumber(row, "fetched_at"),
  });
}

function selectAnchoredRow(
  ref: KnowledgeExactRef,
  byRevision: StatementSync,
  byHash: StatementSync,
): Record<string, unknown> | undefined {
  if (ref.revision !== undefined) {
    return byRevision.get(ref.resourceId, ref.revision) as
      | Record<string, unknown>
      | undefined;
  }
  return ref.contentHash === undefined
    ? undefined
    : (byHash.get(ref.resourceId, ref.contentHash) as
        | Record<string, unknown>
        | undefined);
}

function matchesAnchors(
  ref: KnowledgeExactRef,
  revision: string,
  contentHash: string,
): boolean {
  return (
    (ref.revision === undefined || ref.revision === revision) &&
    (ref.contentHash === undefined || ref.contentHash === contentHash)
  );
}

/**
 * Stored content must hash to the anchor that names it. This catches damage
 * where a content column is replaced but its hash column is not.
 */
function verifiedContent(
  row: Record<string, unknown>,
  expectedHash: string,
  field: string,
): string {
  const content = readStoredString(row, "content");
  if (knowledgeHash(content) !== expectedHash) {
    throw corrupt(field);
  }
  return content;
}

function boundSnippet(value: string): string {
  const characters = Array.from(value);
  if (characters.length <= SNIPPET_MAX_CHARS) {
    return value;
  }
  return `${characters.slice(0, SNIPPET_MAX_CHARS - 1).join("")}…`;
}

function ftsTerms(query: string): readonly string[] {
  return query.trim().split(/\s+/).filter((term) => term.length > 0);
}

function ftsQuery(query: string): string | undefined {
  const terms = ftsTerms(query);
  if (terms.length === 0) {
    return undefined;
  }
  return terms
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(" ");
}

function ftsOrQuery(query: string): string | undefined {
  const terms = ftsTerms(query);
  if (terms.length < 2) {
    return undefined;
  }
  return terms
    .map((term) => `"${term.replace(/"/g, '""')}"`)
    .join(" OR ");
}

function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, "\\$&")}%`;
}

function invalidCursor(kind: string): DomainProviderError {
  return new DomainProviderError(
    "invalid_input",
    `cursor: must be a valid ${kind} cursor`,
    { details: { field: "cursor" } },
  );
}

function encodeSearchCursor(
  input:
    | {
        readonly documentKey: string;
        readonly revision: string;
        readonly sectionId: string;
        readonly orderIndex: number;
        readonly chunkId: string;
      }
    | {
        readonly mode: "and" | "or";
        readonly offset: number;
      },
): string {
  return Buffer.from(JSON.stringify(input), "utf8").toString("base64url");
}

function decodeSearchCursor(cursor: string):
  | {
      readonly mode: "keyset";
      readonly documentKey: string;
      readonly revision: string;
      readonly sectionId: string;
      readonly orderIndex: number;
      readonly chunkId: string;
    }
  | {
      readonly mode: "and" | "or";
      readonly offset: number;
    } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw invalidCursor("search");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidCursor("search");
  }
  const object = parsed as Record<string, unknown>;
  if (object.mode === "and" || object.mode === "or") {
    if (
      typeof object.offset !== "number" ||
      !Number.isSafeInteger(object.offset) ||
      object.offset < 0
    ) {
      throw invalidCursor("search");
    }
    return { mode: object.mode, offset: object.offset };
  }
  const documentKey = object.documentKey;
  const revision = object.revision;
  const sectionId = object.sectionId;
  const orderIndex = object.orderIndex;
  const chunkId = object.chunkId;
  if (
    object.mode !== undefined ||
    typeof documentKey !== "string" ||
    documentKey.length === 0 ||
    typeof revision !== "string" ||
    revision.length === 0 ||
    typeof sectionId !== "string" ||
    sectionId.length === 0 ||
    typeof orderIndex !== "number" ||
    !Number.isInteger(orderIndex) ||
    orderIndex < 0 ||
    typeof chunkId !== "string" ||
    chunkId.length === 0
  ) {
    throw invalidCursor("search");
  }
  return { mode: "keyset", documentKey, revision, sectionId, orderIndex, chunkId };
}


function applicabilityClauses(
  applicability: KnowledgeApplicability | undefined,
  alias: string,
  clauses: string[],
  parameters: (string | number)[],
): void {
  if (applicability === undefined) {
    return;
  }
  for (const key of APPLICABILITY_KEYS) {
    const value = applicability[key];
    if (value !== undefined) {
      clauses.push(`json_extract(${alias}.applicability_json, '$.${key}') = ?`);
      parameters.push(value);
    }
  }
}

function openDatabase(filePath: string, configure?: (db: DatabaseSync) => void): DatabaseSync {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(filePath);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec("PRAGMA busy_timeout = 5000");
    configure?.(database);
    applyKnowledgeStoreSchema(database);
    return database;
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Opening failed; the original error is the useful one.
    }
    throw storageError(
      `knowledge store could not be opened: ${errorMessage(error)}`,
      error,
      !(error instanceof KnowledgeSchemaVersionError),
    );
  }
}

export function createSqliteKnowledgeBackend(options: SqliteKnowledgeBackendOptions): Promise<KnowledgeBackend> {
  return openSqliteKnowledgeBackend(options);
}

export async function openSqliteKnowledgeBackend(
  options: SqliteKnowledgeBackendOptions,
  worker?: SqliteWorkerHooks,
): Promise<KnowledgeBackend> {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.filePath !== "string" ||
    options.filePath.length === 0
  ) {
    throw new DomainProviderError(
      "invalid_input",
      "filePath: must be a non-empty string",
      { details: { field: "filePath" } },
    );
  }
  const filePath = options.filePath;
  const providerId = options.providerId ?? DEFAULT_KNOWLEDGE_PROVIDER_ID;
  if (typeof providerId !== "string" || providerId.length === 0) {
    throw new DomainProviderError(
      "invalid_input",
      "providerId: must be a non-empty string",
      { details: { field: "providerId" } },
    );
  }
  if (filePath !== ":memory:") {
    try {
      await mkdir(dirname(filePath), { recursive: true });
    } catch (error) {
      throw storageError(
        `knowledge store directory could not be created: ${errorMessage(error)}`,
        error,
      );
    }
  }

  const database = openDatabase(filePath, worker?.configure);
  // File-backed databases get a second, read-only connection so public reads
  // observe committed state only. A transaction in progress on the writer
  // cannot leak uncommitted rows to search/read/discover, and a rollback
  // cannot retract a value already returned through the shared connection.
  // `:memory:` cannot be shared by a second connection; it keeps the single
  // connection (test-only option path) and therefore lacks this isolation.
  let readDatabase: DatabaseSync;
  if (filePath === ":memory:") {
    readDatabase = database;
  } else {
    try {
      readDatabase = new DatabaseSync(filePath, { readOnly: true });
      readDatabase.exec("PRAGMA busy_timeout = 5000");
    } catch (error) {
      try {
        database.close();
      } catch {
        // The read-connection failure is the useful one.
      }
      throw storageError(
        `knowledge read connection could not be opened: ${errorMessage(error)}`,
        error,
      );
    }
  }
  let closed = false;
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let transactionSequence = 0;
  let queue: Promise<void> = Promise.resolve();
  const transactionScope = new AsyncLocalStorage<boolean>();

  const ensureOpen = (): void => {
    if (closed || (closing && transactionScope.getStore() !== true)) {
      throw unavailable(
        `knowledge provider ${providerId} is ${closed ? "closed" : "closing"}`,
      );
    }
  };

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const selectDocumentByCanonicalRead = readDatabase.prepare(
    "SELECT * FROM knowledge_documents WHERE canonical_id = ?",
  );
  const selectDomainRead = readDatabase.prepare(
    "SELECT * FROM knowledge_domains WHERE domain_id = ?",
  );
  const SELECT_DOCUMENT_SQL =
    "SELECT * FROM knowledge_documents WHERE document_key = ?";
  const selectDocument = database.prepare(SELECT_DOCUMENT_SQL);
  const selectDocumentRead = readDatabase.prepare(SELECT_DOCUMENT_SQL);
  const SELECT_CURRENT_REVISION_SQL =
    "SELECT * FROM knowledge_document_revisions WHERE document_key = ? AND is_current = 1";
  const selectCurrentRevision = database.prepare(
    SELECT_CURRENT_REVISION_SQL,
  );
  const selectCurrentRevisionRead = readDatabase.prepare(
    SELECT_CURRENT_REVISION_SQL,
  );
  const SELECT_REVISION_SQL =
    "SELECT * FROM knowledge_document_revisions WHERE document_key = ? AND revision = ?";
  const selectRevision = database.prepare(SELECT_REVISION_SQL);
  const selectRevisionRead = readDatabase.prepare(SELECT_REVISION_SQL);
  const selectRevisionByHash = readDatabase.prepare(
    "SELECT * FROM knowledge_document_revisions WHERE document_key = ? AND content_hash = ? ORDER BY is_current DESC, ingested_at DESC LIMIT 1",
  );
  const selectAllCurrentRevisions = readDatabase.prepare(
    "SELECT * FROM knowledge_document_revisions WHERE is_current = 1 ORDER BY document_key",
  );
  const selectSection = readDatabase.prepare(
    "SELECT * FROM knowledge_sections WHERE section_id = ? AND revision = ?",
  );
  const selectSectionByHash = readDatabase.prepare(
    "SELECT * FROM knowledge_sections WHERE section_id = ? AND section_hash = ? ORDER BY revision DESC LIMIT 1",
  );
  const selectSections = readDatabase.prepare(
    "SELECT * FROM knowledge_sections WHERE document_key = ? AND revision = ? ORDER BY order_index",
  );
  const selectChunk = readDatabase.prepare(
    "SELECT * FROM knowledge_chunks WHERE chunk_id = ? AND revision = ?",
  );
  const selectChunkByHash = readDatabase.prepare(
    "SELECT * FROM knowledge_chunks WHERE chunk_id = ? AND chunk_hash = ? ORDER BY revision DESC LIMIT 1",
  );
  const selectChunks = readDatabase.prepare(
    "SELECT * FROM knowledge_chunks WHERE document_key = ? AND revision = ? ORDER BY section_id, order_index",
  );
  const selectSectionContent = readDatabase.prepare(
    "SELECT content FROM knowledge_section_contents WHERE section_hash = ?",
  );
  const selectChunkContent = readDatabase.prepare(
    "SELECT content FROM knowledge_chunk_contents WHERE chunk_hash = ?",
  );
  const selectResourceIndex = readDatabase.prepare(
    "SELECT * FROM knowledge_resource_ids WHERE resource_id = ? LIMIT 1",
  );
  const selectSectionIds = database.prepare(
    "SELECT section_id FROM knowledge_sections WHERE document_key = ? AND revision = ?",
  );
  const selectChunkIds = database.prepare(
    "SELECT chunk_id FROM knowledge_chunks WHERE document_key = ? AND revision = ?",
  );
  const selectChunkForRemoval = database.prepare(`
    SELECT c.chunk_hash, r.is_current, m.fts_rowid
    FROM knowledge_chunks c
    JOIN knowledge_chunk_fts_map m ON m.chunk_id = c.chunk_id AND m.revision = c.revision
    JOIN knowledge_document_revisions r
      ON r.document_key = c.document_key
     AND r.revision = c.revision
    WHERE c.chunk_id = ? AND c.revision = ?
  `);
  const selectIndexedChunkIds = database.prepare(`
    SELECT chunk_id FROM knowledge_chunk_fts_map m WHERE document_key = ? AND revision = ?
    AND EXISTS (SELECT 1 FROM knowledge_chunk_fts WHERE rowid = m.fts_rowid)
  `);
  const deleteSupersededFts = database.prepare(`
    DELETE FROM knowledge_chunk_fts WHERE rowid IN (
      SELECT fts_rowid FROM knowledge_chunk_fts_map WHERE document_key = ? AND revision <> ?
    )
  `);
  const deleteSupersededMap = database.prepare(
    "DELETE FROM knowledge_chunk_fts_map WHERE document_key = ? AND revision <> ?",
  );
  const selectAdditionalChunk = database.prepare(`
    SELECT 1 FROM knowledge_chunks WHERE document_key = ? AND revision = ?
    LIMIT 1 OFFSET ?
  `);
  const selectFtsChunks = database.prepare(SELECT_KNOWLEDGE_FTS_CHUNKS_SQL);
  const deleteFtsChunk = database.prepare("DELETE FROM knowledge_chunk_fts WHERE rowid = ?");
  const deleteFtsMapEntry = database.prepare("DELETE FROM knowledge_chunk_fts_map WHERE fts_rowid = ?");
  const upsertDomainStatement = database.prepare(`
    INSERT INTO knowledge_domains (
      domain_id, title, description, applicability_json,
      source_provider_ids_json, authority, update_policy, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(domain_id) DO UPDATE SET
      title = COALESCE(excluded.title, knowledge_domains.title),
      description = COALESCE(excluded.description, knowledge_domains.description),
      applicability_json = COALESCE(excluded.applicability_json, knowledge_domains.applicability_json),
      source_provider_ids_json = COALESCE(excluded.source_provider_ids_json, knowledge_domains.source_provider_ids_json),
      authority = excluded.authority,
      update_policy = COALESCE(excluded.update_policy, knowledge_domains.update_policy)
  `);
  const insertDocument = database.prepare(`
    INSERT INTO knowledge_documents (
      document_key, canonical_id, domain_id, title, source_provider_id,
      canonical_url, source_authority, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateDocument = database.prepare(`
    UPDATE knowledge_documents SET
      domain_id = ?, title = ?, source_provider_id = ?, canonical_url = ?,
      source_authority = ?
    WHERE document_key = ?
  `);
  const clearCurrent = database.prepare(
    "UPDATE knowledge_document_revisions SET is_current = 0 WHERE document_key = ? AND is_current = 1",
  );
  const insertRevision = database.prepare(`
    INSERT INTO knowledge_document_revisions (
      document_key, revision, content_hash, title, source_provider_id,
      canonical_url, source_authority, source_revision, fetched_at,
      ingested_at, parser_version, applicability_json, verification,
      is_current, content
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const restoreCurrentRevision = database.prepare(
    "UPDATE knowledge_document_revisions SET is_current = 1 WHERE document_key = ? AND revision = ?",
  );
  const insertSectionContent = database.prepare(
    "INSERT OR IGNORE INTO knowledge_section_contents(section_hash, content) VALUES (?, ?)",
  );
  const insertSection = database.prepare(`
    INSERT INTO knowledge_sections (
      section_id, revision, document_key, parent_section_id, section_hash,
      heading_path_json, order_index
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertChunkContent = database.prepare(
    "INSERT OR IGNORE INTO knowledge_chunk_contents(chunk_hash, content) VALUES (?, ?)",
  );
  const insertChunk = database.prepare(`
    INSERT INTO knowledge_chunks (
      chunk_id, revision, document_key, section_id, chunk_hash,
      heading_path_json, order_index, char_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const writeFts = prepareKnowledgeFtsWriter(database);
  const insertResourceId = database.prepare(
    "INSERT INTO knowledge_resource_ids(resource_id, revision, resource_type, document_key) VALUES (?, ?, ?, ?)",
  );
  const insertSnapshot = database.prepare(`
    INSERT INTO knowledge_source_snapshots (
      canonical_id, content_hash, source_revision, fetched_at, content
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(canonical_id, content_hash) DO UPDATE SET
      source_revision = excluded.source_revision,
      fetched_at = excluded.fetched_at,
      content = excluded.content
  `);
  const selectSnapshot = readDatabase.prepare(
    "SELECT * FROM knowledge_source_snapshots WHERE canonical_id = ? AND content_hash = ?",
  );
  const SELECT_ONE_SQL = "SELECT 1 AS ok";
  const healthCheck = database.prepare(SELECT_ONE_SQL);
  const readHealthCheck = readDatabase.prepare(SELECT_ONE_SQL);

  const documentStore: KnowledgeDocumentStore = {
    findCanonicalSource(canonicalId) {
      ensureOpen();
      const row = selectDocumentByCanonicalRead.get(canonicalId) as
        | Record<string, unknown>
        | undefined;
      return Promise.resolve(row === undefined ? null : identityFromRow(row));
    },

    getDomain(domainId) {
      ensureOpen();
      const row = selectDomainRead.get(domainId) as
        | Record<string, unknown>
        | undefined;
      if (row === undefined) {
        return Promise.resolve(null);
      }
      const title = readStoredNullableString(row, "title");
      const description = readStoredNullableString(row, "description");
      const sourceProviderIds = parseStoredSourceProviderIds(
        readStoredNullableString(row, "source_provider_ids_json"),
        "source_provider_ids_json",
      );
      const applicability = parseStoredApplicabilityJson(
        readStoredNullableString(row, "applicability_json"),
        "applicability_json",
      );
      const updatePolicy = readStoredNullableString(row, "update_policy");
      if (
        updatePolicy !== undefined &&
        updatePolicy !== "manual" &&
        updatePolicy !== "on_source_change"
      ) {
        throw corrupt("update_policy");
      }
      return Promise.resolve({
        domainId: readStoredString(row, "domain_id"),
        ...(title === undefined ? {} : { title }),
        ...(description === undefined ? {} : { description }),
        ...(sourceProviderIds === undefined ? {} : { sourceProviderIds }),
        ...(applicability === undefined ? {} : { applicability }),
        authority: parseStoredAuthority(row.authority, "authority"),
        ...(updatePolicy === undefined ? {} : { updatePolicy }),
      });
    },

    getCurrentRevision(documentKey) {
      ensureOpen();
      const revision = selectCurrentRevisionRead.get(documentKey) as
        | Record<string, unknown>
        | undefined;
      return Promise.resolve(
        revision === undefined
          ? null
          : buildRevisionRecord(documentKey, revision),
      );
    },

    upsertDomain(domain, _transaction) {
      ensureOpen();
      upsertDomainStatement.run(
        domain.domainId,
        domain.title ?? null,
        domain.description ?? null,
        domain.applicability === undefined
          ? null
          : JSON.stringify(domain.applicability),
        domain.sourceProviderIds === undefined
          ? null
          : JSON.stringify(domain.sourceProviderIds),
        domain.authority,
        domain.updatePolicy ?? null,
        Date.now(),
      );
      return Promise.resolve();
    },

    getResource(ref) {
      ensureOpen();
      return Promise.resolve(readResource(ref));
    },

    listDocuments(query) {
      ensureOpen();
      return Promise.resolve(listDocuments(query));
    },

    listCurrentRevisions() {
      ensureOpen();
      const rows = selectAllCurrentRevisions.all() as Record<
        string,
        unknown
      >[];
      return Promise.resolve(
        rows.map((row) =>
          buildRevisionRecord(readStoredString(row, "document_key"), row),
        ),
      );
    },

    commitRevision(input) {
      ensureOpen();
      return Promise.resolve(commitRevision(input));
    },

    transaction<T>(
      run: (transaction: KnowledgeStoreTransaction) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> {
      ensureOpen();
      return serialize(() =>
        transactionScope.run(true, async () => {
          if (isAborted(signal)) {
            throw cancelled();
          }
          database.exec("BEGIN IMMEDIATE");
          transactionSequence += 1;
          const token: KnowledgeStoreTransaction = {
            id: `${providerId}:${transactionSequence}`,
          };
          try {
            const result = await run(token);
            // Aborting before COMMIT rolls back; once COMMIT returns the
            // write is durable and cancellation no longer applies.
            if (isAborted(signal)) {
              throw cancelled();
            }
            worker?.beforeCommit();
            database.exec("COMMIT");
            return result;
          } catch (error) {
            try {
              database.exec("ROLLBACK");
            } catch {
              // The original failure is the useful one.
            }
            throw error;
          }
        }),
      );
    },

    async health() {
      if (closed || closing) {
        return {
          status: "unavailable",
          reason: closed ? "provider is closed" : "provider is closing",
        };
      }
      try {
        healthCheck.get();
        readHealthCheck.get();
        return { status: "healthy" };
      } catch {
        return {
          status: "unavailable",
          reason: "knowledge database is not readable",
        };
      }
    },

    close() {
      // Enter `closing` immediately so new operations are rejected, then
      // queue behind accepted writes and wait for commit/rollback.
      if (closePromise !== undefined) {
        return closePromise;
      }
      closing = true;
      const pending = serialize(async () => {
        closed = true;
        try {
          if (readDatabase !== database) {
            readDatabase.close();
          }
        } catch (error) {
          try {
            database.close();
          } catch {
            // The read-close failure is the useful one.
          }
          throw storageError(
            `knowledge read connection could not be closed: ${errorMessage(error)}`,
            error,
          );
        }
        try {
          database.close();
        } catch (error) {
          throw storageError(
            `knowledge database could not be closed: ${errorMessage(error)}`,
            error,
          );
        }
      });
      closePromise = pending;
      return pending;
    },
  };

  const searchIndex: KnowledgeSearchIndex = {
    index(input) {
      ensureOpen();
      const document = input.document;
      const chunksById = new Map(input.chunks.map((chunk) => [chunk.chunkId, chunk]));
      const indexedIds = new Set(
        selectIndexedChunkIds.all(document.documentKey, document.revision).map((row) => row.chunk_id),
      );
      const chunks = [...chunksById.values()];
      const missing = chunks.filter((chunk) => !indexedIds.has(chunk.chunkId));
      if (missing.length > 0) {
        const additionalChunk = selectAdditionalChunk.get(
          document.documentKey,
          document.revision,
          chunks.length,
        );
        const revisionChunks = additionalChunk === undefined
          ? chunks
          : readKnowledgeFtsChunks(selectFtsChunks, document.documentKey, document.revision);
        writeFts(document.documentKey, document.title, missing, revisionChunks);
      }
      return Promise.resolve({ indexedChunkCount: missing.length });
    },

    search(query) {
      ensureOpen();
      return Promise.resolve(search(query));
    },

    rebuild(revisions) {
      ensureOpen();
      database.exec("DELETE FROM knowledge_chunk_fts; DELETE FROM knowledge_chunk_fts_map");
      let indexedChunkCount = 0;
      for (const revision of revisions) {
        writeFts(revision.document.documentKey, revision.document.title, revision.chunks);
        indexedChunkCount += revision.chunks.length;
      }
      return Promise.resolve({ indexedChunkCount });
    },

    remove(refs) {
      ensureOpen();
      let removedChunkCount = 0;
      for (const ref of refs) {
        if (ref.resourceType !== "chunk" || ref.revision === undefined) {
          continue;
        }
        const row = selectChunkForRemoval.get(
          ref.resourceId,
          ref.revision,
        );
        if (row === undefined) {
          continue;
        }
        const hash = readStoredString(row, "chunk_hash");
        if (ref.contentHash !== undefined && ref.contentHash !== hash) {
          // An unverified anchor must not remove content it does not name.
          continue;
        }
        if (readStoredNumber(row, "is_current") === 1) {
          continue;
        }
        const result = deleteFtsChunk.run(row.fts_rowid);
        deleteFtsMapEntry.run(row.fts_rowid);
        removedChunkCount += Number(result.changes);
      }
      return Promise.resolve({ removedChunkCount });
    },

    close() {
      return Promise.resolve();
    },
  };

  const snapshotStore: KnowledgeSourceSnapshotStore = {
    put(snapshot) {
      ensureOpen();
      insertSnapshot.run(
        snapshot.canonicalId,
        snapshot.contentHash,
        snapshot.sourceRevision ?? null,
        snapshot.fetchedAt,
        snapshot.content,
      );
      return Promise.resolve();
    },

    get(canonicalId, contentHash) {
      ensureOpen();
      const row = selectSnapshot.get(canonicalId, contentHash) as
        | Record<string, unknown>
        | undefined;
      if (row === undefined) {
        return Promise.resolve(null);
      }
      const sourceRevision = readStoredNullableString(
        row,
        "source_revision",
      );
      const snapshot: KnowledgeSourceSnapshot = {
        canonicalId: readStoredString(row, "canonical_id"),
        contentHash: readStoredString(row, "content_hash"),
        ...(sourceRevision === undefined ? {} : { sourceRevision }),
        fetchedAt: readStoredNumber(row, "fetched_at"),
        content: readStoredString(row, "content"),
      };
      return Promise.resolve(snapshot);
    },

    close() {
      return Promise.resolve();
    },
  };

  function identityFromRow(
    row: Record<string, unknown>,
  ): KnowledgeDocumentIdentity {
    const sourceProviderId = readStoredNullableString(
      row,
      "source_provider_id",
    );
    const canonicalUrl = readStoredNullableString(row, "canonical_url");
    return {
      documentKey: readStoredString(row, "document_key"),
      canonicalId: readStoredString(row, "canonical_id"),
      domainId: readStoredString(row, "domain_id"),
      title: readStoredString(row, "title"),
      ...(sourceProviderId === undefined ? {} : { sourceProviderId }),
      ...(canonicalUrl === undefined ? {} : { canonicalUrl }),
      sourceAuthority: parseStoredAuthority(
        row.source_authority,
        "source_authority",
      ),
    };
  }

  function buildRevisionRecord(
    documentKey: string,
    revision: Record<string, unknown>,
  ): KnowledgeDocumentRevisionRecord {
    const documentRow = selectDocumentRead.get(documentKey) as
      | Record<string, unknown>
      | undefined;
    if (documentRow === undefined) {
      throw corrupt("document");
    }
    const revisionId = readStoredString(revision, "revision");
    const contentHash = readStoredString(revision, "content_hash");
    const applicability = parseStoredApplicabilityJson(
      readStoredNullableString(revision, "applicability_json"),
      "applicability_json",
    );
    const verification = parseStoredVerification(
      revision.verification,
      "verification",
    );
    const sections = (
      selectSections.all(documentKey, revisionId) as Record<string, unknown>[]
    ).map((row) => sectionDescriptor(row));
    const chunks = (
      selectChunks.all(documentKey, revisionId) as Record<string, unknown>[]
    ).map((row) => chunkDescriptor(row));
    const source = sourceIdentityFromRows(documentRow, revision);
    const document: KnowledgeDocumentDescriptor = {
      ref: {
        providerId,
        resourceType: "document",
        resourceId: documentKey,
        revision: revisionId,
        contentHash,
      },
      documentKey,
      domainId: readStoredString(documentRow, "domain_id"),
      title: readStoredString(revision, "title"),
      source,
      contentHash,
      revision: revisionId,
      parserVersion: readStoredNumber(revision, "parser_version"),
      structureSummary: {
        sectionCount: sections.length,
        chunkCount: chunks.length,
      },
      updatedAt: readStoredNumber(revision, "ingested_at"),
      ...(applicability === undefined ? {} : { applicability }),
      ...(verification === undefined ? {} : { verification }),
    };
    return {
      document,
      content: verifiedContent(revision, contentHash, "content_hash"),
      sections,
      chunks,
      source,
      ...(applicability === undefined ? {} : { applicability }),
      ...(verification === undefined ? {} : { verification }),
      fetchedAt: readStoredNumber(revision, "fetched_at"),
      ingestedAt: readStoredNumber(revision, "ingested_at"),
      parserVersion: readStoredNumber(revision, "parser_version"),
    };
  }

  function sourceIdentityFromRows(
    document: Record<string, unknown>,
    revision: Record<string, unknown>,
  ): KnowledgeSourceIdentity {
    const canonicalUrl = readStoredNullableString(revision, "canonical_url");
    const sourceProviderId = readStoredNullableString(
      revision,
      "source_provider_id",
    );
    const sourceRevision = readStoredNullableString(
      revision,
      "source_revision",
    );
    return {
      canonicalId: readStoredString(document, "canonical_id"),
      ...(canonicalUrl === undefined ? {} : { canonicalUrl }),
      ...(sourceProviderId === undefined ? {} : { sourceProviderId }),
      ...(sourceRevision === undefined ? {} : { sourceRevision }),
      fetchedAt: readStoredNumber(revision, "fetched_at"),
      authority: parseStoredAuthority(
        revision.source_authority,
        "source_authority",
      ),
    };
  }

  function sectionDescriptor(
    row: Record<string, unknown>,
  ): KnowledgeSectionDescriptor {
    const headingPath = parseHeadingPath(
      parseStoredJson(
        readStoredString(row, "heading_path_json"),
        "heading_path_json",
      ),
      "heading_path_json",
    );
    const contentHash = readStoredString(row, "section_hash");
    const sectionId = readStoredString(row, "section_id");
    const revision = readStoredString(row, "revision");
    const documentKey = readStoredString(row, "document_key");
    const contentRow = selectSectionContent.get(contentHash) as
      | Record<string, unknown>
      | undefined;
    if (contentRow === undefined) {
      throw corrupt("section_content");
    }
    const content = verifiedContent(
      contentRow,
      contentHash,
      "section_content",
    );
    const parentSectionId = readStoredNullableString(
      row,
      "parent_section_id",
    );
    return {
      ref: {
        providerId,
        resourceType: "section",
        resourceId: sectionId,
        revision,
        contentHash,
      },
      sectionId,
      ...(parentSectionId === undefined ? {} : { parentSectionId }),
      documentKey,
      revision,
      headingPath,
      orderIndex: readStoredNumber(row, "order_index"),
      contentHash,
      content,
    };
  }

  function chunkDescriptor(
    row: Record<string, unknown>,
  ): KnowledgeChunkDescriptor {
    const headingPath = parseHeadingPath(
      parseStoredJson(
        readStoredString(row, "heading_path_json"),
        "heading_path_json",
      ),
      "heading_path_json",
    );
    const contentHash = readStoredString(row, "chunk_hash");
    const chunkId = readStoredString(row, "chunk_id");
    const sectionId = readStoredString(row, "section_id");
    const revision = readStoredString(row, "revision");
    const documentKey = readStoredString(row, "document_key");
    const contentRow = selectChunkContent.get(contentHash) as
      | Record<string, unknown>
      | undefined;
    if (contentRow === undefined) {
      throw corrupt("chunk_content");
    }
    const content = verifiedContent(contentRow, contentHash, "chunk_content");
    return {
      ref: {
        providerId,
        resourceType: "chunk",
        resourceId: chunkId,
        revision,
        contentHash,
      },
      chunkId,
      sectionId,
      documentKey,
      revision,
      headingPath,
      orderIndex: readStoredNumber(row, "order_index"),
      content,
      contentHash,
      charCount: readStoredNumber(row, "char_count"),
    };
  }

  function readResource(ref: KnowledgeExactRef): KnowledgeResourceLookup {
    if (ref.revision === undefined && ref.contentHash === undefined) {
      throw new DomainProviderError(
        "invalid_input",
        "ref: must carry revision or contentHash",
        { details: { field: "ref" } },
      );
    }
    if (ref.resourceType === "document") {
      const documentRow = selectDocumentRead.get(ref.resourceId) as
        | Record<string, unknown>
        | undefined;
      if (documentRow === undefined) {
        return { status: "not_found" };
      }
      const revision = selectAnchoredRow(
        ref,
        selectRevisionRead,
        selectRevisionByHash,
      );
      if (revision === undefined) {
        return { status: "stale" };
      }
      if (
        !matchesAnchors(
          ref,
          readStoredString(revision, "revision"),
          readStoredString(revision, "content_hash"),
        )
      ) {
        return { status: "stale" };
      }
      return {
        status: "found",
        resource: documentReadable(documentRow, revision),
      };
    }

    if (ref.resourceType === "section") {
      const row = selectAnchoredRow(
        ref,
        selectSection,
        selectSectionByHash,
      );
      if (row === undefined) {
        return selectResourceIndex.get(ref.resourceId) === undefined
          ? { status: "not_found" }
          : { status: "stale" };
      }
      if (
        !matchesAnchors(
          ref,
          readStoredString(row, "revision"),
          readStoredString(row, "section_hash"),
        )
      ) {
        return { status: "stale" };
      }
      const content = selectSectionContent.get(
        readStoredString(row, "section_hash"),
      ) as Record<string, unknown> | undefined;
      if (content === undefined) {
        throw corrupt("section_content");
      }
      return { status: "found", resource: sectionReadable(row, content) };
    }

    const row = selectAnchoredRow(ref, selectChunk, selectChunkByHash);
    if (row === undefined) {
      return selectResourceIndex.get(ref.resourceId) === undefined
        ? { status: "not_found" }
        : { status: "stale" };
    }
    if (
      !matchesAnchors(
        ref,
        readStoredString(row, "revision"),
        readStoredString(row, "chunk_hash"),
      )
    ) {
      return { status: "stale" };
    }
    const content = selectChunkContent.get(
      readStoredString(row, "chunk_hash"),
    ) as Record<string, unknown> | undefined;
    if (content === undefined) {
      throw corrupt("chunk_content");
    }
    return { status: "found", resource: chunkReadable(row, content) };
  }

  function documentReadable(
    documentRow: Record<string, unknown>,
    revision: Record<string, unknown>,
  ): KnowledgeReadableResource {
    const documentKey = readStoredString(documentRow, "document_key");
    const revisionId = readStoredString(revision, "revision");
    const contentHash = readStoredString(revision, "content_hash");
    return {
      ref: {
        providerId,
        resourceType: "document",
        resourceId: documentKey,
        revision: revisionId,
        contentHash,
      },
      title: readStoredString(revision, "title"),
      content: verifiedContent(revision, contentHash, "content_hash"),
      contentMediaType: "text/markdown",
      ...readableMetadata(documentRow, revision),
    };
  }

  function sectionReadable(
    row: Record<string, unknown>,
    content: Record<string, unknown>,
  ): KnowledgeReadableResource {
    const documentRow = selectDocumentRead.get(
      readStoredString(row, "document_key"),
    ) as Record<string, unknown> | undefined;
    if (documentRow === undefined) {
      throw corrupt("document");
    }
    const revision = readStoredString(row, "revision");
    const revisionRow = selectRevisionRead.get(
      readStoredString(row, "document_key"),
      revision,
    ) as Record<string, unknown> | undefined;
    if (revisionRow === undefined) {
      throw corrupt("revision");
    }
    const headingPath = parseHeadingPath(
      parseStoredJson(
        readStoredString(row, "heading_path_json"),
        "heading_path_json",
      ),
      "heading_path_json",
    );
    const parentSectionId = readStoredNullableString(
      row,
      "parent_section_id",
    );
    return {
      ref: {
        providerId,
        resourceType: "section",
        resourceId: readStoredString(row, "section_id"),
        revision,
        contentHash: readStoredString(row, "section_hash"),
      },
      title: headingPath.at(-1) ?? readStoredString(revisionRow, "title"),
      headingPath,
      ...(parentSectionId === undefined ? {} : { parentSectionId }),
      content: verifiedContent(
        content,
        readStoredString(row, "section_hash"),
        "section_content",
      ),
      contentMediaType: "text/markdown",
      ...readableMetadata(documentRow, revisionRow),
    };
  }

  function chunkReadable(
    row: Record<string, unknown>,
    content: Record<string, unknown>,
  ): KnowledgeReadableResource {
    const documentRow = selectDocumentRead.get(
      readStoredString(row, "document_key"),
    ) as Record<string, unknown> | undefined;
    if (documentRow === undefined) {
      throw corrupt("document");
    }
    const revision = readStoredString(row, "revision");
    const revisionRow = selectRevisionRead.get(
      readStoredString(row, "document_key"),
      revision,
    ) as Record<string, unknown> | undefined;
    if (revisionRow === undefined) {
      throw corrupt("revision");
    }
    const headingPath = parseHeadingPath(
      parseStoredJson(
        readStoredString(row, "heading_path_json"),
        "heading_path_json",
      ),
      "heading_path_json",
    );
    return {
      ref: {
        providerId,
        resourceType: "chunk",
        resourceId: readStoredString(row, "chunk_id"),
        revision,
        contentHash: readStoredString(row, "chunk_hash"),
      },
      title: readStoredString(revisionRow, "title"),
      headingPath,
      parentSectionId: readStoredString(row, "section_id"),
      content: verifiedContent(
        content,
        readStoredString(row, "chunk_hash"),
        "chunk_content",
      ),
      contentMediaType: "text/markdown",
      ...readableMetadata(documentRow, revisionRow),
    };
  }

  function readableMetadata(
    documentRow: Record<string, unknown>,
    revisionRow: Record<string, unknown>,
  ): Pick<
    KnowledgeReadableResource,
    "provenance" | "sourceAuthority" | "verification" | "applicability" | "freshness"
  > {
    const verification = parseStoredVerification(
      revisionRow.verification,
      "verification",
    );
    const applicability = parseStoredApplicabilityJson(
      readStoredNullableString(revisionRow, "applicability_json"),
      "applicability_json",
    );
    return {
      provenance: sourceProvenance({
        canonical_id: documentRow.canonical_id,
        source_provider_id: revisionRow.source_provider_id,
        canonical_url: revisionRow.canonical_url,
        source_authority: revisionRow.source_authority,
        source_revision: revisionRow.source_revision,
        fetched_at: revisionRow.fetched_at,
      }),
      sourceAuthority: parseStoredAuthority(
        revisionRow.source_authority,
        "source_authority",
      ),
      ...(verification === undefined ? {} : { verification }),
      ...(applicability === undefined ? {} : { applicability }),
      freshness: historicalFreshness(revisionRow),
    };
  }

  function historicalFreshness(
    revision: Record<string, unknown>,
  ): Freshness {
    return {
      status: "historical",
      recordedAt: readStoredNumber(revision, "fetched_at"),
    };
  }

  function listDocuments(
    query: KnowledgeDocumentQuery,
  ): KnowledgeDocumentListResult {
    const parts: string[] = [];
    const parameters: (string | number)[] = [];
    const includeDomain =
      query.kinds === undefined || query.kinds.includes("domain");
    const includeDocument =
      query.kinds === undefined || query.kinds.includes("document");
    if (!includeDomain && !includeDocument) {
      return { entries: [], truncated: false };
    }
    if (includeDomain) {
      const domainClauses = ["1 = 1"];
      if (query.domainId !== undefined) {
        domainClauses.push("domain_id = ?");
        parameters.push(query.domainId);
      }
      if (query.sourceProviderId !== undefined) {
        domainClauses.push(
          "EXISTS (SELECT 1 FROM json_each(source_provider_ids_json) WHERE value = ?)",
        );
        parameters.push(query.sourceProviderId);
      }
      if (query.query !== undefined) {
        domainClauses.push("title LIKE ? ESCAPE '\\'");
        parameters.push(likePattern(query.query));
      }
      parts.push(`
        SELECT 'domain' AS kind, domain_id AS id, title AS title,
               NULL AS canonical_id, NULL AS source_provider_id,
               NULL AS fetched_at, NULL AS source_revision,
               authority AS source_authority
        FROM knowledge_domains
        WHERE ${domainClauses.join(" AND ")}
      `);
    }
    if (includeDocument) {
      const documentClauses = ["r.is_current = 1"];
      if (query.domainId !== undefined) {
        documentClauses.push("d.domain_id = ?");
        parameters.push(query.domainId);
      }
      if (query.sourceProviderId !== undefined) {
        documentClauses.push("r.source_provider_id = ?");
        parameters.push(query.sourceProviderId);
      }
      if (query.query !== undefined) {
        documentClauses.push(
          "(d.title LIKE ? ESCAPE '\\' OR d.canonical_id LIKE ? ESCAPE '\\')",
        );
        const pattern = likePattern(query.query);
        parameters.push(pattern, pattern);
      }
      applicabilityClauses(
        query.applicability,
        "r",
        documentClauses,
        parameters,
      );
      parts.push(`
        SELECT 'document' AS kind, d.document_key AS id, r.title AS title,
               d.canonical_id AS canonical_id,
               r.source_provider_id AS source_provider_id,
               r.fetched_at AS fetched_at,
               r.source_revision AS source_revision,
               r.source_authority AS source_authority
        FROM knowledge_documents d
        JOIN knowledge_document_revisions r
          ON r.document_key = d.document_key
        WHERE ${documentClauses.join(" AND ")}
      `);
    }

    const sql = `SELECT * FROM (${parts.join(" UNION ALL ")}) ORDER BY kind, id LIMIT ? OFFSET ?`;
    const rows = readDatabase
      .prepare(sql)
      .all(
        ...parameters,
        query.limit + 1,
        query.offset,
      ) as Record<string, unknown>[];
    const truncated = rows.length > query.limit;
    const page = truncated ? rows.slice(0, query.limit) : rows;
    const entries: KnowledgeDocumentListEntry[] = page.map((row) => {
      const kind = readStoredString(row, "kind");
      const title = readStoredNullableString(row, "title");
      if (kind === "domain") {
        return {
          kind: "domain",
          id: readStoredString(row, "id"),
          ...(title === undefined ? {} : { title }),
        };
      }
      const canonicalId = readStoredNullableString(row, "canonical_id");
      const sourceProviderId = readStoredNullableString(
        row,
        "source_provider_id",
      );
      const sourceRevision = readStoredNullableString(
        row,
        "source_revision",
      );
      return {
        kind: "document",
        id: readStoredString(row, "id"),
        ...(title === undefined ? {} : { title }),
        ...(canonicalId === undefined ? {} : { canonicalId }),
        ...(sourceProviderId === undefined ? {} : { sourceProviderId }),
        ...(row.fetched_at === null || row.fetched_at === undefined
          ? {}
          : { fetchedAt: readStoredNumber(row, "fetched_at") }),
        ...(sourceRevision === undefined ? {} : { sourceRevision }),
        ...(row.source_authority === null ||
        row.source_authority === undefined
          ? {}
          : {
              sourceAuthority: parseStoredAuthority(
                row.source_authority,
                "source_authority",
              ),
            }),
      };
    });
    return {
      entries,
      truncated,
      ...(truncated ? { nextOffset: query.offset + query.limit } : {}),
    };
  }

  function commitRevision(
    input: KnowledgeRevisionCommitInput,
  ): KnowledgeRevisionCommitResult {
    const documentKey = input.document.documentKey;
    const revision = input.document.revision;
    const previous = selectCurrentRevision.get(documentKey) as
      | Record<string, unknown>
      | undefined;
    const oldSectionIds = new Set<string>();
    const oldChunkIds = new Set<string>();
    if (previous !== undefined) {
      const oldRevision = readStoredString(previous, "revision");
      if (oldRevision !== revision) {
        deleteSupersededFts.run(documentKey, revision);
        deleteSupersededMap.run(documentKey, revision);
      }
      for (const row of selectSectionIds.all(
        documentKey,
        oldRevision,
      ) as Record<string, unknown>[]) {
        oldSectionIds.add(readStoredString(row, "section_id"));
      }
      for (const row of selectChunkIds.all(
        documentKey,
        oldRevision,
      ) as Record<string, unknown>[]) {
        oldChunkIds.add(readStoredString(row, "chunk_id"));
      }
    }
    const changedSectionCount = input.sections.filter(
      (section) => !oldSectionIds.has(section.sectionId),
    ).length;
    const changedChunkCount = input.chunks.filter(
      (chunk) => !oldChunkIds.has(chunk.chunkId),
    ).length;
    upsertDomainStatement.run(
      input.domain.domainId,
      input.domain.title ?? null,
      input.domain.description ?? null,
      input.domain.applicability === undefined
        ? null
        : JSON.stringify(input.domain.applicability),
      input.domain.sourceProviderIds === undefined
        ? null
        : JSON.stringify(input.domain.sourceProviderIds),
      input.domain.authority,
      input.domain.updatePolicy ?? null,
      input.ingestedAt,
    );
    const existing = selectDocument.get(documentKey) as
      | Record<string, unknown>
      | undefined;
    if (existing === undefined) {
      insertDocument.run(
        documentKey,
        input.source.canonicalId,
        input.document.domainId,
        input.document.title,
        input.source.sourceProviderId ?? null,
        input.source.canonicalUrl ?? null,
        input.source.authority,
        input.ingestedAt,
      );
    } else {
      updateDocument.run(
        input.document.domainId,
        input.document.title,
        input.source.sourceProviderId ?? null,
        input.source.canonicalUrl ?? null,
        input.source.authority,
        documentKey,
      );
    }
    const historical = selectRevision.get(documentKey, revision) as
      | Record<string, unknown>
      | undefined;
    clearCurrent.run(documentKey);
    if (historical !== undefined) {
      // A -> B -> A: the content-addressed revision already exists. Reuse it
      // instead of inserting a duplicate primary key; reads keep its own
      // revision-level metadata and the index is repaired by index().
      const historicalHash = readStoredString(historical, "content_hash");
      if (historicalHash !== input.document.contentHash) {
        throw corrupt("revision");
      }
      restoreCurrentRevision.run(documentKey, revision);
      return {
        persisted: true,
        changedSectionCount: 0,
        changedChunkCount: 0,
      };
    }
    insertRevision.run(
      documentKey,
      revision,
      input.document.contentHash,
      input.document.title,
      input.source.sourceProviderId ?? null,
      input.source.canonicalUrl ?? null,
      input.source.authority,
      input.source.sourceRevision ?? null,
      input.fetchedAt,
      input.ingestedAt,
      input.parserVersion,
      input.applicability === undefined
        ? null
        : JSON.stringify(input.applicability),
      input.verification ?? null,
      1,
      input.content,
    );
    for (const section of input.sections) {
      insertSectionContent.run(section.contentHash, section.content);
      insertSection.run(
        section.sectionId,
        revision,
        documentKey,
        section.parentSectionId ?? null,
        section.contentHash,
        JSON.stringify(section.headingPath),
        section.orderIndex,
      );
      insertResourceId.run(
        section.sectionId,
        revision,
        "section",
        documentKey,
      );
    }
    for (const chunk of input.chunks) {
      insertChunkContent.run(chunk.contentHash, chunk.content);
      insertChunk.run(
        chunk.chunkId,
        revision,
        documentKey,
        chunk.sectionId,
        chunk.contentHash,
        JSON.stringify(chunk.headingPath),
        chunk.orderIndex,
        chunk.charCount,
      );
      insertResourceId.run(chunk.chunkId, revision, "chunk", documentKey);
    }
    return {
      persisted: true,
      changedSectionCount,
      changedChunkCount,
    };
  }

  function search(query: {
    readonly query: string;
    readonly domainId?: string;
    readonly sourceProviderId?: string;
    readonly documentId?: string;
    readonly applicability?: KnowledgeApplicability;
    readonly limit: number;
    readonly cursor?: string;
  }): KnowledgeSearchIndexResult {
    const matchQuery = ftsQuery(query.query);
    const orQuery = ftsOrQuery(query.query);
    const decodedCursor =
      query.cursor === undefined ? undefined : decodeSearchCursor(query.cursor);
    if (
      decodedCursor !== undefined &&
      (decodedCursor.mode === "keyset") !== (matchQuery === undefined)
    ) {
      throw invalidCursor("search");
    }
    const offset = decodedCursor && decodedCursor.mode !== "keyset"
      ? decodedCursor.offset
      : 0;

    const executeSearch = (
      activeMatch: string | undefined,
    ): Record<string, unknown>[] => {
      const clauses: string[] = [];
      const parameters: (string | number)[] = [];
      if (activeMatch !== undefined) {
        clauses.push("knowledge_chunk_fts MATCH ?");
        parameters.push(activeMatch);
      }
      if (query.domainId !== undefined) {
        clauses.push("d.domain_id = ?");
        parameters.push(query.domainId);
      }
      if (query.sourceProviderId !== undefined) {
        clauses.push("r.source_provider_id = ?");
        parameters.push(query.sourceProviderId);
      }
      if (query.documentId !== undefined) {
        clauses.push("d.document_key = ?");
        parameters.push(query.documentId);
      }
      applicabilityClauses(query.applicability, "r", clauses, parameters);
      if (decodedCursor?.mode === "keyset") {
        clauses.push(
          "(c.document_key, c.revision, c.section_id, c.order_index, c.chunk_id) > (?, ?, ?, ?, ?)",
        );
        parameters.push(
          decodedCursor.documentKey,
          decodedCursor.revision,
          decodedCursor.sectionId,
          decodedCursor.orderIndex,
          decodedCursor.chunkId,
        );
      }
      const rankOrder = activeMatch === undefined
        ? ""
        : "CAST(f.aux_rank AS INTEGER) ASC, bm25(knowledge_chunk_fts, 0, 0, 0, 0, 4.0, 6.0, 1.5, 3.0) ASC, ";
      const sql = `
        SELECT c.chunk_id, c.document_key, c.revision, c.section_id,
               c.chunk_hash, c.heading_path_json, c.order_index,
               r.title AS document_title, d.canonical_id,
               r.source_authority, r.source_provider_id,
               r.fetched_at, r.source_revision, r.applicability_json,
               r.verification,
               cc.content AS content
               ${
                 activeMatch === undefined
                   ? ""
                   : `, highlight(knowledge_chunk_fts, 7, '[', ']') AS highlighted_content,
                       snippet(knowledge_chunk_fts, 7, '[', ']', '…', 32) AS fts_snippet`
               }
        FROM knowledge_chunks c
        JOIN knowledge_document_revisions r
          ON r.document_key = c.document_key
         AND r.revision = c.revision
         AND r.is_current = 1
        JOIN knowledge_documents d ON d.document_key = c.document_key
        JOIN knowledge_chunk_contents cc ON cc.chunk_hash = c.chunk_hash
        ${activeMatch === undefined ? "" : `JOIN knowledge_chunk_fts_map m ON m.chunk_id = c.chunk_id AND m.revision = c.revision
          JOIN knowledge_chunk_fts f ON f.rowid = m.fts_rowid`}
        WHERE ${clauses.length === 0 ? "1 = 1" : clauses.join(" AND ")}
        ORDER BY ${rankOrder}c.document_key, c.revision, c.section_id, c.order_index, c.chunk_id
        LIMIT ?${activeMatch === undefined ? "" : " OFFSET ?"}
      `;
      return readDatabase
        .prepare(sql)
        .all(
          ...parameters,
          query.limit + 1,
          ...(activeMatch === undefined ? [] : [offset]),
        ) as Record<string, unknown>[];
    };

    let mode: "and" | "or" = decodedCursor?.mode === "or" ? "or" : "and";
    let activeMatch = mode === "or" ? orQuery ?? matchQuery : matchQuery;
    let rows = executeSearch(activeMatch);
    if (
      decodedCursor === undefined &&
      rows.length === 0 &&
      orQuery !== undefined
    ) {
      mode = "or";
      activeMatch = orQuery;
      rows = executeSearch(activeMatch);
    }
    const truncated = rows.length > query.limit;
    const page = truncated ? rows.slice(0, query.limit) : rows;
    const items: KnowledgeSearchItem[] = page.map((row) => {
      const chunkId = readStoredString(row, "chunk_id");
      const revision = readStoredString(row, "revision");
      const chunkHash = readStoredString(row, "chunk_hash");
      const headingPath = parseHeadingPath(
        parseStoredJson(
          readStoredString(row, "heading_path_json"),
          "heading_path_json",
        ),
        "heading_path_json",
      );
      const content = readStoredString(row, "content");
      let snippet: string;
      if (activeMatch === undefined) {
        snippet = boundSnippet(content);
      } else if (Array.from(content).length <= SNIPPET_MAX_CHARS) {
        const highlighted = readStoredString(row, "highlighted_content");
        snippet =
          highlighted.includes("[") && Array.from(highlighted).length <= SNIPPET_MAX_CHARS
            ? highlighted
            : content;
      } else {
        const excerpt = readStoredString(row, "fts_snippet");
        snippet = boundSnippet(excerpt.includes("[") ? excerpt : content);
      }
      const verification = parseStoredVerification(
        row.verification,
        "verification",
      );
      const applicability = parseStoredApplicabilityJson(
        readStoredNullableString(row, "applicability_json"),
        "applicability_json",
      );
      return {
        ref: {
          providerId,
          resourceType: "chunk",
          resourceId: chunkId,
          revision,
          contentHash: chunkHash,
        },
        title: readStoredString(row, "document_title"),
        headingPath,
        snippet,
        contentMediaType: "text/markdown",
        provenance: sourceProvenance(row),
        sourceAuthority: parseStoredAuthority(
          row.source_authority,
          "source_authority",
        ),
        ...(verification === undefined ? {} : { verification }),
        ...(applicability === undefined ? {} : { applicability }),
        freshness: {
          status: "historical",
          recordedAt: readStoredNumber(row, "fetched_at"),
        },
      };
    });
    const last = page.at(-1);
    return {
      items,
      truncated,
      ...(truncated && last !== undefined
        ? {
            nextCursor: activeMatch !== undefined
              ? encodeSearchCursor({
                  mode,
                  offset: offset + page.length,
                })
              : encodeSearchCursor({
                  documentKey: readStoredString(last, "document_key"),
                  revision: readStoredString(last, "revision"),
                  sectionId: readStoredString(last, "section_id"),
                  orderIndex: readStoredNumber(last, "order_index"),
                  chunkId: readStoredString(last, "chunk_id"),
                }),
          }
        : {}),
    };
  }

  let backendClose: Promise<void> | undefined;
  const backend: KnowledgeBackend = {
    providerId,
    documentStore,
    searchIndex,
    snapshotStore,
    health: () => documentStore.health(),
    close() {
      if (backendClose === undefined) {
        backendClose = (async () => {
          await documentStore.close();
          await searchIndex.close();
          await snapshotStore.close();
        })();
      }
      return backendClose;
    },
  };
  return backend;
}

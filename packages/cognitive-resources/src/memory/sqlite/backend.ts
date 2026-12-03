/**
 * SQLite implementation of the internal Memory ports.
 *
 * `MemoryStore` owns canonical records and idempotency; `MemoryRetriever` is a
 * derived read over the same store. No separate MemoryIndex exists in the
 * first implementation; a future index must be rebuildable from the store.
 * This file is not imported by `./memory` and may be replaced by another
 * backend without changing the public provider contract.
 *
 * Coverage note: the failing health probe and failing close catches are
 * failure-of-failure paths that cannot be injected through the port API
 * without exposing the database handle. They always surface an explicit
 * unavailable health or storage error; the exception is recorded in
 * docs/tasks/l5-cognitive-resources.md (L5.1-F).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  DomainProviderError,
  parseConfidence,
  parseEvidenceRef,
  parseFreshness,
  parseProvenance,
  parseResourceRef,
  parseResourceScope,
} from "@ludens/cognitive-resources/contracts";
import type { ResourceScope } from "@ludens/cognitive-resources/contracts/types";
import {
  MEMORY_CLAIM_KINDS,
  MEMORY_RECORD_KINDS,
} from "@ludens/cognitive-resources/memory/contracts";
import { parseApplicabilityShape } from "@ludens/cognitive-resources/memory/applicability";
import { canonicalMemoryWritePayload } from "@ludens/cognitive-resources/memory/idempotency";
import type {
  MemoryClaimKind,
  MemoryExactRef,
  MemoryQuery,
  MemoryQueryResult,
  MemoryRecord,
  MemoryRecordKind,
  MemoryRecordSummary,
  MemoryRetireInput,
  MemoryRetireResult,
  MemoryWriteInput,
  MemoryWriteResult,
} from "@ludens/cognitive-resources/memory/contracts";
import type {
  MemoryBackend,
  MemoryRetriever,
  MemoryStore,
} from "@ludens/cognitive-resources/memory/ports";
import { applyMemoryStoreSchema } from "@ludens/cognitive-resources/memory/sqlite/schema";
import {
  DEFAULT_LIMIT,
  RESOURCE_TYPE,
  invalidInput,
  isOneOf,
  sameScope,
  scopeKey,
} from "@ludens/cognitive-resources/memory/sqlite/shared";

export interface SqliteMemoryBackendOptions {
  readonly filePath: string;
  readonly providerId?: string;
  readonly clock?: () => number;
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

function unavailable(message: string): DomainProviderError {
  return new DomainProviderError("provider_unavailable", message, {
    retryable: true,
  });
}

function corrupt(field: string): DomainProviderError {
  return new DomainProviderError(
    "storage_error",
    `stored memory record is invalid at ${field}`,
    { retryable: false, details: { field } },
  );
}

function parseKind(value: unknown): MemoryRecordKind {
  if (!isOneOf(value, MEMORY_RECORD_KINDS)) {
    throw corrupt("kind");
  }
  return value;
}

function parseClaim(value: unknown): MemoryClaimKind {
  if (!isOneOf(value, MEMORY_CLAIM_KINDS)) {
    throw corrupt("claim");
  }
  return value;
}

function parseStored<T>(
  parser: (value: unknown, path?: string) => T,
  value: unknown,
  field: string,
): T {
  try {
    return parser(value, field);
  } catch {
    throw corrupt(field);
  }
}

function parseStoredApplicability(
  value: unknown,
  field: string,
): MemoryRecord["applicability"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw corrupt(field);
  }
  const parsed = parseApplicabilityShape(value as Record<string, unknown>);
  if (!parsed.ok) {
    throw corrupt(field);
  }
  return parsed.value;
}

function parseStoredMemoryRef(
  value: unknown,
  providerId: string,
  field: string,
): MemoryExactRef {
  const ref = parseStored(parseResourceRef, value, field);
  if (
    ref.providerId !== providerId ||
    ref.resourceType !== RESOURCE_TYPE ||
    (ref.revision === undefined && ref.contentHash === undefined)
  ) {
    throw corrupt(field);
  }
  return ref as MemoryExactRef;
}

function hashPayload(payload: string): string {
  return `sha256:${createHash("sha256").update(payload, "utf8").digest("hex")}`;
}

const SUMMARY_MAX_CHARS = 500;

function summarize(content: string): string {
  const characters = Array.from(content);
  if (characters.length <= SUMMARY_MAX_CHARS) {
    return content;
  }
  return `${characters.slice(0, SUMMARY_MAX_CHARS - 1).join("")}…`;
}

function encodeCursor(recordedAt: number, resourceId: string): string {
  return Buffer.from(
    JSON.stringify({ recordedAt, resourceId }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(cursor: string): {
  readonly recordedAt: number;
  readonly resourceId: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw invalidInput("cursor", "must be a valid memory cursor");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalidInput("cursor", "must be a valid memory cursor");
  }
  const object = parsed as Record<string, unknown>;
  const recordedAt = object.recordedAt;
  const resourceId = object.resourceId;
  if (
    typeof recordedAt !== "number" ||
    !Number.isInteger(recordedAt) ||
    recordedAt < 0 ||
    typeof resourceId !== "string" ||
    resourceId.length === 0
  ) {
    throw invalidInput("cursor", "must be a valid memory cursor");
  }
  return { recordedAt, resourceId };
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

function storedRef(
  row: Record<string, unknown>,
  providerId: string,
): MemoryExactRef {
  const storedProviderId = readStoredString(row, "provider_id");
  const storedType = readStoredString(row, "resource_type");
  const resourceId = readStoredString(row, "resource_id");
  const revision = readStoredString(row, "revision");
  const contentHash = readStoredString(row, "content_hash");
  if (storedProviderId !== providerId || storedType !== RESOURCE_TYPE) {
    throw corrupt("ref");
  }
  return {
    providerId,
    resourceType: RESOURCE_TYPE,
    resourceId,
    revision,
    contentHash,
  };
}

function rowToRecord(
  row: Record<string, unknown>,
  providerId: string,
): MemoryRecord {
  const ref = storedRef(row, providerId);
  const scope = parseStored(
    parseResourceScope,
    parseStoredJson(
      readStoredString(row, "scope_json"),
      "scope_json",
    ),
    "scope_json",
  );
  const provenance = parseStored(
    parseProvenance,
    parseStoredJson(
      readStoredString(row, "provenance_json"),
      "provenance_json",
    ),
    "provenance_json",
  );
  const evidenceValue = parseStoredJson(
    readStoredString(row, "evidence_json"),
    "evidence_json",
  );
  if (!Array.isArray(evidenceValue)) {
    throw corrupt("evidence_json");
  }
  const evidenceRefs = evidenceValue.map((evidence, index) =>
    parseStored(
      parseEvidenceRef,
      evidence,
      `evidence_json[${index}]`,
    ),
  );
  const applicabilityJson = readStoredNullableString(
    row,
    "applicability_json",
  );
  const applicability =
    applicabilityJson === undefined
      ? undefined
      : parseStoredApplicability(
          parseStoredJson(applicabilityJson, "applicability_json"),
          "applicability_json",
        );
  const confidenceJson = readStoredNullableString(row, "confidence_json");
  const confidence =
    confidenceJson === undefined
      ? undefined
      : parseStored(
          parseConfidence,
          parseStoredJson(confidenceJson, "confidence_json"),
          "confidence_json",
        );
  const freshnessJson = readStoredNullableString(row, "freshness_json");
  const freshness =
    freshnessJson === undefined
      ? undefined
      : parseStored(
          parseFreshness,
          parseStoredJson(freshnessJson, "freshness_json"),
          "freshness_json",
        );
  const supersedesJson = readStoredNullableString(row, "supersedes_json");
  const supersedes =
    supersedesJson === undefined
      ? undefined
      : parseStoredMemoryRef(
          parseStoredJson(supersedesJson, "supersedes_json"),
          providerId,
          "supersedes_json",
        );
  const derivedValue = parseStoredJson(
    readStoredString(row, "derived_from_json"),
    "derived_from_json",
  );
  if (!Array.isArray(derivedValue)) {
    throw corrupt("derived_from_json");
  }
  const derivedFrom = derivedValue.map((value, index) =>
    parseStoredMemoryRef(value, providerId, `derived_from_json[${index}]`),
  );
  const relatedEntityValue = parseStoredJson(
    readStoredString(row, "related_entity_ids_json"),
    "related_entity_ids_json",
  );
  const relatedGoalValue = parseStoredJson(
    readStoredString(row, "related_goal_ids_json"),
    "related_goal_ids_json",
  );
  if (!Array.isArray(relatedEntityValue) || !Array.isArray(relatedGoalValue)) {
    throw corrupt("related_ids_json");
  }
  const relatedEntityIds = relatedEntityValue.map((value) => {
    if (typeof value !== "string" || value.length === 0) {
      throw corrupt("related_entity_ids_json");
    }
    return value;
  });
  const relatedGoalIds = relatedGoalValue.map((value) => {
    if (typeof value !== "string" || value.length === 0) {
      throw corrupt("related_goal_ids_json");
    }
    return value;
  });
  const contentMediaType = readStoredNullableString(
    row,
    "content_media_type",
  );
  if (
    contentMediaType !== undefined &&
    contentMediaType !== "text/plain" &&
    contentMediaType !== "application/json"
  ) {
    throw corrupt("content_media_type");
  }
  const record: MemoryRecord = {
    ref,
    scope,
    kind: parseKind(row.kind),
    claim: parseClaim(row.claim),
    category: readStoredString(row, "category"),
    content: readStoredString(row, "content"),
    ...(contentMediaType === undefined ? {} : { contentMediaType }),
    provenance,
    evidenceRefs,
    occurredAt: readStoredNumber(row, "occurred_at"),
    recordedAt: readStoredNumber(row, "recorded_at"),
    ...(applicability === undefined ? {} : { applicability }),
    relatedEntityIds,
    relatedGoalIds,
    ...(confidence === undefined ? {} : { confidence }),
    ...(freshness === undefined ? {} : { freshness }),
    ...(supersedes === undefined ? {} : { supersedes }),
    derivedFrom,
  };
  verifyRecordPayload(record, readStoredString(row, "content_hash"));
  return record;
}

/**
 * Stored content must still produce the payload hash that names the record.
 * A caller-supplied recordedAt participates in the canonical payload while a
 * provider-assigned one does not, so both accepted forms are checked.
 */
function verifyRecordPayload(record: MemoryRecord, storedHash: string): void {
  const input: MemoryWriteInput = {
    kind: record.kind,
    claim: record.claim,
    category: record.category,
    content: record.content,
    ...(record.contentMediaType === undefined
      ? {}
      : { contentMediaType: record.contentMediaType }),
    scope: record.scope,
    provenance: record.provenance,
    evidenceRefs: record.evidenceRefs,
    occurredAt: record.occurredAt,
    ...(record.applicability === undefined
      ? {}
      : { applicability: record.applicability }),
    relatedEntityIds: record.relatedEntityIds,
    relatedGoalIds: record.relatedGoalIds,
    ...(record.confidence === undefined
      ? {}
      : { confidence: record.confidence }),
    ...(record.freshness === undefined ? {} : { freshness: record.freshness }),
    ...(record.supersedes === undefined
      ? {}
      : { supersedes: record.supersedes }),
    derivedFrom: record.derivedFrom,
  };
  const withoutRecordedAt = hashPayload(canonicalMemoryWritePayload(input));
  const withRecordedAt = hashPayload(
    canonicalMemoryWritePayload({
      ...input,
      recordedAt: record.recordedAt,
    }),
  );
  if (storedHash !== withoutRecordedAt && storedHash !== withRecordedAt) {
    throw corrupt("content_hash");
  }
}

function effectiveFreshness(
  record: MemoryRecord,
  now: number,
): MemoryRecord["freshness"] {
  const freshness = record.freshness;
  if (
    (freshness?.status === "current" || freshness?.status === "recent") &&
    freshness.validUntil !== undefined &&
    now > freshness.validUntil
  ) {
    return {
      status: "historical",
      recordedAt: freshness.verifiedAt ?? record.recordedAt,
    };
  }
  return freshness;
}

function toSummary(record: MemoryRecord, now: number): MemoryRecordSummary {
  const freshness = effectiveFreshness(record, now);
  return {
    ref: record.ref,
    scope: record.scope,
    kind: record.kind,
    claim: record.claim,
    category: record.category,
    summary: summarize(record.content),
    ...(record.contentMediaType === undefined
      ? {}
      : { contentMediaType: record.contentMediaType }),
    ...(record.applicability === undefined
      ? {}
      : { applicability: record.applicability }),
    provenance: record.provenance,
    evidenceRefs: record.evidenceRefs,
    occurredAt: record.occurredAt,
    recordedAt: record.recordedAt,
    ...(freshness === undefined ? {} : { freshness }),
    ...(record.confidence === undefined
      ? {}
      : { confidence: record.confidence }),
  };
}

function transaction<T>(database: DatabaseSync, operation: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const value = operation();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The original failure is the useful one.
    }
    throw error;
  }
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("UNIQUE constraint failed")
  );
}

function openDatabase(filePath: string): DatabaseSync {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(filePath);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = NORMAL");
    database.exec("PRAGMA busy_timeout = 5000");
    applyMemoryStoreSchema(database);
    return database;
  } catch (error) {
    try {
      database?.close();
    } catch {
      // Opening failed; the original error is the useful one.
    }
    throw storageError(
      `memory store could not be opened: ${
        error instanceof Error ? error.message : String(error)
      }`,
      error,
      !(error instanceof Error
        ? error.message
        : String(error)
      ).includes("unsupported memory store schema version"),
    );
  }
}

export async function createSqliteMemoryBackend(
  options: SqliteMemoryBackendOptions,
): Promise<MemoryBackend> {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.filePath !== "string" ||
    options.filePath.length === 0
  ) {
    throw invalidInput("filePath", "must be a non-empty string");
  }
  const filePath = options.filePath;
  const providerId = options.providerId ?? "memory:sqlite";
  if (providerId.length === 0) {
    throw invalidInput("providerId", "must be a non-empty string");
  }
  const clock = options.clock ?? Date.now;
  if (typeof clock !== "function") {
    throw invalidInput("clock", "must be a function");
  }
  if (filePath !== ":memory:") {
    try {
      await mkdir(dirname(filePath), { recursive: true });
    } catch (error) {
      throw storageError(
        `memory store directory could not be created: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error,
      );
    }
  }

  const database = openDatabase(filePath);
  let closed = false;
  const ensureOpen = (): void => {
    if (closed) {
      throw unavailable(`memory provider ${providerId} is closed`);
    }
  };

  const selectById = database.prepare(
    "SELECT * FROM memory_records WHERE resource_id = ?",
  );
  const selectIdempotent = database.prepare(
    "SELECT * FROM memory_records WHERE scope_key = ? AND idempotency_key = ?",
  );
  const insert = database.prepare(`
    INSERT INTO memory_records (
      resource_id, provider_id, resource_type, revision, content_hash,
      scope_key, scope_json, kind, claim, category, content,
      content_media_type, provenance_json, evidence_json, occurred_at,
      recorded_at, applicability_json, related_entity_ids_json,
      related_goal_ids_json, confidence_json, freshness_json, supersedes_json,
      derived_from_json, payload_hash, idempotency_key
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?
    )
  `);
  const healthCheck = database.prepare("SELECT 1 AS ok");

  const store: MemoryStore = {
    write(input: MemoryWriteInput, scope: ResourceScope) {
      ensureOpen();
      if (!sameScope(input.scope, scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "write scope does not match the trusted call scope",
        );
      }
      const payload = canonicalMemoryWritePayload(input);
      const payloadHash = hashPayload(payload);
      const recordedAt = input.recordedAt ?? clock();
      const resourceId = randomUUID();
      const ref: MemoryExactRef = {
        providerId,
        resourceType: RESOURCE_TYPE,
        resourceId,
        revision: "1",
        contentHash: payloadHash,
      };
      const storedScopeKey = scopeKey(input.scope);

      const write = (): MemoryWriteResult => {
        const idempotencyKey = input.idempotencyKey;
        if (idempotencyKey !== undefined) {
          const existing = selectIdempotent.get(
            storedScopeKey,
            idempotencyKey,
          );
          if (existing !== undefined) {
            return replay(existing, payloadHash, providerId);
          }
        }
        if (input.supersedes !== undefined) {
          const supersededRow = selectById.get(input.supersedes.resourceId) as
            | Record<string, unknown>
            | undefined;
          if (supersededRow === undefined) {
            throw new DomainProviderError(
              "not_found",
              "superseded memory record was not found",
              { retryable: false },
            );
          }
          const supersededRecord = rowToRecord(supersededRow, providerId);
          if (!sameScope(supersededRecord.scope, scope)) {
            throw new DomainProviderError(
              "permission_denied",
              "superseded record is outside the trusted call scope",
              { retryable: false },
            );
          }
          if (
            (input.supersedes.revision !== undefined &&
              input.supersedes.revision !== supersededRecord.ref.revision) ||
            (input.supersedes.contentHash !== undefined &&
              input.supersedes.contentHash !==
                supersededRecord.ref.contentHash)
          ) {
            throw new DomainProviderError(
              "stale_reference",
              "supersedes reference anchors do not match the stored record",
              { retryable: false },
            );
          }
        }
        try {
          insert.run(
            resourceId,
            providerId,
            RESOURCE_TYPE,
            "1",
            payloadHash,
            storedScopeKey,
            JSON.stringify(input.scope),
            input.kind,
            input.claim,
            input.category,
            input.content,
            input.contentMediaType ?? null,
            JSON.stringify(input.provenance),
            JSON.stringify(input.evidenceRefs),
            input.occurredAt,
            recordedAt,
            input.applicability === undefined
              ? null
              : JSON.stringify(input.applicability),
            JSON.stringify(input.relatedEntityIds ?? []),
            JSON.stringify(input.relatedGoalIds ?? []),
            input.confidence === undefined
              ? null
              : JSON.stringify(input.confidence),
            input.freshness === undefined
              ? null
              : JSON.stringify(input.freshness),
            input.supersedes === undefined
              ? null
              : JSON.stringify(input.supersedes),
            JSON.stringify(input.derivedFrom ?? []),
            payloadHash,
            idempotencyKey ?? null,
          );
        } catch (error) {
          if (
            idempotencyKey !== undefined &&
            isUniqueConstraint(error)
          ) {
            const existing = selectIdempotent.get(
              storedScopeKey,
              idempotencyKey,
            );
            if (existing !== undefined) {
              return replay(existing, payloadHash, providerId);
            }
          }
          throw error;
        }
        return { ref, recordedAt };
      };

      try {
        return Promise.resolve(transaction(database, write));
      } catch (error) {
        if (error instanceof DomainProviderError) {
          return Promise.reject(error);
        }
        return Promise.reject(
          storageError(
            `memory record could not be stored: ${
              error instanceof Error ? error.message : String(error)
            }`,
            error,
          ),
        );
      }
    },

    read(ref: MemoryExactRef, scope: ResourceScope) {
      ensureOpen();
      if (ref.providerId !== providerId) {
        throw new DomainProviderError(
          "permission_denied",
          "reference belongs to another provider",
        );
      }
      if (ref.resourceType !== RESOURCE_TYPE) {
        throw invalidInput("ref.resourceType", "must be memory");
      }
      if (ref.revision === undefined && ref.contentHash === undefined) {
        throw invalidInput(
          "ref",
          "must carry revision or contentHash for exact read",
        );
      }
      let row: Record<string, unknown> | undefined;
      try {
        row = selectById.get(ref.resourceId) as
          | Record<string, unknown>
          | undefined;
      } catch (error) {
        throw storageError(
          `memory record could not be read: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        );
      }
      if (row === undefined) {
        return Promise.resolve({ status: "not_found" });
      }
      const record = rowToRecord(row, providerId);
      if (!sameScope(record.scope, scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "record is outside the trusted call scope",
        );
      }
      if (
        (ref.revision !== undefined &&
          ref.revision !== record.ref.revision) ||
        (ref.contentHash !== undefined &&
          ref.contentHash !== record.ref.contentHash)
      ) {
        return Promise.resolve({ status: "stale" });
      }
      return Promise.resolve({ status: "found", record });
    },

    retire(input: MemoryRetireInput, scope: ResourceScope): Promise<MemoryRetireResult> {
      ensureOpen();
      const targetScopeKey = scopeKey(scope);
      const retiredAt = clock();
      const insertRetirement = database.prepare(
        `INSERT OR IGNORE INTO memory_retirements (resource_id, scope_key, retired_at, reason)
         VALUES (?, ?, ?, ?)`,
      );
      if ("ref" in input) {
        const lookup = selectById.get(input.ref.resourceId) as
          | Record<string, unknown>
          | undefined;
        if (lookup === undefined) {
          return Promise.resolve({ retiredCount: 0, retiredResourceIds: [] });
        }
        const record = rowToRecord(lookup, providerId);
        if (!sameScope(record.scope, scope)) {
          throw new DomainProviderError(
            "permission_denied",
            "record is outside the trusted call scope",
          );
        }
        if (
          (input.ref.revision !== undefined &&
            input.ref.revision !== record.ref.revision) ||
          (input.ref.contentHash !== undefined &&
            input.ref.contentHash !== record.ref.contentHash)
        ) {
          throw new DomainProviderError(
            "stale_reference",
            "reference anchors do not match the stored record",
          );
        }
        const changes = insertRetirement.run(
          record.ref.resourceId,
          targetScopeKey,
          retiredAt,
          input.reason ?? null,
        ).changes;
        return Promise.resolve({
          retiredCount: Number(changes),
          retiredResourceIds: Number(changes) > 0 ? [record.ref.resourceId] : [],
        });
      }
      const clauses = [
        "scope_key = ?",
        "EXISTS (SELECT 1 FROM json_each(related_goal_ids_json) WHERE value = ?)",
        `NOT EXISTS (
          SELECT 1 FROM memory_retirements AS retired
          WHERE retired.scope_key = memory_records.scope_key
            AND retired.resource_id = memory_records.resource_id
        )`,
      ];
      if (input.onlyExpiring === true) {
        clauses.push(
          "json_extract(freshness_json, '$.status') IN ('current', 'recent') AND json_extract(freshness_json, '$.validUntil') IS NOT NULL",
        );
      }
      const rows = database
        .prepare(`SELECT resource_id FROM memory_records WHERE ${clauses.join(" AND ")}`)
        .all(targetScopeKey, input.relatedGoalId) as Array<{ resource_id: string }>;
      const retiredIds: string[] = [];
      for (const row of rows) {
        const changes = insertRetirement.run(
          row.resource_id,
          targetScopeKey,
          retiredAt,
          input.reason ?? null,
        ).changes;
        if (Number(changes) > 0) {
          retiredIds.push(row.resource_id);
        }
      }
      return Promise.resolve({
        retiredCount: retiredIds.length,
        retiredResourceIds: retiredIds,
      });
    },
  };

  const retriever: MemoryRetriever = {
    retrieve(query: MemoryQuery, scope: ResourceScope) {
      ensureOpen();
      if (!sameScope(query.scope, scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "query scope does not match the trusted call scope",
        );
      }
      const limit = query.limit ?? DEFAULT_LIMIT;
      const now = clock();

      const clauses: string[] = ["scope_key = ?"];
      const parameters: (string | number)[] = [scopeKey(query.scope)];
      if (query.includeSuperseded !== true) {
        clauses.push(
          `NOT EXISTS (
            SELECT 1 FROM memory_records AS newer
            WHERE newer.scope_key = memory_records.scope_key
              AND newer.supersedes_json IS NOT NULL
              AND json_extract(newer.supersedes_json, '$.resourceId') = memory_records.resource_id
          )`,
        );
        clauses.push(
          `NOT EXISTS (
            SELECT 1 FROM memory_retirements AS retired
            WHERE retired.scope_key = memory_records.scope_key
              AND retired.resource_id = memory_records.resource_id
          )`,
        );
      }
      if (query.category !== undefined) {
        clauses.push("category = ?");
        parameters.push(query.category);
      }
      if (query.kinds !== undefined && query.kinds.length > 0) {
        clauses.push(
          `kind IN (${query.kinds.map(() => "?").join(", ")})`,
        );
        parameters.push(...query.kinds);
      }
      if (query.claims !== undefined && query.claims.length > 0) {
        clauses.push(
          `claim IN (${query.claims.map(() => "?").join(", ")})`,
        );
        parameters.push(...query.claims);
      }
      if (query.timeRange?.from !== undefined) {
        clauses.push("occurred_at >= ?");
        parameters.push(query.timeRange.from);
      }
      if (query.timeRange?.to !== undefined) {
        clauses.push("occurred_at <= ?");
        parameters.push(query.timeRange.to);
      }
      if (
        query.provenanceKinds !== undefined &&
        query.provenanceKinds.length > 0
      ) {
        clauses.push(
          `json_extract(provenance_json, '$.kind') IN (${query.provenanceKinds.map(() => "?").join(", ")})`,
        );
        parameters.push(...query.provenanceKinds);
      }
      if (
        query.freshnessStatuses !== undefined &&
        query.freshnessStatuses.length > 0
      ) {
        clauses.push(
          `(CASE
            WHEN json_extract(freshness_json, '$.status') IN ('current', 'recent')
              AND json_extract(freshness_json, '$.validUntil') IS NOT NULL
              AND ? > json_extract(freshness_json, '$.validUntil')
            THEN 'historical'
            ELSE json_extract(freshness_json, '$.status')
          END) IN (${query.freshnessStatuses.map(() => "?").join(", ")})`,
        );
        parameters.push(now, ...query.freshnessStatuses);
      } else if (
        query.includeHistorical !== true &&
        query.includeSuperseded !== true
      ) {
        clauses.push(
          `NOT (
            json_extract(freshness_json, '$.status') IN ('current', 'recent')
            AND json_extract(freshness_json, '$.validUntil') IS NOT NULL
            AND ? > json_extract(freshness_json, '$.validUntil')
          )`,
        );
        parameters.push(now);
      }
      if (query.minConfidence !== undefined) {
        clauses.push(
          "json_extract(confidence_json, '$.kind') = 'numeric'",
        );
        clauses.push("json_extract(confidence_json, '$.value') >= ?");
        parameters.push(query.minConfidence);
      }
      for (const entityId of query.relatedEntityIds ?? []) {
        clauses.push(
          "EXISTS (SELECT 1 FROM json_each(related_entity_ids_json) WHERE value = ?)",
        );
        parameters.push(entityId);
      }
      for (const goalId of query.relatedGoalIds ?? []) {
        clauses.push(
          "EXISTS (SELECT 1 FROM json_each(related_goal_ids_json) WHERE value = ?)",
        );
        parameters.push(goalId);
      }
      if (query.query.length > 0) {
        const tokens = [
          ...new Set(
            query.query
              .trim()
              .toLowerCase()
              .split(/\s+/)
              .filter((token) => token.length > 0),
          ),
        ].slice(0, 8);
        for (const token of tokens) {
          clauses.push(
            "(instr(lower(content), ?) > 0 OR instr(lower(category), ?) > 0)",
          );
          parameters.push(token, token);
        }
      }
      if (query.cursor !== undefined) {
        const cursor = decodeCursor(query.cursor);
        clauses.push(
          "(recorded_at < ? OR (recorded_at = ? AND resource_id > ?))",
        );
        parameters.push(
          cursor.recordedAt,
          cursor.recordedAt,
          cursor.resourceId,
        );
      }

      const sql = `SELECT * FROM memory_records WHERE ${clauses.join(
        " AND ",
      )} ORDER BY recorded_at DESC, resource_id ASC LIMIT ?`;
      let rows: Record<string, unknown>[];
      try {
        rows = database
          .prepare(sql)
          .all(...parameters, limit + 1) as Record<string, unknown>[];
      } catch (error) {
        throw storageError(
          `memory records could not be retrieved: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        );
      }
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const items = page.map((row) =>
        toSummary(rowToRecord(row, providerId), now),
      );
      const last = page.at(-1);
      const nextCursor =
        hasMore && last !== undefined
          ? encodeCursor(
              readStoredNumber(last, "recorded_at"),
              readStoredString(last, "resource_id"),
            )
          : undefined;
      const result: MemoryQueryResult = {
        items,
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: hasMore,
          issues: [],
          ...(nextCursor === undefined ? {} : { nextCursor }),
        },
      };
      return Promise.resolve(result);
    },
  };

  const backend: MemoryBackend = {
    providerId,
    store,
    retriever,

    async health() {
      if (closed) {
        return { status: "unavailable", reason: "provider is closed" };
      }
      try {
        healthCheck.get();
        return { status: "healthy" };
      } catch {
        return {
          status: "unavailable",
          reason: "memory database is not readable",
        };
      }
    },

    async close() {
      if (closed) {
        return;
      }
      closed = true;
      try {
        database.close();
      } catch (error) {
        throw storageError(
          `memory database could not be closed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          error,
        );
      }
    },
  };
  return backend;
}

function replay(
  row: Record<string, unknown>,
  payloadHash: string,
  providerId: string,
): MemoryWriteResult {
  const existingHash = readStoredString(row, "payload_hash");
  if (existingHash !== payloadHash) {
    throw invalidInput(
      "idempotencyKey",
      "was reused with a different semantic payload",
    );
  }
  return {
    ref: storedRef(row, providerId),
    recordedAt: readStoredNumber(row, "recorded_at"),
    deduplicated: true,
  };
}

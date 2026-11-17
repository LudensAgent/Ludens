/**
 * First persistent MemoryProvider, backed by Node's built-in SQLite.
 *
 * The database file is the sole content authority for this provider.
 * Records are append-only and immutable; `supersedes`/`derivedFrom` link to
 * the exact records a summary used. Idempotency keys, scope isolation and
 * exact-read anchors survive process restarts.
 *
 * Node's `node:sqlite` is still marked experimental upstream. This provider
 * therefore documents the requirement instead of presenting the API as
 * stable: a future Node change may require revisiting this adapter.
 *
 * Coverage note: three catches are failure-of-failure paths that cannot be
 * injected through the public provider API without exposing the database
 * handle: cleanup after a failed open, a failing health probe, and a failing
 * close. They always surface an explicit storage error or unavailable health;
 * the exception is recorded in docs/tasks/l5-cognitive-resources.md (L5.1-C).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CONTRACT_VERSION,
  DomainProviderError,
  parseConfidence,
  parseEvidenceRef,
  parseFreshness,
  parseProvenance,
  parseResourceRef,
  parseResourceScope,
  PROVENANCE_KINDS,
} from "@ludens/cognitive-resources/contracts";
import type {
  Confidence,
  EvidenceRef,
  Freshness,
  Provenance,
  ResourceRef,
  ResourceScope,
} from "@ludens/cognitive-resources/contracts/types";
import {
  MEMORY_CLAIM_KINDS,
  MEMORY_RECORD_KINDS,
} from "@ludens/cognitive-resources/memory/contracts";
import type {
  MemoryApplicability,
  MemoryClaimKind,
  MemoryExactRef,
  MemoryProvider,
  MemoryQuery,
  MemoryQueryResult,
  MemoryReadResult,
  MemoryRecord,
  MemoryRecordKind,
  MemoryRecordSummary,
  MemoryWriteInput,
  MemoryWriteResult,
} from "@ludens/cognitive-resources/memory/contracts";
import { canonicalMemoryWritePayload } from "@ludens/cognitive-resources/memory/idempotency";
import { applyMemoryStoreSchema } from "@ludens/cognitive-resources/memory/sqlite/schema";

const RESOURCE_TYPE = "memory" as const;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const SUMMARY_MAX_CHARS = 500;
const FRESHNESS_STATUSES = [
  "current",
  "recent",
  "historical",
  "stale",
  "unknown",
] as const;

export interface SqliteMemoryProviderOptions {
  /**
   * SQLite database path. A normal file persists across restarts; `:memory:`
   * is accepted for tests but is explicitly non-persistent.
   */
  readonly filePath: string;

  /** Stable provider identity. Defaults to `memory:sqlite`. */
  readonly providerId?: string;
}

interface ValidatedWrite {
  readonly input: MemoryWriteInput;
  readonly payloadHash: string;
}

function invalidInput(field: string, message: string): DomainProviderError {
  return new DomainProviderError("invalid_input", `${field}: ${message}`, {
    details: { field },
  });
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

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidInput(field, "must be an object");
  }
  return value as Record<string, unknown>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseWith<T>(
  parser: (value: unknown, path?: string) => T,
  value: unknown,
  field: string,
): T {
  try {
    return parser(value, field);
  } catch (error) {
    throw invalidInput(field, errorMessage(error));
  }
}

function parseStoredWith<T>(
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

function isOneOf<T extends string>(
  value: unknown,
  values: readonly T[],
): value is T {
  return (
    typeof value === "string" &&
    (values as readonly string[]).includes(value)
  );
}

function parseKind(value: unknown): MemoryRecordKind {
  if (!isOneOf(value, MEMORY_RECORD_KINDS)) {
    throw invalidInput("kind", `must be one of: ${MEMORY_RECORD_KINDS.join(", ")}`);
  }
  return value;
}

function parseClaim(value: unknown): MemoryClaimKind {
  if (!isOneOf(value, MEMORY_CLAIM_KINDS)) {
    throw invalidInput("claim", `must be one of: ${MEMORY_CLAIM_KINDS.join(", ")}`);
  }
  return value;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidInput(field, "must be a non-empty string");
  }
  return value;
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw invalidInput(field, "must be a string");
  }
  return value;
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    throw invalidInput(field, "must be a non-negative integer");
  }
  return value;
}

function stringList(value: unknown, field: string): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw invalidInput(field, "must be an array");
  }
  return value.map((item, index) =>
    nonEmptyString(item, `${field}[${index}]`),
  );
}

function parseOptionalList<T>(
  value: unknown,
  field: string,
  parseItem: (item: unknown, index: number) => T,
): readonly T[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalidInput(field, "must be an array");
  }
  return value.map(parseItem);
}

function parseList<T>(
  value: unknown,
  field: string,
  parseItem: (item: unknown, index: number) => T,
): readonly T[] {
  return parseOptionalList(value, field, parseItem) ?? [];
}

function parseApplicability(value: unknown): MemoryApplicability {
  const object = asRecord(value, "applicability");
  const known = ["gameVersion", "environmentRevision", "worldId"] as const;
  for (const key of Object.keys(object)) {
    if (!(known as readonly string[]).includes(key)) {
      throw invalidInput(`applicability.${key}`, "is not supported");
    }
  }
  const gameVersion =
    object.gameVersion === undefined
      ? undefined
      : nonEmptyString(object.gameVersion, "applicability.gameVersion");
  const environmentRevision =
    object.environmentRevision === undefined
      ? undefined
      : nonEmptyString(
          object.environmentRevision,
          "applicability.environmentRevision",
        );
  const worldId =
    object.worldId === undefined
      ? undefined
      : nonEmptyString(object.worldId, "applicability.worldId");
  return {
    ...(gameVersion === undefined ? {} : { gameVersion }),
    ...(environmentRevision === undefined ? {} : { environmentRevision }),
    ...(worldId === undefined ? {} : { worldId }),
  };
}

function parseContentMediaType(
  value: unknown,
): "text/plain" | "application/json" | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "text/plain" && value !== "application/json") {
    throw invalidInput(
      "contentMediaType",
      "must be text/plain or application/json",
    );
  }
  return value;
}

function isMemoryRefFor(
  ref: ResourceRef,
  providerId: string,
): ref is MemoryExactRef {
  return (
    ref.providerId === providerId &&
    ref.resourceType === RESOURCE_TYPE &&
    (ref.revision !== undefined || ref.contentHash !== undefined)
  );
}

function parseAnchoredMemoryRef(
  value: unknown,
  providerId: string,
  field: string,
): MemoryExactRef {
  const ref = parseWith(parseResourceRef, value, field);
  if (!isMemoryRefFor(ref, providerId)) {
    throw invalidInput(
      field,
      "must be an anchored memory ref for this provider",
    );
  }
  return ref;
}

function scopeKey(scope: ResourceScope): string {
  return JSON.stringify(scope);
}

function sameScope(a: ResourceScope, b: ResourceScope): boolean {
  return scopeKey(a) === scopeKey(b);
}

function readSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("aborted" in value) ||
    typeof (value as { readonly aborted?: unknown }).aborted !== "boolean"
  ) {
    throw invalidInput("context.signal", "must be an AbortSignal");
  }
  return value as AbortSignal;
}

interface ParsedContext {
  readonly scope: ResourceScope;
  readonly signal?: AbortSignal;
}

function readContext(raw: unknown): ParsedContext {
  const context = asRecord(raw, "context");
  return {
    scope: parseWith(parseResourceScope, context.scope, "context.scope"),
    signal: readSignal(context.signal),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new DomainProviderError("cancelled", "memory operation cancelled");
  }
}

function hashPayload(payload: string): string {
  return `sha256:${createHash("sha256").update(payload, "utf8").digest("hex")}`;
}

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

function decodeCursor(
  cursor: string,
): { readonly recordedAt: number; readonly resourceId: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw invalidInput("cursor", "must be a valid memory cursor");
  }
  const object = asRecord(parsed, "cursor");
  return {
    recordedAt: nonNegativeInteger(object.recordedAt, "cursor.recordedAt"),
    resourceId: nonEmptyString(object.resourceId, "cursor.resourceId"),
  };
}

function validateWriteInput(
  raw: unknown,
  providerId: string,
  contextScope: ResourceScope,
): ValidatedWrite {
  const input = asRecord(raw, "input");
  const scope = parseWith(parseResourceScope, input.scope, "scope");
  if (!sameScope(scope, contextScope)) {
    throw new DomainProviderError(
      "permission_denied",
      "write scope does not match the trusted call scope",
    );
  }

  const kind = parseKind(input.kind);
  const claim = parseClaim(input.claim);
  const category = nonEmptyString(input.category, "category");
  const content = nonEmptyString(input.content, "content");
  const contentMediaType = parseContentMediaType(input.contentMediaType);
  if (contentMediaType === "application/json") {
    try {
      JSON.parse(content);
    } catch {
      throw invalidInput("content", "must be valid JSON for application/json");
    }
  }

  const provenance = parseWith(
    parseProvenance,
    input.provenance,
    "provenance",
  );
  const evidenceRefs = parseList(
    input.evidenceRefs,
    "evidenceRefs",
    (evidence, index) =>
      parseWith(
        parseEvidenceRef,
        evidence,
        `evidenceRefs[${index}]`,
      ),
  );

  const occurredAt = nonNegativeInteger(input.occurredAt, "occurredAt");
  const recordedAt =
    input.recordedAt === undefined
      ? undefined
      : nonNegativeInteger(input.recordedAt, "recordedAt");
  const applicability =
    input.applicability === undefined
      ? undefined
      : parseApplicability(input.applicability);
  const relatedEntityIds = stringList(
    input.relatedEntityIds,
    "relatedEntityIds",
  );
  const relatedGoalIds = stringList(input.relatedGoalIds, "relatedGoalIds");
  const confidence: Confidence | undefined =
    input.confidence === undefined
      ? undefined
      : parseWith(parseConfidence, input.confidence, "confidence");
  const freshness: Freshness | undefined =
    input.freshness === undefined
      ? undefined
      : parseWith(parseFreshness, input.freshness, "freshness");
  const supersedes =
    input.supersedes === undefined
      ? undefined
      : parseAnchoredMemoryRef(input.supersedes, providerId, "supersedes");
  const derivedFrom = parseList(
    input.derivedFrom,
    "derivedFrom",
    (ref, index) =>
      parseAnchoredMemoryRef(ref, providerId, `derivedFrom[${index}]`),
  );
  const idempotencyKey =
    input.idempotencyKey === undefined
      ? undefined
      : nonEmptyString(input.idempotencyKey, "idempotencyKey");

  const normalized: MemoryWriteInput = {
    kind,
    claim,
    category,
    content,
    ...(contentMediaType === undefined ? {} : { contentMediaType }),
    scope,
    provenance,
    evidenceRefs,
    occurredAt,
    ...(recordedAt === undefined ? {} : { recordedAt }),
    ...(applicability === undefined ? {} : { applicability }),
    relatedEntityIds,
    relatedGoalIds,
    ...(confidence === undefined ? {} : { confidence }),
    ...(freshness === undefined ? {} : { freshness }),
    ...(supersedes === undefined ? {} : { supersedes }),
    derivedFrom,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
  const payload = canonicalMemoryWritePayload(normalized);
  return { input: normalized, payloadHash: hashPayload(payload) };
}

function parseQuery(
  raw: unknown,
  contextScope: ResourceScope,
): MemoryQuery {
  const input = asRecord(raw, "query");
  const scope = parseWith(parseResourceScope, input.scope, "query.scope");
  if (!sameScope(scope, contextScope)) {
    throw new DomainProviderError(
      "permission_denied",
      "query scope does not match the trusted call scope",
    );
  }

  const query = stringValue(input.query, "query");
  const category =
    input.category === undefined
      ? undefined
      : nonEmptyString(input.category, "category");
  const kinds = parseOptionalList(
    input.kinds,
    "kinds",
    (kind) => parseKind(kind),
  );
  const claims = parseOptionalList(
    input.claims,
    "claims",
    (claim) => parseClaim(claim),
  );
  const timeRange =
    input.timeRange === undefined
      ? undefined
      : (() => {
          const range = asRecord(input.timeRange, "timeRange");
          const from =
            range.from === undefined
              ? undefined
              : nonNegativeInteger(range.from, "timeRange.from");
          const to =
            range.to === undefined
              ? undefined
              : nonNegativeInteger(range.to, "timeRange.to");
          if (from !== undefined && to !== undefined && from > to) {
            throw invalidInput("timeRange", "from must not exceed to");
          }
          return {
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
          };
        })();
  const relatedEntityIds = stringList(
    input.relatedEntityIds,
    "relatedEntityIds",
  );
  const relatedGoalIds = stringList(input.relatedGoalIds, "relatedGoalIds");
  const limit =
    input.limit === undefined
      ? DEFAULT_LIMIT
      : (() => {
          const parsed = nonNegativeInteger(input.limit, "limit");
          if (parsed < 1 || parsed > MAX_LIMIT) {
            throw invalidInput("limit", `must be between 1 and ${MAX_LIMIT}`);
          }
          return parsed;
        })();
  const cursor =
    input.cursor === undefined
      ? undefined
      : nonEmptyString(input.cursor, "cursor");
  const freshnessStatuses = parseOptionalList(
    input.freshnessStatuses,
    "freshnessStatuses",
    (status, index) => {
      if (!isOneOf(status, FRESHNESS_STATUSES)) {
        throw invalidInput(
          `freshnessStatuses[${index}]`,
          `must be one of: ${FRESHNESS_STATUSES.join(", ")}`,
        );
      }
      return status;
    },
  );
  const minConfidence =
    input.minConfidence === undefined
      ? undefined
      : (() => {
          const value = input.minConfidence;
          if (
            typeof value !== "number" ||
            !Number.isFinite(value) ||
            value < 0 ||
            value > 1
          ) {
            throw invalidInput("minConfidence", "must be in [0, 1]");
          }
          return value;
        })();
  const provenanceKinds = parseOptionalList(
    input.provenanceKinds,
    "provenanceKinds",
    (kind, index) => {
      if (!isOneOf(kind, PROVENANCE_KINDS)) {
        throw invalidInput(
          `provenanceKinds[${index}]`,
          "must be a known provenance kind",
        );
      }
      return kind;
    },
  );

  return {
    query,
    ...(category === undefined ? {} : { category }),
    ...(kinds === undefined ? {} : { kinds }),
    ...(claims === undefined ? {} : { claims }),
    scope,
    ...(timeRange === undefined ? {} : { timeRange }),
    ...(relatedEntityIds.length === 0 ? {} : { relatedEntityIds }),
    ...(relatedGoalIds.length === 0 ? {} : { relatedGoalIds }),
    limit,
    ...(cursor === undefined ? {} : { cursor }),
    ...(freshnessStatuses === undefined ? {} : { freshnessStatuses }),
    ...(minConfidence === undefined ? {} : { minConfidence }),
    ...(provenanceKinds === undefined ? {} : { provenanceKinds }),
  };
}

function readStoredString(
  row: Record<string, unknown>,
  key: string,
  field: string,
): string {
  const value = row[key];
  if (typeof value !== "string" || value.length === 0) {
    throw corrupt(field);
  }
  return value;
}

function readStoredNullableString(
  row: Record<string, unknown>,
  key: string,
  field: string,
): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw corrupt(field);
  }
  return value;
}

function readStoredNumber(
  row: Record<string, unknown>,
  key: string,
  field: string,
): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw corrupt(field);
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
  const storedProviderId = readStoredString(
    row,
    "provider_id",
    "provider_id",
  );
  const ref = parseStoredWith(
    parseResourceRef,
    {
      providerId: storedProviderId,
      resourceType: readStoredString(row, "resource_type", "resource_type"),
      resourceId: readStoredString(row, "resource_id", "resource_id"),
      revision: readStoredString(row, "revision", "revision"),
      contentHash: readStoredString(row, "content_hash", "content_hash"),
    },
    "ref",
  );
  if (!isMemoryRefFor(ref, providerId)) {
    throw corrupt("ref");
  }
  return ref;
}

function rowToRecord(
  row: Record<string, unknown>,
  providerId: string,
): MemoryRecord {
  const ref = storedRef(row, providerId);
  const scope = parseStoredWith(
    parseResourceScope,
    parseStoredJson(
      readStoredString(row, "scope_json", "scope_json"),
      "scope_json",
    ),
    "scope",
  );
  const provenance = parseStoredWith(
    parseProvenance,
    parseStoredJson(
      readStoredString(row, "provenance_json", "provenance_json"),
      "provenance_json",
    ),
    "provenance",
  );
  const evidenceValue = parseStoredJson(
    readStoredString(row, "evidence_json", "evidence_json"),
    "evidence_json",
  );
  if (!Array.isArray(evidenceValue)) {
    throw corrupt("evidence_json");
  }
  const evidenceRefs = evidenceValue.map((evidence, index) =>
    parseStoredWith(
      parseEvidenceRef,
      evidence,
      `evidenceRefs[${index}]`,
    ),
  );
  const applicabilityJson = readStoredNullableString(
    row,
    "applicability_json",
    "applicability_json",
  );
  const applicability =
    applicabilityJson === undefined
      ? undefined
      : parseStoredApplicability(
          parseStoredJson(applicabilityJson, "applicability_json"),
        );
  const confidenceJson = readStoredNullableString(
    row,
    "confidence_json",
    "confidence_json",
  );
  const confidence =
    confidenceJson === undefined
      ? undefined
      : parseStoredWith(
          parseConfidence,
          parseStoredJson(confidenceJson, "confidence_json"),
          "confidence",
        );
  const freshnessJson = readStoredNullableString(
    row,
    "freshness_json",
    "freshness_json",
  );
  const freshness =
    freshnessJson === undefined
      ? undefined
      : parseStoredWith(
          parseFreshness,
          parseStoredJson(freshnessJson, "freshness_json"),
          "freshness",
        );
  const supersedesJson = readStoredNullableString(
    row,
    "supersedes_json",
    "supersedes_json",
  );
  const supersedes =
    supersedesJson === undefined
      ? undefined
      : parseStoredMemoryRef(
          parseStoredJson(supersedesJson, "supersedes_json"),
          providerId,
          "supersedes",
        );
  const derivedValue = parseStoredJson(
    readStoredString(row, "derived_from_json", "derived_from_json"),
    "derived_from_json",
  );
  if (!Array.isArray(derivedValue)) {
    throw corrupt("derived_from_json");
  }
  const derivedFrom = derivedValue.map((value, index) =>
    parseStoredMemoryRef(value, providerId, `derivedFrom[${index}]`),
  );
  const relatedEntityValue = parseStoredJson(
    readStoredString(
      row,
      "related_entity_ids_json",
      "related_entity_ids_json",
    ),
    "related_entity_ids_json",
  );
  const relatedGoalValue = parseStoredJson(
    readStoredString(row, "related_goal_ids_json", "related_goal_ids_json"),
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
    "content_media_type",
  );
  if (
    contentMediaType !== undefined &&
    contentMediaType !== "text/plain" &&
    contentMediaType !== "application/json"
  ) {
    throw corrupt("content_media_type");
  }

  return {
    ref,
    scope,
    kind: parseStoredKind(row),
    claim: parseStoredClaim(row),
    category: readStoredString(row, "category", "category"),
    content: readStoredString(row, "content", "content"),
    ...(contentMediaType === undefined ? {} : { contentMediaType }),
    provenance,
    evidenceRefs,
    occurredAt: readStoredNumber(row, "occurred_at", "occurred_at"),
    recordedAt: readStoredNumber(row, "recorded_at", "recorded_at"),
    ...(applicability === undefined ? {} : { applicability }),
    relatedEntityIds,
    relatedGoalIds,
    ...(confidence === undefined ? {} : { confidence }),
    ...(freshness === undefined ? {} : { freshness }),
    ...(supersedes === undefined ? {} : { supersedes }),
    derivedFrom,
  };
}

function parseStoredApplicability(value: unknown): MemoryApplicability {
  try {
    return parseApplicability(value);
  } catch {
    throw corrupt("applicability_json");
  }
}

function parseStoredKind(row: Record<string, unknown>): MemoryRecordKind {
  const value = row.kind;
  if (!isOneOf(value, MEMORY_RECORD_KINDS)) {
    throw corrupt("kind");
  }
  return value;
}

function parseStoredClaim(row: Record<string, unknown>): MemoryClaimKind {
  const value = row.claim;
  if (!isOneOf(value, MEMORY_CLAIM_KINDS)) {
    throw corrupt("claim");
  }
  return value;
}

function parseStoredMemoryRef(
  value: unknown,
  providerId: string,
  field: string,
): MemoryExactRef {
  const ref = parseStoredWith(parseResourceRef, value, field);
  if (!isMemoryRefFor(ref, providerId)) {
    throw corrupt(field);
  }
  return ref;
}

function toSummary(record: MemoryRecord): MemoryRecordSummary {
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
    ...(record.freshness === undefined ? {} : { freshness: record.freshness }),
    ...(record.confidence === undefined
      ? {}
      : { confidence: record.confidence }),
  };
}

function transaction<T>(
  database: DatabaseSync,
  operation: () => T,
): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const value = operation();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The original failure is the useful one; an unknown commit outcome is
      // surfaced by the caller's storage error mapping.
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

function openMemoryDatabase(filePath: string): DatabaseSync {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(filePath);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = FULL");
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
      `memory store could not be opened: ${errorMessage(error)}`,
      error,
      !errorMessage(error).includes("unsupported memory store schema version"),
    );
  }
}

/**
 * Opens a persistent SQLite-backed Memory provider. The caller owns the
 * provider lifecycle and closes it through `provider.close()`.
 */
export async function createSqliteMemoryProvider(
  options: SqliteMemoryProviderOptions,
): Promise<MemoryProvider> {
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
  nonEmptyString(providerId, "providerId");

  if (filePath !== ":memory:") {
    try {
      await mkdir(dirname(filePath), { recursive: true });
    } catch (error) {
      throw storageError(
        `memory store directory could not be created: ${errorMessage(error)}`,
        error,
      );
    }
  }

  const database = openMemoryDatabase(filePath);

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

  const provider: MemoryProvider = {
    identity: {
      providerId,
      domain: "memory",
      implementationVersion: "1",
      contractVersion: CONTRACT_VERSION,
    },

    async store(rawInput, rawContext): Promise<MemoryWriteResult> {
      ensureOpen();
      const context = readContext(rawContext);
      throwIfAborted(context.signal);

      const validated = validateWriteInput(
        rawInput,
        providerId,
        context.scope,
      );
      throwIfAborted(context.signal);

      const recordedAt = validated.input.recordedAt ?? Date.now();
      const resourceId = randomUUID();
      const ref: MemoryExactRef = {
        providerId,
        resourceType: RESOURCE_TYPE,
        resourceId,
        revision: "1",
        contentHash: validated.payloadHash,
      };
      const storedScopeKey = scopeKey(validated.input.scope);

      const write = (): MemoryWriteResult => {
        const idempotencyKey = validated.input.idempotencyKey;
        if (idempotencyKey !== undefined) {
          const existing = selectIdempotent.get(
            storedScopeKey,
            idempotencyKey,
          );
          if (existing !== undefined) {
            return replay(existing, validated.payloadHash, providerId);
          }
        }

        try {
          insert.run(
            resourceId,
            providerId,
            RESOURCE_TYPE,
            "1",
            validated.payloadHash,
            storedScopeKey,
            JSON.stringify(validated.input.scope),
            validated.input.kind,
            validated.input.claim,
            validated.input.category,
            validated.input.content,
            validated.input.contentMediaType ?? null,
            JSON.stringify(validated.input.provenance),
            JSON.stringify(validated.input.evidenceRefs),
            validated.input.occurredAt,
            recordedAt,
            validated.input.applicability === undefined
              ? null
              : JSON.stringify(validated.input.applicability),
            JSON.stringify(validated.input.relatedEntityIds),
            JSON.stringify(validated.input.relatedGoalIds),
            validated.input.confidence === undefined
              ? null
              : JSON.stringify(validated.input.confidence),
            validated.input.freshness === undefined
              ? null
              : JSON.stringify(validated.input.freshness),
            validated.input.supersedes === undefined
              ? null
              : JSON.stringify(validated.input.supersedes),
            JSON.stringify(validated.input.derivedFrom),
            validated.payloadHash,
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
              return replay(existing, validated.payloadHash, providerId);
            }
          }
          throw error;
        }
        return { ref, recordedAt };
      };

      try {
        return transaction(database, write);
      } catch (error) {
        if (error instanceof DomainProviderError) {
          throw error;
        }
        throw storageError(
          `memory record could not be stored: ${errorMessage(error)}`,
          error,
        );
      }
    },

    async read(rawInput, rawContext): Promise<MemoryReadResult | null> {
      ensureOpen();
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const input = asRecord(rawInput, "input");
      if (!("ref" in input)) {
        throw invalidInput("ref", "is required");
      }
      const ref = parseWith(parseResourceRef, input.ref, "ref");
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
        row = selectById.get(ref.resourceId);
      } catch (error) {
        throw storageError(
          `memory record could not be read: ${errorMessage(error)}`,
          error,
        );
      }
      if (row === undefined) {
        return null;
      }
      const record = rowToRecord(row, providerId);
      if (!sameScope(record.scope, context.scope)) {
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
        throw new DomainProviderError(
          "stale_reference",
          "reference anchors do not match the stored record",
        );
      }
      return { ref: record.ref, record };
    },

    async retrieve(rawQuery, rawContext): Promise<MemoryQueryResult> {
      ensureOpen();
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const query = parseQuery(rawQuery, context.scope);
      const limit = query.limit ?? DEFAULT_LIMIT;
      const storedScopeKey = scopeKey(query.scope);

      const clauses: string[] = ["scope_key = ?"];
      const parameters: (string | number)[] = [storedScopeKey];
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
      if (query.provenanceKinds !== undefined && query.provenanceKinds.length > 0) {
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
          `json_extract(freshness_json, '$.status') IN (${query.freshnessStatuses.map(() => "?").join(", ")})`,
        );
        parameters.push(...query.freshnessStatuses);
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
        clauses.push("instr(lower(content), lower(?)) > 0");
        parameters.push(query.query);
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
          .all(...parameters, limit + 1);
      } catch (error) {
        throw storageError(
          `memory records could not be retrieved: ${errorMessage(error)}`,
          error,
        );
      }

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const items = page.map((row) => toSummary(rowToRecord(row, providerId)));
      const last = page.at(-1);
      const nextCursor =
        hasMore && last !== undefined
          ? encodeCursor(
              readStoredNumber(last, "recorded_at", "recorded_at"),
              readStoredString(last, "resource_id", "resource_id"),
            )
          : undefined;

      return {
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
    },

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
          `memory database could not be closed: ${errorMessage(error)}`,
          error,
        );
      }
    },
  };

  return provider;
}

function replay(
  row: Record<string, unknown>,
  payloadHash: string,
  providerId: string,
): MemoryWriteResult {
  const existingHash = readStoredString(row, "payload_hash", "payload_hash");
  if (existingHash !== payloadHash) {
    throw invalidInput(
      "idempotencyKey",
      "was reused with a different semantic payload",
    );
  }
  const ref = storedRef(row, providerId);
  return {
    ref,
    recordedAt: readStoredNumber(row, "recorded_at", "recorded_at"),
    deduplicated: true,
  };
}

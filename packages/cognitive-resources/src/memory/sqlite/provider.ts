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
 * This module only validates public input and composes `MemoryBackend`; SQL,
 * transactions, row decoding and lifecycle live in `sqlite/backend.ts`.
 */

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
} from "@ludensagent/cognitive-resources/contracts";
import type {
  Confidence,
  Freshness,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";
import {
  MEMORY_CLAIM_KINDS,
  MEMORY_RECORD_KINDS,
} from "@ludensagent/cognitive-resources/memory/contracts";
import type {
  MemoryApplicability,
  MemoryClaimKind,
  MemoryExactRef,
  MemoryProvider,
  MemoryQuery,
  MemoryQueryResult,
  MemoryReadResult,
  MemoryRecordKind,
  MemoryRetireInput,
  MemoryRetireResult,
  MemoryWriteInput,
  MemoryWriteResult,
} from "@ludensagent/cognitive-resources/memory/contracts";
import { parseApplicabilityShape } from "@ludensagent/cognitive-resources/memory/applicability";
import {
  createSqliteMemoryBackend,
} from "@ludensagent/cognitive-resources/memory/sqlite/backend";
import type {
  MemoryBackend,
} from "@ludensagent/cognitive-resources/memory/ports";
import {
  DEFAULT_LIMIT,
  RESOURCE_TYPE,
  invalidInput,
  isOneOf,
  sameScope,
} from "@ludensagent/cognitive-resources/memory/sqlite/shared";

const MAX_LIMIT = 100;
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

  /** Optional clock seam for provider-assigned timestamps and freshness decay. */
  readonly clock?: () => number;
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
  const parsed = parseApplicabilityShape(object);
  if (!parsed.ok) {
    throw invalidInput(
      `applicability.${parsed.key}`,
      parsed.reason === "unsupported_key"
        ? "is not supported"
        : "must be a non-empty string",
    );
  }
  return parsed.value;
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

function validateWriteInput(
  raw: unknown,
  providerId: string,
  contextScope: ResourceScope,
): MemoryWriteInput {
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
  return normalized;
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
  let includeSuperseded: boolean | undefined;
  if (input.includeSuperseded !== undefined) {
    if (typeof input.includeSuperseded !== "boolean") {
      throw invalidInput("includeSuperseded", "must be a boolean");
    }
    includeSuperseded = input.includeSuperseded;
  }
  let includeHistorical: boolean | undefined;
  if (input.includeHistorical !== undefined) {
    if (typeof input.includeHistorical !== "boolean") {
      throw invalidInput("includeHistorical", "must be a boolean");
    }
    includeHistorical = input.includeHistorical;
  }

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
    ...(includeSuperseded === undefined ? {} : { includeSuperseded }),
    ...(includeHistorical === undefined ? {} : { includeHistorical }),
  };
}

function parseRetireInput(
  rawInput: unknown,
  providerId: string,
): MemoryRetireInput {
  const input = asRecord(rawInput, "input");
  const hasRef = "ref" in input && input.ref !== undefined;
  const hasGoal = "relatedGoalId" in input && input.relatedGoalId !== undefined;
  if (hasRef === hasGoal) {
    throw invalidInput("input", "must supply exactly one of ref or relatedGoalId");
  }
  let reason: string | undefined;
  if (input.reason !== undefined) {
    if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
      throw invalidInput("reason", "must be a non-empty string");
    }
    reason = input.reason.trim();
  }
  if (hasRef) {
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
        "must carry revision or contentHash for exact retire",
      );
    }
    return {
      ref: ref as MemoryExactRef,
      ...(reason === undefined ? {} : { reason }),
    };
  }
  if (
    typeof input.relatedGoalId !== "string" ||
    input.relatedGoalId.trim().length === 0
  ) {
    throw invalidInput("relatedGoalId", "must be a non-empty string");
  }
  let onlyExpiring: boolean | undefined;
  if (input.onlyExpiring !== undefined) {
    if (typeof input.onlyExpiring !== "boolean") {
      throw invalidInput("onlyExpiring", "must be a boolean");
    }
    onlyExpiring = input.onlyExpiring;
  }
  return {
    relatedGoalId: input.relatedGoalId.trim(),
    ...(onlyExpiring === undefined ? {} : { onlyExpiring }),
    ...(reason === undefined ? {} : { reason }),
  };
}

export interface MemoryProviderCompositionOptions {
  /** Already-created backend; the provider does not construct or register it. */
  readonly backend: MemoryBackend;
  /** Must match `backend.providerId` when supplied. */
  readonly providerId?: string;
  /**
   * Who closes the backend. `provider` (default) closes it from
   * `provider.close()`; `caller` leaves it open for a shared owner.
   */
  readonly ownership?: "provider" | "caller";
}

/**
 * Composes the public Memory provider over an existing `MemoryBackend`. Use
 * this when a caller supplies its own backend or replaces SQLite; the SQLite
 * factory is only a convenience that constructs the default backend.
 */
export function createMemoryProvider(
  options: MemoryProviderCompositionOptions,
): MemoryProvider {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.backend !== "object" ||
    options.backend === null
  ) {
    throw invalidInput("backend", "is required");
  }
  const backend: MemoryBackend = options.backend;
  if (
    typeof backend.providerId !== "string" ||
    backend.providerId.length === 0
  ) {
    throw invalidInput("backend.providerId", "must be a non-empty string");
  }
  const providerId = options.providerId ?? backend.providerId;
  if (providerId.length === 0) {
    throw invalidInput("providerId", "must be a non-empty string");
  }
  if (providerId !== backend.providerId) {
    throw invalidInput(
      "providerId",
      "must match the backend providerId",
    );
  }
  const ownership = options.ownership ?? "provider";
  if (ownership !== "provider" && ownership !== "caller") {
    throw invalidInput("ownership", "must be provider or caller");
  }

  return {
    identity: {
      providerId,
      domain: "memory",
      implementationVersion: "1",
      contractVersion: CONTRACT_VERSION,
    },

    async store(rawInput, rawContext): Promise<MemoryWriteResult> {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const input = validateWriteInput(rawInput, providerId, context.scope);
      throwIfAborted(context.signal);
      const result = await backend.store.write(
        input,
        context.scope,
        context.signal,
      );
      throwIfAborted(context.signal);
      return result;
    },

    async read(rawInput, rawContext): Promise<MemoryReadResult | null> {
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

      const lookup = await backend.store.read(
        ref as MemoryExactRef,
        context.scope,
        context.signal,
      );
      throwIfAborted(context.signal);
      if (lookup.status === "not_found") {
        return null;
      }
      if (lookup.status === "stale") {
        throw new DomainProviderError(
          "stale_reference",
          "reference anchors do not match the stored record",
        );
      }
      return { ref: lookup.record.ref, record: lookup.record };
    },

    async retrieve(rawQuery, rawContext): Promise<MemoryQueryResult> {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const query = parseQuery(rawQuery, context.scope);
      const result = await backend.retriever.retrieve(
        query,
        context.scope,
        context.signal,
      );
      throwIfAborted(context.signal);
      return result;
    },

    ...(backend.store.retire === undefined
      ? {}
      : {
          async retire(rawInput, rawContext): Promise<MemoryRetireResult> {
            const context = readContext(rawContext);
            throwIfAborted(context.signal);
            const input = parseRetireInput(rawInput, providerId);
            throwIfAborted(context.signal);
            const result = await backend.store.retire!(
              input,
              context.scope,
              context.signal,
            );
            throwIfAborted(context.signal);
            return result;
          },
        }),

    health: () => backend.health(),
    close: () =>
      ownership === "provider" ? backend.close() : Promise.resolve(),
  };
}

/**
 * Opens a persistent SQLite-backed Memory provider. This factory constructs
 * the default `MemoryBackend` and composes the provider over it.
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
  const providerId = options.providerId ?? "memory:sqlite";
  if (providerId.length === 0) {
    throw invalidInput("providerId", "must be a non-empty string");
  }
  const backend = await createSqliteMemoryBackend({
    filePath: options.filePath,
    providerId,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  return createMemoryProvider({ backend, providerId });
}


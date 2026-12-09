/**
 * Pure Hindsight HTTP API v1.1.0 backend implementing `MemoryBackend`.
 *
 * All persistence and semantic/graph/temporal recall are owned by the remote
 * Hindsight server (zero local SQLite files). Exact-read anchors, scope
 * isolation, idempotency, bounded timeouts, and short-TTL recall caching are
 * enforced at this adapter boundary without leaking Hindsight types into Core.
 */

import { createHash, randomUUID } from "node:crypto";

import {
  DomainProviderError,
  type Confidence,
  type EvidenceRef,
  type Freshness,
  type Provenance,
  type ProviderHealth,
  type ResourceDiagnostics,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  MemoryApplicability,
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
} from "@ludensagent/cognitive-resources/memory/contracts";
import {
  canonicalMemoryWritePayload,
} from "@ludensagent/cognitive-resources/memory/idempotency";
import type {
  MemoryBackend,
  MemoryRecordLookup,
  MemoryRetriever,
  MemoryStore,
} from "@ludensagent/cognitive-resources/memory/ports";
import {
  DEFAULT_LIMIT,
  RESOURCE_TYPE,
  invalidInput,
  sameScope,
  scopeKey,
} from "@ludensagent/cognitive-resources/memory/sqlite/shared";

export type HindsightRecallBudget = "low" | "mid" | "high";
export type HindsightFactType = "world" | "experience" | "observation";

export const DEFAULT_HINDSIGHT_PROVIDER_ID = "memory:hindsight" as const;
export const DEFAULT_HINDSIGHT_BUDGET: HindsightRecallBudget = "low";
export const DEFAULT_HINDSIGHT_MAX_RECALL_TOKENS = 1_200;
export const DEFAULT_HINDSIGHT_TIMEOUT_MS = 15_000;
export const DEFAULT_HINDSIGHT_CACHE_TTL_MS = 90_000;
export const DEFAULT_HINDSIGHT_RECALL_TYPES: readonly HindsightFactType[] = [
  "world",
  "experience",
];

const HINDSIGHT_FACT_TYPES: readonly HindsightFactType[] = [
  "world",
  "experience",
  "observation",
];
const MAX_CACHE_ENTRIES = 64;
const MAX_SUPERSEDED_CACHE_ENTRIES = 4_096;
const MAX_SUMMARY_CHARS = 512;
const BANK_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const RESERVED_MEMORY_SUBPATHS = new Set(["list", "recall", "dry-run-extract"]);

export interface HindsightMemoryBackendOptions {
  /** Base HTTP(S) URL of the Hindsight server (e.g. `http://192.168.50.2:8888`). */
  readonly baseUrl: string;
  /** Target Hindsight memory bank id (isolated per profile/world partition). */
  readonly bankId: string;
  /** Stable provider identity. Defaults to `memory:hindsight`. */
  readonly providerId?: string;
  /** Hindsight recall budget tier. Defaults to `"low"`. */
  readonly budget?: HindsightRecallBudget;
  /**
   * Hindsight fact types eligible for recall/list. Defaults to
   * `["world", "experience"]` so unanchored consolidated `observation`
   * summaries do not crowd out or revive superseded facts.
   */
  readonly recallTypes?: readonly HindsightFactType[];
  /** Max tokens passed to Hindsight `/memories/recall`. Defaults to `1200`. */
  readonly maxRecallTokens?: number;
  /** Per-request timeout in ms. Defaults to `15000`. */
  readonly timeoutMs?: number;
  /** Recall TTL cache window in ms (`0` disables caching). Defaults to `90000`. */
  readonly cacheTtlMs?: number;
  /** Injectable fetch seam for tests; defaults to `globalThis.fetch`. */
  readonly fetch?: typeof globalThis.fetch;
  /** Clock seam for TTL cache and fallback timestamps. */
  readonly clock?: () => number;
}

interface StoredLudensEnvelope {
  readonly kind: MemoryRecordKind;
  readonly claim: MemoryClaimKind;
  readonly category: string;
  readonly scope: ResourceScope;
  readonly provenance: Provenance;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly occurredAt: number;
  readonly recordedAt: number;
  readonly contentHash: string;
  readonly contentMediaType?: "text/plain" | "application/json";
  readonly applicability?: MemoryApplicability;
  readonly relatedEntityIds: readonly string[];
  readonly relatedGoalIds: readonly string[];
  readonly confidence?: Confidence;
  readonly freshness?: Freshness;
  readonly supersedes?: MemoryExactRef;
  readonly derivedFrom: readonly MemoryExactRef[];
}

interface HindsightDocumentResponse {
  readonly id?: string;
  readonly original_text?: string | null;
  readonly created_at?: string;
  readonly tags?: readonly string[];
  readonly document_metadata?: Record<string, unknown> | null;
}

interface HindsightMemoryUnit {
  readonly id?: string;
  readonly text?: string;
  readonly fact_type?: string | null;
  readonly type?: string | null;
  readonly context?: string | null;
  readonly date?: string | null;
  readonly occurred_start?: string | null;
  readonly mentioned_at?: string | null;
  readonly created_at?: string | null;
  readonly updated_at?: string | null;
  readonly state?: string | null;
  readonly document_id?: string | null;
  readonly tags?: readonly string[] | null;
  readonly metadata?: Record<string, unknown> | null;
}

interface HindsightRecallResponse {
  readonly results?: readonly HindsightMemoryUnit[];
}

interface HindsightListResponse {
  readonly items?: readonly HindsightMemoryUnit[];
  readonly total?: number;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw invalidInput("baseUrl", "must be a non-empty HTTP(S) URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw invalidInput("baseUrl", "must be a valid HTTP(S) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalidInput("baseUrl", "must use http or https protocol");
  }
  if (
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw invalidInput(
      "baseUrl",
      "must not contain query parameters, fragments, or embedded credentials",
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

function validateBankId(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw === "." ||
    raw === ".." ||
    !BANK_ID_PATTERN.test(raw)
  ) {
    throw invalidInput(
      "bankId",
      "must match /^[A-Za-z0-9._-]{1,128}$/ and must not be . or ..",
    );
  }
  return raw;
}

function isUnsafeResourceId(id: string): boolean {
  return id === "." || id === ".." || id.includes("/") || id.includes("\\");
}

function scopeTag(scope: ResourceScope): string {
  return `ludens_scope:${sha256Hex(scopeKey(scope)).slice(0, 24)}`;
}

function truncateSummary(text: string): string {
  return text.length <= MAX_SUMMARY_CHARS
    ? text
    : `${text.slice(0, MAX_SUMMARY_CHARS - 3)}...`;
}

function parseOptionalIsoMs(raw: string | null | undefined): number | undefined {
  if (typeof raw !== "string" || raw.length === 0) {
    return undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : undefined;
}

function parseEnvelope(
  metadata: Record<string, unknown> | null | undefined,
): StoredLudensEnvelope | null {
  if (metadata === null || metadata === undefined) {
    return null;
  }
  const raw = metadata["ludens_record_json"];
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as StoredLudensEnvelope;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.kind !== "string" ||
      typeof parsed.claim !== "string" ||
      typeof parsed.category !== "string" ||
      typeof parsed.contentHash !== "string" ||
      typeof parsed.occurredAt !== "number" ||
      typeof parsed.recordedAt !== "number" ||
      typeof parsed.scope !== "object" ||
      parsed.scope === null ||
      typeof parsed.provenance !== "object" ||
      parsed.provenance === null
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function recordFromEnvelope(
  providerId: string,
  resourceId: string,
  content: string,
  envelope: StoredLudensEnvelope,
): MemoryRecord {
  const ref: MemoryExactRef = {
    providerId,
    resourceType: RESOURCE_TYPE,
    resourceId,
    revision: "1",
    contentHash: envelope.contentHash,
  };
  return {
    ref,
    scope: envelope.scope,
    kind: envelope.kind,
    claim: envelope.claim,
    category: envelope.category,
    content,
    ...(envelope.contentMediaType === undefined
      ? {}
      : { contentMediaType: envelope.contentMediaType }),
    provenance: envelope.provenance,
    evidenceRefs: envelope.evidenceRefs ?? [],
    occurredAt: envelope.occurredAt,
    recordedAt: envelope.recordedAt,
    ...(envelope.applicability === undefined
      ? {}
      : { applicability: envelope.applicability }),
    relatedEntityIds: envelope.relatedEntityIds ?? [],
    relatedGoalIds: envelope.relatedGoalIds ?? [],
    ...(envelope.confidence === undefined
      ? {}
      : { confidence: envelope.confidence }),
    ...(envelope.freshness === undefined
      ? {}
      : { freshness: envelope.freshness }),
    ...(envelope.supersedes === undefined
      ? {}
      : { supersedes: envelope.supersedes }),
    derivedFrom: envelope.derivedFrom ?? [],
  };
}

function withEffectiveFreshness(
  record: MemoryRecord,
  now: number,
): MemoryRecord {
  const freshness = record.freshness;
  if (
    (freshness?.status === "current" || freshness?.status === "recent") &&
    freshness.validUntil !== undefined &&
    now > freshness.validUntil
  ) {
    return {
      ...record,
      freshness: {
        status: "historical",
        recordedAt: freshness.verifiedAt ?? record.recordedAt,
      },
    };
  }
  return record;
}

function summaryFromRecord(record: MemoryRecord): MemoryRecordSummary {
  return {
    ref: record.ref,
    scope: record.scope,
    kind: record.kind,
    claim: record.claim,
    category: record.category,
    summary: truncateSummary(record.content),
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

function recordFromNativeUnit(
  providerId: string,
  unit: HindsightMemoryUnit,
  scope: ResourceScope,
): MemoryRecord | null {
  const id = unit.id;
  const text = unit.text;
  if (typeof id !== "string" || id.length === 0 || typeof text !== "string") {
    return null;
  }
  const factType = unit.type ?? unit.fact_type ?? "world";
  const kind: MemoryRecordKind =
    factType === "experience" ? "experience" : "semantic";
  const claim: MemoryClaimKind =
    factType === "observation" ? "summary" : "interpretation";
  const parsedOccurred = parseOptionalIsoMs(
    unit.occurred_start ?? unit.date ?? unit.mentioned_at,
  );
  const parsedCreated = parseOptionalIsoMs(unit.created_at ?? unit.updated_at);
  const occurredAt = parsedOccurred ?? parsedCreated ?? 0;
  const recordedAt =
    parseOptionalIsoMs(unit.mentioned_at ?? unit.date) ??
    parsedCreated ??
    occurredAt;
  const hasTimestamp =
    parsedOccurred !== undefined || parsedCreated !== undefined;
  const contentHash = `sha256:${sha256Hex(text)}`;
  return {
    ref: {
      providerId,
      resourceType: RESOURCE_TYPE,
      resourceId: id,
      revision: "1",
      contentHash,
    },
    scope,
    kind,
    claim,
    category:
      typeof unit.context === "string" && unit.context.trim().length > 0
        ? unit.context.trim().slice(0, 64)
        : factType,
    content: text,
    provenance: {
      kind: "structured_extraction",
      recordedAt,
      sourceId: providerId,
      method: "hindsight_recall",
    },
    evidenceRefs: [],
    occurredAt,
    recordedAt,
    relatedEntityIds: [],
    relatedGoalIds: [],
    ...(hasTimestamp ? {} : { freshness: { status: "unknown" as const } }),
    derivedFrom: [],
  };
}

function isExpiredRecord(record: MemoryRecord, now: number): boolean {
  const freshness = record.freshness;
  return (
    (freshness?.status === "current" || freshness?.status === "recent") &&
    freshness.validUntil !== undefined &&
    now > freshness.validUntil
  );
}

function matchesQueryFilters(
  record: MemoryRecord,
  query: MemoryQuery,
  expired = false,
): boolean {
  if (query.category !== undefined && record.category !== query.category) {
    return false;
  }
  if (
    query.kinds !== undefined &&
    query.kinds.length > 0 &&
    !query.kinds.includes(record.kind)
  ) {
    return false;
  }
  if (
    query.claims !== undefined &&
    query.claims.length > 0 &&
    !query.claims.includes(record.claim)
  ) {
    return false;
  }
  if (
    query.timeRange?.from !== undefined &&
    record.occurredAt < query.timeRange.from
  ) {
    return false;
  }
  if (
    query.timeRange?.to !== undefined &&
    record.occurredAt > query.timeRange.to
  ) {
    return false;
  }
  if (
    query.provenanceKinds !== undefined &&
    query.provenanceKinds.length > 0 &&
    !query.provenanceKinds.includes(record.provenance.kind)
  ) {
    return false;
  }
  if (
    query.freshnessStatuses !== undefined &&
    query.freshnessStatuses.length > 0
  ) {
    if (
      record.freshness === undefined ||
      !query.freshnessStatuses.includes(record.freshness.status)
    ) {
      return false;
    }
  } else if (
    query.includeHistorical !== true &&
    query.includeSuperseded !== true &&
    expired
  ) {
    return false;
  }
  if (query.minConfidence !== undefined) {
    if (
      record.confidence?.kind !== "numeric" ||
      record.confidence.value < query.minConfidence
    ) {
      return false;
    }
  }
  for (const entityId of query.relatedEntityIds ?? []) {
    if (!record.relatedEntityIds.includes(entityId)) {
      return false;
    }
  }
  for (const goalId of query.relatedGoalIds ?? []) {
    if (!record.relatedGoalIds.includes(goalId)) {
      return false;
    }
  }
  return true;
}

function anchorsMatch(ref: MemoryExactRef, stored: MemoryRecord): boolean {
  if (ref.revision !== undefined && ref.revision !== stored.ref.revision) {
    return false;
  }
  if (
    ref.contentHash !== undefined &&
    ref.contentHash !== stored.ref.contentHash
  ) {
    return false;
  }
  return true;
}

function emptyDiagnostics(truncated = false): ResourceDiagnostics {
  return {
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated,
    issues: [],
  };
}

export function createHindsightMemoryBackend(
  options: HindsightMemoryBackendOptions,
): MemoryBackend {
  if (typeof options !== "object" || options === null) {
    throw invalidInput("options", "must be an object");
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const bankId = validateBankId(options.bankId);
  const providerId = options.providerId ?? DEFAULT_HINDSIGHT_PROVIDER_ID;
  if (typeof providerId !== "string" || providerId.length === 0) {
    throw invalidInput("providerId", "must be a non-empty string");
  }
  const budget = options.budget ?? DEFAULT_HINDSIGHT_BUDGET;
  if (budget !== "low" && budget !== "mid" && budget !== "high") {
    throw invalidInput("budget", "must be low, mid, or high");
  }
  const rawRecallTypes = options.recallTypes ?? DEFAULT_HINDSIGHT_RECALL_TYPES;
  if (!Array.isArray(rawRecallTypes) || rawRecallTypes.length === 0) {
    throw invalidInput(
      "recallTypes",
      "must be a non-empty array of world, experience, or observation",
    );
  }
  for (const entry of rawRecallTypes) {
    if (!HINDSIGHT_FACT_TYPES.includes(entry as HindsightFactType)) {
      throw invalidInput(
        "recallTypes",
        "entries must be world, experience, or observation",
      );
    }
  }
  const recallTypes = [...new Set(rawRecallTypes)] as readonly HindsightFactType[];
  const recallTypeSet = new Set<string>(recallTypes);
  const maxRecallTokens =
    options.maxRecallTokens ?? DEFAULT_HINDSIGHT_MAX_RECALL_TOKENS;
  if (
    typeof maxRecallTokens !== "number" ||
    !Number.isInteger(maxRecallTokens) ||
    maxRecallTokens < 100 ||
    maxRecallTokens > 16_000
  ) {
    throw invalidInput(
      "maxRecallTokens",
      "must be an integer between 100 and 16000",
    );
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_HINDSIGHT_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 500 ||
    timeoutMs > 120_000
  ) {
    throw invalidInput(
      "timeoutMs",
      "must be an integer between 500 and 120000",
    );
  }
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_HINDSIGHT_CACHE_TTL_MS;
  if (
    typeof cacheTtlMs !== "number" ||
    !Number.isInteger(cacheTtlMs) ||
    cacheTtlMs < 0 ||
    cacheTtlMs > 600_000
  ) {
    throw invalidInput(
      "cacheTtlMs",
      "must be an integer between 0 and 600000",
    );
  }
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw invalidInput("fetch", "must be a function");
  }
  const clock = options.clock ?? Date.now;

  const bankPrefix = `${baseUrl}/v1/default/banks/${encodeURIComponent(bankId)}`;
  let closed = false;
  let bankReady: Promise<void> | undefined;

  const recallCache = new Map<
    string,
    { readonly expiresAt: number; readonly result: MemoryQueryResult }
  >();
  const supersededIds = new Set<string>();

  function rememberSupersededId(id: string): void {
    supersededIds.delete(id);
    if (supersededIds.size >= MAX_SUPERSEDED_CACHE_ENTRIES) {
      const oldest = supersededIds.values().next().value;
      if (oldest !== undefined) {
        supersededIds.delete(oldest);
      }
    }
    supersededIds.add(id);
  }

  function ensureOpen(): void {
    if (closed) {
      throw new DomainProviderError(
        "provider_unavailable",
        "Hindsight memory backend is closed",
      );
    }
  }

  async function requestJson<T>(
    url: string,
    init: {
      readonly method: "GET" | "POST" | "PUT" | "PATCH";
      readonly body?: unknown;
      readonly timeout?: number;
      readonly allow404?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly status: number; readonly data: T | null }> {
    const callerSignal = init.signal;
    if (callerSignal?.aborted === true) {
      throw new DomainProviderError(
        "cancelled",
        `Hindsight request was cancelled (${init.method} ${url})`,
        { retryable: false, cause: callerSignal.reason },
      );
    }
    const controller = new AbortController();
    const effectiveTimeout = init.timeout ?? timeoutMs;
    let timedOut = false;
    let callerAborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeout);
    timer.unref?.();
    const onCallerAbort = (): void => {
      callerAborted = true;
      controller.abort(callerSignal?.reason);
    };
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      };
      const response = await fetchFn(url, {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
      });
      if (init.allow404 === true && response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 404, data: null };
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        const retryable = response.status >= 500 || response.status === 429;
        throw new DomainProviderError(
          retryable ? "provider_unavailable" : "storage_error",
          `Hindsight HTTP ${response.status} on ${init.method} ${url}${detail.length > 0 ? `: ${detail.slice(0, 200)}` : ""}`,
          { retryable },
        );
      }
      const text = await response.text();
      if (text.length === 0) {
        return { status: response.status, data: null };
      }
      try {
        return { status: response.status, data: JSON.parse(text) as T };
      } catch (parseError) {
        throw new DomainProviderError(
          "storage_error",
          `Hindsight returned invalid JSON on ${init.method} ${url}`,
          { cause: parseError },
        );
      }
    } catch (error) {
      if (error instanceof DomainProviderError) {
        throw error;
      }
      if (callerAborted) {
        throw new DomainProviderError(
          "cancelled",
          `Hindsight request was cancelled (${init.method} ${url})`,
          { retryable: false, cause: error },
        );
      }
      const isTimeout =
        timedOut ||
        (error instanceof Error &&
          (error.name === "AbortError" || error.name === "TimeoutError"));
      throw new DomainProviderError(
        isTimeout ? "timeout" : "provider_unavailable",
        isTimeout
          ? `Hindsight request timed out after ${effectiveTimeout}ms (${init.method} ${url})`
          : `Hindsight request failed (${init.method} ${url}): ${error instanceof Error ? error.message : String(error)}`,
        { retryable: true, cause: error },
      );
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async function ensureBank(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      throw new DomainProviderError(
        "cancelled",
        "Hindsight bank initialization was cancelled",
        { retryable: false, cause: signal.reason },
      );
    }
    if (bankReady === undefined) {
      const pending = requestJson<unknown>(bankPrefix, {
        method: "PUT",
        body: { name: bankId },
        ...(signal === undefined ? {} : { signal }),
      }).then(
        () => undefined,
        (error) => {
          if (bankReady === pending) {
            bankReady = undefined;
          }
          throw error;
        },
      );
      bankReady = pending;
    }
    if (signal === undefined) {
      return bankReady;
    }
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        bankReady,
        new Promise<never>((_, reject) => {
          onAbort = () =>
            reject(
              new DomainProviderError(
                "cancelled",
                "Hindsight bank initialization was cancelled",
                { retryable: false, cause: signal.reason },
              ),
            );
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  function cacheKeyFor(query: MemoryQuery, scope: ResourceScope): string {
    return JSON.stringify({
      scope: scopeKey(scope),
      query: query.query.trim(),
      category: query.category ?? null,
      kinds: query.kinds === undefined ? null : [...query.kinds].sort(),
      claims: query.claims === undefined ? null : [...query.claims].sort(),
      timeRange: query.timeRange ?? null,
      relatedEntityIds:
        query.relatedEntityIds === undefined
          ? null
          : [...query.relatedEntityIds].sort(),
      relatedGoalIds:
        query.relatedGoalIds === undefined
          ? null
          : [...query.relatedGoalIds].sort(),
      freshnessStatuses:
        query.freshnessStatuses === undefined
          ? null
          : [...query.freshnessStatuses].sort(),
      provenanceKinds:
        query.provenanceKinds === undefined
          ? null
          : [...query.provenanceKinds].sort(),
      minConfidence: query.minConfidence ?? null,
      includeSuperseded: query.includeSuperseded === true,
      includeHistorical: query.includeHistorical === true,
      limit: query.limit ?? DEFAULT_LIMIT,
    });
  }

  function putCache(key: string, result: MemoryQueryResult): void {
    if (cacheTtlMs <= 0) {
      return;
    }
    if (recallCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = recallCache.keys().next().value;
      if (oldest !== undefined) {
        recallCache.delete(oldest);
      }
    }
    recallCache.set(key, { expiresAt: clock() + cacheTtlMs, result });
  }

  async function lookupRecord(
    ref: MemoryExactRef,
    scope: ResourceScope,
    signal?: AbortSignal,
  ): Promise<
    | { readonly status: "not_found" }
    | { readonly status: "stale" }
    | {
        readonly status: "found";
        readonly record: MemoryRecord;
        readonly targetKind: "document" | "unit";
        readonly unitFactType?: string;
      }
  > {
    if (isUnsafeResourceId(ref.resourceId)) {
      return { status: "not_found" };
    }
    const docRes = await requestJson<HindsightDocumentResponse>(
      `${bankPrefix}/documents/${encodeURIComponent(ref.resourceId)}`,
      {
        method: "GET",
        allow404: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (docRes.status === 200 && docRes.data !== null) {
      const envelope = parseEnvelope(docRes.data.document_metadata);
      if (envelope === null) {
        throw new DomainProviderError(
          "storage_error",
          `Hindsight document ${ref.resourceId} is missing Ludens metadata`,
        );
      }
      if (!sameScope(envelope.scope, scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "memory record belongs to another scope",
          { retryable: false },
        );
      }
      const record = recordFromEnvelope(
        providerId,
        ref.resourceId,
        docRes.data.original_text ?? "",
        envelope,
      );
      if (!anchorsMatch(ref, record)) {
        return { status: "stale" };
      }
      return { status: "found", record, targetKind: "document" };
    }

    if (RESERVED_MEMORY_SUBPATHS.has(ref.resourceId)) {
      return { status: "not_found" };
    }

    const unitRes = await requestJson<HindsightMemoryUnit>(
      `${bankPrefix}/memories/${encodeURIComponent(ref.resourceId)}`,
      {
        method: "GET",
        allow404: true,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    if (unitRes.status === 404 || unitRes.data === null) {
      return { status: "not_found" };
    }
    const expectedTag = scopeTag(scope);
    const unitTags = unitRes.data.tags ?? [];
    if (!unitTags.includes(expectedTag)) {
      throw new DomainProviderError(
        "permission_denied",
        "memory unit belongs to another scope",
        { retryable: false },
      );
    }
    const record = recordFromNativeUnit(providerId, unitRes.data, scope);
    if (record === null) {
      return { status: "not_found" };
    }
    if (!anchorsMatch(ref, record)) {
      return { status: "stale" };
    }
    return {
      status: "found",
      record,
      targetKind: "unit",
      unitFactType: unitRes.data.type ?? unitRes.data.fact_type ?? "world",
    };
  }

  async function invalidateMemoryTarget(
    targetId: string,
    targetKind: "document" | "unit",
    unitFactType: string | undefined,
    reason: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (targetKind === "document") {
      const listRes = await requestJson<HindsightListResponse>(
        `${bankPrefix}/memories/list?document_id=${encodeURIComponent(targetId)}&state=valid&limit=100`,
        {
          method: "GET",
          ...(signal === undefined ? {} : { signal }),
        },
      );
      for (const unit of listRes.data?.items ?? []) {
        const unitId = unit.id;
        const factType = unit.type ?? unit.fact_type ?? "world";
        if (
          typeof unitId === "string" &&
          unitId.length > 0 &&
          factType !== "observation"
        ) {
          await requestJson<unknown>(
            `${bankPrefix}/memories/${encodeURIComponent(unitId)}`,
            {
              method: "PATCH",
              allow404: true,
              body: { state: "invalidated", reason },
              ...(signal === undefined ? {} : { signal }),
            },
          );
        }
      }
      return;
    }
    if (unitFactType !== "observation") {
      await requestJson<unknown>(
        `${bankPrefix}/memories/${encodeURIComponent(targetId)}`,
        {
          method: "PATCH",
          allow404: true,
          body: { state: "invalidated", reason },
          ...(signal === undefined ? {} : { signal }),
        },
      );
    }
  }

  const store: MemoryStore = {
    async write(
      input: MemoryWriteInput,
      scope: ResourceScope,
      signal?: AbortSignal,
    ): Promise<MemoryWriteResult> {
      ensureOpen();
      if (!sameScope(input.scope, scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "write scope does not match the trusted call scope",
        );
      }
      await ensureBank(signal);
      const canonical = canonicalMemoryWritePayload(input);
      const contentHash = `sha256:${sha256Hex(canonical)}`;
      const storedScopeKey = scopeKey(input.scope);

      let documentId: string;
      if (input.idempotencyKey !== undefined) {
        documentId = `idem_${sha256Hex(`${storedScopeKey}\u0000${input.idempotencyKey}`).slice(0, 32)}`;
        const existing = await requestJson<HindsightDocumentResponse>(
          `${bankPrefix}/documents/${encodeURIComponent(documentId)}`,
          {
            method: "GET",
            allow404: true,
            ...(signal === undefined ? {} : { signal }),
          },
        );
        if (existing.status === 200 && existing.data !== null) {
          const existingEnvelope = parseEnvelope(
            existing.data.document_metadata,
          );
          if (existingEnvelope === null) {
            throw new DomainProviderError(
              "storage_error",
              `Hindsight document ${documentId} is missing Ludens metadata`,
            );
          }
          if (existingEnvelope.contentHash === contentHash) {
            return {
              ref: {
                providerId,
                resourceType: RESOURCE_TYPE,
                resourceId: documentId,
                revision: "1",
                contentHash,
              },
              recordedAt: existingEnvelope.recordedAt,
              deduplicated: true,
            };
          }
          throw invalidInput(
            "idempotencyKey",
            "was already used with a different payload",
          );
        }
      } else {
        documentId = `mem_${randomUUID()}`;
      }

      let supersededTarget:
        | {
            readonly targetKind: "document" | "unit";
            readonly unitFactType?: string;
          }
        | undefined;
      if (input.supersedes !== undefined) {
        const lookup = await lookupRecord(input.supersedes, scope, signal);
        if (lookup.status === "not_found") {
          throw new DomainProviderError(
            "not_found",
            "superseded memory record was not found",
            { retryable: false },
          );
        }
        if (lookup.status === "stale") {
          throw new DomainProviderError(
            "stale_reference",
            "supersedes reference anchors do not match the stored record",
            { retryable: false },
          );
        }
        supersededTarget = {
          targetKind: lookup.targetKind,
          ...(lookup.unitFactType === undefined
            ? {}
            : { unitFactType: lookup.unitFactType }),
        };
      }

      const recordedAt = input.recordedAt ?? clock();
      const envelope: StoredLudensEnvelope = {
        kind: input.kind,
        claim: input.claim,
        category: input.category,
        scope: input.scope,
        provenance: input.provenance,
        evidenceRefs: input.evidenceRefs ?? [],
        occurredAt: input.occurredAt,
        recordedAt,
        contentHash,
        ...(input.contentMediaType === undefined
          ? {}
          : { contentMediaType: input.contentMediaType }),
        ...(input.applicability === undefined
          ? {}
          : { applicability: input.applicability }),
        relatedEntityIds: input.relatedEntityIds ?? [],
        relatedGoalIds: input.relatedGoalIds ?? [],
        ...(input.confidence === undefined
          ? {}
          : { confidence: input.confidence }),
        ...(input.freshness === undefined
          ? {}
          : { freshness: input.freshness }),
        ...(input.supersedes === undefined
          ? {}
          : { supersedes: input.supersedes }),
        derivedFrom: input.derivedFrom ?? [],
      };
      const tag = scopeTag(scope);
      const occurredDate = new Date(input.occurredAt);
      const occurredIso = Number.isNaN(occurredDate.getTime())
        ? new Date(recordedAt).toISOString()
        : occurredDate.toISOString();
      await requestJson<unknown>(`${bankPrefix}/memories`, {
        method: "POST",
        ...(signal === undefined ? {} : { signal }),
        body: {
          async: false,
          items: [
            {
              content: input.content,
              document_id: documentId,
              timestamp: occurredIso,
              context: `[${input.kind}/${input.claim}/${input.category}]`,
              tags: [
                tag,
                `ludens_kind:${input.kind}`,
                `ludens_claim:${input.claim}`,
                `ludens_cat:${input.category}`,
              ],
              metadata: {
                ludens_record_json: JSON.stringify(envelope),
                ludens_content_hash: contentHash,
                ludens_scope_key: storedScopeKey,
                ludens_recorded_at: String(recordedAt),
              },
            },
          ],
        },
      });
      if (input.supersedes !== undefined && supersededTarget !== undefined) {
        rememberSupersededId(input.supersedes.resourceId);
        await invalidateMemoryTarget(
          input.supersedes.resourceId,
          supersededTarget.targetKind,
          supersededTarget.unitFactType,
          `superseded by ${documentId}`,
          signal,
        );
      }
      recallCache.clear();
      return {
        ref: {
          providerId,
          resourceType: RESOURCE_TYPE,
          resourceId: documentId,
          revision: "1",
          contentHash,
        },
        recordedAt,
      };
    },

    async read(
      ref: MemoryExactRef,
      scope: ResourceScope,
      signal?: AbortSignal,
    ): Promise<MemoryRecordLookup> {
      ensureOpen();
      await ensureBank(signal);
      const lookup = await lookupRecord(ref, scope, signal);
      if (lookup.status !== "found") {
        return lookup;
      }
      return { status: "found", record: lookup.record };
    },

    async retire(
      input: MemoryRetireInput,
      scope: ResourceScope,
      signal?: AbortSignal,
    ): Promise<MemoryRetireResult> {
      ensureOpen();
      await ensureBank(signal);
      const reason = input.reason ?? "retired";
      if ("ref" in input) {
        const lookup = await lookupRecord(input.ref, scope, signal);
        if (lookup.status === "not_found") {
          return { retiredCount: 0, retiredResourceIds: [] };
        }
        if (lookup.status === "stale") {
          throw new DomainProviderError(
            "stale_reference",
            "reference anchors do not match the stored record",
          );
        }
        rememberSupersededId(lookup.record.ref.resourceId);
        await invalidateMemoryTarget(
          lookup.record.ref.resourceId,
          lookup.targetKind,
          lookup.unitFactType,
          reason,
          signal,
        );
        recallCache.clear();
        return {
          retiredCount: 1,
          retiredResourceIds: [lookup.record.ref.resourceId],
        };
      }

      const retiredDocIds = new Set<string>();
      const pageLimit = 200;
      let offset = 0;
      while (true) {
        const listRes = await requestJson<HindsightListResponse>(
          `${bankPrefix}/memories/list?state=valid&limit=${pageLimit}&offset=${offset}`,
          {
            method: "GET",
            ...(signal === undefined ? {} : { signal }),
          },
        );
        const items = listRes.data?.items ?? [];
        for (const unit of items) {
          const factType = unit.type ?? unit.fact_type ?? "world";
          if (factType === "observation") continue;
          const envelope = parseEnvelope(unit.metadata);
          if (envelope === null || !sameScope(envelope.scope, scope)) continue;
          if (!(envelope.relatedGoalIds ?? []).includes(input.relatedGoalId)) continue;
          if (
            input.onlyExpiring === true &&
            ((envelope.freshness?.status !== "current" &&
              envelope.freshness?.status !== "recent") ||
              envelope.freshness.validUntil === undefined)
          ) {
            continue;
          }
          const unitId = unit.id;
          if (typeof unitId === "string" && unitId.length > 0) {
            await requestJson<unknown>(
              `${bankPrefix}/memories/${encodeURIComponent(unitId)}`,
              {
                method: "PATCH",
                allow404: true,
                body: { state: "invalidated", reason },
                ...(signal === undefined ? {} : { signal }),
              },
            );
            const resourceId =
              typeof unit.document_id === "string" && unit.document_id.length > 0
                ? unit.document_id
                : unitId;
            rememberSupersededId(resourceId);
            retiredDocIds.add(resourceId);
          }
        }
        if (items.length < pageLimit) break;
        offset += items.length;
      }
      if (retiredDocIds.size > 0) {
        recallCache.clear();
      }
      const retiredResourceIds = [...retiredDocIds];
      return {
        retiredCount: retiredResourceIds.length,
        retiredResourceIds,
      };
    },
  };

  const retriever: MemoryRetriever = {
    async retrieve(
      query: MemoryQuery,
      scope: ResourceScope,
      signal?: AbortSignal,
    ): Promise<MemoryQueryResult> {
      ensureOpen();
      if (!sameScope(query.scope, scope)) {
        throw new DomainProviderError(
          "permission_denied",
          "query scope does not match the trusted call scope",
        );
      }
      const key = cacheKeyFor(query, scope);
      if (cacheTtlMs > 0) {
        const cached = recallCache.get(key);
        if (cached !== undefined && cached.expiresAt > clock()) {
          return cached.result;
        }
        if (cached !== undefined) {
          recallCache.delete(key);
        }
      }
      await ensureBank(signal);
      const limit = query.limit ?? DEFAULT_LIMIT;
      const tag = scopeTag(scope);
      const trimmedQuery = query.query.trim();
      const now = clock();

      let rawUnits: readonly HindsightMemoryUnit[];
      let upstreamTruncated = false;
      if (trimmedQuery.length > 0) {
        const recallRes = await requestJson<HindsightRecallResponse>(
          `${bankPrefix}/memories/recall`,
          {
            method: "POST",
            ...(signal === undefined ? {} : { signal }),
            body: {
              query: trimmedQuery,
              types: [...recallTypes],
              query_timestamp: new Date(now).toISOString(),
              budget,
              max_tokens: maxRecallTokens,
              tags: [tag],
              tags_match: "all_strict",
            },
          },
        );
        rawUnits = recallRes.data?.results ?? [];
      } else {
        const listLimit = Math.min(Math.max(limit * 3, 20), 100);
        const stateFilter =
          query.includeSuperseded === true ? "" : "&state=valid";
        const listRes = await requestJson<HindsightListResponse>(
          `${bankPrefix}/memories/list?limit=${listLimit}&offset=0${stateFilter}`,
          { method: "GET", ...(signal === undefined ? {} : { signal }) },
        );
        const allItems = listRes.data?.items ?? [];
        upstreamTruncated =
          typeof listRes.data?.total === "number" &&
          listRes.data.total > allItems.length;
        rawUnits = allItems.filter((unit) =>
          (unit.tags ?? []).includes(tag),
        );
      }

      const supersededInResult =
        query.includeSuperseded === true
          ? undefined
          : (() => {
              const set = new Set<string>(supersededIds);
              for (const unit of rawUnits) {
                const env = parseEnvelope(unit.metadata);
                if (
                  env !== null &&
                  sameScope(env.scope, scope) &&
                  env.supersedes !== undefined
                ) {
                  set.add(env.supersedes.resourceId);
                }
              }
              return set;
            })();

      const seenResourceIds = new Set<string>();
      const matched: MemoryRecordSummary[] = [];
      for (const unit of rawUnits) {
        if (query.includeSuperseded !== true && unit.state === "invalidated") {
          continue;
        }
        const envelope = parseEnvelope(unit.metadata);
        if (envelope !== null && !sameScope(envelope.scope, scope)) {
          continue;
        }
        let record: MemoryRecord;
        if (
          envelope !== null &&
          typeof unit.document_id === "string" &&
          unit.document_id.length > 0
        ) {
          if (seenResourceIds.has(unit.document_id)) {
            continue;
          }
          record = recordFromEnvelope(
            providerId,
            unit.document_id,
            unit.text ?? "",
            envelope,
          );
          seenResourceIds.add(unit.document_id);
        } else {
          // Native or document-less units must match the caller's scope tag
          // and allowed recall fact types (fail closed).
          const unitFactType = unit.type ?? unit.fact_type ?? "world";
          if (
            !(unit.tags ?? []).includes(tag) ||
            !recallTypeSet.has(unitFactType)
          ) {
            continue;
          }
          const native = recordFromNativeUnit(providerId, unit, scope);
          if (native === null || seenResourceIds.has(native.ref.resourceId)) {
            continue;
          }
          record = native;
          seenResourceIds.add(native.ref.resourceId);
        }
        if (
          supersededInResult !== undefined &&
          supersededInResult.has(record.ref.resourceId)
        ) {
          continue;
        }
        const expired = isExpiredRecord(record, now);
        const effective = withEffectiveFreshness(record, now);
        if (matchesQueryFilters(effective, query, expired)) {
          matched.push(summaryFromRecord(effective));
        }
      }

      const truncated = upstreamTruncated || matched.length > limit;
      const items = matched.slice(0, limit);
      const result: MemoryQueryResult = {
        items,
        diagnostics: emptyDiagnostics(truncated),
      };
      putCache(key, result);
      return result;
    },
  };

  return {
    providerId,
    store,
    retriever,
    async health(): Promise<ProviderHealth> {
      if (closed) {
        return {
          status: "unavailable",
          reason: "Hindsight memory backend is closed",
        };
      }
      try {
        const res = await requestJson<{ readonly status?: string }>(
          `${baseUrl}/health`,
          { method: "GET", timeout: Math.min(timeoutMs, 3_000) },
        );
        return res.data?.status === "healthy"
          ? { status: "healthy" }
          : {
              status: "degraded",
              reason: `Hindsight health status: ${String(res.data?.status ?? "unknown")}`,
            };
      } catch (error) {
        return {
          status: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
    async close(): Promise<void> {
      closed = true;
      bankReady = undefined;
      recallCache.clear();
    },
  };
}

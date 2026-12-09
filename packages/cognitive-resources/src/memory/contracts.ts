/**
 * MemoryProvider domain contract.
 *
 * Memory owns Agent experience and memory storage/retrieval. It does not own
 * external document ingestion, World Model state, L7 context selection, or
 * any action execution. Consolidation/reflection/lifecycle extensions are
 * not part of the core interface; unsupported optional operations return
 * `unsupported_operation` when introduced by L5.1.
 */

import type {
  DomainCallContext,
  DomainProvider,
} from "@ludensagent/cognitive-resources/contracts/provider";
import type {
  Confidence,
  EvidenceRef,
  Freshness,
  Provenance,
  ResourceDiagnostics,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";

/**
 * Exact memory identity: at least one content anchor is required. An
 * unanchored ref is discovery-only and must not be accepted by `read`,
 * because accepting it would silently read the latest content.
 *
 * A provider that uses `revision` must keep it content-unique; if revision is
 * mutable or not unique, the ref must also carry `contentHash`. Neither anchor
 * may be silently retargeted to different content.
 */
export type MemoryExactRef = ResourceRef &
  (
    | { readonly revision: string }
    | { readonly contentHash: string }
  );

/**
 * Logical memory kind. It keeps episodic, semantic and procedural memories
 * distinguishable without creating separate providers. `Memory Reference` is
 * a relationship expressed by `ResourceRef`/`derivedFrom`, not a fourth kind.
 */
export const MEMORY_RECORD_KINDS = [
  "experience",
  "semantic",
  "procedural",
] as const;

export type MemoryRecordKind = (typeof MEMORY_RECORD_KINDS)[number];

/**
 * Epistemic status of the stored assertion. It keeps a raw event fact
 * separate from an Agent interpretation, a summary formed from several
 * experiences, and an unverified hypothesis. The provider records the
 * writer's classification; it never promotes interpretation or hypothesis to
 * fact on its own.
 */
export const MEMORY_CLAIM_KINDS = [
  "fact",
  "interpretation",
  "summary",
  "hypothesis",
] as const;

export type MemoryClaimKind = (typeof MEMORY_CLAIM_KINDS)[number];

/** Provider-defined stable category; not a closed cross-backend enum. */
export type MemoryCategory = string;

export type MemoryCallContext = DomainCallContext;

export interface MemoryApplicability {
  readonly gameVersion?: string;
  readonly environmentRevision?: string;
  readonly worldId?: string;
}

export interface MemoryWriteInput {
  /**
   * Logical kind chosen by the writer. The provider records it as declared
   * data; it does not infer or upgrade the kind from content.
   */
  readonly kind: MemoryRecordKind;

  /**
   * Epistemic status chosen by the writer: raw fact, interpretation, summary
   * or unverified hypothesis. The provider stores it verbatim and never
   * upgrades it.
   */
  readonly claim: MemoryClaimKind;
  readonly category: MemoryCategory;
  readonly content: string;

  /**
   * Target resource scope. The trusted `MemoryCallContext.scope` is
   * authoritative: the input scope must equal or narrow it; a provider
   * rejects any attempt to write outside the caller's scope. The shared scope
   * vocabulary does not define a hierarchy, so a provider may require exact
   * equality when no trusted narrowing rule exists. L5.1's first persistent
   * provider requires equality and never infers that one scope is narrower
   * than another.
   */
  readonly scope: ResourceScope;
  readonly provenance: Provenance;

  /**
   * Evidence references are retained verbatim. If the referenced resource is
   * later unavailable, the provider keeps the reference unchanged; resolving
   * it reports `not_found`/`source_unavailable`/`stale_reference` through the
   * reader's error channel. Memory adds no invented availability status and
   * never drops the evidence or rewrites it to newer content.
   */
  readonly evidenceRefs?: readonly EvidenceRef[];

  /**
   * When the experience/event occurred; required and not a write time.
   * Offline periods that the Agent did not observe must not be written as an
   * Agent experience; record only observed events and keep provenance/time
   * honest rather than filling unobserved gaps.
   */
  readonly occurredAt: number;

  /**
   * When the provider records the memory. Omitted means the provider assigns
   * trusted current time. This is distinct from `provenance.recordedAt`,
   * which records when the source fact was observed/formed.
   */
  readonly recordedAt?: number;

  /**
   * Applicability facts supplied by the writer. They are not a substitute for
   * trusted environment binding; the provider records them as declared data.
   */
  readonly applicability?: MemoryApplicability;

  /**
   * Structured payloads are carried as JSON text with an explicit media type;
   * the domain does not add an unbounded object escape hatch. Absence is
   * treated as `text/plain` for storage and idempotency equality.
   */
  readonly contentMediaType?: "text/plain" | "application/json";
  readonly relatedEntityIds?: readonly string[];
  readonly relatedGoalIds?: readonly string[];

  /**
   * Declared confidence/freshness, stored as declared data. A missing value is
   * unknown, never promoted to high confidence or current freshness.
   */
  readonly confidence?: Confidence;
  readonly freshness?: Freshness;

  /**
   * Revision relationships.
   *
   * Every successful `store` appends a new record with a new ref; in-place
   * revision of an existing ref is not part of this contract. To revise or
   * supersede, the writer stores a new record that names the old ref in
   * `supersedes` (and optionally `derivedFrom`). The relations are anchored
   * memory refs, so a summary points at the exact experiences it used rather
   * than at whatever the record later became. The old record remains readable
   * by its original ref; supersede is never a silent delete or an in-place
   * rewrite. If a provider cannot preserve an old ref, it must report
   * `stale_reference`/unavailable rather than resolve to new content.
   */
  readonly supersedes?: MemoryExactRef;
  readonly derivedFrom?: readonly MemoryExactRef[];

  /**
   * Optional write idempotency. Payload equality is canonical: the semantic
   * write fields (kind, claim, category, content, contentMediaType, scope,
   * provenance, evidenceRefs, occurredAt, applicability, related ids,
   * confidence, freshness, supersedes, derivedFrom) are compared after stable
   * key ordering and order-independent collection ordering. `idempotencyKey`
   * and a provider-assigned (omitted) `recordedAt` are excluded; a
   * caller-supplied `recordedAt` is part of the semantic payload. Reusing a
   * key with the same canonical payload must return the original stable
   * `MemoryExactRef`
   * (and `deduplicated: true`); reusing it with a different payload must fail
   * with `invalid_input`. Providers that do not persist keys must reject the
   * field or document non-support.
   */
  readonly idempotencyKey?: string;
}

export interface MemoryWriteResult {
  /**
   * Provider-generated stable identity. `resourceId` is stable for the stored
   * record; `revision`/`contentHash` identify its content and must not be
   * reused for different content. An idempotent replay returns this original
   * ref rather than allocating a second identity.
   */
  readonly ref: MemoryExactRef;
  readonly recordedAt: number;
  /** True when the provider recognized an idempotent replay. */
  readonly deduplicated?: boolean;
}

/**
 * Full canonical record returned by exact read. It carries the complete
 * content and relationships; summaries are a bounded projection, not a
 * replacement for this record.
 */
export interface MemoryRecord {
  readonly ref: MemoryExactRef;
  readonly scope: ResourceScope;
  readonly kind: MemoryRecordKind;
  readonly claim: MemoryClaimKind;
  readonly category: MemoryCategory;
  readonly content: string;
  readonly contentMediaType?: "text/plain" | "application/json";
  readonly provenance: Provenance;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly occurredAt: number;
  readonly recordedAt: number;
  readonly applicability?: MemoryApplicability;
  readonly relatedEntityIds: readonly string[];
  readonly relatedGoalIds: readonly string[];
  readonly confidence?: Confidence;
  readonly freshness?: Freshness;
  readonly supersedes?: MemoryExactRef;
  readonly derivedFrom: readonly MemoryExactRef[];
}

/**
 * Exact read input. `MemoryExactRef` is the only addressing form: no title,
 * fuzzy query, unanchored identity or silent latest lookup.
 */
export interface MemoryReadInput {
  readonly ref: MemoryExactRef;
}

export interface MemoryReadResult {
  readonly ref: MemoryExactRef;
  readonly record: MemoryRecord;
}

/**
 * Retrieval summary. It carries the bounded subset needed for filtering,
 * selection and context projection (identity, classification, provenance,
 * evidence, time and declared confidence/freshness); it is not the full
 * record and never replaces `read()`. Providers may mechanically truncate the
 * content into `summary`; that is not an inferred insight and must not be
 * presented as one.
 */
export interface MemoryRecordSummary {
  readonly ref: MemoryExactRef;
  readonly scope: ResourceScope;
  readonly kind: MemoryRecordKind;
  readonly claim: MemoryClaimKind;
  readonly category: MemoryCategory;
  readonly summary: string;
  readonly contentMediaType?: "text/plain" | "application/json";
  readonly applicability?: MemoryApplicability;
  readonly provenance: Provenance;
  readonly evidenceRefs: readonly EvidenceRef[];
  /** Event time and provider record time, kept separate on purpose. */
  readonly occurredAt: number;
  readonly recordedAt: number;
  readonly freshness?: Freshness;
  readonly confidence?: Confidence;

  /** Provider-specific sort score; not comparable across providers. */
  readonly relevance?: number;
}

export interface MemoryQueryTimeRange {
  readonly from?: number;
  readonly to?: number;
}

export interface MemoryQuery {
  readonly query: string;
  readonly category?: MemoryCategory;
  readonly kinds?: readonly MemoryRecordKind[];
  readonly claims?: readonly MemoryClaimKind[];

  /**
   * Requested scope. The trusted `MemoryCallContext.scope` is authoritative;
   * the query scope may equal or narrow it, never expand it. As with writes,
   * a provider may require exact equality when no trusted narrowing rule is
   * defined; L5.1's first persistent provider requires equality.
   */
  readonly scope: ResourceScope;
  readonly timeRange?: MemoryQueryTimeRange;
  readonly relatedEntityIds?: readonly string[];
  readonly relatedGoalIds?: readonly string[];
  readonly limit?: number;
  readonly cursor?: string;

  /** Optional filtering; absence means no filter, never "current/high". */
  readonly freshnessStatuses?: readonly Freshness["status"][];
  readonly minConfidence?: number;
  readonly provenanceKinds?: readonly Provenance["kind"][];
  /**
   * When false or omitted, active retrieval excludes records superseded by a
   * newer record in the same scope. Set true to include superseded records for
   * audit or history inspection.
   */
  readonly includeSuperseded?: boolean;

  /**
   * When false or omitted (and `freshnessStatuses` is not explicitly set),
   * active retrieval excludes records whose effective freshness has decayed to
   * `"historical"` (e.g. expired volatile or stage-scoped notes). Set true to
   * include expired/historical records.
   */
  readonly includeHistorical?: boolean;

  /**
   * Cancellation is carried by MemoryCallContext.signal for store, read and
   * retrieve. This intentionally supersedes guide §6.4's query-level signal
   * so one trusted call context owns cancellation.
   */
}

export interface MemoryQueryResult {
  readonly items: readonly MemoryRecordSummary[];
  readonly diagnostics: ResourceDiagnostics;
}

export type MemoryRetireInput =
  | {
      readonly ref: MemoryExactRef;
      readonly reason?: string;
    }
  | {
      readonly relatedGoalId: string;
      /**
       * When true, retires only records carrying a bounded freshness window
       * (`validUntil !== undefined`), leaving durable records untouched.
       */
      readonly onlyExpiring?: boolean;
      readonly reason?: string;
    };

export interface MemoryRetireResult {
  readonly retiredCount: number;
  readonly retiredResourceIds: readonly string[];
}

/** Required core interface; optional extensions stay outside this shape. */
export interface MemoryProvider extends DomainProvider<"memory"> {
  /**
   * Explicit memory-formation write.
   *
   * If cancellation arrives after the backend has accepted the write, the
   * call may fail with `cancelled` even though the record was persisted.
   * Callers that need a safe retry must supply `idempotencyKey`; without one,
   * a retry can create a second record.
   */
  store(
    input: MemoryWriteInput,
    context: MemoryCallContext,
  ): Promise<MemoryWriteResult>;

  /**
   * Exact read by `MemoryExactRef`. `null` means not found and nothing else.
   *
   * The provider must verify ownership (`providerId`), `resourceType`, the
   * trusted call scope, and every supplied anchor (`revision`/`contentHash`).
   * Foreign scope is `permission_denied`; a mismatched anchor is
   * `stale_reference`; an unavailable backend is an explicit provider error.
   * An old reference must never silently read the latest content.
   */
  read(
    input: MemoryReadInput,
    context: MemoryCallContext,
  ): Promise<MemoryReadResult | null>;

  retrieve(
    input: MemoryQuery,
    context: MemoryCallContext,
  ): Promise<MemoryQueryResult>;

  /**
   * Optional soft-retirement of an outdated memory record (by anchored ref) or
   * stage-bound expiring records (by `relatedGoalId`). Retired records are
   * excluded from active retrieval while remaining auditable.
   */
  retire?(
    input: MemoryRetireInput,
    context: MemoryCallContext,
  ): Promise<MemoryRetireResult>;
}

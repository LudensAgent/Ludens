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
} from "@ludens/cognitive-resources/contracts/provider";
import type {
  Confidence,
  EvidenceRef,
  Freshness,
  Provenance,
  ResourceDiagnostics,
  ResourceRef,
  ResourceScope,
} from "@ludens/cognitive-resources/contracts/types";

/** Provider-defined stable category; not a closed cross-backend enum. */
export type MemoryCategory = string;

export type MemoryCallContext = DomainCallContext;

export interface MemoryWriteInput {
  readonly category: MemoryCategory;
  readonly content: string;

  /**
   * Target resource scope. The trusted `MemoryCallContext.scope` is
   * authoritative: the input scope must equal or narrow it; a provider
   * rejects any attempt to write outside the caller's scope.
   */
  readonly scope: ResourceScope;
  readonly provenance: Provenance;
  readonly evidenceRefs?: readonly EvidenceRef[];

  /** When the experience/event occurred; required and not a write time. */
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
  readonly applicability?: {
    readonly gameVersion?: string;
    readonly environmentRevision?: string;
    readonly worldId?: string;
  };

  /**
   * Structured payloads are carried as JSON text with an explicit media type;
   * L5.0 does not add an unbounded object escape hatch.
   */
  readonly contentMediaType?: "text/plain" | "application/json";
  readonly relatedEntityIds?: readonly string[];
  readonly relatedGoalIds?: readonly string[];

  /**
   * Optional write idempotency. Payload equality covers the semantic write
   * fields (category, content, contentMediaType, scope, provenance,
   * evidenceRefs, occurredAt, applicability, related ids) but excludes
   * `idempotencyKey` and provider-assigned `recordedAt`. Reusing a key with
   * the same payload must return the original stable ResourceRef (and
   * `deduplicated: true`); reusing it with a different payload must fail with
   * `invalid_input` instead of creating a second record. Providers that do
   * not persist keys must reject the field or document non-support.
   */
  readonly idempotencyKey?: string;
}

export interface MemoryWriteResult {
  readonly ref: ResourceRef;
  readonly recordedAt: number;
  /** True when the provider recognized an idempotent replay. */
  readonly deduplicated?: boolean;
}

export interface MemoryRecordSummary {
  readonly ref: ResourceRef;
  readonly scope: ResourceScope;
  readonly category: MemoryCategory;
  readonly summary: string;
  readonly contentMediaType?: "text/plain" | "application/json";
  readonly applicability?: {
    readonly gameVersion?: string;
    readonly environmentRevision?: string;
    readonly worldId?: string;
  };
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

  /**
   * Requested scope. The trusted `MemoryCallContext.scope` is authoritative;
   * the query scope may equal or narrow it, never expand it.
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

  /**
   * Cancellation is carried by MemoryCallContext.signal for both store and
   * retrieve. This intentionally supersedes guide §6.4's query-level signal
   * so one trusted call context owns cancellation.
   */
}

export interface MemoryQueryResult {
  readonly items: readonly MemoryRecordSummary[];
  readonly diagnostics: ResourceDiagnostics;
}

/** Required core interface; optional extensions stay outside this shape. */
export interface MemoryProvider extends DomainProvider<"memory"> {
  store(
    input: MemoryWriteInput,
    context: MemoryCallContext,
  ): Promise<MemoryWriteResult>;

  retrieve(
    input: MemoryQuery,
    context: MemoryCallContext,
  ): Promise<MemoryQueryResult>;
}

/**
 * KnowledgeProvider domain contract.
 *
 * Knowledge owns external documents and structured information. It does not
 * own Agent experience/Memory, World Model state, L7 context selection, action
 * strategy, or model reranking. Domain/Document/Section/Chunk types live here,
 * not in the shared contracts. Ingestion/FTS/vector/versioned-source
 * extensions are not part of the core interface; unsupported optional
 * operations return `unsupported_operation` when introduced by L5.2.
 */

import type {
  DomainCallContext,
  DomainProvider,
} from "@ludensagent/cognitive-resources/contracts/provider";
import type {
  Confidence,
  Freshness,
  Provenance,
  ResourceDiagnostics,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";

export type KnowledgeCallContext = DomainCallContext;

export const KNOWLEDGE_RESOURCE_TYPES = [
  "domain",
  "document",
  "section",
  "chunk",
] as const;

export type KnowledgeResourceType =
  (typeof KNOWLEDGE_RESOURCE_TYPES)[number];

/**
 * A search/read reference that always carries a content hash. Revision is
 * optional; exact read requires an anchor in `ref` (contentHash and/or
 * revision), never a separate parallel field.
 */
export interface KnowledgeAnchoredRef
  extends Omit<ResourceRef, "resourceType"> {
  readonly resourceType: KnowledgeResourceType;
  readonly contentHash: string;
}

/** Exact read needs at least one content anchor at the type level. */
export type KnowledgeExactRef = Omit<ResourceRef, "resourceType"> & {
  readonly resourceType: KnowledgeResourceType;
} & ({ readonly contentHash: string } | { readonly revision: string });

export interface KnowledgeApplicability {
  readonly gameVersion?: string;
  readonly edition?: string;
  readonly modVersion?: string;
  readonly loader?: string;
  readonly environmentRevision?: string;
}

/**
 * Provider-declared source authority. It is data, not a permission or proof
 * of correctness; `unknown` must not be presented as official.
 */
export type KnowledgeSourceAuthority =
  | "official"
  | "community"
  | "unknown";

export type KnowledgeVerification =
  | "verified"
  | "unverified"
  | "disputed";

export interface KnowledgeDiscoverItem {
  readonly ref: ResourceRef;
  readonly title?: string;
  readonly provenance?: Provenance;
}

export interface KnowledgeSearchItem {
  readonly ref: KnowledgeAnchoredRef;
  readonly title: string;
  readonly headingPath?: readonly string[];

  /**
   * Bounded snippet supplied by the provider; it is never the full document.
   * Providers must bound it; the adapter never expands it and P3 assembly
   * only enforces token budgets.
   */
  readonly snippet: string;
  readonly contentMediaType?: "text/plain" | "text/markdown";

  /**
   * Source provenance. When the source has its own revision, it is carried by
   * `provenance.sourceRef`; the document/content revision stays in `ref`.
   * There is no parallel `sourceRevision` field.
   */
  readonly provenance: Provenance;
  readonly sourceAuthority?: KnowledgeSourceAuthority;
  readonly verification?: KnowledgeVerification;
  readonly applicability?: KnowledgeApplicability;
  readonly freshness?: Freshness;
  readonly confidence?: Confidence;
}

export interface KnowledgeDiscoverInput {
  readonly query?: string;
  readonly domainId?: string;
  readonly sourceProviderId?: string;
  readonly documentTypes?: readonly KnowledgeResourceType[];
  readonly applicability?: KnowledgeApplicability;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface KnowledgeSearchInput {
  readonly query: string;
  readonly domainId?: string;
  readonly sourceProviderId?: string;
  readonly documentId?: string;
  readonly applicability?: KnowledgeApplicability;
  readonly limit?: number;
  readonly cursor?: string;

  /** Cancellation is carried by KnowledgeCallContext.signal. */
}

export interface KnowledgeReadInput {
  /**
   * Exact document/section/chunk reference. Callers must retain the anchored
   * ref returned by search/read (discover only guarantees identity, not
   * content anchors); providers reject reads that cannot be anchored instead
   * of silently reading latest.
   */
  readonly ref: KnowledgeExactRef;
}

export interface KnowledgeDiscoverResult {
  readonly items: readonly KnowledgeDiscoverItem[];
  readonly diagnostics: ResourceDiagnostics;
}

export interface KnowledgeSearchResult {
  readonly items: readonly KnowledgeSearchItem[];
  readonly diagnostics: ResourceDiagnostics;
}

export interface KnowledgeReadResult {
  readonly ref: KnowledgeAnchoredRef;
  readonly title: string;
  readonly headingPath?: readonly string[];
  /** Exact parent section identity for a section read, when one exists. */
  readonly parentSectionId?: string;
  readonly content: string;
  readonly contentMediaType?: "text/plain" | "text/markdown";
  readonly provenance: Provenance;
  readonly sourceAuthority?: KnowledgeSourceAuthority;
  readonly verification?: KnowledgeVerification;
  readonly applicability?: KnowledgeApplicability;
  readonly freshness?: Freshness;
  readonly confidence?: Confidence;
}

/** Required core interface; optional extensions stay outside this shape. */
export interface KnowledgeProvider extends DomainProvider<"knowledge"> {
  discover(
    input: KnowledgeDiscoverInput,
    context: KnowledgeCallContext,
  ): Promise<KnowledgeDiscoverResult>;

  search(
    input: KnowledgeSearchInput,
    context: KnowledgeCallContext,
  ): Promise<KnowledgeSearchResult>;

  read(
    input: KnowledgeReadInput,
    context: KnowledgeCallContext,
  ): Promise<KnowledgeReadResult | null>;
}

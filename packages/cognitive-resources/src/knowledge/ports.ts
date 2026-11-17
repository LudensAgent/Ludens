/**
 * Internal Knowledge ports. The public `KnowledgeProvider` composes these
 * capabilities; it does not depend on SQLite, FTS5, a file system, or a
 * specific parser. A future backend can replace any port without changing the
 * domain entry or the shared contracts.
 *
 * `KnowledgeDocumentStore` is the authority. `KnowledgeSearchIndex` is a
 * derived index and must be rebuildable from current revisions. Optional
 * structured-fact/semantic ports are reserved for a later stage with a real
 * consumer; this package does not implement them.
 */

import type { ProviderHealth } from "@ludens/cognitive-resources/contracts/provider";
import type {
  Freshness,
  Provenance,
} from "@ludens/cognitive-resources/contracts/types";
import type {
  KnowledgeAnchoredRef,
  KnowledgeApplicability,
  KnowledgeExactRef,
  KnowledgeSearchItem,
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludens/cognitive-resources/knowledge/contracts";
import type {
  KnowledgeChunkDescriptor,
  KnowledgeDocumentDescriptor,
  KnowledgeDomainDescriptor,
  KnowledgeSectionDescriptor,
  KnowledgeSourceIdentity,
  ParsedKnowledgeDocument,
} from "@ludens/cognitive-resources/knowledge/ingestion";

export interface KnowledgeDocumentRevisionRecord {
  readonly document: KnowledgeDocumentDescriptor;
  readonly content: string;
  readonly sections: readonly KnowledgeSectionDescriptor[];
  readonly chunks: readonly KnowledgeChunkDescriptor[];
  readonly source: KnowledgeSourceIdentity;
  readonly applicability?: KnowledgeApplicability;
  readonly verification?: KnowledgeVerification;
  readonly fetchedAt: number;
  readonly ingestedAt: number;
  readonly parserVersion: number;
}

export interface KnowledgeDocumentIdentity {
  readonly documentKey: string;
  readonly canonicalId: string;
  readonly domainId: string;
  readonly title: string;
  readonly sourceProviderId?: string;
  readonly canonicalUrl?: string;
  readonly sourceAuthority: KnowledgeSourceAuthority;
}

export interface KnowledgeReadableResource {
  readonly ref: KnowledgeAnchoredRef;
  readonly title: string;
  readonly headingPath?: readonly string[];
  readonly parentSectionId?: string;
  readonly content: string;
  readonly contentMediaType: "text/markdown";
  readonly provenance: Provenance;
  readonly sourceAuthority: KnowledgeSourceAuthority;
  readonly verification?: KnowledgeVerification;
  readonly applicability?: KnowledgeApplicability;
  readonly freshness: Freshness;
}

export type KnowledgeResourceLookup =
  | { readonly status: "found"; readonly resource: KnowledgeReadableResource }
  | { readonly status: "not_found" }
  | { readonly status: "stale" };

export interface KnowledgeDocumentQuery {
  /** Only these entry kinds are returned; omitted means both. */
  readonly kinds?: readonly ("domain" | "document")[];
  readonly domainId?: string;
  readonly sourceProviderId?: string;
  readonly query?: string;
  readonly applicability?: KnowledgeApplicability;
  readonly limit: number;
  readonly offset: number;
}

export interface KnowledgeDocumentListEntry {
  readonly kind: "domain" | "document";
  readonly id: string;
  readonly title?: string;
  readonly canonicalId?: string;
  readonly sourceProviderId?: string;
  readonly fetchedAt?: number;
  readonly sourceRevision?: string;
  readonly sourceAuthority?: KnowledgeSourceAuthority;
}

export interface KnowledgeDocumentListResult {
  readonly entries: readonly KnowledgeDocumentListEntry[];
  readonly truncated: boolean;
  readonly nextOffset?: number;
}

export interface KnowledgeRevisionCommitInput {
  readonly domain: KnowledgeDomainDescriptor;
  readonly document: KnowledgeDocumentDescriptor;
  readonly content: string;
  readonly sections: readonly KnowledgeSectionDescriptor[];
  readonly chunks: readonly KnowledgeChunkDescriptor[];
  readonly source: KnowledgeSourceIdentity;
  readonly applicability?: KnowledgeApplicability;
  readonly verification?: KnowledgeVerification;
  readonly fetchedAt: number;
  readonly ingestedAt: number;
  readonly parserVersion: number;
}

export interface KnowledgeRevisionCommitResult {
  readonly persisted: boolean;
  readonly changedSectionCount: number;
  readonly changedChunkCount: number;
}

/**
 * Opaque token for one composition transaction. The provider passes the same
 * token to commit/index/rebuild calls so a backend can correlate them; the
 * SQLite adapter treats the id as opaque and never relies on it.
 */
export interface KnowledgeStoreTransaction {
  readonly id: string;
}

export interface KnowledgeDocumentStore {
  findCanonicalSource(
    canonicalId: string,
  ): Promise<KnowledgeDocumentIdentity | null>;

  /**
   * Persisted domain metadata, including its declared source provider set.
   * `null` means the domain does not exist yet. Composition must consult this
   * instead of trusting only the current call's declaration.
   */
  getDomain(domainId: string): Promise<KnowledgeDomainDescriptor | null>;

  getCurrentRevision(
    documentKey: string,
  ): Promise<KnowledgeDocumentRevisionRecord | null>;

  getResource(ref: KnowledgeExactRef): Promise<KnowledgeResourceLookup>;

  listDocuments(
    query: KnowledgeDocumentQuery,
  ): Promise<KnowledgeDocumentListResult>;

  listCurrentRevisions(): Promise<
    readonly KnowledgeDocumentRevisionRecord[]
  >;

  commitRevision(
    input: KnowledgeRevisionCommitInput,
    transaction: KnowledgeStoreTransaction,
  ): Promise<KnowledgeRevisionCommitResult>;

  transaction<T>(
    run: (transaction: KnowledgeStoreTransaction) => Promise<T>,
  ): Promise<T>;

  health(): Promise<ProviderHealth>;
  close(): Promise<void>;
}

export interface KnowledgeSearchIndexInput {
  readonly providerId: string;
  readonly document: KnowledgeDocumentDescriptor;
  readonly chunks: readonly KnowledgeChunkDescriptor[];
}

export interface KnowledgeSearchIndexResult {
  readonly items: readonly KnowledgeSearchItem[];
  readonly truncated: boolean;
  readonly nextCursor?: string;
}

export interface KnowledgeSearchIndex {
  index(
    input: KnowledgeSearchIndexInput,
    transaction: KnowledgeStoreTransaction,
  ): Promise<{ readonly indexedChunkCount: number }>;

  search(query: {
    readonly query: string;
    readonly domainId?: string;
    readonly sourceProviderId?: string;
    readonly documentId?: string;
    readonly applicability?: KnowledgeApplicability;
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<KnowledgeSearchIndexResult>;

  /**
   * Rebuilds the index from authoritative current revisions. Callers must
   * read revisions and rebuild inside one store transaction so a concurrent
   * commit cannot be dropped between the snapshot read and the index swap.
   */
  rebuild(
    revisions: readonly KnowledgeDocumentRevisionRecord[],
    transaction: KnowledgeStoreTransaction,
  ): Promise<{ readonly indexedChunkCount: number }>;

  /** Removes derived index entries; exact reads remain on the store. */
  remove(
    refs: readonly KnowledgeExactRef[],
  ): Promise<{ readonly removedChunkCount: number }>;

  close(): Promise<void>;
}

export interface KnowledgeSourceSnapshot {
  readonly canonicalId: string;
  /** Hash of `content`; the same hash used by the parsed document. */
  readonly contentHash: string;
  readonly sourceRevision?: string;
  readonly fetchedAt: number;
  /**
   * Source text normalized to LF, i.e. the text that was parsed and hashed.
   * Raw CRLF bytes are below this boundary; storing them under a normalized
   * hash would make snapshot verification fail.
   */
  readonly content: string;
}

export interface KnowledgeSourceSnapshotStore {
  put(snapshot: KnowledgeSourceSnapshot): Promise<void>;
  get(
    canonicalId: string,
    contentHash: string,
  ): Promise<KnowledgeSourceSnapshot | null>;
  close(): Promise<void>;
}

export interface KnowledgeSourceRef {
  readonly source: KnowledgeSourceIdentity;
  readonly location: string;
  readonly mediaType: string;
}

export interface KnowledgeSourceContent {
  readonly source: KnowledgeSourceIdentity;
  readonly content: string;
  readonly mediaType: string;
  readonly contentHash: string;
}

export interface KnowledgeSourceReader {
  read(source: KnowledgeSourceRef): Promise<KnowledgeSourceContent>;
}

export interface KnowledgeContentParser {
  supports(mediaType: string): boolean;
  parse(input: {
    readonly content: string;
    readonly mediaType: string;
    readonly title?: string;
  }): Promise<ParsedKnowledgeDocument>;
}

/** A composed backend: the only object the provider composition depends on. */
export interface KnowledgeBackend {
  readonly documentStore: KnowledgeDocumentStore;
  readonly searchIndex: KnowledgeSearchIndex;
  readonly snapshotStore: KnowledgeSourceSnapshotStore;
  health(): Promise<ProviderHealth>;
  close(): Promise<void>;
}

/*
 * StructuredFactStore and SemanticIndex are Deferred: no interface is
 * defined until a real consumer exists (v2 guide §2.2). Enabling one later
 * must not make embedding or a fact schema mandatory for search/read.
 */

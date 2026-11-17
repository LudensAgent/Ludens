/**
 * Explicit Knowledge ingestion and document model contracts.
 *
 * The core `KnowledgeProvider` is read-only. Ingestion is a separate,
 * explicitly invoked extension: it never fires from search/read and a
 * read-only remote provider is not forced to implement it. Domain/
 * Document/Section/Chunk identities are deterministic so a stored reference
 * can be read back exactly.
 *
 * External document text is untrusted data. Nothing in this module creates a
 * task, tool, execution, or gameplay action.
 */

import type {
  DomainCallContext,
} from "@ludens/cognitive-resources/contracts/provider";
import type {
  ResourceDiagnostics,
} from "@ludens/cognitive-resources/contracts/types";
import type {
  KnowledgeAnchoredRef,
  KnowledgeApplicability,
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludens/cognitive-resources/knowledge/contracts";
import { knowledgeHash } from "@ludens/cognitive-resources/knowledge/hash";

/** Parser changes must be able to trigger a rebuild of stored documents. */
export const KNOWLEDGE_PARSER_VERSION = 1;

export interface KnowledgeDomainDescriptor {
  readonly domainId: string;
  readonly title?: string;
  readonly description?: string;

  /** Source providers that may contribute to this domain. */
  readonly sourceProviderIds?: readonly string[];

  /**
   * Domain-level applicability. Omitted/unknown is not "applies everywhere";
   * document/revision applicability remains the binding scope.
   */
  readonly applicability?: KnowledgeApplicability;

  /** Declared trust label for the domain's sources. */
  readonly authority: KnowledgeSourceAuthority;

  /**
   * Declared update strategy. Ingestion remains an explicit operation; this
   * field records intent and never triggers automatic fetching.
   */
  readonly updatePolicy?: "manual" | "on_source_change";
}

/**
 * Stable source identity. `canonicalId` is the authority; a URL is optional
 * context, not the identity. `sourceRevision` is the source's own revision
 * (for example a repository commit), distinct from the document revision
 * computed from content + parser version.
 */
export interface KnowledgeSourceIdentity {
  readonly canonicalId: string;
  readonly canonicalUrl?: string;
  readonly sourceProviderId?: string;
  readonly sourceRevision?: string;
  readonly fetchedAt: number;
  readonly authority: KnowledgeSourceAuthority;
}

export interface KnowledgeDocumentDescriptor {
  readonly ref: KnowledgeAnchoredRef;
  readonly documentKey: string;
  readonly domainId: string;
  readonly title: string;
  readonly source: KnowledgeSourceIdentity;
  readonly contentHash: string;
  readonly revision: string;
  readonly parserVersion: number;
  readonly structureSummary: {
    readonly sectionCount: number;
    readonly chunkCount: number;
  };
  /** When the provider recorded this revision; distinct from source.fetchedAt. */
  readonly updatedAt: number;
  readonly applicability?: KnowledgeApplicability;
  readonly verification?: KnowledgeVerification;
}

export interface KnowledgeSectionDescriptor {
  readonly ref: KnowledgeAnchoredRef;
  readonly sectionId: string;
  readonly parentSectionId?: string;
  readonly documentKey: string;
  readonly revision: string;
  readonly headingPath: readonly string[];
  readonly orderIndex: number;
  readonly contentHash: string;
  readonly content: string;
}

export interface KnowledgeChunkDescriptor {
  readonly ref: KnowledgeAnchoredRef;
  readonly chunkId: string;
  readonly sectionId: string;
  readonly documentKey: string;
  readonly revision: string;
  readonly headingPath: readonly string[];
  readonly orderIndex: number;
  readonly content: string;
  readonly contentHash: string;
  readonly charCount: number;
}

/** Parser output before a provider assigns document keys/revisions. */
export interface ParsedKnowledgeChunk {
  readonly orderIndex: number;
  readonly content: string;
  readonly contentHash: string;
  readonly charCount: number;
}

export interface ParsedKnowledgeSection {
  readonly headingPath: readonly string[];
  /** Order index of the parent section, or undefined for a root section. */
  readonly parentOrderIndex?: number;
  readonly orderIndex: number;
  readonly content: string;
  readonly contentHash: string;
  readonly chunks: readonly ParsedKnowledgeChunk[];
}

export interface ParsedKnowledgeDocument {
  readonly title: string;
  readonly contentHash: string;
  readonly parserVersion: number;
  readonly sections: readonly ParsedKnowledgeSection[];
}

export interface KnowledgeIngestionInput {
  readonly domain: KnowledgeDomainDescriptor;
  readonly source: KnowledgeSourceIdentity;
  readonly title?: string;
  readonly content: string;
  /** Defaults to text/markdown; the injected parser must support it. */
  readonly contentMediaType?: "text/markdown" | "text/plain";
  readonly applicability?: KnowledgeApplicability;
  readonly verification?: KnowledgeVerification;
}

export interface KnowledgeIngestionResult {
  readonly document: KnowledgeDocumentDescriptor;

  /** Whether this call created a document, replaced its revision, or was a no-op. */
  readonly status: "created" | "updated" | "unchanged";
  readonly accepted: boolean;
  readonly persisted: boolean;
  readonly indexed: boolean;

  readonly sectionCount: number;
  readonly chunkCount: number;
  readonly changedSectionCount: number;
  readonly changedChunkCount: number;
  readonly diagnostics: ResourceDiagnostics;
}

/**
 * Explicit ingestion surface. `ingest` creates a document; `update` replaces
 * the current revision of an existing document. Both are idempotent by
 * content hash + parser version.
 */
export interface KnowledgeIngestionProvider {
  ingest(
    input: KnowledgeIngestionInput,
    context: DomainCallContext,
  ): Promise<KnowledgeIngestionResult>;

  update(
    input: KnowledgeIngestionInput,
    context: DomainCallContext,
  ): Promise<KnowledgeIngestionResult>;
}

export class KnowledgeParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KnowledgeParseError";
  }
}

/** Stable document identity derived from the canonical source id. */
export function knowledgeDocumentKey(canonicalId: string): string {
  return knowledgeHash(`source:${canonicalId}`);
}

/**
 * Document revision changes with source content or parser version, so an old
 * ref cannot silently resolve to content rebuilt by a different parser.
 */
export function knowledgeDocumentRevision(
  contentHash: string,
  parserVersion: number,
): string {
  return knowledgeHash(`document:${parserVersion}:${contentHash}`);
}

/**
 * Section identity is content-addressed so an unchanged section keeps its
 * identity across document revisions. `occurrenceIndex` disambiguates
 * identical heading paths with identical content.
 */
export function knowledgeSectionId(
  documentKey: string,
  headingPath: readonly string[],
  contentHash: string,
  occurrenceIndex: number,
): string {
  return knowledgeHash(
    `section:${documentKey}:${headingPath.join("\u0000")}:${contentHash}:${occurrenceIndex}`,
  );
}

/** Chunk identity follows its section, content and within-section occurrence. */
export function knowledgeChunkId(
  sectionId: string,
  contentHash: string,
  occurrenceIndex: number,
): string {
  return knowledgeHash(`chunk:${sectionId}:${contentHash}:${occurrenceIndex}`);
}

function anchoredRef(
  providerId: string,
  resourceType: "document" | "section" | "chunk",
  resourceId: string,
  revision: string,
  contentHash: string,
): KnowledgeAnchoredRef {
  return {
    providerId,
    resourceType,
    resourceId,
    revision,
    contentHash,
  };
}

export function knowledgeDocumentRef(input: {
  readonly providerId: string;
  readonly documentKey: string;
  readonly revision: string;
  readonly contentHash: string;
}): KnowledgeAnchoredRef {
  return anchoredRef(
    input.providerId,
    "document",
    input.documentKey,
    input.revision,
    input.contentHash,
  );
}

export function knowledgeSectionRef(input: {
  readonly providerId: string;
  readonly sectionId: string;
  readonly revision: string;
  readonly contentHash: string;
}): KnowledgeAnchoredRef {
  return anchoredRef(
    input.providerId,
    "section",
    input.sectionId,
    input.revision,
    input.contentHash,
  );
}

export function knowledgeChunkRef(input: {
  readonly providerId: string;
  readonly chunkId: string;
  readonly revision: string;
  readonly contentHash: string;
}): KnowledgeAnchoredRef {
  return anchoredRef(
    input.providerId,
    "chunk",
    input.chunkId,
    input.revision,
    input.contentHash,
  );
}

/**
 * KnowledgeProvider composition over internal ports.
 *
 * This file owns domain validation, parser orchestration, revision identity,
 * and result mapping. It does not contain SQL, FTS5 calls, or file reads; those
 * live behind `KnowledgeBackend` ports. The backend is replaceable without
 * changing the public provider or shared contracts.
 */

import {
  CONTRACT_VERSION,
  DomainProviderError,
  parseResourceRef,
  parseResourceScope,
} from "@ludens/cognitive-resources/contracts";
import type { ResourceDiagnostics } from "@ludens/cognitive-resources/contracts/types";
import type {
  KnowledgeApplicability,
  KnowledgeCallContext,
  KnowledgeDiscoverInput,
  KnowledgeDiscoverItem,
  KnowledgeDiscoverResult,
  KnowledgeExactRef,
  KnowledgeProvider,
  KnowledgeReadResult,
  KnowledgeSearchInput,
  KnowledgeSearchResult,
  KnowledgeSourceAuthority,
  KnowledgeVerification,
} from "@ludens/cognitive-resources/knowledge/contracts";
import {
  KnowledgeParseError,
  knowledgeDocumentKey,
  knowledgeDocumentRevision,
  knowledgeSectionId,
  knowledgeChunkId,
} from "@ludens/cognitive-resources/knowledge/ingestion";
import type {
  KnowledgeChunkDescriptor,
  KnowledgeDocumentDescriptor,
  KnowledgeDomainDescriptor,
  KnowledgeIngestionProvider,
  KnowledgeIngestionResult,
  KnowledgeSectionDescriptor,
  KnowledgeSourceIdentity,
  ParsedKnowledgeDocument,
} from "@ludens/cognitive-resources/knowledge/ingestion";
import type {
  KnowledgeContentParser,
  KnowledgeDocumentListEntry,
  KnowledgeDocumentRevisionRecord,
  KnowledgeSourceSnapshot,
} from "@ludens/cognitive-resources/knowledge/ports";
import {
  createSqliteKnowledgeBackend,
} from "@ludens/cognitive-resources/knowledge/sqlite/backend";
import { createMarkdownContentParser } from "@ludens/cognitive-resources/knowledge/content-parser";
import { DEFAULT_KNOWLEDGE_PROVIDER_ID } from "@ludens/cognitive-resources/knowledge/sqlite/shared";
import {
  APPLICABILITY_KEYS,
  AUTHORITIES,
  VERIFICATIONS,
  errorMessage,
  externalSourceProvenance,
  isOneOf,
} from "@ludens/cognitive-resources/knowledge/validation";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const RESOURCE_TYPES = ["domain", "document", "section", "chunk"] as const;

export interface SqliteKnowledgeProviderOptions {
  readonly filePath: string;
  readonly providerId?: string;
  /** Defaults to the Markdown parser adapter. */
  readonly parser?: KnowledgeContentParser;
}

export interface KnowledgeMaintenanceResult {
  readonly indexedChunks: number;
  readonly diagnostics: ResourceDiagnostics;
}

export interface KnowledgeIndexRemovalResult {
  readonly removedChunks: number;
  readonly diagnostics: ResourceDiagnostics;
}

/**
 * Explicit maintenance surface. None of these methods runs automatically or
 * changes authoritative content; they operate on the derived index and stored
 * source snapshots. Callers must pass a call context so cancellation and
 * scope validation follow the same path as reads.
 */
export interface KnowledgeMaintenanceProvider {
  /** Rebuilds the derived FTS index from current revisions. */
  rebuildSearchIndex(
    context: KnowledgeCallContext,
  ): Promise<KnowledgeMaintenanceResult>;

  /** Reads a stored raw source snapshot; `null` means not stored. */
  readSourceSnapshot(
    canonicalId: string,
    contentHash: string,
    context: KnowledgeCallContext,
  ): Promise<KnowledgeSourceSnapshot | null>;

  /**
   * Removes derived index rows named by anchored refs. Authoritative
   * revisions stay readable; current/shared content remains searchable.
   */
  removeSearchIndexRefs(
    refs: readonly KnowledgeExactRef[],
    context: KnowledgeCallContext,
  ): Promise<KnowledgeIndexRemovalResult>;
}

export type SqliteKnowledgeProvider = KnowledgeProvider &
  KnowledgeIngestionProvider &
  KnowledgeMaintenanceProvider;

function invalidInput(field: string, message: string): DomainProviderError {
  return new DomainProviderError("invalid_input", `${field}: ${message}`, {
    details: { field },
  });
}

/** Source provider declarations are sets; order and duplicates are noise. */
function sameStringSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function emptyDiagnostics(): ResourceDiagnostics {
  return {
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [],
  };
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidInput(field, "must be an object");
  }
  return value as Record<string, unknown>;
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

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidInput(field, "must be a non-empty string");
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return nonEmptyString(value, field);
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

function parseApplicability(
  value: unknown,
  field = "applicability",
): KnowledgeApplicability {
  const object = asRecord(value, field);
  for (const key of Object.keys(object)) {
    if (!(APPLICABILITY_KEYS as readonly string[]).includes(key)) {
      throw invalidInput(`${field}.${key}`, "is not supported");
    }
  }
  const gameVersion = optionalString(object.gameVersion, `${field}.gameVersion`);
  const edition = optionalString(object.edition, `${field}.edition`);
  const modVersion = optionalString(object.modVersion, `${field}.modVersion`);
  const loader = optionalString(object.loader, `${field}.loader`);
  const environmentRevision = optionalString(
    object.environmentRevision,
    `${field}.environmentRevision`,
  );
  return {
    ...(gameVersion === undefined ? {} : { gameVersion }),
    ...(edition === undefined ? {} : { edition }),
    ...(modVersion === undefined ? {} : { modVersion }),
    ...(loader === undefined ? {} : { loader }),
    ...(environmentRevision === undefined ? {} : { environmentRevision }),
  };
}

function parseAuthority(
  value: unknown,
  field: string,
): KnowledgeSourceAuthority {
  if (!isOneOf(value, AUTHORITIES)) {
    throw invalidInput(field, "must be official, community or unknown");
  }
  return value;
}

function parseVerification(
  value: unknown,
  field: string,
): KnowledgeVerification {
  if (!isOneOf(value, VERIFICATIONS)) {
    throw invalidInput(field, "must be verified, unverified or disputed");
  }
  return value;
}

function parseDomainDescriptor(raw: unknown): KnowledgeDomainDescriptor {
  const domain = asRecord(raw, "domain");
  const domainId = nonEmptyString(domain.domainId, "domain.domainId");
  const title = optionalString(domain.title, "domain.title");
  const description = optionalString(domain.description, "domain.description");
  const sourceProviderIds = stringList(
    domain.sourceProviderIds,
    "domain.sourceProviderIds",
  );
  const applicability =
    domain.applicability === undefined
      ? undefined
      : parseApplicability(domain.applicability, "domain.applicability");
  const authority = parseAuthority(domain.authority, "domain.authority");
  const updatePolicy =
    domain.updatePolicy === undefined
      ? undefined
      : (() => {
          if (
            domain.updatePolicy !== "manual" &&
            domain.updatePolicy !== "on_source_change"
          ) {
            throw invalidInput(
              "domain.updatePolicy",
              "must be manual or on_source_change",
            );
          }
          return domain.updatePolicy;
        })();
  return {
    domainId,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(sourceProviderIds.length === 0 ? {} : { sourceProviderIds }),
    ...(applicability === undefined ? {} : { applicability }),
    authority,
    ...(updatePolicy === undefined ? {} : { updatePolicy }),
  };
}

function parseSourceIdentity(raw: unknown): KnowledgeSourceIdentity {
  const source = asRecord(raw, "source");
  const canonicalId = nonEmptyString(source.canonicalId, "source.canonicalId");
  const canonicalUrl = optionalString(source.canonicalUrl, "source.canonicalUrl");
  const sourceProviderId = optionalString(
    source.sourceProviderId,
    "source.sourceProviderId",
  );
  const sourceRevision = optionalString(
    source.sourceRevision,
    "source.sourceRevision",
  );
  const fetchedAt = nonNegativeInteger(source.fetchedAt, "source.fetchedAt");
  const authority = parseAuthority(source.authority, "source.authority");
  return {
    canonicalId,
    ...(canonicalUrl === undefined ? {} : { canonicalUrl }),
    ...(sourceProviderId === undefined ? {} : { sourceProviderId }),
    ...(sourceRevision === undefined ? {} : { sourceRevision }),
    fetchedAt,
    authority,
  };
}

interface ValidatedIngestion {
  readonly domain: KnowledgeDomainDescriptor;
  readonly source: KnowledgeSourceIdentity;
  readonly title?: string;
  readonly content: string;
  readonly contentMediaType: "text/markdown" | "text/plain";
  readonly applicability?: KnowledgeApplicability;
  readonly verification?: KnowledgeVerification;
}

function parseIngestionInput(raw: unknown): ValidatedIngestion {
  const input = asRecord(raw, "input");
  const domain = parseDomainDescriptor(input.domain);
  const source = parseSourceIdentity(input.source);
  const title = optionalString(input.title, "title");
  const content = stringValue(input.content, "content");
  const contentMediaType =
    input.contentMediaType === undefined
      ? "text/markdown"
      : (() => {
          if (
            input.contentMediaType !== "text/markdown" &&
            input.contentMediaType !== "text/plain"
          ) {
            throw invalidInput(
              "contentMediaType",
              "must be text/markdown or text/plain",
            );
          }
          return input.contentMediaType;
        })();
  const applicability =
    input.applicability === undefined
      ? undefined
      : parseApplicability(input.applicability);
  const verification =
    input.verification === undefined
      ? undefined
      : parseVerification(input.verification, "verification");
  return {
    domain,
    source,
    ...(title === undefined ? {} : { title }),
    content,
    contentMediaType,
    ...(applicability === undefined ? {} : { applicability }),
    ...(verification === undefined ? {} : { verification }),
  };
}

function parseLimit(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_LIMIT;
  }
  const parsed = nonNegativeInteger(value, "limit");
  if (parsed < 1 || parsed > MAX_LIMIT) {
    throw invalidInput("limit", `must be between 1 and ${MAX_LIMIT}`);
  }
  return parsed;
}

function parseSearchInput(
  raw: unknown,
): KnowledgeSearchInput & { readonly limit: number } {
  const input = asRecord(raw, "query");
  const query = stringValue(input.query, "query");
  const domainId = optionalString(input.domainId, "domainId");
  const sourceProviderId = optionalString(
    input.sourceProviderId,
    "sourceProviderId",
  );
  const documentId = optionalString(input.documentId, "documentId");
  const applicability =
    input.applicability === undefined
      ? undefined
      : parseApplicability(input.applicability);
  const limit = parseLimit(input.limit);
  const cursor = optionalString(input.cursor, "cursor");
  return {
    query,
    ...(domainId === undefined ? {} : { domainId }),
    ...(sourceProviderId === undefined ? {} : { sourceProviderId }),
    ...(documentId === undefined ? {} : { documentId }),
    ...(applicability === undefined ? {} : { applicability }),
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

function parseDiscoverInput(
  raw: unknown,
): KnowledgeDiscoverInput & { readonly limit: number } {
  const input = asRecord(raw, "input");
  const query = optionalString(input.query, "query");
  const domainId = optionalString(input.domainId, "domainId");
  const sourceProviderId = optionalString(
    input.sourceProviderId,
    "sourceProviderId",
  );
  const documentTypes = parseOptionalList(
    input.documentTypes,
    "documentTypes",
    (type, index) => {
      if (!isOneOf(type, RESOURCE_TYPES)) {
        throw invalidInput(
          `documentTypes[${index}]`,
          "must be a known knowledge resource type",
        );
      }
      return type;
    },
  );
  const applicability =
    input.applicability === undefined
      ? undefined
      : parseApplicability(input.applicability);
  const limit = parseLimit(input.limit);
  const cursor = optionalString(input.cursor, "cursor");
  return {
    ...(query === undefined ? {} : { query }),
    ...(domainId === undefined ? {} : { domainId }),
    ...(sourceProviderId === undefined ? {} : { sourceProviderId }),
    ...(documentTypes === undefined ? {} : { documentTypes }),
    ...(applicability === undefined ? {} : { applicability }),
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  };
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
  readonly signal?: AbortSignal;
}

function readContext(raw: unknown): ParsedContext {
  const context = asRecord(raw, "context");
  parseWith(parseResourceScope, context.scope, "context.scope");
  return { signal: readSignal(context.signal) };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new DomainProviderError("cancelled", "knowledge operation cancelled");
  }
}

function validateReadRef(
  raw: unknown,
  providerId: string,
): KnowledgeExactRef {
  const ref = parseWith(parseResourceRef, raw, "ref");
  if (ref.providerId !== providerId) {
    throw new DomainProviderError(
      "permission_denied",
      "reference belongs to another provider",
    );
  }
  if (ref.resourceType !== "document" &&
      ref.resourceType !== "section" &&
      ref.resourceType !== "chunk") {
    throw invalidInput(
      "ref.resourceType",
      "must be document, section or chunk",
    );
  }
  if (ref.revision === undefined && ref.contentHash === undefined) {
    throw invalidInput(
      "ref",
      "must carry revision or contentHash for exact read",
    );
  }
  return ref as KnowledgeExactRef;
}

function buildSectionDescriptors(
  documentKey: string,
  revision: string,
  providerId: string,
  parsedSections: ParsedKnowledgeDocument["sections"],
): {
  readonly sections: readonly KnowledgeSectionDescriptor[];
  readonly chunks: readonly KnowledgeChunkDescriptor[];
} {
  const sectionOccurrences = new Map<string, number>();
  const sections: KnowledgeSectionDescriptor[] = [];
  const chunks: KnowledgeChunkDescriptor[] = [];

  for (const section of parsedSections) {
    const pathKey = section.headingPath.join("\u0000");
    const occurrence = sectionOccurrences.get(pathKey) ?? 0;
    sectionOccurrences.set(pathKey, occurrence + 1);
    const sectionId = knowledgeSectionId(
      documentKey,
      section.headingPath,
      section.contentHash,
      occurrence,
    );
    const parentSectionId =
      section.parentOrderIndex === undefined
        ? undefined
        : sections[section.parentOrderIndex]?.sectionId;
    sections.push({
      ref: {
        providerId,
        resourceType: "section",
        resourceId: sectionId,
        revision,
        contentHash: section.contentHash,
      },
      sectionId,
      ...(parentSectionId === undefined ? {} : { parentSectionId }),
      documentKey,
      revision,
      headingPath: section.headingPath,
      orderIndex: section.orderIndex,
      contentHash: section.contentHash,
      content: section.content,
    });

    const chunkOccurrences = new Map<string, number>();
    for (const chunk of section.chunks) {
      const chunkOccurrence = chunkOccurrences.get(chunk.contentHash) ?? 0;
      chunkOccurrences.set(chunk.contentHash, chunkOccurrence + 1);
      const chunkId = knowledgeChunkId(
        sectionId,
        chunk.contentHash,
        chunkOccurrence,
      );
      chunks.push({
        ref: {
          providerId,
          resourceType: "chunk",
          resourceId: chunkId,
          revision,
          contentHash: chunk.contentHash,
        },
        chunkId,
        sectionId,
        documentKey,
        revision,
        headingPath: section.headingPath,
        orderIndex: chunk.orderIndex,
        content: chunk.content,
        contentHash: chunk.contentHash,
        charCount: chunk.charCount,
      });
    }
  }
  return { sections, chunks };
}

function encodeDiscoverCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString(
    "base64url",
  );
}

function decodeDiscoverCursor(cursor: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw invalidInput("cursor", "must be a valid discovery cursor");
  }
  const object = asRecord(parsed, "cursor");
  return nonNegativeInteger(object.offset, "cursor.offset");
}

function toDiscoverItem(
  entry: KnowledgeDocumentListEntry,
  providerId: string,
): KnowledgeDiscoverItem {
  if (entry.kind === "domain") {
    return {
      ref: {
        providerId,
        resourceType: "domain",
        resourceId: entry.id,
      },
      ...(entry.title === undefined ? {} : { title: entry.title }),
    };
  }
  return {
    ref: {
      providerId,
      resourceType: "document",
      resourceId: entry.id,
    },
    ...(entry.title === undefined ? {} : { title: entry.title }),
    ...(entry.canonicalId === undefined || entry.fetchedAt === undefined
      ? {}
      : {
          provenance: externalSourceProvenance({
            canonicalId: entry.canonicalId,
            ...(entry.sourceProviderId === undefined
              ? {}
              : { sourceProviderId: entry.sourceProviderId }),
            ...(entry.sourceRevision === undefined
              ? {}
              : { sourceRevision: entry.sourceRevision }),
            fetchedAt: entry.fetchedAt,
          }),
        }),
  };
}

/**
 * Opens a Knowledge provider composed over replaceable internal ports.
 */
export async function createSqliteKnowledgeProvider(
  options: SqliteKnowledgeProviderOptions,
): Promise<SqliteKnowledgeProvider> {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.filePath !== "string" ||
    options.filePath.length === 0
  ) {
    throw invalidInput("filePath", "must be a non-empty string");
  }
  const providerId = options.providerId ?? DEFAULT_KNOWLEDGE_PROVIDER_ID;
  nonEmptyString(providerId, "providerId");
  const parser = options.parser ?? createMarkdownContentParser();
  const backend = await createSqliteKnowledgeBackend({
    filePath: options.filePath,
    providerId,
  });

  const provider: SqliteKnowledgeProvider = {
    identity: {
      providerId,
      domain: "knowledge",
      implementationVersion: "1",
      contractVersion: CONTRACT_VERSION,
    },

    async discover(rawInput, rawContext): Promise<KnowledgeDiscoverResult> {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const input = parseDiscoverInput(rawInput);
      const types = input.documentTypes ?? ["domain", "document"];
      if (types.includes("section") || types.includes("chunk")) {
        throw new DomainProviderError(
          "unsupported_operation",
          "discover supports domain and document only",
        );
      }
      const offset =
        input.cursor === undefined ? 0 : decodeDiscoverCursor(input.cursor);
      const result = await backend.documentStore.listDocuments({
        kinds: types.filter(
          (type) => type === "domain" || type === "document",
        ),
        ...(input.domainId === undefined ? {} : { domainId: input.domainId }),
        ...(input.sourceProviderId === undefined
          ? {}
          : { sourceProviderId: input.sourceProviderId }),
        ...(input.query === undefined ? {} : { query: input.query }),
        ...(input.applicability === undefined
          ? {}
          : { applicability: input.applicability }),
        limit: input.limit,
        offset,
      });
      return {
        items: result.entries.map((entry) => toDiscoverItem(entry, providerId)),
        diagnostics: {
          ...emptyDiagnostics(),
          truncated: result.truncated,
          ...(result.nextOffset === undefined
            ? {}
            : { nextCursor: encodeDiscoverCursor(result.nextOffset) }),
        },
      };
    },

    async search(rawInput, rawContext): Promise<KnowledgeSearchResult> {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const input = parseSearchInput(rawInput);
      const result = await backend.searchIndex.search({
        query: input.query,
        ...(input.domainId === undefined ? {} : { domainId: input.domainId }),
        ...(input.sourceProviderId === undefined
          ? {}
          : { sourceProviderId: input.sourceProviderId }),
        ...(input.documentId === undefined
          ? {}
          : { documentId: input.documentId }),
        ...(input.applicability === undefined
          ? {}
          : { applicability: input.applicability }),
        limit: input.limit,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
      return {
        items: result.items,
        diagnostics: {
          ...emptyDiagnostics(),
          truncated: result.truncated,
          ...(result.nextCursor === undefined
            ? {}
            : { nextCursor: result.nextCursor }),
        },
      };
    },

    async read(rawInput, rawContext): Promise<KnowledgeReadResult | null> {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const input = asRecord(rawInput, "input");
      if (!("ref" in input)) {
        throw invalidInput("ref", "is required");
      }
      const ref = validateReadRef(input.ref, providerId);
      const lookup = await backend.documentStore.getResource(ref);
      if (lookup.status === "not_found") {
        return null;
      }
      if (lookup.status === "stale") {
        throw new DomainProviderError(
          "stale_reference",
          "knowledge revision is not available",
        );
      }
      return lookup.resource;
    },

    async ingest(rawInput, rawContext): Promise<KnowledgeIngestionResult> {
      return ingestInternal(rawInput, rawContext, "ingest");
    },

    async update(rawInput, rawContext): Promise<KnowledgeIngestionResult> {
      return ingestInternal(rawInput, rawContext, "update");
    },

    async rebuildSearchIndex(rawContext): Promise<KnowledgeMaintenanceResult> {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const result = await backend.documentStore.transaction(async (tx) => {
        const revisions = await backend.documentStore.listCurrentRevisions();
        return backend.searchIndex.rebuild(revisions, tx);
      });
      throwIfAborted(context.signal);
      return {
        indexedChunks: result.indexedChunkCount,
        diagnostics: emptyDiagnostics(),
      };
    },

    async readSourceSnapshot(canonicalId, contentHash, rawContext) {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      nonEmptyString(canonicalId, "canonicalId");
      nonEmptyString(contentHash, "contentHash");
      return backend.snapshotStore.get(canonicalId, contentHash);
    },

    async removeSearchIndexRefs(refs, rawContext) {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      if (!Array.isArray(refs)) {
        throw invalidInput("refs", "must be an array");
      }
      const validated = refs.map((ref) => validateReadRef(ref, providerId));
      const result = await backend.searchIndex.remove(validated);
      return {
        removedChunks: result.removedChunkCount,
        diagnostics: emptyDiagnostics(),
      };
    },

    async health() {
      return backend.health();
    },

    async close() {
      await backend.close();
    },
  };

  async function ingestInternal(
    rawInput: unknown,
    rawContext: unknown,
    mode: "ingest" | "update",
  ): Promise<KnowledgeIngestionResult> {
    const context = readContext(rawContext);
    throwIfAborted(context.signal);
    const input = parseIngestionInput(rawInput);
    if (!parser.supports(input.contentMediaType)) {
      throw invalidInput(
        "contentMediaType",
        "the configured parser does not support this media type",
      );
    }
    const persistedDomain = await backend.documentStore.getDomain(
      input.domain.domainId,
    );
    if (
      persistedDomain?.sourceProviderIds !== undefined &&
      input.domain.sourceProviderIds !== undefined &&
      !sameStringSet(
        persistedDomain.sourceProviderIds,
        input.domain.sourceProviderIds,
      )
    ) {
      throw invalidInput(
        "domain.sourceProviderIds",
        "cannot change the persisted source provider set",
      );
    }
    const allowedSourceProviderIds =
      persistedDomain?.sourceProviderIds ?? input.domain.sourceProviderIds;
    if (allowedSourceProviderIds !== undefined) {
      if (
        input.source.sourceProviderId === undefined ||
        !allowedSourceProviderIds.includes(input.source.sourceProviderId)
      ) {
        throw invalidInput(
          "source.sourceProviderId",
          "is required and must be in the domain's declared source set",
        );
      }
    }
    const normalizedContent = input.content.replace(/\r\n?/g, "\n");
    let parsed: ParsedKnowledgeDocument;
    try {
      parsed = await parser.parse({
        content: normalizedContent,
        mediaType: input.contentMediaType,
        ...(input.title === undefined ? {} : { title: input.title }),
      });
    } catch (error) {
      if (error instanceof KnowledgeParseError) {
        throw invalidInput("content", error.message);
      }
      throw error;
    }
    throwIfAborted(context.signal);

    const documentKey = knowledgeDocumentKey(input.source.canonicalId);
    const revision = knowledgeDocumentRevision(
      parsed.contentHash,
      parsed.parserVersion,
    );
    const existing =
      await backend.documentStore.findCanonicalSource(input.source.canonicalId);
    const current =
      existing === null
        ? null
        : await backend.documentStore.getCurrentRevision(
            existing.documentKey,
          );

    if (existing !== null && existing.domainId !== input.domain.domainId) {
      throw invalidInput(
        "domain.domainId",
        "source already belongs to a different domain",
      );
    }
    if (mode === "ingest" && existing !== null) {
      if (current !== null && current.document.revision === revision) {
        return unchangedResult(current);
      }
      throw invalidInput(
        "source.canonicalId",
        "document already exists; use update",
      );
    }
    if (mode === "update" && existing === null) {
      throw invalidInput(
        "source.canonicalId",
        "document does not exist; use ingest",
      );
    }
    if (
      mode === "update" &&
      current !== null &&
      current.document.revision === revision
    ) {
      return unchangedResult(current);
    }

    const descriptors = buildSectionDescriptors(
      documentKey,
      revision,
      providerId,
      parsed.sections,
    );
    const ingestedAt = Date.now();
    const document: KnowledgeDocumentDescriptor = {
      ref: {
        providerId,
        resourceType: "document",
        resourceId: documentKey,
        revision,
        contentHash: parsed.contentHash,
      },
      documentKey,
      domainId: input.domain.domainId,
      title: parsed.title,
      source: input.source,
      contentHash: parsed.contentHash,
      revision,
      parserVersion: parsed.parserVersion,
      structureSummary: {
        sectionCount: descriptors.sections.length,
        chunkCount: descriptors.chunks.length,
      },
      updatedAt: ingestedAt,
      ...(input.applicability === undefined
        ? {}
        : { applicability: input.applicability }),
      ...(input.verification === undefined
        ? {}
        : { verification: input.verification }),
    };

    let commit: {
      readonly persisted: boolean;
      readonly changedSectionCount: number;
      readonly changedChunkCount: number;
    };
    let indexedChunks = 0;
    try {
      const result = await backend.documentStore.transaction(async (tx) => {
        const committed = await backend.documentStore.commitRevision(
          {
            domain: input.domain,
            document,
            content: normalizedContent,
            sections: descriptors.sections,
            chunks: descriptors.chunks,
            source: input.source,
            ...(input.applicability === undefined
              ? {}
              : { applicability: input.applicability }),
            ...(input.verification === undefined
              ? {}
              : { verification: input.verification }),
            fetchedAt: input.source.fetchedAt,
            ingestedAt,
            parserVersion: parsed.parserVersion,
          },
          tx,
        );
        const indexed = await backend.searchIndex.index(
          {
            providerId,
            document,
            chunks: descriptors.chunks,
          },
          tx,
        );
        await backend.snapshotStore.put({
          canonicalId: input.source.canonicalId,
          contentHash: parsed.contentHash,
          ...(input.source.sourceRevision === undefined
            ? {}
            : { sourceRevision: input.source.sourceRevision }),
          fetchedAt: input.source.fetchedAt,
          // Store the text the parser hashed (LF-normalized). Storing raw
          // CRLF text under this hash would make snapshot verification fail.
          content: normalizedContent,
        });
        return { committed, indexed };
      });
      commit = result.committed;
      indexedChunks = result.indexed.indexedChunkCount;
    } catch (error) {
      if (error instanceof DomainProviderError) {
        throw error;
      }
      throw new DomainProviderError(
        "storage_error",
        `knowledge document could not be persisted: ${errorMessage(error)}`,
        { retryable: true, cause: error },
      );
    }

    return {
      document,
      status: mode === "ingest" ? "created" : "updated",
      accepted: true,
      persisted: commit.persisted,
      indexed: indexedChunks > 0,
      sectionCount: descriptors.sections.length,
      chunkCount: descriptors.chunks.length,
      changedSectionCount: commit.changedSectionCount,
      changedChunkCount: commit.changedChunkCount,
      diagnostics: emptyDiagnostics(),
    };
  }

  function unchangedResult(
    current: KnowledgeDocumentRevisionRecord,
  ): KnowledgeIngestionResult {
    return {
      document: current.document,
      status: "unchanged",
      accepted: true,
      persisted: false,
      indexed: false,
      sectionCount: current.sections.length,
      chunkCount: current.chunks.length,
      changedSectionCount: 0,
      changedChunkCount: 0,
      diagnostics: emptyDiagnostics(),
    };
  }

  return provider;
}

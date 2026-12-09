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
} from "@ludensagent/cognitive-resources/contracts";
import type { ResourceDiagnostics } from "@ludensagent/cognitive-resources/contracts/types";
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
} from "@ludensagent/cognitive-resources/knowledge/contracts";
import {
  KnowledgeParseError,
  knowledgeDocumentKey,
  knowledgeDocumentRevision,
  knowledgeRevisionMetadataFingerprint,
  knowledgeSectionId,
  knowledgeChunkId,
} from "@ludensagent/cognitive-resources/knowledge/ingestion";
import type {
  KnowledgeChunkDescriptor,
  KnowledgeDocumentDescriptor,
  KnowledgeDomainDescriptor,
  KnowledgeIngestionProvider,
  KnowledgeIngestionResult,
  KnowledgeSectionDescriptor,
  KnowledgeSourceIdentity,
  ParsedKnowledgeDocument,
} from "@ludensagent/cognitive-resources/knowledge/ingestion";
import type {
  KnowledgeBackend,
  KnowledgeContentParser,
  KnowledgeDocumentListEntry,
  KnowledgeDocumentRevisionRecord,
  KnowledgeSourceSnapshot,
} from "@ludensagent/cognitive-resources/knowledge/ports";
import {
  createSqliteKnowledgeBackend,
} from "@ludensagent/cognitive-resources/knowledge/sqlite/backend";
import { createMarkdownContentParser } from "@ludensagent/cognitive-resources/knowledge/content-parser";
import { DEFAULT_KNOWLEDGE_PROVIDER_ID } from "@ludensagent/cognitive-resources/knowledge/sqlite/shared";
import {
  APPLICABILITY_KEYS,
  AUTHORITIES,
  VERIFICATIONS,
  errorMessage,
  externalSourceProvenance,
  isOneOf,
} from "@ludensagent/cognitive-resources/knowledge/validation";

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
   * The operation is derived and idempotent. Cancellation before COMMIT rolls
   * the removal transaction back (nothing removed); cancellation after the
   * backend and COMMIT finished may report `cancelled` although rows were
   * removed. `rebuildSearchIndex` is the safe recovery path either way.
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

function sameStringSets(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function domainMetadataChanged(
  persisted: KnowledgeDomainDescriptor | null,
  input: KnowledgeDomainDescriptor,
): boolean {
  if (persisted === null) {
    return true;
  }
  return (
    (input.title === undefined || input.title === persisted.title) === false ||
    (input.description === undefined ||
      input.description === persisted.description) === false ||
    input.authority !== persisted.authority ||
    (input.updatePolicy !== undefined &&
      input.updatePolicy !== persisted.updatePolicy) ||
    JSON.stringify(input.applicability ?? persisted.applicability ?? null) !==
      JSON.stringify(persisted.applicability ?? null) ||
    (input.sourceProviderIds !== undefined &&
      !sameStringSets(input.sourceProviderIds, persisted.sourceProviderIds))
  );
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
export interface KnowledgeProviderCompositionOptions {
  /** Already-created backend; the provider does not construct or register it. */
  readonly backend: KnowledgeBackend;
  /** Defaults to the Markdown parser adapter. */
  readonly parser?: KnowledgeContentParser;
  /** Must match `backend.providerId` when supplied. */
  readonly providerId?: string;
  /**
   * Who closes the backend. `provider` (default) closes it from
   * `provider.close()`; `caller` leaves it open for a shared owner.
   */
  readonly ownership?: "provider" | "caller";
}

/**
 * Composes domain behavior over an existing `KnowledgeBackend`. Use this when
 * a caller supplies its own backend or replaces SQLite; the SQLite factory is
 * only a convenience that constructs the default backend.
 */
export function createKnowledgeProvider(
  options: KnowledgeProviderCompositionOptions,
): SqliteKnowledgeProvider {
  return composeKnowledgeProvider(options).provider;
}

/** Preparation can run with an injected parser before the worker admits the SQLite transaction. */
export async function prepareKnowledgeIngestion(rawInput: unknown, rawContext: unknown, parser: KnowledgeContentParser) {
  const context = readContext(rawContext);
  throwIfAborted(context.signal);
  const input = parseIngestionInput(rawInput);
  if (!parser.supports(input.contentMediaType)) {
    throw invalidInput("contentMediaType", "the configured parser does not support this media type");
  }
  const content = input.content.replace(/\r\n?/g, "\n");
  let parsed: ParsedKnowledgeDocument;
  try {
    parsed = await parser.parse({
      content,
      mediaType: input.contentMediaType,
      ...(input.title === undefined ? {} : { title: input.title }),
    });
  } catch (error) {
    if (error instanceof KnowledgeParseError) throw invalidInput("content", error.message);
    throw error;
  }
  throwIfAborted(context.signal);
  return { input: { ...input, content }, parsed };
}

export function composeKnowledgeProvider(options: KnowledgeProviderCompositionOptions) {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.backend !== "object" ||
    options.backend === null
  ) {
    throw invalidInput("backend", "is required");
  }
  const parser = options.parser ?? createMarkdownContentParser();
  const backend = options.backend;
  if (
    typeof backend.providerId !== "string" ||
    backend.providerId.length === 0
  ) {
    throw invalidInput("backend.providerId", "must be a non-empty string");
  }
  const providerId = options.providerId ?? backend.providerId;
  nonEmptyString(providerId, "providerId");
  if (providerId !== backend.providerId) {
    throw invalidInput("providerId", "must match the backend providerId");
  }
  const ownership = options.ownership ?? "provider";
  if (ownership !== "provider" && ownership !== "caller") {
    throw invalidInput("ownership", "must be provider or caller");
  }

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
      throwIfAborted(context.signal);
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
      throwIfAborted(context.signal);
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
      throwIfAborted(context.signal);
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
      return persistParsed("ingest", await prepareKnowledgeIngestion(rawInput, rawContext, parser), rawContext);
    },

    async update(rawInput, rawContext): Promise<KnowledgeIngestionResult> {
      return persistParsed("update", await prepareKnowledgeIngestion(rawInput, rawContext, parser), rawContext);
    },

    async rebuildSearchIndex(rawContext): Promise<KnowledgeMaintenanceResult> {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      const result = await backend.documentStore.transaction(
        async (tx) => {
          const revisions =
            await backend.documentStore.listCurrentRevisions();
          return backend.searchIndex.rebuild(revisions, tx);
        },
        context.signal,
      );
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
      const snapshot = await backend.snapshotStore.get(
        canonicalId,
        contentHash,
      );
      throwIfAborted(context.signal);
      return snapshot;
    },

    async removeSearchIndexRefs(refs, rawContext) {
      const context = readContext(rawContext);
      throwIfAborted(context.signal);
      if (!Array.isArray(refs)) {
        throw invalidInput("refs", "must be an array");
      }
      const validated = refs.map((ref) => validateReadRef(ref, providerId));
      const result = await backend.documentStore.transaction(
        async (tx) => backend.searchIndex.remove(validated, tx),
        context.signal,
      );
      throwIfAborted(context.signal);
      return {
        removedChunks: result.removedChunkCount,
        diagnostics: emptyDiagnostics(),
      };
    },

    async health() {
      return backend.health();
    },

    async close() {
      if (ownership === "provider") {
        await backend.close();
      }
    },
  };

  async function persistParsed(
    mode: "ingest" | "update",
    { input, parsed }: Awaited<ReturnType<typeof prepareKnowledgeIngestion>>,
    context: KnowledgeCallContext,
  ): Promise<KnowledgeIngestionResult> {
    throwIfAborted(context.signal);

    const documentKey = knowledgeDocumentKey(input.source.canonicalId);
    const revisionMetadata = {
      title: parsed.title,
      source: input.source,
      ...(input.applicability === undefined
        ? {}
        : { applicability: input.applicability }),
      ...(input.verification === undefined
        ? {}
        : { verification: input.verification }),
    };
    const revision = knowledgeDocumentRevision(
      parsed.contentHash,
      parsed.parserVersion,
      revisionMetadata,
    );
    const revisionFingerprint =
      knowledgeRevisionMetadataFingerprint(revisionMetadata);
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

    type IngestOutcome =
      | {
          readonly kind: "unchanged";
          readonly current: KnowledgeDocumentRevisionRecord;
          readonly domainChanged: boolean;
        }
      | {
          readonly kind: "written";
          readonly committed: {
            readonly persisted: boolean;
            readonly changedSectionCount: number;
            readonly changedChunkCount: number;
          };
          readonly indexedChunks: number;
        };
    let outcome: IngestOutcome;
    try {
      outcome = await backend.documentStore.transaction(async (tx) => {
        // Existence, idempotency and domain-declaration checks run inside the
        // serialized transaction so concurrent identical imports cannot both
        // report `created`.
        const persistedDomain = await backend.documentStore.getDomain(
          input.domain.domainId,
        );
        const domainChanged = domainMetadataChanged(
          persistedDomain,
          input.domain,
        );
        const unchangedOutcome = async (
          current: KnowledgeDocumentRevisionRecord,
        ) => {
          if (domainChanged) {
            await backend.documentStore.upsertDomain(input.domain, tx);
          }
          return { kind: "unchanged" as const, current, domainChanged };
        };
        // An explicit declaration replaces the stored set; omitting it keeps
        // the stored set, so omission can never bypass the constraint.
        const allowedSourceProviderIds =
          input.domain.sourceProviderIds ??
          persistedDomain?.sourceProviderIds;
        if (allowedSourceProviderIds !== undefined) {
          if (
            input.source.sourceProviderId === undefined ||
            !allowedSourceProviderIds.includes(
              input.source.sourceProviderId,
            )
          ) {
            throw invalidInput(
              "source.sourceProviderId",
              "is required and must be in the domain's declared source set",
            );
          }
        }
        const existing = await backend.documentStore.findCanonicalSource(
          input.source.canonicalId,
        );
        const current =
          existing === null
            ? null
            : await backend.documentStore.getCurrentRevision(
                existing.documentKey,
              );
        // Legacy v1 revisions use the old content-only ID. Compare content
        // and metadata rather than the ID so they stay idempotent after
        // migration; the old ref remains readable.
        const sameContentAndMetadata =
          current !== null &&
          current.document.contentHash === parsed.contentHash &&
          current.document.parserVersion === parsed.parserVersion &&
          knowledgeRevisionMetadataFingerprint({
            title: current.document.title,
            source: current.source,
            ...(current.applicability === undefined
              ? {}
              : { applicability: current.applicability }),
            ...(current.verification === undefined
              ? {}
              : { verification: current.verification }),
          }) === revisionFingerprint;
        if (
          existing !== null &&
          existing.domainId !== input.domain.domainId
        ) {
          throw invalidInput(
            "domain.domainId",
            "source already belongs to a different domain",
          );
        }
        if (mode === "ingest" && existing !== null) {
          if (sameContentAndMetadata) {
            return unchangedOutcome(current);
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
        if (mode === "update" && sameContentAndMetadata) {
          // Domain metadata is updated independently of the document
          // revision: no new revision/FTS rebuild, but no silent drop either.
          return unchangedOutcome(current);
        }

        const committed = await backend.documentStore.commitRevision(
          {
            domain: input.domain,
            document,
            content: input.content,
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
          content: input.content,
        });
        return {
          kind: "written",
          committed,
          indexedChunks: indexed.indexedChunkCount,
        };
      }, context.signal);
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

    if (outcome.kind === "unchanged") {
      return unchangedResult(outcome.current, outcome.domainChanged);
    }
    return {
      document,
      status: mode === "ingest" ? "created" : "updated",
      accepted: true,
      persisted: outcome.committed.persisted,
      indexed: outcome.indexedChunks > 0,
      sectionCount: descriptors.sections.length,
      chunkCount: descriptors.chunks.length,
      changedSectionCount: outcome.committed.changedSectionCount,
      changedChunkCount: outcome.committed.changedChunkCount,
      diagnostics: emptyDiagnostics(),
    };
  }

  function unchangedResult(
    current: KnowledgeDocumentRevisionRecord,
    domainChanged: boolean,
  ): KnowledgeIngestionResult {
    return {
      document: current.document,
      status: "unchanged",
      accepted: true,
      persisted: domainChanged,
      indexed: false,
      sectionCount: current.sections.length,
      chunkCount: current.chunks.length,
      changedSectionCount: 0,
      changedChunkCount: 0,
      diagnostics: emptyDiagnostics(),
    };
  }

  return { provider, persistParsed };
}

/**
 * Opens the default SQLite/FTS5 Knowledge backend and composes the provider.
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
  return createKnowledgeProvider({ backend, parser, providerId });
}


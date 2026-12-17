/**
 * P7 read-only resource providers over the existing P3 MemoryPort/KnowledgePort.
 *
 * The composition supplies an already-authorized P3 port that binds the
 * retrieval scope and actor. These adapters only expose explicit
 * Agent-initiated search/read through `resource__query`/`resource__read`; they
 * never write memory, change a P3 retrieval plan, or widen the bound scope.
 * The P3 ports remain in place for automatic retrieval.
 *
 * P3 returns globally encoded resource identities. The P7 receive boundary
 * namespaces provider-local ids itself, so this adapter unwraps P3 identities
 * to provider-local ids instead of nesting one encoded identity inside
 * another.
 */

import type {
  ContextEntry,
  ContextPortResult,
  ContextPortSearchRequest,
  DocumentReference,
  KnowledgePort,
  MemoryPort,
} from "@ludensagent/core/context/types.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  decodeMemoryDocumentId,
  mapDomainProviderError,
  memoryDocumentId,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type {
  KnowledgeProvider as CoreKnowledgeProvider,
  MemoryProvider as CoreMemoryProvider,
  ResourceCallContext,
  ResourceIssue,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
  ResourceSearchRequest,
} from "@ludensagent/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  encodeResourceIdentity,
  type ResourceIdentity,
} from "@ludensagent/core/extensions/validation.ts";

/**
 * Resource types the P3 knowledge exact-read port accepts. P7 `ResourceRef`
 * has no dedicated type field, so a document identity is carried as a typed
 * provider-local string (`document:<key>`, `chunk:<key>`, ...) and rebuilt on
 * read. Unsupported domain types stay distinct and are rejected instead of
 * silently rewritten as documents.
 */
const READABLE_DOCUMENT_TYPES = ["document", "section", "chunk"] as const;
type ReadableDocumentType = (typeof READABLE_DOCUMENT_TYPES)[number];

function isReadableDocumentType(value: string): value is ReadableDocumentType {
  return (READABLE_DOCUMENT_TYPES as readonly string[]).includes(value);
}

function localDocumentId(resourceType: string, key: string): string {
  return `${resourceType}:${key}`;
}

export interface MemoryResourceProviderOptions {
  /** Stable domain provider identity; never derived from a tool payload. */
  readonly providerId: string;

  /** Domain implementation version, when the composition knows it. */
  readonly version?: string;

  /** Already-selected, authorized P3 port. The adapter never registers one. */
  readonly port: MemoryPort;
}

export interface KnowledgeResourceProviderOptions {
  /** Stable domain provider identity; never derived from a tool payload. */
  readonly providerId: string;

  /** Domain implementation version, when the composition knows it. */
  readonly version?: string;

  /** Already-selected, authorized P3 port. The adapter never registers one. */
  readonly port: KnowledgePort & Required<Pick<KnowledgePort, "read">>;
}

/**
 * Unwraps any P3 identity owned by this provider. Document identities keep
 * their resource type in the local form; entry identities only need their key
 * because the P7 boundary re-encodes the entry kind itself. A decodable
 * identity from another provider or of another kind is an invalid provider
 * result: forwarding it would nest one encoded identity inside another.
 */
function unwrapIdentity(value: string, providerId: string): string {
  const decoded = decodeResourceIdentity(value);
  if (decoded === null) {
    return value;
  }
  if (decoded.providerId !== providerId) {
    throw new ExtensionError(
      "provider_invalid_result",
      "provider returned an identity owned by another provider",
    );
  }
  if (decoded.kind === "document") {
    return localDocumentId(decoded.resourceType ?? "document", decoded.key);
  }
  if (decoded.kind === "entry") {
    return decoded.key;
  }
  throw new ExtensionError(
    "provider_invalid_result",
    "provider returned a reference where an entry or document identity is required",
  );
}

/**
 * Unwraps only P3 document identities. A decodable foreign or non-document
 * identity is rejected instead of being re-encoded as a document key.
 */
function unwrapDocumentIdentity(value: string, providerId: string): string {
  const decoded = decodeResourceIdentity(value);
  if (decoded === null) {
    return value;
  }
  if (decoded.providerId !== providerId) {
    throw new ExtensionError(
      "provider_invalid_result",
      "provider returned a document identity owned by another provider",
    );
  }
  if (decoded.kind !== "document") {
    throw new ExtensionError(
      "provider_invalid_result",
      "provider returned a non-document identity as a document reference",
    );
  }
  return localDocumentId(decoded.resourceType ?? "document", decoded.key);
}

function p7Freshness(entry: ContextEntry): ContextEntry["freshness"] {
  // P7 reserves "current" for directly observed world state. A retrieval
  // summary is at most recent even when the domain store declared the record
  // current at write time.
  return entry.freshness === "current" ? "recent" : entry.freshness;
}

/**
 * Memory entries name their P3 provider in `sourceId`, which is not a document
 * id, and their `references` are P3 reference identities, not documents. The
 * P7 receive boundary would encode both as documents the memory provider
 * cannot read, so memory results omit them; the original values remain in
 * metadata (`resourceRef.providerId` and `evidenceReferenceIds`).
 */
function mapEntry(
  entry: ContextEntry,
  providerId: string,
  exposeDocumentIdentities: boolean,
): ContextEntry {
  const { sourceId, references, ...rest } = entry;
  return {
    ...rest,
    id: unwrapIdentity(entry.id, providerId),
    ...(!exposeDocumentIdentities || sourceId === undefined
      ? {}
      : { sourceId: unwrapIdentity(sourceId, providerId) }),
    ...(!exposeDocumentIdentities
      ? references === undefined
        ? {}
        : {
            metadata: {
              ...entry.metadata,
              evidenceReferenceIds: [...references],
            },
          }
      : references === undefined
        ? {}
        : {
            references: references.map((reference) =>
              unwrapDocumentIdentity(reference, providerId),
            ),
          }),
    freshness: p7Freshness(entry),
  };
}

function mapReference(
  reference: DocumentReference,
  providerId: string,
): DocumentReference {
  const documentId = unwrapDocumentIdentity(
    reference.documentId,
    providerId,
  );
  return { ...reference, id: documentId, documentId };
}

function diagnosticIssues(
  providerId: string,
  diagnostics: ContextPortResult["diagnostics"],
): ResourceIssue[] {
  const describeId = (id: string): string =>
    id.length > 200 ? `${id.slice(0, 200)}…` : id;
  // P3 sub-provider ids may not belong to this P7 view, so every issue is
  // attributed to the calling provider and keeps the original id in the
  // bounded message.
  const issues: ResourceIssue[] = (diagnostics?.issues ?? []).map(
    (issue) => ({
      providerId,
      code: issue.code,
      retryable: issue.retryable,
      message:
        issue.providerId === providerId
          ? issue.message
          : `reported by ${describeId(issue.providerId)}: ${issue.message}`,
    }),
  );
  const reported = new Set(
    (diagnostics?.issues ?? []).map((issue) => issue.providerId),
  );
  for (const failedId of diagnostics?.failedProviderIds ?? []) {
    if (!reported.has(failedId)) {
      issues.push({
        providerId,
        code: "provider_failed",
        retryable: true,
        message: `the context retrieval backend reported provider ${describeId(failedId)} as failed`,
      });
    }
  }
  for (const skippedId of diagnostics?.notQueriedProviderIds ?? []) {
    if (!reported.has(skippedId)) {
      issues.push({
        providerId,
        code: "provider_not_queried",
        retryable: false,
        message: `the context retrieval backend did not query provider ${describeId(skippedId)}`,
      });
    }
  }
  if (diagnostics?.nextCursor !== undefined) {
    issues.push({
      providerId,
      code: "cursor_not_supported",
      retryable: false,
      message:
        "the backend returned a continuation cursor this read-only provider cannot serve; narrow the query instead of assuming the page is complete",
    });
  }
  return issues;
}

function queryResultFromPort(
  providerId: string,
  result: ContextPortResult,
  exposeDocumentIdentities: boolean,
): ResourceQueryResult {
  const diagnostics = result.diagnostics;
  return {
    entries: result.entries.map((entry) =>
      mapEntry(entry, providerId, exposeDocumentIdentities),
    ),
    references: result.references.map((reference) =>
      mapReference(reference, providerId),
    ),
    completeness: diagnostics?.completeness ?? "complete",
    issues: diagnosticIssues(providerId, diagnostics),
    truncated:
      (diagnostics?.truncated ?? false) ||
      diagnostics?.nextCursor !== undefined,
    // The P3 port accepts no cursor, so a nextCursor could not be honored.
  };
}

function throwIfCancelled(call: ResourceCallContext): void {
  if (call.signal.aborted) {
    throw new ExtensionError("cancelled", "resource call was cancelled");
  }
}

function portSearchRequest(
  request: ResourceSearchRequest,
  call: ResourceCallContext,
): ContextPortSearchRequest {
  const limit =
    request.limit === undefined
      ? undefined
      : Math.min(request.limit, call.limits.maxItems);
  return {
    query: request.query,
    ...(limit === undefined ? {} : { limit }),
    ...(request.hints === undefined
      ? {}
      : { hints: [...request.hints] }),
    signal: call.signal,
  };
}

async function searchPort(
  port: MemoryPort | KnowledgePort,
  request: ResourceSearchRequest,
  call: ResourceCallContext,
  providerId: string,
  exposeDocumentSource: boolean,
): Promise<ResourceQueryResult> {
  throwIfCancelled(call);
  if (request.cursor !== undefined) {
    throw new ExtensionError(
      "unsupported_operation",
      "this read-only provider serves single pages and cannot follow a cursor",
    );
  }
  let result: ContextPortResult;
  try {
    result = await port.search(portSearchRequest(request, call));
  } catch (error) {
    throw mapDomainProviderError(error, providerId);
  }
  throwIfCancelled(call);
  return queryResultFromPort(providerId, result, exposeDocumentSource);
}

export function createMemoryResourceProvider(
  options: MemoryResourceProviderOptions,
): CoreMemoryProvider {
  const providerId = options.providerId;
  const portRead = options.port.read?.bind(options.port);
  const attachReadRef = (entry: ContextEntry): ContextEntry => {
    const rawRef = entry.metadata?.resourceRef;
    if (
      typeof rawRef !== "object" ||
      rawRef === null ||
      (rawRef as { readonly resourceType?: unknown }).resourceType !== "memory"
    ) {
      return entry;
    }
    const ref = rawRef as {
      readonly resourceId?: unknown;
      readonly revision?: unknown;
      readonly contentHash?: unknown;
    };
    if (typeof ref.resourceId !== "string" || ref.resourceId.length === 0) {
      return entry;
    }
    return {
      ...entry,
      metadata: {
        ...entry.metadata,
        memoryReadRef: {
          providerId,
          documentId: memoryDocumentId(ref.resourceId),
          ...(typeof ref.revision === "string" && ref.revision.length > 0
            ? { version: ref.revision }
            : {}),
          ...(typeof ref.contentHash === "string" && ref.contentHash.length > 0
            ? { contentHash: ref.contentHash }
            : {}),
        },
      },
    };
  };

  return {
    id: providerId,
    kind: "memory",
    scope: "general",
    ...(options.version === undefined ? {} : { version: options.version }),

    search: async (request, call) => {
      const res = await searchPort(
        options.port,
        request,
        call,
        providerId,
        false,
      );
      return portRead === undefined
        ? res
        : { ...res, entries: res.entries.map(attachReadRef) };
    },

    ...(portRead === undefined
      ? {}
      : {
          async read(
            request: ResourceReadRequest,
            call: ResourceCallContext,
          ): Promise<ResourceReadResult | null> {
            if (request.ref.providerId !== providerId) {
              throw new ExtensionError(
                "binding_mismatch",
                "memory read ref belongs to a different provider",
              );
            }
            if (request.cursor !== undefined) {
              throw new ExtensionError(
                "unsupported_operation",
                "this read-only provider serves single reads and cannot follow a cursor",
              );
            }
            if (request.ref.section !== undefined) {
              throw new ExtensionError(
                "unsupported_operation",
                "memory read does not support document sections; omit ref.section to read the full memory entry",
              );
            }
            if (request.mode !== "exact") {
              throw new ExtensionError(
                "unsupported_operation",
                "memory read supports exact mode only",
              );
            }
            if (
              request.ref.version === undefined &&
              request.ref.contentHash === undefined
            ) {
              throw new ExtensionError(
                "invalid_input",
                "exact memory read requires a version or contentHash anchor",
              );
            }
            throwIfCancelled(call);
            const resourceId = decodeMemoryDocumentId(request.ref.documentId);
            if (resourceId === null) {
              throw new ExtensionError(
                "invalid_input",
                "memory read requires a memory document identity",
              );
            }
            const documentId = encodeResourceIdentity({
              kind: "document",
              providerId,
              key: resourceId,
              ...(request.ref.version === undefined
                ? {}
                : { version: request.ref.version }),
              ...(request.ref.contentHash === undefined
                ? {}
                : { contentHash: request.ref.contentHash }),
              resourceType: "memory",
            });
            let entry: ContextEntry | null;
            try {
              entry = await portRead(documentId, call.signal);
            } catch (error) {
              throw mapDomainProviderError(error, providerId);
            }
            throwIfCancelled(call);
            if (entry === null) {
              return null;
            }
            const mapped = attachReadRef(mapEntry(entry, providerId, false));
            if (mapped.id !== resourceId) {
              throw new ExtensionError(
                "provider_invalid_result",
                "memory provider returned a different record",
              );
            }
            const servedVersion = mapped.sourceVersion ?? request.ref.version;
            return {
              ref: {
                providerId,
                documentId: request.ref.documentId,
                ...(servedVersion === undefined
                  ? {}
                  : { version: servedVersion }),
                ...(mapped.contentHash === undefined
                  ? {}
                  : { contentHash: mapped.contentHash }),
              },
              entry: mapped,
              references: [],
              truncated: false,
            };
          },
        }),
  };
}

/**
 * Local ids emitted by this adapter are typed (`document:<key>`, ...). A bare
 * key remains a document; only the P3 knowledge type names are treated as
 * prefixes so keys such as `sha256:abc` are not misread.
 */
const LOCAL_TYPE_PREFIXES = [
  ...READABLE_DOCUMENT_TYPES,
  "domain",
] as const;

function parseLocalDocumentId(documentId: string): {
  readonly resourceType: string;
  readonly key: string;
} {
  const separator = documentId.indexOf(":");
  if (separator > 0 && separator < documentId.length - 1) {
    const candidate = documentId.slice(0, separator);
    if ((LOCAL_TYPE_PREFIXES as readonly string[]).includes(candidate)) {
      return {
        resourceType: candidate,
        key: documentId.slice(separator + 1),
      };
    }
  }
  return { resourceType: "document", key: documentId };
}

function assertReadableDocumentType(
  resourceType: string,
): ReadableDocumentType {
  if (!isReadableDocumentType(resourceType)) {
    throw new ExtensionError(
      "invalid_input",
      "knowledge read supports document, section or chunk",
    );
  }
  return resourceType;
}

/**
 * Accepts either a typed provider-local document id or the canonical identity
 * the query response exposes. An encoded identity from another provider or of
 * another kind is rejected instead of being nested into a new identity.
 *
 * A decoded `resourceType` is authoritative: a document key such as
 * `chunk:intro` is not reclassified by looking at its text. Only canonical
 * identities without a resource type (the P7 receive boundary omits it) fall
 * back to the typed local form.
 */
function resolveReadDocument(
  value: string,
  providerId: string,
): { readonly resourceType: ReadableDocumentType; readonly key: string } {
  const decoded = decodeResourceIdentity(value);
  if (decoded === null) {
    const local = parseLocalDocumentId(value);
    return {
      resourceType: assertReadableDocumentType(local.resourceType),
      key: local.key,
    };
  }
  if (decoded.providerId !== providerId) {
    throw new ExtensionError(
      "binding_mismatch",
      "knowledge read document belongs to a different provider",
    );
  }
  if (decoded.kind !== "document") {
    throw new ExtensionError(
      "invalid_input",
      "knowledge read requires a document identity",
    );
  }
  if (decoded.resourceType !== undefined) {
    return {
      resourceType: assertReadableDocumentType(decoded.resourceType),
      key: decoded.key,
    };
  }
  const local = parseLocalDocumentId(decoded.key);
  return {
    resourceType: assertReadableDocumentType(local.resourceType),
    key: local.key,
  };
}

export function createKnowledgeResourceProvider(
  options: KnowledgeResourceProviderOptions,
): CoreKnowledgeProvider {
  const providerId = options.providerId;

  return {
    id: providerId,
    kind: "knowledge",
    scope: "general",
    ...(options.version === undefined ? {} : { version: options.version }),

    search: (request, call) =>
      searchPort(options.port, request, call, providerId, true),

    async read(
      request: ResourceReadRequest,
      call: ResourceCallContext,
    ): Promise<ResourceReadResult | null> {
      if (request.ref.providerId !== providerId) {
        throw new ExtensionError(
          "binding_mismatch",
          "knowledge read ref belongs to a different provider",
        );
      }
      if (request.cursor !== undefined) {
        throw new ExtensionError(
          "unsupported_operation",
          "this read-only provider serves single reads and cannot follow a cursor",
        );
      }
      if (request.ref.section !== undefined) {
        throw new ExtensionError(
          "unsupported_operation",
          "knowledge read does not support document sections; omit ref.section to read the full document",
        );
      }
      // The P3 exact-read port cannot resolve "latest"; serving an anchored
      // latest as exact would silently narrow the caller's request.
      if (request.mode !== "exact") {
        throw new ExtensionError(
          "unsupported_operation",
          "knowledge read supports exact mode only",
        );
      }
      // An unanchored read would silently resolve the latest content, which
      // the P3 exact-read port deliberately rejects.
      if (
        request.ref.version === undefined &&
        request.ref.contentHash === undefined
      ) {
        throw new ExtensionError(
          "invalid_input",
          "exact knowledge read requires a version or contentHash anchor",
        );
      }
      throwIfCancelled(call);
      const local = resolveReadDocument(request.ref.documentId, providerId);
      const localDocument = localDocumentId(local.resourceType, local.key);
      const documentId = encodeResourceIdentity({
        kind: "document",
        providerId,
        key: local.key,
        ...(request.ref.version === undefined
          ? {}
          : { version: request.ref.version }),
        ...(request.ref.contentHash === undefined
          ? {}
          : { contentHash: request.ref.contentHash }),
        resourceType: local.resourceType,
      });
      let entry: ContextEntry | null;
      try {
        entry = await options.port.read(documentId);
      } catch (error) {
        throw mapDomainProviderError(error, providerId);
      }
      throwIfCancelled(call);
      if (entry === null) {
        return null;
      }
      const mapped = mapEntry(entry, providerId, true);
      if (mapped.id !== localDocument) {
        throw new ExtensionError(
          "provider_invalid_result",
          "knowledge provider returned a different document",
        );
      }
      // Echo the caller's document identity so the P7 read boundary can
      // confirm the provider served the requested document. A P3 exact read
      // verifies the content hash but may omit the revision label; in that
      // case the accepted request's revision is the best available evidence,
      // and omitting it would falsely report a version change at the P7
      // boundary.
      const servedVersion = mapped.sourceVersion ?? request.ref.version;
      return {
        ref: {
          providerId,
          documentId: request.ref.documentId,
          ...(servedVersion === undefined
            ? {}
            : { version: servedVersion }),
          ...(mapped.contentHash === undefined
            ? {}
            : { contentHash: mapped.contentHash }),
        },
        entry: mapped,
        references: [],
        truncated: false,
      };
    },
  };
}

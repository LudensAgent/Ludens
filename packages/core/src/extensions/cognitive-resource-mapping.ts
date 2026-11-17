/**
 * Shared projections from L5 domain results to existing P3 ContextEntry and
 * DocumentReference shapes. This module owns no store, provider registry,
 * retrieval policy, or Active Context selection.
 */

import type {
  ContextEntry,
  ContextFreshness,
  ContextPortResult,
  ContextProvenance,
  ContextRetrievalDiagnostics,
  DocumentReference,
} from "@ludens/core/context/types.ts";
import {
  ExtensionError,
  type ExtensionErrorCode,
} from "@ludens/core/extensions/errors.ts";
import { encodeResourceIdentity } from "@ludens/core/extensions/validation.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import {
  isDomainProviderError,
  parseResourceRef,
  type DomainProviderErrorCode,
  type EvidenceRef,
  type Freshness,
  type Provenance,
  type ProvenanceKind,
  type ResourceDiagnostics,
  type ResourceRef,
} from "@ludens/cognitive-resources/contracts";
import type {
  KnowledgeAnchoredRef,
  KnowledgeResourceType,
} from "@ludens/cognitive-resources/knowledge";
import type { MemoryRecordSummary } from "@ludens/cognitive-resources/memory";

const DOMAIN_ERROR_TO_EXTENSION: Readonly<
  Record<DomainProviderErrorCode, ExtensionErrorCode>
> = {
  invalid_input: "invalid_input",
  not_found: "resource_not_found",
  permission_denied: "resource_access_denied",
  provider_unavailable: "provider_unavailable",
  provider_degraded: "provider_unavailable",
  timeout: "provider_timeout",
  cancelled: "cancelled",
  storage_error: "provider_unavailable",
  source_unavailable: "provider_unavailable",
  stale_reference: "stale_resource_view",
  unsupported_operation: "unsupported_operation",
};

/**
 * Projects a domain provider failure into the existing Core error channel.
 * The original code/retryability stay in `details`; non-domain thrown values
 * are returned unchanged so adapter bugs are not mislabelled as provider
 * failures.
 */
export function mapDomainProviderError(
  error: unknown,
  providerId: string,
): unknown {
  if (!isDomainProviderError(error)) {
    return error;
  }
  return new ExtensionError(
    DOMAIN_ERROR_TO_EXTENSION[error.code],
    error.message,
    {
      cause: error,
      details: {
        ...(error.details ?? {}),
        providerId,
        domainErrorCode: error.code,
        retryable: error.retryable,
      },
    },
  );
}

function assertResourceRefShape(
  ref: unknown,
  label: string,
): ResourceRef {
  try {
    return parseResourceRef(ref);
  } catch (error) {
    throw new ExtensionError(
      "provider_invalid_result",
      `provider returned an invalid ${label}: ${errorMessage(error)}`,
    );
  }
}

/**
 * Validates a provider-returned ref at the adapter boundary. A malformed or
 * foreign ref is a provider result failure, not caller input.
 */
export function assertProviderResourceRef(
  ref: unknown,
  providerId: string,
): ResourceRef {
  const parsed = assertResourceRefShape(ref, "resource reference");
  if (parsed.providerId !== providerId) {
    throw new ExtensionError(
      "provider_invalid_result",
      "provider returned a resource reference owned by another provider",
    );
  }
  return parsed;
}

function toContextProvenance(
  kind: ProvenanceKind,
  hasEvidence: boolean,
): ContextProvenance {
  if (kind === "structured_extraction") {
    return hasEvidence ? "extracted" : "inferred";
  }
  if (kind === "model_inference" || kind === "system_generated") {
    return "inferred";
  }
  return "source";
}

function toContextFreshness(
  freshness: Freshness | undefined,
): ContextFreshness {
  if (freshness === undefined) {
    return "unknown";
  }
  if (freshness.status === "current" || freshness.status === "recent") {
    return freshness.status;
  }
  if (freshness.status === "historical") {
    return "historical";
  }
  // P3 has no `stale`; stale must never project as current.
  return "unknown";
}

// Omit diagnostics only when they carry no evidence: complete, not truncated,
// no failed/not-queried providers, issues, or cursor. This mirrors P7
// `context-router`'s intent while keeping L5's explicit provider-id arrays.
function needsDiagnostics(diagnostics: ResourceDiagnostics): boolean {
  return (
    diagnostics.completeness === "partial" ||
    diagnostics.truncated ||
    diagnostics.failedProviderIds.length > 0 ||
    diagnostics.notQueriedProviderIds.length > 0 ||
    diagnostics.issues.length > 0 ||
    diagnostics.nextCursor !== undefined
  );
}

function toContextDiagnostics(
  diagnostics: ResourceDiagnostics,
): ContextRetrievalDiagnostics {
  return {
    completeness: diagnostics.completeness,
    failedProviderIds: [...diagnostics.failedProviderIds],
    notQueriedProviderIds: [...diagnostics.notQueriedProviderIds],
    truncated: diagnostics.truncated,
    issues: diagnostics.issues.map((issue) => ({
      providerId: issue.providerId,
      code: issue.code,
      retryable: issue.retryable,
      message: issue.message,
    })),
    ...(diagnostics.nextCursor === undefined
      ? {}
      : { nextCursor: diagnostics.nextCursor }),
  };
}

function encodeRefIdentity(
  ref: ResourceRef,
  kind: "entry" | "document" | "reference",
): string {
  return encodeResourceIdentity({
    kind,
    providerId: ref.providerId,
    key: ref.resourceId,
    ...(ref.revision === undefined ? {} : { version: ref.revision }),
    ...(ref.contentHash === undefined ? {} : { contentHash: ref.contentHash }),
    resourceType: ref.resourceType,
  });
}

function evidenceReferenceIds(
  evidenceRefs: readonly EvidenceRef[],
): string[] {
  return evidenceRefs.map((evidence) =>
    encodeRefIdentity(
      assertResourceRefShape(evidence.source, "evidence reference"),
      "reference",
    ),
  );
}

export function memoryEntryFromDomain(
  item: MemoryRecordSummary,
): ContextEntry {
  const references = evidenceReferenceIds(item.evidenceRefs);
  return {
    id: encodeRefIdentity(item.ref, "entry"),
    type: "memory",
    source: "memory",
    // P3 memory entries name their provider; knowledge entries name a document.
    sourceId: item.ref.providerId,
    ...(item.ref.revision === undefined
      ? {}
      : { sourceVersion: item.ref.revision }),
    title: item.category,
    content: item.summary,
    createdAt: item.occurredAt,
    ...(item.ref.contentHash === undefined
      ? {}
      : { contentHash: item.ref.contentHash }),
    provenance: toContextProvenance(
      item.provenance.kind,
      references.length > 0,
    ),
    freshness: toContextFreshness(item.freshness),
    ...(references.length === 0 ? {} : { references }),
    metadata: {
      resourceRef: item.ref,
      kind: item.kind,
      claim: item.claim,
      category: item.category,
      occurredAt: item.occurredAt,
      recordedAt: item.recordedAt,
      provenance: item.provenance,
      ...(item.freshness === undefined ? {} : { freshness: item.freshness }),
      ...(item.confidence === undefined
        ? {}
        : { confidence: item.confidence }),
      ...(item.relevance === undefined ? {} : { relevance: item.relevance }),
      ...(item.contentMediaType === undefined
        ? {}
        : { contentMediaType: item.contentMediaType }),
      ...(item.applicability === undefined
        ? {}
        : { applicability: item.applicability }),
    },
  };
}

export type ContentKnowledgeResourceType = Exclude<
  KnowledgeResourceType,
  "domain"
>;

export type AnchoredKnowledgeRef = KnowledgeAnchoredRef & {
  readonly resourceType: ContentKnowledgeResourceType;
};

export function knowledgeProjectionFromDomain(input: {
  readonly ref: AnchoredKnowledgeRef;
  readonly title: string;
  readonly content: string;
  readonly provenance: Provenance;
  readonly freshness?: Freshness;
  readonly metadata: Readonly<Record<string, unknown>>;
}): {
  readonly entry: ContextEntry;
  readonly reference: DocumentReference;
} {
  const documentId = encodeRefIdentity(input.ref, "document");
  const reference: DocumentReference = {
    id: documentId,
    source: "knowledge",
    documentId,
    ...(input.ref.revision === undefined
      ? {}
      : { version: input.ref.revision }),
    contentHash: input.ref.contentHash,
    summary: input.title,
  };
  const entry: ContextEntry = {
    id: documentId,
    type: "knowledge",
    source: "knowledge",
    // P3 knowledge entries name their encoded document identity.
    sourceId: documentId,
    ...(input.ref.revision === undefined
      ? {}
      : { sourceVersion: input.ref.revision }),
    title: input.title,
    content: input.content,
    createdAt: input.provenance.recordedAt,
    contentHash: input.ref.contentHash,
    provenance: toContextProvenance(
      input.provenance.kind,
      input.provenance.sourceRef !== undefined ||
        input.provenance.sourceId !== undefined,
    ),
    freshness: toContextFreshness(input.freshness),
    references: [documentId],
    metadata: {
      ...input.metadata,
      resourceRef: input.ref,
      provenance: input.provenance,
    },
  };
  return { entry, reference };
}

export function contextResultFromDomain(input: {
  readonly entries: readonly ContextEntry[];
  readonly references: readonly DocumentReference[];
  readonly diagnostics: ResourceDiagnostics;
}): ContextPortResult {
  return {
    entries: [...input.entries],
    references: [...input.references],
    ...(needsDiagnostics(input.diagnostics)
      ? { diagnostics: toContextDiagnostics(input.diagnostics) }
      : {}),
  };
}

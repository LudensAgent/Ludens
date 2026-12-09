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
} from "@ludensagent/core/context/types.ts";
import {
  ExtensionError,
  type ExtensionErrorCode,
} from "@ludensagent/core/extensions/errors.ts";
import { encodeResourceIdentity } from "@ludensagent/core/extensions/validation.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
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
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  KnowledgeAnchoredRef,
  KnowledgeResourceType,
} from "@ludensagent/cognitive-resources/knowledge";
import type { MemoryRecordSummary } from "@ludensagent/cognitive-resources/memory";
import {
  latestAssertionTime,
  normalizeWorldFactScope,
  worldSubjectId,
  worldPropertyKeyText,
  type WorldFactOrigin,
  type WorldFactScope,
  type WorldIdentity,
  type WorldKnowledgeState,
  type WorldPropertyValue,
  type WorldStateItem,
} from "@ludensagent/cognitive-resources/world";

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

const MEMORY_DOCUMENT_PREFIX = "memory:";

export function memoryDocumentId(resourceId: string): string {
  return `${MEMORY_DOCUMENT_PREFIX}${resourceId}`;
}

export function decodeMemoryDocumentId(documentId: string): string | null {
  if (!documentId.startsWith(MEMORY_DOCUMENT_PREFIX)) {
    return null;
  }
  const resourceId = documentId.slice(MEMORY_DOCUMENT_PREFIX.length);
  return resourceId.length > 0 ? resourceId : null;
}

export function memoryEntryFromDomain(
  item: MemoryRecordSummary,
): ContextEntry {
  const references = evidenceReferenceIds(item.evidenceRefs);
  const validUntil =
    item.freshness?.status === "current" || item.freshness?.status === "recent"
      ? item.freshness.validUntil
      : undefined;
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
    ...(validUntil === undefined ? {} : { expiresAt: validUntil }),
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

const MAX_WORLD_TITLE_CHARS = 200;
const MAX_WORLD_SUMMARY_CHARS = 1_200;
const MAX_WORLD_JSON_RENDER_CHARS = 640;
const MAX_WORLD_EVIDENCE_REFS = 16;

function boundedWorldText(text: string, maxChars: number): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Trusted composition helper: the adapter scope must be a World fact scope,
 * and a world scope must name the same world as the provider binding. It is
 * never derived from a model/tool payload.
 */
export function worldFactScopeForAdapter(
  scope: ResourceScope,
  world: WorldIdentity,
): WorldFactScope {
  let factScope: WorldFactScope;
  try {
    factScope = normalizeWorldFactScope(scope);
  } catch {
    throw new ExtensionError(
      "invalid_input",
      "world state adapter requires a world, agent or session scope",
    );
  }
  if (factScope.type === "world" && factScope.worldId !== world.worldId) {
    throw new ExtensionError(
      "invalid_input",
      "world state adapter scope does not match the bound world",
    );
  }
  return factScope;
}

function worldValueText(value: WorldPropertyValue): string {
  if (value.type === "null") {
    return "null";
  }
  if (value.type === "boolean") {
    return value.value ? "true" : "false";
  }
  if (value.type === "number") {
    return value.unit === undefined
      ? String(value.value)
      : `${value.value} ${value.unit}`;
  }
  if (value.type === "string") {
    return value.value;
  }
  if (value.type === "enum") {
    return value.namespace === undefined
      ? value.value
      : `${value.value} (${value.namespace})`;
  }
  if (value.type === "reference") {
    return `reference ${value.value.resourceId}`;
  }
  // A structured value is a fact, not a secret. Render its bounded JSON inline
  // when it is small enough; otherwise keep the schema id so a large payload
  // is read exactly through its resource reference.
  const compact = JSON.stringify(value.value);
  return compact !== undefined && compact.length <= MAX_WORLD_JSON_RENDER_CHARS
    ? `json ${value.schemaId} ${compact}`
    : `json ${value.schemaId}`;
}

function worldStateSummary(
  state: WorldKnowledgeState<WorldPropertyValue>,
): string {
  if (state.status === "known") {
    return worldValueText(state.value);
  }
  if (state.status === "unknown") {
    return state.reason === undefined
      ? "unknown"
      : `unknown (${state.reason})`;
  }
  if (state.status === "stale") {
    return `stale; last known ${worldValueText(state.lastKnown)}`;
  }
  if (state.status === "conflict") {
    return `conflict among ${state.assertions.length} assertions`;
  }
  return `unavailable: ${state.reason}`;
}

function worldStateOrigin(
  state: WorldKnowledgeState<WorldPropertyValue>,
): WorldFactOrigin | undefined {
  if (state.status === "known" || state.status === "stale") {
    return state.origin;
  }
  if (state.status === "conflict") {
    const origins = new Set(state.assertions.map((item) => item.origin));
    // A mixed-origin conflict must not claim one source.
    return origins.size === 1 ? [...origins][0] : undefined;
  }
  return undefined;
}

function worldStateEvidenceRefs(
  state: WorldKnowledgeState<WorldPropertyValue>,
): readonly EvidenceRef[] {
  if (state.status === "known") {
    return state.evidenceRefs;
  }
  if (state.status === "stale") {
    return state.evidenceRefs ?? [];
  }
  if (state.status === "conflict") {
    return state.assertions
      .flatMap((assertion) => assertion.evidenceRefs)
      .slice(0, MAX_WORLD_EVIDENCE_REFS);
  }
  return [];
}

function worldOriginProvenance(
  origin: WorldFactOrigin,
  hasEvidence: boolean,
): ContextProvenance {
  if (origin === "derived") {
    return hasEvidence ? "extracted" : "inferred";
  }
  if (origin === "inferred") {
    return "inferred";
  }
  return "source";
}

function worldStateMetadata(
  item: WorldStateItem,
  origin: WorldFactOrigin | undefined,
): Record<string, unknown> {
  const state = item.state;
  return {
    resourceRef: item.ref,
    subject: item.subject,
    property: item.property,
    stateStatus: state.status,
    ...(origin === undefined ? {} : { origin }),
    ...(state.status === "known"
      ? {
          confidence: state.confidence,
          freshness: state.freshness,
        }
      : {}),
    ...(state.status === "unknown" && state.lastKnown !== undefined
      ? { lastKnown: state.lastKnown }
      : {}),
    ...(state.status === "unknown" && state.reason !== undefined
      ? { reason: state.reason }
      : {}),
    ...(state.status === "stale"
      ? {
          lastKnown: state.lastKnown,
          ...(state.lastVerifiedAt === undefined
            ? {}
            : { lastVerifiedAt: state.lastVerifiedAt }),
          ...(state.reason === undefined ? {} : { reason: state.reason }),
        }
      : {}),
    ...(state.status === "conflict"
      ? { assertionCount: state.assertions.length }
      : {}),
    ...(state.status === "unavailable"
      ? {
          reason: state.reason,
          ...(state.lastKnown === undefined
            ? {}
            : { lastKnown: state.lastKnown }),
        }
      : {}),
  };
}

/**
 * Facts verified before the most recent offline interval cannot be proven to
 * have stayed true while the Agent was not observing. The domain state is
 * preserved by projecting a stale view: a fact is never deleted, and the last
 * verified time stays explicit.
 */
export function worldStateWithOfflineFreshness(
  item: WorldStateItem,
  offlineSince: number | undefined,
): WorldStateItem {
  if (offlineSince === undefined || item.state.status !== "known") {
    return item;
  }
  const state = item.state;
  // The last assertion carries the observation time; a projected state with
  // no assertion still states its own verification time.
  const verifiedAt =
    latestAssertionTime(state) ??
    (state.freshness.status === "current" ||
    state.freshness.status === "recent"
      ? state.freshness.verifiedAt
      : state.freshness.status === "historical"
        ? state.freshness.recordedAt
        : state.freshness.status === "stale"
          ? state.freshness.lastVerifiedAt
          : undefined);
  if (verifiedAt === undefined || verifiedAt >= offlineSince) {
    return item;
  }
  return {
    ...item,
    state: {
      status: "stale",
      lastKnown: state.value,
      lastVerifiedAt: verifiedAt,
      reason: "offline_gap",
      origin: state.origin,
      evidenceRefs: state.evidenceRefs,
    },
  };
}

/**
 * Bounded P3/P7 projection of one world-state item. The exact `ref` stays in
 * metadata so the Agent can read the same record; content is a short summary,
 * never the full state, conflict assertions, or a copied world.
 */
export function worldStateEntryFromDomain(
  item: WorldStateItem,
  createdAt: number,
): ContextEntry {
  const state = item.state;
  const origin = worldStateOrigin(state);
  const evidenceRefs = worldStateEvidenceRefs(state);
  const references = evidenceReferenceIds(evidenceRefs);
  const subject = `${item.subject.kind} ${worldSubjectId(item.subject)}`;
  const property = worldPropertyKeyText(item.property);
  const title = boundedWorldText(
    `${subject} · ${property}`,
    MAX_WORLD_TITLE_CHARS,
  );
  const content = boundedWorldText(
    `${title}: ${worldStateSummary(state)}`,
    MAX_WORLD_SUMMARY_CHARS,
  );
  return {
    id: encodeRefIdentity(item.ref, "entry"),
    type: "state",
    source: "world",
    sourceId: item.ref.providerId,
    ...(item.ref.revision === undefined
      ? {}
      : { sourceVersion: item.ref.revision }),
    title,
    content,
    createdAt,
    ...(references.length === 0 ? {} : { references }),
    provenance:
      origin === undefined
        ? "inferred"
        : worldOriginProvenance(origin, evidenceRefs.length > 0),
    // P3 has no `stale`; a stale or unknown world fact must not look current.
    freshness:
      state.status === "known"
        ? toContextFreshness(state.freshness)
        : "unknown",
    metadata: worldStateMetadata(item, origin),
  };
}

/**
 * P3 KnowledgePort adapter over an authorized L5 KnowledgeProvider.
 *
 * Search projects provider-bounded snippets plus anchored document references.
 * Read decodes the existing resource identity, then performs an exact domain
 * read: a missing anchor is rejected rather than silently reading the latest
 * revision. `null` means not_found only.
 */

import type {
  ContextEntry,
  ContextPortResult,
  ContextPortSearchRequest,
  DocumentReference,
  KnowledgePort,
} from "@ludensagent/core/context/types.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  assertProviderResourceRef,
  contextResultFromDomain,
  knowledgeProjectionFromDomain,
  mapDomainProviderError,
  type AnchoredKnowledgeRef,
  type ContentKnowledgeResourceType,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import {
  decodeResourceIdentity,
  type ResourceIdentity,
} from "@ludensagent/core/extensions/validation.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import {
  KNOWLEDGE_RESOURCE_TYPES,
  type KnowledgeCallContext,
  type KnowledgeExactRef,
  type KnowledgeProvider,
  type KnowledgeReadResult,
  type KnowledgeResourceType,
  type KnowledgeSearchItem,
  type KnowledgeSearchResult,
} from "@ludensagent/cognitive-resources/knowledge";

const KNOWLEDGE_RESOURCE_TYPE_SET: ReadonlySet<string> = new Set(
  KNOWLEDGE_RESOURCE_TYPES,
);

type ContentKnowledgeExactRef = KnowledgeExactRef & {
  readonly resourceType: ContentKnowledgeResourceType;
};

export interface KnowledgeContextAdapterOptions {
  /** Already-selected, authorized provider. The adapter never registers one. */
  readonly provider: KnowledgeProvider;

  /** Trusted scope from Core composition; never derived from model payload. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
}

function knowledgeMetadata(
  source: Pick<
    KnowledgeSearchItem,
    | "headingPath"
    | "contentMediaType"
    | "sourceAuthority"
    | "verification"
    | "applicability"
    | "freshness"
    | "confidence"
  >,
): Readonly<Record<string, unknown>> {
  return {
    ...(source.headingPath === undefined
      ? {}
      : { headingPath: [...source.headingPath] }),
    ...(source.contentMediaType === undefined
      ? {}
      : { contentMediaType: source.contentMediaType }),
    ...(source.sourceAuthority === undefined
      ? {}
      : { sourceAuthority: source.sourceAuthority }),
    ...(source.verification === undefined
      ? {}
      : { verification: source.verification }),
    ...(source.applicability === undefined
      ? {}
      : { applicability: source.applicability }),
    ...(source.freshness === undefined
      ? {}
      : { freshness: source.freshness }),
    ...(source.confidence === undefined
      ? {}
      : { confidence: source.confidence }),
  };
}

function providerInvalidResult(message: string): ExtensionError {
  return new ExtensionError("provider_invalid_result", message);
}

function requireContentHash(
  contentHash: unknown,
  label: string,
): string {
  if (typeof contentHash !== "string" || contentHash.length === 0) {
    throw providerInvalidResult(`${label} must return a non-empty contentHash`);
  }
  return contentHash;
}

function isKnowledgeResourceType(
  value: string,
): value is KnowledgeResourceType {
  return KNOWLEDGE_RESOURCE_TYPE_SET.has(value);
}

function isContentKnowledgeResourceType(
  value: string,
): value is ContentKnowledgeResourceType {
  return value !== "domain" && isKnowledgeResourceType(value);
}

function assertAnchoredKnowledgeRef(
  ref: unknown,
  providerId: string,
  label: string,
): AnchoredKnowledgeRef {
  const parsed = assertProviderResourceRef(ref, providerId);
  if (!isContentKnowledgeResourceType(parsed.resourceType)) {
    throw providerInvalidResult(`${label} returned a non-content resource type`);
  }
  const contentHash = requireContentHash(parsed.contentHash, label);
  return {
    ...parsed,
    resourceType: parsed.resourceType,
    contentHash,
  };
}

function exactRefFromIdentity(
  decoded: ResourceIdentity,
): ContentKnowledgeExactRef {
  if (decoded.section !== undefined) {
    throw new ExtensionError(
      "invalid_input",
      "legacy section identities are not supported by exact knowledge read",
    );
  }
  // Legacy 5-element identities are document-scoped. A section/chunk read
  // must carry the additive resourceType element instead of guessing.
  let resourceType: ContentKnowledgeResourceType;
  if (decoded.resourceType === undefined) {
    resourceType = "document";
  } else if (isContentKnowledgeResourceType(decoded.resourceType)) {
    resourceType = decoded.resourceType;
  } else {
    throw new ExtensionError(
      "invalid_input",
      "knowledge exact read supports document, section or chunk",
    );
  }
  const base = {
    providerId: decoded.providerId,
    resourceType,
    resourceId: decoded.key,
  };
  if (decoded.contentHash !== undefined) {
    return {
      ...base,
      contentHash: decoded.contentHash,
      ...(decoded.version === undefined ? {} : { revision: decoded.version }),
    };
  }
  if (decoded.version !== undefined) {
    return { ...base, revision: decoded.version };
  }
  // A valid identity without an anchor is invalid input for an exact read;
  // it is not evidence that the resource version changed.
  throw new ExtensionError(
    "invalid_input",
    "exact knowledge read requires a contentHash or revision anchor",
  );
}

function verifyExactReadResult(
  requested: ContentKnowledgeExactRef,
  result: KnowledgeReadResult,
): AnchoredKnowledgeRef {
  const ref = assertAnchoredKnowledgeRef(
    result.ref,
    requested.providerId,
    "knowledge read result",
  );
  if (
    ref.resourceId !== requested.resourceId ||
    ref.resourceType !== requested.resourceType
  ) {
    throw providerInvalidResult(
      "knowledge read returned a different resource identity",
    );
  }
  if (
    requested.contentHash !== undefined &&
    ref.contentHash !== requested.contentHash
  ) {
    throw new ExtensionError(
      "resource_version_changed",
      "knowledge provider returned a different content anchor",
    );
  }
  // `revision` is optional on anchored read refs; when the provider reports
  // it, it must match the requested exact revision.
  if (
    requested.revision !== undefined &&
    ref.revision !== undefined &&
    ref.revision !== requested.revision
  ) {
    throw new ExtensionError(
      "resource_version_changed",
      "knowledge provider returned a different revision",
    );
  }
  return ref;
}

export function createKnowledgeContextPort(
  options: KnowledgeContextAdapterOptions,
): KnowledgePort & Required<Pick<KnowledgePort, "read">> {
  const { provider, scope, actorId } = options;

  return {
    async search(
      request: ContextPortSearchRequest,
    ): Promise<ContextPortResult> {
      const context: KnowledgeCallContext = {
        scope,
        ...(actorId === undefined ? {} : { actorId }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      };
      let result: KnowledgeSearchResult;
      try {
        result = await provider.search(
          {
            query: request.query,
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          },
          context,
        );
      } catch (error) {
        throw mapDomainProviderError(
          error,
          provider.identity.providerId,
        );
      }

      const references = new Map<string, DocumentReference>();
      const entries = result.items.map((item) => {
        const projection = knowledgeProjectionFromDomain({
          ref: assertAnchoredKnowledgeRef(
            item.ref,
            provider.identity.providerId,
            "knowledge search result",
          ),
          title: item.title,
          content: item.snippet,
          provenance: item.provenance,
          ...(item.freshness === undefined
            ? {}
            : { freshness: item.freshness }),
          metadata: knowledgeMetadata(item),
        });
        references.set(projection.reference.id, projection.reference);
        return projection.entry;
      });

      return contextResultFromDomain({
        entries,
        references: [...references.values()],
        diagnostics: result.diagnostics,
      });
    },

    async read(documentId: string): Promise<ContextEntry | null> {
      const decoded = decodeResourceIdentity(documentId);
      if (decoded === null || decoded.kind !== "document") {
        throw new ExtensionError(
          "invalid_input",
          "knowledge read requires a document resource identity",
        );
      }
      if (decoded.providerId !== provider.identity.providerId) {
        throw new ExtensionError(
          "binding_mismatch",
          "knowledge identity belongs to a different provider",
        );
      }
      const exactRef = exactRefFromIdentity(decoded);
      const context: KnowledgeCallContext = {
        scope,
        ...(actorId === undefined ? {} : { actorId }),
      };
      let result: KnowledgeReadResult | null;
      try {
        result = await provider.read({ ref: exactRef }, context);
      } catch (error) {
        throw mapDomainProviderError(
          error,
          provider.identity.providerId,
        );
      }
      if (result === null) {
        return null;
      }
      const ref = verifyExactReadResult(exactRef, result);
      return knowledgeProjectionFromDomain({
        ref,
        title: result.title,
        content: result.content,
        provenance: result.provenance,
        ...(result.freshness === undefined
          ? {}
          : { freshness: result.freshness }),
        metadata: knowledgeMetadata(result),
      }).entry;
    },
  };
}

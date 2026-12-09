/**
 * P7 `cognitive` resource provider over an authorized L5.5 provider.
 *
 * Reuses the existing ResourceService path: one bounded summary per asset,
 * exact/ latest reads for explicit expansion, and diagnostics that preserve
 * truncation. Composition binds the `ResourceScope`; query text cannot widen
 * it. Register either this P7 provider or the P3 cognitive port for a source,
 * not both.
 */

import type {
  ContextEntry,
} from "@ludensagent/core/context/types.ts";
import type {
  CognitiveProvider as CoreCognitiveProvider,
  ResourceCallContext,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
  ResourceSearchRequest,
} from "@ludensagent/core/extensions/types.ts";
import {
  mapDomainProviderError,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import {
  cognitiveDocumentId,
  cognitiveSummaryEntry,
  decodeCognitiveDocumentId,
} from "@ludensagent/core/extensions/cognitive-entry.ts";
import type {
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  CognitiveAsset,
  CognitiveAssetProvider,
  CognitiveAssetType,
} from "@ludensagent/cognitive-resources/cognition";

export interface CognitiveResourceProviderOptions {
  readonly provider: CognitiveAssetProvider;
  readonly resourceScope: ResourceScope;
  readonly clock?: () => number;
}

const MAX_TITLE_CHARS = 200;
const DEFAULT_SUMMARY_CONTENT_CHARS = 2_000;

function boundedAsset(
  asset: CognitiveAsset,
  maxChars: number,
): {
  readonly content: string;
  readonly truncated: boolean;
  readonly totalChars: number;
} {
  const raw = JSON.stringify(asset);
  if (raw.length <= maxChars) {
    return { content: raw, truncated: false, totalChars: raw.length };
  }
  const base = {
    truncated: true,
    assetType: asset.type,
    resourceId: asset.value.id,
    totalChars: raw.length,
  };
  let previewChars = maxChars;
  while (previewChars > 0) {
    const candidate = JSON.stringify({
      ...base,
      preview: raw.slice(0, previewChars),
    });
    if (candidate.length <= maxChars) {
      return {
        content: candidate,
        truncated: true,
        totalChars: raw.length,
      };
    }
    previewChars = Math.floor(previewChars / 2);
  }
  return {
    content: JSON.stringify({
      truncated: true,
      assetType: asset.type,
    }),
    truncated: true,
    totalChars: raw.length,
  };
}

export function createCognitiveResourceProvider(
  options: CognitiveResourceProviderOptions,
): CoreCognitiveProvider {
  const clock = options.clock ?? Date.now;
  const providerId = options.provider.identity.providerId;

  return {
    id: providerId,
    kind: "cognitive",
    scope: "general",
    version: options.provider.identity.implementationVersion,

    async query(
      request: ResourceSearchRequest,
      call: ResourceCallContext,
    ): Promise<ResourceQueryResult> {
      const text = request.query.trim();
      const limit = Math.min(
        request.limit ?? call.limits.maxItems,
        call.limits.maxItems,
      );
      let result: Awaited<ReturnType<CognitiveAssetProvider["query"]>>;
      try {
        result = await options.provider.query(
          {
            ...(text.length === 0 ? {} : { text }),
            limit,
            ...(request.cursor === undefined
              ? {}
              : { cursor: request.cursor }),
          },
          {
            scope: options.resourceScope,
            signal: call.signal,
          },
        );
      } catch (error) {
        throw mapDomainProviderError(error, providerId);
      }
      return {
        entries: result.summaries.map((summary) =>
          cognitiveSummaryEntry(
            summary,
            providerId,
            clock(),
            Math.min(
              call.limits.maxContentChars,
              DEFAULT_SUMMARY_CONTENT_CHARS,
            ),
          ),
        ),
        references: [],
        completeness: result.diagnostics.completeness,
        issues: result.diagnostics.issues.map((issue) => ({
          providerId: issue.providerId,
          code: issue.code,
          retryable: issue.retryable,
          message: issue.message,
        })),
        truncated: result.diagnostics.truncated,
        ...(result.diagnostics.nextCursor === undefined
          ? {}
          : { nextCursor: result.diagnostics.nextCursor }),
      };
    },

    async read(
      request: ResourceReadRequest,
      call: ResourceCallContext,
    ): Promise<ResourceReadResult | null> {
      const decoded = decodeCognitiveDocumentId(request.ref.documentId);
      if (decoded === null) {
        return null;
      }
      const exact = request.mode === "exact";
      const ref: ResourceRef = {
        providerId,
        resourceType: decoded.type,
        resourceId: decoded.resourceId,
        ...(!exact || request.ref.version === undefined
          ? {}
          : { revision: request.ref.version }),
        ...(!exact || request.ref.contentHash === undefined
          ? {}
          : { contentHash: request.ref.contentHash }),
      };
      let result: Awaited<ReturnType<CognitiveAssetProvider["read"]>>;
      try {
        result = await options.provider.read(
          { ref, mode: request.mode },
          {
            scope: options.resourceScope,
            signal: call.signal,
          },
        );
      } catch (error) {
        throw mapDomainProviderError(error, providerId);
      }
      if (result.asset === null) {
        return null;
      }
      const bounded = boundedAsset(
        result.asset,
        Math.max(64, call.limits.maxReadChars),
      );
      const served = result.ref;
      const documentId = cognitiveDocumentId(
        served.resourceType as CognitiveAssetType,
        served.resourceId,
      );
      const entry: ContextEntry = {
        id: `cognitive:detail:${providerId}:${served.resourceType}:${served.resourceId}:${served.revision ?? ""}`,
        type: "state",
        source: "cognitive",
        sourceId: providerId,
        sourceVersion:
          served.revision ?? options.provider.identity.implementationVersion,
        title: `${served.resourceType} ${served.resourceId}`.slice(
          0,
          MAX_TITLE_CHARS,
        ),
        content: bounded.content,
        createdAt: clock(),
        references: [],
        provenance: "source",
        freshness: "unknown",
        metadata: {
          cognitiveRef: served,
          assetType: served.resourceType,
          truncated: bounded.truncated,
          totalChars: bounded.totalChars,
        },
      };
      return {
        ref: {
          providerId,
          documentId,
          ...(served.revision === undefined
            ? {}
            : { version: served.revision }),
          ...(served.contentHash === undefined
            ? {}
            : { contentHash: served.contentHash }),
        },
        entry,
        references: [],
        truncated: bounded.truncated,
      };
    },
  };
}

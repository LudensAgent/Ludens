/**
 * P7 `spatial` resource provider over an authorized L5.4 provider.
 *
 * Reuses the existing ResourceService path: one bounded summary entry, exact
 * projection ref, provider diagnostics. Composition binds the scope/target and
 * budget; the query text cannot widen either. Register either this P7 provider
 * or the P3 spatial port for a source, not both.
 */

import type {
  ContextEntry,
} from "@ludens/core/context/types.ts";
import type {
  ResourceCallContext,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
  ResourceSearchRequest,
  SpatialProvider as CoreSpatialProvider,
} from "@ludens/core/extensions/types.ts";
import {
  mapDomainProviderError,
} from "@ludens/core/extensions/cognitive-resource-mapping.ts";
import {
  spatialOverviewEntry,
} from "@ludens/core/extensions/spatial-context-adapter.ts";
import type { ResourceScope } from "@ludens/cognitive-resources/contracts";
import type {
  SpatialCognitionProvider,
  SpatialReadTarget,
  SpatialResult,
  SpatialScope,
  SpatialWorkLimits,
} from "@ludens/cognitive-resources/spatial";

export interface SpatialResourceProviderOptions {
  readonly provider: SpatialCognitionProvider;
  readonly scope: SpatialScope;
  readonly resourceScope: ResourceScope;
  readonly target: SpatialReadTarget;
  readonly limits: SpatialWorkLimits;
  readonly actorId?: string;
  readonly clock?: () => number;
  readonly maxContentChars?: number;
}

function detailFreshness(value: unknown): ContextEntry["freshness"] {
  if (
    value === null ||
    typeof value !== "object" ||
    !("freshness" in value)
  ) {
    return "unknown";
  }
  const freshness = (value as {
    readonly freshness?: {
      readonly status?:
        | "current"
        | "recent"
        | "historical"
        | "stale"
        | "unknown";
    };
  }).freshness;
  switch (freshness?.status) {
    case "current":
      return "current";
    case "recent":
      return "recent";
    case "historical":
    case "stale":
      return "historical";
    default:
      return "unknown";
  }
}

function boundedDetail(
  content: string,
  maxChars: number,
): { readonly content: string; readonly truncated: boolean } {
  return content.length <= maxChars
    ? { content, truncated: false }
    : { content: `${content.slice(0, Math.max(0, maxChars - 1))}…`, truncated: true };
}

export function createSpatialResourceProvider(
  options: SpatialResourceProviderOptions,
): CoreSpatialProvider {
  const clock = options.clock ?? Date.now;

  return {
    id: options.provider.identity.providerId,
    kind: "spatial",
    scope: "general",
    version: options.provider.identity.implementationVersion,

    async query(
      _request: ResourceSearchRequest,
      call: ResourceCallContext,
    ): Promise<ResourceQueryResult> {
      let result: SpatialResult;
      try {
        result = await options.provider.query(
          {
            operation: "overview",
            scope: options.scope,
            target: options.target,
            views: ["geometry", "topology", "organization"],
            evidenceUse: "current-assessment",
            detail: "summary",
            limits: options.limits,
          },
          {
            scope: options.resourceScope,
            spatialScope: options.scope,
            ...(options.actorId === undefined
              ? {}
              : { actorId: options.actorId }),
            signal: call.signal,
          },
        );
      } catch (error) {
        throw mapDomainProviderError(
          error,
          options.provider.identity.providerId,
        );
      }
      const entry = spatialOverviewEntry(
        result,
        options.provider.identity.providerId,
        clock(),
        options.maxContentChars,
      );
      return {
        entries: entry === undefined ? [] : [entry],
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
      if (!request.ref.documentId.startsWith("spatial:")) {
        return null;
      }
      const resourceId = request.ref.documentId.slice("spatial:".length);
      if (resourceId.length === 0) {
        return null;
      }
      let value: Awaited<ReturnType<SpatialCognitionProvider["read"]>>;
      const exact = request.mode === "exact";
      try {
        value = await options.provider.read(
          {
            providerId: options.provider.identity.providerId,
            resourceType: "spatial-projection",
            resourceId,
            ...(!exact || request.ref.version === undefined
              ? {}
              : { revision: request.ref.version }),
            ...(!exact || request.ref.contentHash === undefined
              ? {}
              : { contentHash: request.ref.contentHash }),
          },
          {
            scope: options.resourceScope,
            spatialScope: options.scope,
            ...(options.actorId === undefined
              ? {}
              : { actorId: options.actorId }),
            signal: call.signal,
          },
        );
      } catch (error) {
        throw mapDomainProviderError(
          error,
          options.provider.identity.providerId,
        );
      }
      if (value.value === null) {
        return null;
      }
      const raw = JSON.stringify(value.value);
      const bounded = boundedDetail(
        raw,
        Math.max(64, call.limits.maxReadChars),
      );
      const ref = value.value.ref;
      return {
        // Report the version actually served; ResourceService compares it
        // against an exact request and rejects a changed document.
        ref: {
          providerId: options.provider.identity.providerId,
          documentId: `spatial:${ref.resourceId}`,
          ...(ref.revision === undefined
            ? {}
            : { version: ref.revision }),
          ...(ref.contentHash === undefined
            ? {}
            : { contentHash: ref.contentHash }),
        },
        entry: {
          id: `spatial:detail:${options.provider.identity.providerId}:${ref.resourceId}:${ref.revision ?? ""}:${ref.contentHash ?? ""}`,
          type: "state",
          source: "spatial",
          sourceId: options.provider.identity.providerId,
          sourceVersion: ref.revision ?? options.provider.identity.implementationVersion,
          title: `Spatial detail: ${ref.resourceId}`,
          content: bounded.content,
          createdAt: clock(),
          references: [],
          provenance: "source",
          freshness: detailFreshness(value.value),
          metadata: {
            spatialRef: ref,
            truncated: bounded.truncated,
          },
        },
        references: [],
        truncated: bounded.truncated,
      };
    },
  };
}

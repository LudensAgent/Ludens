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
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import {
  isDomainProviderError,
  type ResourceScope,
} from "@ludens/cognitive-resources/contracts";
import {
  deriveSpatialReadLimits,
  type SpatialAnchorFact,
  type SpatialCognitionProvider,
  type SpatialElementFact,
  type SpatialFactsPort,
  type SpatialReadTarget,
  type SpatialResult,
  type SpatialScope,
  type SpatialWorkLimits,
} from "@ludens/cognitive-resources/spatial";

export interface SpatialResourceProviderOptions {
  readonly provider: SpatialCognitionProvider;
  readonly scope: SpatialScope;
  readonly resourceScope: ResourceScope;
  readonly target: SpatialReadTarget;
  /** Optional dynamic target resolver (e.g. following the actor's live position). */
  readonly resolveTarget?: () => SpatialReadTarget;
  /** Optional read-only facts port for bounded observed material/coordinate/anchor lookup. */
  readonly facts?: Pick<SpatialFactsPort, "readWindow" | "searchAnchors">;
  readonly limits: SpatialWorkLimits;
  readonly actorId?: string;
  readonly clock?: () => number;
  readonly maxContentChars?: number;
}

const DEFAULT_FACTS_MAX_CHARS = 4_000;
const MAX_MATCHED_MATERIALS = 8;
const MAX_MATCHED_COORDS_PER_MATERIAL = 6;
const MAX_SUMMARY_MATERIALS = 16;
const MAX_SUMMARY_COORDS_PER_MATERIAL = 3;

interface ObservedMaterialGroup {
  readonly material: string;
  count: number;
  readonly samples: {
    readonly coords: readonly number[];
    readonly distSq: number;
    readonly stale: boolean;
  }[];
}

function queryTokens(query: string): readonly string[] {
  const raw = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length >= 2);
  return [...new Set(raw)];
}

function formatCoords(coords: readonly number[], stale: boolean): string {
  return `(${coords.join(",")})${stale ? "[stale]" : ""}`;
}

function formatMaterialGroup(
  group: ObservedMaterialGroup,
  maxSamples: number,
  prefix: string,
): string {
  const coords = group.samples
    .slice(0, maxSamples)
    .map((sample) => formatCoords(sample.coords, sample.stale))
    .join(", ");
  return `- ${group.material} (${group.count}): ${prefix}${coords}`;
}

function summarizeObservedMaterials(
  elements: readonly SpatialElementFact[],
  target: Extract<SpatialReadTarget, { kind: "metric-window" }>,
  query: string,
  coverageComplete: boolean,
): string | undefined {
  if (target.bounds.kind !== "bounds-3d" && target.bounds.kind !== "bounds-2d") {
    return undefined;
  }
  const dimensions = target.bounds.kind === "bounds-3d" ? 3 : 2;
  const min = target.bounds.min;
  const max = target.bounds.max;
  const center = Array.from(
    { length: dimensions },
    (_, axis) => (min[axis]! + max[axis]!) / 2,
  );

  const groups = new Map<string, ObservedMaterialGroup>();
  let nonEmptyCount = 0;
  for (const element of elements) {
    if (element.state === "empty" || element.material === undefined) continue;
    const material = element.material.trim();
    if (material.length === 0) continue;
    const coords = element.coordinates;
    if (coords.length < dimensions) continue;
    nonEmptyCount += 1;
    let distSq = 0;
    for (let axis = 0; axis < dimensions; axis += 1) {
      const delta = coords[axis]! - center[axis]!;
      distSq += delta * delta;
    }
    const stale = element.state === "partial";
    let group = groups.get(material);
    if (group === undefined) {
      group = { material, count: 0, samples: [] };
      groups.set(material, group);
    }
    group.count += 1;
    group.samples.push({ coords, distSq, stale });
  }

  const lines: string[] = [
    `window=[${min.join(",")}]..[${max.join(",")}] observedCells=${elements.length} nonEmpty=${nonEmptyCount} coverage=${coverageComplete ? "complete" : "partial"}`,
  ];
  if (groups.size === 0) {
    lines.push("observed materials: none in current window");
    return lines.join("\n");
  }

  for (const group of groups.values()) {
    group.samples.sort((a, b) => {
      if (a.stale !== b.stale) return a.stale ? 1 : -1;
      return a.distSq - b.distSq;
    });
  }

  const tokens = queryTokens(query);
  if (tokens.length > 0) {
    const matched = [...groups.values()]
      .filter((group) => {
        const lower = group.material.toLowerCase();
        return tokens.some((token) => lower.includes(token));
      })
      .sort((a, b) => (a.samples[0]?.distSq ?? 0) - (b.samples[0]?.distSq ?? 0))
      .slice(0, MAX_MATCHED_MATERIALS);
    if (matched.length > 0) {
      lines.push("matching materials:");
      for (const group of matched) {
        lines.push(formatMaterialGroup(group, MAX_MATCHED_COORDS_PER_MATERIAL, ""));
      }
    }
  }

  const ranked = [...groups.values()]
    .sort((a, b) => (a.samples[0]?.distSq ?? 0) - (b.samples[0]?.distSq ?? 0))
    .slice(0, MAX_SUMMARY_MATERIALS);
  lines.push(`observed materials (${groups.size} kinds):`);
  for (const group of ranked) {
    lines.push(
      formatMaterialGroup(group, MAX_SUMMARY_COORDS_PER_MATERIAL, "nearest "),
    );
  }
  return lines.join("\n");
}

function summarizeSpatialAnchors(
  anchors: readonly SpatialAnchorFact[],
  center: readonly number[] | undefined,
  truncated: boolean,
  header?: string,
): string | undefined {
  if (anchors.length === 0) return undefined;
  const lines: string[] = [
    header ??
      `remembered anchors (cross-distance, observed only, ${anchors.length}${truncated ? "+" : ""}):`,
  ];
  for (const anchor of anchors) {
    let distTag = "";
    if (center !== undefined && center.length === anchor.coordinates.length) {
      let distSq = 0;
      for (let axis = 0; axis < center.length; axis += 1) {
        const delta = anchor.coordinates[axis]! - center[axis]!;
        distSq += delta * delta;
      }
      distTag = ` ${Math.round(Math.sqrt(distSq))}m`;
    }
    const staleTag = anchor.stale === true ? "[stale]" : "";
    const noteTag = anchor.note ? ` (${anchor.note})` : "";
    lines.push(
      `- [${anchor.category}] ${anchor.label} @(${anchor.coordinates.join(",")})${distTag}${staleTag}${noteTag}`,
    );
  }
  return lines.join("\n");
}

function targetCenterOf(target: SpatialReadTarget): readonly number[] | undefined {
  if (target.kind !== "metric-window") return undefined;
  if (target.bounds.kind !== "bounds-3d" && target.bounds.kind !== "bounds-2d") {
    return undefined;
  }
  const dimensions = target.bounds.kind === "bounds-3d" ? 3 : 2;
  return Array.from(
    { length: dimensions },
    (_, axis) => (target.bounds.min[axis]! + target.bounds.max[axis]!) / 2,
  );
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
      request: ResourceSearchRequest,
      call: ResourceCallContext,
    ): Promise<ResourceQueryResult> {
      let target: SpatialReadTarget;
      let result: SpatialResult;
      try {
        target = options.resolveTarget?.() ?? options.target;
        result = await options.provider.query(
          {
            operation: "overview",
            scope: options.scope,
            target,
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
      const maxChars =
        options.maxContentChars ??
        (options.facts !== undefined ? DEFAULT_FACTS_MAX_CHARS : undefined);
      let entry = spatialOverviewEntry(
        result,
        options.provider.identity.providerId,
        clock(),
        maxChars,
      );
      let completeness = result.diagnostics.completeness;
      let factsTruncated = false;
      const extraIssues: {
        readonly providerId: string;
        readonly code: string;
        readonly retryable: boolean;
        readonly message: string;
      }[] = [];
      if (
        entry !== undefined &&
        options.facts !== undefined &&
        target.kind === "metric-window" &&
        (options.scope.representation === "voxel-3d" ||
          options.scope.representation === "grid-2d")
      ) {
        try {
          const readLimits = deriveSpatialReadLimits(options.limits);
          const snapshotResult = await options.facts.readWindow(
            {
              scope: options.scope,
              target,
              fields: ["occupancy", "material"],
              limits: readLimits,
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
          if (snapshotResult.snapshot.truncated) {
            factsTruncated = true;
          }
          const materialSummary = summarizeObservedMaterials(
            snapshotResult.snapshot.elements,
            target,
            request.query ?? "",
            snapshotResult.snapshot.coverage.complete,
          );
          let anchorSummary: string | undefined;
          if (options.facts.searchAnchors !== undefined) {
            const center = targetCenterOf(target);
            const trimmedQuery =
              request.query !== undefined && request.query.trim().length > 0
                ? request.query.trim()
                : undefined;
            const anchorCallContext = {
              scope: options.resourceScope,
              spatialScope: options.scope,
              ...(options.actorId === undefined
                ? {}
                : { actorId: options.actorId }),
              signal: call.signal,
            };
            const anchorResult = await options.facts.searchAnchors(
              {
                scope: options.scope,
                ...(trimmedQuery === undefined ? {} : { query: trimmedQuery }),
                ...(center === undefined ? {} : { center }),
                limit: 24,
              },
              anchorCallContext,
            );
            if (anchorResult.truncated) {
              factsTruncated = true;
            }
            if (anchorResult.anchors.length > 0 || trimmedQuery === undefined) {
              anchorSummary = summarizeSpatialAnchors(
                anchorResult.anchors,
                center,
                anchorResult.truncated,
              );
            } else {
              // No anchor matched the query tokens; surface a clearly labeled
              // unfiltered sample of remembered anchors so general queries
              // (e.g. "surface", "tunnel", "return") still reveal known landmarks.
              const fallbackResult = await options.facts.searchAnchors(
                {
                  scope: options.scope,
                  ...(center === undefined ? {} : { center }),
                  limit: 12,
                },
                anchorCallContext,
              );
              if (fallbackResult.truncated) {
                factsTruncated = true;
              }
              anchorSummary = summarizeSpatialAnchors(
                fallbackResult.anchors,
                center,
                fallbackResult.truncated,
                `no anchors matched "${trimmedQuery}"; other remembered anchors (cross-distance, observed only, ${fallbackResult.anchors.length}${fallbackResult.truncated ? "+" : ""}):`,
              );
            }
          }
          const extraSections = [materialSummary, anchorSummary].filter(
            (section): section is string => section !== undefined,
          );
          if (extraSections.length > 0) {
            const combined = `${entry.content}\n${extraSections.join("\n")}`;
            const bounded = boundedDetail(
              combined,
              maxChars ?? DEFAULT_FACTS_MAX_CHARS,
            );
            if (bounded.truncated) {
              factsTruncated = true;
            }
            entry = { ...entry, content: bounded.content };
          }
        } catch (error) {
          if (
            call.signal?.aborted ||
            (isDomainProviderError(error) &&
              (error.code === "permission_denied" || error.code === "cancelled"))
          ) {
            throw mapDomainProviderError(
              error,
              options.provider.identity.providerId,
            );
          }
          completeness = "partial";
          extraIssues.push({
            providerId: options.provider.identity.providerId,
            code: isDomainProviderError(error)
              ? error.code
              : "spatial.facts_read_failed",
            retryable: isDomainProviderError(error) ? error.retryable : true,
            message: errorMessage(error),
          });
        }
      }
      return {
        entries: entry === undefined ? [] : [entry],
        references: [],
        completeness,
        issues: [
          ...result.diagnostics.issues.map((issue) => ({
            providerId: issue.providerId,
            code: issue.code,
            retryable: issue.retryable,
            message: issue.message,
          })),
          ...extraIssues,
        ],
        truncated: result.diagnostics.truncated || factsTruncated,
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

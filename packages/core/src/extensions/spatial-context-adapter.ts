/**
 * P3 SpatialPort adapter over an authorized L5.4 spatial cognition provider.
 *
 * Composition binds the world/space/frame scope, the read target and the
 * budget. The model supplies only a lexical query and limit; neither can widen
 * the scope or target. P3 receives one bounded summary plus an exact
 * projection ref. Detailed geometry/topology/evidence stay behind P7 or the
 * domain provider's `read`.
 *
 * Register either this P3 port or the P7 spatial resource provider for a
 * source, not both: each retrieval source must have one actual producer.
 */

import type {
  ContextEntry,
  ContextPortResult,
  ContextPortSearchRequest,
  SpatialPort,
} from "@ludensagent/core/context/types.ts";
import {
  mapDomainProviderError,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialCognitionProvider,
  SpatialProjection,
  SpatialReadTarget,
  SpatialResult,
  SpatialScope,
  SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial";

export interface SpatialContextAdapterOptions {
  /** Already-selected, authorized L5.4 provider. */
  readonly provider: SpatialCognitionProvider;

  /** Trusted spatial scope; never derived from model/tool payloads. */
  readonly scope: SpatialScope;

  /** Trusted resource scope supplied by composition. */
  readonly resourceScope: ResourceScope;

  /** Trusted bounded read target selected by composition. */
  readonly target: SpatialReadTarget;

  readonly limits: SpatialWorkLimits;
  readonly actorId?: string;
  readonly clock?: () => number;
  readonly maxContentChars?: number;
}

const DEFAULT_MAX_CONTENT_CHARS = 2_000;

function freshnessOf(
  projection: SpatialProjection,
): ContextEntry["freshness"] {
  switch (projection.freshness.status) {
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

function boundedContent(
  text: string,
  maxChars: number,
): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export function spatialOverviewEntry(
  result: SpatialResult,
  providerId: string,
  createdAt: number,
  maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
): ContextEntry | undefined {
  const projection = result.projection;
  if (projection === undefined) {
    return undefined;
  }
  const geometry = projection.geometry;
  const topology = projection.topology;
  const organization = projection.organization;
  const needs = (result.informationNeeds ?? projection.informationNeeds ?? [])
    .slice(0, 3);
  const objects = geometry?.objects ?? [];
  const presentObjects = objects.filter(
    (object) => object.state === "present",
  ).length;
  const absentObjects = objects.filter(
    (object) => object.state === "absent",
  ).length;
  const content = [
    `representation=${projection.scope.representation}`,
    `completion=${result.completion}`,
    `assessment=${result.assessment}`,
    `validity=${projection.validity}`,
    `freeRegions=${geometry?.freeRegions.length ?? 0}`,
    `surfaces=${geometry?.surfaces?.length ?? 0}`,
    `objects=${presentObjects}`,
    `absentObjects=${absentObjects}`,
    `nodes=${topology?.nodes.length ?? 0}`,
    `edges=${topology?.edges.length ?? 0}`,
    `unknowns=${(geometry?.unknowns.length ?? 0) + (topology?.unknownSeams.length ?? 0)}`,
    `groups=${organization?.groups.length ?? 0}`,
    ...(needs.length === 0
      ? []
      : [
          "information needs:",
          ...needs.map((need) => `- ${need.question}`),
        ]),
  ].join("\n");
  return {
    id: `spatial:${providerId}:${projection.ref.resourceId}`,
    type: "state",
    source: "spatial",
    sourceId: providerId,
    sourceVersion: projection.algorithmVersion,
    title: `Spatial overview: ${projection.scope.spaceId}`,
    content: boundedContent(content, Math.max(1, maxContentChars)),
    createdAt,
    references: [
      `${projection.ref.providerId}:${projection.ref.resourceId}`,
    ],
    provenance: "summary",
    freshness: freshnessOf(projection),
    synthetic: true,
    metadata: {
      spatialRef: projection.ref,
      // P7 read identity for exact detail expansion; the documentId is the
      // provider-local encoding of the L5 projection ref.
      spatialReadRef: {
        providerId: providerId,
        documentId: `spatial:${projection.ref.resourceId}`,
        ...(projection.ref.revision === undefined
          ? {}
          : { version: projection.ref.revision }),
        ...(projection.ref.contentHash === undefined
          ? {}
          : { contentHash: projection.ref.contentHash }),
      },
      completion: result.completion,
      assessment: result.assessment,
      validity: projection.validity,
      coverageComplete: projection.coverage.complete,
      informationNeedIds: needs.map((need) => need.id),
    },
  };
}

export function createSpatialContextPort(
  options: SpatialContextAdapterOptions,
): SpatialPort {
  const clock = options.clock ?? Date.now;
  const maxContentChars =
    options.maxContentChars ?? DEFAULT_MAX_CONTENT_CHARS;

  return {
    async overview(
      request: ContextPortSearchRequest,
    ): Promise<ContextPortResult> {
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
            ...(request.signal === undefined
              ? {}
              : { signal: request.signal }),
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
        maxContentChars,
      );
      return {
        entries: entry === undefined ? [] : [entry],
        references: [],
        diagnostics: {
          completeness: result.diagnostics.completeness,
          failedProviderIds: [...result.diagnostics.failedProviderIds],
          notQueriedProviderIds: [
            ...result.diagnostics.notQueriedProviderIds,
          ],
          truncated: result.diagnostics.truncated,
          issues: result.diagnostics.issues.map((issue) => ({
            providerId: issue.providerId,
            code: issue.code,
            retryable: issue.retryable,
            message: issue.message,
          })),
          ...(result.diagnostics.nextCursor === undefined
            ? {}
            : { nextCursor: result.diagnostics.nextCursor }),
        },
      };
    },
  };
}

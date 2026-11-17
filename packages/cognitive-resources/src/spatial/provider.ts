/**
 * L5.4 spatial cognition provider over a trusted facts bridge.
 *
 * The provider selects an analyzer by representation, reads one bounded
 * snapshot, builds a reconstructable projection, revalidates dependencies
 * before publishing/reusing it, and returns bounded semantic results. It never
 * executes an action, starts a Run/Skill, or reads a game SDK.
 */

import { performance } from "node:perf_hooks";

import {
  DomainProviderError,
  CONTRACT_VERSION,
  type ResourceDiagnostics,
  type ResourceIssue,
} from "@ludens/cognitive-resources/contracts";
import { parseSpatialQuery } from "@ludens/cognitive-resources/spatial/validation";
import {
  SPATIAL_FACTS_LIMITS,
  type SpatialDescribeResult,
  type SpatialFactField,
  type SpatialFactsContext,
  type SpatialSpaceDescription,
  type SpatialValidateRefsResult,
  type SpatialWindowSnapshot,
} from "@ludens/cognitive-resources/spatial/contracts/facts";
import {
  assertSpatialBinding,
  spatialScopeKey,
  type SpatialReadTarget,
  type SpatialScope,
} from "@ludens/cognitive-resources/spatial/contracts/identity";
import {
  type SpatialAssessmentStatus,
  type SpatialCompletionStatus,
  type SpatialInformationNeed,
  type SpatialPartialReason,
  type SpatialProjection,
  type SpatialRelationKind,
  type SpatialRelationRecord,
  type SpatialView,
} from "@ludens/cognitive-resources/spatial/contracts/projection";
import {
  createSpatialProviderIdentity,
  type SpatialCallContext,
  type SpatialCognitionProvider,
  type SpatialInterpretQuery,
  type SpatialOverviewQuery,
  type SpatialQuery,
  type SpatialRelateQuery,
  type SpatialResult,
  type SpatialWorkStats,
} from "@ludens/cognitive-resources/spatial/contracts/query";
import {
  deriveSpatialReadLimits,
  type SpatialFactsBridge,
} from "@ludens/cognitive-resources/spatial/facts/bridge";
import {
  selectSpatialAnalysis,
  type SpatialAnalysisSelection,
} from "@ludens/cognitive-resources/spatial/analysis/select";
import type {
  SpatialAnalysisOutput,
} from "@ludens/cognitive-resources/spatial/analysis/types";
import {
  buildProjection,
  projectionRequestKey,
} from "@ludens/cognitive-resources/spatial/projection/build";
import {
  SpatialProjectionCache,
} from "@ludens/cognitive-resources/spatial/cache/projection-cache";
import {
  buildOrganization,
} from "@ludens/cognitive-resources/spatial/organization/build";
import {
  compareProjections,
} from "@ludens/cognitive-resources/spatial/projection/compare";
import type {
  SpatialInvalidationTracker,
} from "@ludens/cognitive-resources/spatial/invalidation/tracker";
import {
  interpretSpatialStructure,
} from "@ludens/cognitive-resources/spatial/interpretation/analyze";
import type {
  SpatialArchetypeSource,
} from "@ludens/cognitive-resources/spatial/interpretation/types";

export interface SpatialCognitionProviderOptions {
  readonly facts: SpatialFactsBridge;
  readonly cache?: SpatialProjectionCache;
  /**
   * Optional bounded dirty-ticket tracker fed by trusted change
   * notifications. Cache reuse still revalidates backend dependencies even
   * when no tracker is supplied.
   */
  readonly invalidation?: SpatialInvalidationTracker;
  /**
   * Optional L5.2 Knowledge adapter. Without it, `interpret` reports an
   * explicit unsupported result; geometry/topology queries are unaffected.
   */
  readonly archetypes?: SpatialArchetypeSource;
  readonly algorithmVersion?: string;
  readonly clock?: () => number;
  /** Monotonic elapsed-time source; test seam for wall-time budgets. */
  readonly now?: () => number;
  readonly providerId?: string;
  /** Capability descriptions are stable metadata; default 30 s. */
  readonly descriptionTtlMs?: number;
  /** Bounded description cache; default 64 entries. */
  readonly maxDescriptionEntries?: number;
  /**
   * How many published projections remain addressable for historical
   * comparison. History is bounded and is never treated as current state.
   */
  readonly maxHistoryEntries?: number;
}

interface DescriptionEntry {
  readonly description: SpatialSpaceDescription;
  readonly expiresAt: number;
}

interface ReadProfile {
  readonly operationId: string;
  readonly fields: readonly SpatialFactField[];
}

function readProfileFor(
  representation: SpatialScope["representation"],
  target: SpatialReadTarget,
): ReadProfile {
  switch (representation) {
    case "topology":
      return {
        operationId: "spatial.read.topology-neighborhood/v1",
        fields: ["connectivity", "identity"],
      };
    case "layered":
      return target.kind === "topology-neighborhood"
        ? {
            operationId: "spatial.read.topology-neighborhood/v1",
            fields: ["connectivity", "identity"],
          }
        : {
            operationId: "spatial.read.layered-window/v1",
            fields: ["occupancy"],
          };
    case "heightfield":
      return {
        operationId: "spatial.read.heightfield-window/v1",
        fields: ["surface", "occupancy"],
      };
    case "voxel-3d":
      return {
        operationId: "spatial.read.voxel-window/v1",
        fields: ["occupancy", "material"],
      };
    case "native-geometry":
      return {
        operationId: "spatial.read.object-geometry/v1",
        fields: ["identity", "geometry"],
      };
    case "grid-2d":
      return {
        operationId: "spatial.read.grid-window/v1",
        fields: ["occupancy", "material"],
      };
  }
}

function algorithmVersionFor(
  selection: SpatialAnalysisSelection,
  baseVersion: string,
): string {
  return `${selection.algorithmId}@${baseVersion}`;
}

function withInputBudgets(
  analysis: SpatialAnalysisOutput,
  snapshot: SpatialWindowSnapshot,
  limits: SpatialQuery["limits"],
  elapsedMs: number,
): SpatialAnalysisOutput {
  const partialReasons = new Set(analysis.partialReasons ?? []);
  // Scratch is counted as a conservative per-element working estimate; the
  // exact allocation is backend/engine specific and never claimed as exact.
  if (snapshot.elements.length * 64 > limits.maxScratchBytes) {
    partialReasons.add("budget");
  }
  if (elapsedMs > limits.remainingWallTimeMs) {
    partialReasons.add("budget");
  }
  if (partialReasons.size === (analysis.partialReasons?.length ?? 0)) {
    return analysis;
  }
  return {
    ...analysis,
    completion: "partial",
    partialReasons: [...partialReasons],
  };
}

function withOrganization(
  input: {
    readonly scope: SpatialScope;
    readonly limits: SpatialQuery["limits"];
    readonly views: readonly SpatialView[];
    readonly algorithmVersion: string;
  },
  analysis: SpatialAnalysisOutput,
): SpatialAnalysisOutput {
  if (!input.views.includes("organization")) {
    return analysis;
  }
  const built = buildOrganization({
    scope: input.scope,
    ...(analysis.geometry === undefined ? {} : { geometry: analysis.geometry }),
    ...(analysis.topology === undefined ? {} : { topology: analysis.topology }),
    limits: input.limits,
  });
  const partialReasons = [
    ...new Set([
      ...(analysis.partialReasons ?? []),
      ...built.partialReasons,
    ]),
  ];
  return {
    ...analysis,
    organization: built.organization,
    supportedViews: [
      ...new Set<SpatialView>([
        ...(analysis.supportedViews ?? []),
        "organization",
      ]),
    ],
    completion: partialReasons.length === 0 ? analysis.completion : "partial",
    ...(partialReasons.length === 0 ? {} : { partialReasons }),
    dependencies: [
      ...analysis.dependencies,
      {
        kind: "algorithm",
        id: "spatial-organization-analysis",
        version: input.algorithmVersion,
      },
    ],
  };
}

function issue(
  providerId: string,
  code: string,
  message: string,
): ResourceIssue {
  return { providerId, code, retryable: false, message };
}

function diagnosticsFor(
  providerId: string,
  read: ResourceDiagnostics,
  completion: SpatialCompletionStatus,
  partialReasons: readonly SpatialPartialReason[],
): ResourceDiagnostics {
  const issues = [...read.issues];
  if (partialReasons.includes("capability")) {
    issues.push(
      issue(providerId, "spatial.capability-gap", "requested view is not supported"),
    );
  }
  if (partialReasons.includes("version-conflict")) {
    issues.push(
      issue(
        providerId,
        "spatial.version-conflict",
        "dependencies changed during analysis",
      ),
    );
  }
  if (partialReasons.includes("budget")) {
    issues.push(
      issue(providerId, "spatial.budget-truncated", "analysis output was truncated"),
    );
  }
  return {
    ...read,
    completeness:
      completion === "complete" && read.completeness === "complete"
        ? "complete"
        : "partial",
    issues: issues.slice(0, SPATIAL_FACTS_LIMITS.maxIssues),
  };
}

function mergeDiagnostics(
  base: ResourceDiagnostics,
  other: ResourceDiagnostics,
): ResourceDiagnostics {
  return {
    ...base,
    completeness:
      base.completeness === "complete" && other.completeness === "complete"
        ? "complete"
        : "partial",
    truncated: base.truncated || other.truncated,
    issues: [...base.issues, ...other.issues].slice(
      0,
      SPATIAL_FACTS_LIMITS.maxIssues,
    ),
  };
}

function emptyWork(): SpatialWorkStats {
  return {
    elementsRead: 0,
    partitionsRead: 0,
    elementsAnalyzed: 0,
    graphNodes: 0,
    graphEdges: 0,
    relationCandidates: 0,
    snapshotBytes: 0,
    resultBytes: 0,
    modelCalls: 0,
    elapsedMs: 0,
  };
}

function workFor(
  snapshot: SpatialWindowSnapshot | undefined,
  analysis: SpatialAnalysisOutput | undefined,
  projection: SpatialProjection,
  elapsedMs: number,
): SpatialWorkStats {
  return {
    elementsRead: snapshot?.elements.length ?? 0,
    partitionsRead: snapshot?.partitions.length ?? 0,
    elementsAnalyzed: snapshot?.elements.length ?? 0,
    graphNodes: analysis?.graphNodes ?? projection.topology?.nodes.length ?? 0,
    graphEdges: analysis?.graphEdges ?? projection.topology?.edges.length ?? 0,
    relationCandidates: analysis?.relationCandidates ?? 0,
    snapshotBytes:
      snapshot === undefined
        ? 0
        : Buffer.byteLength(JSON.stringify(snapshot), "utf8"),
    resultBytes: Buffer.byteLength(JSON.stringify(projection), "utf8"),
    modelCalls: 0,
    elapsedMs,
  };
}

function unsupportedResult(
  operation: SpatialQuery["operation"],
  scope: SpatialScope,
  providerId: string,
  message: string,
): SpatialResult {
  return {
    operation,
    scope,
    completion: "unsupported",
    assessment: "undetermined",
    validity: "unverifiable",
    diagnostics: {
      completeness: "partial",
      failedProviderIds: [],
      notQueriedProviderIds: [],
      truncated: false,
      issues: [issue(providerId, "spatial.unsupported", message)],
    },
    work: emptyWork(),
    refs: [],
  };
}

function resultFromProjection(
  operation: SpatialQuery["operation"],
  projection: SpatialProjection,
  providerId: string,
  read: ResourceDiagnostics,
  work: SpatialWorkStats,
  extras: {
    readonly relations?: readonly SpatialRelationRecord[];
    readonly partialReasons?: readonly SpatialPartialReason[];
    readonly assessment?: SpatialAssessmentStatus;
    readonly informationNeeds?: readonly SpatialInformationNeed[];
  } = {},
): SpatialResult {
  const partialReasons = [
    ...new Set([
      ...(projection.partialReasons ?? []),
      ...(extras.partialReasons ?? []),
    ]),
  ];
  const completion =
    partialReasons.length === 0 ? projection.completion : "partial";
  const informationNeeds = [
    ...(projection.informationNeeds ?? []),
    ...(extras.informationNeeds ?? []),
  ];
  return {
    operation,
    scope: projection.scope,
    projection,
    ...(extras.relations === undefined
      ? {}
      : { relations: extras.relations }),
    completion,
    ...(partialReasons.length === 0 ? {} : { partialReasons }),
    assessment: extras.assessment ?? projection.assessment,
    validity: projection.validity,
    diagnostics: diagnosticsFor(
      providerId,
      read,
      completion,
      partialReasons,
    ),
    work,
    ...(informationNeeds.length === 0 ? {} : { informationNeeds }),
    refs: [projection.ref],
  };
}

export function createSpatialCognitionProvider(
  options: SpatialCognitionProviderOptions,
): SpatialCognitionProvider {
  const providerId = options.providerId ?? options.facts.providerId;
  const identity = createSpatialProviderIdentity(
    providerId,
    "1",
    CONTRACT_VERSION,
  );
  const cache = options.cache ?? new SpatialProjectionCache();
  const algorithmVersion = options.algorithmVersion ?? "spatial-v2/v1";
  const clock = options.clock ?? Date.now;
  const monotonicNow = options.now ?? (() => performance.now());
  const descriptionTtlMs = Math.max(
    1,
    options.descriptionTtlMs ?? 30_000,
  );
  const maxDescriptionEntries = Math.max(
    1,
    options.maxDescriptionEntries ?? 64,
  );
  const maxHistoryEntries = Math.max(
    1,
    options.maxHistoryEntries ?? 32,
  );
  const descriptions = new Map<string, DescriptionEntry>();
  const history = new Map<string, SpatialProjection>();

  function remember(projection: SpatialProjection): void {
    history.delete(projection.ref.resourceId);
    history.set(projection.ref.resourceId, projection);
    while (history.size > maxHistoryEntries) {
      const oldest = history.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      history.delete(oldest);
    }
  }

  function assertContext(
    query: SpatialQuery,
    context: SpatialCallContext,
  ): void {
    assertSpatialBinding(query.scope, options.facts.binding);
    assertSpatialBinding(context.spatialScope, options.facts.binding);
    if (
      spatialScopeKey(query.scope) !== spatialScopeKey(context.spatialScope)
    ) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial context does not match the query scope",
      );
    }
  }

  async function describeSpace(
    scope: SpatialScope,
    context: SpatialFactsContext,
  ): Promise<SpatialSpaceDescription> {
    const descriptionKey = `${scope.spaceId}\u0000${scope.representation}\u0000${scope.sourceEpoch}`;
    const cached = descriptions.get(descriptionKey);
    const now = clock();
    if (cached !== undefined && cached.expiresAt > now) {
      descriptions.delete(descriptionKey);
      descriptions.set(descriptionKey, cached);
      return cached.description;
    }
    const described = await options.facts.describe({ scope }, context);
    const space = described.spaces.find(
      (entry) =>
        entry.spaceId === scope.spaceId &&
        entry.representation === scope.representation,
    );
    if (space === undefined) {
      throw new DomainProviderError(
        "unsupported_operation",
        "spatial backend does not describe the requested space",
      );
    }
    descriptions.set(descriptionKey, {
      description: space,
      expiresAt: now + descriptionTtlMs,
    });
    while (descriptions.size > maxDescriptionEntries) {
      const oldest = descriptions.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      descriptions.delete(oldest);
    }
    return space;
  }

  function selectionFor(
    scope: SpatialScope,
    target: SpatialReadTarget,
  ): SpatialAnalysisSelection {
    const selection = selectSpatialAnalysis(
      scope.representation,
      target,
    );
    if (selection === undefined) {
      throw new DomainProviderError(
        "unsupported_operation",
        `no spatial analyzer accepts ${target.kind} for representation ${scope.representation}`,
      );
    }
    return selection;
  }

  function assertCapability(
    scope: SpatialScope,
    space: SpatialSpaceDescription,
    profile: ReadProfile,
  ): void {
    const capability = space.capabilities.find(
      (entry) => entry.operationId === profile.operationId,
    );
    if (capability === undefined) {
      throw new DomainProviderError(
        "unsupported_operation",
        `spatial backend does not declare ${profile.operationId}`,
      );
    }
    const unsupportedField = profile.fields.find(
      (field) => !capability.fields.includes(field),
    );
    if (unsupportedField !== undefined) {
      throw new DomainProviderError(
        "unsupported_operation",
        `spatial backend does not support field ${unsupportedField}`,
      );
    }
  }

  function projectionDirty(projection: SpatialProjection): boolean {
    return projection.dependencies.some(
      (dependency) => options.invalidation?.isDirty(dependency) === true,
    );
  }

  /**
   * Overflow means the tracker stopped recording exact dirty keys. Clear every
   * derived projection, then resume exact tracking; the next read repopulates
   * the cache from facts.
   */
  function clearOnOverflow(): boolean {
    const tracker = options.invalidation;
    if (tracker === undefined || !tracker.stats().overflow) {
      return false;
    }
    cache.clear();
    tracker.consume();
    tracker.resetOverflow();
    return true;
  }

  async function validateProjection(
    projection: SpatialProjection,
    context: SpatialFactsContext,
  ): Promise<SpatialValidateRefsResult> {
    // Algorithm/knowledge/actor-model/unknown-range dependencies are local
    // cache keys; the fact backend cannot verify them and must not report a
    // false conflict. The provider still keys its cache on the algorithm
    // version and partition coverage.
    const backendKinds = new Set([
      "space",
      "frame",
      "partition",
      "element",
    ]);
    return options.facts.validateRefs(
      {
        scope: projection.scope,
        dependencies: projection.dependencies.filter((dependency) =>
          backendKinds.has(dependency.kind),
        ),
      },
      context,
    );
  }

  interface Analyzed {
    readonly snapshot: SpatialWindowSnapshot;
    readonly analysis: SpatialAnalysisOutput;
    readonly projection: SpatialProjection;
    readonly read: ResourceDiagnostics;
  }

  async function analyzeQuery(
    query: SpatialOverviewQuery | SpatialRelateQuery | SpatialInterpretQuery,
    context: SpatialFactsContext,
    views: readonly SpatialView[],
  ): Promise<Analyzed> {
    const startedAt = monotonicNow();
    const selection = selectionFor(query.scope, query.target);
    const analysisVersion = algorithmVersionFor(selection, algorithmVersion);
    const space = await describeSpace(query.scope, context);
    const profile = readProfileFor(query.scope.representation, query.target);
    assertCapability(query.scope, space, profile);
    const limits = deriveSpatialReadLimits(query.limits);
    const read = await options.facts.readWindow(
      {
        scope: query.scope,
        target: query.target,
        fields: profile.fields,
        limits,
      },
      context,
    );
    let snapshot = read.snapshot;
    let readDiagnostics = read.diagnostics;
    let analysis = withInputBudgets(
      withOrganization(
        {
          scope: query.scope,
          limits: query.limits,
          views,
          algorithmVersion: analysisVersion,
        },
        selection.analyzer({
          scope: query.scope,
          frame: space.frame,
          snapshot,
          limits: query.limits,
          algorithmVersion: analysisVersion,
        }),
      ),
      snapshot,
      query.limits,
      monotonicNow() - startedAt,
    );
    const requestKey = projectionRequestKey({
      scope: query.scope,
      target: query.target,
      views,
      detail: query.detail,
      evidenceUse: query.evidenceUse,
      algorithmVersion: analysisVersion,
      limits: query.limits,
    });
    let projection = buildProjection({
      providerId,
      scope: query.scope,
      snapshot: read.snapshot,
      frame: space.frame,
      analysis,
      views,
      algorithmVersion: analysisVersion,
      requestKey,
      clock,
    });
    const validation = await validateProjection(projection, context);
    if (validation.results.some((entry) => entry.status !== "unchanged")) {
      // One retry: re-read and rebuild only after a detected change.
      const retryRead = await options.facts.readWindow(
        {
          scope: query.scope,
          target: query.target,
          fields: profile.fields,
          limits,
        },
        context,
      );
      snapshot = retryRead.snapshot;
      readDiagnostics = retryRead.diagnostics;
      analysis = withInputBudgets(
        withOrganization(
          {
            scope: query.scope,
            limits: query.limits,
            views,
            algorithmVersion: analysisVersion,
          },
          selection.analyzer({
            scope: query.scope,
            frame: space.frame,
            snapshot,
            limits: query.limits,
            algorithmVersion: analysisVersion,
          }),
        ),
        snapshot,
        query.limits,
        monotonicNow() - startedAt,
      );
      projection = buildProjection({
        providerId,
        scope: query.scope,
        snapshot,
        frame: space.frame,
        analysis,
        views,
        algorithmVersion: analysisVersion,
        requestKey,
        clock,
      });
      const retryValidation = await validateProjection(projection, context);
      if (retryValidation.results.some((entry) => entry.status === "changed")) {
        projection = {
          ...projection,
          completion: "partial",
          partialReasons: [
            ...new Set([
              ...(projection.partialReasons ?? []),
              "version-conflict" as const,
            ]),
          ],
          validity: "changed",
        };
      } else if (
        retryValidation.results.some((entry) => entry.status !== "unchanged")
      ) {
        projection = {
          ...projection,
          completion: "partial",
          validity: "unverifiable",
        };
      }
    }
    if (
      Buffer.byteLength(JSON.stringify(projection), "utf8") >
      query.limits.maxResultBytes
    ) {
      projection = {
        ...projection,
        completion: "partial",
        partialReasons: [
          ...new Set([
            ...(projection.partialReasons ?? []),
            "budget" as const,
          ]),
        ],
      };
    }
    return {
      snapshot,
      analysis,
      projection,
      read: readDiagnostics,
    };
  }

  function requestKeyFor(
    query: SpatialOverviewQuery,
    views: readonly SpatialView[],
  ): string | undefined {
    const selection = selectSpatialAnalysis(
      query.scope.representation,
      query.target,
    );
    if (selection === undefined) {
      return undefined;
    }
    return projectionRequestKey({
      scope: query.scope,
      target: query.target,
      views,
      detail: query.detail,
      evidenceUse: query.evidenceUse,
      algorithmVersion: algorithmVersionFor(selection, algorithmVersion),
      limits: query.limits,
    });
  }

  async function cachedProjection(
    requestKey: string,
    context: SpatialFactsContext,
  ): Promise<SpatialProjection | undefined> {
    if (clearOnOverflow()) {
      return undefined;
    }
    const cached = cache.getByRequest(requestKey);
    if (cached === undefined) {
      return undefined;
    }
    if (projectionDirty(cached)) {
      cache.delete(cached.ref.resourceId);
      return undefined;
    }
    const validation = await validateProjection(cached, context);
    if (validation.results.some((entry) => entry.status !== "unchanged")) {
      cache.delete(cached.ref.resourceId);
      return undefined;
    }
    return cached;
  }

  async function runOverview(
    query: Extract<SpatialQuery, { operation: "overview" }>,
    context: SpatialFactsContext,
  ): Promise<SpatialResult> {
    const start = monotonicNow();
    const requestKey = requestKeyFor(query, query.views);
    const cached =
      requestKey === undefined
        ? undefined
        : await cachedProjection(requestKey, context);
    if (cached !== undefined) {
      return resultFromProjection(
        "overview",
        cached,
        providerId,
        {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
        workFor(undefined, undefined, cached, monotonicNow() - start),
      );
    }
    const analyzed = await analyzeQuery(query, context, query.views);
    remember(analyzed.projection);
    if (
      analyzed.projection.validity === "valid" &&
      requestKey !== undefined
    ) {
      cache.put(analyzed.projection, requestKey);
    }
    return resultFromProjection(
      "overview",
      analyzed.projection,
      providerId,
      analyzed.read,
      workFor(
        analyzed.snapshot,
        analyzed.analysis,
        analyzed.projection,
        monotonicNow() - start,
      ),
    );
  }

  async function runInspect(
    query: Extract<SpatialQuery, { operation: "inspect" }>,
    context: SpatialFactsContext,
  ): Promise<SpatialResult> {
    if (query.ref.providerId !== providerId) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial ref belongs to another provider",
      );
    }
    if (query.ref.resourceType !== "spatial-projection") {
      throw new DomainProviderError(
        "not_found",
        "only spatial projections can be inspected in this release",
      );
    }
    clearOnOverflow();
    const projection = cache.getById(query.ref.resourceId);
    if (projection === undefined) {
      throw new DomainProviderError(
        "not_found",
        "spatial projection is not cached; re-read the region",
      );
    }
    if (projectionDirty(projection)) {
      cache.delete(projection.ref.resourceId);
      throw new DomainProviderError(
        "stale_reference",
        "spatial projection dependencies were reported changed",
      );
    }
    if (
      (query.ref.revision !== undefined &&
        query.ref.revision !== projection.ref.revision) ||
      (query.ref.contentHash !== undefined &&
        query.ref.contentHash !== projection.ref.contentHash)
    ) {
      throw new DomainProviderError(
        "stale_reference",
        "spatial projection ref does not match the cached revision",
      );
    }
    const validation = await validateProjection(projection, context);
    if (validation.results.some((entry) => entry.status !== "unchanged")) {
      cache.delete(projection.ref.resourceId);
      throw new DomainProviderError(
        "stale_reference",
        "spatial projection dependencies changed",
      );
    }
    return resultFromProjection(
      "inspect",
      projection,
      providerId,
      {
        completeness:
          projection.completion === "complete" &&
          projection.coverage.complete
            ? "complete"
            : "partial",
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated: projection.completion === "partial",
        issues: [],
      },
      workFor(undefined, undefined, projection, 0),
    );
  }

  function historyUnavailable(
    query: Extract<SpatialQuery, { operation: "compare" }>,
    message: string,
  ): SpatialResult {
    return {
      operation: "compare",
      scope: query.scope,
      comparison: {
        mode: "unavailable",
        changes: [],
        note: message,
      },
      completion: "partial",
      partialReasons: ["read"],
      assessment: "undetermined",
      validity: "unverifiable",
      diagnostics: {
        completeness: "partial",
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated: false,
        issues: [
          issue(providerId, "spatial.history-unavailable", message),
        ],
      },
      work: emptyWork(),
      refs: [
        query.left,
        ...(query.right === undefined ? [] : [query.right]),
      ],
    };
  }

  async function runCompare(
    query: Extract<SpatialQuery, { operation: "compare" }>,
  ): Promise<SpatialResult> {
    if (
      query.left.providerId !== providerId ||
      (query.right !== undefined &&
        query.right.providerId !== providerId)
    ) {
      throw new DomainProviderError(
        "permission_denied",
        "spatial ref belongs to another provider",
      );
    }
    const left =
      cache.getById(query.left.resourceId) ??
      history.get(query.left.resourceId);
    const right =
      query.right === undefined
        ? undefined
        : cache.getById(query.right.resourceId) ??
          history.get(query.right.resourceId);
    if (right === undefined || query.right === undefined) {
      return historyUnavailable(
        query,
        "a second accessible projection is required for comparison",
      );
    }
    if (left === undefined) {
      return historyUnavailable(
        query,
        "the left projection is no longer cached; history is unavailable",
      );
    }
    // Comparison is explicitly historical: it does not revalidate against the
    // current world, because that would substitute current content for an
    // older version instead of comparing the two stored records.
    const compared = compareProjections(
      left,
      right,
      Math.min(64, query.limits.maxRelationCandidates),
    );
    const truncated =
      compared.note?.includes("reached the configured limit") === true;
    return {
      operation: "compare",
      scope: query.scope,
      comparison: {
        ...compared,
        note:
          compared.note ??
          "compares stored projections; not a claim about current world state",
      },
      completion: truncated ? "partial" : "complete",
      ...(truncated ? { partialReasons: ["pagination" as const] } : {}),
      assessment: "supported",
      validity: "valid",
      diagnostics: {
        completeness: truncated ? "partial" : "complete",
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated,
        issues: truncated
          ? [
              issue(
                providerId,
                "spatial.compare-truncated",
                "comparison reached the configured change limit",
              ),
            ]
          : [],
      },
      work: emptyWork(),
      refs: [left.ref, right.ref],
    };
  }

  async function runRelate(
    query: Extract<SpatialQuery, { operation: "relate" }>,
    context: SpatialFactsContext,
  ): Promise<SpatialResult> {
    const start = monotonicNow();
    const wantsOrganization = query.relations.includes("part_of");
    const views: readonly SpatialView[] = wantsOrganization
      ? ["topology", "organization"]
      : ["topology"];
    const analyzed = await analyzeQuery(query, context, views);
    const relations: SpatialRelationRecord[] = [];
    const topology = analyzed.projection.topology;
    let assessment: SpatialAssessmentStatus =
      analyzed.projection.assessment;
    const informationNeeds = [
      ...(analyzed.projection.informationNeeds ?? []),
    ];
    for (const edge of topology?.edges ?? []) {
      if (
        query.relations.includes(edge.relation as SpatialRelationKind)
      ) {
        relations.push({
          id: `relation:${edge.id}`,
          kind: edge.relation,
          from: edge.from,
          to: edge.to,
          assessment: edge.candidate ? "hypothesis" : "supported",
          ...(edge.conditions === undefined
            ? {}
            : { conditions: edge.conditions }),
          frameRef: query.scope.frameRef,
          ...(edge.evidence === undefined ? {} : { evidence: edge.evidence }),
          version: analyzed.snapshot.revision,
        });
      }
    }
    for (const relation of analyzed.projection.organization?.relations ?? []) {
      if (query.relations.includes(relation.kind)) {
        relations.push(relation);
      }
    }
    if (query.relations.includes("reachable_under")) {
      assessment = "undetermined";
      informationNeeds.push({
        id: "need:actor-model",
        question: "Can the selected actor traverse these connections?",
        missingEvidence:
          query.actorModelRef === undefined
            ? "No actor/motion model was supplied."
            : "The backend exposes no motion query capability.",
        suggestedObservation: "supply a supported actor/motion model query",
      });
    }
    const structural = query.relations.filter(
      (relation) =>
        relation !== "geometrically_connected" &&
        relation !== "transition_link" &&
        relation !== "reachable_under" &&
        relation !== "part_of",
    );
    if (structural.length > 0) {
      assessment = "undetermined";
      informationNeeds.push({
        id: "need:organization",
        question: `How are the participants related by ${structural.join(", ")}?`,
        missingEvidence:
          "The requested semantic relation is not computed in this release.",
        suggestedObservation: "request organization or interpretation explicitly",
      });
    }
    const crossWindow = query.other !== undefined;
    if (crossWindow) {
      assessment = "undetermined";
      informationNeeds.push({
        id: "need:other-window",
        question: "How do the two requested windows relate?",
        missingEvidence: "Cross-window relation resolution is not implemented.",
        suggestedObservation: "read one combined window",
      });
    }
    const projection = analyzed.projection;
    return resultFromProjection(
      "relate",
      projection,
      providerId,
      analyzed.read,
      workFor(
        analyzed.snapshot,
        analyzed.analysis,
        projection,
        monotonicNow() - start,
      ),
      {
        relations,
        partialReasons: crossWindow ? ["capability"] : [],
        assessment,
        informationNeeds,
      },
    );
  }

  async function runInterpret(
    query: Extract<SpatialQuery, { operation: "interpret" }>,
    context: SpatialFactsContext,
  ): Promise<SpatialResult> {
    if (options.archetypes === undefined) {
      throw new DomainProviderError(
        "unsupported_operation",
        "no spatial archetype source is configured for interpretation",
      );
    }
    const start = monotonicNow();
    const views: readonly SpatialView[] = [
      "geometry",
      "topology",
      "organization",
    ];
    const analyzed = await analyzeQuery(query, context, views);
    const found = await options.archetypes.findArchetypes(
      {
        scope: query.scope,
        knowledgeScope: query.knowledgeScope,
        target: query.target,
      },
      {
        scope: query.knowledgeScope,
        ...(context.actorId === undefined
          ? {}
          : { actorId: context.actorId }),
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      },
    );
    const interpreted = interpretSpatialStructure({
      projection: analyzed.projection,
      archetypes: found.archetypes,
      providerId,
      limits: query.limits,
      clock,
    });
    const informationNeeds = [
      ...(analyzed.projection.informationNeeds ?? []),
      ...interpreted.informationNeeds,
      ...((query.maxModelCalls ?? 0) > 0
        ? [
            {
              id: "need:model-interpreter",
              question: "Can a model interpreter refine this structure?",
              missingEvidence:
                "No model interpreter is configured in this composition.",
              suggestedObservation:
                "inspect the deterministic structural evidence first",
            },
          ]
        : []),
    ];
    const projection: SpatialProjection = {
      ...analyzed.projection,
      views: [
        ...new Set<SpatialView>([
          ...analyzed.projection.views,
          "interpretation",
        ]),
      ],
      interpretation: interpreted.interpretation,
      assessment: interpreted.assessment,
      dependencies: [
        ...analyzed.projection.dependencies,
        ...interpreted.interpretation.knowledgeDependencies,
      ],
      ...(informationNeeds.length === 0
        ? {}
        : { informationNeeds }),
    };
    remember(projection);
    const partialReasons = [
      ...new Set([
        ...(projection.partialReasons ?? []),
        ...interpreted.partialReasons,
        ...(found.diagnostics.completeness === "partial"
          ? (["read"] as const)
          : []),
      ]),
    ];
    const completion =
      partialReasons.length === 0 ? projection.completion : "partial";
    const diagnostics = mergeDiagnostics(
      analyzed.read,
      found.diagnostics,
    );
    return {
      operation: "interpret",
      scope: projection.scope,
      projection,
      assessments: interpreted.assessments,
      completion,
      ...(partialReasons.length === 0 ? {} : { partialReasons }),
      assessment: interpreted.assessment,
      validity: projection.validity,
      diagnostics: diagnosticsFor(
        providerId,
        diagnostics,
        completion,
        partialReasons,
      ),
      work: workFor(
        analyzed.snapshot,
        analyzed.analysis,
        projection,
        monotonicNow() - start,
      ),
      ...(informationNeeds.length === 0 ? {} : { informationNeeds }),
      refs: [
        projection.ref,
        ...interpreted.assessments.map((assessment) => assessment.ref),
      ],
    };
  }

  async function runQuery(
    query: SpatialQuery,
    context: SpatialCallContext,
  ): Promise<SpatialResult> {
    assertContext(query, context);
    const parsedContext: SpatialFactsContext = {
      scope: context.scope,
      spatialScope: context.spatialScope,
      ...(context.actorId === undefined ? {} : { actorId: context.actorId }),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    };
    try {
      if (query.operation === "overview") {
        return await runOverview(query, parsedContext);
      }
      if (query.operation === "inspect") {
        return await runInspect(query, parsedContext);
      }
      if (query.operation === "relate") {
        return await runRelate(query, parsedContext);
      }
      if (query.operation === "compare") {
        return await runCompare(query);
      }
      if (query.operation === "interpret") {
        return await runInterpret(query, parsedContext);
      }
      throw new DomainProviderError(
        "unsupported_operation",
        "unknown spatial operation",
      );
    } catch (error) {
      if (
        error instanceof DomainProviderError &&
        error.code === "unsupported_operation"
      ) {
        return unsupportedResult(
          query.operation,
          query.scope,
          providerId,
          error.message,
        );
      }
      throw error;
    }
  }

  return {
    identity,

    async health() {
      return { status: "healthy" as const };
    },

    async query(input, context) {
      const query = parseSpatialQuery(input);
      try {
        const result = await runQuery(query, context);
        context.signal?.throwIfAborted();
        return result;
      } catch (error) {
        if (context.signal?.aborted) {
          throw new DomainProviderError(
            "cancelled",
            "spatial query was cancelled",
            { cause: error },
          );
        }
        throw error;
      }
    },

    async read(ref, context) {
      clearOnOverflow();
      const projection =
        ref.resourceType === "spatial-projection"
          ? cache.getById(ref.resourceId)
          : undefined;
      if (projection === undefined) {
        return {
          ref,
          value: null,
          diagnostics: {
            completeness: "complete",
            failedProviderIds: [],
            notQueriedProviderIds: [],
            truncated: false,
            issues: [],
          },
        };
      }
      if (ref.providerId !== providerId) {
        throw new DomainProviderError(
          "permission_denied",
          "spatial ref belongs to another provider",
        );
      }
      if (projectionDirty(projection)) {
        cache.delete(projection.ref.resourceId);
        throw new DomainProviderError(
          "stale_reference",
          "spatial projection dependencies were reported changed",
        );
      }
      if (
        (ref.revision !== undefined &&
          ref.revision !== projection.ref.revision) ||
        (ref.contentHash !== undefined &&
          ref.contentHash !== projection.ref.contentHash)
      ) {
        throw new DomainProviderError(
          "stale_reference",
          "spatial ref does not match the cached projection revision",
        );
      }
      const parsedContext: SpatialFactsContext = {
        scope: context.scope,
        spatialScope: context.spatialScope,
        ...(context.actorId === undefined ? {} : { actorId: context.actorId }),
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      };
      const validation = await validateProjection(projection, parsedContext);
      if (validation.results.some((entry) => entry.status !== "unchanged")) {
        cache.delete(projection.ref.resourceId);
        throw new DomainProviderError(
          "stale_reference",
          "spatial projection dependencies changed",
        );
      }
      return {
        ref,
        value: projection,
        diagnostics: {
          completeness:
            projection.completion === "complete" &&
            projection.coverage.complete
              ? "complete"
              : "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: projection.completion === "partial",
          issues: [],
        },
      };
    },

    async close() {
      cache.clear();
      history.clear();
      options.invalidation?.resetOverflow();
    },
  };
}


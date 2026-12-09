/**
 * Spatial cognition query and result contracts.
 *
 * Operations are a small semantic surface for L7: `overview`, `inspect`,
 * `relate`, `compare` and `interpret`. They are not individually registered
 * LLM tools or L6 game skills. Each operation narrows its parameters with a
 * discriminated union; free text cannot widen scope or budget.
 */

import type {
  DomainProvider,
  DomainProviderIdentity,
  ResourceDiagnostics,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type { SpatialCallContext } from "@ludensagent/cognitive-resources/spatial/contracts/facts";
import type {
  SpatialReadTarget,
  SpatialScope,
  SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialAssessment,
  SpatialAssessmentStatus,
  SpatialComparison,
  SpatialCompletionStatus,
  SpatialEntity,
  SpatialEntityRef,
  SpatialInformationNeed,
  SpatialPartialReason,
  SpatialProjection,
  SpatialProjectionRef,
  SpatialReferenceValidity,
  SpatialRelationKind,
  SpatialRelationRecord,
  SpatialView,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";

export const SPATIAL_PROVIDER_DOMAIN = "spatial" as const;

export type SpatialProviderDomain = typeof SPATIAL_PROVIDER_DOMAIN;

export const SPATIAL_OPERATIONS = [
  "overview",
  "inspect",
  "relate",
  "compare",
  "interpret",
] as const;

export type SpatialOperation = (typeof SPATIAL_OPERATIONS)[number];

export const SPATIAL_EVIDENCE_USES = ["last-known", "current-assessment"] as const;

/**
 * `last-known` may use remembered geometry with its observation time.
 * `current-assessment` requires applicability revalidation and returns an
 * evidence gap instead of secretly performing new perception.
 */
export type SpatialEvidenceUse = (typeof SPATIAL_EVIDENCE_USES)[number];

export const SPATIAL_DETAIL_LEVELS = ["summary", "components", "evidence"] as const;

export type SpatialDetailLevel = (typeof SPATIAL_DETAIL_LEVELS)[number];

export interface SpatialQueryBase {
  readonly scope: SpatialScope;
  readonly limits: SpatialWorkLimits;
  readonly evidenceUse: SpatialEvidenceUse;
  readonly detail: SpatialDetailLevel;
}

export interface SpatialOverviewQuery extends SpatialQueryBase {
  readonly operation: "overview";
  readonly target: SpatialReadTarget;
  readonly views: readonly SpatialView[];
}

export const SPATIAL_OVERVIEW_QUERY_KEYS = [
  "operation",
  "scope",
  "limits",
  "evidenceUse",
  "detail",
  "target",
  "views",
] as const;

export interface SpatialInspectQuery extends SpatialQueryBase {
  readonly operation: "inspect";
  readonly ref: SpatialProjectionRef | SpatialEntityRef;
  readonly fields: readonly SpatialView[];
}

export const SPATIAL_INSPECT_QUERY_KEYS = [
  "operation",
  "scope",
  "limits",
  "evidenceUse",
  "detail",
  "ref",
  "fields",
] as const;

export interface SpatialRelateQuery extends SpatialQueryBase {
  readonly operation: "relate";
  readonly target: SpatialReadTarget;
  readonly other?: SpatialReadTarget;
  readonly relations: readonly SpatialRelationKind[];
  /** Optional actor/motion model reference; reachability stays conditional. */
  readonly actorModelRef?: ResourceRef;
}

export const SPATIAL_RELATE_QUERY_KEYS = [
  "operation",
  "scope",
  "limits",
  "evidenceUse",
  "detail",
  "target",
  "other",
  "relations",
  "actorModelRef",
] as const;

export interface SpatialCompareQuery extends SpatialQueryBase {
  readonly operation: "compare";
  readonly left: SpatialProjectionRef;
  readonly right?: SpatialProjectionRef;
}

export const SPATIAL_COMPARE_QUERY_KEYS = [
  "operation",
  "scope",
  "limits",
  "evidenceUse",
  "detail",
  "left",
  "right",
] as const;

export interface SpatialInterpretQuery extends SpatialQueryBase {
  readonly operation: "interpret";
  readonly target: SpatialReadTarget;
  readonly knowledgeScope: ResourceScope;
  /** Explicit model authorization; defaults to 0 calls. */
  readonly maxModelCalls?: number;
}

export const SPATIAL_INTERPRET_QUERY_KEYS = [
  "operation",
  "scope",
  "limits",
  "evidenceUse",
  "detail",
  "target",
  "knowledgeScope",
  "maxModelCalls",
] as const;

export type SpatialQuery =
  | SpatialOverviewQuery
  | SpatialInspectQuery
  | SpatialRelateQuery
  | SpatialCompareQuery
  | SpatialInterpretQuery;

/** Work actually performed, charged even when the query is partial. */
export interface SpatialWorkStats {
  readonly elementsRead: number;
  readonly partitionsRead: number;
  readonly elementsAnalyzed: number;
  readonly graphNodes: number;
  readonly graphEdges: number;
  readonly relationCandidates: number;
  readonly snapshotBytes: number;
  readonly resultBytes: number;
  readonly modelCalls: number;
  readonly elapsedMs: number;
}

export const SPATIAL_WORK_STATS_KEYS = [
  "elementsRead",
  "partitionsRead",
  "elementsAnalyzed",
  "graphNodes",
  "graphEdges",
  "relationCandidates",
  "snapshotBytes",
  "resultBytes",
  "modelCalls",
  "elapsedMs",
] as const;

export interface SpatialResult {
  readonly operation: SpatialOperation;
  readonly scope: SpatialScope;
  readonly projection?: SpatialProjection;
  readonly entity?: SpatialEntity;
  readonly relations?: readonly SpatialRelationRecord[];
  readonly comparison?: SpatialComparison;
  readonly assessments?: readonly SpatialAssessment[];
  readonly completion: SpatialCompletionStatus;
  readonly partialReasons?: readonly SpatialPartialReason[];
  readonly assessment: SpatialAssessmentStatus;
  readonly validity: SpatialReferenceValidity;
  readonly diagnostics: ResourceDiagnostics;
  readonly work: SpatialWorkStats;
  readonly informationNeeds?: readonly SpatialInformationNeed[];
  readonly nextCursor?: string;
  /** Bounded refs the caller may read/expand later. */
  readonly refs: readonly ResourceRef[];
}

export const SPATIAL_RESULT_KEYS = [
  "operation",
  "scope",
  "projection",
  "entity",
  "relations",
  "comparison",
  "assessments",
  "completion",
  "partialReasons",
  "assessment",
  "validity",
  "diagnostics",
  "work",
  "informationNeeds",
  "nextCursor",
  "refs",
] as const;

export interface SpatialReadResult {
  readonly ref: ResourceRef;
  /**
   * Exact record or `null` for not found. Missing/stale history is reported
   * as an error or `null`, never replaced with current content.
   */
  readonly value: SpatialProjection | SpatialEntity | SpatialAssessment | null;
  readonly diagnostics: ResourceDiagnostics;
}

export const SPATIAL_READ_RESULT_KEYS = [
  "ref",
  "value",
  "diagnostics",
] as const;

export type { SpatialCallContext };

export interface SpatialCognitionProvider
  extends DomainProvider<typeof SPATIAL_PROVIDER_DOMAIN> {
  query(
    input: SpatialQuery,
    context: SpatialCallContext,
  ): Promise<SpatialResult>;

  read(ref: ResourceRef, context: SpatialCallContext): Promise<SpatialReadResult>;
}

export function createSpatialProviderIdentity(
  providerId: string,
  implementationVersion: string,
  contractVersion: string,
): DomainProviderIdentity<typeof SPATIAL_PROVIDER_DOMAIN> {
  return {
    providerId,
    domain: SPATIAL_PROVIDER_DOMAIN,
    implementationVersion,
    contractVersion,
  };
}

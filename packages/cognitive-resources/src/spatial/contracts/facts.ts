/**
 * Read-only SpatialFactsPort contract.
 *
 * The port is implemented by an Adapter/game-integration layer (or a Core
 * bridge) and consumed by L5.4. It exposes bounded, snapshot-copyable spatial
 * facts plus version validation. It is not an execution API: reading a saved
 * map is resource access; asking the Agent to turn, move or enter a region is
 * an action and must be returned as an information need to L7.
 *
 * Implementations must never hand live mutable Sections/typed arrays to L5
 * analysis or rely on a reference across `await`.
 */

import type {
  DomainCallContext,
  ResourceDiagnostics,
  ResourceRef,
  EvidenceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_ELEMENT_SPAN_KEYS,
  type SpatialConnectionDirection,
  type SpatialElementSpan,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialBounds,
  SpatialCoverage,
  SpatialDependencyRef,
  SpatialElementState,
  SpatialFrame,
  SpatialReadTarget,
  SpatialRepresentationKind,
  SpatialScope,
  SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";

/** Port operation identifiers. They are capabilities, not LLM tools. */
export const SPATIAL_OPERATION_IDS = [
  "spatial.describe/v1",
  "spatial.read.grid-window/v1",
  "spatial.read.voxel-window/v1",
  "spatial.read.layered-window/v1",
  "spatial.read.heightfield-window/v1",
  "spatial.read.topology-neighborhood/v1",
  "spatial.read.object-geometry/v1",
  "spatial.read.partition-summaries/v1",
  "spatial.changes.partition-events/v1",
  "spatial.geometry.collision-query/v1",
  "spatial.motion.assess-transition/v1",
] as const;

export type SpatialOperationId = (typeof SPATIAL_OPERATION_IDS)[number];

export const SPATIAL_FACT_FIELDS = [
  "occupancy",
  "material",
  "surface",
  "connectivity",
  "identity",
  "geometry",
] as const;

export type SpatialFactField = (typeof SPATIAL_FACT_FIELDS)[number];

/**
 * Declared capability. A backend that does not support an operation returns
 * an explicit capability gap; it must not fake a result or silently scan
 * another data source.
 */
export interface SpatialOperationCapability {
  readonly operationId: string;
  readonly contractVersion: string;
  readonly representations: readonly SpatialRepresentationKind[];
  readonly fields: readonly SpatialFactField[];
  readonly supportsSnapshotConsistency: boolean;
  readonly supportsVersionValidation: boolean;
  readonly maxElements?: number;
  readonly maxPartitions?: number;
  readonly maxSnapshotBytes?: number;
  /** Accuracy/precision statement supplied by the backend, not inferred. */
  readonly precision?: string;
  /**
   * Native geometry predicates the backend can answer directly (for example
   * `bounds`, `intersects`, `contains`). They are opaque capability names, not
   * a guarantee that L5.4 implements or executes them itself.
   */
  readonly geometryPredicates?: readonly string[];
}

export const SPATIAL_OPERATION_CAPABILITY_KEYS = [
  "operationId",
  "contractVersion",
  "representations",
  "fields",
  "supportsSnapshotConsistency",
  "supportsVersionValidation",
  "maxElements",
  "maxPartitions",
  "maxSnapshotBytes",
  "precision",
  "geometryPredicates",
] as const;

export interface SpatialSpaceDescription {
  readonly spaceId: string;
  readonly representation: SpatialRepresentationKind;
  readonly frame: SpatialFrame;
  readonly bounds?: SpatialBounds;
  readonly capabilities: readonly SpatialOperationCapability[];
  readonly changeSubscription: boolean;
  readonly limitations: readonly string[];
}

export const SPATIAL_SPACE_DESCRIPTION_KEYS = [
  "spaceId",
  "representation",
  "frame",
  "bounds",
  "capabilities",
  "changeSubscription",
  "limitations",
] as const;

export interface SpatialDescribeQuery {
  readonly scope: SpatialScope;
  /**
   * Optional caller budget. The bridge clamps it to its default operation
   * timeout so description shares the query's wall-time budget.
   */
  readonly timeoutMs?: number;
}

export const SPATIAL_DESCRIBE_QUERY_KEYS = ["scope", "timeoutMs"] as const;

export interface SpatialDescribeResult {
  readonly providerId: string;
  readonly spaces: readonly SpatialSpaceDescription[];
  readonly diagnostics: ResourceDiagnostics;
}

export const SPATIAL_DESCRIBE_RESULT_KEYS = [
  "providerId",
  "spaces",
  "diagnostics",
] as const;

/**
 * Limits for one fact read. They are the subset of the work limits that the
 * port itself can honor; analysis budgets remain in `SpatialWorkLimits`.
 */
export interface SpatialReadLimits {
  readonly maxElements: number;
  readonly maxPartitions: number;
  readonly maxSnapshotBytes: number;
  readonly maxResultBytes: number;
  readonly timeoutMs: number;
}

export const SPATIAL_READ_LIMITS_KEYS = [
  "maxElements",
  "maxPartitions",
  "maxSnapshotBytes",
  "maxResultBytes",
  "timeoutMs",
] as const;

export interface SpatialReadWindowQuery {
  readonly scope: SpatialScope;
  readonly target: SpatialReadTarget;
  readonly fields: readonly SpatialFactField[];
  readonly limits: SpatialReadLimits;
}

export const SPATIAL_READ_WINDOW_QUERY_KEYS = [
  "scope",
  "target",
  "fields",
  "limits",
] as const;

/**
 * One copied fact element. `coordinates` are frame axes for metric
 * representations and empty for pure topology. `version` is an opaque
 * per-element version when the backend provides one.
 *
 * Representation-specific optional facts stay optional:
 * - `height` is a surface height for heightfield samples and never implies
 *   empty space below it;
 * - `bounds`/`nativeRef`/`nativeKind` describe a native object and never mean
 *   the object was converted into cells.
 */
export interface SpatialElementFact {
  readonly partitionId: string;
  readonly coordinates: readonly number[];
  readonly state: SpatialElementState;
  readonly material?: string;
  readonly version?: string;
  readonly height?: number;
  readonly bounds?: SpatialBounds;
  readonly nativeRef?: ResourceRef;
  readonly nativeKind?: string;
}

export const SPATIAL_ELEMENT_FACT_KEYS = [
  "partitionId",
  "coordinates",
  "state",
  "material",
  "version",
  "height",
  "bounds",
  "nativeRef",
  "nativeKind",
] as const;

export const SPATIAL_PARTITION_READ_STATES = [
  "read",
  "not-resident",
  "unreadable",
  "unscanned",
] as const;

export type SpatialPartitionReadState =
  (typeof SPATIAL_PARTITION_READ_STATES)[number];

export interface SpatialPartitionSnapshot {
  readonly partitionId: string;
  readonly version: string;
  readonly state: SpatialPartitionReadState;
  readonly elementCount: number;
  readonly detail?: string;
}

export const SPATIAL_PARTITION_SNAPSHOT_KEYS = [
  "partitionId",
  "version",
  "state",
  "elementCount",
  "detail",
] as const;

/**
 * A boundary segment. Positions are compressed into axis-aligned spans; a
 * compressed segment must still retain enough information to decide whether
 * two adjacent partitions connect. It shares the projection span shape so a
 * boundary and a region summary cannot drift apart.
 */
export type SpatialBoundarySpan = SpatialElementSpan;

export const SPATIAL_BOUNDARY_SPAN_KEYS = SPATIAL_ELEMENT_SPAN_KEYS;

export const SPATIAL_INTERFACE_KINDS = ["opening", "transition-link"] as const;

export type SpatialInterfaceKind = (typeof SPATIAL_INTERFACE_KINDS)[number];

/**
 * A native or observed connection at a partition boundary. A transition link
 * across spaces (stairs, elevator, portal) must come from an explicit native
 * connection; proximity is not evidence of a link.
 */
export interface SpatialObservedInterface {
  readonly id: string;
  readonly kind: SpatialInterfaceKind;
  readonly partitionId: string;
  readonly direction: string;
  readonly spans: readonly SpatialBoundarySpan[];
  readonly targetSpaceId?: string;
  readonly targetPartitionId?: string;
  /**
   * Normalised connection direction supplied by the backend. When absent the
   * analyzer must not infer direction from free-form `direction` text or
   * conditions; it reports `unknown` instead of guessing.
   */
  readonly connectionDirection?: SpatialConnectionDirection;
  /**
   * Conditions under which the connection holds (for example a one-way
   * platform or a rule-bound transition). Empty means the backend declared
   * no condition, not that the connection is unconditional in every model.
   */
  readonly conditions?: readonly string[];
  readonly version?: string;
  readonly evidence?: readonly EvidenceRef[];
}

export const SPATIAL_OBSERVED_INTERFACE_KEYS = [
  "id",
  "kind",
  "partitionId",
  "direction",
  "spans",
  "targetSpaceId",
  "targetPartitionId",
  "connectionDirection",
  "conditions",
  "version",
  "evidence",
] as const;

/**
 * Immutable, bounded snapshot of a fact window. The bridge copies it before
 * analysis and revalidates dependencies before publishing a projection.
 */
export interface SpatialWindowSnapshot {
  readonly scope: SpatialScope;
  readonly revision: string;
  readonly sourceEpoch: string;
  readonly elements: readonly SpatialElementFact[];
  readonly partitions: readonly SpatialPartitionSnapshot[];
  readonly interfaces: readonly SpatialObservedInterface[];
  readonly coverage: SpatialCoverage;
  readonly truncated: boolean;
  readonly observedAt?: number;
  readonly recordedAt?: number;
}

export const SPATIAL_WINDOW_SNAPSHOT_KEYS = [
  "scope",
  "revision",
  "sourceEpoch",
  "elements",
  "partitions",
  "interfaces",
  "coverage",
  "truncated",
  "observedAt",
  "recordedAt",
] as const;

export interface SpatialReadWindowResult {
  readonly snapshot: SpatialWindowSnapshot;
  readonly diagnostics: ResourceDiagnostics;
}

export const SPATIAL_READ_WINDOW_RESULT_KEYS = [
  "snapshot",
  "diagnostics",
] as const;

export interface SpatialValidateRefsQuery {
  readonly scope: SpatialScope;
  readonly dependencies: readonly SpatialDependencyRef[];
  /**
   * Optional caller budget. The bridge clamps it to its default operation
   * timeout so validation shares the query's wall-time budget.
   */
  readonly timeoutMs?: number;
}

export const SPATIAL_VALIDATE_REFS_QUERY_KEYS = [
  "scope",
  "dependencies",
  "timeoutMs",
] as const;

export const SPATIAL_REF_STATUSES = [
  "unchanged",
  "changed",
  "unavailable",
  "unverifiable",
] as const;

export type SpatialRefStatus = (typeof SPATIAL_REF_STATUSES)[number];

export interface SpatialRefValidation {
  readonly dependency: SpatialDependencyRef;
  readonly status: SpatialRefStatus;
  readonly observedVersion?: string;
  readonly detail?: string;
}

export const SPATIAL_REF_VALIDATION_KEYS = [
  "dependency",
  "status",
  "observedVersion",
  "detail",
] as const;

export interface SpatialValidateRefsResult {
  /** Epoch against which the refs were validated. */
  readonly referenceEpoch: string;
  readonly results: readonly SpatialRefValidation[];
  readonly diagnostics: ResourceDiagnostics;
}

export const SPATIAL_VALIDATE_REFS_RESULT_KEYS = [
  "referenceEpoch",
  "results",
  "diagnostics",
] as const;

export const SPATIAL_CHANGE_KINDS = [
  "partition",
  "element",
  "space",
  "frame",
  "residency",
] as const;

export type SpatialChangeKind = (typeof SPATIAL_CHANGE_KINDS)[number];

export interface SpatialFactChange {
  readonly kind: SpatialChangeKind;
  readonly id: string;
  readonly version?: string;
  readonly spaceId?: string;
}

export const SPATIAL_FACT_CHANGE_KEYS = [
  "kind",
  "id",
  "version",
  "spaceId",
] as const;

/**
 * Change notification. It only marks dependants dirty; it never carries
 * analysis results, model calls or gameplay decisions.
 */
export interface SpatialChangeBatch {
  readonly scope: SpatialScope;
  readonly sourceEpoch: string;
  readonly sequence?: string;
  readonly changes: readonly SpatialFactChange[];
}

export const SPATIAL_CHANGE_BATCH_KEYS = [
  "scope",
  "sourceEpoch",
  "sequence",
  "changes",
] as const;

export type SpatialChangeListener = (
  batch: SpatialChangeBatch,
) => void | Promise<void>;

export interface SpatialSubscription {
  close(): Promise<void>;
}

/** Trusted context for a port call. The scope is supplied by composition. */
export interface SpatialCallContext extends DomainCallContext {
  readonly spatialScope: SpatialScope;
}

export type SpatialFactsContext = SpatialCallContext;

export const SPATIAL_FACTS_CONTEXT_KEYS = [
  "scope",
  "actorId",
  "signal",
  "spatialScope",
] as const;

export const SPATIAL_ANCHOR_CATEGORIES = [
  "station",
  "container",
  "resource",
  "place",
] as const;

export type SpatialAnchorCategory = (typeof SPATIAL_ANCHOR_CATEGORIES)[number];

export const SPATIAL_ANCHOR_ORIGINS = [
  "self_placed",
  "observed",
] as const;

export type SpatialAnchorOrigin = (typeof SPATIAL_ANCHOR_ORIGINS)[number];

/**
 * One previously observed semantic anchor persisted by a spatial backend.
 * Only physically observed anchors are returned; unobserved areas stay unknown.
 */
export interface SpatialAnchorFact {
  readonly id: string;
  readonly category: SpatialAnchorCategory;
  readonly label: string;
  readonly coordinates: readonly number[];
  /**
   * A positive radius in spatial units marks `coordinates` as the reference
   * for an approximate area within that radius. Exact targets omit this field.
   */
  readonly approximateRadius?: number;
  /**
   * Positive integer count of observed units aggregated into this anchor.
   * A count of `1` indicates an isolated unit. Larger counts indicate a cluster or patch.
   */
  readonly observedCount?: number;
  readonly observedAt: number;
  readonly stale?: boolean;
  /**
   * `self_placed` records placement or creation by the Agent's own verified
   * action. `observed` records observation without confirmed self-placement.
   * Omitted when the backend does not report origin.
   */
  readonly origin?: SpatialAnchorOrigin;
  readonly note?: string;
}

export const SPATIAL_ANCHOR_FACT_KEYS = [
  "id",
  "category",
  "label",
  "coordinates",
  "approximateRadius",
  "observedCount",
  "observedAt",
  "stale",
  "origin",
  "note",
] as const;

export interface SpatialAnchorCount {
  readonly category: SpatialAnchorCategory;
  readonly label: string;
  readonly count: number;
}

export const SPATIAL_ANCHOR_COUNT_KEYS = ["category", "label", "count"] as const;

export interface SpatialAnchorSearchQuery {
  readonly scope: SpatialScope;
  /** Optional lexical filter matched against anchor labels or categories. */
  readonly query?: string;
  /** Optional reference position used to sort nearest anchors first. */
  readonly center?: readonly number[];
  /** The bridge rounds this down and clamps it to the supported count. */
  readonly limit?: number;
  /** Positive integer budget in milliseconds, capped by the bridge. */
  readonly timeoutMs?: number;
}

export interface SpatialAnchorSearchResult {
  readonly anchors: readonly SpatialAnchorFact[];
  readonly truncated: boolean;
  /** Observed anchors matching the search before applying the row limit. */
  readonly totalMatched?: number;
  /** Up to 64 category and label counts over matches before the row limit. */
  readonly labelCounts?: readonly SpatialAnchorCount[];
  readonly diagnostics: ResourceDiagnostics;
}

export const SPATIAL_ANCHOR_SEARCH_RESULT_KEYS = [
  "anchors",
  "truncated",
  "totalMatched",
  "labelCounts",
  "diagnostics",
] as const;

/**
 * Coarse, representation-agnostic digest of one observed spatial partition
 * (e.g., a 3D voxel section, 2D grid chunk, layered room sector, or topology
 * region). All morphological and activity facets are optional so each backend
 * reports only properties that genuinely exist in its representation.
 */
export interface SpatialPartitionSummary {
  readonly partitionId: string;
  readonly bounds?: SpatialBounds;
  readonly center: readonly number[];
  readonly observedAt: number;
  readonly stale?: boolean;
  /** Fraction of partition elements observed (0..1). */
  readonly observedRatio?: number;
  /** Count of observed open/traversable space elements. */
  readonly openCount?: number;
  /** Fraction of open space that is enclosed (e.g., roofed cavity or walled interior) (0..1). */
  readonly enclosedRatio?: number;
  /** Largest contiguous horizontal span (e.g., inscribed square width) of open space. */
  readonly maxHorizontalSpan?: number;
  /** Observed vertical clearance range `[min, max]` in open space (3D/layered spaces). */
  readonly verticalClearanceRange?: readonly [number, number];
  /** Count of standable/walkable elements. */
  readonly walkableCount?: number;
  /** Observed open-space elevation range `[min, max]` along the vertical axis. */
  readonly elevationRange?: readonly [number, number];
  /** Surface/walkable elevation relief (`max - min`), distinguishing flat vs steep terrain. */
  readonly terrainRelief?: number;
  /** Opaque domain material/medium/feature tags mapped to positive observed counts. */
  readonly tags?: Readonly<Record<string, number>>;
  /** Fraction of elements traversed by the Agent (0..1). */
  readonly traversedRatio?: number;
  /** Fraction of elements modified by the Agent (0..1). */
  readonly modifiedRatio?: number;
  /** Fraction of observed open space bordering unobserved space (0..1). */
  readonly frontierRatio?: number;
  /** Optional opaque hazard or event tags observed in this partition. */
  readonly hazardTags?: readonly string[];
}

export const SPATIAL_PARTITION_SUMMARY_KEYS = [
  "partitionId",
  "bounds",
  "center",
  "observedAt",
  "stale",
  "observedRatio",
  "openCount",
  "enclosedRatio",
  "maxHorizontalSpan",
  "verticalClearanceRange",
  "walkableCount",
  "elevationRange",
  "terrainRelief",
  "tags",
  "traversedRatio",
  "modifiedRatio",
  "frontierRatio",
  "hazardTags",
] as const;

export interface SpatialReadPartitionSummariesQuery {
  readonly scope: SpatialScope;
  /** Optional reference position used to prioritize nearer partitions when capped. */
  readonly center?: readonly number[];
  /** Maximum partitions to return, clamped by the bridge. */
  readonly maxPartitions?: number;
  /** Positive integer budget in milliseconds, capped by the bridge. */
  readonly timeoutMs?: number;
}

export const SPATIAL_READ_PARTITION_SUMMARIES_QUERY_KEYS = [
  "scope",
  "center",
  "maxPartitions",
  "timeoutMs",
] as const;

export interface SpatialReadPartitionSummariesResult {
  readonly summaries: readonly SpatialPartitionSummary[];
  readonly truncated: boolean;
  /** Total observed partitions available in this scope before applying caps. */
  readonly totalPartitions?: number;
  readonly diagnostics: ResourceDiagnostics;
}

export const SPATIAL_READ_PARTITION_SUMMARIES_RESULT_KEYS = [
  "summaries",
  "truncated",
  "totalPartitions",
  "diagnostics",
] as const;

/**
 * Read-only fact port. `describe`, `readWindow` and `validateRefs` are
 * mandatory for a usable backend; change subscription, anchor search and
 * partition summary reads are optional. Without a subscription, a consumer
 * must validate its dependencies before reusing any cached result; the read
 * itself does not claim freshness.
 */
export interface SpatialFactsPort {
  describe(
    query: SpatialDescribeQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialDescribeResult>;

  readWindow(
    query: SpatialReadWindowQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialReadWindowResult>;

  validateRefs(
    query: SpatialValidateRefsQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialValidateRefsResult>;

  subscribeChanges?(
    listener: SpatialChangeListener,
    context: SpatialFactsContext,
  ): Promise<SpatialSubscription>;

  searchAnchors?(
    query: SpatialAnchorSearchQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialAnchorSearchResult>;

  readPartitionSummaries?(
    query: SpatialReadPartitionSummariesQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialReadPartitionSummariesResult>;
}

/** Fixed counts and byte caps applied at the L5 consumption boundary. */
export const SPATIAL_FACTS_LIMITS = Object.freeze({
  maxDependencyRefs: 2_048,
  maxSpacesPerDescription: 64,
  maxSeeds: 64,
  maxTopologyHops: 64,
  maxHalo: 8,
  maxElementsPerRead: 262_144,
  maxPartitionsPerRead: 4_096,
  maxSnapshotBytes: 64 * 1024 * 1024,
  maxResultBytes: 32 * 1024 * 1024,
  maxTimeoutMs: 60_000,
  defaultOperationTimeoutMs: 5_000,
  maxChangeBatchItems: 4_096,
  maxConcurrentReads: 2,
  maxQueuedReads: 8,
  /** Sanity bound on one axis of a metric read window. */
  maxRangePerAxis: 1_024,
  maxLimitations: 32,
  maxConditions: 32,
  maxGeometryPredicates: 32,
  maxIssues: 64,
  maxProviderIds: 64,
  maxTagsPerSummary: 32,
  maxHazardTagsPerSummary: 16,
  maxRecallTags: 16,
  maxRecallRegions: 16,
});

export type SpatialFactsLimits = typeof SPATIAL_FACTS_LIMITS;

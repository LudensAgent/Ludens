/**
 * Spatial output records: projections, entities, assessments and relations.
 *
 * Three records stay separate (implementation guide §5.1):
 * - `SpatialProjection`: reconstructable bounded view, cacheable/evictable;
 * - `SpatialEntity`: long-lived identity, no geometry copy;
 * - `SpatialAssessment`: a judgement with evidence and applicable versions.
 *
 * Geometry, topology, organization and interpretation are independent views;
 * a query may request some views and bypass intermediate ones. Unknown is a
 * first-class value, never "empty", "open" or "not connected".
 */

import type {
  Confidence,
  EvidenceRef,
  Freshness,
  Provenance,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialBounds,
  SpatialCoverage,
  SpatialCoverageGapReason,
  SpatialDependencyRef,
  SpatialRepresentationKind,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";

export const SPATIAL_VIEWS = [
  "geometry",
  "topology",
  "organization",
  "interpretation",
] as const;

export type SpatialView = (typeof SPATIAL_VIEWS)[number];

export const SPATIAL_COMPLETION_STATUSES = [
  "complete",
  "partial",
  "unsupported",
  "cancelled",
  "failed",
] as const;

export type SpatialCompletionStatus =
  (typeof SPATIAL_COMPLETION_STATUSES)[number];

export const SPATIAL_PARTIAL_REASONS = [
  "read",
  "budget",
  "version-conflict",
  "pagination",
  "halo",
  "capability",
] as const;

export type SpatialPartialReason = (typeof SPATIAL_PARTIAL_REASONS)[number];

export const SPATIAL_ASSESSMENT_STATUSES = [
  "supported",
  "hypothesis",
  "contradicted",
  "undetermined",
] as const;

/**
 * Judgement about a relation, type or function. `complete + undetermined` is
 * a valid result: the algorithm finished but the evidence is insufficient.
 */
export type SpatialAssessmentStatus =
  (typeof SPATIAL_ASSESSMENT_STATUSES)[number];

export const SPATIAL_REFERENCE_VALIDITIES = [
  "valid",
  "changed",
  "unverifiable",
] as const;

export type SpatialReferenceValidity =
  (typeof SPATIAL_REFERENCE_VALIDITIES)[number];

export interface SpatialProjectionRef extends ResourceRef {
  readonly resourceType: "spatial-projection";
}

export interface SpatialEntityRef extends ResourceRef {
  readonly resourceType: "spatial-entity";
}

export interface SpatialAssessmentRef extends ResourceRef {
  readonly resourceType: "spatial-assessment";
}

/**
 * A compressed run of elements along one axis. `fixed` holds the coordinates
 * of every other axis for a 3D row. `offset` is a convenience copy of the
 * first fixed coordinate for 2D rows; it is not an independent fact, so
 * consumers must prefer `fixed` when both are present. Neither implies a wall
 * or a connection by itself.
 */
export interface SpatialElementSpan {
  readonly axis: number;
  readonly offset: number;
  readonly from: number;
  readonly to: number;
  readonly fixed?: readonly number[];
}

export const SPATIAL_ELEMENT_SPAN_KEYS = [
  "axis",
  "offset",
  "from",
  "to",
  "fixed",
] as const;

export const SPATIAL_REGION_KINDS = ["free", "occupied"] as const;

export type SpatialRegionKind = (typeof SPATIAL_REGION_KINDS)[number];

/**
 * A locally labeled component. For metric representations `spans` compress
 * membership; `bounds` is a coarse locator only and never proves
 * containment, intersection or connectivity by itself.
 */
export interface SpatialRegionSummary {
  readonly id: string;
  readonly label: number;
  readonly kind: SpatialRegionKind;
  readonly spaceId: string;
  readonly partitionIds: readonly string[];
  readonly elementCount: number;
  readonly spans: readonly SpatialElementSpan[];
  readonly bounds?: SpatialBounds;
  readonly connectedComponentId?: string;
}

export const SPATIAL_REGION_SUMMARY_KEYS = [
  "id",
  "label",
  "kind",
  "spaceId",
  "partitionIds",
  "elementCount",
  "spans",
  "bounds",
  "connectedComponentId",
] as const;

export const SPATIAL_BOUNDARY_DIRECTIONS = [
  "min-x",
  "max-x",
  "min-y",
  "max-y",
  "min-z",
  "max-z",
  "topology",
] as const;

export type SpatialBoundaryDirection =
  (typeof SPATIAL_BOUNDARY_DIRECTIONS)[number];

export interface SpatialBoundary {
  readonly id: string;
  readonly partitionId: string;
  readonly direction: SpatialBoundaryDirection;
  readonly spans: readonly SpatialElementSpan[];
  readonly targetPartitionId?: string;
  readonly regionId?: string;
  readonly version?: string;
  readonly evidence?: readonly EvidenceRef[];
}

export const SPATIAL_BOUNDARY_KEYS = [
  "id",
  "partitionId",
  "direction",
  "spans",
  "targetPartitionId",
  "regionId",
  "version",
  "evidence",
] as const;

export interface SpatialUnknownArea {
  readonly id: string;
  readonly partitionIds: readonly string[];
  readonly elementCount: number;
  readonly reason: SpatialCoverageGapReason;
  readonly boundary: "window" | "seam" | "unread";
}

export const SPATIAL_UNKNOWN_AREA_KEYS = [
  "id",
  "partitionIds",
  "elementCount",
  "reason",
  "boundary",
] as const;

export const SPATIAL_MEASUREMENT_KINDS = [
  "extent",
  "clearance",
  "distance",
  "height",
  "slope",
] as const;

export type SpatialMeasurementKind =
  (typeof SPATIAL_MEASUREMENT_KINDS)[number];

/**
 * A metric measurement. Metric values exist only for metric frames; pure
 * topology returns no distance/area/heading. `accuracy` is the source's error
 * bound, not a confidence score.
 */
export interface SpatialMeasurement {
  readonly id: string;
  readonly kind: SpatialMeasurementKind;
  readonly value: number;
  readonly unit: string;
  readonly frameRef?: ResourceRef;
  readonly accuracy?: number;
}

export const SPATIAL_MEASUREMENT_KEYS = [
  "id",
  "kind",
  "value",
  "unit",
  "frameRef",
  "accuracy",
] as const;

/**
 * A summarised surface patch for heightfield-like facts. It describes only
 * observed samples: a single height function never proves that no space exists
 * below the surface. `minSlope`/`maxSlope` are supplied only when the frame and
 * sample spacing make a slope well-defined.
 */
export interface SpatialSurfaceSummary {
  readonly id: string;
  readonly spaceId: string;
  readonly partitionIds: readonly string[];
  readonly elementCount: number;
  readonly minHeight: number;
  readonly maxHeight: number;
  readonly meanHeight?: number;
  readonly minSlope?: number;
  readonly maxSlope?: number;
  readonly bounds?: SpatialBounds;
}

export const SPATIAL_SURFACE_SUMMARY_KEYS = [
  "id",
  "spaceId",
  "partitionIds",
  "elementCount",
  "minHeight",
  "maxHeight",
  "meanHeight",
  "minSlope",
  "maxSlope",
  "bounds",
] as const;

export const SPATIAL_OBJECT_STATES = [
  "present",
  "absent",
  "unknown",
  "unavailable",
] as const;

export type SpatialObjectState = (typeof SPATIAL_OBJECT_STATES)[number];

/**
 * A native object observed through an object-oriented backend. It keeps the
 * backend's own reference and optional bounds; it does not rasterise the
 * object into cells or claim surface/volume detail the backend did not expose.
 */
export interface SpatialObjectSummary {
  readonly id: string;
  readonly spaceId: string;
  readonly nativeRef?: ResourceRef;
  readonly nativeKind?: string;
  readonly state: SpatialObjectState;
  readonly partitionIds: readonly string[];
  readonly bounds?: SpatialBounds;
}

export const SPATIAL_OBJECT_SUMMARY_KEYS = [
  "id",
  "spaceId",
  "nativeRef",
  "nativeKind",
  "state",
  "partitionIds",
  "bounds",
] as const;

/**
 * Geometry view. Grid/voxel analyzers produce regions and spans; heightfield
 * analyzers produce surfaces; native-geometry analyzers produce objects. No
 * representation is forced to populate another representation's fields.
 */
export interface SpatialGeometryView {
  readonly representation: SpatialRepresentationKind;
  readonly freeRegions: readonly SpatialRegionSummary[];
  readonly boundaries: readonly SpatialBoundary[];
  readonly unknowns: readonly SpatialUnknownArea[];
  readonly measurements?: readonly SpatialMeasurement[];
  readonly surfaces?: readonly SpatialSurfaceSummary[];
  readonly objects?: readonly SpatialObjectSummary[];
}

export const SPATIAL_GEOMETRY_VIEW_KEYS = [
  "representation",
  "freeRegions",
  "boundaries",
  "unknowns",
  "measurements",
  "surfaces",
  "objects",
] as const;

export const SPATIAL_CONNECTION_RELATIONS = [
  "geometrically_connected",
  "transition_link",
] as const;

export type SpatialConnectionRelation =
  (typeof SPATIAL_CONNECTION_RELATIONS)[number];

export const SPATIAL_CONNECTION_DIRECTIONS = [
  "bidirectional",
  "forward",
  "backward",
  "unknown",
] as const;

export type SpatialConnectionDirection =
  (typeof SPATIAL_CONNECTION_DIRECTIONS)[number];

export interface SpatialTopologyNode {
  readonly id: string;
  readonly spaceId: string;
  readonly regionId?: string;
  readonly kind: "region" | "space" | "transition";
}

export const SPATIAL_TOPOLOGY_NODE_KEYS = [
  "id",
  "spaceId",
  "regionId",
  "kind",
] as const;

/**
 * A topological edge. `candidate` edges are not proofs of connection. A
 * sealed or unknown seam never becomes a confirmed connecting edge.
 */
export interface SpatialTopologyEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly relation: SpatialConnectionRelation;
  readonly direction: SpatialConnectionDirection;
  readonly candidate: boolean;
  readonly location?: readonly SpatialElementSpan[];
  readonly conditions?: readonly string[];
  readonly evidence?: readonly EvidenceRef[];
}

export const SPATIAL_TOPOLOGY_EDGE_KEYS = [
  "id",
  "from",
  "to",
  "relation",
  "direction",
  "candidate",
  "location",
  "conditions",
  "evidence",
] as const;

export interface SpatialUnknownSeam {
  readonly id: string;
  readonly partitionId: string;
  readonly neighborPartitionId: string;
  readonly direction: SpatialBoundaryDirection;
  readonly reason: SpatialCoverageGapReason;
}

export const SPATIAL_UNKNOWN_SEAM_KEYS = [
  "id",
  "partitionId",
  "neighborPartitionId",
  "direction",
  "reason",
] as const;

export interface SpatialTopologyView {
  readonly nodes: readonly SpatialTopologyNode[];
  readonly edges: readonly SpatialTopologyEdge[];
  readonly unknownSeams: readonly SpatialUnknownSeam[];
}

export const SPATIAL_TOPOLOGY_VIEW_KEYS = [
  "nodes",
  "edges",
  "unknownSeams",
] as const;

export const SPATIAL_SCALE_LEVELS = [
  "detail",
  "unit",
  "structure",
  "overview",
] as const;

export type SpatialScaleLevel = (typeof SPATIAL_SCALE_LEVELS)[number];

export const SPATIAL_RELATION_KINDS = [
  "geometrically_connected",
  "transition_link",
  "part_of",
  "grouped_with",
  "contains_component",
  "contains",
  "reachable_under",
  "serves_as",
  "belongs_to_structure",
  "supports",
] as const;

export type SpatialRelationKind = (typeof SPATIAL_RELATION_KINDS)[number];

/**
 * A semantic relation record. `contains` and `part_of` are organization
 * relations, not geometric containment. `supports` distinguishes geometric
 * below/contact from game-physics support. `reachable_under` depends on an
 * actor/motion model and rule version.
 */
export interface SpatialRelationRecord {
  readonly id: string;
  readonly kind: SpatialRelationKind;
  readonly from: string;
  readonly to: string;
  readonly assessment: SpatialAssessmentStatus;
  readonly conditions?: readonly string[];
  readonly frameRef?: ResourceRef;
  readonly evidence?: readonly EvidenceRef[];
  readonly version?: string;
}

export const SPATIAL_RELATION_RECORD_KEYS = [
  "id",
  "kind",
  "from",
  "to",
  "assessment",
  "conditions",
  "frameRef",
  "evidence",
  "version",
] as const;

export interface SpatialOrganizationGroup {
  readonly id: string;
  readonly level: SpatialScaleLevel;
  readonly parentId?: string;
  readonly memberIds: readonly string[];
  readonly memberCount: number;
  readonly note?: string;
  readonly evidence?: readonly EvidenceRef[];
}

export const SPATIAL_ORGANIZATION_GROUP_KEYS = [
  "id",
  "level",
  "parentId",
  "memberIds",
  "memberCount",
  "note",
  "evidence",
] as const;

export interface SpatialOrganizationView {
  readonly groups: readonly SpatialOrganizationGroup[];
  readonly relations: readonly SpatialRelationRecord[];
}

export const SPATIAL_ORGANIZATION_VIEW_KEYS = [
  "groups",
  "relations",
] as const;

/**
 * An uncalibrated match score must be named as such; it is not "87%
 * certain". `method` records how the score was produced.
 */
export interface SpatialMatchScore {
  readonly value: number;
  readonly method: string;
}

export const SPATIAL_MATCH_SCORE_KEYS = ["value", "method"] as const;

export const SPATIAL_VERIFICATION_STATUSES = [
  "complete",
  "partial",
  "not-run",
] as const;

export type SpatialVerificationStatus =
  (typeof SPATIAL_VERIFICATION_STATUSES)[number];

export interface SpatialVerification {
  readonly status: SpatialVerificationStatus;
  readonly remainingQueries?: readonly string[];
}

export const SPATIAL_VERIFICATION_KEYS = [
  "status",
  "remainingQueries",
] as const;

/**
 * A structure hypothesis. The prototype may generate candidates and further
 * observation requests; it must never fill in unobserved rooms, chests,
 * enemies, resources, exits or coordinates.
 */
export interface SpatialInterpretationCandidate {
  readonly id: string;
  readonly namespace: string;
  readonly archetypeId: string;
  readonly label: string;
  readonly assessment: SpatialAssessmentStatus;
  readonly supportingEvidence: readonly EvidenceRef[];
  readonly contradictingEvidence: readonly EvidenceRef[];
  readonly unobservedFeatures: readonly string[];
  readonly matchScore?: SpatialMatchScore;
  readonly verification?: SpatialVerification;
}

export const SPATIAL_INTERPRETATION_CANDIDATE_KEYS = [
  "id",
  "namespace",
  "archetypeId",
  "label",
  "assessment",
  "supportingEvidence",
  "contradictingEvidence",
  "unobservedFeatures",
  "matchScore",
  "verification",
] as const;

export interface SpatialInterpretationView {
  readonly candidates: readonly SpatialInterpretationCandidate[];
  readonly knowledgeDependencies: readonly SpatialDependencyRef[];
  readonly modelCalls: number;
  readonly notes?: readonly string[];
}

export const SPATIAL_INTERPRETATION_VIEW_KEYS = [
  "candidates",
  "knowledgeDependencies",
  "modelCalls",
  "notes",
] as const;

/**
 * A request for more evidence. It is not an action command and cannot move,
 * turn or enter unknown space.
 */
export interface SpatialInformationNeed {
  readonly id: string;
  readonly question: string;
  readonly missingEvidence: string;
  readonly suggestedObservation: string;
  readonly target?: ResourceRef;
}

export const SPATIAL_INFORMATION_NEED_KEYS = [
  "id",
  "question",
  "missingEvidence",
  "suggestedObservation",
  "target",
] as const;

export const SPATIAL_PROJECTION_KEYS = [
  "ref",
  "scope",
  "views",
  "completion",
  "partialReasons",
  "coverage",
  "assessment",
  "validity",
  "dependencies",
  "algorithmVersion",
  "evidence",
  "provenance",
  "freshness",
  "createdAt",
  "expiresAt",
  "geometry",
  "topology",
  "organization",
  "interpretation",
  "informationNeeds",
] as const;

/**
 * A reconstructable derived view. It is not authoritative world state and is
 * not a second writable map. Its ref is versioned and may be evicted.
 */
export interface SpatialProjection {
  readonly ref: SpatialProjectionRef;
  readonly scope: SpatialScope;
  readonly views: readonly SpatialView[];
  readonly completion: SpatialCompletionStatus;
  readonly partialReasons?: readonly SpatialPartialReason[];
  readonly coverage: SpatialCoverage;
  readonly assessment: SpatialAssessmentStatus;
  readonly validity: SpatialReferenceValidity;
  readonly dependencies: readonly SpatialDependencyRef[];
  readonly algorithmVersion: string;
  readonly evidence: readonly EvidenceRef[];
  readonly provenance: Provenance;
  readonly freshness: Freshness;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly geometry?: SpatialGeometryView;
  readonly topology?: SpatialTopologyView;
  readonly organization?: SpatialOrganizationView;
  readonly interpretation?: SpatialInterpretationView;
  readonly informationNeeds?: readonly SpatialInformationNeed[];
}

export const SPATIAL_ENTITY_LIFECYCLES = [
  "active",
  "merged",
  "split",
  "unobserved",
  "gone",
  "archived",
] as const;

/**
 * Long-lived entity lifecycle. `unobserved` is not `gone`: losing a cache or
 * failing a read never destroys an entity. `merged`/`split` keep evidence and
 * bounded aliases.
 */
export type SpatialEntityLifecycle =
  (typeof SPATIAL_ENTITY_LIFECYCLES)[number];

export const SPATIAL_ENTITY_KINDS = [
  "region",
  "location",
  "structure",
] as const;

export type SpatialEntityKind = (typeof SPATIAL_ENTITY_KINDS)[number];

export interface SpatialEntityAnchor {
  readonly kind: "partition" | "element" | "native" | "observation";
  readonly id: string;
  readonly spaceId: string;
  readonly nativeRef?: ResourceRef;
}

export const SPATIAL_ENTITY_ANCHOR_KEYS = [
  "kind",
  "id",
  "spaceId",
  "nativeRef",
] as const;

export interface SpatialEntityAlias {
  readonly aliasId: string;
  readonly reason: "merge" | "rename" | "split";
  readonly since: number;
}

export const SPATIAL_ENTITY_ALIAS_KEYS = [
  "aliasId",
  "reason",
  "since",
] as const;

export interface SpatialEntity {
  readonly ref: SpatialEntityRef;
  readonly scope: SpatialScope;
  readonly kind: SpatialEntityKind;
  readonly name?: string;
  readonly lifecycle: SpatialEntityLifecycle;
  readonly projectionRefs: readonly SpatialProjectionRef[];
  readonly anchors: readonly SpatialEntityAnchor[];
  readonly nativeRef?: ResourceRef;
  readonly aliases: readonly SpatialEntityAlias[];
  readonly evidence: readonly EvidenceRef[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export const SPATIAL_ENTITY_KEYS = [
  "ref",
  "scope",
  "kind",
  "name",
  "lifecycle",
  "projectionRefs",
  "anchors",
  "nativeRef",
  "aliases",
  "evidence",
  "createdAt",
  "updatedAt",
] as const;

/**
 * A judgement record tied to the versions it was made against. It can become
 * stale or be superseded; it never silently describes a newer projection.
 */
export interface SpatialAssessment {
  readonly ref: SpatialAssessmentRef;
  readonly scope: SpatialScope;
  readonly subjectRefs: readonly ResourceRef[];
  readonly status: SpatialAssessmentStatus;
  readonly confidence?: Confidence;
  readonly evidence: readonly EvidenceRef[];
  readonly validity: SpatialReferenceValidity;
  readonly basedOnRevision: string;
  readonly createdAt: number;
  readonly supersededBy?: ResourceRef;
  readonly informationNeeds?: readonly SpatialInformationNeed[];
}

export const SPATIAL_ASSESSMENT_KEYS = [
  "ref",
  "scope",
  "subjectRefs",
  "status",
  "confidence",
  "evidence",
  "validity",
  "basedOnRevision",
  "createdAt",
  "supersededBy",
  "informationNeeds",
] as const;

export const SPATIAL_COMPARISON_MODES = [
  "snapshots",
  "change-summary",
  "unavailable",
] as const;

export type SpatialComparisonMode =
  (typeof SPATIAL_COMPARISON_MODES)[number];

export const SPATIAL_COMPARISON_CHANGE_KINDS = [
  "appeared",
  "disappeared",
  "changed",
  "unknown",
] as const;

export type SpatialComparisonChangeKind =
  (typeof SPATIAL_COMPARISON_CHANGE_KINDS)[number];

export interface SpatialComparisonChange {
  readonly kind: SpatialComparisonChangeKind;
  readonly subject: string;
  readonly detail?: string;
}

export const SPATIAL_COMPARISON_CHANGE_KEYS = [
  "kind",
  "subject",
  "detail",
] as const;

/**
 * Version comparison. When exhaustive history is unavailable the mode is
 * `unavailable`; current content is never substituted for an old version.
 */
export interface SpatialComparison {
  readonly mode: SpatialComparisonMode;
  readonly changes: readonly SpatialComparisonChange[];
  readonly note?: string;
}

export const SPATIAL_COMPARISON_KEYS = ["mode", "changes", "note"] as const;

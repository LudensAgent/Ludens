/**
 * Spatial identity, frame and work-limit contracts for L5.4 Spatial Cognition.
 *
 * Spatial Cognition consumes read-only facts owned by a native/spatial backend.
 * These types describe world/space/frame identity and representation
 * capabilities without assuming that every game is a voxel world, has three
 * coordinate axes, or can answer metric questions.
 *
 * Identity rules mirror L3/ADR 0024: `worldKey`, `worldId`, `generation`,
 * `sourceEpoch`, `adapterId` and `packageId` are distinct facts and are never
 * derived from one another. The trusted composition supplies the binding; this
 * module only verifies that a request matches it.
 */

import type { ResourceRef } from "@ludensagent/cognitive-resources/contracts/types";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";

export const SPATIAL_REPRESENTATIONS = [
  "grid-2d",
  "layered",
  "heightfield",
  "voxel-3d",
  "native-geometry",
  "topology",
] as const;

export type SpatialRepresentationKind =
  (typeof SPATIAL_REPRESENTATIONS)[number];

export const SPATIAL_FRAME_KINDS = [
  "metric-2d",
  "metric-3d",
  "topology",
] as const;

export type SpatialFrameKind = (typeof SPATIAL_FRAME_KINDS)[number];

export const SPATIAL_DIRECTIONS = [
  "+x",
  "-x",
  "+y",
  "-y",
  "+z",
  "-z",
  "unknown",
] as const;

export type SpatialDirection = (typeof SPATIAL_DIRECTIONS)[number];

/**
 * One coordinate axis. Topology frames have no axes. A metric frame names its
 * axes explicitly so "up" is never inferred from screen or array order.
 */
export interface SpatialAxis {
  readonly name: string;
  readonly unit?: string;
  readonly direction?: SpatialDirection;
}

export const SPATIAL_FRAME_TRANSFORM_KINDS = [
  "rigid",
  "affine",
  "non-rigid",
  "unknown",
] as const;

export type SpatialFrameTransformKind =
  (typeof SPATIAL_FRAME_TRANSFORM_KINDS)[number];

/**
 * Reference to an explicit transform between two frames. The transform has
 * its own version and error bound; a non-rigid or unknown transform never
 * masquerades as an exact Euclidean conversion, and L5.4 does not compute
 * cross-frame relationships without one.
 */
export interface SpatialFrameTransformRef {
  readonly targetFrameRef: ResourceRef;
  readonly transformRef: ResourceRef;
  readonly kind: SpatialFrameTransformKind;
  readonly revision?: string;
  readonly accuracy?: number;
}

export const SPATIAL_FRAME_TRANSFORM_KEYS = [
  "targetFrameRef",
  "transformRef",
  "kind",
  "revision",
  "accuracy",
] as const;

export const SPATIAL_FRAME_KEYS = [
  "kind",
  "axes",
  "unit",
  "origin",
  "resolution",
  "orientation",
  "up",
  "revision",
  "accuracy",
  "transforms",
] as const;

/**
 * Frame contract. `revision` is opaque; `accuracy` is a non-negative error
 * bound in the frame unit when the source can provide one. A frame revision
 * change invalidates derived measurements that depended on it. Cross-frame
 * work requires an explicit `transforms` entry with its own version/error.
 */
export interface SpatialFrame {
  readonly kind: SpatialFrameKind;
  readonly axes: readonly SpatialAxis[];
  readonly unit?: string;
  readonly origin?: readonly number[];
  readonly resolution?: number | readonly number[];
  readonly orientation?: string;
  readonly up?: SpatialDirection;
  readonly revision?: string;
  readonly accuracy?: number;
  readonly transforms?: readonly SpatialFrameTransformRef[];
}

/**
 * A single independently addressable space: a dimension, floor, scene or
 * native graph. Spaces do not overlap implicitly and their coordinates are
 * never subtracted across space boundaries.
 */
export interface SpatialScope {
  readonly worldId: string;
  readonly generation: string;
  readonly spaceId: string;
  readonly representation: SpatialRepresentationKind;
  readonly frameRef: ResourceRef;
  readonly sourceProviderId: string;
  readonly sourceEpoch: string;
  /** L3 environment identity fields, retained distinctly and never derived. */
  readonly worldKey?: string;
  readonly gameId?: string;
  /** Game/content version supplied by composition, never inferred. */
  readonly gameVersion?: string;
  readonly sourceId?: string;
  readonly adapterId?: string;
  readonly packageId?: string;
  readonly environmentBindingId?: string;
  readonly environmentRevision?: string;
}

export const SPATIAL_SCOPE_KEYS = [
  "worldId",
  "generation",
  "spaceId",
  "representation",
  "frameRef",
  "sourceProviderId",
  "sourceEpoch",
  "worldKey",
  "gameId",
  "gameVersion",
  "sourceId",
  "adapterId",
  "packageId",
  "environmentBindingId",
  "environmentRevision",
] as const;

/**
 * Trusted binding supplied by Core composition. It is never parsed from model
 * or tool payloads. `generation` is required: L5.4 must not normalize a missing
 * production generation to `"default"` and silently mix world resets.
 */
export interface SpatialWorldBinding {
  readonly worldId: string;
  readonly generation: string;
  readonly sourceProviderId: string;
  readonly sourceEpoch: string;
  readonly worldKey?: string;
  readonly gameId?: string;
  readonly gameVersion?: string;
  readonly sourceId?: string;
  readonly adapterId?: string;
  readonly packageId?: string;
  readonly environmentBindingId?: string;
  readonly environmentRevision?: string;
}

export const SPATIAL_WORLD_BINDING_KEYS = [
  "worldId",
  "generation",
  "sourceProviderId",
  "sourceEpoch",
  "worldKey",
  "gameId",
  "gameVersion",
  "sourceId",
  "adapterId",
  "packageId",
  "environmentBindingId",
  "environmentRevision",
] as const;

/**
 * Identity key for scope equality. It includes representation and the frame
 * identity (not its revision) so a context or snapshot from another
 * representation/frame cannot be mistaken for the requested scope. `worldKey`,
 * `gameId` and `sourceId` remain distinct from `worldId`/`sourceEpoch`.
 */
export function spatialScopeKey(scope: SpatialScope): string {
  return [
    scope.worldId,
    scope.generation,
    scope.spaceId,
    scope.representation,
    scope.frameRef.providerId,
    scope.frameRef.resourceType,
    scope.frameRef.resourceId,
    scope.sourceProviderId,
    scope.sourceEpoch,
    scope.worldKey ?? "",
    scope.gameId ?? "",
    scope.gameVersion ?? "",
    scope.sourceId ?? "",
  ].join("\u0000");
}

function mismatch(field: string): DomainProviderError {
  return new DomainProviderError(
    "permission_denied",
    `spatial scope ${field} does not match the trusted binding`,
    { details: { field } },
  );
}

/**
 * Verifies that a request scope belongs to the trusted binding. Required
 * fields must match exactly. Optional identity fields are also compared
 * exactly: a scope may not omit an identity the binding declares, nor add one
 * the binding does not, because either would let a request claim a binding
 * that composition never authorized. `sourceEpoch` is compared independently
 * from `generation` and never substitutes for it.
 */
export function assertSpatialBinding(
  scope: SpatialScope,
  binding: SpatialWorldBinding,
): void {
  if (scope.worldId !== binding.worldId) {
    throw mismatch("worldId");
  }
  if (scope.generation !== binding.generation) {
    throw mismatch("generation");
  }
  if (scope.sourceProviderId !== binding.sourceProviderId) {
    throw mismatch("sourceProviderId");
  }
  if (scope.sourceEpoch !== binding.sourceEpoch) {
    throw mismatch("sourceEpoch");
  }
  for (const field of [
    "worldKey",
    "gameId",
    "gameVersion",
    "sourceId",
    "adapterId",
    "packageId",
    "environmentBindingId",
    "environmentRevision",
  ] as const) {
    if (scope[field] !== binding[field]) {
      throw mismatch(field);
    }
  }
}

export const SPATIAL_DEPENDENCY_KINDS = [
  "space",
  "frame",
  "partition",
  "element",
  "unknown-range",
  "algorithm",
  "knowledge",
  "actor-model",
] as const;

export type SpatialDependencyKind =
  (typeof SPATIAL_DEPENDENCY_KINDS)[number];

/**
 * A declared dependency of a derived result. `version` is opaque and is
 * compared as a token, never as a subtractable integer. An `unknown-range`
 * dependency records that a negative/empty result also depended on the range
 * having been unobserved; new data entering that range must invalidate it.
 */
export interface SpatialDependencyRef {
  readonly kind: SpatialDependencyKind;
  readonly id: string;
  readonly version?: string;
  readonly spaceId?: string;
  readonly partitionId?: string;
}

export const SPATIAL_DEPENDENCY_KEYS = [
  "kind",
  "id",
  "version",
  "spaceId",
  "partitionId",
] as const;

export const SPATIAL_COVERAGE_GAP_REASONS = [
  "unobserved",
  "occluded",
  "not-resident",
  "read-failed",
  "budget-truncated",
  "unsupported",
  "window-outside",
  "version-conflict",
] as const;

export type SpatialCoverageGapReason =
  (typeof SPATIAL_COVERAGE_GAP_REASONS)[number];

export interface SpatialCoverageGap {
  readonly reason: SpatialCoverageGapReason;
  readonly dependency?: SpatialDependencyRef;
  readonly elementCount?: number;
  readonly detail?: string;
}

export const SPATIAL_COVERAGE_GAP_KEYS = [
  "reason",
  "dependency",
  "elementCount",
  "detail",
] as const;

export const SPATIAL_ELEMENT_STATES = [
  "empty",
  "occupied",
  "present",
  "unknown",
  "not-resident",
  "unreadable",
  "unscanned",
  "partial",
] as const;

/**
 * Observed element state. `empty` means the backend did observe the element
 * as empty. `unknown` means it was never observed or was occluded. They are
 * never interchangeable, and neither implies a collision conclusion.
 */
export type SpatialElementState = (typeof SPATIAL_ELEMENT_STATES)[number];

/**
 * Evidence coverage. Counts partition elements by their observed state so a
 * consumer can distinguish "nothing there", "not seen", "not resident",
 * "read failed", and "not scanned within budget".
 */
export interface SpatialCoverage {
  /** Stable descriptor such as `bounds-2d:0,0:15,15` or `topology:3 seeds/2 hops`. */
  readonly requestedExtent: string;
  readonly readExtent?: string;
  readonly elementCount: number;
  readonly observedEmpty: number;
  readonly observedOccupied: number;
  /**
   * Observed topology nodes/entities. Kept separate from occupancy so a
   * pure-topology backend never reports fabricated empty/occupied cells.
   */
  readonly observedPresent: number;
  readonly unknown: number;
  readonly notResident: number;
  readonly unreadable: number;
  readonly unscanned: number;
  readonly partitionsRead: number;
  readonly gaps: readonly SpatialCoverageGap[];
  readonly complete: boolean;
}

export const SPATIAL_COVERAGE_KEYS = [
  "requestedExtent",
  "readExtent",
  "elementCount",
  "observedEmpty",
  "observedOccupied",
  "observedPresent",
  "unknown",
  "notResident",
  "unreadable",
  "unscanned",
  "partitionsRead",
  "gaps",
  "complete",
] as const;

export interface SpatialBounds2 {
  readonly kind: "bounds-2d";
  readonly frameRef: ResourceRef;
  readonly min: readonly [number, number];
  readonly max: readonly [number, number];
}

export interface SpatialBounds3 {
  readonly kind: "bounds-3d";
  readonly frameRef: ResourceRef;
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export type SpatialBounds = SpatialBounds2 | SpatialBounds3;

export interface SpatialMetricWindow {
  readonly kind: "metric-window";
  readonly bounds: SpatialBounds;
  readonly halo?: number;
}

export interface SpatialTopologyWindow {
  readonly kind: "topology-neighborhood";
  readonly seeds: readonly string[];
  readonly maxHops: number;
}

export const SPATIAL_OBJECT_GEOMETRY_DETAILS = [
  "coarse",
  "surface",
  "exact-if-supported",
] as const;

export type SpatialObjectGeometryDetail =
  (typeof SPATIAL_OBJECT_GEOMETRY_DETAILS)[number];

/**
 * Object-oriented read target for native-geometry backends. It names native
 * objects directly instead of inventing a metric window, so an object scene
 * graph never has to be voxelized or given fabricated coordinates. The
 * backend decides which geometry detail it can answer; `exact-if-supported`
 * is a request, not a guarantee.
 */
export interface SpatialObjectTarget {
  readonly kind: "object";
  readonly objects: readonly ResourceRef[];
  readonly geometryDetail: SpatialObjectGeometryDetail;
}

export type SpatialReadTarget =
  | SpatialMetricWindow
  | SpatialTopologyWindow
  | SpatialObjectTarget;

/**
 * Per-query work limits. All stages (read, copy, analysis, relation
 * candidates, encoding) count against the same budget. Byte limits are
 * managed-payload limits, not process RSS promises.
 */
export interface SpatialWorkLimits {
  readonly maxElements: number;
  readonly maxPartitions: number;
  readonly maxGraphNodes: number;
  readonly maxGraphEdges: number;
  readonly maxRelationCandidates: number;
  readonly maxSnapshotBytes: number;
  readonly maxScratchBytes: number;
  readonly maxResultBytes: number;
  readonly maxModelCalls: number;
  readonly remainingWallTimeMs: number;
}

export const SPATIAL_DEFAULT_LIMITS: SpatialWorkLimits = Object.freeze({
  maxElements: 32_768,
  maxPartitions: 256,
  maxGraphNodes: 4_096,
  maxGraphEdges: 16_384,
  maxRelationCandidates: 1_024,
  maxSnapshotBytes: 32 * 1024 * 1024,
  maxScratchBytes: 32 * 1024 * 1024,
  maxResultBytes: 8 * 1024 * 1024,
  maxModelCalls: 0,
  remainingWallTimeMs: 4_000,
});

/** Parser ceiling for an explicitly enlarged query. */
export const SPATIAL_WORK_LIMIT_CEILINGS = Object.freeze({
  maxElements: 262_144,
  maxPartitions: 4_096,
  maxGraphNodes: 65_536,
  maxGraphEdges: 262_144,
  maxRelationCandidates: 16_384,
  maxSnapshotBytes: 64 * 1024 * 1024,
  maxScratchBytes: 64 * 1024 * 1024,
  maxResultBytes: 32 * 1024 * 1024,
  maxModelCalls: 4,
  remainingWallTimeMs: 60_000,
});

export function isMetricFrame(frame: SpatialFrame): boolean {
  return frame.kind !== "topology";
}

export function expectedAxisCount(frameKind: SpatialFrameKind): number {
  if (frameKind === "metric-2d") {
    return 2;
  }
  return frameKind === "metric-3d" ? 3 : 0;
}

export function boundsFrameRef(bounds: SpatialBounds): ResourceRef {
  return bounds.frameRef;
}

/**
 * Core bridge between L3 environment identity / a native sectioned voxel
 * backend and the L5.4 read-only SpatialFactsPort.
 *
 * The bridge never writes world facts and never performs gameplay actions. It
 * maps trusted identity, acquires a short lease, copies an immutable snapshot,
 * releases the lease, and exposes bounded facts plus version validation to L5.
 * It does not import a game SDK; a concrete Adapter implements the small
 * `SectionedVoxelSource` seam.
 */

import {
  DomainProviderError,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialChangeBatch,
  SpatialChangeListener,
  SpatialDescribeQuery,
  SpatialDescribeResult,
  SpatialElementFact,
  SpatialFactsContext,
  SpatialFactsPort,
  SpatialPartitionSnapshot,
  SpatialReadWindowQuery,
  SpatialReadWindowResult,
  SpatialRefValidation,
  SpatialScope,
  SpatialSubscription,
  SpatialValidateRefsQuery,
  SpatialValidateRefsResult,
  SpatialWorldBinding,
  SpatialFrame,
  SpatialCoverage,
} from "@ludensagent/cognitive-resources/spatial";

const DEFAULT_LEASE_MS = 5_000;
const MAX_LEASE_MS = 60_000;

/**
 * L3 identity fields. Every field is a distinct fact; the bridge never derives
 * `environmentBindingId`, `worldId` or `generation` from another field.
 */
export interface L3SpatialEnvironmentIdentity {
  readonly packageId: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly worldKey: string;
  readonly worldId: string;
  readonly generation: string;
  readonly environmentBindingId: string;
  readonly sourceId: string;
  readonly sourceEpoch: string;
}

export interface MapSpatialIdentityOptions {
  /** L5 spatial provider identity, distinct from the Adapter/L6 ids. */
  readonly sourceProviderId: string;
  /**
   * Test-only escape hatch for an explicitly marked test generation. Production
   * composition leaves this false: a missing/default generation fails closed.
   */
  readonly allowDefaultGeneration?: boolean;
}

function requireText(value: string, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new DomainProviderError("invalid_input", `${field} must be non-empty`, {
      details: { field },
    });
  }
  return value;
}

function assertExplicitGeneration(
  generation: string,
  allowDefaultGeneration: boolean,
): void {
  requireText(generation, "generation");
  if (generation === "default" && !allowDefaultGeneration) {
    throw new DomainProviderError(
      "invalid_input",
      "production spatial identity requires an explicit generation",
      { details: { field: "generation" } },
    );
  }
}

/**
 * Maps trusted L3 identity to an L5 world binding. `sourceEpoch` and
 * `generation` stay separate values and are never compared as substitutes.
 */
export function mapL3SpatialWorldBinding(
  identity: L3SpatialEnvironmentIdentity,
  options: MapSpatialIdentityOptions,
): SpatialWorldBinding {
  requireText(options.sourceProviderId, "sourceProviderId");
  requireText(identity.packageId, "packageId");
  requireText(identity.adapterId, "adapterId");
  requireText(identity.gameId, "gameId");
  requireText(identity.worldKey, "worldKey");
  requireText(identity.worldId, "worldId");
  assertExplicitGeneration(
    identity.generation,
    options.allowDefaultGeneration ?? false,
  );
  requireText(identity.environmentBindingId, "environmentBindingId");
  requireText(identity.sourceId, "sourceId");
  requireText(identity.sourceEpoch, "sourceEpoch");
  return {
    worldId: identity.worldId,
    generation: identity.generation,
    sourceProviderId: options.sourceProviderId,
    sourceEpoch: identity.sourceEpoch,
    worldKey: identity.worldKey,
    gameId: identity.gameId,
    sourceId: identity.sourceId,
    adapterId: identity.adapterId,
    packageId: identity.packageId,
    environmentBindingId: identity.environmentBindingId,
  };
}

export interface L3SpatialSpaceMapping {
  readonly spaceId: string;
  readonly representation: SpatialScope["representation"];
  readonly frameRef: ResourceRef;
}

/** Maps trusted identity plus an explicitly selected space to an L5 scope. */
export function mapL3SpatialScope(
  identity: L3SpatialEnvironmentIdentity,
  options: MapSpatialIdentityOptions,
  space: L3SpatialSpaceMapping,
): SpatialScope {
  const binding = mapL3SpatialWorldBinding(identity, options);
  requireText(space.spaceId, "spaceId");
  return {
    worldId: binding.worldId,
    generation: binding.generation,
    spaceId: space.spaceId,
    representation: space.representation,
    frameRef: space.frameRef,
    sourceProviderId: binding.sourceProviderId,
    sourceEpoch: binding.sourceEpoch,
    worldKey: binding.worldKey,
    gameId: binding.gameId,
    sourceId: binding.sourceId,
    adapterId: binding.adapterId,
    packageId: binding.packageId,
    environmentBindingId: binding.environmentBindingId,
  };
}

/** Native section coordinates. `sy` is the vertical section index. */
export interface SectionedVoxelKey {
  readonly cx: number;
  readonly cz: number;
  readonly sy: number;
}

export type SectionedVoxelCellState = "empty" | "solid" | "unknown";

export interface SectionedVoxelCell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly state: SectionedVoxelCellState;
  readonly material?: string;
}

export const SECTIONED_VOXEL_RESIDENCIES = [
  "resident",
  "not_resident",
  "unreadable",
] as const;

export type SectionedVoxelResidency =
  (typeof SECTIONED_VOXEL_RESIDENCIES)[number];

export interface SectionedVoxelSection {
  readonly key: SectionedVoxelKey;
  readonly version: string;
  readonly residency: SectionedVoxelResidency;
  /** Copied cells only; never a live typed array owned by the backend. */
  readonly cells: readonly SectionedVoxelCell[];
}

export interface SectionedVoxelWindow {
  readonly sections: readonly SectionedVoxelSection[];
  readonly observedAt?: number;
  readonly recordedAt?: number;
}

/**
 * Short-lived lease. `read()` must return an already copied snapshot; the
 * bridge calls it synchronously and never holds the lease across analysis.
 */
export interface SectionedVoxelLease {
  read(): SectionedVoxelWindow;
  release(): Promise<void>;
}

export interface SectionedVoxelSpaceDescription {
  readonly frame: SpatialFrame;
  readonly maxSectionWindow: number;
  readonly limitations?: readonly string[];
}

export interface SectionedVoxelChange {
  readonly key: SectionedVoxelKey;
  readonly version?: string;
}

export interface SectionedVoxelSource {
  readonly providerId: string;
  readonly sourceEpoch: string;
  /** L3 identity the backend itself is bound to; verified on every read. */
  readonly worldId: string;
  readonly generation: string;
  readonly worldKey: string;
  readonly sourceId: string;
  describeSpace(spaceId: string): SectionedVoxelSpaceDescription;
  acquireWindow(input: {
    readonly spaceId: string;
    readonly keys: readonly SectionedVoxelKey[];
    /** Maximum lease duration the backend must honor. */
    readonly leaseMs: number;
    readonly signal?: AbortSignal;
  }): Promise<SectionedVoxelLease>;
  validateSections?(input: {
    readonly spaceId: string;
    readonly keys: readonly SectionedVoxelKey[];
    readonly signal?: AbortSignal;
  }): Promise<
    readonly {
      readonly key: SectionedVoxelKey;
      readonly version?: string;
      readonly status: "unchanged" | "changed" | "unavailable" | "unverifiable";
    }[]
  >;
  subscribeChanges?(
    listener: (
      batch: {
        readonly spaceId: string;
        readonly sourceEpoch: string;
        readonly changes: readonly SectionedVoxelChange[];
      },
    ) => void,
    signal?: AbortSignal,
  ): Promise<SectionedVoxelSubscription>;
}

export interface SectionedVoxelSubscription {
  close(): Promise<void>;
}

export interface SectionedVoxelPortOptions {
  readonly source: SectionedVoxelSource;
  /** Section edge length for the backend's native sections. */
  readonly sectionSize?: number;
  /** Upper bound passed to each backend lease; defaults to 5 seconds. */
  readonly maxLeaseMs?: number;
  /** Receives a native change batch that escapes the bound space/epoch. */
  readonly onListenerError?: (error: unknown) => void;
}

function sectionId(key: SectionedVoxelKey): string {
  return `s:${key.cx}:${key.cz}:${key.sy}`;
}

function parseSectionId(id: string): SectionedVoxelKey | undefined {
  const parts = id.split(":");
  if (
    parts.length !== 4 ||
    parts[0] !== "s" ||
    !parts.slice(1).every((part) => /^-?\d+$/.test(part))
  ) {
    return undefined;
  }
  const [cx, cz, sy] = parts.slice(1).map(Number);
  if (![cx, cz, sy].every((value) => Number.isSafeInteger(value))) {
    return undefined;
  }
  return { cx: cx!, cz: cz!, sy: sy! };
}

function keyOrder(left: SectionedVoxelKey, right: SectionedVoxelKey): number {
  if (left.sy !== right.sy) {
    return left.sy - right.sy;
  }
  if (left.cz !== right.cz) {
    return left.cz - right.cz;
  }
  return left.cx - right.cx;
}

function keysForBounds(
  query: SpatialReadWindowQuery,
  sectionSize: number,
): {
  keys: readonly SectionedVoxelKey[];
  truncated: boolean;
  bounds: {
    readonly kind: "bounds-3d";
    readonly frameRef: ResourceRef;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
} {
  const target = query.target;
  if (target.kind !== "metric-window") {
    throw new DomainProviderError(
      "unsupported_operation",
      "sectioned voxel source supports only metric windows",
    );
  }
  if (target.bounds.kind !== "bounds-3d") {
    throw new DomainProviderError(
      "unsupported_operation",
      "sectioned voxel source requires bounds-3d",
    );
  }
  const boundsFrame = target.bounds.frameRef;
  const scopeFrame = query.scope.frameRef;
  if (
    boundsFrame.providerId !== scopeFrame.providerId ||
    boundsFrame.resourceType !== scopeFrame.resourceType ||
    boundsFrame.resourceId !== scopeFrame.resourceId
  ) {
    throw new DomainProviderError(
      "invalid_input",
      "bounds frameRef must identify the scope frame",
    );
  }
  const halo = target.halo ?? 0;
  const min = target.bounds.min.map((value) => value - halo) as unknown as readonly [
    number,
    number,
    number,
  ];
  const max = target.bounds.max.map((value) => value + halo) as unknown as readonly [
    number,
    number,
    number,
  ];
  const keys: SectionedVoxelKey[] = [];
  let truncated = false;
  for (
    let sy = Math.floor(min[1] / sectionSize);
    sy <= Math.floor(max[1] / sectionSize);
    sy += 1
  ) {
    for (
      let cz = Math.floor(min[2] / sectionSize);
      cz <= Math.floor(max[2] / sectionSize);
      cz += 1
    ) {
      for (
        let cx = Math.floor(min[0] / sectionSize);
        cx <= Math.floor(max[0] / sectionSize);
        cx += 1
      ) {
        if (keys.length >= query.limits.maxPartitions) {
          truncated = true;
          break;
        }
        keys.push({ cx, cz, sy });
      }
      if (truncated) {
        break;
      }
    }
    if (truncated) {
      break;
    }
  }
  keys.sort(keyOrder);
  return { keys, truncated, bounds: target.bounds };
}

function withinBounds(
  cell: SectionedVoxelCell,
  bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  },
): boolean {
  const { min, max } = bounds;
  return (
    cell.x >= min[0] &&
    cell.x <= max[0] &&
    cell.y >= min[1] &&
    cell.y <= max[1] &&
    cell.z >= min[2] &&
    cell.z <= max[2]
  );
}

function emptyCoverage(
  requestedExtent: string,
  readExtent: string | undefined,
): SpatialCoverage {
  return {
    requestedExtent,
    ...(readExtent === undefined ? {} : { readExtent }),
    elementCount: 0,
    observedEmpty: 0,
    observedOccupied: 0,
    observedPresent: 0,
    unknown: 0,
    notResident: 0,
    unreadable: 0,
    unscanned: 0,
    partitionsRead: 0,
    gaps: [],
    complete: true,
  };
}

/**
 * Creates an L5 SpatialFactsPort over a sectioned voxel backend. The bridge
 * copies section facts inside a lease, releases the lease before returning,
 * and exposes explicit unobserved/not-resident/unreadable coverage instead of
 * treating them as empty air.
 */
export function createSectionedVoxelSpatialFactsPort(
  options: SectionedVoxelPortOptions,
): SpatialFactsPort {
  const sectionSize = options.sectionSize ?? 16;
  if (!Number.isSafeInteger(sectionSize) || sectionSize <= 0) {
    throw new DomainProviderError(
      "invalid_input",
      "sectionSize must be a positive safe integer",
    );
  }
  const maxLeaseMs = Math.max(
    1,
    Math.min(options.maxLeaseMs ?? DEFAULT_LEASE_MS, MAX_LEASE_MS),
  );
  const supportedFields = new Set(["occupancy", "material"]);
  const verifySourceIdentity = (scope: SpatialScope): void => {
    if (
      scope.worldId !== options.source.worldId ||
      scope.generation !== options.source.generation ||
      scope.worldKey !== options.source.worldKey ||
      scope.sourceId !== options.source.sourceId ||
      scope.sourceEpoch !== options.source.sourceEpoch
    ) {
      throw new DomainProviderError(
        "permission_denied",
        "request scope does not match the backend world identity",
      );
    }
  };
  const verifyFields = (query: SpatialReadWindowQuery): void => {
    const unsupported = query.fields.find(
      (field) => !supportedFields.has(field),
    );
    if (unsupported !== undefined) {
      throw new DomainProviderError(
        "unsupported_operation",
        `sectioned voxel backend does not support field ${unsupported}`,
        { details: { field: unsupported } },
      );
    }
  };
  const port: SpatialFactsPort = {
    async describe(
      query: SpatialDescribeQuery,
    ): Promise<SpatialDescribeResult> {
      verifySourceIdentity(query.scope);
      const described = options.source.describeSpace(query.scope.spaceId);
      return {
        providerId: options.source.providerId,
        spaces: [
          {
            spaceId: query.scope.spaceId,
            representation: "voxel-3d",
            frame: described.frame,
            capabilities: [
              {
                operationId: "spatial.read.voxel-window/v1",
                contractVersion: "1",
                representations: ["voxel-3d"],
                fields: ["occupancy", "material"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation:
                  options.source.validateSections !== undefined,
              },
            ],
            changeSubscription: options.source.subscribeChanges !== undefined,
            limitations: [
              "window is bounded by section count and copied cell count",
              "unobserved and not-resident sections are not empty air",
              ...(described.limitations ?? []),
            ],
          },
        ],
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
      };
    },

    async readWindow(
      query: SpatialReadWindowQuery,
      context: SpatialFactsContext,
    ): Promise<SpatialReadWindowResult> {
      context.signal?.throwIfAborted();
      verifySourceIdentity(query.scope);
      verifyFields(query);
      const {
        keys: requestedKeys,
        truncated: sectionTruncated,
        bounds,
      } = keysForBounds(query, sectionSize);
      const maxSectionWindow =
        options.source.describeSpace(query.scope.spaceId).maxSectionWindow;
      const limited = requestedKeys.length > maxSectionWindow;
      const keys = limited
        ? requestedKeys.slice(0, maxSectionWindow)
        : requestedKeys;
      const windowTruncated = sectionTruncated || limited;
      const requestedExtent = `bounds-3d:${bounds.min.join(",")}:${bounds.max.join(",")}`;
      if (keys.length === 0) {
        const empty = emptyCoverage(requestedExtent, undefined);
        return {
          snapshot: {
            scope: query.scope,
            revision: "empty",
            sourceEpoch: options.source.sourceEpoch,
            elements: [],
            partitions: [],
            interfaces: [],
            coverage: {
              ...empty,
              gaps: windowTruncated
                ? [{ reason: "budget-truncated" }]
                : [],
              complete: !windowTruncated,
            },
            truncated: windowTruncated,
          },
          diagnostics: {
            completeness: windowTruncated ? "partial" : "complete",
            failedProviderIds: [],
            notQueriedProviderIds: [],
            truncated: windowTruncated,
            issues: [],
          },
        };
      }

      const lease = await options.source.acquireWindow({
        spaceId: query.scope.spaceId,
        keys,
        leaseMs: maxLeaseMs,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      });
      let window: SectionedVoxelWindow;
      try {
        // Synchronous copy inside the lease: no live section survives `await`.
        window = lease.read();
      } finally {
        await lease.release();
      }

      const byKey = new Map(
        window.sections.map((section) => [sectionId(section.key), section]),
      );
      const elements: SpatialElementFact[] = [];
      const partitions: SpatialPartitionSnapshot[] = [];
      const gaps: SpatialCoverage["gaps"][number][] = [];
      let truncated = windowTruncated;
      let budgetsExhausted = false;
      if (sectionTruncated) {
        gaps.push({
          reason: "budget-truncated",
          detail: "partition limit",
        });
      }
      if (limited) {
        gaps.push({
          reason: "budget-truncated",
          detail: "section window limit",
        });
      }

      for (const key of keys) {
        if (budgetsExhausted) {
          break;
        }
        const id = sectionId(key);
        const section = byKey.get(id);
        if (section === undefined || section.residency === "not_resident") {
          partitions.push({
            partitionId: id,
            version: section?.version ?? "missing",
            state:
              section === undefined ? "unscanned" : "not-resident",
            elementCount: 0,
            ...(section === undefined ? {} : { detail: "not resident" }),
          });
          gaps.push({
            reason:
              section === undefined ? "unobserved" : "not-resident",
            dependency: {
              kind: "partition",
              id,
              ...(section === undefined ? {} : { version: section.version }),
            },
          });
          continue;
        }
        if (section.residency === "unreadable") {
          partitions.push({
            partitionId: id,
            version: section.version,
            state: "unreadable",
            elementCount: 0,
          });
          gaps.push({
            reason: "read-failed",
            dependency: { kind: "partition", id, version: section.version },
          });
          continue;
        }
        let count = 0;
        for (const cell of section.cells) {
          if (!withinBounds(cell, bounds)) {
            continue;
          }
          if (elements.length >= query.limits.maxElements) {
            truncated = true;
            budgetsExhausted = true;
            gaps.push({ reason: "budget-truncated", elementCount: count });
            break;
          }
          elements.push({
            partitionId: id,
            coordinates: [cell.x, cell.y, cell.z],
            state:
              cell.state === "solid"
                ? "occupied"
                : cell.state === "empty"
                  ? "empty"
                  : "unknown",
            ...(cell.material === undefined ? {} : { material: cell.material }),
          });
          count += 1;
        }
        partitions.push({
          partitionId: id,
          version: section.version,
          state: "read",
          elementCount: count,
        });
      }

      const unreadGap = gaps.some(
        (gap) =>
          gap.reason === "not-resident" ||
          gap.reason === "read-failed" ||
          gap.reason === "unobserved",
      );
      const coverage = coverageOf(
        requestedExtent,
        elements,
        partitions,
        !truncated && !unreadGap,
        gaps,
      );
      const revision = `vox:${keys
        .map((key) => byKey.get(sectionId(key))?.version ?? "missing")
        .join("|")}`;
      const diagnostics = {
        completeness:
          truncated || unreadGap
            ? ("partial" as const)
            : ("complete" as const),
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated,
        issues: [],
      };
      return {
        snapshot: {
          scope: query.scope,
          revision,
          sourceEpoch: options.source.sourceEpoch,
          elements,
          partitions,
          interfaces: [],
          coverage,
          truncated,
          ...(window.observedAt === undefined
            ? {}
            : { observedAt: window.observedAt }),
          ...(window.recordedAt === undefined
            ? {}
            : { recordedAt: window.recordedAt }),
        },
        diagnostics,
      };
    },

    async validateRefs(
      query: SpatialValidateRefsQuery,
      context: SpatialFactsContext,
    ): Promise<SpatialValidateRefsResult> {
      context.signal?.throwIfAborted();
      verifySourceIdentity(query.scope);
      const partitionDeps = query.dependencies
        .filter((dependency) => dependency.kind === "partition")
        .map((dependency) => ({
          dependency,
          key: parseSectionId(dependency.id),
        }));
      if (options.source.validateSections === undefined) {
        return {
          referenceEpoch: options.source.sourceEpoch,
          results: query.dependencies.map((dependency) => ({
            dependency,
            status: "unverifiable" as const,
          })),
          diagnostics: {
            completeness: "partial",
            failedProviderIds: [],
            notQueriedProviderIds: [],
            truncated: false,
            issues: [],
          },
        };
      }
      const valid = partitionDeps.filter(
        (
          entry,
        ): entry is {
          dependency: SpatialValidateRefsQuery["dependencies"][number];
          key: SectionedVoxelKey;
        } => entry.key !== undefined,
      );
      const statuses =
        valid.length === 0
          ? []
          : await options.source.validateSections({
              spaceId: query.scope.spaceId,
              keys: valid.map((entry) => entry.key),
              ...(context.signal === undefined
                ? {}
                : { signal: context.signal }),
            });
      const byId = new Map(
        statuses.map((entry) => [sectionId(entry.key), entry]),
      );
      let frame: SpatialFrame | undefined;
      try {
        frame = options.source.describeSpace(query.scope.spaceId).frame;
      } catch {
        frame = undefined;
      }
      const results: SpatialRefValidation[] = query.dependencies.map(
        (dependency) => {
          if (dependency.kind === "space") {
            if (dependency.id !== query.scope.spaceId) {
              return { dependency, status: "unavailable" as const };
            }
            if (dependency.version === undefined) {
              return {
                dependency,
                status: "unverifiable" as const,
                observedVersion: query.scope.sourceEpoch,
              };
            }
            return {
              dependency,
              status:
                dependency.version === query.scope.sourceEpoch
                  ? ("unchanged" as const)
                  : ("changed" as const),
              observedVersion: query.scope.sourceEpoch,
            };
          }
          if (dependency.kind === "frame") {
            if (dependency.id !== query.scope.frameRef.resourceId) {
              return { dependency, status: "unavailable" as const };
            }
            if (
              frame === undefined ||
              frame.revision === undefined ||
              dependency.version === undefined
            ) {
              return { dependency, status: "unverifiable" as const };
            }
            return {
              dependency,
              status:
                dependency.version === frame.revision
                  ? ("unchanged" as const)
                  : ("changed" as const),
              observedVersion: frame.revision,
            };
          }
          const key = parseSectionId(dependency.id);
          if (dependency.kind !== "partition" || key === undefined) {
            return { dependency, status: "unverifiable" as const };
          }
          const status = byId.get(dependency.id);
          if (status === undefined || status.status === "unavailable") {
            return { dependency, status: "unavailable" as const };
          }
          const observedVersion = status.version;
          if (
            status.status === "unverifiable" ||
            dependency.version === undefined ||
            observedVersion === undefined
          ) {
            return {
              dependency,
              status: "unverifiable" as const,
              ...(observedVersion === undefined ? {} : { observedVersion }),
            };
          }
          return {
            dependency,
            status:
              dependency.version === observedVersion
                ? ("unchanged" as const)
                : ("changed" as const),
            observedVersion,
          };
        },
      );
      return {
        referenceEpoch: options.source.sourceEpoch,
        results,
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
      };
    },
  };

  if (options.source.subscribeChanges !== undefined) {
    port.subscribeChanges = async (
      listener: SpatialChangeListener,
      context: SpatialFactsContext,
    ): Promise<SpatialSubscription> => {
      context.signal?.throwIfAborted();
      verifySourceIdentity(context.spatialScope);
      const subscription = await options.source.subscribeChanges!(
        (batch) => {
          if (
            batch.spaceId !== context.spatialScope.spaceId ||
            batch.sourceEpoch !== options.source.sourceEpoch
          ) {
            options.onListenerError?.(
              new DomainProviderError(
                "permission_denied",
                "native change batch escaped the bound space or source epoch",
              ),
            );
            return;
          }
          const mapped: SpatialChangeBatch = {
            scope: context.spatialScope,
            sourceEpoch: batch.sourceEpoch,
            changes: batch.changes.map((change) => ({
              kind: "partition" as const,
              id: sectionId(change.key),
              ...(change.version === undefined
                ? {}
                : { version: change.version }),
              spaceId: batch.spaceId,
            })),
          };
          return listener(mapped);
        },
        context.signal,
      );
      return {
        async close() {
          await subscription.close();
        },
      };
    };
  }

  return port;
}

function coverageOf(
  requestedExtent: string,
  elements: readonly SpatialElementFact[],
  partitions: readonly SpatialPartitionSnapshot[],
  complete: boolean,
  gaps: SpatialCoverage["gaps"],
): SpatialCoverage {
  const count = (state: SpatialElementFact["state"]): number =>
    elements.filter((element) => element.state === state).length;
  return {
    requestedExtent,
    readExtent: complete ? requestedExtent : undefined,
    elementCount: elements.length,
    observedEmpty: count("empty"),
    observedOccupied: count("occupied"),
    observedPresent: count("present"),
    unknown: count("unknown"),
    notResident: count("not-resident"),
    unreadable: count("unreadable"),
    unscanned: count("unscanned"),
    partitionsRead: partitions.filter((partition) => partition.state === "read")
      .length,
    gaps,
    complete,
  };
}

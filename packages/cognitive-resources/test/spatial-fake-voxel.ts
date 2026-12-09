/**
 * Test-only Voxel3D fake. It exists to prove the Voxel3D path and budget
 * behaviour; it is not the universal basis for other representations.
 */

import {
  DomainProviderError,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  type SpatialDescribeResult,
  type SpatialElementFact,
  type SpatialFactsPort,
  type SpatialFrame,
  type SpatialReadWindowResult,
  type SpatialScope,
  type SpatialValidateRefsResult,
} from "@ludensagent/cognitive-resources/spatial";
import {
  emptyDiagnostics,
  makeScope,
  metricFrame3D,
  resourceRef,
} from "./spatial-fake-providers.ts";

export interface FakeVoxelProviderOptions {
  readonly providerId: string;
  readonly worldId?: string;
  readonly generation?: string;
  readonly sourceEpoch?: string;
  readonly spaceId?: string;
  readonly frameRef?: ResourceRef;
  readonly frame?: SpatialFrame;
  readonly bounds?: {
    readonly minX: number;
    readonly minY: number;
    readonly minZ: number;
    readonly maxX: number;
    readonly maxY: number;
    readonly maxZ: number;
  };
  readonly cells?: Readonly<Record<string, SpatialElementFact["state"]>>;
  readonly clock?: () => number;
}

function hashText(text: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16);
}

function coverageOf(
  elements: readonly SpatialElementFact[],
  requestedExtent: string,
  truncated: boolean,
): SpatialReadWindowResult["snapshot"]["coverage"] {
  const count = (state: SpatialElementFact["state"]) =>
    elements.filter((element) => element.state === state).length;
  return {
    requestedExtent,
    ...(truncated ? {} : { readExtent: requestedExtent }),
    elementCount: elements.length,
    observedEmpty: count("empty"),
    observedOccupied: count("occupied"),
    observedPresent: count("present"),
    unknown: count("unknown"),
    notResident: count("not-resident"),
    unreadable: count("unreadable"),
    unscanned: count("unscanned"),
    partitionsRead: new Set(elements.map((element) => element.partitionId)).size,
    gaps: truncated
      ? [{ reason: "budget-truncated", elementCount: elements.length }]
      : [],
    complete: !truncated,
  };
}

export function createFakeVoxelProvider(
  options: FakeVoxelProviderOptions,
): SpatialFactsPort & { spaceId: string } {
  const providerId = options.providerId;
  const worldId = options.worldId ?? "world-1";
  const generation = options.generation ?? "gen-1";
  const sourceEpoch = options.sourceEpoch ?? "epoch-1";
  const spaceId = options.spaceId ?? "voxel-space";
  const frameRef =
    options.frameRef ??
    resourceRef(providerId, "spatial-frame", "voxel-frame", "f1");
  const frame = options.frame ?? metricFrame3D("block", "f1");
  const bounds = options.bounds ?? {
    minX: 0,
    minY: 0,
    minZ: 0,
    maxX: 1,
    maxY: 1,
    maxZ: 1,
  };
  const cells = options.cells ?? {};
  const clock = options.clock ?? (() => 1_000);

  function scope(): SpatialScope {
    return makeScope({
      providerId,
      worldId,
      generation,
      spaceId,
      representation: "voxel-3d",
      frameRef,
      sourceEpoch,
    });
  }

  function partitionId(x: number, y: number, z: number): string {
    return `v:${Math.floor(x / 4)}:${Math.floor(y / 4)}:${Math.floor(z / 4)}`;
  }

  function partitionVersion(partition: string): string {
    const entries: string[] = [];
    for (const [key, state] of Object.entries(cells)) {
      const [x, y, z] = key.split(",").map(Number);
      if (partitionId(x!, y!, z!) === partition) {
        entries.push(`${key}=${state}`);
      }
    }
    entries.sort();
    return `vpv:${hashText(entries.join("|"))}`;
  }

  return {
    spaceId,

    async describe(query): Promise<SpatialDescribeResult> {
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown voxel space ${query.scope.spaceId}`,
        );
      }
      return {
        providerId,
        spaces: [
          {
            spaceId,
            representation: "voxel-3d",
            frame,
            bounds: {
              kind: "bounds-3d",
              frameRef,
              min: [bounds.minX, bounds.minY, bounds.minZ],
              max: [bounds.maxX, bounds.maxY, bounds.maxZ],
            },
            capabilities: [
              {
                operationId: "spatial.read.voxel-window/v1",
                contractVersion: "1",
                representations: ["voxel-3d"],
                fields: ["occupancy", "material"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation: true,
              },
            ],
            changeSubscription: false,
            limitations: ["cells are discrete voxels"],
          },
        ],
        diagnostics: emptyDiagnostics(),
      };
    },

    async readWindow(query, context): Promise<SpatialReadWindowResult> {
      context.signal?.throwIfAborted();
      if (query.target.kind !== "metric-window") {
        throw new DomainProviderError(
          "unsupported_operation",
          "voxel backend supports only metric windows",
        );
      }
      const requested = query.target.bounds;
      if (requested.kind !== "bounds-3d") {
        throw new DomainProviderError(
          "unsupported_operation",
          "voxel backend requires bounds-3d",
        );
      }
      const minX = Math.max(bounds.minX, requested.min[0]);
      const minY = Math.max(bounds.minY, requested.min[1]);
      const minZ = Math.max(bounds.minZ, requested.min[2]);
      const maxX = Math.min(bounds.maxX, requested.max[0]);
      const maxY = Math.min(bounds.maxY, requested.max[1]);
      const maxZ = Math.min(bounds.maxZ, requested.max[2]);
      const elements: SpatialElementFact[] = [];
      const partitionIds = new Set<string>();
      let truncated = false;
      outer: for (let z = minZ; z <= maxZ; z += 1) {
        for (let y = minY; y <= maxY; y += 1) {
          for (let x = minX; x <= maxX; x += 1) {
            if (elements.length >= query.limits.maxElements) {
              truncated = true;
              break outer;
            }
            const partition = partitionId(x, y, z);
            if (
              partitionIds.size >= query.limits.maxPartitions &&
              !partitionIds.has(partition)
            ) {
              truncated = true;
              break outer;
            }
            partitionIds.add(partition);
            elements.push({
              partitionId: partition,
              coordinates: [x, y, z],
              state: cells[`${x},${y},${z}`] ?? "unknown",
            });
          }
        }
      }
      const requestedExtent = `bounds-3d:${requested.min.join(",")}:${requested.max.join(",")}`;
      return {
        snapshot: {
          scope: scope(),
          revision: "vr1",
          sourceEpoch,
          elements,
          partitions: [...partitionIds].sort().map((partition) => ({
            partitionId: partition,
            version: partitionVersion(partition),
            state: "read" as const,
            elementCount: elements.filter(
              (element) => element.partitionId === partition,
            ).length,
          })),
          interfaces: [],
          coverage: coverageOf(elements, requestedExtent, truncated),
          truncated,
          observedAt: clock(),
          recordedAt: clock(),
        },
        diagnostics: emptyDiagnostics(),
      };
    },

    async validateRefs(query): Promise<SpatialValidateRefsResult> {
      return {
        referenceEpoch: sourceEpoch,
        results: query.dependencies.map((dependency) => {
          if (dependency.kind === "partition") {
            const current = partitionVersion(dependency.id);
            return {
              dependency,
              status:
                dependency.version === undefined
                  ? ("unverifiable" as const)
                  : dependency.version === current
                    ? ("unchanged" as const)
                    : ("changed" as const),
              observedVersion: current,
            };
          }
          if (dependency.kind === "space") {
            return {
              dependency,
              status:
                dependency.id === spaceId &&
                dependency.version === sourceEpoch
                  ? ("unchanged" as const)
                  : ("changed" as const),
            };
          }
          if (dependency.kind === "frame") {
            return {
              dependency,
              status:
                dependency.id !== frameRef.resourceId ||
                dependency.version === undefined ||
                frame.revision === undefined
                  ? ("unavailable" as const)
                  : dependency.version === frame.revision
                    ? ("unchanged" as const)
                    : ("changed" as const),
            };
          }
          return { dependency, status: "unverifiable" as const };
        }),
        diagnostics: emptyDiagnostics(),
      };
    },
  };
}

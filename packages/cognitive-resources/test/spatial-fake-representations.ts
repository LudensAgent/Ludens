/**
 * Test-only fakes for representations that are not a 2D cell grid.
 *
 * These exist to prove that the same L5.4 contract and provider can consume
 * heightfield surface samples and native object geometry without converting
 * them into a grid or pretending to know the space below a surface.
 */

import {
  DomainProviderError,
  type EvidenceRef,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  type SpatialDescribeResult,
  type SpatialElementFact,
  type SpatialFactsPort,
  type SpatialFrame,
  type SpatialObservedInterface,
  type SpatialReadWindowResult,
  type SpatialScope,
  type SpatialValidateRefsResult,
} from "@ludensagent/cognitive-resources/spatial";
import {
  emptyDiagnostics,
  makeScope,
  metricFrame2D,
  metricFrame3D,
  resourceRef,
} from "./spatial-fake-providers.ts";

function hashText(text: string): string {
  let hash = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16);
}

function unsupported(message: string): DomainProviderError {
  return new DomainProviderError("unsupported_operation", message);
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

export interface FakeHeightfieldProviderOptions {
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
    readonly maxX: number;
    readonly maxY: number;
  };
  /** Key `x,y` mapped to an observed surface height. */
  readonly heights?: Readonly<Record<string, number>>;
  readonly notResidentCells?: readonly string[];
  readonly interfaces?: readonly SpatialObservedInterface[];
  readonly clock?: () => number;
}

export function createFakeHeightfieldProvider(
  options: FakeHeightfieldProviderOptions,
): SpatialFactsPort & { spaceId: string } {
  const providerId = options.providerId;
  const worldId = options.worldId ?? "world-1";
  const generation = options.generation ?? "gen-1";
  const sourceEpoch = options.sourceEpoch ?? "epoch-1";
  const spaceId = options.spaceId ?? "height-space";
  const frameRef =
    options.frameRef ??
    resourceRef(providerId, "spatial-frame", "height-frame", "f1");
  const frame = options.frame ?? metricFrame2D("meter", "f1");
  const bounds = options.bounds ?? {
    minX: 0,
    minY: 0,
    maxX: 3,
    maxY: 3,
  };
  const heights = new Map(Object.entries(options.heights ?? {}));
  const notResident = new Set(options.notResidentCells ?? []);
  const clock = options.clock ?? (() => 1_000);

  function scope(): SpatialScope {
    return makeScope({
      providerId,
      worldId,
      generation,
      spaceId,
      representation: "heightfield",
      frameRef,
      sourceEpoch,
    });
  }

  function partitionId(x: number, y: number): string {
    return `hf:${Math.floor(x / 4)}:${Math.floor(y / 4)}`;
  }

  function partitionVersion(partition: string): string {
    const entries: string[] = [];
    for (const [key, height] of heights) {
      const [x, y] = key.split(",").map(Number);
      if (partitionId(x!, y!) === partition) {
        entries.push(`${key}=${height}`);
      }
    }
    entries.sort();
    return `hpv:${hashText(entries.join("|"))}`;
  }

  return {
    spaceId,

    async describe(query): Promise<SpatialDescribeResult> {
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown heightfield space ${query.scope.spaceId}`,
        );
      }
      return {
        providerId,
        spaces: [
          {
            spaceId,
            representation: "heightfield",
            frame,
            bounds: {
              kind: "bounds-2d",
              frameRef,
              min: [bounds.minX, bounds.minY],
              max: [bounds.maxX, bounds.maxY],
            },
            capabilities: [
              {
                operationId: "spatial.read.heightfield-window/v1",
                contractVersion: "1",
                representations: ["heightfield"],
                fields: ["surface", "occupancy"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation: true,
              },
            ],
            changeSubscription: false,
            limitations: ["a height sample never proves the space below it"],
          },
        ],
        diagnostics: emptyDiagnostics(),
      };
    },

    async readWindow(query, context): Promise<SpatialReadWindowResult> {
      context.signal?.throwIfAborted();
      if (query.target.kind !== "metric-window") {
        throw unsupported("heightfield backend supports only metric windows");
      }
      const requested = query.target.bounds;
      if (requested.kind !== "bounds-2d") {
        throw unsupported("heightfield backend requires bounds-2d");
      }
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown heightfield space ${query.scope.spaceId}`,
        );
      }
      const minX = Math.max(bounds.minX, requested.min[0]);
      const minY = Math.max(bounds.minY, requested.min[1]);
      const maxX = Math.min(bounds.maxX, requested.max[0]);
      const maxY = Math.min(bounds.maxY, requested.max[1]);
      const elements: SpatialElementFact[] = [];
      const partitionIds = new Set<string>();
      let truncated = false;
      for (let y = minY; y <= maxY && !truncated; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          if (elements.length >= query.limits.maxElements) {
            truncated = true;
            break;
          }
          const partition = partitionId(x, y);
          if (partitionIds.size >= query.limits.maxPartitions) {
            truncated = true;
            break;
          }
          partitionIds.add(partition);
          const key = `${x},${y}`;
          if (notResident.has(key)) {
            elements.push({
              partitionId: partition,
              coordinates: [x, y],
              state: "not-resident",
            });
            continue;
          }
          const height = heights.get(key);
          elements.push(
            height === undefined
              ? {
                  partitionId: partition,
                  coordinates: [x, y],
                  state: "unknown",
                }
              : {
                  partitionId: partition,
                  coordinates: [x, y],
                  state: "empty",
                  height,
                },
          );
        }
      }
      const requestedExtent = `bounds-2d:${requested.min[0]},${requested.min[1]}:${requested.max[0]},${requested.max[1]}`;
      return {
        snapshot: {
          scope: scope(),
          revision: "hfr1",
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
          interfaces: (options.interfaces ?? []).filter((entry) =>
            partitionIds.has(entry.partitionId),
          ),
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
                dependency.id === spaceId && dependency.version === sourceEpoch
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

export interface FakeNativeGeometryObject {
  readonly id: string;
  readonly kind?: string;
  /** Backend storage partition; several objects may share one partition. */
  readonly partitionId?: string;
  readonly bounds?: {
    readonly kind: "bounds-2d" | "bounds-3d";
    readonly min: readonly number[];
    readonly max: readonly number[];
  };
  readonly unavailable?: boolean;
}

export interface FakeNativeGeometryProviderOptions {
  readonly providerId: string;
  readonly worldId?: string;
  readonly generation?: string;
  readonly sourceEpoch?: string;
  readonly spaceId?: string;
  readonly frameRef?: ResourceRef;
  readonly frame?: SpatialFrame;
  readonly objects: readonly FakeNativeGeometryObject[];
  readonly relations?: readonly {
    readonly id: string;
    readonly from: string;
    readonly to: string;
    readonly direction?: string;
    readonly connectionDirection?:
      | "bidirectional"
      | "forward"
      | "backward"
      | "unknown";
    readonly conditions?: readonly string[];
    readonly evidence?: readonly EvidenceRef[];
  }[];
  readonly clock?: () => number;
}

export function createFakeNativeGeometryProvider(
  options: FakeNativeGeometryProviderOptions,
): SpatialFactsPort & { spaceId: string } {
  const providerId = options.providerId;
  const worldId = options.worldId ?? "world-1";
  const generation = options.generation ?? "gen-1";
  const sourceEpoch = options.sourceEpoch ?? "epoch-1";
  const spaceId = options.spaceId ?? "object-space";
  const frameRef =
    options.frameRef ??
    resourceRef(providerId, "spatial-frame", "object-frame", "f1");
  const frame = options.frame ?? metricFrame2D("meter", "f1");
  const objects = new Map(options.objects.map((object) => [object.id, object]));
  const clock = options.clock ?? (() => 1_000);

  function scope(): SpatialScope {
    return makeScope({
      providerId,
      worldId,
      generation,
      spaceId,
      representation: "native-geometry",
      frameRef,
      sourceEpoch,
    });
  }

  function objectVersion(objectId: string): string {
    const object = objects.get(objectId);
    if (object === undefined) {
      return "missing";
    }
    return `ov:${hashText(
      `${object.kind ?? ""}|${JSON.stringify(object.bounds ?? null)}|${object.unavailable === true}`,
    )}`;
  }

  function partitionVersion(partitionId: string): string {
    const entries = [...objects.values()]
      .filter((object) => (object.partitionId ?? object.id) === partitionId)
      .map((object) => `${object.id}:${objectVersion(object.id)}`)
      .sort();
    return entries.length === 0
      ? "missing"
      : `opv:${hashText(entries.join("|"))}`;
  }

  return {
    spaceId,

    async describe(query): Promise<SpatialDescribeResult> {
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown object space ${query.scope.spaceId}`,
        );
      }
      return {
        providerId,
        spaces: [
          {
            spaceId,
            representation: "native-geometry",
            frame,
            capabilities: [
              {
                operationId: "spatial.read.object-geometry/v1",
                contractVersion: "1",
                representations: ["native-geometry"],
                fields: ["identity", "geometry"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation: true,
                geometryPredicates: ["bounds"],
              },
            ],
            changeSubscription: false,
            limitations: [
              "object bounds are backend-declared, not rasterised",
            ],
          },
        ],
        diagnostics: emptyDiagnostics(),
      };
    },

    async readWindow(query, context): Promise<SpatialReadWindowResult> {
      context.signal?.throwIfAborted();
      if (query.target.kind !== "object") {
        throw unsupported("native geometry backend supports object reads only");
      }
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown object space ${query.scope.spaceId}`,
        );
      }
      const requested = new Set(
        query.target.objects.map((ref) => ref.resourceId),
      );
      const elements: SpatialElementFact[] = [];
      for (const objectId of requested) {
        const object = objects.get(objectId);
        if (object === undefined) {
          elements.push({
            partitionId: objectId,
            coordinates: [],
            state: "unknown",
          });
          continue;
        }
        if (object.unavailable === true) {
          elements.push({
            partitionId: object.partitionId ?? objectId,
            coordinates: [],
            state: "not-resident",
            nativeRef: resourceRef(
              providerId,
              "spatial-object",
              objectId,
              objectVersion(objectId),
            ),
          });
          continue;
        }
        elements.push({
          partitionId: object.partitionId ?? objectId,
          coordinates: [],
          state: "present",
          nativeRef: resourceRef(
            providerId,
            "spatial-object",
            objectId,
            objectVersion(objectId),
          ),
          ...(object.kind === undefined ? {} : { nativeKind: object.kind }),
          ...(object.bounds === undefined
            ? {}
            : {
                bounds:
                  object.bounds.kind === "bounds-2d"
                    ? {
                        kind: "bounds-2d" as const,
                        frameRef,
                        min: [object.bounds.min[0]!, object.bounds.min[1]!] as const,
                        max: [object.bounds.max[0]!, object.bounds.max[1]!] as const,
                      }
                    : {
                        kind: "bounds-3d" as const,
                        frameRef,
                        min: [
                          object.bounds.min[0]!,
                          object.bounds.min[1]!,
                          object.bounds.min[2]!,
                        ] as const,
                        max: [
                          object.bounds.max[0]!,
                          object.bounds.max[1]!,
                          object.bounds.max[2]!,
                        ] as const,
                      },
              }),
        });
      }
      const interfaces: SpatialObservedInterface[] = (options.relations ?? [])
        .filter(
          (relation) =>
            requested.has(relation.from) && requested.has(relation.to),
        )
        .map((relation) => ({
          id: relation.id,
          kind: "transition-link",
          partitionId:
            objects.get(relation.from)?.partitionId ?? relation.from,
          direction: relation.direction ?? "forward",
          connectionDirection:
            relation.connectionDirection ??
            (relation.direction === undefined
              ? "unknown"
              : relation.direction === "forward" ||
                  relation.direction === "backward" ||
                  relation.direction === "bidirectional"
                ? relation.direction
                : "unknown"),
          spans: [],
          targetPartitionId:
            objects.get(relation.to)?.partitionId ?? relation.to,
          ...(relation.conditions === undefined
            ? {}
            : { conditions: relation.conditions }),
          ...(relation.evidence === undefined
            ? {}
            : { evidence: relation.evidence }),
        }));
      return {
        snapshot: {
          scope: scope(),
          revision: `ogr:${hashText([...requested].sort().join("|"))}`,
          sourceEpoch,
          elements,
          partitions: [
            ...new Set(
              elements.map((element) => element.partitionId),
            ),
          ]
            .sort()
            .map((partitionId) => ({
              partitionId,
              version: partitionVersion(partitionId),
              state: elements.some(
                (element) =>
                  element.partitionId === partitionId &&
                  element.state !== "not-resident" &&
                  element.state !== "unreadable" &&
                  element.state !== "unscanned",
              )
                ? ("read" as const)
                : ("unscanned" as const),
              elementCount: elements.filter(
                (element) => element.partitionId === partitionId,
              ).length,
            })),
          interfaces,
          coverage: coverageOf(
            elements,
            `object:${requested.size}`,
            false,
          ),
          truncated: false,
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
            if (current === "missing") {
              return { dependency, status: "unavailable" as const };
            }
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
                dependency.id === spaceId && dependency.version === sourceEpoch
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

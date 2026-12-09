/**
 * Test-only SpatialFactsPort fakes.
 *
 * They prove that the same L5.4 contract can read a 2D grid, layered spaces
 * and a pure topology without pretending to be a real game Adapter. They are
 * deliberately small, deterministic and honest about representation limits.
 */

import {
  DomainProviderError,
  type EvidenceRef,
  type ResourceDiagnostics,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  type SpatialChangeBatch,
  type SpatialChangeListener,
  type SpatialDescribeQuery,
  type SpatialDescribeResult,
  type SpatialElementFact,
  type SpatialElementState,
  type SpatialFactsContext,
  type SpatialFactsPort,
  type SpatialFrame,
  type SpatialObservedInterface,
  type SpatialPartitionSnapshot,
  type SpatialReadWindowQuery,
  type SpatialReadWindowResult,
  type SpatialRepresentationKind,
  type SpatialScope,
  type SpatialSubscription,
  type SpatialValidateRefsQuery,
  type SpatialValidateRefsResult,
  type SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial";

export function resourceRef(
  providerId: string,
  resourceType: string,
  resourceId: string,
  revision?: string,
): ResourceRef {
  return {
    providerId,
    resourceType,
    resourceId,
    ...(revision === undefined ? {} : { revision }),
  };
}

export function metricFrame2D(
  unit = "block",
  revision = "f1",
): SpatialFrame {
  return {
    kind: "metric-2d",
    axes: [
      { name: "x", unit, direction: "-x" },
      { name: "y", unit, direction: "+y" },
    ],
    unit,
    resolution: 1,
    up: "-y",
    revision,
  };
}

export function metricFrame3D(
  unit = "block",
  revision = "f1",
): SpatialFrame {
  return {
    kind: "metric-3d",
    axes: [
      { name: "x", unit, direction: "-x" },
      { name: "y", unit, direction: "+y" },
      { name: "z", unit, direction: "-z" },
    ],
    unit,
    resolution: 1,
    up: "+y",
    revision,
  };
}

export function topologyFrame(revision = "f1"): SpatialFrame {
  return { kind: "topology", axes: [], revision };
}

export function worldScopeForTest(worldId = "world-1"): ResourceScope {
  return { type: "world", worldId };
}

export function makeScope(input: {
  providerId: string;
  worldId?: string;
  generation?: string;
  spaceId: string;
  representation: SpatialRepresentationKind;
  frameRef: ResourceRef;
  sourceEpoch?: string;
}): SpatialScope {
  return {
    worldId: input.worldId ?? "world-1",
    generation: input.generation ?? "gen-1",
    spaceId: input.spaceId,
    representation: input.representation,
    frameRef: input.frameRef,
    sourceProviderId: input.providerId,
    sourceEpoch: input.sourceEpoch ?? "epoch-1",
  };
}

export function makeBinding(input: {
  providerId: string;
  worldId?: string;
  generation?: string;
  sourceEpoch?: string;
}): SpatialWorldBinding {
  return {
    worldId: input.worldId ?? "world-1",
    generation: input.generation ?? "gen-1",
    sourceProviderId: input.providerId,
    sourceEpoch: input.sourceEpoch ?? "epoch-1",
  };
}

export function makeContext(
  scope: SpatialScope,
  signal?: AbortSignal,
): SpatialFactsContext {
  return {
    scope: worldScopeForTest(scope.worldId),
    spatialScope: scope,
    ...(signal === undefined ? {} : { signal }),
  };
}

export function emptyDiagnostics(): ResourceDiagnostics {
  return {
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [],
  };
}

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

function assertSupportedFields(
  fields: readonly string[],
  supported: readonly string[],
  backend: string,
): void {
  const unsupportedField = fields.find((field) => !supported.includes(field));
  if (unsupportedField !== undefined) {
    throw unsupported(`${backend} does not support field ${unsupportedField}`);
  }
}

function computeCoverage(
  elements: readonly SpatialElementFact[],
  requestedExtent: string,
  readExtent: string | undefined,
  truncated: boolean,
  partitionsRead: number,
): SpatialReadWindowResult["snapshot"]["coverage"] {
  let observedEmpty = 0;
  let observedOccupied = 0;
  let observedPresent = 0;
  let unknown = 0;
  let notResident = 0;
  let unreadable = 0;
  let unscanned = 0;
  for (const element of elements) {
    switch (element.state) {
      case "empty":
        observedEmpty += 1;
        break;
      case "occupied":
        observedOccupied += 1;
        break;
      case "present":
        observedPresent += 1;
        break;
      case "unknown":
        unknown += 1;
        break;
      case "not-resident":
        notResident += 1;
        break;
      case "unreadable":
        unreadable += 1;
        break;
      case "unscanned":
        unscanned += 1;
        break;
      case "partial":
        unknown += 1;
        break;
    }
  }
  return {
    requestedExtent,
    ...(readExtent === undefined ? {} : { readExtent }),
    elementCount: elements.length,
    observedEmpty,
    observedOccupied,
    observedPresent,
    unknown,
    notResident,
    unreadable,
    unscanned,
    partitionsRead,
    gaps: truncated
      ? [{ reason: "budget-truncated", elementCount: elements.length }]
      : [],
    complete: !truncated,
  };
}

interface GridCell {
  readonly state: SpatialElementState;
  readonly material?: string;
}

function cellKey(x: number, y: number): string {
  return `${x},${y}`;
}

interface GridLayer {
  readonly spaceId: string;
  readonly bounds: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly cells: Map<string, GridCell>;
  readonly interfaces: readonly SpatialObservedInterface[];
  readonly notResidentPartitions: ReadonlySet<string>;
}

export interface FakeGridProviderOptions {
  readonly providerId: string;
  readonly worldId?: string;
  readonly generation?: string;
  readonly sourceEpoch?: string;
  readonly spaceId?: string;
  readonly representation?: "grid-2d" | "layered";
  readonly partitionSize?: number;
  readonly frameRef?: ResourceRef;
  readonly frame?: SpatialFrame;
  readonly bounds?: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  };
  readonly cells?: Readonly<Record<string, SpatialElementState>>;
  readonly interfaces?: readonly SpatialObservedInterface[];
  readonly notResidentPartitions?: readonly string[];
  readonly clock?: () => number;
}

function buildGridLayer(
  input: FakeGridProviderOptions,
  spaceId: string,
): GridLayer {
  const cells = new Map<string, GridCell>();
  for (const [key, state] of Object.entries(input.cells ?? {})) {
    cells.set(key, { state });
  }
  const bounds = input.bounds ?? {
    minX: 0,
    minY: 0,
    maxX: 7,
    maxY: 7,
  };
  return {
    spaceId,
    bounds,
    cells,
    interfaces: input.interfaces ?? [],
    notResidentPartitions: new Set(input.notResidentPartitions ?? []),
  };
}

/**
 * 2D grid fake. Coordinates are inclusive integer cells. Windows are read in
 * x-major order and truncated deterministically at the element budget.
 */
export function createFakeGridProvider(
  options: FakeGridProviderOptions,
): SpatialFactsPort & {
  mutateCell(x: number, y: number, state: SpatialElementState): void;
  spaceId: string;
} {
  const providerId = options.providerId;
  const worldId = options.worldId ?? "world-1";
  const generation = options.generation ?? "gen-1";
  const sourceEpoch = options.sourceEpoch ?? "epoch-1";
  const partitionSize = options.partitionSize ?? 8;
  const spaceId = options.spaceId ?? "space-1";
  const representation = options.representation ?? "grid-2d";
  const frameRef =
    options.frameRef ?? resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const frame = options.frame ?? metricFrame2D("block", "f1");
  const layer = buildGridLayer(options, spaceId);
  const clock = options.clock ?? (() => 1_000);
  let revision = 1;
  const listeners = new Set<SpatialChangeListener>();

  function scope(): SpatialScope {
    return makeScope({
      providerId,
      worldId,
      generation,
      spaceId,
      representation,
      frameRef,
      sourceEpoch,
    });
  }

  function partitionId(x: number, y: number): string {
    return `p:${Math.floor(x / partitionSize)}:${Math.floor(y / partitionSize)}`;
  }

  function partitionVersion(partition: string): string {
    const entries: string[] = [];
    for (const [key, cell] of layer.cells) {
      const [x, y] = key.split(",").map(Number);
      if (partitionId(x, y) === partition) {
        entries.push(`${key}=${cell.state}/${cell.material ?? ""}`);
      }
    }
    entries.sort();
    return `pv:${hashText(entries.join("|"))}`;
  }

  function emitChanges(
    kind: SpatialChangeBatch["changes"][number]["kind"],
    id: string,
  ): void {
    revision += 1;
    const batch: SpatialChangeBatch = {
      scope: scope(),
      sourceEpoch,
      sequence: String(revision),
      changes: [{ kind, id, version: String(revision), spaceId }],
    };
    for (const listener of listeners) {
      void listener(batch);
    }
  }

  return {
    spaceId,

    async describe(
      query: SpatialDescribeQuery,
    ): Promise<SpatialDescribeResult> {
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown space ${query.scope.spaceId}`,
        );
      }
      return {
        providerId,
        spaces: [
          {
            spaceId,
            representation,
            frame,
            bounds: {
              kind: "bounds-2d",
              frameRef,
              min: [layer.bounds.minX, layer.bounds.minY],
              max: [layer.bounds.maxX, layer.bounds.maxY],
            },
            capabilities: [
              {
                operationId: "spatial.read.grid-window/v1",
                contractVersion: "1",
                representations: ["grid-2d", "layered"],
                fields: ["occupancy", "material"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation: true,
              },
              {
                operationId: "spatial.changes.partition-events/v1",
                contractVersion: "1",
                representations: ["grid-2d", "layered"],
                fields: ["occupancy"],
                supportsSnapshotConsistency: false,
                supportsVersionValidation: true,
              },
            ],
            changeSubscription: true,
            limitations: [
              "windows are inclusive integer cells",
              "unknown cells are never reported as empty",
            ],
          },
        ],
        diagnostics: emptyDiagnostics(),
      };
    },

    async readWindow(
      query: SpatialReadWindowQuery,
      context: SpatialFactsContext,
    ): Promise<SpatialReadWindowResult> {
      context.signal?.throwIfAborted();
      if (query.target.kind !== "metric-window") {
        throw unsupported(
          "grid backend supports only metric windows",
        );
      }
      const bounds = query.target.bounds;
      if (bounds.kind !== "bounds-2d") {
        throw unsupported("grid backend requires bounds-2d");
      }
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown space ${query.scope.spaceId}`,
        );
      }
      assertSupportedFields(query.fields, ["occupancy", "material"], "grid backend");
      const halo = query.target.halo ?? 0;
      const minX = Math.max(layer.bounds.minX, bounds.min[0] - halo);
      const minY = Math.max(layer.bounds.minY, bounds.min[1] - halo);
      const maxX = Math.min(layer.bounds.maxX, bounds.max[0] + halo);
      const maxY = Math.min(layer.bounds.maxY, bounds.max[1] + halo);
      const requestedExtent = `bounds-2d:${bounds.min[0]},${bounds.min[1]}:${bounds.max[0]},${bounds.max[1]}`;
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
          const notResident = layer.notResidentPartitions.has(partition);
          const cell = notResident ? undefined : layer.cells.get(cellKey(x, y));
          elements.push({
            partitionId: partition,
            coordinates: [x, y],
            state: notResident
              ? "not-resident"
              : (cell?.state ?? "unknown"),
            ...(cell?.material === undefined ? {} : { material: cell.material }),
          });
        }
      }
      context.signal?.throwIfAborted();
      const partitions: SpatialPartitionSnapshot[] = [...partitionIds]
        .sort()
        .map((partition) => ({
          partitionId: partition,
          version: partitionVersion(partition),
          state: layer.notResidentPartitions.has(partition)
            ? "not-resident"
            : "read",
          elementCount: elements.filter((element) => element.partitionId === partition)
            .length,
        }));
      const notResidentPartitions = [...partitionIds].filter((partition) =>
        layer.notResidentPartitions.has(partition),
      );
      const baseCoverage = computeCoverage(
        elements,
        requestedExtent,
        truncated || notResidentPartitions.length > 0
          ? undefined
          : requestedExtent,
        truncated,
        partitionIds.size,
      );
      const coverage = {
        ...baseCoverage,
        gaps: [
          ...baseCoverage.gaps,
          ...notResidentPartitions.map((partition) => ({
            reason: "not-resident" as const,
            dependency: { kind: "partition" as const, id: partition },
          })),
        ],
        complete: baseCoverage.complete && notResidentPartitions.length === 0,
      };
      const snapshot = {
        scope: scope(),
        revision: `r${revision}`,
        sourceEpoch,
        elements,
        partitions,
        interfaces: layer.interfaces.filter((entry) =>
          partitionIds.has(entry.partitionId),
        ),
        coverage,
        truncated,
        observedAt: clock(),
        recordedAt: clock(),
      };
      return {
        snapshot,
        diagnostics:
          truncated || notResidentPartitions.length > 0
          ? {
              ...emptyDiagnostics(),
              completeness: "partial",
              truncated,
            }
          : emptyDiagnostics(),
      };
    },

    async validateRefs(
      query: SpatialValidateRefsQuery,
    ): Promise<SpatialValidateRefsResult> {
      return {
        referenceEpoch: sourceEpoch,
        results: query.dependencies.map((dependency) => {
          if (dependency.kind === "partition") {
            const expected = dependency.id;
            const current = partitionVersion(expected);
            if (dependency.version === undefined) {
              return { dependency, status: "unverifiable" as const };
            }
            return {
              dependency,
              status:
                dependency.version === current
                  ? ("unchanged" as const)
                  : ("changed" as const),
              observedVersion: current,
            };
          }
          if (dependency.kind === "space") {
            if (dependency.id !== spaceId) {
              return { dependency, status: "unavailable" as const };
            }
            return {
              dependency,
              status:
                dependency.version === undefined
                  ? ("unverifiable" as const)
                  : dependency.version === sourceEpoch
                    ? ("unchanged" as const)
                    : ("changed" as const),
              observedVersion: sourceEpoch,
            };
          }
          if (dependency.kind === "frame") {
            if (dependency.id !== frameRef.resourceId) {
              return { dependency, status: "unavailable" as const };
            }
            return {
              dependency,
              status:
                dependency.version === undefined
                  ? ("unverifiable" as const)
                  : dependency.version === frame.revision
                    ? ("unchanged" as const)
                    : ("changed" as const),
              ...(frame.revision === undefined
                ? {}
                : { observedVersion: frame.revision }),
            };
          }
          return { dependency, status: "unverifiable" as const };
        }),
        diagnostics: emptyDiagnostics(),
      };
    },

    async subscribeChanges(
      listener: SpatialChangeListener,
      context: SpatialFactsContext,
    ): Promise<SpatialSubscription> {
      context.signal?.throwIfAborted();
      listeners.add(listener);
      return {
        async close() {
          listeners.delete(listener);
        },
      };
    },

    mutateCell(x, y, state) {
      layer.cells.set(cellKey(x, y), { state });
      emitChanges("partition", partitionId(x, y));
    },
  };
}

export interface FakeLayeredProviderOptions {
  readonly providerId: string;
  readonly worldId?: string;
  readonly generation?: string;
  readonly sourceEpoch?: string;
  readonly floors: readonly {
    readonly spaceId: string;
    readonly bounds?: {
      readonly minX: number;
      readonly minY: number;
      readonly maxX: number;
      readonly maxY: number;
    };
    readonly cells?: Readonly<Record<string, SpatialElementState>>;
  }[];
  readonly transitions?: readonly {
    readonly id: string;
    readonly fromSpaceId: string;
    readonly fromCell: string;
    readonly toSpaceId: string;
    readonly toCell: string;
  }[];
  readonly clock?: () => number;
}

/**
 * Layered fake: identical planar coordinates in different floors are distinct
 * spaces. A cross-floor relationship exists only when an explicit transition
 * is declared; the fake never infers one from equal coordinates.
 */
export function createFakeLayeredProvider(
  options: FakeLayeredProviderOptions,
): SpatialFactsPort {
  const providerId = options.providerId;
  const worldId = options.worldId ?? "world-1";
  const generation = options.generation ?? "gen-1";
  const sourceEpoch = options.sourceEpoch ?? "epoch-1";
  const frameRef = resourceRef(
    providerId,
    "spatial-frame",
    "floor-frame",
    "f1",
  );
  const frame = metricFrame2D("tile", "f1");
  const clock = options.clock ?? (() => 1_000);
  const layers = new Map(
    options.floors.map((floor) => {
      const bounds = floor.bounds ?? {
        minX: 0,
        minY: 0,
        maxX: 3,
        maxY: 3,
      };
      const cells = new Map<string, GridCell>();
      for (const [key, state] of Object.entries(floor.cells ?? {})) {
        cells.set(key, { state });
      }
      return [floor.spaceId, { bounds, cells }] as const;
    }),
  );

  function scopeFor(spaceId: string): SpatialScope {
    return makeScope({
      providerId,
      worldId,
      generation,
      spaceId,
      representation: "layered",
      frameRef,
      sourceEpoch,
    });
  }

  function layerOrThrow(spaceId: string): {
    bounds: {
      readonly minX: number;
      readonly minY: number;
      readonly maxX: number;
      readonly maxY: number;
    };
    cells: Map<string, GridCell>;
  } {
    const layer = layers.get(spaceId);
    if (layer === undefined) {
      throw new DomainProviderError(
        "not_found",
        `unknown layered space ${spaceId}`,
      );
    }
    return layer;
  }

  return {
    async describe(query): Promise<SpatialDescribeResult> {
      layerOrThrow(query.scope.spaceId);
      return {
        providerId,
        spaces: [...layers.keys()].map((spaceId) => {
          const layer = layerOrThrow(spaceId);
          return {
            spaceId,
            representation: "layered" as const,
            frame,
            bounds: {
              kind: "bounds-2d" as const,
              frameRef,
              min: [layer.bounds.minX, layer.bounds.minY] as const,
              max: [layer.bounds.maxX, layer.bounds.maxY] as const,
            },
            capabilities: [
              {
                operationId: "spatial.read.layered-window/v1",
                contractVersion: "1",
                representations: ["layered"],
                fields: ["occupancy"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation: true,
              },
            ],
            changeSubscription: false,
            limitations: [
              "floors are independent spaces",
              "cross-floor connection requires an explicit transition",
            ],
          };
        }),
        diagnostics: emptyDiagnostics(),
      };
    },

    async readWindow(query, context): Promise<SpatialReadWindowResult> {
      context.signal?.throwIfAborted();
      if (query.target.kind !== "metric-window") {
        throw unsupported("layered backend supports only metric windows");
      }
      const bounds = query.target.bounds;
      if (bounds.kind !== "bounds-2d") {
        throw unsupported("layered backend requires bounds-2d");
      }
      const spaceId = query.scope.spaceId;
      const layer = layerOrThrow(spaceId);
      assertSupportedFields(query.fields, ["occupancy"], "layered backend");
      const halo = query.target.halo ?? 0;
      const minX = Math.max(layer.bounds.minX, bounds.min[0] - halo);
      const minY = Math.max(layer.bounds.minY, bounds.min[1] - halo);
      const maxX = Math.min(layer.bounds.maxX, bounds.max[0] + halo);
      const maxY = Math.min(layer.bounds.maxY, bounds.max[1] + halo);
      const elements: SpatialElementFact[] = [];
      const partitionIds = new Set<string>();
      let truncated = false;
      for (let y = minY; y <= maxY && !truncated; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          if (elements.length >= query.limits.maxElements) {
            truncated = true;
            break;
          }
          const partition = `floor:${spaceId}:${Math.floor(x / 4)}:${Math.floor(y / 4)}`;
          if (partitionIds.size >= query.limits.maxPartitions) {
            truncated = true;
            break;
          }
          partitionIds.add(partition);
          const cell = layer.cells.get(cellKey(x, y));
          elements.push({
            partitionId: partition,
            coordinates: [x, y],
            state: cell?.state ?? "unknown",
          });
        }
      }
      const requestedExtent = `bounds-2d:${bounds.min[0]},${bounds.min[1]}:${bounds.max[0]},${bounds.max[1]}`;
      const interfaces: SpatialObservedInterface[] = [];
      for (const transition of options.transitions ?? []) {
        if (transition.fromSpaceId !== spaceId) {
          continue;
        }
        const [x, y] = transition.fromCell.split(",").map(Number);
        const [toX, toY] = transition.toCell.split(",").map(Number);
        if (x < minX || x > maxX || y < minY || y > maxY) {
          continue;
        }
        interfaces.push({
          id: transition.id,
          kind: "transition-link",
          partitionId: `floor:${spaceId}:${Math.floor(x / 4)}:${Math.floor(y / 4)}`,
          direction: "forward",
          connectionDirection: "forward",
          spans: [],
          targetSpaceId: transition.toSpaceId,
          targetPartitionId: `floor:${transition.toSpaceId}:${Math.floor(toX / 4)}:${Math.floor(toY / 4)}`,
        });
      }
      return {
        snapshot: {
          scope: scopeFor(spaceId),
          revision: "r1",
          sourceEpoch,
          elements,
          partitions: [...partitionIds]
            .sort()
            .map((partition) => ({
              partitionId: partition,
              version: `lv:${partition}`,
              state: "read" as const,
              elementCount: elements.filter(
                (element) => element.partitionId === partition,
              ).length,
            })),
          interfaces,
          coverage: computeCoverage(
            elements,
            requestedExtent,
            requestedExtent,
            truncated,
            partitionIds.size,
          ),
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
            return {
              dependency,
              status:
                dependency.version === undefined
                  ? ("unverifiable" as const)
                  : dependency.version === `lv:${dependency.id}`
                    ? ("unchanged" as const)
                    : ("changed" as const),
            };
          }
          if (dependency.kind === "space") {
            if (dependency.id !== query.scope.spaceId) {
              return { dependency, status: "unavailable" as const };
            }
            return {
              dependency,
              status:
                dependency.version === undefined
                  ? ("unverifiable" as const)
                  : dependency.version === sourceEpoch
                    ? ("unchanged" as const)
                    : ("changed" as const),
              observedVersion: sourceEpoch,
            };
          }
          if (dependency.kind === "frame") {
            if (dependency.id !== frameRef.resourceId) {
              return { dependency, status: "unavailable" as const };
            }
            return {
              dependency,
              status:
                dependency.version === undefined ||
                frame.revision === undefined
                  ? ("unverifiable" as const)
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

export interface FakeTopologyProviderOptions {
  readonly providerId: string;
  readonly worldId?: string;
  readonly generation?: string;
  readonly sourceEpoch?: string;
  readonly spaceId?: string;
  readonly nodes: readonly string[];
  readonly edges?: readonly {
    readonly id: string;
    readonly from: string;
    readonly to: string;
    readonly direction?: "forward" | "backward" | "bidirectional";
    readonly conditions?: readonly string[];
    readonly evidence?: readonly EvidenceRef[];
  }[];
  readonly clock?: () => number;
}

/**
 * Pure-topology fake. It has no coordinates, bounds, distance or area. Read
 * results are nodes and directed edges only.
 */
export function createFakeTopologyProvider(
  options: FakeTopologyProviderOptions,
): SpatialFactsPort & {
  spaceId: string;
} {
  const providerId = options.providerId;
  const worldId = options.worldId ?? "world-1";
  const generation = options.generation ?? "gen-1";
  const sourceEpoch = options.sourceEpoch ?? "epoch-1";
  const spaceId = options.spaceId ?? "graph-1";
  const frameRef = resourceRef(providerId, "spatial-frame", "graph-frame", "f1");
  const frame = topologyFrame("f1");
  const clock = options.clock ?? (() => 1_000);
  const nodes = new Set(options.nodes);
  const edges = options.edges ?? [];

  function scope(): SpatialScope {
    return makeScope({
      providerId,
      worldId,
      generation,
      spaceId,
      representation: "topology",
      frameRef,
      sourceEpoch,
    });
  }

  function nodeVersion(nodeId: string): string {
    if (!nodes.has(nodeId)) {
      return "missing";
    }
    const adjacent = edges
      .filter((edge) => edge.from === nodeId || edge.to === nodeId)
      .map((edge) => `${edge.id}:${edge.from}>${edge.to}`)
      .sort();
    return `nv:${hashText(adjacent.join("|"))}`;
  }

  return {
    spaceId,

    async describe(query): Promise<SpatialDescribeResult> {
      if (query.scope.spaceId !== spaceId) {
        throw new DomainProviderError(
          "not_found",
          `unknown topology space ${query.scope.spaceId}`,
        );
      }
      return {
        providerId,
        spaces: [
          {
            spaceId,
            representation: "topology",
            frame,
            capabilities: [
              {
                operationId: "spatial.read.topology-neighborhood/v1",
                contractVersion: "1",
                representations: ["topology"],
                fields: ["connectivity", "identity"],
                supportsSnapshotConsistency: true,
                supportsVersionValidation: true,
              },
            ],
            changeSubscription: false,
            limitations: [
              "no coordinates, distance, area or heading",
              "edges may be directed or conditional",
            ],
          },
        ],
        diagnostics: emptyDiagnostics(),
      };
    },

    async readWindow(query, context): Promise<SpatialReadWindowResult> {
      context.signal?.throwIfAborted();
      if (query.target.kind !== "topology-neighborhood") {
        throw unsupported("topology backend supports only topology-neighborhood");
      }
      assertSupportedFields(
        query.fields,
        ["connectivity", "identity"],
        "topology backend",
      );
      const maxHops = Math.min(query.target.maxHops, 16);
      const visited = new Set<string>();
      const frontier: Array<{ id: string; hops: number }> =
        query.target.seeds.map((id) => ({ id, hops: 0 }));
      while (frontier.length > 0) {
        const next = frontier.shift();
        if (next === undefined || next.hops > maxHops || visited.has(next.id)) {
          continue;
        }
        visited.add(next.id);
        for (const edge of edges) {
          const direction = edge.direction ?? "forward";
          const neighbor =
            edge.from === next.id &&
            (direction === "forward" || direction === "bidirectional")
              ? edge.to
              : edge.to === next.id &&
                  (direction === "backward" || direction === "bidirectional")
                ? edge.from
                : undefined;
          if (neighbor === undefined || visited.has(neighbor)) {
            continue;
          }
          frontier.push({ id: neighbor, hops: next.hops + 1 });
        }
      }
      const elements: SpatialElementFact[] = [...visited].map((id) => ({
        partitionId: id,
        coordinates: [],
        state: nodes.has(id) ? ("present" as const) : ("unknown" as const),
        version: nodeVersion(id),
      }));
      const gaps = query.target.seeds
        .filter((seed) => !nodes.has(seed))
        .map((seed) => ({
          reason: "unobserved" as const,
          elementCount: 1,
          detail: `unknown seed ${seed}`,
        }));
      const interfaces: SpatialObservedInterface[] = edges
        .filter((edge) => visited.has(edge.from) && visited.has(edge.to))
        .map((edge) => ({
          id: edge.id,
          kind: "transition-link",
          partitionId: edge.from,
          direction: edge.direction ?? "forward",
          connectionDirection: edge.direction ?? "forward",
          spans: [],
          targetPartitionId: edge.to,
          ...(edge.conditions === undefined
            ? {}
            : { conditions: edge.conditions }),
          ...(edge.evidence === undefined ? {} : { evidence: edge.evidence }),
        }));
      const coverage = computeCoverage(
        elements,
        `topology:${query.target.seeds.length} seeds/${maxHops} hops`,
        `topology:${visited.size} nodes`,
        false,
        visited.size,
      );
      return {
        snapshot: {
          scope: scope(),
          revision: `nr:${hashText([...visited].sort().join("|"))}`,
          sourceEpoch,
          elements,
          partitions: [...visited].sort().map((id) => ({
            partitionId: id,
            version: nodeVersion(id),
            state: nodes.has(id) ? ("read" as const) : ("unscanned" as const),
            elementCount: 1,
          })),
          interfaces,
          coverage: {
            ...coverage,
            gaps,
            complete: gaps.length === 0,
            readExtent: gaps.length === 0 ? coverage.readExtent : undefined,
          },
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
            const current = nodeVersion(dependency.id);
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
                dependency.id === spaceId &&
                dependency.version === sourceEpoch
                  ? ("unchanged" as const)
                  : ("changed" as const),
            };
          }
          if (dependency.kind === "frame") {
            if (dependency.id !== frameRef.resourceId) {
              return { dependency, status: "unavailable" as const };
            }
            return {
              dependency,
              status:
                dependency.version === undefined ||
                frame.revision === undefined
                  ? ("unverifiable" as const)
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

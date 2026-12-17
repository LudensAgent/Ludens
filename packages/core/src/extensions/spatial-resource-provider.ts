/**
 * P7 `spatial` resource provider over an authorized L5.4 provider.
 *
 * Reuses the existing ResourceService path: one bounded summary entry, exact
 * projection ref, provider diagnostics. Composition binds the scope/target and
 * budget; the query text cannot widen either. Register either this P7 provider
 * or the P3 spatial port for a source, not both.
 */

import type {
  ContextEntry,
} from "@ludensagent/core/context/types.ts";
import type {
  ResourceCallContext,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
  ResourceSearchRequest,
  SpatialProvider as CoreSpatialProvider,
} from "@ludensagent/core/extensions/types.ts";
import {
  mapDomainProviderError,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  spatialOverviewEntry,
} from "@ludensagent/core/extensions/spatial-context-adapter.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isDomainProviderError,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  deriveSpatialReadLimits,
  SPATIAL_FACTS_LIMITS,
  type SpatialAnchorSearchResult,
  type SpatialBounds3,
  type SpatialCognitionProvider,
  type SpatialElementFact,
  type SpatialFactsPort,
  type SpatialReadTarget,
  type SpatialRecallConcept,
  type SpatialRecalledRegion,
  type SpatialRecallPredicate,
  type SpatialResult,
  type SpatialScope,
  type SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial";

export interface ResolvedSpatialResourceContext {
  readonly provider: SpatialCognitionProvider;
  readonly scope: SpatialScope;
  readonly target?: SpatialReadTarget;
  /** Read-only facts for bounded observed material, coordinate and anchor lookup. */
  readonly facts?: Pick<SpatialFactsPort, "readWindow" | "searchAnchors" | "readPartitionSummaries">;
  /** Previously visited grounded [x, y, z] positions in this scope's space. */
  readonly visitedCells?: ReadonlyArray<readonly number[]>;
  /** Optional declarative domain concepts translating query terms into recall predicates. */
  readonly recallVocabulary?: readonly SpatialRecallConcept[];
  /** Optional occupied material names that cannot support a standing actor (e.g. fluids or hazards). */
  readonly nonStandableMaterials?: readonly string[];
  /** Optional concise factual note surfaced when a spatial query asks about macro blank-region coverage. */
  readonly coverageQueryNote?: string;
}

export interface SpatialResourceProviderOptions extends ResolvedSpatialResourceContext {
  readonly resourceScope: ResourceScope;
  readonly target: SpatialReadTarget;
  /** Trusted provider and scope for this call, with optional live window, facts and trail. */
  readonly resolveContext?: () => ResolvedSpatialResourceContext | Promise<ResolvedSpatialResourceContext>;
  /** Optional dynamic target resolver (e.g. following the actor's live position). */
  readonly resolveTarget?: () => SpatialReadTarget;
  readonly limits: SpatialWorkLimits;
  readonly actorId?: string;
  readonly clock?: () => number;
  readonly maxContentChars?: number;
}

const DEFAULT_FACTS_MAX_CHARS = 5_500;
const MAX_MATCHED_MATERIALS = 8;
const MAX_MATCHED_COORDS_PER_MATERIAL = 6;
const MAX_MATCHED_CLUSTERS_PER_MATERIAL = 3;
const MIN_MATERIAL_CELLS_FOR_GEOMETRY = 12;
const MAX_SUMMARY_MATERIALS = 16;
const MAX_SUMMARY_COORDS_PER_MATERIAL = 3;
const MAX_SUMMARY_ANCHOR_COUNTS = 8;
const MAX_ANCHOR_COUNT_LABEL_CHARS = 64;
const VOXEL_ANCHOR_SAMPLE_LIMIT = 64;
const ANCHOR_CLUSTER_RADIUS = 10;
const MAX_FLAT_PLATEAUS = 6;
const MAX_ADDITIONAL_PLATEAU_MATERIALS = 2;
const MAX_OPEN_LAYERS = 6;
const LOWER_ELEVATION_OFFSET = 6;
const LOCAL_CEILING_MAX_CLEARANCE = 8;
const COMPASS_BEARINGS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
const CARDINAL_FACES = [
  [0, 0, -1, "N"], [1, 0, 0, "E"], [0, 0, 1, "S"], [-1, 0, 0, "W"],
] as const;
const VOXEL_FACES = [...CARDINAL_FACES, [0, 1, 0, "UP"], [0, -1, 0, "DOWN"]] as const;
const STEP_ELEVATIONS = [-1, 0, 1] as const;

interface ObservedMaterialGroup {
  readonly material: string;
  count: number;
  readonly samples: {
    readonly coords: readonly number[];
    readonly distSq: number;
    readonly stale: boolean;
  }[];
}

function queryTokens(query: string) {
  const raw = query.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  const parts = raw.flatMap((token) => token.split("_").filter((part) => [...part].length >= 4));
  return [...new Set([...raw, ...parts])].map((token) => ({
    token, wholeSegment: [...token].length === 2,
  }));
}

function parseQueryElevations(query: string, coordinateLevels: readonly number[]): readonly number[] {
  const levels = new Set(coordinateLevels.filter(Number.isSafeInteger));
  // A parenthesized coordinate triple already contributes its middle coordinate.
  for (const match of query.matchAll(
    /\b(?:y|elevation(?:\s+slice)?|slice)\s*[:=]?\s*(?:\(\s*(?!-?\d+\s*,))?(-?\d+)(?:\s*(?:\.\.|[-~])\s*(-?\d+))?/gi,
  )) {
    const start = Number(match[1]);
    if (!Number.isSafeInteger(start)) continue;
    if (match[2] !== undefined) {
      const end = Number(match[2]);
      if (Number.isSafeInteger(end)) {
        const lo = Math.min(start, end);
        const hi = Math.min(lo + 12, Math.max(start, end));
        for (let y = lo; y <= hi; y += 1) levels.add(y);
        continue;
      }
    }
    levels.add(start);
  }
  return [...levels].sort((a, b) => a - b);
}

function parseQueryHorizontalBounds(query: string) {
  const bounds: Partial<Record<"x" | "z", readonly [number, number]>> = {};
  for (const match of query.matchAll(
    /\b([xz])\s*[:=]?\s*(-?\d+)\s*(?:\.\.|[-~])\s*(-?\d+)/gi,
  )) {
    const start = Number(match[2]);
    const end = Number(match[3]);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end)) {
      const axis = match[1]!.toLowerCase() === "x" ? "x" : "z";
      bounds[axis] = [Math.min(start, end), Math.max(start, end)];
    }
  }
  return bounds;
}

interface OpenCell {
  readonly x: number;
  readonly z: number;
  readonly distSq: number;
}

function horizontalExtent(points: readonly Pick<OpenCell, "x" | "z">[]) {
  if (points.length === 0) return undefined;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const { x, z } of points) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  return { x: [minX, maxX], z: [minZ, maxZ] } as const;
}

function compareOpenCells(a: OpenCell, b: OpenCell) {
  return a.distSq - b.distSq || a.x - b.x || a.z - b.z;
}

function compassBearing(dx: number, dz: number) {
  return COMPASS_BEARINGS[(Math.round(Math.atan2(dx, -dz) / (Math.PI / 4)) + 8) % 8]!;
}

function describeOpenCells(cells: readonly OpenCell[], y: number, limit: number, spacing: number) {
  const bounds = horizontalExtent(cells);
  const nearest: OpenCell[] = [];
  for (const cell of cells) {
    if (nearest.every((point) => (cell.x - point.x) ** 2 + (cell.z - point.z) ** 2 >= spacing ** 2)) {
      nearest.push(cell);
      if (nearest.length === limit) break;
    }
  }
  return {
    extent: bounds ? ` x=${bounds.x.join("..")} z=${bounds.z.join("..")}` : "",
    nearest: nearest.map(({ x, z }) => `(${x},${y},${z})`).join(", "),
  };
}

interface VoxelCell extends OpenCell {
  readonly y: number;
}

interface FrontierGroup {
  count: number;
  minY: number;
  maxY: number;
  near: VoxelCell;
  nearHorizontalGap: boolean;
  unvisitedCount: number;
  nearUnvisited?: VoxelCell;
}

function recordFrontier(
  groups: Map<string, FrontierGroup>,
  bearing: string,
  cell: VoxelCell,
  horizontalGap: boolean,
  unvisited = false,
) {
  const group = groups.get(bearing) ?? {
    count: 0, minY: cell.y, maxY: cell.y, near: cell, nearHorizontalGap: horizontalGap,
    unvisitedCount: 0,
  };
  group.count += 1;
  group.minY = Math.min(group.minY, cell.y);
  group.maxY = Math.max(group.maxY, cell.y);
  if (cell.distSq < group.near.distSq ||
      (cell.distSq === group.near.distSq && horizontalGap && !group.nearHorizontalGap)) {
    group.near = cell;
    group.nearHorizontalGap = horizontalGap;
  }
  if (unvisited) {
    group.unvisitedCount += 1;
    if (group.nearUnvisited === undefined || compareVoxelCells(cell, group.nearUnvisited) < 0) {
      group.nearUnvisited = cell;
    }
  }
  groups.set(bearing, group);
}

function elevationRange(minY: number, maxY: number) {
  return minY === maxY ? `${minY}` : `${minY}..${maxY}`;
}

function formatVoxelCell({ x, y, z }: VoxelCell) {
  return `(${x},${y},${z})`;
}

function compareVoxelCells(a: VoxelCell, b: VoxelCell) {
  return compareOpenCells(a, b) || a.y - b.y;
}

function voxelDistanceSquared(a: VoxelCell, b: VoxelCell) {
  return (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
}

function collectVerticalLinks(cells: readonly VoxelCell[], spacing: number) {
  const byPosition = new Map(cells.map(cell => [`${cell.x},${cell.y},${cell.z}`, cell]));
  const seen = new Set<VoxelCell>();
  const chains: { low: VoxelCell; high: VoxelCell; nearest: VoxelCell }[] = [];
  for (const seed of cells) {
    if (seen.has(seed)) continue;
    seen.add(seed);
    const chain = [seed];
    let low = seed;
    let high = seed;
    let nearest = seed;
    for (let index = 0; index < chain.length; index += 1) {
      const cell = chain[index]!;
      const { x, y, z } = cell;
      if (y < low.y || (y === low.y && compareVoxelCells(cell, low) < 0)) low = cell;
      if (y > high.y || (y === high.y && compareVoxelCells(cell, high) < 0)) high = cell;
      if (compareVoxelCells(cell, nearest) < 0) nearest = cell;
      // Level edges can connect separate stair runs within the same passage.
      for (const [dx, , dz] of CARDINAL_FACES) {
        for (const dy of [-1, 1]) {
          const neighbor = byPosition.get(`${x + dx},${y + dy},${z + dz}`);
          if (neighbor === undefined || seen.has(neighbor)) continue;
          seen.add(neighbor);
          chain.push(neighbor);
        }
      }
    }
    if (high.y - low.y >= 2) chains.push({ low, high, nearest });
  }
  chains.sort((a, b) => compareVoxelCells(a.nearest, b.nearest));
  const links: typeof chains = [];
  for (const chain of chains) {
    if (links.every(link => [chain.low, chain.high].every(endpoint =>
      voxelDistanceSquared(endpoint, link.low) >= spacing ** 2 &&
      voxelDistanceSquared(endpoint, link.high) >= spacing ** 2
    ))) {
      links.push(chain);
      if (links.length === 3) break;
    }
  }
  return links;
}

function formatVerticalLink({ low, high }: { low: VoxelCell; high: VoxelCell }) {
  return `${formatVoxelCell(low)}->${formatVoxelCell(high)}`;
}

function inVoxelWindow({ min, max }: SpatialBounds3, x: number, y: number, z: number) {
  return x >= min[0] && x <= max[0] && y >= min[1] && y <= max[1] && z >= min[2] && z <= max[2];
}

function summarizeLocalRoom(
  standable: ReadonlyMap<string, VoxelCell>,
  isUnknown: (x: number, y: number, z: number) => boolean,
  centerX: number,
  centerY: number,
  centerZ: number,
  visited: ReadonlySet<string> | undefined,
) {
  let seed: VoxelCell | undefined;
  for (const cell of standable.values()) {
    if (Math.max(Math.abs(cell.x - centerX), Math.abs(cell.z - centerZ)) <= 4 &&
        Math.abs(cell.y - Math.round(centerY)) <= 3 &&
        (seed === undefined || compareVoxelCells(cell, seed) < 0)) {
      seed = cell;
    }
  }
  if (seed === undefined) return undefined;
  const localSeed = seed;
  const inLocalBox = (x: number, z: number) =>
    Math.abs(x - centerX) <= 12 && Math.abs(z - centerZ) <= 12;
  const reachableWithin = (elevation: number) => {
    const cells = [localSeed];
    const seen = new Set(cells);
    for (let index = 0; index < cells.length; index += 1) {
      const { x, y, z } = cells[index]!;
      for (const [dx, , dz] of CARDINAL_FACES) {
        const nx = x + dx;
        const nz = z + dz;
        if (!inLocalBox(nx, nz)) continue;
        for (const dy of STEP_ELEVATIONS) {
          const ny = y + dy;
          if (Math.abs(ny - localSeed.y) > elevation) continue;
          const neighbor = standable.get(`${nx},${ny},${nz}`);
          if (neighbor === undefined || seen.has(neighbor)) continue;
          seen.add(neighbor);
          cells.push(neighbor);
        }
      }
    }
    return cells;
  };
  const cells = reachableWithin(4);
  if (cells.length < 4) return undefined;

  const nearTrail = ({ x, y, z }: VoxelCell) => {
    for (let dx = -2; dx <= 2; dx += 1) {
      const reachZ = 2 - Math.abs(dx);
      for (let dz = -reachZ; dz <= reachZ; dz += 1) {
        if (STEP_ELEVATIONS.some(dy => visited?.has(`${x + dx},${y + dy},${z + dz}`))) return true;
      }
    }
    return false;
  };
  const exits = new Map<string, { cell: VoxelCell; outer?: VoxelCell; rank: number }>();
  let minY = localSeed.y;
  let maxY = localSeed.y;
  for (const cell of cells) {
    const { x, y, z } = cell;
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
    for (const [dx, , dz, direction] of CARDINAL_FACES) {
      const nx = x + dx;
      const nz = z + dz;
      const outside = !inLocalBox(nx, nz);
      const bearing = x === centerX && z === centerZ ? direction : compassBearing(x - centerX, z - centerZ);
      for (const dy of STEP_ELEVATIONS) {
        const ny = y + dy;
        const outer = outside ? standable.get(`${nx},${ny},${nz}`) : undefined;
        if (outer === undefined && !isUnknown(nx, ny, nz)) continue;
        const rank = outer !== undefined ? 0 : dy === 0 ? 1 : 2;
        const current = exits.get(bearing);
        if (current === undefined || rank < current.rank ||
            (rank === current.rank && compareVoxelCells(cell, current.cell) < 0)) {
          exits.set(bearing, { cell, outer, rank });
        }
      }
    }
  }
  const exitDetails = [...exits]
    .sort(([a, left], [b, right]) => left.rank - right.rank || compareVoxelCells(left.cell, right.cell) || a.localeCompare(b))
    .slice(0, 6)
    .map(([bearing, { cell, outer }]) => {
      const exit = `${bearing}@${formatVoxelCell(cell)}`;
      if (visited === undefined) return exit;
      const onTrail = nearTrail(cell) && (outer === undefined || nearTrail(outer));
      return `${exit}${onTrail ? "[visited]" : "[unvisited]"}`;
    });
  const vertical = collectVerticalLinks(reachableWithin(8), 4).map(link => {
    const endpoint = link.high.y > localSeed.y ? link.high : link.low;
    const tag = visited === undefined ? "" : nearTrail(endpoint) ? "[visited]" : "[unvisited]";
    return `${formatVerticalLink(link)}${tag}`;
  });
  if (exitDetails.length === 0 && vertical.length === 0) return undefined;
  return [
    `local room/junction (R<=12m): ${cells.length} walkable cells, y=${elevationRange(minY, maxY)}`,
    exitDetails.length > 0 && `exits: ${exitDetails.join(", ")}`,
    vertical.length > 0 && `vertical: ${vertical.join(", ")}`,
  ].filter(Boolean).join(" | ");
}

const MACRO_COVERAGE_QUERY_PATTERN = /\b(?:coverage|unvisited|unexplored|blank|gaps?)\b|未探|空白|覆盖/iu;

function normalizeMaterialKey(material: string): string {
  const lower = material.trim().toLowerCase();
  const sep = lower.indexOf(":");
  return sep >= 0 ? lower.slice(sep + 1) : lower;
}

function buildNonStandableSet(
  materials: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (materials === undefined || materials.length === 0) return undefined;
  const set = new Set<string>();
  for (const material of materials) {
    const trimmed = material.trim().toLowerCase();
    if (trimmed.length === 0) continue;
    set.add(trimmed);
    const bare = normalizeMaterialKey(trimmed);
    if (bare.length > 0) set.add(bare);
  }
  return set.size > 0 ? set : undefined;
}

function isNonStandableMaterial(
  material: string | undefined,
  nonStandable: ReadonlySet<string> | undefined,
): boolean {
  if (material === undefined || nonStandable === undefined) return false;
  const lower = material.trim().toLowerCase();
  return nonStandable.has(lower) || nonStandable.has(normalizeMaterialKey(lower));
}

function formatMacroCoverageScopeNote(
  query: string | undefined,
  target: SpatialReadTarget,
  coverageQueryNote: string | undefined,
): string | undefined {
  if (query === undefined || !MACRO_COVERAGE_QUERY_PATTERN.test(query)) return undefined;
  let windowDesc = "the local spatial window";
  if (target.kind === "metric-window") {
    const { min, max } = target.bounds;
    const spanX = Math.max(0, max[0]! - min[0]!);
    const spanZ = target.bounds.kind === "bounds-3d"
      ? Math.max(0, max[2]! - min[2]!)
      : Math.max(0, max[1]! - min[1]!);
    const radius = Math.max(1, Math.ceil(Math.max(spanX, spanZ) / 2));
    windowDesc = `the local spatial window (R<=${radius}m around center)`;
  }
  const extra = coverageQueryNote?.trim();
  return `Scope note: this spatial query only inspects ${windowDesc} and remembered anchors, not global unexplored-region coverage.${extra ? ` ${extra}` : ""}`;
}

function summarizeOpenFrontiers(
  emptyByY: ReadonlyMap<number, readonly OpenCell[]>,
  observed: ReadonlyMap<string, SpatialElementFact["state"]>,
  occupiedMaterials: ReadonlyMap<string, string>,
  bounds: SpatialBounds3,
  visitedCells: ResolvedSpatialResourceContext["visitedCells"],
  nonStandableMaterials?: ReadonlySet<string>,
) {
  const { min, max } = bounds;
  const centerX = (min[0] + max[0]) / 2;
  const centerY = (min[1] + max[1]) / 2;
  const centerZ = (min[2] + max[2]) / 2;
  const lowerMaxY = Math.floor(centerY) - LOWER_ELEVATION_OFFSET;
  const isUnknown = (x: number, y: number, z: number) =>
    inVoxelWindow(bounds, x, y, z) && !observed.has(`${x},${y},${z}`);
  const visited = visitedCells && new Set(visitedCells
    .filter(point => point.length === 3 && point.every(Number.isFinite))
    .map(point => point.map(Math.floor).join(",")));
  const isNearVisited = ({ x, y, z }: VoxelCell) => {
    if (visited === undefined) return false;
    for (let dx = -2; dx <= 2; dx += 1) {
      const reachZ = 2 - Math.abs(dx);
      for (let dz = -reachZ; dz <= reachZ; dz += 1) {
        if (visited.has(`${x + dx},${y},${z + dz}`)) return true;
      }
    }
    return false;
  };
  const groups = new Map<string, FrontierGroup>();
  const lowerGroups = new Map<string, FrontierGroup>();
  const walkableGroups = new Map<string, FrontierGroup>();
  const standable = new Map<string, VoxelCell>();
  for (const [y, cells] of emptyByY) {
    const layerGroups = y <= lowerMaxY ? [groups, lowerGroups] : [groups];
    for (const { x, z } of cells) {
      if (!inVoxelWindow(bounds, x, y, z)) continue;
      const face = VOXEL_FACES.find(([nx, ny, nz]) => isUnknown(x + nx, y + ny, z + nz));
      const belowKey = `${x},${y - 1},${z}`;
      const canStand = y - 1 >= min[1] && y + 1 <= max[1] &&
        observed.get(belowKey) === "occupied" &&
        !isNonStandableMaterial(occupiedMaterials.get(belowKey), nonStandableMaterials) &&
        observed.get(`${x},${y + 1},${z}`) === "empty";
      if (!face && !canStand) continue;
      const dx = x - centerX;
      const dz = z - centerZ;
      // At the horizontal center, use the bearing of the first unknown face.
      const bearing = dx === 0 && dz === 0 ? undefined : compassBearing(dx, dz);
      const cell = { x, y, z, distSq: dx * dx + (y - centerY) ** 2 + dz * dz };
      if (face) {
        for (const layerGroup of layerGroups) {
          recordFrontier(layerGroup, bearing ?? face[3], cell, face[1] === 0);
        }
      }
      if (!canStand) continue;
      standable.set(`${x},${y},${z}`, cell);
      const step = CARDINAL_FACES.find(([nx, , nz]) =>
        STEP_ELEVATIONS.some(ny => isUnknown(x + nx, y + ny, z + nz)));
      if (step) {
        const unvisited = visited !== undefined && !isNearVisited(cell);
        recordFrontier(walkableGroups, bearing ?? step[3], cell, true, unvisited);
      }
    }
  }
  const rankGroups = (byBearing: ReadonlyMap<string, FrontierGroup>) =>
    [...byBearing].sort(([a, left], [b, right]) =>
      right.count - left.count || left.near.distSq - right.near.distSq || a.localeCompare(b));
  const describeGroup = ([bearing, { count, minY, maxY, near }]: [string, FrontierGroup], tag = "", sample = near) => {
    return `${bearing}(${count} ${count === 1 ? "cell" : "cells"}, y=${elevationRange(minY, maxY)}, near ${formatVoxelCell(sample)}${tag})`;
  };
  const primary = rankGroups(groups).slice(0, 6);
  const displayed = new Map(primary);
  const lower = rankGroups(lowerGroups)
    .filter(([bearing, { near }]) => {
      const primaryNear = displayed.get(bearing)?.near;
      return primaryNear?.x !== near.x || primaryNear.y !== near.y || primaryNear.z !== near.z;
    })
    .slice(0, 4);
  const lines: string[] = [];
  if (primary.length > 0) {
    lines.push(`open frontiers (adjacent to unknown): ${primary.map(group => describeGroup(group)).join("; ")}`);
  }
  if (lower.length > 0) {
    lines.push(`lower open frontiers (y<=${lowerMaxY}): ${lower.map(group => describeGroup(group)).join("; ")}`);
  }
  if (walkableGroups.size > 0) {
    const rankedWalkable = [...walkableGroups].sort(([a, left], [b, right]) =>
      Number(right.unvisitedCount > 0) - Number(left.unvisitedCount > 0) ||
      right.count - left.count ||
      (left.nearUnvisited ?? left.near).distSq - (right.nearUnvisited ?? right.near).distSq ||
      a.localeCompare(b));
    const summaries = rankedWalkable.slice(0, 6).map((group) => {
      const { count, near, unvisitedCount, nearUnvisited } = group[1];
      const sample = nearUnvisited ?? near;
      const floorMaterial = occupiedMaterials.get(`${sample.x},${sample.y - 1},${sample.z}`);
      const tags: string[] = [];
      if (visited !== undefined) {
        if (unvisitedCount === 0) tags.push("visited");
        else if (unvisitedCount < count) tags.push(`${unvisitedCount}/${count} unvisited`);
        else tags.push("unvisited");
      }
      if (floorMaterial !== undefined) tags.push(`on ${floorMaterial}`);
      const tag = tags.length > 0 ? `[${tags.join(", ")}]` : "";
      return describeGroup(group, tag, sample);
    });
    lines.push(`walkable frontiers (standable adjacent to unknown): ${summaries.join("; ")}`);
  }
  const localRoom = summarizeLocalRoom(standable, isUnknown, centerX, centerY, centerZ, visited);
  const passages = summarizeWalkablePassages(standable, isUnknown, occupiedMaterials, bounds, centerX, centerY, centerZ, visited);
  return { lines, walkablePassages: passages && [localRoom, passages].filter(Boolean).join("\n") };
}

function summarizeWalkablePassages(
  standable: ReadonlyMap<string, VoxelCell>,
  isUnknown: (x: number, y: number, z: number) => boolean,
  occupiedMaterials: ReadonlyMap<string, string>,
  bounds: SpatialBounds3,
  centerX: number,
  centerY: number,
  centerZ: number,
  visited: ReadonlySet<string> | undefined,
) {
  if (standable.size < 4) return undefined;
  const seen = new Set<string>();
  const components: {
    cells: VoxelCell[];
    nearest: VoxelCell;
    minY: number;
    maxY: number;
    steps?: string;
    junctions: VoxelCell[];
    narrowCount: number;
    deadEnds: VoxelCell[];
  }[] = [];
  for (const [key, seed] of standable) {
    if (seen.has(key)) continue;
    seen.add(key);
    const cells = [seed];
    const junctions: VoxelCell[] = [];
    const deadEnds: VoxelCell[] = [];
    let nearest = seed;
    let narrowCount = 0;
    let minY = seed.y;
    let maxY = seed.y;
    let minStepY = Infinity;
    let maxStepY = -Infinity;
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index]!;
      const { x, y, z } = cell;
      if (compareVoxelCells(cell, nearest) < 0) nearest = cell;
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      let degree = 0;
      let alongX = false;
      let alongZ = false;
      for (const [dx, , dz] of CARDINAL_FACES) {
        for (const dy of STEP_ELEVATIONS) {
          const neighborKey = `${x + dx},${y + dy},${z + dz}`;
          const neighbor = standable.get(neighborKey);
          if (neighbor === undefined) continue;
          degree += 1;
          alongX ||= dx !== 0;
          alongZ ||= dz !== 0;
          if (dy !== 0) {
            minStepY = Math.min(minStepY, y, neighbor.y);
            maxStepY = Math.max(maxStepY, y, neighbor.y);
          }
          if (seen.has(neighborKey)) continue;
          seen.add(neighborKey);
          cells.push(neighbor);
        }
      }
      if (degree >= 3) junctions.push(cell);
      if (alongX !== alongZ) narrowCount += 1;
      // A dead end requires observed neighboring step positions.
      if (degree === 1 && CARDINAL_FACES.every(([dx, , dz]) => STEP_ELEVATIONS.every(dy =>
        inVoxelWindow(bounds, x + dx, y + dy, z + dz) && !isUnknown(x + dx, y + dy, z + dz)
      ))) {
        deadEnds.push(cell);
      }
    }
    const steps = minStepY <= maxStepY ? `steps y=${elevationRange(minStepY, maxStepY)}` : undefined;
    components.push({ cells, nearest, minY, maxY, steps, junctions, narrowCount, deadEnds });
    components.sort((a, b) => compareVoxelCells(a.nearest, b.nearest));
    if (components.length > 4) components.pop();
  }

  const lines = components.map(({ cells, minY, maxY, steps, junctions, narrowCount, deadEnds }) => {
    const { x: xExtent, z: zExtent } = horizontalExtent(cells)!;
    const unvisited: VoxelCell[] = [];
    const arms = new Map<string, { total: number; unvisited: number }>();
    const innerArms = new Map<string, { total: number; unvisited: number }>();
    if (visited?.size) {
      for (const cell of cells) {
        const { x, y, z } = cell;
        const onTrail = STEP_ELEVATIONS.some(dx => STEP_ELEVATIONS.some(dy =>
          STEP_ELEVATIONS.some(dz => visited.has(`${x + dx},${y + dy},${z + dz}`))));
        if (!onTrail) unvisited.push(cell);
        const dx = x - centerX;
        const dz = z - centerZ;
        if (dx === 0 && dz === 0) continue;
        const arm = CARDINAL_FACES[(Math.round(Math.atan2(dx, -dz) / (Math.PI / 2)) + 4) % 4]![3];
        const byArm = Math.abs(dx) + Math.abs(dz) > 2 ? arms : innerArms;
        const counts = byArm.get(arm) ?? { total: 0, unvisited: 0 };
        counts.total += 1;
        if (!onTrail) counts.unvisited += 1;
        byArm.set(arm, counts);
      }
    }
    const armDetails = CARDINAL_FACES.flatMap(([, , , arm]) => {
      const counts = arms.get(arm) ?? innerArms.get(arm);
      if (counts === undefined) return [];
      const status = counts.unvisited === 0 ? "visited" : counts.unvisited === counts.total ? "unvisited"
        : `partial(${counts.unvisited}/${counts.total} unvisited)`;
      return [`${arm}=${status}`];
    });
    const branches: VoxelCell[] = [];
    if (unvisited.length > 0) {
      const junctionCells = new Set(junctions);
      const candidates = unvisited.map(cell => ({
        cell,
        preferred: junctionCells.has(cell) || CARDINAL_FACES.some(([dx, , dz]) =>
          STEP_ELEVATIONS.some(dy => isUnknown(cell.x + dx, cell.y + dy, cell.z + dz))),
      })).sort((a, b) => Number(b.preferred) - Number(a.preferred) || compareVoxelCells(a.cell, b.cell));
      for (const { cell } of candidates) {
        if (branches.every(other => voxelDistanceSquared(cell, other) >= 36)) {
          branches.push(cell);
          if (branches.length === 4) break;
        }
      }
    }
    const branchDetails = branches.map(cell => {
      const dy = cell.y - Math.round(centerY);
      const dyTag = Math.abs(dy) < 2 ? "" : `,${dy > 0 ? "+" : ""}${dy}y`;
      const floorMaterial = occupiedMaterials.get(`${cell.x},${cell.y - 1},${cell.z}`);
      const matTag = floorMaterial === undefined ? "" : `, on ${floorMaterial}`;
      return `${formatVoxelCell(cell)}[${compassBearing(cell.x - centerX, cell.z - centerZ)}${dyTag}${matTag}]`;
    });
    const verticalLinks = steps === undefined ? [] : collectVerticalLinks(cells, 6);
    return [
      `- ${cells.length} ${cells.length === 1 ? "cell" : "cells"}, y=${elevationRange(minY, maxY)} x=${xExtent.join("..")} z=${zExtent.join("..")}`,
      steps,
      verticalLinks.length > 0 && `verticalLinks=${verticalLinks.map(formatVerticalLink).join(", ")}`,
      junctions.length > 0 && `junctions=${junctions.sort(compareVoxelCells).slice(0, 2).map(formatVoxelCell).join(", ")}`,
      narrowCount > 0 && `narrow spans=${narrowCount} ${narrowCount === 1 ? "cell" : "cells"} (1-wide)`,
      deadEnds.length > 0 && `dead-ends=${deadEnds.sort(compareVoxelCells).slice(0, 2).map(formatVoxelCell).join(", ")}`,
      visited?.size && `visited=${cells.length - unvisited.length}/${cells.length} cells`,
      armDetails.length > 0 && `armsFromCenter: ${armDetails.join(", ")}`,
      branchDetails.length > 0 && `unvisitedBranches=${branchDetails.join(", ")}`,
    ].filter(Boolean).join(" | ");
  });
  return ["walkable passages:", ...lines].join("\n");
}

interface ParsedSliceQuery {
  readonly coordinates: readonly { readonly x: number; readonly y: number; readonly z: number }[];
  readonly requestedY: readonly number[];
  readonly xBounds?: readonly [number, number];
  readonly zBounds?: readonly [number, number];
}

interface SliceReadSupplement {
  readonly coverageComplete?: boolean;
  readonly sliceElements?: readonly SpatialElementFact[];
  readonly sliceCompleteByY?: ReadonlySet<number>;
}

function parseSpatialSliceQuery(query: string): ParsedSliceQuery {
  const coordinates = Array.from(
    query.matchAll(/\(\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\)/g),
    ([, x, y, z]) => ({ x: Number(x), y: Number(y), z: Number(z) }),
  );
  const requestedY = parseQueryElevations(query, coordinates.map(({ y }) => y));
  const { x: xBounds, z: zBounds } = parseQueryHorizontalBounds(query);
  return {
    coordinates,
    requestedY,
    ...(xBounds === undefined ? {} : { xBounds }),
    ...(zBounds === undefined ? {} : { zBounds }),
  };
}

function parseSpatialAnchorQuery(query: string) {
  const preposition = /(?:(?<![\w-])(?:near|around|at)\s+)?/;
  const parenthesized = /\(\s*(-?\d+\s*,\s*-?\d+\s*,\s*-?\d+)\s*\)/;
  const commaSeparated = /(?<![\w.,=:~+-]|,\s*)(-?\d+\s*,\s*-?\d+\s*,\s*-?\d+)(?![\w.,=:~+-]|\s*,)/;
  // Bare triples must be detached from axis slices, ranges, and numeric identifiers.
  const spaceSeparated = [
    /(?<![\w.=:~+-])/.source,
    /(?<!\b(?:[xyz]|elevation|slice)\s*[:=]?\s+)/.source,
    /(?<!\d\s*(?:\.\.|~|-\s)\s*)/.source,
    /(-?\d+\s+-?\d+\s+-?\d+)/.source,
    /(?![\w.=:~+-]|\s*(?:\.\.|~|-\s)\s*-?\d)/.source,
  ].join("");
  const coordinatePattern = new RegExp(
    `${preposition.source}(?:${parenthesized.source}|${commaSeparated.source}|${spaceSeparated})`,
    "gi",
  );
  let center: readonly number[] | undefined;
  const lexicalQuery = query.replace(
    coordinatePattern,
    (
      match: string,
      parenthesizedTriple: string | undefined,
      commaTriple: string | undefined,
      spacedTriple: string | undefined,
    ) => {
      const coordinates = (parenthesizedTriple ?? commaTriple ?? spacedTriple!).split(/[\s,]+/).map(Number);
      if (!coordinates.every(Number.isSafeInteger)) return match;
      center ??= coordinates;
      return " ";
    },
  );
  if (center !== undefined) {
    return { center, query: lexicalQuery.replace(/\s+/g, " ").trim() || undefined };
  }
  const axisBounds: Partial<Record<"x" | "y" | "z", readonly [number, number]>> = {};
  const axisPattern =
    /(?:(?<![\w-])(?:near|around|at|between)\s+)?\b([xyz])\s*[:=]?\s*(-?\d+)(?:\s*(?:\.\.|[-~])\s*(-?\d+))?(?![\w.,~+-]|\s*(?:\.\.|[-~]))/gi;
  const boxQuery = query.replace(axisPattern, (match, rawAxis: string, rawStart: string, rawEnd: string | undefined) => {
    const start = Number(rawStart);
    const end = rawEnd === undefined ? start : Number(rawEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return match;
    const axis = rawAxis.toLowerCase() === "x" ? "x" : rawAxis.toLowerCase() === "y" ? "y" : "z";
    axisBounds[axis] = [Math.min(start, end), Math.max(start, end)];
    return " ";
  });
  if (axisBounds.x === undefined || axisBounds.y === undefined || axisBounds.z === undefined) {
    return undefined;
  }
  return {
    center: [
      (axisBounds.x[0] + axisBounds.x[1]) / 2,
      (axisBounds.y[0] + axisBounds.y[1]) / 2,
      (axisBounds.z[0] + axisBounds.z[1]) / 2,
    ],
    query: boxQuery.replace(/\s+/g, " ").trim() || undefined,
  };
}

function buildSupplementarySliceTargets(
  target: Extract<SpatialReadTarget, { kind: "metric-window" }>,
  uncoveredY: readonly number[],
  parsed: Pick<ParsedSliceQuery, "xBounds" | "zBounds">,
): readonly Extract<SpatialReadTarget, { kind: "metric-window" }>[] {
  if (target.bounds.kind !== "bounds-3d" || uncoveredY.length === 0) return [];
  const { min, max, frameRef } = target.bounds;
  const minX = parsed.xBounds ? Math.max(min[0]!, parsed.xBounds[0]) : min[0]!;
  const maxX = parsed.xBounds ? Math.min(max[0]!, parsed.xBounds[1]) : max[0]!;
  const minZ = parsed.zBounds ? Math.max(min[2]!, parsed.zBounds[0]) : min[2]!;
  const maxZ = parsed.zBounds ? Math.min(max[2]!, parsed.zBounds[1]) : max[2]!;
  if (minX > maxX || minZ > maxZ) return [];
  const bands: [number, number][] = [];
  for (const y of uncoveredY) {
    const last = bands.at(-1);
    if (last !== undefined && y - last[0] <= 15) {
      last[1] = y;
    } else if (bands.length < 2) {
      bands.push([y, y]);
    }
  }
  return bands.map(([lo, hi]) => ({
    kind: "metric-window" as const,
    bounds: {
      kind: "bounds-3d" as const,
      frameRef,
      min: [minX, lo, minZ] as const,
      max: [maxX, hi, maxZ] as const,
    },
  }));
}

function summarizeObservedOpenSpace(
  elements: readonly SpatialElementFact[],
  target: Extract<SpatialReadTarget, { kind: "metric-window" }>,
  parsed: ParsedSliceQuery,
  supplement: SliceReadSupplement = {},
  visitedCells?: ResolvedSpatialResourceContext["visitedCells"],
  nonStandableMaterials?: ReadonlySet<string>,
) {
  if (target.bounds.kind !== "bounds-3d") return undefined;
  const { min, max } = target.bounds;
  const { coordinates, requestedY, xBounds, zBounds } = parsed;
  const coordinateBounds = horizontalExtent(
    coordinates.filter(({ x, z }) => Number.isSafeInteger(x) && Number.isSafeInteger(z)),
  );
  const [minX, maxX] = xBounds ?? coordinateBounds?.x ?? [min[0]!, max[0]!];
  const [minZ, maxZ] = zBounds ?? coordinateBounds?.z ?? [min[2]!, max[2]!];
  const refX = (minX + maxX) / 2;
  const refZ = (minZ + maxZ) / 2;
  const inBounds = (x: number, z: number) =>
    (xBounds === undefined || (x >= xBounds[0] && x <= xBounds[1])) &&
    (zBounds === undefined || (z >= zBounds[0] && z <= zBounds[1]));
  const centerY = (min[1] + max[1]) / 2;
  const emptyByY = new Map<number, OpenCell[]>();
  const observed = new Map<string, SpatialElementFact["state"]>();
  const occupiedMaterials = new Map<string, string>();
  const sliceEmptyByY = new Map<number, OpenCell[]>();
  const sliceObservedInBoundsByY = new Map<number, number>();
  const sliceSeen = new Set<string>();
  const sliceMaterials = new Map<string, number>();
  const requestedSet = new Set(requestedY);
  let totalEmpty = 0;

  const recordSliceElement = (element: SpatialElementFact) => {
    if (element.state === "unknown" || element.coordinates.length < 3) return;
    const [x, y, z] = element.coordinates as readonly [number, number, number];
    if (!requestedSet.has(y)) return;
    const key = `${x},${y},${z}`;
    if (sliceSeen.has(key)) return;
    sliceSeen.add(key);
    if (inBounds(x, z)) {
      sliceObservedInBoundsByY.set(y, (sliceObservedInBoundsByY.get(y) ?? 0) + 1);
    }
    if (element.state === "empty") {
      const cell = { x, z, distSq: (x - refX) ** 2 + (z - refZ) ** 2 };
      const layer = sliceEmptyByY.get(y);
      if (layer === undefined) sliceEmptyByY.set(y, [cell]);
      else layer.push(cell);
    } else if (
      inBounds(x, z) &&
      element.material !== undefined &&
      element.material.trim().length > 0
    ) {
      const mat = element.material.trim();
      sliceMaterials.set(mat, (sliceMaterials.get(mat) ?? 0) + 1);
    }
  };

  for (const element of elements) {
    if (element.coordinates.length < 3) continue;
    const [x, y, z] = element.coordinates as readonly [number, number, number];
    if (element.state !== "unknown") observed.set(`${x},${y},${z}`, element.state);
    if (element.state === "occupied" && element.material !== undefined && element.material.trim().length > 0) {
      occupiedMaterials.set(`${x},${y},${z}`, element.material.trim());
    }
    if (element.state === "empty") {
      totalEmpty += 1;
      const cell = { x, z, distSq: (x - refX) ** 2 + (z - refZ) ** 2 };
      const layer = emptyByY.get(y);
      if (layer === undefined) emptyByY.set(y, [cell]);
      else layer.push(cell);
    }
    recordSliceElement(element);
  }
  if (supplement.sliceElements !== undefined) {
    for (const element of supplement.sliceElements) {
      recordSliceElement(element);
    }
  }

  if (totalEmpty === 0 && requestedY.length === 0) return undefined;
  const lines: string[] = [];
  let walkablePassages: string | undefined;
  if (requestedY.length > 0) {
    const filter = [
      xBounds && `x=${xBounds.join("..")}`,
      zBounds && `z=${zBounds.join("..")}`,
    ].filter(Boolean).join(" ");
    const sliceSamples: string[] = [];
    const sliceLayers = requestedY.map((y) => {
      const layer = sliceEmptyByY.get(y) ?? [];
      const cells = filter ? layer.filter(({ x, z }) => inBounds(x, z)) : layer;
      const observedInBounds = sliceObservedInBoundsByY.get(y) ?? 0;
      const inPrimaryY = y >= min[1]! && y <= max[1]!;
      const layerComplete =
        (inPrimaryY && supplement.coverageComplete === true) ||
        (supplement.sliceCompleteByY?.has(y) ?? false);
      if (cells.length === 0 && layer.length === 0 && observedInBounds === 0 && !layerComplete) {
        return `y=${y}: unobserved`;
      }
      const { extent, nearest } = describeOpenCells(cells.sort(compareOpenCells), y, 6, 4);
      if (nearest) sliceSamples.push(nearest);
      return `y=${y}: open=${cells.length}${filter ? `/${layer.length}` : extent}`;
    });
    const topSliceMats = [...sliceMaterials.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([name, count]) => `${name}(${count})`)
      .join(", ");
    const details = [
      filter && `filter ${filter} (open=matched/layer)`,
      sliceLayers.join("; "),
      topSliceMats && `occupied: ${topSliceMats}`,
      sliceSamples.length > 0 && `nearest: ${sliceSamples.join("; ")}`,
    ].filter(Boolean).join(" | ");
    lines.push(`requested elevation slice (${requestedY.join(",")}): ${details}`);
  }
  if (totalEmpty > 0) {
    const centerLayer = Math.round(centerY);
    const layersByDistance = [...emptyByY.entries()]
      .sort((a, b) => Math.abs(a[0] - centerLayer) - Math.abs(b[0] - centerLayer) || a[0] - b[0]);
    const closest = layersByDistance.slice(0, MAX_OPEN_LAYERS);
    // Preserve primary frontier ties by sorting the same layers as the nearest-only summary.
    for (const [, cells] of closest) cells.sort(compareOpenCells);
    const frontiers = summarizeOpenFrontiers(
      emptyByY,
      observed,
      occupiedMaterials,
      target.bounds,
      visitedCells,
      nonStandableMaterials,
    );
    walkablePassages = frontiers.walkablePassages;
    let nearLayers = closest;
    let elevationSpan = "";
    if (layersByDistance.length > MAX_OPEN_LAYERS) {
      const layersByElevation = [...layersByDistance].sort((a, b) => a[0] - b[0]);
      const lowerEntries = layersByElevation.filter(([y]) => y <= centerY - LOWER_ELEVATION_OFFSET);
      const lowerQuota = Math.min(3, lowerEntries.length);
      const stride = (lowerEntries.length - 1) / Math.max(1, lowerQuota - 1);
      const lowerSamples = Array.from({ length: lowerQuota }, (_, index) =>
        lowerEntries[Math.floor(index * stride)]!);
      const nearest = layersByDistance.filter((layer) => !lowerSamples.includes(layer))
        .slice(0, MAX_OPEN_LAYERS - lowerQuota);
      nearLayers = [...lowerSamples, ...nearest];
      elevationSpan = `, y=${layersByElevation[0]![0]}..${layersByElevation.at(-1)![0]}`;
    }
    const parts = nearLayers.sort((a, b) => a[0] - b[0]).map((layer) => {
      const [y, cells] = layer;
      if (!closest.includes(layer)) cells.sort(compareOpenCells);
      const { extent, nearest } = describeOpenCells(cells, y, 3, 5);
      return `y=${y}(${cells.length} open,${extent}; nearest ${nearest})`;
    });
    lines.push(`observed open space (empty cells=${totalEmpty}${elevationSpan}): ${parts.join("; ")}`);
    lines.push(...frontiers.lines);
  }
  return { overview: lines.join("\n"), walkablePassages };
}

function summarizeObservedCavities(
  elements: readonly SpatialElementFact[],
  { bounds }: Extract<SpatialReadTarget, { kind: "metric-window" }>,
): string | undefined {
  if (bounds.kind !== "bounds-3d") return undefined;
  const { min, max } = bounds;
  const centerY = (min[1] + max[1]) / 2;
  const centerX = (min[0] + max[0]) / 2;
  const centerZ = (min[2] + max[2]) / 2;
  type Cell = readonly [number, number, number];
  const distanceSq = ([x, y, z]: Cell) => (x - centerX) ** 2 + (y - centerY) ** 2 + (z - centerZ) ** 2;
  const compareCells = (a: Cell, b: Cell) =>
    distanceSq(a) - distanceSq(b) || a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

  const observed = new Map<string, { coords: Cell; state: SpatialElementFact["state"]; material?: string }>();
  const roofByColumn = new Map<string, number>();
  for (const { coordinates, state, material } of elements) {
    if (state === "unknown" || coordinates.length < 3) continue;
    const [x, y, z] = coordinates as Cell;
    if (!inVoxelWindow(bounds, x, y, z)) continue;
    observed.set(`${x},${y},${z}`, { coords: [x, y, z], state, material });
    if (state === "occupied") {
      const column = `${x},${z}`;
      roofByColumn.set(column, Math.max(y, roofByColumn.get(column) ?? -Infinity));
    }
  }
  type Enclosure = "enclosed" | "high-ceiling";
  const roofed = new Map<string, { coords: Cell; enclosure: Enclosure }>();
  let hasHighCeiling = false;
  for (const [key, { coords, state }] of observed) {
    const [x, y, z] = coords;
    if (state !== "empty" || y >= (roofByColumn.get(`${x},${z}`) ?? -Infinity)) continue;
    let enclosure: Enclosure = "high-ceiling";
    for (let clearance = 1; clearance <= LOCAL_CEILING_MAX_CLEARANCE; clearance += 1) {
      if (observed.get(`${x},${y + clearance},${z}`)?.state === "occupied") {
        enclosure = "enclosed";
        break;
      }
    }
    if (enclosure === "high-ceiling") hasHighCeiling = true;
    roofed.set(key, { coords, enclosure });
  }

  // Flood only observed cells so sparse windows cost work proportional to the snapshot.
  const cavities: { cells: Cell[]; nearest: Cell; enclosure: Enclosure }[] = [];
  for (const [key, { coords: seed, enclosure }] of roofed) {
    roofed.delete(key);
    const cells = [seed];
    let nearest = seed;
    for (let index = 0; index < cells.length; index += 1) {
      const cell = cells[index]!;
      const [x, y, z] = cell;
      if (compareCells(cell, nearest) < 0) nearest = cell;
      for (const [dx, dy, dz] of VOXEL_FACES) {
        const neighborKey = `${x + dx},${y + dy},${z + dz}`;
        const neighbor = roofed.get(neighborKey);
        if (neighbor?.enclosure !== enclosure) continue;
        roofed.delete(neighborKey);
        cells.push(neighbor.coords);
      }
    }
    if (cells.length < 4) continue;
    cavities.push({ cells, nearest, enclosure });
    cavities.sort((a, b) => {
      const byEnclosure = Number(a.enclosure === "high-ceiling") - Number(b.enclosure === "high-ceiling");
      const bySize = b.cells.length - a.cells.length;
      const byDistance = compareCells(a.nearest, b.nearest);
      return byEnclosure || (hasHighCeiling && a.enclosure === "enclosed"
        ? byDistance
        : bySize || byDistance);
    });
    if (cavities.length > 4) cavities.pop();
  }
  if (cavities.length === 0) return undefined;

  const lines = cavities.map(({ cells, enclosure }) => {
    const lo = [...cells[0]!];
    const hi = [...lo];
    const floors: Cell[] = [];
    const frontiers = new Set<string>();
    const boundary = new Set<string>();
    const materials = new Map<string, { count: number; nearest: Cell }>();
    for (const [x, y, z] of cells) {
      lo[0] = Math.min(lo[0], x);
      lo[1] = Math.min(lo[1], y);
      lo[2] = Math.min(lo[2], z);
      hi[0] = Math.max(hi[0], x);
      hi[1] = Math.max(hi[1], y);
      hi[2] = Math.max(hi[2], z);
      for (const [dx, dy, dz, direction] of VOXEL_FACES) {
        const nx = x + dx;
        const ny = y + dy;
        const nz = z + dz;
        const key = `${nx},${ny},${nz}`;
        const neighbor = observed.get(key);
        if (neighbor === undefined && inVoxelWindow(bounds, nx, ny, nz)) frontiers.add(direction);
        if (neighbor?.state !== "occupied") continue;
        if (direction === "DOWN") floors.push(neighbor.coords);
        if (boundary.has(key)) continue;
        boundary.add(key);
        const material = neighbor.material?.trim();
        if (!material) continue;
        const group = materials.get(material) ?? { count: 0, nearest: neighbor.coords };
        group.count += 1;
        if (compareCells(neighbor.coords, group.nearest) < 0) group.nearest = neighbor.coords;
        materials.set(material, group);
      }
    }
    const span = hi.map((max, axis) => max - lo[axis]! + 1).join("x");
    const offsetY = (lo[1] + hi[1]) / 2 - centerY;
    const extent = `x=${lo[0]}..${hi[0]} y=${lo[1]}..${hi[1]} z=${lo[2]}..${hi[2]}`;
    floors.sort((a, b) => a[1] - b[1] || compareCells(a, b));
    const firstFloor = floors[0];
    const floor = firstFloor && `floor y=${firstFloor[1]}..${floors.at(-1)![1]} near ${floors
      .slice(0, 2).map((coords) => formatCoords(coords, false)).join(",")}`;
    const directions = VOXEL_FACES.map((face) => face[3]).filter((direction) => frontiers.has(direction));
    const exposed = materials.size > 1 && [...materials.entries()]
      .filter(([, group]) => group.count <= boundary.size / 2)
      .sort(([a, left], [b, right]) =>
        right.count - left.count || (a < b ? -1 : 1))
      .slice(0, 4)
      .map(([name, { count, nearest }]) =>
        `${boundedDetail(name, 40).content}(${count}) near ${formatCoords(nearest, false)}`)
      .join(", ");
    return [
      `- ${cells.length} cells ${extent} (${span}, center Y offset=${offsetY})`,
      hasHighCeiling && `enclosure=${enclosure}`,
      floor,
      directions.length > 0 && `frontiers=${directions.join(",")}`,
      exposed && `exposed=${exposed}`,
    ].filter(Boolean).join(" | ");
  });
  return ["observed roofed cavities:", ...lines].join("\n");
}

function formatCoords(coords: readonly number[], stale: boolean): string {
  return `(${coords.join(",")})${stale ? "[stale]" : ""}`;
}

function coordinateSpans(points: readonly (readonly number[])[], axes: readonly string[]) {
  return axes.map((axis, index) => {
    let min = Infinity;
    let max = -Infinity;
    for (const point of points) {
      min = Math.min(min, point[index]!);
      max = Math.max(max, point[index]!);
    }
    return { extent: `${axis}=${min}..${max}`, size: max - min + 1 };
  });
}

function coordinateDistance(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(...a.map((value, index) => value - b[index]!));
}

function faceNeighborKeys(coords: readonly number[], dimensions: number): string[] {
  const point = coords.slice(0, dimensions);
  const neighbor = [...point];
  return point.flatMap((coordinate, axis) => {
    neighbor[axis] = coordinate - 1;
    const before = neighbor.join(",");
    neighbor[axis] = coordinate + 1;
    const after = neighbor.join(",");
    neighbor[axis] = coordinate;
    return [before, after];
  });
}

function formatMatchedMaterialSamples(
  group: ObservedMaterialGroup,
  axes: readonly string[],
  occupiedByKey: ReadonlyMap<string, string>,
  emptyKeys?: ReadonlySet<string>,
): string[] {
  const dimensions = axes.length;
  type Sample = ObservedMaterialGroup["samples"][number];
  type Cluster = { nearest: Sample; samples: Sample[] };
  type Cell = { sample: Sample; cluster?: Cluster };
  const cells = new Map<string, Cell>();
  for (const sample of group.samples) {
    const key = sample.coords.slice(0, dimensions).join(",");
    if (!cells.has(key)) cells.set(key, { sample });
  }

  const clusters: Cluster[] = [];
  for (const cell of cells.values()) {
    if (cell.cluster !== undefined) continue;
    // Each seed is the first sample in freshness and distance order.
    const cluster: Cluster = { nearest: cell.sample, samples: [] };
    clusters.push(cluster);
    cell.cluster = cluster;
    const queue = [cell];
    for (let index = 0; index < queue.length; index += 1) {
      for (const key of faceNeighborKeys(queue[index]!.sample.coords, dimensions)) {
        const neighbor = cells.get(key);
        if (neighbor === undefined || neighbor.cluster !== undefined) continue;
        neighbor.cluster = cluster;
        queue.push(neighbor);
      }
    }
  }
  for (const { sample, cluster } of cells.values()) {
    cluster!.samples.push(sample);
  }

  if (emptyKeys !== undefined) {
    return clusters
      .sort((a, b) => b.samples.length - a.samples.length || a.nearest.distSq - b.nearest.distSq)
      .slice(0, MAX_MATCHED_CLUSTERS_PER_MATERIAL)
      .map(({ samples }) => {
        const spans = coordinateSpans(samples.map(({ coords }) => coords), axes);
        const horizontalSpan = Math.max(spans[0]!.size, spans[2]!.size);
        const height = spans[1]!.size;
        const shape = height >= 3 && height > horizontalSpan ? "vertical"
          : height <= 2 && horizontalSpan >= 3 ? "horizontal" : "volume";
        let openY = -Infinity;
        for (const { coords: [x, y, z], stale } of samples) {
          if (!stale && emptyKeys.has(`${x},${y! + 1},${z}`)) openY = Math.max(openY, y!);
        }
        const top = openY === -Infinity ? "top_unconfirmed" : `top_open@y=${openY}`;
        const stale = samples.some((sample) => sample.stale) ? " [includes stale]" : "";
        return `${shape} ${samples.length} cells ${spans.map(({ extent }) => extent).join(" ")} (${spans.map(({ size }) => size).join("x")}) ${top}${stale}`;
      });
  }

  const representatives = clusters.slice(0, MAX_MATCHED_COORDS_PER_MATERIAL);
  const largest = clusters.reduce((best, cluster) =>
    cluster.samples.length > best.samples.length ? cluster : best);
  if (largest.samples.length >= 4 && !representatives.includes(largest)) {
    representatives[representatives.length - 1] = largest;
  }
  const displayed = new Set(representatives.map(({ nearest }) => nearest));
  const formatted = representatives.map(({ nearest, samples }) => {
    const coordinate = formatCoords(nearest.coords, nearest.stale);
    const size = samples.length;
    if (size > 2) {
      return clusters.length === 1 ? coordinate : `${coordinate}[cluster=${size}]`;
    }

    const counts = new Map<string, number>();
    for (const key of samples.flatMap(({ coords }) => faceNeighborKeys(coords, dimensions))) {
      const material = occupiedByKey.get(key);
      if (material === undefined || material === group.material) continue;
      counts.set(material, (counts.get(material) ?? 0) + 1);
    }
    const adjacent = [...counts.entries()]
      .sort(([a, countA], [b, countB]) => countB - countA || (a < b ? -1 : 1))
      .slice(0, 2)
      .map(([material]) => material)
      .join("/");
    if (clusters.length === 1 && adjacent === "") return coordinate;
    const label = size === 1 ? "isolated" : "cluster=2";
    return `${coordinate}[${label}${adjacent ? `, adj:${boundedDetail(adjacent, 24).content}` : ""}]`;
  });
  for (const { sample } of cells.values()) {
    if (formatted.length >= MAX_MATCHED_COORDS_PER_MATERIAL) break;
    if (!displayed.has(sample)) formatted.push(formatCoords(sample.coords, sample.stale));
  }
  return formatted;
}

function formatMaterialGroup(
  group: ObservedMaterialGroup,
  match?: { axes: readonly string[]; occupiedByKey: ReadonlyMap<string, string>; emptyKeys?: ReadonlySet<string> },
): string {
  const emptyKeys = group.count >= MIN_MATERIAL_CELLS_FOR_GEOMETRY ? match?.emptyKeys : undefined;
  const extent = match && emptyKeys === undefined && group.count >= 2
    ? coordinateSpans(group.samples.map(({ coords }) => coords), match.axes).map(({ extent }) => extent).join(" ")
    : "";
  const samples = match
    ? formatMatchedMaterialSamples(group, match.axes, match.occupiedByKey, emptyKeys)
    : group.samples.slice(0, MAX_SUMMARY_COORDS_PER_MATERIAL)
      .map((sample) => formatCoords(sample.coords, sample.stale));
  return `- ${group.material} (${group.count}${extent ? `, ${extent}` : ""}): ${match ? "" : "nearest "}${samples.join(emptyKeys === undefined ? ", " : "; ")}`;
}

function summarizeObservedMaterials(
  elements: readonly SpatialElementFact[],
  target: Extract<SpatialReadTarget, { kind: "metric-window" }>,
  query: string,
  coverageComplete: boolean,
) {
  if (target.bounds.kind !== "bounds-3d" && target.bounds.kind !== "bounds-2d") {
    return undefined;
  }
  const dimensions = target.bounds.kind === "bounds-3d" ? 3 : 2;
  const min = target.bounds.min;
  const max = target.bounds.max;
  const center = Array.from(
    { length: dimensions },
    (_, axis) => (min[axis]! + max[axis]!) / 2,
  );

  const groups = new Map<string, ObservedMaterialGroup>();
  let nonEmptyCount = 0;
  for (const element of elements) {
    if (element.state === "empty" || element.material === undefined) continue;
    const material = element.material.trim();
    if (material.length === 0) continue;
    const coords = element.coordinates;
    if (coords.length < dimensions) continue;
    nonEmptyCount += 1;
    let distSq = 0;
    for (let axis = 0; axis < dimensions; axis += 1) {
      const delta = coords[axis]! - center[axis]!;
      distSq += delta * delta;
    }
    const stale = element.state === "partial";
    let group = groups.get(material);
    if (group === undefined) {
      group = { material, count: 0, samples: [] };
      groups.set(material, group);
    }
    group.count += 1;
    group.samples.push({ coords, distSq, stale });
  }

  const lines: string[] = [
    `window=[${min.join(",")}]..[${max.join(",")}] observedCells=${elements.length} nonEmpty=${nonEmptyCount} coverage=${coverageComplete ? "complete" : "partial"}`,
  ];
  if (groups.size === 0) {
    lines.push("observed materials: none in current window");
    return { materialSummary: lines.join("\n") };
  }

  for (const group of groups.values()) {
    group.samples.sort((a, b) => {
      if (a.stale !== b.stale) return a.stale ? 1 : -1;
      return a.distSq - b.distSq;
    });
  }

  const ranked = [...groups.values()]
    .sort((a, b) => a.samples[0]!.distSq - b.samples[0]!.distSq);
  const tokens = queryTokens(query);
  const matched = tokens.length === 0 ? [] : ranked.filter((group) => {
    const lower = group.material.toLowerCase();
    const segments = lower.split("_");
    return tokens.some(({ token, wholeSegment }) =>
      wholeSegment ? segments.includes(token) : lower.includes(token));
  }).slice(0, MAX_MATCHED_MATERIALS);
  let matchingMaterialsSummary: string | undefined;
  if (matched.length > 0) {
    const axes = ["x", "y", "z"].slice(0, dimensions);
    const emptyKeys = dimensions === 3 && matched.some(({ count }) => count >= MIN_MATERIAL_CELLS_FOR_GEOMETRY)
      ? new Set(elements.filter(({ state }) => state === "empty")
        .map(({ coordinates }) => coordinates.slice(0, 3).join(",")))
      : undefined;
    const occupiedByKey = new Map<string, string>();
    for (const { material, samples } of groups.values()) {
      for (const { coords } of samples) {
        occupiedByKey.set(coords.slice(0, dimensions).join(","), material);
      }
    }
    matchingMaterialsSummary = ["matching materials:", ...matched.map((group) =>
      formatMaterialGroup(group, { axes, occupiedByKey, ...(emptyKeys === undefined ? {} : { emptyKeys }) }))].join("\n");
  }

  lines.push(`observed materials (${groups.size} kinds):`);
  for (const group of ranked.slice(0, MAX_SUMMARY_MATERIALS)) {
    lines.push(formatMaterialGroup(group));
  }
  return { matchingMaterialsSummary, materialSummary: lines.join("\n") };
}

function summarizeObservedSurfaces(
  elements: readonly SpatialElementFact[],
  target: Extract<SpatialReadTarget, { kind: "metric-window" }>,
): string | undefined {
  if (target.bounds.kind !== "bounds-3d") {
    return undefined;
  }
  const min = target.bounds.min;
  const max = target.bounds.max;
  const cx = (min[0]! + max[0]!) / 2;
  const cy = (min[1]! + max[1]!) / 2;
  const cz = (min[2]! + max[2]!) / 2;

  const emptyKeys = new Set<string>();
  const occupied: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly material: string;
  }> = [];
  for (const element of elements) {
    const coords = element.coordinates;
    if (coords.length < 3) continue;
    const x = coords[0]!;
    const y = coords[1]!;
    const z = coords[2]!;
    if (element.state === "empty") {
      emptyKeys.add(`${x},${y},${z}`);
    } else if (element.state === "occupied" && element.material !== undefined) {
      occupied.push({ x, y, z, material: element.material.trim() });
    }
  }
  if (emptyKeys.size === 0 || occupied.length === 0) {
    return undefined;
  }

  // Exposed horizontal surface cells: observed occupied cell with observed empty directly above.
  const surfaceByKey = new Map<
    string,
    { readonly x: number; readonly y: number; readonly z: number; readonly material: string }
  >();
  const localElevations = new Set<number>();
  for (const cell of occupied) {
    if (!emptyKeys.has(`${cell.x},${cell.y + 1},${cell.z}`)) continue;
    surfaceByKey.set(`${cell.x},${cell.y},${cell.z}`, cell);
    if (Math.abs(cell.x - cx) <= 6 && Math.abs(cell.z - cz) <= 6) {
      localElevations.add(cell.y);
    }
  }
  if (surfaceByKey.size === 0) {
    return undefined;
  }

  interface Plateau {
    readonly y: number;
    readonly count: number;
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
    readonly dist: number;
    readonly materials: readonly string[];
  }
  const visited = new Set<string>();
  const plateaus: Plateau[] = [];
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const;

  for (const [startKey, startCell] of surfaceByKey) {
    if (visited.has(startKey)) continue;
    const queue = [startCell];
    visited.add(startKey);
    let minX = startCell.x;
    let maxX = startCell.x;
    let minZ = startCell.z;
    let maxZ = startCell.z;
    let minDistSq = Number.POSITIVE_INFINITY;
    const matCounts = new Map<string, number>();

    for (let head = 0; head < queue.length; head += 1) {
      const cur = queue[head]!;
      if (cur.x < minX) minX = cur.x;
      if (cur.x > maxX) maxX = cur.x;
      if (cur.z < minZ) minZ = cur.z;
      if (cur.z > maxZ) maxZ = cur.z;
      const dSq =
        (cur.x - cx) * (cur.x - cx) +
        (cur.y - cy) * (cur.y - cy) +
        (cur.z - cz) * (cur.z - cz);
      if (dSq < minDistSq) minDistSq = dSq;
      if (cur.material.length > 0) {
        matCounts.set(cur.material, (matCounts.get(cur.material) ?? 0) + 1);
      }
      for (const [dx, dz] of dirs) {
        const nk = `${cur.x + dx},${cur.y},${cur.z + dz}`;
        if (visited.has(nk)) continue;
        const next = surfaceByKey.get(nk);
        if (next === undefined) continue;
        visited.add(nk);
        queue.push(next);
      }
    }

    const topMats = [...matCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 2)
      .map(([name]) => name);
    plateaus.push({
      y: startCell.y,
      count: queue.length,
      minX,
      maxX,
      minZ,
      maxZ,
      dist: Math.round(Math.sqrt(minDistSq)),
      materials: topMats,
    });
  }

  const lines: string[] = [];
  if (localElevations.size > 0) {
    const sortedY = [...localElevations].sort((a, b) => a - b);
    const span = sortedY[sortedY.length - 1]! - sortedY[0]!;
    const terrainLabel =
      sortedY.length <= 1 ? "level" : `uneven (${sortedY.length} levels, span=${span})`;
    lines.push(
      `surface elevation near center (±6): y=${sortedY[0]}..${sortedY[sortedY.length - 1]} ${terrainLabel}`,
    );
  }
  const rankedPlateaus = plateaus
    .filter((p) => p.count >= 2)
    .sort((a, b) => {
      const scoreA = a.count * 2 - a.dist;
      const scoreB = b.count * 2 - b.dist;
      return scoreB - scoreA || b.count - a.count || a.dist - b.dist;
    });
  const selected = rankedPlateaus.slice(0, MAX_FLAT_PLATEAUS);
  const represented = new Set(selected.map(({ materials }) => materials[0]));
  for (let index = MAX_FLAT_PLATEAUS; index < rankedPlateaus.length; index += 1) {
    if (selected.length >= MAX_FLAT_PLATEAUS + MAX_ADDITIONAL_PLATEAU_MATERIALS) break;
    const plateau = rankedPlateaus[index]!;
    const primary = plateau.materials[0];
    if (plateau.count < 3 || primary === undefined || represented.has(primary)) continue;
    selected.push(plateau);
    represented.add(primary);
  }
  if (selected.length > 0) {
    lines.push("observed flat surfaces (occupied with empty above):");
    for (const p of selected) {
      const w = p.maxX - p.minX + 1;
      const d = p.maxZ - p.minZ + 1;
      const fillPct = Math.round((p.count / (w * d)) * 100);
      const mats = p.materials.length > 0 ? ` [${p.materials.join("/")}]` : "";
      lines.push(
        `- y=${p.y} x=${p.minX}..${p.maxX} z=${p.minZ}..${p.maxZ} (${p.count} cells, ${w}x${d} ${fillPct}% full, ${p.dist}m)${mats}`,
      );
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function summarizeSpatialAnchors(
  { anchors, truncated, totalMatched, labelCounts }: SpatialAnchorSearchResult,
  center: readonly number[] | undefined,
  unmatchedQuery?: string,
  maxEntries = 12,
): string | undefined {
  if (anchors.length === 0 && !totalMatched && !labelCounts?.length) return undefined;
  const countDescription = totalMatched === undefined
    ? `${anchors.length}${truncated ? "+" : ""}`
    : totalMatched > anchors.length
      ? `showing ${anchors.length} of ${totalMatched}`
      : `${totalMatched}`;
  const prefix = unmatchedQuery === undefined ? "" : `no anchors matched "${unmatchedQuery}"; other `;
  const selfPlacedCount = anchors.filter(anchor => anchor.origin === "self_placed").length;
  const selfPlaced = selfPlacedCount > 0 ? `, ${selfPlacedCount} self-placed` : "";
  const lines: string[] = [
    `${prefix}remembered anchors (cross-distance, observed only, ${countDescription}${selfPlaced}):`,
  ];
  if (labelCounts?.length) {
    const counts = labelCounts.slice(0, MAX_SUMMARY_ANCHOR_COUNTS).map(({ label, count }) => {
      const compactLabel = boundedDetail(label, MAX_ANCHOR_COUNT_LABEL_CHARS).content.replace(/\s+/g, " ");
      return `${compactLabel}=${count}`;
    });
    lines.push(`counts: ${counts.join(", ")}`);
  }
  type Anchor = SpatialAnchorSearchResult["anchors"][number];
  const clusters: [Anchor, ...Anchor[]][] = [];
  for (const anchor of anchors) {
    // Approximate and already aggregated anchors retain their own evidence.
    const cluster = anchor.coordinates.length === 3 && !anchor.approximateRadius && (anchor.observedCount ?? 1) <= 1
      ? clusters.find(([seed]) => seed.coordinates.length === 3
        && !seed.approximateRadius && (seed.observedCount ?? 1) <= 1
        && seed.label === anchor.label && seed.category === anchor.category
        && seed.origin === anchor.origin && Boolean(seed.stale) === Boolean(anchor.stale)
        && coordinateDistance(anchor.coordinates, seed.coordinates) <= ANCHOR_CLUSTER_RADIUS)
      : undefined;
    if (cluster) cluster.push(anchor);
    else clusters.push([anchor]);
  }
  let displayed = clusters;
  if (clusters.length > maxEntries) {
    const clusterUnits = (cluster: (typeof clusters)[number]) =>
      Math.max(cluster.length, cluster[0].observedCount ?? 1);
    const clusterMinDistance = (cluster: (typeof clusters)[number]): number => {
      if (center === undefined) return Infinity;
      let best = Infinity;
      for (const member of cluster) {
        if (member.coordinates.length !== center.length) continue;
        const d = coordinateDistance(member.coordinates, center);
        if (d < best) best = d;
      }
      return best;
    };
    const bySize = [...clusters].sort((a, b) => clusterUnits(b) - clusterUnits(a));
    const largestByLabel = new Map<string, (typeof clusters)[number]>();
    for (const cluster of bySize) {
      const { label } = cluster[0];
      if (!largestByLabel.has(label)) largestByLabel.set(label, cluster);
    }
    const nearestByLabel = new Map<string, { cluster: (typeof clusters)[number]; dist: number }>();
    for (const cluster of clusters) {
      const { label } = cluster[0];
      const dist = clusterMinDistance(cluster);
      const existing = nearestByLabel.get(label);
      if (existing === undefined || dist < existing.dist) {
        nearestByLabel.set(label, { cluster, dist });
      }
    }
    const representatives = clusters.filter((cluster) => largestByLabel.get(cluster[0].label) === cluster);
    const nearest = [...nearestByLabel.values()]
      .sort((left, right) => left.dist - right.dist)
      .map((entry) => entry.cluster);
    const singleResourceLabel =
      largestByLabel.size === 1 && clusters[0]![0].category === "resource";
    // Preserve caller fallback priority on unmatched queries and richest-vein
    // ordering on single-label resource queries; otherwise rank nearest-per-label
    // first so distant larger clusters never evict nearby matches.
    displayed = (
      unmatchedQuery !== undefined || singleResourceLabel
        ? [...new Set([...representatives, ...nearest, ...bySize])]
        : [...new Set([...nearest, ...representatives, ...bySize])]
    ).slice(0, maxEntries);
  }
  const seenNoteTails = new Set<string>();
  for (const cluster of displayed) {
    let anchor = cluster[0];
    let distance: number | undefined;
    if (center !== undefined && center.length === anchor.coordinates.length) {
      distance = coordinateDistance(anchor.coordinates, center);
      for (const member of cluster.slice(1)) {
        const memberDistance = coordinateDistance(member.coordinates, center);
        if (memberDistance >= distance) continue;
        anchor = member;
        distance = memberDistance;
      }
    }
    let distTag = distance === undefined ? "" : ` ${Math.round(distance)}m`;
    if (center?.length === 3 && anchor.coordinates.length === 3) {
      const dx = anchor.coordinates[0]! - center[0]!;
      const dy = Math.round(anchor.coordinates[1]! - center[1]!);
      const dz = anchor.coordinates[2]! - center[2]!;
      if (Math.hypot(dx, dz) >= 0.5) distTag += ` ${compassBearing(dx, dz)}`;
      if (dy !== 0) distTag += ` ${dy > 0 ? "+" : ""}${dy}y`;
    }
    const clusterTag = cluster.length <= 1 ? "" : ` (x${cluster.length}, ${coordinateSpans(
      cluster.map(({ coordinates }) => coordinates), ["x", "y", "z"],
    ).map(({ extent }) => extent).join(" ")})`;
    const originTag = anchor.origin === "self_placed" ? "[self-placed]" : "";
    const staleTag = anchor.stale === true ? "[stale]" : "";
    const { approximateRadius, observedCount } = anchor;
    const isApproximate = approximateRadius !== undefined && approximateRadius > 0;
    const coords = anchor.coordinates.join(",");
    const location = isApproximate ? `~near(${coords})±${approximateRadius}m` : `@(${coords})`;
    const countTag = observedCount !== undefined && observedCount >= 1 ? `[${observedCount} observed]` : "";
    let note = anchor.note;
    if (!note && isApproximate) {
      const observation = observedCount === 1
        ? ", only 1 isolated unit observed so far"
        : observedCount !== undefined && observedCount > 1
          ? `, ~${observedCount} observed`
          : " only";
      note = `approximate ±${approximateRadius}m area${observation}, not exact coordinate`;
    }
    const separator = anchor.note?.indexOf("; ") ?? -1;
    if (anchor.note !== undefined && separator >= 0) {
      const tail = anchor.note.slice(separator);
      if (seenNoteTails.has(tail)) note = anchor.note.slice(0, separator).trim();
      seenNoteTails.add(tail);
    }
    const noteTag = note ? ` (${note})` : "";
    lines.push(
      `- [${anchor.category}] ${anchor.label} ${location}${distTag}${clusterTag}${countTag}${originTag}${staleTag}${noteTag}`,
    );
  }
  return lines.join("\n");
}

const RECALL_STOP_WORDS = new Set([
  "all", "and", "any", "area", "areas", "around", "elevation", "find", "for",
  "from", "here", "list", "local", "look", "map", "memory", "near", "nearby",
  "place", "places", "query", "recall", "region", "regions", "search", "show",
  "slice", "space", "spatial", "that", "the", "there", "this", "where", "what",
  "with", "zone", "zones",
]);

const UNIVERSAL_RECALL_CONCEPTS: readonly SpatialRecallConcept[] = Object.freeze([
  Object.freeze({
    concept: "unexplored_frontier",
    aliases: Object.freeze(["unexplored", "frontier", "uncharted", "未探索", "边界"]),
    predicate: Object.freeze({ activity: "frontier" as const }),
  }),
  Object.freeze({
    concept: "modified_area",
    aliases: Object.freeze(["modified", "built", "constructed", "人工", "建造", "改造"]),
    predicate: Object.freeze({ activity: "modified" as const }),
  }),
  Object.freeze({
    concept: "enclosed_space",
    aliases: Object.freeze(["enclosed", "interior", "cavity", "cavities", "chamber", "封闭", "室内", "空腔"]),
    predicate: Object.freeze({ enclosure: "enclosed" as const, minOpenCount: 16 }),
  }),
  Object.freeze({
    concept: "open_flat_area",
    aliases: Object.freeze(["open area", "flat", "clearing", "level ground", "开阔", "平地", "空地"]),
    predicate: Object.freeze({ enclosure: "open" as const, maxTerrainRelief: 2, minWalkableCount: 12 }),
  }),
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findRecallAliasSpan(
  normalizedQuery: string,
  alias: string,
): readonly [number, number] | null {
  const needle = alias.trim().toLowerCase();
  if (needle.length === 0) return null;
  if (/^[a-z0-9_ -]+$/.test(needle)) {
    const match = new RegExp(`(?<![a-z0-9_])${escapeRegExp(needle)}(?![a-z0-9_])`, "i").exec(
      normalizedQuery,
    );
    return match === null ? null : [match.index, match.index + match[0].length];
  }
  const index = normalizedQuery.indexOf(needle);
  return index < 0 ? null : [index, index + needle.length];
}

function mergeRecallPredicates(
  predicates: readonly SpatialRecallPredicate[],
  reference: readonly number[] | undefined,
): SpatialRecallPredicate {
  let enclosure: SpatialRecallPredicate["enclosure"];
  let minOpenCount: number | undefined;
  let minWalkableCount: number | undefined;
  let minHorizontalSpan: number | undefined;
  let minVerticalClearance: number | undefined;
  let maxTerrainRelief: number | undefined;
  let elevationMin: number | undefined;
  let elevationMax: number | undefined;
  let minTagCount: number | undefined;
  let tagMatch: SpatialRecallPredicate["tagMatch"];
  let activity: SpatialRecallPredicate["activity"];
  let minDistance: number | undefined;
  let maxDistance: number | undefined;
  let limit: number | undefined;
  const includeTags: string[] = [];
  const excludeTags: string[] = [];
  const hazardTags: string[] = [];

  for (const pred of predicates) {
    if (pred.enclosure !== undefined && pred.enclosure !== "any") {
      enclosure ??= pred.enclosure;
    } else if (pred.enclosure === "any" && enclosure === undefined) {
      enclosure = "any";
    }
    if (pred.minOpenCount !== undefined) {
      minOpenCount = minOpenCount === undefined ? pred.minOpenCount : Math.max(minOpenCount, pred.minOpenCount);
    }
    if (pred.minWalkableCount !== undefined) {
      minWalkableCount =
        minWalkableCount === undefined ? pred.minWalkableCount : Math.max(minWalkableCount, pred.minWalkableCount);
    }
    if (pred.minHorizontalSpan !== undefined) {
      minHorizontalSpan =
        minHorizontalSpan === undefined ? pred.minHorizontalSpan : Math.max(minHorizontalSpan, pred.minHorizontalSpan);
    }
    if (pred.minVerticalClearance !== undefined) {
      minVerticalClearance =
        minVerticalClearance === undefined
          ? pred.minVerticalClearance
          : Math.max(minVerticalClearance, pred.minVerticalClearance);
    }
    if (pred.maxTerrainRelief !== undefined) {
      maxTerrainRelief =
        maxTerrainRelief === undefined ? pred.maxTerrainRelief : Math.min(maxTerrainRelief, pred.maxTerrainRelief);
    }
    if (pred.elevationRange !== undefined) {
      const nextMin = elevationMin === undefined ? pred.elevationRange[0] : Math.max(elevationMin, pred.elevationRange[0]);
      const nextMax = elevationMax === undefined ? pred.elevationRange[1] : Math.min(elevationMax, pred.elevationRange[1]);
      if (nextMin <= nextMax) {
        elevationMin = nextMin;
        elevationMax = nextMax;
      }
    }
    if (pred.includeTags !== undefined) {
      for (const tag of pred.includeTags) {
        if (!includeTags.includes(tag) && includeTags.length < SPATIAL_FACTS_LIMITS.maxRecallTags) {
          includeTags.push(tag);
        }
      }
    }
    if (pred.tagMatch === "all") tagMatch = "all";
    else if (pred.tagMatch !== undefined && tagMatch === undefined) tagMatch = pred.tagMatch;
    if (pred.minTagCount !== undefined) {
      minTagCount = minTagCount === undefined ? pred.minTagCount : Math.max(minTagCount, pred.minTagCount);
    }
    if (pred.excludeTags !== undefined) {
      for (const tag of pred.excludeTags) {
        if (!excludeTags.includes(tag) && excludeTags.length < SPATIAL_FACTS_LIMITS.maxRecallTags) {
          excludeTags.push(tag);
        }
      }
    }
    if (pred.hazardTags !== undefined) {
      for (const tag of pred.hazardTags) {
        if (!hazardTags.includes(tag) && hazardTags.length < SPATIAL_FACTS_LIMITS.maxRecallTags) {
          hazardTags.push(tag);
        }
      }
    }
    if (pred.activity !== undefined) {
      if (activity === undefined || (activity === "natural" && pred.activity !== "natural")) {
        activity = pred.activity;
      }
    }
    if (pred.minDistance !== undefined) {
      minDistance = minDistance === undefined ? pred.minDistance : Math.max(minDistance, pred.minDistance);
    }
    if (pred.maxDistance !== undefined) {
      maxDistance = maxDistance === undefined ? pred.maxDistance : Math.min(maxDistance, pred.maxDistance);
    }
    if (pred.limit !== undefined) {
      limit = limit === undefined ? pred.limit : Math.min(limit, pred.limit);
    }
  }

  return {
    ...(enclosure === undefined ? {} : { enclosure }),
    ...(minOpenCount === undefined ? {} : { minOpenCount }),
    ...(minWalkableCount === undefined ? {} : { minWalkableCount }),
    ...(minHorizontalSpan === undefined ? {} : { minHorizontalSpan }),
    ...(minVerticalClearance === undefined ? {} : { minVerticalClearance }),
    ...(maxTerrainRelief === undefined ? {} : { maxTerrainRelief }),
    ...(elevationMin !== undefined && elevationMax !== undefined
      ? { elevationRange: [elevationMin, elevationMax] as const }
      : {}),
    ...(includeTags.length === 0 ? {} : { includeTags }),
    ...(tagMatch === undefined ? {} : { tagMatch }),
    ...(minTagCount === undefined ? {} : { minTagCount }),
    ...(excludeTags.length === 0 ? {} : { excludeTags }),
    ...(hazardTags.length === 0 ? {} : { hazardTags }),
    ...(activity === undefined ? {} : { activity }),
    ...(reference === undefined ? {} : { reference }),
    ...(minDistance === undefined ? {} : { minDistance }),
    ...(maxDistance === undefined || (minDistance !== undefined && maxDistance < minDistance)
      ? {}
      : { maxDistance }),
    limit: limit ?? 6,
  };
}

function resolveConceptRecall(
  query: string,
  spaceId: string,
  vocabulary: readonly SpatialRecallConcept[] | undefined,
  reference: readonly number[] | undefined,
): { readonly label: string; readonly predicate: SpatialRecallPredicate } | null {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return null;
  interface MatchedConceptCandidate {
    readonly entry: SpatialRecallConcept;
    readonly start: number;
    readonly end: number;
    readonly priority: number;
    readonly order: number;
  }
  const candidates: MatchedConceptCandidate[] = [];
  const collect = (concepts: readonly SpatialRecallConcept[], priority: number) => {
    for (let index = 0; index < concepts.length; index += 1) {
      const entry = concepts[index]!;
      if (entry.spaceIds !== undefined && !entry.spaceIds.includes(spaceId)) continue;
      let bestSpan: readonly [number, number] | null = null;
      for (const alias of entry.aliases) {
        const span = findRecallAliasSpan(normalized, alias);
        if (span === null) continue;
        if (bestSpan === null || span[1] - span[0] > bestSpan[1] - bestSpan[0]) {
          bestSpan = span;
        }
      }
      if (bestSpan !== null) {
        candidates.push({
          entry,
          start: bestSpan[0],
          end: bestSpan[1],
          priority,
          order: index,
        });
      }
    }
  };
  if (vocabulary !== undefined) collect(vocabulary, 0);
  collect(UNIVERSAL_RECALL_CONCEPTS, 1);
  if (candidates.length === 0) return null;
  // Prefer longer, more specific alias spans; adapter vocabulary overrides universal concepts on ties.
  candidates.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) ||
      a.priority - b.priority ||
      a.order - b.order,
  );
  const accepted: MatchedConceptCandidate[] = [];
  const acceptedConcepts = new Set<string>();
  for (const candidate of candidates) {
    if (acceptedConcepts.has(candidate.entry.concept)) continue;
    const subsumed = accepted.some(
      (existing) => existing.start <= candidate.start && candidate.end <= existing.end,
    );
    if (subsumed) continue;
    accepted.push(candidate);
    acceptedConcepts.add(candidate.entry.concept);
  }
  return {
    label: query.trim(),
    predicate: mergeRecallPredicates(
      accepted.map(({ entry }) => entry.predicate),
      reference,
    ),
  };
}

function resolveTagFallbackRecall(
  query: string,
  reference: readonly number[] | undefined,
): { readonly label: string; readonly predicate: SpatialRecallPredicate } | null {
  const tokens = (query.toLowerCase().match(/[a-z][a-z0-9_:-]{2,}/g) ?? [])
    .filter((token) => !RECALL_STOP_WORDS.has(token) && !/^y\d+$/.test(token))
    .slice(0, SPATIAL_FACTS_LIMITS.maxRecallTags);
  if (tokens.length === 0) return null;
  return {
    label: query.trim(),
    predicate: {
      includeTags: [...new Set(tokens)],
      ...(reference === undefined ? {} : { reference }),
      limit: 6,
    },
  };
}

function summarizeRecalledRegions(
  regions: readonly SpatialRecalledRegion[],
  label: string,
  reference: readonly number[] | undefined,
): string | undefined {
  if (regions.length === 0) return undefined;
  const lines = [
    `Recalled spatial regions for "${label}" (memory only, not live; verify on arrival):`,
  ];
  for (const region of regions) {
    const coords = region.approximateCenter.join(",");
    let distTag = region.distance === undefined ? "" : ` ${Math.round(region.distance)}m`;
    if (reference?.length === 3 && region.approximateCenter.length === 3) {
      const dx = region.approximateCenter[0]! - reference[0]!;
      const dy = Math.round(region.approximateCenter[1]! - reference[1]!);
      const dz = region.approximateCenter[2]! - reference[2]!;
      if (Math.hypot(dx, dz) >= 0.5) distTag += ` ${compassBearing(dx, dz)}`;
      if (dy !== 0) distTag += ` ${dy > 0 ? "+" : ""}${dy}y`;
    } else if (reference?.length === 2 && region.approximateCenter.length === 2) {
      const dx = region.approximateCenter[0]! - reference[0]!;
      const dz = region.approximateCenter[1]! - reference[1]!;
      if (Math.hypot(dx, dz) >= 0.5) distTag += ` ${compassBearing(dx, dz)}`;
    }
    const boundsTag =
      region.bounds?.kind === "bounds-3d"
        ? `, x=${region.bounds.min[0]}..${region.bounds.max[0]} y=${region.bounds.min[1]}..${region.bounds.max[1]} z=${region.bounds.min[2]}..${region.bounds.max[2]}`
        : region.bounds?.kind === "bounds-2d"
          ? `, x=${region.bounds.min[0]}..${region.bounds.max[0]} y=${region.bounds.min[1]}..${region.bounds.max[1]}`
          : "";
    const traits: string[] = [];
    if (region.enclosedRatio !== undefined) traits.push(`enclosed ${Math.round(region.enclosedRatio * 100)}%`);
    if (region.maxHorizontalSpan !== undefined) traits.push(`span ~${region.maxHorizontalSpan}`);
    if (region.maxVerticalClearance !== undefined) traits.push(`clearance <=${region.maxVerticalClearance}`);
    if (region.walkableCount !== undefined) traits.push(`walkable ~${region.walkableCount}`);
    else if (region.openCount !== undefined) traits.push(`open ~${region.openCount}`);
    if (region.terrainRelief !== undefined) traits.push(`relief ${region.terrainRelief}`);
    if (region.frontierRatio !== undefined && region.frontierRatio >= 0.1) {
      traits.push(`frontier ${Math.round(region.frontierRatio * 100)}%`);
    }
    const tagsTag =
      region.dominantTags.length === 0
        ? ""
        : `; tags: ${region.dominantTags.slice(0, 4).map(({ tag, count }) => `${tag}(${count})`).join(", ")}`;
    const hazardTag =
      region.hazardTags === undefined || region.hazardTags.length === 0
        ? ""
        : `; hazards: ${region.hazardTags.join(", ")}`;
    const staleTag = region.stale ? " [stale]" : "";
    const detail = traits.length > 0 ? `: ${traits.join(", ")}` : "";
    lines.push(
      `- ~near(${coords})${distTag} [${region.partitionCount}p${boundsTag}]${detail}${tagsTag}${hazardTag}${staleTag}`,
    );
  }
  return lines.join("\n");
}

function targetCenterOf(target: SpatialReadTarget): readonly number[] | undefined {
  if (target.kind !== "metric-window") return undefined;
  if (target.bounds.kind !== "bounds-3d" && target.bounds.kind !== "bounds-2d") {
    return undefined;
  }
  const dimensions = target.bounds.kind === "bounds-3d" ? 3 : 2;
  return Array.from(
    { length: dimensions },
    (_, axis) => (target.bounds.min[axis]! + target.bounds.max[axis]!) / 2,
  );
}

function detailFreshness(value: unknown): ContextEntry["freshness"] {
  if (
    value === null ||
    typeof value !== "object" ||
    !("freshness" in value)
  ) {
    return "unknown";
  }
  const freshness = (value as {
    readonly freshness?: {
      readonly status?:
        | "current"
        | "recent"
        | "historical"
        | "stale"
        | "unknown";
    };
  }).freshness;
  switch (freshness?.status) {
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

function boundedDetail(
  content: string,
  maxChars: number,
): { readonly content: string; readonly truncated: boolean } {
  return content.length <= maxChars
    ? { content, truncated: false }
    : { content: `${content.slice(0, Math.max(0, maxChars - 1))}…`, truncated: true };
}

export function createSpatialResourceProvider(
  options: SpatialResourceProviderOptions,
): CoreSpatialProvider {
  const clock = options.clock ?? Date.now;
  // P7 document references must route back through the registered resource provider.
  const resourceProviderId = options.provider.identity.providerId;
  const checkCancellation = (call: ResourceCallContext) => {
    if (call.signal?.aborted) {
      throw new ExtensionError("cancelled", "spatial resource call was cancelled");
    }
  };
  const bindCall = (call: ResourceCallContext, live?: ResolvedSpatialResourceContext) => {
    const { provider, scope } = live ?? options;
    return {
      provider,
      target: live?.target,
      facts: live?.facts ?? options.facts,
      visitedCells: (live ?? options).visitedCells,
      recallVocabulary: live?.recallVocabulary ?? options.recallVocabulary,
      nonStandableMaterials: live?.nonStandableMaterials ?? options.nonStandableMaterials,
      coverageQueryNote: live?.coverageQueryNote ?? options.coverageQueryNote,
      callContext: {
        scope: options.resourceScope,
        spatialScope: scope,
        ...(options.actorId === undefined ? {} : { actorId: options.actorId }),
        signal: call.signal,
      },
    };
  };
  const resolve = options.resolveContext;
  const resolveLiveCall = resolve && (async (call: ResourceCallContext) => {
    checkCancellation(call);
    try {
      return bindCall(call, await resolve());
    } catch (error) {
      checkCancellation(call);
      throw mapDomainProviderError(error, resourceProviderId);
    }
  });

  return {
    id: resourceProviderId,
    kind: "spatial",
    scope: "general",
    version: options.provider.identity.implementationVersion,

    async query(
      request: ResourceSearchRequest,
      call: ResourceCallContext,
    ): Promise<ResourceQueryResult> {
      const {
        provider,
        target: liveTarget,
        facts,
        visitedCells,
        recallVocabulary,
        nonStandableMaterials,
        coverageQueryNote,
        callContext,
      } = resolveLiveCall ? await resolveLiveCall(call) : bindCall(call);
      const scope = callContext.spatialScope;
      const providerId = provider.identity.providerId;
      let target: SpatialReadTarget;
      let result: SpatialResult;
      checkCancellation(call);
      try {
        target = liveTarget ?? options.resolveTarget?.() ?? options.target;
        result = await provider.query(
          {
            operation: "overview",
            scope,
            target,
            views: ["geometry", "topology", "organization"],
            evidenceUse: "current-assessment",
            detail: "summary",
            limits: options.limits,
          },
          callContext,
        );
      } catch (error) {
        checkCancellation(call);
        throw mapDomainProviderError(error, providerId);
      }
      checkCancellation(call);
      const factsMaxChars = options.maxContentChars ?? DEFAULT_FACTS_MAX_CHARS;
      let entry = spatialOverviewEntry(
        result,
        resourceProviderId,
        clock(),
        facts === undefined ? options.maxContentChars : factsMaxChars,
      );
      let completeness = result.diagnostics.completeness;
      let factsTruncated = false;
      const extraIssues: {
        readonly providerId: string;
        readonly code: string;
        readonly retryable: boolean;
        readonly message: string;
      }[] = [];
      const windowCenter = targetCenterOf(target);
      const trimmedRequestQuery =
        request.query !== undefined && request.query.trim().length > 0
          ? request.query.trim()
          : undefined;
      const coordinateQuery =
        scope.representation === "voxel-3d" && trimmedRequestQuery !== undefined
          ? parseSpatialAnchorQuery(trimmedRequestQuery)
          : undefined;
      const queryReference = coordinateQuery?.center ?? windowCenter;
      const effectiveQueryText =
        coordinateQuery === undefined ? trimmedRequestQuery : coordinateQuery.query;
      let recallSummary: string | undefined;
      let recallMatched = false;
      const runBroadRecall = async (
        resolved: { readonly label: string; readonly predicate: SpatialRecallPredicate } | null,
        reportEmpty: boolean,
      ): Promise<void> => {
        if (resolved === null) return;
        checkCancellation(call);
        try {
          const recallResult = await provider.query(
            {
              operation: "recall",
              scope,
              predicate: resolved.predicate,
              evidenceUse: "last-known",
              detail: "summary",
              // Partition summaries are lightweight per-partition digests; do not cap
              // broad recall to the dense voxel-window partition budget (default 256).
              limits: {
                ...options.limits,
                maxPartitions: SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
              },
            },
            callContext,
          );
          if (recallResult.completion === "unsupported") return;
          if (recallResult.diagnostics.truncated) factsTruncated = true;
          if (recallResult.recalledRegions !== undefined && recallResult.recalledRegions.length > 0) {
            recallMatched = true;
            recallSummary = summarizeRecalledRegions(
              recallResult.recalledRegions,
              resolved.label,
              queryReference,
            );
          } else if (reportEmpty) {
            recallSummary = `Recalled spatial regions for "${resolved.label}": none in observed spatial memory (0 matching regions).`;
          }
        } catch (error) {
          checkCancellation(call);
          if (
            isDomainProviderError(error) &&
            (error.code === "permission_denied" || error.code === "cancelled")
          ) {
            throw mapDomainProviderError(error, providerId);
          }
          completeness = "partial";
          extraIssues.push({
            providerId,
            code: isDomainProviderError(error)
              ? error.code
              : "spatial.recall_failed",
            retryable: isDomainProviderError(error) ? error.retryable : true,
            message: errorMessage(error),
          });
        }
      };

      const conceptRecall =
        entry !== undefined && effectiveQueryText !== undefined
          ? resolveConceptRecall(effectiveQueryText, scope.spaceId, recallVocabulary, queryReference)
          : null;
      if (conceptRecall !== null) {
        await runBroadRecall(conceptRecall, true);
      }

      if (
        entry !== undefined &&
        facts !== undefined &&
        target.kind === "metric-window" &&
        (scope.representation === "voxel-3d" || scope.representation === "grid-2d")
      ) {
        let openSpace: ReturnType<typeof summarizeObservedOpenSpace>;
        let cavitySummary: string | undefined;
        let materials: ReturnType<typeof summarizeObservedMaterials>;
        let surfaceSummary: string | undefined;
        try {
          const readLimits = deriveSpatialReadLimits(options.limits);
          const snapshotResult = await facts.readWindow(
            {
              scope,
              target,
              fields: ["occupancy", "material"],
              limits: readLimits,
            },
            callContext,
          );
          if (snapshotResult.snapshot.truncated) {
            factsTruncated = true;
          }
          const queryText = request.query ?? "";
          const parsedSlice = parseSpatialSliceQuery(queryText);
          materials = summarizeObservedMaterials(
            snapshotResult.snapshot.elements,
            target,
            queryText,
            snapshotResult.snapshot.coverage.complete,
          );
          surfaceSummary = summarizeObservedSurfaces(
            snapshotResult.snapshot.elements,
            target,
          );
          let sliceElements: SpatialElementFact[] | undefined;
          let sliceCompleteByY: Set<number> | undefined;
          if (
            scope.representation === "voxel-3d" &&
            target.bounds.kind === "bounds-3d" &&
            parsedSlice.requestedY.length > 0
          ) {
            const inQueryBox = (x: number, z: number) =>
              (parsedSlice.xBounds === undefined ||
                (x >= parsedSlice.xBounds[0] && x <= parsedSlice.xBounds[1])) &&
              (parsedSlice.zBounds === undefined ||
                (z >= parsedSlice.zBounds[0] && z <= parsedSlice.zBounds[1]));
            const primaryObservedY = new Set<number>();
            for (const el of snapshotResult.snapshot.elements) {
              if (
                el.coordinates.length >= 3 &&
                el.state !== "unknown" &&
                inQueryBox(el.coordinates[0]!, el.coordinates[2]!)
              ) {
                primaryObservedY.add(el.coordinates[1]!);
              }
            }
            const minY = target.bounds.min[1]!;
            const maxY = target.bounds.max[1]!;
            const uncoveredY = parsedSlice.requestedY.filter(
              (y) =>
                y < minY ||
                y > maxY ||
                (snapshotResult.snapshot.truncated && !primaryObservedY.has(y)),
            );
            const sliceTargets = buildSupplementarySliceTargets(
              target,
              uncoveredY,
              parsedSlice,
            );
            if (sliceTargets.length > 0) {
              sliceElements = [];
              sliceCompleteByY = new Set<number>();
              try {
                for (const sliceTarget of sliceTargets) {
                  checkCancellation(call);
                  const sliceRes = await facts.readWindow(
                    {
                      scope,
                      target: sliceTarget,
                      fields: ["occupancy", "material"],
                      limits: readLimits,
                    },
                    callContext,
                  );
                  if (sliceRes.snapshot.truncated) {
                    factsTruncated = true;
                  }
                  sliceElements.push(...sliceRes.snapshot.elements);
                  if (
                    sliceRes.snapshot.coverage.complete &&
                    sliceTarget.bounds.kind === "bounds-3d"
                  ) {
                    for (
                      let y = sliceTarget.bounds.min[1]!;
                      y <= sliceTarget.bounds.max[1]!;
                      y += 1
                    ) {
                      sliceCompleteByY.add(y);
                    }
                  }
                }
              } catch (sliceError) {
                checkCancellation(call);
                if (
                  isDomainProviderError(sliceError) &&
                  (sliceError.code === "permission_denied" ||
                    sliceError.code === "cancelled")
                ) {
                  throw sliceError;
                }
                completeness = "partial";
                extraIssues.push({
                  providerId,
                  code: isDomainProviderError(sliceError)
                    ? sliceError.code
                    : "spatial.facts_read_failed",
                  retryable: isDomainProviderError(sliceError)
                    ? sliceError.retryable
                    : true,
                  message: errorMessage(sliceError),
                });
              }
            }
          }
          if (scope.representation === "voxel-3d") {
            openSpace = summarizeObservedOpenSpace(
              snapshotResult.snapshot.elements,
              target,
              parsedSlice,
              {
                coverageComplete: snapshotResult.snapshot.coverage.complete,
                ...(sliceElements === undefined ? {} : { sliceElements }),
                ...(sliceCompleteByY === undefined ? {} : { sliceCompleteByY }),
              },
              visitedCells,
              buildNonStandableSet(nonStandableMaterials),
            );
            cavitySummary = summarizeObservedCavities(snapshotResult.snapshot.elements, target);
          }
        } catch (error) {
          checkCancellation(call);
          if (
            isDomainProviderError(error) &&
            (error.code === "permission_denied" || error.code === "cancelled")
          ) {
            throw mapDomainProviderError(error, providerId);
          }
          completeness = "partial";
          extraIssues.push({
            providerId,
            code: isDomainProviderError(error)
              ? error.code
              : "spatial.facts_read_failed",
            retryable: isDomainProviderError(error) ? error.retryable : true,
            message: errorMessage(error),
          });
        }

        const openSpaceSummary = openSpace?.overview;
        const beforeAnchors = [openSpaceSummary, openSpace?.walkablePassages, cavitySummary, materials?.matchingMaterialsSummary];
        const afterAnchors = [materials?.materialSummary, surfaceSummary];
        let anchorSummary: string | undefined;
        let matchedQueryAnchors = false;
        if (facts.searchAnchors !== undefined) {
          checkCancellation(call);
          try {
            const windowCenter = targetCenterOf(target);
            const trimmedQuery =
              request.query !== undefined && request.query.trim().length > 0
                ? request.query.trim()
                : undefined;
            const coordinateQuery = scope.representation === "voxel-3d" && trimmedQuery !== undefined
              ? parseSpatialAnchorQuery(trimmedQuery)
              : undefined;
            const anchorCenter = coordinateQuery?.center ?? windowCenter;
            const anchorQuery = coordinateQuery === undefined ? trimmedQuery : coordinateQuery.query;
            const voxelAnchors = scope.representation === "voxel-3d";
            const anchorResult = await facts.searchAnchors(
              {
                scope,
                ...(anchorQuery === undefined ? {} : { query: anchorQuery }),
                ...(anchorCenter === undefined ? {} : { center: anchorCenter }),
                limit: voxelAnchors ? VOXEL_ANCHOR_SAMPLE_LIMIT : 12,
              },
              callContext,
            );
            if (anchorResult.truncated) {
              factsTruncated = true;
            }
            matchedQueryAnchors = anchorQuery !== undefined && anchorResult.anchors.length > 0;
            const maxAnchorEntries =
              request.limit !== undefined && Number.isFinite(request.limit) && request.limit > 12
                ? Math.min(VOXEL_ANCHOR_SAMPLE_LIMIT, Math.trunc(request.limit))
                : 12;
            anchorSummary = summarizeSpatialAnchors(anchorResult, anchorCenter, undefined, maxAnchorEntries);
            if (anchorSummary === undefined && anchorQuery !== undefined) {
              // No anchor matched the query tokens; surface a clearly labeled
              // unfiltered sample of remembered anchors so general queries
              // still reveal known landmarks.
              checkCancellation(call);
              const fallbackResult = await facts.searchAnchors(
                {
                  scope,
                  ...(anchorCenter === undefined ? {} : { center: anchorCenter }),
                  limit: voxelAnchors ? VOXEL_ANCHOR_SAMPLE_LIMIT : 10,
                },
                callContext,
              );
              if (fallbackResult.truncated) {
                factsTruncated = true;
              }
              const fallbackPriority = (anchor: SpatialAnchorSearchResult["anchors"][number]) =>
                anchor.origin === "self_placed" ? 2 : anchor.category === "resource" ? 0 : 1;
              const prioritized = [...fallbackResult.anchors].sort(
                (a, b) => fallbackPriority(b) - fallbackPriority(a),
              );
              anchorSummary = summarizeSpatialAnchors({ ...fallbackResult, anchors: prioritized }, anchorCenter, anchorQuery, 10);
              if (anchorSummary && fallbackResult.anchors.length > 6) {
                const otherChars = [...beforeAnchors, ...afterAnchors].reduce(
                  (sum, section) => sum + (section ? section.length + 1 : 0), entry.content.length + 1,
                );
                // Keep the compact preview when extra anchors would displace the local observations.
                if (otherChars + anchorSummary.length > factsMaxChars) {
                  anchorSummary = summarizeSpatialAnchors({
                    ...fallbackResult, anchors: voxelAnchors ? prioritized : prioritized.slice(0, 6), truncated: true,
                  }, anchorCenter, anchorQuery, 6);
                  factsTruncated = true;
                }
              }
            }
          } catch (error) {
            checkCancellation(call);
            if (
              isDomainProviderError(error) &&
              (error.code === "permission_denied" || error.code === "cancelled")
            ) {
              throw mapDomainProviderError(error, providerId);
            }
            completeness = "partial";
            extraIssues.push({
              providerId,
              code: isDomainProviderError(error)
                ? error.code
                : "spatial.anchors_read_failed",
              retryable: isDomainProviderError(error) ? error.retryable : true,
              message: errorMessage(error),
            });
          }
        }

        if (recallSummary === undefined && conceptRecall === null && !matchedQueryAnchors && effectiveQueryText !== undefined) {
          await runBroadRecall(resolveTagFallbackRecall(effectiveQueryText, queryReference), false);
        }

        const coverageScopeNote = formatMacroCoverageScopeNote(trimmedRequestQuery, target, coverageQueryNote);
        // Drop contradicting zero-valued abstract projection counts when concrete
        // local surfaces or remembered anchors are rendered in the same response.
        const entryContent = entry.content
          .split("\n")
          .filter((line) => {
            if (surfaceSummary !== undefined && line === "surfaces=0") return false;
            if (anchorSummary !== undefined && (line === "objects=0" || line === "absentObjects=0")) {
              return false;
            }
            return true;
          })
          .join("\n");
        const prioritizedRecall = recallMatched;
        const prioritizeLeads = prioritizedRecall || matchedQueryAnchors;
        const anchorPrefixLength = () => [entryContent, coverageScopeNote, recallSummary, ...beforeAnchors, anchorSummary]
          .filter(section => section !== undefined).join("\n").length;
        if ((recallSummary !== undefined || anchorSummary !== undefined) && anchorPrefixLength() > factsMaxChars) {
          for (const [index, minimumLines] of [[1, 2], [2, 2], [3, 3]] as const) {
            const lines = beforeAnchors[index]?.split("\n");
            if (lines === undefined) continue;
            while (anchorPrefixLength() > factsMaxChars && lines.length > minimumLines && lines.at(-1)?.startsWith("- ")) {
              lines.pop();
              beforeAnchors[index] = lines.join("\n");
              factsTruncated = true;
            }
            if (prioritizeLeads && anchorPrefixLength() > factsMaxChars) {
              beforeAnchors[index] = undefined;
              factsTruncated = true;
            }
            if (anchorPrefixLength() <= factsMaxChars) break;
          }
          if (prioritizeLeads && anchorPrefixLength() > factsMaxChars && openSpaceSummary !== undefined) {
            const [firstLine, ...details] = openSpaceSummary.split("\n");
            const frontiers = details.filter(line =>
              line.startsWith("open frontiers ") || line.startsWith("walkable frontiers "));
            for (const compact of [
              [firstLine, ...frontiers].join("\n"),
              frontiers.join("\n"),
              frontiers.map(line => line.split("; ", 1)[0]).join("\n"),
              undefined,
            ]) {
              beforeAnchors[0] = compact || undefined;
              factsTruncated = true;
              if (anchorPrefixLength() <= factsMaxChars) break;
            }
          }
        }
        if (prioritizeLeads && anchorPrefixLength() === factsMaxChars && afterAnchors.some(section => section !== undefined)) {
          afterAnchors.fill(undefined);
          factsTruncated = true;
        }

        const extraSections = [
          coverageScopeNote,
          recallSummary,
          ...beforeAnchors,
          anchorSummary,
          ...afterAnchors,
        ].filter(section => section !== undefined);
        if (extraSections.length > 0) {
          const combined = `${entryContent}\n${extraSections.join("\n")}`;
          const bounded = boundedDetail(
            combined,
            factsMaxChars,
          );
          if (bounded.truncated) {
            factsTruncated = true;
          }
          entry = { ...entry, content: bounded.content };
        }
      } else if (entry !== undefined) {
        if (recallSummary === undefined && conceptRecall === null && effectiveQueryText !== undefined) {
          await runBroadRecall(resolveTagFallbackRecall(effectiveQueryText, queryReference), false);
        }
        const coverageScopeNote = formatMacroCoverageScopeNote(trimmedRequestQuery, target, coverageQueryNote);
        const fallbackSections = [coverageScopeNote, recallSummary].filter(section => section !== undefined);
        if (fallbackSections.length > 0) {
          const combined = `${entry.content}\n${fallbackSections.join("\n")}`;
          const bounded = boundedDetail(combined, options.maxContentChars ?? factsMaxChars);
          if (bounded.truncated) factsTruncated = true;
          entry = { ...entry, content: bounded.content };
        }
      }
      checkCancellation(call);
      return {
        entries: entry === undefined ? [] : [entry],
        references: [],
        completeness,
        issues: [
          ...result.diagnostics.issues.map((issue) => ({
            providerId: issue.providerId,
            code: issue.code,
            retryable: issue.retryable,
            message: issue.message,
          })),
          ...extraIssues,
        ],
        truncated: result.diagnostics.truncated || factsTruncated,
        ...(result.diagnostics.nextCursor === undefined
          ? {}
          : { nextCursor: result.diagnostics.nextCursor }),
      };
    },

    async read(
      request: ResourceReadRequest,
      call: ResourceCallContext,
    ): Promise<ResourceReadResult | null> {
      checkCancellation(call);
      if (!request.ref.documentId.startsWith("spatial:")) {
        return null;
      }
      const resourceId = request.ref.documentId.slice("spatial:".length);
      if (resourceId.length === 0) {
        return null;
      }
      const { provider, callContext } = resolveLiveCall ? await resolveLiveCall(call) : bindCall(call);
      const providerId = provider.identity.providerId;
      let value: Awaited<ReturnType<SpatialCognitionProvider["read"]>>;
      const exact = request.mode === "exact";
      checkCancellation(call);
      try {
        value = await provider.read(
          {
            providerId,
            resourceType: "spatial-projection",
            resourceId,
            ...(!exact || request.ref.version === undefined
              ? {}
              : { revision: request.ref.version }),
            ...(!exact || request.ref.contentHash === undefined
              ? {}
              : { contentHash: request.ref.contentHash }),
          },
          callContext,
        );
      } catch (error) {
        checkCancellation(call);
        throw mapDomainProviderError(error, providerId);
      }
      checkCancellation(call);
      if (value.value === null) {
        return null;
      }
      const raw = JSON.stringify(value.value);
      const bounded = boundedDetail(
        raw,
        Math.max(64, call.limits.maxReadChars),
      );
      const ref = value.value.ref;
      return {
        // Report the version actually served; ResourceService compares it
        // against an exact request and rejects a changed document.
        ref: {
          providerId: resourceProviderId,
          documentId: `spatial:${ref.resourceId}`,
          ...(ref.revision === undefined
            ? {}
            : { version: ref.revision }),
          ...(ref.contentHash === undefined
            ? {}
            : { contentHash: ref.contentHash }),
        },
        entry: {
          id: `spatial:detail:${providerId}:${ref.resourceId}:${ref.revision ?? ""}:${ref.contentHash ?? ""}`,
          type: "state",
          source: "spatial",
          sourceId: providerId,
          sourceVersion: ref.revision ?? provider.identity.implementationVersion,
          title: `Spatial detail: ${ref.resourceId}`,
          content: bounded.content,
          createdAt: clock(),
          references: [],
          provenance: "source",
          freshness: detailFreshness(value.value),
          metadata: {
            spatialRef: ref,
            truncated: bounded.truncated,
          },
        },
        references: [],
        truncated: bounded.truncated,
      };
    },
  };
}

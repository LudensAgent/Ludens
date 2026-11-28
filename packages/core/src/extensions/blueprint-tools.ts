/**
 * `blueprint__plan` tool — game-agnostic 3D spatial target declaration and
 * read-only construction reconciliation.
 *
 * A blueprint is an Agent-authored target-state table mapping integer 3D cells
 * to an expected material label or `"empty"` (required-empty opening/clearance).
 * Reconciliation compares declared cells against supplied or stored observations
 * without guessing unobserved cells, creating action queues, or mutating world
 * state.
 */

import {
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES,
  L5_TOOL_MAX_RESPONSE_BYTES,
  assertResponseLimit,
  boundedMessage,
  boundedResponse,
  failureResult,
  isRecord,
} from "@ludens/core/extensions/l5-tool-support.ts";
import { validateToolArguments } from "@ludens/core/tools/validation.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

export const BLUEPRINT_TOOL_NAMES = {
  plan: "blueprint__plan",
  design: "blueprint__design",
} as const;

export const DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES =
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES;
export const MAX_BLUEPRINT_TOOL_RESPONSE_BYTES = L5_TOOL_MAX_RESPONSE_BYTES;

export const MAX_SPATIAL_BLUEPRINTS = 32;
/** Max inline cells for manual `blueprint__plan(operation:"define", cells:[...])`. */
export const MAX_BLUEPRINT_CELLS = 128;
/** Max cells supported by large blueprints (directory store, `blueprint__design`, regions). */
export const MAX_LARGE_BLUEPRINT_CELLS = 16_384;
const MAX_OBSERVED_CELLS = 256;
const DEFAULT_MAX_RECONCILE_ITEMS = 24;
const MAX_RECONCILE_ITEMS = 64;
const LARGE_BLUEPRINT_INLINE_THRESHOLD = 64;

class BlueprintInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlueprintInputError";
  }
}

export interface SpatialCellCoord {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SpatialBlueprintCell extends SpatialCellCoord {
  /** Expected material label, or `"empty"` for a required-empty opening/clearance. */
  readonly expect: string;
  /** Optional game-agnostic block/cell state properties (e.g. facing, half, axis). */
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
}

export interface SpatialPhaseProgressSnapshot {
  readonly phaseId: string;
  readonly title: string;
  readonly status: "completed" | "in_progress" | "pending" | "blocked_unobserved";
  readonly total: number;
  readonly matched: number;
  readonly missing: number;
  readonly misplaced: number;
  readonly unobserved: number;
}

export interface SpatialMaterialProgress {
  readonly total: number;
  readonly matched: number;
  readonly remaining: number;
}

type ObservedCellStatus = "matched" | "missing" | "misplaced";

export interface SpatialBlueprintProgress {
  readonly blueprintId: string;
  readonly revision: number;
  readonly status: SpatialBlueprintLifecycleStatus;
  readonly statusReason?: string;
  readonly currentPhaseId?: string;
  readonly lastReconciledAt?: number;
  readonly totalCells: number;
  readonly matchedCells: number;
  readonly missingCells: number;
  readonly misplacedCells: number;
  readonly unobservedCells: number;
  /** Per-material counts over solid targets only. A match requires an observed placement. */
  readonly materialProgress?: Readonly<Record<string, SpatialMaterialProgress>>;
  /** Last reconciled outcomes by coordinate, used to update overlapping phases and layers. */
  readonly observedCellStatuses?: Readonly<Record<string, ObservedCellStatus>>;
  readonly phases?: readonly SpatialPhaseProgressSnapshot[];
  readonly updatedAt: number;
}

export interface SpatialBlueprintBounds {
  readonly min: SpatialCellCoord;
  readonly max: SpatialCellCoord;
}

export type SpatialBlueprintLifecycleStatus =
  | "planned"
  | "in_progress"
  | "paused"
  | "completed"
  | "abandoned";

const VALID_LIFECYCLE_STATUSES: ReadonlySet<string> = new Set([
  "planned",
  "in_progress",
  "paused",
  "completed",
  "abandoned",
]);

export interface SpatialConstructionPhase {
  readonly phaseId: string;
  readonly title: string;
  readonly goal?: string;
  readonly dependsOn?: readonly string[];
  readonly cells: readonly SpatialCellCoord[];
  readonly suggestedVantage?: SpatialCellCoord;
  readonly note?: string;
}

export interface SpatialConstructionRoute {
  readonly phases: readonly SpatialConstructionPhase[];
  readonly prerequisites?: readonly string[];
  readonly warnings?: readonly string[];
  readonly designedBy?: string;
}

export interface SpatialBlueprintRecord {
  readonly blueprintId: string;
  readonly revision: number;
  readonly title: string;
  readonly note?: string;
  readonly status?: SpatialBlueprintLifecycleStatus;
  readonly statusReason?: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly cells: readonly SpatialBlueprintCell[];
  readonly solidCount: number;
  readonly emptyCount: number;
  readonly countsByExpect: Readonly<Record<string, number>>;
  readonly route?: SpatialConstructionRoute;
  readonly progress?: SpatialBlueprintProgress;
  readonly updatedAt: number;
}

export interface SpatialBlueprintStore {
  get(blueprintId: string): Promise<SpatialBlueprintRecord | null>;
  list(): Promise<readonly SpatialBlueprintRecord[]>;
  save(record: SpatialBlueprintRecord): Promise<void>;
  delete(blueprintId: string): Promise<boolean>;
  /** Optional incremental progress update (writes only progress.json in directory stores). */
  saveProgress?(progress: SpatialBlueprintProgress): Promise<void>;
  getProgress?(blueprintId: string): Promise<SpatialBlueprintProgress | null>;
}

export function createInMemorySpatialBlueprintStore(): SpatialBlueprintStore {
  const records = new Map<string, SpatialBlueprintRecord>();
  const progresses = new Map<string, SpatialBlueprintProgress>();
  return {
    async get(blueprintId) {
      const rec = records.get(blueprintId);
      if (rec === undefined) return null;
      const prog = progresses.get(blueprintId);
      return prog === undefined ? rec : { ...rec, progress: prog };
    },
    async list() {
      return [...records.values()]
        .map((rec) => {
          const prog = progresses.get(rec.blueprintId);
          return prog === undefined ? rec : { ...rec, progress: prog };
        })
        .sort((left, right) => left.blueprintId.localeCompare(right.blueprintId));
    },
    async save(record) {
      records.set(record.blueprintId, record);
      if (record.progress !== undefined) {
        progresses.set(record.blueprintId, record.progress);
      }
    },
    async delete(blueprintId) {
      progresses.delete(blueprintId);
      return records.delete(blueprintId);
    },
    async saveProgress(progress) {
      progresses.set(progress.blueprintId, progress);
      const existing = records.get(progress.blueprintId);
      if (existing !== undefined) {
        records.set(progress.blueprintId, { ...existing, progress });
      }
    },
    async getProgress(blueprintId) {
      return progresses.get(blueprintId) ?? records.get(blueprintId)?.progress ?? null;
    },
  };
}

export interface SpatialBlueprintObservedCell extends SpatialCellCoord {
  readonly status: string;
  readonly actual: string | null;
  readonly empty: boolean;
}

export interface BlueprintToolsOptions {
  readonly store: SpatialBlueprintStore;
  readonly sessionId?: string;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
  /** Receives the latest records after blueprint or progress changes. */
  readonly onChanged?: (records: readonly SpatialBlueprintRecord[]) => void;
  /**
   * Optional read-only provider callback that reads already-observed spatial
   * cells covering a blueprint's bounds and nearby support when a calculation
   * omits both `observed` and `observedRegion`. Never guesses unobserved cells.
   */
  readonly readObservedRegion?: (
    bounds: SpatialBlueprintBounds,
    signal?: AbortSignal
  ) => Promise<readonly SpatialBlueprintObservedCell[]>;
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function readNonEmptyString(
  value: unknown,
  label: string,
  maxLength: number
): string {
  if (typeof value !== "string") {
    throw new BlueprintInputError(`${label} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new BlueprintInputError(`${label} must be 1..${maxLength} characters`);
  }
  return trimmed;
}

function readIntegerCoord(value: unknown, label: string): SpatialCellCoord {
  if (!isRecord(value)) {
    throw new BlueprintInputError(`${label} must be an object with integer x, y, z`);
  }
  const { x, y, z } = value;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof z !== "number" ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(z)
  ) {
    throw new BlueprintInputError(`${label} coordinates x, y, z must be integers`);
  }
  return { x, y, z };
}

function readFinitePoint(value: unknown, label: string): SpatialCellCoord {
  if (!isRecord(value)) {
    throw new BlueprintInputError(`${label} must be an object with finite x, y, z`);
  }
  const { x, y, z } = value;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof z !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    throw new BlueprintInputError(`${label} coordinates x, y, z must be finite numbers`);
  }
  return { x, y, z };
}

function readOptionalCellProperties(
  value: unknown,
  label: string
): Readonly<Record<string, string | number | boolean>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new BlueprintInputError(`${label} must be an object`);
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return undefined;
  if (entries.length > 16) {
    throw new BlueprintInputError(`${label} must not exceed 16 properties`);
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of entries) {
    const key = readNonEmptyString(k, `${label} key`, 40);
    if (
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      (typeof v === "string" && v.length <= 64)
    ) {
      out[key] = v;
    } else {
      throw new BlueprintInputError(
        `${label}.${key} must be a string, finite number, or boolean`
      );
    }
  }
  return out;
}

function readBlueprintCells(
  value: unknown,
  maxCells = MAX_BLUEPRINT_CELLS
): readonly SpatialBlueprintCell[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BlueprintInputError("cells must be a non-empty array");
  }
  if (value.length > maxCells) {
    throw new BlueprintInputError(
      `cells must not exceed ${maxCells} entries`
    );
  }
  const seen = new Set<string>();
  const cells: SpatialBlueprintCell[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    const coord = readIntegerCoord(entry, `cells[${index}]`);
    const rec = entry as Record<string, unknown>;
    const expect = readNonEmptyString(rec.expect, `cells[${index}].expect`, 80);
    const properties = readOptionalCellProperties(
      rec.properties,
      `cells[${index}].properties`
    );
    const key = cellKey(coord.x, coord.y, coord.z);
    if (seen.has(key)) {
      throw new BlueprintInputError(
        `cells[${index}] duplicates coordinate (${key}); each cell may appear once`
      );
    }
    seen.add(key);
    cells.push({
      x: coord.x,
      y: coord.y,
      z: coord.z,
      expect,
      ...(properties === undefined ? {} : { properties }),
    });
  }
  return cells;
}

export function buildBlueprintMetadata(
  cells: readonly SpatialBlueprintCell[]
): {
  readonly bounds: SpatialBlueprintBounds;
  readonly solidCount: number;
  readonly emptyCount: number;
  readonly countsByExpect: Readonly<Record<string, number>>;
} {
  let minX = cells[0]!.x;
  let minY = cells[0]!.y;
  let minZ = cells[0]!.z;
  let maxX = minX;
  let maxY = minY;
  let maxZ = minZ;
  let solidCount = 0;
  let emptyCount = 0;
  const counts = new Map<string, number>();
  for (const cell of cells) {
    if (cell.x < minX) minX = cell.x;
    if (cell.y < minY) minY = cell.y;
    if (cell.z < minZ) minZ = cell.z;
    if (cell.x > maxX) maxX = cell.x;
    if (cell.y > maxY) maxY = cell.y;
    if (cell.z > maxZ) maxZ = cell.z;
    if (cell.expect === "empty") {
      emptyCount += 1;
    } else {
      solidCount += 1;
    }
    counts.set(cell.expect, (counts.get(cell.expect) ?? 0) + 1);
  }
  return {
    bounds: {
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
    },
    solidCount,
    emptyCount,
    countsByExpect: Object.fromEntries(counts),
  };
}

const MAX_ROUTE_PHASES = 24;

export function parseSpatialConstructionRoute(
  raw: unknown,
  validCellKeys?: ReadonlySet<string>,
  label = "route"
): SpatialConstructionRoute {
  if (!isRecord(raw)) {
    throw new BlueprintInputError(`${label} must be an object`);
  }
  if (!Array.isArray(raw.phases) || raw.phases.length === 0) {
    throw new BlueprintInputError(`${label}.phases must be a non-empty array`);
  }
  if (raw.phases.length > MAX_ROUTE_PHASES) {
    throw new BlueprintInputError(
      `${label}.phases must not exceed ${MAX_ROUTE_PHASES} entries`
    );
  }
  const seenIds = new Set<string>();
  const phases: SpatialConstructionPhase[] = [];
  for (let i = 0; i < raw.phases.length; i += 1) {
    const entry = raw.phases[i];
    if (!isRecord(entry)) {
      throw new BlueprintInputError(`${label}.phases[${i}] must be an object`);
    }
    const phaseId = readNonEmptyString(
      entry.phaseId,
      `${label}.phases[${i}].phaseId`,
      64
    );
    if (seenIds.has(phaseId)) {
      throw new BlueprintInputError(
        `${label}.phases[${i}] duplicates phaseId "${phaseId}"`
      );
    }
    seenIds.add(phaseId);
    const title = readNonEmptyString(
      entry.title,
      `${label}.phases[${i}].title`,
      120
    );
    const goal =
      entry.goal === undefined
        ? undefined
        : readNonEmptyString(entry.goal, `${label}.phases[${i}].goal`, 300);
    const note =
      entry.note === undefined
        ? undefined
        : readNonEmptyString(entry.note, `${label}.phases[${i}].note`, 300);
    let dependsOn: string[] | undefined;
    if (entry.dependsOn !== undefined) {
      if (!Array.isArray(entry.dependsOn) || entry.dependsOn.length > MAX_ROUTE_PHASES) {
        throw new BlueprintInputError(
          `${label}.phases[${i}].dependsOn must be an array of up to ${MAX_ROUTE_PHASES} phaseIds`
        );
      }
      dependsOn = entry.dependsOn.map((dep, depIdx) =>
        readNonEmptyString(dep, `${label}.phases[${i}].dependsOn[${depIdx}]`, 64)
      );
    }
    if (!Array.isArray(entry.cells) || entry.cells.length === 0) {
      throw new BlueprintInputError(
        `${label}.phases[${i}].cells must be a non-empty array`
      );
    }
    if (entry.cells.length > MAX_LARGE_BLUEPRINT_CELLS) {
      throw new BlueprintInputError(
        `${label}.phases[${i}].cells exceeds max ${MAX_LARGE_BLUEPRINT_CELLS}`
      );
    }
    const phaseCellSeen = new Set<string>();
    const phaseCells: SpatialCellCoord[] = [];
    for (let c = 0; c < entry.cells.length; c += 1) {
      const coord = readIntegerCoord(
        entry.cells[c],
        `${label}.phases[${i}].cells[${c}]`
      );
      const key = cellKey(coord.x, coord.y, coord.z);
      if (validCellKeys !== undefined && !validCellKeys.has(key)) {
        throw new BlueprintInputError(
          `${label}.phases[${i}].cells[${c}] (${key}) does not exist in blueprint cells[]`
        );
      }
      if (phaseCellSeen.has(key)) continue;
      phaseCellSeen.add(key);
      phaseCells.push(coord);
    }
    const suggestedVantage =
      entry.suggestedVantage === undefined
        ? undefined
        : readIntegerCoord(
            entry.suggestedVantage,
            `${label}.phases[${i}].suggestedVantage`
          );
    phases.push({
      phaseId,
      title,
      ...(goal === undefined ? {} : { goal }),
      ...(dependsOn === undefined || dependsOn.length === 0
        ? {}
        : { dependsOn }),
      cells: phaseCells,
      ...(suggestedVantage === undefined ? {} : { suggestedVantage }),
      ...(note === undefined ? {} : { note }),
    });
  }

  // Validate DAG: every dependsOn target must exist and no cycles may occur.
  const depsById = new Map<string, readonly string[]>();
  for (const phase of phases) {
    for (const dep of phase.dependsOn ?? []) {
      if (!seenIds.has(dep)) {
        throw new BlueprintInputError(
          `${label}.phases "${phase.phaseId}" dependsOn unknown phase "${dep}"`
        );
      }
      if (dep === phase.phaseId) {
        throw new BlueprintInputError(
          `${label}.phases "${phase.phaseId}" cannot depend on itself`
        );
      }
    }
    depsById.set(phase.phaseId, phase.dependsOn ?? []);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new BlueprintInputError(
        `${label}.phases contains a dependency cycle involving "${id}"`
      );
    }
    visiting.add(id);
    for (const dep of depsById.get(id) ?? []) {
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const phase of phases) visit(phase.phaseId);

  const readStringList = (
    value: unknown,
    field: string,
    maxLen: number
  ): readonly string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 24) {
      throw new BlueprintInputError(`${field} must be an array of up to 24 strings`);
    }
    const out = value
      .map((item, idx) => readNonEmptyString(item, `${field}[${idx}]`, maxLen));
    return out.length === 0 ? undefined : out;
  };
  const prerequisites = readStringList(
    raw.prerequisites,
    `${label}.prerequisites`,
    200
  );
  const warnings = readStringList(raw.warnings, `${label}.warnings`, 300);
  const designedBy =
    raw.designedBy === undefined
      ? undefined
      : readNonEmptyString(raw.designedBy, `${label}.designedBy`, 120);

  return {
    phases,
    ...(prerequisites === undefined ? {} : { prerequisites }),
    ...(warnings === undefined ? {} : { warnings }),
    ...(designedBy === undefined ? {} : { designedBy }),
  };
}

export interface SummarizeObservedSiteOptions {
  /** Adapter labels for occupied cells that cannot support a foundation. */
  readonly nonSupportingLabels?: readonly string[];
}

type DesignColumnSurface = SpatialCellCoord & (
  | { readonly kind: "solid"; readonly mat: string }
  | { readonly kind: "open_pit" }
);

/** Factual terrain and support observations for a design site and its perimeter. */
export function summarizeObservedSiteForDesign(
  bounds: SpatialBlueprintBounds,
  observedCells: readonly SpatialBlueprintObservedCell[],
  options?: SummarizeObservedSiteOptions
): string {
  const { min, max } = bounds;
  const spanX = max.x - min.x + 1;
  const spanZ = max.z - min.z + 1;
  const totalVolume = spanX * spanZ * (max.y - min.y + 1);
  const nonSupporting = new Set(options?.nonSupportingLabels ?? []);
  const footprint = new Map<string, Map<number, SpatialBlueprintObservedCell>>();
  const apron = new Map<string, Map<number, SpatialBlueprintObservedCell>>();
  const materials = new Map<string, { count: number; samples: string[] }>();
  let observedCount = 0;
  let staleCount = 0;
  let emptyCount = 0;
  for (const cell of observedCells) {
    const { x, y, z } = cell;
    if (x < min.x - 2 || x > max.x + 2 || z < min.z - 2 || z > max.z + 2 || y < min.y - 3) continue;
    const inFootprint = x >= min.x && x <= max.x && z >= min.z && z <= max.z;
    if (y > (inFootprint ? max.y : max.y + 1)) continue;
    const inVolume = inFootprint && y >= min.y;
    if (cell.status !== "observed") {
      if (inVolume && cell.status === "stale") staleCount += 1;
      continue;
    }
    const columns = inFootprint ? footprint : apron;
    const key = `${x},${z}`;
    const column = columns.get(key) ?? new Map<number, SpatialBlueprintObservedCell>();
    column.set(y, cell);
    columns.set(key, column);
    if (!inVolume) continue;
    observedCount += 1;
    if (cell.empty) {
      emptyCount += 1;
    } else if (cell.actual !== null) {
      const material = materials.get(cell.actual) ?? { count: 0, samples: [] };
      material.count += 1;
      if (material.samples.length < 6) material.samples.push(`(${x},${y},${z})`);
      materials.set(cell.actual, material);
    }
  }

  const readSurface = (
    column: ReadonlyMap<number, SpatialBlueprintObservedCell>
  ): DesignColumnSurface | undefined => {
    let lowestEmpty: SpatialBlueprintObservedCell | undefined;
    let hasSolid = false;
    for (const cell of [...column.values()].sort((a, b) => b.y - a.y)) {
      if (cell.empty) {
        lowestEmpty = cell;
      } else if (cell.actual !== null && !nonSupporting.has(cell.actual)) {
        hasSolid = true;
        const above = column.get(cell.y + 1);
        if (!above || above.empty || (above.actual !== null && nonSupporting.has(above.actual))) {
          return { x: cell.x, y: cell.y, z: cell.z, kind: "solid", mat: cell.actual };
        }
      }
    }
    if (!hasSolid && lowestEmpty) {
      return { x: lowestEmpty.x, y: lowestEmpty.y, z: lowestEmpty.z, kind: "open_pit" };
    }
    return undefined;
  };

  const surfaces = new Map<string, DesignColumnSurface>();
  const columnTops = new Map<number, Array<{ x: number; z: number; mat: string }>>();
  for (const [key, column] of footprint) {
    const surface = readSurface(column);
    if (!surface) continue;
    surfaces.set(key, surface);
    if (surface.kind === "solid") {
      const level = columnTops.get(surface.y) ?? [];
      level.push(surface);
      columnTops.set(surface.y, level);
    }
  }

  const lines: string[] = [
    `Observed ${observedCount}/${totalVolume} cells (${observedCount - emptyCount} non-empty, ${emptyCount} empty${staleCount > 0 ? `, ${staleCount} stale` : ""}).`,
  ];
  const rankedMaterials = [...materials].sort((a, b) => b[1].count - a[1].count);
  if (rankedMaterials.length > 0) {
    const topMats = rankedMaterials.slice(0, 10).map(([mat, { count }]) => `${mat}:${count}`);
    lines.push(`Observed materials: ${topMats.join(", ")}`);
    const cover = rankedMaterials.filter(([mat]) => nonSupporting.has(mat));
    if (cover.length > 0) {
      const labels = cover.slice(0, 8).map(([mat, { count, samples }]) =>
        `${mat}:${count}@${samples.slice(0, 3).join(",")}`
      );
      if (cover.length > labels.length) labels.push(`+${cover.length - labels.length} more labels`);
      lines.push(`Clearable cover / non-supporting cells: ${labels.join(" | ")}`);
    }
  }
  const levels = [...columnTops.entries()].sort((a, b) => b[0] - a[0]).slice(0, 6);
  if (levels.length > 0) {
    lines.push("Observed exposed top surfaces by elevation y:");
    for (const [y, cols] of levels) {
      let minX = cols[0]!.x;
      let maxX = minX;
      let minZ = cols[0]!.z;
      let maxZ = minZ;
      const mats = new Map<string, number>();
      for (const col of cols) {
        if (col.x < minX) minX = col.x;
        if (col.x > maxX) maxX = col.x;
        if (col.z < minZ) minZ = col.z;
        if (col.z > maxZ) maxZ = col.z;
        mats.set(col.mat, (mats.get(col.mat) ?? 0) + 1);
      }
      const dominant = [...mats.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([m, c]) => `${m}:${c}`)
        .join(",");
      lines.push(
        `  y=${y}: ${cols.length} cols spanning x=${minX}..${maxX} z=${minZ}..${maxZ} (${dominant})`
      );
    }
  }
  const minorityCoords = [...materials]
    .filter(([mat, { count }]) => count <= 20 && !nonSupporting.has(mat))
    .sort((a, b) => a[1].count - b[1].count)
    .slice(0, 24)
    .map(([mat, { count, samples }]) =>
      `${mat}@${samples.join(",")}${count > samples.length ? `,+${count - samples.length}` : ""}`
    );
  if (minorityCoords.length > 0) {
    lines.push(`Notable local cells: ${minorityCoords.join(" | ")}`);
  }

  const modalGroundY = [...columnTops]
    .sort(([yA, colsA], [yB, colsB]) => colsB.length - colsA.length || yA - yB)[0]?.[0];
  const coordinates = (entries: DesignColumnSurface[], limit: number) => {
    const samples = entries.sort((a, b) => a.z - b.z || a.x - b.x).slice(0, limit).map(cell =>
      cell.kind === "solid"
        ? `(${cell.x},${cell.y},${cell.z}:${cell.mat})`
        : `(${cell.x},<${cell.y},${cell.z}:open_pit)`
    );
    return samples.join(", ") + (entries.length > limit ? `,+${entries.length - limit} more` : "");
  };
  if (modalGroundY !== undefined) {
    // Air observed only above ground leaves support unresolved in both the pit list and the heightmap.
    for (const [key, surface] of surfaces) {
      if (surface.kind === "open_pit" && surface.y > modalGroundY) surfaces.delete(key);
    }
    const pits = [...surfaces.values()].filter(cell => cell.kind === "open_pit" || cell.y < modalGroundY);
    const mounds = [...surfaces.values()].filter(cell => cell.kind === "solid" && cell.y > modalGroundY);
    if (pits.length > 0) {
      lines.push(`Depressions / pits below ground y=${modalGroundY} (${pits.length} col(s)): ${coordinates(pits, 24)}`);
    }
    if (mounds.length > 0) {
      lines.push(`Elevated mounds / structures above y=${modalGroundY} (${mounds.length} col(s)): ${coordinates(mounds, 16)}`);
    }
  }
  if (apron.size > 0) {
    const apronPits: DesignColumnSurface[] = [];
    let minApronY = Infinity;
    let maxApronY = -Infinity;
    let measured = 0;
    for (const column of apron.values()) {
      const surface = readSurface(column);
      if (!surface) continue;
      if (surface.kind === "solid") {
        minApronY = Math.min(minApronY, surface.y);
        maxApronY = Math.max(maxApronY, surface.y);
        measured += 1;
      }
      if (modalGroundY === undefined) continue;
      const drop = surface.kind === "solid"
        ? surface.y <= modalGroundY - 2
        : column.get(modalGroundY)?.empty && column.get(modalGroundY - 1)?.empty;
      if (drop) apronPits.push(surface);
    }
    const prefix = "Observed perimeter apron (1..2 cells outside siteBounds): ";
    if (apronPits.length && modalGroundY !== undefined) {
      lines.push(`${prefix}${apronPits.length} adjacent pit/drop col(s) below y=${modalGroundY - 1} at ${coordinates(apronPits, 16)}`);
    } else if (measured > 0) {
      const unresolved = apron.size - measured;
      lines.push(`${prefix}${apron.size} cols at y=${minApronY}..${maxApronY}${unresolved ? ` (${unresolved} with unresolved support)` : ""}`);
    } else {
      lines.push(`${prefix}${apron.size} cols with no observed supporting surface`);
    }
  }

  if (spanX * spanZ <= 1024) {
    lines.push(`Top-surface heightmap (rows z=${min.z}..${max.z}, cols x=${min.x}..${max.x}; y:mat, pit<lowest observed empty y, ~ if support unresolved, ? if unobserved):`);
    for (let z = min.z; z <= max.z; z += 1) {
      const row: string[] = [];
      for (let x = min.x; x <= max.x; x += 1) {
        const key = `${x},${z}`;
        const surface = surfaces.get(key);
        if (!surface) row.push(footprint.has(key) ? "~" : "?");
        else row.push(surface.kind === "solid" ? `${surface.y}:${surface.mat.slice(0, 4)}` : `pit<${surface.y}`);
      }
      lines.push(`  z=${z}: ${row.join(" ")}`);
    }
  }
  return lines.join("\n");
}

/**
 * Strictly validates an untrusted persisted blueprint record at the storage
 * boundary so corrupt files fail closed rather than silently overwriting data.
 */
export function parseSpatialBlueprintRecord(
  raw: unknown,
  label = "blueprint"
): SpatialBlueprintRecord {
  try {
    if (!isRecord(raw)) {
      throw new Error(`${label} must be an object`);
    }
    const blueprintId = readNonEmptyString(
      raw.blueprintId,
      `${label}.blueprintId`,
      80
    );
    const title = readNonEmptyString(raw.title, `${label}.title`, 160);
    const note =
      raw.note === undefined
        ? undefined
        : readNonEmptyString(raw.note, `${label}.note`, 500);
    const status =
      raw.status === undefined
        ? undefined
        : typeof raw.status === "string" && VALID_LIFECYCLE_STATUSES.has(raw.status)
          ? (raw.status as SpatialBlueprintLifecycleStatus)
          : (() => {
              throw new Error(`${label}.status is invalid`);
            })();
    const statusReason =
      raw.statusReason === undefined
        ? undefined
        : readNonEmptyString(raw.statusReason, `${label}.statusReason`, 300);
    if (
      typeof raw.revision !== "number" ||
      !Number.isInteger(raw.revision) ||
      raw.revision < 1
    ) {
      throw new Error(`${label}.revision must be a positive integer`);
    }
    if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
      throw new Error(`${label}.updatedAt must be a finite timestamp`);
    }
    const cells = readBlueprintCells(raw.cells, MAX_LARGE_BLUEPRINT_CELLS);
    const validKeys = new Set(cells.map((c) => cellKey(c.x, c.y, c.z)));
    const route =
      raw.route === undefined
        ? undefined
        : parseSpatialConstructionRoute(raw.route, validKeys, `${label}.route`);
    const derived = buildBlueprintMetadata(cells);
    return {
      blueprintId,
      revision: raw.revision,
      title,
      ...(note === undefined ? {} : { note }),
      ...(status === undefined ? {} : { status }),
      ...(statusReason === undefined ? {} : { statusReason }),
      bounds: derived.bounds,
      cells,
      solidCount: derived.solidCount,
      emptyCount: derived.emptyCount,
      countsByExpect: derived.countsByExpect,
      ...(route === undefined ? {} : { route }),
      updatedAt: raw.updatedAt,
    };
  } catch (error) {
    // Never propagate BlueprintInputError from storage parsing so corrupt
    // persisted records are not misclassified as caller invalid_arguments.
    if (error instanceof BlueprintInputError) {
      throw new Error(error.message);
    }
    throw error;
  }
}

interface ParsedObservedCell extends SpatialCellCoord {
  readonly status: string;
  readonly actual: string | null;
  readonly empty: boolean;
}

function readObservedCells(
  value: unknown,
  emptyLabels: ReadonlySet<string>
): Map<string, ParsedObservedCell> {
  if (!Array.isArray(value)) {
    throw new BlueprintInputError("observed must be an array");
  }
  if (value.length > MAX_OBSERVED_CELLS) {
    throw new BlueprintInputError(
      `observed must not exceed ${MAX_OBSERVED_CELLS} entries`
    );
  }
  const map = new Map<string, ParsedObservedCell>();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isRecord(entry)) {
      throw new BlueprintInputError(`observed[${index}] must be an object`);
    }
    // Support either flat `{ x, y, z, actual|label|block }` or `{ position: { x, y, z }, actual|label|block }`.
    const coord =
      entry.position !== undefined
        ? readIntegerCoord(entry.position, `observed[${index}].position`)
        : readIntegerCoord(entry, `observed[${index}]`);
    const status =
      typeof entry.status === "string" && entry.status.trim().length > 0
        ? entry.status.trim()
        : "observed";
    const rawActual =
      entry.actual !== undefined
        ? entry.actual
        : entry.label !== undefined
          ? entry.label
          : entry.block;
    let actual: string | null = null;
    if (rawActual === null || rawActual === undefined) {
      actual = null;
    } else if (typeof rawActual === "string") {
      actual = rawActual.trim().length === 0 ? null : rawActual.trim();
    } else {
      throw new BlueprintInputError(
        `observed[${index}].actual must be a string or null`
      );
    }
    const empty =
      entry.empty === true ||
      (actual !== null && emptyLabels.has(actual));
    const key = cellKey(coord.x, coord.y, coord.z);
    const existing = map.get(key);
    // When concatenating overlapping observation windows from multiple vantages,
    // never let a non-observed (occluded/not_loaded) entry overwrite a direct observation.
    if (existing !== undefined && existing.status === "observed" && status !== "observed") {
      continue;
    }
    map.set(key, {
      x: coord.x,
      y: coord.y,
      z: coord.z,
      status,
      actual,
      empty,
    });
  }
  return map;
}

function readOptionalReachLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0.5 ||
    value > 64
  ) {
    throw new BlueprintInputError("reachLimit must be a number between 0.5 and 64");
  }
  return value;
}

function readOptionalMaxItems(value: unknown): number {
  if (value === undefined) return DEFAULT_MAX_RECONCILE_ITEMS;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_RECONCILE_ITEMS
  ) {
    throw new BlueprintInputError(
      `maxItems must be an integer between 1 and ${MAX_RECONCILE_ITEMS}`
    );
  }
  return value;
}

function summarizeBlueprint(record: SpatialBlueprintRecord): Record<string, unknown> {
  return {
    blueprintId: record.blueprintId,
    revision: record.revision,
    status: record.status ?? "planned",
    ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
    title: record.title,
    ...(record.note === undefined ? {} : { note: record.note }),
    bounds: record.bounds,
    totalCells: record.cells.length,
    solidCount: record.solidCount,
    emptyCount: record.emptyCount,
    countsByExpect: record.countsByExpect,
    ...(record.route === undefined
      ? {}
      : {
          routePhases: record.route.phases.map((phase) => ({
            phaseId: phase.phaseId,
            title: phase.title,
            cellCount: phase.cells.length,
            ...(phase.dependsOn === undefined || phase.dependsOn.length === 0
              ? {}
              : { dependsOn: phase.dependsOn }),
            ...(phase.suggestedVantage === undefined
              ? {}
              : { suggestedVantage: phase.suggestedVantage }),
          })),
          ...(record.route.prerequisites === undefined
            ? {}
            : { prerequisites: record.route.prerequisites }),
          ...(record.route.warnings === undefined
            ? {}
            : { warnings: record.route.warnings }),
        }),
    updatedAt: record.updatedAt,
  };
}

function computeDistance(
  actor: SpatialCellCoord,
  cell: SpatialCellCoord
): number {
  const dx = cell.x + 0.5 - actor.x;
  const dy = cell.y + 0.5 - actor.y;
  const dz = cell.z + 0.5 - actor.z;
  return Math.round(Math.hypot(dx, dy, dz) * 100) / 100;
}

function expandShapeToCells(raw: unknown): readonly SpatialBlueprintCell[] {
  if (!isRecord(raw)) {
    throw new BlueprintInputError("shape must be an object");
  }
  const kind = raw.kind;
  const material = readNonEmptyString(raw.material, "shape.material", 80);
  if (material === "empty") {
    throw new BlueprintInputError("shape.material must be a solid material label, not \"empty\"");
  }
  if (kind === "hollow_frame") {
    const origin = readIntegerCoord(raw.origin, "shape.origin");
    const plane = raw.plane;
    if (plane !== "xy" && plane !== "zy" && plane !== "xz") {
      throw new BlueprintInputError("shape.plane must be one of \"xy\", \"zy\", \"xz\"");
    }
    const interiorWidth = raw.interiorWidth;
    const interiorHeight = raw.interiorHeight;
    if (
      typeof interiorWidth !== "number" ||
      !Number.isInteger(interiorWidth) ||
      interiorWidth < 1 ||
      interiorWidth > 21
    ) {
      throw new BlueprintInputError("shape.interiorWidth must be an integer between 1 and 21");
    }
    if (
      typeof interiorHeight !== "number" ||
      !Number.isInteger(interiorHeight) ||
      interiorHeight < 1 ||
      interiorHeight > 21
    ) {
      throw new BlueprintInputError("shape.interiorHeight must be an integer between 1 and 21");
    }
    const omitCorners = raw.omitCorners === true;
    const includeInteriorEmpty = raw.includeInteriorEmpty !== false;
    const outerW = interiorWidth + 2;
    const outerH = interiorHeight + 2;
    const cells: SpatialBlueprintCell[] = [];
    for (let u = 0; u < outerW; u += 1) {
      for (let v = 0; v < outerH; v += 1) {
        const onU = u === 0 || u === outerW - 1;
        const onV = v === 0 || v === outerH - 1;
        const isCorner = onU && onV;
        if (isCorner && omitCorners) {
          continue;
        }
        const isBorder = onU || onV;
        if (!isBorder && !includeInteriorEmpty) {
          continue;
        }
        const coord: SpatialCellCoord =
          plane === "xy"
            ? { x: origin.x + u, y: origin.y + v, z: origin.z }
            : plane === "zy"
              ? { x: origin.x, y: origin.y + v, z: origin.z + u }
              : { x: origin.x + u, y: origin.y, z: origin.z + v };
        cells.push({
          ...coord,
          expect: isBorder ? material : "empty",
        });
      }
    }
    if (cells.length > MAX_BLUEPRINT_CELLS) {
      throw new BlueprintInputError(
        `shape expands to ${cells.length} cells, exceeding max ${MAX_BLUEPRINT_CELLS}`
      );
    }
    return cells;
  }
  if (kind === "box") {
    const min = readIntegerCoord(raw.min, "shape.min");
    const max = readIntegerCoord(raw.max, "shape.max");
    if (min.x > max.x || min.y > max.y || min.z > max.z) {
      throw new BlueprintInputError("shape.min must be <= shape.max on every axis");
    }
    const volume =
      (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
    if (volume > MAX_BLUEPRINT_CELLS) {
      throw new BlueprintInputError(
        `shape box volume ${volume} exceeds max ${MAX_BLUEPRINT_CELLS}`
      );
    }
    const hollow = raw.hollow === true;
    const includeInteriorEmpty = raw.includeInteriorEmpty !== false;
    const cells: SpatialBlueprintCell[] = [];
    for (let x = min.x; x <= max.x; x += 1) {
      for (let y = min.y; y <= max.y; y += 1) {
        for (let z = min.z; z <= max.z; z += 1) {
          const onShell =
            x === min.x ||
            x === max.x ||
            y === min.y ||
            y === max.y ||
            z === min.z ||
            z === max.z;
          if (hollow && !onShell) {
            if (includeInteriorEmpty) {
              cells.push({ x, y, z, expect: "empty" });
            }
            continue;
          }
          cells.push({ x, y, z, expect: material });
        }
      }
    }
    return cells;
  }
  throw new BlueprintInputError("shape.kind must be \"hollow_frame\" or \"box\"");
}

function readObservedRegion(
  value: unknown,
  emptyLabels: ReadonlySet<string>
): Map<string, ParsedObservedCell> {
  if (!isRecord(value)) {
    throw new BlueprintInputError("observedRegion must be an object");
  }
  const min = readIntegerCoord(value.min, "observedRegion.min");
  const max = readIntegerCoord(value.max, "observedRegion.max");
  if (min.x > max.x || min.y > max.y || min.z > max.z) {
    throw new BlueprintInputError(
      "observedRegion.min must be <= observedRegion.max on every axis"
    );
  }
  const volume =
    (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
  if (volume > MAX_OBSERVED_CELLS) {
    throw new BlueprintInputError(
      `observedRegion volume ${volume} exceeds max ${MAX_OBSERVED_CELLS}`
    );
  }
  const map = new Map<string, ParsedObservedCell>();
  for (let x = min.x; x <= max.x; x += 1) {
    for (let y = min.y; y <= max.y; y += 1) {
      for (let z = min.z; z <= max.z; z += 1) {
        map.set(cellKey(x, y, z), {
          x,
          y,
          z,
          status: "observed",
          actual: null,
          empty: true,
        });
      }
    }
  }
  if (value.occludedCells !== undefined) {
    if (!Array.isArray(value.occludedCells)) {
      throw new BlueprintInputError("observedRegion.occludedCells must be an array");
    }
    if (value.occludedCells.length > MAX_OBSERVED_CELLS) {
      throw new BlueprintInputError(
        `observedRegion.occludedCells length ${value.occludedCells.length} exceeds max ${MAX_OBSERVED_CELLS}`
      );
    }
    for (let i = 0; i < value.occludedCells.length; i += 1) {
      const coord = readIntegerCoord(
        value.occludedCells[i],
        `observedRegion.occludedCells[${i}]`
      );
      map.set(cellKey(coord.x, coord.y, coord.z), {
        ...coord,
        status: "occluded",
        actual: null,
        empty: false,
      });
    }
  }
  if (value.solidCells !== undefined) {
    const solids = readObservedCells(value.solidCells, emptyLabels);
    for (const [key, entry] of solids.entries()) {
      map.set(key, entry);
    }
  }
  return map;
}

// The dispatcher validates its JSON Schema subset inline. The model can share
// named coordinate/observation types and read a single type for related fields.
function planParameters(compact: boolean): Record<string, unknown> {
  type Schema = Record<string, unknown>;
  const integer = { type: "integer" };
  const number = { type: "number" };
  const string = { type: "string" };
  const boolean = { type: "boolean" };
  const array = (items: Schema) => ({ type: "array", items });
  const strings = array(string);
  const reference = (pointer: string, schema: Schema) => compact ? { $ref: pointer } : schema;
  const stringList = reference("#/$defs/strings", strings);
  const object = (fields: Record<string, Schema>, required: string[], open = false) => {
    const properties: Record<string, Schema> = {};
    const patternProperties: Record<string, Schema> = {};
    for (const [names, schema] of Object.entries(fields)) {
      if (compact && names.includes("|")) {
        patternProperties[`^(${names})$`] = schema;
      } else {
        for (const name of names.split("|")) properties[name] = schema;
      }
    }
    const grouped = Object.keys(patternProperties).length > 0;
    return {
      type: "object",
      properties,
      ...(grouped ? { patternProperties } : {}),
      ...(required.length ? { required } : {}),
      ...(open || compact ? {} : { additionalProperties: false }),
    };
  };
  const point = (type: Schema) => object({ x: type, y: type, z: type }, ["x", "y", "z"]);
  const cell = point(integer);
  const xyz = reference("#/$defs/xyz", cell);
  const position = point(number);
  const observed = array(object({
    "x|y|z": integer,
    position: xyz,
    "actual|label|block": { type: ["string", "null"] },
    empty: boolean,
    status: compact ? string : { type: "string", maxLength: 40 },
  }, [], true));
  const shape = object({
    kind: { type: "string", enum: ["hollow_frame", "box"] },
    material: string,
    "origin|min|max": xyz,
    plane: { type: "string", enum: ["xy", "zy", "xz"] },
    "interiorWidth|interiorHeight": integer,
    "omitCorners|includeInteriorEmpty|hollow": boolean,
  }, ["kind", "material"]);
  const parameters = object({
    operation: {
      type: "string",
      enum: ["define", "reconcile", "next_batch", "get_phase", "get", "list", "delete", "pause", "resume", "abandon"],
    },
    blueprintId: string,
    phaseId: string,
    sliceY: integer,
    offset: integer,
    limit: integer,
    maxCells: integer,
    title: string,
    note: string,
    reason: string,
    route: object({
      phases: array(object({
        "phaseId|title|goal|note": string,
        dependsOn: stringList,
        cells: compact ? array(xyz) : { ...array(xyz), minItems: 1, maxItems: MAX_BLUEPRINT_CELLS },
        suggestedVantage: xyz,
      }, ["phaseId", "title", "cells"])),
      prerequisites: stringList,
      warnings: stringList,
    }, ["phases"]),
    // P0 ignores patternProperties. Defer the closed shape's field checks
    // to the expanded schema used by the dispatcher's validateArguments hook.
    shape: compact ? { allOf: [shape] } : shape,
    cells: array(object({ "x|y|z": integer, expect: string }, ["x", "y", "z", "expect"])),
    observed,
    observedRegion: object({
      min: xyz,
      max: xyz,
      solidCells: reference("#/properties/observed", observed),
      occludedCells: array(xyz),
    }, ["min", "max"]),
    emptyLabels: stringList,
    actorPosition: position,
    actorEyePosition: reference("#/properties/actorPosition", position),
    reachLimit: number,
    maxItems: integer,
  }, ["operation"]);
  return compact ? { ...parameters, $defs: { xyz: cell, strings } } : parameters;
}

const BLUEPRINT_PLAN_PARAMETERS = planParameters(true);
const BLUEPRINT_DISPATCH_PARAMETERS = planParameters(false);

type OrthogonalFace = "up" | "down" | "east" | "west" | "south" | "north";

interface OrthogonalDirection {
  readonly face: OrthogonalFace;
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
}

/**
 * Vector from support cell to target cell: a support at (target - d) exposes
 * `face` toward target.
 */
const ORTHOGONAL_DIRECTIONS: readonly OrthogonalDirection[] = [
  { face: "up", dx: 0, dy: 1, dz: 0 },
  { face: "north", dx: 0, dy: 0, dz: -1 },
  { face: "south", dx: 0, dy: 0, dz: 1 },
  { face: "east", dx: 1, dy: 0, dz: 0 },
  { face: "west", dx: -1, dy: 0, dz: 0 },
  { face: "down", dx: 0, dy: -1, dz: 0 },
];

interface ObservedSupportFact {
  readonly support: SpatialCellCoord;
  readonly face: OrthogonalFace;
  readonly visibleFromEye?: boolean;
  readonly occludedBy?: SpatialCellCoord;
  readonly requiredEyeCondition?: string;
}

function supportFaceSamplePoint(
  support: SpatialCellCoord,
  face: OrthogonalFace
): SpatialCellCoord {
  const offset = 1e-3;
  if (face === "up") return { x: support.x + 0.5, y: support.y + 1 + offset, z: support.z + 0.5 };
  if (face === "down") return { x: support.x + 0.5, y: support.y - offset, z: support.z + 0.5 };
  if (face === "east") return { x: support.x + 1 + offset, y: support.y + 0.5, z: support.z + 0.5 };
  if (face === "west") return { x: support.x - offset, y: support.y + 0.5, z: support.z + 0.5 };
  if (face === "south") return { x: support.x + 0.5, y: support.y + 0.5, z: support.z + 1 + offset };
  return { x: support.x + 0.5, y: support.y + 0.5, z: support.z - offset };
}

function findFirstOccludingCell(
  eye: SpatialCellCoord,
  end: SpatialCellCoord,
  supportKey: string,
  targetKey: string,
  observedSolidKeys: ReadonlySet<string>
): SpatialCellCoord | undefined {
  let cx = Math.floor(eye.x);
  let cy = Math.floor(eye.y);
  let cz = Math.floor(eye.z);
  const endX = Math.floor(end.x);
  const endY = Math.floor(end.y);
  const endZ = Math.floor(end.z);
  const dx = end.x - eye.x;
  const dy = end.y - eye.y;
  const dz = end.z - eye.z;
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const tDeltaX = stepX === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dx);
  const tDeltaY = stepY === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dy);
  const tDeltaZ = stepZ === 0 ? Number.POSITIVE_INFINITY : Math.abs(1 / dz);
  let tMaxX =
    stepX > 0 ? (cx + 1 - eye.x) / dx : stepX < 0 ? (eye.x - cx) / -dx : Number.POSITIVE_INFINITY;
  let tMaxY =
    stepY > 0 ? (cy + 1 - eye.y) / dy : stepY < 0 ? (eye.y - cy) / -dy : Number.POSITIVE_INFINITY;
  let tMaxZ =
    stepZ > 0 ? (cz + 1 - eye.z) / dz : stepZ < 0 ? (eye.z - cz) / -dz : Number.POSITIVE_INFINITY;

  for (let steps = 0; steps < 64; steps += 1) {
    const key = cellKey(cx, cy, cz);
    if (key !== supportKey && key !== targetKey && observedSolidKeys.has(key)) {
      return { x: cx, y: cy, z: cz };
    }
    if (cx === endX && cy === endY && cz === endZ) {
      return undefined;
    }
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (!Number.isFinite(nextT) || nextT > 1 + 1e-6) {
      return undefined;
    }
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      cx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      cy += stepY;
      tMaxY += tDeltaY;
    } else {
      cz += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
  return undefined;
}

function expandBoundsForEye(
  bounds: SpatialBlueprintBounds,
  args: Record<string, unknown>
): SpatialBlueprintBounds {
  if (args.actorEyePosition === undefined) {
    return bounds;
  }
  const eye = readFinitePoint(args.actorEyePosition, "actorEyePosition");
  const reach = readOptionalReachLimit(args.reachLimit) ?? 4.5;
  const maxPad = Math.min(12, Math.ceil(reach + 2));
  const expandMin = (lo: number, eyeCoord: number): number =>
    eyeCoord < lo - 1 ? Math.max(lo - maxPad, eyeCoord + 1) : lo;
  const expandMax = (hi: number, eyeCoord: number): number =>
    eyeCoord > hi + 1 ? Math.min(hi + maxPad, eyeCoord - 1) : hi;
  const eyeX = Math.floor(eye.x);
  const eyeY = Math.floor(eye.y);
  const eyeZ = Math.floor(eye.z);
  return {
    min: {
      x: expandMin(bounds.min.x, eyeX),
      y: expandMin(bounds.min.y, eyeY),
      z: expandMin(bounds.min.z, eyeZ),
    },
    max: {
      x: expandMax(bounds.max.x, eyeX),
      y: expandMax(bounds.max.y, eyeY),
      z: expandMax(bounds.max.z, eyeZ),
    },
  };
}

function evaluateSupportFaceVisibility(
  eye: SpatialCellCoord,
  support: SpatialCellCoord,
  face: OrthogonalFace,
  targetKey?: string,
  observedSolidKeys?: ReadonlySet<string>
): {
  readonly visible: boolean;
  readonly occludedBy?: SpatialCellCoord;
  readonly requiredEyeCondition?: string;
} {
  const epsilon = 1e-4;
  let halfSpaceOk = false;
  let requiredEyeCondition: string | undefined;
  if (face === "up") {
    const plane = support.y + 1;
    halfSpaceOk = eye.y > plane + epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.y > ${plane.toFixed(2)} (current ${eye.y.toFixed(2)})`;
  } else if (face === "down") {
    const plane = support.y;
    halfSpaceOk = eye.y < plane - epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.y < ${plane.toFixed(2)} (current ${eye.y.toFixed(2)})`;
  } else if (face === "east") {
    const plane = support.x + 1;
    halfSpaceOk = eye.x > plane + epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.x > ${plane.toFixed(2)} (current ${eye.x.toFixed(2)})`;
  } else if (face === "west") {
    const plane = support.x;
    halfSpaceOk = eye.x < plane - epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.x < ${plane.toFixed(2)} (current ${eye.x.toFixed(2)})`;
  } else if (face === "south") {
    const plane = support.z + 1;
    halfSpaceOk = eye.z > plane + epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.z > ${plane.toFixed(2)} (current ${eye.z.toFixed(2)})`;
  } else {
    const plane = support.z;
    halfSpaceOk = eye.z < plane - epsilon;
    if (!halfSpaceOk) requiredEyeCondition = `eye.z < ${plane.toFixed(2)} (current ${eye.z.toFixed(2)})`;
  }
  if (!halfSpaceOk) {
    return {
      visible: false,
      ...(requiredEyeCondition === undefined ? {} : { requiredEyeCondition }),
    };
  }
  if (observedSolidKeys !== undefined && targetKey !== undefined) {
    const occluder = findFirstOccludingCell(
      eye,
      supportFaceSamplePoint(support, face),
      cellKey(support.x, support.y, support.z),
      targetKey,
      observedSolidKeys
    );
    if (occluder !== undefined) {
      return {
        visible: false,
        occludedBy: occluder,
        requiredEyeCondition: `clear line of sight to support (${support.x},${support.y},${support.z}) face ${face} (blocked by observed solid at (${occluder.x},${occluder.y},${occluder.z}))`,
      };
    }
  }
  return { visible: true };
}

function computeSolidComponents(
  solidMap: ReadonlyMap<string, SpatialBlueprintCell>
): { readonly componentByKey: Map<string, number>; readonly componentCount: number } {
  const componentByKey = new Map<string, number>();
  let componentCount = 0;
  for (const [startKey, startCell] of solidMap.entries()) {
    if (componentByKey.has(startKey)) continue;
    const compId = componentCount;
    componentCount += 1;
    const queue: SpatialBlueprintCell[] = [startCell];
    componentByKey.set(startKey, compId);
    for (let head = 0; head < queue.length; head += 1) {
      const curr = queue[head]!;
      for (const dir of ORTHOGONAL_DIRECTIONS) {
        const nk = cellKey(curr.x + dir.dx, curr.y + dir.dy, curr.z + dir.dz);
        if (componentByKey.has(nk)) continue;
        const neighbor = solidMap.get(nk);
        if (neighbor === undefined) continue;
        componentByKey.set(nk, compId);
        queue.push(neighbor);
      }
    }
  }
  return { componentByKey, componentCount };
}

export function reconcileBlueprintData(
  record: SpatialBlueprintRecord,
  args: Record<string, unknown>,
  autoObserved?: readonly SpatialBlueprintObservedCell[]
) {
  return reconcileBlueprint(record, args, autoObserved).data;
}

function reconcileBlueprint(
  record: SpatialBlueprintRecord,
  args: Record<string, unknown>,
  autoObserved?: readonly SpatialBlueprintObservedCell[],
  wholeBlueprint = record
) {
  const emptyLabels = new Set<string>(["empty"]);
  if (args.emptyLabels !== undefined) {
    if (!Array.isArray(args.emptyLabels) || args.emptyLabels.length > 16) {
      throw new BlueprintInputError(
        "emptyLabels must be an array of at most 16 strings"
      );
    }
    for (let i = 0; i < args.emptyLabels.length; i += 1) {
      emptyLabels.add(
        readNonEmptyString(args.emptyLabels[i], `emptyLabels[${i}]`, 80)
      );
    }
  }
  const observedMap =
    args.observedRegion !== undefined
      ? (() => {
          const regionMap = readObservedRegion(args.observedRegion, emptyLabels);
          if (args.observed !== undefined) {
            const extra = readObservedCells(args.observed, emptyLabels);
            for (const [key, entry] of extra.entries()) {
              const existing = regionMap.get(key);
              if (
                existing !== undefined &&
                existing.status === "observed" &&
                entry.status !== "observed"
              ) {
                continue;
              }
              regionMap.set(key, entry);
            }
          }
          return regionMap;
        })()
      : args.observed !== undefined
        ? readObservedCells(args.observed, emptyLabels)
        : autoObserved !== undefined
          ? (() => {
              const map = new Map<string, ParsedObservedCell>();
              for (const entry of autoObserved) {
                const empty =
                  entry.empty ||
                  (entry.actual !== null && emptyLabels.has(entry.actual));
                const key = cellKey(entry.x, entry.y, entry.z);
                const existing = map.get(key);
                if (
                  existing !== undefined &&
                  existing.status === "observed" &&
                  entry.status !== "observed"
                ) {
                  continue;
                }
                map.set(key, {
                  x: entry.x,
                  y: entry.y,
                  z: entry.z,
                  status: entry.status,
                  actual: entry.actual,
                  empty,
                });
              }
              return map;
            })()
          : readObservedCells(args.observed, emptyLabels);
  const actorPosition =
    args.actorPosition === undefined
      ? undefined
      : readFinitePoint(args.actorPosition, "actorPosition");
  const actorEyePosition =
    args.actorEyePosition === undefined
      ? undefined
      : readFinitePoint(args.actorEyePosition, "actorEyePosition");
  const distanceOrigin = actorPosition ?? actorEyePosition;
  const reachLimit = readOptionalReachLimit(args.reachLimit);
  const maxItems = readOptionalMaxItems(args.maxItems);

  const observedSolidKeys = new Set<string>();
  for (const [key, obs] of observedMap.entries()) {
    if (obs.status === "observed" && !obs.empty && obs.actual !== null) {
      observedSolidKeys.add(key);
    }
  }
  const solidTargetMap = new Map<string, SpatialBlueprintCell>();
  const requiredEmptyKeys = new Set<string>();
  for (const cell of record.cells) {
    const key = cellKey(cell.x, cell.y, cell.z);
    if (cell.expect === "empty") {
      requiredEmptyKeys.add(key);
    } else {
      solidTargetMap.set(key, cell);
    }
  }

  // BFS build-wave connectivity from already-observed solid cells through the
  // 6-neighbor graph of solid blueprint targets.
  const buildWaveByKey = new Map<string, number>();
  const bfsQueue: SpatialBlueprintCell[] = [];
  for (const [key, cell] of solidTargetMap.entries()) {
    const obs = observedMap.get(key);
    if (
      obs !== undefined &&
      obs.status === "observed" &&
      !obs.empty &&
      obs.actual !== null
    ) {
      buildWaveByKey.set(key, 0);
      bfsQueue.push(cell);
      continue;
    }
    const touchesObservedSolid = ORTHOGONAL_DIRECTIONS.some((dir) =>
      observedSolidKeys.has(
        cellKey(cell.x - dir.dx, cell.y - dir.dy, cell.z - dir.dz)
      )
    );
    if (touchesObservedSolid) {
      buildWaveByKey.set(key, 1);
      bfsQueue.push(cell);
    }
  }
  for (let head = 0; head < bfsQueue.length; head += 1) {
    const current = bfsQueue[head]!;
    const currentWave = buildWaveByKey.get(
      cellKey(current.x, current.y, current.z)
    )!;
    for (const dir of ORTHOGONAL_DIRECTIONS) {
      const nextKey = cellKey(
        current.x + dir.dx,
        current.y + dir.dy,
        current.z + dir.dz
      );
      if (buildWaveByKey.has(nextKey)) continue;
      const nextCell = solidTargetMap.get(nextKey);
      if (nextCell === undefined) continue;
      buildWaveByKey.set(nextKey, currentWave + 1);
      bfsQueue.push(nextCell);
    }
  }

  // Connected-component IDs across all solid blueprint targets so temporary
  // bridge/corner cells connecting separate components can be surfaced.
  const { componentByKey } = computeSolidComponents(solidTargetMap);

  let matchedCount = 0;
  const materials = new Map<string, SpatialMaterialProgress>();
  const scoped = record.cells.length < wholeBlueprint.cells.length;
  const observedCellStatuses: Record<string, ObservedCellStatus> = {};
  const overall = { matched: 0, missing: 0, misplaced: 0, unobserved: 0 };
  const missing: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expect: string;
    readonly actual: string;
    readonly distance?: number;
    readonly withinReach?: boolean;
    readonly buildWave?: number;
    readonly needsTemporarySupport?: boolean;
    readonly observedSupports?: readonly ObservedSupportFact[];
  }> = [];
  const misplaced: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expect: string;
    readonly actual: string;
    readonly reason: "occupied_required_empty" | "wrong_material";
    readonly distance?: number;
    readonly withinReach?: boolean;
  }> = [];
  const unobserved: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expect: string;
    readonly status: string;
  }> = [];

  for (const target of wholeBlueprint.cells) {
    const key = cellKey(target.x, target.y, target.z);
    const obs = observedMap.get(key);
    const outsideScope = scoped && !solidTargetMap.has(key) && !requiredEmptyKeys.has(key);
    let status: ObservedCellStatus | "unobserved" = "unobserved";
    if (obs === undefined && outsideScope) {
      status = wholeBlueprint.progress?.observedCellStatuses?.[key] ?? "unobserved";
    } else if (obs?.status === "observed" && (obs.empty || obs.actual !== null)) {
      const matches = target.expect === "empty" ? obs.empty : !obs.empty && obs.actual === target.expect;
      status = matches ? "matched" : obs.empty ? "missing" : "misplaced";
    }
    overall[status] += 1;
    if (status !== "unobserved") observedCellStatuses[key] = status;
    if (target.expect !== "empty") {
      const prior = materials.get(target.expect);
      const total = (prior?.total ?? 0) + 1;
      const matched = (prior?.matched ?? 0) + Number(status === "matched");
      materials.set(target.expect, { total, matched, remaining: total - matched });
    }
    if (outsideScope) continue;
    if (status === "unobserved" || obs === undefined) {
      unobserved.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: target.expect,
        status: obs?.status ?? "not_provided",
      });
      continue;
    }
    if (status === "matched") {
      matchedCount += 1;
      continue;
    }
    const dist =
      distanceOrigin === undefined
        ? undefined
        : computeDistance(distanceOrigin, target);
    const withinReach =
      dist !== undefined && reachLimit !== undefined
        ? dist <= reachLimit
        : undefined;

    if (target.expect === "empty") {
      misplaced.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: "empty",
        actual: obs.actual ?? "unknown",
        reason: "occupied_required_empty",
        ...(dist === undefined ? {} : { distance: dist }),
        ...(withinReach === undefined ? {} : { withinReach }),
      });
    } else if (status === "missing") {
      const observedSupports: ObservedSupportFact[] = [];
      for (const dir of ORTHOGONAL_DIRECTIONS) {
        const support: SpatialCellCoord = {
          x: target.x - dir.dx,
          y: target.y - dir.dy,
          z: target.z - dir.dz,
        };
        if (!observedSolidKeys.has(cellKey(support.x, support.y, support.z))) {
          continue;
        }
        if (actorEyePosition === undefined) {
          observedSupports.push({ support, face: dir.face });
        } else {
          const vis = evaluateSupportFaceVisibility(
            actorEyePosition,
            support,
            dir.face,
            key,
            observedSolidKeys
          );
          observedSupports.push({
            support,
            face: dir.face,
            visibleFromEye: vis.visible,
            ...(vis.occludedBy === undefined ? {} : { occludedBy: vis.occludedBy }),
            ...(vis.requiredEyeCondition === undefined
              ? {}
              : { requiredEyeCondition: vis.requiredEyeCondition }),
          });
        }
      }
      const wave = buildWaveByKey.get(key);
      missing.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: target.expect,
        actual: obs.actual ?? "empty",
        ...(dist === undefined ? {} : { distance: dist }),
        ...(withinReach === undefined ? {} : { withinReach }),
        ...(wave === undefined ? { needsTemporarySupport: true } : { buildWave: wave }),
        ...(observedSupports.length === 0 ? {} : { observedSupports }),
      });
    } else {
      misplaced.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: target.expect,
        actual: obs.actual ?? "unknown",
        reason: "wrong_material",
        ...(dist === undefined ? {} : { distance: dist }),
        ...(withinReach === undefined ? {} : { withinReach }),
      });
    }
  }

  // Order missing cells bottom-up (y ascending), then nearest to actor.
  missing.sort((left, right) => {
    if (left.y !== right.y) return left.y - right.y;
    if (
      left.distance !== undefined &&
      right.distance !== undefined &&
      left.distance !== right.distance
    ) {
      return left.distance - right.distance;
    }
    if (left.x !== right.x) return left.x - right.x;
    return left.z - right.z;
  });
  misplaced.sort((left, right) => {
    if (left.y !== right.y) return left.y - right.y;
    if (left.x !== right.x) return left.x - right.x;
    return left.z - right.z;
  });

  // Partition missing cells into actionable factual geometry buckets.
  const readyNow: Array<Record<string, unknown>> = [];
  const needsVantage: Array<Record<string, unknown>> = [];
  const waitingOnBlueprint: Array<Record<string, unknown>> = [];
  const disconnectedMissing: typeof missing = [];

  for (const item of missing) {
    const supports = item.observedSupports ?? [];
    if (supports.length > 0) {
      const visibleSupport =
        actorEyePosition === undefined
          ? supports[0]
          : supports.find((entry) => entry.visibleFromEye === true);
      const reachOk = item.withinReach !== false;
      if (visibleSupport !== undefined && reachOk) {
        readyNow.push({
          x: item.x,
          y: item.y,
          z: item.z,
          expect: item.expect,
          support: visibleSupport.support,
          face: visibleSupport.face,
          ...(item.distance === undefined ? {} : { distance: item.distance }),
        });
      } else {
        const requiredEyeConditions = supports
          .map((entry) => entry.requiredEyeCondition)
          .filter((entry): entry is string => entry !== undefined);
        needsVantage.push({
          x: item.x,
          y: item.y,
          z: item.z,
          expect: item.expect,
          ...(item.distance === undefined ? {} : { distance: item.distance }),
          ...(item.withinReach === false && reachLimit !== undefined
            ? { outOfReach: true, reachLimit }
            : {}),
          ...(requiredEyeConditions.length === 0
            ? {}
            : { requiredEyeConditions }),
        });
      }
    } else if (item.buildWave !== undefined) {
      waitingOnBlueprint.push({
        x: item.x,
        y: item.y,
        z: item.z,
        expect: item.expect,
        buildWave: item.buildWave,
      });
    } else {
      disconnectedMissing.push(item);
    }
  }
  waitingOnBlueprint.sort((a, b) => {
    const wa = Number(a.buildWave ?? 0);
    const wb = Number(b.buildWave ?? 0);
    if (wa !== wb) return wa - wb;
    const ya = Number(a.y ?? 0);
    const yb = Number(b.y ?? 0);
    if (ya !== yb) return ya - yb;
    const xa = Number(a.x ?? 0);
    const xb = Number(b.x ?? 0);
    if (xa !== xb) return xa - xb;
    return Number(a.z ?? 0) - Number(b.z ?? 0);
  });

  // Compute non-required-empty bridge/corner cells that connect disconnected
  // blueprint components to observed solids or to another blueprint component.
  const tempCandidateMap = new Map<
    string,
    {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly bridgesToObservedSolid: boolean;
      readonly connectedTargets: SpatialCellCoord[];
      readonly componentSet: Set<number>;
    }
  >();
  for (const target of disconnectedMissing) {
    for (const dir of ORTHOGONAL_DIRECTIONS) {
      const cx = target.x - dir.dx;
      const cy = target.y - dir.dy;
      const cz = target.z - dir.dz;
      const cKey = cellKey(cx, cy, cz);
      if (
        observedSolidKeys.has(cKey) ||
        solidTargetMap.has(cKey) ||
        requiredEmptyKeys.has(cKey)
      ) {
        continue;
      }
      let bridgesToObservedSolid = false;
      const componentSet = new Set<number>();
      for (const nDir of ORTHOGONAL_DIRECTIONS) {
        const nk = cellKey(cx + nDir.dx, cy + nDir.dy, cz + nDir.dz);
        if (observedSolidKeys.has(nk)) {
          bridgesToObservedSolid = true;
        }
        const compId = componentByKey.get(nk);
        if (compId !== undefined) {
          componentSet.add(compId);
        }
      }
      if (!bridgesToObservedSolid && componentSet.size < 2) {
        continue;
      }
      const existing = tempCandidateMap.get(cKey);
      if (existing === undefined) {
        tempCandidateMap.set(cKey, {
          x: cx,
          y: cy,
          z: cz,
          bridgesToObservedSolid,
          connectedTargets: [{ x: target.x, y: target.y, z: target.z }],
          componentSet,
        });
      } else if (
        !existing.connectedTargets.some(
          (pt) => pt.x === target.x && pt.y === target.y && pt.z === target.z
        )
      ) {
        existing.connectedTargets.push({
          x: target.x,
          y: target.y,
          z: target.z,
        });
      }
    }
  }
  const temporarySupportCandidates = [...tempCandidateMap.values()]
    .sort((a, b) => {
      if (a.bridgesToObservedSolid !== b.bridgesToObservedSolid) {
        return a.bridgesToObservedSolid ? -1 : 1;
      }
      if (a.y !== b.y) return a.y - b.y;
      if (a.x !== b.x) return a.x - b.x;
      return a.z - b.z;
    })
    .slice(0, 12)
    .map((entry) => ({
      x: entry.x,
      y: entry.y,
      z: entry.z,
      bridgesToObservedSolid: entry.bridgesToObservedSolid,
      enablesTargets: entry.connectedTargets.slice(0, 4),
    }));

  // Group remaining solid targets, required-empty interior cells, and
  // temporary-support bridge candidates by elevation layer (ascending Y) with
  // exact upward-face eye-height threshold (`eye.y > y`).
  const layerMap = new Map<
    number,
    {
      readonly targets: SpatialCellCoord[];
      readonly requiredEmpty: SpatialCellCoord[];
      readonly temporarySupports: SpatialCellCoord[];
    }
  >();
  const ensureLayer = (y: number) => {
    let layer = layerMap.get(y);
    if (layer === undefined) {
      layer = { targets: [], requiredEmpty: [], temporarySupports: [] };
      layerMap.set(y, layer);
    }
    return layer;
  };
  for (const item of missing) {
    ensureLayer(item.y).targets.push({ x: item.x, y: item.y, z: item.z });
  }
  for (const cell of record.cells) {
    if (cell.expect === "empty") {
      ensureLayer(cell.y).requiredEmpty.push({ x: cell.x, y: cell.y, z: cell.z });
    }
  }
  for (const cand of temporarySupportCandidates) {
    ensureLayer(cand.y).temporarySupports.push({
      x: cand.x,
      y: cand.y,
      z: cand.z,
    });
  }
  const layerGuide = [...layerMap.entries()]
    .sort(([ya], [yb]) => ya - yb)
    .map(([y, layer]) => ({
      y,
      minEyeYForUpFace: y,
      ...(actorEyePosition === undefined
        ? {}
        : { upFaceVisibleFromCurrentEye: actorEyePosition.y > y + 1e-4 }),
      targets: layer.targets,
      ...(layer.requiredEmpty.length === 0
        ? {}
        : { requiredEmptyCells: layer.requiredEmpty }),
      ...(layer.temporarySupports.length === 0
        ? {}
        : { temporarySupportCells: layer.temporarySupports }),
    }));

  const complete =
    missing.length === 0 &&
    misplaced.length === 0 &&
    unobserved.length === 0;

  // Live per-phase progress computed strictly from current world observations
  // so an interrupted/paused build resumes cleanly from ground truth.
  let phaseProgress:
    | Array<
        SpatialPhaseProgressSnapshot & {
          readonly dependsOn?: readonly string[];
          readonly suggestedVantage?: SpatialCellCoord;
          readonly note?: string;
        }
      >
    | undefined;
  let resumePhase:
    | {
        readonly phaseId: string;
        readonly title: string;
        readonly status: SpatialPhaseProgressSnapshot["status"];
        readonly goal?: string;
        readonly suggestedVantage?: SpatialCellCoord;
        readonly note?: string;
        readonly remainingCount: number;
        readonly remainingCells: readonly Record<string, unknown>[];
      }
    | undefined;
  if (record.route !== undefined && record.route.phases.length > 0) {
    const missingByKey = new Map(missing.map((m) => [cellKey(m.x, m.y, m.z), m]));
    const misplacedByKey = new Map(misplaced.map((m) => [cellKey(m.x, m.y, m.z), m]));
    const completedPhaseIds = new Set<string>();
    const rawProgress: Array<{
      readonly phase: SpatialConstructionPhase;
      readonly matched: number;
      readonly missingCount: number;
      readonly misplacedCount: number;
      readonly unobservedCount: number;
      readonly status: "completed" | "in_progress" | "pending" | "blocked_unobserved";
      readonly remainingCells: Array<Record<string, unknown>>;
    }> = [];
    for (const phase of record.route.phases) {
      const counts = { matched: 0, missing: 0, misplaced: 0, unobserved: 0 };
      const remaining: Array<Record<string, unknown>> = [];
      for (const coord of phase.cells) {
        const k = cellKey(coord.x, coord.y, coord.z);
        counts[observedCellStatuses[k] ?? "unobserved"] += 1;
        const miss = missingByKey.get(k);
        const misp = misplacedByKey.get(k);
        if (miss !== undefined) {
          remaining.push({ x: miss.x, y: miss.y, z: miss.z, expect: miss.expect, actual: miss.actual, action: "fill_or_place" });
        } else if (misp !== undefined) {
          remaining.push({ x: misp.x, y: misp.y, z: misp.z, expect: misp.expect, actual: misp.actual, action: misp.reason });
        }
      }
      const pStatus =
        counts.matched === phase.cells.length
          ? "completed"
          : counts.missing === 0 && counts.misplaced === 0
            ? "blocked_unobserved"
            : counts.matched > 0
              ? "in_progress"
              : "pending";
      if (pStatus === "completed") {
        completedPhaseIds.add(phase.phaseId);
      }
      rawProgress.push({
        phase,
        matched: counts.matched,
        missingCount: counts.missing,
        misplacedCount: counts.misplaced,
        unobservedCount: counts.unobserved,
        status: pStatus,
        remainingCells: remaining,
      });
    }
    phaseProgress = rawProgress.map((item) => ({
      phaseId: item.phase.phaseId,
      title: item.phase.title,
      status: item.status,
      total: item.phase.cells.length,
      matched: item.matched,
      missing: item.missingCount,
      misplaced: item.misplacedCount,
      unobserved: item.unobservedCount,
      ...(item.phase.dependsOn === undefined || item.phase.dependsOn.length === 0
        ? {}
        : { dependsOn: item.phase.dependsOn }),
      ...(item.phase.suggestedVantage === undefined
        ? {}
        : { suggestedVantage: item.phase.suggestedVantage }),
      ...(item.phase.note === undefined ? {} : { note: item.phase.note }),
    }));
    const nextCandidate =
      rawProgress.find(
        (item) =>
          item.status !== "completed" &&
          (item.phase.dependsOn ?? []).every((dep) => completedPhaseIds.has(dep))
      ) ?? rawProgress.find((item) => item.status !== "completed");
    if (nextCandidate !== undefined) {
      resumePhase = {
        phaseId: nextCandidate.phase.phaseId,
        title: nextCandidate.phase.title,
        status: nextCandidate.status,
        ...(nextCandidate.phase.goal === undefined ? {} : { goal: nextCandidate.phase.goal }),
        ...(nextCandidate.phase.suggestedVantage === undefined
          ? {}
          : { suggestedVantage: nextCandidate.phase.suggestedVantage }),
        ...(nextCandidate.phase.note === undefined ? {} : { note: nextCandidate.phase.note }),
        remainingCount:
          nextCandidate.missingCount +
          nextCandidate.misplacedCount +
          nextCandidate.unobservedCount,
        remainingCells: nextCandidate.remainingCells.slice(0, maxItems),
      };
    }
  }

  const data = {
    operation: "reconcile",
    blueprintId: record.blueprintId,
    revision: record.revision,
    status: record.status ?? "planned",
    ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
    title: record.title,
    bounds: record.bounds,
    complete,
    ...(complete
      ? {
          note: 'All blueprint cells matched; call blueprint__plan(operation:"delete") when done to clear it from the active runtime tail.',
        }
      : {}),
    counts: {
      total: record.cells.length,
      matched: matchedCount,
      missing: missing.length,
      misplaced: misplaced.length,
      unobserved: unobserved.length,
    },
    materialProgress: Object.fromEntries(materials),
    ...(phaseProgress === undefined ? {} : { phaseProgress }),
    ...(resumePhase === undefined ? {} : { resumePhase }),
    constructionAnalysis: {
      counts: {
        readyNow: readyNow.length,
        needsVantage: needsVantage.length,
        waitingOnBlueprint: waitingOnBlueprint.length,
        needsTemporarySupport: disconnectedMissing.length,
      },
      readyNow: readyNow.slice(0, maxItems),
      needsVantage: needsVantage.slice(0, maxItems),
      waitingOnBlueprint: waitingOnBlueprint.slice(0, maxItems),
      needsTemporarySupport: disconnectedMissing
        .slice(0, maxItems)
        .map(({ x, y, z, expect }) => ({ x, y, z, expect })),
      ...(temporarySupportCandidates.length === 0
        ? {}
        : { temporarySupportCandidates }),
      ...(layerGuide.length === 0 ? {} : { layerGuide }),
    },
    missing: missing.slice(0, maxItems),
    misplaced: misplaced.slice(0, maxItems),
    unobserved: unobserved.slice(0, maxItems),
    truncated:
      missing.length > maxItems ||
      misplaced.length > maxItems ||
      unobserved.length > maxItems,
  };
  return { data, observedCellStatuses, overall };
}

function lastMaterialProgress(record: SpatialBlueprintRecord): Readonly<Record<string, SpatialMaterialProgress>> {
  return record.progress?.materialProgress ?? Object.fromEntries(
    Object.entries(record.countsByExpect)
      .filter(([material]) => material !== "empty")
      .map(([material, total]) => [material, { total, matched: 0, remaining: total }])
  );
}

export function createBlueprintTools(
  options: BlueprintToolsOptions
): RegisteredTool[] {
  const maxResponseBytes = assertResponseLimit(
    options.maxResponseBytes ?? DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES
  );
  const clock = options.clock ?? Date.now;
  const boundSessionId = options.sessionId;

  const reconciliationProgress = (
    record: SpatialBlueprintRecord,
    { data, observedCellStatuses }: ReturnType<typeof reconcileBlueprint>
  ): SpatialBlueprintProgress => {
    const now = clock();
    return {
      blueprintId: record.blueprintId,
      revision: record.revision,
      status: data.complete ? "completed" : record.status ?? "in_progress",
      ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
      ...(data.resumePhase === undefined ? {} : { currentPhaseId: data.resumePhase.phaseId }),
      lastReconciledAt: now,
      totalCells: data.counts.total,
      matchedCells: data.counts.matched,
      missingCells: data.counts.missing,
      misplacedCells: data.counts.misplaced,
      unobservedCells: data.counts.unobserved,
      materialProgress: data.materialProgress,
      observedCellStatuses,
      ...(data.phaseProgress === undefined ? {} : { phases: data.phaseProgress }),
      updatedAt: now,
    };
  };

  const saveReconciliation = async (
    record: SpatialBlueprintRecord,
    reconciliation: ReturnType<typeof reconcileBlueprint>
  ) => {
    if (options.store.saveProgress === undefined) return;
    await options.store.saveProgress(reconciliationProgress(record, reconciliation));
    if (options.onChanged !== undefined) options.onChanged(await options.store.list());
  };

  const saveBlueprint = async (
    record: SpatialBlueprintRecord,
    args: Record<string, unknown>,
    signal: AbortSignal
  ) => {
    const checkProgress = args.operation === "define" || args.operation === "resume";
    const explicitObservation = args.observed !== undefined || args.observedRegion !== undefined;
    const autoObserved = checkProgress && !explicitObservation
      ? await options.readObservedRegion?.(expandBoundsForEye(record.bounds, args), signal) : undefined;
    const reconciliation = checkProgress && (explicitObservation || autoObserved !== undefined)
      ? reconcileBlueprint(record, args, autoObserved) : undefined;

    const recordToSave =
      args.operation === "define" && reconciliation !== undefined && options.store.saveProgress === undefined
        ? { ...record, progress: reconciliationProgress(record, reconciliation) }
        : record;
    await options.store.save(recordToSave);
    if (reconciliation !== undefined && options.store.saveProgress !== undefined) {
      await saveReconciliation(record, reconciliation);
    } else if (options.onChanged !== undefined) {
      options.onChanged(await options.store.list());
    }
    if (reconciliation === undefined) return;
    const { data } = reconciliation;
    return {
      complete: data.complete,
      counts: data.counts,
      materialProgress: data.materialProgress,
      phaseProgress: data.phaseProgress,
      resumePhase: data.resumePhase,
      constructionAnalysis: data.constructionAnalysis,
      missing: data.missing,
      misplaced: data.misplaced,
      unobserved: data.unobserved,
    };
  };

  const tool: RegisteredTool = {
    name: BLUEPRINT_TOOL_NAMES.plan,
    description:
      `Fast, single-call local 3D placement calculator for define (<=${MAX_BLUEPRINT_CELLS} cells, no subagent). ` +
      "Small frames/patches use title, explicit cells or single-material shape(hollow_frame/box), route(phases,dependsOn),note. " +
      "For define or blueprint__design use blueprintId except list. next_batch gives reachable steps (actorPosition/actorEyePosition,reachLimit,maxCells). " +
      "reconcile tracks progress (phaseId/sliceY,observed/observedRegion,emptyLabels,maxItems). get_phase(phaseId,offset/limit), get/list, pause/resume/abandon(reason), delete.",
    parameters: BLUEPRINT_PLAN_PARAMETERS,
    validateArguments: (args) => validateToolArguments(BLUEPRINT_DISPATCH_PARAMETERS, args),
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    handler: async (
      args: Record<string, unknown>,
      context: ToolCallContext
    ): Promise<ToolHandlerResult> => {
      if (context.signal.aborted) {
        return {
          status: "cancelled",
          content: "Blueprint planning call was cancelled",
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.plan,
            errorCode: "cancelled",
          },
        };
      }
      if (
        boundSessionId !== undefined &&
        context.sessionId !== boundSessionId
      ) {
        return {
          status: "failed",
          content:
            "Blueprint planning is bound to another Session and cannot use its trusted scope",
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.plan,
            errorCode: "blueprint_access_denied",
          },
        };
      }
      try {
        const operation = args.operation;
        if (operation === "list") {
          const all = await options.store.list();
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "list",
              blueprints: all.map(summarizeBlueprint),
            },
            maxResponseBytes,
            { operation: "list", blueprintCount: all.length }
          );
        }

        const blueprintId = readNonEmptyString(
          args.blueprintId,
          "blueprintId",
          80
        );

        if (operation === "get") {
          const record = await options.store.get(blueprintId);
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const inlineCells = record.cells.length <= LARGE_BLUEPRINT_INLINE_THRESHOLD;
          const { observedCellStatuses: _omit, ...progress } = record.progress ?? {};
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "get",
              blueprint: {
                ...summarizeBlueprint(record),
                ...(record.progress === undefined ? {} : { progress }),
                ...(inlineCells
                  ? { cells: record.cells }
                  : {
                      cellsTruncated: true,
                      note: `Blueprint has ${record.cells.length} cells (omitted from inline view to keep context compact). Use operation:"get_phase" or operation:"next_batch" to read one construction phase or reachable batch at a time.`,
                    }),
              },
            },
            maxResponseBytes,
            { operation: "get", blueprintId, cellsTruncated: !inlineCells }
          );
        }

        if (operation === "get_phase") {
          const record = await options.store.get(blueprintId);
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const phases = record.route?.phases ?? [];
          if (phases.length === 0) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} has no phased construction route`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "no_route",
              },
            };
          }
          const phaseId = readNonEmptyString(args.phaseId, "phaseId", 64);
          const phase = phases.find((p) => p.phaseId === phaseId);
          if (phase === undefined) {
            return {
              status: "failed",
              content: boundedMessage(`phase "${phaseId}" not found in blueprint ${blueprintId}`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const offset =
            args.offset === undefined
              ? 0
              : typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0
                ? args.offset
                : (() => {
                    throw new BlueprintInputError("offset must be a non-negative integer");
                  })();
          const limit =
            args.limit === undefined
              ? 24
              : typeof args.limit === "number" &&
                  Number.isInteger(args.limit) &&
                  args.limit >= 1 &&
                  args.limit <= 64
                ? args.limit
                : (() => {
                    throw new BlueprintInputError("limit must be an integer between 1 and 64");
                  })();
          const cellByKey = new Map(
            record.cells.map((c) => [cellKey(c.x, c.y, c.z), c])
          );
          const phaseCells = phase.cells
            .map((coord) => cellByKey.get(cellKey(coord.x, coord.y, coord.z)))
            .filter((c): c is SpatialBlueprintCell => c !== undefined);
          const slice = phaseCells.slice(offset, offset + limit);
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "get_phase",
              blueprintId,
              phase: {
                phaseId: phase.phaseId,
                title: phase.title,
                ...(phase.goal === undefined ? {} : { goal: phase.goal }),
                ...(phase.dependsOn === undefined ? {} : { dependsOn: phase.dependsOn }),
                ...(phase.suggestedVantage === undefined
                  ? {}
                  : { suggestedVantage: phase.suggestedVantage }),
                ...(phase.note === undefined ? {} : { note: phase.note }),
                totalCells: phaseCells.length,
                offset,
                returned: slice.length,
                hasMore: offset + slice.length < phaseCells.length,
                cells: slice,
              },
            },
            maxResponseBytes,
            { operation: "get_phase", blueprintId, phaseId }
          );
        }

        if (operation === "next_batch") {
          const record = await options.store.get(blueprintId);
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const maxCells =
            args.maxCells === undefined
              ? 8
              : typeof args.maxCells === "number" &&
                  Number.isInteger(args.maxCells) &&
                  args.maxCells >= 1 &&
                  args.maxCells <= 16
                ? args.maxCells
                : (() => {
                    throw new BlueprintInputError("maxCells must be an integer between 1 and 16");
                  })();
          const requestedPhaseId =
            args.phaseId === undefined
              ? undefined
              : readNonEmptyString(args.phaseId, "phaseId", 64);
          const sliceY =
            args.sliceY === undefined
              ? undefined
              : typeof args.sliceY === "number" && Number.isInteger(args.sliceY)
                ? args.sliceY
                : (() => {
                    throw new BlueprintInputError("sliceY must be an integer");
                  })();

          // Scope observation reads to the active phase bounds when possible so
          // huge 16x16x16 blueprints reconcile fast without scanning the whole structure.
          const phases = record.route?.phases ?? [];
          const activePhase =
            requestedPhaseId !== undefined
              ? phases.find((p) => p.phaseId === requestedPhaseId)
              : phases.find((p) => {
                  const prev = record.progress?.phases?.find(
                    (pp) => pp.phaseId === p.phaseId
                  );
                  return prev === undefined || prev.status !== "completed";
                }) ?? phases[0];
          if (requestedPhaseId !== undefined && activePhase === undefined) {
            return {
              status: "failed",
              content: boundedMessage(`phase "${requestedPhaseId}" not found in blueprint ${blueprintId}`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }

          const cellByKey = new Map(
            record.cells.map((c) => [cellKey(c.x, c.y, c.z), c])
          );
          let scopedCells: readonly SpatialBlueprintCell[] =
            activePhase !== undefined
              ? activePhase.cells
                  .map((coord) => cellByKey.get(cellKey(coord.x, coord.y, coord.z)))
                  .filter((c): c is SpatialBlueprintCell => c !== undefined)
              : record.cells;
          if (sliceY !== undefined) {
            scopedCells = scopedCells.filter((c) => c.y === sliceY);
          }
          if (scopedCells.length === 0) {
            return boundedResponse(
              BLUEPRINT_TOOL_NAMES.plan,
              {
                operation: "next_batch",
                blueprintId,
                ...(activePhase === undefined ? {} : { phaseId: activePhase.phaseId }),
                batch: [],
                complete: true,
                materialProgress: lastMaterialProgress(record),
                note: "No target cells match the requested phase/slice filter.",
              },
              maxResponseBytes,
              { operation: "next_batch", blueprintId, batchSize: 0 }
            );
          }
          const scopedMeta = buildBlueprintMetadata(scopedCells);
          const scopedRecord: SpatialBlueprintRecord = {
            ...record,
            bounds: scopedMeta.bounds,
            cells: scopedCells,
            solidCount: scopedMeta.solidCount,
            emptyCount: scopedMeta.emptyCount,
            countsByExpect: scopedMeta.countsByExpect,
            ...(activePhase === undefined
              ? {}
              : {
                  route: {
                    phases: [activePhase],
                    ...(record.route?.prerequisites === undefined
                      ? {}
                      : { prerequisites: record.route.prerequisites }),
                  },
                }),
          };
          const autoObserved =
            args.observed === undefined &&
            args.observedRegion === undefined &&
            options.readObservedRegion !== undefined
              ? await options.readObservedRegion(
                  expandBoundsForEye(scopedRecord.bounds, args),
                  context.signal
                )
              : undefined;
          const { data: reconciled, observedCellStatuses, overall } = reconcileBlueprint(
            scopedRecord,
            {
              ...args,
              ...(args.actorPosition !== undefined && args.reachLimit === undefined
                ? { reachLimit: 4.2 }
                : {}),
              maxItems: Math.max(maxCells * 3, 32),
            },
            autoObserved,
            record
          );
          const phaseProgress = reconciled.phaseProgress?.[0];
          const phaseComplete = phaseProgress === undefined ? reconciled.complete : phaseProgress.status === "completed";

          // Build directly executable batch steps: clear/mine misplaced first,
          // then ONLY ready-now placements/tills that have an observed solid
          // support (never emit floating unsupported cells into batch[]). Also
          // flag cells overlapping actorPosition so the Agent never places
          // inside its own standing column.
          const actorCol =
            args.actorPosition !== undefined &&
            typeof args.actorPosition === "object" &&
            args.actorPosition !== null &&
            typeof (args.actorPosition as { x?: unknown }).x === "number" &&
            typeof (args.actorPosition as { y?: unknown }).y === "number" &&
            typeof (args.actorPosition as { z?: unknown }).z === "number"
              ? {
                  x: Math.floor((args.actorPosition as { x: number }).x),
                  y: Math.floor((args.actorPosition as { y: number }).y),
                  z: Math.floor((args.actorPosition as { z: number }).z),
                }
              : undefined;
          const overlapsActor = (x: number, y: number, z: number): boolean =>
            actorCol !== undefined &&
            x === actorCol.x &&
            z === actorCol.z &&
            (y === actorCol.y || y === actorCol.y + 1);

          const batch: Array<Record<string, unknown>> = [];
          const deferredOutOfReach: Array<Record<string, unknown>> = [];
          const deferredOverlap: Array<Record<string, unknown>> = [];
          const pushCandidate = (
            entry: Record<string, unknown>,
            x: number,
            y: number,
            z: number,
            withinReach?: boolean
          ) => {
            if (overlapsActor(x, y, z)) {
              deferredOverlap.push({ ...entry, overlapsActor: true });
            } else if (withinReach === false) {
              deferredOutOfReach.push(entry);
            } else if (batch.length < maxCells) {
              batch.push(entry);
            }
          };

          for (const item of reconciled.misplaced) {
            if (batch.length >= maxCells) break;
            const fullCell = cellByKey.get(cellKey(item.x, item.y, item.z));
            pushCandidate(
              {
                x: item.x,
                y: item.y,
                z: item.z,
                action: item.expect === "empty" ? "clear" : "clear_then_place",
                expect: item.expect,
                actual: item.actual,
                ...(fullCell?.properties === undefined
                  ? {}
                  : { properties: fullCell.properties }),
                ...(item.distance === undefined ? {} : { distance: item.distance }),
                ...(item.withinReach === undefined ? {} : { withinReach: item.withinReach }),
              },
              item.x,
              item.y,
              item.z,
              item.withinReach
            );
          }
          const readyNowItems = reconciled.constructionAnalysis.readyNow;
          const needsVantageItems = reconciled.constructionAnalysis.needsVantage;
          const needsVantageCount = reconciled.constructionAnalysis.counts.needsVantage;
          const needsSupportCount =
            reconciled.constructionAnalysis.counts.waitingOnBlueprint +
            reconciled.constructionAnalysis.counts.needsTemporarySupport;
          const seenBatch = new Set(
            [...batch, ...deferredOutOfReach, ...deferredOverlap].map((b) =>
              cellKey(b.x as number, b.y as number, b.z as number)
            )
          );
          const placeStart = batch.length;
          for (const item of readyNowItems) {
            if (batch.length >= maxCells) break;
            const k = cellKey(item.x as number, item.y as number, item.z as number);
            if (seenBatch.has(k)) continue;
            seenBatch.add(k);
            const fullCell = cellByKey.get(k);
            pushCandidate(
              {
                x: item.x,
                y: item.y,
                z: item.z,
                action: "place_or_set",
                expect: item.expect,
                actual: item.actual ?? "empty",
                ...(item.support === undefined ? {} : { support: item.support }),
                ...(item.face === undefined ? {} : { face: item.face }),
                ...(fullCell?.properties === undefined
                  ? {}
                  : { properties: fullCell.properties }),
                ...(item.distance === undefined ? {} : { distance: item.distance }),
                ...(item.withinReach === undefined ? {} : { withinReach: item.withinReach }),
              },
              item.x as number,
              item.y as number,
              item.z as number,
              typeof item.withinReach === "boolean" ? item.withinReach : undefined
            );
          }
          // Order selected placements bottom-up (y ascending) and back-to-front
          // (distance descending) so earlier placements in a batch do not occlude
          // the support faces of farther cells on the same layer.
          if (batch.length - placeStart > 1) {
            const placements = batch.slice(placeStart);
            placements.sort((left, right) => {
              const ly = left.y as number;
              const ry = right.y as number;
              if (ly !== ry) return ly - ry;
              const ld = typeof left.distance === "number" ? left.distance : undefined;
              const rd = typeof right.distance === "number" ? right.distance : undefined;
              if (ld !== undefined && rd !== undefined && ld !== rd) {
                return rd - ld;
              }
              const lx = left.x as number;
              const rx = right.x as number;
              if (lx !== rx) return lx - rx;
              return (left.z as number) - (right.z as number);
            });
            batch.splice(placeStart, placements.length, ...placements);
          }
          const reachableNowCount = batch.length;
          // If no cells are currently within reach, surface the nearest out-of-reach
          // cells so the Agent knows where to move next.
          if (batch.length === 0 && deferredOutOfReach.length > 0) {
            for (const entry of deferredOutOfReach) {
              if (batch.length >= maxCells) break;
              batch.push(entry);
            }
          }
          // Only surface actor-overlapping cells if no non-overlapping work remains.
          const actorOverlapSkipped = deferredOverlap.length;
          if (batch.length === 0 && deferredOverlap.length > 0) {
            for (const entry of deferredOverlap) {
              if (batch.length >= maxCells) break;
              batch.push(entry);
            }
          }

          // Persist incremental progress for the reconciled phase in progress.json.
          if (options.store.saveProgress !== undefined) {
            const now = clock();
            const existingProg =
              (await options.store.getProgress?.(blueprintId)) ?? record.progress;
            const phaseSnaps: SpatialPhaseProgressSnapshot[] = phases.map((p) => {
              if (p.phaseId === phaseProgress?.phaseId) return phaseProgress;
              const prior = existingProg?.phases?.find((pp) => pp.phaseId === p.phaseId);
              return (
                prior ?? {
                  phaseId: p.phaseId,
                  title: p.title,
                  status: "pending",
                  total: p.cells.length,
                  matched: 0,
                  missing: 0,
                  misplaced: 0,
                  unobserved: p.cells.length,
                }
              );
            });
            const nextPhase = phaseSnaps.find((p) => p.status !== "completed");
            await options.store.saveProgress({
              blueprintId,
              revision: record.revision,
              status: overall.matched === record.cells.length
                ? "completed" : record.status ?? "in_progress",
              ...(record.statusReason === undefined
                ? {}
                : { statusReason: record.statusReason }),
              ...(nextPhase === undefined ? {} : { currentPhaseId: nextPhase.phaseId }),
              lastReconciledAt: now,
              totalCells: record.cells.length,
              matchedCells: overall.matched,
              missingCells: overall.missing,
              misplacedCells: overall.misplaced,
              unobservedCells: overall.unobserved,
              materialProgress: reconciled.materialProgress,
              observedCellStatuses,
              ...(phaseSnaps.length === 0 ? {} : { phases: phaseSnaps }),
              updatedAt: now,
            });
            if (options.onChanged !== undefined) {
              options.onChanged(await options.store.list());
            }
          }

          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "next_batch",
              blueprintId,
              revision: record.revision,
              status: record.status ?? "planned",
              ...(activePhase === undefined
                ? {}
                : {
                    phase: {
                      phaseId: activePhase.phaseId,
                      title: activePhase.title,
                      ...(activePhase.goal === undefined ? {} : { goal: activePhase.goal }),
                      ...(activePhase.suggestedVantage === undefined
                        ? {}
                        : { suggestedVantage: activePhase.suggestedVantage }),
                      ...(activePhase.note === undefined ? {} : { note: activePhase.note }),
                    },
                  }),
              phaseComplete,
              counts: reconciled.counts,
              materialProgress: reconciled.materialProgress,
              batch,
              ...(needsVantageCount > 0
                ? {
                    needsVantageCount,
                    needsVantageSample: needsVantageItems.slice(0, 6),
                  }
                : {}),
              ...(needsSupportCount > 0 ? { needsSupportCount } : {}),
              ...(actorOverlapSkipped > 0 ? { actorOverlapSkipped } : {}),
              unobservedCount: reconciled.counts.unobserved,
              ...(reconciled.counts.unobserved > 0
                ? { unobservedSample: reconciled.unobserved.slice(0, 8) }
                : {}),
              hint:
                batch.length > 0
                  ? batch.every((b) => b.overlapsActor === true)
                    ? "Remaining ready cells overlap your current standing position — step aside first before placing/editing them."
                    : reachableNowCount === 0
                      ? "All listed cells are currently out of reach (>4.2 blocks) — move closer to the nearest cell or suggestedVantage first, then execute them in one continuous batch."
                      : "Call capability__list(query:\"batch build\") if you do not yet hold a batch-editing skill handle, then submit ALL reachable cells in this batch in ONE continuous batch call (avoid placing 1 cell per turn); for clear_then_place, put the clear/mine step before the place step in the same batch, then call operation:\"next_batch\" again."
                  : phaseComplete
                    ? "This phase is complete! Call operation:\"next_batch\" (without phaseId) to advance to the next incomplete phase."
                    : reconciled.complete
                      ? "This layer matches its targets. Other targets in this phase still lack a confirmed match."
                      : needsVantageCount > 0
                        ? `${needsVantageCount} missing cell(s) have solid supports that are out of reach or not visible from your current eye position (see needsVantageSample); reposition before placing.`
                        : needsSupportCount > 0
                          ? `${needsSupportCount} missing cell(s) currently have no observed solid adjacent support; build lower/adjacent supports first or inspect surrounding ground.`
                          : "Remaining cells in this phase are unobserved; move closer or look at them first.",
            },
            maxResponseBytes,
            {
              operation: "next_batch",
              blueprintId,
              ...(activePhase === undefined ? {} : { phaseId: activePhase.phaseId }),
              batchSize: batch.length,
              phaseComplete,
            }
          );
        }

        if (operation === "delete") {
          const deleted = await options.store.delete(blueprintId);
          if (deleted && options.onChanged !== undefined) {
            options.onChanged(await options.store.list());
          }
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "delete",
              blueprintId,
              deleted,
            },
            maxResponseBytes,
            { operation: "delete", blueprintId, deleted }
          );
        }

        if (operation === "pause" || operation === "abandon" || operation === "resume") {
          const existing = await options.store.get(blueprintId);
          if (existing === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const reason =
            args.reason === undefined
              ? undefined
              : readNonEmptyString(args.reason, "reason", 300);
          const nextStatus: SpatialBlueprintLifecycleStatus =
            operation === "pause"
              ? "paused"
              : operation === "abandon"
                ? "abandoned"
                : "in_progress";
          const updated: SpatialBlueprintRecord = {
            ...existing,
            revision: existing.revision + 1,
            status: nextStatus,
            ...(operation === "resume" || reason === undefined
              ? { statusReason: undefined }
              : { statusReason: reason }),
            updatedAt: clock(),
          };
          const cleanUpdated: SpatialBlueprintRecord =
            updated.statusReason === undefined
              ? (() => {
                  const { statusReason: _omit, ...rest } = updated;
                  return rest;
                })()
              : updated;
          const reconciliation = await saveBlueprint(cleanUpdated, args, context.signal);
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation,
              blueprint: summarizeBlueprint(cleanUpdated),
              ...(operation === "resume" && reconciliation === undefined ? {
                materialProgress: lastMaterialProgress(cleanUpdated),
                lastReconciledAt: cleanUpdated.progress?.lastReconciledAt,
              } : {}),
              reconciliation,
            },
            maxResponseBytes,
            {
              operation,
              blueprintId,
              revision: cleanUpdated.revision,
              status: nextStatus,
            }
          );
        }

        if (operation === "define") {
          const title = readNonEmptyString(args.title, "title", 160);
          const note =
            args.note === undefined
              ? undefined
              : readNonEmptyString(args.note, "note", 500);
          if (args.shape !== undefined && args.cells !== undefined) {
            throw new BlueprintInputError(
              "provide either shape or cells for operation:\"define\", not both"
            );
          }
          const cells =
            args.shape !== undefined
              ? expandShapeToCells(args.shape)
              : readBlueprintCells(args.cells);
          const validKeys = new Set(cells.map((c) => cellKey(c.x, c.y, c.z)));
          const route =
            args.route === undefined
              ? undefined
              : parseSpatialConstructionRoute(args.route, validKeys, "route");
          const existing = await options.store.get(blueprintId);
          if (existing === null) {
            const current = await options.store.list();
            if (current.length >= MAX_SPATIAL_BLUEPRINTS) {
              return {
                status: "failed",
                content: boundedMessage(
                  `blueprint limit (${MAX_SPATIAL_BLUEPRINTS}) reached; delete an unused blueprint first`
                ),
                metadata: {
                  toolName: BLUEPRINT_TOOL_NAMES.plan,
                  errorCode: "limit_reached",
                },
              };
            }
          }
          const derived = buildBlueprintMetadata(cells);
          const revision = (existing?.revision ?? 0) + 1;
          const updatedAt = clock();
          const record: SpatialBlueprintRecord = {
            blueprintId,
            revision,
            title,
            ...(note === undefined ? {} : { note }),
            status: "planned",
            bounds: derived.bounds,
            cells,
            solidCount: derived.solidCount,
            emptyCount: derived.emptyCount,
            countsByExpect: derived.countsByExpect,
            ...(route === undefined ? {} : { route: { ...route, designedBy: "agent:manual" } }),
            ...(existing?.progress === undefined ? {} : {
              progress: {
                blueprintId, revision, status: "planned", totalCells: cells.length,
                matchedCells: 0, missingCells: 0, misplacedCells: 0, unobservedCells: cells.length, updatedAt,
              },
            }),
            updatedAt,
          };
          const reconciliation = await saveBlueprint(record, args, context.signal);
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "define",
              blueprint: {
                ...summarizeBlueprint(record),
                ...(args.shape !== undefined ? { cells: record.cells } : {}),
              },
              reconciliation,
            },
            maxResponseBytes,
            {
              operation: "define",
              blueprintId,
              revision: record.revision,
              totalCells: cells.length,
            }
          );
        }

        if (operation === "reconcile") {
          const record = await options.store.get(blueprintId);
          if (record === null) {
            return {
              status: "failed",
              content: boundedMessage(`blueprint ${blueprintId} not found`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.plan,
                errorCode: "not_found",
              },
            };
          }
          const autoObserved =
            args.observed === undefined &&
            args.observedRegion === undefined &&
            options.readObservedRegion !== undefined
              ? await options.readObservedRegion(
                  expandBoundsForEye(record.bounds, args),
                  context.signal
                )
              : undefined;
          const reconciliation = reconcileBlueprint(record, args, autoObserved);
          await saveReconciliation(record, reconciliation);
          const reconciled = reconciliation.data;
          return boundedResponse(BLUEPRINT_TOOL_NAMES.plan, reconciled, maxResponseBytes, {
            operation, blueprintId, complete: reconciled.complete,
            missingCount: reconciled.counts.missing,
            misplacedCount: reconciled.counts.misplaced,
            unobservedCount: reconciled.counts.unobserved,
          });
        }

        return {
          status: "failed",
          content: boundedMessage(
            `unsupported blueprint__plan operation: ${String(operation)}`
          ),
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.plan,
            errorCode: "invalid_arguments",
          },
        };
      } catch (error) {
        if (error instanceof BlueprintInputError) {
          return {
            status: "failed",
            content: `Blueprint planning arguments are invalid: ${boundedMessage(error.message)}`,
            metadata: {
              toolName: BLUEPRINT_TOOL_NAMES.plan,
              errorCode: "invalid_arguments",
            },
          };
        }
        return failureResult(
          error instanceof Error ? error : new Error(errorMessage(error)),
          BLUEPRINT_TOOL_NAMES.plan,
          "Blueprint planning"
        );
      }
    },
  };

  return [tool];
}

/** Sums confirmed solid placements across unfinished blueprints, including paused work. */
export function aggregatePlacedBlueprintMaterials(
  records: readonly SpatialBlueprintRecord[]
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { status, progress } of records) {
    if (
      status === "completed" || status === "abandoned" || progress?.materialProgress === undefined ||
      progress.status === "completed" || progress.status === "abandoned"
    ) continue;
    for (const [material, { matched }] of Object.entries(progress.materialProgress)) {
      if (matched > 0) counts.set(material, (counts.get(material) ?? 0) + matched);
    }
  }
  return counts;
}

/**
 * Formats the most recently updated active spatial blueprints into a compact,
 * game-agnostic per-Y coordinate reference for the ephemeral runtime context
 * tail (never mutating the system prompt or breaking prompt cache).
 */
export function formatActiveBlueprintsTail(
  records: readonly SpatialBlueprintRecord[]
): string | undefined {
  const visible = records.filter(
    (record) => record.status !== "abandoned" && record.status !== "completed"
  );
  if (visible.length === 0) {
    return undefined;
  }
  const latest = [...visible]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 2);
  const lines: string[] = [
    "Active spatial blueprint (reference coordinates — EMPTY cells are declared required-empty; temp-bridge cells connect disconnected frame parts):",
  ];

  for (const record of latest) {
    const solidMap = new Map<string, SpatialBlueprintCell>();
    const requiredEmptyKeys = new Set<string>();
    for (const cell of record.cells) {
      const k = cellKey(cell.x, cell.y, cell.z);
      if (cell.expect === "empty") {
        requiredEmptyKeys.add(k);
      } else {
        solidMap.set(k, cell);
      }
    }

    // Connected components of solid cells so corner/bridge cells between
    // disconnected components (e.g. cornerless hollow frames) are surfaced.
    const { componentByKey: compByKey, componentCount: nextComp } =
      computeSolidComponents(solidMap);

    const bridgeByKey = new Map<string, SpatialCellCoord>();
    if (nextComp > 1) {
      for (const cell of solidMap.values()) {
        for (const dir of ORTHOGONAL_DIRECTIONS) {
          const bx = cell.x + dir.dx;
          const by = cell.y + dir.dy;
          const bz = cell.z + dir.dz;
          const bk = cellKey(bx, by, bz);
          if (solidMap.has(bk) || requiredEmptyKeys.has(bk) || bridgeByKey.has(bk)) {
            continue;
          }
          const touched = new Set<number>();
          for (const nd of ORTHOGONAL_DIRECTIONS) {
            const cid = compByKey.get(cellKey(bx + nd.dx, by + nd.dy, bz + nd.dz));
            if (cid !== undefined) touched.add(cid);
          }
          if (touched.size >= 2) {
            bridgeByKey.set(bk, { x: bx, y: by, z: bz });
          }
        }
      }
    }

    const layers = new Map<
      number,
      {
        readonly solidsByMaterial: Map<string, string[]>;
        readonly empties: string[];
        readonly bridges: string[];
      }
    >();
    const getLayer = (y: number) => {
      let entry = layers.get(y);
      if (entry === undefined) {
        entry = { solidsByMaterial: new Map(), empties: [], bridges: [] };
        layers.set(y, entry);
      }
      return entry;
    };
    for (const cell of record.cells) {
      const layer = getLayer(cell.y);
      const coordStr = `(${cell.x},${cell.y},${cell.z})`;
      if (cell.expect === "empty") {
        layer.empties.push(coordStr);
      } else {
        const list = layer.solidsByMaterial.get(cell.expect);
        if (list === undefined) {
          layer.solidsByMaterial.set(cell.expect, [coordStr]);
        } else {
          list.push(coordStr);
        }
      }
    }
    for (const bridge of bridgeByKey.values()) {
      getLayer(bridge.y).bridges.push(`(${bridge.x},${bridge.y},${bridge.z})`);
    }

    const statusBadge =
      record.status === "paused"
        ? ` [PAUSED${record.statusReason === undefined ? "" : `: ${record.statusReason}`}]`
        : record.status === "in_progress"
          ? " [IN_PROGRESS]"
          : "";
    const progressBadge =
      record.progress !== undefined
        ? `, progress=${record.progress.matchedCells}/${record.progress.totalCells}${
            record.progress.currentPhaseId === undefined
              ? ""
              : ` @${record.progress.currentPhaseId}`
          }`
        : "";
    lines.push(
      `${record.blueprintId} "${record.title}"${statusBadge} [(${record.bounds.min.x},${record.bounds.min.y},${record.bounds.min.z})..(${record.bounds.max.x},${record.bounds.max.y},${record.bounds.max.z}), ${record.solidCount} solid, ${record.emptyCount} empty${progressBadge}]:`
    );
    const materialProgress = record.progress?.materialProgress;
    if (materialProgress !== undefined) {
      const materials = Object.keys(materialProgress).sort();
      const shown = materials.slice(0, 6).map((material) => {
        const { matched, total, remaining } = materialProgress[material]!;
        return `${material} ${matched}/${total} placed (${remaining} remaining)`;
      });
      if (shown.length < materials.length) shown.push(`+${materials.length - shown.length} more`);
      if (shown.length > 0) lines.push(`  materials: ${shown.join(", ")}`);
    }
    if (record.route !== undefined && record.route.phases.length > 0) {
      const chain = record.route.phases
        .map((p) => `${p.phaseId}(${p.cells.length})`)
        .join(" -> ");
      lines.push(`  route: ${chain}`);
    }
    // Keep large blueprints compact in the ephemeral tail — fetch per-phase
    // slices on demand via blueprint__plan(operation:"next_batch"|"get_phase").
    if (record.cells.length > 32) {
      lines.push(
        `  (large blueprint: ${record.cells.length} cells persisted on disk; use blueprint__plan(operation:"next_batch", blueprintId:"${record.blueprintId}") to read the next reachable batch)`
      );
      continue;
    }
    const sortedY = [...layers.keys()].sort((a, b) => a - b).slice(0, 8);
    for (const y of sortedY) {
      const layer = layers.get(y)!;
      const segments: string[] = [];
      for (const [mat, coords] of layer.solidsByMaterial.entries()) {
        const shown = coords.slice(0, 6).join(",");
        const more = coords.length > 6 ? `,+${coords.length - 6}` : "";
        segments.push(`${mat}@${shown}${more}`);
      }
      if (layer.bridges.length > 0) {
        segments.push(`temp-bridge@${layer.bridges.slice(0, 4).join(",")}`);
      }
      if (layer.empties.length > 0) {
        const shown = layer.empties.slice(0, 6).join(",");
        const more =
          layer.empties.length > 6 ? `,+${layer.empties.length - 6}` : "";
        segments.push(`EMPTY@${shown}${more}`);
      }
      lines.push(`  y=${y} (up-face needs eye.y>${y}): ${segments.join(" | ")}`);
    }
    if (layers.size > 8) {
      lines.push(`  ... +${layers.size - 8} more elevation layers`);
    }
  }

  const text = lines.join("\n");
  return text.length <= 1_400 ? text : `${text.slice(0, 1_397)}...`;
}

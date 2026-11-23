/**
 * `blueprint__plan` tool — game-agnostic 3D spatial target declaration and
 * read-only construction reconciliation.
 *
 * A blueprint is an Agent-authored target-state table mapping integer 3D cells
 * to an expected material label or `"empty"` (required-empty opening/clearance).
 * Reconciliation compares declared cells against Agent-supplied observations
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
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

export const BLUEPRINT_TOOL_NAMES = {
  plan: "blueprint__plan",
} as const;

export const DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES =
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES;
export const MAX_BLUEPRINT_TOOL_RESPONSE_BYTES = L5_TOOL_MAX_RESPONSE_BYTES;

export const MAX_SPATIAL_BLUEPRINTS = 32;
export const MAX_BLUEPRINT_CELLS = 128;
const MAX_OBSERVED_CELLS = 256;
const DEFAULT_MAX_RECONCILE_ITEMS = 24;
const MAX_RECONCILE_ITEMS = 64;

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
}

export interface SpatialBlueprintBounds {
  readonly min: SpatialCellCoord;
  readonly max: SpatialCellCoord;
}

export interface SpatialBlueprintRecord {
  readonly blueprintId: string;
  readonly revision: number;
  readonly title: string;
  readonly note?: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly cells: readonly SpatialBlueprintCell[];
  readonly solidCount: number;
  readonly emptyCount: number;
  readonly countsByExpect: Readonly<Record<string, number>>;
  readonly updatedAt: number;
}

export interface SpatialBlueprintStore {
  get(blueprintId: string): Promise<SpatialBlueprintRecord | null>;
  list(): Promise<readonly SpatialBlueprintRecord[]>;
  save(record: SpatialBlueprintRecord): Promise<void>;
  delete(blueprintId: string): Promise<boolean>;
}

export function createInMemorySpatialBlueprintStore(): SpatialBlueprintStore {
  const records = new Map<string, SpatialBlueprintRecord>();
  return {
    async get(blueprintId) {
      return records.get(blueprintId) ?? null;
    },
    async list() {
      return [...records.values()].sort((left, right) =>
        left.blueprintId.localeCompare(right.blueprintId)
      );
    },
    async save(record) {
      records.set(record.blueprintId, record);
    },
    async delete(blueprintId) {
      return records.delete(blueprintId);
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
  /** Optional observer invoked after define/delete with the latest records. */
  readonly onChanged?: (records: readonly SpatialBlueprintRecord[]) => void;
  /**
   * Optional read-only provider callback that reads already-observed spatial
   * cells covering a blueprint's bounds (plus 1-cell border) when `reconcile`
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

function readBlueprintCells(value: unknown): readonly SpatialBlueprintCell[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BlueprintInputError("cells must be a non-empty array");
  }
  if (value.length > MAX_BLUEPRINT_CELLS) {
    throw new BlueprintInputError(
      `cells must not exceed ${MAX_BLUEPRINT_CELLS} entries`
    );
  }
  const seen = new Set<string>();
  const cells: SpatialBlueprintCell[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    const coord = readIntegerCoord(entry, `cells[${index}]`);
    const expect = readNonEmptyString(
      (entry as Record<string, unknown>).expect,
      `cells[${index}].expect`,
      80
    );
    const key = cellKey(coord.x, coord.y, coord.z);
    if (seen.has(key)) {
      throw new BlueprintInputError(
        `cells[${index}] duplicates coordinate (${key}); each cell may appear once`
      );
    }
    seen.add(key);
    cells.push({ x: coord.x, y: coord.y, z: coord.z, expect });
  }
  return cells;
}

function buildBlueprintMetadata(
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
  const counts: Record<string, number> = {};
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
    counts[cell.expect] = (counts[cell.expect] ?? 0) + 1;
  }
  return {
    bounds: {
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
    },
    solidCount,
    emptyCount,
    countsByExpect: counts,
  };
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
    const cells = readBlueprintCells(raw.cells);
    const derived = buildBlueprintMetadata(cells);
    return {
      blueprintId,
      revision: raw.revision,
      title,
      ...(note === undefined ? {} : { note }),
      bounds: derived.bounds,
      cells,
      solidCount: derived.solidCount,
      emptyCount: derived.emptyCount,
      countsByExpect: derived.countsByExpect,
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
    title: record.title,
    ...(record.note === undefined ? {} : { note: record.note }),
    bounds: record.bounds,
    totalCells: record.cells.length,
    solidCount: record.solidCount,
    emptyCount: record.emptyCount,
    countsByExpect: record.countsByExpect,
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

const COORD_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    x: { type: "integer" },
    y: { type: "integer" },
    z: { type: "integer" },
  },
  required: ["x", "y", "z"],
  additionalProperties: false,
};

const SHAPE_SCHEMA: Record<string, unknown> = {
  type: "object",
  description:
    "Optional declarative 3D voxel geometry for operation:\"define\" (alternative to enumerating cells[] manually). Expands deterministically into exact integer cells.",
  properties: {
    kind: { type: "string", enum: ["hollow_frame", "box"] },
    origin: COORD_SCHEMA,
    plane: {
      type: "string",
      enum: ["xy", "zy", "xz"],
      description:
        "For hollow_frame: xy (spans +x width, +y height at fixed z), zy (spans +z width, +y height at fixed x), or xz (horizontal, spans +x width, +z depth at fixed y).",
    },
    interiorWidth: { type: "integer", minimum: 1, maximum: 21 },
    interiorHeight: { type: "integer", minimum: 1, maximum: 21 },
    material: { type: "string", minLength: 1, maxLength: 80 },
    omitCorners: {
      type: "boolean",
      description:
        "For hollow_frame: when true, omits the 4 outer corner cells (e.g. interior 2x3 with omitCorners:true produces exactly 10 solid frame cells + 6 required-empty interior cells).",
    },
    includeInteriorEmpty: {
      type: "boolean",
      description:
        "For hollow_frame (default true) or hollow box (default true): marks interior cells as expect:\"empty\".",
    },
    min: COORD_SCHEMA,
    max: COORD_SCHEMA,
    hollow: { type: "boolean" },
  },
  required: ["kind", "material"],
  additionalProperties: false,
};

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

const BLUEPRINT_PLAN_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    operation: {
      type: "string",
      enum: ["define", "reconcile", "get", "list", "delete"],
    },
    blueprintId: { type: "string", minLength: 1, maxLength: 80 },
    title: { type: "string", minLength: 1, maxLength: 160 },
    note: { type: "string", minLength: 1, maxLength: 500 },
    shape: SHAPE_SCHEMA,
    cells: {
      type: "array",
      minItems: 1,
      maxItems: MAX_BLUEPRINT_CELLS,
      description:
        "Unique target cells (provide either shape or cells for operation:\"define\"). Use expect:\"empty\" for required-empty interior/opening cells and a material name for solid targets.",
      items: {
        type: "object",
        properties: {
          x: { type: "integer" },
          y: { type: "integer" },
          z: { type: "integer" },
          expect: { type: "string", minLength: 1, maxLength: 80 },
        },
        required: ["x", "y", "z", "expect"],
        additionalProperties: false,
      },
    },
    observed: {
      type: "array",
      maxItems: MAX_OBSERVED_CELLS,
      description:
        "Observed world cells for operation:\"reconcile\" (either {x,y,z,actual,empty?,status?} or {position:{x,y,z},actual|label|block,empty?,status?}). May be omitted if observedRegion is provided.",
      items: {
        type: "object",
        properties: {
          x: { type: "integer" },
          y: { type: "integer" },
          z: { type: "integer" },
          position: COORD_SCHEMA,
          actual: { type: ["string", "null"] },
          label: { type: ["string", "null"] },
          block: { type: ["string", "null"] },
          empty: { type: "boolean" },
          status: { type: "string", maxLength: 40 },
        },
        additionalProperties: true,
      },
    },
    observedRegion: {
      type: "object",
      description:
        "Compact alternative to observed[] for operation:\"reconcile\": declare an inspected bounding box { min, max } where every cell is observed-empty EXCEPT listed solidCells and occludedCells. Include supporting floor/wall layer (e.g. min.y = blueprint.min.y - 1) so ground supports are known.",
      properties: {
        min: COORD_SCHEMA,
        max: COORD_SCHEMA,
        solidCells: {
          type: "array",
          maxItems: MAX_OBSERVED_CELLS,
          items: {
            type: "object",
            properties: {
              x: { type: "integer" },
              y: { type: "integer" },
              z: { type: "integer" },
              position: COORD_SCHEMA,
              actual: { type: ["string", "null"] },
              label: { type: ["string", "null"] },
              block: { type: ["string", "null"] },
              empty: { type: "boolean" },
              status: { type: "string", maxLength: 40 },
            },
            additionalProperties: true,
          },
        },
        occludedCells: {
          type: "array",
          maxItems: MAX_OBSERVED_CELLS,
          items: COORD_SCHEMA,
        },
      },
      required: ["min", "max"],
      additionalProperties: false,
    },
    emptyLabels: {
      type: "array",
      maxItems: 16,
      items: { type: "string", minLength: 1, maxLength: 80 },
      description:
        "Optional labels treated as empty during reconcile in addition to \"empty\" and entry.empty===true.",
    },
    actorPosition: {
      type: "object",
      description:
        "Reference 3D origin used to compute Euclidean distance to each cell center (x+0.5, y+0.5, z+0.5) and optional withinReach.",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        z: { type: "number" },
      },
      required: ["x", "y", "z"],
      additionalProperties: false,
    },
    actorEyePosition: {
      type: "object",
      description:
        "Optional 3D eye/camera origin used to evaluate half-space face visibility for observed support faces (e.g. an upward support face at y=support.y+1 is only visible when eye.y > support.y+1).",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        z: { type: "number" },
      },
      required: ["x", "y", "z"],
      additionalProperties: false,
    },
    reachLimit: { type: "number", minimum: 0.5, maximum: 64 },
    maxItems: { type: "integer", minimum: 1, maximum: MAX_RECONCILE_ITEMS },
  },
  required: ["operation"],
  additionalProperties: false,
};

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
  readonly requiredEyeCondition?: string;
}

function evaluateSupportFaceVisibility(
  eye: SpatialCellCoord,
  support: SpatialCellCoord,
  face: OrthogonalFace
): { readonly visible: boolean; readonly requiredEyeCondition?: string } {
  const epsilon = 1e-4;
  if (face === "up") {
    const plane = support.y + 1;
    return eye.y > plane + epsilon
      ? { visible: true }
      : {
          visible: false,
          requiredEyeCondition: `eye.y > ${plane.toFixed(2)} (current ${eye.y.toFixed(2)})`,
        };
  }
  if (face === "down") {
    const plane = support.y;
    return eye.y < plane - epsilon
      ? { visible: true }
      : {
          visible: false,
          requiredEyeCondition: `eye.y < ${plane.toFixed(2)} (current ${eye.y.toFixed(2)})`,
        };
  }
  if (face === "east") {
    const plane = support.x + 1;
    return eye.x > plane + epsilon
      ? { visible: true }
      : {
          visible: false,
          requiredEyeCondition: `eye.x > ${plane.toFixed(2)} (current ${eye.x.toFixed(2)})`,
        };
  }
  if (face === "west") {
    const plane = support.x;
    return eye.x < plane - epsilon
      ? { visible: true }
      : {
          visible: false,
          requiredEyeCondition: `eye.x < ${plane.toFixed(2)} (current ${eye.x.toFixed(2)})`,
        };
  }
  if (face === "south") {
    const plane = support.z + 1;
    return eye.z > plane + epsilon
      ? { visible: true }
      : {
          visible: false,
          requiredEyeCondition: `eye.z > ${plane.toFixed(2)} (current ${eye.z.toFixed(2)})`,
        };
  }
  const plane = support.z;
  return eye.z < plane - epsilon
    ? { visible: true }
    : {
        visible: false,
        requiredEyeCondition: `eye.z < ${plane.toFixed(2)} (current ${eye.z.toFixed(2)})`,
      };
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

function reconcileBlueprint(
  record: SpatialBlueprintRecord,
  args: Record<string, unknown>,
  maxResponseBytes: number,
  autoObserved?: readonly SpatialBlueprintObservedCell[]
): ToolHandlerResult {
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

  for (const target of record.cells) {
    const key = cellKey(target.x, target.y, target.z);
    const obs = observedMap.get(key);
    if (
      obs === undefined ||
      obs.status !== "observed" ||
      (obs.actual === null && !obs.empty)
    ) {
      unobserved.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: target.expect,
        status: obs?.status ?? "not_provided",
      });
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
      if (obs.empty) {
        matchedCount += 1;
      } else {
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
      }
    } else if (obs.actual === target.expect) {
      matchedCount += 1;
    } else if (obs.empty) {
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
            dir.face
          );
          observedSupports.push({
            support,
            face: dir.face,
            visibleFromEye: vis.visible,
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

  return boundedResponse(
    BLUEPRINT_TOOL_NAMES.plan,
    {
      operation: "reconcile",
      blueprintId: record.blueprintId,
      revision: record.revision,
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
    },
    maxResponseBytes,
    {
      operation: "reconcile",
      blueprintId: record.blueprintId,
      complete,
      missingCount: missing.length,
      misplacedCount: misplaced.length,
      unobservedCount: unobserved.length,
    }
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

  const tool: RegisteredTool = {
    name: BLUEPRINT_TOOL_NAMES.plan,
    description:
      "Declare a versioned 3D spatial target blueprint (level platforms/pads, terraced or irrigated plots, structures, frames, enclosures, or ongoing site maintenance, distinguishing expected materials from required-\"empty\" clearances) and reconcile it read-only against observed world cells (omit observed/observedRegion to auto-read observed spatial memory when available, or supply fresh observed cells). Returns matched/missing/misplaced/unobserved plus constructionAnalysis (readyNow, needsVantage, waitingOnBlueprint build waves, and temporarySupportCandidates). Never mutates the world or queues actions.",
    parameters: BLUEPRINT_PLAN_PARAMETERS,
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
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "get",
              blueprint: {
                ...summarizeBlueprint(record),
                cells: record.cells,
              },
            },
            maxResponseBytes,
            { operation: "get", blueprintId }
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
          const record: SpatialBlueprintRecord = {
            blueprintId,
            revision: (existing?.revision ?? 0) + 1,
            title,
            ...(note === undefined ? {} : { note }),
            bounds: derived.bounds,
            cells,
            solidCount: derived.solidCount,
            emptyCount: derived.emptyCount,
            countsByExpect: derived.countsByExpect,
            updatedAt: clock(),
          };
          await options.store.save(record);
          if (options.onChanged !== undefined) {
            options.onChanged(await options.store.list());
          }
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "define",
              blueprint: {
                ...summarizeBlueprint(record),
                ...(args.shape !== undefined ? { cells: record.cells } : {}),
              },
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
              ? await options.readObservedRegion(record.bounds, context.signal)
              : undefined;
          return reconcileBlueprint(record, args, maxResponseBytes, autoObserved);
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

/**
 * Formats the most recently updated active spatial blueprints into a compact,
 * game-agnostic per-Y coordinate reference for the ephemeral runtime context
 * tail (never mutating the system prompt or breaking prompt cache).
 */
export function formatActiveBlueprintsTail(
  records: readonly SpatialBlueprintRecord[]
): string | undefined {
  if (records.length === 0) {
    return undefined;
  }
  const latest = [...records]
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

    lines.push(
      `${record.blueprintId} "${record.title}" [(${record.bounds.min.x},${record.bounds.min.y},${record.bounds.min.z})..(${record.bounds.max.x},${record.bounds.max.y},${record.bounds.max.z}), ${record.solidCount} solid, ${record.emptyCount} empty]:`
    );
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

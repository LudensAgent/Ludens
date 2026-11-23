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

export interface BlueprintToolsOptions {
  readonly store: SpatialBlueprintStore;
  readonly sessionId?: string;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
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
    cells: {
      type: "array",
      minItems: 1,
      maxItems: MAX_BLUEPRINT_CELLS,
      description:
        "Unique target cells. Use expect:\"empty\" for required-empty interior/opening cells and a material name for solid targets.",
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
        "Observed world cells for operation:\"reconcile\" (either {x,y,z,actual,empty?,status?} or {position:{x,y,z},actual|label|block,empty?,status?}).",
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
        "Reference 3D origin (e.g. eye position) used to compute Euclidean distance to each cell center (x+0.5, y+0.5, z+0.5) and optional withinReach.",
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

function reconcileBlueprint(
  record: SpatialBlueprintRecord,
  args: Record<string, unknown>,
  maxResponseBytes: number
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
  const observedMap = readObservedCells(args.observed, emptyLabels);
  const actorPosition =
    args.actorPosition === undefined
      ? undefined
      : readFinitePoint(args.actorPosition, "actorPosition");
  const reachLimit = readOptionalReachLimit(args.reachLimit);
  const maxItems = readOptionalMaxItems(args.maxItems);

  let matchedCount = 0;
  const missing: Array<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly expect: string;
    readonly actual: string;
    readonly distance?: number;
    readonly withinReach?: boolean;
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
    const obs = observedMap.get(cellKey(target.x, target.y, target.z));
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
      actorPosition === undefined
        ? undefined
        : computeDistance(actorPosition, target);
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
      missing.push({
        x: target.x,
        y: target.y,
        z: target.z,
        expect: target.expect,
        actual: obs.actual ?? "empty",
        ...(dist === undefined ? {} : { distance: dist }),
        ...(withinReach === undefined ? {} : { withinReach }),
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
      counts: {
        total: record.cells.length,
        matched: matchedCount,
        missing: missing.length,
        misplaced: misplaced.length,
        unobserved: unobserved.length,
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
      "Declare a versioned 3D target blueprint (distinguishing solid targets from required-\"empty\" openings) and reconcile it read-only against observed world cells (placed, missing sorted low-to-high Y, misplaced, unobserved). Never mutates the world or queues actions.",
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
          const cells = readBlueprintCells(args.cells);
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
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.plan,
            {
              operation: "define",
              blueprint: summarizeBlueprint(record),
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
          return reconcileBlueprint(record, args, maxResponseBytes);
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

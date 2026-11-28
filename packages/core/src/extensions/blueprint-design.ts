/**
 * `blueprint__design` tool — game-agnostic isolated blueprint-design Subagent
 * with durable job status tracking, duplicate-request guards, and exact
 * exception/disconnect recording.
 *
 * The Main Mind decides what to build, where (`siteBounds`), and under what
 * material/design constraints. This module:
 * - tracks every design job in a persistent `BlueprintDesignJobStore` (and
 *   marks interrupted in-flight jobs from prior crashes/disconnects honestly
 *   as `disconnected`),
 * - blocks duplicate launches while a design job is already in flight and
 *   exposes `operation: "status"` / `"list_jobs"` so the Main Mind never
 *   guesses or spams repeat requests,
 * - records exact stage, exception, disconnect, cancellation, and validation
 *   facts on failure,
 * - persists validated L5 blueprints and resumable construction routes into
 *   `SpatialBlueprintStore`.
 *
 * It never executes game actions, never mutates the world, and never changes
 * the Agent's goal.
 */

import { randomUUID } from "node:crypto";

import {
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES,
  assertResponseLimit,
  boundedMessage,
  boundedResponse,
  failureResult,
  isRecord,
} from "@ludens/core/extensions/l5-tool-support.ts";
import {
  BLUEPRINT_TOOL_NAMES,
  MAX_LARGE_BLUEPRINT_CELLS,
  MAX_SPATIAL_BLUEPRINTS,
  buildBlueprintMetadata,
  parseSpatialConstructionRoute,
  reconcileBlueprintData,
  summarizeObservedSiteForDesign,
  type SpatialBlueprintBounds,
  type SpatialBlueprintCell,
  type SpatialBlueprintObservedCell,
  type SpatialBlueprintProgress,
  type SpatialBlueprintRecord,
  type SpatialBlueprintStore,
  type SpatialCellCoord,
  type SpatialConstructionPhase,
  type SpatialConstructionRoute,
} from "@ludens/core/extensions/blueprint-tools.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import type { ReasoningRequest } from "@ludens/core/protocol/model.ts";
import type { ModelProvider } from "@ludens/core/providers/model-provider.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

const MAX_DESIGN_SITE_VOLUME = 32_768;
const MAX_DESIGN_SUBAGENT_ATTEMPTS = 2;
export const DESIGN_SUBAGENT_MAX_OUTPUT_TOKENS = 12_288;
const MAX_STORED_DESIGN_JOBS = 32;
const MAX_DESIGN_REGIONS = 64;

/** Canonical game-agnostic 3D voxel blueprint payload exchanged with codecs. */
export interface CanonicalSpatialBlueprint {
  readonly blueprintId: string;
  readonly title: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly cells: readonly SpatialBlueprintCell[];
}

/**
 * Adapter-pluggable blueprint serialization codec (for example, Minecraft
 * palette + Y-layer RLE schematic or `.litematic` / `.nbt` format). Ludens
 * Core and Composition remain 100% game-agnostic and delegate encoding/decoding
 * of `blueprint.<fileExtension>` to this codec.
 */
export interface BlueprintFormatCodec {
  /** Stable codec identifier (e.g. "minecraft.palette-rle.v1"). */
  readonly formatId: string;
  /** File extension without leading dot (e.g. "mcschem.json", "nbt"). */
  readonly fileExtension: string;
  encode(blueprint: CanonicalSpatialBlueprint): Uint8Array;
  decode(bytes: Uint8Array): CanonicalSpatialBlueprint;
}

/**
 * Default game-agnostic palette + Y-layer RLE JSON codec used when an adapter
 * does not supply a game-specific schematic codec.
 */
export const DEFAULT_GENERIC_BLUEPRINT_CODEC: BlueprintFormatCodec = Object.freeze({
  formatId: "ludens.voxel-rle.v1",
  fileExtension: "blueprint.json",
  encode(blueprint: CanonicalSpatialBlueprint): Uint8Array {
    const { min, max } = blueprint.bounds;
    const sizeX = max.x - min.x + 1;
    const sizeY = max.y - min.y + 1;
    const sizeZ = max.z - min.z + 1;
    const palette: Array<{
      readonly expect: string;
      readonly properties?: Readonly<Record<string, string | number | boolean>>;
    }> = [];
    const paletteKeyToIndex = new Map<string, number>();
    const cellMap = new Map<string, number>();
    for (const cell of blueprint.cells) {
      const propKey =
        cell.properties === undefined
          ? ""
          : JSON.stringify(
              Object.keys(cell.properties)
                .sort()
                .map((k) => [k, cell.properties![k]])
            );
      const pKey = `${cell.expect}|${propKey}`;
      let idx = paletteKeyToIndex.get(pKey);
      if (idx === undefined) {
        idx = palette.length + 1; // 0 = omitted cell
        paletteKeyToIndex.set(pKey, idx);
        palette.push({
          expect: cell.expect,
          ...(cell.properties === undefined ? {} : { properties: cell.properties }),
        });
      }
      cellMap.set(`${cell.x},${cell.y},${cell.z}`, idx);
    }
    const layers: Array<{ readonly y: number; readonly rle: Array<[number, number]> }> = [];
    for (let dy = 0; dy < sizeY; dy += 1) {
      const y = min.y + dy;
      const rle: Array<[number, number]> = [];
      let currentVal = -1;
      let currentRun = 0;
      let hasNonZero = false;
      for (let dz = 0; dz < sizeZ; dz += 1) {
        const z = min.z + dz;
        for (let dx = 0; dx < sizeX; dx += 1) {
          const x = min.x + dx;
          const val = cellMap.get(`${x},${y},${z}`) ?? 0;
          if (val !== 0) hasNonZero = true;
          if (val === currentVal) {
            currentRun += 1;
          } else {
            if (currentRun > 0) rle.push([currentVal, currentRun]);
            currentVal = val;
            currentRun = 1;
          }
        }
      }
      if (currentRun > 0) rle.push([currentVal, currentRun]);
      if (hasNonZero) layers.push({ y, rle });
    }
    return new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        format: "ludens.voxel-rle.v1",
        blueprintId: blueprint.blueprintId,
        title: blueprint.title,
        origin: [min.x, min.y, min.z],
        size: [sizeX, sizeY, sizeZ],
        palette,
        layers,
      })
    );
  },
  decode(bytes: Uint8Array): CanonicalSpatialBlueprint {
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (
      !isRecord(raw) ||
      raw.format !== "ludens.voxel-rle.v1" ||
      !Array.isArray(raw.origin) ||
      !Array.isArray(raw.size) ||
      !Array.isArray(raw.palette) ||
      !Array.isArray(raw.layers)
    ) {
      throw new Error("invalid ludens.voxel-rle.v1 blueprint payload");
    }
    const [minX, minY, minZ] = raw.origin as [number, number, number];
    const [sizeX, sizeY, sizeZ] = raw.size as [number, number, number];
    const palette = raw.palette as Array<{
      readonly expect: string;
      readonly properties?: Readonly<Record<string, string | number | boolean>>;
    }>;
    const cells: SpatialBlueprintCell[] = [];
    for (const layer of raw.layers as Array<{
      readonly y: number;
      readonly rle: Array<[number, number]>;
    }>) {
      let cursor = 0;
      for (const [pIdx, run] of layer.rle) {
        if (pIdx > 0) {
          const entry = palette[pIdx - 1];
          if (entry === undefined) {
            throw new Error(`palette index ${pIdx} out of range`);
          }
          for (let step = 0; step < run; step += 1) {
            const pos = cursor + step;
            const dz = Math.floor(pos / sizeX);
            const dx = pos % sizeX;
            cells.push({
              x: minX + dx,
              y: layer.y,
              z: minZ + dz,
              expect: entry.expect,
              ...(entry.properties === undefined
                ? {}
                : { properties: entry.properties }),
            });
          }
        }
        cursor += run;
      }
    }
    return {
      blueprintId: String(raw.blueprintId),
      title: String(raw.title),
      bounds: {
        min: { x: minX, y: minY, z: minZ },
        max: { x: minX + sizeX - 1, y: minY + sizeY - 1, z: minZ + sizeZ - 1 },
      },
      cells,
    };
  },
});

export type BlueprintDesignJobStatus =
  | "running"
  | "completed"
  | "failed"
  | "disconnected"
  | "cancelled"
  | "unknown";

export type BlueprintDesignJobStage =
  | "reading_site"
  | "generating"
  | "validating"
  | "repairing"
  | "persisting"
  | "finished";

export interface BlueprintDesignJobRecord {
  readonly jobId: string;
  readonly blueprintId: string;
  readonly intent: string;
  readonly siteBounds: SpatialBlueprintBounds;
  readonly status: BlueprintDesignJobStatus;
  readonly stage: BlueprintDesignJobStage;
  readonly attemptsUsed: number;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly endedAt?: number;
  readonly blueprintRevision?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly errors?: readonly string[];
  readonly warnings?: readonly string[];
  readonly disconnected?: boolean;
  readonly recoveryNote?: string;
}

export interface BlueprintDesignJobStore {
  get(jobId: string): Promise<BlueprintDesignJobRecord | null>;
  list(): Promise<readonly BlueprintDesignJobRecord[]>;
  save(record: BlueprintDesignJobRecord): Promise<void>;
}

const VALID_JOB_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "completed",
  "failed",
  "disconnected",
  "cancelled",
  "unknown",
]);

const VALID_JOB_STAGES: ReadonlySet<string> = new Set([
  "reading_site",
  "generating",
  "validating",
  "repairing",
  "persisting",
  "finished",
]);

/**
 * Strictly validates one persisted blueprint-design job record at the storage
 * boundary so corrupt files fail closed.
 */
export function parseBlueprintDesignJobRecord(
  raw: unknown,
  label = "designJob"
): BlueprintDesignJobRecord {
  if (!isRecord(raw)) {
    throw new Error(`${label} must be an object`);
  }
  const str = (value: unknown, field: string, maxLen: number): string => {
    if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > maxLen) {
      throw new Error(`${label}.${field} must be a 1..${maxLen} char string`);
    }
    return value.trim();
  };
  const intCoord = (value: unknown, field: string): SpatialCellCoord => {
    if (!isRecord(value)) throw new Error(`${label}.${field} must be an object`);
    const { x, y, z } = value;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof z !== "number" ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      !Number.isInteger(z)
    ) {
      throw new Error(`${label}.${field} x/y/z must be integers`);
    }
    return { x, y, z };
  };
  const jobId = str(raw.jobId, "jobId", 120);
  const blueprintId = str(raw.blueprintId, "blueprintId", 80);
  const intent = str(raw.intent, "intent", 1_000);
  if (!isRecord(raw.siteBounds)) {
    throw new Error(`${label}.siteBounds must be an object`);
  }
  const siteBounds: SpatialBlueprintBounds = {
    min: intCoord(raw.siteBounds.min, "siteBounds.min"),
    max: intCoord(raw.siteBounds.max, "siteBounds.max"),
  };
  if (typeof raw.status !== "string" || !VALID_JOB_STATUSES.has(raw.status)) {
    throw new Error(`${label}.status is invalid`);
  }
  if (typeof raw.stage !== "string" || !VALID_JOB_STAGES.has(raw.stage)) {
    throw new Error(`${label}.stage is invalid`);
  }
  if (
    typeof raw.attemptsUsed !== "number" ||
    !Number.isInteger(raw.attemptsUsed) ||
    raw.attemptsUsed < 0
  ) {
    throw new Error(`${label}.attemptsUsed must be a non-negative integer`);
  }
  if (typeof raw.startedAt !== "number" || !Number.isFinite(raw.startedAt)) {
    throw new Error(`${label}.startedAt must be finite`);
  }
  if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) {
    throw new Error(`${label}.updatedAt must be finite`);
  }
  const endedAt =
    raw.endedAt === undefined
      ? undefined
      : typeof raw.endedAt === "number" && Number.isFinite(raw.endedAt)
        ? raw.endedAt
        : (() => {
            throw new Error(`${label}.endedAt must be finite`);
          })();
  const blueprintRevision =
    raw.blueprintRevision === undefined
      ? undefined
      : typeof raw.blueprintRevision === "number" &&
          Number.isInteger(raw.blueprintRevision) &&
          raw.blueprintRevision >= 1
        ? raw.blueprintRevision
        : (() => {
            throw new Error(`${label}.blueprintRevision must be a positive integer`);
          })();
  const optStr = (value: unknown, field: string, maxLen: number) =>
    value === undefined ? undefined : str(value, field, maxLen);
  const optStrArray = (value: unknown, field: string, maxLen: number) => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new Error(`${label}.${field} must be an array`);
    return value.slice(0, 24).map((entry, idx) => str(entry, `${field}[${idx}]`, maxLen));
  };
  const errorCode = optStr(raw.errorCode, "errorCode", 120);
  const errMsg = optStr(raw.errorMessage, "errorMessage", 600);
  const errors = optStrArray(raw.errors, "errors", 400);
  const warnings = optStrArray(raw.warnings, "warnings", 400);
  const recoveryNote = optStr(raw.recoveryNote, "recoveryNote", 400);
  const disconnected =
    raw.disconnected === undefined
      ? undefined
      : typeof raw.disconnected === "boolean"
        ? raw.disconnected
        : (() => {
            throw new Error(`${label}.disconnected must be boolean`);
          })();

  return {
    jobId,
    blueprintId,
    intent,
    siteBounds,
    status: raw.status as BlueprintDesignJobStatus,
    stage: raw.stage as BlueprintDesignJobStage,
    attemptsUsed: raw.attemptsUsed,
    startedAt: raw.startedAt,
    updatedAt: raw.updatedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(blueprintRevision === undefined ? {} : { blueprintRevision }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(errMsg === undefined ? {} : { errorMessage: errMsg }),
    ...(errors === undefined ? {} : { errors }),
    ...(warnings === undefined ? {} : { warnings }),
    ...(disconnected === undefined ? {} : { disconnected }),
    ...(recoveryNote === undefined ? {} : { recoveryNote }),
  };
}

export function createInMemoryBlueprintDesignJobStore(): BlueprintDesignJobStore {
  const records = new Map<string, BlueprintDesignJobRecord>();
  return {
    async get(jobId) {
      return records.get(jobId) ?? null;
    },
    async list() {
      return [...records.values()].sort(
        (left, right) => right.updatedAt - left.updatedAt || right.startedAt - left.startedAt
      );
    },
    async save(record) {
      records.set(record.jobId, record);
      if (records.size > MAX_STORED_DESIGN_JOBS) {
        const sorted = [...records.values()].sort(
          (left, right) => right.updatedAt - left.updatedAt
        );
        records.clear();
        for (const item of sorted.slice(0, MAX_STORED_DESIGN_JOBS)) {
          records.set(item.jobId, item);
        }
      }
    },
  };
}

export interface BlueprintDesignValidationIssue {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly cell?: SpatialCellCoord;
}

/**
 * Game-agnostic contract through which a Game Adapter supplies factual domain
 * architectural rules and optional static feasibility validation to Ludens's
 * isolated blueprint-design Subagent.
 */
export interface BlueprintDesignDomainSpec {
  /** Stable domain identifier (for example "minecraft.voxel-3d"). */
  readonly domainId: string;
  /** Spatial representation kind (for example "voxel-3d"). */
  readonly representation: string;
  /**
   * Factual game-mechanics design rules, material/label vocabulary, and
   * structural/functional criteria injected into the Subagent system prompt.
   * Must remain factual mechanics & criteria, never hardcoded walkthroughs.
   */
  readonly designPrompt: string;
  /**
   * Optional domain-specific static feasibility validator executed on every
   * Subagent design before persistence. Errors trigger one bounded repair pass
   * and block invalid persistence; warnings are surfaced honestly to the Mind.
   */
  readonly validateDesign?: (input: {
    readonly title: string;
    readonly cells: readonly SpatialBlueprintCell[];
    readonly phases?: readonly SpatialConstructionPhase[];
    readonly observedCells?: readonly SpatialBlueprintObservedCell[];
  }) => readonly BlueprintDesignValidationIssue[];
  /**
   * Optional adapter-supplied blueprint serialization codec (for example,
   * Minecraft palette + Y-layer RLE schematic format) used by the directory
   * store to persist `blueprint.<fileExtension>` independently from route/progress.
   */
  readonly codec?: BlueprintFormatCodec;
}

export interface BlueprintDesignToolOptions {
  readonly store: SpatialBlueprintStore;
  readonly jobStore?: BlueprintDesignJobStore;
  readonly model: ModelProvider;
  readonly modelName: string;
  readonly reasoning?: ReasoningRequest;
  readonly domainSpec?: BlueprintDesignDomainSpec;
  readonly readObservedRegion?: (
    bounds: SpatialBlueprintBounds,
    signal?: AbortSignal
  ) => Promise<readonly SpatialBlueprintObservedCell[]>;
  readonly sessionId?: string;
  readonly maxResponseBytes?: number;
  readonly clock?: () => number;
  readonly onChanged?: (records: readonly SpatialBlueprintRecord[]) => void;
  readonly onJobChanged?: (jobs: readonly BlueprintDesignJobRecord[]) => void;
}

class DesignInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesignInputError";
  }
}

function readString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new DesignInputError(`${label} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new DesignInputError(`${label} must be 1..${maxLength} characters`);
  }
  return trimmed;
}

function readIntCoord(value: unknown, label: string): SpatialCellCoord {
  if (!isRecord(value)) {
    throw new DesignInputError(`${label} must be an object with integer x, y, z`);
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
    throw new DesignInputError(`${label} coordinates x, y, z must be integers`);
  }
  return { x, y, z };
}

function readOptionalFiniteCoord(
  value: unknown,
  label: string
): SpatialCellCoord | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new DesignInputError(`${label} must be an object with finite x, y, z`);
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
    throw new DesignInputError(`${label} coordinates x, y, z must be finite numbers`);
  }
  return { x, y, z };
}

function readOptionalStringArray(
  value: unknown,
  label: string,
  maxItems: number,
  maxItemLength: number
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new DesignInputError(`${label} must be an array of strings`);
  }
  if (value.length > maxItems) {
    throw new DesignInputError(`${label} must not exceed ${maxItems} items`);
  }
  return value.map((entry, idx) =>
    readString(entry, `${label}[${idx}]`, maxItemLength)
  );
}

function readSiteBounds(value: unknown): SpatialBlueprintBounds {
  if (!isRecord(value)) {
    throw new DesignInputError("siteBounds must be an object with min and max");
  }
  const min = readIntCoord(value.min, "siteBounds.min");
  const max = readIntCoord(value.max, "siteBounds.max");
  if (min.x > max.x || min.y > max.y || min.z > max.z) {
    throw new DesignInputError(
      "siteBounds.min must be <= siteBounds.max on every axis"
    );
  }
  const volume =
    (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
  if (volume > MAX_DESIGN_SITE_VOLUME) {
    throw new DesignInputError(
      `siteBounds volume ${volume} exceeds max ${MAX_DESIGN_SITE_VOLUME}; choose a tighter bounding box`
    );
  }
  return { min, max };
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced !== null ? fenced[1]!.trim() : trimmed;
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw new Error("subagent output did not contain a JSON object");
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

const DISCONNECT_PATTERN =
  /\b(econnreset|econnrefused|etimedout|enotfound|epipe|ehostunreach|enetunreach|socket|disconnect|disconnected|network|fetch failed|timed out|timeout|502|503|504|gateway|connection closed|stream closed|unavailable)\b/i;

function classifySubagentError(
  error: unknown,
  signalAborted: boolean
): {
  readonly status: "cancelled" | "disconnected" | "failed";
  readonly errorCode: string;
  readonly message: string;
  readonly disconnected: boolean;
} {
  const message = errorMessage(error);
  if (
    signalAborted ||
    (isRecord(error) &&
      (error.name === "AbortError" || error.code === "cancelled"))
  ) {
    return {
      status: "cancelled",
      errorCode: "cancelled",
      message: message || "blueprint design subagent was cancelled",
      disconnected: false,
    };
  }
  const rawCode =
    isRecord(error) && typeof error.code === "string" ? error.code : "";
  if (DISCONNECT_PATTERN.test(message) || DISCONNECT_PATTERN.test(rawCode)) {
    return {
      status: "disconnected",
      errorCode: "provider_disconnected",
      message: message.slice(0, 500),
      disconnected: true,
    };
  }
  return {
    status: "failed",
    errorCode: rawCode.length > 0 ? rawCode.slice(0, 80) : "subagent_exception",
    message: message.slice(0, 500),
    disconnected: false,
  };
}

interface ParsedSubagentDesign {
  readonly title: string;
  readonly note?: string;
  readonly cells: readonly SpatialBlueprintCell[];
  readonly route: SpatialConstructionRoute;
}

function readFlexCoord(value: unknown, label: string): SpatialCellCoord {
  if (Array.isArray(value) && value.length === 3) {
    const [x, y, z] = value;
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      typeof z === "number" &&
      Number.isInteger(x) &&
      Number.isInteger(y) &&
      Number.isInteger(z)
    ) {
      return { x, y, z };
    }
    throw new DesignInputError(`${label} tuple [x,y,z] must contain integers`);
  }
  return readIntCoord(value, label);
}

function assertInBounds(
  coord: SpatialCellCoord,
  siteBounds: SpatialBlueprintBounds,
  label: string
): void {
  if (
    coord.x < siteBounds.min.x ||
    coord.x > siteBounds.max.x ||
    coord.y < siteBounds.min.y ||
    coord.y > siteBounds.max.y ||
    coord.z < siteBounds.min.z ||
    coord.z > siteBounds.max.z
  ) {
    throw new Error(
      `${label} (${coord.x},${coord.y},${coord.z}) is outside siteBounds`
    );
  }
}

function parseSubagentDesignOutput(
  rawText: string,
  siteBounds: SpatialBlueprintBounds
): ParsedSubagentDesign {
  const parsed = extractJsonObject(rawText);
  if (!isRecord(parsed)) {
    throw new Error("design JSON root must be an object");
  }
  const title = readString(parsed.title, "title", 160);
  const note =
    parsed.note === undefined
      ? undefined
      : readString(parsed.note, "note", 500);

  // Build cell map from optional compact `regions[]` (earlier entries can be
  // overridden by later `regions[]` or `cells[]`), tracking optional `phaseId`
  // per cell so phases never need to duplicate long coordinate arrays.
  const cellMap = new Map<
    string,
    { readonly cell: SpatialBlueprintCell; readonly phaseId?: string }
  >();

  if (parsed.regions !== undefined) {
    if (!Array.isArray(parsed.regions) || parsed.regions.length > MAX_DESIGN_REGIONS) {
      throw new Error(`regions must be an array of at most ${MAX_DESIGN_REGIONS} box regions`);
    }
    for (let r = 0; r < parsed.regions.length; r += 1) {
      const reg = parsed.regions[r];
      if (!isRecord(reg)) {
        throw new Error(`regions[${r}] must be an object`);
      }
      const min = readFlexCoord(reg.min, `regions[${r}].min`);
      const max = readFlexCoord(reg.max, `regions[${r}].max`);
      if (min.x > max.x || min.y > max.y || min.z > max.z) {
        throw new Error(`regions[${r}].min must be <= max on every axis`);
      }
      assertInBounds(min, siteBounds, `regions[${r}].min`);
      assertInBounds(max, siteBounds, `regions[${r}].max`);
      const vol =
        (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
      if (vol > MAX_LARGE_BLUEPRINT_CELLS) {
        throw new Error(
          `regions[${r}] volume ${vol} exceeds max ${MAX_LARGE_BLUEPRINT_CELLS}`
        );
      }
      const expect = readString(reg.expect, `regions[${r}].expect`, 80);
      const phaseId =
        reg.phaseId === undefined
          ? undefined
          : readString(reg.phaseId, `regions[${r}].phaseId`, 64);
      const properties =
        isRecord(reg.properties) && Object.keys(reg.properties).length > 0
          ? (reg.properties as Readonly<Record<string, string | number | boolean>>)
          : undefined;
      const hollow = reg.hollow === true;
      for (let x = min.x; x <= max.x; x += 1) {
        for (let y = min.y; y <= max.y; y += 1) {
          for (let z = min.z; z <= max.z; z += 1) {
            if (
              hollow &&
              x > min.x &&
              x < max.x &&
              y > min.y &&
              y < max.y &&
              z > min.z &&
              z < max.z
            ) {
              continue;
            }
            const k = cellKey(x, y, z);
            cellMap.set(k, {
              cell: {
                x,
                y,
                z,
                expect,
                ...(properties === undefined ? {} : { properties }),
              },
              ...(phaseId === undefined ? {} : { phaseId }),
            });
          }
        }
      }
    }
  }

  if (parsed.cells !== undefined) {
    if (!Array.isArray(parsed.cells)) {
      throw new Error("cells must be an array");
    }
    if (parsed.cells.length > MAX_LARGE_BLUEPRINT_CELLS) {
      throw new Error(
        `cells length ${parsed.cells.length} exceeds max ${MAX_LARGE_BLUEPRINT_CELLS}`
      );
    }
    const explicitSeen = new Set<string>();
    for (let i = 0; i < parsed.cells.length; i += 1) {
      const entry = parsed.cells[i];
      let coord: SpatialCellCoord;
      let expect: string;
      let phaseId: string | undefined;
      let properties: Readonly<Record<string, string | number | boolean>> | undefined;
      if (Array.isArray(entry) && (entry.length === 4 || entry.length === 5)) {
        coord = readFlexCoord(entry.slice(0, 3), `cells[${i}]`);
        expect = readString(entry[3], `cells[${i}][3]`, 80);
        phaseId =
          entry[4] === undefined
            ? undefined
            : readString(entry[4], `cells[${i}][4]`, 64);
      } else if (isRecord(entry)) {
        coord = readIntCoord(entry, `cells[${i}]`);
        expect = readString(entry.expect, `cells[${i}].expect`, 80);
        phaseId =
          entry.phaseId === undefined
            ? undefined
            : readString(entry.phaseId, `cells[${i}].phaseId`, 64);
        properties =
          isRecord(entry.properties) && Object.keys(entry.properties).length > 0
            ? (entry.properties as Readonly<Record<string, string | number | boolean>>)
            : undefined;
      } else {
        throw new Error(
          `cells[${i}] must be {x,y,z,expect,phaseId?,properties?} or [x,y,z,expect,phaseId?]`
        );
      }
      assertInBounds(coord, siteBounds, `cells[${i}]`);
      const k = cellKey(coord.x, coord.y, coord.z);
      if (explicitSeen.has(k)) {
        throw new Error(`cells[${i}] duplicates coordinate (${k})`);
      }
      explicitSeen.add(k);
      cellMap.set(k, {
        cell: {
          x: coord.x,
          y: coord.y,
          z: coord.z,
          expect,
          ...(properties === undefined ? {} : { properties }),
        },
        ...(phaseId === undefined ? {} : { phaseId }),
      });
    }
  }

  if (cellMap.size === 0) {
    throw new Error("design must define at least one cell via regions[] or cells[]");
  }
  if (cellMap.size > MAX_LARGE_BLUEPRINT_CELLS) {
    throw new Error(
      `expanded blueprint has ${cellMap.size} unique cells, exceeding max ${MAX_LARGE_BLUEPRINT_CELLS}`
    );
  }

  const cells: SpatialBlueprintCell[] = [];
  const validKeys = new Set<string>();
  const taggedByPhase = new Map<string, SpatialCellCoord[]>();
  for (const [k, entry] of cellMap.entries()) {
    validKeys.add(k);
    cells.push(entry.cell);
    if (entry.phaseId !== undefined) {
      const list = taggedByPhase.get(entry.phaseId) ?? [];
      list.push({ x: entry.cell.x, y: entry.cell.y, z: entry.cell.z });
      taggedByPhase.set(entry.phaseId, list);
    }
  }

  if (!isRecord(parsed.route) || !Array.isArray(parsed.route.phases)) {
    throw new Error("route.phases with ordered construction phases is required");
  }

  // Hydrate phase.cells automatically from tagged regions/cells when a phase
  // omits explicit `cells[]` (eliminating duplicate coordinate serialization).
  const normalizedPhases = parsed.route.phases.map((rawPhase, idx) => {
    if (!isRecord(rawPhase)) return rawPhase;
    const pid = typeof rawPhase.phaseId === "string" ? rawPhase.phaseId.trim() : "";
    const derivedCells = taggedByPhase.get(pid);
    const hasExplicitCells =
      Array.isArray(rawPhase.cells) && rawPhase.cells.length > 0;
    if (!hasExplicitCells && (derivedCells === undefined || derivedCells.length === 0)) {
      throw new Error(
        `route.phases[${idx}] ("${pid}") has 0 assigned cells (earlier regions tagged with "${pid}" may have been completely overwritten by later regions[]/cells[]); remove the unused phase or assign distinct cells to it`
      );
    }
    const normalizedVantage =
      rawPhase.suggestedVantage === undefined
        ? undefined
        : readFlexCoord(rawPhase.suggestedVantage, `phase(${pid}).suggestedVantage`);
    return {
      ...rawPhase,
      ...(normalizedVantage === undefined
        ? {}
        : { suggestedVantage: normalizedVantage }),
      ...(!hasExplicitCells && derivedCells !== undefined && derivedCells.length > 0
        ? { cells: derivedCells }
        : {}),
    };
  });

  const parsedRoute = parseSpatialConstructionRoute(
    { ...parsed.route, phases: normalizedPhases },
    validKeys
  );
  return {
    title,
    ...(note === undefined ? {} : { note }),
    cells,
    route: {
      ...parsedRoute,
      designedBy: "subagent:blueprint__design",
    },
  };
}

function buildDesignSystemPrompt(
  domainSpec: BlueprintDesignDomainSpec | undefined
): string {
  const generic = [
    "You are an isolated L5 Spatial Blueprint Architect subagent.",
    "Design a structurally complete 3D integer-cell layout within siteBounds. Match the footprint, height, functional spaces and multi-material composition requested in Design intent. Size each space for its intended use and assign available materials to their roles within the Agent's constraints.",
    "You cannot execute game actions, mutate the world, or alter the Agent's goal.",
    "Rely on observed terrain and the top-surface heightmap. Flag assumptions about unobserved terrain in route.warnings.",
    `Keep all 1..${MAX_LARGE_BLUEPRINT_CELLS} expanded unique cells inside siteBounds. Use exact domain labels for solids, fluids and features, and "empty" for required clearance and openings.`,
    "Use compact inclusive box regions[] and point cells[] for details. A hollow box includes all six faces. Later regions, then cells, replace earlier entries at the same coordinate. Both regions and object cells accept optional properties. A point without properties can use [x,y,z,expect,phaseId].",
    "Tag each region and cell with phaseId. In route.phases give 1..8 ordered, resumable phases with explicit dependsOn edges. The tags supply each phase's cells.",
    'Plan bottom-up support. Where needed, clear obstructions with expect: "empty" and fill uneven foundation gaps from supported ground. For an obstructed future solid, describe clearing it in phase.note. Place lower shells and features before their upper layers. Finish with any requested roof, coverings and interior details, preserving access until the cells behind them are complete.',
    "Give each phase a suggestedVantage outside its target cells, with unobstructed standing space, headroom and footing on observed terrain or a completed support. In phase.note identify where upper layers require stepping onto an elevated vantage or temporary support. Flag unverified access or support in route.warnings.",
    "Return only one JSON object. The example illustrates the format. Choose dimensions, coordinates and material IDs for the actual brief.",
    JSON.stringify({
      title: "Shell with an open doorway",
      note: "The covering leaves the east wall top available for roof access.",
      regions: [
        { min: [10, 70, 20], max: [18, 70, 28], expect: "<foundation_id>", phaseId: "p1_clear_level" },
        { min: [10, 71, 20], max: [18, 73, 28], expect: "<wall_id>", hollow: true, phaseId: "p2_shell" },
        { min: [11, 71, 21], max: [17, 73, 27], expect: "empty", phaseId: "p1_clear_level" },
        { min: [10, 74, 20], max: [17, 74, 28], expect: "<roof_id>", properties: { facing: "north" }, phaseId: "p3_roof_and_openings" },
        { min: [14, 71, 20], max: [14, 72, 20], expect: "empty", phaseId: "p3_roof_and_openings" },
      ],
      cells: [
        { x: 12, y: 71, z: 22, expect: "<feature_id>", phaseId: "p3_roof_and_openings" },
      ],
      route: {
        phases: [
          {
            phaseId: "p1_clear_level",
            title: "Clear and level",
            goal: "Establish a supported floor and clear interior.",
            dependsOn: [],
            suggestedVantage: [14, 71, 20],
          },
          {
            phaseId: "p2_shell",
            title: "Raise the shell",
            dependsOn: ["p1_clear_level"],
            suggestedVantage: [14, 71, 21],
            note: "Work from lower walls up and keep the doorway clear.",
          },
          {
            phaseId: "p3_roof_and_openings",
            title: "Fit the interior and cover the shell",
            dependsOn: ["p2_shell"],
            suggestedVantage: [18, 74, 24],
            note: "Fit the interior detail while access is open. Step onto the finished east wall for the roof edge. Reaching it may require temporary support.",
          },
        ],
        prerequisites: ["Stable ground beneath the foundation"],
        warnings: ["Verify doorway footing and headroom before using the initial stance."],
      },
    }),
  ].join("\n");

  if (domainSpec === undefined) {
    return generic;
  }
  return `${generic}\n\nDomain Design Specification (${domainSpec.domainId} / ${domainSpec.representation}):\n${domainSpec.designPrompt}`;
}

const BLUEPRINT_DESIGN_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    operation: {
      type: "string",
      enum: ["design", "status", "list_jobs"],
    },
    jobId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
    },
    blueprintId: {
      type: "string",
      minLength: 1,
      maxLength: 80,
    },
    intent: {
      type: "string",
      minLength: 1,
      maxLength: 1_000,
    },
    siteBounds: {
      type: "object",
      properties: {
        min: {
          type: "object",
          properties: {
            x: { type: "integer" },
            y: { type: "integer" },
            z: { type: "integer" },
          },
          required: ["x", "y", "z"],
          additionalProperties: false,
        },
        max: {
          type: "object",
          properties: {
            x: { type: "integer" },
            y: { type: "integer" },
            z: { type: "integer" },
          },
          required: ["x", "y", "z"],
          additionalProperties: false,
        },
      },
      required: ["min", "max"],
      additionalProperties: false,
    },
    availableMaterials: {
      type: "array",
      maxItems: 32,
      items: { type: "string", minLength: 1, maxLength: 80 },
    },
    constraints: {
      type: "array",
      maxItems: 16,
      items: { type: "string", minLength: 1, maxLength: 240 },
    },
    actorPosition: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        z: { type: "number" },
      },
      required: ["x", "y", "z"],
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};

/**
 * Formats any active or recently failed/disconnected blueprint-design subagent
 * jobs into a concise factual line for the ephemeral runtime tail so the Main
 * Mind never guesses whether a design subagent is running, failed, or disconnected.
 */
export function formatBlueprintDesignJobsTail(
  jobs: readonly BlueprintDesignJobRecord[]
): string | undefined {
  if (jobs.length === 0) return undefined;
  const latestByBlueprint = new Map<string, BlueprintDesignJobRecord>();
  for (const job of jobs) {
    const existing = latestByBlueprint.get(job.blueprintId);
    if (existing === undefined || job.updatedAt > existing.updatedAt) {
      latestByBlueprint.set(job.blueprintId, job);
    }
  }
  const notable = [...latestByBlueprint.values()]
    .filter((job) => job.status !== "completed")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3);
  if (notable.length === 0) return undefined;
  const lines = [
    "Blueprint design subagent status (facts only; query blueprint__design(operation:\"status\", jobId) before retrying):",
  ];
  for (const job of notable) {
    const detail =
      job.status === "running"
        ? `stage=${job.stage}, attempts=${job.attemptsUsed}`
        : [
            `stage=${job.stage}`,
            ...(job.errorCode === undefined ? [] : [`code=${job.errorCode}`]),
            ...(job.disconnected === true ? ["disconnected=true"] : []),
            ...(job.errorMessage === undefined
              ? []
              : [job.errorMessage.slice(0, 120)]),
          ].join(", ");
    lines.push(
      `  job=${job.jobId} blueprint=${job.blueprintId} status=${job.status} (${detail})`
    );
  }
  return lines.join("\n");
}

export function createBlueprintDesignTool(
  options: BlueprintDesignToolOptions
): RegisteredTool {
  const maxResponseBytes = assertResponseLimit(
    options.maxResponseBytes ?? L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES
  );
  const clock = options.clock ?? Date.now;
  const boundSessionId = options.sessionId;
  const systemPrompt = buildDesignSystemPrompt(options.domainSpec);
  const jobStore = options.jobStore ?? createInMemoryBlueprintDesignJobStore();
  // Live in-memory set of jobs actually running inside THIS runtime instance.
  // Any persisted job marked "running" that is NOT in this map came from a
  // prior crashed/disconnected process and is reconciled honestly to "disconnected".
  const liveJobs = new Map<string, BlueprintDesignJobRecord>();
  let reconciledBoot = false;

  const notifyJobs = async (): Promise<void> => {
    if (options.onJobChanged !== undefined) {
      options.onJobChanged(await jobStore.list());
    }
  };

  const persistJob = async (
    record: BlueprintDesignJobRecord
  ): Promise<BlueprintDesignJobRecord> => {
    if (record.status === "running") {
      liveJobs.set(record.jobId, record);
    } else {
      liveJobs.delete(record.jobId);
    }
    await jobStore.save(record);
    await notifyJobs();
    return record;
  };

  const reconcileOrphanedRunningJobs = async (): Promise<
    readonly BlueprintDesignJobRecord[]
  > => {
    const jobs = await jobStore.list();
    if (reconciledBoot) return jobs;
    reconciledBoot = true;
    let mutated = false;
    const now = clock();
    const out: BlueprintDesignJobRecord[] = [];
    for (const job of jobs) {
      if (job.status === "running" && !liveJobs.has(job.jobId)) {
        const recovered: BlueprintDesignJobRecord = {
          ...job,
          status: "disconnected",
          disconnected: true,
          errorCode: "runtime_disconnected",
          errorMessage: `Runtime ended or disconnected while blueprint design subagent was in stage "${job.stage}"`,
          recoveryNote:
            "No blueprint was silently saved from the interrupted run. Inspect status or invoke blueprint__design again explicitly.",
          updatedAt: now,
          endedAt: now,
        };
        await jobStore.save(recovered);
        out.push(recovered);
        mutated = true;
      } else {
        out.push(job);
      }
    }
    if (mutated) {
      await notifyJobs();
    }
    return out;
  };

  const summarizeJob = (job: BlueprintDesignJobRecord) => ({
    jobId: job.jobId,
    blueprintId: job.blueprintId,
    status: job.status,
    stage: job.stage,
    attemptsUsed: job.attemptsUsed,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    ...(job.endedAt === undefined ? {} : { endedAt: job.endedAt }),
    ...(job.blueprintRevision === undefined
      ? {}
      : { blueprintRevision: job.blueprintRevision }),
    ...(job.errorCode === undefined ? {} : { errorCode: job.errorCode }),
    ...(job.errorMessage === undefined ? {} : { errorMessage: job.errorMessage }),
    ...(job.errors === undefined ? {} : { errors: job.errors }),
    ...(job.warnings === undefined ? {} : { warnings: job.warnings }),
    ...(job.disconnected === undefined ? {} : { disconnected: job.disconnected }),
    ...(job.recoveryNote === undefined ? {} : { recoveryNote: job.recoveryNote }),
  });

  return {
    name: BLUEPRINT_TOOL_NAMES.design,
    description:
      `design (default) needs blueprintId, intent, siteBounds (volume <=${MAX_DESIGN_SITE_VOLUME}). ` +
      `In one synchronous call an isolated architect subagent validates/saves multi-material 3D blueprints (<=${MAX_LARGE_BLUEPRINT_CELLS} cells, optional properties) and ordered resumable route.phases using observed terrain, adapter rules, availableMaterials, constraints and actorPosition. ` +
      "For shelters/buildings, irrigated/terraced plots, enclosures or site leveling. On disconnect read status (jobId/blueprintId/latest) or list_jobs.",
    parameters: BLUEPRINT_DESIGN_PARAMETERS,
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.1.0",
    permissions: [],
    timeoutMs: 60_000,
    handler: async (
      args: Record<string, unknown>,
      context: ToolCallContext
    ): Promise<ToolHandlerResult> => {
      if (context.signal.aborted) {
        return {
          status: "cancelled",
          content: "Blueprint design call was cancelled",
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.design,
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
            "Blueprint design is bound to another Session and cannot use its trusted scope",
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.design,
            errorCode: "blueprint_access_denied",
          },
        };
      }
      try {
        const allJobs = await reconcileOrphanedRunningJobs();
        const operation =
          args.operation === undefined ? "design" : args.operation;

        if (operation === "list_jobs") {
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.design,
            {
              operation: "list_jobs",
              activeCount: liveJobs.size,
              jobs: allJobs.slice(0, 16).map(summarizeJob),
            },
            maxResponseBytes,
            { operation: "list_jobs", jobCount: allJobs.length, activeCount: liveJobs.size }
          );
        }

        if (operation === "status") {
          const requestedJobId =
            args.jobId === undefined
              ? undefined
              : readString(args.jobId, "jobId", 120);
          const requestedBlueprintId =
            args.blueprintId === undefined
              ? undefined
              : readString(args.blueprintId, "blueprintId", 80);
          let found: BlueprintDesignJobRecord | undefined;
          if (requestedJobId !== undefined) {
            found =
              liveJobs.get(requestedJobId) ??
              (await jobStore.get(requestedJobId)) ??
              undefined;
          } else if (requestedBlueprintId !== undefined) {
            found = allJobs.find(
              (job) => job.blueprintId === requestedBlueprintId
            );
          } else {
            found = allJobs[0];
          }
          if (found === undefined) {
            return {
              status: "failed",
              content: boundedMessage(
                requestedJobId !== undefined
                  ? `blueprint design job ${requestedJobId} not found`
                  : requestedBlueprintId !== undefined
                    ? `no blueprint design job recorded for blueprint ${requestedBlueprintId}`
                    : "no blueprint design jobs recorded yet"
              ),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.design,
                errorCode: "not_found",
              },
            };
          }
          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.design,
            {
              operation: "status",
              job: summarizeJob(found),
            },
            maxResponseBytes,
            {
              operation: "status",
              jobId: found.jobId,
              jobStatus: found.status,
              blueprintId: found.blueprintId,
            }
          );
        }

        if (operation !== "design") {
          throw new DesignInputError(
            `unsupported blueprint__design operation: ${String(operation)}`
          );
        }

        const blueprintId = readString(args.blueprintId, "blueprintId", 80);
        const intent = readString(args.intent, "intent", 1_000);
        const siteBounds = readSiteBounds(args.siteBounds);
        const availableMaterials = readOptionalStringArray(
          args.availableMaterials,
          "availableMaterials",
          32,
          80
        );
        const constraints = readOptionalStringArray(
          args.constraints,
          "constraints",
          16,
          240
        );
        const actorPosition = readOptionalFiniteCoord(
          args.actorPosition,
          "actorPosition"
        );

        // Guard against duplicate concurrent subagent launches.
        const runningSameOrAny =
          [...liveJobs.values()].find((j) => j.blueprintId === blueprintId) ??
          [...liveJobs.values()][0];
        if (runningSameOrAny !== undefined) {
          const busyPayload = JSON.stringify({
            designed: false,
            errorCode: "design_already_running",
            activeJob: summarizeJob(runningSameOrAny),
            note: `A blueprint design subagent (${runningSameOrAny.jobId} for "${runningSameOrAny.blueprintId}") is already running in stage "${runningSameOrAny.stage}". Do not submit duplicate requests; query blueprint__design(operation:"status", jobId:"${runningSameOrAny.jobId}") instead.`,
          });
          return {
            status: "failed",
            content:
              Buffer.byteLength(busyPayload, "utf8") <= maxResponseBytes
                ? busyPayload
                : boundedMessage(
                    `Blueprint design job ${runningSameOrAny.jobId} is already running`
                  ),
            metadata: {
              toolName: BLUEPRINT_TOOL_NAMES.design,
              errorCode: "design_already_running",
              jobId: runningSameOrAny.jobId,
            },
          };
        }

        const existing = await options.store.get(blueprintId);
        if (existing === null) {
          const all = await options.store.list();
          if (all.length >= MAX_SPATIAL_BLUEPRINTS) {
            return {
              status: "failed",
              content: boundedMessage(
                `blueprint limit (${MAX_SPATIAL_BLUEPRINTS}) reached; delete an unused blueprint first`
              ),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.design,
                errorCode: "limit_reached",
              },
            };
          }
        }

        const jobId = `bpd_${randomUUID()}`;
        const startedAt = clock();
        let currentJob: BlueprintDesignJobRecord = await persistJob({
          jobId,
          blueprintId,
          intent,
          siteBounds,
          status: "running",
          stage: "reading_site",
          attemptsUsed: 0,
          startedAt,
          updatedAt: startedAt,
        });

        try {
          const observedCells =
            options.readObservedRegion !== undefined
              ? await options.readObservedRegion(siteBounds, context.signal)
              : [];
          const siteSummary = summarizeObservedSiteForDesign(
            siteBounds,
            observedCells
          );

          const briefLines: string[] = [
            `Blueprint ID: ${blueprintId}`,
            `Design intent: ${intent}`,
            `Site bounds: min=(${siteBounds.min.x},${siteBounds.min.y},${siteBounds.min.z}) max=(${siteBounds.max.x},${siteBounds.max.y},${siteBounds.max.z})`,
            ...(actorPosition === undefined
              ? []
              : [
                  `Actor position: (${actorPosition.x.toFixed(1)},${actorPosition.y.toFixed(1)},${actorPosition.z.toFixed(1)})`,
                ]),
            ...(availableMaterials === undefined || availableMaterials.length === 0
              ? []
              : [`Available materials/tools: ${availableMaterials.join(", ")}`]),
            ...(constraints === undefined || constraints.length === 0
              ? []
              : [
                  "Agent constraints:",
                  ...constraints.map((item) => `- ${item}`),
                ]),
            "",
            "Observed site terrain (facts only; unobserved cells are unknown):",
            siteSummary,
          ];

          const messages: Array<{
            id: string;
            role: "system" | "user" | "assistant";
            content: string;
            createdAt: number;
          }> = [
            {
              id: `bpd_sys_${randomUUID()}`,
              role: "system",
              content: systemPrompt,
              createdAt: clock(),
            },
            {
              id: `bpd_usr_${randomUUID()}`,
              role: "user",
              content: briefLines.join("\n"),
              createdAt: clock(),
            },
          ];

          let accepted: ParsedSubagentDesign | null = null;
          let finalWarnings: string[] = [];
          let lastErrors: string[] = [];
          let attemptsUsed = 0;

          for (let attempt = 1; attempt <= MAX_DESIGN_SUBAGENT_ATTEMPTS; attempt += 1) {
            if (context.signal.aborted) {
              const now = clock();
              currentJob = await persistJob({
                ...currentJob,
                status: "cancelled",
                attemptsUsed,
                errorCode: "cancelled",
                errorMessage: "Blueprint design subagent was cancelled before completion",
                updatedAt: now,
                endedAt: now,
              });
              return {
                status: "cancelled",
                content: JSON.stringify({
                  designed: false,
                  jobId,
                  status: "cancelled",
                  stage: currentJob.stage,
                  errorCode: "cancelled",
                }),
                metadata: {
                  toolName: BLUEPRINT_TOOL_NAMES.design,
                  errorCode: "cancelled",
                  jobId,
                },
              };
            }
            attemptsUsed = attempt;
            currentJob = await persistJob({
              ...currentJob,
              stage: attempt === 1 ? "generating" : "repairing",
              attemptsUsed,
              updatedAt: clock(),
            });

            const response = await options.model.generate(
              {
                requestId: `bpd_${randomUUID()}`,
                model: options.modelName,
                messages: [...messages],
                tools: [],
                maxOutputTokens: DESIGN_SUBAGENT_MAX_OUTPUT_TOKENS,
                ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
              },
              context.signal
            );
            currentJob = await persistJob({
              ...currentJob,
              stage: "validating",
              attemptsUsed,
              updatedAt: clock(),
            });

            const rawOutput = response.content ?? "";
            if (response.finishReason === "length") {
              lastErrors = [
                "output_truncated: subagent hit maxOutputTokens before completing JSON; use compact regions[] + phaseId tags instead of listing every cell individually",
              ];
              if (attempt < MAX_DESIGN_SUBAGENT_ATTEMPTS) {
                messages.push(
                  {
                    id: `bpd_asst_${randomUUID()}`,
                    role: "assistant",
                    content: rawOutput.slice(0, 2_000),
                    createdAt: clock(),
                  },
                  {
                    id: `bpd_fix_${randomUUID()}`,
                    role: "user",
                    content:
                      "Your previous response was truncated mid-JSON (finishReason=length). Use compact box `regions[]` with `phaseId` tags and minimal point `cells[]` overrides (do NOT repeat coordinates inside `route.phases[]`), and return ONLY the complete valid JSON object.",
                    createdAt: clock(),
                  }
                );
              }
              continue;
            }
            let candidate: ParsedSubagentDesign;
            try {
              candidate = parseSubagentDesignOutput(rawOutput, siteBounds);
            } catch (parseError) {
              const msg = errorMessage(parseError);
              lastErrors = [`schema_error: ${msg}`];
              if (attempt < MAX_DESIGN_SUBAGENT_ATTEMPTS) {
                messages.push(
                  {
                    id: `bpd_asst_${randomUUID()}`,
                    role: "assistant",
                    content: rawOutput.slice(0, 6_000),
                    createdAt: clock(),
                  },
                  {
                    id: `bpd_fix_${randomUUID()}`,
                    role: "user",
                    content: `Your JSON output failed validation:\n- ${msg}\nReturn ONLY a corrected valid JSON object matching the exact schema and siteBounds.`,
                    createdAt: clock(),
                  }
                );
              }
              continue;
            }

            const domainIssues =
              options.domainSpec?.validateDesign?.({
                title: candidate.title,
                cells: candidate.cells,
                phases: candidate.route.phases,
                observedCells,
              }) ?? [];
            const blockingErrors = domainIssues.filter(
              (issue) => issue.severity === "error"
            );
            const warnings = domainIssues
              .filter((issue) => issue.severity === "warning")
              .map((issue) =>
                issue.cell === undefined
                  ? `[${issue.code}] ${issue.message}`
                  : `[${issue.code}] (${issue.cell.x},${issue.cell.y},${issue.cell.z}): ${issue.message}`
              );

            if (blockingErrors.length > 0) {
              lastErrors = blockingErrors.map((issue) =>
                issue.cell === undefined
                  ? `[${issue.code}] ${issue.message}`
                  : `[${issue.code}] (${issue.cell.x},${issue.cell.y},${issue.cell.z}): ${issue.message}`
              );
              if (attempt < MAX_DESIGN_SUBAGENT_ATTEMPTS) {
                messages.push(
                  {
                    id: `bpd_asst_${randomUUID()}`,
                    role: "assistant",
                    content: rawOutput.slice(0, 6_000),
                    createdAt: clock(),
                  },
                  {
                    id: `bpd_fix_${randomUUID()}`,
                    role: "user",
                    content: [
                      "Domain feasibility validation rejected this blueprint with the following errors:",
                      ...lastErrors.map((line) => `- ${line}`),
                      "Revise the blueprint and route to resolve every error and return ONLY the corrected JSON object.",
                    ].join("\n"),
                    createdAt: clock(),
                  }
                );
              }
              continue;
            }

            accepted = candidate;
            finalWarnings = warnings;
            break;
          }

          if (accepted === null) {
            const now = clock();
            await persistJob({
              ...currentJob,
              status: "failed",
              stage: "validating",
              attemptsUsed,
              errorCode: "design_validation_failed",
              errorMessage: lastErrors[0] ?? "blueprint validation failed",
              errors: lastErrors,
              updatedAt: now,
              endedAt: now,
            });
            const failurePayload = JSON.stringify({
              designed: false,
              jobId,
              blueprintId,
              status: "failed",
              stage: "validating",
              errorCode: "design_validation_failed",
              attemptsUsed,
              errors: lastErrors,
              note: "The blueprint design subagent did not produce a valid design within its attempt bound. You may inspect this job via operation:\"status\", adjust siteBounds/constraints and retry, or author cells directly with blueprint__plan(operation:\"define\").",
            });
            return {
              status: "failed",
              content:
                Buffer.byteLength(failurePayload, "utf8") <= maxResponseBytes
                  ? failurePayload
                  : boundedMessage(`Blueprint design failed: ${lastErrors.join("; ")}`),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.design,
                errorCode: "design_validation_failed",
                jobId,
                attemptsUsed,
              },
            };
          }

          currentJob = await persistJob({
            ...currentJob,
            stage: "persisting",
            attemptsUsed,
            updatedAt: clock(),
          });

          const mergedWarnings = [
            ...(accepted.route.warnings ?? []),
            ...finalWarnings,
          ].slice(0, 16);
          const finalRoute: SpatialConstructionRoute = {
            phases: accepted.route.phases,
            ...(accepted.route.prerequisites === undefined
              ? {}
              : { prerequisites: accepted.route.prerequisites }),
            ...(mergedWarnings.length === 0 ? {} : { warnings: mergedWarnings }),
            designedBy: "subagent:blueprint__design",
          };
          const derived = buildBlueprintMetadata(accepted.cells);
          const savedAt = clock();
          const baseRecord: SpatialBlueprintRecord = {
            blueprintId,
            revision: (existing?.revision ?? 0) + 1,
            title: accepted.title,
            ...(accepted.note === undefined ? {} : { note: accepted.note }),
            status: "planned",
            bounds: derived.bounds,
            cells: accepted.cells,
            solidCount: derived.solidCount,
            emptyCount: derived.emptyCount,
            countsByExpect: derived.countsByExpect,
            route: finalRoute,
            updatedAt: savedAt,
          };
          const liveReconcile =
            observedCells.length > 0
              ? reconcileBlueprintData(
                  baseRecord,
                  actorPosition === undefined ? {} : { actorPosition },
                  observedCells
                )
              : undefined;
          const initialProgress = {
            blueprintId,
            revision: baseRecord.revision,
            status: (liveReconcile?.complete ? "completed" : "planned") as SpatialBlueprintRecord["status"] & string,
            ...(liveReconcile?.resumePhase !== undefined
              ? { currentPhaseId: liveReconcile.resumePhase.phaseId }
              : finalRoute.phases[0] !== undefined
                ? { currentPhaseId: finalRoute.phases[0].phaseId }
                : {}),
            ...(liveReconcile !== undefined ? { lastReconciledAt: savedAt } : {}),
            totalCells: baseRecord.cells.length,
            matchedCells: liveReconcile?.counts.matched ?? 0,
            missingCells: liveReconcile?.counts.missing ?? 0,
            misplacedCells: liveReconcile?.counts.misplaced ?? 0,
            unobservedCells: liveReconcile?.counts.unobserved ?? baseRecord.cells.length,
            ...(liveReconcile?.phaseProgress !== undefined
              ? { phases: liveReconcile.phaseProgress }
              : {
                  phases: finalRoute.phases.map((p) => ({
                    phaseId: p.phaseId,
                    title: p.title,
                    status: "pending" as const,
                    total: p.cells.length,
                    matched: 0,
                    missing: 0,
                    misplaced: 0,
                    unobserved: p.cells.length,
                  })),
                }),
            updatedAt: savedAt,
          };
          const record: SpatialBlueprintRecord = {
            ...baseRecord,
            progress: initialProgress,
          };
          await options.store.save(record);
          if (options.onChanged !== undefined) {
            options.onChanged(await options.store.list());
          }
          await persistJob({
            ...currentJob,
            status: "completed",
            stage: "finished",
            attemptsUsed,
            blueprintRevision: record.revision,
            ...(mergedWarnings.length === 0 ? {} : { warnings: mergedWarnings }),
            updatedAt: savedAt,
            endedAt: savedAt,
          });

          return boundedResponse(
            BLUEPRINT_TOOL_NAMES.design,
            {
              designed: true,
              jobId,
              blueprintId: record.blueprintId,
              revision: record.revision,
              status: record.status,
              title: record.title,
              ...(record.note === undefined ? {} : { note: record.note }),
              ...(options.domainSpec === undefined
                ? {}
                : { domainId: options.domainSpec.domainId }),
              attemptsUsed,
              bounds: record.bounds,
              totalCells: record.cells.length,
              countsByExpect: record.countsByExpect,
              route: {
                phases: finalRoute.phases.map((phase) => ({
                  phaseId: phase.phaseId,
                  title: phase.title,
                  ...(phase.goal === undefined ? {} : { goal: phase.goal }),
                  ...(phase.dependsOn === undefined || phase.dependsOn.length === 0
                    ? {}
                    : { dependsOn: phase.dependsOn }),
                  cellCount: phase.cells.length,
                  ...(phase.suggestedVantage === undefined
                    ? {}
                    : { suggestedVantage: phase.suggestedVantage }),
                  ...(phase.note === undefined ? {} : { note: phase.note }),
                })),
                ...(finalRoute.prerequisites === undefined
                  ? {}
                  : { prerequisites: finalRoute.prerequisites }),
                ...(finalRoute.warnings === undefined
                  ? {}
                  : { warnings: finalRoute.warnings }),
              },
              ...(liveReconcile === undefined
                ? {}
                : {
                    initialReconciliation: {
                      complete: liveReconcile.complete,
                      counts: liveReconcile.counts,
                      ...(liveReconcile.resumePhase === undefined
                        ? {}
                        : { resumePhase: liveReconcile.resumePhase }),
                    },
                  }),
              nextHint:
                'Review this blueprint and route. Call blueprint__plan(operation:"next_batch", blueprintId, actorPosition?) to fetch small reachable work slices and persist progress without bloating context, operation:"get_phase" to inspect a specific phase, operation:"pause" to pause for a detour, operation:"resume" to continue, or operation:"abandon" to drop it.',
            },
            maxResponseBytes,
            {
              operation: "design",
              jobId,
              blueprintId: record.blueprintId,
              revision: record.revision,
              totalCells: record.cells.length,
              phaseCount: finalRoute.phases.length,
              attemptsUsed,
            }
          );
        } catch (subagentError) {
          const classified = classifySubagentError(
            subagentError,
            context.signal.aborted
          );
          const now = clock();
          const recorded = await persistJob({
            ...currentJob,
            status: classified.status,
            errorCode: classified.errorCode,
            errorMessage: classified.message,
            disconnected: classified.disconnected,
            updatedAt: now,
            endedAt: now,
          });
          const payload = JSON.stringify({
            designed: false,
            jobId: recorded.jobId,
            blueprintId,
            status: recorded.status,
            stage: recorded.stage,
            errorCode: recorded.errorCode,
            errorMessage: recorded.errorMessage,
            disconnected: recorded.disconnected,
            attemptsUsed: recorded.attemptsUsed,
            note: `Subagent stopped at stage "${recorded.stage}" with status "${recorded.status}" (${recorded.errorCode}). No blueprint was silently saved; inspect with blueprint__design(operation:"status", jobId:"${recorded.jobId}") or retry explicitly.`,
          });
          return {
            status: classified.status === "cancelled" ? "cancelled" : "failed",
            content:
              Buffer.byteLength(payload, "utf8") <= maxResponseBytes
                ? payload
                : boundedMessage(
                    `Blueprint design ${classified.status} at ${recorded.stage}: ${classified.message}`
                  ),
            metadata: {
              toolName: BLUEPRINT_TOOL_NAMES.design,
              errorCode: classified.errorCode,
              jobId: recorded.jobId,
              stage: recorded.stage,
              disconnected: classified.disconnected,
            },
          };
        }
      } catch (error) {
        if (error instanceof DesignInputError) {
          return {
            status: "failed",
            content: `Blueprint design arguments are invalid: ${boundedMessage(error.message)}`,
            metadata: {
              toolName: BLUEPRINT_TOOL_NAMES.design,
              errorCode: "invalid_arguments",
            },
          };
        }
        return failureResult(
          error instanceof Error ? error : new Error(errorMessage(error)),
          BLUEPRINT_TOOL_NAMES.design,
          "Blueprint design"
        );
      }
    },
  };
}

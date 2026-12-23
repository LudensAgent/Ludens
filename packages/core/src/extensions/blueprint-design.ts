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
 * - runs one background design at a time, independently of the caller's turn,
 *   with status, listing, explicit cancellation and a worker deadline,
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
} from "@ludensagent/core/extensions/l5-tool-support.ts";
import {
  BLUEPRINT_TOOL_NAMES,
  MAX_LARGE_BLUEPRINT_CELLS,
  MAX_SPATIAL_BLUEPRINTS,
  buildBlueprintMetadata,
  compileBlueprintEquivalentMaterialRules,
  compileBlueprintInPlaceTransformations,
  compileBlueprintSubgradeMaterialRules,
  normalizeBlueprintSpaceId,
  parseSpatialConstructionRoute,
  readBlueprintCellRole,
  reconcileBlueprintInitialProgress,
  summarizeObservedSiteForDesign,
  withBlueprintProgress,
  type BlueprintCultivationRules,
  type BlueprintEquivalentMaterialGroup,
  type BlueprintInPlaceTransformation,
  type BlueprintPlacementStateRules,
  type SpatialBlueprintBounds,
  type SpatialBlueprintCell,
  type SpatialBlueprintObservedCell,
  type SpatialBlueprintProgress,
  type SpatialBlueprintRecord,
  type SpatialBlueprintStore,
  type SpatialCellCoord,
  type SpatialConstructionPhase,
  type SpatialConstructionRoute,
} from "@ludensagent/core/extensions/blueprint-tools.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type { ReasoningRequest } from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

const MAX_DESIGN_SITE_VOLUME = 32_768;
const HOLLOW_SPAN_BELOW_COLUMN_THRESHOLD = 4;
const MAX_EXISTING_BRIEF_MATERIALS = 12;
const MAX_EXISTING_BRIEF_PHASES = 8;
export const MAX_DESIGN_SUBAGENT_ATTEMPTS = 4;
const MAX_TRUNCATION_RECOVERY_ATTEMPTS = 1;
export const MAX_REPAIR_DRAFT_CHARS = 32_000;
const MAX_RECENT_FAILED_DRAFTS = 8;
const RECENT_FAILED_DRAFT_TTL_MS = 15 * 60_000;
const MIN_REUSABLE_DRAFT_CHARS = 100;
export const DESIGN_SUBAGENT_MAX_OUTPUT_TOKENS = 16_384 * 4;
/** Total worker deadline in milliseconds across generation, truncation recovery, and validation repair. */
export const DEFAULT_DESIGN_SUBAGENT_TIMEOUT_MS = 600_000;
/** Model request timeout cap in milliseconds for each design attempt. */
export const DEFAULT_DESIGN_ATTEMPT_TIMEOUT_MS = 300_000;
export const DEFAULT_DESIGN_THINKING_GUIDANCE =
  'Hidden reasoning ONLY (Thinking budget STRICT <=120 words, max 4 short plain-prose sentences; NEVER self-debate, second-guess, or verify cell-by-cell with "wait", "actually", "hmm", "maybe", "let me check", or "recheck").\n' +
  "Sentence 1: pick footprint, dominant surface y, and silhouette matching Design intent.\n" +
  "Sentence 2: state compact box regions[], architectural hierarchy & lived-in details matching intent, and functional zones.\n" +
  "Sentence 3: state 3-5 ordered phases, clearance/support/access, and unobstructed vantages.\n" +
  "Sentence 4: STOP thinking immediately and emit the single valid JSON object.";
export const DEFAULT_DESIGN_REPAIR_THINKING_GUIDANCE =
  "Hidden reasoning ONLY (STRICT <=50 words, max 2 short sentences; NEVER self-debate or redesign).\n" +
  "Sentence 1: exact region/cell/phase change fixing each listed error.\n" +
  "Sentence 2: STOP thinking and emit the repaired JSON object immediately.";
const MAX_STORED_DESIGN_JOBS = 32;
const RECENT_DESIGN_FAILURE_MS = 2 * 60_000;
const RECENT_TERMINAL_DESIGN_JOB_WINDOW_MS = 30 * 60_000;
const DESIGN_NOTIFICATION_GUIDANCE =
  'You are automatically notified on completion or failure. Do not poll blueprint__design(operation:"status") to check progress. Use status for details after a notice or to diagnose a specific issue.';
const MAX_DESIGN_REGIONS = 160;

/** Canonical game-agnostic 3D voxel blueprint payload exchanged with codecs. */
export interface CanonicalSpatialBlueprint {
  readonly blueprintId: string;
  readonly title: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly cells: readonly SpatialBlueprintCell[];
}

/**
 * Adapter-provided serialization for `blueprint.<fileExtension>`.
 */
export interface BlueprintFormatCodec {
  /** Stable codec identifier (e.g. "palette-rle.v1"). */
  readonly formatId: string;
  /** File extension without a leading dot (e.g. "schematic.json"). */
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
    const palette: Pick<SpatialBlueprintCell, "expect" | "properties" | "role">[] = [];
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
      const pKey = JSON.stringify([cell.expect, propKey, cell.role]);
      let idx = paletteKeyToIndex.get(pKey);
      if (idx === undefined) {
        idx = palette.length + 1; // 0 = omitted cell
        paletteKeyToIndex.set(pKey, idx);
        palette.push({
          expect: cell.expect,
          ...(cell.role === undefined ? {} : { role: cell.role }),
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
    const palette = raw.palette.map((entry, index) => {
      if (!isRecord(entry) || typeof entry.expect !== "string") {
        throw new Error(`palette[${index}].expect must be a material label`);
      }
      const { expect, properties } = entry;
      const role = readBlueprintCellRole(entry.role, expect, `palette[${index}].role`, "storage");
      return {
        expect,
        ...(role === undefined ? {} : { role }),
        ...(properties === undefined ? {} : { properties: properties as SpatialBlueprintCell["properties"] }),
      };
    });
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
              ...entry,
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
  /** Stable adapter domain identifier. */
  readonly domainId: string;
  /** Spatial representation kind (for example "voxel-3d"). */
  readonly representation: string;
  /**
   * Factual game-mechanics design rules, material/label vocabulary, and
   * structural/functional criteria injected into the Subagent system prompt.
   * Must remain factual mechanics & criteria, never hardcoded walkthroughs.
   */
  readonly designPrompt: string;
  /** Observed domain labels for cover that provides no structural support. */
  readonly nonSupportingLabels?: readonly string[];
  /** Observed fluid surfaces reported in site scans and excluded from apron grading. */
  readonly fluidLabels?: readonly string[];
  readonly inPlaceTransformations?: readonly BlueprintInPlaceTransformation[];
  readonly equivalentMaterialGroups?: readonly BlueprintEquivalentMaterialGroup[];
  readonly cultivationRules?: BlueprintCultivationRules;
  /** Additional observed material labels accepted for cells with role "subgrade". */
  readonly subgradeMaterialGroup?: BlueprintEquivalentMaterialGroup;
  /** Occupied fixture/furnishing labels that satisfy `"empty"` blueprint clearance cells without being flagged as misplaced or scheduled for removal. */
  readonly toleratedEmptyLabels?: readonly string[];
  /** Optional placement orientation and state reconciliation rules for this domain. */
  readonly placementStateRules?: BlueprintPlacementStateRules;
  /**
   * Optional adapter-emitted failure reason codes that indicate raw cell-placement
   * geometry blockers (such as body overlap or blocked support faces) rather than
   * generic gathering or navigation failures.
   */
  readonly placementGeometryFailureReasons?: readonly string[];
  /**
   * Optional deterministic pre-validation normalizer (for example, backfilling
   * observed footing cavities inside `siteBounds` with domain subgrade before
   * static validation). Must not silently rewrite explicit architectural cells
   * or fabricate cells outside `siteBounds`.
   */
  readonly normalizeDesign?: (input: {
    readonly title: string;
    readonly cells: readonly SpatialBlueprintCell[];
    readonly route: SpatialConstructionRoute;
    readonly observedCells?: readonly SpatialBlueprintObservedCell[];
    readonly siteBounds?: SpatialBlueprintBounds;
  }) => {
    readonly cells: readonly SpatialBlueprintCell[];
    readonly route: SpatialConstructionRoute;
  };
  /**
   * Optional domain-specific static feasibility validator executed on every
   * Subagent design before persistence. Errors trigger bounded repair passes
   * and block invalid persistence; warnings are surfaced honestly to the Mind.
   */
  readonly validateDesign?: (input: {
    readonly title: string;
    readonly cells: readonly SpatialBlueprintCell[];
    readonly phases?: readonly SpatialConstructionPhase[];
    readonly observedCells?: readonly SpatialBlueprintObservedCell[];
    readonly siteBounds?: SpatialBlueprintBounds;
  }) => readonly BlueprintDesignValidationIssue[];
  /**
   * Optional adapter codec used by the directory store to persist
   * `blueprint.<fileExtension>` independently from route/progress.
   */
  readonly codec?: BlueprintFormatCodec;
}

export interface BlueprintDesignToolOptions {
  readonly store: SpatialBlueprintStore;
  readonly resolveSpaceId?: () => string | undefined | Promise<string | undefined>;
  readonly jobStore?: BlueprintDesignJobStore;
  readonly model: ModelProvider;
  readonly modelName: string;
  readonly reasoning?: ReasoningRequest;
  /** Overrides reasoning only on attempt 1 without a reused draft. Defaults to reasoning. */
  readonly initialReasoning?: ReasoningRequest;
  /** Appended to the initial brief unless the first request disables reasoning. Pass "" to opt out. */
  readonly thinkingGuidance?: string;
  /** Appended to repair prompts unless reasoning is disabled. Pass "" to opt out. */
  readonly repairThinkingGuidance?: string;
  readonly domainSpec?: BlueprintDesignDomainSpec;
  readonly readObservedRegion?: (
    bounds: SpatialBlueprintBounds,
    signal?: AbortSignal
  ) => Promise<readonly SpatialBlueprintObservedCell[]>;
  readonly sessionId?: string;
  readonly maxResponseBytes?: number;
  /** Worker deadline in milliseconds, independent of the calling turn. Defaults to 600,000 with a minimum of 100. */
  readonly maxDurationMs?: number;
  readonly clock?: () => number;
  readonly onChanged?: (records: readonly SpatialBlueprintRecord[]) => void;
  readonly onJobChanged?: (jobs: readonly BlueprintDesignJobRecord[]) => void;
  /** Receives a persisted terminal job and its blueprint on success. Shutdown suppresses delivery. */
  readonly onJobCompleted?: (record: BlueprintDesignJobRecord, blueprint?: SpatialBlueprintRecord) => void;
}

export interface BlueprintDesignSubagentHandle {
  readonly tool: RegisteredTool;
  /** Mark interrupted jobs from a prior runtime as disconnected and return the current records. */
  reconcileDisconnected(): Promise<readonly BlueprintDesignJobRecord[]>;
  readActiveCount(): number;
  /** Stop accepting work, abort the current worker, and wait for its final writes. */
  dispose(): Promise<void>;
}

interface ActiveDesignJob {
  readonly controller: AbortController;
  readonly worker: Promise<void>;
  record: BlueprintDesignJobRecord;
  cancelledByAgent: boolean;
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

function normalizeOptionalText(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new DesignInputError(`${label} must be a non-empty string`);
  }
  return value.trim().slice(0, maxLength).trimEnd() || undefined;
}

function normalizeOptionalStringList(value: unknown, label: string, maxLength: number, maxItems = 24): unknown {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) return value;
  const out = value
    .flatMap((item, index) => {
      const normalized = normalizeOptionalText(item, `${label}[${index}]`, maxLength);
      return normalized === undefined ? [] : [normalized];
    })
    .slice(0, maxItems);
  return out.length === 0 ? undefined : out;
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

function stripTrailingJsonCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next]!)) next += 1;
      if (text[next] === "}" || text[next] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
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
  const slice = candidate.slice(firstBrace, lastBrace + 1);
  try {
    return JSON.parse(slice);
  } catch (parseError) {
    const cleaned = stripTrailingJsonCommas(slice);
    if (cleaned === slice) throw parseError;
    return JSON.parse(cleaned);
  }
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

/**
 * Removes redundant unobserved `role: "subgrade"` cells that lie beneath an
 * observed solid terrain cap with no intervening observed cavity or planned
 * excavation. This lets architects declare compact subgrade backfill boxes over
 * irregular terrain pits without colliding with buried unobserved underground
 * layers.
 */
export function pruneBuriedUnobservedSubgrade(
  candidate: {
    readonly cells: readonly SpatialBlueprintCell[];
    readonly route: SpatialConstructionRoute;
  },
  observedCells: readonly SpatialBlueprintObservedCell[],
  nonSupportingLabels?: ReadonlySet<string>,
  fluidLabels?: ReadonlySet<string>,
): {
  readonly cells: readonly SpatialBlueprintCell[];
  readonly route: SpatialConstructionRoute;
  readonly prunedCount: number;
} {
  if (observedCells.length === 0 || candidate.cells.length === 0) {
    return { ...candidate, prunedCount: 0 };
  }
  const observedByKey = new Map<string, SpatialBlueprintObservedCell>();
  const maxObservedYByCol = new Map<string, number>();
  for (const obs of observedCells) {
    if (obs.status !== "observed" || (!obs.empty && obs.actual === null)) continue;
    observedByKey.set(cellKey(obs.x, obs.y, obs.z), obs);
    const colKey = `${obs.x},${obs.z}`;
    const prevMax = maxObservedYByCol.get(colKey);
    if (prevMax === undefined || obs.y > prevMax) maxObservedYByCol.set(colKey, obs.y);
  }
  if (observedByKey.size === 0) return { ...candidate, prunedCount: 0 };

  const plannedByKey = new Map(candidate.cells.map((cell) => [cellKey(cell.x, cell.y, cell.z), cell]));
  const isNonSolidExpect = (expect: string): boolean =>
    expect === "empty" ||
    nonSupportingLabels?.has(expect) === true ||
    fluidLabels?.has(expect) === true;

  const prunedKeys = new Set<string>();
  for (const cell of candidate.cells) {
    if (cell.role !== "subgrade" || isNonSolidExpect(cell.expect)) continue;
    const key = cellKey(cell.x, cell.y, cell.z);
    if (observedByKey.has(key)) continue;
    const maxObsY = maxObservedYByCol.get(`${cell.x},${cell.z}`);
    if (maxObsY === undefined || maxObsY <= cell.y) continue;
    for (let py = cell.y + 1; py <= maxObsY; py += 1) {
      const aboveKey = cellKey(cell.x, py, cell.z);
      const plannedAbove = plannedByKey.get(aboveKey);
      if (plannedAbove !== undefined && isNonSolidExpect(plannedAbove.expect)) {
        break;
      }
      const obsAbove = observedByKey.get(aboveKey);
      if (obsAbove === undefined) continue;
      if (
        obsAbove.empty ||
        obsAbove.actual === null ||
        isNonSolidExpect(obsAbove.actual)
      ) {
        break;
      }
      prunedKeys.add(key);
      break;
    }
  }
  if (prunedKeys.size === 0 || prunedKeys.size >= candidate.cells.length) {
    return { ...candidate, prunedCount: 0 };
  }

  const keptCells = candidate.cells.filter((cell) => !prunedKeys.has(cellKey(cell.x, cell.y, cell.z)));
  const droppedDeps = new Map<string, readonly string[]>();
  const keptPhases: SpatialConstructionPhase[] = [];
  for (const phase of candidate.route.phases) {
    const filtered = phase.cells.filter((cell) => !prunedKeys.has(cellKey(cell.x, cell.y, cell.z)));
    if (filtered.length === 0) {
      droppedDeps.set(phase.phaseId, phase.dependsOn ?? []);
      continue;
    }
    keptPhases.push({ ...phase, cells: filtered });
  }
  if (keptPhases.length === 0) {
    return { ...candidate, prunedCount: 0 };
  }
  const resolveDep = (depId: string, seen: Set<string>): readonly string[] => {
    const inherited = droppedDeps.get(depId);
    if (inherited === undefined) return [depId];
    if (seen.has(depId)) return [];
    seen.add(depId);
    return inherited.flatMap((next) => resolveDep(next, seen));
  };
  const finalPhases: SpatialConstructionPhase[] =
    droppedDeps.size === 0
      ? keptPhases
      : keptPhases.map((phase) => {
          if (!phase.dependsOn?.length) return phase;
          const remapped = [
            ...new Set(
              phase.dependsOn
                .flatMap((dep) => resolveDep(dep, new Set()))
                .filter((dep) => dep !== phase.phaseId)
            ),
          ];
          const { dependsOn: _old, ...rest } = phase;
          return remapped.length > 0 ? { ...rest, dependsOn: remapped } : rest;
        });

  return {
    cells: keptCells,
    route: { ...candidate.route, phases: finalPhases },
    prunedCount: prunedKeys.size,
  };
}

/** Captures observed footing inside the delegated site so structural damage can be verified later. */
export function augmentDesignWithObservedSubgrade(input: {
  cells: readonly SpatialBlueprintCell[];
  route: SpatialConstructionRoute;
  observedCells: readonly SpatialBlueprintObservedCell[];
  siteBounds: SpatialBlueprintBounds;
  nonSupportingLabels?: ReadonlySet<string>;
  equivalentPlaceWithByTarget?: ReadonlyMap<string, string>;
  subgradeMaterials?: ReadonlySet<string>;
  defaultSubgradePlaceWith?: string;
}): { cells: readonly SpatialBlueprintCell[]; route: SpatialConstructionRoute } {
  const { route, siteBounds: { min, max }, nonSupportingLabels, equivalentPlaceWithByTarget,
    subgradeMaterials, defaultSubgradePlaceWith } = input;
  const cells = input.cells.map((cell) => {
    const expect = cell.expect === "empty" ? cell.expect : equivalentPlaceWithByTarget?.get(cell.expect) ?? cell.expect;
    return expect === cell.expect ? cell : { ...cell, expect };
  });
  const plannedKeys = new Set(cells.map(({ x, y, z }) => cellKey(x, y, z)));
  const observedByKey = new Map(input.observedCells.filter(({ status }) => status === "observed")
    .map((cell) => [cellKey(cell.x, cell.y, cell.z), cell]));
  const supportingMaterial = (key: string): string | undefined => {
    const cell = observedByKey.get(key);
    return cell === undefined || cell.empty || cell.actual === null || cell.actual === "empty" ||
      nonSupportingLabels?.has(cell.actual)
      ? undefined : cell.actual;
  };

  const columns = new Map<string, { x: number; z: number; solidY: number; emptyY: number }>();
  for (const { x, y, z, expect } of cells) {
    if (x < min.x || x > max.x || y < min.y || y > max.y || z < min.z || z > max.z) continue;
    const key = `${x},${z}`;
    const column = columns.get(key) ?? { x, z, solidY: Infinity, emptyY: Infinity };
    if (expect === "empty") {
      const below = cellKey(x, y - 1, z);
      if (plannedKeys.has(below) || supportingMaterial(below) === undefined) continue;
      column.emptyY = Math.min(column.emptyY, y);
    } else {
      if (nonSupportingLabels?.has(expect)) continue;
      column.solidY = Math.min(column.solidY, y);
    }
    columns.set(key, column);
  }

  const rootIndex = route.phases.findIndex(({ dependsOn }) => (dependsOn?.length ?? 0) === 0);
  const phaseIndex = Math.max(0, rootIndex);
  const phase = route.phases[phaseIndex];
  if (phase === undefined) return { cells, route };
  const phaseKeys = new Set(phase.cells.map(({ x, y, z }) => cellKey(x, y, z)));
  const captured: SpatialCellCoord[] = [];
  for (const { x, z, solidY, emptyY } of [...columns.values()].sort((a, b) => a.x - b.x || a.z - b.z)) {
    const startY = (solidY === Infinity ? emptyY : solidY) - 1;
    for (let y = startY; y >= Math.max(min.y, startY - 3) && cells.length < MAX_LARGE_BLUEPRINT_CELLS; y--) {
      const key = cellKey(x, y, z);
      if (plannedKeys.has(key)) break;
      const actual = supportingMaterial(key);
      if (actual === undefined) break;
      if (subgradeMaterials !== undefined && !subgradeMaterials.has(actual)) continue;
      const expect = equivalentPlaceWithByTarget?.get(actual) ??
        (subgradeMaterials === undefined ? defaultSubgradePlaceWith ?? actual : actual);
      const coord = { x, y, z };
      cells.push({ ...coord, expect, role: "subgrade" });
      if (!phaseKeys.has(key)) captured.push(coord);
    }
  }
  if (captured.length === 0) return { cells, route };
  return {
    cells,
    route: { ...route, phases: route.phases.map((entry, index) =>
      index === phaseIndex ? { ...entry, cells: [...entry.cells, ...captured] } : entry) },
  };
}

const DISCONNECT_PATTERN =
  /\b(econnreset|econnrefused|etimedout|enotfound|epipe|ehostunreach|enetunreach|socket|disconnect|disconnected|network|fetch failed|timed out|timeout|502|503|504|gateway|connection closed|stream closed|unavailable)\b/i;

function classifySubagentError(
  error: unknown,
  interruption: { disposed: boolean; cancelledByAgent: boolean; timedOut: boolean; maxDurationMs: number }
): {
  readonly status: "cancelled" | "disconnected" | "failed";
  readonly errorCode: string;
  readonly message: string;
  readonly disconnected: boolean;
} {
  if (interruption.disposed) {
    return {
      status: "disconnected", errorCode: "runtime_disconnected", disconnected: true,
      message: "Runtime disconnected while the blueprint design job was running",
    };
  }
  if (interruption.cancelledByAgent) {
    return {
      status: "cancelled", errorCode: "cancelled", disconnected: false,
      message: "Blueprint design job cancelled by agent",
    };
  }
  if (interruption.timedOut) {
    return {
      status: "failed", errorCode: "design_timeout", disconnected: false,
      message: `Blueprint design exceeded its ${interruption.maxDurationMs}ms timeout`,
    };
  }
  const message = errorMessage(error);
  if (isRecord(error) && (error.name === "AbortError" || error.code === "cancelled")) {
    return {
      status: "cancelled",
      errorCode: "cancelled",
      message: message || "blueprint design subagent was cancelled",
      disconnected: false,
    };
  }
  const rawCode =
    isRecord(error) && typeof error.code === "string" ? error.code : "";
  if (rawCode === "timeout") {
    return {
      status: "failed",
      errorCode: "design_timeout",
      disconnected: false,
      message: message.slice(0, 500),
    };
  }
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

function readSubagentCellRole(
  value: unknown,
  expect: string,
  label: string
): SpatialBlueprintCell["role"] {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string when provided`);
  }
  if (value.trim().toLowerCase() === "subgrade") {
    return readBlueprintCellRole("subgrade", expect, label);
  }
  return undefined;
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
  const note = normalizeOptionalText(parsed.note, "note", 500);

  // Build cell map from optional compact `regions[]` (earlier entries can be
  // overridden by later `regions[]` or `cells[]`), tracking optional `phaseId`
  // per cell so phases never need to duplicate long coordinate arrays.
  const cellMap = new Map<
    string,
    { readonly cell: SpatialBlueprintCell; readonly phaseId?: string }
  >();
  const referencedPhaseIds = new Set<string>();

  if (parsed.regions !== undefined && parsed.regions !== null) {
    if (!Array.isArray(parsed.regions) || parsed.regions.length > MAX_DESIGN_REGIONS) {
      throw new Error(`regions must be an array of at most ${MAX_DESIGN_REGIONS} box regions`);
    }
    for (let r = 0; r < parsed.regions.length; r += 1) {
      const reg = parsed.regions[r];
      if (!isRecord(reg)) {
        throw new Error(`regions[${r}] must be an object`);
      }
      const rawMin = readFlexCoord(reg.min, `regions[${r}].min`);
      const rawMax = readFlexCoord(reg.max, `regions[${r}].max`);
      const min: SpatialCellCoord = {
        x: Math.min(rawMin.x, rawMax.x),
        y: Math.min(rawMin.y, rawMax.y),
        z: Math.min(rawMin.z, rawMax.z),
      };
      const max: SpatialCellCoord = {
        x: Math.max(rawMin.x, rawMax.x),
        y: Math.max(rawMin.y, rawMax.y),
        z: Math.max(rawMin.z, rawMax.z),
      };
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
      const role = readSubagentCellRole(reg.role, expect, `regions[${r}].role`);
      const phaseId =
        reg.phaseId === undefined || reg.phaseId === null
          ? undefined
          : readString(reg.phaseId, `regions[${r}].phaseId`, 64);
      if (phaseId !== undefined) referencedPhaseIds.add(phaseId);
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
                ...(role === undefined ? {} : { role }),
                ...(properties === undefined ? {} : { properties }),
              },
              ...(phaseId === undefined ? {} : { phaseId }),
            });
          }
        }
      }
    }
  }

  if (parsed.cells !== undefined && parsed.cells !== null) {
    if (!Array.isArray(parsed.cells)) {
      throw new Error("cells must be an array");
    }
    if (parsed.cells.length > MAX_LARGE_BLUEPRINT_CELLS) {
      throw new Error(
        `cells length ${parsed.cells.length} exceeds max ${MAX_LARGE_BLUEPRINT_CELLS}`
      );
    }
    for (let i = 0; i < parsed.cells.length; i += 1) {
      const entry = parsed.cells[i];
      let coord: SpatialCellCoord;
      let expect: string;
      let role: SpatialBlueprintCell["role"];
      let phaseId: string | undefined;
      let properties: Readonly<Record<string, string | number | boolean>> | undefined;
      if (Array.isArray(entry) && entry.length >= 4 && entry.length <= 6) {
        coord = readFlexCoord(entry.slice(0, 3), `cells[${i}]`);
        expect = readString(entry[3], `cells[${i}][3]`, 80);
        role = readSubagentCellRole(entry[5], expect, `cells[${i}][5] (role)`);
        phaseId =
          entry[4] === undefined || entry[4] === null
            ? undefined
            : readString(entry[4], `cells[${i}][4]`, 64);
      } else if (isRecord(entry)) {
        coord = readIntCoord(entry, `cells[${i}]`);
        expect = readString(entry.expect, `cells[${i}].expect`, 80);
        role = readSubagentCellRole(entry.role, expect, `cells[${i}].role`);
        phaseId =
          entry.phaseId === undefined || entry.phaseId === null
            ? undefined
            : readString(entry.phaseId, `cells[${i}].phaseId`, 64);
        properties =
          isRecord(entry.properties) && Object.keys(entry.properties).length > 0
            ? (entry.properties as Readonly<Record<string, string | number | boolean>>)
            : undefined;
      } else {
        throw new Error(
          `cells[${i}] must be {x,y,z,expect,phaseId?,properties?,role?} or [x,y,z,expect,phaseId?,role?]`
        );
      }
      assertInBounds(coord, siteBounds, `cells[${i}]`);
      const k = cellKey(coord.x, coord.y, coord.z);
      if (phaseId !== undefined) referencedPhaseIds.add(phaseId);
      cellMap.set(k, {
        cell: {
          x: coord.x,
          y: coord.y,
          z: coord.z,
          expect,
          ...(role === undefined ? {} : { role }),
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
  const overwrittenPhases = new Set<string>();
  let hasAssignedPhase = false;
  const normalizedPhases = parsed.route.phases.flatMap((rawPhase: unknown, idx: number) => {
    if (!isRecord(rawPhase)) return [rawPhase];
    const pid = typeof rawPhase.phaseId === "string" ? rawPhase.phaseId.trim() : "";
    const derivedCells = taggedByPhase.get(pid);
    const hasExplicitCells =
      Array.isArray(rawPhase.cells) && rawPhase.cells.length > 0;
    if (!hasExplicitCells && derivedCells === undefined) {
      if (referencedPhaseIds.has(pid)) {
        overwrittenPhases.add(pid);
        return [];
      }
      throw new Error(
        `route.phases[${idx}] ("${pid}") has 0 assigned cells; remove the unused phase or assign distinct cells to it`
      );
    }
    hasAssignedPhase = true;
    const normalizedVantage =
      rawPhase.suggestedVantage === undefined || rawPhase.suggestedVantage === null
        ? undefined
        : readFlexCoord(rawPhase.suggestedVantage, `phase(${pid}).suggestedVantage`);
    return [{
      ...rawPhase,
      goal: normalizeOptionalText(rawPhase.goal, `route.phases[${idx}].goal`, 300),
      note: normalizeOptionalText(rawPhase.note, `route.phases[${idx}].note`, 500),
      dependsOn: rawPhase.dependsOn === null ? undefined : rawPhase.dependsOn,
      suggestedVantage: normalizedVantage,
      cells: hasExplicitCells ? rawPhase.cells : derivedCells,
    }];
  });
  if (!hasAssignedPhase && overwrittenPhases.size > 0) {
    throw new Error("route.phases has 0 assigned cells after later regions[]/cells[] overwrote all tagged coordinates");
  }
  const phases = overwrittenPhases.size === 0 ? normalizedPhases : normalizedPhases.map((phase: unknown) =>
    isRecord(phase) && Array.isArray(phase.dependsOn)
      ? { ...phase, dependsOn: phase.dependsOn.filter((dep: unknown) =>
          typeof dep !== "string" || !overwrittenPhases.has(dep.trim())) }
      : phase
  );

  const parsedRoute = parseSpatialConstructionRoute(
    {
      ...parsed.route,
      phases,
      prerequisites: normalizeOptionalStringList(parsed.route.prerequisites, "route.prerequisites", 200),
      warnings: normalizeOptionalStringList(parsed.route.warnings, "route.warnings", 300),
    },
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
    "Keep internal reasoning brief and one-way without self-debate or cell-by-cell checking. Plan with box regions[] bounds and emit the compact JSON object promptly.",
    "Design a structurally complete 3D integer-cell layout within siteBounds. Match the footprint, height, functional spaces and multi-material composition requested in Design intent. Size each space for its intended use and assign available materials to their roles within the Agent's constraints.",
    "Match refinement to Design intent: keep shelters/utility/repairs compact, and give dwellings/camps/landmarks clear hierarchy (base/plinth, corner/beam frame, infill with recessed openings, stepped or overhanging roof silhouette), a welcoming transition at main entrances, purposeful interior functional zones, and subtle exterior accents within siteBounds.",
    "You cannot execute game actions, mutate the world, or alter the Agent's goal.",
    "Inspect the ground heightmap, depressions/pits, clearable cover and perimeter apron drops.",
    "Treat observed solid ground as intact even if the cell below is unobserved (?) or occluded, and read y~fluid as a fluid surface distinct from a dry pit.",
    "Flag out-of-bounds perimeter drops and assumptions about unobserved terrain in route.warnings.",
    `Keep all 1..${MAX_LARGE_BLUEPRINT_CELLS} expanded unique cells inside siteBounds. Use exact domain labels for solids, fluids and features, and "empty" for required clearance and openings.`,
    "Use compact inclusive box regions[] and point cells[] (or [x,y,z,expect,phaseId,role?]); optional properties/role allowed. Later entries overwrite earlier ones. Prefer four explicit perimeter wall regions over hollow:true (hollow:true fills all six faces). Order regions[]: (1) exterior clearance collar, (2) continuous solid floor, (3) perimeter walls, (4) interior \"empty\" headroom AFTER all wall regions, (5) doorway/opening cutouts (>=1x2, AFTER walls), (6) roof, (7) interior features (leaving doorway approach/exit clear).",
    'For repairs, extensions or new walkable access (stairs, ramps, walkways, bridges, landings) to an existing structure, portal or threshold, include retained structure, frame and walkway cells inside siteBounds in regions[] or cells[]. Initial reconciliation matches existing cells at zero build cost and keeps them in completionBaseline for future damage patrol. Tag rough pit backfill and observed subgrade footing with "role": "subgrade". Do not declare unobserved underground "role": "subgrade" layers beneath already-observed solid ground unless the cell directly above is planned "empty".',
    "Provide continuous walkable access from observed perimeter ground to elevated thresholds, doorways, portals and platforms inside siteBounds, with at most one cell of rise per horizontal step and unobstructed headroom.",
    "Tag each region and cell with phaseId. In route.phases give 1..8 ordered, resumable phases with explicit dependsOn edges. The tags supply each phase's cells.",
    'In p1_clear_level, backfill pits under foundations, floors and thresholds down to observed solid ground. Mark required clearance with expect: "empty" and describe clearing an obstructed future solid in phase.note. Build supported layers bottom-up and preserve access for requested coverings and interior details.',
    "Give each phase a suggestedVantage outside its target cells, with unobstructed standing space, headroom and footing on observed terrain or a completed support. In phase.note identify where upper layers require stepping onto an elevated vantage or temporary support. Flag unverified access or support in route.warnings.",
    'If upper layers or roofs may need temporary step-up supports, add a final cleanup phase with dependsOn edges to those phases. Reserve expect: "empty" clearance for their locations in a 1-cell exterior perimeter collar within siteBounds and in interior access spaces. Preserve permanent features and terrain. Reconciliation flags leftover supports there as misplaced for removal.',
    "Return only one JSON object. The example illustrates the format. Choose dimensions, coordinates and material IDs for the actual brief.",
    JSON.stringify({
      title: "Framed shell with recessed openings and lit doorway",
      note: "Four explicit perimeter walls with corner frame posts avoid hollow:true top/bottom fill; interior clearance and doorway follow the walls so nothing overwrites them. The covering leaves the east wall top available for roof access.",
      regions: [
        { min: [9, 71, 19], max: [19, 74, 29], expect: "empty", phaseId: "p4_cleanup" },
        { min: [10, 70, 20], max: [18, 70, 28], expect: "<foundation_id>", phaseId: "p1_clear_level" },
        { min: [10, 71, 20], max: [18, 73, 20], expect: "<wall_id>", phaseId: "p2_shell" },
        { min: [10, 71, 28], max: [18, 73, 28], expect: "<wall_id>", phaseId: "p2_shell" },
        { min: [10, 71, 21], max: [10, 73, 27], expect: "<wall_id>", phaseId: "p2_shell" },
        { min: [18, 71, 21], max: [18, 73, 27], expect: "<wall_id>", phaseId: "p2_shell" },
        { min: [10, 71, 20], max: [10, 73, 20], expect: "<pillar_id>", phaseId: "p2_shell" },
        { min: [18, 71, 20], max: [18, 73, 20], expect: "<pillar_id>", phaseId: "p2_shell" },
        { min: [10, 71, 28], max: [10, 73, 28], expect: "<pillar_id>", phaseId: "p2_shell" },
        { min: [18, 71, 28], max: [18, 73, 28], expect: "<pillar_id>", phaseId: "p2_shell" },
        { min: [11, 71, 21], max: [17, 73, 27], expect: "empty", phaseId: "p1_clear_level" },
        { min: [14, 71, 20], max: [14, 72, 20], expect: "empty", phaseId: "p2_shell" },
        { min: [10, 74, 20], max: [17, 74, 28], expect: "<roof_id>", properties: { facing: "north" }, phaseId: "p3_roof_and_openings" },
        { min: [17, 71, 21], max: [17, 73, 27], expect: "empty", phaseId: "p4_cleanup" },
      ],
      cells: [
        { x: 12, y: 72, z: 20, expect: "<window_id>", phaseId: "p2_shell" },
        { x: 16, y: 72, z: 20, expect: "<window_id>", phaseId: "p2_shell" },
        { x: 13, y: 72, z: 19, expect: "<light_id>", properties: { facing: "north" }, phaseId: "p3_roof_and_openings" },
        { x: 15, y: 72, z: 19, expect: "<light_id>", properties: { facing: "north" }, phaseId: "p3_roof_and_openings" },
        { x: 12, y: 71, z: 22, expect: "<feature_id>", phaseId: "p3_roof_and_openings" },
      ],
      route: {
        phases: [
          {
            phaseId: "p1_clear_level",
            title: "Clear and level",
            goal: "Establish a continuous supported floor and clear interior.",
            dependsOn: [],
            suggestedVantage: [14, 71, 20],
          },
          {
            phaseId: "p2_shell",
            title: "Raise the shell",
            dependsOn: ["p1_clear_level"],
            suggestedVantage: [14, 71, 21],
            note: "Work from lower walls up and keep the 1x2 doorway clear.",
          },
          {
            phaseId: "p3_roof_and_openings",
            title: "Fit the interior and cover the shell",
            dependsOn: ["p2_shell"],
            suggestedVantage: [18, 74, 24],
            note: "Fit the interior detail while access is open. Step onto the finished east wall for the roof edge. Reaching it may require temporary support.",
          },
          {
            phaseId: "p4_cleanup",
            title: "Remove temporary supports",
            dependsOn: ["p3_roof_and_openings"],
            suggestedVantage: [14, 71, 21],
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
      enum: ["design", "status", "list_jobs", "cancel"],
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
      description: "Brief goal and functional scale of the layout (for cultivated plots or production facilities, size to target yield rather than starter input/seed stock; substrate can be populated gradually).",
      minLength: 1,
      maxLength: 1_000,
    },
    siteBounds: {
      type: "object",
      description: `Integer world bounds (volume <=${MAX_DESIGN_SITE_VOLUME}) with 1–2 cell margin, observed pit depth, and headroom; prefer well-observed open, low-relief terrain over heavily occluded areas.`,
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
      description: "Optional list of currently available material/tool labels to guide palette selection.",
      maxItems: 32,
      items: { type: "string", minLength: 1, maxLength: 80 },
    },
    constraints: {
      type: "array",
      description: "Optional hard environmental, material, or layout constraints (avoid capping reusable plot or facility size to current starter input/seed stock).",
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
  jobs: readonly BlueprintDesignJobRecord[],
  now?: number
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
    .filter((job) =>
      job.status !== "completed" &&
      (now === undefined || job.status === "running" ||
        now - job.updatedAt <= RECENT_TERMINAL_DESIGN_JOB_WINDOW_MS)
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 3);
  if (notable.length === 0) return undefined;
  const lines = [
    `Blueprint design subagent status. ${DESIGN_NOTIFICATION_GUIDANCE}`,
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

interface RecentFailedDraft {
  readonly siteBoundsKey: string;
  readonly baseRevision?: number;
  readonly draftJson: string;
  readonly failureSummary: string;
  readonly recordedAt: number;
}

function formatSiteBoundsKey(bounds: SpatialBlueprintBounds): string {
  return `${bounds.min.x},${bounds.min.y},${bounds.min.z}:${bounds.max.x},${bounds.max.y},${bounds.max.z}`;
}

function isReusableDraft(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < MIN_REUSABLE_DRAFT_CHARS) return false;
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  return firstBrace >= 0 && lastBrace > firstBrace;
}

function formatFailureSummary(errors: readonly string[], fallback: string): string {
  const lines = errors.slice(0, 8).map((line) => `- ${line}`).join("\n");
  return (lines.length > 0 ? lines : `- ${fallback}`).slice(0, 1_200);
}

/** Stop waiting even when a model or observation provider ignores its signal. */
async function readUntilAborted<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([interrupted, read()]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function createBlueprintDesignSubagent(
  options: BlueprintDesignToolOptions
): BlueprintDesignSubagentHandle {
  const maxResponseBytes = assertResponseLimit(
    options.maxResponseBytes ?? L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES
  );
  const clock = options.clock ?? Date.now;
  const maxDurationMs = typeof options.maxDurationMs === "number" && Number.isFinite(options.maxDurationMs)
    ? Math.min(2_147_483_647, Math.max(100, Math.floor(options.maxDurationMs)))
    : DEFAULT_DESIGN_SUBAGENT_TIMEOUT_MS;
  const boundSessionId = options.sessionId;
  const systemPrompt = buildDesignSystemPrompt(options.domainSpec);
  const designThinkingGuidance = (
    options.thinkingGuidance ?? DEFAULT_DESIGN_THINKING_GUIDANCE
  ).trim();
  const repairThinkingGuidance = (
    options.repairThinkingGuidance ?? DEFAULT_DESIGN_REPAIR_THINKING_GUIDANCE
  ).trim();
  const inPlaceTransformations = compileBlueprintInPlaceTransformations(options.domainSpec?.inPlaceTransformations);
  const { equivalentMaterials, equivalentPlaceWithByTarget } = compileBlueprintEquivalentMaterialRules(
    options.domainSpec?.equivalentMaterialGroups,
    inPlaceTransformations,
  );
  const { subgradeMaterials, defaultPlaceWith: defaultSubgradePlaceWith } = compileBlueprintSubgradeMaterialRules(
    options.domainSpec?.subgradeMaterialGroup, inPlaceTransformations, equivalentPlaceWithByTarget,
  ) ?? {};
  const nonSupportingLabels = new Set(options.domainSpec?.nonSupportingLabels);
  const fluidLabels = new Set(options.domainSpec?.fluidLabels);
  const jobStore = options.jobStore ?? createInMemoryBlueprintDesignJobStore();
  const blueprintLimitMessage = `blueprint limit (${MAX_SPATIAL_BLUEPRINTS}) reached; delete an unused blueprint first`;
  const activeControllers = new Map<string, ActiveDesignJob>();
  const activeWorkers = new Set<Promise<void>>();
  const recentFailedDrafts = new Map<string, RecentFailedDraft>();
  let lastStatusPollTurnId: string | null = null;
  const runningStatusPolledInTurn = new Set<string>();
  let disposed = false;
  let persistenceLock = Promise.resolve();

  const recordFailedDraft = (blueprintId: string, entry: RecentFailedDraft) => {
    recentFailedDrafts.delete(blueprintId);
    recentFailedDrafts.set(blueprintId, entry);
    while (recentFailedDrafts.size > MAX_RECENT_FAILED_DRAFTS) {
      const oldestKey = recentFailedDrafts.keys().next().value;
      if (oldestKey === undefined) break;
      recentFailedDrafts.delete(oldestKey);
    }
  };

  const readReusableFailedDraft = (
    blueprintId: string,
    siteBoundsKey: string,
    baseRevision: number | undefined,
    now: number
  ): RecentFailedDraft | undefined => {
    const cached = recentFailedDrafts.get(blueprintId);
    if (cached === undefined) return undefined;
    if (now - cached.recordedAt > RECENT_FAILED_DRAFT_TTL_MS || cached.baseRevision !== baseRevision) {
      recentFailedDrafts.delete(blueprintId);
      return undefined;
    }
    if (cached.siteBoundsKey !== siteBoundsKey) {
      return undefined;
    }
    return cached;
  };

  const withJobLock = <T>(work: () => Promise<T>): Promise<T> => {
    const next = persistenceLock.then(work);
    persistenceLock = next.then(() => undefined, () => undefined);
    return next;
  };

  const notifyObserver = (notify: () => void) => {
    try {
      void Promise.resolve(notify()).catch(() => undefined);
    } catch {
      // Observer failures cannot change a persisted result or block another job operation.
    }
  };

  const saveJobUnlocked = async (
    record: BlueprintDesignJobRecord,
    blueprint?: SpatialBlueprintRecord
  ): Promise<BlueprintDesignJobRecord> => {
    await jobStore.save(record);
    const active = activeControllers.get(record.jobId);
    if (active !== undefined) active.record = record;
    if (record.status !== "running") activeControllers.delete(record.jobId);
    if (options.onJobChanged !== undefined) {
      const jobs = await jobStore.list().catch(() => undefined);
      if (jobs !== undefined) notifyObserver(() => options.onJobChanged?.(jobs));
    }
    if (record.status !== "running" && !disposed) {
      notifyObserver(() => options.onJobCompleted?.(record, blueprint));
    }
    return record;
  };

  const reconcileOrphanedRunningJobs = async (): Promise<
    readonly BlueprintDesignJobRecord[]
  > => {
    const jobs = await jobStore.list();
    const now = clock();
    const out: BlueprintDesignJobRecord[] = [];
    for (const job of jobs) {
      if (job.status === "running" && !activeControllers.has(job.jobId)) {
        const recovered: BlueprintDesignJobRecord = {
          ...job,
          status: "disconnected",
          disconnected: true,
          errorCode: "runtime_disconnected",
          errorMessage: `Runtime ended or disconnected while blueprint design subagent was in stage "${job.stage}"`,
          recoveryNote:
            "Inspect the stored blueprint and its revision to determine whether the interrupted worker saved a design.",
          updatedAt: now,
          endedAt: now,
        };
        out.push(await saveJobUnlocked(recovered));
      } else {
        out.push(job);
      }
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

  const jobResponse = (operation: "status" | "cancel", job: BlueprintDesignJobRecord, cancelled?: boolean) =>
    boundedResponse(
      BLUEPRINT_TOOL_NAMES.design,
      { operation, job: summarizeJob(job), ...(cancelled === undefined ? {} : { cancelled }) },
      maxResponseBytes,
      { operation, jobId: job.jobId, jobStatus: job.status, blueprintId: job.blueprintId }
    );

  const tool: RegisteredTool = {
    name: BLUEPRINT_TOOL_NAMES.design,
    description:
      `Quick background spatial layout helper — pass blueprintId, a brief intent, and siteBounds (volume <=${MAX_DESIGN_SITE_VOLUME}) for any multi-cell layout (cultivated plot, enclosure, path/stair, site grading, or shelter/building). ` +
      `Runs in the background while you keep playing, reconciles existing blocks, and saves a ready-to-use plan (<=${MAX_LARGE_BLUEPRINT_CELLS} cells) for blueprint__plan. ` +
      "Auto-notifies on completion or failure (do not poll status); status, list_jobs, and cancel are optional.",
    parameters: BLUEPRINT_DESIGN_PARAMETERS,
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "session",
    availability: "available",
    version: "1.1.0",
    permissions: [],
    timeoutMs: 30_000,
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
        const result = await withJobLock(() =>
          handleOperation(args, context.turnId)
        );
        if ("worker" in result) {
          // The worker needs the persistence lock to record its terminal state.
          await result.worker;
          return jobResponse("cancel", result.record, result.record.status === "cancelled");
        }
        return result;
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

  async function handleOperation(
    args: Record<string, unknown>,
    rawTurnId?: string
  ): Promise<ToolHandlerResult | ActiveDesignJob> {
    if (disposed) {
      return {
        status: "failed", content: "Blueprint design subagent is disposed",
        metadata: { toolName: BLUEPRINT_TOOL_NAMES.design, errorCode: "unavailable" },
      };
    }
    const allJobs = await reconcileOrphanedRunningJobs();
    const live = activeControllers.values().next().value?.record;
    const operation = args.operation === undefined ? "design" : args.operation;

    if (operation === "list_jobs") {
      return boundedResponse(
        BLUEPRINT_TOOL_NAMES.design,
        {
          operation: "list_jobs",
          activeCount: activeControllers.size,
          jobs: allJobs.slice(0, 16).map(summarizeJob),
        },
        maxResponseBytes,
        { operation: "list_jobs", jobCount: allJobs.length, activeCount: activeControllers.size }
      );
    }

    if (operation === "status" || operation === "cancel") {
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
        found = activeControllers.get(requestedJobId)?.record
          ?? (await jobStore.get(requestedJobId)) ?? undefined;
      } else if (requestedBlueprintId !== undefined) {
        found = live?.blueprintId === requestedBlueprintId
          ? live
          : allJobs.find((job) => job.blueprintId === requestedBlueprintId);
      } else {
        found = operation === "cancel" ? live : live ?? allJobs[0];
      }
      if (found === undefined) {
        return {
          status: "failed",
          content: boundedMessage(
            requestedJobId !== undefined
              ? `blueprint design job ${requestedJobId} not found`
              : requestedBlueprintId !== undefined
                ? `no blueprint design job recorded for blueprint ${requestedBlueprintId}`
                : operation === "cancel"
                  ? "no live blueprint design job to cancel"
                  : "no blueprint design jobs recorded yet"
          ),
          metadata: {
            toolName: BLUEPRINT_TOOL_NAMES.design,
            errorCode: "not_found",
          },
        };
      }
      if (operation === "status") {
        const turnId =
          typeof rawTurnId === "string" && rawTurnId.length > 0
            ? rawTurnId
            : null;
        if (turnId !== null && turnId !== lastStatusPollTurnId) {
          lastStatusPollTurnId = turnId;
          runningStatusPolledInTurn.clear();
        }
        if (found.status === "running") {
          if (turnId !== null && runningStatusPolledInTurn.has(found.jobId)) {
            return {
              status: "failed",
              content: boundedMessage(
                `Blueprint design job ${found.jobId} (blueprint "${found.blueprintId}") was already checked as running in this turn. ${DESIGN_NOTIFICATION_GUIDANCE} End your turn now or continue other work.`
              ),
              metadata: {
                toolName: BLUEPRINT_TOOL_NAMES.design,
                errorCode: "redundant_status_poll",
                operation: "status",
                jobId: found.jobId,
                jobStatus: found.status,
                blueprintId: found.blueprintId,
              },
            };
          }
          if (turnId !== null) {
            runningStatusPolledInTurn.add(found.jobId);
          }
        } else if (turnId !== null) {
          runningStatusPolledInTurn.delete(found.jobId);
        }
        return jobResponse("status", found);
      }
      recentFailedDrafts.delete(found.blueprintId);
      const active = activeControllers.get(found.jobId);
      if (active === undefined) return jobResponse("cancel", found, false);
      if (!active.controller.signal.aborted) {
        active.cancelledByAgent = true;
        active.controller.abort(new Error("cancelled by agent"));
      }
      return active;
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
    if (live !== undefined) {
      const busyPayload = JSON.stringify({
        designed: false,
        errorCode: "design_already_running",
        activeJob: summarizeJob(live),
        note: `A blueprint design subagent (${live.jobId} for "${live.blueprintId}") is already running in stage "${live.stage}". ${DESIGN_NOTIFICATION_GUIDANCE}`,
      });
      return {
        status: "failed",
        content:
          Buffer.byteLength(busyPayload, "utf8") <= maxResponseBytes
            ? busyPayload
            : boundedMessage(
                `Blueprint design job ${live.jobId} is already running. ${DESIGN_NOTIFICATION_GUIDANCE}`
              ),
        metadata: {
          toolName: BLUEPRINT_TOOL_NAMES.design,
          errorCode: "design_already_running",
          jobId: live.jobId,
        },
      };
    }

    const existing = await options.store.get(blueprintId);
    if (existing === null && (await options.store.list()).length >= MAX_SPATIAL_BLUEPRINTS) {
      return {
        status: "failed",
        content: blueprintLimitMessage,
        metadata: { toolName: BLUEPRINT_TOOL_NAMES.design, errorCode: "limit_reached" },
      };
    }

    const startedAt = clock();
    const latestMatch = allJobs.find((job) =>
      job.blueprintId === blueprintId && job.intent === intent &&
      (["x", "y", "z"] as const).every((axis) =>
        job.siteBounds.min[axis] === siteBounds.min[axis] &&
        job.siteBounds.max[axis] === siteBounds.max[axis]
      )
    );
    const previousFailure = latestMatch?.status === "failed" &&
      startedAt - (latestMatch.endedAt ?? latestMatch.updatedAt) <= RECENT_DESIGN_FAILURE_MS
      ? {
          jobId: latestMatch.jobId,
          stage: latestMatch.stage,
          errorCode: latestMatch.errorCode,
          errorMessage: latestMatch.errorMessage?.slice(0, 240),
        }
      : undefined;
    const jobId = `bpd_${randomUUID()}`;
    const launchPayload = {
      accepted: true, designed: false, jobId, blueprintId, status: "running", stage: "reading_site",
      note: `Blueprint design subagent started in the background. ${DESIGN_NOTIFICATION_GUIDANCE}`,
    };
    const launchMetadata = { operation: "design", jobId, blueprintId, jobStatus: "running" };
    const launchWithEvidence = previousFailure === undefined ? undefined : boundedResponse(
      BLUEPRINT_TOOL_NAMES.design,
      {
        ...launchPayload,
        previousFailure,
        note: `${launchPayload.note} A recent design with the same blueprint ID, site bounds, and intent failed.`,
      },
      maxResponseBytes, launchMetadata
    );
    const launch = launchWithEvidence?.status === "completed" ? launchWithEvidence : boundedResponse(
      BLUEPRINT_TOOL_NAMES.design, launchPayload, maxResponseBytes, launchMetadata
    );
    if (launch.status !== "completed") return launch;
    const initial = await saveJobUnlocked({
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

    const controller = new AbortController();
    if (disposed) controller.abort(new Error("runtime disconnected"));
    const worker = Promise.resolve()
      .then(() =>
        runWorker(
          initial,
          controller,
          existing,
          availableMaterials,
          constraints,
          actorPosition
        )
      )
      .finally(() => {
        activeControllers.delete(jobId);
        activeWorkers.delete(worker);
      });
    activeControllers.set(jobId, { controller, worker, record: initial, cancelledByAgent: false });
    activeWorkers.add(worker);
    // A terminal store write can fail. A subsequent reconciliation can recover its running record.
    void worker.catch(() => undefined);
    return launch;
  }

  function formatExistingBlueprintRevisionBrief(
    existing: SpatialBlueprintRecord
  ): readonly string[] {
    const { min, max } = existing.bounds;
    const status = existing.status ?? "planned";
    const lines: string[] = [
      `Existing blueprint being revised (revision ${existing.revision}, status=${status}): "${existing.title}"`,
      `Existing bounds: min=(${min.x},${min.y},${min.z}) max=(${max.x},${max.y},${max.z}) | cells=${existing.cells.length} (solid=${existing.solidCount}, empty=${existing.emptyCount})`,
    ];
    const materialEntries = Object.entries(existing.countsByExpect)
      .filter(([label]) => label !== "empty")
      .sort(([aLabel, aCount], [bLabel, bCount]) =>
        bCount - aCount || aLabel.localeCompare(bLabel)
      );
    if (materialEntries.length > 0) {
      const topMaterials = materialEntries
        .slice(0, MAX_EXISTING_BRIEF_MATERIALS)
        .map(([label, count]) => `${label} x${count}`)
        .join(", ");
      const overflow =
        materialEntries.length > MAX_EXISTING_BRIEF_MATERIALS
          ? ` (+${materialEntries.length - MAX_EXISTING_BRIEF_MATERIALS} more)`
          : "";
      lines.push(`Existing material totals: ${topMaterials}${overflow}`);
    }
    if (existing.progress !== undefined) {
      const {
        matchedCells,
        totalCells,
        missingCells,
        misplacedCells,
        unobservedCells,
        phases,
      } = existing.progress;
      lines.push(
        `Existing progress: matched=${matchedCells}/${totalCells} (missing=${missingCells}, misplaced=${misplacedCells}, unobserved=${unobservedCells})`
      );
      if (phases !== undefined && phases.length > 0) {
        const phaseSummary = phases
          .slice(0, MAX_EXISTING_BRIEF_PHASES)
          .map((phase) => `${phase.phaseId}: ${phase.matched}/${phase.total}`)
          .join(", ");
        const phaseOverflow =
          phases.length > MAX_EXISTING_BRIEF_PHASES
            ? ` (+${phases.length - MAX_EXISTING_BRIEF_PHASES} more)`
            : "";
        lines.push(`Existing phases: ${phaseSummary}${phaseOverflow}`);
      }
    }
    lines.push(
      "Revision scope: preserve the existing footprint, elevation, material scale, and already-matched structure unless Design intent explicitly requests changing them; apply only the requested revision."
    );
    return lines;
  }

  async function runWorker(
    currentJob: BlueprintDesignJobRecord,
    controller: AbortController,
    existing: SpatialBlueprintRecord | null,
    availableMaterials?: readonly string[],
    constraints?: readonly string[],
    actorPosition?: SpatialCellCoord
  ): Promise<void> {
    const baseRevision = existing?.revision;
    const workerStartedAt = clock();
    const { jobId, blueprintId, intent, siteBounds } = currentJob;
    const siteBoundsKey = formatSiteBoundsKey(siteBounds);
    const { signal } = controller;
    let timedOut = false;
    let lastReusableDraft: string | undefined;
    let lastErrors: string[] = [];
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("blueprint design timed out"));
    }, maxDurationMs);
    const persistJob = (record: BlueprintDesignJobRecord) => withJobLock(() => {
      signal.throwIfAborted();
      return saveJobUnlocked(record);
    });

    try {
      const { readObservedRegion } = options;
      const observedCells =
        readObservedRegion !== undefined
          ? await readUntilAborted(signal, () => readObservedRegion(siteBounds, signal))
          : [];
      const { min, max } = siteBounds;
      const openBelow1 = new Set<string>();
      const openBelow2 = new Set<string>();
      const solidBelowFloor = new Set<string>();
      const solidAtMinY = new Set<string>();
      const solidAtOrBelow1 = new Set<string>();
      const highestSolidBelowMinY = new Map<string, number>();
      for (const { x, y, z, status, empty, actual } of observedCells) {
        if (
          status !== "observed" ||
          x < min.x || x > max.x ||
          z < min.z || z > max.z ||
          y > min.y || y < min.y - 4
        ) {
          continue;
        }
        const isOpen =
          empty || actual === null || actual === "empty" || nonSupportingLabels.has(actual);
        const colKey = `${x},${z}`;
        if (y === min.y) {
          if (!isOpen) {
            solidAtMinY.add(colKey);
            solidAtOrBelow1.add(colKey);
          }
          continue;
        }
        if (!isOpen) {
          const priorHighest = highestSolidBelowMinY.get(colKey);
          if (priorHighest === undefined || y > priorHighest) highestSolidBelowMinY.set(colKey, y);
          if (y === min.y - 1) {
            solidAtOrBelow1.add(colKey);
          } else if (y <= min.y - 3) {
            solidBelowFloor.add(colKey);
          }
        } else if (y === min.y - 1) {
          openBelow1.add(colKey);
        } else if (y === min.y - 2) {
          openBelow2.add(colKey);
        }
      }
      let footingY = min.y;
      for (const [col, highestSolidY] of highestSolidBelowMinY) {
        // Ignore deeper buried strata (y <= min.y - 2) underneath an already-solid min.y surface.
        if (solidAtMinY.has(col) && !openBelow1.has(col) && highestSolidY < min.y - 1) continue;
        if (highestSolidY < footingY) footingY = highestSolidY;
      }
      const hollowBelowCols: string[] = [];
      for (const col of openBelow1) {
        if (openBelow2.has(col)) hollowBelowCols.push(col);
      }
      const hollowBelowColumns = hollowBelowCols.length;
      const solidGroundCols = new Set<string>();
      for (const col of solidAtOrBelow1) {
        if (!openBelow1.has(col)) solidGroundCols.add(col);
      }
      let hasSolidGroundQuad = false;
      for (const col of solidGroundCols) {
        const sep = col.indexOf(",");
        const cx = Number(col.slice(0, sep));
        const cz = Number(col.slice(sep + 1));
        if (
          solidGroundCols.has(`${cx + 1},${cz}`) &&
          solidGroundCols.has(`${cx},${cz + 1}`) &&
          solidGroundCols.has(`${cx + 1},${cz + 1}`)
        ) {
          hasSolidGroundQuad = true;
          break;
        }
      }
      const allHollowColsHaveObservedFloor =
        hollowBelowColumns > 0 && hollowBelowCols.every((col) => solidBelowFloor.has(col));
      const isGroundSiteWithObservedPits =
        hasSolidGroundQuad &&
        solidGroundCols.size >= hollowBelowColumns &&
        allHollowColsHaveObservedFloor;
      const hasHollowSpanBelow =
        hollowBelowColumns >= HOLLOW_SPAN_BELOW_COLUMN_THRESHOLD && !isGroundSiteWithObservedPits;
      const expandedVolume = (max.x - min.x + 1) * (max.y - footingY + 1) * (max.z - min.z + 1);
      const effectiveSiteBounds =
        !hasHollowSpanBelow && footingY < min.y && expandedVolume <= MAX_DESIGN_SITE_VOLUME
          ? { min: { ...min, y: footingY }, max }
          : siteBounds;
      const expandedForObservedPit =
        isGroundSiteWithObservedPits && effectiveSiteBounds.min.y < min.y;
      const siteSummary = summarizeObservedSiteForDesign(
        siteBounds,
        observedCells,
        {
          nonSupportingLabels: options.domainSpec?.nonSupportingLabels,
          fluidLabels: options.domainSpec?.fluidLabels,
        }
      );

      const briefLines: string[] = [
        `Blueprint ID: ${blueprintId}`,
        `Design intent: ${intent}`,
        `Site bounds: min=(${min.x},${effectiveSiteBounds.min.y},${min.z}) max=(${max.x},${max.y},${max.z})`,
        ...(hasHollowSpanBelow
          ? [
              `Observed open space (${hollowBelowColumns} columns >= 2 cells deep) exists directly below siteBounds.min.y (${min.y}); keep all planned cells at y >= ${min.y} and do not backfill the open space below.`,
            ]
          : []),
        ...(expandedForObservedPit
          ? [
              `Observed ground pit (${hollowBelowColumns} columns >= 2 cells deep) with solid floor down to y=${effectiveSiteBounds.min.y}; siteBounds.min.y expanded from ${min.y} to ${effectiveSiteBounds.min.y} so observed pit cells can be backfilled from the floor up.`,
            ]
          : []),
        ...(actorPosition === undefined
          ? []
          : [
              `Actor position: (${actorPosition.x.toFixed(1)},${actorPosition.y.toFixed(1)},${actorPosition.z.toFixed(1)}) (standing surface block y=${Math.floor(actorPosition.y - 1e-4)})`,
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
        ...(existing === null ? [] : ["", ...formatExistingBlueprintRevisionBrief(existing)]),
        "",
        "Observed site terrain (facts only; unobserved cells are unknown):",
        siteSummary,
      ];

      type DesignMessage = {
        id: string;
        role: "system" | "user" | "assistant";
        content: string;
        createdAt: number;
      };
      const systemMessage: DesignMessage = {
        id: `bpd_sys_${randomUUID()}`,
        role: "system",
        content: systemPrompt,
        createdAt: clock(),
      };
      const initialBriefUserMessage: DesignMessage = {
        id: `bpd_usr_${randomUUID()}`,
        role: "user",
        content: briefLines.join("\n"),
        createdAt: clock(),
      };
      const appendRepairGuidance = (instruction: string): string =>
        options.reasoning?.enabled === false || repairThinkingGuidance.length === 0
          ? instruction
          : `${instruction}\n\n${repairThinkingGuidance}`;

      const priorDraft = readReusableFailedDraft(
        blueprintId,
        siteBoundsKey,
        baseRevision,
        workerStartedAt
      );
      let repairTurn: readonly [DesignMessage, DesignMessage] | undefined =
        priorDraft === undefined
          ? undefined
          : [
              {
                id: `bpd_asst_${randomUUID()}`,
                role: "assistant",
                content: priorDraft.draftJson.slice(0, MAX_REPAIR_DRAFT_CHARS),
                createdAt: clock(),
              },
              {
                id: `bpd_fix_${randomUUID()}`,
                role: "user",
                content: appendRepairGuidance(
                  [
                    "A previous design attempt for this blueprint and siteBounds failed validation with:",
                    priorDraft.failureSummary,
                    "Revise this previous draft with minimal targeted fixes to resolve every error and return ONLY the complete repaired JSON object.",
                  ].join("\n")
                ),
                createdAt: clock(),
              },
            ];

      let accepted: ParsedSubagentDesign | null = null;
      let finalWarnings: string[] = [];
      let attemptsUsed = 0;
      let truncationRecoveries = 0;
      let maxAttempts = MAX_DESIGN_SUBAGENT_ATTEMPTS;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const remainingMs = Math.min(
          2_147_483_647,
          Math.ceil(maxDurationMs - Math.max(0, clock() - workerStartedAt))
        );
        if (remainingMs <= 0) {
          timedOut = true;
          controller.abort(new Error("blueprint design timed out"));
          signal.throwIfAborted();
        }
        const attemptTimeoutMs = Math.min(DEFAULT_DESIGN_ATTEMPT_TIMEOUT_MS, remainingMs);
        const isInitialDraft = attempt === 1 && priorDraft === undefined;
        const attemptReasoning = isInitialDraft
          ? (options.initialReasoning ?? options.reasoning)
          : options.reasoning;
        if (attempt === 1 && attemptReasoning?.enabled !== false && designThinkingGuidance.length > 0) {
          initialBriefUserMessage.content += `\n\n${designThinkingGuidance}`;
        }
        attemptsUsed = attempt;
        currentJob = await persistJob({
          ...currentJob,
          stage: isInitialDraft ? "generating" : "repairing",
          attemptsUsed,
          updatedAt: clock(),
        });

        const requestMessages =
          repairTurn === undefined
            ? [systemMessage, initialBriefUserMessage]
            : [systemMessage, initialBriefUserMessage, ...repairTurn];
        const response = await readUntilAborted(signal, () => options.model.generate(
          {
            requestId: `bpd_${randomUUID()}`,
            model: options.modelName,
            messages: requestMessages,
            tools: [],
            maxOutputTokens: DESIGN_SUBAGENT_MAX_OUTPUT_TOKENS,
            timeoutMs: attemptTimeoutMs,
            ...(attemptReasoning === undefined ? {} : { reasoning: attemptReasoning }),
          },
          signal
        ));
        currentJob = await persistJob({
          ...currentJob,
          stage: "validating",
          attemptsUsed,
          updatedAt: clock(),
        });

        const contentOutput = response.content?.trim() ?? "";
        const reasoningOutput = response.reasoningContent?.trim() ?? "";
        const truncated = response.finishReason === "length";
        const usedReasoningFallback =
          !truncated && contentOutput.length === 0 && reasoningOutput.length > 0;
        const rawOutput = usedReasoningFallback ? reasoningOutput : contentOutput;
        if (!truncated && isReusableDraft(rawOutput)) {
          lastReusableDraft = rawOutput.trim().slice(0, MAX_REPAIR_DRAFT_CHARS);
        }
        const requestRepair = (instruction: string) => {
          if (attempt >= maxAttempts) return;
          const excerpt = rawOutput.slice(0, truncated ? 2_000 : MAX_REPAIR_DRAFT_CHARS);
          repairTurn = [
            {
              id: `bpd_asst_${randomUUID()}`,
              role: "assistant",
              content: excerpt || (truncated
                ? "[truncated in internal reasoning before emitting JSON output]"
                : "[empty assistant response]"),
              createdAt: clock(),
            },
            {
              id: `bpd_fix_${randomUUID()}`,
              role: "user",
              content: appendRepairGuidance(instruction),
              createdAt: clock(),
            },
          ];
        };
        if (truncated) {
          if (truncationRecoveries < MAX_TRUNCATION_RECOVERY_ATTEMPTS) {
            truncationRecoveries += 1;
            maxAttempts = MAX_DESIGN_SUBAGENT_ATTEMPTS + truncationRecoveries;
          }
          lastErrors = [
            "output_truncated: subagent hit maxOutputTokens before completing JSON; use compact regions[] + phaseId tags instead of listing every cell individually",
          ];
          requestRepair(rawOutput.length === 0
            ? "You exhausted the token budget during internal reasoning before emitting JSON. Keep internal reasoning minimal and immediately output ONLY the compact JSON object using regions[] with phaseId tags."
            : "Your previous response was truncated mid-JSON (finishReason=length). Use compact box `regions[]` with `phaseId` tags and minimal point `cells[]` overrides (do NOT repeat coordinates inside `route.phases[]`), and return ONLY the complete valid JSON object.");
          continue;
        }
        let candidate: ParsedSubagentDesign;
        try {
          const parsedCandidate = parseSubagentDesignOutput(rawOutput, effectiveSiteBounds);
          const pruned = pruneBuriedUnobservedSubgrade(
            parsedCandidate,
            observedCells,
            nonSupportingLabels,
            fluidLabels
          );
          candidate =
            pruned.prunedCount === 0
              ? parsedCandidate
              : { ...parsedCandidate, cells: pruned.cells, route: pruned.route };
          if (options.domainSpec?.normalizeDesign !== undefined) {
            const normalized = options.domainSpec.normalizeDesign({
              title: candidate.title,
              cells: candidate.cells,
              route: candidate.route,
              observedCells,
              siteBounds: effectiveSiteBounds,
            });
            if (normalized.cells !== candidate.cells || normalized.route !== candidate.route) {
              candidate = {
                ...candidate,
                cells: normalized.cells,
                route: normalized.route,
              };
            }
          }
        } catch (parseError) {
          const msg = errorMessage(parseError);
          lastErrors = [`schema_error: ${msg}`];
          requestRepair(
            usedReasoningFallback
              ? `Your previous response left final content empty and emitted text only in internal reasoning, which failed validation:\n- ${msg}\nReturn ONLY a corrected valid JSON object in the final response content matching the exact schema and siteBounds.`
              : `Your JSON output failed validation:\n- ${msg}\nReturn ONLY a corrected valid JSON object matching the exact schema and siteBounds.`
          );
          continue;
        }

        const domainIssues =
          options.domainSpec?.validateDesign?.({
            title: candidate.title,
            cells: candidate.cells,
            phases: candidate.route.phases,
            observedCells,
            siteBounds: effectiveSiteBounds,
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
          requestRepair([
            "Domain feasibility validation rejected this blueprint with the following errors:",
            ...lastErrors.map((line) => `- ${line}`),
            usedReasoningFallback
              ? "Revise the blueprint and route to resolve every error and return ONLY the corrected JSON object in the final response content."
              : "Revise the blueprint and route to resolve every error and return ONLY the corrected JSON object.",
          ].join("\n"));
          continue;
        }

        accepted = candidate;
        finalWarnings = warnings;
        break;
      }

      if (accepted === null) {
        const now = clock();
        await withJobLock(() => {
          signal.throwIfAborted();
          if (lastReusableDraft !== undefined) {
            recordFailedDraft(blueprintId, {
              siteBoundsKey,
              ...(baseRevision === undefined ? {} : { baseRevision }),
              draftJson: lastReusableDraft,
              failureSummary: formatFailureSummary(lastErrors, "blueprint validation failed"),
              recordedAt: now,
            });
          }
          return saveJobUnlocked({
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
        });
        return;
      }

      currentJob = await persistJob({
        ...currentJob,
        stage: "persisting",
        attemptsUsed,
        updatedAt: clock(),
      });

      const { cells, route } = augmentDesignWithObservedSubgrade({
        cells: accepted.cells, route: accepted.route, observedCells, siteBounds: effectiveSiteBounds,
        nonSupportingLabels, equivalentPlaceWithByTarget, subgradeMaterials, defaultSubgradePlaceWith,
      });
      const mergedWarnings = [
        ...(route.warnings ?? []),
        ...finalWarnings,
      ].slice(0, 16);
      const finalRoute: SpatialConstructionRoute = {
        phases: route.phases,
        ...(route.prerequisites === undefined
          ? {}
          : { prerequisites: route.prerequisites }),
        ...(mergedWarnings.length === 0 ? {} : { warnings: mergedWarnings }),
        designedBy: "subagent:blueprint__design",
      };
      const derived = buildBlueprintMetadata(cells);
      const latestExisting = await readUntilAborted(signal, () => options.store.get(blueprintId));
      if (latestExisting === null && (await readUntilAborted(signal, () => options.store.list())).length >= MAX_SPATIAL_BLUEPRINTS) {
        throw Object.assign(new Error(blueprintLimitMessage), { code: "limit_reached" });
      }
      const rawSpaceId = options.resolveSpaceId === undefined
        ? undefined
        : await readUntilAborted(signal, async () => options.resolveSpaceId?.());
      const spaceId = normalizeBlueprintSpaceId(rawSpaceId) ?? latestExisting?.spaceId;
      const savedAt = clock();
      const baseRecord: SpatialBlueprintRecord = {
        blueprintId,
        revision: (latestExisting?.revision ?? 0) + 1,
        title: accepted.title,
        ...(spaceId === undefined ? {} : { spaceId }),
        ...(accepted.note === undefined ? {} : { note: accepted.note }),
        status: "planned",
        bounds: derived.bounds,
        cells,
        solidCount: derived.solidCount,
        emptyCount: derived.emptyCount,
        countsByExpect: derived.countsByExpect,
        route: finalRoute,
        updatedAt: savedAt,
      };
      const initialProgress: SpatialBlueprintProgress =
        observedCells.length > 0
          ? reconcileBlueprintInitialProgress(
              baseRecord,
              actorPosition === undefined ? {} : { actorPosition },
              observedCells,
              {
                nonSupportingLabels, inPlaceTransformations, equivalentMaterials, subgradeMaterials,
                equivalentPlaceWithByTarget, toleratedEmptyLabels: new Set(options.domainSpec?.toleratedEmptyLabels),
                fluidLabels,
                ...(options.domainSpec?.placementStateRules === undefined
                  ? {}
                  : { placementStateRules: options.domainSpec.placementStateRules }),
              },
            )
          : {
              blueprintId,
              revision: baseRecord.revision,
              status: "planned",
              ...(finalRoute.phases[0] === undefined ? {} : { currentPhaseId: finalRoute.phases[0].phaseId }),
              totalCells: cells.length,
              matchedCells: 0,
              missingCells: 0,
              misplacedCells: 0,
              unobservedCells: cells.length,
              phases: finalRoute.phases.map((phase) => ({
                phaseId: phase.phaseId,
                title: phase.title,
                status: "pending",
                total: phase.cells.length,
                matched: 0,
                missing: 0,
                misplaced: 0,
                unobserved: phase.cells.length,
              })),
              updatedAt: savedAt,
            };
      const record = withBlueprintProgress(baseRecord, initialProgress);
      // Serialize the blueprint save and its terminal job record with cancellation.
      await withJobLock(async () => {
        signal.throwIfAborted();
        await options.store.save(record);
        recentFailedDrafts.delete(blueprintId);
        if (options.onChanged !== undefined) {
          const records = await options.store.list().catch(() => undefined);
          if (records !== undefined) notifyObserver(() => options.onChanged?.(records));
        }
        await saveJobUnlocked({
          ...currentJob,
          status: "completed",
          stage: "finished",
          attemptsUsed,
          blueprintRevision: record.revision,
          ...(mergedWarnings.length === 0 ? {} : { warnings: mergedWarnings }),
          updatedAt: savedAt,
          endedAt: savedAt,
        }, record);
      });
    } catch (subagentError) {
      await withJobLock(async () => {
        const classified = classifySubagentError(subagentError, {
          disposed, timedOut, maxDurationMs,
          cancelledByAgent: activeControllers.get(jobId)?.cancelledByAgent === true,
        });
        const now = clock();
        if (classified.status === "cancelled") {
          recentFailedDrafts.delete(blueprintId);
        } else if (classified.status === "failed" && lastReusableDraft !== undefined) {
          recordFailedDraft(blueprintId, {
            siteBoundsKey,
            ...(baseRevision === undefined ? {} : { baseRevision }),
            draftJson: lastReusableDraft,
            failureSummary: formatFailureSummary(lastErrors, classified.message),
            recordedAt: now,
          });
        }
        await saveJobUnlocked({
          ...currentJob,
          status: classified.status,
          errorCode: classified.errorCode,
          errorMessage: classified.message,
          disconnected: classified.disconnected,
          updatedAt: now,
          endedAt: now,
        });
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    tool,
    reconcileDisconnected: () => withJobLock(reconcileOrphanedRunningJobs),
    readActiveCount: () => activeControllers.size,
    async dispose() {
      disposed = true;
      recentFailedDrafts.clear();
      runningStatusPolledInTurn.clear();
      lastStatusPollTurnId = null;
      for (const { controller } of activeControllers.values()) {
        controller.abort(new Error("runtime disconnected"));
      }
      // An admission already writing its initial record registers its aborted worker before releasing the lock.
      await persistenceLock;
      await Promise.allSettled([...activeWorkers]);
      await persistenceLock;
    },
  };
}

export function createBlueprintDesignTool(options: BlueprintDesignToolOptions): RegisteredTool {
  return createBlueprintDesignSubagent(options).tool;
}

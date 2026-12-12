/**
 * Read-only SQLite voxel map reader for Session spatial databases.
 *
 * Opens `<dataDir>/adapters/<adapterId>/<sessionKey>/spatial.sqlite` with
 * Node's built-in `node:sqlite` in read-only mode so live WAL-mode Session
 * databases can be inspected consistently without mutating them or blocking
 * active writes. Unknown cells are never fabricated as air.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { parentPort } from "node:worker_threads";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { inflateRawSync } from "node:zlib";

import type {
  VoxelBoundsView,
  VoxelCellEvidenceView,
  VoxelCellView,
  VoxelChunkTileView,
  VoxelDatabaseSummaryView,
  VoxelFactMarkerView,
  VoxelPathHeatCellView,
  VoxelRegionDataView,
  VoxelRegionQueryView,
  VoxelScopeSummaryView,
  VoxelVec3View,
} from "@ludensagent/control-plane/api-types";
import {
  VOXEL_REGION_LIMITS,
  VoxelMapReaderError,
  type VoxelMapErrorCode,
} from "@ludensagent/control-plane/voxel-map-reader";

const SECTION_SIZE = 16;
const SECTION_CELL_COUNT = SECTION_SIZE * SECTION_SIZE * SECTION_SIZE;
const SECTION_BITMAP_BYTES = SECTION_CELL_COUNT / 8;
const V3_COLUMN = {
  index: 0,
  stateComplete: 2,
  kind: 3,
  source: 5,
  sessionId: 7,
  actionId: 9,
  freshness: 11,
  staleReason: 13,
  observedAt: 15,
  worldTick: 23,
  observationId: 31,
  sequence: 39,
  revision: 47,
  validUntil: 55,
} as const;
const EVIDENCE_BYTES_PER_CELL = V3_COLUMN.validUntil + 8;
const EVIDENCE_STRING_COLUMNS = 6;
const MAX_FACT_CANDIDATES = 50_000;
const MAX_PATH_HEATMAP_CELLS = 16_384;
const CORRIDOR_OUT_MASK_LIMIT = 1 << 26;

export type VoxelRead =
  | { kind: "summary"; dbPath: string; fileName: string }
  | { kind: "region"; dbPath: string; query: Required<VoxelRegionQueryView> };

export type VoxelReply = { id: number } & (
  | { ok: true; result: VoxelDatabaseSummaryView | VoxelRegionDataView }
  | { ok: false; message: string; readerError?: { status: number; code: VoxelMapErrorCode } }
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bitsRequired(paletteLength: number): number {
  if (paletteLength <= 2) return 1;
  return Math.ceil(Math.log2(paletteLength));
}

function getBit(bytes: Uint8Array, index: number): boolean {
  return ((bytes[index >>> 3] ?? 0) & (1 << (index & 7))) !== 0;
}

function readCell(cells: Uint8Array, bits: number, index: number): number {
  const bitOffset = index * bits;
  const byteOffset = bitOffset >>> 3;
  const shift = bitOffset & 7;
  const bytesNeeded = Math.ceil((shift + bits) / 8);
  let combined = 0;
  for (let b = 0; b < bytesNeeded; b += 1) {
    combined |= (cells[byteOffset + b] ?? 0) << (b * 8);
  }
  return (combined >>> shift) & ((1 << bits) - 1);
}

function decodeBase64(text: string, label: string): Uint8Array {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `${label} is not valid base64`
    );
  }
  return new Uint8Array(Buffer.from(text, "base64"));
}

function isAirState(state: string): boolean {
  const bracket = state.indexOf("[");
  const name = bracket === -1 ? state : state.slice(0, bracket);
  return name === "air" || name === "minecraft:air";
}

function serializeLegacyBlockState(state: unknown): string {
  if (typeof state === "string") return state;
  if (!isRecord(state) || typeof state["name"] !== "string" || state["name"].length === 0) {
    throw new VoxelMapReaderError(500, "read_failed", "legacy block state is missing name");
  }
  const name = state["name"];
  const props = state["properties"];
  if (!isRecord(props)) return name;
  const entries = Object.entries(props)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${String(value)}`);
  return entries.length === 0 ? name : `${name}[${entries.join(",")}]`;
}

function requirePayloadString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new VoxelMapReaderError(500, "read_failed", `${label} must be a non-empty string`);
  }
  return value;
}

function requirePayloadBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    throw new VoxelMapReaderError(500, "read_failed", `${label} must be a boolean`);
  }
  return value;
}

function requirePayloadInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new VoxelMapReaderError(500, "read_failed", `${label} must be an integer`);
  }
  return value;
}

function requirePayloadNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new VoxelMapReaderError(500, "read_failed", `${label} must be a finite number`);
  }
  return value;
}

function optionalPayloadInteger(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : requirePayloadInteger(value, label);
}

function optionalPayloadNumber(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : requirePayloadNumber(value, label);
}

function requirePayloadStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new VoxelMapReaderError(500, "read_failed", `${label} must be a non-empty array`);
  }
  return value.map((entry, idx) => requirePayloadString(entry, `${label}[${idx}]`));
}

interface DecodedSection {
  readonly dim: string;
  readonly cx: number;
  readonly cz: number;
  readonly sy: number;
  readonly palette: readonly string[];
  readonly bits: number;
  readonly cells: Uint8Array;
  readonly evidence: readonly { readonly index: number; readonly evidence: VoxelCellEvidenceView }[];
  readonly traversed?: Uint8Array;
  readonly modified?: Uint8Array;
  readonly risk?: Uint8Array;
}

function requirePayloadOneOf<T extends string>(
  value: unknown,
  label: string,
  allowed: readonly T[]
): T {
  const str = requirePayloadString(value, label);
  if (!(allowed as readonly string[]).includes(str)) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `${label} must be one of ${allowed.join(", ")}`
    );
  }
  return str as T;
}

const EVIDENCE_KINDS = ["seen", "contact", "confirmed_effect"] as const;
const OBSERVATION_SOURCES = ["vision", "agent_action", "local_rescan"] as const;
const FRESHNESS_KINDS = ["FRESH", "STALE"] as const;
const STALE_REASONS = [
  "unloaded",
  "observation_gap",
  "expired",
  "pending_effect",
  "conflict",
] as const;

function decodeCompactV2Cell(
  raw: unknown,
  where: string
): { readonly index: number; readonly evidence: VoxelCellEvidenceView } {
  if (!isRecord(raw)) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: voxel cell payload must be an object`);
  }
  const index = requirePayloadInteger(raw["i"], `${where}.i`);
  const observedWorldTick = optionalPayloadNumber(raw["wt"], `${where}.wt`);
  const originObservationId = optionalPayloadInteger(raw["oid"], `${where}.oid`);
  const actionId =
    raw["act"] === undefined ? undefined : requirePayloadString(raw["act"], `${where}.act`);
  const staleReason =
    raw["sr"] === undefined
      ? undefined
      : requirePayloadOneOf(raw["sr"], `${where}.sr`, STALE_REASONS);
  const evidence: VoxelCellEvidenceView = {
    stateComplete: requirePayloadBoolean(raw["sc"], `${where}.sc`),
    evidence: requirePayloadOneOf(raw["e"], `${where}.e`, EVIDENCE_KINDS),
    observedAt: requirePayloadNumber(raw["at"], `${where}.at`),
    ...(observedWorldTick === undefined ? {} : { observedWorldTick }),
    source: requirePayloadOneOf(raw["s"], `${where}.s`, OBSERVATION_SOURCES),
    sessionId: requirePayloadString(raw["ses"], `${where}.ses`),
    ...(originObservationId === undefined ? {} : { originObservationId }),
    sequence: requirePayloadNumber(raw["seq"], `${where}.seq`),
    ...(actionId === undefined ? {} : { actionId }),
    revision: requirePayloadInteger(raw["r"], `${where}.r`),
    freshness: requirePayloadOneOf(raw["f"], `${where}.f`, FRESHNESS_KINDS),
    ...(staleReason === undefined ? {} : { staleReason }),
    validUntil: requirePayloadNumber(raw["vu"], `${where}.vu`),
  };
  return { index, evidence };
}

function decodeLegacyCell(
  raw: unknown,
  cells: Uint8Array,
  bits: number,
  palette: readonly string[],
  where: string,
  requireState: boolean
): { readonly index: number; readonly evidence: VoxelCellEvidenceView } {
  if (!isRecord(raw)) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: voxel cell payload must be an object`);
  }
  const index = requirePayloadInteger(raw["i"], `${where}.i`);
  const stored = raw["e"];
  if (!isRecord(stored)) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: legacy voxel cell evidence must be an object`);
  }
  const observation = stored["observation"];
  if (observation === undefined) {
    if ("stateComplete" in stored || "observedAt" in stored) {
      return decodeCompactV2Cell(
        {
          i: index,
          sc: stored["stateComplete"],
          e: stored["evidence"],
          at: stored["observedAt"],
          wt: stored["observedWorldTick"],
          s: stored["source"],
          ses: stored["sessionId"],
          oid: stored["originObservationId"],
          seq: stored["sequence"],
          act: stored["actionId"],
          r: stored["revision"],
          f: stored["freshness"],
          sr: stored["staleReason"],
          vu: stored["validUntil"],
        },
        where
      );
    }
    return decodeCompactV2Cell({ ...stored, i: index }, where);
  }
  if (!isRecord(observation)) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: legacy observation must be an object`);
  }
  if (observation["state"] === undefined) {
    if (requireState) {
      throw new VoxelMapReaderError(500, "read_failed", `${where}: v1 cell observation missing state`);
    }
  } else {
    const paletteIndex = readCell(cells, bits, index);
    if (palette[paletteIndex] !== serializeLegacyBlockState(observation["state"])) {
      throw new VoxelMapReaderError(500, "read_failed", `${where}: voxel cell ${index} palette/evidence disagree`);
    }
  }
  return decodeCompactV2Cell(
    {
      i: index,
      sc: observation["stateComplete"],
      e: observation["evidence"],
      at: observation["observedAt"],
      wt: observation["observedWorldTick"],
      s: observation["source"],
      ses: observation["sessionId"],
      oid: observation["originObservationId"],
      seq: observation["sequence"],
      act: observation["actionId"],
      r: stored["revision"],
      f: stored["freshness"],
      sr: stored["staleReason"],
      vu: stored["validUntil"],
    },
    where
  );
}

function inflateV3Evidence(raw: unknown, where: string) {
  if (!isRecord(raw) || !Array.isArray(raw["strings"])) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: invalid v3 evidence object`);
  }
  const label = `${where}.evidence.columns`;
  const encoded = decodeBase64(requirePayloadString(raw["columns"], label), label);
  let data: Buffer;
  try {
    data = inflateRawSync(encoded, {
      maxOutputLength: SECTION_CELL_COUNT * EVIDENCE_BYTES_PER_CELL,
    });
  } catch (error) {
    throw new VoxelMapReaderError(500, "read_failed", `${label} could not inflate: ${errorMessage(error)}`);
  }
  const count = data.byteLength / EVIDENCE_BYTES_PER_CELL;
  if (!Number.isInteger(count) || raw["strings"].length > count * EVIDENCE_STRING_COLUMNS) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: invalid v3 evidence column length or string table size`);
  }
  const strings = raw["strings"].map((value) => requirePayloadString(value, `${where}.evidence.strings entry`));
  return { data, count, strings };
}

function decodeV3Evidence(raw: unknown, where: string): DecodedSection["evidence"] {
  const { data, count, strings } = inflateV3Evidence(raw, where);
  // Each column occupies its full row count before the next column begins.
  const readString = (column: number, row: number, optional = false) => {
    const index = data.readInt16LE(column * count + row * 2);
    if (optional && index === -1) return undefined;
    const value = strings[index];
    if (value === undefined) {
      throw new VoxelMapReaderError(500, "read_failed", `${where}: v3 evidence string index ${index} out of range`);
    }
    return value;
  };
  return Array.from({ length: count }, (_, row) => {
    const stateComplete = data.readUInt8(V3_COLUMN.stateComplete * count + row);
    if (stateComplete > 1) {
      throw new VoxelMapReaderError(500, "read_failed", `${where}: v3 stateComplete must be 0 or 1`);
    }
    const readNumber = (column: number) => data.readDoubleLE(column * count + row * 8);
    const worldTick = readNumber(V3_COLUMN.worldTick);
    const observationId = readNumber(V3_COLUMN.observationId);
    return decodeCompactV2Cell({
      i: data.readUInt16LE(V3_COLUMN.index * count + row * 2),
      sc: stateComplete === 1,
      e: readString(V3_COLUMN.kind, row),
      s: readString(V3_COLUMN.source, row),
      ses: readString(V3_COLUMN.sessionId, row),
      act: readString(V3_COLUMN.actionId, row, true),
      f: readString(V3_COLUMN.freshness, row),
      sr: readString(V3_COLUMN.staleReason, row, true),
      at: readNumber(V3_COLUMN.observedAt),
      wt: Number.isNaN(worldTick) ? undefined : worldTick,
      oid: Number.isNaN(observationId) ? undefined : observationId,
      seq: readNumber(V3_COLUMN.sequence),
      r: readNumber(V3_COLUMN.revision),
      vu: readNumber(V3_COLUMN.validUntil),
    }, where);
  });
}

function decodeSectionPayload(
  payload: unknown,
  where: string,
  cx: number,
  cz: number,
  sy: number,
  dimension: string
): DecodedSection {
  if (typeof payload !== "string" || payload.length === 0) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: empty section payload`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch (error) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `${where}: invalid JSON payload (${errorMessage(error)})`
    );
  }
  if (!isRecord(raw)) {
    throw new VoxelMapReaderError(500, "read_failed", `${where}: payload must be a JSON object`);
  }
  const version = raw["v"];
  if (version !== 1 && version !== 2 && version !== 3) {
    throw new VoxelMapReaderError(
      422,
      "voxel_map_unsupported",
      `${where}: unsupported section payload version ${String(version)}`
    );
  }

  const dim = requirePayloadString(raw["dim"], `${where}.dim`);
  const payloadCx = requirePayloadInteger(raw["cx"], `${where}.cx`);
  const payloadCz = requirePayloadInteger(raw["cz"], `${where}.cz`);
  const payloadSy = requirePayloadInteger(raw["sy"], `${where}.sy`);
  if (dim !== dimension || payloadCx !== cx || payloadCz !== cz || payloadSy !== sy) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `${where}: payload coordinates (${dim}, ${payloadCx}, ${payloadSy}, ${payloadCz}) disagree with table row`
    );
  }

  const palette = requirePayloadStringArray(raw["palette"], `${where}.palette`);
  const bits = requirePayloadInteger(raw["bits"], `${where}.bits`);
  requirePayloadInteger(raw["revision"], `${where}.revision`);
  if (bits !== bitsRequired(palette.length)) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `${where}: bits ${bits} does not match palette length ${palette.length}`
    );
  }
  const cells = decodeBase64(requirePayloadString(raw["cells"], `${where}.cells`), `${where}.cells`);
  const expectedCellBytes = Math.ceil((SECTION_CELL_COUNT * bits) / 8);
  if (cells.length !== expectedCellBytes) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `${where}: cells byte length ${cells.length} does not match expected ${expectedCellBytes}`
    );
  }
  const modern = version === 3 || (version === 2 && typeof raw["explored"] === "string");
  const rawEvidence = raw["evidence"];
  let evidence: DecodedSection["evidence"];
  if (version === 3) {
    optionalPayloadInteger(raw["rr"], `${where}.rr`);
    evidence = decodeV3Evidence(rawEvidence, where);
  } else {
    if (!Array.isArray(rawEvidence)) {
      throw new VoxelMapReaderError(500, "read_failed", `${where}: evidence must be an array`);
    }
    evidence = rawEvidence.map((cell) => modern
      ? decodeCompactV2Cell(cell, where)
      : decodeLegacyCell(cell, cells, bits, palette, where, version === 1)
    );
  }

  if (modern) {
    const explored = decodeBase64(
      requirePayloadString(raw["explored"], `${where}.explored`),
      `${where}.explored`
    );
    const traversed = decodeBase64(
      requirePayloadString(raw["traversed"], `${where}.traversed`),
      `${where}.traversed`
    );
    const stale = decodeBase64(
      requirePayloadString(raw["stale"], `${where}.stale`),
      `${where}.stale`
    );
    const risk = decodeBase64(
      requirePayloadString(raw["risk"], `${where}.risk`),
      `${where}.risk`
    );
    const modified = decodeBase64(
      requirePayloadString(raw["modified"], `${where}.modified`),
      `${where}.modified`
    );
    for (const [name, bitmap] of [
      ["explored", explored],
      ["traversed", traversed],
      ["stale", stale],
      ["risk", risk],
      ["modified", modified],
    ] as const) {
      if (bitmap.length !== SECTION_BITMAP_BYTES) {
        throw new VoxelMapReaderError(
          500,
          "read_failed",
          `${where}: ${name} bitmap length ${bitmap.length} does not match ${SECTION_BITMAP_BYTES}`
        );
      }
    }
    const seen = new Set<number>();
    for (const entry of evidence) {
      if (entry.index < 0 || entry.index >= SECTION_CELL_COUNT) {
        throw new VoxelMapReaderError(
          500,
          "read_failed",
          `${where}: evidence index ${entry.index} out of range 0..4095`
        );
      }
      if (seen.has(entry.index)) {
        throw new VoxelMapReaderError(
          500,
          "read_failed",
          `${where}: duplicate evidence index ${entry.index}`
        );
      }
      seen.add(entry.index);
      if (!getBit(explored, entry.index)) {
        throw new VoxelMapReaderError(
          500,
          "read_failed",
          `${where}: explored bitmap disagrees with evidence at index ${entry.index}`
        );
      }
    }
    let exploredCount = 0;
    for (let index = 0; index < SECTION_CELL_COUNT; index += 1) {
      if (getBit(explored, index)) exploredCount += 1;
    }
    if (exploredCount !== seen.size) {
      throw new VoxelMapReaderError(
        500,
        "read_failed",
        `${where}: explored bitmap count ${exploredCount} disagrees with evidence count ${seen.size}`
      );
    }
    return {
      dim,
      cx,
      cz,
      sy,
      palette,
      bits,
      cells,
      evidence,
      traversed,
      modified,
      risk,
    };
  }

  return { dim, cx, cz, sy, palette, bits, cells, evidence };
}

const SPATIAL_REQUIRED_COLUMNS = [
  "world_id",
  "dimension",
  "cx",
  "cz",
  "sy",
  "payload",
  "observed_cells",
] as const;

function readTableNames(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as { name?: unknown }[];
  return new Set(
    rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))
  );
}

function assertColumns(
  db: DatabaseSync,
  table: string,
  required: readonly string[]
): void {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as {
    name?: unknown;
  }[];
  const columns = new Set(
    rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))
  );
  const missing = required.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    throw new VoxelMapReaderError(
      422,
      "voxel_map_unsupported",
      `spatial database table ${table} is missing required columns: ${missing.join(", ")}`
    );
  }
}

function inspectSchema(db: DatabaseSync): number {
  const tables = readTableNames(db);
  if (!tables.has("spatial_sections")) {
    throw new VoxelMapReaderError(
      422,
      "voxel_map_unsupported",
      "spatial database is missing the spatial_sections table"
    );
  }
  assertColumns(db, "spatial_sections", SPATIAL_REQUIRED_COLUMNS);
  if (tables.has("schema_meta")) {
    assertColumns(db, "schema_meta", ["key", "value"]);
  }
  if (tables.has("fact_resources")) {
    assertColumns(db, "fact_resources", [
      "world_id",
      "dim",
      "source_x",
      "source_y",
      "source_z",
      "observed_at",
      "revoked",
      "payload",
    ]);
  }
  if (tables.has("fact_containers")) {
    assertColumns(db, "fact_containers", [
      "world_id",
      "dim",
      "x",
      "y",
      "z",
      "observed_at",
      "gone",
      "payload",
    ]);
  }
  if (tables.has("fact_places")) {
    assertColumns(db, "fact_places", [
      "world_id",
      "dim",
      "observed_at",
      "gone",
      "payload",
    ]);
  }
  if (!tables.has("schema_meta")) {
    return 0;
  }
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .get("schema_version") as { value?: unknown } | undefined;
  const value = row?.value;
  if (value === undefined || value === null) return 0;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new VoxelMapReaderError(
    422,
    "voxel_map_unsupported",
    `unrecognized schema_version in schema_meta: ${String(value)}`
  );
}

function readDbString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new VoxelMapReaderError(500, "read_failed", `database column ${label} must be a non-empty string`);
  }
  return value;
}

function readDbInteger(value: unknown, label: string): number {
  const num = typeof value === "bigint" ? Number(value) : value;
  if (typeof num !== "number" || !Number.isSafeInteger(num)) {
    throw new VoxelMapReaderError(500, "read_failed", `database column ${label} must be a safe integer`);
  }
  return num;
}

function readDbCount(value: unknown, label: string): number {
  const count = readDbInteger(value, label);
  if (count < 0) {
    throw new VoxelMapReaderError(500, "read_failed", `database column ${label} cannot be negative`);
  }
  return count;
}

function readDbFiniteNumber(value: unknown, label: string): number {
  const num = typeof value === "bigint" ? Number(value) : value;
  if (typeof num !== "number" || !Number.isFinite(num)) {
    throw new VoxelMapReaderError(500, "read_failed", `database column ${label} must be a finite number`);
  }
  return num;
}

function readDbFlag(value: unknown, label: string): boolean {
  if (value === 0 || value === 0n) return false;
  if (value === 1 || value === 1n) return true;
  throw new VoxelMapReaderError(500, "read_failed", `database column ${label} must be 0 or 1`);
}

function openReadOnlyDatabase(
  dbPath: string
): { readonly db: DatabaseSync; readonly fileBytes: number } {
  let info;
  try {
    info = statSync(dbPath);
  } catch {
    info = null;
  }
  if (info === null || !info.isFile()) {
    throw new VoxelMapReaderError(
      404,
      "voxel_map_not_found",
      "this session has no spatial voxel map database yet"
    );
  }
  if (info.size === 0) {
    throw new VoxelMapReaderError(
      422,
      "voxel_map_unsupported",
      "spatial voxel map database file is empty"
    );
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA query_only = ON");
  } catch (error) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `failed to open spatial voxel map database: ${errorMessage(error)}`
    );
  }
  return { db, fileBytes: info.size };
}

interface VisitedFootprintBucket {
  readonly dimension: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly visitedAt: number;
}

function readVisitedFootprintBuckets(dbPath: string): readonly VisitedFootprintBucket[] {
  let rawText: string;
  try {
    rawText = readFileSync(join(dirname(dbPath), "visited-footprints.json"), "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["buckets"])) return [];
  return parsed["buckets"]
    .flatMap((entry): VisitedFootprintBucket[] => {
      if (!isRecord(entry)) return [];
      const { dimension, x, y, z, visitedAt } = entry;
      if (
        typeof dimension !== "string" ||
        dimension.length === 0 ||
        typeof x !== "number" ||
        !Number.isFinite(x) ||
        typeof y !== "number" ||
        !Number.isFinite(y) ||
        typeof z !== "number" ||
        !Number.isFinite(z) ||
        typeof visitedAt !== "number" ||
        !Number.isFinite(visitedAt)
      ) {
        return [];
      }
      return [{ dimension, x, y, z, visitedAt }];
    })
    .sort((a, b) => b.visitedAt - a.visitedAt);
}

const PAYLOAD_TIMESTAMP_RE = /"(?:at|observedAt)":(-?\d+(?:\.\d+)?)/g;

function maxObservedAtInPayload(payload: unknown): number {
  if (typeof payload !== "string" || payload.length === 0) return -Infinity;
  let maxAt = -Infinity;
  if (/"v"\s*:\s*3\b/.test(payload)) {
    try {
      const raw: unknown = JSON.parse(payload);
      if (isRecord(raw) && raw["v"] === 3) {
        const { data, count } = inflateV3Evidence(raw["evidence"], "suggested center");
        for (let row = 0; row < count; row += 1) {
          const ts = data.readDoubleLE(V3_COLUMN.observedAt * count + row * 8);
          if (Number.isFinite(ts) && ts > maxAt) maxAt = ts;
        }
        return maxAt;
      }
    } catch {
      // Summary can still suggest a center when a candidate payload is corrupt.
      return -Infinity;
    }
  }
  for (const match of payload.matchAll(PAYLOAD_TIMESTAMP_RE)) {
    const ts = Number(match[1]);
    if (Number.isFinite(ts) && ts > maxAt) maxAt = ts;
  }
  return maxAt;
}

function sectionColumnsOf(db: DatabaseSync): Set<string> {
  const rows = db.prepare('PRAGMA table_info("spatial_sections")').all() as {
    name?: unknown;
  }[];
  return new Set(
    rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))
  );
}

function selectSuggestedCenter(
  db: DatabaseSync,
  sectionColumns: ReadonlySet<string>,
  footprints: readonly VisitedFootprintBucket[],
  hasSectionStmt: ReturnType<DatabaseSync["prepare"]>,
  fallbackCenterStmt: ReturnType<DatabaseSync["prepare"]>,
  worldId: string,
  dimension: string
): VoxelVec3View {
  for (const bucket of footprints) {
    if (bucket.dimension !== dimension) continue;
    const x = Math.floor(bucket.x);
    const y = Math.floor(bucket.y);
    const z = Math.floor(bucket.z);
    const cx = Math.floor(x / SECTION_SIZE);
    const cz = Math.floor(z / SECTION_SIZE);
    const sy = Math.floor(y / SECTION_SIZE);
    if (hasSectionStmt.get(worldId, dimension, cx, cz, sy) !== undefined) {
      return { x, y, z };
    }
  }

  const candidateSql =
    sectionColumns.has("seq") && sectionColumns.has("revision")
      ? "SELECT cx, cz, sy, observed_cells, payload FROM (" +
        "SELECT cx, cz, sy, observed_cells, payload FROM spatial_sections " +
        "WHERE world_id = ? AND dimension = ? ORDER BY seq DESC LIMIT 128" +
        ") UNION " +
        "SELECT cx, cz, sy, observed_cells, payload FROM (" +
        "SELECT cx, cz, sy, observed_cells, payload FROM spatial_sections " +
        "WHERE world_id = ? AND dimension = ? ORDER BY revision DESC LIMIT 128" +
        ")"
      : "SELECT cx, cz, sy, observed_cells, payload FROM spatial_sections " +
        "WHERE world_id = ? AND dimension = ? ORDER BY rowid DESC LIMIT 256";
  const bind: SQLInputValue[] =
    sectionColumns.has("seq") && sectionColumns.has("revision")
      ? [worldId, dimension, worldId, dimension]
      : [worldId, dimension];
  const candidates = db.prepare(candidateSql).all(...bind) as Record<string, unknown>[];

  let best: { cx: number; cz: number; sy: number; cells: number; maxAt: number } | null = null;
  for (const row of candidates) {
    const cx = readDbInteger(row["cx"], "spatial_sections.cx");
    const cz = readDbInteger(row["cz"], "spatial_sections.cz");
    const sy = readDbInteger(row["sy"], "spatial_sections.sy");
    const cells = readDbCount(row["observed_cells"], "spatial_sections.observed_cells");
    const maxAt = maxObservedAtInPayload(row["payload"]);
    if (!Number.isFinite(maxAt)) continue;
    if (
      best === null ||
      maxAt > best.maxAt ||
      (maxAt === best.maxAt &&
        (cells > best.cells ||
          (cells === best.cells &&
            (cx < best.cx || (cx === best.cx && (cz < best.cz || (cz === best.cz && sy < best.sy)))))))
    ) {
      best = { cx, cz, sy, cells, maxAt };
    }
  }

  if (best !== null) {
    return {
      x: best.cx * SECTION_SIZE + SECTION_SIZE / 2,
      y: best.sy * SECTION_SIZE + SECTION_SIZE / 2,
      z: best.cz * SECTION_SIZE + SECTION_SIZE / 2,
    };
  }

  const centerRow = fallbackCenterStmt.get(worldId, dimension) as
    | Record<string, unknown>
    | undefined;
  if (centerRow === undefined) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `cannot determine suggested center for ${worldId}/${dimension}`
    );
  }
  const centerCx = readDbInteger(centerRow["cx"], "spatial_sections.cx");
  const centerCz = readDbInteger(centerRow["cz"], "spatial_sections.cz");
  const centerSy = readDbInteger(centerRow["sy"], "spatial_sections.sy");
  return {
    x: centerCx * SECTION_SIZE + SECTION_SIZE / 2,
    y: centerSy * SECTION_SIZE + SECTION_SIZE / 2,
    z: centerCz * SECTION_SIZE + SECTION_SIZE / 2,
  };
}

/** Reads directory metadata, chunk tiles, and active place landmarks from a Session's spatial database. */
function readSessionVoxelSummary(
  dbPath: string,
  fileName: string
): VoxelDatabaseSummaryView {
  const { db, fileBytes } = openReadOnlyDatabase(dbPath);
  try {
    const schemaVersion = inspectSchema(db);
    const tables = readTableNames(db);
    const sectionColumns = sectionColumnsOf(db);
    const footprints = readVisitedFootprintBuckets(dbPath);
    const scopeRows = db
      .prepare(
        "SELECT world_id, dimension, COUNT(*) AS sections, SUM(observed_cells) AS observed_cells, " +
          "MIN(cx) AS min_cx, MAX(cx) AS max_cx, MIN(cz) AS min_cz, MAX(cz) AS max_cz, " +
          "MIN(sy) AS min_sy, MAX(sy) AS max_sy " +
          "FROM spatial_sections GROUP BY world_id, dimension ORDER BY world_id, dimension"
      )
      .all() as Record<string, unknown>[];

    const chunkStmt = db.prepare(
      "SELECT cx, cz, COUNT(*) AS sections, SUM(observed_cells) AS observed_cells " +
        "FROM spatial_sections WHERE world_id = ? AND dimension = ? GROUP BY cx, cz ORDER BY cx, cz"
    );
    const hasSectionStmt = db.prepare(
      "SELECT 1 FROM spatial_sections WHERE world_id = ? AND dimension = ? AND cx = ? AND cz = ? AND sy = ? LIMIT 1"
    );
    const centerStmt = db.prepare(
      "SELECT cx, cz, sy FROM spatial_sections WHERE world_id = ? AND dimension = ? " +
        "ORDER BY observed_cells DESC, cx ASC, cz ASC, sy ASC LIMIT 1"
    );

    const scopes: VoxelScopeSummaryView[] = scopeRows.map((row) => {
      const worldId = readDbString(row["world_id"], "spatial_sections.world_id");
      const dimension = readDbString(row["dimension"], "spatial_sections.dimension");
      const sections = readDbCount(row["sections"], "spatial_sections.sections");
      const observedCells = readDbCount(
        row["observed_cells"],
        "spatial_sections.observed_cells"
      );
      const minCx = readDbInteger(row["min_cx"], "spatial_sections.min_cx");
      const maxCx = readDbInteger(row["max_cx"], "spatial_sections.max_cx");
      const minCz = readDbInteger(row["min_cz"], "spatial_sections.min_cz");
      const maxCz = readDbInteger(row["max_cz"], "spatial_sections.max_cz");
      const minSy = readDbInteger(row["min_sy"], "spatial_sections.min_sy");
      const maxSy = readDbInteger(row["max_sy"], "spatial_sections.max_sy");

      const chunkRows = chunkStmt.all(worldId, dimension) as Record<string, unknown>[];
      const chunks: VoxelChunkTileView[] = chunkRows.map((chunk) => ({
        cx: readDbInteger(chunk["cx"], "spatial_sections.cx"),
        cz: readDbInteger(chunk["cz"], "spatial_sections.cz"),
        sections: readDbCount(chunk["sections"], "spatial_sections.sections"),
        observedCells: readDbCount(
          chunk["observed_cells"],
          "spatial_sections.observed_cells"
        ),
      }));

      const suggestedCenter = selectSuggestedCenter(
        db,
        sectionColumns,
        footprints,
        hasSectionStmt,
        centerStmt,
        worldId,
        dimension
      );

      const markers = tables.has("fact_places")
        ? readScopePlaceMarkers(db, worldId, dimension)
        : [];

      return {
        worldId,
        dimension,
        sections,
        observedCells,
        bounds: {
          minX: minCx * SECTION_SIZE,
          maxX: maxCx * SECTION_SIZE + SECTION_SIZE - 1,
          minY: minSy * SECTION_SIZE,
          maxY: maxSy * SECTION_SIZE + SECTION_SIZE - 1,
          minZ: minCz * SECTION_SIZE,
          maxZ: maxCz * SECTION_SIZE + SECTION_SIZE - 1,
        },
        suggestedCenter,
        chunks,
        ...(markers.length === 0 ? {} : { markers }),
      };
    });

    return { fileName, fileBytes, schemaVersion, scopes };
  } finally {
    db.close();
  }
}

function parseFactPayload(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "string") {
    throw new VoxelMapReaderError(500, "read_failed", `${context}: payload is not text`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `${context}: invalid JSON payload (${errorMessage(error)})`
    );
  }
  if (!isRecord(parsed)) {
    throw new VoxelMapReaderError(500, "read_failed", `${context}: payload must be a JSON object`);
  }
  return parsed;
}

function readFactSource(payload: Record<string, unknown>): string {
  const source = payload["source"];
  if (typeof source === "string") return source;
  if (isRecord(source) && typeof source["source"] === "string") {
    return source["source"];
  }
  return "";
}

function readPoint(value: unknown, label: string): VoxelVec3View {
  if (!isRecord(value)) {
    throw new VoxelMapReaderError(500, "read_failed", `${label} must be an object with x/y/z`);
  }
  return {
    x: requirePayloadNumber(value["x"], `${label}.x`),
    y: requirePayloadNumber(value["y"], `${label}.y`),
    z: requirePayloadNumber(value["z"], `${label}.z`),
  };
}

function isEntityPlaceFact(
  id: string,
  placeKind: string,
  payload: Record<string, unknown>
): boolean {
  if (placeKind === "entity") return true;
  if (id.startsWith("mob:")) return true;
  const hostData = payload["hostData"];
  return isRecord(hostData) && hostData["kind"] === "tracked_mob";
}

/** Decodes one `fact_places` row into a fact marker without spatial filtering. */
function markerFromPlaceRow(row: Record<string, unknown>): VoxelFactMarkerView {
  const worldId = readDbString(row["world_id"], "fact_places.world_id");
  const dimension = readDbString(row["dim"], "fact_places.dim");
  const payload = parseFactPayload(row["payload"], `fact_places (${worldId}/${dimension})`);
  const id = requirePayloadString(payload["id"], "fact_places.payload.id");
  const label = requirePayloadString(payload["label"], `fact_places ${id}.label`);
  const location = payload["location"];
  if (!isRecord(location)) {
    throw new VoxelMapReaderError(500, "read_failed", `fact_places ${id} missing location`);
  }
  let pos: VoxelVec3View;
  let locationKind: "exact" | "area";
  let radius: number | undefined;
  if (location["kind"] === "exact") {
    pos = readPoint(location["pos"], `fact_places ${id}.location.pos`);
    locationKind = "exact";
  } else if (location["kind"] === "area") {
    pos = readPoint(location["center"], `fact_places ${id}.location.center`);
    radius = requirePayloadNumber(location["radius"], `fact_places ${id}.location.radius`);
    if (radius < 0) {
      throw new VoxelMapReaderError(
        500,
        "read_failed",
        `fact_places ${id}.location.radius cannot be negative`
      );
    }
    locationKind = "area";
  } else {
    throw new VoxelMapReaderError(
      500,
      "read_failed",
      `fact_places ${id}.location.kind must be exact or area`
    );
  }
  const placeKind =
    typeof payload["kind"] === "string" && payload["kind"].length > 0
      ? payload["kind"]
      : "place";
  const isEntity = isEntityPlaceFact(id, placeKind, payload);
  const hostKind =
    isRecord(payload["hostData"]) &&
    typeof payload["hostData"]["kind"] === "string" &&
    payload["hostData"]["kind"].length > 0
      ? payload["hostData"]["kind"]
      : undefined;
  return {
    id,
    type: isEntity ? "entity" : placeKind === "portal" ? "portal" : "place",
    kind: isEntity ? (hostKind ?? "entity") : placeKind,
    label,
    worldId,
    dimension,
    pos,
    locationKind,
    ...(radius === undefined ? {} : { radius }),
    observedAt: readDbFiniteNumber(row["observed_at"], `fact_places ${id}.observed_at`),
    source: readFactSource(payload),
    gone: readDbFlag(row["gone"], `fact_places ${id}.gone`),
    data: payload,
  };
}

function readFacts(
  db: DatabaseSync,
  query: Required<VoxelRegionQueryView>
): VoxelFactMarkerView[] {
  const tables = readTableNames(db);
  const b = query.bounds;
  const hasResources = tables.has("fact_resources");
  const hasContainers = tables.has("fact_containers");
  const hasPlaces = tables.has("fact_places");

  let candidateRows = 0;
  if (hasResources) {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS count FROM fact_resources WHERE world_id = ? AND dim = ? " +
          "AND source_x BETWEEN ? AND ? AND source_y BETWEEN ? AND ? AND source_z BETWEEN ? AND ?"
      )
      .get(
        query.worldId,
        query.dimension,
        b.minX,
        b.maxX,
        b.minY,
        b.maxY,
        b.minZ,
        b.maxZ
      ) as { count?: unknown };
    candidateRows += readDbCount(row.count, "fact_resources.count");
  }
  if (hasContainers) {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS count FROM fact_containers WHERE world_id = ? AND dim = ? " +
          "AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND z BETWEEN ? AND ?"
      )
      .get(
        query.worldId,
        query.dimension,
        b.minX,
        b.maxX,
        b.minY,
        b.maxY,
        b.minZ,
        b.maxZ
      ) as { count?: unknown };
    candidateRows += readDbCount(row.count, "fact_containers.count");
  }
  if (hasPlaces) {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM fact_places WHERE world_id = ? AND dim = ?")
      .get(query.worldId, query.dimension) as { count?: unknown };
    candidateRows += readDbCount(row.count, "fact_places.count");
  }
  if (candidateRows > MAX_FACT_CANDIDATES) {
    throw new VoxelMapReaderError(
      413,
      "voxel_map_capacity",
      `semantic fact candidate rows (${candidateRows}) exceed limit ${MAX_FACT_CANDIDATES}`
    );
  }

  const markers: VoxelFactMarkerView[] = [];
  if (hasResources) {
    const rows = db
      .prepare(
        "SELECT world_id, dim, source_x, source_y, source_z, observed_at, revoked, payload " +
          "FROM fact_resources WHERE world_id = ? AND dim = ? " +
          "AND source_x BETWEEN ? AND ? AND source_y BETWEEN ? AND ? AND source_z BETWEEN ? AND ?"
      )
      .all(
        query.worldId,
        query.dimension,
        b.minX,
        b.maxX,
        b.minY,
        b.maxY,
        b.minZ,
        b.maxZ
      ) as Record<string, unknown>[];
    for (const row of rows) {
      const worldId = readDbString(row["world_id"], "fact_resources.world_id");
      const dimension = readDbString(row["dim"], "fact_resources.dim");
      const x = readDbInteger(row["source_x"], "fact_resources.source_x");
      const y = readDbInteger(row["source_y"], "fact_resources.source_y");
      const z = readDbInteger(row["source_z"], "fact_resources.source_z");
      const payload = parseFactPayload(row["payload"], `fact_resources (${x},${y},${z})`);
      const id = requirePayloadString(payload["id"], "fact_resources.payload.id");
      const label = requirePayloadString(payload["label"], `fact_resources ${id}.label`);
      const kind =
        typeof payload["resourceType"] === "string" && payload["resourceType"].length > 0
          ? payload["resourceType"]
          : "resource";
      const hostData = isRecord(payload["hostData"]) ? payload["hostData"] : undefined;
      const radius = hostData?.["mergeRadius"];
      markers.push({
        id,
        type: "resource",
        kind,
        label,
        worldId,
        dimension,
        pos: { x, y, z },
        ...(typeof radius === "number" && Number.isFinite(radius) && radius > 0
          ? { locationKind: "area", radius }
          : { locationKind: "exact" }),
        observedAt: readDbFiniteNumber(row["observed_at"], `fact_resources ${id}.observed_at`),
        source: readFactSource(payload),
        gone: readDbFlag(row["revoked"], `fact_resources ${id}.revoked`),
        data: payload,
      });
    }
  }
  if (hasContainers) {
    const rows = db
      .prepare(
        "SELECT world_id, dim, x, y, z, observed_at, gone, payload " +
          "FROM fact_containers WHERE world_id = ? AND dim = ? " +
          "AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND z BETWEEN ? AND ?"
      )
      .all(
        query.worldId,
        query.dimension,
        b.minX,
        b.maxX,
        b.minY,
        b.maxY,
        b.minZ,
        b.maxZ
      ) as Record<string, unknown>[];
    for (const row of rows) {
      const worldId = readDbString(row["world_id"], "fact_containers.world_id");
      const dimension = readDbString(row["dim"], "fact_containers.dim");
      const x = readDbInteger(row["x"], "fact_containers.x");
      const y = readDbInteger(row["y"], "fact_containers.y");
      const z = readDbInteger(row["z"], "fact_containers.z");
      const payload = parseFactPayload(row["payload"], `fact_containers (${x},${y},${z})`);
      const id = requirePayloadString(payload["id"], "fact_containers.payload.id");
      const hostData = isRecord(payload["hostData"]) ? payload["hostData"] : undefined;
      const hostLabel =
        hostData !== undefined &&
        typeof hostData["label"] === "string" &&
        hostData["label"].length > 0
          ? hostData["label"]
          : undefined;
      const externalRef =
        typeof payload["externalRef"] === "string" && payload["externalRef"].length > 0
          ? payload["externalRef"]
          : undefined;
      const label = hostLabel ?? externalRef;
      if (label === undefined) {
        throw new VoxelMapReaderError(
          500,
          "read_failed",
          `fact_containers ${id} is missing hostData.label or externalRef`
        );
      }
      markers.push({
        id,
        type: "container",
        kind: "container",
        label,
        worldId,
        dimension,
        pos: { x, y, z },
        locationKind: "exact",
        observedAt: readDbFiniteNumber(row["observed_at"], `fact_containers ${id}.observed_at`),
        source: readFactSource(payload),
        gone: readDbFlag(row["gone"], `fact_containers ${id}.gone`),
        data: payload,
      });
    }
  }
  if (hasPlaces) {
    const rows = db
      .prepare(
        "SELECT world_id, dim, observed_at, gone, payload FROM fact_places WHERE world_id = ? AND dim = ?"
      )
      .all(query.worldId, query.dimension) as Record<string, unknown>[];
    for (const row of rows) {
      const marker = markerFromPlaceRow(row);
      if (
        marker.pos.x < b.minX ||
        marker.pos.x > b.maxX ||
        marker.pos.y < b.minY ||
        marker.pos.y > b.maxY ||
        marker.pos.z < b.minZ ||
        marker.pos.z > b.maxZ
      ) {
        continue;
      }
      markers.push(marker);
    }
  }
  return markers;
}

/**
 * Reads active (`gone = 0`) place landmarks for one scope. Summary markers are
 * coarse overview points, so every recorded place is reported as `type: "place"`
 * while its payload kind stays available in `kind` and `data`.
 */
function readScopePlaceMarkers(
  db: DatabaseSync,
  worldId: string,
  dimension: string
): VoxelFactMarkerView[] {
  const rows = db
    .prepare(
      "SELECT world_id, dim, observed_at, gone, payload FROM fact_places " +
        "WHERE world_id = ? AND dim = ? AND gone = 0"
    )
    .all(worldId, dimension) as Record<string, unknown>[];
  return rows.map((row) => {
    const marker = markerFromPlaceRow(row);
    return marker.type === "entity" ? marker : { ...marker, type: "place" };
  });
}

/**
 * Reads corridor traversal heat for a bounded region. Older databases that
 * predate the corridor lattice simply have no table and yield an empty list.
 */
function readPathHeatmap(
  db: DatabaseSync,
  query: Required<VoxelRegionQueryView>
): VoxelPathHeatCellView[] {
  const table = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'corridor_lattice_cells'"
    )
    .get() as { name?: unknown } | undefined;
  if (table === undefined) return [];

  const bounds = query.bounds;
  const rows = db
    .prepare(
      "SELECT bx, by, bz, ax, ay, az, out_mask, hits, last_visited_at, flags " +
        "FROM corridor_lattice_cells " +
        "WHERE world_id = ? AND dim = ? " +
        "AND ax BETWEEN ? AND ? AND ay BETWEEN ? AND ? AND az BETWEEN ? AND ? " +
        "ORDER BY hits DESC, bx, by, bz LIMIT ?"
    )
    .all(
      query.worldId,
      query.dimension,
      bounds.minX,
      bounds.maxX,
      bounds.minY,
      bounds.maxY,
      bounds.minZ,
      bounds.maxZ,
      MAX_PATH_HEATMAP_CELLS
    ) as Record<string, unknown>[];

  return rows.flatMap((row): VoxelPathHeatCellView[] => {
    const hits = readDbCount(row["hits"], "corridor_lattice_cells.hits");
    if (hits < 1) return [];
    const outMask = readDbCount(
      row["out_mask"],
      "corridor_lattice_cells.out_mask"
    );
    if (outMask >= CORRIDOR_OUT_MASK_LIMIT) {
      throw new VoxelMapReaderError(
        500,
        "read_failed",
        `database column corridor_lattice_cells.out_mask must be below ${CORRIDOR_OUT_MASK_LIMIT}`
      );
    }
    return [
      {
        bx: readDbInteger(row["bx"], "corridor_lattice_cells.bx"),
        by: readDbInteger(row["by"], "corridor_lattice_cells.by"),
        bz: readDbInteger(row["bz"], "corridor_lattice_cells.bz"),
        x: readDbInteger(row["ax"], "corridor_lattice_cells.ax"),
        y: readDbInteger(row["ay"], "corridor_lattice_cells.ay"),
        z: readDbInteger(row["az"], "corridor_lattice_cells.az"),
        outMask,
        hits,
        lastVisitedAt: readDbFiniteNumber(
          row["last_visited_at"],
          "corridor_lattice_cells.last_visited_at"
        ),
        flags: readDbCount(row["flags"], "corridor_lattice_cells.flags"),
      },
    ];
  });
}

/** Reads and decodes observed voxels and semantic facts for a bounded region. */
function readSessionVoxelRegion(
  dbPath: string,
  query: Required<VoxelRegionQueryView>
): VoxelRegionDataView {
  const { db } = openReadOnlyDatabase(dbPath);
  try {
    inspectSchema(db);
    const bounds = query.bounds;
    const limits = VOXEL_REGION_LIMITS[query.limitPreset];
    const minCx = Math.floor(bounds.minX / SECTION_SIZE);
    const maxCx = Math.floor(bounds.maxX / SECTION_SIZE);
    const minCz = Math.floor(bounds.minZ / SECTION_SIZE);
    const maxCz = Math.floor(bounds.maxZ / SECTION_SIZE);
    const minSy = Math.floor(bounds.minY / SECTION_SIZE);
    const maxSy = Math.floor(bounds.maxY / SECTION_SIZE);

    const where =
      "world_id = ? AND dimension = ? " +
      "AND cx BETWEEN ? AND ? AND cz BETWEEN ? AND ? AND sy BETWEEN ? AND ?";
    const bind: SQLInputValue[] = [
      query.worldId,
      query.dimension,
      minCx,
      maxCx,
      minCz,
      maxCz,
      minSy,
      maxSy,
    ];

    const preflight = db
      .prepare(
        `SELECT COUNT(*) AS sections, COALESCE(SUM(length(payload)), 0) AS payload_bytes ` +
          `FROM spatial_sections WHERE ${where}`
      )
      .get(...bind) as { sections?: unknown; payload_bytes?: unknown } | undefined;
    if (preflight === undefined) {
      throw new VoxelMapReaderError(500, "read_failed", "preflight query returned no row");
    }
    const sectionCount = readDbCount(preflight.sections, "sections");
    const payloadBytes = readDbCount(preflight.payload_bytes, "payload_bytes");
    if (sectionCount > limits.maxSections) {
      throw new VoxelMapReaderError(
        413,
        "voxel_map_capacity",
        `region contains ${sectionCount} sections, exceeding ${query.limitPreset} limit ${limits.maxSections}`
      );
    }
    if (payloadBytes > limits.maxPayloadBytes) {
      throw new VoxelMapReaderError(
        413,
        "voxel_map_capacity",
        `region payload is ${payloadBytes} bytes, exceeding ${query.limitPreset} limit ${limits.maxPayloadBytes}`
      );
    }

    const rows = db
      .prepare(
        `SELECT cx, cz, sy, payload FROM spatial_sections WHERE ${where} ORDER BY cx, cz, sy`
      )
      .all(...bind) as Record<string, unknown>[];

    const cells: VoxelCellView[] = [];
    let sections = 0;
    let airCells = 0;
    let staleCells = 0;
    let latestObservedAt: number | null = null;

    for (const row of rows) {
      sections += 1;
      const cx = readDbInteger(row["cx"], "spatial_sections.cx");
      const cz = readDbInteger(row["cz"], "spatial_sections.cz");
      const sy = readDbInteger(row["sy"], "spatial_sections.sy");
      const label = `${query.worldId}/${query.dimension} section (${cx},${sy},${cz})`;
      const section = decodeSectionPayload(
        row["payload"],
        label,
        cx,
        cz,
        sy,
        query.dimension
      );

      for (const entry of section.evidence) {
        const index = entry.index;
        if (!Number.isInteger(index) || index < 0 || index >= SECTION_CELL_COUNT) {
          throw new VoxelMapReaderError(
            500,
            "read_failed",
            `${label}: cell index ${String(index)} out of range 0..4095`
          );
        }
        const paletteIndex = readCell(section.cells, section.bits, index);
        const state = section.palette[paletteIndex];
        if (typeof state !== "string" || state.length === 0) {
          throw new VoxelMapReaderError(
            500,
            "read_failed",
            `${label}: cell ${index} references invalid palette slot ${paletteIndex}`
          );
        }

        const x = cx * SECTION_SIZE + (index & 15);
        const z = cz * SECTION_SIZE + ((index >> 4) & 15);
        const y = sy * SECTION_SIZE + ((index >> 8) & 15);
        if (
          x < bounds.minX ||
          x > bounds.maxX ||
          y < bounds.minY ||
          y > bounds.maxY ||
          z < bounds.minZ ||
          z > bounds.maxZ
        ) {
          continue;
        }
        if (cells.length >= limits.maxObservedCells) {
          throw new VoxelMapReaderError(
            413,
            "voxel_map_capacity",
            `region observed cells exceed ${query.limitPreset} limit ${limits.maxObservedCells}`
          );
        }

        const evidence = entry.evidence;
        const air = isAirState(state);
        cells.push({
          x,
          y,
          z,
          state,
          snapshotEvidence: evidence,
          observedAt: evidence.observedAt,
          source: evidence.source,
          evidence: evidence.evidence,
          stateComplete: evidence.stateComplete,
          freshness: evidence.freshness,
          ...(evidence.staleReason === undefined
            ? {}
            : { staleReason: evidence.staleReason }),
          sessionId: evidence.sessionId,
          traversed: section.traversed !== undefined && getBit(section.traversed, index),
          modified: section.modified !== undefined && getBit(section.modified, index),
          risk: section.risk !== undefined && getBit(section.risk, index),
        });
        if (air) airCells += 1;
        if (evidence.freshness === "STALE") staleCells += 1;
        if (latestObservedAt === null || evidence.observedAt > latestObservedAt) {
          latestObservedAt = evidence.observedAt;
        }
      }
    }

    const observedCells = cells.length;
    return {
      query,
      bounds,
      cells,
      markers: readFacts(db, query),
      pathHeatmap: readPathHeatmap(db, query),
      stats: {
        sections,
        observedCells,
        airCells,
        solidCells: observedCells - airCells,
        staleCells,
        latestObservedAt,
      },
    };
  } finally {
    db.close();
  }
}
const port = parentPort;
if (port === null) throw new Error("voxel map reader requires a worker thread");

port.on("message", (request: VoxelRead & { id: number }) => {
  let reply: VoxelReply;
  try {
    const result = request.kind === "summary"
      ? readSessionVoxelSummary(request.dbPath, request.fileName)
      : readSessionVoxelRegion(request.dbPath, request.query);
    reply = { id: request.id, ok: true, result };
  } catch (error) {
    reply = {
      id: request.id,
      ok: false,
      message: errorMessage(error),
      ...(error instanceof VoxelMapReaderError
        ? { readerError: { status: error.status, code: error.code } }
        : {}),
    };
  }
  port.postMessage(reply);
});

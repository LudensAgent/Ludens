import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { getBit, readCell } from "../palette-bits";
import {
  DEFAULT_REGION_LIMIT_PRESET,
  REGION_LIMITS,
  type RegionLimitPreset,
} from "../region-limits";
import type {
  Bounds,
  ChunkTile,
  DatabaseSummary,
  FactMarker,
  PathHeatCell,
  RegionData,
  RegionQuery,
  ScopeSummary,
  Vec3,
  ViewerCell,
} from "../types";
import { ReaderError } from "./errors";
import type { WorkerRequest, WorkerResponse } from "./protocol";
import { decodeSectionPayload, maxObservedAtInPayload, setSectionPayloadLocale } from "./section-payload";

let currentWorkerLocale: "zh-CN" | "en" = "zh-CN";
const wtr = (zh: string, en: string) => (currentWorkerLocale === "en" ? en : zh);

const SECTION_SIZE = 16;
const SECTION_CELL_COUNT = SECTION_SIZE * SECTION_SIZE * SECTION_SIZE;
const MAX_FACT_CANDIDATES = 50_000;
const MAX_PATH_HEATMAP_CELLS = 16_384;
const CORRIDOR_OUT_MASK_LIMIT = 1 << 26;
const OPFS_DIRECTORY = "voxel-atlas";
const SQLITE_HEADER = "SQLite format 3\u0000";

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
type OpfsDatabase = InstanceType<Sqlite3["oo1"]["OpfsDb"]>;
type BindValue = string | number;

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse): void;
};

let sqlitePromise: Promise<Sqlite3> | null = null;
let currentDb: OpfsDatabase | null = null;
let currentFilePath: string | null = null;
let operationQueue: Promise<void> = Promise.resolve();

workerScope.onmessage = (event) => {
  const request = event.data as WorkerRequest & { readonly locale?: "zh-CN" | "en" };
  if (request.locale === "zh-CN" || request.locale === "en") {
    currentWorkerLocale = request.locale;
    setSectionPayloadLocale(currentWorkerLocale);
  }
  if (request.type === "dispose") {
    operationQueue = operationQueue
      .then(() => closeAndRemoveCurrent())
      .catch(() => undefined);
    return;
  }
  const actionable = request;
  operationQueue = operationQueue
    .then(() => dispatch(actionable))
    .catch((error: unknown) => {
      emitError(actionable.id, error);
    });
};

async function dispatch(
  request: Exclude<WorkerRequest, { type: "dispose" }>
): Promise<void> {
  try {
    if (request.type === "open") {
      await handleOpen(request.id, request.file);
    } else if (request.type === "loadRegion") {
      await handleLoadRegion(request.id, request.query);
    } else {
      await handleClear(request.id);
    }
  } catch (error) {
    emitError(request.id, error);
  }
}

function emitProgress(id: number, stage: string, progress?: number): void {
  const message: WorkerResponse =
    progress === undefined
      ? { type: "progress", id, stage }
      : { type: "progress", id, stage, progress };
  workerScope.postMessage(message);
}

function emitError(id: number, error: unknown): void {
  const readerError = asReaderError(error);
  workerScope.postMessage({
    type: "error",
    id,
    code: readerError.code,
    message: readerError.message,
  });
}

function asReaderError(error: unknown): ReaderError {
  if (error instanceof ReaderError) return error;
  return new ReaderError("read_failed", wtr(`读取数据库失败：${errorMessage(error)}`, `Failed to read database: ${errorMessage(error)}`));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadSqlite(): Promise<Sqlite3> {
  if (sqlitePromise === null) {
    sqlitePromise = initializeSqlite();
  }
  return sqlitePromise;
}

async function initializeSqlite(): Promise<Sqlite3> {
  if (typeof crossOriginIsolated !== "boolean" || !crossOriginIsolated) {
    throw new ReaderError(
      "read_failed",
      wtr(
        "当前页面未启用跨源隔离，无法使用浏览器 OPFS 只读数据库。请通过 HTTPS 或 localhost 打开，并让响应头包含 Cross-Origin-Opener-Policy: same-origin 与 Cross-Origin-Embedder-Policy: require-corp。",
        "Cross-origin isolation is not enabled on this page, so browser OPFS read-only databases cannot be used. Open via HTTPS or localhost with Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp headers.",
      )
    );
  }
  let sqlite3: Sqlite3;
  try {
    sqlite3 = await sqlite3InitModule();
  } catch (error) {
    throw new ReaderError(
      "read_failed",
      wtr(
        `SQLite WASM 初始化失败。请确认浏览器支持 WASM 与 OPFS，并检查跨源隔离响应头。详细信息：${errorMessage(error)}`,
        `Failed to initialize SQLite WASM. Ensure your browser supports WASM and OPFS and check cross-origin isolation headers. Details: ${errorMessage(error)}`,
      )
    );
  }
  if (sqlite3.oo1.OpfsDb === undefined) {
    throw new ReaderError(
      "read_failed",
      wtr(
        "当前浏览器环境不提供 SQLite OPFS 支持。请使用支持 OPFS 的 Chromium、Firefox 或 Safari 新版本，并确保页面处于跨源隔离状态（COOP: same-origin、COEP: require-corp）。",
        "SQLite OPFS is not available in this browser environment. Use a recent Chromium, Firefox, or Safari with OPFS support and cross-origin isolation (COOP: same-origin, COEP: require-corp).",
      )
    );
  }
  if (navigator.storage?.getDirectory === undefined) {
    throw new ReaderError(
      "read_failed",
      wtr(
        "当前浏览器不支持 OPFS 文件系统，无法在不整库读入内存的情况下读取数据库。请使用支持 OPFS 的浏览器并启用跨源隔离。",
        "This browser does not support the OPFS file system, so databases cannot be read without loading the entire file into memory. Use an OPFS-capable browser with cross-origin isolation.",
      )
    );
  }
  return sqlite3;
}

async function handleOpen(id: number, file: File): Promise<void> {
  const sqlite3 = await loadSqlite();
  await closeAndRemoveCurrent();
  await validateSourceFile(file);

  let importedPath: string | null = null;
  try {
    emitProgress(id, wtr("导入数据库到浏览器 OPFS", "Importing database to browser OPFS"), 0);
    importedPath = await importFileToOpfs(sqlite3, file, id);

    emitProgress(id, wtr("打开只读副本", "Opening read-only copy"));
    const db = new sqlite3.oo1.OpfsDb(importedPath, "r");
    currentDb = db;
    currentFilePath = importedPath;
    db.exec("PRAGMA query_only=ON");

    emitProgress(id, wtr("校验数据库结构", "Validating database schema"));
    const schemaVersion = inspectSchema(db);
    const summary = await readSummary(db, schemaVersion, file.name, file.size);

    const message: WorkerResponse = { type: "opened", id, summary };
    workerScope.postMessage(message);
  } catch (error) {
    closeCurrentDatabase();
    if (importedPath !== null) {
      await removeOpfsFile(importedPath).catch(() => undefined);
    }
    currentFilePath = null;
    throw error;
  }
}

async function handleLoadRegion(id: number, rawQuery: RegionQuery): Promise<void> {
  if (currentDb === null) {
    throw new ReaderError("read_failed", wtr("数据库尚未打开完成或已经关闭，无法加载区域。", "Database is not open or has been closed; cannot load region."));
  }
  const query = validateRegionQuery(rawQuery);
  emitProgress(id, wtr("读取区域", "Reading region"));
  const data = await readRegion(currentDb, query);
  const message: WorkerResponse = { type: "region", id, data };
  workerScope.postMessage(message);
}

async function handleClear(id: number): Promise<void> {
  await closeAndRemoveCurrent();
  const message: WorkerResponse = { type: "cleared", id };
  workerScope.postMessage(message);
}

async function validateSourceFile(file: File): Promise<void> {
  if (file.size === 0) {
    throw new ReaderError("invalid_file", wtr("所选文件为空，不是有效的 SQLite 数据库。", "Selected file is empty and not a valid SQLite database."));
  }
  let header: Uint8Array;
  try {
    header = new Uint8Array(await file.slice(0, SQLITE_HEADER.length).arrayBuffer());
  } catch (error) {
    throw new ReaderError("invalid_file", wtr(`无法读取所选文件的开头：${errorMessage(error)}`, `Unable to read file header: ${errorMessage(error)}`));
  }
  if (header.length !== SQLITE_HEADER.length) {
    throw new ReaderError("invalid_file", wtr("所选文件不是 SQLite 数据库：文件头不完整。", "Selected file is not a SQLite database: incomplete file header."));
  }
  for (let index = 0; index < SQLITE_HEADER.length; index += 1) {
    if (header[index] !== SQLITE_HEADER.charCodeAt(index)) {
      throw new ReaderError(
        "invalid_file",
        wtr(
          "所选文件不是有效的 SQLite 数据库（缺少 SQLite format 3 文件头）。请选择空间记忆库导出的 .sqlite 文件。",
          "Selected file is not a valid SQLite database (missing SQLite format 3 header). Choose a .sqlite file exported from spatial memory.",
        )
      );
    }
  }
}

async function importFileToOpfs(
  sqlite3: Sqlite3,
  file: File,
  id: number
): Promise<string> {
  await getOpfsDirectory(true);
  const fileName = `${crypto.randomUUID()}.sqlite`;
  const path = `/${OPFS_DIRECTORY}/${fileName}`;
  const reader = file.stream().getReader();
  let bytesRead = 0;
  try {
    await sqlite3.oo1.OpfsDb.importDb(path, async () => {
      const chunk = await reader.read();
      if (chunk.done) return undefined;
      bytesRead += chunk.value.byteLength;
      emitProgress(
        id,
        wtr("导入数据库到浏览器 OPFS", "Importing database to browser OPFS"),
        file.size > 0 ? bytesRead / file.size : undefined
      );
      return chunk.value;
    });
    emitProgress(id, wtr("导入数据库到浏览器 OPFS", "Importing database to browser OPFS"), 1);
    return path;
  } catch (error) {
    await removeOpfsFile(path).catch(() => undefined);
    if (error instanceof ReaderError) throw error;
    throw new ReaderError(
      "read_failed",
      wtr(
        `将数据库写入浏览器 OPFS 临时副本失败，可能原因是浏览器存储空间不足或权限被拒绝。原始文件不会被修改。详细信息：${errorMessage(error)}`,
        `Failed to write temporary database copy to browser OPFS (possibly due to low storage or denied permissions). The original file was not modified. Details: ${errorMessage(error)}`,
      )
    );
  } finally {
    reader.releaseLock();
  }
}

async function getOpfsDirectory(create: boolean): Promise<FileSystemDirectoryHandle> {
  if (navigator.storage?.getDirectory === undefined) {
    throw new ReaderError(
      "read_failed",
      wtr(
        "当前浏览器不支持 OPFS，无法在浏览器中打开只读数据库。请使用支持 OPFS 的浏览器并启用跨源隔离。",
        "This browser does not support OPFS, so read-only databases cannot be opened locally. Use an OPFS-capable browser with cross-origin isolation.",
      )
    );
  }
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(OPFS_DIRECTORY, { create });
}

async function removeOpfsFile(path: string): Promise<void> {
  const fileName = path.slice(path.lastIndexOf("/") + 1);
  let directory: FileSystemDirectoryHandle;
  try {
    directory = await getOpfsDirectory(false);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw new ReaderError("read_failed", wtr(`清理 OPFS 临时副本失败：${errorMessage(error)}`, `Failed to clean up OPFS temporary copy: ${errorMessage(error)}`));
  }
  try {
    await directory.removeEntry(fileName);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw new ReaderError(
      "read_failed",
      wtr(`清理 OPFS 临时副本 ${fileName} 失败：${errorMessage(error)}`, `Failed to clean up OPFS temporary copy ${fileName}: ${errorMessage(error)}`)
    );
  }
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

function closeCurrentDatabase(): void {
  const db = currentDb;
  currentDb = null;
  if (db !== null) db.close();
}

async function closeAndRemoveCurrent(): Promise<void> {
  const path = currentFilePath;
  currentFilePath = null;
  closeCurrentDatabase();
  if (path !== null) await removeOpfsFile(path);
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

function inspectSchema(db: OpfsDatabase): number {
  const tables = trueTableNames(db);
  if (!tables.has("spatial_sections")) {
    throw new ReaderError(
      "unsupported_schema",
      wtr("数据库中缺少 spatial_sections 表。请选择由空间记忆库导出的数据库文件。", "Database is missing the spatial_sections table. Choose a database exported from spatial memory.")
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
    assertColumns(db, "fact_places", ["world_id", "dim", "observed_at", "gone", "payload"]);
  }

  if (!tables.has("schema_meta")) return 0;
  const value = db.selectValue("SELECT value FROM schema_meta WHERE key = ?", [
    "schema_version",
  ]) as unknown;
  return readSchemaVersion(value);
}

function trueTableNames(db: OpfsDatabase): Set<string> {
  const rows = db.selectObjects(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  ) as unknown as {
    name: unknown;
  }[];
  return new Set(
    rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))
  );
}

function assertColumns(
  db: OpfsDatabase,
  table: string,
  required: readonly string[]
): void {
  const rows = db.selectObjects(`PRAGMA table_info("${table}")`) as unknown as {
    name: unknown;
  }[];
  const columns = new Set(
    rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))
  );
  const missing = required.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    throw new ReaderError(
      "unsupported_schema",
      wtr(
        `数据库表 ${table} 缺少必需列：${missing.join("、")}。该数据库结构不受此查看器支持。`,
        `Table ${table} is missing required columns: ${missing.join(", ")}. This database schema is not supported by the viewer.`,
      )
    );
  }
}

function readSchemaVersion(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new ReaderError(
    "unsupported_schema",
    wtr(`schema_meta 中的 schema_version 不是可识别的整数：${String(value)}。`, `schema_version in schema_meta is not a valid integer: ${String(value)}.`)
  );
}

interface ScopeRow {
  world_id: unknown;
  dimension: unknown;
  sections: unknown;
  observed_cells: unknown;
  min_cx: unknown;
  max_cx: unknown;
  min_cz: unknown;
  max_cz: unknown;
  min_sy: unknown;
  max_sy: unknown;
}

interface ChunkRow {
  cx: unknown;
  cz: unknown;
  sections: unknown;
  observed_cells: unknown;
}

interface CenterRow {
  cx: unknown;
  cz: unknown;
  sy: unknown;
}

interface CandidateCenterRow extends CenterRow {
  observed_cells: unknown;
  payload: unknown;
}

function sectionColumnsOf(db: OpfsDatabase): Set<string> {
  const rows = db.selectObjects('PRAGMA table_info("spatial_sections")') as unknown as {
    name: unknown;
  }[];
  return new Set(
    rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))
  );
}

async function readSummary(
  db: OpfsDatabase,
  schemaVersion: number,
  fileName: string,
  fileBytes: number
): Promise<DatabaseSummary> {
  const tables = trueTableNames(db);
  const hasPlaces = tables.has("fact_places");
  const sectionColumns = sectionColumnsOf(db);
  const hasSeqAndRevision =
    sectionColumns.has("seq") && sectionColumns.has("revision");
  const scopeRows = db.selectObjects(
    "SELECT world_id, dimension, COUNT(*) AS sections, SUM(observed_cells) AS observed_cells, " +
      "MIN(cx) AS min_cx, MAX(cx) AS max_cx, MIN(cz) AS min_cz, MAX(cz) AS max_cz, " +
      "MIN(sy) AS min_sy, MAX(sy) AS max_sy " +
      "FROM spatial_sections GROUP BY world_id, dimension ORDER BY world_id, dimension"
  ) as unknown as ScopeRow[];

  const scopes: ScopeSummary[] = [];
  for (const row of scopeRows) {
    const worldId = readDbString(row.world_id, "spatial_sections.world_id");
    const dimension = readDbString(row.dimension, "spatial_sections.dimension");
    const sections = readDbCount(row.sections, "spatial_sections.sections");
    const observedCells = readDbCount(
      row.observed_cells,
      "spatial_sections.observed_cells"
    );
    const minCx = readDbInteger(row.min_cx, "spatial_sections.min(cx)");
    const maxCx = readDbInteger(row.max_cx, "spatial_sections.max(cx)");
    const minCz = readDbInteger(row.min_cz, "spatial_sections.min(cz)");
    const maxCz = readDbInteger(row.max_cz, "spatial_sections.max(cz)");
    const minSy = readDbInteger(row.min_sy, "spatial_sections.min(sy)");
    const maxSy = readDbInteger(row.max_sy, "spatial_sections.max(sy)");

    const chunkRows = db.selectObjects(
      "SELECT cx, cz, COUNT(*) AS sections, SUM(observed_cells) AS observed_cells " +
        "FROM spatial_sections WHERE world_id = ? AND dimension = ? GROUP BY cx, cz ORDER BY cx, cz",
      [worldId, dimension]
    ) as unknown as ChunkRow[];
    const chunks = chunkRows.map(
      (chunk): ChunkTile => ({
        cx: readDbInteger(chunk.cx, "spatial_sections.cx"),
        cz: readDbInteger(chunk.cz, "spatial_sections.cz"),
        sections: readDbCount(chunk.sections, "spatial_sections.sections"),
        observedCells: readDbCount(
          chunk.observed_cells,
          "spatial_sections.observed_cells"
        ),
      })
    );

    const candidateRows = db.selectObjects(
      hasSeqAndRevision
        ? "SELECT cx, cz, sy, observed_cells, payload FROM (" +
            "SELECT cx, cz, sy, observed_cells, payload FROM spatial_sections " +
            "WHERE world_id = ? AND dimension = ? ORDER BY seq DESC LIMIT 128" +
            ") UNION " +
            "SELECT cx, cz, sy, observed_cells, payload FROM (" +
            "SELECT cx, cz, sy, observed_cells, payload FROM spatial_sections " +
            "WHERE world_id = ? AND dimension = ? ORDER BY revision DESC LIMIT 128" +
            ")"
        : "SELECT cx, cz, sy, observed_cells, payload FROM spatial_sections " +
            "WHERE world_id = ? AND dimension = ? ORDER BY rowid DESC LIMIT 256",
      hasSeqAndRevision
        ? [worldId, dimension, worldId, dimension]
        : [worldId, dimension]
    ) as unknown as CandidateCenterRow[];

    let best: { cx: number; cz: number; sy: number; cells: number; maxAt: number } | null = null;
    for (const candidate of candidateRows) {
      const cx = readDbInteger(candidate.cx, "spatial_sections.cx");
      const cz = readDbInteger(candidate.cz, "spatial_sections.cz");
      const sy = readDbInteger(candidate.sy, "spatial_sections.sy");
      const cells = readDbCount(candidate.observed_cells, "spatial_sections.observed_cells");
      const maxAt = await maxObservedAtInPayload(candidate.payload);
      if (!Number.isFinite(maxAt)) continue;
      if (
        best === null ||
        maxAt > best.maxAt ||
        (maxAt === best.maxAt &&
          (cells > best.cells ||
            (cells === best.cells &&
              (cx < best.cx ||
                (cx === best.cx && (cz < best.cz || (cz === best.cz && sy < best.sy)))))))
      ) {
        best = { cx, cz, sy, cells, maxAt };
      }
    }

    let centerCx: number;
    let centerCz: number;
    let centerSy: number;
    if (best !== null) {
      centerCx = best.cx;
      centerCz = best.cz;
      centerSy = best.sy;
    } else {
      const centerRow = db.selectObject(
        "SELECT cx, cz, sy FROM spatial_sections WHERE world_id = ? AND dimension = ? " +
          "ORDER BY observed_cells DESC, cx ASC, cz ASC, sy ASC LIMIT 1",
        [worldId, dimension]
      ) as unknown as CenterRow | undefined;
      if (centerRow === undefined) {
        throw new ReaderError(
          "read_failed",
          wtr(`无法为 ${worldId}/${dimension} 确定建议中心：该范围没有任何区块记录。`, `Unable to determine suggested center for ${worldId}/${dimension}: no chunk records found.`)
        );
      }
      centerCx = readDbInteger(centerRow.cx, "spatial_sections.cx");
      centerCz = readDbInteger(centerRow.cz, "spatial_sections.cz");
      centerSy = readDbInteger(centerRow.sy, "spatial_sections.sy");
    }

    const markers = hasPlaces
      ? readScopePlaceMarkers(db, worldId, dimension)
      : [];

    scopes.push({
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
      suggestedCenter: {
        x: centerCx * SECTION_SIZE + SECTION_SIZE / 2,
        y: centerSy * SECTION_SIZE + SECTION_SIZE / 2,
        z: centerCz * SECTION_SIZE + SECTION_SIZE / 2,
      },
      chunks,
      ...(markers.length === 0 ? {} : { markers }),
    });
  }

  return { fileName, fileBytes, schemaVersion, scopes };
}

function validateRegionQuery(candidate: unknown): Required<RegionQuery> {
  if (!isRecord(candidate)) {
    throw new ReaderError("invalid_region", wtr("区域查询必须是对象。", "Region query must be an object."));
  }
  const rawWorldId = candidate.worldId;
  const rawDimension = candidate.dimension;
  if (typeof rawWorldId !== "string" || rawWorldId.trim().length === 0) {
    throw new ReaderError("invalid_region", wtr("区域查询的 worldId 不能为空。", "Region query worldId cannot be empty."));
  }
  if (typeof rawDimension !== "string" || rawDimension.trim().length === 0) {
    throw new ReaderError("invalid_region", wtr("区域查询的 dimension 不能为空。", "Region query dimension cannot be empty."));
  }
  const limitPreset =
    candidate.limitPreset === undefined
      ? DEFAULT_REGION_LIMIT_PRESET
      : candidate.limitPreset;
  if (limitPreset !== "standard" && limitPreset !== "expanded") {
    throw new ReaderError(
      "invalid_region",
      wtr("区域查询的 limitPreset 必须是 standard（标准档）或 expanded（扩展档）。", "Region query limitPreset must be standard or expanded.")
    );
  }
  const rawBounds = candidate.bounds;
  if (!isRecord(rawBounds)) {
    throw new ReaderError("invalid_region", wtr("区域查询缺少有效的 bounds 对象。", "Region query is missing a valid bounds object."));
  }
  const bounds: Bounds = {
    minX: readQueryInteger(rawBounds.minX, "minX"),
    maxX: readQueryInteger(rawBounds.maxX, "maxX"),
    minY: readQueryInteger(rawBounds.minY, "minY"),
    maxY: readQueryInteger(rawBounds.maxY, "maxY"),
    minZ: readQueryInteger(rawBounds.minZ, "minZ"),
    maxZ: readQueryInteger(rawBounds.maxZ, "maxZ"),
  };
  if (bounds.minX > bounds.maxX || bounds.minY > bounds.maxY || bounds.minZ > bounds.maxZ) {
    throw new ReaderError("invalid_region", wtr("区域查询无效：每个轴的 min 必须小于或等于 max。", "Invalid region query: min must be less than or equal to max on every axis."));
  }
  return { worldId: rawWorldId, dimension: rawDimension, bounds, limitPreset };
}

function readQueryInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ReaderError("invalid_region", wtr(`区域查询的 bounds.${field} 必须是有限整数。`, `Region query bounds.${field} must be a finite integer.`));
  }
  return value;
}

interface SectionRow {
  cx: unknown;
  cz: unknown;
  sy: unknown;
  payload: unknown;
}

interface RegionAccumulator {
  cells: ViewerCell[];
  sections: number;
  airCells: number;
  staleCells: number;
  latestObservedAt: number | null;
}

function capacityHint(preset: RegionLimitPreset, fitsExpanded: boolean): string {
  return preset === "standard" && fitsExpanded
    ? wtr("可在“选区 → 加载上限”选择“较高”，或缩小选区范围。", "Select \"Higher\" under Region -> Load Limit, or narrow the selection.")
    : wtr("请缩小 XZ 选区或 Y 高度范围后重试。", "Narrow the XZ selection or Y-Layer range and try again.");
}

/**
 * Reads corridor traversal heat for the query bounds. Legacy databases that
 * predate the corridor lattice have no table and simply return an empty list.
 */
function readPathHeatmap(db: OpfsDatabase, query: RegionQuery): PathHeatCell[] {
  if (!trueTableNames(db).has("corridor_lattice_cells")) return [];

  const bounds = query.bounds;
  const cells: PathHeatCell[] = [];
  forEachRow(
    db,
    "SELECT bx, by, bz, ax, ay, az, out_mask, hits, last_visited_at, flags " +
      "FROM corridor_lattice_cells " +
      "WHERE world_id = ? AND dim = ? " +
      "AND ax BETWEEN ? AND ? AND ay BETWEEN ? AND ? AND az BETWEEN ? AND ? " +
      "ORDER BY hits DESC, bx, by, bz LIMIT ?",
    [
      query.worldId,
      query.dimension,
      bounds.minX,
      bounds.maxX,
      bounds.minY,
      bounds.maxY,
      bounds.minZ,
      bounds.maxZ,
      MAX_PATH_HEATMAP_CELLS,
    ],
    (row) => {
      const hits = readDbCount(row.hits, "corridor_lattice_cells.hits");
      if (hits < 1) return;
      const outMask = readDbCount(row.out_mask, "corridor_lattice_cells.out_mask");
      if (outMask >= CORRIDOR_OUT_MASK_LIMIT) {
        throw new ReaderError(
          "read_failed",
          wtr(
            `数据库字段 corridor_lattice_cells.out_mask 超出 26 位方向掩码上限 ${CORRIDOR_OUT_MASK_LIMIT}。`,
            `Database column corridor_lattice_cells.out_mask exceeds the 26-bit direction mask limit (${CORRIDOR_OUT_MASK_LIMIT}).`,
          )
        );
      }
      cells.push({
        bx: readDbInteger(row.bx, "corridor_lattice_cells.bx"),
        by: readDbInteger(row.by, "corridor_lattice_cells.by"),
        bz: readDbInteger(row.bz, "corridor_lattice_cells.bz"),
        x: readDbInteger(row.ax, "corridor_lattice_cells.ax"),
        y: readDbInteger(row.ay, "corridor_lattice_cells.ay"),
        z: readDbInteger(row.az, "corridor_lattice_cells.az"),
        outMask,
        hits,
        lastVisitedAt: readDbFiniteNumber(
          row.last_visited_at,
          "corridor_lattice_cells.last_visited_at"
        ),
        flags: readDbCount(row.flags, "corridor_lattice_cells.flags"),
      });
    }
  );
  return cells;
}

async function readRegion(db: OpfsDatabase, query: Required<RegionQuery>): Promise<RegionData> {
  const bounds = query.bounds;
  const limits = REGION_LIMITS[query.limitPreset];
  const minCx = Math.floor(bounds.minX / SECTION_SIZE);
  const maxCx = Math.floor(bounds.maxX / SECTION_SIZE);
  const minCz = Math.floor(bounds.minZ / SECTION_SIZE);
  const maxCz = Math.floor(bounds.maxZ / SECTION_SIZE);
  const minSy = Math.floor(bounds.minY / SECTION_SIZE);
  const maxSy = Math.floor(bounds.maxY / SECTION_SIZE);

  const where =
    "world_id = ? AND dimension = ? " +
    "AND cx BETWEEN ? AND ? AND cz BETWEEN ? AND ? AND sy BETWEEN ? AND ?";
  const bind: BindValue[] = [
    query.worldId,
    query.dimension,
    minCx,
    maxCx,
    minCz,
    maxCz,
    minSy,
    maxSy,
  ];

  const preflightRow = db.selectObject(
    "SELECT COUNT(*) AS sections, COALESCE(SUM(length(payload)), 0) AS payload_bytes " +
      `FROM spatial_sections WHERE ${where}`,
    bind
  ) as unknown as { sections: unknown; payload_bytes: unknown } | undefined;
  if (preflightRow === undefined) {
    throw new ReaderError("read_failed", wtr("无法预检区域大小：数据库未返回统计行。", "Unable to preflight region size: database returned no summary row."));
  }
  const sectionCount = readDbCount(preflightRow.sections, wtr("区域区块段（Section）数", "region section count"));
  const payloadBytes = readDbCount(preflightRow.payload_bytes, wtr("区域 payload 字节数", "region payload bytes"));
  if (sectionCount > limits.maxSections) {
    throw new ReaderError(
      "capacity",
      wtr(
        `所选区域包含 ${sectionCount} 个区块段（Section），超过当前档位上限 ${limits.maxSections}。`,
        `Selected region contains ${sectionCount} sections, exceeding the current limit of ${limits.maxSections}. `,
      ) + capacityHint(query.limitPreset, sectionCount <= REGION_LIMITS.expanded.maxSections)
    );
  }
  if (payloadBytes > limits.maxPayloadBytes) {
    throw new ReaderError(
      "capacity",
      wtr(
        `所选区域的序列化数据约 ${formatBytes(payloadBytes)}，超过当前档位上限 ${formatBytes(limits.maxPayloadBytes)}。`,
        `Selected region serialized payload is ~${formatBytes(payloadBytes)}, exceeding the current limit of ${formatBytes(limits.maxPayloadBytes)}. `,
      ) + capacityHint(query.limitPreset, payloadBytes <= REGION_LIMITS.expanded.maxPayloadBytes)
    );
  }

  const accumulator: RegionAccumulator = {
    cells: [],
    sections: 0,
    airCells: 0,
    staleCells: 0,
    latestObservedAt: null,
  };

  const statement = db.prepare(
    `SELECT cx, cz, sy, payload FROM spatial_sections WHERE ${where} ORDER BY cx, cz, sy`
  );
  try {
    statement.bind(bind);
    while (statement.step()) {
      const row = statement.get({}) as unknown as SectionRow;
      accumulator.sections += 1;
      await appendSectionCells(row, query, accumulator);
    }
  } finally {
    statement.finalize();
  }

  const observedCells = accumulator.cells.length;
  return {
    query,
    bounds,
    cells: accumulator.cells,
    markers: readFacts(db, query),
    pathHeatmap: readPathHeatmap(db, query),
    stats: {
      sections: accumulator.sections,
      observedCells,
      airCells: accumulator.airCells,
      solidCells: observedCells - accumulator.airCells,
      staleCells: accumulator.staleCells,
      latestObservedAt: accumulator.latestObservedAt,
    },
  };
}

async function appendSectionCells(
  row: SectionRow,
  query: Required<RegionQuery>,
  accumulator: RegionAccumulator
): Promise<void> {
  const cx = readDbInteger(row.cx, "spatial_sections.cx");
  const cz = readDbInteger(row.cz, "spatial_sections.cz");
  const sy = readDbInteger(row.sy, "spatial_sections.sy");
  const where = wtr(`${query.worldId}/${query.dimension} 区块段（Section）(${cx}, ${sy}, ${cz})`, `${query.worldId}/${query.dimension} section (${cx}, ${sy}, ${cz})`);
  const section = await decodeSection(row.payload, where, cx, cz, sy, query.dimension);
  const { maxObservedCells } = REGION_LIMITS[query.limitPreset];

  for (const cell of section.evidence) {
    const index = cell.index;
    if (!Number.isInteger(index) || index < 0 || index >= SECTION_CELL_COUNT) {
      throw new ReaderError(
        "read_failed",
        wtr(`${where} 的观测格索引 ${String(index)} 超出 0-4095 范围。`, `Observed cell index ${String(index)} in ${where} is out of range 0-4095.`)
      );
    }
    const paletteIndex = readCell(section.cells, section.bits, index);
    const state = section.palette[paletteIndex];
    if (typeof state !== "string" || state.length === 0) {
      throw new ReaderError(
        "read_failed",
        wtr(`${where} 的格 ${index} 引用了不存在的调色板条目 ${paletteIndex}，无法确定方块状态。`, `Cell ${index} in ${where} references missing palette entry ${paletteIndex}; block state cannot be determined.`)
      );
    }

    const x = cx * SECTION_SIZE + (index & 15);
    const z = cz * SECTION_SIZE + ((index >> 4) & 15);
    const y = sy * SECTION_SIZE + ((index >> 8) & 15);
    if (
      x < query.bounds.minX ||
      x > query.bounds.maxX ||
      y < query.bounds.minY ||
      y > query.bounds.maxY ||
      z < query.bounds.minZ ||
      z > query.bounds.maxZ
    ) {
      continue;
    }
    if (accumulator.cells.length >= maxObservedCells) {
      throw new ReaderError(
        "capacity",
        wtr(
          `所选区域的已观测格超过当前档位上限 ${maxObservedCells}。`,
          `Observed cells in selected region exceed the current limit of ${maxObservedCells}. `,
        ) +
          capacityHint(
            query.limitPreset,
            accumulator.cells.length + 1 <= REGION_LIMITS.expanded.maxObservedCells
          )
      );
    }

    const evidence = cell.evidence;
    const air = isAirState(state);
    accumulator.cells.push({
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
      ...(evidence.staleReason === undefined ? {} : { staleReason: evidence.staleReason }),
      sessionId: evidence.sessionId,
      traversed: hasHistoryBit(section.traversed, index),
      modified: hasHistoryBit(section.modified, index),
      risk: hasHistoryBit(section.risk, index),
    });
    if (air) accumulator.airCells += 1;
    if (evidence.freshness === "STALE") accumulator.staleCells += 1;
    if (
      accumulator.latestObservedAt === null ||
      evidence.observedAt > accumulator.latestObservedAt
    ) {
      accumulator.latestObservedAt = evidence.observedAt;
    }
  }
}

async function decodeSection(
  payload: unknown,
  where: string,
  cx: number,
  cz: number,
  sy: number,
  dimension: string
) {
  if (typeof payload !== "string" || payload.length === 0) {
    throw new ReaderError("read_failed", wtr(`${where} 的 payload 为空，无法读取区块。`, `Empty payload for ${where}; cannot read chunk.`));
  }
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch (error) {
    throw new ReaderError(
      "read_failed",
      wtr(`${where} 的 payload 不是有效 JSON：${errorMessage(error)}`, `Payload for ${where} is not valid JSON: ${errorMessage(error)}`)
    );
  }
  let section;
  try {
    section = await decodeSectionPayload(raw);
  } catch (error) {
    throw new ReaderError(
      "read_failed",
      wtr(`${where} 的 payload 无法解码：${errorMessage(error)}。未知格不会被当作空气。`, `Unable to decode payload for ${where}: ${errorMessage(error)}. Unknown cells will not be treated as air.`)
    );
  }
  if (
    section.dim !== dimension ||
    section.cx !== cx ||
    section.cz !== cz ||
    section.sy !== sy
  ) {
    throw new ReaderError(
      "read_failed",
      wtr(
        `${where} 的表列坐标/维度与 payload 内的 (${section.dim}, ${section.cx}, ${section.sy}, ${section.cz}) 不一致。`,
        `Table coordinates/dimension for ${where} do not match payload (${section.dim}, ${section.cx}, ${section.sy}, ${section.cz}).`,
      )
    );
  }
  return section;
}

function hasHistoryBit(bitmap: Uint8Array | undefined, index: number): boolean {
  return bitmap !== undefined && getBit(bitmap, index);
}

function isAirState(state: string): boolean {
  const bracket = state.indexOf("[");
  const name = bracket === -1 ? state : state.slice(0, bracket);
  return name === "air" || name === "minecraft:air";
}

function readFacts(db: OpfsDatabase, query: RegionQuery): FactMarker[] {
  const tables = trueTableNames(db);
  const bounds = query.bounds;
  const hasResources = tables.has("fact_resources");
  const hasContainers = tables.has("fact_containers");
  const hasPlaces = tables.has("fact_places");

  let candidateRows = 0;
  if (hasResources) {
    candidateRows += readDbCount(
      db.selectValue(
        "SELECT COUNT(*) FROM fact_resources WHERE world_id = ? AND dim = ? " +
          "AND source_x BETWEEN ? AND ? AND source_y BETWEEN ? AND ? AND source_z BETWEEN ? AND ?",
        [
          query.worldId,
          query.dimension,
          bounds.minX,
          bounds.maxX,
          bounds.minY,
          bounds.maxY,
          bounds.minZ,
          bounds.maxZ,
        ]
      ) as unknown,
      wtr("fact_resources 候选行数", "fact_resources candidate row count")
    );
  }
  if (hasContainers) {
    candidateRows += readDbCount(
      db.selectValue(
        "SELECT COUNT(*) FROM fact_containers WHERE world_id = ? AND dim = ? " +
          "AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND z BETWEEN ? AND ?",
        [
          query.worldId,
          query.dimension,
          bounds.minX,
          bounds.maxX,
          bounds.minY,
          bounds.maxY,
          bounds.minZ,
          bounds.maxZ,
        ]
      ) as unknown,
      wtr("fact_containers 候选行数", "fact_containers candidate row count")
    );
  }
  if (hasPlaces) {
    candidateRows += readDbCount(
      db.selectValue(
        "SELECT COUNT(*) FROM fact_places WHERE world_id = ? AND dim = ?",
        [query.worldId, query.dimension]
      ) as unknown,
      wtr("fact_places 候选行数", "fact_places candidate row count")
    );
  }
  if (candidateRows > MAX_FACT_CANDIDATES) {
    throw new ReaderError(
      "capacity",
      wtr(
        `所选世界/维度内的语义事实候选行共 ${candidateRows} 行，超过上限 ${MAX_FACT_CANDIDATES}。请缩小区域；place 类型只能按世界/维度预检，可能需要减小该世界/维度的数据量。`,
        `Semantic fact candidates in the selected world/dimension total ${candidateRows} rows, exceeding the limit of ${MAX_FACT_CANDIDATES}. Narrow the region; place facts can only be preflighted per world/dimension.`,
      )
    );
  }

  const markers: FactMarker[] = [];
  if (hasResources) {
    forEachRow(
      db,
      "SELECT world_id, dim, source_x, source_y, source_z, observed_at, revoked, payload " +
        "FROM fact_resources WHERE world_id = ? AND dim = ? " +
        "AND source_x BETWEEN ? AND ? AND source_y BETWEEN ? AND ? AND source_z BETWEEN ? AND ?",
      [
        query.worldId,
        query.dimension,
        bounds.minX,
        bounds.maxX,
        bounds.minY,
        bounds.maxY,
        bounds.minZ,
        bounds.maxZ,
      ],
      (row) => markers.push(markerFromResource(row))
    );
  }
  if (hasContainers) {
    forEachRow(
      db,
      "SELECT world_id, dim, x, y, z, observed_at, gone, payload " +
        "FROM fact_containers WHERE world_id = ? AND dim = ? " +
        "AND x BETWEEN ? AND ? AND y BETWEEN ? AND ? AND z BETWEEN ? AND ?",
      [
        query.worldId,
        query.dimension,
        bounds.minX,
        bounds.maxX,
        bounds.minY,
        bounds.maxY,
        bounds.minZ,
        bounds.maxZ,
      ],
      (row) => markers.push(markerFromContainer(row))
    );
  }
  if (hasPlaces) {
    forEachRow(
      db,
      "SELECT world_id, dim, observed_at, gone, payload FROM fact_places " +
        "WHERE world_id = ? AND dim = ?",
      [query.worldId, query.dimension],
      (row) => {
        const marker = markerFromPlace(row, bounds);
        if (marker !== null) markers.push(marker);
      }
    );
  }
  return markers;
}

function forEachRow(
  db: OpfsDatabase,
  sql: string,
  bind: readonly BindValue[],
  consume: (row: Record<string, unknown>) => void
): void {
  const statement = db.prepare(sql);
  try {
    statement.bind(bind);
    while (statement.step()) {
      consume(statement.get({}) as unknown as Record<string, unknown>);
    }
  } finally {
    statement.finalize();
  }
}

function markerFromResource(row: Record<string, unknown>): FactMarker {
  const worldId = readDbString(row.world_id, "fact_resources.world_id");
  const dimension = readDbString(row.dim, "fact_resources.dim");
  const x = readDbInteger(row.source_x, "fact_resources.source_x");
  const y = readDbInteger(row.source_y, "fact_resources.source_y");
  const z = readDbInteger(row.source_z, "fact_resources.source_z");
  const payload = parseFactPayload(row.payload, `fact_resources (${x}, ${y}, ${z})`);
  const id = requireFactString(payload.id, "fact_resources.payload.id");
  const label = requireFactString(payload.label, wtr(`fact_resources ${id} 的 payload.label`, `fact_resources ${id} payload.label`));
  const resourceType =
    typeof payload.resourceType === "string" && payload.resourceType.length > 0
      ? payload.resourceType
      : "resource";
  const hostData = isRecord(payload.hostData) ? payload.hostData : undefined;
  const radius = hostData?.mergeRadius;
  return {
    id,
    type: "resource",
    kind: resourceType,
    label,
    worldId,
    dimension,
    pos: { x, y, z },
    ...(typeof radius === "number" && Number.isFinite(radius) && radius > 0
      ? { locationKind: "area", radius }
      : { locationKind: "exact" }),
    observedAt: readDbFiniteNumber(row.observed_at, `fact_resources ${id}.observed_at`),
    source: readFactSource(payload),
    gone: readDbFlag(row.revoked, `fact_resources ${id}.revoked`),
    data: payload,
  };
}

function markerFromContainer(row: Record<string, unknown>): FactMarker {
  const worldId = readDbString(row.world_id, "fact_containers.world_id");
  const dimension = readDbString(row.dim, "fact_containers.dim");
  const x = readDbInteger(row.x, "fact_containers.x");
  const y = readDbInteger(row.y, "fact_containers.y");
  const z = readDbInteger(row.z, "fact_containers.z");
  const payload = parseFactPayload(row.payload, `fact_containers (${x}, ${y}, ${z})`);
  const id = requireFactString(payload.id, "fact_containers.payload.id");
  const hostData = isRecord(payload.hostData) ? payload.hostData : undefined;
  const hostLabel =
    hostData !== undefined &&
    typeof hostData.label === "string" &&
    hostData.label.length > 0
      ? hostData.label
      : undefined;
  const externalRef =
    typeof payload.externalRef === "string" && payload.externalRef.length > 0
      ? payload.externalRef
      : undefined;
  const label = hostLabel ?? externalRef;
  if (label === undefined) {
    throw new ReaderError(
      "read_failed",
      wtr(`fact_containers ${id} 缺少可用的 hostData.label 或 externalRef，无法生成标签。`, `fact_containers ${id} is missing a usable hostData.label or externalRef to build a label.`)
    );
  }
  return {
    id,
    type: "container",
    kind: "container",
    label,
    worldId,
    dimension,
    pos: { x, y, z },
    locationKind: "exact",
    observedAt: readDbFiniteNumber(row.observed_at, `fact_containers ${id}.observed_at`),
    source: readFactSource(payload),
    gone: readDbFlag(row.gone, `fact_containers ${id}.gone`),
    data: payload,
  };
}

function isEntityPlaceFact(
  id: string,
  placeKind: string,
  payload: Record<string, unknown>
): boolean {
  if (placeKind === "entity") return true;
  if (id.startsWith("mob:")) return true;
  const hostData = payload.hostData;
  return isRecord(hostData) && hostData.kind === "tracked_mob";
}

/** Decodes one `fact_places` row into a marker without spatial filtering. */
function markerFromPlaceRow(row: Record<string, unknown>): FactMarker {
  const worldId = readDbString(row.world_id, "fact_places.world_id");
  const dimension = readDbString(row.dim, "fact_places.dim");
  const payload = parseFactPayload(row.payload, `fact_places (${worldId}/${dimension})`);
  const id = requireFactString(payload.id, "fact_places.payload.id");
  const label = requireFactString(payload.label, wtr(`fact_places ${id} 的 payload.label`, `fact_places ${id} payload.label`));
  const location = payload.location;
  if (!isRecord(location)) {
    throw new ReaderError("read_failed", wtr(`fact_places ${id} 缺少有效的 location 对象。`, `fact_places ${id} is missing a valid location object.`));
  }
  let pos: Vec3;
  let locationKind: "exact" | "area";
  let radius: number | undefined;
  if (location.kind === "exact") {
    pos = readPoint(location.pos, `fact_places ${id}.location.pos`);
    locationKind = "exact";
  } else if (location.kind === "area") {
    pos = readPoint(location.center, `fact_places ${id}.location.center`);
    radius = readFiniteNumber(location.radius, `fact_places ${id}.location.radius`);
    if (radius < 0) {
      throw new ReaderError("read_failed", wtr(`fact_places ${id} 的 location.radius 不能为负数。`, `fact_places ${id} location.radius cannot be negative.`));
    }
    locationKind = "area";
  } else {
    throw new ReaderError("read_failed", wtr(`fact_places ${id} 的 location.kind 不是 exact 或 area。`, `fact_places ${id} location.kind must be exact or area.`));
  }

  const placeKind =
    typeof payload.kind === "string" && payload.kind.length > 0 ? payload.kind : "place";
  const isEntity = isEntityPlaceFact(id, placeKind, payload);
  const hostKind =
    isRecord(payload.hostData) &&
    typeof payload.hostData.kind === "string" &&
    payload.hostData.kind.length > 0
      ? payload.hostData.kind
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
    observedAt: readDbFiniteNumber(row.observed_at, `fact_places ${id}.observed_at`),
    source: readFactSource(payload),
    gone: readDbFlag(row.gone, `fact_places ${id}.gone`),
    data: payload,
  };
}

function markerFromPlace(row: Record<string, unknown>, bounds: Bounds): FactMarker | null {
  const marker = markerFromPlaceRow(row);
  if (
    marker.pos.x < bounds.minX ||
    marker.pos.x > bounds.maxX ||
    marker.pos.y < bounds.minY ||
    marker.pos.y > bounds.maxY ||
    marker.pos.z < bounds.minZ ||
    marker.pos.z > bounds.maxZ
  ) {
    return null;
  }
  return marker;
}

/**
 * Reads active (`gone = 0`) place landmarks for one scope. Summary markers are
 * coarse overview points, so every recorded place is reported as `place`
 * regardless of its payload kind.
 */
function readScopePlaceMarkers(
  db: OpfsDatabase,
  worldId: string,
  dimension: string
): FactMarker[] {
  const rows = db.selectObjects(
    "SELECT world_id, dim, observed_at, gone, payload FROM fact_places " +
      "WHERE world_id = ? AND dim = ? AND gone = 0",
    [worldId, dimension]
  ) as unknown as Record<string, unknown>[];
  return rows.map((row) => {
    const marker = markerFromPlaceRow(row);
    return marker.type === "entity" ? marker : { ...marker, type: "place" };
  });
}

function readPoint(value: unknown, label: string): Vec3 {
  if (!isRecord(value)) {
    throw new ReaderError("read_failed", wtr(`${label} 必须是包含 x/y/z 的对象。`, `${label} must be an object containing x/y/z.`));
  }
  return {
    x: readFiniteNumber(value.x, `${label}.x`),
    y: readFiniteNumber(value.y, `${label}.y`),
    z: readFiniteNumber(value.z, `${label}.z`),
  };
}

function parseFactPayload(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "string") {
    throw new ReaderError("read_failed", wtr(`${context} 的 payload 不是文本。`, `Payload for ${context} is not text.`));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new ReaderError(
      "read_failed",
      wtr(`${context} 的 payload 不是有效 JSON：${errorMessage(error)}`, `Payload for ${context} is not valid JSON: ${errorMessage(error)}`)
    );
  }
  if (!isRecord(parsed)) {
    throw new ReaderError("read_failed", wtr(`${context} 的 payload 必须是 JSON 对象。`, `Payload for ${context} must be a JSON object.`));
  }
  return parsed;
}

function readFactSource(payload: Record<string, unknown>): string {
  const source = payload.source;
  if (typeof source === "string") return source;
  if (isRecord(source) && typeof source.source === "string") return source.source;
  return "";
}

function requireFactString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ReaderError("read_failed", wtr(`${label} 缺失或不是非空字符串。`, `${label} is missing or not a non-empty string.`));
  }
  return value;
}

function readDbString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ReaderError("read_failed", wtr(`数据库字段 ${label} 不是非空字符串，无法安全读取。`, `Database column ${label} is not a non-empty string.`));
  }
  return value;
}

function readDbInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ReaderError("read_failed", wtr(`数据库字段 ${label} 不是安全整数，无法安全读取。`, `Database column ${label} is not a safe integer.`));
  }
  return value;
}

function readDbCount(value: unknown, label: string): number {
  const count = readDbInteger(value, label);
  if (count < 0) {
    throw new ReaderError("read_failed", wtr(`数据库字段 ${label} 为负数。`, `Database column ${label} is negative.`));
  }
  return count;
}

function readDbFiniteNumber(value: unknown, label: string): number {
  return readFiniteNumber(value, wtr(`数据库字段 ${label}`, `Database column ${label}`));
}

function readFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ReaderError("read_failed", wtr(`${label} 不是有限数字。`, `${label} is not a finite number.`));
  }
  return value;
}

function readDbFlag(value: unknown, label: string): boolean {
  if (value === 0) return false;
  if (value === 1) return true;
  throw new ReaderError("read_failed", wtr(`数据库字段 ${label} 必须是 0 或 1。`, `Database column ${label} must be 0 or 1.`));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return wtr(`${bytes} 字节`, `${bytes} B`);
}

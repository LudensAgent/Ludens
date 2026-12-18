import { join, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";

import type {
  VoxelDatabaseSummaryView,
  VoxelRegionDataView,
  VoxelRegionLimitPreset,
  VoxelRegionQueryView,
} from "@ludensagent/control-plane/api-types";
import { HttpError } from "@ludensagent/control-plane/http";
import type { VoxelRead, VoxelReply } from "./voxel-map-worker.ts";

export const VOXEL_REGION_LIMITS = {
  standard: {
    maxSections: 512,
    maxPayloadBytes: 64 * 1024 * 1024,
    maxObservedCells: 200_000,
  },
  expanded: {
    maxSections: 3_072,
    maxPayloadBytes: 384 * 1024 * 1024,
    maxObservedCells: 1_200_000,
  },
} as const;

export const DEFAULT_VOXEL_LIMIT_PRESET: VoxelRegionLimitPreset = "expanded";

export type VoxelMapErrorCode =
  | "voxel_map_not_found"
  | "voxel_map_unsupported"
  | "voxel_map_capacity"
  | "invalid_input"
  | "read_failed";

export class VoxelMapReaderError extends Error {
  readonly code: VoxelMapErrorCode;
  readonly status: number;

  constructor(status: number, code: VoxelMapErrorCode, message: string) {
    super(message);
    this.name = "VoxelMapReaderError";
    this.status = status;
    this.code = code;
  }

  toHttpError(): HttpError {
    return new HttpError(this.status, this.code, this.message);
  }
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

/**
 * Resolves a Session's spatial SQLite path under `<dataDir>/adapters/<adapterId>/<sessionKey>/spatial.sqlite`
 * and verifies that it cannot escape `<dataDir>/adapters`.
 */
export function resolveSessionVoxelDbPath(
  dataDir: string,
  adapterId: string,
  sessionKey: string
): string {
  if (!isSafePathSegment(adapterId) || !isSafePathSegment(sessionKey)) {
    throw new VoxelMapReaderError(
      400,
      "invalid_input",
      "adapterId and sessionKey must be valid single path segments"
    );
  }
  const adaptersRoot = resolve(dataDir, "adapters");
  const dbPath = resolve(join(adaptersRoot, adapterId, sessionKey, "spatial.sqlite"));
  if (!dbPath.startsWith(`${adaptersRoot}${sep}`)) {
    throw new VoxelMapReaderError(
      400,
      "invalid_input",
      "resolved voxel map path escapes the adapters directory"
    );
  }
  return dbPath;
}

function validateRegionQuery(
  raw: VoxelRegionQueryView
): Required<VoxelRegionQueryView> {
  const { worldId, dimension } = raw;
  if (typeof worldId !== "string" || worldId.trim().length === 0) {
    throw new VoxelMapReaderError(400, "invalid_input", "worldId must be a non-empty string");
  }
  if (typeof dimension !== "string" || dimension.trim().length === 0) {
    throw new VoxelMapReaderError(400, "invalid_input", "dimension must be a non-empty string");
  }
  const limitPreset = raw.limitPreset ?? DEFAULT_VOXEL_LIMIT_PRESET;
  if (limitPreset !== "standard" && limitPreset !== "expanded") {
    throw new VoxelMapReaderError(
      400,
      "invalid_input",
      "limitPreset must be standard or expanded"
    );
  }
  const { minX, maxX, minY, maxY, minZ, maxZ } = raw.bounds;
  for (const [name, value] of [
    ["minX", minX],
    ["maxX", maxX],
    ["minY", minY],
    ["maxY", maxY],
    ["minZ", minZ],
    ["maxZ", maxZ],
  ] as const) {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new VoxelMapReaderError(
        400,
        "invalid_input",
        `bounds.${name} must be a safe integer`
      );
    }
  }
  if (minX > maxX || minY > maxY || minZ > maxZ) {
    throw new VoxelMapReaderError(
      400,
      "invalid_input",
      "bounds min must be less than or equal to max on every axis"
    );
  }
  return {
    worldId,
    dimension,
    bounds: { minX, maxX, minY, maxY, minZ, maxZ },
    limitPreset,
  };
}

const WORKER_IDLE_MS = 10_000;
let reader: ReturnType<typeof startReader> | undefined;

function startReader() {
  // A file-backed worker cannot inherit the input type of an eval entry point.
  const execArgv = process.execArgv.some((arg) => arg === "--input-type" || arg.startsWith("--input-type="))
    ? process.execArgv.filter((arg, index, args) =>
        arg !== "--input-type" &&
        !arg.startsWith("--input-type=") &&
        args[index - 1] !== "--input-type"
      )
    : undefined;
  const workerExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const worker = new Worker(new URL(`./voxel-map-worker${workerExt}`, import.meta.url), { execArgv });
  const pending = new Map<number, {
    resolve: (result: VoxelDatabaseSummaryView | VoxelRegionDataView) => void;
    reject: (error: unknown) => void;
  }>();
  let nextId = 0;
  let idleTimer: NodeJS.Timeout | undefined;

  const fail = (error: unknown) => {
    if (reader === client) reader = undefined;
    clearTimeout(idleTimer);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };

  const releaseIfIdle = () => {
    if (pending.size > 0) return;
    worker.unref();
    idleTimer = setTimeout(() => {
      if (reader === client) reader = undefined;
      void worker.terminate().catch(fail);
    }, WORKER_IDLE_MS).unref();
  };

  worker.on("message", (reply: VoxelReply) => {
    const request = pending.get(reply.id);
    if (request === undefined) return;
    pending.delete(reply.id);
    if (reply.ok) {
      request.resolve(reply.result);
    } else {
      const { message, readerError } = reply;
      request.reject(readerError === undefined
        ? new Error(message)
        : new VoxelMapReaderError(readerError.status, readerError.code, message));
    }
    releaseIfIdle();
  });
  worker.on("messageerror", (error) => {
    fail(error);
    void worker.terminate().catch(fail);
  });
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`voxel map reader worker exited with code ${code}`)));

  const client = {
    read(input: VoxelRead): Promise<VoxelDatabaseSummaryView | VoxelRegionDataView> {
      return new Promise((resolve, reject) => {
        clearTimeout(idleTimer);
        worker.ref();
        const id = nextId++;
        pending.set(id, { resolve, reject });
        try {
          worker.postMessage({ ...input, id });
        } catch (error) {
          pending.delete(id);
          reject(error);
          releaseIfIdle();
        }
      });
    },
    async close(): Promise<void> {
      if (reader === client) reader = undefined;
      clearTimeout(idleTimer);
      await worker.terminate().catch(() => undefined);
    },
  };
  return client;
}

/**
 * Terminates the cached read-only voxel map worker so Windows SQLite handles
 * are released before restoring or replacing a Session's `spatial.sqlite`.
 */
export async function releaseVoxelMapReader(): Promise<void> {
  if (reader === undefined) {
    return;
  }
  const active = reader;
  reader = undefined;
  await active.close();
}

/** Reads directory metadata and chunk tiles from a Session's spatial database. */
export async function readSessionVoxelSummary(
  dbPath: string,
  fileName: string
): Promise<VoxelDatabaseSummaryView> {
  reader ??= startReader();
  return reader.read({ kind: "summary", dbPath, fileName }) as Promise<VoxelDatabaseSummaryView>;
}

export async function readSessionVoxelRegion(
  dbPath: string,
  rawQuery: VoxelRegionQueryView
): Promise<VoxelRegionDataView> {
  const query = validateRegionQuery(rawQuery);
  reader ??= startReader();
  return reader.read({ kind: "region", dbPath, query }) as Promise<VoxelRegionDataView>;
}

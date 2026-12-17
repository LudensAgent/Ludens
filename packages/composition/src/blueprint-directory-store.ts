/**
 * Dedicated per-blueprint directory store for L5 spatial blueprints.
 *
 * Layout:
 *   <blueprintsDir>/
 *     index.json                         # lightweight manifest of all blueprints
 *     <blueprintId>/
 *       meta.json                        # revision, status, bounds, counts, codec metadata
 *       blueprint.<codec.fileExtension>  # adapter-encoded compact blueprint (e.g. Palette+RLE)
 *       route.json                       # Subagent-designed ordered construction phases
 *       progress.json                    # checkpointed per-phase & overall progress
 *
 * Keeping blueprint geometry, route, and progress in separate files on disk
 * supports large builds (up to 16,384 cells, e.g. 16x16x16+) while keeping the
 * Main Mind's prompt context small and allowing incremental progress writes
 * without rewriting the schematic file.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  DEFAULT_GENERIC_BLUEPRINT_CODEC,
  buildBlueprintMetadata,
  parseSpatialBlueprintRecord,
  parseSpatialConstructionRoute,
  withBlueprintProgress,
  type BlueprintFormatCodec,
  type SpatialBlueprintRecord,
  type SpatialBlueprintStore,
  type SpatialConstructionRoute,
} from "@ludensagent/core/extensions";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import { assertSafePathSegment } from "@ludensagent/composition/stores";

export interface DirectorySpatialBlueprintStoreOptions {
  /** Adapter-supplied schematic codec; defaults to generic voxel-RLE JSON codec. */
  readonly codec?: BlueprintFormatCodec;
  /** Optional legacy single-file `spatial-blueprints.json` path for one-time read fallback. */
  readonly legacyFilePath?: string;
}

interface BlueprintDirectoryMeta {
  readonly version: 1;
  readonly blueprintId: string;
  readonly spaceId?: string;
  readonly revision: number;
  readonly title: string;
  readonly note?: string;
  readonly status?: SpatialBlueprintRecord["status"];
  readonly statusReason?: string;
  readonly bounds: SpatialBlueprintRecord["bounds"];
  readonly solidCount: number;
  readonly emptyCount: number;
  readonly countsByExpect: SpatialBlueprintRecord["countsByExpect"];
  readonly codecFormatId: string;
  readonly blueprintFile: string;
  readonly hasRoute: boolean;
  readonly updatedAt: number;
}

interface BlueprintDirectoryIndexEntry {
  readonly blueprintId: string;
  readonly revision: number;
  readonly title: string;
  readonly status: NonNullable<SpatialBlueprintRecord["status"]>;
  readonly statusReason?: string;
  readonly bounds: SpatialBlueprintRecord["bounds"];
  readonly totalCells: number;
  readonly currentPhaseId?: string;
  readonly matchedCells?: number;
  readonly updatedAt: number;
}

async function writeBytesAtomic(
  filePath: string,
  bytes: Uint8Array
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, bytes);
  await rename(tmpPath, filePath);
}

async function readBytesOptional(filePath: string): Promise<Uint8Array | undefined> {
  try {
    const buf = await readFile(filePath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function indexEntryOf(record: SpatialBlueprintRecord): BlueprintDirectoryIndexEntry {
  return {
    blueprintId: record.blueprintId,
    revision: record.revision,
    title: record.title,
    status: record.status ?? "planned",
    ...(record.statusReason === undefined ? {} : { statusReason: record.statusReason }),
    bounds: record.bounds,
    totalCells: record.cells.length,
    ...(record.progress?.currentPhaseId === undefined
      ? {}
      : { currentPhaseId: record.progress.currentPhaseId }),
    ...(record.progress === undefined
      ? {}
      : { matchedCells: record.progress.matchedCells }),
    updatedAt: record.updatedAt,
  };
}

/** Reads the authoritative index, legacy snapshot and individual records without retaining a writer's state. */
export function createDirectorySpatialBlueprintFiles(
  blueprintsDir: string,
  options: DirectorySpatialBlueprintStoreOptions = {}
) {
  const codec = options.codec ?? DEFAULT_GENERIC_BLUEPRINT_CODEC;
  const codecsById = new Map<string, BlueprintFormatCodec>([
    [DEFAULT_GENERIC_BLUEPRINT_CODEC.formatId, DEFAULT_GENERIC_BLUEPRINT_CODEC],
    [codec.formatId, codec],
  ]);
  const indexPath = join(blueprintsDir, "index.json");

  const blueprintDirFor = (blueprintId: string): string =>
    join(blueprintsDir, assertSafePathSegment(blueprintId, "blueprintId"));

  const readMeta = async (
    blueprintId: string
  ): Promise<BlueprintDirectoryMeta | undefined> => {
    const meta = (await readJsonFile(join(blueprintDirFor(blueprintId), "meta.json"))) as
      | BlueprintDirectoryMeta
      | undefined;
    if (meta === undefined) return undefined;
    if (
      typeof meta !== "object" ||
      meta === null ||
      meta.blueprintId !== blueprintId ||
      typeof meta.blueprintFile !== "string"
    ) {
      throw new Error(`corrupt blueprint meta.json for ${blueprintId}`);
    }
    return meta;
  };

  const readRecord = async (meta: BlueprintDirectoryMeta): Promise<SpatialBlueprintRecord> => {
    const { blueprintId } = meta;
    const dir = blueprintDirFor(blueprintId);
    const rawBytes = await readBytesOptional(join(dir, meta.blueprintFile));
    if (rawBytes === undefined) {
      throw new Error(
        `missing blueprint geometry file ${meta.blueprintFile} for ${blueprintId}`
      );
    }
    const decoder = codecsById.get(meta.codecFormatId);
    if (decoder === undefined) {
      throw new Error(
        `unsupported blueprint codec "${meta.codecFormatId}" for ${blueprintId}`
      );
    }
    const decoded = decoder.decode(rawBytes);
    const rawRoute = meta.hasRoute
      ? await readJsonFile(join(dir, "route.json"))
      : undefined;
    const validKeys = new Set(
      decoded.cells.map((c) => `${c.x},${c.y},${c.z}`)
    );
    const route: SpatialConstructionRoute | undefined =
      rawRoute === undefined
        ? undefined
        : parseSpatialConstructionRoute(rawRoute, validKeys, `${blueprintId}.route`);
    const rawProgress = await readJsonFile(join(dir, "progress.json"));
    const derived = buildBlueprintMetadata(decoded.cells);
    return parseSpatialBlueprintRecord(
      {
        blueprintId: meta.blueprintId,
        ...(meta.spaceId === undefined ? {} : { spaceId: meta.spaceId }),
        revision: meta.revision,
        title: meta.title,
        ...(meta.note === undefined ? {} : { note: meta.note }),
        ...(meta.status === undefined ? {} : { status: meta.status }),
        ...(meta.statusReason === undefined
          ? {}
          : { statusReason: meta.statusReason }),
        bounds: derived.bounds,
        cells: decoded.cells,
        solidCount: derived.solidCount,
        emptyCount: derived.emptyCount,
        countsByExpect: derived.countsByExpect,
        ...(route === undefined ? {} : { route }),
        ...(rawProgress === undefined ? {} : { progress: rawProgress }),
        updatedAt: meta.updatedAt,
      },
      blueprintId
    );
  };

  const readIndex = async () => {
    const rawIndex = await readJsonFile(indexPath);
    if (rawIndex === undefined) return undefined;
    if (typeof rawIndex !== "object" || rawIndex === null || Array.isArray(rawIndex) ||
      !("blueprints" in rawIndex) || !Array.isArray(rawIndex.blueprints)) {
      throw new Error("corrupt blueprint directory index.json: expected an object with a blueprints array");
    }
    return new Set(rawIndex.blueprints.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null || !("blueprintId" in entry) || typeof entry.blueprintId !== "string") {
        throw new Error("corrupt blueprint index entry: missing blueprintId");
      }
      return assertSafePathSegment(entry.blueprintId, "blueprintId");
    }));
  };

  const readLegacy = async () => {
    const map = new Map<string, SpatialBlueprintRecord>();
    if (options.legacyFilePath !== undefined) {
      const legacy = await readJsonFile(options.legacyFilePath);
      if (
        legacy !== undefined &&
        typeof legacy === "object" &&
        legacy !== null &&
        !Array.isArray(legacy) &&
        "records" in legacy &&
        Array.isArray((legacy as { records?: unknown }).records)
      ) {
        const records = (legacy as { records: unknown[] }).records;
        for (let i = 0; i < records.length; i += 1) {
          const parsed = parseSpatialBlueprintRecord(
            records[i],
            `legacy.records[${i}]`
          );
          map.set(parsed.blueprintId, parsed);
        }
      }
    }
    return map;
  };
  return { indexPath, blueprintDirFor, readIndex, readMeta, readRecord, readLegacy };
}

export function createDirectorySpatialBlueprintStore(
  blueprintsDir: string,
  options: DirectorySpatialBlueprintStoreOptions = {}
): SpatialBlueprintStore {
  const codec = options.codec ?? DEFAULT_GENERIC_BLUEPRINT_CODEC;
  const { indexPath, blueprintDirFor, readIndex, readMeta, readRecord, readLegacy } =
    createDirectorySpatialBlueprintFiles(blueprintsDir, options);
  let cache: Map<string, SpatialBlueprintRecord> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const loadAll = async (): Promise<Map<string, SpatialBlueprintRecord>> => {
    if (cache !== null) return cache;
    const ids = await readIndex();
    if (ids === undefined) return cache = await readLegacy();
    const records = new Map<string, SpatialBlueprintRecord>();
    for (const id of ids) {
      const meta = await readMeta(id);
      if (meta !== undefined) records.set(id, await readRecord(meta));
    }
    cache = records;
    return records;
  };

  const persistIndex = async (
    map: Map<string, SpatialBlueprintRecord>
  ): Promise<void> => {
    const entries = [...map.values()]
      .sort((a, b) => a.blueprintId.localeCompare(b.blueprintId))
      .map(indexEntryOf);
    await writeJsonAtomic(indexPath, {
      version: 1,
      codecFormatId: codec.formatId,
      blueprints: entries,
    });
  };

  const serializeMutation = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(work);
    writeChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const writeRecordFiles = async (record: SpatialBlueprintRecord): Promise<void> => {
    const dir = blueprintDirFor(record.blueprintId);
    await mkdir(dir, { recursive: true });
    const blueprintFile = `blueprint.${codec.fileExtension}`;
    const encoded = codec.encode({
      blueprintId: record.blueprintId,
      title: record.title,
      bounds: record.bounds,
      cells: record.cells,
    });
    await writeBytesAtomic(join(dir, blueprintFile), encoded);
    if (record.route !== undefined) {
      await writeJsonAtomic(join(dir, "route.json"), record.route, { compact: true });
    }
    if (record.progress !== undefined) {
      await writeJsonAtomic(join(dir, "progress.json"), record.progress, { compact: true });
    } else {
      await rm(join(dir, "progress.json"), { force: true });
    }
    const meta: BlueprintDirectoryMeta = {
      version: 1,
      blueprintId: record.blueprintId,
      revision: record.revision,
      title: record.title,
      ...(record.spaceId === undefined ? {} : { spaceId: record.spaceId }),
      ...(record.note === undefined ? {} : { note: record.note }),
      ...(record.status === undefined ? {} : { status: record.status }),
      ...(record.statusReason === undefined
        ? {}
        : { statusReason: record.statusReason }),
      bounds: record.bounds,
      solidCount: record.solidCount,
      emptyCount: record.emptyCount,
      countsByExpect: record.countsByExpect,
      codecFormatId: codec.formatId,
      blueprintFile,
      hasRoute: record.route !== undefined,
      updatedAt: record.updatedAt,
    };
    await writeJsonAtomic(join(dir, "meta.json"), meta);
  };

  return {
    async get(blueprintId) {
      await writeChain;
      const map = await loadAll();
      return map.get(blueprintId) ?? null;
    },
    async list() {
      await writeChain;
      const map = await loadAll();
      return [...map.values()].sort((left, right) =>
        left.blueprintId.localeCompare(right.blueprintId)
      );
    },
    save(record) {
      return serializeMutation(async () => {
        const map = await loadAll();
        await writeRecordFiles(record);
        const nextMap = new Map(map);
        nextMap.set(record.blueprintId, record);
        await persistIndex(nextMap);
        cache = nextMap;
      });
    },
    async saveProgress(progress) {
      return serializeMutation(async () => {
        const map = await loadAll();
        const existing = map.get(progress.blueprintId);
        if (
          existing === undefined ||
          existing.revision !== progress.revision ||
          (existing.status === "abandoned" && progress.status === "in_progress")
        ) {
          return;
        }
        const dir = blueprintDirFor(progress.blueprintId);
        const updated = withBlueprintProgress(existing, progress);
        const meta = await readMeta(progress.blueprintId);
        if (meta === undefined) {
          // The index becomes authoritative after this write. Materialize any
          // other legacy records it will reference before publishing it.
          for (const record of map.values()) {
            if (record.blueprintId !== progress.blueprintId && (await readMeta(record.blueprintId)) === undefined) {
              await writeRecordFiles(record);
            }
          }
          await writeRecordFiles(updated);
        } else {
          await writeJsonAtomic(join(dir, "progress.json"), progress, { compact: true });
          if (updated.status !== existing.status || updated.statusReason !== existing.statusReason) {
            await writeJsonAtomic(join(dir, "meta.json"), {
              ...meta, status: updated.status, statusReason: updated.statusReason, updatedAt: updated.updatedAt,
            });
          }
        }
        const nextMap = new Map(map);
        nextMap.set(progress.blueprintId, updated);
        await persistIndex(nextMap);
        cache = nextMap;
      });
    },
    async getProgress(blueprintId) {
      await writeChain;
      const map = await loadAll();
      return map.get(blueprintId)?.progress ?? null;
    },
    delete(blueprintId) {
      return serializeMutation(async () => {
        const map = await loadAll();
        if (!map.has(blueprintId)) {
          return false;
        }
        const dir = blueprintDirFor(blueprintId);
        await rm(dir, { recursive: true, force: true });
        const nextMap = new Map(map);
        nextMap.delete(blueprintId);
        await persistIndex(nextMap);
        cache = nextMap;
        return true;
      });
    },
  };
}

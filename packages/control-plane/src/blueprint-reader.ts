/** Read-only operator views of the Session's cognitive partition. */
import { realpath, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { createDirectorySpatialBlueprintFiles } from "@ludensagent/composition/blueprint-directory-store";
import { createFileBlueprintDesignJobStore } from "@ludensagent/composition/cognition";
import { assertSafePathSegment, type MemoryPartitionScope } from "@ludensagent/composition/stores";
import type {
  BlueprintProgressView,
  BlueprintSummaryItemView,
  SessionBlueprintDetailView,
  SessionBlueprintsListView,
} from "@ludensagent/control-plane/api-types";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { HttpError } from "@ludensagent/control-plane/http";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import type {
  BlueprintFormatCodec,
  SpatialBlueprintProgress,
  SpatialBlueprintRecord,
} from "@ludensagent/core/extensions";

interface BlueprintReaderInput {
  readonly dataDir: string;
  readonly sessionKey: string;
  readonly profileId: string;
  readonly memoryPartition: MemoryPartitionScope;
  readonly codec?: BlueprintFormatCodec;
}

const statusPriority = { in_progress: 0, planned: 1, paused: 2, completed: 3, abandoned: 4 };

export class BlueprintReaderError extends Error {
  readonly status: number;
  readonly code: "invalid_input" | "blueprint_not_found" | "read_failed";

  constructor(status: number, code: BlueprintReaderError["code"], message: string) {
    super(message);
    this.name = "BlueprintReaderError";
    this.status = status;
    this.code = code;
  }

  toHttpError(): HttpError {
    return new HttpError(this.status, this.code, this.message);
  }
}

function readFailed(error: unknown): never {
  const message = sanitizeOperatorError(error instanceof Error ? error.message : error);
  throw new BlueprintReaderError(500, "read_failed", message ?? "failed to read blueprint data");
}

function requireSafeSegment(value: string, field: string): void {
  try {
    assertSafePathSegment(value, field);
  } catch {
    throw new BlueprintReaderError(400, "invalid_input", `${field} must be a safe single path segment`);
  }
}

async function fileStamp(path: string) {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
    return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

function createPartitionReader(cognitiveDir: string, codec?: BlueprintFormatCodec) {
  const legacyFilePath = join(cognitiveDir, "spatial-blueprints.json");
  const files = createDirectorySpatialBlueprintFiles(join(cognitiveDir, "blueprints"), { codec, legacyFilePath });
  const records = new Map<string, {
    metaStamp: string;
    meta: NonNullable<Awaited<ReturnType<typeof files.readMeta>>>;
    stamp: string;
    record: Promise<SpatialBlueprintRecord>;
  }>();
  let manifest: { stamp: string; ids: Set<string>; legacy?: Map<string, SpatialBlueprintRecord> } | undefined;

  const membership = async () => {
    const indexStamp = await fileStamp(files.indexPath);
    const stamp = indexStamp === undefined ? `legacy:${await fileStamp(legacyFilePath)}` : indexStamp;
    if (manifest?.stamp === stamp) return manifest;
    const ids = indexStamp === undefined ? undefined : await files.readIndex();
    if (ids === undefined) {
      const legacy = await files.readLegacy();
      records.clear();
      manifest = { stamp, ids: new Set(legacy.keys()), legacy };
    } else {
      for (const id of records.keys()) if (!ids.has(id)) records.delete(id);
      manifest = { stamp, ids };
    }
    return manifest;
  };

  const readRecord = async (id: string) => {
    const dir = files.blueprintDirFor(id);
    const metaStamp = await fileStamp(join(dir, "meta.json"));
    const previous = records.get(id);
    const meta = metaStamp === undefined ? undefined :
      previous?.metaStamp === metaStamp ? previous.meta : await files.readMeta(id);
    if (meta === undefined || metaStamp === undefined) {
      records.delete(id);
      return null;
    }
    const components = await Promise.all([
      fileStamp(join(dir, meta.blueprintFile)),
      meta.hasRoute ? fileStamp(join(dir, "route.json")) : undefined,
      fileStamp(join(dir, "progress.json")),
    ]);
    const stamp = [metaStamp, ...components].join("|");
    const hit = records.get(id);
    if (hit?.stamp === stamp) return hit.record;
    const record = files.readRecord(meta);
    records.set(id, { metaStamp, meta, stamp, record });
    return record.catch((error: unknown) => {
      if (records.get(id)?.record === record) records.delete(id);
      throw error;
    });
  };
  return {
    codec,
    async list() {
      const { ids, legacy } = await membership();
      if (legacy !== undefined) return [...legacy.values()];
      const loaded = await Promise.all([...ids].map(readRecord));
      return loaded.filter((record) => record !== null);
    },
    async get(id: string) {
      const { ids, legacy } = await membership();
      if (legacy !== undefined) return legacy.get(id) ?? null;
      return ids.has(id) ? readRecord(id) : null;
    },
  };
}

const partitionReaders = new Map<string, ReturnType<typeof createPartitionReader>>();
const maxCachedPartitions = 8;

async function openSessionBlueprints({
  dataDir, sessionKey, profileId, memoryPartition, codec,
}: BlueprintReaderInput) {
  let rootPath: string;
  let partitionPath: string;
  let partition: string;
  let rootLabel: string;
  if (memoryPartition.kind === "session") {
    const safeSessionKey = memoryPartition.sessionKey;
    requireSafeSegment(safeSessionKey, "sessionKey");
    partition = safeSessionKey;
    rootPath = resolve(dataDir, "sessions");
    partitionPath = join(rootPath, safeSessionKey, "cognitive");
    rootLabel = "sessions";
  } else {
    partition = memoryPartition.kind === "world" ? memoryPartition.worldKey : "shared";
    requireSafeSegment(profileId, "profileId");
    requireSafeSegment(partition, "partition");
    rootPath = resolve(dataDir, "profiles");
    partitionPath = join(rootPath, profileId, "cognitive", partition);
    rootLabel = "profiles";
  }
  // A new partition has no canonical path yet. Existing paths can contain directory links.
  const [canonicalRoot, cognitiveDir] = await Promise.all([
    realpath(rootPath),
    realpath(partitionPath),
  ]).catch((error: unknown) =>
    isMissingFileError(error) ? [rootPath, partitionPath] : readFailed(error)
  );
  if (cognitiveDir === canonicalRoot || !cognitiveDir.startsWith(join(canonicalRoot, sep))) {
    throw new BlueprintReaderError(400, "invalid_input", `cognitive directory must be inside ${rootLabel}`);
  }
  let blueprints = partitionReaders.get(cognitiveDir);
  if (blueprints === undefined || blueprints.codec !== codec) blueprints = createPartitionReader(cognitiveDir, codec);
  partitionReaders.delete(cognitiveDir);
  partitionReaders.set(cognitiveDir, blueprints);
  if (partitionReaders.size > maxCachedPartitions) partitionReaders.delete(partitionReaders.keys().next().value!);
  return {
    session: { sessionKey, profileId, partition },
    blueprints,
    jobs: createFileBlueprintDesignJobStore(join(cognitiveDir, "blueprint-design-jobs.json")),
  };
}

function blueprintSummary({
  cells, route, progress, ...metadata
}: SpatialBlueprintRecord): BlueprintSummaryItemView {
  const currentPhaseId = progress?.currentPhaseId ?? route?.phases[0]?.phaseId;
  return {
    ...metadata,
    status: metadata.status ?? "planned",
    totalCells: cells.length,
    hasRoute: route !== undefined,
    phaseCount: route?.phases.length ?? 0,
    ...(route?.designedBy === undefined ? {} : { designedBy: route.designedBy }),
    ...(currentPhaseId === undefined ? {} : { currentPhaseId }),
    matchedCells: progress?.matchedCells ?? 0,
    missingCells: progress?.missingCells ?? 0,
    misplacedCells: progress?.misplacedCells ?? 0,
    unobservedCells: progress?.unobservedCells ?? cells.length,
  };
}

function blueprintProgress(progress: SpatialBlueprintProgress): BlueprintProgressView {
  const {
    blueprintId, revision, status, currentPhaseId, lastReconciledAt,
    totalCells, matchedCells, missingCells, misplacedCells, unobservedCells,
    phases, materialProgress, observedCellStatuses, updatedAt,
  } = progress;
  const snapshot = {
    blueprintId, revision, status, totalCells, matchedCells, missingCells,
    misplacedCells, unobservedCells, updatedAt,
    ...(currentPhaseId === undefined ? {} : { currentPhaseId }),
    ...(lastReconciledAt === undefined ? {} : { lastReconciledAt }),
    ...(materialProgress === undefined ? {} : { materialProgress }),
    ...(observedCellStatuses === undefined ? {} : { observedCellStatuses }),
  };
  if (phases === undefined) return snapshot;
  return {
    ...snapshot,
    phases: phases.map(({ status, ...phase }) => ({
      ...phase,
      // Pending and partially matched phases can both be waiting on observation.
      status: status === "blocked_unobserved"
        ? (phase.matched > 0 ? "in_progress" : "pending")
        : status,
    })),
  };
}

export async function readSessionBlueprintsList(
  input: BlueprintReaderInput
): Promise<SessionBlueprintsListView> {
  const { session, blueprints, jobs } = await openSessionBlueprints(input);
  const [records, designJobs] = await Promise.all([blueprints.list(), jobs.list()]).catch(readFailed);
  return {
    ...session,
    blueprints: structuredClone(records.map(blueprintSummary)).sort((left, right) =>
      statusPriority[left.status] - statusPriority[right.status] ||
      right.updatedAt - left.updatedAt ||
      left.blueprintId.localeCompare(right.blueprintId)
    ),
    designJobs,
  };
}

export async function readSessionBlueprintDetail(
  input: BlueprintReaderInput & { readonly blueprintId: string }
): Promise<SessionBlueprintDetailView> {
  requireSafeSegment(input.blueprintId, "blueprintId");
  const { session, blueprints } = await openSessionBlueprints(input);
  try {
    const record = await blueprints.get(input.blueprintId);
    if (record !== null) {
      return {
        ...session,
        blueprint: structuredClone({
          ...blueprintSummary(record),
          cells: record.cells,
          ...(record.route === undefined ? {} : { route: record.route }),
          ...(record.progress === undefined ? {} : { progress: blueprintProgress(record.progress) }),
        }),
      };
    }
  } catch (error) {
    readFailed(error);
  }
  throw new BlueprintReaderError(404, "blueprint_not_found", "blueprint not found");
}

/** Read-only operator views of the Session's cognitive partition. */
import { realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

import { createDirectorySpatialBlueprintStore } from "@ludens/composition/blueprint-directory-store";
import { createFileBlueprintDesignJobStore } from "@ludens/composition/cognition";
import { assertSafePathSegment, type MemoryPartitionScope } from "@ludens/composition/stores";
import type {
  BlueprintProgressView,
  BlueprintSummaryItemView,
  SessionBlueprintDetailView,
  SessionBlueprintsListView,
} from "@ludens/control-plane/api-types";
import { isMissingFileError } from "@ludens/control-plane/fs-errors";
import { HttpError } from "@ludens/control-plane/http";
import { sanitizeOperatorError } from "@ludens/control-plane/operator-errors";
import type {
  BlueprintFormatCodec,
  SpatialBlueprintProgress,
  SpatialBlueprintRecord,
} from "@ludens/core/extensions";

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

async function openSessionBlueprints({
  dataDir, sessionKey, profileId, memoryPartition, codec,
}: BlueprintReaderInput) {
  const partition = memoryPartition.kind === "world" ? memoryPartition.worldKey : "shared";
  requireSafeSegment(profileId, "profileId");
  requireSafeSegment(partition, "partition");
  const profilesPath = resolve(dataDir, "profiles");
  const partitionPath = join(profilesPath, profileId, "cognitive", partition);
  // A new partition has no canonical path yet. Existing paths can contain directory links.
  const [profilesDir, cognitiveDir] = await Promise.all([
    realpath(profilesPath),
    realpath(partitionPath),
  ]).catch((error: unknown) =>
    isMissingFileError(error) ? [profilesPath, partitionPath] : readFailed(error)
  );
  if (cognitiveDir === profilesDir || !cognitiveDir.startsWith(join(profilesDir, sep))) {
    throw new BlueprintReaderError(400, "invalid_input", "cognitive directory must be inside profiles");
  }
  return {
    session: { sessionKey, profileId, partition },
    blueprints: createDirectorySpatialBlueprintStore(join(cognitiveDir, "blueprints"), {
      ...(codec === undefined ? {} : { codec }),
      legacyFilePath: join(cognitiveDir, "spatial-blueprints.json"),
    }),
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
    blueprints: records.map(blueprintSummary).sort((left, right) =>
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
        blueprint: {
          ...blueprintSummary(record),
          cells: record.cells,
          ...(record.route === undefined ? {} : { route: record.route }),
          ...(record.progress === undefined ? {} : { progress: blueprintProgress(record.progress) }),
        },
      };
    }
  } catch (error) {
    readFailed(error);
  }
  throw new BlueprintReaderError(404, "blueprint_not_found", "blueprint not found");
}

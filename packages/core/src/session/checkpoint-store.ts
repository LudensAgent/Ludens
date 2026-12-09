import {
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { parseActiveContextSnapshot } from "@ludensagent/core/session/active-context-store.ts";
import {
  isCheckpointReason,
  parseCheckpointFileName,
} from "@ludensagent/core/session/checkpoint-utils.ts";
import type { CheckpointFileName } from "@ludensagent/core/session/checkpoint-utils.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionIo } from "@ludensagent/core/session/session-io.ts";
import {
  readJsonFile,
  readdirOrEmpty,
  statOrNull,
  writeJsonAtomic,
} from "@ludensagent/core/session/session-io.ts";
import type { CheckpointStore } from "@ludensagent/core/session/storage.ts";
import { summarizeCheckpoint } from "@ludensagent/core/session/store-utils.ts";
import type {
  CheckpointId,
  CheckpointSummary,
  ContextCheckpoint,
  SessionId,
} from "@ludensagent/core/session/types.ts";

function checkpointCorrupt(message: string, cause?: unknown): SessionError {
  return new SessionError("checkpoint_invalid", message, { cause });
}

async function listCheckpointFiles(
  io: SessionIo,
  sessionId: SessionId
): Promise<CheckpointFileName[]> {
  const names = await readdirOrEmpty(io, io.checkpointsDir(sessionId));
  return names
    .map(parseCheckpointFileName)
    .filter((file): file is CheckpointFileName => file !== null)
    .sort((a, b) => a.version - b.version || a.id.localeCompare(b.id));
}

function parseCheckpoint(
  value: unknown,
  sessionId: SessionId,
  file: CheckpointFileName
): ContextCheckpoint {
  if (!isRecord(value)) {
    throw checkpointCorrupt("checkpoint file must be an object");
  }
  if (value.formatVersion !== 1) {
    throw checkpointCorrupt("checkpoint file has an unsupported format version");
  }
  const raw = value.checkpoint;
  if (!isRecord(raw)) {
    throw checkpointCorrupt("checkpoint file is missing checkpoint");
  }
  if (!isNonEmptyString(raw.id)) {
    throw checkpointCorrupt("checkpoint.id must be a non-empty string");
  }
  if (raw.id !== file.id) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id} does not match its file name ${file.id}`
    );
  }
  if (!isNonEmptyString(raw.sessionId) || raw.sessionId !== sessionId) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id} belongs to a different session`
    );
  }
  if (!isCheckpointReason(raw.reason)) {
    throw checkpointCorrupt(`checkpoint ${raw.id}.reason is invalid`);
  }
  if (
    raw.parentCheckpointId !== undefined &&
    !isNonEmptyString(raw.parentCheckpointId)
  ) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id}.parentCheckpointId is invalid`
    );
  }
  if (!isRecord(raw.snapshot)) {
    throw checkpointCorrupt(`checkpoint ${raw.id}.snapshot must be an object`);
  }
  const snapshot = parseActiveContextSnapshot(raw.snapshot);
  if (snapshot.sessionId !== sessionId) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id} snapshot belongs to a different session`
    );
  }
  if (snapshot.version !== file.version) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id} version does not match its file name`
    );
  }
  if (snapshot.checkpointId !== raw.id) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id} snapshot checkpointId does not match`
    );
  }
  if (!isStringArray(raw.removedMessageIds)) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id}.removedMessageIds must be a string array`
    );
  }
  if (
    raw.summaryMessageId !== undefined &&
    !isNonEmptyString(raw.summaryMessageId)
  ) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id}.summaryMessageId is invalid`
    );
  }
  if (!isStringArray(raw.preservedReferences)) {
    throw checkpointCorrupt(
      `checkpoint ${raw.id}.preservedReferences must be a string array`
    );
  }
  if (!isNonNegativeInteger(raw.tokensBefore)) {
    throw checkpointCorrupt(`checkpoint ${raw.id}.tokensBefore is invalid`);
  }
  if (!isNonNegativeInteger(raw.tokensAfter)) {
    throw checkpointCorrupt(`checkpoint ${raw.id}.tokensAfter is invalid`);
  }
  if (!isNonNegativeInteger(raw.createdAt)) {
    throw checkpointCorrupt(`checkpoint ${raw.id}.createdAt is invalid`);
  }

  return {
    id: raw.id,
    sessionId: raw.sessionId,
    reason: raw.reason,
    snapshot,
    removedMessageIds: raw.removedMessageIds,
    preservedReferences: raw.preservedReferences,
    tokensBefore: raw.tokensBefore,
    tokensAfter: raw.tokensAfter,
    createdAt: raw.createdAt,
    ...(raw.parentCheckpointId === undefined
      ? {}
      : { parentCheckpointId: raw.parentCheckpointId }),
    ...(raw.summaryMessageId === undefined
      ? {}
      : { summaryMessageId: raw.summaryMessageId }),
  };
}

async function readCheckpointFile(
  io: SessionIo,
  sessionId: SessionId,
  file: CheckpointFileName
): Promise<ContextCheckpoint> {
  const value = await readJsonFile(
    io,
    io.checkpointFile(sessionId, file.version, file.id),
    {
      missing: "null",
      corruptCode: "checkpoint_invalid",
      label: `checkpoint ${file.id}`,
    }
  );
  if (value === null) {
    throw checkpointCorrupt(`checkpoint ${file.id} disappeared`);
  }
  return parseCheckpoint(value, sessionId, file);
}

export function createFileCheckpointStore(io: SessionIo): CheckpointStore {
  return {
    async insert(checkpoint) {
      await io.fileOps.mkdir(io.checkpointsDir(checkpoint.sessionId), {
        recursive: true,
      });
      const path = io.checkpointFile(
        checkpoint.sessionId,
        checkpoint.snapshot.version,
        checkpoint.id
      );
      const existing = await statOrNull(io, path);
      if (existing !== null) {
        throw checkpointCorrupt(`checkpoint ${checkpoint.id} already exists`);
      }
      await writeJsonAtomic(io, path, {
        formatVersion: 1,
        checkpoint,
      });
    },

    async get(sessionId: SessionId, checkpointId: CheckpointId) {
      const files = await listCheckpointFiles(io, sessionId);
      const file = files.find((candidate) => candidate.id === checkpointId);
      if (file === undefined) {
        return null;
      }
      return readCheckpointFile(io, sessionId, file);
    },

    async list(sessionId: SessionId) {
      const files = await listCheckpointFiles(io, sessionId);
      const summaries: CheckpointSummary[] = [];
      for (const file of files) {
        try {
          summaries.push(summarizeCheckpoint(await readCheckpointFile(io, sessionId, file)));
        } catch (error) {
          if (
            !(error instanceof SessionError) ||
            error.code !== "checkpoint_invalid"
          ) {
            throw error;
          }
          // Corrupt checkpoints are reported by diagnose; list skips them.
        }
      }
      return summaries.sort(
        (a, b) =>
          a.version - b.version ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id)
      );
    },

    async latest(sessionId: SessionId) {
      const files = await listCheckpointFiles(io, sessionId);
      let latest: ContextCheckpoint | null = null;
      for (const file of files.reverse()) {
        if (latest !== null && file.version < latest.snapshot.version) break;
        try {
          const checkpoint = await readCheckpointFile(io, sessionId, file);
          // For duplicate versions the newest creation time wins, then the greater ID.
          if (latest === null || checkpoint.createdAt > latest.createdAt) {
            latest = checkpoint;
          }
        } catch (error) {
          if (
            !(error instanceof SessionError) ||
            error.code !== "checkpoint_invalid"
          ) {
            throw error;
          }
          // Skip corrupt checkpoints; restore falls back to older versions.
        }
      }
      return latest;
    },

    async maxVersion(sessionId: SessionId) {
      const files = await listCheckpointFiles(io, sessionId);
      return files.reduce(
        (max, file) => Math.max(max, file.version),
        0
      );
    },
  };
}

import {
  isNonNegativeInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { parseActiveContextSnapshot } from "@ludensagent/core/session/active-context-store.ts";
import { createFileActiveContextStore } from "@ludensagent/core/session/active-context-store.ts";
import { createFileCheckpointStore } from "@ludensagent/core/session/checkpoint-store.ts";
import { parseCheckpointFileName } from "@ludensagent/core/session/checkpoint-utils.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import { withLock } from "@ludensagent/core/session/locks.ts";
import { createSessionCache } from "@ludensagent/core/session/session-cache.ts";
import { createCachedFileSessionStore } from "@ludensagent/core/session/session-store.ts";
import type { FileOps } from "@ludensagent/core/session/session-io.ts";
import {
  createSessionIo,
  listSessionArtifacts,
  readJsonFile,
  readJsonLines,
  readdirOrEmpty,
  statOrNull,
} from "@ludensagent/core/session/session-io.ts";
import type {
  CheckpointFileInspection,
  SessionInspection,
  SessionStorage,
  SessionStores,
} from "@ludensagent/core/session/storage.ts";
import { createCachedFileTranscriptStore } from "@ludensagent/core/session/transcript-store.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";

export interface FileSessionStorageOptions {
  dataDir: string;
  fileOps?: FileOps;
}


export function createFileSessionStorage(
  options: FileSessionStorageOptions
): SessionStorage {
  const io = createSessionIo(options);
  const sessionLocks = new Map<string, Promise<void>>();
  const globalLocks = new Map<string, Promise<void>>();
  let initialized = false;
  let closed = false;
  const cache = createSessionCache(() => initialized && !closed);

  const assertReady = (): void => {
    if (!initialized || closed) {
      throw new SessionError(
        "storage_unavailable",
        "file session storage is not initialized"
      );
    }
  };

  const createStores = (boundSessionId?: SessionId): SessionStores => ({
    sessions: createCachedFileSessionStore(io, boundSessionId, cache),
    transcript: createCachedFileTranscriptStore(io, cache),
    activeContext: createFileActiveContextStore(io),
    checkpoints: createFileCheckpointStore(io),
  });

  const inspect = async (
    sessionId: SessionId
  ): Promise<SessionInspection> => {
    const sessionDir = io.sessionDir(sessionId);
    const dirStat = await statOrNull(io, sessionDir);
    if (dirStat === null) {
      return {
        directoryExists: false,
        sessionJsonPresent: false,
        sessionJsonValid: false,
        transcriptTrailingPartial: false,
        transcriptSequenceValid: true,
        activeContextPresent: false,
        activeContextValid: false,
        checkpointFiles: [],
        artifacts: [],
      };
    }

    let sessionJsonPresent = false;
    let sessionJsonValid = false;
    let sessionJsonVersion: number | undefined;
    let sessionJsonError: string | undefined;
    try {
      const value = await readJsonFile(io, io.sessionJson(sessionId), {
        missing: "null",
        corruptCode: "session_corrupt",
        label: "session.json",
      });
      if (value !== null) {
        sessionJsonPresent = true;
        if (isRecord(value) && typeof value.formatVersion === "number") {
          sessionJsonVersion = value.formatVersion;
        }
        if (
          isRecord(value) &&
          value.formatVersion === 1 &&
          isRecord(value.session)
        ) {
          sessionJsonValid = true;
        } else {
          sessionJsonError = "session.json has an invalid shape";
        }
      }
    } catch (error) {
      if (error instanceof SessionError && error.code === "session_corrupt") {
        sessionJsonPresent = true;
        sessionJsonError = error.message;
      } else {
        throw error;
      }
    }

    let transcriptTrailingPartial = false;
    let transcriptSequenceValid = true;
    let transcriptError: string | undefined;
    try {
      const result = await readJsonLines(
        io,
        io.transcriptJsonl(sessionId),
        "transcript_corrupt",
        "transcript"
      );
      transcriptTrailingPartial = result.trailingPartial;
      for (const [index, entry] of result.entries.entries()) {
        if (!isRecord(entry) || entry.sequence !== index + 1) {
          transcriptSequenceValid = false;
          break;
        }
      }
    } catch (error) {
      if (
        error instanceof SessionError &&
        error.code === "transcript_corrupt"
      ) {
        transcriptError = error.message;
      } else {
        throw error;
      }
    }

    let activeContextPresent = false;
    let activeContextValid = false;
    let activeContextError: string | undefined;
    try {
      const value = await readJsonFile(io, io.activeContextJson(sessionId), {
        missing: "null",
        corruptCode: "session_corrupt",
        label: "active-context.json",
      });
      if (value !== null) {
        activeContextPresent = true;
        if (
          isRecord(value) &&
          value.formatVersion === 1 &&
          isRecord(value.snapshot)
        ) {
          parseActiveContextSnapshot(value.snapshot);
          activeContextValid = true;
        } else {
          activeContextError = "active-context.json has an invalid shape";
        }
      }
    } catch (error) {
      if (error instanceof SessionError) {
        activeContextPresent = true;
        activeContextError = error.message;
      } else {
        throw error;
      }
    }

    const checkpointFiles: CheckpointFileInspection[] = [];
    const checkpointNames = await readdirOrEmpty(
      io,
      io.checkpointsDir(sessionId)
    );
    for (const name of checkpointNames) {
      const parsedName = parseCheckpointFileName(name);
      if (parsedName === null) {
        continue;
      }
      const fileVersion = parsedName.version;
      const file: CheckpointFileInspection = {
        file: name,
        valid: false,
      };
      try {
        const value = await readJsonFile(
          io,
          io.checkpointFile(sessionId, fileVersion, parsedName.id),
          {
            missing: "null",
            corruptCode: "checkpoint_invalid",
            label: `checkpoint ${name}`,
          }
        );
        if (value === null) {
          file.error = "checkpoint file disappeared";
        } else if (
          isRecord(value) &&
          value.formatVersion === 1 &&
          isRecord(value.checkpoint)
        ) {
          const raw = value.checkpoint;
          if (typeof raw.id === "string" && raw.id !== parsedName.id) {
            file.error = "checkpoint id does not match its file name";
          } else if (
            isNonNegativeInteger(raw.createdAt) &&
            typeof raw.id === "string"
          ) {
            file.valid = true;
            file.version = fileVersion;
            file.id = raw.id;
            file.createdAt = raw.createdAt;
          } else {
            file.error = "checkpoint metadata is invalid";
          }
        } else {
          file.error = "checkpoint file has an invalid shape";
        }
      } catch (error) {
        if (error instanceof SessionError) {
          file.error = error.message;
        } else {
          throw error;
        }
      }
      checkpointFiles.push(file);
    }

    return {
      directoryExists: true,
      sessionJsonPresent,
      sessionJsonValid,
      ...(sessionJsonVersion === undefined ? {} : { sessionJsonVersion }),
      ...(sessionJsonError === undefined ? {} : { sessionJsonError }),
      transcriptTrailingPartial,
      transcriptSequenceValid,
      ...(transcriptError === undefined ? {} : { transcriptError }),
      activeContextPresent,
      activeContextValid,
      ...(activeContextError === undefined ? {} : { activeContextError }),
      checkpointFiles,
      artifacts: await listSessionArtifacts(io, sessionId),
    };
  };

  return {
    async init() {
      try {
        await io.fileOps.mkdir(io.sessionsDir, { recursive: true });
      } catch (error) {
        throw new SessionError(
          "storage_unavailable",
          "failed to initialize file session storage",
          { cause: error }
        );
      }
      initialized = true;
      closed = false;
    },

    async close() {
      closed = true;
      initialized = false;
      cache.clear();
      sessionLocks.clear();
      globalLocks.clear();
    },

    async read(fn) {
      assertReady();
      return fn(createStores());
    },

    async writeGlobal(fn) {
      assertReady();
      return withLock(globalLocks, "__global__", () =>
        fn(createStores())
      );
    },

    async transaction(sessionId, fn) {
      assertReady();
      return withLock(sessionLocks, sessionId, () =>
        fn(createStores(sessionId))
      );
    },

    async inspect(sessionId) {
      assertReady();
      return inspect(sessionId);
    },
  };
}

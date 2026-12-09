import { SessionError, invalidInput } from "@ludensagent/core/session/errors.ts";
import { withLock } from "@ludensagent/core/session/locks.ts";
import { validateMessageBatch } from "@ludensagent/core/session/message-validation.ts";
import type {
  ActiveContextStore,
  CheckpointStore,
  SessionInspection,
  SessionStorage,
  SessionStore,
  SessionStores,
  TranscriptStore,
} from "@ludensagent/core/session/storage.ts";
import { isActiveRunStatus } from "@ludensagent/core/session/storage.ts";
import { createTranscriptRecords } from "@ludensagent/core/session/transcript-index.ts";
import {
  clone,
  requireBoundSession,
  sortExecutions,
  sortRuns,
  sortTurns,
  summarizeCheckpoint,
} from "@ludensagent/core/session/store-utils.ts";
import {
  entriesInRange,
  normalizeSearchLimit,
  normalizeTranscriptRange,
  pendingAfter,
  searchTranscriptEntries,
} from "@ludensagent/core/session/transcript-utils.ts";
import type {
  ActiveContextSnapshot,
  CheckpointId,
  ContextCheckpoint,
  ExecutionRef,
  ExternalExecutionId,
  MindRun,
  MindSession,
  MindTurn,
  RunId,
  SessionId,
  TranscriptAppendResult,
  TranscriptDerivedState,
  TranscriptEntry,
  TurnId,
} from "@ludensagent/core/session/types.ts";

interface InMemoryState {
  sessions: Map<SessionId, MindSession>;
  turns: Map<TurnId, MindTurn>;
  runs: Map<RunId, MindRun>;
  historyRevision: number;
  historyRevisions: Map<SessionId, number>;
  executions: Map<ExternalExecutionId, ExecutionRef>;
  transcripts: Map<SessionId, ReturnType<typeof createTranscriptRecords>>;
  activeContexts: Map<SessionId, ActiveContextSnapshot>;
  checkpoints: Map<SessionId, Map<CheckpointId, ContextCheckpoint>>;
}

function createState(): InMemoryState {
  return {
    sessions: new Map(),
    turns: new Map(),
    runs: new Map(),
    historyRevision: 0,
    historyRevisions: new Map(),
    executions: new Map(),
    transcripts: new Map(),
    activeContexts: new Map(),
    checkpoints: new Map(),
  };
}

function createInMemorySessionStore(
  state: InMemoryState,
  boundSessionId?: SessionId
): SessionStore {
  const writeHistory = <T extends MindTurn | MindRun>(records: Map<string, T>, record: T) => {
    const previous = records.get(record.id);
    records.set(record.id, clone(record));
    const revision = ++state.historyRevision;
    state.historyRevisions.set(record.sessionId, revision);
    if (previous && previous.sessionId !== record.sessionId) {
      state.historyRevisions.set(previous.sessionId, revision);
    }
  };
  return {
    async insert(session) {
      if (state.sessions.has(session.id)) {
        throw new SessionError(
          "session_already_exists",
          `session ${session.id} already exists`
        );
      }
      state.sessions.set(session.id, clone(session));
    },

    async get(sessionId) {
      const session = state.sessions.get(sessionId);
      return session ? clone(session) : null;
    },

    async findByWorldSession(worldSessionId) {
      for (const session of state.sessions.values()) {
        if (session.worldSessionId === worldSessionId) {
          return clone(session);
        }
      }
      return null;
    },

    async update(session) {
      if (!state.sessions.has(session.id)) {
        throw new SessionError(
          "session_not_found",
          `session ${session.id} does not exist`
        );
      }
      state.sessions.set(session.id, clone(session));
    },

    async insertTurn(turn) {
      if (state.turns.has(turn.id)) {
        throw invalidInput(`turn ${turn.id} already exists`);
      }
      writeHistory(state.turns, turn);
    },

    async getTurn(turnId) {
      const sessionId = requireBoundSession(boundSessionId);
      const turn = state.turns.get(turnId);
      if (!turn || turn.sessionId !== sessionId) {
        return null;
      }
      return clone(turn);
    },

    async listTurns(sessionId) {
      return sortTurns(
        [...state.turns.values()]
          .filter((turn) => turn.sessionId === sessionId)
          .map(clone)
      );
    },

    async updateTurn(turn) {
      if (!state.turns.has(turn.id)) {
        throw invalidInput(`turn ${turn.id} does not exist`);
      }
      writeHistory(state.turns, turn);
    },

    async insertRun(run) {
      if (state.runs.has(run.id)) {
        throw invalidInput(`run ${run.id} already exists`);
      }
      writeHistory(state.runs, run);
    },

    async getRun(runId) {
      const sessionId = requireBoundSession(boundSessionId);
      const run = state.runs.get(runId);
      if (!run || run.sessionId !== sessionId) {
        return null;
      }
      return clone(run);
    },

    async listRuns(sessionId) {
      return sortRuns(
        [...state.runs.values()]
          .filter((run) => run.sessionId === sessionId)
          .map(clone)
      );
    },

    async runHistoryRevision(sessionId) {
      return String(state.historyRevisions.get(sessionId) ?? 0);
    },

    async findActiveRun(sessionId) {
      const runs = sortRuns(
        [...state.runs.values()]
          .filter((run) => run.sessionId === sessionId)
          .map(clone)
      );
      return runs.find((run) => isActiveRunStatus(run.status)) ?? null;
    },

    async updateRun(run) {
      if (!state.runs.has(run.id)) {
        throw invalidInput(`run ${run.id} does not exist`);
      }
      writeHistory(state.runs, run);
    },

    async upsertExecution(ref) {
      state.executions.set(ref.externalExecutionId, clone(ref));
    },

    async getExecution(externalExecutionId) {
      const sessionId = requireBoundSession(boundSessionId);
      const ref = state.executions.get(externalExecutionId);
      if (!ref || ref.sessionId !== sessionId) {
        return null;
      }
      return clone(ref);
    },

    async listExecutions(sessionId) {
      return sortExecutions(
        [...state.executions.values()]
          .filter((ref) => ref.sessionId === sessionId)
          .map(clone)
      );
    },

    async listOpenExecutions(sessionId) {
      return sortExecutions(
        [...state.executions.values()]
          .filter(
            (ref) =>
              ref.sessionId === sessionId && ref.status === "running"
          )
          .map(clone)
      );
    },
  };
}

function deriveTranscriptState(
  sessionId: SessionId,
  entries: TranscriptEntry[],
  trailingPartial: boolean
): TranscriptDerivedState {
  if (entries.length === 0) {
    return {
      lastSequence: 0,
      pendingToolCalls: [],
      knownToolCallIds: [],
      messageIds: [],
      trailingPartial,
    };
  }

  let expectedSequence = 1;
  for (const entry of entries) {
    if (entry.sequence !== expectedSequence) {
      throw new SessionError(
        "transcript_corrupt",
        `transcript sequence ${entry.sequence} does not match expected ${expectedSequence}`
      );
    }
    expectedSequence += 1;
  }

  let validated;
  try {
    validated = validateMessageBatch(
      entries.map((entry) => entry.message),
      {
        sessionId,
        seenMessageIds: new Set(),
        pendingToolCalls: new Set(),
        knownToolCallIds: new Set(),
      }
    );
  } catch (error) {
    if (error instanceof SessionError) {
      throw new SessionError("transcript_corrupt", error.message, {
        cause: error,
      });
    }
    throw error;
  }

  return {
    lastSequence: entries.length === 0 ? 0 : entries[entries.length - 1].sequence,
    pendingToolCalls: pendingAfter(
      validated.addedToolCallIds,
      validated.resolvedToolCallIds
    ),
    knownToolCallIds: validated.addedToolCallIds,
    messageIds: validated.messageIds,
    trailingPartial,
  };
}

function createInMemoryTranscriptStore(state: InMemoryState): TranscriptStore {
  const recordsFor = (sessionId: SessionId) =>
    state.transcripts.get(sessionId) ?? createTranscriptRecords();

  return {
    async append(sessionId, messages, appendedAt) {
      if (messages.length === 0) {
        throw new SessionError(
          "invalid_message",
          "messages must be a non-empty array"
        );
      }
      const records = recordsFor(sessionId);
      const firstSequence = records.entries.length + 1;
      const appended: TranscriptEntry[] = messages.map((message, index) => ({
        sequence: firstSequence + index,
        message: clone(message),
        appendedAt,
      }));
      appended.forEach((entry) => records.entries.push(entry));
      state.transcripts.set(sessionId, records);
      const lastSequence = appended[appended.length - 1].sequence;
      return {
        firstSequence,
        lastSequence,
        version: lastSequence,
      } satisfies TranscriptAppendResult;
    },

    async read(sessionId, range) {
      const normalized = normalizeTranscriptRange(range);
      const { entries } = recordsFor(sessionId);
      return entriesInRange(entries, normalized).map(clone);
    },

    async lastSequence(sessionId) {
      return recordsFor(sessionId).entries.length;
    },

    async lookup(sessionId) {
      return { ...recordsFor(sessionId).lookup };
    },

    async search(sessionId, query, limit) {
      const normalizedLimit = normalizeSearchLimit(limit);
      const normalizedQuery = query.trim();
      if (normalizedQuery.length === 0) {
        return [];
      }
      return searchTranscriptEntries(recordsFor(sessionId).entries, normalizedQuery, normalizedLimit);
    },

    async loadDerivedState(sessionId) {
      return deriveTranscriptState(sessionId, recordsFor(sessionId).entries, false);
    },
  };
}

function createInMemoryActiveContextStore(
  state: InMemoryState
): ActiveContextStore {
  return {
    async load(sessionId) {
      const snapshot = state.activeContexts.get(sessionId);
      return snapshot ? clone(snapshot) : null;
    },

    async save(snapshot) {
      state.activeContexts.set(snapshot.sessionId, clone(snapshot));
    },
  };
}

function createInMemoryCheckpointStore(state: InMemoryState): CheckpointStore {
  const mapFor = (sessionId: SessionId): Map<CheckpointId, ContextCheckpoint> => {
    let map = state.checkpoints.get(sessionId);
    if (!map) {
      map = new Map();
      state.checkpoints.set(sessionId, map);
    }
    return map;
  };

  return {
    async insert(checkpoint) {
      const map = mapFor(checkpoint.sessionId);
      if (map.has(checkpoint.id)) {
        throw new SessionError(
          "checkpoint_invalid",
          `checkpoint ${checkpoint.id} already exists`
        );
      }
      map.set(checkpoint.id, clone(checkpoint));
    },

    async get(sessionId, checkpointId) {
      const checkpoint = state.checkpoints.get(sessionId)?.get(checkpointId);
      return checkpoint ? clone(checkpoint) : null;
    },

    async list(sessionId) {
      const map = state.checkpoints.get(sessionId);
      if (!map) {
        return [];
      }
      return [...map.values()]
        .map(summarizeCheckpoint)
        .sort(
          (a, b) =>
            a.version - b.version || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
        );
    },

    async latest(sessionId) {
      const map = state.checkpoints.get(sessionId);
      if (!map) {
        return null;
      }
      let latest: ContextCheckpoint | null = null;
      for (const checkpoint of map.values()) {
        if (
          latest === null ||
          checkpoint.snapshot.version > latest.snapshot.version ||
          (checkpoint.snapshot.version === latest.snapshot.version &&
            checkpoint.createdAt >= latest.createdAt)
        ) {
          latest = checkpoint;
        }
      }
      return latest ? clone(latest) : null;
    },

    async maxVersion(sessionId) {
      const map = state.checkpoints.get(sessionId);
      if (!map) {
        return 0;
      }
      return [...map.values()].reduce(
        (max, checkpoint) =>
          Math.max(max, checkpoint.snapshot.version),
        0
      );
    },
  };
}

function createStores(
  state: InMemoryState,
  boundSessionId?: SessionId
): SessionStores {
  return {
    sessions: createInMemorySessionStore(state, boundSessionId),
    transcript: createInMemoryTranscriptStore(state),
    activeContext: createInMemoryActiveContextStore(state),
    checkpoints: createInMemoryCheckpointStore(state),
  };
}

export function createInMemorySessionStorage(): SessionStorage {
  const state = createState();
  const sessionLocks = new Map<string, Promise<void>>();
  const globalLocks = new Map<string, Promise<void>>();
  let initialized = false;
  let closed = false;

  const assertReady = (): void => {
    if (!initialized || closed) {
      throw new SessionError(
        "storage_unavailable",
        "in-memory session storage is not initialized"
      );
    }
  };

  return {
    async init() {
      initialized = true;
      closed = false;
    },

    async close() {
      closed = true;
      initialized = false;
      sessionLocks.clear();
      state.sessions.clear();
      state.turns.clear();
      state.runs.clear();
      state.historyRevisions.clear();
      state.executions.clear();
      state.transcripts.clear();
      state.activeContexts.clear();
      state.checkpoints.clear();
    },

    async read(fn) {
      assertReady();
      return fn(createStores(state));
    },

    async writeGlobal(fn) {
      assertReady();
      return withLock(globalLocks, "__global__", () =>
        fn(createStores(state))
      );
    },

    async transaction(sessionId, fn) {
      assertReady();
      return withLock(sessionLocks, sessionId, () =>
        fn(createStores(state, sessionId))
      );
    },

    async inspect(sessionId): Promise<SessionInspection> {
      assertReady();
      const session = state.sessions.get(sessionId);
      const activeContext = state.activeContexts.get(sessionId);
      const checkpoints = state.checkpoints.get(sessionId);
      return {
        directoryExists: session !== undefined,
        sessionJsonPresent: session !== undefined,
        sessionJsonValid: session !== undefined,
        ...(session === undefined ? {} : { sessionJsonVersion: 1 }),
        transcriptTrailingPartial: false,
        transcriptSequenceValid: true,
        activeContextPresent: activeContext !== undefined,
        activeContextValid: activeContext !== undefined,
        checkpointFiles: checkpoints
          ? [...checkpoints.values()].map((checkpoint) => ({
              file: `${checkpoint.snapshot.version}-${checkpoint.id}`,
              valid: true,
              version: checkpoint.snapshot.version,
              id: checkpoint.id,
              createdAt: checkpoint.createdAt,
            }))
          : [],
        artifacts: [],
      };
    },
  };
}

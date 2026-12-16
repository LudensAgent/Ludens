import { randomUUID } from "node:crypto";

import {
  isNonEmptyString,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { parseActiveContextSnapshot } from "@ludensagent/core/session/active-context-store.ts";
import type { RestoreRepair } from "@ludensagent/core/session/checkpoint-manager.ts";
import { readTranscriptLookup } from "@ludensagent/core/session/transcript-index.ts";
import {
  commitCheckpoint,
  latestValidCheckpoint,
  nextActiveContextVersion,
  validateActiveContextSnapshot,
} from "@ludensagent/core/session/checkpoint-manager.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import { validateMessageBatch } from "@ludensagent/core/session/message-validation.ts";
import { assertSafePathSegment, assertWorldSessionId } from "@ludensagent/core/session/session-io.ts";
import {
  validateExecutionRef,
  validateFailureInfo,
  validateMindTrigger,
  validateReasoningMode,
  validateRunCounterDelta,
} from "@ludensagent/core/session/session-validation.ts";
import type { SessionStorage, SessionStores } from "@ludensagent/core/session/storage.ts";
import { clone } from "@ludensagent/core/session/store-utils.ts";
import {
  isActiveRunStatus,
  isActiveTurnStatus,
  isTerminalStatus,
} from "@ludensagent/core/session/storage.ts";
import type {
  ActiveContextSnapshot,
  CheckpointDraft,
  CheckpointId,
  CheckpointSummary,
  ContextCheckpoint,
  ExecutionRef,
  FailureInfo,
  MessageId,
  MindMessage,
  MindRun,
  MindSession,
  MindTrigger,
  MindTurn,
  ReasoningMode,
  RestoreReport,
  RestoreResult,
  RunCounterDelta,
  RunId,
  RunStatus,
  SessionDiagnosis,
  SessionId,
  ToolCallId,
  TranscriptAppendResult,
  TranscriptEntry,
  TranscriptRange,
  TranscriptSearchResult,
  TurnId,
  TurnStatus,
} from "@ludensagent/core/session/types.ts";

export type IdPrefix = "ses" | "turn" | "run" | "ckpt" | "msg";

export interface SessionManagerDeps {
  storage: SessionStorage;
  clock?: () => number;
  generateId?: (prefix: IdPrefix) => string;
}

export interface SessionManager {
  create(
    worldSessionId: string,
    gameAdapterId?: string
  ): Promise<MindSession>;

  get(sessionId: SessionId): Promise<MindSession | null>;
  getByWorldSession(worldSessionId: string): Promise<MindSession | null>;

  restore(sessionId: SessionId): Promise<RestoreResult>;
  suspend(sessionId: SessionId): Promise<void>;
  close(sessionId: SessionId): Promise<void>;

  appendMessages(
    sessionId: SessionId,
    messages: MindMessage[]
  ): Promise<TranscriptAppendResult>;

  getTranscript(
    sessionId: SessionId,
    range?: TranscriptRange
  ): Promise<MindMessage[]>;

  /** Read-only transcript access that preserves the real sequence numbers. */
  getTranscriptEntries(
    sessionId: SessionId,
    range?: TranscriptRange
  ): Promise<TranscriptEntry[]>;

  searchTranscript(
    sessionId: SessionId,
    query: string,
    limit?: number
  ): Promise<TranscriptSearchResult[]>;

  getActiveContext(sessionId: SessionId): Promise<ActiveContextSnapshot>;

  saveActiveContext(
    sessionId: SessionId,
    snapshot: ActiveContextSnapshot,
    expectedVersion?: number
  ): Promise<ActiveContextSnapshot>;

  saveCheckpoint(
    sessionId: SessionId,
    draft: CheckpointDraft,
    expectedVersion?: number
  ): Promise<ContextCheckpoint>;

  getCheckpoint(
    sessionId: SessionId,
    checkpointId: CheckpointId
  ): Promise<ContextCheckpoint | null>;

  listCheckpoints(sessionId: SessionId): Promise<CheckpointSummary[]>;

  createTurn(sessionId: SessionId, trigger: MindTrigger): Promise<MindTurn>;

  /** Read-only Turn facts in creation order. */
  listTurns(sessionId: SessionId): Promise<MindTurn[]>;

  /** Read-only Turn fact used by composition-level reconciliation. */
  getTurn(
    sessionId: SessionId,
    turnId: TurnId
  ): Promise<MindTurn | null>;

  updateTurnStatus(
    sessionId: SessionId,
    turnId: TurnId,
    status: TurnStatus,
    failure?: FailureInfo
  ): Promise<MindTurn>;

  createRun(
    sessionId: SessionId,
    turnId: TurnId,
    reasoningMode: ReasoningMode,
    modeDecisionSource?: MindRun["modeDecisionSource"]
  ): Promise<MindRun>;

  /** Read-only Run facts in creation order. */
  listRuns(sessionId: SessionId): Promise<MindRun[]>;

  /** Read-only Run fact used by composition-level reconciliation. */
  getRun(sessionId: SessionId, runId: RunId): Promise<MindRun | null>;

  /** Read-only lookup of the Run belonging to a Turn, if one was accepted. */
  findRunByTurn(
    sessionId: SessionId,
    turnId: TurnId
  ): Promise<MindRun | null>;

  /**
   * Read-only lookup of a Turn whose game-event trigger references this event.
   * Delivery recovery uses it when a crash left the Turn without a delivery
   * record; it never creates or mutates a Turn.
   */
  findTurnByEvent(
    sessionId: SessionId,
    eventId: string
  ): Promise<MindTurn | null>;

  /**
   * Persists the mode intended for subsequent Runs. It does not create a Turn
   * or Run, does not apply a default, and does not modify an existing Run's
   * recorded mode.
   */
  setReasoningMode(
    sessionId: SessionId,
    mode: ReasoningMode
  ): Promise<MindSession>;

  updateRunStatus(
    sessionId: SessionId,
    runId: RunId,
    status: RunStatus,
    failure?: FailureInfo
  ): Promise<MindRun>;

  incrementRunCounters(
    sessionId: SessionId,
    runId: RunId,
    delta: RunCounterDelta
  ): Promise<MindRun>;

  recordExecutionRef(ref: ExecutionRef): Promise<void>;
  listOpenExecutionRefs(sessionId: SessionId): Promise<ExecutionRef[]>;

  closeUnresolvedToolCalls(
    sessionId: SessionId,
    runId: RunId,
    reason: string
  ): Promise<MindMessage[]>;

  diagnose(sessionId: SessionId): Promise<SessionDiagnosis>;
}

interface LoadedSession {
  session: MindSession;
  pendingToolCalls: Set<ToolCallId>;
  knownToolCallIds: Set<ToolCallId>;
  seenMessageIds: Set<MessageId>;
}

const TURN_TRANSITIONS: Record<TurnStatus, ReadonlySet<TurnStatus>> = {
  queued: new Set(["running", "interrupted", "failed"]),
  running: new Set(["completed", "interrupted", "failed"]),
  completed: new Set(),
  interrupted: new Set(),
  failed: new Set(),
};

const RUN_TRANSITIONS: Record<RunStatus, ReadonlySet<RunStatus>> = {
  queued: new Set(["running", "interrupted", "failed"]),
  running: new Set([
    "waiting_tool",
    "waiting_external",
    "completed",
    "interrupted",
    "failed",
  ]),
  waiting_tool: new Set(["running", "interrupted", "failed"]),
  waiting_external: new Set([
    "running",
    "completed",
    "interrupted",
    "failed",
  ]),
  completed: new Set(),
  interrupted: new Set(),
  failed: new Set(),
};

const SEVERITY_RANK: Record<SessionDiagnosis["issues"][number]["severity"], number> = {
  error: 0,
  warning: 1,
  info: 2,
};

function emptySnapshot(sessionId: SessionId): ActiveContextSnapshot {
  return {
    sessionId,
    version: 0,
    transcriptAnchor: 0,
    items: [],
    documentRefs: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

function assertTurnTransition(current: TurnStatus, next: TurnStatus): void {
  if (isTerminalStatus(current)) {
    throw new SessionError(
      "invalid_transition",
      `turn is already ${current}`
    );
  }
  if (!TURN_TRANSITIONS[current].has(next)) {
    throw new SessionError(
      "invalid_transition",
      `cannot transition turn from ${current} to ${next}`
    );
  }
}

function assertRunTransition(current: RunStatus, next: RunStatus): void {
  if (isTerminalStatus(current)) {
    throw new SessionError(
      "invalid_transition",
      `run is already ${current}`
    );
  }
  if (!RUN_TRANSITIONS[current].has(next)) {
    throw new SessionError(
      "invalid_transition",
      `cannot transition run from ${current} to ${next}`
    );
  }
}

function assertFailureStatus(
  status: string,
  failure: FailureInfo | undefined
): void {
  if (failure !== undefined && status !== "failed") {
    throw new SessionError(
      "invalid_transition",
      "failure is only valid for failed status"
    );
  }
}

function assertSessionId(sessionId: SessionId): void {
  assertSafePathSegment(sessionId, "sessionId");
}

function applyValidatedBatch(
  loaded: LoadedSession,
  validated: ReturnType<typeof validateMessageBatch>
): void {
  for (const id of validated.messageIds) {
    loaded.seenMessageIds.add(id);
  }
  for (const id of validated.addedToolCallIds) {
    loaded.knownToolCallIds.add(id);
    loaded.pendingToolCalls.add(id);
  }
  for (const id of validated.resolvedToolCallIds) {
    loaded.pendingToolCalls.delete(id);
  }
}

interface ToolCallOwner {
  name: string;
  runId?: RunId;
  turnId?: TurnId;
}

/**
 * Recovers ExecutionRefs that were lost between persisting a running Tool
 * Result and recording the external execution.
 *
 * Only facts already present in the transcript are used. Existing refs are
 * never overwritten; conflicting or incomplete evidence is reported instead.
 */
async function recoverExecutionRefs(
  stores: SessionStores,
  sessionId: SessionId,
  entries: TranscriptEntry[],
  repairs: RestoreRepair[]
) {
  const callOwners = new Map<ToolCallId, ToolCallOwner>();
  for (const entry of entries) {
    if (entry.message.role !== "assistant") {
      continue;
    }
    for (const call of entry.message.toolCalls ?? []) {
      callOwners.set(call.id, {
        name: call.name,
        ...(entry.message.metadata?.runId === undefined
          ? {}
          : { runId: entry.message.metadata.runId }),
        ...(entry.message.metadata?.turnId === undefined
          ? {}
          : { turnId: entry.message.metadata.turnId }),
      });
    }
  }

  let lookup:
    | {
        runsById: Map<RunId, MindRun>;
        turnsById: Map<TurnId, MindTurn>;
        executionsById: Map<ExecutionRef["externalExecutionId"], ExecutionRef>;
      }
    | undefined;
  for (const entry of entries) {
    const message = entry.message;
    if (
      message.role !== "tool" ||
      message.metadata?.toolResultStatus !== "running"
    ) {
      continue;
    }

    const toolCallId = message.toolCallId;
    const externalExecutionId = message.metadata.externalExecutionId;
    const runId = message.metadata.runId;
    const turnId = message.metadata.turnId;

    if (externalExecutionId === undefined) {
      repairs.push({
        code: "execution_ref_missing_evidence",
        message: `running tool result ${message.id} has no externalExecutionId`,
        refs: [message.id],
      });
      continue;
    }
    if (
      toolCallId === undefined ||
      runId === undefined ||
      turnId === undefined
    ) {
      repairs.push({
        code: "execution_ref_missing_correlation",
        message: `running tool result ${message.id} is missing tool call, run, or turn correlation`,
        refs: [message.id],
      });
      continue;
    }

    const owner = callOwners.get(toolCallId);
    if (owner === undefined) {
      repairs.push({
        code: "execution_ref_missing_capability",
        message: `running tool result ${message.id} has no matching assistant tool call`,
        refs: [message.id],
      });
      continue;
    }
    if (
      (owner.runId !== undefined && owner.runId !== runId) ||
      (owner.turnId !== undefined && owner.turnId !== turnId)
    ) {
      repairs.push({
        code: "execution_ref_invalid_correlation",
        message: `running tool result ${message.id} disagrees with its assistant tool call correlation`,
        refs: [message.id, toolCallId],
      });
      continue;
    }

    if (lookup === undefined) {
      const runs = await stores.sessions.listRuns(sessionId);
      const turns = await stores.sessions.listTurns(sessionId);
      const executions = await stores.sessions.listExecutions(sessionId);
      lookup = {
        runsById: new Map(runs.map((run) => [run.id, run])),
        turnsById: new Map(turns.map((turn) => [turn.id, turn])),
        executionsById: new Map(
          executions.map((ref) => [ref.externalExecutionId, ref])
        ),
      };
    }
    const { runsById, turnsById, executionsById } = lookup;
    const run = runsById.get(runId);
    const turn = turnsById.get(turnId);
    if (
      run === undefined ||
      turn === undefined ||
      run.sessionId !== sessionId ||
      turn.sessionId !== sessionId ||
      run.turnId !== turnId
    ) {
      repairs.push({
        code: "execution_ref_invalid_correlation",
        message: `running tool result ${message.id} references a missing or foreign run/turn`,
        refs: [message.id, runId, turnId],
      });
      continue;
    }

    const capability = owner.name;
    const existing = executionsById.get(externalExecutionId);
    if (existing !== undefined) {
      if (
        existing.sessionId !== sessionId ||
        existing.turnId !== turnId ||
        existing.runId !== runId ||
        existing.toolCallId !== toolCallId ||
        existing.capability !== capability
      ) {
        repairs.push({
          code: "execution_ref_conflict",
          message: `execution ${externalExecutionId} is bound to different facts`,
          refs: [externalExecutionId, message.id],
        });
      }
      continue;
    }

    const ref: ExecutionRef = {
      externalExecutionId,
      sessionId,
      turnId,
      runId,
      toolCallId,
      capability,
      status: "running",
      startedAt: message.createdAt,
      updatedAt: message.createdAt,
    };
    await stores.sessions.upsertExecution(ref);
    executionsById.set(ref.externalExecutionId, ref);
    repairs.push({
      code: "execution_ref_recovered",
      message: `execution ${externalExecutionId} was recovered from a running tool result`,
      refs: [externalExecutionId, message.id],
    });
  }
  return lookup;
}

export function createSessionManager(
  deps: SessionManagerDeps
): SessionManager {
  const storage = deps.storage;
  const clock = deps.clock ?? (() => Date.now());
  const generateId =
    deps.generateId ??
    ((prefix: IdPrefix) => `${prefix}_${randomUUID()}`);

  const loadedSessions = new Map<SessionId, LoadedSession>();

  const withSessionTransaction = async <T>(
    sessionId: SessionId,
    fn: (stores: SessionStores) => Promise<T>
  ): Promise<T> => {
    try {
      return await storage.transaction(sessionId, fn);
    } catch (error) {
      if (
        error instanceof SessionError &&
        (error.code === "storage_unavailable" ||
          error.code === "session_corrupt" ||
          error.code === "transcript_corrupt")
      ) {
        loadedSessions.delete(sessionId);
      }
      throw error;
    }
  };

  const requireLoaded = (sessionId: SessionId): LoadedSession => {
    const loaded = loadedSessions.get(sessionId);
    if (loaded === undefined) {
      throw new SessionError(
        "session_not_loaded",
        `session ${sessionId} is not loaded; call restore first`
      );
    }
    return loaded;
  };

  const setLoaded = (
    session: MindSession,
    state: {
      pendingToolCalls: Iterable<ToolCallId>;
      knownToolCallIds: Iterable<ToolCallId>;
      seenMessageIds: Iterable<MessageId>;
    }
  ): LoadedSession => {
    const loaded: LoadedSession = {
      session: clone(session),
      pendingToolCalls: new Set(state.pendingToolCalls),
      knownToolCallIds: new Set(state.knownToolCallIds),
      seenMessageIds: new Set(state.seenMessageIds),
    };
    loadedSessions.set(session.id, loaded);
    return loaded;
  };

  const updateLoadedSession = (session: MindSession): void => {
    const loaded = loadedSessions.get(session.id);
    if (loaded !== undefined) {
      loaded.session = clone(session);
    }
  };

  const getSessionOrThrow = async (
    stores: SessionStores,
    sessionId: SessionId
  ): Promise<MindSession> => {
    const session = await stores.sessions.get(sessionId);
    if (session === null) {
      throw new SessionError(
        "session_not_found",
        `session ${sessionId} does not exist`
      );
    }
    return session;
  };

  const assertOpen = (session: MindSession): void => {
    if (session.status === "closed") {
      throw new SessionError(
        "session_closed",
        `session ${session.id} is closed`
      );
    }
  };

  const assertActive = (session: MindSession): void => {
    assertOpen(session);
    if (session.status !== "active") {
      throw new SessionError(
        "invalid_transition",
        `session ${session.id} is ${session.status}`
      );
    }
  };

  const assertNoActiveRun = async (
    stores: SessionStores,
    sessionId: SessionId
  ): Promise<void> => {
    const activeRun = await stores.sessions.findActiveRun(sessionId);
    if (activeRun !== null) {
      throw new SessionError(
        "session_busy",
        `session ${sessionId} has active run ${activeRun.id}`
      );
    }
  };

  const getTurnOrThrow = async (
    stores: SessionStores,
    turnId: TurnId
  ): Promise<MindTurn> => {
    const turn = await stores.sessions.getTurn(turnId);
    if (turn === null) {
      throw new SessionError(
        "invalid_input",
        `turn ${turnId} does not belong to this session`
      );
    }
    return turn;
  };

  const getRunOrThrow = async (
    stores: SessionStores,
    runId: RunId
  ): Promise<MindRun> => {
    const run = await stores.sessions.getRun(runId);
    if (run === null) {
      throw new SessionError(
        "invalid_input",
        `run ${runId} does not belong to this session`
      );
    }
    return run;
  };

  const create = async (
    worldSessionId: string,
    gameAdapterId?: string
  ): Promise<MindSession> => {
    assertWorldSessionId(worldSessionId);
    if (gameAdapterId !== undefined && !isNonEmptyString(gameAdapterId)) {
      throw new SessionError(
        "invalid_input",
        "gameAdapterId must be a non-empty string"
      );
    }

    const session = await storage.writeGlobal(async (stores) => {
      const existing = await stores.sessions.findByWorldSession(worldSessionId);
      if (existing !== null) {
        throw new SessionError(
          "session_already_exists",
          `world session ${worldSessionId} already has a mind session`
        );
      }
      const id = generateId("ses");
      assertSafePathSegment(id, "sessionId");
      const now = clock();
      const created: MindSession = {
        id,
        worldSessionId,
        status: "active",
        transcriptVersion: 0,
        activeContextVersion: 0,
        createdAt: now,
        updatedAt: now,
        ...(gameAdapterId === undefined ? {} : { gameAdapterId }),
      };
      await stores.sessions.insert(created);
      return created;
    });

    setLoaded(session, {
      pendingToolCalls: [],
      knownToolCallIds: [],
      seenMessageIds: [],
    });
    return clone(session);
  };

  const get = async (sessionId: SessionId): Promise<MindSession | null> => {
    assertSessionId(sessionId);
    return storage.read(async (stores) => stores.sessions.get(sessionId));
  };

  const getByWorldSession = async (
    worldSessionId: string
  ): Promise<MindSession | null> => {
    assertWorldSessionId(worldSessionId);
    return storage.read(async (stores) =>
      stores.sessions.findByWorldSession(worldSessionId)
    );
  };

  const buildRestoreReport = (
    session: MindSession,
    restoredAt: number,
    repairs: RestoreRepair[],
    interruptedRunIds: RunId[],
    interruptedTurnIds: TurnId[],
    openRefs: ExecutionRef[],
    usedCheckpointId?: CheckpointId
  ): RestoreReport => ({
    sessionId: session.id,
    restoredAt,
    transcriptVersion: session.transcriptVersion,
    activeContextVersion: session.activeContextVersion,
    repairs,
    interruptedRunIds,
    interruptedTurnIds,
    openExternalExecutionIds: openRefs.map(
      (ref) => ref.externalExecutionId
    ),
    ...(usedCheckpointId === undefined ? {} : { usedCheckpointId }),
  });

  const listTurns = async (sessionId: SessionId): Promise<MindTurn[]> => {
    assertSessionId(sessionId);
    return storage.read((stores) => stores.sessions.listTurns(sessionId));
  };

  const listRuns = async (sessionId: SessionId): Promise<MindRun[]> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    return storage.read((stores) => stores.sessions.listRuns(sessionId));
  };

  const restore = async (sessionId: SessionId): Promise<RestoreResult> => {
    assertSessionId(sessionId);
    const now = clock();

    const loaded = loadedSessions.get(sessionId);
    if (loaded !== undefined && loaded.session.status === "active") {
      const openRefs = await storage.read((stores) =>
        stores.sessions.listOpenExecutions(sessionId)
      );
      return {
        session: clone(loaded.session),
        report: buildRestoreReport(
          loaded.session,
          now,
          [],
          [],
          [],
          openRefs
        ),
      };
    }

    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      if (session.status === "closed") {
        throw new SessionError(
          "session_closed",
          `session ${sessionId} is closed`
        );
      }

      const derived = await stores.transcript.loadDerivedState(sessionId);
      const transcriptEntries = await stores.transcript.read(sessionId);
      const repairs: RestoreRepair[] = [];

      if (derived.trailingPartial) {
        repairs.push({
          code: "trailing_partial_line_ignored",
          message: "transcript ended with an incomplete line",
        });
      }

      if (session.transcriptVersion < derived.lastSequence) {
        session.transcriptVersion = derived.lastSequence;
        repairs.push({
          code: "transcript_version_advanced",
          message: `transcript version advanced to ${derived.lastSequence}`,
        });
      } else if (session.transcriptVersion > derived.lastSequence) {
        throw new SessionError(
          "session_corrupt",
          "transcript version is ahead of the last transcript sequence"
        );
      }

      let activeContextVersion = session.activeContextVersion;
      let usedCheckpointId: CheckpointId | undefined;

      const fallback = async (): Promise<ActiveContextSnapshot> => {
        const result = await latestValidCheckpoint(
          session,
          stores,
          transcriptEntries
        );
        repairs.push(...result.repairs);
        if (result.checkpoint === null) {
          throw new SessionError(
            "session_corrupt",
            "active context is invalid and no valid checkpoint is available"
          );
        }
        const version = await nextActiveContextVersion(
          stores,
          sessionId,
          session.activeContextVersion
        );
        const recovered: ActiveContextSnapshot = {
          ...result.checkpoint.snapshot,
          version,
          createdAt: now,
          updatedAt: now,
        };
        activeContextVersion = version;
        usedCheckpointId = result.checkpoint.id;
        await stores.activeContext.save(recovered);
        repairs.push({
          code: "active_context_restored_from_checkpoint",
          message: `active context restored from checkpoint ${result.checkpoint.id}`,
          refs: [result.checkpoint.id],
        });
        return recovered;
      };

      let snapshot: ActiveContextSnapshot | null;
      try {
        snapshot = await stores.activeContext.load(sessionId);
      } catch (error) {
        if (error instanceof SessionError) {
          repairs.push({
            code: "active_context_corrupt",
            message: error.message,
          });
          snapshot = await fallback();
        } else {
          throw error;
        }
      }

      if (snapshot === null) {
        if (session.activeContextVersion === 0) {
          snapshot = emptySnapshot(sessionId);
        } else {
          snapshot = await fallback();
        }
      } else if (snapshot.sessionId !== sessionId) {
        snapshot = await fallback();
      } else if (snapshot.version === session.activeContextVersion) {
        try {
          await validateActiveContextSnapshot(
            snapshot,
            session,
            transcriptEntries,
            stores.checkpoints
          );
        } catch (error) {
          if (error instanceof SessionError) {
            snapshot = await fallback();
          } else {
            throw error;
          }
        }
      } else if (snapshot.version === session.activeContextVersion + 1) {
        activeContextVersion = snapshot.version;
        repairs.push({
          code: "active_context_version_advanced",
          message: `active context version advanced to ${snapshot.version}`,
        });
        try {
          await validateActiveContextSnapshot(
            snapshot,
            session,
            transcriptEntries,
            stores.checkpoints
          );
        } catch (error) {
          if (error instanceof SessionError) {
            snapshot = await fallback();
          } else {
            throw error;
          }
        }
      } else {
        snapshot = await fallback();
      }

      const lookup = await recoverExecutionRefs(
        stores,
        sessionId,
        transcriptEntries,
        repairs
      );

      const interruptedRunIds: RunId[] = [];
      const interruptedTurnIds: TurnId[] = [];
      const runs =
        lookup?.runsById.values() ?? (await stores.sessions.listRuns(sessionId));
      for (const run of runs) {
        if (!isActiveRunStatus(run.status)) {
          continue;
        }
        await stores.sessions.updateRun({
          ...run,
          status: "interrupted",
          finishedAt: now,
        });
        interruptedRunIds.push(run.id);
        repairs.push({
          code: "run_interrupted",
          message: `run ${run.id} was interrupted during restore`,
          refs: [run.id],
        });

        const turn =
          lookup === undefined
            ? await stores.sessions.getTurn(run.turnId)
            : (lookup.turnsById.get(run.turnId) ?? null);
        if (turn === null) {
          repairs.push({
            code: "orphan_run",
            message: `run ${run.id} references a missing turn`,
            refs: [run.id],
          });
          continue;
        }
        if (!isTerminalStatus(turn.status)) {
          const interruptedTurn: MindTurn = {
            ...turn,
            status: "interrupted",
            completedAt: now,
          };
          await stores.sessions.updateTurn(interruptedTurn);
          lookup?.turnsById.set(turn.id, interruptedTurn);
          interruptedTurnIds.push(turn.id);
          repairs.push({
            code: "turn_interrupted",
            message: `turn ${turn.id} was interrupted during restore`,
            refs: [turn.id],
          });
        }
      }

      if (session.status === "suspended") {
        session.status = "active";
        repairs.push({
          code: "session_activated",
          message: "suspended session activated",
        });
      }

      session.activeContextVersion = activeContextVersion;
      if (
        repairs.length > 0 ||
        interruptedRunIds.length > 0 ||
        interruptedTurnIds.length > 0
      ) {
        session.updatedAt = now;
        await stores.sessions.update(session);
      }

      const openRefs = await stores.sessions.listOpenExecutions(sessionId);

      setLoaded(session, {
        pendingToolCalls: derived.pendingToolCalls,
        knownToolCallIds: derived.knownToolCallIds,
        seenMessageIds: derived.messageIds,
      });

      return {
        session: clone(session),
        report: buildRestoreReport(
          session,
          now,
          repairs,
          interruptedRunIds,
          interruptedTurnIds,
          openRefs,
          usedCheckpointId
        ),
      };
    });
  };

  const suspend = async (sessionId: SessionId): Promise<void> => {
    assertSessionId(sessionId);
    if (!loadedSessions.has(sessionId)) {
      const session = await storage.read((stores) =>
        stores.sessions.get(sessionId)
      );
      if (session === null) {
        throw new SessionError(
          "session_not_found",
          `session ${sessionId} does not exist`
        );
      }
      throw new SessionError(
        "session_not_loaded",
        `session ${sessionId} is not loaded; call restore first`
      );
    }
    await withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      if (session.status === "closed") {
        throw new SessionError(
          "session_closed",
          `session ${sessionId} is closed`
        );
      }
      if (session.status === "suspended") {
        return;
      }
      await assertNoActiveRun(stores, sessionId);
      session.status = "suspended";
      session.updatedAt = clock();
      await stores.sessions.update(session);
      updateLoadedSession(session);
    });
  };

  const close = async (sessionId: SessionId): Promise<void> => {
    assertSessionId(sessionId);
    const loaded = loadedSessions.get(sessionId);
    if (loaded === undefined) {
      const session = await storage.read((stores) =>
        stores.sessions.get(sessionId)
      );
      if (session === null) {
        throw new SessionError(
          "session_not_found",
          `session ${sessionId} does not exist`
        );
      }
      if (session.status === "closed") {
        return;
      }
      throw new SessionError(
        "session_not_loaded",
        `session ${sessionId} is not loaded; call restore first`
      );
    }

    await withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      if (session.status === "closed") {
        loadedSessions.delete(sessionId);
        return;
      }
      await assertNoActiveRun(stores, sessionId);
      const now = clock();
      session.status = "closed";
      session.closedAt = now;
      session.updatedAt = now;
      await stores.sessions.update(session);
      loadedSessions.delete(sessionId);
    });
  };

  const appendMessages = async (
    sessionId: SessionId,
    messages: MindMessage[]
  ): Promise<TranscriptAppendResult> => {
    assertSessionId(sessionId);
    const loaded = requireLoaded(sessionId);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      const validated = validateMessageBatch(messages, {
        sessionId,
        seenMessageIds: loaded.seenMessageIds,
        pendingToolCalls: loaded.pendingToolCalls,
        knownToolCallIds: loaded.knownToolCallIds,
      });
      const now = clock();
      const result = await stores.transcript.append(
        sessionId,
        validated.messages,
        now
      );
      session.transcriptVersion = result.version;
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      applyValidatedBatch(loaded, validated);
      return result;
    });
  };

  const getTranscriptEntries = async (
    sessionId: SessionId,
    range?: TranscriptRange
  ): Promise<TranscriptEntry[]> => {
    assertSessionId(sessionId);
    return storage.read((stores) =>
      stores.transcript.read(sessionId, range)
    );
  };

  const getTranscript = async (
    sessionId: SessionId,
    range?: TranscriptRange
  ): Promise<MindMessage[]> => {
    const entries = await getTranscriptEntries(sessionId, range);
    return entries.map((entry) => entry.message);
  };

  const searchTranscript = async (
    sessionId: SessionId,
    query: string,
    limit?: number
  ): Promise<TranscriptSearchResult[]> => {
    assertSessionId(sessionId);
    if (typeof query !== "string") {
      throw new SessionError("invalid_input", "query must be a string");
    }
    return storage.read((stores) =>
      stores.transcript.search(sessionId, query, limit)
    );
  };

  const getActiveContext = async (
    sessionId: SessionId
  ): Promise<ActiveContextSnapshot> => {
    assertSessionId(sessionId);
    return storage.read(async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      const snapshot = await stores.activeContext.load(sessionId);
      if (snapshot === null) {
        if (session.activeContextVersion !== 0) {
          throw new SessionError(
            "session_corrupt",
            "active context is missing"
          );
        }
        return emptySnapshot(sessionId);
      }
      if (snapshot.sessionId !== sessionId) {
        throw new SessionError(
          "session_corrupt",
          "active context belongs to a different session"
        );
      }
      if (snapshot.version !== session.activeContextVersion) {
        throw new SessionError(
          "session_corrupt",
          "active context version does not match the session"
        );
      }
      return snapshot;
    });
  };

  const saveActiveContext = async (
    sessionId: SessionId,
    snapshot: ActiveContextSnapshot,
    expectedVersion?: number
  ): Promise<ActiveContextSnapshot> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      const current = await stores.activeContext.load(sessionId);
      const currentVersion = current?.version ?? 0;
      if (currentVersion !== session.activeContextVersion) {
        throw new SessionError(
          "session_corrupt",
          "active context version does not match the session"
        );
      }
      if (
        expectedVersion !== undefined &&
        expectedVersion !== currentVersion
      ) {
        throw new SessionError(
          "version_conflict",
          `expected active context version ${expectedVersion}, found ${currentVersion}`
        );
      }

      if (snapshot.sessionId !== sessionId) {
        throw new SessionError(
          "invalid_input",
          "snapshot.sessionId does not match the session"
        );
      }

      const version = await nextActiveContextVersion(
        stores,
        sessionId,
        currentVersion
      );
      const now = clock();
      let parsed: ActiveContextSnapshot;
      try {
        parsed = parseActiveContextSnapshot({
          ...snapshot,
          sessionId,
          version,
          updatedAt: now,
          createdAt: now,
        });
      } catch (error) {
        if (error instanceof SessionError) {
          throw new SessionError("invalid_message", error.message, {
            cause: error,
          });
        }
        throw error;
      }

      const transcript = await readTranscriptLookup(stores.transcript, sessionId);
      await validateActiveContextSnapshot(
        parsed,
        session,
        transcript,
        stores.checkpoints
      );

      await stores.activeContext.save(parsed);
      session.activeContextVersion = version;
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      return parsed;
    });
  };

  const saveCheckpoint = async (
    sessionId: SessionId,
    draft: CheckpointDraft,
    expectedVersion?: number
  ): Promise<ContextCheckpoint> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      const transcript = await readTranscriptLookup(stores.transcript, sessionId);
      const checkpoint = await commitCheckpoint(
        session,
        draft,
        stores,
        transcript,
        {
          expectedVersion,
          clock,
          generateId: (prefix) => generateId(prefix),
        }
      );
      updateLoadedSession({
        ...session,
        activeContextVersion: checkpoint.snapshot.version,
        updatedAt: checkpoint.createdAt,
      });
      return checkpoint;
    });
  };

  const getCheckpoint = async (
    sessionId: SessionId,
    checkpointId: CheckpointId
  ): Promise<ContextCheckpoint | null> => {
    assertSessionId(sessionId);
    assertSafePathSegment(checkpointId, "checkpointId");
    return storage.read((stores) =>
      stores.checkpoints.get(sessionId, checkpointId)
    );
  };

  const listCheckpoints = async (
    sessionId: SessionId
  ): Promise<CheckpointSummary[]> => {
    assertSessionId(sessionId);
    return storage.read((stores) => stores.checkpoints.list(sessionId));
  };

  const createTurn = async (
    sessionId: SessionId,
    trigger: MindTrigger
  ): Promise<MindTurn> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    const validatedTrigger = validateMindTrigger(trigger);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertActive(session);
      const now = clock();
      const turnId = generateId("turn");
      if (!isNonEmptyString(turnId)) {
        throw new SessionError(
          "invalid_input",
          "generated turn id must be a non-empty string"
        );
      }
      const turn: MindTurn = {
        id: turnId,
        sessionId,
        trigger: validatedTrigger,
        status: "queued",
        createdAt: now,
      };
      await stores.sessions.insertTurn(turn);
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      return turn;
    });
  };

  const getTurn = async (
    sessionId: SessionId,
    turnId: TurnId
  ): Promise<MindTurn | null> => {
    assertSessionId(sessionId);
    if (!isNonEmptyString(turnId)) {
      throw new SessionError(
        "invalid_input",
        "turnId must be a non-empty string"
      );
    }
    return storage.transaction(sessionId, async (stores) => {
      const turn = await stores.sessions.getTurn(turnId);
      return turn !== null && turn.sessionId === sessionId
        ? turn
        : null;
    });
  };

  const updateTurnStatus = async (
    sessionId: SessionId,
    turnId: TurnId,
    status: TurnStatus,
    failure?: FailureInfo
  ): Promise<MindTurn> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    const validatedFailure =
      failure === undefined ? undefined : validateFailureInfo(failure);
    assertFailureStatus(status, validatedFailure);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      const turn = await getTurnOrThrow(stores, turnId);
      assertTurnTransition(turn.status, status);
      const now = clock();
      const updated: MindTurn = {
        ...turn,
        status,
        ...(status === "running" && turn.startedAt === undefined
          ? { startedAt: now }
          : {}),
        ...(isTerminalStatus(status)
          ? { completedAt: now }
          : {}),
        ...(validatedFailure === undefined
          ? {}
          : { failure: validatedFailure }),
      };
      await stores.sessions.updateTurn(updated);
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      return updated;
    });
  };

  const createRun = async (
    sessionId: SessionId,
    turnId: TurnId,
    reasoningMode: ReasoningMode,
    modeDecisionSource?: MindRun["modeDecisionSource"]
  ): Promise<MindRun> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    const validatedMode = validateReasoningMode(reasoningMode);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertActive(session);
      const turn = await getTurnOrThrow(stores, turnId);
      if (isTerminalStatus(turn.status)) {
        throw new SessionError(
          "invalid_transition",
          `turn ${turnId} is already ${turn.status}`
        );
      }
      await assertNoActiveRun(stores, sessionId);
      const now = clock();
      const runId = generateId("run");
      if (!isNonEmptyString(runId)) {
        throw new SessionError(
          "invalid_input",
          "generated run id must be a non-empty string"
        );
      }
      const run: MindRun = {
        id: runId,
        sessionId,
        turnId,
        reasoningMode: validatedMode,
        ...(modeDecisionSource === undefined ? {} : { modeDecisionSource }),
        status: "queued",
        modelCallCount: 0,
        toolCallCount: 0,
        createdAt: now,
      };
      await stores.sessions.insertRun(run);
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      return run;
    });
  };

  const getRun = async (
    sessionId: SessionId,
    runId: RunId
  ): Promise<MindRun | null> => {
    assertSessionId(sessionId);
    if (!isNonEmptyString(runId)) {
      throw new SessionError(
        "invalid_input",
        "runId must be a non-empty string"
      );
    }
    return storage.transaction(sessionId, async (stores) => {
      const run = await stores.sessions.getRun(runId);
      return run !== null && run.sessionId === sessionId ? run : null;
    });
  };

  const findRunByTurn = async (
    sessionId: SessionId,
    turnId: TurnId
  ): Promise<MindRun | null> => {
    assertSessionId(sessionId);
    if (!isNonEmptyString(turnId)) {
      throw new SessionError(
        "invalid_input",
        "turnId must be a non-empty string"
      );
    }
    return storage.transaction(sessionId, async (stores) => {
      const runs = await stores.sessions.listRuns(sessionId);
      return runs.find((run) => run.turnId === turnId) ?? null;
    });
  };

  const findTurnByEvent = async (
    sessionId: SessionId,
    eventId: string
  ): Promise<MindTurn | null> => {
    assertSessionId(sessionId);
    if (!isNonEmptyString(eventId)) {
      throw new SessionError(
        "invalid_input",
        "eventId must be a non-empty string"
      );
    }
    return storage.transaction(sessionId, async (stores) => {
      const turns = await stores.sessions.listTurns(sessionId);
      return (
        turns.find((turn) => {
          if (turn.trigger.type !== "game_event") {
            return false;
          }
          const payload = turn.trigger.payload;
          return (
            isRecord(payload) &&
            Array.isArray(payload.eventIds) &&
            payload.eventIds.includes(eventId)
          );
        }) ?? null
      );
    });
  };

  const setReasoningMode = async (
    sessionId: SessionId,
    mode: ReasoningMode
  ): Promise<MindSession> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    const validatedMode = validateReasoningMode(mode);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      if (session.currentReasoningMode === validatedMode) {
        return clone(session);
      }
      session.currentReasoningMode = validatedMode;
      session.updatedAt = clock();
      await stores.sessions.update(session);
      updateLoadedSession(session);
      return clone(session);
    });
  };

  const updateRunStatus = async (
    sessionId: SessionId,
    runId: RunId,
    status: RunStatus,
    failure?: FailureInfo
  ): Promise<MindRun> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    const validatedFailure =
      failure === undefined ? undefined : validateFailureInfo(failure);
    assertFailureStatus(status, validatedFailure);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      const run = await getRunOrThrow(stores, runId);
      assertRunTransition(run.status, status);
      const now = clock();
      const updated: MindRun = {
        ...run,
        status,
        ...(status === "running" && run.startedAt === undefined
          ? { startedAt: now }
          : {}),
        ...(isTerminalStatus(status) ? { finishedAt: now } : {}),
        ...(validatedFailure === undefined
          ? {}
          : { failure: validatedFailure }),
      };
      await stores.sessions.updateRun(updated);
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      return updated;
    });
  };

  const incrementRunCounters = async (
    sessionId: SessionId,
    runId: RunId,
    delta: RunCounterDelta
  ): Promise<MindRun> => {
    assertSessionId(sessionId);
    requireLoaded(sessionId);
    const validatedDelta = validateRunCounterDelta(delta);
    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      const run = await getRunOrThrow(stores, runId);
      if (isTerminalStatus(run.status)) {
        throw new SessionError(
          "invalid_transition",
          `run ${runId} is already ${run.status}`
        );
      }
      const updated: MindRun = {
        ...run,
        modelCallCount: run.modelCallCount + (validatedDelta.modelCalls ?? 0),
        toolCallCount: run.toolCallCount + (validatedDelta.toolCalls ?? 0),
      };
      const now = clock();
      await stores.sessions.updateRun(updated);
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      return updated;
    });
  };

  const recordExecutionRef = async (ref: ExecutionRef): Promise<void> => {
    const validated = validateExecutionRef(ref);
    assertSessionId(validated.sessionId);
    const loaded = requireLoaded(validated.sessionId);
    await withSessionTransaction(validated.sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, validated.sessionId);
      assertOpen(session);
      const run = await getRunOrThrow(stores, validated.runId);
      if (run.turnId !== validated.turnId) {
        throw new SessionError(
          "invalid_input",
          `run ${validated.runId} does not belong to turn ${validated.turnId}`
        );
      }
      if (!loaded.knownToolCallIds.has(validated.toolCallId)) {
        throw new SessionError(
          "invalid_input",
          `tool call ${validated.toolCallId} is not known in this session`
        );
      }

      const transcript = await readTranscriptLookup(stores.transcript, validated.sessionId);
      const owner = transcript.toolCallOwner(validated.toolCallId);
      if (
        owner === undefined ||
        owner.runId !== validated.runId ||
        owner.turnId !== validated.turnId
      ) {
        throw new SessionError(
          "invalid_input",
          `tool call ${validated.toolCallId} is not owned by run ${validated.runId} and turn ${validated.turnId}`
        );
      }

      const existing = await stores.sessions.getExecution(
        validated.externalExecutionId
      );
      if (existing !== null) {
        if (
          existing.sessionId !== validated.sessionId ||
          existing.turnId !== validated.turnId ||
          existing.runId !== validated.runId ||
          existing.toolCallId !== validated.toolCallId ||
          existing.capability !== validated.capability
        ) {
          throw new SessionError(
            "invalid_transition",
            `execution ${validated.externalExecutionId} is already bound to different facts`
          );
        }
        const monotonicUpgradeFromUnknown =
          existing.status === "unknown" &&
          (validated.status === "completed" ||
            validated.status === "failed" ||
            validated.status === "cancelled");
        if (
          existing.status !== "running" &&
          existing.status !== validated.status &&
          !monotonicUpgradeFromUnknown
        ) {
          throw new SessionError(
            "invalid_transition",
            `execution ${validated.externalExecutionId} is already ${existing.status}`
          );
        }
      }

      await stores.sessions.upsertExecution(validated);
      session.updatedAt = clock();
      await stores.sessions.update(session);
      updateLoadedSession(session);
    });
  };

  const listOpenExecutionRefs = async (
    sessionId: SessionId
  ): Promise<ExecutionRef[]> => {
    assertSessionId(sessionId);
    return storage.read((stores) =>
      stores.sessions.listOpenExecutions(sessionId)
    );
  };

  const closeUnresolvedToolCalls = async (
    sessionId: SessionId,
    runId: RunId,
    reason: string
  ): Promise<MindMessage[]> => {
    assertSessionId(sessionId);
    const loaded = requireLoaded(sessionId);
    if (!isNonEmptyString(reason)) {
      throw new SessionError("invalid_input", "reason must be a non-empty string");
    }

    return withSessionTransaction(sessionId, async (stores) => {
      const session = await getSessionOrThrow(stores, sessionId);
      assertOpen(session);
      const run = await getRunOrThrow(stores, runId);
      if (!isTerminalStatus(run.status)) {
        throw new SessionError(
          "invalid_transition",
          `closeUnresolvedToolCalls requires a terminal run; run ${runId} is ${run.status}`
        );
      }

      const entries = await stores.transcript.read(sessionId);
      const selected: ToolCallId[] = [];
      for (const entry of entries) {
        const message = entry.message;
        if (
          message.role === "assistant" &&
          message.metadata?.runId === runId &&
          message.toolCalls !== undefined
        ) {
          for (const call of message.toolCalls) {
            if (
              loaded.pendingToolCalls.has(call.id) &&
              !selected.includes(call.id)
            ) {
              selected.push(call.id);
            }
          }
        }
      }
      if (selected.length === 0) {
        return [];
      }

      const now = clock();
      const messages: MindMessage[] = selected.map((toolCallId) => {
        const id = generateId("msg");
        if (loaded.seenMessageIds.has(id)) {
          throw new SessionError(
            "invalid_message",
            `generated message id ${id} already exists`
          );
        }
        return {
          id,
          role: "tool",
          toolCallId,
          content:
            "No result was observed before the run ended. The external execution outcome remains unknown. Reason: " +
            reason,
          createdAt: now,
          metadata: {
            sessionId,
            turnId: run.turnId,
            runId,
            synthetic: true,
            kind: "runtime_notice",
            toolResultStatus: "unknown",
          },
        };
      });

      const validated = validateMessageBatch(messages, {
        sessionId,
        seenMessageIds: loaded.seenMessageIds,
        pendingToolCalls: loaded.pendingToolCalls,
        knownToolCallIds: loaded.knownToolCallIds,
      });
      const result = await stores.transcript.append(
        sessionId,
        validated.messages,
        now
      );
      session.transcriptVersion = result.version;
      session.updatedAt = now;
      await stores.sessions.update(session);
      updateLoadedSession(session);
      applyValidatedBatch(loaded, validated);
      return validated.messages;
    });
  };

  const diagnose = async (
    sessionId: SessionId
  ): Promise<SessionDiagnosis> => {
    assertSessionId(sessionId);
    const inspection = await storage.inspect(sessionId);
    if (!inspection.directoryExists) {
      throw new SessionError(
        "session_not_found",
        `session ${sessionId} does not exist`
      );
    }

    const issues: SessionDiagnosis["issues"] = [];
    const addIssue = (
      code: string,
      severity: SessionDiagnosis["issues"][number]["severity"],
      message: string,
      refs?: string[]
    ): void => {
      issues.push({
        code,
        severity,
        message,
        ...(refs === undefined ? {} : { refs }),
      });
    };

    if (!inspection.sessionJsonPresent) {
      addIssue("session_corrupt", "error", "session.json is missing");
    } else if (
      inspection.sessionJsonVersion !== undefined &&
      inspection.sessionJsonVersion !== 1
    ) {
      addIssue(
        "unsupported_format_version",
        "error",
        `session.json uses unsupported format version ${inspection.sessionJsonVersion}`
      );
    } else if (!inspection.sessionJsonValid) {
      addIssue(
        "session_corrupt",
        "error",
        inspection.sessionJsonError ?? "session.json is invalid"
      );
    }
    if (inspection.transcriptError !== undefined) {
      addIssue("transcript_corrupt", "error", inspection.transcriptError);
    }
    if (!inspection.transcriptSequenceValid) {
      addIssue(
        "transcript_sequence_invalid",
        "error",
        "transcript sequence is not contiguous"
      );
    }
    if (inspection.transcriptTrailingPartial) {
      addIssue(
        "trailing_partial_line",
        "warning",
        "transcript ends with an incomplete line"
      );
    }
    if (inspection.activeContextPresent && !inspection.activeContextValid) {
      addIssue(
        "session_corrupt",
        "error",
        inspection.activeContextError ?? "active context is invalid"
      );
    }
    for (const file of inspection.checkpointFiles) {
      if (!file.valid) {
        addIssue(
          "checkpoint_invalid",
          "warning",
          file.error ?? `checkpoint file ${file.file} is invalid`,
          [file.file]
        );
      }
    }
    const checkpointVersions = new Map<number, string[]>();
    for (const file of inspection.checkpointFiles) {
      if (file.valid && file.version !== undefined) {
        const refs = checkpointVersions.get(file.version) ?? [];
        refs.push(file.file);
        checkpointVersions.set(file.version, refs);
      }
    }
    for (const [version, refs] of checkpointVersions) {
      if (refs.length > 1) {
        addIssue(
          "duplicate_checkpoint_version",
          "warning",
          `multiple checkpoint files share version ${version}`,
          refs
        );
      }
    }
    if (inspection.artifacts.length > 0) {
      addIssue(
        "temporary_artifact_present",
        "info",
        "temporary artifacts are present",
        inspection.artifacts
      );
    }

    if (inspection.sessionJsonValid) {
      try {
        await storage.read(async (stores) => {
          const session = await getSessionOrThrow(stores, sessionId);
          if (
            inspection.transcriptSequenceValid &&
            inspection.transcriptError === undefined
          ) {
            const lastSequence = await stores.transcript.lastSequence(sessionId);
            if (lastSequence !== session.transcriptVersion) {
              addIssue(
                "transcript_version_mismatch",
                lastSequence > session.transcriptVersion ? "warning" : "error",
                `session transcript version ${session.transcriptVersion} does not match last sequence ${lastSequence}`
              );
            }
          }

          if (!inspection.activeContextPresent) {
            if (session.activeContextVersion > 0) {
              addIssue(
                "active_context_missing",
                "warning",
                "active context is missing"
              );
            }
          } else if (inspection.activeContextValid) {
            const snapshot = await stores.activeContext.load(sessionId);
            if (
              snapshot !== null &&
              snapshot.version !== session.activeContextVersion
            ) {
              addIssue(
                "active_context_version_mismatch",
                snapshot.version > session.activeContextVersion
                  ? "warning"
                  : "error",
                `active context version ${snapshot.version} does not match session version ${session.activeContextVersion}`
              );
            }
          }

          const runs = await stores.sessions.listRuns(sessionId);
          const turns = await stores.sessions.listTurns(sessionId);
          const activeRuns = runs.filter((run) =>
            isActiveRunStatus(run.status)
          );
          if (activeRuns.length > 1) {
            addIssue(
              "multiple_active_runs",
              "error",
              "session has multiple active runs",
              activeRuns.map((run) => run.id)
            );
          } else if (activeRuns.length === 1) {
            addIssue(
              "non_terminal_run",
              "warning",
              `run ${activeRuns[0].id} is still ${activeRuns[0].status}`,
              [activeRuns[0].id]
            );
          }

          const turnsById = new Map(turns.map((turn) => [turn.id, turn]));
          const runsByTurn = new Map<TurnId, MindRun[]>();
          for (const run of runs) {
            const list = runsByTurn.get(run.turnId) ?? [];
            list.push(run);
            runsByTurn.set(run.turnId, list);
            if (isTerminalStatus(run.status)) {
              const turn = turnsById.get(run.turnId);
              if (turn !== undefined && !isTerminalStatus(turn.status)) {
                addIssue(
                  "turn_run_state_mismatch",
                  "warning",
                  `run ${run.id} is terminal but turn ${turn.id} is ${turn.status}`,
                  [run.id, turn.id]
                );
              }
            }
          }
          for (const turn of turns) {
            if (
              isActiveTurnStatus(turn.status) &&
              (runsByTurn.get(turn.id) ?? []).length === 0
            ) {
              addIssue(
                "non_terminal_turn_without_run",
                "info",
                `turn ${turn.id} is ${turn.status} without a run`,
                [turn.id]
              );
            }
          }

          const executions = await stores.sessions.listExecutions(sessionId);
          const openExecutionIds = executions
            .filter((ref) => ref.status === "running")
            .map((ref) => ref.externalExecutionId);
          if (openExecutionIds.length > 0) {
            addIssue(
              "open_external_execution",
              "info",
              "session has open external executions",
              openExecutionIds
            );
          }

          for (const file of inspection.checkpointFiles) {
            if (!file.valid || file.id === undefined) {
              continue;
            }
            try {
              const checkpoint = await stores.checkpoints.get(
                sessionId,
                file.id
              );
              // inspect and get are not atomic; the file may disappear
              // between the inspection and this read.
              if (checkpoint === null) {
                addIssue(
                  "checkpoint_invalid",
                  "warning",
                  `checkpoint ${file.id} is not readable`,
                  [file.file]
                );
              } else if (checkpoint.snapshot.version !== file.version) {
                addIssue(
                  "checkpoint_invalid",
                  "warning",
                  `checkpoint ${file.id} does not match file ${file.file}`,
                  [file.file]
                );
              }
            } catch (error) {
              if (
                error instanceof SessionError &&
                error.code === "checkpoint_invalid"
              ) {
                addIssue(
                  "checkpoint_invalid",
                  "warning",
                  error.message,
                  [file.file]
                );
              } else {
                throw error;
              }
            }
          }
        });
      } catch (error) {
        if (error instanceof SessionError) {
          addIssue(
            error.code === "transcript_corrupt"
              ? "transcript_corrupt"
              : "session_corrupt",
            "error",
            error.message
          );
        } else {
          throw error;
        }
      }
    }

    issues.sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        a.code.localeCompare(b.code) ||
        (a.refs?.join(",") ?? "").localeCompare(b.refs?.join(",") ?? "")
    );

    return {
      sessionId,
      checkedAt: clock(),
      issues,
    };
  };

  return {
    create,
    get,
    getByWorldSession,
    restore,
    listTurns,
    listRuns,
    suspend,
    close,
    appendMessages,
    getTranscript,
    getTranscriptEntries,
    searchTranscript,
    getActiveContext,
    saveActiveContext,
    saveCheckpoint,
    getCheckpoint,
    listCheckpoints,
    createTurn,
    getTurn,
    updateTurnStatus,
    createRun,
    getRun,
    findRunByTurn,
    findTurnByEvent,
    setReasoningMode,
    updateRunStatus,
    incrementRunCounters,
    recordExecutionRef,
    listOpenExecutionRefs,
    closeUnresolvedToolCalls,
    diagnose,
  };
}

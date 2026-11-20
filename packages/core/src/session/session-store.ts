import { join } from "node:path";

import {
  isNonEmptyString,
  isNonNegativeInteger,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import { SessionError, invalidInput } from "@ludens/core/session/errors.ts";
import type { SessionIo } from "@ludens/core/session/session-io.ts";
import {
  appendJsonLines,
  createSessionDirectory,
  isSafePathSegment,
  isValidWorldSessionId,
  readJsonFile,
  readJsonLines,
  readdirOrEmpty,
  statOrNull,
  truncateTrailingPartial,
  writeJsonAtomic,
} from "@ludens/core/session/session-io.ts";
import {
  validateExecutionRef,
  validateFailureInfo,
  validateMindTrigger,
  validateReasoningMode,
} from "@ludens/core/session/session-validation.ts";
import type { SessionStore } from "@ludens/core/session/storage.ts";
import { isActiveRunStatus } from "@ludens/core/session/storage.ts";
import {
  requireBoundSession,
  sortExecutions,
  sortRuns,
  sortTurns,
} from "@ludens/core/session/store-utils.ts";
import type {
  ExecutionRef,
  FailureInfo,
  MindRun,
  MindSession,
  MindTurn,
  SessionId,
} from "@ludens/core/session/types.ts";

const SESSION_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "suspended",
  "closed",
]);

const TURN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "completed",
  "interrupted",
  "failed",
]);

const RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "waiting_tool",
  "waiting_external",
  "completed",
  "interrupted",
  "failed",
]);

function corrupt(message: string, cause?: unknown): SessionError {
  return new SessionError("session_corrupt", message, { cause });
}



function isTurnStatus(value: unknown): value is MindTurn["status"] {
  return typeof value === "string" && TURN_STATUSES.has(value);
}

function isRunStatus(value: unknown): value is MindRun["status"] {
  return typeof value === "string" && RUN_STATUSES.has(value);
}

function parseFailure(raw: unknown, label: string): FailureInfo | undefined {
  if (raw === undefined) {
    return undefined;
  }
  try {
    return validateFailureInfo(raw);
  } catch (error) {
    throw corrupt(`${label}.failure is invalid`, error);
  }
}

function parseSession(value: unknown, sessionId: SessionId): MindSession {
  if (!isRecord(value)) {
    throw corrupt("session.json must be an object");
  }
  if (value.formatVersion !== 1) {
    throw corrupt("session.json has an unsupported format version");
  }
  const raw = value.session;
  if (!isRecord(raw)) {
    throw corrupt("session.json.session must be an object");
  }

  if (!isNonEmptyString(raw.id) || raw.id !== sessionId) {
    throw corrupt("session.json.session.id does not match the directory");
  }
  if (
    typeof raw.worldSessionId !== "string" ||
    !isValidWorldSessionId(raw.worldSessionId)
  ) {
    throw corrupt("session.json.session.worldSessionId is invalid");
  }
  if (
    raw.gameAdapterId !== undefined &&
    !isNonEmptyString(raw.gameAdapterId)
  ) {
    throw corrupt("session.json.session.gameAdapterId must be a non-empty string");
  }
  if (typeof raw.status !== "string" || !SESSION_STATUSES.has(raw.status)) {
    throw corrupt("session.json.session.status is invalid");
  }
  if (!isNonNegativeInteger(raw.transcriptVersion)) {
    throw corrupt("session.json.session.transcriptVersion is invalid");
  }
  if (!isNonNegativeInteger(raw.activeContextVersion)) {
    throw corrupt("session.json.session.activeContextVersion is invalid");
  }
  if (
    raw.currentGoalRef !== undefined &&
    typeof raw.currentGoalRef !== "string"
  ) {
    throw corrupt("session.json.session.currentGoalRef must be a string");
  }
  let currentReasoningMode: MindSession["currentReasoningMode"];
  if (raw.currentReasoningMode !== undefined) {
    try {
      currentReasoningMode = validateReasoningMode(raw.currentReasoningMode);
    } catch (error) {
      throw corrupt(
        "session.json.session.currentReasoningMode is invalid",
        error
      );
    }
  }
  if (!isNonNegativeInteger(raw.createdAt)) {
    throw corrupt("session.json.session.createdAt is invalid");
  }
  if (!isNonNegativeInteger(raw.updatedAt)) {
    throw corrupt("session.json.session.updatedAt is invalid");
  }
  if (raw.closedAt !== undefined && !isNonNegativeInteger(raw.closedAt)) {
    throw corrupt("session.json.session.closedAt is invalid");
  }

  const status = raw.status as MindSession["status"];
  if (status === "closed" && raw.closedAt === undefined) {
    throw corrupt("closed session is missing closedAt");
  }
  if (status !== "closed" && raw.closedAt !== undefined) {
    throw corrupt("non-closed session must not have closedAt");
  }

  return {
    id: raw.id,
    worldSessionId: raw.worldSessionId,
    status,
    transcriptVersion: raw.transcriptVersion,
    activeContextVersion: raw.activeContextVersion,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    ...(raw.gameAdapterId === undefined
      ? {}
      : { gameAdapterId: raw.gameAdapterId }),
    ...(raw.currentGoalRef === undefined
      ? {}
      : { currentGoalRef: raw.currentGoalRef }),
    ...(currentReasoningMode === undefined
      ? {}
      : { currentReasoningMode }),
    ...(raw.closedAt === undefined ? {} : { closedAt: raw.closedAt }),
  };
}

function parseTurn(value: unknown, sessionId: SessionId): MindTurn {
  const raw = value;
  if (!isRecord(raw)) {
    throw corrupt("turn record must be an object");
  }
  if (!isNonEmptyString(raw.id)) {
    throw corrupt("turn.id must be a non-empty string");
  }
  if (!isNonEmptyString(raw.sessionId) || raw.sessionId !== sessionId) {
    throw corrupt(`turn ${raw.id} belongs to a different session`);
  }
  if (!isTurnStatus(raw.status)) {
    throw corrupt(`turn ${raw.id}.status is invalid`);
  }
  if (!isNonNegativeInteger(raw.createdAt)) {
    throw corrupt(`turn ${raw.id}.createdAt is invalid`);
  }
  if (raw.startedAt !== undefined && !isNonNegativeInteger(raw.startedAt)) {
    throw corrupt(`turn ${raw.id}.startedAt is invalid`);
  }
  if (raw.completedAt !== undefined && !isNonNegativeInteger(raw.completedAt)) {
    throw corrupt(`turn ${raw.id}.completedAt is invalid`);
  }

  let trigger;
  try {
    trigger = validateMindTrigger(raw.trigger);
  } catch (error) {
    throw corrupt(`turn ${raw.id}.trigger is invalid`, error);
  }

  return {
    id: raw.id,
    sessionId: raw.sessionId,
    trigger,
    status: raw.status,
    createdAt: raw.createdAt,
    ...(raw.startedAt === undefined ? {} : { startedAt: raw.startedAt }),
    ...(raw.completedAt === undefined ? {} : { completedAt: raw.completedAt }),
    ...(raw.failure === undefined
      ? {}
      : { failure: parseFailure(raw.failure, `turn ${raw.id}`) }),
  };
}

function parseRun(value: unknown, sessionId: SessionId): MindRun {
  const raw = value;
  if (!isRecord(raw)) {
    throw corrupt("run record must be an object");
  }
  if (!isNonEmptyString(raw.id)) {
    throw corrupt("run.id must be a non-empty string");
  }
  if (!isNonEmptyString(raw.sessionId) || raw.sessionId !== sessionId) {
    throw corrupt(`run ${raw.id} belongs to a different session`);
  }
  if (!isNonEmptyString(raw.turnId)) {
    throw corrupt(`run ${raw.id}.turnId must be a non-empty string`);
  }
  if (!isRunStatus(raw.status)) {
    throw corrupt(`run ${raw.id}.status is invalid`);
  }
  let reasoningMode;
  try {
    reasoningMode = validateReasoningMode(raw.reasoningMode);
  } catch (error) {
    throw corrupt(`run ${raw.id}.reasoningMode is invalid`, error);
  }
  const modeDecisionSource = raw.modeDecisionSource;
  if (
    modeDecisionSource !== undefined &&
    modeDecisionSource !== "agent_request" &&
    modeDecisionSource !== "event_suggestion" &&
    modeDecisionSource !== "runtime" &&
    modeDecisionSource !== "manual" &&
    modeDecisionSource !== "policy"
  ) {
    throw corrupt(`run ${raw.id}.modeDecisionSource is invalid`);
  }
  if (!isNonNegativeInteger(raw.modelCallCount)) {
    throw corrupt(`run ${raw.id}.modelCallCount is invalid`);
  }
  if (!isNonNegativeInteger(raw.toolCallCount)) {
    throw corrupt(`run ${raw.id}.toolCallCount is invalid`);
  }
  if (!isNonNegativeInteger(raw.createdAt)) {
    throw corrupt(`run ${raw.id}.createdAt is invalid`);
  }
  if (raw.startedAt !== undefined && !isNonNegativeInteger(raw.startedAt)) {
    throw corrupt(`run ${raw.id}.startedAt is invalid`);
  }
  if (raw.finishedAt !== undefined && !isNonNegativeInteger(raw.finishedAt)) {
    throw corrupt(`run ${raw.id}.finishedAt is invalid`);
  }

  return {
    id: raw.id,
    sessionId: raw.sessionId,
    turnId: raw.turnId,
    reasoningMode,
    ...(modeDecisionSource === undefined ? {} : { modeDecisionSource }),
    status: raw.status,
    modelCallCount: raw.modelCallCount,
    toolCallCount: raw.toolCallCount,
    createdAt: raw.createdAt,
    ...(raw.startedAt === undefined ? {} : { startedAt: raw.startedAt }),
    ...(raw.finishedAt === undefined ? {} : { finishedAt: raw.finishedAt }),
    ...(raw.failure === undefined
      ? {}
      : { failure: parseFailure(raw.failure, `run ${raw.id}`) }),
  };
}

function parseExecution(value: unknown, sessionId: SessionId): ExecutionRef {
  let ref;
  try {
    ref = validateExecutionRef(value);
  } catch (error) {
    throw corrupt("execution ref is invalid", error);
  }
  if (ref.sessionId !== sessionId) {
    throw corrupt(
      `execution ${ref.externalExecutionId} belongs to a different session`
    );
  }
  return ref;
}

function parseRecordEnvelope(
  value: unknown,
  label: string
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw corrupt(`${label} must be an object`);
  }
  if (value.formatVersion !== 1) {
    throw corrupt(`${label} has an unsupported format version`);
  }
  if (!isRecord(value.record)) {
    throw corrupt(`${label}.record must be an object`);
  }
  return value.record;
}

async function readSessionOrNull(
  io: SessionIo,
  sessionId: SessionId
): Promise<MindSession | null> {
  const value = await readJsonFile(io, io.sessionJson(sessionId), {
    missing: "null",
    corruptCode: "session_corrupt",
    label: "session.json",
  });
  if (value === null) {
    return null;
  }
  return parseSession(value, sessionId);
}

async function readJsonlRecords(
  io: SessionIo,
  path: string,
  label: string
): Promise<Record<string, unknown>[]> {
  const result = await readJsonLines(io, path, "session_corrupt", label);
  return result.entries.map((entry, index) =>
    parseRecordEnvelope(entry, `${label} line ${index + 1}`)
  );
}

function foldById<T>(
  records: T[],
  idOf: (record: T) => string
): Map<string, T> {
  return records.reduce(
    (map, record) => map.set(idOf(record), record),
    new Map<string, T>()
  );
}

export function createFileSessionStore(
  io: SessionIo,
  boundSessionId?: SessionId
): SessionStore {
  const readTurns = async (sessionId: SessionId): Promise<MindTurn[]> => {
    const records = await readJsonlRecords(
      io,
      io.turnsJsonl(sessionId),
      "turns.jsonl"
    );
    const turns = records.map((record) => parseTurn(record, sessionId));
    return sortTurns([...foldById(turns, (turn) => turn.id).values()]);
  };

  const readRuns = async (sessionId: SessionId): Promise<MindRun[]> => {
    const records = await readJsonlRecords(
      io,
      io.runsJsonl(sessionId),
      "runs.jsonl"
    );
    const runs = records.map((record) => parseRun(record, sessionId));
    return sortRuns([...foldById(runs, (run) => run.id).values()]);
  };

  const readExecutions = async (
    sessionId: SessionId
  ): Promise<ExecutionRef[]> => {
    const records = await readJsonlRecords(
      io,
      io.executionsJsonl(sessionId),
      "executions.jsonl"
    );
    const refs = records.map((record) => parseExecution(record, sessionId));
    return sortExecutions(
      [...foldById(refs, (ref) => ref.externalExecutionId).values()]
    );
  };

  const appendRecord = async (
    path: string,
    record: unknown
  ): Promise<void> => {
    await truncateTrailingPartial(io, path);
    await appendJsonLines(io, path, [{ formatVersion: 1, record }]);
  };

  return {
    async insert(session) {
      await createSessionDirectory(io, {
        sessionId: session.id,
        session,
      });
    },

    async get(sessionId) {
      return readSessionOrNull(io, sessionId);
    },

    async findByWorldSession(worldSessionId) {
      const names = await readdirOrEmpty(io, io.sessionsDir);
      for (const name of names) {
        if (name.startsWith(".tmp-") || !isSafePathSegment(name)) {
          continue;
        }
        const entryStat = await statOrNull(io, join(io.sessionsDir, name));
        if (entryStat === null || !entryStat.isDirectory()) {
          continue;
        }
        const value = await readJsonFile(io, io.sessionJson(name), {
          missing: "null",
          corruptCode: "session_corrupt",
          label: "session.json",
        });
        if (value === null) {
          continue;
        }
        const session = parseSession(value, name);
        if (session.worldSessionId === worldSessionId) {
          return session;
        }
      }
      return null;
    },

    async update(session) {
      const existing = await readSessionOrNull(io, session.id);
      if (existing === null) {
        throw new SessionError(
          "session_not_found",
          `session ${session.id} does not exist`
        );
      }
      await writeJsonAtomic(io, io.sessionJson(session.id), {
        formatVersion: 1,
        session,
      });
    },

    async insertTurn(turn) {
      const sessionId = turn.sessionId;
      const existing = await readTurns(sessionId);
      if (existing.some((item) => item.id === turn.id)) {
        throw invalidInput(`turn ${turn.id} already exists`);
      }
      await appendRecord(io.turnsJsonl(sessionId), turn);
    },

    async getTurn(turnId) {
      const sessionId = requireBoundSession(boundSessionId);
      const turns = await readTurns(sessionId);
      return turns.find((turn) => turn.id === turnId) ?? null;
    },

    async listTurns(sessionId) {
      return readTurns(sessionId);
    },

    async updateTurn(turn) {
      const sessionId = turn.sessionId;
      const existing = await readTurns(sessionId);
      if (!existing.some((item) => item.id === turn.id)) {
        throw invalidInput(`turn ${turn.id} does not exist`);
      }
      await appendRecord(io.turnsJsonl(sessionId), turn);
    },

    async insertRun(run) {
      const sessionId = run.sessionId;
      const existing = await readRuns(sessionId);
      if (existing.some((item) => item.id === run.id)) {
        throw invalidInput(`run ${run.id} already exists`);
      }
      await appendRecord(io.runsJsonl(sessionId), run);
    },

    async getRun(runId) {
      const sessionId = requireBoundSession(boundSessionId);
      const runs = await readRuns(sessionId);
      return runs.find((run) => run.id === runId) ?? null;
    },

    async listRuns(sessionId) {
      return readRuns(sessionId);
    },

    async findActiveRun(sessionId) {
      const runs = await readRuns(sessionId);
      return runs.find((run) => isActiveRunStatus(run.status)) ?? null;
    },

    async updateRun(run) {
      const sessionId = run.sessionId;
      const existing = await readRuns(sessionId);
      if (!existing.some((item) => item.id === run.id)) {
        throw invalidInput(`run ${run.id} does not exist`);
      }
      await appendRecord(io.runsJsonl(sessionId), run);
    },

    async upsertExecution(ref) {
      await appendRecord(io.executionsJsonl(ref.sessionId), ref);
    },

    async getExecution(externalExecutionId) {
      const sessionId = requireBoundSession(boundSessionId);
      const refs = await readExecutions(sessionId);
      return (
        refs.find((ref) => ref.externalExecutionId === externalExecutionId) ??
        null
      );
    },

    async listExecutions(sessionId) {
      return readExecutions(sessionId);
    },

    async listOpenExecutions(sessionId) {
      const refs = await readExecutions(sessionId);
      return refs.filter((ref) => ref.status === "running");
    },
  };
}

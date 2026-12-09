import { SessionError } from "@ludensagent/core/session/errors.ts";
import type {
  CheckpointSummary,
  ContextCheckpoint,
  ExecutionRef,
  MindRun,
  MindTurn,
  SessionId,
} from "@ludensagent/core/session/types.ts";

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function requireBoundSession(
  boundSessionId: SessionId | undefined
): SessionId {
  if (boundSessionId === undefined) {
    throw new SessionError(
      "session_not_loaded",
      "operation requires a session-bound store"
    );
  }
  return boundSessionId;
}

export function sortTurns(turns: MindTurn[]): MindTurn[] {
  return turns.sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  );
}

export function sortRuns(runs: MindRun[]): MindRun[] {
  return runs.sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  );
}

export function sortExecutions(refs: ExecutionRef[]): ExecutionRef[] {
  return refs.sort(
    (a, b) =>
      a.startedAt - b.startedAt ||
      a.externalExecutionId.localeCompare(b.externalExecutionId)
  );
}

export function summarizeCheckpoint(
  checkpoint: ContextCheckpoint
): CheckpointSummary {
  return {
    id: checkpoint.id,
    sessionId: checkpoint.sessionId,
    version: checkpoint.snapshot.version,
    reason: checkpoint.reason,
    tokensBefore: checkpoint.tokensBefore,
    tokensAfter: checkpoint.tokensAfter,
    createdAt: checkpoint.createdAt,
    ...(checkpoint.parentCheckpointId === undefined
      ? {}
      : { parentCheckpointId: checkpoint.parentCheckpointId }),
  };
}

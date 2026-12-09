import type {
  ActiveContextSnapshot,
  CheckpointId,
  CheckpointSummary,
  ContextCheckpoint,
  ExecutionRef,
  ExternalExecutionId,
  MessageId,
  MindMessage,
  MindRun,
  MindSession,
  MindTurn,
  RunId,
  SessionId,
  ToolCall,
  ToolCallId,
  TranscriptAppendResult,
  TranscriptDerivedState,
  TranscriptEntry,
  TranscriptRange,
  TranscriptSearchResult,
  TranscriptSequence,
  TurnId,
} from "@ludensagent/core/session/types.ts";

export interface SessionStore {
  insert(session: MindSession): Promise<void>;
  get(sessionId: SessionId): Promise<MindSession | null>;
  findByWorldSession(worldSessionId: string): Promise<MindSession | null>;
  update(session: MindSession): Promise<void>;

  insertTurn(turn: MindTurn): Promise<void>;
  getTurn(turnId: TurnId): Promise<MindTurn | null>;
  listTurns(sessionId: SessionId): Promise<MindTurn[]>;
  updateTurn(turn: MindTurn): Promise<void>;

  insertRun(run: MindRun): Promise<void>;
  getRun(runId: RunId): Promise<MindRun | null>;
  listRuns(sessionId: SessionId): Promise<MindRun[]>;
  /** Changes with committed turn or run records. Undefined means the store must be polled. */
  runHistoryRevision?(sessionId: SessionId): Promise<string | undefined>;
  findActiveRun(sessionId: SessionId): Promise<MindRun | null>;
  updateRun(run: MindRun): Promise<void>;

  upsertExecution(ref: ExecutionRef): Promise<void>;
  getExecution(
    externalExecutionId: ExternalExecutionId
  ): Promise<ExecutionRef | null>;
  listExecutions(sessionId: SessionId): Promise<ExecutionRef[]>;
  listOpenExecutions(sessionId: SessionId): Promise<ExecutionRef[]>;
}

export interface TranscriptStore {
  append(
    sessionId: SessionId,
    messages: MindMessage[],
    appendedAt: number
  ): Promise<TranscriptAppendResult>;

  read(
    sessionId: SessionId,
    range?: TranscriptRange
  ): Promise<TranscriptEntry[]>;

  lastSequence(sessionId: SessionId): Promise<TranscriptSequence>;

  /** Read-only indexes for this storage operation. Retrieved records and outputs are detached. */
  lookup?(sessionId: SessionId): Promise<TranscriptLookup>;

  search(
    sessionId: SessionId,
    query: string,
    limit?: number
  ): Promise<TranscriptSearchResult[]>;

  loadDerivedState(sessionId: SessionId): Promise<TranscriptDerivedState>;
}

export interface TranscriptLookup {
  has(messageId: MessageId): boolean;
  get(messageId: MessageId): TranscriptEntry | undefined;
  toolCallOwner(toolCallId: ToolCallId): { runId?: RunId; turnId?: TurnId } | undefined;
  /** Last assistant text and all assistant tool call names/IDs in transcript order. */
  assistantOutput(runId: RunId): TranscriptAssistantOutput | undefined;
}

export interface TranscriptAssistantOutput {
  content?: string;
  toolCalls: Pick<ToolCall, "id" | "name">[];
}

export interface ActiveContextStore {
  load(sessionId: SessionId): Promise<ActiveContextSnapshot | null>;
  save(snapshot: ActiveContextSnapshot): Promise<void>;
}

export interface CheckpointStore {
  insert(checkpoint: ContextCheckpoint): Promise<void>;
  get(
    sessionId: SessionId,
    checkpointId: CheckpointId
  ): Promise<ContextCheckpoint | null>;
  list(sessionId: SessionId): Promise<CheckpointSummary[]>;
  latest(sessionId: SessionId): Promise<ContextCheckpoint | null>;
  /** Highest checkpoint version present, including corrupt/unreadable files. */
  maxVersion(sessionId: SessionId): Promise<number>;
}

export interface SessionStores {
  sessions: SessionStore;
  transcript: TranscriptStore;
  activeContext: ActiveContextStore;
  checkpoints: CheckpointStore;
}

export interface CheckpointFileInspection {
  file: string;
  valid: boolean;
  version?: number;
  id?: string;
  createdAt?: number;
  error?: string;
}

export interface SessionInspection {
  directoryExists: boolean;
  sessionJsonPresent: boolean;
  sessionJsonValid: boolean;
  sessionJsonVersion?: number;
  sessionJsonError?: string;

  transcriptTrailingPartial: boolean;
  transcriptSequenceValid: boolean;
  transcriptError?: string;

  activeContextPresent: boolean;
  activeContextValid: boolean;
  activeContextError?: string;

  checkpointFiles: CheckpointFileInspection[];
  artifacts: string[];
}

export interface SessionStorage {
  /** Create directories, open database, run migrations. */
  init(): Promise<void>;

  /** Release storage resources. */
  close(): Promise<void>;

  /**
   * Consistent read view.
   * File: weakly consistent; do not assume a snapshot across multiple reads.
   * SQLite: read transaction.
   */
  read<T>(fn: (stores: SessionStores) => Promise<T>): Promise<T>;

  /**
   * Cross-session write unit.
   * Used for session creation and world-session uniqueness checks.
   */
  writeGlobal<T>(fn: (stores: SessionStores) => Promise<T>): Promise<T>;

  /**
   * Session-scoped write unit.
   * File: serialized per session and written in a recoverable order.
   * SQLite: BEGIN IMMEDIATE / COMMIT.
   */
  transaction<T>(
    sessionId: SessionId,
    fn: (stores: SessionStores) => Promise<T>
  ): Promise<T>;

  /** Read-only inspection used by SessionManager.diagnose. */
  inspect(sessionId: SessionId): Promise<SessionInspection>;
}

const ACTIVE_RUN_STATUSES: ReadonlySet<MindRun["status"]> = new Set([
  "queued",
  "running",
  "waiting_tool",
  "waiting_external",
]);

const ACTIVE_TURN_STATUSES: ReadonlySet<MindTurn["status"]> = new Set([
  "queued",
  "running",
]);

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
]);

export function isActiveRunStatus(status: MindRun["status"]): boolean {
  return ACTIVE_RUN_STATUSES.has(status);
}

export function isActiveTurnStatus(status: MindTurn["status"]): boolean {
  return ACTIVE_TURN_STATUSES.has(status);
}

export function isTerminalStatus(
  status: MindTurn["status"] | MindRun["status"]
): boolean {
  return TERMINAL_STATUSES.has(status);
}

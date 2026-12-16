import type {
  ExternalExecutionId,
  MessageId,
  MessageKind,
  MessageMetadata,
  MessageRole,
  MindMessage,
  ModelCallId,
  RunId,
  SessionId,
  ToolCall,
  ToolCallId,
  ToolResultStatus,
  TurnId,
} from "@ludensagent/core/protocol";

export type {
  ExternalExecutionId,
  MessageId,
  MessageKind,
  MessageMetadata,
  MessageRole,
  MindMessage,
  ModelCallId,
  RunId,
  SessionId,
  ToolCall,
  ToolCallId,
  ToolResultStatus,
  TurnId,
};

export type CheckpointId = string;
export type TranscriptSequence = number;

export const REASONING_MODES = ["fast", "deliberate"] as const;

export type ReasoningMode = (typeof REASONING_MODES)[number];

export function isReasoningMode(value: unknown): value is ReasoningMode {
  return (
    typeof value === "string" &&
    (REASONING_MODES as readonly string[]).includes(value)
  );
}

export type SessionStatus = "active" | "suspended" | "closed";

export type TurnStatus =
  | "queued"
  | "running"
  | "completed"
  | "interrupted"
  | "failed";

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_tool"
  | "waiting_external"
  | "completed"
  | "interrupted"
  | "failed";

export type CheckpointReason =
  | "initial"
  | "compaction"
  | "manual"
  | "recovery";

export type ExecutionRefStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export type MindTrigger =
  | {
      type: "user_input";
      content: string;
      /** True for the Session's opening turn built from the operator brief. */
      opening?: boolean;
    }
  | { type: "game_event"; event: string; payload: unknown }
  | {
      type: "execution_completed";
      externalExecutionId: ExternalExecutionId;
      result: unknown;
    }
  | {
      type: "execution_failed";
      externalExecutionId: ExternalExecutionId;
      error: unknown;
    }
  | {
      type: "scheduled";
      reason: string;
      /** Agent-requested mode for this wakeup, when one was recorded. */
      mode?: ReasoningMode;
    };

export interface FailureInfo {
  message: string;
  code?: string;
}

export interface RunCounterDelta {
  modelCalls?: number;
  toolCalls?: number;
}

export interface MindSession {
  id: SessionId;
  worldSessionId: string;
  gameAdapterId?: string;

  status: SessionStatus;
  transcriptVersion: TranscriptSequence;
  activeContextVersion: number;

  /** External reference only. SessionManager never sets or derives it. */
  currentGoalRef?: string;

  /**
   * Persistence point for the mode subsequent Runs should use. P1 stores and
   * returns it verbatim; it does not derive, apply, or default the value. The
   * reasoning layer owns those decisions.
   */
  currentReasoningMode?: ReasoningMode;

  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

export interface MindTurn {
  id: TurnId;
  sessionId: SessionId;
  trigger: MindTrigger;
  status: TurnStatus;

  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  failure?: FailureInfo;
}

export interface MindRun {
  id: RunId;
  sessionId: SessionId;
  turnId: TurnId;

  reasoningMode: ReasoningMode;
  /** Why this Run used that mode, when the decision came from a known source. */
  modeDecisionSource?:
    | "agent_request"
    | "event_suggestion"
    | "runtime"
    | "manual"
    | "policy";
  status: RunStatus;

  modelCallCount: number;
  toolCallCount: number;

  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  failure?: FailureInfo;
}

export interface TranscriptRange {
  fromSequence?: TranscriptSequence;
  toSequence?: TranscriptSequence;
  limit?: number;
}

export interface TranscriptEntry {
  sequence: TranscriptSequence;
  message: MindMessage;
  appendedAt: number;
}

export interface TranscriptAppendResult {
  firstSequence: TranscriptSequence;
  lastSequence: TranscriptSequence;
  version: TranscriptSequence;
}

export interface TranscriptSearchResult {
  sequence: TranscriptSequence;
  messageId: MessageId;
  role: MessageRole;
  snippet: string;
  createdAt: number;
}

export interface TranscriptDerivedState {
  lastSequence: TranscriptSequence;
  pendingToolCalls: ToolCallId[];
  knownToolCallIds: ToolCallId[];
  messageIds: MessageId[];
  /** True when the JSONL file ended with an incomplete line. */
  trailingPartial: boolean;
}

export interface DocumentReference {
  id: string;
  source: "skill" | "knowledge" | "file";
  documentId: string;
  section?: string;
  version?: string;
  contentHash: string;
  summary?: string;
  relevance?: string;
}

export interface ActiveContextItem {
  message: MindMessage;
  transcriptSequence?: TranscriptSequence;
  coversSequences?: {
    fromSequence: TranscriptSequence;
    toSequence: TranscriptSequence;
  };
}

export interface ActiveContextSnapshot {
  sessionId: SessionId;
  version: number;
  transcriptAnchor: TranscriptSequence;

  items: ActiveContextItem[];
  documentRefs: DocumentReference[];

  tokenCount?: number;
  budgetTokens?: number;

  createdAt: number;
  updatedAt: number;
  checkpointId?: CheckpointId;
}

export interface ContextCheckpoint {
  id: CheckpointId;
  sessionId: SessionId;
  reason: CheckpointReason;

  parentCheckpointId?: CheckpointId;
  snapshot: ActiveContextSnapshot;

  removedMessageIds: MessageId[];
  summaryMessageId?: MessageId;
  preservedReferences: string[];
  tokensBefore: number;
  tokensAfter: number;

  createdAt: number;
}

export interface CheckpointDraft {
  reason: CheckpointReason;
  parentCheckpointId?: CheckpointId;
  snapshot: Omit<
    ActiveContextSnapshot,
    "sessionId" | "version" | "createdAt" | "updatedAt" | "checkpointId"
  >;
  removedMessageIds: MessageId[];
  summaryMessageId?: MessageId;
  preservedReferences: string[];
  tokensBefore: number;
  tokensAfter: number;
}

export interface CheckpointSummary {
  id: CheckpointId;
  sessionId: SessionId;
  version: number;
  reason: CheckpointReason;
  parentCheckpointId?: CheckpointId;
  tokensBefore: number;
  tokensAfter: number;
  createdAt: number;
}

export interface ExecutionRef {
  externalExecutionId: ExternalExecutionId;
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  toolCallId: ToolCallId;

  capability: string;
  status: ExecutionRefStatus;

  startedAt: number;
  updatedAt: number;
}

export interface DiagnosticNote {
  code: string;
  message: string;
  refs?: string[];
}

export interface RestoreReport {
  sessionId: SessionId;
  restoredAt: number;
  transcriptVersion: TranscriptSequence;
  activeContextVersion: number;

  repairs: DiagnosticNote[];

  interruptedRunIds: RunId[];
  interruptedTurnIds: TurnId[];
  openExternalExecutionIds: ExternalExecutionId[];
  usedCheckpointId?: CheckpointId;
}

export interface RestoreResult {
  session: MindSession;
  report: RestoreReport;
}

export interface SessionDiagnosis {
  sessionId: SessionId;
  checkedAt: number;
  issues: Array<
    DiagnosticNote & {
      severity: "info" | "warning" | "error";
    }
  >;
}

export interface PairingCheckResult {
  valid: boolean;
  pendingToolCallIds: ToolCallId[];
  issues: string[];
}

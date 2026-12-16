import type {
  MessageId,
  RunId,
  SessionId,
  ToolCallId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type {
  MindMessage,
  ToolCall,
  ToolResult,
  ToolResultStatus,
} from "@ludensagent/core/protocol/message.ts";

/** Stable provider-facing tool name for reading persisted result artifacts. */
export const CONTEXT_STATE_TOOL_NAMES = {
  read: "context__read",
  agenda: "context__agenda",
  workspace: "context__workspace",
  commit: "context__commit",
} as const;

/** Opaque artifact reference prefix. */
export const CONTEXT_ARTIFACT_PREFIX = "ctx-artifact:";

/** Short session-scoped artifact handle prefix rendered to models. */
export const CONTEXT_ARTIFACT_HANDLE_PREFIX = "art_";

/**
 * F5.1 produces transcript-backed tool results only. Resource snapshots and
 * research reports are introduced by later batches with their own producers.
 */
export type ContextArtifactOrigin = "tool_result";

/**
 * Whether the stored body is complete relative to what the producer returned.
 * It never claims that the body is complete relative to the outside world.
 */
export type ContextArtifactCompleteness = "complete" | "partial" | "unknown";

/** Authoritative source facts kept alongside the artifact body reference. */
export interface ContextArtifactSource {
  messageId: MessageId;
  sequence: number;
  toolCallId?: ToolCallId;
  status: ToolResultStatus | "unknown";
  externalExecutionId?: string;
}

/**
 * Trusted metadata for one readable artifact. It is produced by the access
 * layer from persisted session facts, never from model-supplied fields.
 */
export interface ContextArtifactDescriptor {
  id: string;
  ownerSessionId: SessionId;
  origin: ContextArtifactOrigin;
  contentHash: string;
  mediaType: string;
  byteLength: number;
  estimatedTokens: number;
  completeness: ContextArtifactCompleteness;
  createdAt: number;
  source: ContextArtifactSource;
  worldBindingKey?: string;
}

export interface ContextArtifactReadRequest {
  artifactRef: string;

  /** Optional exact hash constraint; a mismatch is rejected. */
  contentHash?: string;

  /** Code-point offset. Mutually exclusive with `cursor`. */
  offset?: number;

  /** Requested page size in code points. Clamped to the reader limit. */
  maxChars?: number;

  /** Continuation cursor bound to this artifact and hash. */
  cursor?: string;
}

export interface ContextArtifactPage {
  artifactRef: string;
  /** Optional short session-scoped handle (e.g. `art_1`) when projected. */
  artifactHandle?: string;
  contentHash: string;
  mediaType: string;
  byteLength: number;
  estimatedTokens: number;

  /** Source execution facts. They are never hidden by a page projection. */
  source: ContextArtifactSource;

  /** Facts about the whole stored object, not the returned page. */
  object: {
    complete: boolean;
    completeness: ContextArtifactCompleteness;
  };

  page: {
    offset: number;
    endOffset: number;
    length: number;
    content: string;
    estimatedTokens: number;
    truncated: boolean;
    truncatedByBudget: boolean;
  };

  coverage: {
    complete: boolean;
    reason?: "page_limit" | "response_budget";
  };

  /** Diagnostic: this page was served from the access's verified page cache. */
  cacheHit?: boolean;

  nextCursor?: string;
}

/** Persisted tool batch handed to the post-persist admission port. */
export interface ContextArtifactAdmissionInput {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;

  /** Transcript sequence assigned to the first persisted tool message. */
  firstSequence: number;

  /** Cancellation signal. An aborted admission admits nothing. */
  signal?: AbortSignal;

  /** Executed calls only; deferred calls are never admitted as results. */
  calls: readonly ToolCall[];
  results: readonly ToolResult[];
  messages: readonly MindMessage[];
  deferred: number;
}

export type ContextArtifactAdmissionIssueCode =
  | "artifact_conflict"
  | "invalid_result"
  | "index_failed";

/** Trusted caller identity for an artifact read. */
export interface ContextArtifactReadContext {
  sessionId: SessionId;

  /** When supplied, a descriptor bound to another world is rejected. */
  worldBindingKey?: string;
}

export interface ContextArtifactAdmissionIssue {
  code: ContextArtifactAdmissionIssueCode;
  message: string;
  messageId?: MessageId;
  toolCallId?: ToolCallId;
}

export interface ContextArtifactAdmissionResult {
  accepted: number;
  skipped: number;
  issues: ContextArtifactAdmissionIssue[];
}

/**
 * Read-only access to persisted result artifacts.
 *
 * `admit` is idempotent per `(sessionId, messageId, contentHash)`. `read` and
 * `describe` require the caller's trusted session identity; an artifact id is
 * not a bearer grant.
 */
export interface ContextArtifactAccess {
  admit(
    input: ContextArtifactAdmissionInput
  ): Promise<ContextArtifactAdmissionResult>;

  describe(
    request: { artifactRef: string; contentHash?: string },
    context: ContextArtifactReadContext
  ): Promise<ContextArtifactDescriptor>;

  read(
    request: ContextArtifactReadRequest,
    context: ContextArtifactReadContext
  ): Promise<ContextArtifactPage>;

  /**
   * Returns a stable, session-scoped short handle (`art_N`) for a canonical
   * `ctx-artifact:...` reference. Deterministic and idempotent while retained.
   */
  projectHandle?(
    artifactRef: string,
    context: ContextArtifactReadContext
  ): string;

  /**
   * Resolves a session-scoped short handle (`art_N`) back to its canonical
   * `ctx-artifact:...` reference for `context.sessionId`, or returns
   * `undefined` when unknown, evicted, or bound to another session. Canonical
   * `ctx-artifact:...` references pass through unchanged.
   */
  resolveHandle?(
    artifactRef: string,
    context: ContextArtifactReadContext
  ): string | undefined;
}

export interface ContextArtifactLimits {
  /** Results below this many UTF-16 code units are not indexed. */
  minArtifactChars: number;

  /** Maximum requested page size, in Unicode code points. */
  maxPageChars: number;

  /** Hard bound for one serialized read envelope, in UTF-16 code units. */
  maxResponseChars: number;

  /** Estimated Token ceiling for one serialized read envelope. */
  maxResponseTokens: number;

  /** Maximum artifact references cached in memory per access instance. */
  maxArtifacts: number;

  /** Maximum accepted artifact reference length in code units. */
  maxRefChars: number;
}

export const DEFAULT_CONTEXT_ARTIFACT_LIMITS: ContextArtifactLimits = {
  minArtifactChars: 1_024,
  maxPageChars: 8_000,
  maxResponseChars: 12_000,
  maxResponseTokens: 4_000,
  maxArtifacts: 512,
  maxRefChars: 512,
};

export type ContextArtifactErrorCode =
  | "invalid_request"
  | "artifact_not_found"
  | "artifact_unavailable"
  | "access_denied"
  | "hash_mismatch"
  | "range_invalid"
  | "invalid_cursor"
  | "budget_exceeded";

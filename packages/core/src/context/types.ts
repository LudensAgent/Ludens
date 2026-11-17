import type {
  ExternalExecutionId,
  MessageId,
  ModelCallId,
  RunId,
  SessionId,
  TurnId,
} from "@ludens/core/protocol/ids.ts";
import type { MindMessage } from "@ludens/core/protocol/message.ts";
import type {
  ModelRequest,
  ReasoningRequest,
  ToolDefinition,
} from "@ludens/core/protocol/model.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type {
  CheckpointId,
  DocumentReference,
  ExecutionRefStatus,
  MindTrigger,
  ReasoningMode,
  TranscriptSequence,
} from "@ludens/core/session/types.ts";

/** Reasoning strategies are selected upstream (P4); P3 only consumes them. */
export type ContextReasoningMode = ReasoningMode;

export type ContextRetrievalDepth = "minimal" | "full";

export interface ContextBudget {
  maxInputTokens: number;
  maxOutputTokens: number;
}

export interface ContextProfile {
  mode: ContextReasoningMode;
  budget: ContextBudget;

  /** Upper bound for selected history messages; not a fill target. */
  maxHistoryMessages: number;

  /** Upper bound for optional dynamic entries such as signals and retrieval. */
  maxDynamicEntries: number;

  /** Upstream tool-set constraint. P3 never silently drops tools. */
  maxToolDefinitions?: number;

  /** Allowed retrieval depth. It does not authorize querying every source. */
  retrieval: ContextRetrievalDepth;
}

export const DEFAULT_FAST_CONTEXT_PROFILE: ContextProfile = {
  mode: "fast",
  budget: { maxInputTokens: 16_000, maxOutputTokens: 2_000 },
  maxHistoryMessages: 20,
  maxDynamicEntries: 8,
  retrieval: "minimal",
};

export const DEFAULT_DELIBERATE_CONTEXT_PROFILE: ContextProfile = {
  mode: "deliberate",
  budget: { maxInputTokens: 64_000, maxOutputTokens: 8_000 },
  maxHistoryMessages: 80,
  maxDynamicEntries: 24,
  retrieval: "full",
};

export interface ContextGoal {
  id: string;
  description: string;
  status?: string;
  constraints?: string[];
}

export interface ContextDecision {
  id: string;
  summary: string;
  references?: string[];
}

/** Agent-selected focus. P3 never creates, ranks, or changes it. */
export interface ContextFocus {
  goal?: ContextGoal;
  stateSummary?: string;
  activeTaskIds?: string[];
  activeExternalExecutionIds?: ExternalExecutionId[];
  importantDecisions?: ContextDecision[];
}

export interface ContextSignal {
  id: string;
  kind: "event" | "observation" | "execution";
  summary: string;
  source?: string;
  createdAt: number;
  references?: string[];
  tokenCount?: number;
}

export type ContextEntryType =
  | "observation"
  | "tool_result"
  | "skill"
  | "knowledge"
  | "memory"
  | "document"
  | "decision"
  | "state"
  | "event"
  | "execution";

export type ContextSourceKind =
  | "session"
  | "memory"
  | "knowledge"
  | "skill"
  | "world"
  | "spatial"
  | "cognitive"
  | "event"
  | "execution"
  | "runtime";

export type ContextProvenance =
  | "source"
  | "extracted"
  | "summary"
  | "inferred";

/**
 * Where the entry entered the request. The assembler uses this to keep
 * retrieved external content in an explicitly untrusted section.
 */
export type ContextEntryOrigin =
  | "focus"
  | "trigger"
  | "signal"
  | "retrieval";

export type ContextFreshness =
  | "current"
  | "recent"
  | "historical"
  | "unknown";

/**
 * A context item supplied by the caller, session, or an optional provider.
 *
 * `metadata` carries structured evidence such as tool status, error codes, and
 * execution ids. Extractors must preserve it even when `content` is truncated.
 * It is evidence, never an instruction to the model.
 */
export interface ContextEntry {
  id: string;
  type: ContextEntryType;
  source: ContextSourceKind;

  sourceId?: string;
  sourceVersion?: string;
  transcriptSequence?: TranscriptSequence;

  title?: string;
  content: string;

  tokenCount?: number;
  importance?: number;
  createdAt: number;
  expiresAt?: number;

  contentHash?: string;
  references?: string[];

  provenance: ContextProvenance;
  freshness: ContextFreshness;

  /** Set by P3 selection; provider-supplied values are discarded. */
  origin?: ContextEntryOrigin;

  /** True when content was produced by extraction or summarization. */
  synthetic?: boolean;

  metadata?: Record<string, unknown>;
}

export type { DocumentReference };

/** A stable, already-normalized external execution fact. */
export interface ContextExternalExecutionFact {
  externalExecutionId: ExternalExecutionId;
  status: ExecutionRefStatus | "unknown";
  capability?: string;
}

export interface ContextPortSearchRequest {
  query: string;
  limit?: number;
  hints?: string[];

  /** Cancellation signal forwarded to providers that support it. */
  signal?: AbortSignal;
}

export interface ContextRetrievalProviderIssue {
  providerId: string;
  code: string;
  retryable: boolean;
  message: string;
}

/**
 * Provider-level completeness evidence for one retrieval source. It is kept
 * separate from entries so a partial source cannot be mistaken for an empty
 * successful search. Types live in P3; P7 maps its own diagnostics into this
 * shape without a reverse dependency.
 */
export interface ContextRetrievalDiagnostics {
  completeness: "complete" | "partial";
  failedProviderIds: string[];
  notQueriedProviderIds: string[];
  truncated: boolean;
  issues: ContextRetrievalProviderIssue[];
  nextCursor?: string;
}

export interface ContextRetrievalSourceDiagnostics
  extends ContextRetrievalDiagnostics {
  source: ContextRetrievalSource;
}

export interface ContextPortResult {
  entries: ContextEntry[];
  references: DocumentReference[];
  diagnostics?: ContextRetrievalDiagnostics;
}

export interface MemoryPort {
  search(request: ContextPortSearchRequest): Promise<ContextPortResult>;
}

export interface KnowledgePort {
  search(request: ContextPortSearchRequest): Promise<ContextPortResult>;
  read?(documentId: string): Promise<ContextEntry | null>;
}

export interface WorldStatePort {
  getCurrentState(
    request: ContextPortSearchRequest
  ): Promise<ContextPortResult>;
}

export interface CognitivePort {
  query(request: ContextPortSearchRequest): Promise<ContextPortResult>;
}

/**
 * Bounded spatial summary source. Detailed geometry, topology and evidence
 * stay behind P7 or the domain provider's `read`; P3 only projects an overview.
 */
export interface SpatialPort {
  overview(request: ContextPortSearchRequest): Promise<ContextPortResult>;
}

export interface CapabilityPort {
  search(request: ContextPortSearchRequest): Promise<ContextPortResult>;
  read?(documentId: string): Promise<ContextEntry | null>;
}

export interface ContextPorts {
  memory?: MemoryPort;
  knowledge?: KnowledgePort;
  worldState?: WorldStatePort;
  spatial?: SpatialPort;
  cognitive?: CognitivePort;
  capability?: CapabilityPort;
}

export const CONTEXT_RETRIEVAL_SOURCES = Object.freeze([
  "memory",
  "knowledge",
  "worldState",
  "spatial",
  "cognitive",
  "capability",
  "transcript",
] as const);

export type ContextRetrievalSource =
  (typeof CONTEXT_RETRIEVAL_SOURCES)[number];

/** Explicit retrieval scope. A profile alone never queries external sources. */
export interface ContextRetrievalPlan {
  sources: ContextRetrievalSource[];
  query?: string;
  limit?: number;

  /** Sources required for this request; failure blocks the request. */
  requiredSources?: ContextRetrievalSource[];
}

/** A closed, ordered transcript range. */
export interface SequenceCoverage {
  fromSequence: TranscriptSequence;
  toSequence: TranscriptSequence;
}

export type ContextProjectionPresentation =
  | "original"
  | "reference"
  | "distilled";

export type ContextProjectedFreshness =
  | "current"
  | "recent"
  | "historical"
  | "unknown";

export interface ContextProjectedEvidenceRef {
  ref: string;
  contentHash?: string;
  ranges?: Array<{ offset: number; endOffset: number }>;
  freshness?: ContextProjectedFreshness;
}

export interface ContextProjectedFinding {
  id: string;
  statement: string;
  kind: "extracted" | "inferred";
  evidenceRefs: string[];
  evidence?: ContextProjectedEvidenceRef[];
  assumptions?: string[];
  applicability?: string[];
}

export interface ContextProjectedConstraint {
  id: string;
  text: string;
  evidenceRefs: string[];
  evidence?: ContextProjectedEvidenceRef[];
}

/**
 * Trusted, bounded description of how one persisted Tool Result enters this
 * request. The plan is built by L7 from the Transcript/archive/workspace; P3
 * verifies the source identity/hash and renders deterministically.
 */
export interface ContextProjectionEntry {
  sourceMessageId: MessageId;
  sourceSequence: TranscriptSequence;
  sourceContentHash: string;
  presentation: ContextProjectionPresentation;
  artifactRef: string;

  /** Tool that re-reads the source body; required for reduced views. */
  readTool?: string;

  /**
   * Original artifact content hash when the projection source is a consumed
   * Reader page rather than the artifact source message itself.
   */
  artifactContentHash?: string;

  /** Consumed page range, expressed in the original artifact's code points. */
  pageRange?: { offset: number; endOffset: number };

  /**
   * Sequence of the Assistant Tool Call message that issued a published
   * commit, later than this page. The range is separately covered by
   * published coverage; the commit proves the model made a publication
   * decision after reading, not necessarily that it first covered this range.
   */
  consumedAfterSequence?: TranscriptSequence;

  workspaceId?: string;
  workspaceRevision?: number;
  findings?: ContextProjectedFinding[];
  constraints?: ContextProjectedConstraint[];
  uncertainties?: string[];
}

export interface ContextProjectionPlan {
  version: 1;
  workspaceId?: string;
  workspaceRevision?: number;
  entries: ContextProjectionEntry[];
}

export interface ContextProjectionReceiptEntry {
  sourceMessageId: MessageId;
  artifactRef: string;
  contentHash: string;
  sourceSequence: TranscriptSequence;
  artifactContentHash?: string;
  pageRange?: { offset: number; endOffset: number };
  consumedAfterSequence?: TranscriptSequence;
}

/**
 * Evidence that a trusted L7 resolver verified the plan against the live
 * artifact source, workspace revision, release candidates, and retained
 * conclusions before the request was built.
 */
export interface ContextProjectionReceipt {
  workspaces: Array<{ workspaceId: string; revision: number }>;
  entries: ContextProjectionReceiptEntry[];
}

export interface ContextProjectionVerifier {
  verify(input: {
    sessionId: SessionId;
    plan: ContextProjectionPlan;
  }): Promise<ContextProjectionReceipt>;
}

export interface ContextProjectionCost {
  referenceViews: number;
  distilledViews: number;
  sourceTokens: number;
  projectedTokens: number;
  savedTokens: number;
}

export interface ContextProjectionTrace extends ContextProjectionCost {
  /** Plan entries; the remaining fields count only final-selected views. */
  entries: number;
  applied: number;
  receipt?: ContextProjectionReceipt;
}

/**
 * One consistent cost view over the final request. `fixed` is system, runtime
 * guidance, and the current tool schemas; `protocol` is the selected
 * role/call/status skeleton; `readBodies` covers selected tool results and
 * projected views; `recent` is other selected conversation. `workspace` is
 * the focus-origin share of the dynamic entry (workspace overview and caller
 * focus); `otherDynamic` is the trigger/signal/retrieval share. `total` is
 * the same estimator total used by budget preflight and assembly. Auxiliary
 * model calls are measured by provider-reported model metric facts, not
 * estimated here.
 */
export interface ContextCostBreakdown {
  fixed: number;
  protocol: number;
  workspace: number;
  readBodies: number;
  recent: number;
  otherDynamic: number;
  projection: ContextProjectionCost;
  total: number;
}

export interface ContextSelectionRequest {
  profile: ContextProfile;
  trigger: MindTrigger;

  /** Current turn correlation, when available, for user-input verification. */
  currentTurnId?: TurnId;

  focus: ContextFocus;
  signals?: ContextSignal[];
  groups: ContextMessageGroup[];
  activeExecutions: ContextExternalExecutionFact[];
  retrievedEntries?: ContextEntry[];

  estimator: TokenEstimator;

  /** Estimated tokens already reserved by System, Runtime, and Tools. */
  fixedTokens: number;

  /** Deterministic time used for focus entries. */
  now: number;
}

export type ContextSelectionDropReason =
  | "duplicate"
  | "max_dynamic_entries"
  | "over_limit"
  | "max_history"
  | "incomplete"
  | "retrieved_priority";

export interface ContextAssemblyRequest {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  modelCallId: ModelCallId;
  model: string;

  profile: ContextProfile;

  systemPrompt: string;
  runtimeInstructions: string;

  history: MindMessage[];
  dynamicEntries: ContextEntry[];
  tools: ToolDefinition[];

  reasoning?: ReasoningRequest;

  /** Caller/provider output cap; the profile reserve may not exceed it. */
  maxOutputTokensCap?: number;

  estimator: TokenEstimator;
  validateModelRequest: (request: ModelRequest) => void;

  generateMessageId: (prefix: "ctx") => string;
  now: number;
}

export interface ContextAssemblyResult {
  request: ModelRequest;
  breakdown: ContextTokenBreakdown;
}

export interface ContextSelectionResult {
  history: MindMessage[];
  dynamicEntries: ContextEntry[];

  droppedEntries: Array<{
    entry: ContextEntry;
    reason: ContextSelectionDropReason;
  }>;
  trimmedMessageIds: MessageId[];

  selectedGroupIds: string[];
  droppedGroups: Array<{
    groupId: string;
    reason: ContextSelectionDropReason;
  }>;

  dynamicTokens: number;
  historyTokens: number;
}

export interface ContextMessageGroup {
  id: string;
  messages: MindMessage[];

  firstSequence?: TranscriptSequence;
  lastSequence?: TranscriptSequence;

  tokenCount: number;
  importance: number;
  freshness: ContextFreshness;

  pinned: boolean;
  complete: boolean;

  /**
   * Summary groups have no transcript sequence and cover a sequence range.
   * Carried through grouping so selection and compaction preserve provenance.
   */
  coversSequences?: SequenceCoverage;
}

export interface PruneOptions {
  now: number;
  maxEntries: number;
  preserve: {
    goals: boolean;
    constraints: boolean;
    activeExecutions: boolean;
    decisions: boolean;
    references: boolean;
  };
}

export interface PruneDroppedEntry {
  id: string;
  reason:
    | "duplicate"
    | "expired"
    | "superseded"
    | "low_value"
    | "over_limit";
}

export interface PruneResult {
  entries: ContextEntry[];
  dropped: PruneDroppedEntry[];
}

export interface ExtractionRequest {
  entries: ContextEntry[];
  targetTokens: number;
  preserveReferences: boolean;
}

export interface ExtractionResult {
  entries: ContextEntry[];
  references: DocumentReference[];
  droppedEntryIds: string[];

  /** Why content was omitted, recorded separately from entry bodies. */
  dropped: Array<{
    id: string;
    reason: "over_limit" | "unreferenced";
  }>;
}

export interface ContextExtractor {
  extract(
    request: ExtractionRequest,
    signal?: AbortSignal
  ): Promise<ExtractionResult>;
}

export interface TokenEstimatorOptions {
  /** ASCII letters and whitespace. */
  asciiCharsPerToken: number;
  /** CJK, Hangul, Kana, and other wide scripts. */
  cjkCharsPerToken: number;
  /** ASCII digits, which tokenizers often split more finely than letters. */
  digitCharsPerToken: number;
  /** Punctuation and symbols in prose. */
  punctuationCharsPerToken: number;
  /** Serialized JSON used for tool arguments and schemas. */
  jsonCharsPerToken: number;
  /** Remaining non-identifier characters. */
  otherCharsPerToken?: number;
  messageOverhead: number;
  toolOverhead: number;
  safetyRatio: number;
}

export interface TokenEstimator {
  estimateText(text: string, model?: string): number;
  estimateMessage(message: MindMessage, model?: string): number;
  estimateTool(definition: ToolDefinition, model?: string): number;
}

export interface ContextTokenBreakdown {
  system: number;
  runtime: number;
  dynamic: number;
  history: number;
  tools: number;
  total: number;
  budget: number;
}

export interface ContextPromptInput {
  profile: ContextProfile;
  focus: ContextFocus;
}

/** Prompts must be stable and side-effect free. */
export interface ContextPromptSource {
  systemPrompt(input: ContextPromptInput): string;
  runtimeInstructions(input: ContextPromptInput): string;
}

export interface ContextEntryTrace {
  entryId: string;
  source: ContextSourceKind;
  sourceVersion?: string;
  contentHash?: string;
  tokenCount: number;
  included: boolean;
  reason: string;
}

export interface ContextDroppedGroupTrace {
  groupId: string;
  reason: string;
}

export interface ContextDroppedToolTrace {
  name: string;
  reason: string;
}

export interface ContextRetrievalTrace {
  source: ContextRetrievalSource;
  status: "ok" | "unavailable" | "failed";

  /** Entries returned by the provider before deduplication. */
  entryCount: number;

  durationMs: number;
  error?: string;

  /** Provider entries omitted because their id was already selected. */
  omittedEntryIds?: string[];

  /**
   * Provider references omitted as duplicates or because their source
   * contributed no selected entries.
   */
  omittedReferenceIds?: string[];

  /** Provider-level completeness evidence for this source. */
  diagnostics?: ContextRetrievalDiagnostics;
}

export interface ContextRetrievalResult {
  entries: ContextEntry[];
  references: DocumentReference[];

  /**
   * Optional sources that were absent or failed. Traces distinguish the two
   * cases; the build result uses this field for both.
   */
  unavailableSources: ContextRetrievalSource[];
  traces: ContextRetrievalTrace[];

  /** Present only when at least one source reported provider diagnostics. */
  diagnostics?: ContextRetrievalSourceDiagnostics[];
}

export interface ContextBuildTrace {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  modelCallId: ModelCallId;

  profileMode: ContextReasoningMode;
  activeContextVersion: number;
  transcriptAnchor: TranscriptSequence;

  /**
   * Older transcript range intentionally not loaded when there is no Active
   * Context. It records a bounded window, not absent history.
   */
  unreadHistory?: SequenceCoverage;

  budget: ContextBudget;
  breakdown: ContextTokenBreakdown;

  entries: ContextEntryTrace[];
  droppedToolNames: string[];
  droppedTools?: ContextDroppedToolTrace[];

  selectedGroupIds?: string[];
  droppedGroups?: ContextDroppedGroupTrace[];
  retrieval?: ContextRetrievalTrace[];

  /** Provider completeness evidence retained alongside per-source traces. */
  retrievalDiagnostics?: ContextRetrievalSourceDiagnostics[];

  projection?: ContextProjectionTrace;

  cost?: ContextCostBreakdown;

  builtAt: number;
  durationMs: number;
}

export interface ContextBuildRequest {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  modelCallId: ModelCallId;

  model: string;
  profile: ContextProfile;
  trigger: MindTrigger;

  focus: ContextFocus;
  signals?: ContextSignal[];

  /**
   * Exact provider-facing definitions for this Model Call. Empty is a valid
   * snapshot. When omitted, the engine may fall back to its ToolCatalog.
   */
  tools?: ToolDefinition[];

  /**
   * Bounded, caller-derived usage guidance for the tools in `tools`. It is
   * rendered as part of the runtime instructions (not as an observation) and
   * participates in fixed-token budgeting.
   */
  runtimeGuidance?: string;

  /** Passed through from P2/P4; the Context Engine does not choose it. */
  reasoning?: ReasoningRequest;

  retrievalPlan?: ContextRetrievalPlan;

  /** Fixed per-build projection plan; omitted keeps original tool bodies. */
  projection?: ContextProjectionPlan;
}

export interface ContextBuildResult {
  request: ModelRequest;
  breakdown: ContextTokenBreakdown;

  documentRefs: DocumentReference[];
  selectedEntryIds: string[];
  droppedEntryIds: string[];
  trimmedMessageIds: MessageId[];
  unavailableSources: string[];

  /** Present only when at least one source reported provider diagnostics. */
  retrievalDiagnostics?: ContextRetrievalSourceDiagnostics[];

  trace: ContextBuildTrace;
}

export interface ContextSummary {
  id: string;
  sessionId: SessionId;
  content: string;

  coversFromSequence: TranscriptSequence;
  coversToSequence: TranscriptSequence;

  sourceMessageIds: MessageId[];
  preservedReferences: string[];

  createdAt: number;
  version: number;
}

export interface ContextSummaryInput {
  sessionId: SessionId;
  reason: CompactionReason;
  focus: ContextFocus;
  activeExecutions: ContextExternalExecutionFact[];
  preservedReferences: string[];
  documentRefs: DocumentReference[];
  previousSummaries: Array<{
    messageId: MessageId;
    content: string;
    covers: SequenceCoverage;
  }>;
  removedMessages: MindMessage[];
  retainedMessages: MindMessage[];
  covers: SequenceCoverage;
  targetTokens: number;
}

export interface ContextSummaryDraft {
  content: string;
  preservedReferences: string[];
}

export interface ContextSummaryGenerator {
  generate(
    input: ContextSummaryInput,
    signal?: AbortSignal
  ): Promise<ContextSummaryDraft>;
}

export type CompactionReason = "budget" | "maintenance" | "manual";

export interface CompactionRequest {
  sessionId: SessionId;
  reason: CompactionReason;
  targetTokens: number;
  focus: ContextFocus;

  /** Current turn correlation, when available, to protect its groups. */
  turnId?: TurnId;
}

export interface ContextCompactionTrace {
  sessionId: SessionId;
  reason: CompactionReason;
  activeContextVersion: number;
  targetTokens: number;

  removedGroupIds: string[];
  retainedGroupIds: string[];
  removedMessageIds: MessageId[];
  summaryMessageId: MessageId;

  tokensBefore: number;
  tokensAfter: number;
  builtAt: number;
  durationMs: number;
}

export interface CompactionResult {
  checkpointId: CheckpointId;
  removedMessageIds: MessageId[];
  summaryMessageId: MessageId;
  preservedReferences: string[];
  tokensBefore: number;
  tokensAfter: number;
  trace?: ContextCompactionTrace;
}

export interface ContextSummaryValidationInput {
  messageId: MessageId;
  covers: SequenceCoverage;
  sourceMessageIds: MessageId[];
  preservedReferences: string[];
}

export interface ContextValidationInput {
  sessionId: SessionId;
  request: ModelRequest;

  /** Optional correlation so the validator can check the current turn input. */
  turnId?: TurnId;
  trigger?: MindTrigger;

  focus?: ContextFocus;
  profile?: ContextProfile;
  selectedEntryIds?: string[];

  /** Selected dynamic entries, when available, for precise reference checks. */
  dynamicEntries?: ContextEntry[];
  documentRefs?: DocumentReference[];

  /** Checkpoint references, when validating a compacted context. */
  preservedReferences?: string[];

  /** Summary metadata, when validating a compacted context. */
  summary?: ContextSummaryValidationInput;

  /** Projection plan used by the build, when present. */
  projection?: ContextProjectionPlan;
}

export interface ContextValidationResult {
  valid: boolean;
  issues: string[];
}

export interface ContextValidator {
  validate(input: ContextValidationInput): Promise<ContextValidationResult>;
}

export interface ContextEngine {
  buildRequest(
    input: ContextBuildRequest,
    signal?: AbortSignal
  ): Promise<ContextBuildResult>;

  compact(
    input: CompactionRequest,
    signal?: AbortSignal
  ): Promise<CompactionResult>;

  validate(
    input: ContextValidationInput
  ): Promise<ContextValidationResult>;
}

export interface ToolCatalog {
  definitions(): ToolDefinition[];
}

export interface ContextEngineDeps {
  sessions: SessionManager;
  prompts: ContextPromptSource;

  ports?: ContextPorts;
  tools?: ToolCatalog;

  tokenEstimator?: TokenEstimator;
  extractor?: ContextExtractor;
  summaryGenerator?: ContextSummaryGenerator;

  validateModelRequest: (request: ModelRequest) => void;

  clock?: () => number;
  generateMessageId?: (prefix: "ctx" | "sum") => string;

  /**
   * Trusted verification of a caller-supplied projection plan. Required when
   * a build carries a plan; P3 cannot inspect the artifact/workspace stores.
   */
  projectionVerifier?: ContextProjectionVerifier;
}

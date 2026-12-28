import type {
  ExternalExecutionId,
  MessageId,
  ModelCallId,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ReasoningRequest,
  ToolDefinition,
} from "@ludensagent/core/protocol/model.ts";
import type { TokenCalibrator } from "@ludensagent/core/context/token-calibration.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  CheckpointId,
  DocumentReference,
  ExecutionRefStatus,
  MindTrigger,
  ReasoningMode,
  TranscriptSequence,
} from "@ludensagent/core/session/types.ts";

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

  /**
   * Low watermark for block-aligned trimming. When post-anchor history
   * exceeds `maxHistoryMessages`, the window start advances in blocks of
   * `maxHistoryMessages - historyRetainMessages`, so it moves only once per
   * block instead of on every new message. Defaults to `maxHistoryMessages`
   * (trim back to the high watermark, the pre-C2 behavior).
   */
  historyRetainMessages?: number;

  /** Upper bound for optional dynamic entries such as signals and retrieval. */
  maxDynamicEntries: number;

  /**
   * Share of the post-fixed input budget reserved for tail entries (focus,
   * trigger, signals, retrieval). Tool guidance is reserved separately in the
   * fixed budget. History is budgeted separately so retrieval cannot displace
   * it. Defaults to 0.35, matching the shipped profiles.
   */
  tailBudgetRatio?: number;

  /** Upstream tool-set constraint. P3 never silently drops tools. */
  maxToolDefinitions?: number;

  /** Allowed retrieval depth. It does not authorize querying every source. */
  retrieval: ContextRetrievalDepth;
}

/** Fallback tail share for profiles built without an explicit ratio. */
export const DEFAULT_TAIL_BUDGET_RATIO = 0.35;

export const DEFAULT_FAST_CONTEXT_PROFILE: ContextProfile = {
  mode: "fast",
  budget: { maxInputTokens: 16_000, maxOutputTokens: 4_096 },
  maxHistoryMessages: 20,
  historyRetainMessages: 10,
  maxDynamicEntries: 14,
  tailBudgetRatio: DEFAULT_TAIL_BUDGET_RATIO,
  retrieval: "minimal",
};

export const DEFAULT_DELIBERATE_CONTEXT_PROFILE: ContextProfile = {
  mode: "deliberate",
  budget: { maxInputTokens: 64_000, maxOutputTokens: 8_192 },
  maxHistoryMessages: 80,
  historyRetainMessages: 40,
  maxDynamicEntries: 24,
  tailBudgetRatio: DEFAULT_TAIL_BUDGET_RATIO,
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
  /** Slow-changing workspace facts eligible for the epoch anchor. */
  stateBody?: string;
  activeTaskIds?: string[];
  activeExternalExecutionIds?: ExternalExecutionId[];
  importantDecisions?: ContextDecision[];
}

/** Upper bound on reuse. Omission preserves the existing epoch eligibility rules. */
export type ContextAnchorScope = "epoch" | "run" | "volatile";

export interface ContextSignal {
  id: string;
  /** Run samples can be reused only while unchanged. Volatile facts stay in the live tail. */
  anchorScope?: ContextAnchorScope;
  kind: "event" | "observation" | "execution" | "external";
  summary: string;
  source?: string;
  createdAt: number;
  references?: string[];
  tokenCount?: number;
}

/**
 * Generic slots in the bounded state snapshot. A declaration maps the slots an
 * adapter supports to its own world-fact property names; unmapped slots are
 * omitted, never fabricated.
 */
export const STATE_SNAPSHOT_FIELDS = [
  "position",
  "dimension",
  "health",
  "food",
  "status",
  "held",
  "inventory",
  "nearby",
] as const;
export type StateSnapshotField = (typeof STATE_SNAPSHOT_FIELDS)[number];

/**
 * Adapter-owned mapping for the per-Model-Call state snapshot. The adapter
 * names the world subject that represents the Agent and only the facts it can
 * actually observe; Core renders them in a stable order.
 */
export interface StateSnapshotDeclaration {
  readonly selfSubject?: {
    readonly kind: "entity" | "object";
    readonly id: string;
  };
  readonly fields?: Partial<Record<StateSnapshotField, string>>;
}

export type ContextEntryType =
  | "observation"
  | "signal"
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
  | "runtime"
  | "external";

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
  | "runtime"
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
  anchorScope?: ContextAnchorScope;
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
  read?(documentId: string, signal?: AbortSignal): Promise<ContextEntry | null>;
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

  /**
   * Optional short session-scoped handle (e.g. `art_1`) rendered to the model
   * in place of the verbose canonical `artifactRef`.
   */
  artifactHandle?: string;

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

/**
 * First-seen projection decisions for one Session. The planner consults this
 * before projecting a message again so a workspace advance cannot turn a
 * reference view into a distilled one (or rewrite retained conclusions).
 */
export interface ContextProjectionDecisionStore {
  get(messageId: MessageId): ContextProjectionEntry | undefined;
  set(messageId: MessageId, entry: ContextProjectionEntry): void;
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
 * One consistent cost view over the final request. `fixed` is the stable
 * system prompt, runtime instructions, and the current tool schemas;
 * `protocol` is the selected role/call/status skeleton; `readBodies` covers
 * selected tool results and projected views; `recent` is other selected
 * conversation. `workspace` is the focus-origin share of the ephemeral tail
 * (active workspace focus and caller focus); `otherDynamic` includes the
 * anchorable workspace body, trigger/signal/retrieval entries, and tool guidance. `total` is the
 * same estimator total used by budget preflight and assembly. Auxiliary model
 * calls are measured by provider-reported model metric facts, not estimated
 * here.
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

  /**
   * Oldest optional history group retained by the previous build. When it is
   * still inside the count window, token trimming resumes from it instead of
   * reconsidering the full candidate history.
   */
  previousHistoryStartGroupId?: string;

  /** Deterministic time used for focus entries. */
  now: number;

  /**
   * Optional already-gated internal thinking guidance reserved in the mandatory
   * volatile tail budget when `reasoning.enabled` is true.
   */
  thinkingGuidance?: string;

  /**
   * True on Model Calls 2..N within the same Run (after the Run has already
   * emitted a non-user message). Rewords the turn-start trigger into
   * continuation phrasing and suppresses stale turn-start-only signals.
   */
  isContinuationCall?: boolean;
}

export type ContextSelectionDropReason =
  | "duplicate"
  | "max_dynamic_entries"
  | "over_limit"
  | "max_history"
  | "incomplete";

/**
 * Reasons a whole history group can be dropped for. Dynamic-entry reasons
 * (`duplicate`, `max_dynamic_entries`) never apply to a group.
 */
export const CONTEXT_HISTORY_TRIM_REASONS = [
  "incomplete",
  "max_history",
  "over_limit",
] as const;

export type ContextHistoryTrimReasonKind =
  (typeof CONTEXT_HISTORY_TRIM_REASONS)[number];

export interface ContextRunTailEntrySnapshot {
  readonly untrusted: boolean;
  /** True for non-authoritative external/peer messages (source === "external"). Older snapshots default to false. */
  readonly externalMessage?: boolean;
  /** True for active focus. Older snapshots default to false. */
  readonly focus?: boolean;
  readonly rendered: string;
}

/**
 * A frozen append-only message anchored at a fixed history position.
 *
 * Overlay pins let a mid-Epoch entry that stays byte-identical across
 * consecutive calls stop occupying the volatile tail without rotating the
 * primary Epoch anchor (which would invalidate every post-anchor history
 * message in the provider cache). The message sits immediately before
 * `history[splitHistoryAt]` and is never rewritten.
 */
export interface ContextOverlayPin {
  /** History index (`primary.splitHistoryAt < splitHistoryAt <= history.length`) the pin precedes. */
  readonly splitHistoryAt: number;

  /** Exact frozen `<runtime_context>` message content. */
  readonly content: string;
}

export interface ContextRunTailAnchor {
  /**
   * Index in `history` (`0 <= splitHistoryAt < history.length`) where messages
   * generated after the anchor snapshot begin. The frozen `<runtime_context>`
   * anchor is placed immediately before `history[splitHistoryAt]` so all
   * post-anchor history stays at identical message indices across intra-Run
   * steps and consecutive Runs in the same Session Epoch.
   */
  readonly splitHistoryAt: number;

  /** Exact `<runtime_context>` message content rendered when the Epoch opened. */
  readonly content: string;

  /** Rendered entries and their sections keyed by `entry.id` when the Epoch opened. */
  readonly entriesById: ReadonlyMap<string, ContextRunTailEntrySnapshot>;

  /**
   * Frozen append-only pins, strictly ascending by `splitHistoryAt`, each
   * positioned after the primary anchor. They supersede matching `[id]`
   * entries in the primary anchor without changing its bytes.
   */
  readonly overlayPins?: ReadonlyArray<ContextOverlayPin>;

  /** Anchorable delta entries emitted on the preceding call that reused this anchor. */
  readonly previousDeltaRenderedById?: ReadonlyMap<string, string>;

  /**
   * Optional upper bound (`0 < maxDeltaRatio <= 1`) on `deltaContent.length /
   * mergedTailContent.length` for anchorable entries at cross-Run boundaries.
   */
  readonly maxDeltaRatio?: number;

  /**
   * Capture a fresh snapshot on fallback if the anchorable content fits in
   * its own message, so `ContextEngine` can open the next Epoch there.
   */
  readonly captureSnapshotOnFallback?: boolean;
}

export interface ContextAssemblyRequest {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  modelCallId: ModelCallId;
  model: string;

  profile: ContextProfile;

  systemPrompt: string;
  runtimeInstructions: string;

  /**
   * Caller-derived usage guidance for the visible tools. Composed into
   * `system2` so steady-state calls keep a stable prefix.
   */
  runtimeGuidance?: string;

  history: MindMessage[];
  dynamicEntries: ContextEntry[];
  tools: ToolDefinition[];

  /** Keep focus, triggers, and the current state snapshot in a per-call tail. Defaults to false. */
  splitVolatileTail?: boolean;

  /**
   * Optional Run-start `<runtime_context>` anchor for multi-step Runs. When
   * supplied, unchanged entries stay pinned at `splitHistoryAt`. The trailing
   * tail carries anchor changes and any volatile entries. With splitVolatileTail,
   * reuse the snapshot returned by a split-enabled assembly.
   */
  runAnchor?: ContextRunTailAnchor;

  reasoning?: ReasoningRequest;

  /**
   * Optional bounded internal thinking guidance. Rendered at the end of the
   * volatile `<runtime_context>` tail only when `reasoning.enabled` is true
   * and the trimmed string is non-empty.
   */
  thinkingGuidance?: string;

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

  /** Segment boundaries of the assembled request, used for cache attribution. */
  layout: ContextRequestLayout;

  /** Anchorable delta entries emitted when the supplied anchor was reused. */
  readonly reusedAnchorDeltaById?: ReadonlyMap<string, string>;

  /**
   * A frozen overlay message this call appended at `splitHistoryAt`
   * (`history.length`). It supersedes the listed entries in the primary
   * anchor; callers must record it in the Epoch state so later calls keep
   * omitting those entries from the volatile tail.
   */
  readonly appendedOverlayPin?: {
    readonly splitHistoryAt: number;
    readonly content: string;
    /** Current snapshots for pinned entries that remain active. */
    readonly pinnedEntriesById: ReadonlyMap<string, ContextRunTailEntrySnapshot>;
    /** Tombstoned entry ids that no longer belong to the Epoch. */
    readonly clearedIds?: ReadonlyArray<string>;
  };

  /**
   * Exact message eligible for pinning in a new Epoch. With a split tail,
   * this is the anchorable message at the end of history.
   */
  tailSnapshot?: {
    readonly content: string;
    readonly entriesById: ReadonlyMap<string, ContextRunTailEntrySnapshot>;
  };
}

/**
 * Which request segment changed first relative to the previous Model Call.
 * `model` precedes the prompt: a different model or thinking mode starts a
 * separate provider cache. The remaining order assumes the provider
 * serializes system messages before tool schemas; a provider that injects
 * tools earlier can invalidate a larger prefix than the reported break.
 */
export const CONTEXT_CACHE_SEGMENT_KINDS = [
  "model",
  "system1",
  "system2",
  "tools",
  "history",
  "tail",
  "none",
] as const;

export type ContextCacheSegmentKind =
  (typeof CONTEXT_CACHE_SEGMENT_KINDS)[number];

/** Indexes of the request messages that belong to each ordered segment. */
export interface ContextRequestLayout {
  /** Index of the stable system prompt. */
  system1: number;

  /** Index of the stable runtime instructions message, when present. */
  system2?: number;

  /** First history message index. */
  historyStart: number;

  /** Exclusive history end; the ephemeral tail starts here. */
  historyEnd: number;

  /**
   * Index inside `[historyStart, historyEnd)` of a new or reused Epoch anchor.
   */
  runAnchor?: number;

  /** Index of the ephemeral user-message tail, when present. */
  tail?: number;
}

/** Per-segment request hashes. Absent optional segments are omitted. */
export interface ContextCacheSegments {
  /** Model and thinking-mode identity; a change starts a separate cache. */
  model: string;

  /** Stable system prompt. */
  system1: string;

  /** Stable runtime instructions, when present. */
  system2?: string;

  tools: string;

  /**
   * Provider-facing tool names in serialized order. Used to tell an append
   * (cache-friendly) apart from a reorder (earlier divergence).
   */
  toolNames: string[];

  history: string[];

  /** Ephemeral runtime snapshot appended after history, when present. */
  tail?: string;
}

export interface ContextCacheComparison {
  /** Estimated tokens that match the previous request from the start. */
  commonPrefixTokens: number;

  /** UTF-8 bytes of the canonical serialization of the matched segments. */
  commonPrefixBytes: number;

  /** Messages whose hash matches the previous request. */
  commonPrefixMessages: number;

  firstDivergent: ContextCacheSegmentKind;

  /**
   * Set when `firstDivergent` is `tools`: `append` extends the previous list,
   * `modify` keeps the same names/order but changes a definition, `reorder`
   * keeps the same names in a different order, and `change` adds, removes, or
   * replaces tools.
   */
  toolsChange?: "append" | "reorder" | "modify" | "change";

  /** Set when `firstDivergent` is `history` and a message index is known. */
  firstDivergentHistoryIndex?: number;
}

/**
 * Prompt-cache attribution for one assembled request. Diagnostic only: it is
 * written to the build trace and never enters the provider request.
 *
 * The prefix is conservative: attribution compares whole messages/segments,
 * so a partially identical segment contributes no cacheable tokens. Provider
 * reports remain the authority for actual cache hits.
 */
export interface ContextCacheTrace {
  segments: ContextCacheSegments;

  /** Present only after a previous build for the same session. */
  previous?: ContextCacheComparison;

  /** Estimated tokens matching the previous request; 0 without a baseline. */
  cacheablePrefixTokens: number;

  /** Canonical-serialization bytes matching the previous request. */
  cacheablePrefixBytes: number;

  /** Estimated tokens of the whole request. */
  totalTokens: number;

  /** cacheablePrefixTokens / totalTokens, from 0 to 1. */
  cacheablePrefixRatio: number;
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
    reason: ContextHistoryTrimReasonKind;
  }>;

  /**
   * Oldest selected optional history group. The engine carries it to the next
   * build so token hysteresis can hold the history start across calls.
   */
  historyStartGroupId?: string;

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

/**
 * Prompts must be stable and side-effect free.
 *
 * For prompt-cache reuse, `systemPrompt` should return the same bytes for the
 * whole Session and should not depend on `focus` or the reasoning mode. Put
 * per-Run state and mode notes in dynamic context: they render inside the
 * ephemeral tail, not in the stable prefix.
 */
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

/** Whether a build retrieved fresh context or reused its Run snapshot. */
export type RetrievalSnapshotStatus = "fresh" | "reused";

/** One recorded reason for trimming history, with the messages it removed. */
export interface ContextHistoryTrimReason {
  readonly reason: ContextHistoryTrimReasonKind;
  readonly messageCount: number;
}

/**
 * History window evidence for cache attribution: where the loaded history
 * starts and what this build trimmed. Diagnostic only; never part of the
 * provider request.
 */
export interface ContextHistoryTrace {
  readonly firstMessageId?: MessageId;
  readonly firstTranscriptSequence?: TranscriptSequence;
  readonly messageCount: number;
  readonly trimmedMessageCount: number;
  readonly trimReasons?: readonly ContextHistoryTrimReason[];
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

  /**
   * `fresh` means this build ran retrieval; `reused` means it served the
   * Run's snapshot. Absent when the plan has no sources, because retrieval is
   * a no-op. A new Run or a different retrieval plan retrieves again.
   */
  retrievalSnapshotStatus?: RetrievalSnapshotStatus;

  /**
   * Calibration applied to this build. `estimatedInputTokens` is the
   * unscaled base estimate sent to the observer; provider-reported tokens
   * remain in the model usage fact. Omitted when the factor is 1.
   */
  tokenCalibration?: {
    factor: number;
    estimatedInputTokens: number;
  };

  /** Provider completeness evidence retained alongside per-source traces. */
  retrievalDiagnostics?: ContextRetrievalSourceDiagnostics[];

  projection?: ContextProjectionTrace;

  cost?: ContextCostBreakdown;

  /** Prompt-cache attribution; never part of the provider request. */
  cache?: ContextCacheTrace;

  /** History window and trim evidence; never part of the provider request. */
  history?: ContextHistoryTrace;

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
   * rendered inside the ephemeral tail, not in the stable runtime
   * instructions and not as an observation, and participates in
   * fixed-token budgeting.
   */
  runtimeGuidance?: string;

  /** Passed through from P2/P4; the Context Engine does not choose it. */
  reasoning?: ReasoningRequest;

  /**
   * Optional bounded internal thinking guidance from the active reasoning
   * profile. Injected into the volatile `<runtime_context>` tail only when
   * `reasoning?.enabled === true` and non-empty.
   */
  thinkingGuidance?: string;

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

  /**
   * Per-session correction learned from provider-reported input tokens. The
   * engine scales its estimates for selection and budgeting; the base
   * estimator still drives compaction and summaries.
   */
  tokenCalibration?: Pick<TokenCalibrator, "factor">;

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

  /**
   * Optional P6 execution-journal lookup so open execution refs whose status
   * became `unknown` (unconfirmed, no longer active) are surfaced honestly as
   * `"unknown"` instead of falsely appearing `"running"` in focus context.
   */
  resolveExecutionStatus?: (
    executionId: ExternalExecutionId
  ) => Promise<ExecutionRefStatus | "unknown" | undefined>;
}

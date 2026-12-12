import type {
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type {
  ReasoningMode,
  RunStatus,
  SessionStatus,
} from "@ludensagent/core/session/types.ts";

export const EVENT_URGENCIES = [
  "low",
  "normal",
  "high",
  "critical",
] as const;

export type EventUrgency = (typeof EVENT_URGENCIES)[number];

export const EVENT_HANDLINGS = [
  "passive",
  "fast_wakeup",
  "deliberate_wakeup",
  "interrupt",
] as const;

export type EventHandling = (typeof EVENT_HANDLINGS)[number];

export const EVENT_EVIDENCE_SOURCES = [
  "direct_observation",
  "game_event",
  "inference",
] as const;

export type EventEvidenceSource =
  (typeof EVENT_EVIDENCE_SOURCES)[number];

export interface EventEvidence {
  source: EventEvidenceSource;
  confidence?: number;
  observedAt?: number;
}

/**
 * Retrieval hints for P3. Entries are query keys, not confirmed facts, and do
 * not create required sources. P5 never guarantees that a provider exists.
 */
export interface ContextRequirements {
  worldState?: string[];
  memory?: string[];
  knowledge?: string[];
  cognitive?: string[];
  capabilities?: string[];
  transcript?: string[];
}

/** Adapter-facing event contract. It carries facts and hints only. */
export interface GameSignal {
  id: string;

  /**
   * The Session this Adapter is bound to. It must never be read from the
   * event payload; the ingress layer verifies that the Session exists.
   */
  sessionId: SessionId;

  gameId: string;

  /** Adapter source id, distinct from `EventEvidence.source`. */
  source: string;

  category: string;
  type: string;
  urgency: EventUrgency;

  /**
   * Concise factual summary from the Adapter. It must not contain walkthroughs,
   * action instructions, or unverified inference. This is a contract obligation
   * on the Adapter; it is not machine-checkable and is not filtered here.
   */
  summary: string;

  /** Source timestamp, Unix milliseconds. */
  timestamp: number;

  /** Retained for diagnostics only; never enters Prompt / Observation. */
  payload: unknown;

  /** Traceable source identity. Distinct from any local subscription epoch. */
  sourceEpoch?: string;
  sourceEventId?: string;

  /** Source sequence, ordered only within one sourceEpoch. */
  sequence?: number;

  /** Trusted environment binding that produced this fact. */
  environmentBindingId?: string;

  handlingHint?: EventHandling;
  evidence?: EventEvidence;
  contextRequirements?: ContextRequirements;
  coalesceKey?: string;
}

/** Runtime representation after ingress validation and normalization. */
export interface MindEvent {
  id: string;
  sessionId: SessionId;
  source: string;
  gameId?: string;

  category: string;
  type: string;
  urgency: EventUrgency;

  summary: string;
  payload: unknown;

  /** Traceable source identity; not a local subscription generation. */
  sourceEpoch?: string;
  sourceEventId?: string;
  sequence?: number;
  environmentBindingId?: string;

  /** Event occurrence time from source. */
  createdAt: number;

  /** First time this event / coalesce group entered the queue. */
  firstSeenAt?: number;

  handlingHint?: EventHandling;
  evidence?: EventEvidence;
  contextRequirements?: ContextRequirements;
  coalesceKey?: string;

  coalescedEventIds?: string[];
  coalesceCount?: number;
}

/**
 * Facts supplied by the application composition layer. P5 never reads Agent
 * Loop internals or derives budget pressure by itself.
 */
export interface MindEventContext {
  sessionId: SessionId;
  now: number;
  sessionStatus: SessionStatus;

  activeTurnId?: TurnId;
  activeRunId?: RunId;
  activeRunStatus?: RunStatus;
  /** Open, non-unknown game execution ids currently running or queued in this Session. */
  runningExecutionIds?: readonly string[];

  currentMode?: ReasoningMode;

  wakeupCountInWindow?: number;
  maxWakeupsInWindow?: number;
  lastWakeupAt?: number;

  /**
   * True when a higher-priority scheduled strategic turn (such as a pending
   * macro retrospective) is ready to run while the Session is idle. Causes
   * non-urgent (low/normal) event wakeups to defer in the queue without
   * dropping them; high and critical events still wake immediately.
   */
  deferNonUrgentWakeup?: boolean;

  budgetPressure?: boolean;
}

export interface EventDecision {
  wakeup: boolean;
  handling: EventHandling;
  urgency: EventUrgency;

  /** Suggestion only; P4 makes the final mode decision. */
  suggestedMode?: ReasoningMode;

  interruptCurrentRun: boolean;
  deferred: boolean;

  contextRequirements?: ContextRequirements;
  eventIds: string[];
  reason: string;
}

export interface PublishResult {
  eventId: string;
  accepted: boolean;
  duplicate: boolean;

  /** Event id of the previous representative absorbed into this event. */
  coalescedWith?: string;

  /** Event ids removed by the bounded queue; never silently lost. */
  dropped?: string[];
  coalescedEventIds?: string[];
  coalesceCount?: number;

  queueSize: number;
}

export interface EventProcessResult {
  sessionId: SessionId;
  events: MindEvent[];
  decision: EventDecision | null;
  observations: MindMessage[];
  wakeup?: WakeupResult;

  /** Whether the selected events were removed from the queue. */
  consumed: boolean;
  /** Whether events remain queued for a later safe boundary. */
  deferred: boolean;
}

export interface WakeupResult {
  sessionId: SessionId;
  /**
   * `true` means the Turn and Run were accepted. The Run may still be
   * executing; its outcome is persisted separately and reported through the
   * runtime's event error sink. A duplicate delivery key returns `true` for
   * the already accepted Turn/Run and does not start another Run.
   */
  started: boolean;
  turnId?: TurnId;
  runId?: RunId;
  reason?: string;
}

export interface SourceReplayCursor {
  readonly sourceEpoch: string;
  readonly sequence: number;
}

export interface GameEventSourceCapabilities {
  /** Current source epoch; identity scope for sourceEventId/sequence. */
  readonly sourceEpoch?: string;
  /** Whether the source can replay from a declared cursor. */
  readonly supportsReplay?: boolean;
}

export interface GameEventSource {
  readonly id: string;
  readonly capabilities?: GameEventSourceCapabilities;

  subscribe(
    listener: (raw: unknown) => void | Promise<void>
  ): Promise<() => void>;

  /** Optional bounded replay; unavailable history must be declared. */
  replay?(cursor: SourceReplayCursor): AsyncIterable<unknown>;
}

export interface GameEventNormalizer {
  normalize(raw: unknown): GameSignal | GameSignal[] | null;
}

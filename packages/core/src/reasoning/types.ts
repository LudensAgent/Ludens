import type {
  ContextProfile,
  ContextRetrievalPlan,
} from "@ludensagent/core/context/types.ts";
import type { ReasoningRequest } from "@ludensagent/core/protocol/model.ts";
import type {
  MindTrigger,
  ReasoningMode,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/session/types.ts";

/** Complete execution configuration for one reasoning mode. */
export interface ReasoningProfile {
  mode: ReasoningMode;

  /** Provider label only; the reasoning layer never instantiates providers. */
  provider: string;
  model: string;

  /** Reuses the P0 protocol type; the reasoning layer does not translate it. */
  reasoning?: ReasoningRequest;

  /**
   * Optional bounded guidance for internal reasoning when `reasoning.enabled`
   * is true. Rendered in the volatile `<runtime_context>` tail so mode switches
   * keep the cached message prefix intact.
   */
  thinkingGuidance?: string;

  maxModelCalls: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxOutputTokens: number;

  context: ContextProfile;
  retrievalPlan?: ContextRetrievalPlan;
}

/** Mode-independent template; provider and model are supplied by the caller. */
export interface ReasoningProfileTemplate {
  reasoning?: ReasoningRequest;
  thinkingGuidance?: string;
  maxModelCalls: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxOutputTokens: number;
  context: ContextProfile;
  retrievalPlan?: ContextRetrievalPlan;
}

export interface ReasoningProfiles {
  fast: ReasoningProfile;
  deliberate: ReasoningProfile;
}

export interface BuildReasoningProfilesInput {
  provider: string;
  models: { fast: string; deliberate: string };
  fast?: ReasoningProfileTemplate;
  deliberate?: ReasoningProfileTemplate;
}

export const PROGRESS_STATUSES = [
  "progressing",
  "stalled",
  "completed",
  "failed",
  "unknown",
] as const;

export type ProgressStatus = (typeof PROGRESS_STATUSES)[number];

export const MODE_SUGGESTION_SOURCES = [
  "agent",
  "event",
  "runtime",
  "manual",
] as const;

export type ModeSuggestionSource =
  (typeof MODE_SUGGESTION_SOURCES)[number];

export const MODE_DECISION_SOURCES = [
  "policy",
  "agent_request",
  "event_suggestion",
  "runtime",
  "manual",
] as const;

export type ModeDecisionSource =
  (typeof MODE_DECISION_SOURCES)[number];

/**
 * Facts supplied by the caller. The reasoning layer never derives progress,
 * failure counts, budget pressure, or suggestion sources by itself.
 */
export interface ModeEvaluationInput {
  currentMode: ReasoningMode;
  trigger?: MindTrigger;

  progressStatus?: ProgressStatus;
  recentFailures?: number;

  suggestedMode?: ReasoningMode;
  suggestionSource?: ModeSuggestionSource;
  suggestionReason?: string;

  /** Supplied by the caller; the reasoning layer does not calculate cost. */
  budgetPressure?: boolean;
}

export interface ModeDecision {
  mode: ReasoningMode;
  previousMode: ReasoningMode;
  changed: boolean;
  reason: string;
  source: ModeDecisionSource;
  confidence?: number;
}

export interface ModeSwitchOptions {
  /** Defaults to "manual" for an explicit caller-initiated switch. */
  source?: ModeDecisionSource;

  /**
   * Caller-attested correlation with a consumed Pending Request. Not verified
   * against the store; audit consumers must treat it as correlation only.
   */
  requestId?: string;

  /**
   * Acknowledges the current Pending Request inside the same Session lock as
   * the switch. Used for explicit operator choices so a concurrent Run cannot
   * consume a request the operator intended to override.
   */
  clearPendingRequest?: boolean;
}

export interface ModeSwitchResult {
  sessionId: SessionId;
  previousMode: ReasoningMode;
  mode: ReasoningMode;
  changed: boolean;
  reason: string;
  source: ModeDecisionSource;
  switchedAt: number;
  requestId?: string;
}

export const MODE_REQUEST_SCOPES = ["turn", "session"] as const;

/**
 * `turn` (default) applies the requested mode to the Run that consumes the
 * request and restores the previous mode when that Run ends. `session` keeps
 * the mode for subsequent Runs until another request or switch.
 */
export type ModeRequestScope = (typeof MODE_REQUEST_SCOPES)[number];

export interface ModeRequestInput {
  sessionId: SessionId;
  mode: ReasoningMode;
  reason: string;
  source: Extract<ModeSuggestionSource, "agent" | "runtime">;
  scope?: ModeRequestScope;
  turnId?: TurnId;
  runId?: RunId;
}

export interface PendingModeRequest extends ModeRequestInput {
  id: string;
  requestedAt: number;
}

export interface ModeRequestResult {
  requestId: string;
  sessionId: SessionId;
  mode: ReasoningMode;
  requestedAt: number;
}

/**
 * Stores advisory requests until the caller consumes them. Each session keeps
 * only the newest request (`put` replaces the previous one) regardless of
 * source; Runtime hard constraints must be enforced by a separate policy and
 * must not rely on this store. `peek` never removes a request; only
 * `acknowledge` does, and only for the matching request id.
 */
export interface ReasoningRequestStore {
  put(request: PendingModeRequest): Promise<void>;
  peek(sessionId: SessionId): Promise<PendingModeRequest | null>;
  acknowledge(sessionId: SessionId, requestId: string): Promise<boolean>;
}

export interface ModeChangeRecord {
  sessionId: SessionId;
  previousMode: ReasoningMode;
  nextMode: ReasoningMode;
  source: ModeDecisionSource;
  reason: string;
  changedAt: number;
  requestId?: string;
}

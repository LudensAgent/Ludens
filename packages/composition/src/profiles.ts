/**
 * Agent Profile and Session Spec stores (F3-T1).
 *
 * A Profile describes who the Agent is: persona, models for the fast and
 * deliberate minds, and the Memory partition scope. A Session Spec binds one
 * Profile revision to an enabled game package, a world, optional operator
 * suggestions and safety limits.
 *
 * Validation happens once at this boundary. Persona and goal text are checked
 * for length and encoding only; they are never rewritten. Secrets live in a
 * separate directory and are never part of a Profile read model.
 */

import { resolveAffectConfig } from "@ludensagent/cognitive-resources/cognition/affect";
import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  MAX_THINKING_GUIDANCE_CHARS,
  type ReasoningProfileTemplate,
} from "@ludensagent/core/reasoning";
import type { ReasoningMode } from "@ludensagent/core/session";
import {
  assertNoCaseCollision,
  assertSafePathSegment,
} from "@ludensagent/composition/path-segments";
import type { MemoryPartitionScope } from "@ludensagent/composition/stores";
import type { SessionRetrospectiveConfig } from "@ludensagent/composition/retrospective";
import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";

export const MAX_PERSONA_CHARS = 16_000;
export const MAX_DISPLAY_NAME_CHARS = 200;
export const MAX_GOAL_CHARS = 4_000;
export const MAX_CONSTRAINT_CHARS = 1_000;
export const MAX_BRIEF_NOTE_CHARS = 4_000;
export const MAX_CONSTRAINTS = 32;
export const MAX_CONNECTION_BYTES = 16_384;

export const MAX_EXTERNAL_SIGNAL_PROMPT_CHARS = 1_000;
export const DEFAULT_EXTERNAL_SIGNAL_INTERVAL_SECONDS = 60;
export const DEFAULT_EXTERNAL_SIGNAL_MAX_ITEMS = 3;
export const DEFAULT_EXTERNAL_SIGNAL_TTL_SECONDS = 120;
export const DEFAULT_EXTERNAL_SIGNAL_BUFFER_SIZE = 64;

export const DEFAULT_ACTION_THOUGHT_MAX_CHARS = 50;
export const MIN_ACTION_THOUGHT_MAX_CHARS = 10;
export const MAX_ACTION_THOUGHT_MAX_CHARS = 200;
export const MAX_ACTION_THOUGHT_PROMPT_CHARS = 500;
export { MAX_THINKING_GUIDANCE_CHARS };

export const DEFAULT_SUPERVISION_HEALTH_CHECK_INTERVAL_SECONDS = 5;
export const DEFAULT_SUPERVISION_INITIAL_BACKOFF_SECONDS = 5;
export const DEFAULT_SUPERVISION_MAX_BACKOFF_SECONDS = 120;
export const DEFAULT_SUPERVISION_MAX_ATTEMPTS = 10;
export const DEFAULT_SUPERVISION_STABLE_RESET_SECONDS = 60;

export type MemoryScope = "per_session" | "per_world" | "shared_across_worlds";

export interface ProviderConfigRef {
  readonly providerId: string;
  readonly baseUrl?: string;
}

export interface AgentProfileModels {
  readonly provider: ProviderConfigRef;
  /** Model id for the fast mind. */
  readonly fast: string;
  /** Model id for the deliberate mind. */
  readonly deliberate: string;
  /** Optional overrides of DEFAULT_FAST_REASONING_TEMPLATE. */
  readonly fastTemplate?: Partial<ReasoningProfileTemplate>;
  /** Optional overrides of DEFAULT_DELIBERATE_REASONING_TEMPLATE. */
  readonly deliberateTemplate?: Partial<ReasoningProfileTemplate>;
  /**
   * Optional overrides applied only to `macro_retrospective` Runs, layered on
   * top of the resolved deliberate template. Other Runs are unaffected.
   */
  readonly retrospectiveTemplate?: Partial<ReasoningProfileTemplate>;
}

export interface AgentProfile {
  readonly profileId: string;
  readonly displayName: string;
  /** Identity and temperament only; never parsed or rewritten by the framework. */
  readonly persona: string;
  readonly locale?: string;
  readonly models: AgentProfileModels;
  readonly memoryScope: MemoryScope;
  readonly createdAt: string;
  readonly revision: number;
}

export type AgentProfileDraft = Omit<
  AgentProfile,
  "createdAt" | "revision"
>;

/** Provider credential kept apart from the profile read model. */
export interface ProfileSecret {
  readonly apiKey?: string;
}

export interface SessionGoal {
  readonly description: string;
  readonly constraints?: readonly string[];
}

/**
 * Operator-provided opening context. It is a suggestion: the Agent may adopt,
 * rewrite, shelve or abandon every part of it.
 */
export interface SessionBrief {
  readonly goal?: SessionGoal;
  readonly note?: string;
}

export interface SessionLimits {
  /** Defaults to 120. */
  readonly maxRunsPerHour?: number;
  /** Optional deployment ceiling. */
  readonly maxTokensPerHour?: number;
  /** Optional deployment ceiling. */
  readonly maxCostPerDay?: number;
  /** Consecutive failed Runs (runtime errors, not gameplay failures). */
  readonly maxConsecutiveFailedRuns?: number;
  /** Queue bound for passive events; oldest are dropped and reported. */
  readonly maxPendingEvents?: number;
}

export interface SessionGrants {
  readonly allowedNamespaces: readonly string[];
  /** Per-Session effect budget by effect key. */
  readonly effectLimits?: Readonly<Record<string, number>>;
}

export const MODE_DEFAULT_TRIGGERS = [
  "first_run",
  "execution_completed",
  "execution_failed",
  "operator_message",
  "agent_wakeup",
  "idle_heartbeat",
] as const;

export type ModeDefaultTrigger = (typeof MODE_DEFAULT_TRIGGERS)[number];

export type SequenceErrorPolicy = "stop" | "continue";

export interface DriverConfig {
  /** Idle heartbeat interval in seconds; 0 disables it. Defaults to 10. */
  readonly idleHeartbeatSeconds?: number;
  /** Backoff ceiling in seconds. Defaults to 1800. */
  readonly maxIdleHeartbeatSeconds?: number;
  /**
   * Fast follow-up interval in seconds while the Agent holds an open
   * workspace (or after a budget-exhausted Run / closed stage boundary).
   * 0 disables fast follow-up entirely; omitted inherits adapter/built-in default (3 s).
   * Validated between 0 and 3600.
   */
  readonly activeWorkspaceFollowupSeconds?: number;
  /**
   * Idle heartbeat backoff ceiling in seconds while the Agent still holds an
   * unfinished workspace. Omitted inherits adapter/built-in default (30 s).
   * Validated between 1 and 86400.
   */
  readonly activeWorkspaceMaxIdleSeconds?: number;
  /**
   * Maximum single-wakeup delay in seconds accepted by `session__schedule_wakeup`.
   * Omitted inherits adapter/built-in default (120 s). Validated between 1 and 3600.
   */
  readonly maxScheduleWakeupSeconds?: number;
  /**
   * Bounded wait for a short Skill execution's terminal state. A terminal
   * result inside the window is returned directly by `skill__execute`;
   * 0 disables the wait. Defaults to 6000 ms; capped at 20000 ms.
   */
  readonly shortActionWaitMs?: number;
  /**
   * Quiet runtime required before one non-blocking `pre_plan` lookahead Run
   * while an execution is in flight. 0 disables `pre_plan`. Defaults to
   * 45000 ms; validated between 0 and 600000 ms.
   */
  readonly prePlanDelayMs?: number;
  /** Fact-derived default mode per trigger. Game events come from the adapter. */
  readonly modeDefaults?: Readonly<
    Partial<Record<ModeDefaultTrigger, ReasoningMode>>
  >;
  /** D9 standing responses; default on per Session. */
  readonly reflexEnabled?: boolean;
  /** Minimum delay between two standing-order triggers. Defaults to 5. */
  readonly reflexCooldownSeconds?: number;
  /** Derived Skill authoring, management, and learning triage; defaults to false per Session. */
  readonly skillDerivationEnabled?: boolean;
  /**
   * Consecutive idle `agent_wakeup` runs without mutating action before
   * escalating the next wakeup to `deliberate`. 0 disables consecutive-count
   * escalation; omitted inherits adapter/built-in default (2). Validated 0..100.
   */
  readonly idleWakeupEscalateConsecutive?: number;
  /**
   * Cumulative idle sleep seconds inside the rolling 15-minute window before
   * escalating the next `agent_wakeup` to `deliberate`. 0 disables rolling-window
   * escalation entirely; omitted inherits adapter/built-in default (180 s).
   * Validated 0..86400.
   */
  readonly idleWakeupEscalateWindowSeconds?: number;
  /**
   * When true (default), acute hazard or unresolved severe-setback windows keep
   * real-time `game_event` triggers in `fast` mode instead of escalating to
   * slower `deliberate` reasoning. Set false for games where strategic crises
   * should enter `deliberate` immediately.
   */
  readonly emergencyFastRouting?: boolean;
  /**
   * Quiet window (ms) after acute hazard signals before action-paused reviews
   * may fire. 0 disables quiet-window deferral; omitted inherits adapter/built-in
   * default (20000 ms). Validated 0..600000.
   */
  readonly hazardQuietMs?: number;
  /**
   * Fallback ceiling (ms) while awaiting a recovery/respawn signal after a
   * severe setback before action-paused reviews resume. 0 disables awaiting
   * recovery signals; omitted inherits adapter/built-in default (120000 ms).
   * Validated 0..600000.
   */
  readonly hazardRecoveryFallbackMs?: number;
  /**
   * Default `onError` policy for `skill__sequence` when the Agent omits `onError`.
   * Defaults to `"stop"`; adapters for games with independent batched actions may
   * set `"continue"`. Persisted derived-skill IR always defaults to `"stop"`.
   */
  readonly sequenceDefaultOnError?: SequenceErrorPolicy;
}

/**
 * Fixed canonical per-game default driver contract declared by a `GameAdapterModule`.
 * Every required pacing, safety, and sequence field must be declared explicitly;
 * Composition layers `DEFAULT_DRIVER_CONFIG <- adapter.defaultDriver <- spec.driver`
 * at runtime so operator specs stay sparse and adapter upgrades apply cleanly.
 */
export interface AdapterDefaultDriverConfig {
  readonly idleHeartbeatSeconds: number;
  readonly maxIdleHeartbeatSeconds: number;
  readonly activeWorkspaceFollowupSeconds: number;
  readonly activeWorkspaceMaxIdleSeconds: number;
  readonly maxScheduleWakeupSeconds: number;
  readonly shortActionWaitMs: number;
  readonly prePlanDelayMs: number;
  readonly reflexEnabled: boolean;
  readonly reflexCooldownSeconds: number;
  readonly idleWakeupEscalateConsecutive: number;
  readonly idleWakeupEscalateWindowSeconds: number;
  readonly emergencyFastRouting: boolean;
  readonly hazardQuietMs: number;
  readonly hazardRecoveryFallbackMs: number;
  readonly sequenceDefaultOnError: SequenceErrorPolicy;
  readonly modeDefaults?: Readonly<
    Partial<Record<ModeDefaultTrigger, ReasoningMode>>
  >;
  readonly skillDerivationEnabled?: boolean;
}

/** Fully resolved runtime driver configuration after 3-layer merging. */
export interface ResolvedDriverConfig {
  readonly idleHeartbeatSeconds: number;
  readonly maxIdleHeartbeatSeconds: number;
  readonly activeWorkspaceFollowupSeconds: number;
  readonly activeWorkspaceMaxIdleSeconds: number;
  readonly maxScheduleWakeupSeconds: number;
  readonly shortActionWaitMs: number;
  readonly prePlanDelayMs: number;
  readonly modeDefaults: Readonly<Record<ModeDefaultTrigger, ReasoningMode>>;
  readonly reflexEnabled: boolean;
  readonly reflexCooldownSeconds: number;
  readonly skillDerivationEnabled: boolean;
  readonly idleWakeupEscalateConsecutive: number;
  readonly idleWakeupEscalateWindowSeconds: number;
  readonly emergencyFastRouting: boolean;
  readonly hazardQuietMs: number;
  readonly hazardRecoveryFallbackMs: number;
  readonly sequenceDefaultOnError: SequenceErrorPolicy;
}

export interface SessionSpec {
  /** Control-plane identity; stored as one directory under `sessions/`. */
  readonly sessionKey: string;
  readonly profileId: string;
  readonly profileRevision: number;
  /** Must be enabled in the F2 package lifecycle at start time. */
  readonly packageId: string;
  /**
   * Optional pinned adapter package version (for example `"0.1.0"` or `"0.1.1"`).
   * When omitted on new sessions, SessionService binds the package's default
   * version at creation time; legacy specs without it are backfilled on load.
   */
  readonly adapterVersion?: string;
  /** Validated by the adapter module's connection schema before use. */
  readonly connection: unknown;
  /** Operator-declared stable world/save identity. */
  readonly worldKey: string;
  readonly brief?: SessionBrief;
  readonly limits: SessionLimits;
  readonly grants: SessionGrants;
  readonly driver: DriverConfig;
  /**
   * Operator-only local debugging. Disabled by default; enabling it records
   * exact model inputs/outputs for this Session. It never changes Agent
   * behavior or grants.
   */
  readonly debug?: SessionDebugConfig;
  /**
   * Optional per-Session brief pre-action thought projection. Disabled by
   * default; when enabled, appends a stable prompt rule and emits bounded
   * pre-execution thoughts over the read-only observer stream.
   */
  readonly actionThought?: SessionActionThoughtConfig;
  /** Enables factual session affect projections and stage reviews. */
  readonly affect?: SessionAffectConfig;
  /**
   * Optional per-Session untrusted external ambient signals. Disabled by
   * default; never wakes a Run or writes to persistent memory/workspace.
   */
  readonly externalSignals?: SessionExternalSignalsConfig;
  /**
   * Optional per-Session health monitoring and automatic reconnect/restart on
   * runtime or adapter errors. Disabled by default; never makes gameplay
   * decisions or overrides explicit operator stop/pause actions.
   */
  readonly supervision?: SessionSupervisionConfig;
  /**
   * Optional macro-retrospective trigger switches, cooldown, and built-in
   * timing thresholds. Omitted fields inherit adapter defaults at runtime,
   * then built-in defaults.
   */
  readonly retrospective?: SessionRetrospectiveConfig;
}

export interface SessionSupervisionConfig {
  /** Master switch; defaults to false. */
  readonly enabled: boolean;
  /** Adapter health check interval in seconds (2..300); defaults to 5. */
  readonly healthCheckIntervalSeconds?: number;
  /** Initial backoff before reconnect/restart in seconds (1..300); defaults to 5. */
  readonly initialBackoffSeconds?: number;
  /** Maximum backoff ceiling in seconds (5..3600); defaults to 120. */
  readonly maxBackoffSeconds?: number;
  /** Max consecutive recovery attempts (0 = unlimited, 1..100); defaults to 10. */
  readonly maxAttempts?: number;
  /** Continuous healthy duration in seconds to reset attempts & backoff (10..3600); defaults to 60. */
  readonly stableResetSeconds?: number;
  /** Also trigger a guarded restart when Driver hits maxConsecutiveFailedRuns; defaults to false. */
  readonly restartOnDriverLimit?: boolean;
}

export interface SessionDebugConfig {
  /** Record exact LLM request/response files under the Session directory. */
  readonly llmTrace?: boolean;
  /** Record per-Session Skill invocation and failure-rate metrics under the Session directory. */
  readonly skillMetrics?: boolean;
}

export interface SessionAffectConfig {
  /** Enables affect observations and review signals. Defaults to false. */
  readonly enabled: boolean;
  /** Online minutes without progress, 1..240. Defaults to 15. */
  readonly stallOnlineMinutes?: number;
  /** Active runs without progress, 2..50. Defaults to 6. */
  readonly stallRuns?: number;
  /** Frustration threshold when stalled, 0.1..1. Defaults to 0.65. */
  readonly frustrationReviewThreshold?: number;
  /** Boredom threshold when stalled, 0.1..1. Defaults to 0.75. */
  readonly boredomReviewThreshold?: number;
  /** Minimum online cooldown in minutes, 5..240. Defaults to 20. */
  readonly reviewCooldownMinMinutes?: number;
  /** Maximum online cooldown in minutes, 5..240 and at least the minimum. Defaults to 35. */
  readonly reviewCooldownMaxMinutes?: number;
  /** Minimum active runs between reviews, 1..50. Defaults to 8. */
  readonly reviewCooldownRuns?: number;
  /** Online minutes before an overdue stage review, 5..480. Defaults to 45. */
  readonly overdueStageMinutes?: number;
}

export interface SessionActionThoughtConfig {
  /** Master switch; defaults to false. */
  readonly enabled: boolean;
  /** Maximum Unicode characters to project (10..200); defaults to 50. */
  readonly maxChars?: number;
  /** Optional operator style guidance appended to the stable system prompt. */
  readonly promptGuidance?: string;
  /** Whether text-only steps also emit truncated assistant.content; defaults to true. */
  readonly emitOnTextOnlyStep?: boolean;
}

export interface SessionExternalSignalsConfig {
  /** Master switch; defaults to false. */
  readonly enabled: boolean;
  /** Registered channel id (e.g. "http_inbox"); required when enabled=true. */
  readonly channelId?: string;
  /** Operator guidance rendered in the ephemeral tail above sampled items. */
  readonly promptGuidance?: string;
  /** Periodic sampling interval in seconds (5..3600); defaults to 60. */
  readonly sampleIntervalSeconds?: number;
  /** Maximum latest items sampled per tick (1..20); defaults to 3. */
  readonly maxItemsPerSample?: number;
  /** Item and pending batch TTL in seconds (10..3600); defaults to 120. */
  readonly itemTtlSeconds?: number;
  /** In-memory channel buffer capacity (1..512); defaults to 64. */
  readonly maxBufferSize?: number;
  /** Opaque channel-specific configuration validated by the channel itself. */
  readonly channelConfig?: Readonly<Record<string, unknown>>;
}

export interface PersistedSessionSpec extends SessionSpec {
  /**
   * Partition resolved from the trusted Profile revision when the Session was
   * created. Later Profile edits never migrate or merge it, and restarts use
   * this persisted value instead of re-resolving the current Profile.
   */
  readonly memoryPartition: MemoryPartitionScope;
  readonly createdAt: string;
  readonly revision: number;
}

export const DEFAULT_SESSION_LIMITS = Object.freeze({
  maxRunsPerHour: 120,
  maxConsecutiveFailedRuns: 5,
  maxPendingEvents: 256,
});

/**
 * Short idle heartbeat: a text-only Run without a pending execution or an
 * Agent wakeup gets another thinking opportunity soon. Run limits and the
 * doubling backoff still bound the rate.
 */
export const DEFAULT_IDLE_HEARTBEAT_SECONDS = 10;
export const DEFAULT_SHORT_ACTION_WAIT_MS = 6_000;
/**
 * Quiet runtime before one non-blocking `pre_plan` lookahead Run while an
 * execution is in flight. Production telemetry showed the former 20 s value
 * firing `pre_plan` on many executions that finished on their own shortly
 * after, so the default is raised to 45 s.
 */
export const DEFAULT_PRE_PLAN_DELAY_MS = 45_000;
export const DEFAULT_MAX_IDLE_HEARTBEAT_SECONDS = 1_800;
export const DEFAULT_ACTIVE_WORKSPACE_FOLLOWUP_SECONDS = 3;
export const DEFAULT_ACTIVE_WORKSPACE_MAX_IDLE_SECONDS = 30;
export const DEFAULT_MAX_SCHEDULE_WAKEUP_SECONDS = 120;
export const DEFAULT_REFLEX_COOLDOWN_SECONDS = 5;
export const DEFAULT_IDLE_WAKEUP_ESCALATE_CONSECUTIVE = 2;
export const DEFAULT_IDLE_WAKEUP_ESCALATE_WINDOW_SECONDS = 180;
export const DEFAULT_EMERGENCY_FAST_ROUTING = true;
export const DEFAULT_HAZARD_QUIET_MS = 20_000;
export const DEFAULT_HAZARD_RECOVERY_FALLBACK_MS = 120_000;
export const DEFAULT_SEQUENCE_ON_ERROR: SequenceErrorPolicy = "stop";

export const DEFAULT_MODE_DEFAULTS: Readonly<
  Record<ModeDefaultTrigger, ReasoningMode>
> = Object.freeze({
  first_run: "deliberate",
  execution_completed: "fast",
  execution_failed: "fast",
  operator_message: "deliberate",
  agent_wakeup: "fast",
  idle_heartbeat: "fast",
});

/** Canonical Layer-1 fallback values when neither adapter nor Session Spec sets a field. */
export const DEFAULT_DRIVER_CONFIG: Readonly<ResolvedDriverConfig> =
  Object.freeze({
    idleHeartbeatSeconds: DEFAULT_IDLE_HEARTBEAT_SECONDS,
    maxIdleHeartbeatSeconds: DEFAULT_MAX_IDLE_HEARTBEAT_SECONDS,
    activeWorkspaceFollowupSeconds: DEFAULT_ACTIVE_WORKSPACE_FOLLOWUP_SECONDS,
    activeWorkspaceMaxIdleSeconds: DEFAULT_ACTIVE_WORKSPACE_MAX_IDLE_SECONDS,
    maxScheduleWakeupSeconds: DEFAULT_MAX_SCHEDULE_WAKEUP_SECONDS,
    shortActionWaitMs: DEFAULT_SHORT_ACTION_WAIT_MS,
    prePlanDelayMs: DEFAULT_PRE_PLAN_DELAY_MS,
    modeDefaults: DEFAULT_MODE_DEFAULTS,
    reflexEnabled: true,
    reflexCooldownSeconds: DEFAULT_REFLEX_COOLDOWN_SECONDS,
    skillDerivationEnabled: false,
    idleWakeupEscalateConsecutive: DEFAULT_IDLE_WAKEUP_ESCALATE_CONSECUTIVE,
    idleWakeupEscalateWindowSeconds: DEFAULT_IDLE_WAKEUP_ESCALATE_WINDOW_SECONDS,
    emergencyFastRouting: DEFAULT_EMERGENCY_FAST_ROUTING,
    hazardQuietMs: DEFAULT_HAZARD_QUIET_MS,
    hazardRecoveryFallbackMs: DEFAULT_HAZARD_RECOVERY_FALLBACK_MS,
    sequenceDefaultOnError: DEFAULT_SEQUENCE_ON_ERROR,
  });

export class CompositionStoreError extends Error {
  readonly code:
    | "invalid_input"
    | "not_found"
    | "already_exists"
    | "revision_conflict"
    | "corrupt";

  constructor(
    code: CompositionStoreError["code"],
    message: string
  ) {
    super(message);
    this.name = "CompositionStoreError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function readState(
  path: string,
  label: string
): Promise<unknown | undefined> {
  try {
    return await readJsonFile(path);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CompositionStoreError("corrupt", `${label} is not valid JSON`);
    }
    throw error;
  }
}

function invalid(message: string): never {
  throw new CompositionStoreError("invalid_input", message);
}

function assertNoCollidingSegment(
  directory: string,
  value: string,
  field: string,
  suffix = ""
): void {
  try {
    assertNoCaseCollision(directory, value, field, suffix);
  } catch (error) {
    invalid(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Rejects lone UTF-16 surrogates and NUL so persisted text round-trips
 * byte-for-byte through JSON and every downstream consumer.
 */
function assertWellFormed(value: string, field: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) {
      invalid(`${field} must not contain NUL`);
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        invalid(`${field} contains an unpaired surrogate`);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      invalid(`${field} contains an unpaired surrogate`);
    }
  }
}

function assertText(
  value: unknown,
  field: string,
  maxLength: number,
  options: { readonly allowEmpty: boolean }
): string {
  if (typeof value !== "string") {
    invalid(`${field} must be a string`);
  }
  if (!options.allowEmpty && value.trim().length === 0) {
    invalid(`${field} must not be empty`);
  }
  if (value.length > maxLength) {
    invalid(`${field} must be at most ${maxLength} characters`);
  }
  assertWellFormed(value, field);
  return value;
}

function assertIdentifier(value: unknown, field: string): string {
  if (typeof value !== "string") {
    invalid(`${field} must be a string`);
  }
  try {
    return assertSafePathSegment(value, field);
  } catch (error) {
    invalid(error instanceof Error ? error.message : String(error));
  }
}

function assertPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalid(`${field} must be a positive integer`);
  }
  return value;
}

function assertStringArray(
  value: unknown,
  field: string,
  maxEntries: number,
  maxLength: number
): readonly string[] {
  if (!Array.isArray(value)) {
    invalid(`${field} must be an array`);
  }
  if (value.length > maxEntries) {
    invalid(`${field} must contain at most ${maxEntries} entries`);
  }
  return value.map((entry, index) =>
    assertText(entry, `${field}[${index}]`, maxLength, { allowEmpty: false })
  );
}

function validateProvider(value: unknown): ProviderConfigRef {
  if (!isRecord(value)) {
    invalid("models.provider must be an object");
  }
  const providerId = assertText(
    value.providerId,
    "models.provider.providerId",
    256,
    { allowEmpty: false }
  );
  if (value.baseUrl === undefined) {
    return { providerId };
  }
  const baseUrl = assertText(
    value.baseUrl,
    "models.provider.baseUrl",
    2_048,
    { allowEmpty: false }
  );
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return invalid("models.provider.baseUrl must be an absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    invalid("models.provider.baseUrl must use http or https");
  }
  return { providerId, baseUrl };
}

/**
 * Accepts only plain JSON values. Functions, symbols, undefined, non-finite
 * numbers and cycles are rejected instead of silently dropped by a
 * JSON round-trip, so the persisted template is exactly the validated input.
 */
function assertJsonValue(value: unknown, field: string, depth: number): void {
  if (depth > 16) {
    invalid(`${field} is nested too deeply`);
  }
  if (value === null) {
    return;
  }
  if (
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      invalid(`${field} must not contain non-finite numbers`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertJsonValue(entry, `${field}[${index}]`, depth + 1)
    );
    return;
  }
  if (isRecord(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      invalid(`${field} must contain only plain JSON objects`);
    }
    for (const [key, entry] of Object.entries(value)) {
      assertJsonValue(entry, `${field}.${key}`, depth + 1);
    }
    return;
  }
  invalid(`${field} must contain only JSON values`);
}

function validateTemplate(
  value: unknown,
  field: string
): Partial<ReasoningProfileTemplate> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return invalid(`${field} must be an object`);
  }
  assertJsonValue(value, field, 0);
  if (value.thinkingGuidance !== undefined) {
    assertText(
      value.thinkingGuidance,
      `${field}.thinkingGuidance`,
      MAX_THINKING_GUIDANCE_CHARS,
      { allowEmpty: true }
    );
  }
  // Deep semantic validation belongs to buildReasoningProfiles; this store
  // only guarantees that a persisted template can be read back unchanged.
  return structuredClone(value) as Partial<ReasoningProfileTemplate>;
}

export function validateAgentProfileDraft(
  input: unknown
): AgentProfileDraft {
  if (!isRecord(input)) {
    invalid("profile must be an object");
  }
  const profileId = assertIdentifier(input.profileId, "profileId");
  const displayName = assertText(
    input.displayName,
    "displayName",
    MAX_DISPLAY_NAME_CHARS,
    { allowEmpty: false }
  );
  const persona = assertText(input.persona, "persona", MAX_PERSONA_CHARS, {
    allowEmpty: true,
  });
  const locale =
    input.locale === undefined
      ? undefined
      : assertText(input.locale, "locale", 64, { allowEmpty: false });
  if (!isRecord(input.models)) {
    invalid("models must be an object");
  }
  const fast = assertText(input.models.fast, "models.fast", 256, {
    allowEmpty: false,
  });
  const deliberate = assertText(
    input.models.deliberate,
    "models.deliberate",
    256,
    { allowEmpty: false }
  );
  const fastTemplate = validateTemplate(
    input.models.fastTemplate,
    "models.fastTemplate"
  );
  const deliberateTemplate = validateTemplate(
    input.models.deliberateTemplate,
    "models.deliberateTemplate"
  );
  const retrospectiveTemplate = validateTemplate(
    input.models.retrospectiveTemplate,
    "models.retrospectiveTemplate"
  );
  const memoryScope: MemoryScope =
    input.memoryScope === undefined
      ? "per_session"
      : input.memoryScope === "per_session" ||
          input.memoryScope === "per_world" ||
          input.memoryScope === "shared_across_worlds"
        ? input.memoryScope
        : invalid(
            "memoryScope must be per_session, per_world or shared_across_worlds"
          );
  return {
    profileId,
    displayName,
    persona,
    ...(locale === undefined ? {} : { locale }),
    models: {
      provider: validateProvider(input.models.provider),
      fast,
      deliberate,
      ...(fastTemplate === undefined ? {} : { fastTemplate }),
      ...(deliberateTemplate === undefined ? {} : { deliberateTemplate }),
      ...(retrospectiveTemplate === undefined ? {} : { retrospectiveTemplate }),
    },
    memoryScope,
  };
}

export function validateProfileSecret(input: unknown): ProfileSecret {
  if (!isRecord(input)) {
    invalid("profile secret must be an object");
  }
  if (input.apiKey === undefined) {
    return {};
  }
  return {
    apiKey: assertText(input.apiKey, "secret.apiKey", 16_384, {
      allowEmpty: true,
    }),
  };
}

function parseSecret(value: unknown, field: string): ProfileSecret {
  try {
    return validateProfileSecret(value);
  } catch (error) {
    throw new CompositionStoreError(
      "corrupt",
      `${field} is invalid: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function validateLimits(value: unknown): SessionLimits {
  if (!isRecord(value)) {
    invalid("limits must be an object");
  }
  const maxRunsPerHour =
    value.maxRunsPerHour === undefined
      ? undefined
      : assertPositiveInteger(value.maxRunsPerHour, "limits.maxRunsPerHour");
  const maxTokensPerHour =
    value.maxTokensPerHour === undefined
      ? undefined
      : assertPositiveInteger(
          value.maxTokensPerHour,
          "limits.maxTokensPerHour"
        );
  const maxCostPerDay =
    value.maxCostPerDay === undefined
      ? undefined
      : assertPositiveInteger(value.maxCostPerDay, "limits.maxCostPerDay");
  const maxConsecutiveFailedRuns =
    value.maxConsecutiveFailedRuns === undefined
      ? undefined
      : assertPositiveInteger(
          value.maxConsecutiveFailedRuns,
          "limits.maxConsecutiveFailedRuns"
        );
  const maxPendingEvents =
    value.maxPendingEvents === undefined
      ? undefined
      : assertPositiveInteger(
          value.maxPendingEvents,
          "limits.maxPendingEvents"
        );
  return {
    ...(maxRunsPerHour === undefined ? {} : { maxRunsPerHour }),
    ...(maxTokensPerHour === undefined ? {} : { maxTokensPerHour }),
    ...(maxCostPerDay === undefined ? {} : { maxCostPerDay }),
    ...(maxConsecutiveFailedRuns === undefined
      ? {}
      : { maxConsecutiveFailedRuns }),
    ...(maxPendingEvents === undefined ? {} : { maxPendingEvents }),
  };
}

function validateBrief(value: unknown): SessionBrief | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    invalid("brief must be an object");
  }
  let goal: SessionGoal | undefined;
  if (value.goal !== undefined) {
    if (!isRecord(value.goal)) {
      invalid("brief.goal must be an object");
    }
    goal = {
      description: assertText(
        value.goal.description,
        "brief.goal.description",
        MAX_GOAL_CHARS,
        { allowEmpty: false }
      ),
      ...(value.goal.constraints === undefined
        ? {}
        : {
            constraints: assertStringArray(
              value.goal.constraints,
              "brief.goal.constraints",
              MAX_CONSTRAINTS,
              MAX_CONSTRAINT_CHARS
            ),
          }),
    };
  }
  const note =
    value.note === undefined
      ? undefined
      : assertText(value.note, "brief.note", MAX_BRIEF_NOTE_CHARS, {
          allowEmpty: false,
        });
  return {
    ...(goal === undefined ? {} : { goal }),
    ...(note === undefined ? {} : { note }),
  };
}

function validateGrants(value: unknown): SessionGrants {
  if (!isRecord(value)) {
    invalid("grants must be an object");
  }
  const allowedNamespaces = assertStringArray(
    value.allowedNamespaces,
    "grants.allowedNamespaces",
    64,
    128
  );
  if (value.effectLimits === undefined) {
    return { allowedNamespaces };
  }
  if (!isRecord(value.effectLimits)) {
    invalid("grants.effectLimits must be an object");
  }
  const effectLimits: Record<string, number> = {};
  for (const [key, amount] of Object.entries(value.effectLimits)) {
    assertText(key, "grants.effectLimits key", 128, { allowEmpty: false });
    effectLimits[key] = assertPositiveInteger(
      amount,
      `grants.effectLimits.${key}`
    );
  }
  return { allowedNamespaces, effectLimits };
}

const ADAPTER_DEFAULT_DRIVER_REQUIRED_KEYS = [
  "idleHeartbeatSeconds",
  "maxIdleHeartbeatSeconds",
  "activeWorkspaceFollowupSeconds",
  "activeWorkspaceMaxIdleSeconds",
  "maxScheduleWakeupSeconds",
  "shortActionWaitMs",
  "prePlanDelayMs",
  "reflexEnabled",
  "reflexCooldownSeconds",
  "idleWakeupEscalateConsecutive",
  "idleWakeupEscalateWindowSeconds",
  "emergencyFastRouting",
  "hazardQuietMs",
  "hazardRecoveryFallbackMs",
  "sequenceDefaultOnError",
] as const;

const ADAPTER_DEFAULT_DRIVER_ALLOWED_KEYS = new Set<string>([
  ...ADAPTER_DEFAULT_DRIVER_REQUIRED_KEYS,
  "modeDefaults",
  "skillDerivationEnabled",
]);

function validateDriverConfigFields(
  value: unknown,
  prefix: string
): DriverConfig {
  if (!isRecord(value)) {
    invalid(`${prefix} must be an object`);
  }
  const seconds = (field: string, allowZero: boolean): number | undefined => {
    const raw = value[field];
    if (raw === undefined) {
      return undefined;
    }
    if (
      typeof raw !== "number" ||
      !Number.isSafeInteger(raw) ||
      (allowZero ? raw < 0 : raw < 1)
    ) {
      invalid(
        `${prefix}.${field} must be a ${allowZero ? "non-negative" : "positive"} integer`
      );
    }
    return raw;
  };
  const optionalBool = (field: string): boolean | undefined => {
    const raw = value[field];
    if (raw === undefined) return undefined;
    if (typeof raw !== "boolean") {
      invalid(`${prefix}.${field} must be a boolean`);
    }
    return raw;
  };
  const idleHeartbeatSeconds = seconds("idleHeartbeatSeconds", true);
  const maxIdleHeartbeatSeconds = seconds("maxIdleHeartbeatSeconds", false);
  const activeWorkspaceFollowupSeconds =
    value.activeWorkspaceFollowupSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.activeWorkspaceFollowupSeconds,
          `${prefix}.activeWorkspaceFollowupSeconds`,
          0,
          3_600
        );
  const activeWorkspaceMaxIdleSeconds =
    value.activeWorkspaceMaxIdleSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.activeWorkspaceMaxIdleSeconds,
          `${prefix}.activeWorkspaceMaxIdleSeconds`,
          1,
          86_400
        );
  const maxScheduleWakeupSeconds =
    value.maxScheduleWakeupSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.maxScheduleWakeupSeconds,
          `${prefix}.maxScheduleWakeupSeconds`,
          1,
          3_600
        );
  const shortActionWaitMs =
    value.shortActionWaitMs === undefined
      ? undefined
      : assertBoundedInteger(
          value.shortActionWaitMs,
          `${prefix}.shortActionWaitMs`,
          0,
          20_000
        );
  const prePlanDelayMs =
    value.prePlanDelayMs === undefined
      ? undefined
      : assertBoundedInteger(
          value.prePlanDelayMs,
          `${prefix}.prePlanDelayMs`,
          0,
          600_000
        );
  if (
    idleHeartbeatSeconds !== undefined &&
    maxIdleHeartbeatSeconds !== undefined &&
    idleHeartbeatSeconds > maxIdleHeartbeatSeconds
  ) {
    invalid(
      `${prefix}.idleHeartbeatSeconds must not exceed maxIdleHeartbeatSeconds`
    );
  }
  if (
    activeWorkspaceFollowupSeconds !== undefined &&
    activeWorkspaceFollowupSeconds > 0 &&
    maxIdleHeartbeatSeconds !== undefined &&
    activeWorkspaceFollowupSeconds > maxIdleHeartbeatSeconds
  ) {
    invalid(
      `${prefix}.activeWorkspaceFollowupSeconds must not exceed maxIdleHeartbeatSeconds`
    );
  }
  let modeDefaults:
    | Readonly<Partial<Record<ModeDefaultTrigger, ReasoningMode>>>
    | undefined;
  if (value.modeDefaults !== undefined) {
    if (!isRecord(value.modeDefaults)) {
      invalid(`${prefix}.modeDefaults must be an object`);
    }
    const defaults: Partial<Record<ModeDefaultTrigger, ReasoningMode>> = {};
    for (const [key, mode] of Object.entries(value.modeDefaults)) {
      if (!(MODE_DEFAULT_TRIGGERS as readonly string[]).includes(key)) {
        invalid(`${prefix}.modeDefaults.${key} is not a known trigger`);
      }
      if (mode !== "fast" && mode !== "deliberate") {
        invalid(`${prefix}.modeDefaults.${key} must be fast or deliberate`);
      }
      defaults[key as ModeDefaultTrigger] = mode;
    }
    modeDefaults = defaults;
  }
  const reflexEnabled = optionalBool("reflexEnabled");
  const reflexCooldownSeconds = seconds("reflexCooldownSeconds", true);
  const skillDerivationEnabled = optionalBool("skillDerivationEnabled");
  const idleWakeupEscalateConsecutive =
    value.idleWakeupEscalateConsecutive === undefined
      ? undefined
      : assertBoundedInteger(
          value.idleWakeupEscalateConsecutive,
          `${prefix}.idleWakeupEscalateConsecutive`,
          0,
          100
        );
  const idleWakeupEscalateWindowSeconds =
    value.idleWakeupEscalateWindowSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.idleWakeupEscalateWindowSeconds,
          `${prefix}.idleWakeupEscalateWindowSeconds`,
          0,
          86_400
        );
  const emergencyFastRouting = optionalBool("emergencyFastRouting");
  const hazardQuietMs =
    value.hazardQuietMs === undefined
      ? undefined
      : assertBoundedInteger(
          value.hazardQuietMs,
          `${prefix}.hazardQuietMs`,
          0,
          600_000
        );
  const hazardRecoveryFallbackMs =
    value.hazardRecoveryFallbackMs === undefined
      ? undefined
      : assertBoundedInteger(
          value.hazardRecoveryFallbackMs,
          `${prefix}.hazardRecoveryFallbackMs`,
          0,
          600_000
        );
  let sequenceDefaultOnError: SequenceErrorPolicy | undefined;
  if (value.sequenceDefaultOnError !== undefined) {
    if (
      value.sequenceDefaultOnError !== "stop" &&
      value.sequenceDefaultOnError !== "continue"
    ) {
      invalid(`${prefix}.sequenceDefaultOnError must be "stop" or "continue"`);
    }
    sequenceDefaultOnError = value.sequenceDefaultOnError;
  }
  return {
    ...(idleHeartbeatSeconds === undefined ? {} : { idleHeartbeatSeconds }),
    ...(maxIdleHeartbeatSeconds === undefined
      ? {}
      : { maxIdleHeartbeatSeconds }),
    ...(activeWorkspaceFollowupSeconds === undefined
      ? {}
      : { activeWorkspaceFollowupSeconds }),
    ...(activeWorkspaceMaxIdleSeconds === undefined
      ? {}
      : { activeWorkspaceMaxIdleSeconds }),
    ...(maxScheduleWakeupSeconds === undefined
      ? {}
      : { maxScheduleWakeupSeconds }),
    ...(shortActionWaitMs === undefined ? {} : { shortActionWaitMs }),
    ...(prePlanDelayMs === undefined ? {} : { prePlanDelayMs }),
    ...(modeDefaults === undefined ? {} : { modeDefaults }),
    ...(reflexEnabled === undefined ? {} : { reflexEnabled }),
    ...(reflexCooldownSeconds === undefined
      ? {}
      : { reflexCooldownSeconds }),
    ...(skillDerivationEnabled === undefined
      ? {}
      : { skillDerivationEnabled }),
    ...(idleWakeupEscalateConsecutive === undefined
      ? {}
      : { idleWakeupEscalateConsecutive }),
    ...(idleWakeupEscalateWindowSeconds === undefined
      ? {}
      : { idleWakeupEscalateWindowSeconds }),
    ...(emergencyFastRouting === undefined ? {} : { emergencyFastRouting }),
    ...(hazardQuietMs === undefined ? {} : { hazardQuietMs }),
    ...(hazardRecoveryFallbackMs === undefined
      ? {}
      : { hazardRecoveryFallbackMs }),
    ...(sequenceDefaultOnError === undefined ? {} : { sequenceDefaultOnError }),
  };
}

function validateDriverConfig(value: unknown): DriverConfig {
  return validateDriverConfigFields(value, "driver");
}

/**
 * Validates that an adapter module's `defaultDriver` satisfies the fixed
 * canonical `AdapterDefaultDriverConfig` contract: all 15 required keys must be
 * present, unknown keys are rejected, and all bounds/cross-field invariants hold.
 */
export function validateAdapterDefaultDriverConfig(
  value: unknown
): AdapterDefaultDriverConfig {
  if (!isRecord(value)) {
    invalid("defaultDriver must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!ADAPTER_DEFAULT_DRIVER_ALLOWED_KEYS.has(key)) {
      invalid(`defaultDriver.${key} is not a supported field`);
    }
  }
  for (const requiredKey of ADAPTER_DEFAULT_DRIVER_REQUIRED_KEYS) {
    if (value[requiredKey] === undefined) {
      invalid(`defaultDriver.${requiredKey} is required`);
    }
  }
  const validated = validateDriverConfigFields(value, "defaultDriver");
  return {
    idleHeartbeatSeconds: validated.idleHeartbeatSeconds!,
    maxIdleHeartbeatSeconds: validated.maxIdleHeartbeatSeconds!,
    activeWorkspaceFollowupSeconds: validated.activeWorkspaceFollowupSeconds!,
    activeWorkspaceMaxIdleSeconds: validated.activeWorkspaceMaxIdleSeconds!,
    maxScheduleWakeupSeconds: validated.maxScheduleWakeupSeconds!,
    shortActionWaitMs: validated.shortActionWaitMs!,
    prePlanDelayMs: validated.prePlanDelayMs!,
    reflexEnabled: validated.reflexEnabled!,
    reflexCooldownSeconds: validated.reflexCooldownSeconds!,
    idleWakeupEscalateConsecutive: validated.idleWakeupEscalateConsecutive!,
    idleWakeupEscalateWindowSeconds: validated.idleWakeupEscalateWindowSeconds!,
    emergencyFastRouting: validated.emergencyFastRouting!,
    hazardQuietMs: validated.hazardQuietMs!,
    hazardRecoveryFallbackMs: validated.hazardRecoveryFallbackMs!,
    sequenceDefaultOnError: validated.sequenceDefaultOnError!,
    ...(validated.modeDefaults === undefined
      ? {}
      : { modeDefaults: validated.modeDefaults }),
    ...(validated.skillDerivationEnabled === undefined
      ? {}
      : { skillDerivationEnabled: validated.skillDerivationEnabled }),
  };
}

/**
 * Resolves the effective runtime driver config via 3-layer precedence:
 *   Layer 1: `DEFAULT_DRIVER_CONFIG` (Ludens built-in fallback)
 *   Layer 2: `adapterDefault` (`GameAdapterModule.defaultDriver`, optional)
 *   Layer 3: `specDriver` (`SessionSpec.driver`, sparse operator overrides)
 *
 * Preserves cross-field invariants when a sparse operator override changes only
 * one side of an idle/max-idle pair.
 */
export function resolveEffectiveDriverConfig(
  adapterDefault?: AdapterDefaultDriverConfig,
  specDriver?: DriverConfig
): ResolvedDriverConfig {
  const base = DEFAULT_DRIVER_CONFIG;
  const pick = <K extends keyof AdapterDefaultDriverConfig & keyof DriverConfig & keyof ResolvedDriverConfig>(
    key: K
  ): ResolvedDriverConfig[K] => {
    const specVal = specDriver?.[key];
    if (specVal !== undefined) {
      return specVal as ResolvedDriverConfig[K];
    }
    const adapterVal = adapterDefault?.[key];
    if (adapterVal !== undefined) {
      return adapterVal as ResolvedDriverConfig[K];
    }
    return base[key];
  };

  let idleHeartbeatSeconds = pick("idleHeartbeatSeconds");
  let maxIdleHeartbeatSeconds = pick("maxIdleHeartbeatSeconds");
  if (idleHeartbeatSeconds > maxIdleHeartbeatSeconds) {
    if (
      specDriver?.maxIdleHeartbeatSeconds !== undefined &&
      specDriver?.idleHeartbeatSeconds === undefined
    ) {
      idleHeartbeatSeconds = maxIdleHeartbeatSeconds;
    } else {
      maxIdleHeartbeatSeconds = idleHeartbeatSeconds;
    }
  }

  let activeWorkspaceFollowupSeconds = pick("activeWorkspaceFollowupSeconds");
  if (
    activeWorkspaceFollowupSeconds > 0 &&
    activeWorkspaceFollowupSeconds > maxIdleHeartbeatSeconds
  ) {
    activeWorkspaceFollowupSeconds = maxIdleHeartbeatSeconds;
  }

  const modeDefaults: Record<ModeDefaultTrigger, ReasoningMode> = {
    ...DEFAULT_MODE_DEFAULTS,
    ...(adapterDefault?.modeDefaults ?? {}),
    ...(specDriver?.modeDefaults ?? {}),
  };

  return {
    idleHeartbeatSeconds,
    maxIdleHeartbeatSeconds,
    activeWorkspaceFollowupSeconds,
    activeWorkspaceMaxIdleSeconds: pick("activeWorkspaceMaxIdleSeconds"),
    maxScheduleWakeupSeconds: pick("maxScheduleWakeupSeconds"),
    shortActionWaitMs: pick("shortActionWaitMs"),
    prePlanDelayMs: pick("prePlanDelayMs"),
    modeDefaults,
    reflexEnabled: pick("reflexEnabled"),
    reflexCooldownSeconds: pick("reflexCooldownSeconds"),
    skillDerivationEnabled: pick("skillDerivationEnabled"),
    idleWakeupEscalateConsecutive: pick("idleWakeupEscalateConsecutive"),
    idleWakeupEscalateWindowSeconds: pick("idleWakeupEscalateWindowSeconds"),
    emergencyFastRouting: pick("emergencyFastRouting"),
    hazardQuietMs: pick("hazardQuietMs"),
    hazardRecoveryFallbackMs: pick("hazardRecoveryFallbackMs"),
    sequenceDefaultOnError: pick("sequenceDefaultOnError"),
  };
}

function assertJsonConnection(value: unknown): unknown {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    invalid("connection must be JSON-serializable");
  }
  if (text === undefined) {
    invalid("connection must be a JSON value");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_CONNECTION_BYTES) {
    invalid(
      `connection must be at most ${MAX_CONNECTION_BYTES} bytes when serialized`
    );
  }
  return JSON.parse(text) as unknown;
}

function validateSessionDebug(value: unknown): SessionDebugConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid("debug must be an object");
  for (const key of Object.keys(value)) {
    if (key !== "llmTrace" && key !== "skillMetrics") {
      invalid(`debug.${key} is not supported`);
    }
  }
  if (value.llmTrace !== undefined && typeof value.llmTrace !== "boolean") {
    invalid("debug.llmTrace must be a boolean");
  }
  if (
    value.skillMetrics !== undefined &&
    typeof value.skillMetrics !== "boolean"
  ) {
    invalid("debug.skillMetrics must be a boolean");
  }
  return {
    ...(value.llmTrace === undefined ? {} : { llmTrace: value.llmTrace }),
    ...(value.skillMetrics === undefined
      ? {}
      : { skillMetrics: value.skillMetrics }),
  };
}

const ACTION_THOUGHT_KEYS = new Set([
  "enabled",
  "maxChars",
  "promptGuidance",
  "emitOnTextOnlyStep",
]);

function assertBoundedInteger(
  value: unknown,
  field: string,
  min: number,
  max: number
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    invalid(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function validateAffectConfig(value: unknown): SessionAffectConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.enabled !== "boolean") invalid("affect.enabled must be a boolean");
  const bounds = {
    stallOnlineMinutes: [1, 240], stallRuns: [2, 50],
    frustrationReviewThreshold: [0.1, 1], boredomReviewThreshold: [0.1, 1],
    reviewCooldownMinMinutes: [5, 240], reviewCooldownMaxMinutes: [5, 240],
    reviewCooldownRuns: [1, 50], overdueStageMinutes: [5, 480],
  } as const;
  const numbers: Partial<Record<keyof typeof bounds, number>> = {};
  for (const [field, n] of Object.entries(value)) {
    if (field === "enabled") continue;
    if (!Object.hasOwn(bounds, field)) invalid(`affect.${field} is not supported`);
    const key = field as keyof typeof bounds;
    const [min, max] = bounds[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max ||
        (field.endsWith("Runs") && !Number.isInteger(n))) {
      invalid(`affect.${field} must be in range ${min}..${max}`);
    }
    numbers[key] = n;
  }
  const resolved = resolveAffectConfig(numbers);
  if (resolved.reviewCooldownMinMinutes > resolved.reviewCooldownMaxMinutes) invalid("affect cooldown minimum exceeds maximum");
  return { enabled: value.enabled, ...numbers };
}

function validateSessionActionThought(
  value: unknown
): SessionActionThoughtConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid("actionThought must be an object");
  for (const key of Object.keys(value)) {
    if (!ACTION_THOUGHT_KEYS.has(key)) {
      invalid(`actionThought.${key} is not supported`);
    }
  }
  if (typeof value.enabled !== "boolean") {
    invalid("actionThought.enabled must be a boolean");
  }
  const maxChars =
    value.maxChars === undefined
      ? undefined
      : assertBoundedInteger(
          value.maxChars,
          "actionThought.maxChars",
          MIN_ACTION_THOUGHT_MAX_CHARS,
          MAX_ACTION_THOUGHT_MAX_CHARS
        );
  const promptGuidance =
    value.promptGuidance === undefined
      ? undefined
      : assertText(
          value.promptGuidance,
          "actionThought.promptGuidance",
          MAX_ACTION_THOUGHT_PROMPT_CHARS,
          { allowEmpty: true }
        );
  if (
    value.emitOnTextOnlyStep !== undefined &&
    typeof value.emitOnTextOnlyStep !== "boolean"
  ) {
    invalid("actionThought.emitOnTextOnlyStep must be a boolean");
  }
  return {
    enabled: value.enabled,
    ...(maxChars === undefined ? {} : { maxChars }),
    ...(promptGuidance === undefined ? {} : { promptGuidance }),
    ...(value.emitOnTextOnlyStep === undefined
      ? {}
      : { emitOnTextOnlyStep: value.emitOnTextOnlyStep }),
  };
}

const EXTERNAL_SIGNAL_KEYS = new Set([
  "enabled",
  "channelId",
  "promptGuidance",
  "sampleIntervalSeconds",
  "maxItemsPerSample",
  "itemTtlSeconds",
  "maxBufferSize",
  "channelConfig",
]);

const EXTERNAL_SIGNAL_CHANNEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function validateSessionExternalSignals(
  value: unknown
): SessionExternalSignalsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid("externalSignals must be an object");
  for (const key of Object.keys(value)) {
    if (!EXTERNAL_SIGNAL_KEYS.has(key)) {
      invalid(`externalSignals.${key} is not supported`);
    }
  }
  if (typeof value.enabled !== "boolean") {
    invalid("externalSignals.enabled must be a boolean");
  }
  let channelId: string | undefined;
  if (value.channelId !== undefined) {
    if (
      typeof value.channelId !== "string" ||
      !EXTERNAL_SIGNAL_CHANNEL_ID_PATTERN.test(value.channelId)
    ) {
      invalid(
        "externalSignals.channelId must be a 1-64 char lowercase identifier"
      );
    }
    channelId = value.channelId;
  }
  if (value.enabled && channelId === undefined) {
    invalid("externalSignals.channelId is required when enabled is true");
  }
  const promptGuidance =
    value.promptGuidance === undefined
      ? undefined
      : assertText(
          value.promptGuidance,
          "externalSignals.promptGuidance",
          MAX_EXTERNAL_SIGNAL_PROMPT_CHARS,
          { allowEmpty: true }
        );
  const sampleIntervalSeconds =
    value.sampleIntervalSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.sampleIntervalSeconds,
          "externalSignals.sampleIntervalSeconds",
          5,
          3_600
        );
  const maxItemsPerSample =
    value.maxItemsPerSample === undefined
      ? undefined
      : assertBoundedInteger(
          value.maxItemsPerSample,
          "externalSignals.maxItemsPerSample",
          1,
          20
        );
  const itemTtlSeconds =
    value.itemTtlSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.itemTtlSeconds,
          "externalSignals.itemTtlSeconds",
          10,
          3_600
        );
  const maxBufferSize =
    value.maxBufferSize === undefined
      ? undefined
      : assertBoundedInteger(
          value.maxBufferSize,
          "externalSignals.maxBufferSize",
          1,
          512
        );
  let channelConfig: Readonly<Record<string, unknown>> | undefined;
  if (value.channelConfig !== undefined) {
    if (!isRecord(value.channelConfig)) {
      invalid("externalSignals.channelConfig must be an object");
    }
    assertJsonValue(value.channelConfig, "externalSignals.channelConfig", 0);
    channelConfig = structuredClone(value.channelConfig);
  }
  return {
    enabled: value.enabled,
    ...(channelId === undefined ? {} : { channelId }),
    ...(promptGuidance === undefined ? {} : { promptGuidance }),
    ...(sampleIntervalSeconds === undefined ? {} : { sampleIntervalSeconds }),
    ...(maxItemsPerSample === undefined ? {} : { maxItemsPerSample }),
    ...(itemTtlSeconds === undefined ? {} : { itemTtlSeconds }),
    ...(maxBufferSize === undefined ? {} : { maxBufferSize }),
    ...(channelConfig === undefined ? {} : { channelConfig }),
  };
}

const SUPERVISION_KEYS = new Set([
  "enabled",
  "healthCheckIntervalSeconds",
  "initialBackoffSeconds",
  "maxBackoffSeconds",
  "maxAttempts",
  "stableResetSeconds",
  "restartOnDriverLimit",
]);

function validateSessionSupervision(
  value: unknown
): SessionSupervisionConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid("supervision must be an object");
  for (const key of Object.keys(value)) {
    if (!SUPERVISION_KEYS.has(key)) {
      invalid(`supervision.${key} is not supported`);
    }
  }
  if (typeof value.enabled !== "boolean") {
    invalid("supervision.enabled must be a boolean");
  }
  const healthCheckIntervalSeconds =
    value.healthCheckIntervalSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.healthCheckIntervalSeconds,
          "supervision.healthCheckIntervalSeconds",
          2,
          300
        );
  const initialBackoffSeconds =
    value.initialBackoffSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.initialBackoffSeconds,
          "supervision.initialBackoffSeconds",
          1,
          300
        );
  const maxBackoffSeconds =
    value.maxBackoffSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.maxBackoffSeconds,
          "supervision.maxBackoffSeconds",
          5,
          3_600
        );
  if (
    initialBackoffSeconds !== undefined &&
    maxBackoffSeconds !== undefined &&
    initialBackoffSeconds > maxBackoffSeconds
  ) {
    invalid(
      "supervision.initialBackoffSeconds must not exceed maxBackoffSeconds"
    );
  }
  const maxAttempts =
    value.maxAttempts === undefined
      ? undefined
      : assertBoundedInteger(
          value.maxAttempts,
          "supervision.maxAttempts",
          0,
          100
        );
  const stableResetSeconds =
    value.stableResetSeconds === undefined
      ? undefined
      : assertBoundedInteger(
          value.stableResetSeconds,
          "supervision.stableResetSeconds",
          10,
          3_600
        );
  if (
    value.restartOnDriverLimit !== undefined &&
    typeof value.restartOnDriverLimit !== "boolean"
  ) {
    invalid("supervision.restartOnDriverLimit must be a boolean");
  }
  return {
    enabled: value.enabled,
    ...(healthCheckIntervalSeconds === undefined
      ? {}
      : { healthCheckIntervalSeconds }),
    ...(initialBackoffSeconds === undefined ? {} : { initialBackoffSeconds }),
    ...(maxBackoffSeconds === undefined ? {} : { maxBackoffSeconds }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(stableResetSeconds === undefined ? {} : { stableResetSeconds }),
    ...(value.restartOnDriverLimit === undefined
      ? {}
      : { restartOnDriverLimit: value.restartOnDriverLimit }),
  };
}

const RETROSPECTIVE_KEYS = new Set([
  "enabled",
  "items",
  "minIntervalMs",
  "builtInThresholds",
]);

const RETROSPECTIVE_THRESHOLD_KEYS = new Set([
  "minOnlineMs",
  "cooldownOnlineMs",
  "stageStalledMs",
]);

function validateSessionRetrospective(
  value: unknown
): SessionRetrospectiveConfig | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) invalid("retrospective must be an object");
  for (const key of Object.keys(value)) {
    if (!RETROSPECTIVE_KEYS.has(key)) {
      invalid(`retrospective.${key} is not supported`);
    }
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    invalid("retrospective.enabled must be a boolean");
  }
  let items: Readonly<Record<string, boolean>> | undefined;
  if (value.items !== undefined) {
    if (!isRecord(value.items)) {
      invalid("retrospective.items must be an object");
    }
    const entries = Object.entries(value.items);
    if (entries.length > 64) {
      invalid("retrospective.items must contain at most 64 entries");
    }
    const parsed: Record<string, boolean> = {};
    for (const [itemId, flag] of entries) {
      if (itemId.trim().length === 0 || itemId.length > 128) {
        invalid(`retrospective.items.${itemId} must be a non-empty identifier`);
      }
      if (typeof flag !== "boolean") {
        invalid(`retrospective.items.${itemId} must be a boolean`);
      }
      parsed[itemId] = flag;
    }
    items = parsed;
  }
  const minIntervalMs =
    value.minIntervalMs === undefined
      ? undefined
      : assertBoundedInteger(
          value.minIntervalMs,
          "retrospective.minIntervalMs",
          0,
          86_400_000
        );
  let builtInThresholds:
    | SessionRetrospectiveConfig["builtInThresholds"]
    | undefined;
  if (value.builtInThresholds !== undefined) {
    if (!isRecord(value.builtInThresholds)) {
      invalid("retrospective.builtInThresholds must be an object");
    }
    for (const key of Object.keys(value.builtInThresholds)) {
      if (!RETROSPECTIVE_THRESHOLD_KEYS.has(key)) {
        invalid(`retrospective.builtInThresholds.${key} is not supported`);
      }
    }
    const minOnlineMs =
      value.builtInThresholds.minOnlineMs === undefined
        ? undefined
        : assertBoundedInteger(
            value.builtInThresholds.minOnlineMs,
            "retrospective.builtInThresholds.minOnlineMs",
            60_000,
            86_400_000
          );
    const cooldownOnlineMs =
      value.builtInThresholds.cooldownOnlineMs === undefined
        ? undefined
        : assertBoundedInteger(
            value.builtInThresholds.cooldownOnlineMs,
            "retrospective.builtInThresholds.cooldownOnlineMs",
            60_000,
            86_400_000
          );
    const stageStalledMs =
      value.builtInThresholds.stageStalledMs === undefined
        ? undefined
        : assertBoundedInteger(
            value.builtInThresholds.stageStalledMs,
            "retrospective.builtInThresholds.stageStalledMs",
            60_000,
            86_400_000
          );
    builtInThresholds = {
      ...(minOnlineMs === undefined ? {} : { minOnlineMs }),
      ...(cooldownOnlineMs === undefined ? {} : { cooldownOnlineMs }),
      ...(stageStalledMs === undefined ? {} : { stageStalledMs }),
    };
  }
  return {
    ...(value.enabled === undefined ? {} : { enabled: value.enabled }),
    ...(items === undefined ? {} : { items }),
    ...(minIntervalMs === undefined ? {} : { minIntervalMs }),
    ...(builtInThresholds === undefined ? {} : { builtInThresholds }),
  };
}

export function validateSessionSpec(input: unknown): SessionSpec {
  if (!isRecord(input)) {
    invalid("session spec must be an object");
  }
  const sessionKey = assertIdentifier(input.sessionKey, "sessionKey");
  const profileId = assertIdentifier(input.profileId, "profileId");
  const profileRevision = assertPositiveInteger(
    input.profileRevision,
    "profileRevision"
  );
  const packageId = assertIdentifier(input.packageId, "packageId");
  const rawAdapterVersion = input.adapterVersion;
  let adapterVersion: string | undefined;
  if (rawAdapterVersion !== undefined) {
    if (
      typeof rawAdapterVersion !== "string" ||
      !/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(rawAdapterVersion)
    ) {
      invalid("adapterVersion must be a valid version string");
    }
    adapterVersion = rawAdapterVersion;
  }
  const worldKey = assertIdentifier(input.worldKey, "worldKey");
  const connection = assertJsonConnection(input.connection);
  const brief = validateBrief(input.brief);
  const debug = validateSessionDebug(input.debug);
  const affect = validateAffectConfig(input.affect);
  const actionThought = validateSessionActionThought(input.actionThought);
  const externalSignals = validateSessionExternalSignals(input.externalSignals);
  const supervision = validateSessionSupervision(input.supervision);
  const retrospective = validateSessionRetrospective(input.retrospective);
  return {
    sessionKey,
    profileId,
    profileRevision,
    packageId,
    ...(adapterVersion === undefined ? {} : { adapterVersion }),
    connection,
    worldKey,
    ...(brief === undefined ? {} : { brief }),
    ...(debug === undefined ? {} : { debug }),
    ...(affect === undefined ? {} : { affect }),
    ...(actionThought === undefined ? {} : { actionThought }),
    ...(externalSignals === undefined ? {} : { externalSignals }),
    ...(supervision === undefined ? {} : { supervision }),
    ...(retrospective === undefined ? {} : { retrospective }),
    limits: validateLimits(input.limits),
    grants: validateGrants(input.grants),
    driver: validateDriverConfig(input.driver),
  };
}

/**
 * Maps the profile's Memory scope to the F1 partition key. Only trusted
 * configuration participates: model arguments and Session Briefs never
 * select or widen the scope.
 */
export function resolveMemoryPartition(
  profile: Pick<AgentProfile, "profileId" | "memoryScope">,
  worldKey: string,
  sessionKey?: string
): MemoryPartitionScope {
  if (
    typeof profile !== "object" ||
    profile === null ||
    (profile.memoryScope !== "per_session" &&
      profile.memoryScope !== "per_world" &&
      profile.memoryScope !== "shared_across_worlds")
  ) {
    invalid(
      "profile.memoryScope must be per_session, per_world or shared_across_worlds"
    );
  }
  const profileId = assertIdentifier(profile.profileId, "profileId");
  const key = assertIdentifier(worldKey, "worldKey");
  if (sessionKey !== undefined) {
    return {
      kind: "session",
      sessionKey: assertIdentifier(sessionKey, "sessionKey"),
    };
  }
  if (profile.memoryScope === "per_session") {
    invalid("sessionKey is required when profile.memoryScope is per_session");
  }
  return profile.memoryScope === "per_world"
    ? { kind: "world", profileId, worldKey: key }
    : { kind: "shared", profileId };
}

function parseProfile(
  value: unknown,
  field: string
): AgentProfile {
  if (!isRecord(value)) {
    throw new CompositionStoreError("corrupt", `${field} is not an object`);
  }
  const draft = (() => {
    try {
      return validateAgentProfileDraft(value);
    } catch (error) {
      throw new CompositionStoreError(
        "corrupt",
        `${field} is invalid: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  })();
  if (
    typeof value.createdAt !== "string" ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 1
  ) {
    throw new CompositionStoreError(
      "corrupt",
      `${field} must carry createdAt and a positive revision`
    );
  }
  return {
    ...draft,
    createdAt: value.createdAt,
    revision: value.revision as number,
  };
}

/**
 * The persisted partition is trusted configuration. It must describe the same
 * Profile and world as the spec; a mismatch means the file is corrupt rather
 * than a reason to silently re-resolve a different partition.
 */
function validatePersistedPartition(
  spec: SessionSpec,
  value: unknown,
  field: string
): MemoryPartitionScope {
  if (!isRecord(value)) {
    invalid(`${field} must be an object`);
  }
  if (value.kind === "session") {
    const sessionKey = assertIdentifier(value.sessionKey, `${field}.sessionKey`);
    if (sessionKey !== spec.sessionKey) {
      invalid(`${field}.sessionKey must match sessionKey`);
    }
    return { kind: "session", sessionKey };
  }
  const profileId = assertIdentifier(value.profileId, `${field}.profileId`);
  if (profileId !== spec.profileId) {
    invalid(`${field}.profileId must match profileId`);
  }
  if (value.kind === "shared") {
    return { kind: "shared", profileId };
  }
  if (value.kind === "world") {
    const worldKey = assertIdentifier(value.worldKey, `${field}.worldKey`);
    if (worldKey !== spec.worldKey) {
      invalid(`${field}.worldKey must match worldKey`);
    }
    return { kind: "world", profileId, worldKey };
  }
  invalid(`${field}.kind must be session, world or shared`);
}

function parseSessionSpec(
  value: unknown,
  field: string
): PersistedSessionSpec {
  if (!isRecord(value)) {
    throw new CompositionStoreError("corrupt", `${field} is not an object`);
  }
  const parsed = (() => {
    try {
      const spec = validateSessionSpec(value);
      const memoryPartition = validatePersistedPartition(
        spec,
        value.memoryPartition,
        "memoryPartition"
      );
      return { spec, memoryPartition };
    } catch (error) {
      throw new CompositionStoreError(
        "corrupt",
        `${field} is invalid: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  })();
  const { spec, memoryPartition } = parsed;
  if (
    typeof value.createdAt !== "string" ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 1
  ) {
    throw new CompositionStoreError(
      "corrupt",
      `${field} must carry createdAt and a positive revision`
    );
  }
  return {
    ...spec,
    memoryPartition,
    createdAt: value.createdAt,
    revision: value.revision as number,
  };
}

export interface ProfileStoreOptions {
  readonly dataDir: string;
  readonly clock?: () => number;
}

export interface ProfileStore {
  create(draft: AgentProfileDraft): Promise<AgentProfile>;
  update(
    profileId: string,
    expectedRevision: number,
    draft: AgentProfileDraft
  ): Promise<AgentProfile>;
  get(profileId: string): Promise<AgentProfile | null>;
  list(): Promise<readonly AgentProfile[]>;
  setSecret(profileId: string, secret: ProfileSecret): Promise<void>;
  getSecret(profileId: string): Promise<ProfileSecret | null>;
  /**
   * Removes the Profile and its secret. Reference checks (for example, a
   * Session pinning this Profile) belong to the owning composition/host; the
   * store only enforces revision CAS when one is supplied.
   */
  remove(profileId: string, expectedRevision?: number): Promise<boolean>;
}

export function createProfileStore(
  options: ProfileStoreOptions
): ProfileStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw new CompositionStoreError(
      "invalid_input",
      "profile store requires a non-empty dataDir"
    );
  }
  const clock = options.clock ?? Date.now;
  const profilesDir = join(options.dataDir, "profiles");
  const secretsDir = join(options.dataDir, "secrets", "profiles");
  const queue = createSerialQueue();

  const pathFor = (profileId: string): string =>
    join(profilesDir, `${profileId}.json`);
  const secretPathFor = (profileId: string): string =>
    join(secretsDir, `${profileId}.json`);

  const get = async (rawProfileId: string): Promise<AgentProfile | null> => {
    const profileId = assertIdentifier(rawProfileId, "profileId");
    const raw = await readState(pathFor(profileId), `profile ${profileId}`);
    if (raw === undefined) {
      return null;
    }
    const profile = parseProfile(raw, `profile ${profileId}`);
    if (profile.profileId !== profileId) {
      throw new CompositionStoreError(
        "corrupt",
        `profile file ${profileId} contains profileId ${profile.profileId}`
      );
    }
    return profile;
  };

  const write = async (profile: AgentProfile): Promise<AgentProfile> => {
    await writeJsonAtomic(pathFor(profile.profileId), profile);
    return profile;
  };

  return {
    create(draft) {
      return queue.serialize(async () => {
        const validated = validateAgentProfileDraft(draft);
        assertNoCollidingSegment(
          profilesDir,
          validated.profileId,
          "profileId",
          ".json"
        );
        const existing = await readState(pathFor(validated.profileId), `profile ${validated.profileId}`);
        if (existing !== undefined) {
          throw new CompositionStoreError(
            "already_exists",
            `profile ${validated.profileId} already exists`
          );
        }
        return write({
          ...validated,
          createdAt: new Date(clock()).toISOString(),
          revision: 1,
        });
      });
    },
    update(profileId, expectedRevision, draft) {
      return queue.serialize(async () => {
        const validated = validateAgentProfileDraft(draft);
        if (validated.profileId !== profileId) {
          invalid("profileId must not change");
        }
        const current = await get(profileId);
        if (current === null) {
          throw new CompositionStoreError(
            "not_found",
            `profile ${profileId} does not exist`
          );
        }
        if (current.revision !== expectedRevision) {
          throw new CompositionStoreError(
            "revision_conflict",
            `profile ${profileId} is at revision ${current.revision}`
          );
        }
        return write({
          ...validated,
          createdAt: current.createdAt,
          revision: current.revision + 1,
        });
      });
    },
    get,
    async list() {
      let entries: Dirent[];
      try {
        entries = await readdir(profilesDir, { withFileTypes: true });
      } catch (error) {
        if (isEnoent(error)) {
          return [];
        }
        throw error;
      }
      const profiles: AgentProfile[] = [];
      for (const entry of entries.sort((left, right) =>
        left.name.localeCompare(right.name)
      )) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) {
          continue;
        }
        const raw = await readState(join(profilesDir, entry.name), `profile file ${entry.name}`);
        const profile = parseProfile(raw, `profile file ${entry.name}`);
        const fileId = entry.name.slice(0, -".json".length);
        if (profile.profileId !== fileId) {
          throw new CompositionStoreError(
            "corrupt",
            `profile file ${entry.name} contains profileId ${profile.profileId}`
          );
        }
        profiles.push(profile);
      }
      return profiles;
    },
    async setSecret(rawProfileId, secret) {
      const profileId = assertIdentifier(rawProfileId, "profileId");
      const validated = validateProfileSecret(secret);
      await writeJsonAtomic(secretPathFor(profileId), validated, {
        mode: 0o600,
      });
    },
    async getSecret(rawProfileId) {
      const profileId = assertIdentifier(rawProfileId, "profileId");
      const raw = await readState(secretPathFor(profileId), `profile secret ${profileId}`);
      return raw === undefined
        ? null
        : parseSecret(raw, `profile secret ${profileId}`);
    },
    remove(rawProfileId, expectedRevision) {
      return queue.serialize(async () => {
        const profileId = assertIdentifier(rawProfileId, "profileId");
        const current = await get(profileId);
        if (
          current !== null &&
          expectedRevision !== undefined &&
          current.revision !== expectedRevision
        ) {
          throw new CompositionStoreError(
            "revision_conflict",
            `profile ${profileId} is at revision ${current.revision}`
          );
        }
        // Remove the secret first; a stale key must not outlive its Profile.
        await rm(secretPathFor(profileId), { force: true });
        if (current === null) {
          return false;
        }
        await rm(pathFor(profileId), { force: true });
        return true;
      });
    },
  };
}

export interface SessionSpecStoreOptions {
  readonly dataDir: string;
  readonly clock?: () => number;
}

export interface SessionSpecStore {
  /**
   * Persists the spec together with the partition resolved from the trusted
   * Profile. The partition is never accepted from model arguments or briefs.
   */
  create(
    spec: SessionSpec,
    profile: Pick<AgentProfile, "profileId" | "memoryScope" | "revision">
  ): Promise<PersistedSessionSpec>;
  update(
    sessionKey: string,
    expectedRevision: number,
    spec: SessionSpec
  ): Promise<PersistedSessionSpec>;
  get(sessionKey: string): Promise<PersistedSessionSpec | null>;
  list(): Promise<readonly PersistedSessionSpec[]>;
  /** Removes the persisted spec file; false when it was already absent. */
  remove(sessionKey: string): Promise<boolean>;
}

export function createSessionSpecStore(
  options: SessionSpecStoreOptions
): SessionSpecStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw new CompositionStoreError(
      "invalid_input",
      "session spec store requires a non-empty dataDir"
    );
  }
  const clock = options.clock ?? Date.now;
  const sessionsDir = join(options.dataDir, "sessions");
  const queue = createSerialQueue();

  const pathFor = (sessionKey: string): string =>
    join(sessionsDir, sessionKey, "spec.json");

  const get = async (
    rawSessionKey: string
  ): Promise<PersistedSessionSpec | null> => {
    const sessionKey = assertIdentifier(rawSessionKey, "sessionKey");
    const raw = await readState(pathFor(sessionKey), `session spec ${sessionKey}`);
    if (raw === undefined) {
      return null;
    }
    const spec = parseSessionSpec(raw, `session spec ${sessionKey}`);
    if (spec.sessionKey !== sessionKey) {
      throw new CompositionStoreError(
        "corrupt",
        `session spec ${sessionKey} contains sessionKey ${spec.sessionKey}`
      );
    }
    return spec;
  };

  const write = async (
    spec: PersistedSessionSpec
  ): Promise<PersistedSessionSpec> => {
    await writeJsonAtomic(pathFor(spec.sessionKey), spec);
    return spec;
  };

  return {
    create(spec, profile) {
      return queue.serialize(async () => {
        const validated = validateSessionSpec(spec);
        if (profile.profileId !== validated.profileId) {
          invalid("profileId must match the Profile");
        }
        if (profile.revision !== validated.profileRevision) {
          invalid("profileRevision must match the Profile revision");
        }
        const partition = resolveMemoryPartition(
          profile,
          validated.worldKey,
          validated.sessionKey
        );
        assertNoCollidingSegment(sessionsDir, validated.sessionKey, "sessionKey");
        const existing = await readState(pathFor(validated.sessionKey), `session spec ${validated.sessionKey}`);
        if (existing !== undefined) {
          throw new CompositionStoreError(
            "already_exists",
            `session ${validated.sessionKey} already exists`
          );
        }
        return write({
          ...validated,
          memoryPartition: partition,
          createdAt: new Date(clock()).toISOString(),
          revision: 1,
        });
      });
    },
    update(sessionKey, expectedRevision, spec) {
      return queue.serialize(async () => {
        const validated = validateSessionSpec(spec);
        if (validated.sessionKey !== sessionKey) {
          invalid("sessionKey must not change");
        }
        const current = await get(sessionKey);
        if (current === null) {
          throw new CompositionStoreError(
            "not_found",
            `session ${sessionKey} does not exist`
          );
        }
        if (current.revision !== expectedRevision) {
          throw new CompositionStoreError(
            "revision_conflict",
            `session ${sessionKey} is at revision ${current.revision}`
          );
        }
        if (
          validated.profileId !== current.profileId ||
          validated.worldKey !== current.worldKey
        ) {
          invalid("profileId and worldKey must not change");
        }
        return write({
          ...validated,
          memoryPartition: current.memoryPartition,
          createdAt: current.createdAt,
          revision: current.revision + 1,
        });
      });
    },
    remove(rawSessionKey) {
      return queue.serialize(async () => {
        const sessionKey = assertIdentifier(rawSessionKey, "sessionKey");
        const current = await get(sessionKey);
        if (current === null) {
          return false;
        }
        await rm(pathFor(sessionKey), { force: true });
        return true;
      });
    },
    get,
    async list() {
      let entries: Dirent[];
      try {
        entries = await readdir(sessionsDir, { withFileTypes: true });
      } catch (error) {
        if (isEnoent(error)) {
          return [];
        }
        throw error;
      }
      const specs: PersistedSessionSpec[] = [];
      for (const entry of entries.sort((left, right) =>
        left.name.localeCompare(right.name)
      )) {
        if (!entry.isDirectory()) {
          continue;
        }
        const sessionKey = entry.name;
        const raw = await readState(pathFor(sessionKey), `session spec ${sessionKey}`);
        if (raw !== undefined) {
          const spec = parseSessionSpec(raw, `session spec ${sessionKey}`);
          if (spec.sessionKey !== sessionKey) {
            throw new CompositionStoreError(
              "corrupt",
              `session spec ${sessionKey} contains sessionKey ${spec.sessionKey}`
            );
          }
          specs.push(spec);
        }
      }
      return specs;
    },
  };
}

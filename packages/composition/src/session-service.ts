/**
 * Session lifecycle service (F3-T2).
 *
 * The service owns one `MindRuntimeInst` per Session. It performs the
 * composition-level state machine (created → starting → running ⇄ paused,
 * degraded, stopped, recovering), persists time facts, and re-creates the
 * runtime after a process restart. It never starts a Run by itself and never
 * selects a goal: the Driver (F3-T3) asks when the Agent should get a thinking
 * opportunity, and the Agent decides what to do with it.
 */

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import {
  worldSubjectId,
  type WorldIngestionResult,
  type WorldObservationBatch,
  type WorldStateItem,
} from "@ludensagent/cognitive-resources/world";
import { worldStateResourceId } from "@ludensagent/cognitive-resources/world/ports";
import { worldPartitionFor } from "@ludensagent/cognitive-resources/world/read";
import { isCognitionObjectFact, readCognitionObjectSnapshot } from "@ludensagent/composition/cognition";
import {
  adjustStorageCounts,
  adjustStorageDurability,
  ledgerCarried,
  ledgerFact,
  ledgerSpace,
  ledgerStorage,
  newerSpace,
  readSessionWorldLedgerProjection,
  storageCollections,
  type SessionWorldLedgerSnapshot,
  type WorldLedgerWorkerReply,
  type WorldLedgerWorkerRequest,
} from "./world-ledger-worker.ts";

import {
  resolveAdapterBlueprintSupport,
  resolveAdapterSpatialOptions,
  type AdapterEnvironmentFacts,
  type AdapterHealth,
  type AdapterHostInput,
  type AdapterWorldIdentity,
  type GameAdapterHost,
  type GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import type {
  AdapterCatalog,
  CatalogAdapterPackage,
  PackageLifecycle,
} from "@ludensagent/composition/packages";
import type { PackageRecord } from "@ludensagent/composition/packages/types";
import type {
  AgentProfile,
  AgentProfileModels,
  PersistedSessionSpec,
  ProfileStore,
  ResolvedDriverConfig,
  SessionSpec,
  SessionSpecStore,
} from "@ludensagent/composition/profiles";
import {
  resolveEffectiveDriverConfig,
  resolveMemoryPartition,
  validateAdapterDefaultDriverConfig,
} from "@ludensagent/composition/profiles";
import {
  createRetrospectiveCoordinator,
  mergeRetrospectiveConfig,
  type ConsumedMacroRetrospective,
  type PendingMacroRetrospective,
  type RetrospectiveCoordinator,
  type RetrospectivePreferredMode,
} from "@ludensagent/composition/retrospective";
import { createPackageBaseImplementations } from "@ludensagent/composition/base-implementations";
import { validateConnection } from "@ludensagent/composition/connection-schema";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import {
  defaultModeForTrigger,
  resolveModeDefaults,
} from "@ludensagent/composition/mode-defaults";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createLlmTraceRecorder } from "@ludensagent/composition/llm-trace";
import { createPeerChatCoordinator } from "@ludensagent/composition/peer-chat";
import {
  createSkillMetricsRecorder,
  type SkillMetricsRecorder,
} from "@ludensagent/composition/skill-metrics";
import {
  createGoalSnapshotWorkingContextStore,
  wrapModelProviderForActionThought,
} from "@ludensagent/composition/action-thought";
import {
  createExternalSignalChannelRegistry,
  createExternalSignalSampler,
  disabledExternalSignalsStatus,
  resolveExternalSignalChannelFactory,
  type ExternalSignalChannelDescriptor,
  type ExternalSignalChannelRegistry,
  type ExternalSignalInput,
  type ExternalSignalSampler,
  type ExternalSignalSamplerStatus,
  type ExternalSignalTimerHost,
} from "@ludensagent/composition/external-signals";
import type { AffectVector } from "@ludensagent/cognitive-resources/cognition/affect";
import {
  AffectSessionController,
  classifySignalForAffect,
  loadStoppedSessionAffect,
  summarizeAnchorsForAudit,
  summarizeConstraintsForAudit,
  summarizeCurrentMethodForAudit,
  summarizeFindingsForAudit,
  type AffectStatusSnapshot,
  type AnchorAuditItem,
  type ConstraintAuditItem,
  type FindingAuditItem,
  type StageMethodAuditItem,
} from "@ludensagent/composition/affect-controller";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import {
  createFileLearningOpportunityStore,
  createLearningSignalHub,
  type LearningDeliverable,
  type LearningFact,
  type LearningSignalHub,
} from "@ludensagent/composition/learning-signals";
import {
  createGenericLearningDetectorRegistrations,
  type ExecutionFactData,
  type ReflexPreemptionFactData,
  type SetbackDeclaration,
} from "@ludensagent/composition/learning-detectors";
import {
  createFileSkillAuthorJobStore,
  readPersistedSkillAuthorJobs,
} from "@ludensagent/composition/skill-author-store";
import type { SkillAuthorJobRecord } from "@ludensagent/core/skill-management";
import {
  createRegistryLearningDetectorRegistrations,
  createSkillLifecycleReader,
  type SkillLifecycleReader,
} from "@ludensagent/composition/skill-lifecycle";
import {
  createLearningEventSource,
  createLearningToolPackage,
  createLearningTools,
  createLearningTriageSubagent,
  learningContextSignals,
  LEARNING_OPPORTUNITY_TOOL_NAMES,
  LEARNING_TAIL_DRAIN_LIMIT,
  type LearningEventSource,
  type LearningTriageSubagent,
} from "@ludensagent/composition/learning-tools";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { RegistryContext } from "@ludensagent/capabilities/registry";
import {
  createToolAccessPolicy,
  resolveDefaultAllowedTools,
} from "@ludensagent/composition/access-policy";
import {
  createGoalProgressTracker,
  extractObservedExecutionActions,
  parseExplorationLedgerFile,
  type GoalProgressTracker,
  type OfflineTimeInterval,
  type VerifiedContainer,
} from "@ludensagent/composition/goal-progress";
import {
  REFLEX_TOOL_NAMES,
  createReflexEngine,
  createReflexStore,
  createReflexTools,
  isStandingOrderActive,
  standingOrderSkillLabel,
  type ReflexEngine,
  type ReflexStore,
} from "@ludensagent/composition/reflex";
import {
  createFileReflexDesignJobStore,
  createReflexDesignEventSource,
  createReflexDesignSubagent,
  type ReflexDesignJobRecord,
  type ReflexDesignSubagentHandle,
} from "@ludensagent/composition/reflex-design";
import type { ToolPackageInput } from "@ludensagent/core/tool-packages";
import {
  createSessionRuntime,
  type SessionObserver,
  type SessionObserverEvent,
  type SessionRuntimeHandle,
  type StandingOrderExecutionRequest,
  type StandingOrderExecutionResult,
} from "@ludensagent/composition/session-runtime";
import {
  createSessionStateStore,
  type SessionPhase,
  type SessionStateRecord,
  type SessionStateStore,
  type TimeInterval,
} from "@ludensagent/composition/session-state";
import type { DeploymentStores } from "@ludensagent/composition/stores";
import { archiveStaleSuspendedStages } from "@ludensagent/composition/suspended-stages";
import {
  SCHEDULE_WAKEUP_TOOL_NAME,
  createScheduleWakeupTool,
  createWakeupStore,
  type WakeupStore,
} from "@ludensagent/composition/wakeups";
import {
  SKILL_QUEUE_NEXT_TOOL_NAME,
  createContinuationQueue,
  createQueueNextTool,
  type ContinuationInFlight,
  type ContinuationStateSnapshot,
  type QueuedContinuation,
} from "@ludensagent/composition/continuation";
import type { ContextSignal } from "@ludensagent/core/context";
import type { GameSignal } from "@ludensagent/core/events";
import {
  isMindRuntimeError,
  type MindRuntimeRunInput,
} from "@ludensagent/core/runtime";
import type { MindTrigger, ReasoningMode } from "@ludensagent/core/session";
import {
  createDefaultModePolicy,
  type DefaultModePolicyOptions,
  type ModeChangeRecord,
  type ModePolicy,
} from "@ludensagent/core/reasoning";
import {
  CONTEXT_MANAGEMENT_PACKAGE_ID,
  CONTEXT_STATE_TOOL_NAMES,
  createAgendaStore, createFileAgendaPersistence, type AgendaItem, type AgendaItemStatus, type AgendaStore,
  resolveOpenProject, resolveSuspendedStages,
  createFileWorkingContextPersistence,
  createWorkingContextStore,
  parsePosition3D,
  type AssetDurabilityReading,
  type WorkingContext,
  type WorkingContextStore,
  type WorkspaceSpaceFrontierEnvelope,
} from "@ludensagent/core/context-state";
import type { ModelProvider } from "@ludensagent/core/providers";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
  type ReasoningProfile,
  type ReasoningProfileTemplate,
} from "@ludensagent/core/reasoning";
import type { ExecutionBindingRef, ExecutionMaterial } from "@ludensagent/execution";
import { sameSkillRef } from "@ludensagent/execution/description";
import { sequenceSteps } from "@ludensagent/execution/material-store";
import type { L3SpatialEnvironmentIdentity } from "@ludensagent/core/extensions";
import type { SessionId } from "@ludensagent/core/protocol";

export type SessionAffectStatus = AffectStatusSnapshot;

// Only direct, timestamped receipts can establish what happened before staging.
// A missing call (including an unevaluated guard) leaves the outcome ambiguous.
function canContinueAfterSequenceFailure(material: ExecutionMaterial | null, queuedAt: number) {
  if (material?.report.status !== "failed") return false;
  const steps = sequenceSteps(material);
  if (!steps) return false;
  const root = material.description.nodes.find(node => sameSkillRef(node.ref, material.description.root));
  const sequence = root?.kind === "derived" && root.derived.kind !== "js" ? root.derived.ir.root : undefined;
  if (sequence?.type !== "sequence" || sequence.onError !== "continue" || steps.length !== sequence.steps.length) {
    return false;
  }
  const last = steps.at(-1);
  return last?.status === "completed" && last.observedAt !== undefined && last.observedAt >= queuedAt &&
    steps.some(step => step.status !== "completed") &&
    steps.every(step => step.observedAt !== undefined && Number.isFinite(step.observedAt) && (
      step.status === "completed" ||
      ((step.status === "failed" || step.status === "rejected") && step.observedAt < queuedAt)
    ));
}

export class SessionServiceError extends Error {
  readonly code:
    | "profile_not_found"
    | "profile_revision_mismatch"
    | "package_not_found"
    | "package_not_enabled"
    | "activation_failed"
    | "connection_invalid"
    | "invalid_configuration"
    | "invalid_state"
    | "invalid_phase"
    | "not_found"
    | "session_not_live"
    | "external_signals_disabled"
    | "channel_not_pushable"
    | "run_active"
    | "restore_failed";

  constructor(
    code: SessionServiceError["code"],
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "SessionServiceError";
    this.code = code;
  }
}

export interface SessionServiceOptions {
  readonly dataDir: string;
  readonly stores: DeploymentStores;
  /** Override the projection file for custom stores. Return undefined to use the provider. */
  readonly worldLedgerFileFor?: (worldKey: string) => string | undefined;
  readonly profiles: ProfileStore;
  readonly specs: SessionSpecStore;
  readonly states?: SessionStateStore;
  readonly catalog: AdapterCatalog;
  readonly lifecycle: PackageLifecycle;
  /** Trusted model provider factory; secrets never enter the runtime. */
  readonly modelFor: (
    profile: AgentProfile,
    apiKey?: string
  ) => ModelProvider | Promise<ModelProvider>;
  /** Trusted world identity for a Session's operator-declared world key. */
  readonly worldIdentityFor: (input: {
    readonly worldKey: string;
    readonly connection: unknown;
    readonly profileId: string;
  }) => AdapterWorldIdentity;
  /** Optional execution binding override; defaults to `<adapterId>-port`. */
  readonly bindingFor?: (input: {
    readonly adapterId: string;
    readonly worldKey: string;
    readonly sessionKey: string;
  }) => ExecutionBindingRef;
  /** Trusted host construction seam; F6 shares one host across sessions. */
  readonly hostFactory?: (input: {
    readonly module: GameAdapterModule;
    readonly host: AdapterHostInput;
  }) => Promise<GameAdapterHost>;
  /** Shared Agent wakeup store; a deployment-level one is created by default. */
  readonly wakeups?: WakeupStore;
  /** Wakes the Driver after a standing order reports its result. */
  readonly onReflexTriggered?: (sessionKey: string) => void;
  /** Reports a reflex execution/matching failure without changing it. */
  readonly onReflexError?: (sessionKey: string, error: unknown) => void;
  /** Injectable Workspace store; tests can force seeding failures. */
  readonly agendaStoreFor?: (input: { readonly dataDir: string; readonly sessionKey: string }) => AgendaStore;
  readonly workspaceStoreFor?: (input: {
    readonly dataDir: string;
    readonly sessionKey: string;
    /** Operator reads can include more archived records than the Agent-facing list. */
    readonly maxListItems?: number;
  }) => WorkingContextStore;
  /** Adapter-private directory layout; defaults to adapters/<adapterId>/<sessionKey>. */
  readonly hostDataDirFor?: (input: {
    readonly adapterId: string;
    readonly worldKey: string;
    readonly sessionKey: string;
  }) => string;
  readonly clock?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly generateId?: (prefix: string) => string;
  /** Bound for waiting on an active Run before pausing. Defaults to 30 s. */
  readonly pauseTimeoutMs?: number;
  /** Bound for interrupting an active Run and tearing down runtime on stop. Defaults to 2 s. */
  readonly stopTimeoutMs?: number;
  /** Reports a learning fact/delivery failure without changing the Run. */
  readonly onLearningError?: (sessionKey: string, error: unknown) => void;
  /** Registry of available external ambient signal channels (defaults to builtin http_inbox). */
  readonly externalSignalChannels?: ExternalSignalChannelRegistry;
  /** Injectable interval timers for external signal sampling (tests). */
  readonly externalSignalTimers?: ExternalSignalTimerHost;
}

export interface PauseOptions {
  /** Interrupt an active Run instead of waiting for it to finish. */
  readonly interrupt?: boolean;
}

export interface SessionDriverPort {
  readonly sessionId: SessionId;
  readonly runtime: SessionRuntimeHandle["runtime"];
  readonly observer: SessionObserver;
  drainSignals(options?: { readonly reasoningMode?: ReasoningMode }): readonly ContextSignal[];
}

/**
 * Operator edit patch for a non-live Session. Identity fields (key, package,
 * world, Profile) are absent by design; omitted mutable fields keep their
 * persisted value, so a redacted connection is never written back by a client
 * that only edits namespaces.
 */
export type SessionUpdate = Partial<
  Pick<
    SessionSpec,
    | "connection"
    | "brief"
    | "limits"
    | "grants"
    | "driver"
    | "debug"
    | "affect"
    | "actionThought"
    | "externalSignals"
    | "supervision"
    | "retrospective"
  >
>;

export interface SessionService {
  createSession(spec: SessionSpec): Promise<SessionStateRecord>;
  /**
   * Operator edit of a stopped/created/failed Session. `profileId`,
   * `packageId` and `worldKey` are immutable; the latest Profile revision is
   * adopted, and `connection`, `brief`, `limits`, `grants` and `driver` may
   * change. A live Session must be stopped first.
   */
  updateSession(
    sessionKey: string,
    patch: SessionUpdate
  ): Promise<SessionStateRecord>;
  /**
   * Deletes a stopped/created/failed Session's state, spec, workspace and
   * adapter-private data. Audit and long-term memory are retained.
   */
  deleteSession(sessionKey: string): Promise<void>;
  start(sessionKey: string): Promise<SessionStateRecord>;
  pause(sessionKey: string, options?: PauseOptions): Promise<SessionStateRecord>;
  resume(sessionKey: string): Promise<SessionStateRecord>;
  stop(sessionKey: string): Promise<SessionStateRecord>;
  /** Re-creates runtime state after a process restart. */
  restore(sessionKey: string): Promise<SessionStateRecord>;
  /** True when the live Session's adapter host exposes an in-place reconnect method. */
  canReconnect(sessionKey: string): boolean;
  /**
   * Read-only access to the live Session's adapter host for developer-facing
   * operator tools (such as live evaluation). Returns `undefined` when the
   * Session is not currently loaded.
   */
  adapterHost?(sessionKey: string): GameAdapterHost | undefined;
  /**
   * Attempts an in-place adapter reconnect on a live degraded/running Session,
   * preserving the core Session id and closing the recorded offline interval.
   */
  reconnect(sessionKey: string): Promise<SessionStateRecord>;
  /**
   * Rebuilds a failed or degraded Session runtime after an infrastructure or
   * adapter error. Preserves the existing core Session by default so the Agent's
   * Workspace and transcript survive while recording the offline interval.
   */
  restartFromError(
    sessionKey: string,
    options?: { readonly preserveCoreSession?: boolean }
  ): Promise<SessionStateRecord>;
  /** Facts collected while paused/offline; the next Run consumes them. */
  drainSignals(
    sessionKey: string,
    options?: { readonly reasoningMode?: ReasoningMode }
  ): readonly ContextSignal[];
  /**
   * First-Run input for the Driver. Returns null once the operator brief was
   * delivered, including after a process restart.
   */
  openingRunInput(sessionKey: string): Promise<MindRuntimeRunInput | null>;
  /** Marks the operator brief as delivered; never re-injected afterwards. */
  markOpeningDelivered(sessionKey: string): Promise<void>;
  /** Records that a Driver-observed Run ended at the current clock. */
  recordRunFinished(sessionKey: string, runId?: string): Promise<void>;
  /** Re-reads adapter health and applies degraded/recovery transitions. */
  checkHealth(sessionKey: string): Promise<SessionStateRecord>;
  /** Last committed mode change for this Session, if any. */
  lastModeDecision(sessionKey: string): ModeChangeRecord | null;
  /** Consumes one pending deliberate-mode escalation when goal progress stagnates. */
  consumeGoalStagnationEscalation?(sessionKey: string): boolean;
  /** Returns true while a closed stage awaits a deliberate next-stage planning turn. */
  hasPendingClosedStageBoundary?(sessionKey: string): boolean;
  /** Pause external action dispatch for the duration of one scheduled review Run. */
  withMacroRetrospectiveGate<T>(
    sessionKey: string,
    fn: () => Promise<T>,
    preferredMode?: RetrospectivePreferredMode
  ): Promise<T>;
  peekMacroRetrospective?(
    sessionKey: string
  ): PendingMacroRetrospective | undefined;
  consumeMacroRetrospective?(
    sessionKey: string
  ): ConsumedMacroRetrospective | undefined;
  /**
   * Registers a per-Session predicate consulted by the event policy. While it
   * returns true, non-urgent (low/normal) event wakeups stay queued so a
   * pending scheduled strategic turn keeps the next thinking opportunity.
   * Returns an unsubscribe function.
   */
  registerMacroRetrospectiveDeferral?(
    sessionKey: string,
    predicate: () => boolean | Promise<boolean>
  ): () => void;
  /**
   * Read-only quiescent-safety check for scheduling action-paused
   * `macro_retrospective` turns. Returns false while awaiting recovery from a
   * severe setback or within the acute hazard settle window.
   */
  isRetrospectiveSafeToRun?(sessionKey: string, now?: number): boolean;
  /**
   * Read-only bounded context for a `macro_retrospective` turn: previously
   * dropped agenda alternatives, unaddressed recurring learning opportunities,
   * and the count of currently active standing orders (reflexes).
   */
  retrospectiveContext?(
    sessionKey: string,
    now?: number
  ): Promise<{
    readonly droppedAgendaAlternatives?: ReadonlyArray<{
      readonly id: string;
      readonly text: string;
      readonly note?: string;
    }>;
    readonly openLearningOpportunities?: ReadonlyArray<{
      readonly key: string;
      readonly kind: string;
      readonly severity: string;
      readonly occurrences: number;
    }>;
    readonly skillDerivationEnabled?: boolean;
    readonly activeReflexCount?: number;
    readonly exploredEnvelope?: WorkspaceSpaceFrontierEnvelope;
    readonly stageCurrentMethod?: StageMethodAuditItem;
    readonly stageConstraints?: {
      readonly workspaceId: string;
      readonly constraints: readonly ConstraintAuditItem[];
    };
    readonly projectConstraints?: {
      readonly workspaceId: string;
      readonly constraints: readonly ConstraintAuditItem[];
    };
    readonly projectAnchors?: {
      readonly workspaceId: string;
      readonly anchors: readonly AnchorAuditItem[];
    };
    readonly projectFindings?: {
      readonly workspaceId: string;
      readonly findings: readonly FindingAuditItem[];
    };
    readonly parentProject?: {
      readonly workspaceId: string;
      readonly revision: number;
      readonly approachId?: string;
    };
    readonly openAgendaItems?: ReadonlyArray<{
      readonly id: string;
      readonly kind: string;
      readonly horizon: string;
      readonly text: string;
      readonly note?: string;
      readonly due?: boolean;
    }>;
    readonly durableDepletions?: ReadonlyArray<{
      readonly resource: string;
      readonly depletedCount: number;
      readonly replacedCount: number;
      readonly unitMaxDurability?: number;
      readonly itemCount?: number;
      readonly onlineMinutes: number;
    }>;
  }>;
  /** Current adapter connection facts for the Driver's heartbeat signal. */
  adapterHealth(sessionKey: string): AdapterHealth | null;
  /**
   * Polls registry lifecycle facts, drains passive opportunities into the
   * next Run's signal queue, and emits severe opportunities. Called by the
   * Driver before deciding whether to run.
   */
  flushLearning?(sessionKey: string): Promise<void>;
  /** Notifies the Driver when a standing-order result should be reported. */
  subscribeReflexTriggers(
    sessionKey: string,
    listener: (sessionKey: string) => void
  ): () => void;
  /** Reads the live continuation state (in-flight queued execution and staged next skill). */
  continuationState?(sessionKey: string): ContinuationStateSnapshot | null;
  /** Notifies the Driver when a queued continuation finishes or needs attention. */
  subscribeContinuationTriggers?(
    sessionKey: string,
    listener: (sessionKey: string) => void
  ): () => void;
  /** Notifies the Driver when buffered peer chat can wake an idle Session. */
  subscribePeerChatTriggers(
    sessionKey: string,
    listener: (sessionKey: string) => void
  ): () => void;
  /** Notifies the Driver when an async adapter retrospective proposal is queued. */
  subscribeRetrospectiveTriggers?(
    sessionKey: string,
    listener: (sessionKey: string) => void
  ): () => void;
  /** Claims a peer-chat wakeup and provides a rollback if no Run starts. */
  consumePeerChatWakeup(sessionKey: string): {
    readonly eligible: boolean;
    readonly restore: () => void;
  };
  /** Read-only normalized adapter signals for reflex/host observers. */
  subscribeSignals(
    sessionKey: string,
    listener: (signal: GameSignal) => void
  ): () => void;
  get(sessionKey: string): Promise<SessionStateRecord | null>;
  list(): Promise<readonly SessionStateRecord[]>;
  /** Operator read view with adapter-declared secret fields redacted. */
  spec(sessionKey: string): Promise<PersistedSessionSpec | null>;
  /** Effective 3-layer resolved driver configuration (Core <- Adapter <- Session). */
  effectiveDriver?(sessionKey: string): Promise<ResolvedDriverConfig | null>;
  affectStatus(sessionKey: string): Promise<SessionAffectStatus | null>;
  updateAffect(sessionKey: string, vector: Partial<AffectVector>): Promise<SessionAffectStatus>;
  agenda(sessionKey: string, options?: { readonly status?: AgendaItemStatus | "all"; readonly limit?: number }): Promise<readonly AgendaItem[]>;
  /** Active Workspace for a live or persisted Session, read-only. */
  workspace(sessionKey: string): Promise<WorkingContext | null>;
  /** The 64 most recently updated workspaces for the current core Session, ordered by horizon and lifecycle. */
  workspaces(sessionKey: string): Promise<readonly WorkingContext[]>;
  /** Persisted asynchronous `skill__author` subagent jobs for a Session, read-only. */
  skillAuthorJobs?(sessionKey: string): Promise<readonly SkillAuthorJobRecord[]>;
  /** Persisted and live asynchronous `reflex__design` subagent jobs for a Session, read-only. */
  reflexDesignJobs?(sessionKey: string): Promise<readonly ReflexDesignJobRecord[]>;
  /** Controlled seam for the Driver; the Session phase still gates Runs. */
  driverPort(sessionKey: string): Promise<SessionDriverPort | null>;
  /** Executes one Agent-authored standing order through L4 (reflex). */
  standingOrderExecutor(
    sessionKey: string
  ): ((
    request: StandingOrderExecutionRequest
  ) => Promise<StandingOrderExecutionResult>) | null;
  /** Lists registered external ambient signal channels. */
  listExternalSignalChannels?(): readonly ExternalSignalChannelDescriptor[];
  /** Pushes untrusted ambient signals to a running Session's pushable channel without waking a Run. */
  ingestExternalSignals?(
    sessionKey: string,
    items: readonly ExternalSignalInput[]
  ): Promise<{
    readonly accepted: number;
    readonly rejected: number;
    readonly evicted: number;
  }>;
  /** Read-only status snapshot of a Session's external ambient signal sampler. */
  externalSignalsStatus?(
    sessionKey: string
  ): Promise<ExternalSignalSamplerStatus | null>;
  /** Flushes any pending operator-debug Skill metrics writes for a live Session. */
  flushSkillMetrics?(sessionKey: string): Promise<void>;
  /**
   * Backfills `adapterVersion` on legacy Sessions created before multi-version
   * adapter support, pinning each to the oldest available version of its package
   * so installing newer adapter versions never silently upgrades existing saves.
   */
  backfillLegacyAdapterVersions?(): Promise<readonly string[]>;
  /**
   * Rebinds a non-live Session's pinned `adapterVersion` in both `spec.json`
   * and `state.json`. Used by explicit Session upgrade and atomic backup rollback.
   */
  rebindAdapterVersion?(
    sessionKey: string,
    adapterVersion: string
  ): Promise<SessionStateRecord>;
  close(): Promise<void>;
}

interface LearningRuntime {
  readonly enabled: boolean;
  triage?: LearningTriageSubagent;
  readonly hub: LearningSignalHub;
  observe(fact: LearningFact): ReturnType<LearningSignalHub["observe"]>;
  readonly eventSource: LearningEventSource;
  readonly reader?: SkillLifecycleReader;
  readonly observationValues: Map<
    string,
    { readonly value: unknown; readonly canonical: string | undefined }
  >;
  readonly executionWorldStart: Map<string, number>;
  pendingWorldChanges: Promise<void>;
  pendingFlush: Promise<void>;
  phase: "open" | "closing" | "closed";
  observationCount: number;
  pendingWakeups: LearningDeliverable[];
  readonly pendingDeliberatePrefixes: Set<string>;
}

async function flushLearningOnClose(learning: LearningRuntime | undefined) {
  if (!learning) return;
  await learning.pendingFlush.catch(() => undefined);
  await learning.pendingWorldChanges.catch(() => undefined);
  learning.phase = "closed";
  if (!learning.enabled) return;
  await learning.hub.flush();
}

const MAX_PENDING_DELIBERATE_LEARNING_PREFIXES = 32;
const MAX_OBSERVATION_VALUES = 4_096;
const MAX_PENDING_REFLEX_TERMINAL_SIGNALS = 2;
const REFLEX_TERMINAL_SIGNAL_PREFIX = "reflex:terminal:";

function emitLearningWakeups(
  learning: LearningRuntime,
  wakeups: readonly LearningDeliverable[]
): void {
  const buffered = [...learning.pendingWakeups];
  learning.pendingWakeups = [];
  for (const delivery of [...buffered, ...wakeups]) {
    if (!learning.eventSource.emit(delivery)) {
      learning.pendingWakeups.push(delivery);
      if (learning.pendingWakeups.length > 32) {
        learning.pendingWakeups.shift();
      }
      continue;
    }
    if (
      delivery.delivery === "deliberate_wakeup" &&
      delivery.opportunity.severity === "severe"
    ) {
      const prefix = `learning:${delivery.opportunity.opportunityId}:`;
      learning.pendingDeliberatePrefixes.delete(prefix);
      learning.pendingDeliberatePrefixes.add(prefix);
      if (
        learning.pendingDeliberatePrefixes.size >
        MAX_PENDING_DELIBERATE_LEARNING_PREFIXES
      ) {
        const oldest = learning.pendingDeliberatePrefixes.values().next().value;
        if (oldest !== undefined) {
          learning.pendingDeliberatePrefixes.delete(oldest);
        }
      }
    }
  }
}

/**
 * Default consecutive failure threshold before a session's learning-aware mode
 * policy escalates from `fast` to `deliberate` mode. Raised above core's
 * baseline of 3 so routine short execution failure streaks do not repeatedly
 * toggle reasoning mode and invalidate the model KV cache.
 */
export const DEFAULT_SESSION_FAILURE_ESCALATION_THRESHOLD = 6;
/** Default upper bound on model calls inside one action-paused `macro_retrospective` turn. */
export const DEFAULT_RETROSPECTIVE_MAX_MODEL_CALLS = 8;
/** Acute hazard quiet window before an action-paused retrospective or severe learning wakeup fires. */
export const RETROSPECTIVE_HAZARD_QUIET_MS = 20_000;
/** Brief settle window after a recovery/respawn signal before allowing action-paused review. */
export const RETROSPECTIVE_RECOVERY_SETTLE_MS = 5_000;
/** Safety fallback ceiling so games without explicit recovery signals never block review forever. */
export const RETROSPECTIVE_RECOVERY_FALLBACK_MS = 120_000;

const RECOVERY_SIGNAL_RE = /(?:^|\.)(?:respawn|respawned|revive|revived|recovered)$/i;

export interface SessionHazardTracker {
  observeSignal(signal: GameSignal, now: number): void;
  isSafeForReview(now: number): boolean;
}

/**
 * Tracks game-agnostic acute hazard and unresolved severe-setback windows from
 * normalized signals so action-paused strategic reviews and slow-mode
 * auto-escalations do not fire while the Agent is dead or under acute attack.
 */
export function createSessionHazardTracker(options?: {
  readonly hazardQuietMs?: number;
  readonly recoverySettleMs?: number;
  readonly recoveryFallbackMs?: number;
}): SessionHazardTracker {
  const hazardQuietMs = options?.hazardQuietMs ?? RETROSPECTIVE_HAZARD_QUIET_MS;
  const recoverySettleMs =
    options?.recoverySettleMs ?? RETROSPECTIVE_RECOVERY_SETTLE_MS;
  const recoveryFallbackMs =
    options?.recoveryFallbackMs ?? RETROSPECTIVE_RECOVERY_FALLBACK_MS;
  let awaitingRecovery = false;
  let awaitingRecoverySince: number | undefined;
  let hazardQuietUntil = 0;

  return {
    observeSignal(signal, now) {
      const driverKind = classifySignalForAffect(signal)?.driverKind;
      if (driverKind === "severe_setback") {
        if (recoveryFallbackMs > 0) {
          awaitingRecovery = true;
          awaitingRecoverySince = now;
        }
        if (hazardQuietMs > 0) {
          hazardQuietUntil = Math.max(hazardQuietUntil, now + hazardQuietMs);
        }
        return;
      }
      if (RECOVERY_SIGNAL_RE.test(signal.type)) {
        awaitingRecovery = false;
        awaitingRecoverySince = undefined;
        if (hazardQuietMs > 0 && recoverySettleMs > 0) {
          hazardQuietUntil = Math.max(hazardQuietUntil, now + recoverySettleMs);
        }
        return;
      }
      if (
        hazardQuietMs > 0 &&
        (driverKind === "minor_setback" ||
          (signal.urgency === "critical" &&
            signal.category !== "learning" &&
            signal.category !== "execution" &&
            signal.category !== "system"))
      ) {
        hazardQuietUntil = Math.max(hazardQuietUntil, now + hazardQuietMs);
      }
    },
    isSafeForReview(now) {
      if (
        recoveryFallbackMs > 0 &&
        awaitingRecovery &&
        awaitingRecoverySince !== undefined &&
        now - awaitingRecoverySince < recoveryFallbackMs
      ) {
        return false;
      }
      return now >= hazardQuietUntil;
    },
  };
}

export interface LearningAwareModePolicyOptions extends DefaultModePolicyOptions {
  /**
   * Consumes a pending runtime escalation (stagnation, affect, or stage-boundary
   * planning) on non-urgent execution completion runs when the base policy
   * would otherwise keep or select `fast` mode.
   */
  readonly consumeEscalation?: () => boolean;
  /**
   * Consumes a pending strategic-boundary escalation (closed stage awaiting
   * next-stage planning or pending `stage_review`) on non-emergency planning
   * triggers when the base policy would otherwise select `fast` mode.
   */
  readonly consumeStrategicBoundaryEscalation?: () => string | undefined;
  /**
   * Returns true while the session is in an acute hazard or unresolved
   * severe-setback window. Real-time `game_event` triggers stay in `fast` mode
   * rather than auto-escalating to slower `deliberate` reasoning.
   */
  readonly isEmergencyActive?: () => boolean;
}

/**
 * Non-urgent completion triggers are routine wakeups that follow a finished or
 * failed execution. Urgent game events, operator input, and explicit scheduled
 * reasons keep their own fact-driven mode suggestion.
 */
function isNonUrgentCompletionTrigger(
  trigger: MindTrigger | undefined
): boolean {
  if (trigger === undefined) return false;
  switch (trigger.type) {
    case "execution_completed":
    case "execution_failed":
      return true;
    case "game_event":
      return (
        trigger.event === "execution_completed" ||
        trigger.event === "execution_failed"
      );
    case "scheduled":
      return (
        trigger.reason === "continuation_result" && trigger.mode === undefined
      );
    default:
      return false;
  }
}

/**
 * Non-emergency triggers where a pending strategic boundary (stage closed or
 * pending stage_review) should escalate from `fast` to `deliberate`.
 */
function isStrategicPlanningTrigger(trigger: MindTrigger | undefined): boolean {
  if (trigger === undefined) return false;
  switch (trigger.type) {
    case "execution_completed":
    case "execution_failed":
      return true;
    case "game_event":
      return (
        trigger.event === "execution_completed" ||
        trigger.event === "execution_failed" ||
        trigger.event === "execution_important_event" ||
        trigger.event === "ludens.learning.opportunity"
      );
    case "scheduled":
      return (
        (trigger.reason === "idle_heartbeat" ||
          trigger.reason === "continuation_result" ||
          trigger.reason === "agent_wakeup") &&
        trigger.mode === undefined
      );
    default:
      return false;
  }
}

export function createLearningAwareModePolicy(
  pendingDeliberatePrefixes: Set<string>,
  policyOptions?: LearningAwareModePolicyOptions
): ModePolicy {
  const base = createDefaultModePolicy({
    ...policyOptions,
    failureThreshold:
      policyOptions?.failureThreshold === undefined
        ? DEFAULT_SESSION_FAILURE_ESCALATION_THRESHOLD
        : policyOptions.failureThreshold,
  });
  return {
    evaluate(input) {
      const decision = base.evaluate(input);
      if (
        policyOptions?.isEmergencyActive?.() === true &&
        input.trigger?.type === "game_event" &&
        input.currentMode === "fast" &&
        (decision.source === "policy" || decision.source === "event_suggestion")
      ) {
        return {
          mode: "fast",
          previousMode: input.currentMode,
          changed: false,
          reason: "acute emergency game event kept in fast mode",
          source: "runtime",
        };
      }
      if (
        decision.mode === "fast" &&
        input.suggestedMode !== undefined &&
        policyOptions?.isEmergencyActive?.() !== true &&
        policyOptions?.consumeEscalation !== undefined &&
        isNonUrgentCompletionTrigger(input.trigger) &&
        policyOptions.consumeEscalation()
      ) {
        return {
          mode: "deliberate",
          previousMode: input.currentMode,
          changed: input.currentMode !== "deliberate",
          reason: "runtime escalation: progress or stagnation review",
          source: "runtime",
        };
      }
      if (
        decision.mode === "fast" &&
        input.suggestedMode !== undefined &&
        input.budgetPressure !== true &&
        policyOptions?.isEmergencyActive?.() !== true &&
        policyOptions?.consumeStrategicBoundaryEscalation !== undefined &&
        isStrategicPlanningTrigger(input.trigger)
      ) {
        const boundaryReason = policyOptions.consumeStrategicBoundaryEscalation();
        if (boundaryReason !== undefined) {
          return {
            mode: "deliberate",
            previousMode: input.currentMode,
            changed: input.currentMode !== "deliberate",
            reason: boundaryReason,
            source: "runtime",
          };
        }
      }
      if (
        input.suggestedMode !== "deliberate" ||
        input.suggestionSource !== "event" ||
        pendingDeliberatePrefixes.size === 0
      ) {
        return decision;
      }
      const trigger = input.trigger;
      if (
        trigger === undefined ||
        trigger.type !== "game_event" ||
        !isRecord(trigger.payload) ||
        !Array.isArray(trigger.payload.eventIds)
      ) {
        return decision;
      }
      const matched: string[] = [];
      for (const id of trigger.payload.eventIds) {
        if (typeof id !== "string") continue;
        for (const prefix of pendingDeliberatePrefixes) {
          if (id.startsWith(prefix)) {
            matched.push(prefix);
          }
        }
      }
      if (matched.length === 0) {
        return decision;
      }
      // Consume matched learning wakeup tickets unconditionally so budget
      // pressure, disabled event suggestions, or already-deliberate runs cannot
      // leak credits to later events.
      for (const prefix of matched) {
        pendingDeliberatePrefixes.delete(prefix);
      }
      if (
        input.currentMode === "fast" &&
        !decision.changed &&
        input.budgetPressure !== true &&
        policyOptions?.honorEventSuggestion !== false
      ) {
        return {
          mode: "deliberate",
          previousMode: input.currentMode,
          changed: true,
          reason: input.suggestionReason ?? "learning deliberate wakeup",
          source: "event_suggestion",
        };
      }
      return decision;
    },
  };
}

function safeCanonicalValue(value: unknown): string | undefined {
  if (value === undefined) {
    return "undefined";
  }
  try {
    return canonicalizeJson(value);
  } catch {
    try {
      // JSON serialization normalizes -0 to 0 and drops undefined fields so
      // structurally equal observation payloads still deduplicate safely.
      const serialized = JSON.stringify(value);
      return serialized === undefined
        ? undefined
        : canonicalizeJson(JSON.parse(serialized));
    } catch {
      return undefined;
    }
  }
}

interface LiveSession {
  readonly handle: SessionRuntimeHandle;
  readonly learning?: LearningRuntime;
  readonly host: GameAdapterHost;
  readonly spec: PersistedSessionSpec;
  readonly effectiveDriver: ResolvedDriverConfig;
  readonly profile: AgentProfile;
  readonly module: CatalogAdapterPackage;
  readonly signals: ContextSignal[];
  readonly signalListeners: Set<(signal: GameSignal) => void>;
  readonly reflexTriggerListeners: Set<(sessionKey: string) => void>;
  readonly continuationTriggerListeners: Set<(sessionKey: string) => void>;
  readonly peerChatTriggerListeners: Set<(sessionKey: string) => void>;
  readonly peerChat: ReturnType<typeof createPeerChatCoordinator>;
  readonly activeStandingExecutions: Map<string, ActiveStandingExecution>;
  readonly continuation: {
    inFlight: ContinuationInFlight | null;
  };
  readonly reflexStore?: ReflexStore;
  readonly reflexEngine?: ReflexEngine;
  readonly reflexDesignSubagent?: ReflexDesignSubagentHandle;
  readonly externalSignals?: ExternalSignalSampler;
  readonly skillMetrics?: SkillMetricsRecorder;
  readonly agendaStore: AgendaStore;
  readonly affectController?: AffectSessionController;
  readonly pausedIntervals: { current: readonly OfflineTimeInterval[] };
  readonly goalProgress: GoalProgressTracker;
  readonly retrospective: RetrospectiveCoordinator;
  readonly retrospectiveTriggerListeners: Set<(sessionKey: string) => void>;
  readonly unbindRetrospectiveHook?: () => void;
  readonly hazardTracker: SessionHazardTracker;
  readonly flushVisitedSectors: (options?: { readonly force?: boolean }) => Promise<void>;
  readonly worldLedger: ReturnType<typeof createSessionWorldLedger>;
  readonly workspaceStore: WorkingContextStore;
  readonly offlineIntervals: {
    current: readonly OfflineTimeInterval[];
    reconnectedObservationAt?: number;
  };
  readonly baselineBoundary: number;
  readonly toolActivity: { seenInRun: boolean };
  readonly stageReviewEscalation: { pending: boolean };
  readonly consumeRunBlueprintProgress: (workspaceId: string | undefined) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DISPOSAL_ACTION_RE = /(?:^|[._/-])(?:toss|drop|discard|trash|jettison)(?:$|[._/-])/i;

const DISPOSAL_ITEM_KEYS = ["item", "itemName", "resource", "name"] as const;
const DISPOSAL_COUNT_KEYS = ["count", "quantity", "amount"] as const;

export interface DisposalObservation {
  /** Quantities intentionally disposed of, subtracted from count losses. */
  readonly disposedCounts?: ReadonlyMap<string, number>;
  /** When true, count losses are treated as deliberate disposal entirely. */
  readonly suppressCountLosses?: boolean;
}

function positiveFiniteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function disposalItemName(record: Record<string, unknown>): string | undefined {
  for (const key of DISPOSAL_ITEM_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function disposalItemCount(record: Record<string, unknown>): number | undefined {
  for (const key of DISPOSAL_COUNT_KEYS) {
    const count = positiveFiniteCount(record[key]);
    if (count !== undefined) {
      return count;
    }
  }
  return undefined;
}

/**
 * Interprets a completed execution made only of disposal actions (toss, drop,
 * discard, trash, jettison) as deliberate item removal. Never masks losses
 * from mixed, failed, or cancelled executions. Game-agnostic: matches action
 * names and generic item/count input fields only.
 */
export function extractDisposalObservation(
  description: {
    readonly root: { readonly namespace: string };
    readonly inputs: unknown;
  },
  actions: readonly string[],
  status: "completed" | "failed" | "cancelled"
): DisposalObservation {
  if (status !== "completed" || actions.length === 0) {
    return {};
  }
  if (!actions.every((action) => DISPOSAL_ACTION_RE.test(action))) {
    return {};
  }
  if (description.root.namespace === "ludens.sequence" || !isRecord(description.inputs)) {
    return { suppressCountLosses: true };
  }
  const inputs = description.inputs;
  if (Array.isArray(inputs.items)) {
    if (inputs.items.length === 0) {
      return { suppressCountLosses: true };
    }
    const disposedCounts = new Map<string, number>();
    for (const item of inputs.items) {
      if (!isRecord(item)) {
        return { suppressCountLosses: true };
      }
      const name = disposalItemName(item);
      const count = disposalItemCount(item);
      if (name === undefined || count === undefined) {
        return { suppressCountLosses: true };
      }
      disposedCounts.set(name, (disposedCounts.get(name) ?? 0) + count);
    }
    return { disposedCounts };
  }
  const name = disposalItemName(inputs);
  const count = name === undefined ? undefined : disposalItemCount(inputs);
  if (name !== undefined && count !== undefined) {
    return { disposedCounts: new Map([[name, count]]) };
  }
  return { suppressCountLosses: true };
}

const SEQUENCE_SKILL_NAMESPACE = "ludens.sequence";
const SEQUENCE_TOP_LEVEL_STEP_PATH = /^root\/steps\[\d+\]$/;

type ExecutionTerminalStatus = ExecutionFactData["status"];

function isTerminalExecutionStatus(
  value: string
): value is ExecutionTerminalStatus {
  return value === "completed" || value === "failed" || value === "cancelled";
}

interface ExecutionLearningCall {
  readonly path: string;
  readonly callId: string;
  readonly ref: SkillRef;
  readonly status: string;
  readonly inputs?: Readonly<Record<string, unknown>>;
  readonly observedAt?: number;
  readonly error?: { readonly code?: string };
}

/**
 * The material fields learning extraction reads. Narrower than
 * `ExecutionMaterial` so the fact builder is a pure, directly testable seam.
 */
export interface ExecutionLearningMaterial {
  readonly description: {
    readonly root: SkillRef;
    readonly inputs: unknown;
  };
  readonly origin: { readonly runId?: string } | null;
  readonly report: {
    readonly calls: readonly ExecutionLearningCall[];
  };
}

export interface ExecutionLearningFactInput {
  readonly executionId: string;
  readonly material: ExecutionLearningMaterial;
  readonly status: ExecutionTerminalStatus;
  readonly statusErrorCode?: string;
  readonly performedBy: ExecutionFactData["performedBy"];
  readonly worldChanged: boolean;
  /** Observation time shared by every fact so detectors see monotonic time. */
  readonly at: number;
}

/**
 * Builds the execution learning facts for one terminal execution.
 *
 * `ludens.sequence` executes Agent-authored multi-step plans whose skillId is
 * content-addressed (including concrete inputs), so reporting only the root
 * hides the repeated base-skill workflow inside it and pollutes detectors with
 * one-off `seq-*` identities. When top-level step calls were reported, emit one
 * fact per terminal step in execution order; otherwise fall back to the root
 * fact so failed-before-first-step executions stay visible.
 */
export function extractExecutionLearningFacts(
  input: ExecutionLearningFactInput
): readonly LearningFact[] {
  const {
    executionId,
    material,
    status,
    statusErrorCode,
    performedBy,
    worldChanged,
    at,
  } = input;
  const rootFact: ExecutionFactData = {
    executionId,
    skillRef: material.description.root,
    runId: material.origin?.runId ?? "unknown",
    inputSignature: canonicalizeJson(material.description.inputs),
    status,
    performedBy,
    worldChanged,
    ...(statusErrorCode === undefined ? {} : { errorCode: statusErrorCode }),
  };
  if (material.description.root.namespace !== SEQUENCE_SKILL_NAMESPACE) {
    return [{ source: "execution", at, data: rootFact }];
  }
  const stepCalls = material.report.calls.filter(
    (call): call is ExecutionLearningCall & {
      readonly status: ExecutionTerminalStatus;
    } =>
      SEQUENCE_TOP_LEVEL_STEP_PATH.test(call.path) &&
      isTerminalExecutionStatus(call.status)
  );
  if (stepCalls.length === 0) {
    return [{ source: "execution", at, data: rootFact }];
  }
  return stepCalls.map((call, index) => {
    const fact: ExecutionFactData = {
      executionId:
        call.callId.length > 0
          ? `${executionId}#${call.callId}`
          : `${executionId}#step-${index}`,
      skillRef: call.ref,
      runId: rootFact.runId,
      inputSignature: canonicalizeJson(call.inputs ?? {}),
      status: call.status,
      performedBy,
      worldChanged: call.status === "completed" && worldChanged,
      ...(call.error?.code === undefined ? {} : { errorCode: call.error.code }),
    };
    return { source: "execution", at, data: fact };
  });
}

async function loadExplorationLedger(sessionDir: string) {
  try {
    return parseExplorationLedgerFile(await readJsonFile(join(sessionDir, "visited-sectors.json")));
  } catch {
    return undefined;
  }
}

async function readProgressProject(store: WorkingContextStore, sessionId: string, workspace: WorkingContext | null) {
  if (workspace?.horizon === "project") return workspace;
  const parent = workspace?.parentWorkspaceId ? store.get(sessionId, workspace.parentWorkspaceId) : resolveOpenProject(store, sessionId);
  return parent.then(project => project ?? null, () => undefined);
}

const STORAGE_FACT_CACHE_MS = 5_000;

/** Read both inventories from the same partition. Partial object scans cannot establish total stock. */
export async function readSessionWorldLedgerSnapshot(
  stores: Pick<DeploymentStores, "openWorldProvider">,
  session: Pick<SessionStateRecord, "world" | "sessionKey">,
  environment: Pick<AdapterEnvironmentFacts, "adapterId" | "stateSnapshot">,
  offlineSinceMs?: number,
  options?: { readonly includeStorage?: boolean },
): Promise<SessionWorldLedgerSnapshot> {
  const provider = stores.openWorldProvider(session.world.worldKey, {
    sessionKey: session.sessionKey,
  });
  return (await readSessionWorldLedgerProjection(provider, session, environment, offlineSinceMs, options)).snapshot;
}

type WorldLedgerProjection = Awaited<ReturnType<typeof readSessionWorldLedgerProjection>>;

/**
 * Idle lifetime for the shared read-only world-ledger worker thread.
 * Each read closes its SQLite handle in `finally` and unrefs the worker, so
 * keeping the thread warm for 15 minutes avoids cold-restart churn between
 * turns without pinning process exit.
 */
export const DEFAULT_WORLD_LEDGER_WORKER_IDLE_MS = 15 * 60_000;

function createWorldLedgerReader() {
  const queue = createSerialQueue();
  let client: ReturnType<typeof start> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let terminating: Promise<number> | undefined;
  let nextId = 0;

  const close = () => {
    clearTimeout(idleTimer);
    if (client) {
      terminating = client.worker.terminate();
      client = undefined;
    }
    return terminating;
  };

  function start() {
    const workerExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const worker = new Worker(new URL(`./world-ledger-worker${workerExt}`, import.meta.url));
    const stopped = new AbortController();
    const fail = (error: unknown) => {
      stopped.abort(error);
      if (client?.worker === worker) {
        clearTimeout(idleTimer);
        client = undefined;
      }
    };
    worker.once("error", fail);
    worker.once("exit", code => fail(new Error(`world ledger worker exited (${code})`)));
    worker.once("messageerror", error => {
      if (client?.worker === worker) close();
      fail(error);
    });
    return { worker, signal: stopped.signal };
  }

  return {
    close,
    read(request: WorldLedgerWorkerRequest, signal: AbortSignal) {
      return new Promise<WorldLedgerProjection>((resolve, reject) => {
        // A closing Session can leave the queue while another Session is scanning.
        const cancelQueued = () => reject(signal.reason);
        signal.addEventListener("abort", cancelQueued, { once: true });
        void queue.serialize(async () => {
          signal.removeEventListener("abort", cancelQueued);
          signal.throwIfAborted();
          clearTimeout(idleTimer);
          const current = client ??= start();
          current.worker.ref();
          const id = ++nextId;
          try {
            current.worker.postMessage({ id, request });
            const [reply] = await once(current.worker, "message", {
              signal: AbortSignal.any([signal, current.signal]),
            }) as [WorldLedgerWorkerReply];
            if (reply.id !== id) throw new Error("world ledger worker replied to a different request");
            if ("error" in reply) throw new Error(reply.error);
            return reply.projection;
          } finally {
            if (client === current) {
              // An interrupted scan must release its SQLite snapshot before the next read.
              if (signal.aborted) await close();
              else {
                current.worker.unref();
                idleTimer = setTimeout(close, DEFAULT_WORLD_LEDGER_WORKER_IDLE_MS).unref();
              }
            }
          }
        }).then(resolve, reject);
      });
    },
  };
}

type SessionWorldLedgerInputs = [
  stores: Pick<DeploymentStores, "openWorldProvider">,
  session: Pick<SessionStateRecord, "world" | "sessionKey">,
  environment: Pick<AdapterEnvironmentFacts, "adapterId" | "stateSnapshot" | "dimension">,
  spatialSpaceId: string | undefined,
  clock: () => number,
  filePath?: string,
];

/** Creates a standalone ledger with its own reader. */
export function createSessionWorldLedger(...inputs: SessionWorldLedgerInputs) {
  return openSessionWorldLedger(undefined, ...inputs);
}

function openSessionWorldLedger(
  sharedReader: ReturnType<typeof createWorldLedgerReader> | undefined,
  ...[stores, session, environment, spatialSpaceId, clock, filePath]: SessionWorldLedgerInputs
) {
  const reader = sharedReader ?? createWorldLedgerReader();
  const observedSpaces = new Set<string>();
  const observeSpace = (value?: string) => {
    const space = value?.trim();
    if (!space || space.toLowerCase() === "unknown" || observedSpaces.has(space)) return;
    if (observedSpaces.size === 32) observedSpaces.delete(observedSpaces.values().next().value!);
    observedSpaces.add(space);
  };
  observeSpace(environment.dimension);
  observeSpace(spatialSpaceId);

  const scope = { type: "agent", agentId: session.sessionKey } as const;
  const world = { worldId: session.world.worldId, generation: session.world.generation, adapterId: environment.adapterId };
  const { selfSubject: self, fields } = environment.stateSnapshot ?? {};
  const empty = (): WorldLedgerProjection => ({
    snapshot: { worldLedger: { storageComplete: false } },
    objects: new Map(),
    rememberedContainers: new Map(),
    selfSpace: undefined,
    selfSpaceVerifiedAt: undefined,
    worldSpace: undefined,
    positionVerifiedAt: undefined,
  });
  type PointFact = Pick<WorldStateItem, "subject" | "property"> & {
    readonly field: "inventory" | "position" | "selfSpace" | "worldSpace" | "object";
    readonly refId: string;
    readonly item?: WorldStateItem;
  };
  const partition = worldPartitionFor(world, scope);
  let cached = empty();
  let spaceTransitionAt: number | undefined;
  let spaceTransitionCarryoverPosition: readonly [number, number, number] | undefined;
  let lastPositionForSpace: {
    readonly space: string;
    readonly position: readonly [number, number, number];
  } | undefined;
  let offlineSinceMs: number | undefined;
  let loaded = false;
  let refreshAt = -Infinity;
  let generation = 0;
  let observationRevision = 0;
  let duringScan: Map<string, PointFact> | undefined;
  let pending: Promise<void> | undefined;
  let observed: Promise<void> | undefined;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const provider = () =>
    stores.openWorldProvider(session.world.worldKey, {
      sessionKey: session.sessionKey,
    });

  const selectBoundary = (boundary: number | undefined) => {
    if (boundary === offlineSinceMs) return;
    offlineSinceMs = boundary;
    cached = empty();
    spaceTransitionAt = undefined;
    spaceTransitionCarryoverPosition = undefined;
    lastPositionForSpace = undefined;
    loaded = false;
    refreshAt = -Infinity;
    generation += 1;
  };
  const spaceVerifiedAtOf = (projection: Pick<WorldLedgerProjection, "selfSpace" | "selfSpaceVerifiedAt" | "worldSpace">) =>
    projection.selfSpace !== undefined ? projection.selfSpaceVerifiedAt : projection.worldSpace?.verifiedAt;
  const sameCarryoverPosition = (
    a: readonly [number, number, number] | undefined,
    b: readonly [number, number, number] | undefined,
  ): boolean =>
    a !== undefined &&
    b !== undefined &&
    Math.abs(a[0] - b[0]) < 1e-3 &&
    Math.abs(a[1] - b[1]) < 1e-3 &&
    Math.abs(a[2] - b[2]) < 1e-3;
  const sanitizeCrossSpacePosition = (
    prevSpaceRaw: string | undefined,
    prevPosition: readonly [number, number, number] | undefined,
    projection: WorldLedgerProjection,
  ): WorldLedgerProjection => {
    const prevSpace = prevSpaceRaw?.trim().toLowerCase();
    const nextSpace = projection.snapshot.currentSpace?.trim().toLowerCase();
    if (prevSpace !== undefined && nextSpace !== undefined && prevSpace !== nextSpace) {
      spaceTransitionAt = spaceVerifiedAtOf(projection) ?? clock();
      spaceTransitionCarryoverPosition =
        prevPosition ?? (lastPositionForSpace?.space === prevSpace ? lastPositionForSpace.position : undefined);
    }
    if (spaceTransitionAt !== undefined && projection.snapshot.currentPosition !== undefined) {
      const posAt = projection.positionVerifiedAt;
      const staleTimestamp = posAt === undefined || posAt < spaceTransitionAt;
      const sameTimestampCarryover =
        posAt === spaceTransitionAt &&
        sameCarryoverPosition(projection.snapshot.currentPosition, spaceTransitionCarryoverPosition);
      if (staleTimestamp || sameTimestampCarryover) {
        return {
          ...projection,
          snapshot: { ...projection.snapshot, currentPosition: undefined },
        };
      }
      spaceTransitionAt = undefined;
      spaceTransitionCarryoverPosition = undefined;
    }
    if (nextSpace !== undefined && projection.snapshot.currentPosition !== undefined) {
      lastPositionForSpace = { space: nextSpace, position: projection.snapshot.currentPosition };
    }
    return projection;
  };
  const readFull = async (boundary: number | undefined): Promise<WorldLedgerProjection> => {
    const source = provider();
    const fromProvider = () => readSessionWorldLedgerProjection(source, session, environment, boundary, {
      captureObjects: true, signal,
    });
    if (filePath === undefined) return fromProvider();
    // Let the provider finish opening the database before the read-only connection.
    signal.throwIfAborted();
    let stopWaiting!: () => void;
    const stopped = new Promise<void>(resolve => { stopWaiting = resolve; });
    signal.addEventListener("abort", stopWaiting, { once: true });
    await Promise.race([source.health(), stopped]).finally(() => signal.removeEventListener("abort", stopWaiting));
    signal.throwIfAborted();
    const file = await stat(filePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!file?.isFile()) {
      return fromProvider();
    }
    const request: WorldLedgerWorkerRequest = {
      kind: "session-world-ledger", filePath, providerId: source.identity.providerId, session: { sessionKey: session.sessionKey, world: session.world },
      environment: { adapterId: environment.adapterId, stateSnapshot: environment.stateSnapshot },
      offlineSinceMs: boundary, now: clock(),
    };
    signal.throwIfAborted();
    return reader.read(request, signal);
  };
  const applyPoints = (base: WorldLedgerProjection, facts: Iterable<PointFact>, boundary: number | undefined): WorldLedgerProjection => {
    let { currentPosition, worldLedger } = base.snapshot;
    let { selfSpace, selfSpaceVerifiedAt, worldSpace, positionVerifiedAt } = base;
    let storage: {
      verified: Map<string, VerifiedContainer>;
      remembered: Map<string, ReadonlyMap<string, number>>;
      verifiedCounts: Map<string, number>;
      rememberedCounts: Map<string, number>;
      durability: Map<string, AssetDurabilityReading>;
    } | undefined;
    for (const { field, refId, item, subject, property } of facts) {
      const fact = item && ledgerFact(item, boundary);
      const origin = item && (item.state.status === "known" || item.state.status === "stale") ? item.state.origin : undefined;
      const trusted = origin === "observed" || origin === "reported";
      const fresh = trusted && fact?.fresh === true;
      const payload = fact?.payload;
      if (field === "inventory") {
        const carried = fresh && (typeof payload === "string" || Array.isArray(payload) || isRecord(payload))
          ? ledgerCarried(payload, origin) : undefined;
        const { partialCarriedCounts: _counts, partialCarriedDurability: _wear, ...prior } = worldLedger;
        worldLedger = { ...prior, carriedOrigin: carried?.carriedOrigin, carriedCounts: carried?.carriedCounts,
          carriedDurability: carried?.carriedDurability, carriedDurabilityCoveredCounts: carried?.carriedDurabilityCoveredCounts,
          ...(carried?.partialCarriedCounts?.size ? { partialCarriedCounts: carried.partialCarriedCounts } : {}),
          ...(carried?.partialCarriedDurability?.size ? { partialCarriedDurability: carried.partialCarriedDurability } : {}),
        };
      } else if (field === "position") {
        currentPosition = fresh ? parsePosition3D(typeof payload === "string" ? payload : JSON.stringify(payload) ?? "") : undefined;
        positionVerifiedAt = currentPosition ? fact?.verifiedAt : undefined;
      } else if (field === "selfSpace" || field === "worldSpace") {
        const space = fresh && item ? ledgerSpace(payload, item, fact.verifiedAt) : undefined;
        if (field === "selfSpace") {
          selfSpace = space?.space;
          selfSpaceVerifiedAt = space?.verifiedAt;
        } else if (space && (newerSpace(space, worldSpace) ||
          (worldSpace?.subjectKey === space.subjectKey && worldSpace.verifiedAt === space.verifiedAt))) worldSpace = space;
        else if (!space && worldSpace?.subjectKey === `${subject.kind}:${worldSubjectId(subject)}`) {
          worldSpace = undefined;
          refreshAt = -Infinity;
        }
      } else {
        if (trusted && item && fact && isCognitionObjectFact(fact.value, property.name, item.subject.locationRef !== undefined)) {
          base.objects.set(refId, item);
        } else {
          base.objects.delete(refId);
        }
        const key = `${worldSubjectId(subject)}\u0000${property.name}`;
        const collections = trusted && item?.subject.locationRef !== undefined && fact?.value.type === "json" &&
          (fresh || fact.remembered) ? storageCollections(payload, property.name) : [];
        if (!collections.length && !(storage?.verified ?? worldLedger.verifiedContainers)?.has(key) &&
          !(storage?.remembered ?? base.rememberedContainers).has(key)) continue;
        storage ??= {
          verified: new Map(worldLedger.verifiedContainers), remembered: new Map(base.rememberedContainers),
          verifiedCounts: new Map(worldLedger.verifiedStorageCounts), rememberedCounts: new Map(worldLedger.rememberedStorageCounts),
          durability: new Map(worldLedger.verifiedStorageDurability),
        };
        const prior = storage.verified.get(key);
        if (prior) {
          adjustStorageCounts(storage.verifiedCounts, prior.counts, -1);
          adjustStorageDurability(storage.durability, prior.durability, -1);
          storage.verified.delete(key);
        }
        const oldCounts = storage.remembered.get(key);
        if (oldCounts) {
          adjustStorageCounts(storage.rememberedCounts, oldCounts, -1);
          storage.remembered.delete(key);
        }
        if (collections.length) {
          const container = ledgerStorage(collections);
          if (fresh) {
            storage.verified.set(key, container);
            adjustStorageCounts(storage.verifiedCounts, container.counts, 1);
            adjustStorageDurability(storage.durability, container.durability, 1);
          } else {
            storage.remembered.set(key, container.counts);
            adjustStorageCounts(storage.rememberedCounts, container.counts, 1);
          }
        }
      }
    }
    if (storage && worldLedger.storageComplete) {
      base.rememberedContainers = storage.remembered;
      worldLedger = { ...worldLedger,
        verifiedContainers: storage.verified.size ? storage.verified : undefined,
        rememberedContainerKeys: new Set(storage.remembered.keys()),
        verifiedStorageCounts: storage.verifiedCounts.size ? storage.verifiedCounts : undefined,
        rememberedStorageCounts: storage.rememberedCounts.size ? storage.rememberedCounts : undefined,
        verifiedStorageDurability: storage.durability.size ? storage.durability : undefined,
      };
    }
    const currentSpace = selfSpace ?? worldSpace?.space;
    return sanitizeCrossSpacePosition(base.snapshot.currentSpace, base.snapshot.currentPosition, {
      ...base,
      selfSpace,
      selfSpaceVerifiedAt,
      worldSpace,
      positionVerifiedAt,
      snapshot: { currentPosition, currentSpace, worldLedger },
    });
  };

  const reconcile = (boundary?: number): Promise<void> | undefined => {
    selectBoundary(boundary);
    if (signal.aborted || pending || clock() < refreshAt) return pending;
    const revision = generation;
    const updates = new Map<string, PointFact>();
    duringScan = updates;
    refreshAt = clock() + STORAGE_FACT_CACHE_MS;
    pending = Promise.resolve().then(() => readFull(boundary)).catch(empty).then(async result => {
      await observed;
      if (revision !== generation || signal.aborted) return;
      // Merge point observations accepted during the scan before publishing the
      // snapshot. Room transitions and inventory changes cannot be rolled back.
      const prevSpace = cached.snapshot.currentSpace;
      const prevPosition = cached.snapshot.currentPosition;
      const merged = updates.size === 0 ? result : applyPoints(result, updates.values(), boundary);
      cached = sanitizeCrossSpacePosition(prevSpace, prevPosition, merged);
      loaded = true;
      observeSpace(cached.snapshot.currentSpace);
    }).finally(() => {
      pending = undefined;
      duringScan = undefined;
      // Keep callers waiting on the superseded scan attached to the new boundary.
      if (revision !== generation) return reconcile(offlineSinceMs);
    });
    return pending;
  };
  const fieldOf = (subject: WorldStateItem["subject"], property: WorldStateItem["property"]): PointFact["field"] | undefined => {
    const isSelf = subject.kind === self?.kind && worldSubjectId(subject) === self.id;
    if (isSelf && property.name === (fields?.inventory ?? "inventory")) return "inventory";
    if (isSelf && property.name === (fields?.position ?? "position")) return "position";
    const dimension = fields?.dimension;
    const isDimension = dimension === undefined ? property.name === "space" || property.name === "dimension" :
      property.name === dimension || `${property.namespace}:${property.name}` === dimension;
    if (isDimension && isSelf) return "selfSpace";
    if (isDimension && dimension !== undefined) return "worldSpace";
    return isSelf || subject.kind !== "object" ? undefined : "object";
  };

  return {
    observeSpace,
    observe(batch: WorldObservationBatch, result: WorldIngestionResult, boundary?: number) {
      if (signal.aborted) return Promise.resolve();
      selectBoundary(boundary);
      const changes = new Map<string, PointFact>();
      batch.observations.forEach((observation, index) => {
        if (result.results[index]?.status !== "accepted") return;
        const { subject, property } = observation;
        const field = fieldOf(subject, property);
        if (field === undefined) return;
        const refId = worldStateResourceId({ ...partition, subject, property });
        if (field === "object" && !cached.objects.has(refId)) {
          const storageKey = `${worldSubjectId(subject)}\u0000${property.name}`;
          const prior = cached.snapshot.worldLedger.verifiedContainers?.has(storageKey) || cached.rememberedContainers.has(storageKey);
          const value = observation.kind === "assertion" ? observation.value : undefined;
          const located = subject.locationRef !== undefined;
          if (!prior && (!value || !(isCognitionObjectFact(value, property.name, located) ||
            (located && value.type === "json" && storageCollections(value.value, property.name).length > 0)))) return;
        }
        changes.set(refId, { subject, property, field, refId });
      });
      if (changes.size === 0) return Promise.resolve();
      observationRevision += 1;
      const updates = Promise.all(Array.from(changes.values(), async change => {
        const page = await provider().getCurrent({
          world, subjects: [change.subject], properties: [change.property], limit: 1,
        }, { scope, signal });
        return { ...change, item: page.items[0] };
      }));
      const previous = observed;
      const next = Promise.all([previous, updates]).then(([, facts]) => {
        if (signal.aborted || boundary !== offlineSinceMs) return;
        for (const change of facts) duringScan?.set(change.refId, change);
        cached = applyPoints(cached, facts, boundary);
        observeSpace(cached.snapshot.currentSpace);
      }).catch(() => { refreshAt = -Infinity; }).finally(() => { if (observed === next) observed = undefined; });
      observed = next;
      return next;
    },
    async refresh(boundary?: number) {
      const scan = reconcile(boundary);
      if (!loaded || filePath === undefined) await scan;
      await observed;
      return boundary === offlineSinceMs ? cached.snapshot : empty().snapshot;
    },
    async sampleExternalSelf(boundary?: number) {
      // Direct writes through the deployment store do not emit session observations.
      // Sample only the declared self and indexed dimension at explicit run boundaries.
      selectBoundary(boundary);
      await pending;
      if (signal.aborted || boundary !== offlineSinceMs) return;
      const revision = observationRevision;
      const fresh = await readSessionWorldLedgerProjection(provider(), session, environment, boundary, {
        includeStorage: false, signal,
      });
      if (revision !== observationRevision || boundary !== offlineSinceMs || signal.aborted) return;
      const { currentPosition, currentSpace, worldLedger: { storageComplete: _, ...carried } } = fresh.snapshot;
      const { partialCarriedCounts: _counts, partialCarriedDurability: _wear, ...prior } = cached.snapshot.worldLedger;
      cached = sanitizeCrossSpacePosition(cached.snapshot.currentSpace, cached.snapshot.currentPosition, {
        ...cached,
        selfSpace: fresh.selfSpace,
        selfSpaceVerifiedAt: fresh.selfSpaceVerifiedAt,
        worldSpace: fresh.worldSpace,
        positionVerifiedAt: fresh.positionVerifiedAt,
        snapshot: { currentPosition, currentSpace, worldLedger: { ...prior, ...carried } },
      });
      observeSpace(currentSpace);
    },
    readObjectSnapshot(boundary?: number) {
      reconcile(boundary);
      return { items: cached.objects.values(), truncated: !cached.snapshot.worldLedger.storageComplete };
    },
    runtimeFacts(boundary?: number) {
      reconcile(boundary);
      const snapshot = cached.snapshot;
      const ledger = snapshot.worldLedger;
      return {
        ...(ledger.carriedOrigin && !ledger.carriedCounts &&
          (ledger.carriedDurability?.size || ledger.partialCarriedCounts?.size || ledger.partialCarriedDurability?.size) &&
          { carriedOrigin: ledger.carriedOrigin }),
        ...(ledger.carriedOrigin === "observed" && ledger.carriedCounts && { assetCounts: ledger.carriedCounts }),
        ...(ledger.carriedOrigin === "reported" && ledger.carriedCounts && { reportedAssetCounts: ledger.carriedCounts }),
        ...(!ledger.carriedCounts && ledger.partialCarriedCounts?.size && { partialAssetCounts: ledger.partialCarriedCounts }),
        ...(ledger.carriedDurability?.size && { carriedDurability: ledger.carriedDurability }),
        ...(!ledger.carriedDurability?.size && ledger.partialCarriedDurability?.size &&
          { partialCarriedDurability: ledger.partialCarriedDurability }),
        ...(snapshot.currentPosition && { currentPosition: snapshot.currentPosition }),
        ...(snapshot.currentSpace && { currentSpace: snapshot.currentSpace }),
        ...(ledger.verifiedStorageCounts && { verifiedStorageAssetCounts: ledger.verifiedStorageCounts }),
        ...(ledger.rememberedStorageCounts && { storageAssetCounts: ledger.rememberedStorageCounts }),
        ...(observedSpaces.size > 0 && { knownSpaces: [...observedSpaces] }),
      };
    },
    async close() {
      lifetime.abort();
      if (sharedReader === undefined) await reader.close();
      await pending;
      await observed;
    },
  };
}

const UNATTRIBUTABLE_PROPERTY_NAMES = new Set([
  "summary", "time_of_day", "velocity", "position", "eye_position",
  "yaw", "pitch", "on_ground", "held_item", "empty_slots",
  "in_water", "underwater", "in_lava", "on_fire", "is_sneaking", "is_sprinting", "air", "oxygen",
]);

function isAttributableWorldAssertion(
  subject: unknown,
  property: unknown
): boolean {
  if (isRecord(subject)) {
    if (subject.kind === "world") {
      return false;
    }
    const subjectId =
      typeof subject.entityId === "string"
        ? subject.entityId
        : typeof subject.objectId === "string"
          ? subject.objectId
          : undefined;
    if (subjectId === "world" || subjectId?.endsWith(":world") === true) {
      return false;
    }
  }
  if (isRecord(property) && typeof property.name === "string") {
    const name = property.name;
    if (
      UNATTRIBUTABLE_PROPERTY_NAMES.has(name.slice(name.lastIndexOf(".") + 1)) ||
      name.endsWith("_summary") ||
      name === "entities.count" ||
      name.endsWith(".entities.count") ||
      name.startsWith("slot.") ||
      name.includes(".slot.")
    ) {
      return false;
    }
  }
  return true;
}

function phaseError(sessionKey: string, phase: SessionPhase): SessionServiceError {
  return new SessionServiceError(
    "invalid_phase",
    `session ${sessionKey} is ${phase}`
  );
}

const DEFAULT_HISTORY_RETAIN_RATIO = 0.3;

const SESSION_FAST_REASONING_TEMPLATE: ReasoningProfileTemplate = {
  ...DEFAULT_FAST_REASONING_TEMPLATE,
  context: {
    ...DEFAULT_FAST_REASONING_TEMPLATE.context,
    budget: {
      ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
      // Allow the preloaded blueprint schemas alongside on-demand packages
      // with room for dynamic context under the conservative token estimate.
      maxInputTokens: 40_000,
    },
    maxHistoryMessages: 32,
    historyRetainMessages: 10,
    maxDynamicEntries: 14,
  },
  // Disable automatic memory recall on high-frequency fast Runs so remote
  // memory backends (e.g. Hindsight) never add multi-second latency to every
  // routine turn; deliberate Runs keep auto-retrieval and the Agent can query
  // memory on demand via resource__query at any time.
  retrievalPlan: {
    sources: [],
  },
};

const SESSION_DELIBERATE_REASONING_TEMPLATE: ReasoningProfileTemplate = {
  ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  context: {
    ...DEFAULT_DELIBERATE_REASONING_TEMPLATE.context,
    historyRetainMessages: 24,
  },
};

function mergeTemplate(
  base: ReasoningProfileTemplate,
  overrides?: Partial<ReasoningProfileTemplate>
): ReasoningProfileTemplate {
  if (overrides === undefined) {
    return base;
  }
  const mergedContext =
    overrides.context !== undefined &&
    overrides.context.historyRetainMessages === undefined &&
    overrides.context.maxHistoryMessages > 0
      ? {
          ...overrides.context,
          historyRetainMessages: Math.max(
            1,
            Math.floor(
              overrides.context.maxHistoryMessages * DEFAULT_HISTORY_RETAIN_RATIO
            )
          ),
        }
      : overrides.context;
  if (mergedContext === undefined && overrides.maxOutputTokens !== undefined) {
    return {
      ...base,
      ...overrides,
      context: {
        ...base.context,
        budget: {
          ...base.context.budget,
          maxOutputTokens: overrides.maxOutputTokens,
        },
      },
    };
  }
  if (mergedContext !== undefined && overrides.maxOutputTokens === undefined) {
    return {
      ...base,
      ...overrides,
      maxOutputTokens: mergedContext.budget.maxOutputTokens,
      context: mergedContext,
    };
  }
  return {
    ...base,
    ...overrides,
    ...(mergedContext === undefined ? {} : { context: mergedContext }),
  };
}

function resolveSessionTemplates(models: AgentProfileModels): {
  readonly fast: ReasoningProfileTemplate;
  readonly deliberate: ReasoningProfileTemplate;
} {
  const sameModel = models.fast === models.deliberate;
  let fastOverrides = models.fastTemplate;
  let deliberateOverrides = models.deliberateTemplate;
  if (sameModel) {
    const fastReasoning = fastOverrides?.reasoning;
    const deliberateReasoning = deliberateOverrides?.reasoning;
    if (fastReasoning !== undefined && deliberateReasoning === undefined) {
      deliberateOverrides = {
        ...deliberateOverrides,
        reasoning: structuredClone(fastReasoning),
      };
    } else if (deliberateReasoning !== undefined && fastReasoning === undefined) {
      fastOverrides = {
        ...fastOverrides,
        reasoning: structuredClone(deliberateReasoning),
      };
    }
  }
  let deliberateTemplate = mergeTemplate(
    SESSION_DELIBERATE_REASONING_TEMPLATE,
    deliberateOverrides
  );
  let fastTemplate = mergeTemplate(
    SESSION_FAST_REASONING_TEMPLATE,
    fastOverrides
  );
  if (sameModel) {
    // A single context override supplies the shared watermarks. Keep both
    // explicit contexts intact when the caller configures them independently.
    const sharedContext =
      deliberateOverrides?.context !== undefined
        ? deliberateTemplate.context
        : fastOverrides?.context !== undefined
          ? fastTemplate.context
          : { maxHistoryMessages: 48, historyRetainMessages: 16 };
    const watermarks = {
      maxHistoryMessages: sharedContext.maxHistoryMessages,
      historyRetainMessages: sharedContext.historyRetainMessages,
    };
    if (fastOverrides?.context === undefined) {
      fastTemplate = {
        ...fastTemplate,
        context: { ...fastTemplate.context, ...watermarks },
      };
    }
    if (deliberateOverrides?.context === undefined) {
      deliberateTemplate = {
        ...deliberateTemplate,
        context: { ...deliberateTemplate.context, ...watermarks },
      };
    }
  }
  return { fast: fastTemplate, deliberate: deliberateTemplate };
}

export type SameModelCacheIssueCode =
  | "window_geometry_mismatch"
  | "reasoning_cache_split";

export interface SameModelCacheIssue {
  readonly code: SameModelCacheIssueCode;
  readonly message: string;
  readonly modes: Readonly<Record<string, string>>;
}

/**
 * Inspects a session's configured reasoning profiles for same-model KV-cache
 * hazards without mutating explicit operator overrides.
 *
 * Returns an empty list for heterogeneous multi-model setups. For same-model
 * profiles (`models.fast === models.deliberate`), reports:
 * - `window_geometry_mismatch`: differing `(maxHistoryMessages, historyRetainMessages)`
 *   across fast / deliberate / retrospective profiles, which shifts the sliding
 *   window head on mode switches and invalidates history prefix reuse.
 * - `reasoning_cache_split`: differing `(reasoning.enabled, reasoning.effort)`
 *   across fast / deliberate / retrospective profiles, which partitions
 *   `cacheModelKey` and provider-side KV trees (e.g. DeepSeek effort trees).
 */
export function inspectSameModelCacheCompatibility(
  models: AgentProfileModels
): readonly SameModelCacheIssue[] {
  if (models.fast !== models.deliberate) {
    return [];
  }
  const templates = resolveSessionTemplates(models);
  const retrospective = buildSessionRetrospectiveProfile(models);
  const entries: readonly {
    readonly name: "fast" | "deliberate" | "retrospective";
    readonly maxHistoryMessages: number;
    readonly historyRetainMessages: number | undefined;
    readonly reasoningEnabled: boolean;
    readonly reasoningEffort: string | null;
  }[] = [
    {
      name: "fast",
      maxHistoryMessages: templates.fast.context.maxHistoryMessages,
      historyRetainMessages: templates.fast.context.historyRetainMessages,
      reasoningEnabled: templates.fast.reasoning?.enabled ?? false,
      reasoningEffort: templates.fast.reasoning?.effort ?? null,
    },
    {
      name: "deliberate",
      maxHistoryMessages: templates.deliberate.context.maxHistoryMessages,
      historyRetainMessages: templates.deliberate.context.historyRetainMessages,
      reasoningEnabled: templates.deliberate.reasoning?.enabled ?? false,
      reasoningEffort: templates.deliberate.reasoning?.effort ?? null,
    },
    ...(retrospective === undefined
      ? []
      : [
          {
            name: "retrospective" as const,
            maxHistoryMessages: retrospective.context.maxHistoryMessages,
            historyRetainMessages: retrospective.context.historyRetainMessages,
            reasoningEnabled: retrospective.reasoning?.enabled ?? false,
            reasoningEffort: retrospective.reasoning?.effort ?? null,
          },
        ]),
  ];

  const issues: SameModelCacheIssue[] = [];
  const windowSignatures = entries.map((entry) => [
    entry.name,
    `${entry.maxHistoryMessages}/${entry.historyRetainMessages ?? "default"}`,
  ] as const);
  if (new Set(windowSignatures.map(([, sig]) => sig)).size > 1) {
    const modes = Object.fromEntries(windowSignatures);
    issues.push({
      code: "window_geometry_mismatch",
      message: `Same-model profiles (${models.fast}) use different history window watermarks (${windowSignatures.map(([k, v]) => `${k}=${v}`).join(", ")}), which shifts the sliding window head across mode switches and breaks prefix KV-cache reuse.`,
      modes,
    });
  }

  const reasoningSignatures = entries.map((entry) => [
    entry.name,
    `${entry.reasoningEnabled ? "on" : "off"}:${entry.reasoningEffort ?? "default"}`,
  ] as const);
  if (new Set(reasoningSignatures.map(([, sig]) => sig)).size > 1) {
    const modes = Object.fromEntries(reasoningSignatures);
    issues.push({
      code: "reasoning_cache_split",
      message: `Same-model profiles (${models.fast}) use different reasoning settings (${reasoningSignatures.map(([k, v]) => `${k}=${v}`).join(", ")}), which partitions ContextEngine cacheModelKey and provider-side KV-cache trees across mode switches.`,
      modes,
    });
  }

  return issues;
}

export function buildSessionReasoningProfiles(
  models: AgentProfileModels
): ReturnType<typeof buildReasoningProfiles> {
  const templates = resolveSessionTemplates(models);
  return buildReasoningProfiles({
    provider: models.provider.providerId,
    models: {
      fast: models.fast,
      deliberate: models.deliberate,
    },
    fast: templates.fast,
    deliberate: templates.deliberate,
  });
}

/**
 * Builds the optional profile used only for `macro_retrospective` Runs.
 * Returns `undefined` when no retrospective template is configured so those
 * Runs fall back to the session's deliberate profile unchanged.
 */
export function buildSessionRetrospectiveProfile(
  models: AgentProfileModels
): ReasoningProfile | undefined {
  if (models.retrospectiveTemplate === undefined) {
    return undefined;
  }
  const templates = resolveSessionTemplates(models);
  const retrospectiveOverrides: Partial<ReasoningProfileTemplate> =
    models.retrospectiveTemplate.maxModelCalls === undefined
      ? {
          ...models.retrospectiveTemplate,
          maxModelCalls: Math.min(
            templates.deliberate.maxModelCalls,
            DEFAULT_RETROSPECTIVE_MAX_MODEL_CALLS
          ),
        }
      : models.retrospectiveTemplate;
  return buildReasoningProfiles({
    provider: models.provider.providerId,
    models: {
      fast: models.fast,
      deliberate: models.deliberate,
    },
    deliberate: mergeTemplate(templates.deliberate, retrospectiveOverrides),
  }).deliberate;
}

function intervalEnd(
  intervals: readonly TimeInterval[],
  at: number
): readonly TimeInterval[] {
  return intervals.map((interval) =>
    interval.to === undefined
      ? { ...interval, to: Math.max(interval.from, at) }
      : interval
  );
}

/**
 * Closes any open offline intervals at `at`, or appends a new closed interval
 * from `fallbackFrom` to `at` when none are open.
 */
function closeOrAppendOfflineInterval(
  intervals: readonly TimeInterval[],
  fallbackFrom: number,
  at: number
): {
  readonly intervals: readonly TimeInterval[];
  readonly closed: TimeInterval;
} {
  let latestClosed: TimeInterval | undefined;
  const next = intervals.map((interval) => {
    if (interval.to === undefined) {
      const closed: TimeInterval = {
        ...interval,
        to: Math.max(interval.from, at),
      };
      latestClosed = closed;
      return closed;
    }
    return interval;
  });
  if (latestClosed !== undefined) {
    return { intervals: next, closed: latestClosed };
  }
  const appended: TimeInterval = {
    from: fallbackFrom,
    to: Math.max(fallbackFrom, at),
  };
  return { intervals: [...intervals, appended], closed: appended };
}

/**
 * Reconnection is the freshness boundary for both world queries and the ledger.
 * Open intervals have no reconnect timestamp yet.
 */
function latestOfflineBoundary(
  intervals: readonly TimeInterval[]
): number | undefined {
  for (let index = intervals.length - 1; index >= 0; index -= 1) {
    const interval = intervals[index];
    if (interval !== undefined && interval.to !== undefined) {
      return interval.to;
    }
  }
  return undefined;
}

interface ObservationIngestion {
  readonly result: WorldIngestionResult;
  readonly batch: WorldObservationBatch;
}

function readObservationIngestion(event: SessionObserverEvent) {
  return event.kind === "observation_ingested"
    ? event.payload as ObservationIngestion
    : undefined;
}

function earliestAcceptedAssertionAt(
  ingestion: ObservationIngestion | undefined,
  from: number,
  fallback?: number
): number | undefined {
  let earliest: number | undefined;
  let accepted = false;
  ingestion?.batch.observations.forEach((observation, index) => {
    if (
      observation.kind !== "assertion" ||
      ingestion.result.results[index]?.status !== "accepted"
    ) return;
    const value = observation.value;
    if (
      value.type === "json" &&
      isRecord(value.value) &&
      (value.value.stale === true || value.value.fromPriorSession === true)
    ) return;
    accepted = true;
    const at = observation.observedAt ?? observation.assertedAt ?? observation.recordedAt;
    if (at >= from) earliest = Math.min(earliest ?? at, at);
  });
  return earliest ?? (accepted ? fallback : undefined);
}

function sessionFactSignal(input: {
  readonly sessionKey: string;
  readonly kind: "offline" | "paused" | "reconnected";
  readonly fact: string;
  readonly source: string;
  readonly at: number;
  readonly interval?: TimeInterval;
  readonly idAt: number;
}): ContextSignal {
  const summary: Record<string, unknown> = { fact: input.fact };
  if (input.interval !== undefined) {
    summary.from = new Date(input.interval.from).toISOString();
    summary.to =
      input.interval.to === undefined
        ? null
        : new Date(input.interval.to).toISOString();
  } else {
    summary.at = new Date(input.at).toISOString();
  }
  summary.gameStateChange = "unknown";
  return {
    id: `session:${input.sessionKey}:${input.kind}:${input.idAt}`,
    kind: "event",
    source: input.source,
    summary: JSON.stringify(summary),
    createdAt: input.at,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ActiveStandingExecution {
  readonly expiresAt: number;
  readonly skillLabel: string;
}

const STANDING_PREEMPT_SETTLE_WAIT_MS = 1_500;

function trackStandingExecution(
  executions: Map<string, ActiveStandingExecution>,
  executionId: string,
  skillLabel: string,
  now: number
): void {
  executions.set(executionId, { expiresAt: now + 600_000, skillLabel });
}

function releaseStandingExecution(
  executions: Map<string, ActiveStandingExecution>,
  executionId: string
): void {
  executions.delete(executionId);
}

function pruneExpiredStandingExecutions(
  executions: Map<string, ActiveStandingExecution>,
  now: number
): void {
  for (const [id, entry] of executions) {
    if (entry.expiresAt <= now) {
      executions.delete(id);
    }
  }
}

function standingExecutionInFlight(
  executions: Map<string, ActiveStandingExecution>,
  now: number
): boolean {
  pruneExpiredStandingExecutions(executions, now);
  return executions.size > 0;
}

function activeStandingExecution(
  executions: Map<string, ActiveStandingExecution>,
  now: number
): {
  readonly executionId: string;
  readonly skillLabel: string;
  readonly kind: "standing_order";
} | null {
  pruneExpiredStandingExecutions(executions, now);
  let latest: {
    readonly executionId: string;
    readonly skillLabel: string;
    readonly kind: "standing_order";
  } | null = null;
  for (const [executionId, entry] of executions) {
    latest = {
      executionId,
      skillLabel: entry.skillLabel,
      kind: "standing_order",
    };
  }
  return latest;
}

async function waitForL4ExecutionStop(
  l4: Pick<DeploymentStores["l4"], "getStatus" | "subscribe">,
  executionId: string,
  timeoutMs: number
): Promise<boolean> {
  const isSettled = (status: string): boolean =>
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "unknown";
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;
    const done = (value: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe?.();
      resolve(value);
    };
    unsubscribe = l4.subscribe((event) => {
      if (event.executionId === executionId && isSettled(event.status)) {
        done(true);
      }
    });
    if (settled) {
      unsubscribe();
      return;
    }
    timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    void l4
      .getStatus(executionId)
      .then((record) => {
        if (record === null || isSettled(record.status)) {
          done(true);
        }
      })
      .catch(() => done(false));
  });
}

function recordedAt(
  record: SessionStateRecord,
  patch: Partial<SessionStateRecord>,
  at: number
): SessionStateRecord {
  return {
    ...record,
    ...patch,
    updatedAt: at,
    lastObservedAt: at,
  };
}

function isStandingOrderOrigin(toolCallId: string | undefined): boolean {
  return (
    toolCallId?.startsWith("agent_standing_order:") === true ||
    toolCallId?.startsWith("standing:") === true
  );
}

function readSetbackDeclarations(value: unknown): SetbackDeclaration[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const declarations: SetbackDeclaration[] = [];
  for (const entry of value) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      (entry as { readonly category?: unknown }).category !== "setback" ||
      typeof (entry as { readonly eventType?: unknown }).eventType !==
        "string" ||
      ((entry as { readonly severity?: unknown }).severity !== "notable" &&
        (entry as { readonly severity?: unknown }).severity !== "severe")
    ) {
      continue;
    }
    const record = entry as {
      readonly eventType: string;
      readonly category: "setback";
      readonly severity: "notable" | "severe";
      readonly magnitudeField?: string;
      readonly factFields?: readonly string[];
    };
    declarations.push({
      eventType: record.eventType,
      category: "setback",
      severity: record.severity,
      ...(record.magnitudeField === undefined
        ? {}
        : { magnitudeField: record.magnitudeField }),
      ...(record.factFields === undefined
        ? {}
        : { factFields: record.factFields }),
    });
  }
  return declarations;
}

export function createSessionService(
  options: SessionServiceOptions
): SessionService {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw new SessionServiceError(
      "invalid_configuration",
      "session service requires a non-empty dataDir"
    );
  }
  const clock = options.clock ?? Date.now;
  const states =
    options.states ?? createSessionStateStore({ dataDir: options.dataDir });
  const stateLocks = new Map<string, Promise<unknown>>();
  const withStateLock = <T>(
    sessionKey: string,
    task: () => Promise<T>
  ): Promise<T> => {
    const previous = stateLocks.get(sessionKey) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    stateLocks.set(sessionKey, settled);
    return run.finally(() => {
      if (stateLocks.get(sessionKey) === settled) {
        stateLocks.delete(sessionKey);
      }
    });
  };
  const live = new Map<string, LiveSession>();
  const ledgerReader = createWorldLedgerReader();
  const macroRetrospectiveSessions = new Map<
    string,
    RetrospectivePreferredMode[]
  >();
  const resolveSessionDriver = (
    spec: Pick<SessionSpec, "driver">,
    moduleEntry?: CatalogAdapterPackage
  ): ResolvedDriverConfig => {
    const adapterDefault = moduleEntry?.module.defaultDriver;
    if (adapterDefault !== undefined) {
      try {
        validateAdapterDefaultDriverConfig(adapterDefault);
      } catch (error) {
        throw new SessionServiceError(
          "invalid_configuration",
          error instanceof Error
            ? `${moduleEntry!.packageId}.defaultDriver: ${error.message}`
            : String(error)
        );
      }
    }
    try {
      return resolveEffectiveDriverConfig(adapterDefault, spec.driver);
    } catch (error) {
      throw new SessionServiceError(
        "invalid_configuration",
        error instanceof Error ? error.message : String(error)
      );
    }
  };
  const macroRetrospectiveDeferrals = new Map<
    string,
    () => boolean | Promise<boolean>
  >();
  const modeDecisions = new Map<string, ModeChangeRecord>();
  const continuationQueue = createContinuationQueue();
  const pauseTimeoutMs = options.pauseTimeoutMs ?? 30_000;
  const stopTimeoutMs =
    options.stopTimeoutMs ?? Math.min(pauseTimeoutMs, 2_000);
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const wakeups =
    options.wakeups ?? createWakeupStore({ dataDir: options.dataDir });
  const externalSignalChannels =
    options.externalSignalChannels ?? createExternalSignalChannelRegistry();
  const validateExternalSignalsForSpec = (
    externalSignals: SessionSpec["externalSignals"]
  ): void => {
    if (externalSignals?.enabled === true) {
      resolveExternalSignalChannelFactory(
        externalSignals,
        externalSignalChannels
      );
    }
  };
  const agendaStoreFor = options.agendaStoreFor ?? (({ dataDir, sessionKey }) => createAgendaStore({
    persistence: createFileAgendaPersistence({ filePath: join(dataDir, "sessions", sessionKey, "agenda.json") }), clock,
  }));
  const workspaceStoreFor: NonNullable<SessionServiceOptions["workspaceStoreFor"]> =
    options.workspaceStoreFor ??
    ((input) =>
      createWorkingContextStore({
        ...(input.maxListItems === undefined ? {} : { limits: { maxListItems: input.maxListItems } }),
        persistence: createFileWorkingContextPersistence({
          dataDir: join(
            input.dataDir,
            "sessions",
            input.sessionKey,
            "workspace"
          ),
        }),
        clock,
      }));
  let closing: Promise<void> | undefined;

  const recordFor = async (sessionKey: string): Promise<SessionStateRecord> => {
    const record = await states.get(sessionKey);
    if (record === null) {
      throw new SessionServiceError(
        "not_found",
        `session ${sessionKey} does not exist`
      );
    }
    return record;
  };

  const sessionAffect = async (sessionKey: string, change?: { vector: Partial<AffectVector> }) => {
    const session = live.get(sessionKey);
    const at = clock();
    const offline = session?.offlineIntervals.current ?? [];
    const paused = session?.pausedIntervals.current ?? [];
    let controller = session?.affectController;
    if (!session) {
      const spec = await options.specs.get(sessionKey);
      if (!spec) throw new SessionServiceError("not_found", `session ${sessionKey} does not exist`);
      if (!spec.affect) return null;
      controller = await loadStoppedSessionAffect({
        sessionKey,
        sessionDir: join(options.dataDir, "sessions", sessionKey),
        config: spec.affect,
      }, at) ?? undefined;
    }
    if (!controller) return null;
    return change
      ? controller.setVector(change.vector, at, offline, paused)
      : controller.readStatus(at, offline, paused);
  };

  const syncIntervals = (record: SessionStateRecord) => {
    const session = live.get(record.sessionKey);
    if (session) {
      session.pausedIntervals.current = record.pausedIntervals;
      session.offlineIntervals.current = record.offlineIntervals;
    }
    return record;
  };
  const save = (
    record: SessionStateRecord,
    patch: Partial<SessionStateRecord> = {}
  ): Promise<SessionStateRecord> =>
    states.save(recordedAt(record, patch, clock())).then(syncIntervals);

  /** A configuration change is not an observation; keep `lastObservedAt`. */
  const saveChange = (
    record: SessionStateRecord,
    patch: Partial<SessionStateRecord> = {}
  ): Promise<SessionStateRecord> =>
    states.save({ ...record, ...patch, updatedAt: clock() }).then(syncIntervals);

  /**
   * Operator edits only apply to a Session without a runtime. The phase check
   * comes first; the live check stays as a state-consistency guard.
   */
  const assertOperatorMutable = (
    sessionKey: string,
    record: SessionStateRecord,
    action: string
  ): void => {
    if (
      record.phase !== "created" &&
      record.phase !== "failed" &&
      record.phase !== "stopped"
    ) {
      throw new SessionServiceError(
        "invalid_phase",
        `session ${sessionKey} is ${record.phase}; stop it before ${action}`
      );
    }
    if (live.has(sessionKey)) {
      throw new SessionServiceError(
        "invalid_configuration",
        `session ${sessionKey} still has a live runtime`
      );
    }
  };

  /**
   * Validates the runtime shape of an operator patch once: identity fields may
   * be resent unchanged but never changed, and explicit null is not "keep".
   */
  const readSessionUpdatePatch = (
    record: SessionStateRecord,
    patch: SessionUpdate
  ): SessionUpdate => {
    const raw = patch as {
      readonly connection?: unknown;
      readonly brief?: unknown;
      readonly limits?: unknown;
      readonly grants?: unknown;
      readonly driver?: unknown;
      readonly debug?: unknown;
      readonly affect?: unknown;
      readonly actionThought?: unknown;
      readonly externalSignals?: unknown;
      readonly supervision?: unknown;
      readonly retrospective?: unknown;
      readonly profileId?: unknown;
      readonly packageId?: unknown;
      readonly worldKey?: unknown;
    };
    if (
      raw.connection === null ||
      raw.brief === null ||
      raw.limits === null ||
      raw.grants === null ||
      raw.driver === null ||
      raw.debug === null ||
      raw.affect === null ||
      raw.actionThought === null ||
      raw.externalSignals === null ||
      raw.supervision === null ||
      raw.retrospective === null
    ) {
      throw new SessionServiceError(
        "invalid_configuration",
        "mutable Session fields must be omitted, not null"
      );
    }
    if (
      (raw.profileId !== undefined &&
        raw.profileId !== record.profileId) ||
      (raw.packageId !== undefined &&
        raw.packageId !== record.packageId) ||
      (raw.worldKey !== undefined && raw.worldKey !== record.worldKey)
    ) {
      throw new SessionServiceError(
        "invalid_configuration",
        "profileId, packageId and worldKey cannot change; create a new Session instead"
      );
    }
    return patch;
  };

  const recordFailure = (
    record: SessionStateRecord,
    error: unknown
  ): Promise<SessionStateRecord> =>
    save(record, { phase: "failed", lastError: errorText(error) });

  const currentProfile = async (
    record: SessionStateRecord
  ): Promise<AgentProfile> => {
    const profile = await options.profiles.get(record.profileId);
    if (profile === null) {
      throw new SessionServiceError(
        "profile_not_found",
        `profile ${record.profileId} does not exist`
      );
    }
    if (profile.revision !== record.profileRevision) {
      throw new SessionServiceError(
        "profile_revision_mismatch",
        `profile ${record.profileId} is at revision ${profile.revision}, Session pins ${record.profileRevision}`
      );
    }
    return profile;
  };

  const samePartition = (
    left: SessionStateRecord["memoryPartition"],
    right: SessionStateRecord["memoryPartition"]
  ): boolean => {
    if (left.kind !== right.kind) {
      return false;
    }
    if (left.kind === "session" && right.kind === "session") {
      return left.sessionKey === right.sessionKey;
    }
    if (left.kind === "shared" && right.kind === "shared") {
      return left.profileId === right.profileId;
    }
    if (left.kind === "world" && right.kind === "world") {
      return left.profileId === right.profileId && left.worldKey === right.worldKey;
    }
    return false;
  };

  /**
   * The Profile an existing Session may adopt. Session-isolated partitions
   * depend only on `sessionKey` and always allow Profile updates; legacy
   * `world`/`shared` partitions stay pinned to the scope resolved at creation.
   */
  const profileForAdoption = async (
    record: SessionStateRecord
  ): Promise<AgentProfile> => {
    const profile = await options.profiles.get(record.profileId);
    if (profile === null) {
      throw new SessionServiceError(
        "profile_not_found",
        `profile ${record.profileId} does not exist`
      );
    }
    if (record.memoryPartition.kind !== "session") {
      const partition = resolveMemoryPartition(profile, record.worldKey);
      if (!samePartition(record.memoryPartition, partition)) {
        throw new SessionServiceError(
          "invalid_configuration",
          `profile ${record.profileId} changed memoryScope; create a new Session instead`
        );
      }
    }
    return profile;
  };

  /**
   * An operator Profile edit is a direct upgrade for the next start/resume.
   * The Session adopts the latest revision; the memory partition stays pinned,
   * so a memory-scope change still needs a new Session. A running Session
   * keeps the Profile it started with until it is stopped and started again.
   *
   * `persistState` is false on the resume path: the state must not claim the
   * new revision while the old-Profile runtime is still live. The caller saves
   * the adopted record after the runtime has been rebuilt.
   */
  const adoptLatestProfile = async (
    record: SessionStateRecord,
    spec: PersistedSessionSpec,
    adoption: { readonly persistState?: boolean } = {}
  ): Promise<{ record: SessionStateRecord; spec: PersistedSessionSpec }> => {
    const profile = await profileForAdoption(record);
    if (
      profile.revision === record.profileRevision &&
      profile.revision === spec.profileRevision
    ) {
      return { record, spec };
    }
    const nextSpec = await options.specs.update(record.sessionKey, spec.revision, {
      sessionKey: spec.sessionKey,
      profileId: spec.profileId,
      profileRevision: profile.revision,
      packageId: spec.packageId,
      ...(spec.adapterVersion === undefined
        ? {}
        : { adapterVersion: spec.adapterVersion }),
      connection: spec.connection,
      worldKey: spec.worldKey,
      ...(spec.brief === undefined ? {} : { brief: spec.brief }),
      limits: spec.limits,
      grants: spec.grants,
      driver: spec.driver,
      ...(spec.debug === undefined ? {} : { debug: spec.debug }),
      ...(spec.affect && { affect: spec.affect }),
      ...(spec.actionThought === undefined
        ? {}
        : { actionThought: spec.actionThought }),
      ...(spec.externalSignals === undefined
        ? {}
        : { externalSignals: spec.externalSignals }),
      ...(spec.supervision === undefined
        ? {}
        : { supervision: spec.supervision }),
      ...(spec.retrospective === undefined
        ? {}
        : { retrospective: spec.retrospective }),
    });
    // An adoption is not an observation: keep `lastObservedAt` so the
    // offline interval still covers the real gap.
    const nextRecord = {
      ...record,
      profileRevision: profile.revision,
      lastError: undefined,
      updatedAt: clock(),
    };
    return {
      record:
        adoption.persistState === false
          ? nextRecord
          : await states.save(nextRecord),
      spec: nextSpec,
    };
  };

  const resolveLegacyAdapterVersion = (
    packageId: string
  ): string | undefined => {
    const versions = options.catalog.listVersions(packageId);
    if (versions.length > 0) {
      // Pick the oldest installed version so unpinned legacy sessions are
      // never silently upgraded to a newly installed adapter version.
      return versions[0]!.packageVersion;
    }
    return options.lifecycle.getDefaultVersion(packageId);
  };

  const resolveDefaultAdapterVersion = (
    packageId: string
  ): string | undefined =>
    options.lifecycle.getDefaultVersion(packageId) ??
    options.catalog.get(packageId)?.packageVersion;

  const packageRecord = async (
    packageId: string,
    adapterVersion?: string
  ): Promise<PackageRecord> => {
    const detail = await options.lifecycle.inspect(packageId, adapterVersion);
    if (detail.record === null) {
      throw new SessionServiceError(
        "package_not_found",
        adapterVersion === undefined
          ? `package ${packageId} is not installed`
          : `package ${packageId}@${adapterVersion} is not installed`
      );
    }
    return detail.record;
  };

  const assertEnabled = async (
    packageId: string,
    adapterVersion?: string
  ): Promise<void> => {
    const catalogEntries = await options.lifecycle.listCatalog();
    const entry =
      adapterVersion !== undefined
        ? catalogEntries.find(
            (item) =>
              item.packageId === packageId &&
              item.packageVersion === adapterVersion
          )
        : catalogEntries.find(
            (item) => item.packageId === packageId && item.isDefault === true
          ) ?? catalogEntries.find((item) => item.packageId === packageId);
    if (entry === undefined) {
      throw new SessionServiceError(
        "package_not_found",
        adapterVersion === undefined
          ? `package ${packageId} is not linked in the adapter catalog`
          : `package ${packageId}@${adapterVersion} is not linked in the adapter catalog`
      );
    }
    if (entry.state !== "enabled") {
      throw new SessionServiceError(
        "package_not_enabled",
        adapterVersion === undefined
          ? `package ${packageId} is ${entry.state} (expected enabled)`
          : `package ${packageId}@${adapterVersion} is ${entry.state} (expected enabled)`
      );
    }
  };

  const buildModels = (
    profile: AgentProfile
  ): ReturnType<typeof buildReasoningProfiles> =>
    buildSessionReasoningProfiles(profile.models);

  const assembleRuntime = async (
    record: SessionStateRecord,
    spec: PersistedSessionSpec,
    restarting = false,
    previousCoreSessionId?: string,
    startupOfflineFrom?: number
  ): Promise<LiveSession> => {
    if (
      record.profileId !== spec.profileId ||
      record.profileRevision !== spec.profileRevision ||
      record.packageId !== spec.packageId ||
      record.worldKey !== spec.worldKey ||
      !samePartition(record.memoryPartition, spec.memoryPartition)
    ) {
      throw new SessionServiceError(
        "invalid_configuration",
        `session ${record.sessionKey} state does not match its persisted spec`
      );
    }
    const effectiveAdapterVersion =
      record.adapterVersion ??
      spec.adapterVersion ??
      resolveLegacyAdapterVersion(record.packageId);
    const profile = await currentProfile(record);
    await assertEnabled(record.packageId, effectiveAdapterVersion);
    const moduleEntry = options.catalog.get(
      record.packageId,
      effectiveAdapterVersion
    );
    if (moduleEntry === undefined) {
      throw new SessionServiceError(
        "package_not_found",
        effectiveAdapterVersion === undefined
          ? `package ${record.packageId} is not linked in the adapter catalog`
          : `package ${record.packageId}@${effectiveAdapterVersion} is not linked in the adapter catalog`
      );
    }
    validateConnection(moduleEntry.module.connectionSchema, spec.connection);
    validateExternalSignalsForSpec(spec.externalSignals);
    const plan = await options.lifecycle.plan(
      record.packageId,
      effectiveAdapterVersion
    );
    if (!plan.ok) {
      throw new SessionServiceError(
        "activation_failed",
        `package ${record.packageId} cannot be activated: ${plan.code}`
      );
    }
    const recordState = await packageRecord(
      record.packageId,
      effectiveAdapterVersion
    );
    const baseImplementations = await createPackageBaseImplementations({
      registry: options.stores.registry,
      record: recordState,
      actorId: `composition:${record.sessionKey}`,
    });
    const hostDataDir =
      options.hostDataDirFor?.({
        adapterId: moduleEntry.adapterId,
        worldKey: record.world.worldKey,
        sessionKey: record.sessionKey,
      }) ??
      join(
        options.dataDir,
        "adapters",
        moduleEntry.adapterId,
        record.sessionKey
      );
    const hostInput: AdapterHostInput = {
      connection: spec.connection,
      dataDir: hostDataDir,
      worldIdentity: record.world,
      baseImplementations,
      clock,
    };
    const host =
      options.hostFactory === undefined
        ? await moduleEntry.module.createHost(hostInput)
        : await options.hostFactory({
            module: moduleEntry.module,
            host: hostInput,
          });
    const persistedGoal =
      record.coreSessionId !== undefined ||
      record.briefDelivered ||
      spec.brief?.goal === undefined
        ? undefined
        : [
            `[operator_suggested] ${spec.brief.goal!.description}`,
            ...(spec.brief.goal!.constraints ?? []).map(
              (constraint) => `[operator_constraint] ${constraint}`
            ),
          ].join("\n");
    let handle: SessionRuntimeHandle | undefined;
    let closeLedger: (() => Promise<void>) | undefined;
    let unbindRetrospectiveHook: (() => void) | undefined;
    let openingLearning: LearningRuntime | undefined;
    let externalSignals: ExternalSignalSampler | undefined;
    let reflexDesignSubagent: ReflexDesignSubagentHandle | undefined;
    const peerChatTriggerListeners = new Set<(sessionKey: string) => void>();
    const retrospectiveTriggerListeners = new Set<
      (sessionKey: string) => void
    >();
    const peerChat = createPeerChatCoordinator({
      sessionKey: record.sessionKey,
      clock,
      onWakeupAvailable: () => {
        for (const listener of peerChatTriggerListeners) {
          listener(record.sessionKey);
        }
      },
    });
    try {
      if (spec.externalSignals?.enabled === true) {
        externalSignals = createExternalSignalSampler({
          sessionKey: record.sessionKey,
          config: spec.externalSignals,
          registry: externalSignalChannels,
          clock,
          ...(options.externalSignalTimers === undefined
            ? {}
            : { timers: options.externalSignalTimers }),
        });
      }
      const facts = await host.readEnvironmentIdentity();
      // Without an event source there are no adapter events; the opaque
      // environment id names the same adapter connection, not a fact.
      const sourceId =
        host.eventSource?.source.id ?? `${moduleEntry.adapterId}:environment`;
      const environment: L3SpatialEnvironmentIdentity = {
        packageId: moduleEntry.packageId,
        adapterId: moduleEntry.adapterId,
        gameId: moduleEntry.gameId,
        worldKey: record.world.worldKey,
        worldId: record.world.worldId,
        generation: record.world.generation,
        environmentBindingId: deriveEnvironmentBindingId({
          packageId: moduleEntry.packageId,
          adapterId: moduleEntry.adapterId,
          gameId: moduleEntry.gameId,
          world: record.world,
        }),
        sourceId,
        sourceEpoch: facts.sourceEpoch,
      };
      // The adapter owns its space/frame/target binding; composition only
      // forwards it when the host actually exposes spatial facts.
      const spatial = resolveAdapterSpatialOptions({
        module: moduleEntry.module,
        host,
        environment,
        world: record.world,
        ...(facts.dimension === undefined
          ? {}
          : { dimension: facts.dimension }),
      });
      const effectiveDriver = resolveSessionDriver(spec, moduleEntry);
      const modeDefaults = resolveModeDefaults(effectiveDriver);
      const secret = (await options.profiles.getSecret(record.profileId)) ?? {};
      const baseModel = await options.modelFor(profile, secret.apiKey);
      const agendaStore = agendaStoreFor({ dataDir: options.dataDir, sessionKey: record.sessionKey });
      const hasOpenRecordOffline = record.offlineIntervals.some(
        (interval) => interval.to === undefined
      );
      const startupOfflineIntervals =
        startupOfflineFrom !== undefined && !hasOpenRecordOffline
          ? [...record.offlineIntervals, { from: startupOfflineFrom }]
          : record.offlineIntervals;
      const offlineIntervalsRef: LiveSession["offlineIntervals"] = {
        current: startupOfflineIntervals,
      };
      const pausedIntervalsRef = { current: record.pausedIntervals };
      const readUnobservedIntervals = (): readonly OfflineTimeInterval[] => [
        ...offlineIntervalsRef.current,
        ...pausedIntervalsRef.current,
      ];
      const affectEnabled = spec.affect?.enabled === true;
      const affectController = affectEnabled ? new AffectSessionController({
        sessionDir: join(options.dataDir, "sessions", record.sessionKey), sessionKey: record.sessionKey,
        config: spec.affect, clock,
      }) : undefined;
      await affectController?.load(clock());
      const rawWorkspaceStore: WorkingContextStore = workspaceStoreFor({
        dataDir: options.dataDir,
        sessionKey: record.sessionKey,
      });
      const goalCachedWorkspace =
        spec.actionThought?.enabled === true
          ? createGoalSnapshotWorkingContextStore(rawWorkspaceStore)
          : null;
      const workspaceStore: WorkingContextStore =
        goalCachedWorkspace === null ? rawWorkspaceStore : goalCachedWorkspace.store;
      // Operator debug tracing is local observability only. It is off unless
      // the Session explicitly enabled it, and it never changes the prompt.
      const tracedBaseModel =
        spec.debug?.llmTrace === true
          ? createLlmTraceRecorder({
              dataDir: options.dataDir,
              sessionKey: record.sessionKey,
              clock,
            }).wrap(baseModel)
          : baseModel;
      const skillMetrics =
        spec.debug?.skillMetrics === true
          ? createSkillMetricsRecorder({
              dataDir: options.dataDir,
              sessionKey: record.sessionKey,
              clock,
            })
          : undefined;
      const model =
        spec.actionThought?.enabled === true && goalCachedWorkspace !== null
          ? wrapModelProviderForActionThought(tracedBaseModel, {
              config: spec.actionThought,
              readGoalSnapshot: goalCachedWorkspace.readGoalSnapshot,
              ...(affectController && { readAffectSnapshot: () => {
                const { labels, vector } = affectController.readStatus(clock(), offlineIntervalsRef.current, pausedIntervalsRef.current);
                return { labels, vector };
              } }),
              resolveSkillHandle: (rawHandle) =>
                handle?.resolveSkillHandle?.(rawHandle),
              onThought: (event) => {
                handle?.record({
                  kind: "action:thought",
                  at: clock(),
                  payload: event,
                  ...(event.runId === undefined ? {} : { runId: event.runId }),
                  ...(event.turnId === undefined
                    ? {}
                    : { turnId: event.turnId }),
                });
              },
            })
          : tracedBaseModel;
      const grantRef = `session:${record.sessionKey}`;
      const binding: ExecutionBindingRef =
        options.bindingFor?.({
          adapterId: moduleEntry.adapterId,
          worldKey: record.world.worldKey,
          sessionKey: record.sessionKey,
        }) ?? {
          portId: `${moduleEntry.adapterId}-port`,
          scopeId: record.world.worldKey,
        };
      const reflexEnabled = effectiveDriver.reflexEnabled;
      const skillDerivationEnabled = effectiveDriver.skillDerivationEnabled;
      const blueprintsEnabled = resolveAdapterBlueprintSupport(moduleEntry.module);
      const reflexStore = reflexEnabled
        ? createReflexStore({
            dataDir: options.dataDir,
            clock,
            readUnobservedIntervals,
          })
        : undefined;
      const reflexPackage: ToolPackageInput | undefined = reflexEnabled
        ? {
            manifest: {
              id: "reflex",
              version: "1.0.0",
              title: "Standing responses",
              description:
                "Design, list and clear your own event-triggered standing responses.",
              toolNames: Object.values(REFLEX_TOOL_NAMES),
              quickGuide:
                "reflex__design delegates natural-language tactical standing-response requests to an isolated IR compiler subagent (async start/status/list/cancel). Describe what event(s), conditions, preemption intent, replacements, and reaction(s) you want (plus optional expiresInSeconds, maxTriggers, cooldownSeconds overrides); the subagent checks real event schemas and Skill contracts, compiles a Schema-1 Skill IR program, mounts it atomically, and notifies you (or reports cannot_fulfill if a capability or prerequisite is missing). Active standing-order IDs appear directly in the Standing reflexes runtime tail; use reflex__list for compact active summaries (optional includeExpired: true or orderId for full IR detail) and reflex__clear with orderId, orderIds, or all: true to remove orders.",
              documents: [],
            },
            documents: [],
          }
        : undefined;
      const setbacks = readSetbackDeclarations(
        moduleEntry.module.learningSignals
      );
      const learningHub = createLearningSignalHub({
        clock,
        persistDebounceMs: 2_500,
        store: createFileLearningOpportunityStore({
          dataDir: options.dataDir,
        }),
      });
      for (const registration of [
        ...createGenericLearningDetectorRegistrations({
          worldCapable: host.subscribeObservations !== undefined,
          ...(setbacks.length === 0 ? {} : { setbacks }),
        }),
        ...createRegistryLearningDetectorRegistrations(),
      ]) {
        learningHub.registerDetector(registration);
      }
      const learningEventSource = createLearningEventSource({
        gameId: moduleEntry.gameId,
        clock,
        availableToolPackages: [
          "skill-access",
          "learning",
          "cognitive-learning",
          ...(reflexEnabled ? ["reflex"] : []),
        ],
      });
      const sessionRegistry = await options.stores.getSessionRegistry(
        record.sessionKey,
        {
          contracts: plan.plan.contracts.map((entry) => entry.definition),
          namespaces: spec.grants.allowedNamespaces,
          allowedBaseRefs: recordState.baseRegistrations.map(
            (entry) => entry.skillRef
          ),
        }
      );
      const learningNamespaces = [...spec.grants.allowedNamespaces];
      const learningReader =
        !skillDerivationEnabled || learningNamespaces.length === 0
          ? undefined
          : createSkillLifecycleReader({
              registry: sessionRegistry,
              context: {
                actorId: "composition-learning",
                source: "composition",
                permissions: [
                  "registry.read",
                  "registry.candidate.read",
                  "registry.evidence.validation",
                  "registry.evidence.trial",
                ],
                readableNamespaces: learningNamespaces,
              },
              namespaces: learningNamespaces,
              clock,
              maxRefs: 32,
            });
      const learningTools = skillDerivationEnabled
        ? createLearningTools({
            hub: learningHub,
            sessionKey: record.sessionKey,
            clock,
          })
        : [];
      const learningPackage = skillDerivationEnabled
        ? createLearningToolPackage()
        : undefined;
      const learning: LearningRuntime = {
        enabled: skillDerivationEnabled,
        hub: learningHub,
        observe(fact) {
          if (!skillDerivationEnabled) return Promise.resolve([]);
          const result = learningHub.observe(record.sessionKey, fact);
          if (learning.phase !== "closed") return result;
          // A Run or execution can finish collecting its evidence after the shutdown flush.
          return result.then(async opportunities => {
            await learningHub.flush(record.sessionKey);
            return opportunities;
          });
        },
        eventSource: learningEventSource,
        ...(learningReader === undefined ? {} : { reader: learningReader }),
        observationValues: new Map(),
        executionWorldStart: new Map(),
        pendingWorldChanges: Promise.resolve(),
        pendingFlush: Promise.resolve(),
        phase: "open",
        observationCount: 0,
        pendingWakeups: [],
        pendingDeliberatePrefixes: new Set(),
      };
      openingLearning = learning;
      const signals: ContextSignal[] = [];
      const signalListeners = new Set<(signal: GameSignal) => void>();
      const reflexTriggerListeners = new Set<(sessionKey: string) => void>();
      const continuationTriggerListeners = new Set<
        (sessionKey: string) => void
      >();
      const continuation: { inFlight: ContinuationInFlight | null } = {
        inFlight: null,
      };
      const activeStandingExecutions = new Map<string, ActiveStandingExecution>();
      const pendingStandingStarts = new Map<string, Promise<void>>();
      const cancelledStandingStarts = new Set<string>();
      const trackStanding = (executionId: string, skillLabel: string): void =>
        trackStandingExecution(activeStandingExecutions, executionId, skillLabel, clock());
      const releaseStanding = (executionId: string): void =>
        releaseStandingExecution(activeStandingExecutions, executionId);
      const standingInFlight = (): boolean =>
        standingExecutionInFlight(activeStandingExecutions, clock());
      const notifyContinuation = (): void => {
        for (const listener of continuationTriggerListeners) {
          listener(record.sessionKey);
        }
      };
      const hasActiveExecution = async (): Promise<boolean> => {
        if (continuation.inFlight !== null || standingInFlight()) {
          return true;
        }
        if (handle === undefined) {
          return false;
        }
        const status = await handle.runtime.getSessionStatus(handle.sessionId);
        const runningIds =
          status.runningExecutionIds ?? status.openExecutionIds;
        return runningIds.length > 0;
      };
      const getActiveExecution = async (): Promise<{
        readonly executionId: string;
      } | null> => {
        if (handle === undefined) {
          return null;
        }
        const status = await handle.runtime.getSessionStatus(handle.sessionId);
        const runningIds =
          status.runningExecutionIds ?? status.openExecutionIds;
        const activeId =
          runningIds.length > 0
            ? runningIds[runningIds.length - 1]
            : undefined;
        return activeId === undefined ? null : { executionId: activeId };
      };
      const queueNextTool = createQueueNextTool({
        queue: continuationQueue,
        sessionKey: record.sessionKey,
        resolveHandle: (raw) => handle?.resolveSkillHandle?.(raw),
        validateSkill: async (skill, inputs) =>
          handle?.validateQueuedSkill === undefined
            ? { ok: true as const }
            : handle.validateQueuedSkill(skill, inputs),
        currentScopeEpoch: async () =>
          (await host.readEnvironmentIdentity()).sourceEpoch,
        hasActiveExecution,
        dispatchImmediately: async (item) => {
          if (handle?.dispatchQueuedSkill === undefined) {
            return {
              ok: false as const,
              message: "continuation dispatcher is unavailable",
            };
          }
          const started = await handle.dispatchQueuedSkill({
            id: item.id,
            skill: item.skill,
            inputs: item.inputs,
            ...(item.sourceRunId === undefined
              ? {}
              : { sourceRunId: item.sourceRunId }),
            ...(item.sourceTurnId === undefined
              ? {}
              : { sourceTurnId: item.sourceTurnId }),
          });
          if (!started.ok || started.executionId === undefined) {
            return {
              ok: false as const,
              message: started.reason ?? started.code ?? "dispatch rejected",
              ...(started.executionId === undefined
                ? {}
                : { executionId: started.executionId }),
              recorded: true,
            };
          }
          const isSettled =
            started.status === "completed" ||
            started.status === "failed" ||
            started.status === "cancelled" ||
            started.status === "unknown";
          if (!isSettled) {
            continuation.inFlight = {
              executionId: started.executionId,
              skill: item.skill,
              startedAt: clock(),
              ...(item.note === undefined ? {} : { note: item.note }),
            };
          }
          return {
            ok: true as const,
            executionId: started.executionId,
            summary: started.summary ?? "queued execution started",
          };
        },
        clock,
        ...(spec.actionThought?.enabled === true
          ? {
              includeThoughtArgument: true,
              ...(spec.actionThought.maxChars === undefined
                ? {}
                : { thoughtMaxChars: spec.actionThought.maxChars }),
            }
          : {}),
        ...(options.generateId === undefined
          ? {}
          : { generateId: options.generateId }),
      });
      const sessionDir = join(options.dataDir, "sessions", record.sessionKey);
      const initialExplorationLedger = await loadExplorationLedger(sessionDir);
      const effectiveRetrospectiveConfig = mergeRetrospectiveConfig(
        moduleEntry.module.defaultRetrospective,
        spec.retrospective
      );
      let retrospective!: RetrospectiveCoordinator;
      let retrospectiveDirty = false;
      const builtInThresholds = effectiveRetrospectiveConfig?.builtInThresholds;
      const spatialCapable =
        spatial !== undefined ||
        (host.spatialFacts !== undefined &&
          moduleEntry.module.spatialFor !== undefined);
      const goalProgress = createGoalProgressTracker({
        sessionKey: record.sessionKey,
        ...initialExplorationLedger,
        ...(builtInThresholds?.minOnlineMs === undefined
          ? {}
          : { macroRetrospectiveMinOnlineMs: builtInThresholds.minOnlineMs }),
        ...(builtInThresholds?.cooldownOnlineMs === undefined
          ? {}
          : {
              macroRetrospectiveCooldownOnlineMs:
                builtInThresholds.cooldownOnlineMs,
            }),
        ...(builtInThresholds?.stageStalledMs === undefined
          ? {}
          : {
              macroRetrospectiveStageStalledMs:
                builtInThresholds.stageStalledMs,
            }),
        isMacroRetrospectiveReasonEnabled: (reason) =>
          retrospective.isBuiltInReasonEnabled(reason),
        hasPendingExternalMacroRetrospective: () =>
          retrospective.hasPendingProposals(),
        onMacroRetrospectiveCheckpoint: (checkpoint) => {
          retrospective.evaluateCheckpoint({
            ...checkpoint,
            spatialEnabled: spatialCapable,
          });
        },
        onMacroRetrospectiveApproachReset: () => {
          retrospective.clearCheckpointProposals();
        },
        ...(facts.resourceMetrics && { resourceMetrics: facts.resourceMetrics }),
      });
      retrospective = createRetrospectiveCoordinator({
        ...(moduleEntry.module.retrospectiveItems === undefined
          ? {}
          : { adapterItems: moduleEntry.module.retrospectiveItems }),
        ...(moduleEntry.module.evaluateRetrospectiveCheckpoint === undefined
          ? {}
          : {
              evaluateCheckpoint:
                moduleEntry.module.evaluateRetrospectiveCheckpoint,
            }),
        ...(effectiveRetrospectiveConfig === undefined
          ? {}
          : { config: effectiveRetrospectiveConfig }),
        clock,
        ...(initialExplorationLedger?.initialRetrospectiveState === undefined
          ? {}
          : { initialState: initialExplorationLedger.initialRetrospectiveState }),
        ledgerSource: {
          peek: (now, offline, paused) =>
            goalProgress.peekMacroRetrospective(now, offline, paused),
          consume: (now, offline, paused) =>
            goalProgress.consumeMacroRetrospective(now, offline, paused),
          markCheckpointConsumed: (now, offline, paused) =>
            goalProgress.markMacroRetrospectiveConsumed(now, offline, paused),
          readApproachLedger: (now, offline, paused) =>
            goalProgress.readApproachLedger(now, offline, paused),
        },
        onDirty: () => {
          retrospectiveDirty = true;
        },
        onProposalEnqueued: (proposal) => {
          if (proposal.checkpointScoped === true) {
            return;
          }
          void flushVisitedSectors();
          for (const listener of retrospectiveTriggerListeners) {
            listener(record.sessionKey);
          }
        },
      });
      let lastExecFrontier:
        | { readonly workspaceId: string; readonly unvisitedHorizontalSectors: number }
        | undefined;
      type BlueprintProgressCheckpoint = {
        readonly workspaceId: string;
        readonly matchedById: Readonly<Record<string, number>>;
        readonly lastCompletedAt: number;
      };
      let lastExecBlueprintProgress: BlueprintProgressCheckpoint | undefined;
      let lastRunBlueprintProgress: BlueprintProgressCheckpoint | undefined;
      let blueprintProgressedSinceRunWorkspaceId: string | undefined;
      const advanceBlueprintProgress = (
        previous: BlueprintProgressCheckpoint | undefined,
        workspaceId: string | undefined,
      ): { readonly progressed: boolean; readonly next: BlueprintProgressCheckpoint | undefined } => {
        if (workspaceId === undefined) {
          return { progressed: false, next: undefined };
        }
        const snap = handle?.readBlueprintProgressState?.();
        if (snap === undefined) {
          return {
            progressed: false,
            next: previous?.workspaceId === workspaceId ? previous : undefined,
          };
        }
        const progressed =
          previous !== undefined &&
          previous.workspaceId === workspaceId &&
          (snap.lastCompletedAt > previous.lastCompletedAt ||
            Object.entries(snap.matchedById).some(
              ([id, matched]) => id in previous.matchedById && matched > (previous.matchedById[id] ?? 0),
            ));
        return {
          progressed,
          next: {
            workspaceId,
            matchedById: snap.matchedById,
            lastCompletedAt: snap.lastCompletedAt,
          },
        };
      };
      const consumeRunBlueprintProgress = (workspaceId: string | undefined): boolean => {
        const result = advanceBlueprintProgress(lastRunBlueprintProgress, workspaceId);
        lastRunBlueprintProgress = result.next;
        const flagged =
          workspaceId !== undefined && blueprintProgressedSinceRunWorkspaceId === workspaceId;
        blueprintProgressedSinceRunWorkspaceId = undefined;
        return result.progressed || flagged;
      };
      const stageReviewEscalation = { pending: false };
      const visitedWriteQueue = createSerialQueue();
      const flushVisitedSectors = (flushOpts?: { readonly force?: boolean }): Promise<void> =>
        visitedWriteQueue.serialize(async () => {
          const now = clock();
          const goalDirty = goalProgress.consumeVisitedDirty({
            force: flushOpts?.force === true,
            now,
          });
          if (!goalDirty && !retrospectiveDirty) {
            return;
          }
          const wasRetrospectiveDirty = retrospectiveDirty;
          retrospectiveDirty = false;
          const retrospectiveState = retrospective.exportState();
          try {
            await writeJsonAtomic(
              join(sessionDir, "visited-sectors.json"),
              {
                ...goalProgress.exportExplorationLedger(now),
                ...(retrospectiveState === undefined
                  ? {}
                  : { retrospectiveState }),
              },
              { compact: true }
            );
          } catch (error) {
            if (wasRetrospectiveDirty) {
              retrospectiveDirty = true;
            }
            throw error;
          }
        }).catch(() => undefined);

      const ledgerFile = options.worldLedgerFileFor === undefined
        ? join(options.stores.dataDir, "sessions", record.sessionKey, "world.sqlite")
        : options.worldLedgerFileFor(record.world.worldKey);
      const worldLedger = openSessionWorldLedger(ledgerReader, options.stores, record, facts, spatial?.space.spaceId, clock, ledgerFile);
      closeLedger = worldLedger.close;
      const sessionStores = { ...options.stores,
        [readCognitionObjectSnapshot]: () => worldLedger.readObjectSnapshot(latestOfflineBoundary(offlineIntervalsRef.current)),
      };
      const isMacroRetrospectiveRunActive = (): boolean => {
        if ((macroRetrospectiveSessions.get(record.sessionKey)?.length ?? 0) <= 0) {
          return false;
        }
        if (handle === undefined) {
          return false;
        }
        const readActiveTrigger = handle.runtime.getActiveRunTrigger;
        if (readActiveTrigger === undefined) {
          return true;
        }
        const activeTrigger = readActiveTrigger(handle.sessionId);
        return (
          activeTrigger !== null &&
          activeTrigger.type === "scheduled" &&
          activeTrigger.reason === "macro_retrospective"
        );
      };
      const readWorkspaceRuntimeFacts = () => {
        const now = clock();
        const offline = offlineIntervalsRef.current;
        return { now, ...goalProgress.runtimeFacts(now, offline, pausedIntervalsRef.current), ...worldLedger.runtimeFacts(latestOfflineBoundary(offline)),
          ...(facts.resourceMetrics && { resourceMetrics: facts.resourceMetrics }),
          ...(affectController && { affectSummary: affectController.readOverviewSummary(now, offline, pausedIntervalsRef.current) }),
          ...(isMacroRetrospectiveRunActive() && { isMacroRetrospective: true }) };
      };
      const toolActivity = { seenInRun: false };
      const hazardTracker = createSessionHazardTracker({
        hazardQuietMs: effectiveDriver.hazardQuietMs,
        recoveryFallbackMs: effectiveDriver.hazardRecoveryFallbackMs,
      });
      let reflexEngine: ReflexEngine | undefined;
      const profiles = buildModels(profile);
      const reflexDesignEventSource =
        reflexEnabled && reflexStore !== undefined
          ? createReflexDesignEventSource({
              gameId: moduleEntry.gameId,
              clock,
            })
          : undefined;
      reflexDesignSubagent =
        reflexEnabled && reflexStore !== undefined
          ? createReflexDesignSubagent({
              model: tracedBaseModel,
              modelName: profiles.fast.model,
              ...(profiles.fast.reasoning === undefined
                ? {}
                : { reasoning: profiles.fast.reasoning }),
              store: reflexStore,
              sessionKey: record.sessionKey,
              jobStore: createFileReflexDesignJobStore({
                dataDir: options.dataDir,
              }),
              ...(moduleEntry.module.reflexDomain === undefined
                ? {}
                : { domain: moduleEntry.module.reflexDomain }),
              listSkillContracts: () =>
                handle?.listReflexSkillContracts?.() ?? [],
              ...(moduleEntry.module.reflexDomain?.readEquipmentSummary ===
              undefined
                ? {}
                : {
                    readEquipmentSummary: () =>
                      moduleEntry.module.reflexDomain!.readEquipmentSummary!(
                        host
                      ),
                  }),
              defaultCooldownSeconds: effectiveDriver.reflexCooldownSeconds,
              onOrdersMounted: () => {
                void handle?.refreshReflexCache?.();
              },
              onJobCompleted: (job) => {
                if (job.status === "cancelled") {
                  return;
                }
                reflexDesignEventSource?.emitResult(job);
              },
              clock,
              readUnobservedIntervals,
              ...(options.generateId === undefined
                ? {}
                : { generateId: () => options.generateId!("rd") }),
            })
          : undefined;
      const reflexTools =
        reflexEnabled && reflexStore !== undefined
          ? [
              ...(reflexDesignSubagent === undefined
                ? []
                : [reflexDesignSubagent.tool]),
              ...createReflexTools({
                store: reflexStore,
                sessionKey: record.sessionKey,
                clock,
                readUnobservedIntervals,
              }),
            ]
          : [];
      await reflexDesignSubagent?.reconcileDisconnected();
      const retrospectiveProfile =
        buildSessionRetrospectiveProfile(profile.models) ??
        Object.freeze({
          ...profiles.deliberate,
          maxModelCalls: Math.min(
            profiles.deliberate.maxModelCalls,
            DEFAULT_RETROSPECTIVE_MAX_MODEL_CALLS
          ),
        });
      const preSubscribeAt = clock();
      handle = await createSessionRuntime({
        module: moduleEntry.module,
        manifest: {
          packageId: moduleEntry.packageId,
          packageVersion: moduleEntry.packageVersion,
          adapter: {
            adapterId: moduleEntry.adapterId,
            runtimeVersion: moduleEntry.runtimeVersion,
            runtime: { moduleId: moduleEntry.moduleId },
          },
          game: { gameId: moduleEntry.gameId },
        },
        gameVersionScheme: plan.plan.manifest.game.supportedVersions.scheme,
        shortActionWaitMs: effectiveDriver.shortActionWaitMs,
        idleWakeupEscalateConsecutive:
          effectiveDriver.idleWakeupEscalateConsecutive,
        idleWakeupEscalateWindowSeconds:
          effectiveDriver.idleWakeupEscalateWindowSeconds,
        defaultSequenceOnError: effectiveDriver.sequenceDefaultOnError,
        getActiveContinuation: () => {
          if (continuation.inFlight !== null) {
            return {
              executionId: continuation.inFlight.executionId,
              skillLabel: `${continuation.inFlight.skill.namespace}/${continuation.inFlight.skill.skillId}@${continuation.inFlight.skill.version}`,
              kind: "continuation" as const,
            };
          }
          return activeStandingExecution(activeStandingExecutions, clock());
        },
        shouldDeferNonUrgentWakeup: () =>
          macroRetrospectiveDeferrals.get(record.sessionKey)?.() ?? false,
        getActiveExecution,
        cancelActiveContinuation: async (executionId, reason) => {
          if (continuation.inFlight?.executionId === executionId) {
            continuation.inFlight = null;
            await options.stores.l4.cancel(executionId, {
              requestId: `cancel:${executionId}:${clock()}`,
              reason,
            });
            return true;
          }
          if (activeStandingExecutions.has(executionId)) {
            const pending = pendingStandingStarts.get(executionId);
            if (pending !== undefined) {
              cancelledStandingStarts.add(executionId);
              await pending;
              releaseStanding(executionId);
              return true;
            }
            releaseStanding(executionId);
            await options.stores.l4
              .cancel(executionId, {
                requestId: `cancel:${executionId}:${clock()}`,
                reason,
              })
              .catch(() => undefined);
            return true;
          }
          return false;
        },
        offlineSince: async () => {
          const current = await states.get(record.sessionKey);
          return current === null
            ? undefined
            : latestOfflineBoundary(current.offlineIntervals);
        },
        onObservedSpace: worldLedger.observeSpace,
        readVisitedSpatialCells(spaceId) {
          type SpatialCell = readonly [number, number, number];
          const readScoped = (reader: (id?: string) => ReadonlyArray<SpatialCell>) => {
            const visited = reader(spaceId);
            if (visited.length > 0 || spaceId === undefined) return visited;
            // Require a matching self observation before using a space alias.
            const observedSpace = worldLedger.runtimeFacts(latestOfflineBoundary(offlineIntervalsRef.current)).currentSpace;
            if (observedSpace === undefined) return visited;
            const separator = spaceId.indexOf(":");
            const observedSeparator = observedSpace.indexOf(":");
            if (separator >= 0) {
              const bare = spaceId.slice(separator + 1).trim().toLowerCase();
              return bare && observedSeparator < 0 && observedSpace.trim().toLowerCase() === bare
                ? reader(observedSpace)
                : visited;
            }
            const bare = spaceId.trim().toLowerCase();
            return bare && observedSeparator >= 0 && observedSpace.slice(observedSeparator + 1).trim().toLowerCase() === bare
              ? reader(observedSpace)
              : visited;
          };
          const trail = readScoped(id => goalProgress.readVisitedPositions(id));
          const readAdapterCells = host.readVisitedSpatialCells;
          if (readAdapterCells === undefined) return trail;
          const adapterCells = readScoped(id => {
            const cells: unknown = readAdapterCells.call(host, id);
            return Array.isArray(cells) ? cells.filter((cell: unknown): cell is SpatialCell =>
              Array.isArray(cell) && cell.length === 3 &&
              Number.isFinite(cell[0]) && Number.isFinite(cell[1]) && Number.isFinite(cell[2])
            ) : [];
          });
          const byCell = new Map<string, SpatialCell>();
          for (const [x, y, z] of [...adapterCells, ...trail]) {
            const cell = [Math.floor(x), Math.floor(y), Math.floor(z)] as const;
            byCell.set(cell.join(","), cell);
          }
          return [...byCell.values()];
        },
        host,
        leaseManager: createLeaseManager(host),
        stores: sessionStores,
        sessionKey: record.sessionKey,
        skillRegistry: sessionRegistry,
        world: record.world,
        environment,
        ...(spatial === undefined ? {} : { spatial }),
        binding,
        baseImplementations,
        contracts: plan.plan.contracts.map((entry) => entry.definition),
        resourceScope: { type: "agent", agentId: record.sessionKey },
        memoryScope: record.memoryPartition,
        profileId: profile.profileId,
        partition:
          record.memoryPartition.kind === "session"
            ? record.memoryPartition.sessionKey
            : record.memoryPartition.kind === "world"
              ? record.memoryPartition.worldKey
              : "shared",
        ...(spec.grants.allowedNamespaces.length === 0
          ? {}
          : { allowedNamespaces: spec.grants.allowedNamespaces }),
        ...(affectController && {
          readAffectState: () => affectController.readCognitionState(clock(), offlineIntervalsRef.current, pausedIntervalsRef.current),
        }),
        readUnobservedIntervals,
        readObservedExpenditureBaseline() {
          const ledger = goalProgress.readApproachLedger(clock(), offlineIntervalsRef.current, pausedIntervalsRef.current);
          if (!ledger) return undefined;
          return {
            projectWorkspaceId: ledger.projectWorkspaceId,
            ...(ledger.targetMilestoneId !== undefined && { targetMilestoneId: ledger.targetMilestoneId }),
            ...(ledger.approachId !== undefined && { approachId: ledger.approachId }),
            ...(ledger.expectedStages !== undefined && { expectedStages: ledger.expectedStages }),
            closedStagesWithoutMilestone: ledger.closedStagesWithoutMilestone,
            totalOnlineMs: ledger.totalOnlineMs,
            reworkAndUpkeepOnlineMs: ledger.reworkAndUpkeepOnlineMs,
            totalMovementOnlineMs: ledger.totalMovementOnlineMs,
            totalKnownCommuteM: ledger.totalKnownCommuteM,
            detourCount: ledger.detourCount,
            setbackCount: ledger.setbackCount,
            topLosses: ledger.topLosses,
          };
        },
        onIdleWaitRecorded(deltaMs) {
          goalProgress.recordIdleWait(deltaMs);
        },
        onExecutionOutcome: (outcome) => {
          peerChat.recordExecutionOutcome(outcome);
          const unobserved = [...offlineIntervalsRef.current, ...pausedIntervalsRef.current];
          const progressSnap = goalProgress.snapshot(outcome.at, unobserved);
          const currentUnvisited = progressSnap?.unvisitedHorizontalSectors ?? 0;
          const frontierExpanded =
            progressSnap !== undefined &&
            ((lastExecFrontier?.workspaceId === progressSnap.workspaceId &&
              currentUnvisited > lastExecFrontier.unvisitedHorizontalSectors) ||
              (lastExecFrontier?.workspaceId !== progressSnap.workspaceId &&
                currentUnvisited >= 2 &&
                progressSnap.activelyExpandingFrontier === true));
          lastExecFrontier = progressSnap
            ? { workspaceId: progressSnap.workspaceId, unvisitedHorizontalSectors: currentUnvisited }
            : undefined;
          const bpWorkspaceId = progressSnap?.workspaceId;
          const bpExec = advanceBlueprintProgress(lastExecBlueprintProgress, bpWorkspaceId);
          lastExecBlueprintProgress = bpExec.next;
          if (bpExec.progressed && bpWorkspaceId !== undefined) {
            blueprintProgressedSinceRunWorkspaceId = bpWorkspaceId;
          }
          affectController?.recordExecution({
            ...outcome,
            ...(frontierExpanded ? { frontierExpanded: true } : {}),
            ...(bpExec.progressed ? { externalStageProgress: true } : {}),
            offlineIntervals: offlineIntervalsRef.current,
            pausedIntervals: pausedIntervalsRef.current,
          });
        },
        contextState: {
          enabled: true,
          agenda: { store: agendaStore },
          workspace: {
            store: workspaceStore,
            readRuntimeFacts: readWorkspaceRuntimeFacts,
            ...(facts.resourceMetrics === undefined
              ? {}
              : { resourceMetrics: facts.resourceMetrics }),
            deferSameRunStageCreate: () => hazardTracker.isSafeForReview(clock()),
            hasPendingStageBoundary: () =>
              stageReviewEscalation.pending ||
              (handle?.hasPendingClosedStageBoundary?.() ?? false),
            deferFastUnfinishedStageClose: () => hazardTracker.isSafeForReview(clock()),
            onFastStageBoundaryDeferred: (_context, kind, workspaceId) => {
              if (kind === "close") {
                stageReviewEscalation.pending = true;
              } else {
                handle?.armClosedStageBoundary?.(workspaceId ?? "stage-boundary");
              }
            },
          },
          // Bound large tool results into projected artifacts. Without this
          // option the runtime leaves every result inline, and one orientation
          // turn can exhaust the Model Call input budget. Small observation
          // and listing pages stay inline so the Agent need not spend a
          // separate read merely to see them.
          projection: {
            minProjectedChars: 16_384,
            boundaryMinProjectedChars: 1_000,
            boundaryKeepRecentMessages: 12,
            maxEntries: 512,
          },
        },
        packages: options.lifecycle,
        grants: [
          {
            grantRef,
            allowedNamespaces: [...spec.grants.allowedNamespaces],
            ...(spec.grants.effectLimits === undefined
              ? {}
              : {
                  effectLimits: Object.entries(spec.grants.effectLimits).map(
                    ([effectKey, amount]) => ({ effectKey, amount })
                  ),
                }),
          },
        ],
        primaryGrantRef: grantRef,
        additionalTools: [
          createScheduleWakeupTool({
            store: wakeups,
            sessionKey: record.sessionKey,
            clock,
            hasActiveExecution,
            maxAfterSeconds: effectiveDriver.maxScheduleWakeupSeconds,
            ...(options.generateId === undefined
              ? {}
              : { generateId: options.generateId }),
          }),
          queueNextTool,
          ...reflexTools,
          ...learningTools,
        ],
        additionalResidentToolNames: [
          SCHEDULE_WAKEUP_TOOL_NAME,
          SKILL_QUEUE_NEXT_TOOL_NAME,
          CONTEXT_STATE_TOOL_NAMES.workspace,
          CONTEXT_STATE_TOOL_NAMES.agenda,
          ...(skillDerivationEnabled
            ? [LEARNING_OPPORTUNITY_TOOL_NAMES.opportunities]
            : []),
        ],
        drainWakeupSignals: (reasoningMode) =>
          service.drainSignals(
            record.sessionKey,
            reasoningMode === undefined ? undefined : { reasoningMode }
          ),
        onWakeupRunCompleted: async () => {
          await service.flushLearning?.(record.sessionKey);
        },
        additionalToolPackages: [
          ...(reflexPackage === undefined ? [] : [reflexPackage]),
          ...(learningPackage === undefined ? [] : [learningPackage]),
        ],
        additionalPreloadedPackageIds: reflexEnabled ? ["reflex"] : [],
        additionalSources: (context) => [
          ...(skillDerivationEnabled
            ? [
                {
                  source: learning.eventSource.source,
                  normalizer: learning.eventSource.normalizerFor(
                    context.sessionId
                  ),
                },
              ]
            : []),
          ...(reflexDesignEventSource === undefined
            ? []
            : [
                {
                  source: reflexDesignEventSource.source,
                  normalizer: reflexDesignEventSource.normalizerFor(
                    context.sessionId
                  ),
                },
              ]),
        ],
        readExternalSignals: () =>
          [externalSignals?.consumeForContext(), peerChat.consumeForContext()]
            .filter((signal): signal is ContextSignal => signal !== undefined),
        accessPolicy: createToolAccessPolicy({
          allowedTools: [
            ...resolveDefaultAllowedTools({
              skillDerivationEnabled,
              blueprintsEnabled,
            }),
            ...(reflexEnabled ? Object.values(REFLEX_TOOL_NAMES) : []),
          ],
          isMacroRetrospectiveActive: isMacroRetrospectiveRunActive,
        }),
        onSignal: (signal) => {
          const signalNow = clock();
          hazardTracker.observeSignal(signal, signalNow);
          peerChat.recordSignal(signal);
          if (classifySignalForAffect(signal)?.driverKind === "severe_setback") {
            goalProgress.recordSetback({ summary: signal.summary });
          }
          affectController?.recordSignal(signal, offlineIntervalsRef.current, pausedIntervalsRef.current);
          if (skillDerivationEnabled) {
            void (async () => {
              const observed = await learning.observe({
                source: "event",
                at: signalNow,
                data: {
                  eventId: signal.id,
                  type: signal.type,
                  fields: isRecord(signal.payload) ? signal.payload : {},
                  ...(typeof signal.summary === "string" &&
                  signal.summary.trim().length > 0
                    ? { summary: signal.summary }
                    : {}),
                },
              });
              if (
                observed.some((entry) => entry.severity === "severe") &&
                hazardTracker.isSafeForReview(clock())
              ) {
                const wakeups = await learning.hub.drainWakeups(
                  record.sessionKey,
                  clock()
                );
                emitLearningWakeups(learning, wakeups);
              }
            })().catch((error: unknown) =>
              options.onLearningError?.(record.sessionKey, error)
            );
          }
          for (const listener of signalListeners) {
            try {
              listener(signal);
            } catch (error) {
              options.onReflexError?.(record.sessionKey, error);
            }
          }
          if (reflexEngine !== undefined) {
            void reflexEngine.handleSignal(signal).catch((error: unknown) => {
              options.onReflexError?.(record.sessionKey, error);
            });
          }
        },
        reasoning: {
          policy: createLearningAwareModePolicy(
            learning.pendingDeliberatePrefixes,
            {
              consumeEscalation: () => {
                const affectEscalation =
                  affectController?.consumeEscalation() ?? false;
                if (affectEscalation) {
                  stageReviewEscalation.pending = false;
                }
                return goalProgress.consumeEscalation() || affectEscalation;
              },
              consumeStrategicBoundaryEscalation: () => {
                if (stageReviewEscalation.pending) {
                  stageReviewEscalation.pending = false;
                  affectController?.consumeEscalation();
                  return "runtime escalation: pending stage review";
                }
                if (handle?.consumeClosedStageBoundary?.() !== undefined) {
                  goalProgress.consumePlanningEscalation();
                  return "runtime escalation: stage boundary planning";
                }
                return undefined;
              },
              isEmergencyActive: () =>
                effectiveDriver.emergencyFastRouting === false
                  ? false
                  : !hazardTracker.isSafeForReview(clock()),
            }
          ),
          modeDefaults: (trigger) => defaultModeForTrigger(trigger, modeDefaults),
          resolveRunProfile: ({ trigger, mode }) => {
            const modes = macroRetrospectiveSessions.get(record.sessionKey);
            const activePreferredMode =
              modes !== undefined && modes.length > 0
                ? modes[modes.length - 1]
                : undefined;
            return mode === "deliberate" &&
              trigger.type === "scheduled" &&
              trigger.reason === "macro_retrospective" &&
              activePreferredMode !== "deliberate"
              ? retrospectiveProfile
              : undefined;
          },
          onModeChange: (record) => {
            modeDecisions.set(record.sessionId, record);
          },
        },
        model,
        ...(blueprintsEnabled ? { blueprintModel: tracedBaseModel } : {}),
        skillDerivationEnabled,
        ...(skillDerivationEnabled
          ? {
              skillAuthorStore: createFileSkillAuthorJobStore({
                dataDir: options.dataDir,
              }),
              skillAuthorScopeKey: record.sessionKey,
              onSkillAuthorUpdated: (job: SkillAuthorJobRecord) => {
                handle?.record({
                  kind: "skill:lifecycle",
                  at: clock(),
                  payload: {
                    observationId: `skauth:${job.jobId}:${job.updatedAt}`,
                    source: "subagent",
                    operation: `author_${job.mode}`,
                    ...(job.candidateRef === undefined
                      ? {}
                      : { ref: job.candidateRef }),
                    objectId: job.jobId,
                    recordedAt: job.updatedAt,
                    status: job.status,
                  },
                });
              },
              onSkillAuthorCompleted: (job: SkillAuthorJobRecord) => {
                if (job.status === "completed" || job.status === "failed") {
                  learning.eventSource.emitSkillAuthorResult(job);
                }
              },
            }
          : {}),
        ...(reflexDesignSubagent === undefined
          ? {}
          : {
              readReflexDesignJobs: (sessionId) =>
                reflexDesignSubagent?.readJobs(sessionId) ?? [],
            }),
        isMacroRetrospectiveActive: isMacroRetrospectiveRunActive,
        prompts: createCompositionPrompts(
          profile.persona,
          {
            ...(spec.actionThought && { actionThought: spec.actionThought }),
            ...(affectEnabled && { affect: spec.affect }),
            skillDerivationEnabled,
            blueprintsEnabled,
          }
        ),
        profiles,
        session:
          record.coreSessionId === undefined
            ? {
                // A restarted Session gets a fresh core world-session label:
                // the previous core Session is closed and the runtime keeps
                // its world-session identity reserved.
                worldSessionId: restarting
                  ? `${record.sessionKey}~${randomUUID()}`
                  : record.sessionKey,
              }
            : { sessionId: record.coreSessionId as SessionId },
        clock,
        ...(skillMetrics === undefined ? {} : { skillMetrics }),
        ...(spec.actionThought?.enabled === true
          ? {
              includeThoughtArgument: true,
              ...(spec.actionThought.maxChars === undefined
                ? {}
                : { thoughtMaxChars: spec.actionThought.maxChars }),
            }
          : {}),
        ...(options.generateId === undefined
          ? {}
          : { generateId: options.generateId }),
      });
      const carryOverFrom =
        previousCoreSessionId !== undefined &&
        previousCoreSessionId !== handle.sessionId &&
        workspaceStore.carryOverSession !== undefined
          ? previousCoreSessionId
          : undefined;
      let startupArchivedIds: readonly string[] = [];
      if (record.phase === "starting") {
        // Check the source workspaces before carry-over refreshes their timestamps.
        const sessionId = carryOverFrom ?? handle.sessionId;
        startupArchivedIds = await workspaceStore.getActive(sessionId).then(active =>
          archiveStaleSuspendedStages({
            store: workspaceStore,
            sessionId,
            now: clock(),
            // A stopped Session can have a gap without an open offline interval.
            offlineIntervals: startupOfflineIntervals,
            pausedIntervals: record.pausedIntervals,
            activeWorkspaceId: active?.workspaceId,
          })
        ).catch(() => []);
      }
      if (carryOverFrom !== undefined) {
        await workspaceStore.carryOverSession?.(carryOverFrom, handle.sessionId);
      }
      const startupClosedIds = new Set(startupArchivedIds);
      const openLedgerStages = (
        initialExplorationLedger?.initialApproachLedger?.stages ?? []
      ).filter(
        (stage) => !stage.closed && !startupClosedIds.has(stage.workspaceId)
      );
      if (openLedgerStages.length > 0) {
        const currentWorkspaces = await workspaceStore
          .list(handle.sessionId, { limit: 1 })
          .catch(() => undefined);
        const hasCurrentWorkspaces =
          currentWorkspaces !== undefined && currentWorkspaces.length > 0;
        for (const stage of openLedgerStages) {
          const persistedStage = await workspaceStore
            .get(handle.sessionId, stage.workspaceId)
            .catch(() => undefined);
          if (persistedStage === undefined) continue;
          if (persistedStage?.lifecycle === "closed") {
            startupClosedIds.add(stage.workspaceId);
            continue;
          }
          if (persistedStage !== null) continue;
          const priorStage =
            carryOverFrom === undefined
              ? null
              : await workspaceStore
                  .get(carryOverFrom, stage.workspaceId)
                  .catch(() => undefined);
          if (priorStage?.lifecycle === "closed" || hasCurrentWorkspaces) {
            startupClosedIds.add(stage.workspaceId);
          }
        }
      }
      if (
        startupClosedIds.size > 0 &&
        goalProgress.markStagesClosed([...startupClosedIds], {
          at: clock(),
          offlineIntervals: startupOfflineIntervals,
          pausedIntervals: record.pausedIntervals,
        }) > 0
      ) {
        await flushVisitedSectors({ force: true });
      }
      if (persistedGoal !== undefined) {
        const existing = await workspaceStore.getActive(handle.sessionId);
        if (existing === null) {
          await workspaceStore.create({
            sessionId: handle.sessionId,
            summary: persistedGoal,
            select: true,
          });
        }
      }
      const reportLearningError = (error: unknown): void => {
        options.onLearningError?.(record.sessionKey, error);
      };
      if (
        reflexStore !== undefined &&
        handle.standingOrderExecutor !== undefined
      ) {
        const executor = handle.standingOrderExecutor;
        const declaredEventTypes =
          moduleEntry.module.reflexDomain?.eventSchemas
            .map((event) => event.eventType.trim())
            .filter((eventType) => eventType.length > 0) ?? [];
        const observableEventTypes =
          declaredEventTypes.length > 0
            ? new Set(declaredEventTypes)
            : undefined;
        reflexEngine = createReflexEngine({
          sessionKey: record.sessionKey,
          store: reflexStore,
          clock,
          readUnobservedIntervals,
          isExecutionInFlight: standingInFlight,
          ...(observableEventTypes === undefined
            ? {}
            : { observableEventTypes }),
          execute: async (order, triggerIndex, resolvedInputs, signal) => {
            const skillLabel = standingOrderSkillLabel(order);
            const predictedId =
              handle === undefined
                ? `pending:${order.id}:${triggerIndex}`
                : `standing_${handle.sessionId}_${order.id}_${triggerIndex}`;
            let resolveStart!: () => void;
            const startGate = new Promise<void>((resolve) => {
              resolveStart = resolve;
            });
            pendingStandingStarts.set(predictedId, startGate);
            trackStanding(predictedId, skillLabel);
            let result: StandingOrderExecutionResult;
            const cancelledIds: string[] = [];
            try {
              if (order.interruptActive === true && handle !== undefined) {
                const standingPrefix = `standing_${handle.sessionId}_`;
                const toCancel = new Set<string>();
                if (continuation.inFlight !== null) {
                  const queuedExecId = continuation.inFlight.executionId;
                  continuation.inFlight = null;
                  if (!queuedExecId.startsWith(standingPrefix)) {
                    toCancel.add(queuedExecId);
                  }
                }
                const active = await getActiveExecution();
                if (
                  active !== null &&
                  !active.executionId.startsWith(standingPrefix)
                ) {
                  toCancel.add(active.executionId);
                }
                for (const executionId of toCancel) {
                  await options.stores.l4
                    .cancel(executionId, {
                      requestId: `reflex-preempt:${order.id}:${triggerIndex}:${executionId}:${clock()}`,
                      reason: "preempted_by_agent_standing_order",
                    })
                    .then(
                      async () => {
                        cancelledIds.push(executionId);
                        await waitForL4ExecutionStop(
                          options.stores.l4,
                          executionId,
                          STANDING_PREEMPT_SETTLE_WAIT_MS
                        );
                      },
                      (error: unknown) => {
                        options.onReflexError?.(record.sessionKey, error);
                      },
                    );
                }
              }
              if (cancelledStandingStarts.has(predictedId)) {
                releaseStanding(predictedId);
                return {
                  kind: "rejected" as const,
                  executionId: predictedId,
                  code: "cancelled",
                  reason: "cancelled by agent before start",
                };
              }
              result = await executor({
                orderId: order.id,
                triggerIndex,
                ...(order.program !== undefined &&
                order.eventInputSchema !== undefined
                  ? {
                      program: order.program,
                      eventInputSchema: order.eventInputSchema,
                      ...(order.summarySkills === undefined
                        ? {}
                        : { summarySkills: order.summarySkills }),
                    }
                  : order.skill !== undefined
                    ? { skill: order.skill }
                    : {}),
                inputs: resolvedInputs,
                ...(order.interruptActive === true
                  ? { interruptActive: true }
                  : {}),
              });
              if (cancelledStandingStarts.has(predictedId)) {
                releaseStanding(predictedId);
                if (
                  result.ok &&
                  result.status === "running" &&
                  result.executionId !== undefined
                ) {
                  await options.stores.l4
                    .cancel(result.executionId, {
                      requestId: `cancel:${result.executionId}:${clock()}`,
                      reason: "replaced by agent",
                    })
                    .catch(() => undefined);
                  await waitForL4ExecutionStop(
                    options.stores.l4,
                    result.executionId,
                    STANDING_PREEMPT_SETTLE_WAIT_MS,
                  );
                }
                return {
                  kind: "rejected" as const,
                  executionId: result.executionId ?? predictedId,
                  code: "cancelled",
                  reason: "cancelled by agent during start",
                };
              }
              if (
                result.ok &&
                result.status === "running" &&
                result.executionId !== undefined
              ) {
                if (result.executionId !== predictedId) {
                  releaseStanding(predictedId);
                  trackStanding(result.executionId, skillLabel);
                }
              } else {
                releaseStanding(predictedId);
              }
            } catch (error) {
              releaseStanding(predictedId);
              throw error;
            } finally {
              pendingStandingStarts.delete(predictedId);
              cancelledStandingStarts.delete(predictedId);
              resolveStart();
            }
            const preempted =
              result.ok &&
              result.status !== "rejected" &&
              cancelledIds.length > 0;
            if (preempted) {
              const preemptionSkill: SkillRef =
                order.skill ?? {
                  namespace: "ludens.sequence",
                  skillId: standingOrderSkillLabel(order),
                  version: "1.0.0",
                  contentHash:
                    "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                };
              await learning
                .observe({
                  source: "session",
                  at: clock(),
                  data: {
                    kind: "reflex_preemption",
                    orderId: order.id,
                    eventType: order.eventType,
                    skill: preemptionSkill,
                    triggeredEventId: signal.id,
                    cancelledExecutionIds: cancelledIds,
                  } satisfies ReflexPreemptionFactData,
                })
                .catch(reportLearningError);
            }
            return result.ok
              ? {
                  kind: "accepted" as const,
                  ...(preempted ? { preempted: true } : {}),
                  ...(result.executionId === undefined
                    ? {}
                    : { executionId: result.executionId }),
                  ...(result.status === undefined
                    ? {}
                    : { status: result.status }),
                  ...(result.summary === undefined
                    ? {}
                    : { summary: result.summary }),
                }
              : {
                  kind: "rejected" as const,
                  ...(result.executionId === undefined
                    ? {}
                    : { executionId: result.executionId }),
                  code: result.code ?? "rejected",
                  reason: result.reason ?? "rejected",
                };
          },
          onNotice: (notice) => {
            signals.push(notice);
            if (notice.outcome === "not_started") {
              options.onReflexTriggered?.(record.sessionKey);
              for (const listener of reflexTriggerListeners) {
                listener(record.sessionKey);
              }
            }
          },
        });
      }
      if (
        reflexEnabled &&
        handle.standingOrderResults !== undefined
      ) {
        handle.standingOrderResults.subscribe((event) => {
          releaseStanding(event.executionId);
          signals.push({
            id: `${REFLEX_TERMINAL_SIGNAL_PREFIX}${event.executionId}:${event.revision}`,
            kind: "event",
            source: "reflex_result",
            summary: JSON.stringify({
              fact: "standing_order_finished",
              actor: "agent_standing_order",
              executionId: event.executionId,
              status: event.status,
              summary: event.summary,
            }),
            createdAt: event.occurredAt,
          });
          let excess = signals.filter(({ id }) =>
            id.startsWith(REFLEX_TERMINAL_SIGNAL_PREFIX)
          ).length -
            MAX_PENDING_REFLEX_TERMINAL_SIGNALS;
          while (excess > 0) {
            const oldest = signals.findIndex(({ id }) => id.startsWith(REFLEX_TERMINAL_SIGNAL_PREFIX));
            signals.splice(oldest, 1);
            excess -= 1;
          }
          options.onReflexTriggered?.(record.sessionKey);
          for (const listener of reflexTriggerListeners) {
            listener(record.sessionKey);
          }
        });
      }
      let recentCompletions: {
        executionId: string;
        completedAt: number;
        skill: Promise<SkillRef | undefined>;
      }[] = [];
      const attributionWindowMs = 15_000;
      const emitExecutionFact = async (
        executionId: string,
        status: "completed" | "failed" | "cancelled",
        lookup: Promise<ExecutionMaterial | null>
      ): Promise<void> => {
        const completedAt = clock();
        if (status === "completed") {
          recentCompletions = recentCompletions.filter(entry =>
            completedAt - entry.completedAt <= attributionWindowMs
          ).slice(0, 15);
          recentCompletions.unshift({
            executionId, completedAt,
            skill: lookup.then(material => material?.description.root, () => undefined),
          });
        }
        const material = await lookup;
        if (material === null) {
          return;
        }
        const statusRecord = await options.stores.l4
          .getStatus(executionId)
          .catch(() => null);
        const start = learning.executionWorldStart.get(executionId);
        learning.executionWorldStart.delete(executionId);
        const now = clock();
        const offline = offlineIntervalsRef.current;
        const paused = pausedIntervalsRef.current;
        const [activeWs, ledgerSnap] = handle === undefined
          ? [undefined, undefined]
          : await Promise.all([
              workspaceStore.getActive(handle.sessionId).catch(() => undefined),
              worldLedger.refresh(latestOfflineBoundary(offline)).catch(() => undefined),
            ]);
        const actions = extractObservedExecutionActions(material.description, status);
        const disposal = extractDisposalObservation(
          material.description,
          actions,
          status
        );
        if (ledgerSnap !== undefined && activeWs !== undefined && handle !== undefined) {
          goalProgress.observeWorld({
            at: now,
            workspace: activeWs,
            parentProject: await readProgressProject(workspaceStore, handle.sessionId, activeWs),
            offlineIntervals: offline,
            pausedIntervals: paused,
            ...ledgerSnap,
            ...(disposal.disposedCounts === undefined
              ? {}
              : { disposedCounts: disposal.disposedCounts }),
            ...(disposal.suppressCountLosses === true
              ? { suppressCountLosses: true }
              : {}),
          });
        }
        for (const action of actions) goalProgress.recordAction(action);
        goalProgress.recordExecution({ actions, status, startedAt: material.report.startedAt,
          endedAt: material.report.endedAt ?? now, offlineIntervals: offline, pausedIntervals: paused });
        void flushVisitedSectors();
        const facts = extractExecutionLearningFacts({
          executionId,
          material,
          status,
          ...(statusRecord?.error?.code === undefined
            ? {}
            : { statusErrorCode: statusRecord.error.code }),
          performedBy: isStandingOrderOrigin(material.origin?.toolCallId)
            ? "agent_standing_order"
            : "agent_tool",
          worldChanged: start !== undefined && learning.observationCount > start,
          at: clock(),
        });
        for (const fact of facts) {
          await learning.observe(fact);
        }
      };
      const tryDispatchQueuedOnComplete = async (
        priorExecutionId: string,
        priorSummary: string,
        triggerWakeupOnIdle: boolean
      ): Promise<boolean> => {
        const staged = continuationQueue.take(record.sessionKey);
        if (staged === null) {
          if (triggerWakeupOnIdle) {
            notifyContinuation();
          }
          return false;
        }
        const liveEpoch = (await host.readEnvironmentIdentity()).sourceEpoch;
        if (
          staged.scopeEpoch !== undefined &&
          liveEpoch !== undefined &&
          staged.scopeEpoch !== liveEpoch
        ) {
          signals.push({
            id: `continuation:stale:${staged.id}:${clock()}`,
            kind: "event",
            source: "continuation",
            summary: JSON.stringify({
              fact: "queued_continuation_invalidated",
              reason: "scope_changed",
              priorExecutionId,
              skill: `${staged.skill.namespace}/${staged.skill.skillId}@${staged.skill.version}`,
            }),
            createdAt: clock(),
          });
          if (triggerWakeupOnIdle) {
            notifyContinuation();
          }
          return false;
        }
        if (handle?.dispatchQueuedSkill === undefined) {
          if (triggerWakeupOnIdle) {
            notifyContinuation();
          }
          return false;
        }
        const dispatched = await handle.dispatchQueuedSkill({
          id: staged.id,
          skill: staged.skill,
          inputs: staged.inputs,
          ...(staged.sourceRunId === undefined
            ? {}
            : { sourceRunId: staged.sourceRunId }),
          ...(staged.sourceTurnId === undefined
            ? {}
            : { sourceTurnId: staged.sourceTurnId }),
        });
        if (!dispatched.ok || dispatched.executionId === undefined) {
          signals.push({
            id: `continuation:rejected:${staged.id}:${clock()}`,
            kind: "event",
            source: "continuation",
            summary: JSON.stringify({
              fact: "queued_continuation_dispatch_failed",
              priorExecutionId,
              skill: `${staged.skill.namespace}/${staged.skill.skillId}@${staged.skill.version}`,
              reason: dispatched.reason ?? dispatched.code ?? "rejected",
            }),
            createdAt: clock(),
          });
          if (triggerWakeupOnIdle) {
            notifyContinuation();
          }
          return false;
        }
        const isSettled =
          dispatched.status === "completed" ||
          dispatched.status === "failed" ||
          dispatched.status === "cancelled" ||
          dispatched.status === "unknown";
        if (!isSettled) {
          continuation.inFlight = {
            executionId: dispatched.executionId,
            skill: staged.skill,
            startedAt: clock(),
            ...(staged.note === undefined ? {} : { note: staged.note }),
          };
        }
        signals.push({
          id: `continuation:started:${dispatched.executionId}:${clock()}`,
          kind: "event",
          source: "continuation",
          summary: JSON.stringify({
            fact: "queued_continuation_dispatched",
            priorExecutionId,
            priorSummary: priorSummary.slice(0, 240),
            executionId: dispatched.executionId,
            skill: `${staged.skill.namespace}/${staged.skill.skillId}@${staged.skill.version}`,
            ...(staged.note === undefined ? {} : { note: staged.note }),
          }),
          createdAt: clock(),
        });
        return true;
      };
      const clearQueuedOnNonCompletion = (
        priorExecutionId: string,
        status: string,
        priorSummary: string
      ): void => {
        const cleared = continuationQueue.clear(record.sessionKey);
        if (cleared !== null) {
          // The cleared entry is no longer available through queue_next read.
          // Echo only the Agent's own request in this session's notice.
          const inputs = JSON.stringify(cleared.inputs);
          const preview = inputs.length > 600 ? `${inputs.slice(0, 600)}… (truncated)` : inputs;
          signals.push({
            id: `continuation:cleared:${cleared.id}:${clock()}`,
            kind: "event",
            source: "continuation",
            summary: JSON.stringify({
              fact: "queued_continuation_cleared",
              reason: `prior_execution_${status}`,
              priorExecutionId,
              priorSummary: priorSummary.slice(0, 400),
              note: `Not dispatched. A new request is needed to run it. Original inputs: ${preview}`,
              skill: `${cleared.skill.namespace}/${cleared.skill.skillId}@${cleared.skill.version}`,
            }),
            createdAt: clock(),
          });
        }
      };
      handle.queuedExecutionResults?.subscribe((event) => {
        if (continuation.inFlight?.executionId === event.executionId) {
          continuation.inFlight = null;
        }
        signals.push({
          id: `continuation:terminal:${event.executionId}:${event.revision}`,
          kind: "event",
          source: "continuation_result",
          summary: JSON.stringify({
            fact: "queued_continuation_finished",
            executionId: event.executionId,
            status: event.status,
            summary: event.summary.slice(0, 400),
          }),
          createdAt: event.occurredAt,
        });
        if (event.status === "completed") {
          void tryDispatchQueuedOnComplete(
            event.executionId,
            event.summary,
            true
          ).catch(reportLearningError);
        } else {
          clearQueuedOnNonCompletion(event.executionId, event.status, event.summary);
          notifyContinuation();
        }
      });
      handle.observer.subscribe((event) => {
        const ingestion = readObservationIngestion(event);
        if (ingestion !== undefined) {
          const { batch: { observations }, result: { revision, results } } = ingestion;
          void worldLedger.observe(ingestion.batch, ingestion.result, latestOfflineBoundary(offlineIntervalsRef.current));
          const open = offlineIntervalsRef.current.find(interval => interval.to === undefined);
          if (open !== undefined && host.readHealth().state === "ready") {
            const at = earliestAcceptedAssertionAt(ingestion, open.from, event.at);
            if (at !== undefined) {
              offlineIntervalsRef.reconnectedObservationAt = Math.min(
                offlineIntervalsRef.reconnectedObservationAt ?? at, at
              );
            }
          }
          if (results.some((entry) => entry.status === "accepted")) {
            learning.observationCount += 1;
          }
          for (
            let index = 0;
            index < observations.length;
            index += 1
          ) {
            const observation = observations[index];
            if (observation === undefined || observation.kind !== "assertion") {
              continue;
            }
            const entryStatus = results[index]?.status;
            if (entryStatus !== undefined && entryStatus !== "accepted") {
              continue;
            }
            const subjectKey = safeCanonicalValue(observation.subject);
            const propertyKey = safeCanonicalValue(observation.property);
            if (subjectKey === undefined || propertyKey === undefined) {
              continue;
            }
            const key = `${subjectKey}|${propertyKey}`;
            const valueCanonical = safeCanonicalValue(observation.value);
            const previous = learning.observationValues.get(key);
            if (previous !== undefined) learning.observationValues.delete(key);
            else if (learning.observationValues.size === MAX_OBSERVATION_VALUES) {
              learning.observationValues.delete(learning.observationValues.keys().next().value!);
            }
            learning.observationValues.set(key, {
              value: observation.value,
              canonical: valueCanonical,
            });
            if (previous === undefined) {
              continue;
            }
            const unchanged =
              valueCanonical !== undefined && previous.canonical !== undefined
                ? previous.canonical === valueCanonical
                : Object.is(previous.value, observation.value);
            if (unchanged) {
              continue;
            }
            const at = clock();
            const completion = isAttributableWorldAssertion(
              observation.subject,
              observation.property
            )
              ? recentCompletions.find(
                  (entry) =>
                    at >= entry.completedAt &&
                    at - entry.completedAt <= attributionWindowMs
                )
              : undefined;
            learning.pendingWorldChanges = learning.pendingWorldChanges.then(async () => {
              const skillRef = await completion?.skill;
              await learning.observe({
                source: "world_ingest",
                at,
                data: {
                  subjectKey,
                  propertyKey,
                  previousValue: previous.value,
                  value: observation.value,
                  ...(completion === undefined ? {} : { executionId: completion.executionId }),
                  ...(skillRef === undefined ? {} : { skillRef }),
                  revision,
                },
              });
            }).catch(reportLearningError);
          }
          return;
        }
        if (event.kind === "tool:batch_after") {
          toolActivity.seenInRun = true;
          return;
        }
        if (event.kind === "execution:progress") {
          const payload = event.payload as { readonly executionId?: unknown };
          if (
            typeof payload.executionId === "string" &&
            !learning.executionWorldStart.has(payload.executionId)
          ) {
            learning.executionWorldStart.set(
              payload.executionId,
              learning.observationCount
            );
          }
          return;
        }
        if (
          event.kind === "execution:completed" ||
          event.kind === "execution:failed" ||
          event.kind === "execution:cancelled" ||
          event.kind === "execution:important_event"
        ) {
          const payload = event.payload;
          if (!isRecord(payload) || typeof payload.executionId !== "string" || !payload.executionId) return;
          if (event.kind === "execution:important_event" && payload.status !== "unknown") return;
          const execId = payload.executionId;
          const summary = typeof payload.summary === "string" ? payload.summary : "";
          const status = event.kind === "execution:completed" ? "completed"
            : event.kind === "execution:failed" ? "failed"
            : event.kind === "execution:cancelled" ? "cancelled" : "unknown";
          const lookup = status === "unknown" ? undefined : options.stores.materialStore.findByExecutionId(execId);
          if (status !== "unknown" && lookup) {
            void emitExecutionFact(execId, status, lookup).catch(reportLearningError);
          }
          if (
            execId.startsWith(`standing_${handle?.sessionId ?? ""}_`) ||
            execId.startsWith(`queued_${handle?.sessionId ?? ""}_`)
          ) return;
          if (status === "completed") {
            void tryDispatchQueuedOnComplete(execId, summary, false).catch(reportLearningError);
          } else if (status === "failed" && lookup) {
            const staged = continuationQueue.peek(record.sessionKey);
            if (!staged) return;
            void lookup.catch(() => null).then(material => {
              if (continuationQueue.peek(record.sessionKey) !== staged) return;
              if (canContinueAfterSequenceFailure(material, staged.queuedAt)) {
                const prior = `Sequence failed only in steps before staging. Final step completed. ${summary}`;
                return tryDispatchQueuedOnComplete(execId, prior, false);
              }
              clearQueuedOnNonCompletion(execId, status, summary);
            }).catch(reportLearningError);
          } else {
            clearQueuedOnNonCompletion(execId, status, summary);
          }
        }
      });
      if (spec.actionThought?.enabled === true) {
        // Seed the active workspace cache once after runtime creation/restore.
        await workspaceStore.getActive(handle.sessionId).catch(() => null);
      }
      const learningOpportunitiesTool = learningTools.find(
        (tool) => tool.name === LEARNING_OPPORTUNITY_TOOL_NAMES.opportunities
      );
      if (
        skillDerivationEnabled &&
        handle.learningTriageTools !== undefined &&
        tracedBaseModel !== undefined &&
        learningOpportunitiesTool !== undefined
      ) {
        learning.triage = createLearningTriageSubagent({
          model: tracedBaseModel,
          modelName: profiles.fast.model,
          ...(profiles.fast.reasoning === undefined ? {} : { reasoning: profiles.fast.reasoning }),
          sessionId: handle.sessionId,
          learningOpportunitiesTool,
          ...handle.learningTriageTools,
          clock,
          onError: (error) => options.onLearningError?.(record.sessionKey, error),
        });
      }
      // Subscription can ingest its baseline before the live observer is installed.
      const offlineFloor =
        record.offlineIntervals.find((interval) => interval.to === undefined)?.from ??
        record.lastObservedAt ??
        record.updatedAt;
      const baselineBoundary = handle.observer.history().reduce(
        (boundary, event) => {
          const at = earliestAcceptedAssertionAt(readObservationIngestion(event), offlineFloor);
          return Math.min(boundary, at ?? boundary);
        },
        preSubscribeAt
      );
      unbindRetrospectiveHook = host.bindRetrospectiveHook?.(
        binding,
        retrospective.handle()
      );
      return {
        handle,
        host,
        spec,
        effectiveDriver,
        profile,
        module: moduleEntry,
        signals,
        signalListeners,
        reflexTriggerListeners,
        continuationTriggerListeners,
        peerChatTriggerListeners,
        peerChat,
        activeStandingExecutions,
        continuation,
        learning,
        goalProgress,
        retrospective,
        retrospectiveTriggerListeners,
        ...(unbindRetrospectiveHook === undefined
          ? {}
          : { unbindRetrospectiveHook }),
        hazardTracker,
        flushVisitedSectors,
        worldLedger,
        agendaStore,
        ...(affectController && { affectController }),
        pausedIntervals: pausedIntervalsRef,
        workspaceStore,
        offlineIntervals: offlineIntervalsRef,
        baselineBoundary,
        toolActivity,
        stageReviewEscalation,
        consumeRunBlueprintProgress,
        ...(reflexStore === undefined ? {} : { reflexStore }),
        ...(reflexEngine === undefined ? {} : { reflexEngine }),
        ...(reflexDesignSubagent === undefined ? {} : { reflexDesignSubagent }),
        ...(externalSignals === undefined ? {} : { externalSignals }),
        ...(skillMetrics === undefined ? {} : { skillMetrics }),
      };
    } catch (error) {
      if (openingLearning) openingLearning.phase = "closing";
      try {
        unbindRetrospectiveHook?.();
      } catch {
        // Ignore cleanup errors during failed startup.
      }
      peerChat.close();
      await reflexDesignSubagent?.dispose().catch(() => undefined);
      await externalSignals?.close().catch(() => undefined);
      await handle?.close().catch(() => undefined);
      await closeLedger?.();
      await host.shutdown().catch(() => undefined);
      await flushLearningOnClose(openingLearning);
      throw error;
    }
  };

  const reconcileOfflineIntervals = async (
    session: LiveSession,
    intervals: readonly OfflineTimeInterval[]
  ) => {
    session.offlineIntervals.current = intervals;
    session.offlineIntervals.reconnectedObservationAt = undefined;
    const refreshed = await session.worldLedger.refresh(latestOfflineBoundary(intervals));
    await session.handle.refreshReflexCache?.();
    return refreshed;
  };

  const closeAssembledOffline = async (
    session: LiveSession,
    record: SessionStateRecord
  ) => {
    const fallbackFrom = record.lastObservedAt ?? record.updatedAt;
    const closed = closeOrAppendOfflineInterval(
      record.offlineIntervals,
      fallbackFrom,
      Math.max(fallbackFrom, session.baselineBoundary)
    );
    await reconcileOfflineIntervals(session, closed.intervals);
    return closed;
  };

  const suspendRuntime = (session: LiveSession): Promise<void> =>
    runtimeOf(session).suspendSession(session.handle.sessionId);

  const restoreRuntime = (session: LiveSession): Promise<unknown> =>
    runtimeOf(session).restoreSession(session.handle.sessionId);

  const requireLive = (sessionKey: string): LiveSession => {
    const session = live.get(sessionKey);
    if (session === undefined) {
      throw new SessionServiceError(
        "session_not_live",
        `session ${sessionKey} is not running in this process`
      );
    }
    return session;
  };

  const runtimeOf = (session: LiveSession) => session.handle.runtime;

  const waitForRunToFinish = async (
    session: LiveSession,
    interrupt: boolean,
    reason = "operator_pause",
    timeoutMs = pauseTimeoutMs
  ): Promise<void> => {
    const sessionId = session.handle.sessionId;
    const deadline = clock() + timeoutMs;
    const interrupted = new Set<string>();
    for (;;) {
      const status = await runtimeOf(session).getSessionStatus(sessionId);
      if (status.activeRun === undefined) {
        return;
      }
      const remaining = deadline - clock();
      if (remaining <= 0) {
        throw new SessionServiceError(
          "run_active",
          `session ${session.handle.sessionId} still has an active Run`
        );
      }
      if (interrupt && !interrupted.has(status.activeRun.runId)) {
        interrupted.add(status.activeRun.runId);
        // `interruptRun` aborts synchronously and then awaits Run completion.
        // Poll in bounded 10 ms slices so `deadline` is enforced without
        // leaving a long deadline timer pending after fast interrupts.
        let interruptError: unknown;
        const interruptDone = runtimeOf(session)
          .interruptRun(sessionId, status.activeRun.runId, reason)
          .catch((error: unknown) => {
            interruptError = error;
          });
        while (clock() < deadline) {
          let sliceTimer: ReturnType<typeof setTimeout> | undefined;
          const sliceWait =
            options.sleep !== undefined
              ? sleep(Math.min(10, Math.max(1, deadline - clock())))
              : new Promise<void>((resolve) => {
                  sliceTimer = setTimeout(
                    resolve,
                    Math.min(10, Math.max(1, deadline - clock()))
                  );
                });
          try {
            const outcome = await Promise.race([
              interruptDone.then(() => "done" as const),
              sliceWait.then(() => "tick" as const),
            ]);
            if (interruptError !== undefined) {
              throw interruptError;
            }
            if (outcome === "done") {
              break;
            }
          } finally {
            if (sliceTimer !== undefined) {
              clearTimeout(sliceTimer);
            }
          }
        }
        continue;
      }
      await sleep(Math.min(10, Math.max(1, remaining)));
    }
  };

  const closeRuntime = async (
    session: LiveSession,
    closeOptions?: { readonly timeoutMs?: number }
  ): Promise<void> => {
    if (session.learning !== undefined) {
      session.learning.phase = "closing";
    }
    try {
      try {
        session.unbindRetrospectiveHook?.();
      } catch {
        // Ignore adapter hook unbind failures during close.
      }
      session.retrospectiveTriggerListeners.clear();
      session.peerChat.close();
      await session.reflexDesignSubagent?.dispose().catch(() => undefined);
      await session.externalSignals?.close().catch(() => undefined);
      await session.learning?.triage?.dispose();
      await session.handle.close(closeOptions);
      await session.affectController?.flush();
      await session.flushVisitedSectors({ force: true });
    } finally {
      macroRetrospectiveSessions.delete(session.spec.sessionKey);
      macroRetrospectiveDeferrals.delete(session.spec.sessionKey);
      try {
        await flushLearningOnClose(session.learning);
      } finally {
        await session.worldLedger.close();
        await session.host.shutdown().catch(() => undefined);
      }
    }
  };

  const service: SessionService = {
    async createSession(rawSpec) {
      const specStore = options.specs;
      const profileId = rawSpec.profileId;
      const profile = await options.profiles.get(profileId);
      if (profile === null) {
        throw new SessionServiceError(
          "profile_not_found",
          `profile ${profileId} does not exist`
        );
      }
      if (profile.revision !== rawSpec.profileRevision) {
        throw new SessionServiceError(
          "profile_revision_mismatch",
          `profile ${profileId} is at revision ${profile.revision}`
        );
      }
      const resolvedVersion =
        rawSpec.adapterVersion ??
        resolveDefaultAdapterVersion(rawSpec.packageId);
      await assertEnabled(rawSpec.packageId, resolvedVersion);
      const entry = options.catalog.get(rawSpec.packageId, resolvedVersion);
      if (entry === undefined) {
        throw new SessionServiceError(
          "package_not_found",
          resolvedVersion === undefined
            ? `package ${rawSpec.packageId} is not linked in the adapter catalog`
            : `package ${rawSpec.packageId}@${resolvedVersion} is not linked in the adapter catalog`
        );
      }
      const boundVersion = entry.packageVersion;
      try {
        validateConnection(entry.module.connectionSchema, rawSpec.connection);
      } catch (error) {
        throw new SessionServiceError(
          "connection_invalid",
          error instanceof Error ? error.message : String(error)
        );
      }
      const world = options.worldIdentityFor({
        worldKey: rawSpec.worldKey,
        connection: rawSpec.connection,
        profileId,
      });
      if (world.worldKey !== rawSpec.worldKey) {
        throw new SessionServiceError(
          "connection_invalid",
          "the trusted world identity does not match worldKey"
        );
      }
      const partition = resolveMemoryPartition(
        profile,
        rawSpec.worldKey,
        rawSpec.sessionKey
      );
      validateExternalSignalsForSpec(rawSpec.externalSignals);
      resolveSessionDriver(rawSpec, entry);
      const specToCreate: SessionSpec = {
        ...rawSpec,
        adapterVersion: boundVersion,
      };
      const persisted = await specStore.create(specToCreate, {
        profileId: profile.profileId,
        memoryScope: profile.memoryScope,
        revision: profile.revision,
      });
      const now = clock();
      return states.create({
        sessionKey: persisted.sessionKey,
        phase: "created",
        profileId: persisted.profileId,
        profileRevision: persisted.profileRevision,
        packageId: persisted.packageId,
        adapterVersion: boundVersion,
        worldKey: persisted.worldKey,
        memoryPartition: partition,
        world,
        createdAt: now,
        updatedAt: now,
        pausedIntervals: [],
        offlineIntervals: [],
        briefDelivered: false,
      });
    },

    async updateSession(sessionKey, patch) {
      const record = await recordFor(sessionKey);
      assertOperatorMutable(sessionKey, record, "editing its settings");
      const update = readSessionUpdatePatch(record, patch);
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const profile = await profileForAdoption(record);
      const effectiveAdapterVersion =
        record.adapterVersion ??
        persisted.adapterVersion ??
        resolveLegacyAdapterVersion(record.packageId);
      await assertEnabled(record.packageId, effectiveAdapterVersion);
      const entry = options.catalog.get(
        record.packageId,
        effectiveAdapterVersion
      );
      if (entry === undefined) {
        throw new SessionServiceError(
          "package_not_found",
          effectiveAdapterVersion === undefined
            ? `package ${record.packageId} is not linked in the adapter catalog`
            : `package ${record.packageId}@${effectiveAdapterVersion} is not linked in the adapter catalog`
        );
      }
      // Omitted fields keep their persisted value. In particular, the
      // redacted connection returned to the console must never be written
      // back over the stored one.
      const connection =
        update.connection === undefined
          ? persisted.connection
          : update.connection;
      try {
        validateConnection(entry.module.connectionSchema, connection);
      } catch (error) {
        throw new SessionServiceError(
          "connection_invalid",
          error instanceof Error ? error.message : String(error)
        );
      }
      const world = options.worldIdentityFor({
        worldKey: record.worldKey,
        connection,
        profileId: record.profileId,
      });
      if (
        world.worldKey !== record.world.worldKey ||
        world.worldId !== record.world.worldId ||
        world.generation !== record.world.generation
      ) {
        throw new SessionServiceError(
          "connection_invalid",
          "the connection resolves to a different trusted world identity; create a new Session"
        );
      }
      const brief =
        update.brief === undefined ? persisted.brief : update.brief;
      const nextAffect = update.affect ?? persisted.affect;
      const nextActionThought =
        update.actionThought === undefined
          ? persisted.actionThought
          : update.actionThought;
      const nextExternalSignals =
        update.externalSignals === undefined
          ? persisted.externalSignals
          : update.externalSignals;
      const nextSupervision =
        update.supervision === undefined
          ? persisted.supervision
          : update.supervision;
      const nextRetrospective =
        update.retrospective === undefined
          ? persisted.retrospective
          : update.retrospective;
      const nextDriver =
        update.driver === undefined ? persisted.driver : update.driver;
      validateExternalSignalsForSpec(nextExternalSignals);
      resolveSessionDriver({ driver: nextDriver }, entry);
      await options.specs.update(sessionKey, persisted.revision, {
        sessionKey,
        profileId: record.profileId,
        profileRevision: profile.revision,
        packageId: record.packageId,
        ...(effectiveAdapterVersion === undefined
          ? {}
          : { adapterVersion: effectiveAdapterVersion }),
        connection,
        worldKey: record.worldKey,
        ...(brief === undefined ? {} : { brief }),
        limits:
          update.limits === undefined ? persisted.limits : update.limits,
        grants:
          update.grants === undefined ? persisted.grants : update.grants,
        driver: nextDriver,
        ...(update.debug === undefined
          ? persisted.debug === undefined
            ? {}
            : { debug: persisted.debug }
          : { debug: update.debug }),
        ...(nextAffect === undefined ? {} : { affect: nextAffect }),
        ...(nextActionThought === undefined
          ? {}
          : { actionThought: nextActionThought }),
        ...(nextExternalSignals === undefined
          ? {}
          : { externalSignals: nextExternalSignals }),
        ...(nextSupervision === undefined
          ? {}
          : { supervision: nextSupervision }),
        ...(nextRetrospective === undefined
          ? {}
          : { retrospective: nextRetrospective }),
      });
      // Editing settings does not erase why a previous start failed, and it is
      // not an observation of the game world.
      return saveChange(record, { profileRevision: profile.revision });
    },

    async deleteSession(sessionKey) {
      const record = await recordFor(sessionKey);
      assertOperatorMutable(sessionKey, record, "deleting");
      const entry =
        options.catalog.get(record.packageId, record.adapterVersion) ??
        options.catalog.get(record.packageId);
      const relatedIds = new Set<string>([sessionKey]);
      if (record.coreSessionId !== undefined) {
        relatedIds.add(record.coreSessionId);
      }
      if (record.carryOverFromCoreSessionId !== undefined) {
        relatedIds.add(record.carryOverFromCoreSessionId);
      }
      for (const id of relatedIds) {
        await options.stores.releaseSession(id);
      }
      await options.specs.remove(sessionKey);
      await states.remove(sessionKey);
      for (const id of relatedIds) {
        await rm(join(options.dataDir, "sessions", id), {
          recursive: true,
          force: true,
        });
      }
      if (entry !== undefined) {
        // Mirror runtime assembly so an injected Host layout is cleaned too.
        const adapterDir =
          options.hostDataDirFor?.({
            adapterId: entry.adapterId,
            worldKey: record.world.worldKey,
            sessionKey,
          }) ??
          join(options.dataDir, "adapters", entry.adapterId, sessionKey);
        await rm(adapterDir, { recursive: true, force: true });
      }
    },

    async start(sessionKey) {
      let record = await recordFor(sessionKey);
      // `failed` and `stopped` Sessions can be started again with the same
      // spec (for example after an operator retries a failed start); a
      // running, paused, degraded or recovering Session uses resume/restore.
      if (
        record.phase !== "created" &&
        record.phase !== "failed" &&
        record.phase !== "stopped"
      ) {
        throw phaseError(sessionKey, record.phase);
      }
      if (live.has(sessionKey)) {
        throw new SessionServiceError(
          "invalid_configuration",
          `session ${sessionKey} still has a live runtime`
        );
      }
      let persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const adopted = await adoptLatestProfile(record, persisted);
      record = adopted.record;
      persisted = adopted.spec;
      const restarting = record.phase === "failed" || record.phase === "stopped";
      const previousCoreSessionId = restarting
        ? (record.coreSessionId ?? record.carryOverFromCoreSessionId)
        : undefined;
      const hasPriorOnlineSession =
        previousCoreSessionId !== undefined || record.lastObservedAt !== undefined;
      const starting = await save(record, {
        phase: "starting",
        lastError: undefined,
        // A stopped/failed runtime was closed; the next start gets a fresh
        // core Session while keeping the same Session spec, world and memory.
        ...(restarting
          ? {
              coreSessionId: undefined,
              carryOverFromCoreSessionId: previousCoreSessionId,
            }
          : {}),
      });
      let session: LiveSession;
      try {
        session = await assembleRuntime(
          starting,
          persisted,
          restarting,
          previousCoreSessionId,
          restarting && hasPriorOnlineSession
            ? (record.lastObservedAt ?? record.updatedAt)
            : undefined
        );
      } catch (error) {
        await recordFailure(starting, error);
        throw error;
      }
      live.set(sessionKey, session);
      const now = clock();
      const hasOpenOffline = starting.offlineIntervals.some(
        (interval) => interval.to === undefined
      );
      const shouldCloseOffline =
        hasOpenOffline || (restarting && hasPriorOnlineSession);
      let offlineIntervals = starting.offlineIntervals;
      if (shouldCloseOffline) {
        const closedResult = await closeAssembledOffline(session, record);
        offlineIntervals = closedResult.intervals;
        session.signals.push(
          sessionFactSignal({
            sessionKey,
            kind: "offline",
            fact: "session_not_observing",
            source: "session_offline",
            at: now,
            interval: closedResult.closed,
            idAt: closedResult.closed.from,
          })
        );
      }
      const hasOpenPaused = starting.pausedIntervals.some(
        (interval) => interval.to === undefined
      );
      const pausedIntervals = hasOpenPaused
        ? intervalEnd(starting.pausedIntervals, now)
        : starting.pausedIntervals;
      session.externalSignals?.start();
      return save(starting, {
        phase: "running",
        coreSessionId: session.handle.sessionId,
        carryOverFromCoreSessionId: undefined,
        ...(shouldCloseOffline ? { offlineIntervals } : {}),
        ...(hasOpenPaused ? { pausedIntervals } : {}),
        lastError: undefined,
      });
    },

    async pause(sessionKey, pauseOptions = {}) {
      const record = await recordFor(sessionKey);
      if (record.phase !== "running" && record.phase !== "degraded") {
        throw phaseError(sessionKey, record.phase);
      }
      const session = requireLive(sessionKey);
      await waitForRunToFinish(session, pauseOptions.interrupt === true);
      session.peerChat.pause();
      session.externalSignals?.pause();
      await suspendRuntime(session);
      return withStateLock(sessionKey, async () => {
        const latest = await recordFor(sessionKey);
        const now = clock();
        return save(latest, {
          phase: "paused",
          pausedIntervals: [...latest.pausedIntervals, { from: now }],
        });
      });
    },

    async resume(sessionKey) {
      let record = await recordFor(sessionKey);
      if (record.phase !== "paused") {
        throw phaseError(sessionKey, record.phase);
      }
      let persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const pinnedRevision = record.profileRevision;
      // Do not persist the adopted revision while the old-Profile runtime is
      // still live: close it first, then record `recovering` with the new
      // revision and rebuild. A failed rebuild is recorded as `failed`.
      const adopted = await adoptLatestProfile(record, persisted, {
        persistState: false,
      });
      record = adopted.record;
      persisted = adopted.spec;
      const upgraded = record.profileRevision !== pinnedRevision;
      const now = clock();
      let session = live.get(sessionKey);
      if (session !== undefined && upgraded) {
        // The live runtime was assembled with the old Profile. Persisting the
        // new revision without rebuilding would claim a Profile the Session
        // is not actually using. `closeRuntime` releases the lease and
        // discards the instance; the core Session stays reserved because the
        // rebuilt runtime reuses the same session id (unlike `stop`, which
        // closes the core Session).
        await closeRuntime(session);
        live.delete(sessionKey);
        session = undefined;
      }
      let assembled = false;
      let targetRecord = record;
      let offlineIntervals: readonly TimeInterval[];
      let offline: TimeInterval;
      if (session === undefined) {
        const recovering = await save(record, { phase: "recovering" });
        try {
          session = await assembleRuntime(record, persisted);
        } catch (error) {
          await recordFailure(recovering, error);
          throw error;
        }
        live.set(sessionKey, session);
        assembled = true;
        targetRecord = recovering;
        const closedResult = await closeAssembledOffline(session, record);
        offlineIntervals = closedResult.intervals;
        offline = closedResult.closed;
      } else {
        await restoreRuntime(session);
        const closedResult = closeOrAppendOfflineInterval(
          record.offlineIntervals,
          record.lastObservedAt ?? record.updatedAt,
          now
        );
        offlineIntervals = closedResult.intervals;
        offline = closedResult.closed;
        session.offlineIntervals.current = offlineIntervals;
        session.offlineIntervals.reconnectedObservationAt = undefined;
      }
      session.peerChat.resume();
      session.externalSignals?.resume();
      const pausedIntervals = intervalEnd(record.pausedIntervals, now);
      const last = pausedIntervals[pausedIntervals.length - 1];
      if (last !== undefined) {
        session.signals.push(
          sessionFactSignal({
            sessionKey,
            kind: "paused",
            fact: "session_was_paused",
            source: "session_paused",
            at: last.to ?? now,
            interval: last,
            idAt: last.from,
          })
        );
      }
      session.signals.push(
        sessionFactSignal({
          sessionKey,
          kind: "offline",
          fact: "session_not_observing",
          source: "session_offline",
          at: now,
          interval: offline,
          idAt: offline.from,
        })
      );
      const saved = await save(targetRecord, {
        phase: "running",
        pausedIntervals,
        offlineIntervals,
        coreSessionId: session.handle.sessionId,
      });
      if (!assembled) {
        // Re-attach the observation feed after closing the offline boundary so
        // delta-caching adapters re-emit unchanged steady facts (e.g. dimension)
        // with post-resume timestamps instead of leaving them permanently stale.
        session.handle.resubscribeObservations?.();
        await session.worldLedger.refresh(latestOfflineBoundary(offlineIntervals));
      }
      return saved;
    },

    async stop(sessionKey) {
      const initial = await recordFor(sessionKey);
      if (initial.phase === "stopped" && !live.has(sessionKey)) {
        return initial;
      }
      const wasEverOnline =
        initial.coreSessionId !== undefined ||
        initial.lastObservedAt !== undefined ||
        live.has(sessionKey);
      await withStateLock(sessionKey, async () => {
        const current = await recordFor(sessionKey);
        return wasEverOnline
          ? save(current, { phase: "stopping" })
          : saveChange(current, { phase: "stopping" });
      });
      const session = live.get(sessionKey);
      let stopIssue: string | undefined;
      if (session !== undefined) {
        try {
          continuationQueue.clear(sessionKey);
          const inFlight = session.continuation.inFlight;
          session.continuation.inFlight = null;
          const status = await runtimeOf(session)
            .getSessionStatus(session.handle.sessionId)
            .catch(() => null);
          const activeExecutionIds = new Set<string>();
          if (inFlight !== null) {
            activeExecutionIds.add(inFlight.executionId);
          }
          for (const id of status?.runningExecutionIds ?? []) {
            activeExecutionIds.add(id);
          }
          if (activeExecutionIds.size > 0) {
            const cancelAll = Promise.allSettled(
              [...activeExecutionIds].map((executionId) =>
                options.stores.l4.cancel(executionId, {
                  requestId: `stop:${sessionKey}:${clock()}:${executionId}`,
                  reason: "operator_stop",
                })
              )
            );
            const cancelBoundMs = Math.min(stopTimeoutMs, 1_000);
            let cancelTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                cancelAll,
                new Promise<void>((resolve) => {
                  cancelTimer = setTimeout(resolve, Math.max(1, cancelBoundMs));
                }),
              ]);
            } finally {
              if (cancelTimer !== undefined) {
                clearTimeout(cancelTimer);
              }
            }
          }
          await waitForRunToFinish(
            session,
            true,
            "operator_stop",
            stopTimeoutMs
          );
          const sid = session.handle.sessionId;
          const stopSyncAt = clock();
          const activeWorkspace = await session.workspaceStore
            .getActive(sid)
            .catch(() => undefined);
          const stopOffline = session.offlineIntervals.current;
          const stopPaused = session.pausedIntervals.current;
          const stopUnobserved = [...stopOffline, ...stopPaused];
          const previousId =
            session.goalProgress.snapshot(stopSyncAt, stopUnobserved)?.workspaceId ??
            session.goalProgress.runtimeFacts(stopSyncAt, stopOffline, stopPaused)
              ?.stageWorkspaceId;
          const previousWorkspace =
            previousId && previousId !== activeWorkspace?.workspaceId
              ? await session.workspaceStore.get(sid, previousId).catch(() => null)
              : null;
          if (
            (activeWorkspace !== undefined && activeWorkspace !== null) ||
            (previousWorkspace !== null && previousWorkspace.lifecycle !== "open")
          ) {
            const parentProject = await readProgressProject(
              session.workspaceStore,
              sid,
              activeWorkspace ?? previousWorkspace
            ).catch(() => null);
            session.goalProgress.observeWorld({
              at: stopSyncAt,
              workspace: activeWorkspace ?? null,
              previousWorkspace,
              parentProject,
              offlineIntervals: stopOffline,
              pausedIntervals: stopPaused,
            });
          }
          try {
            await runtimeOf(session).closeSession(session.handle.sessionId);
          } catch (error) {
            if (isMindRuntimeError(error) && error.code === "session_busy") {
              // An unresolved external execution keeps the core Session open
              // for audit/recovery facts, while operator stop still releases
              // the live runtime and marks the Session stopped.
              stopIssue = errorText(error);
            } else {
              throw error;
            }
          }
          await closeRuntime(session, { timeoutMs: stopTimeoutMs });
        } catch (error) {
          await closeRuntime(session, { timeoutMs: stopTimeoutMs }).catch(
            () => undefined
          );
          modeDecisions.delete(session.handle.sessionId);
          live.delete(sessionKey);
          await withStateLock(sessionKey, async () => {
            const latest = await recordFor(sessionKey);
            return recordFailure(latest, error);
          });
          throw error;
        }
        modeDecisions.delete(session.handle.sessionId);
        live.delete(sessionKey);
      }
      return withStateLock(sessionKey, async () => {
        const latest = await recordFor(sessionKey);
        const stopAt = clock();
        const hasOpenPaused = latest.pausedIntervals.some(
          (interval) => interval.to === undefined
        );
        const pausedIntervals = hasOpenPaused
          ? intervalEnd(latest.pausedIntervals, stopAt)
          : latest.pausedIntervals;
        const hasOpenOffline = latest.offlineIntervals.some(
          (interval) => interval.to === undefined
        );
        const shouldOpenOffline = wasEverOnline && !hasOpenOffline;
        const offlineIntervals = shouldOpenOffline
          ? [...latest.offlineIntervals, { from: stopAt }]
          : latest.offlineIntervals;
        const patch: Partial<SessionStateRecord> = {
          phase: "stopped",
          ...(hasOpenPaused ? { pausedIntervals } : {}),
          ...(shouldOpenOffline ? { offlineIntervals } : {}),
          lastError: stopIssue,
        };
        return wasEverOnline ? save(latest, patch) : saveChange(latest, patch);
      });
    },

    async restore(sessionKey) {
      let record = await recordFor(sessionKey);
      if (
        record.phase === "created" ||
        record.phase === "failed" ||
        record.phase === "stopping" ||
        record.phase === "stopped"
      ) {
        return record;
      }
      if (live.has(sessionKey)) {
        return record;
      }
      let persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const adopted = await adoptLatestProfile(record, persisted);
      record = adopted.record;
      persisted = adopted.spec;
      const recovering = await save(record, { phase: "recovering" });
      let session: LiveSession;
      try {
        // Assembly uses the observation point from before the recovery transition.
        session = await assembleRuntime(record, persisted);
      } catch (error) {
        const failed = await recordFailure(recovering, error);
        throw new SessionServiceError(
          "restore_failed",
          failed.lastError ?? "restore failed",
          { cause: error }
        );
      }
      live.set(sessionKey, session);
      const now = clock();
      const { intervals: offlineIntervals, closed: offline } =
        await closeAssembledOffline(session, record);
      session.signals.push(
        sessionFactSignal({
          sessionKey,
          kind: "offline",
          fact: "session_not_observing",
          source: "session_offline",
          at: now,
          interval: offline,
          idAt: offline.from,
        })
      );
      const phase = record.phase === "paused" ? "paused" : "running";
      if (phase === "paused") {
        session.peerChat.pause();
        await suspendRuntime(session);
      } else {
        session.externalSignals?.start();
      }
      return save(recovering, {
        phase,
        coreSessionId: session.handle.sessionId,
        offlineIntervals,
      });
    },

    canReconnect(sessionKey) {
      return typeof live.get(sessionKey)?.host.reconnect === "function";
    },

    adapterHost(sessionKey) {
      return live.get(sessionKey)?.host;
    },

    async reconnect(sessionKey) {
      const record = await recordFor(sessionKey);
      if (record.phase !== "degraded" && record.phase !== "running") {
        throw phaseError(sessionKey, record.phase);
      }
      const session = requireLive(sessionKey);
      if (typeof session.host.reconnect !== "function") {
        throw new SessionServiceError(
          "invalid_configuration",
          `adapter host for session ${sessionKey} does not support in-place reconnect`
        );
      }
      let current = record;
      const open = current.offlineIntervals.find(
        (interval) => interval.to === undefined
      );
      const openFrom = open?.from ?? current.lastObservedAt ?? current.updatedAt;
      if (current.phase === "running") {
        session.offlineIntervals.reconnectedObservationAt = undefined;
      }
      if (open === undefined) {
        current = await saveChange(current, {
          phase: "degraded",
          offlineIntervals: [
            ...current.offlineIntervals,
            { from: openFrom },
          ],
        });
      }
      let earliestReconnectVerifiedAt: number | undefined;
      const unsubscribe = session.handle.observer.subscribe(event => {
        const at = earliestAcceptedAssertionAt(readObservationIngestion(event), openFrom);
        if (at !== undefined) {
          earliestReconnectVerifiedAt = Math.min(earliestReconnectVerifiedAt ?? at, at);
        }
      });
      const reconnectStartedAt = clock();
      try {
        await session.host.reconnect();
      } catch (error) {
        await saveChange(current, {
          phase: "degraded",
          lastError: errorText(error),
        });
        throw error;
      } finally {
        unsubscribe();
      }
      const health = session.host.readHealth();
      if (health.state !== "ready") {
        const message =
          health.detail ??
          `adapter health is ${health.state} after reconnect`;
        await saveChange(current, { phase: "degraded", lastError: message });
        throw new SessionServiceError("activation_failed", message);
      }
      const now = clock();
      const reconnectedAt = Math.min(
        reconnectStartedAt,
        earliestReconnectVerifiedAt ?? reconnectStartedAt
      );
      const offlineIntervals = intervalEnd(
        current.offlineIntervals,
        Math.max(openFrom, reconnectedAt)
      );
      const closed = offlineIntervals[offlineIntervals.length - 1];
      await reconcileOfflineIntervals(session, offlineIntervals);
      session.signals.push(
        sessionFactSignal({
          sessionKey,
          kind: "reconnected",
          fact: "adapter_reconnected",
          source: "adapter_health",
          at: now,
          ...(closed === undefined ? {} : { interval: closed }),
          idAt: closed?.from ?? now,
        })
      );
      return save(current, {
        phase: "running",
        offlineIntervals,
        lastError: undefined,
      });
    },

    async restartFromError(sessionKey, restartOptions = {}) {
      let record = await recordFor(sessionKey);
      if (
        record.phase !== "failed" &&
        record.phase !== "degraded" &&
        record.phase !== "running"
      ) {
        throw phaseError(sessionKey, record.phase);
      }
      const existing = live.get(sessionKey);
      const preserveCore =
        restartOptions.preserveCoreSession !== false &&
        record.coreSessionId !== undefined;
      if (existing !== undefined) {
        continuationQueue.clear(sessionKey);
        existing.continuation.inFlight = null;
        await waitForRunToFinish(
          existing,
          true,
          "supervisor_restart",
          stopTimeoutMs
        ).catch(() => undefined);
        if (!preserveCore) {
          await runtimeOf(existing)
            .closeSession(existing.handle.sessionId)
            .catch(() => undefined);
        }
        await closeRuntime(existing, { timeoutMs: stopTimeoutMs }).catch(
          () => undefined
        );
        modeDecisions.delete(existing.handle.sessionId);
        live.delete(sessionKey);
      }
      let persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const adopted = await adoptLatestProfile(record, persisted, {
        persistState: false,
      });
      record = adopted.record;
      persisted = adopted.spec;
      const previousCoreSessionId = !preserveCore
        ? (record.coreSessionId ?? record.carryOverFromCoreSessionId)
        : undefined;
      const recovering = await saveChange(record, {
        phase: "recovering",
        ...(preserveCore
          ? {}
          : {
              coreSessionId: undefined,
              carryOverFromCoreSessionId: previousCoreSessionId,
            }),
      });
      let session: LiveSession;
      try {
        session = await assembleRuntime(
          recovering,
          persisted,
          !preserveCore,
          previousCoreSessionId
        );
      } catch (error) {
        // Keep lastObservedAt intact when recovery fails so offlineIntervals
        // continue to start from the last actual observation.
        await saveChange(recovering, {
          phase: "failed",
          lastError: errorText(error),
        });
        throw error;
      }
      live.set(sessionKey, session);
      const now = clock();
      const { intervals: nextOffline, closed: closedInterval } =
        await closeAssembledOffline(session, record);
      session.signals.push(
        sessionFactSignal({
          sessionKey,
          kind: "offline",
          fact: "session_not_observing",
          source: "session_offline",
          at: now,
          interval: closedInterval,
          idAt: closedInterval.from,
        })
      );
      session.externalSignals?.start();
      return save(recovering, {
        phase: "running",
        coreSessionId: session.handle.sessionId,
        carryOverFromCoreSessionId: undefined,
        offlineIntervals: nextOffline,
        lastError: undefined,
      });
    },

    drainSignals(sessionKey, drainOptions) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return [];
      }
      if (drainOptions?.reasoningMode === "fast") {
        const deliverable: ContextSignal[] = [];
        const retained: ContextSignal[] = [];
        for (const signal of session.signals) {
          if (signal.source === "stage_review") {
            retained.push(signal);
          } else {
            deliverable.push(signal);
          }
        }
        session.signals.length = 0;
        session.signals.push(...retained);
        return deliverable;
      }
      const signals = [...session.signals];
      session.signals.length = 0;
      return signals;
    },

    async checkHealth(sessionKey) {
      return withStateLock(sessionKey, async () => {
        const record = await recordFor(sessionKey);
        const session = live.get(sessionKey);
        if (
          session === undefined ||
          (record.phase !== "running" && record.phase !== "degraded")
        ) {
          return record;
        }
        const health = session.host.readHealth();
        const now = clock();
        if (
          record.phase === "running" &&
          (health.state === "disconnected" || health.state === "failed")
        ) {
          session.offlineIntervals.reconnectedObservationAt = undefined;
          const hasOpenOffline = record.offlineIntervals.some(
            (interval) => interval.to === undefined
          );
          return saveChange(record, {
            phase: "degraded",
            // The connection is still down; close this interval on recovery.
            ...(hasOpenOffline
              ? {}
              : {
                  offlineIntervals: [
                    ...record.offlineIntervals,
                    { from: record.lastObservedAt ?? record.updatedAt },
                  ],
                }),
          });
        }
        if (record.phase === "degraded" && health.state === "ready") {
          const offlineIntervals = intervalEnd(
            record.offlineIntervals,
            Math.min(now, session.offlineIntervals.reconnectedObservationAt ?? now)
          );
          await reconcileOfflineIntervals(session, offlineIntervals);
          session.signals.push(
            sessionFactSignal({
              sessionKey,
              kind: "reconnected",
              fact: "adapter_reconnected",
              source: "adapter_health",
              at: now,
              idAt: now,
            })
          );
          return save(record, {
            phase: "running",
            offlineIntervals,
            lastError: undefined,
          });
        }
        if (record.phase === "running" && health.state === "ready") {
          // A successful observation refreshes the point where a later
          // disconnection starts, instead of reusing the previous save time.
          return save(record);
        }
        return record;
      });
    },

    lastModeDecision(sessionKey) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return null;
      }
      return modeDecisions.get(session.handle.sessionId) ?? null;
    },

    async withMacroRetrospectiveGate(sessionKey, fn, preferredMode) {
      const stack = macroRetrospectiveSessions.get(sessionKey) ?? [];
      stack.push(preferredMode ?? "retrospective");
      macroRetrospectiveSessions.set(sessionKey, stack);
      try {
        return await fn();
      } finally {
        stack.pop();
        if (stack.length === 0) {
          macroRetrospectiveSessions.delete(sessionKey);
        }
      }
    },

    peekMacroRetrospective(sessionKey) {
      const session = live.get(sessionKey);
      return session?.retrospective.peek(
        clock(),
        session.offlineIntervals.current,
        session.pausedIntervals.current
      );
    },

    consumeMacroRetrospective(sessionKey) {
      const session = live.get(sessionKey);
      if (!session) return undefined;
      const review = session.retrospective.consume(
        clock(),
        session.offlineIntervals.current,
        session.pausedIntervals.current
      );
      if (!review) return undefined;
      void session.flushVisitedSectors({ force: true });
      return {
        ...review,
        restore() {
          review.restore();
          void session.flushVisitedSectors({ force: true });
        },
      };
    },

    registerMacroRetrospectiveDeferral(sessionKey, predicate) {
      macroRetrospectiveDeferrals.set(sessionKey, predicate);
      return () => {
        if (macroRetrospectiveDeferrals.get(sessionKey) === predicate) {
          macroRetrospectiveDeferrals.delete(sessionKey);
        }
      };
    },

    isRetrospectiveSafeToRun(sessionKey, now) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return true;
      }
      return session.hazardTracker.isSafeForReview(now ?? clock());
    },

    async retrospectiveContext(sessionKey, now) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return {};
      }
      const at = now ?? clock();
      const sid = session.handle.sessionId;
      const skillDerivationEnabled =
        session.effectiveDriver.skillDerivationEnabled;
      const [dropped, openAgenda, opportunities, orders, activeWorkspace] = await Promise.all([
        session.agendaStore.list({ status: "dropped", limit: 5 }).catch(() => []),
        session.agendaStore.list({ status: "open", limit: 10 }).catch(() => []),
        skillDerivationEnabled
          ? session.learning?.hub.list(sessionKey, { limit: 20 }).catch(() => []) ?? Promise.resolve([])
          : Promise.resolve([]),
        session.reflexStore?.list(sessionKey).catch(() => []) ?? Promise.resolve(undefined),
        session.workspaceStore.getActive(sid).catch(() => null),
      ]);
      const parentProject = await readProgressProject(
        session.workspaceStore,
        sid,
        activeWorkspace,
      ).catch(() => null);
      const stageCurrentMethod = summarizeCurrentMethodForAudit(activeWorkspace);
      const stageConstraints =
        activeWorkspace &&
        activeWorkspace.lifecycle === "open" &&
        activeWorkspace.horizon !== "project" &&
        activeWorkspace.constraints.length > 0
          ? {
              workspaceId: activeWorkspace.workspaceId,
              constraints: summarizeConstraintsForAudit(activeWorkspace.constraints, at),
            }
          : undefined;
      const projectConstraints =
        parentProject &&
        parentProject.lifecycle === "open" &&
        parentProject.constraints.length > 0
          ? {
              workspaceId: parentProject.workspaceId,
              constraints: summarizeConstraintsForAudit(parentProject.constraints, at),
            }
          : undefined;
      const projectAnchors =
        parentProject &&
        parentProject.lifecycle === "open" &&
        (parentProject.anchors?.length ?? 0) > 0
          ? {
              workspaceId: parentProject.workspaceId,
              anchors: summarizeAnchorsForAudit(parentProject.anchors!, at),
            }
          : undefined;
      const projectFindings =
        parentProject &&
        parentProject.lifecycle === "open" &&
        parentProject.findings.length > 0
          ? {
              workspaceId: parentProject.workspaceId,
              findings: summarizeFindingsForAudit(parentProject.findings, at),
            }
          : undefined;
      const openAgendaItems = openAgenda.map((item) => ({
        id: item.id,
        kind: item.kind,
        horizon: item.horizon,
        text: item.text,
        ...(item.note !== undefined && { note: item.note }),
        ...(item.checkAfterAt !== undefined && at >= item.checkAfterAt && { due: true }),
      }));
      const droppedAgendaAlternatives = dropped.map((item) => ({
        id: item.id,
        text: item.text,
        ...(item.note !== undefined && { note: item.note }),
      }));
      const openLearningOpportunities = opportunities
        .filter((opp) => opp.status === "open" || opp.status === "delivered")
        .sort((left, right) => right.occurrences - left.occurrences)
        .slice(0, 5)
        .map((opp) => ({
          key: opp.key,
          kind: opp.kind,
          severity: opp.severity,
          occurrences: opp.occurrences,
        }));
      const unobservedForRetro = [
        ...session.offlineIntervals.current,
        ...session.pausedIntervals.current,
      ];
      const activeReflexCount =
        orders === undefined
          ? undefined
          : orders.filter((order) =>
              isStandingOrderActive(order, at, unobservedForRetro)
            ).length;
      const runtimeFacts = session.goalProgress.runtimeFacts(
        at,
        session.offlineIntervals.current,
        session.pausedIntervals.current,
      );
      const exploredEnvelope = runtimeFacts?.spaceFrontierEnvelope;
      const rawDurable = runtimeFacts?.durableDepletionFacts ?? [];
      const durableDepletions = [
        ...rawDurable.filter((entry) => entry.itemCount === undefined).slice(0, 4),
        ...rawDurable.filter((entry) => entry.itemCount !== undefined).slice(0, 1),
      ].map((entry) => ({
        resource: entry.resource,
        depletedCount: entry.depletedCount,
        replacedCount: entry.replacedCount,
        ...(entry.unitMaxDurability !== undefined && {
          unitMaxDurability: entry.unitMaxDurability,
        }),
        ...(entry.itemCount !== undefined && { itemCount: entry.itemCount }),
        onlineMinutes: Math.round(entry.onlineWindowMs / 60_000),
      }));
      const parentProjectSummary =
        parentProject && parentProject.lifecycle === "open"
          ? {
              workspaceId: parentProject.workspaceId,
              revision: parentProject.revision,
              ...(parentProject.approach?.id !== undefined && {
                approachId: parentProject.approach.id,
              }),
            }
          : undefined;
      return {
        ...(droppedAgendaAlternatives.length > 0 && { droppedAgendaAlternatives }),
        ...(openLearningOpportunities.length > 0 && { openLearningOpportunities }),
        skillDerivationEnabled,
        ...(activeReflexCount !== undefined && { activeReflexCount }),
        ...(exploredEnvelope !== undefined && { exploredEnvelope }),
        ...(durableDepletions.length > 0 && { durableDepletions }),
        ...(parentProjectSummary !== undefined && { parentProject: parentProjectSummary }),
        ...(stageCurrentMethod !== undefined && { stageCurrentMethod }),
        ...(stageConstraints !== undefined && { stageConstraints }),
        ...(projectConstraints !== undefined && { projectConstraints }),
        ...(projectAnchors !== undefined && { projectAnchors }),
        ...(projectFindings !== undefined && { projectFindings }),
        ...(openAgendaItems.length > 0 && { openAgendaItems }),
      };
    },

    consumeGoalStagnationEscalation(sessionKey) {
      const session = live.get(sessionKey);
      const affectEscalation = session?.affectController?.consumeEscalation() ?? false;
      return (session?.goalProgress.consumeEscalation() ?? false) || affectEscalation;
    },

    hasPendingClosedStageBoundary(sessionKey) {
      return live.get(sessionKey)?.handle.hasPendingClosedStageBoundary?.() ?? false;
    },

    subscribeReflexTriggers(sessionKey, listener) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return () => undefined;
      }
      session.reflexTriggerListeners.add(listener);
      return () => {
        session.reflexTriggerListeners.delete(listener);
      };
    },

    continuationState(sessionKey) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return null;
      }
      return {
        inFlight: session.continuation.inFlight,
        queued: continuationQueue.peek(sessionKey),
      };
    },

    subscribeContinuationTriggers(sessionKey, listener) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return () => undefined;
      }
      session.continuationTriggerListeners.add(listener);
      return () => {
        session.continuationTriggerListeners.delete(listener);
      };
    },

    subscribePeerChatTriggers(sessionKey, listener) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return () => undefined;
      }
      session.peerChatTriggerListeners.add(listener);
      return () => {
        session.peerChatTriggerListeners.delete(listener);
      };
    },

    subscribeRetrospectiveTriggers(sessionKey, listener) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return () => undefined;
      }
      session.retrospectiveTriggerListeners.add(listener);
      return () => {
        session.retrospectiveTriggerListeners.delete(listener);
      };
    },

    consumePeerChatWakeup(sessionKey) {
      const peerChat = live.get(sessionKey)?.peerChat;
      if (peerChat?.consumeWakeupEligibility() === true) {
        return { eligible: true, restore: peerChat.restoreWakeupPending };
      }
      return { eligible: false, restore: () => undefined };
    },

    subscribeSignals(sessionKey, listener) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return () => undefined;
      }
      session.signalListeners.add(listener);
      return () => {
        session.signalListeners.delete(listener);
      };
    },

    adapterHealth(sessionKey) {
      const session = live.get(sessionKey);
      return session === undefined ? null : session.host.readHealth();
    },

    get(sessionKey) {
      return states.get(sessionKey);
    },

    list() {
      return states.list();
    },

    async spec(sessionKey) {
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        return null;
      }
      const entry =
        options.catalog.get(persisted.packageId, persisted.adapterVersion) ??
        options.catalog.get(persisted.packageId);
      if (!isRecord(persisted.connection)) {
        return { ...persisted, connection: { redacted: true } };
      }
      if (entry === undefined) {
        // Without the module its secretFields are unknown; fail closed.
        return { ...persisted, connection: { redacted: true } };
      }
      const secretFields = entry.module.secretFields ?? [];
      if (secretFields.length === 0) {
        return persisted;
      }
      const connection: Record<string, unknown> = {
        ...persisted.connection,
      };
      for (const field of secretFields) {
        if (Object.hasOwn(connection, field)) {
          connection[field] = "***";
        }
      }
      return { ...persisted, connection };
    },

    async effectiveDriver(sessionKey) {
      const liveSession = live.get(sessionKey);
      if (liveSession !== undefined) {
        return liveSession.effectiveDriver;
      }
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        return null;
      }
      const version =
        persisted.adapterVersion ??
        resolveLegacyAdapterVersion(persisted.packageId);
      const entry =
        options.catalog.get(persisted.packageId, version) ??
        options.catalog.get(persisted.packageId);
      return resolveSessionDriver(persisted, entry);
    },

    async skillAuthorJobs(sessionKey) {
      return readPersistedSkillAuthorJobs(options.dataDir, sessionKey);
    },

    async reflexDesignJobs(sessionKey) {
      const persisted = await createFileReflexDesignJobStore({
        dataDir: options.dataDir,
      }).list(sessionKey);
      const record = await states.get(sessionKey);
      const liveJobs =
        record?.coreSessionId === undefined
          ? []
          : (live.get(sessionKey)?.reflexDesignSubagent?.readJobs(
              record.coreSessionId
            ) ?? []);
      if (liveJobs.length === 0) return persisted;
      const merged = new Map(persisted.map((job) => [job.jobId, job]));
      for (const job of liveJobs) {
        const existing = merged.get(job.jobId);
        if (existing === undefined || job.updatedAt >= existing.updatedAt) {
          merged.set(job.jobId, job);
        }
      }
      return [...merged.values()];
    },

    affectStatus(sessionKey) {
      return sessionAffect(sessionKey);
    },

    updateAffect(sessionKey, vector) {
      return withStateLock(sessionKey, async () => {
        const status = await sessionAffect(sessionKey, { vector });
        if (!status) throw new SessionServiceError("invalid_state", "Enable affect for this session before adjusting its values");
        return status;
      });
    },

    async agenda(sessionKey, listOptions) {
      await recordFor(sessionKey);
      const store = live.get(sessionKey)?.agendaStore ?? agendaStoreFor({ dataDir: options.dataDir, sessionKey });
      return store.list(listOptions);
    },

    async workspace(sessionKey) {
      const record = await states.get(sessionKey);
      if (record === null || record.coreSessionId === undefined) {
        return null;
      }
      const store = workspaceStoreFor({
        dataDir: options.dataDir,
        sessionKey,
      });
      return store.getActive(record.coreSessionId);
    },

    async workspaces(sessionKey) {
      const sessionId = (await states.get(sessionKey))?.coreSessionId;
      if (sessionId === undefined) return [];
      const limit = 64;
      const store = workspaceStoreFor({ dataDir: options.dataDir, sessionKey, maxListItems: limit });
      const summaries = await store.list(sessionId, { limit });
      const records = await Promise.all(summaries.map(({ workspaceId }) => store.get(sessionId, workspaceId)));
      const stageOrder = { open: 1, suspended: 2, closed: 3 };
      const rank = (record: WorkingContext) => record.horizon === "project" ? 0 : stageOrder[record.lifecycle];
      return records.filter(record => record !== null).sort((a, b) =>
        rank(a) - rank(b) || b.updatedAt - a.updatedAt || a.workspaceId.localeCompare(b.workspaceId)
      );
    },

    standingOrderExecutor(sessionKey) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return null;
      }
      const executor = session.handle.standingOrderExecutor;
      const store = session.reflexStore;
      if (executor === undefined || store === undefined) {
        return null;
      }
      return async (request) => {
        const orders = await store.list(sessionKey);
        const order = orders.find((entry) => entry.id === request.orderId);
        const matchesLegacy =
          order !== undefined &&
          order.skill !== undefined &&
          request.skill !== undefined &&
          order.skill.namespace === request.skill.namespace &&
          order.skill.skillId === request.skill.skillId &&
          order.skill.version === request.skill.version &&
          order.skill.contentHash === request.skill.contentHash &&
          JSON.stringify(order.inputs) === JSON.stringify(request.inputs);
        const matchesIr =
          order !== undefined &&
          order.program !== undefined &&
          request.program !== undefined &&
          JSON.stringify(order.program) === JSON.stringify(request.program) &&
          JSON.stringify(order.eventInputSchema) ===
            JSON.stringify(request.eventInputSchema);
        if (
          order === undefined ||
          (!matchesLegacy && !matchesIr) ||
          (request.interruptActive === true && order.interruptActive !== true)
        ) {
          return {
            ok: false,
            code: "not_authorized",
            reason:
              "only recorded Agent-authored standing orders can be executed",
          };
        }
        const now = clock();
        const unobserved = [
          ...session.offlineIntervals.current,
          ...session.pausedIntervals.current,
        ];
        if (
          request.triggerIndex !== order.triggerCount + 1 ||
          !isStandingOrderActive(order, now, unobserved) ||
          (order.lastTriggeredAt !== undefined &&
            now <
              order.lastTriggeredAt + order.cooldownSeconds * 1_000)
        ) {
          return {
            ok: false,
            code: "not_authorized",
            reason:
              "the standing order is expired, cooling down, or out of triggers",
          };
        }
        const executions = session.activeStandingExecutions;
        const skillLabel = standingOrderSkillLabel(order);
        const pendingId = `standing_${session.handle.sessionId}_${request.orderId}_${request.triggerIndex}`;
        trackStandingExecution(executions, pendingId, skillLabel, clock());
        try {
          const result = await executor(request);
          if (
            result.ok &&
            result.status === "running" &&
            result.executionId !== undefined
          ) {
            if (result.executionId !== pendingId) {
              releaseStandingExecution(executions, pendingId);
              trackStandingExecution(executions, result.executionId, skillLabel, clock());
            }
          } else {
            releaseStandingExecution(executions, pendingId);
          }
          return result;
        } catch (error) {
          releaseStandingExecution(executions, pendingId);
          throw error;
        }
      };
    },

    async driverPort(sessionKey) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return null;
      }
      const record = await states.get(sessionKey);
      if (
        record === null ||
        (record.phase !== "running" && record.phase !== "degraded")
      ) {
        return null;
      }
      return {
        sessionId: session.handle.sessionId,
        runtime: session.handle.runtime,
        observer: session.handle.observer,
        drainSignals: (drainOptions) => service.drainSignals(sessionKey, drainOptions),
      };
    },

    async openingRunInput(sessionKey) {
      const record = await recordFor(sessionKey);
      if (record.briefDelivered) {
        return null;
      }
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        return null;
      }
      const signals = service.drainSignals(sessionKey);
      const brief = persisted.brief;
      if (brief === undefined) {
        return {
          trigger: { type: "scheduled", reason: "session_start" },
          ...(signals.length === 0 ? {} : { signals }),
        };
      }
      const lines: string[] = [];
      if (brief.note !== undefined) {
        lines.push(`[operator_brief] ${brief.note}`);
      }
      if (brief.goal !== undefined) {
        lines.push(`[operator_suggested_goal] ${brief.goal.description}`);
        for (const constraint of brief.goal.constraints ?? []) {
          lines.push(`[operator_constraint] ${constraint}`);
        }
      }
      if (lines.length === 0) {
        return {
          trigger: { type: "scheduled", reason: "session_start" },
          ...(signals.length === 0 ? {} : { signals }),
        };
      }
      return {
        trigger: {
          type: "user_input",
          content: lines.join("\n"),
          opening: true,
        },
        ...(brief.goal === undefined
          ? {}
          : {
              focus: {
                goal: {
                  id: `operator-brief:${sessionKey}`,
                  description: brief.goal.description,
                  status: "suggested",
                  ...(brief.goal.constraints === undefined
                    ? {}
                    : { constraints: [...brief.goal.constraints] }),
                },
              },
            }),
        ...(signals.length === 0 ? {} : { signals }),
      };
    },

    async recordRunFinished(sessionKey, runId) {
      const observation = await withStateLock(sessionKey, async () => {
        const record = await recordFor(sessionKey);
        if (record.phase !== "running" && record.phase !== "degraded") {
          return;
        }
        // A finished Run is the last point at which the Session is known to
        // have been online and observing. Later offline intervals start here,
        // so facts observed during the Run stay current until re-observation.
        const at = clock();
        return states.save(recordedAt(record, { lastRunEndedAt: at }, at));
      });
      const session = live.get(sessionKey);
      if (session !== undefined && observation !== undefined) {
        const { offlineIntervals, pausedIntervals } = observation;
        const unobservedIntervals = [...offlineIntervals, ...pausedIntervals];
        const hadTools = session.toolActivity.seenInRun;
        session.toolActivity.seenInRun = false;
        const sid = session.handle.sessionId;
        const activeWorkspace = await session.workspaceStore.getActive(sid).catch(() => undefined);
        const now = clock();
        const previousId = session.goalProgress.snapshot(now, unobservedIntervals)?.workspaceId ??
          session.affectController?.readCognitionState(now, offlineIntervals, pausedIntervals).stage?.workspaceId ??
          session.goalProgress.runtimeFacts(now, offlineIntervals, pausedIntervals)?.stageWorkspaceId;
        const previousWorkspace = previousId && previousId !== activeWorkspace?.workspaceId
          ? await session.workspaceStore.get(sid, previousId).catch(() => null) : null;
        // An unavailable active workspace read can still confirm a closure through the outgoing workspace.
        if (activeWorkspace !== undefined || (previousWorkspace && previousWorkspace.lifecycle !== "open")) {
          const parentProject = await readProgressProject(session.workspaceStore, sid, activeWorkspace ?? previousWorkspace);
          const offlineBoundary = latestOfflineBoundary(offlineIntervals);
          if (runId === undefined) await session.worldLedger.sampleExternalSelf(offlineBoundary);
          const run = {
            at: now, workspace: activeWorkspace ?? null, previousWorkspace, parentProject,
            hasToolCalls: hadTools, offlineIntervals, pausedIntervals,
            ...await session.worldLedger.refresh(offlineBoundary),
          };
          session.goalProgress.recordRun(run);
          await session.flushVisitedSectors();
          if (activeWorkspace !== undefined) {
            const archivedIds = await archiveStaleSuspendedStages({
              store: session.workspaceStore,
              sessionId: sid,
              now,
              offlineIntervals,
              pausedIntervals,
              activeWorkspaceId: activeWorkspace?.workspaceId,
            }).catch(() => undefined);
            if (
              archivedIds !== undefined &&
              archivedIds.length > 0 &&
              session.goalProgress.markStagesClosed(archivedIds, {
                at: now,
                offlineIntervals,
                pausedIntervals,
              }) > 0
            ) {
              await session.flushVisitedSectors({ force: true });
            }
          }
          if (session.affectController) {
            // Preserve escalation until a non-fast turn actually drains the stage_review signal.
            session.stageReviewEscalation.pending = session.signals.some(
              (signal) => signal.source === "stage_review"
            );
            const [openAgendas, suspendedStages, wakeup] = await Promise.all([
              session.agendaStore.listOpen(6),
              resolveSuspendedStages(session.workspaceStore, sid),
              wakeups.read(sessionKey),
            ]);
            const scheduledWait = !hadTools && wakeup !== null && wakeup.at > now;
            const runtimeStatus = scheduledWait ? await session.handle.runtime.getSessionStatus(sid) : undefined;
            const hasActiveExecution = (runtimeStatus?.runningExecutionIds?.length ?? 0) > 0 ||
              (runtimeStatus?.openExecutionIds?.length ?? 0) > 0 ||
              session.continuation.inFlight !== null ||
              standingExecutionInFlight(session.activeStandingExecutions, now);
            const progressSnap = session.goalProgress.snapshot(now, unobservedIntervals);
            const activeStageId =
              activeWorkspace?.lifecycle === "open" ? activeWorkspace.workspaceId : undefined;
            const externalStageProgress = session.consumeRunBlueprintProgress(activeStageId);
            const review = await session.affectController.recordRun({
              ...run,
              parentProject: activeWorkspace?.horizon === "project" || (activeWorkspace ?? previousWorkspace)?.parentWorkspaceId
                ? parentProject : null,
              openAgendas, suspendedStages, isWaiting: scheduledWait && !hasActiveExecution,
              ...(progressSnap?.activelyExpandingFrontier !== undefined && {
                activelyExpandingFrontier: progressSnap.activelyExpandingFrontier,
              }),
              ...(externalStageProgress ? { externalStageProgress: true } : {}),
              ...(progressSnap?.unvisitedHorizontalSectors !== undefined && {
                unvisitedHorizontalSectors: progressSnap.unvisitedHorizontalSectors,
              }),
              ...(progressSnap !== undefined && {
                recentUnfinishedSwitches: progressSnap.recentUnfinishedSwitches,
              }),
            });
            if (review) {
              const { triggers } = JSON.parse(review.summary) as { triggers: string[] };
              if (triggers.includes("milestone_stalled") && session.goalProgress.noteAffectMilestoneStalled()) {
                session.affectController.consumeEscalation();
                await session.flushVisitedSectors({ force: true });
              } else {
                const existingStageReviewIdx = session.signals.findIndex(
                  (signal) => signal.source === "stage_review"
                );
                if (existingStageReviewIdx >= 0) {
                  session.signals[existingStageReviewIdx] = review;
                } else {
                  session.signals.push(review);
                }
                session.stageReviewEscalation.pending = true;
              }
            }
          }
          const progressSignal = session.goalProgress.signal(now, unobservedIntervals);
          if (progressSignal) session.signals.push(progressSignal);
        }
      }
      if (session?.learning !== undefined) {
        const resolvedRunId =
          typeof runId === "string" && runId.length > 0
            ? runId
            : `run-${clock()}`;
        await session.learning.observe({
          source: "session",
          at: clock(),
          data: { kind: "run_finished", runId: resolvedRunId },
        });
      }
    },

    async flushLearning(sessionKey) {
      const session = live.get(sessionKey);
      const learning = session?.learning;
      if (
        session === undefined ||
        learning === undefined ||
        !learning.enabled ||
        learning.phase !== "open" ||
        closing !== undefined
      ) {
        return;
      }
      const runFlush = learning.pendingFlush.then(async () => {
        if (learning.phase !== "open" || closing !== undefined || !live.has(sessionKey)) {
          return;
        }
        try {
          await learning.pendingWorldChanges;
          if (learning.phase !== "open" || closing !== undefined) {
            return;
          }
          if (learning.reader !== undefined) {
            const result = await learning.reader.poll();
            for (const observation of result.observations) {
              session.handle.record({
                kind: "skill:lifecycle",
                at: clock(),
                payload: observation,
              });
            }
            for (const fact of result.facts) {
              await learning.observe(fact);
            }
          }
          if (learning.phase !== "open" || closing !== undefined) {
            return;
          }
          if (learning.triage === undefined) {
            const passive = await learning.hub.drainPassive(
              sessionKey,
              clock(),
              LEARNING_TAIL_DRAIN_LIMIT
            );
            session.signals.push(...learningContextSignals(passive, clock));
          } else if (learning.triage.canTrigger()) {
            const passive = await learning.hub.drainPassive(
              sessionKey,
              clock(),
              LEARNING_TAIL_DRAIN_LIMIT
            );
            if (passive.length > 0) {
              learning.triage.trigger(passive.map((entry) => entry.opportunity));
            }
          }
          if (session.hazardTracker.isSafeForReview(clock())) {
            const wakeups = await learning.hub.drainWakeups(sessionKey, clock());
            emitLearningWakeups(learning, wakeups);
          }
        } catch (error) {
          options.onLearningError?.(sessionKey, error);
        }
      });
      learning.pendingFlush = runFlush.catch(() => undefined);
      await runFlush;
    },

    async markOpeningDelivered(sessionKey) {
      await withStateLock(sessionKey, async () => {
        const record = await recordFor(sessionKey);
        if (!record.briefDelivered) {
          await states.save({
            ...record,
            briefDelivered: true,
            updatedAt: clock(),
          });
        }
      });
    },

    listExternalSignalChannels() {
      return externalSignalChannels.list();
    },

    async ingestExternalSignals(sessionKey, items) {
      const record = await recordFor(sessionKey);
      const session = live.get(sessionKey);
      if (record.phase !== "running" || session === undefined) {
        throw new SessionServiceError(
          "session_not_live",
          `session ${sessionKey} is not running`
        );
      }
      if (session.externalSignals === undefined) {
        throw new SessionServiceError(
          "external_signals_disabled",
          `external signals are disabled for session ${sessionKey}`
        );
      }
      if (!session.externalSignals.pushable) {
        throw new SessionServiceError(
          "channel_not_pushable",
          `external signal channel "${session.externalSignals.channelId}" does not support HTTP push`
        );
      }
      return session.externalSignals.ingest(items);
    },

    async externalSignalsStatus(sessionKey) {
      const record = await states.get(sessionKey);
      if (record === null) {
        return null;
      }
      const session = live.get(sessionKey);
      if (session !== undefined) {
        return session.externalSignals?.status() ?? disabledExternalSignalsStatus();
      }
      const persisted = await options.specs.get(sessionKey);
      if (persisted?.externalSignals?.enabled === true) {
        return {
          ...disabledExternalSignalsStatus(),
          enabled: true,
          channelId: persisted.externalSignals.channelId ?? null,
        };
      }
      return disabledExternalSignalsStatus();
    },

    async backfillLegacyAdapterVersions() {
      const allSpecs = await options.specs.list();
      if (allSpecs.length === 0) {
        return [];
      }
      const updated: string[] = [];
      const allRecords = await states.list();
      const specByKey = new Map(allSpecs.map((spec) => [spec.sessionKey, spec]));
      const toSpecWithVersion = (
        persisted: PersistedSessionSpec,
        adapterVersion: string
      ): SessionSpec => ({
        sessionKey: persisted.sessionKey,
        profileId: persisted.profileId,
        profileRevision: persisted.profileRevision,
        packageId: persisted.packageId,
        adapterVersion,
        connection: persisted.connection,
        worldKey: persisted.worldKey,
        ...(persisted.brief === undefined ? {} : { brief: persisted.brief }),
        limits: persisted.limits,
        grants: persisted.grants,
        driver: persisted.driver,
        ...(persisted.debug === undefined ? {} : { debug: persisted.debug }),
        ...(persisted.affect === undefined ? {} : { affect: persisted.affect }),
        ...(persisted.actionThought === undefined
          ? {}
          : { actionThought: persisted.actionThought }),
        ...(persisted.externalSignals === undefined
          ? {}
          : { externalSignals: persisted.externalSignals }),
        ...(persisted.supervision === undefined
          ? {}
          : { supervision: persisted.supervision }),
        ...(persisted.retrospective === undefined
          ? {}
          : { retrospective: persisted.retrospective }),
      });
      for (const record of allRecords) {
        const persisted = specByKey.get(record.sessionKey) ?? null;
        if (
          record.adapterVersion !== undefined &&
          (persisted === null || persisted.adapterVersion !== undefined)
        ) {
          continue;
        }
        const resolved =
          record.adapterVersion ??
          persisted?.adapterVersion ??
          resolveLegacyAdapterVersion(record.packageId);
        if (resolved === undefined) {
          continue;
        }
        if (persisted !== null && persisted.adapterVersion === undefined) {
          await options.specs.update(
            record.sessionKey,
            persisted.revision,
            toSpecWithVersion(persisted, resolved)
          );
        }
        if (record.adapterVersion === undefined) {
          await states.save({
            ...record,
            adapterVersion: resolved,
            updatedAt: clock(),
          });
        }
        updated.push(record.sessionKey);
      }
      return updated;
    },

    async rebindAdapterVersion(sessionKey, adapterVersion) {
      const record = await recordFor(sessionKey);
      assertOperatorMutable(sessionKey, record, "rebinding adapter version");
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      await assertEnabled(record.packageId, adapterVersion);
      const entry = options.catalog.get(record.packageId, adapterVersion);
      if (entry === undefined) {
        throw new SessionServiceError(
          "package_not_found",
          `package ${record.packageId}@${adapterVersion} is not linked in the adapter catalog`
        );
      }
      await options.specs.update(sessionKey, persisted.revision, {
        sessionKey: persisted.sessionKey,
        profileId: persisted.profileId,
        profileRevision: persisted.profileRevision,
        packageId: persisted.packageId,
        adapterVersion,
        connection: persisted.connection,
        worldKey: persisted.worldKey,
        ...(persisted.brief === undefined ? {} : { brief: persisted.brief }),
        limits: persisted.limits,
        grants: persisted.grants,
        driver: persisted.driver,
        ...(persisted.debug === undefined ? {} : { debug: persisted.debug }),
        ...(persisted.affect === undefined ? {} : { affect: persisted.affect }),
        ...(persisted.actionThought === undefined
          ? {}
          : { actionThought: persisted.actionThought }),
        ...(persisted.externalSignals === undefined
          ? {}
          : { externalSignals: persisted.externalSignals }),
        ...(persisted.supervision === undefined
          ? {}
          : { supervision: persisted.supervision }),
        ...(persisted.retrospective === undefined
          ? {}
          : { retrospective: persisted.retrospective }),
      });
      return states.save({
        ...record,
        adapterVersion,
        updatedAt: clock(),
      });
    },

    async flushSkillMetrics(sessionKey) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return;
      }
      await session.handle.flushSkillMetrics?.();
      await session.skillMetrics?.flush();
    },

    async close() {
      if (closing !== undefined) {
        return closing;
      }
      closing = (async () => {
        for (const [sessionKey, session] of [...live.entries()]) {
          await closeRuntime(session);
          modeDecisions.delete(session.handle.sessionId);
          live.delete(sessionKey);
          const record = await states.get(sessionKey);
          if (record !== null && record.phase !== "stopped") {
            await save(record);
          }
        }
      })().finally(() => ledgerReader.close());
      try {
        await closing;
      } finally {
        closing = undefined;
      }
    },
  };

  return service;
}

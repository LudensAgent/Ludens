/**
 * One Session runtime assembled from the composition-owned stores, adapter
 * lease, skill layer, cognition, and trusted authorization.
 *
 * This is the only place that calls `createMindRuntimeInst`. The returned
 * handle exposes the runtime plus a read-only observer stream for F4.
 */

import type { ObservedExpenditureBaseline } from "@ludensagent/cognitive-resources/cognition";
import type { AffectCognitionState } from "@ludensagent/cognitive-resources/cognition/affect";
import type {
  AdapterEnvironmentFacts,
  AdapterWorldIdentity,
  GameAdapterHost,
  GameAdapterModule,
  GamePackageManifestIdentity,
} from "@ludensagent/composition/adapter-module";
import {
  createAdapterModuleValidator,
  resolveAdapterBlueprintSupport,
  resolveAdapterSpatialOptions,
} from "@ludensagent/composition/adapter-module";
import type { AdapterLeaseManager } from "@ludensagent/composition/lease";
import type {
  DeploymentStores,
  MemoryPartitionScope,
} from "@ludensagent/composition/stores";
import type { SessionGrantConfig } from "@ludensagent/composition/grants";
import { createSessionGrantAuthority } from "@ludensagent/composition/grants";
import {
  createToolAccessPolicy,
  resolveDefaultAllowedTools,
} from "@ludensagent/composition/access-policy";
import { ACTION_THOUGHT_TOOL_NAMES } from "@ludensagent/composition/action-thought";
import type {
  BlueprintCultivationReport,
  BlueprintIntegrityAlert,
  CognitionSpatialOptions,
  FacilityApronReport,
} from "@ludensagent/composition/cognition";
import { createCognitionLayer, DEFAULT_WORLD_FRESHNESS_POLICY } from "@ludensagent/composition/cognition";
import {
  deriveEnvironmentBindingId,
  stampedSourcesForSession,
} from "@ludensagent/composition/events";
import { startObservationFeed } from "@ludensagent/composition/observations";
import {
  computeOnlineElapsedMs,
  isMovementAction,
  normalizeResourceKey,
  type OfflineTimeInterval,
} from "@ludensagent/composition/goal-progress";
import type { SequenceErrorPolicy } from "@ludensagent/composition/profiles";
import { STAGE_LEDGER_GUIDE } from "@ludensagent/composition/prompts";
import {
  createSkillLayer,
  createSkillToolPackage,
} from "@ludensagent/composition/skills";
import type { SkillMetricsRecorder } from "@ludensagent/composition/skill-metrics";
import {
  formatSkillAuthorJobsTail,
  type SkillAuthorJobRecord,
  type SkillAuthorJobStore,
} from "@ludensagent/core/skill-management";
import {
  createCognitiveLearningToolPackages,
  createReferenceToolPackages,
} from "@ludensagent/core/tool-packages";
import {
  validateDataValue,
  type ContractDefinition,
  type SkillScalarSchema,
} from "@ludensagent/capabilities/validation/contracts";
import type { SkillIrDocument } from "@ludensagent/capabilities/ir/types";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";
import type { GameVersion, SkillRef } from "@ludensagent/capabilities/contracts";
import type { SkillRegistry } from "@ludensagent/capabilities/registry";
import type {
  BaseImplementationCatalogInput,
} from "@ludensagent/composition/adapter-module";
import type {
  ExecutionBindingRef,
  SkillGrantAuthority,
} from "@ludensagent/execution";
import { trimRedundantExecutionPrefix, type ExecutionRuntime } from "@ludensagent/core/execution";
import {
  createExecutionMaterial,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type {
  WorldIngestionResult,
  WorldObservationBatch,
} from "@ludensagent/cognitive-resources/world";
import type {
  FixedBaseExecution,
  FixedExecutionDescription,
  TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";
import type { ReasoningMode } from "@ludensagent/core/session";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type {
  ContextPromptSource,
  ContextSignal,
} from "@ludensagent/core/context";
import type {
  ToolPackageInput,
} from "@ludensagent/core/tool-packages";
import type {
  MindRuntimeContextStateOptions,
  MindRuntimeInst,
  MindRuntimeSessionEventContext,
  MindRuntimeSessionEventSource,
  MindRuntimeInstOptions,
  MindRuntimeLeaseOptions,
  MindRuntimeReasoningOptions,
  MindRuntimeRestoreResult,
  MindRuntimeToolPackageOptions,
} from "@ludensagent/core/runtime";
import { createMindRuntimeInst } from "@ludensagent/core/runtime";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ReasoningProfiles } from "@ludensagent/core/reasoning";
import type {
  RegisteredTool,
  ToolAccessPolicy,
} from "@ludensagent/core/tools";
import {
  aggregatePlacedBlueprintMaterials,
  BLUEPRINT_TOOL_NAMES,
  compileBlueprintEquivalentMaterialRules,
  compileBlueprintInPlaceTransformations,
  compileBlueprintSubgradeMaterialRules,
  createResourceService,
  createResourceTools,
  createStateSnapshotCache,
  deriveExecutionBindingKey,
  formatActiveBlueprintsTail,
  formatBlueprintDesignJobsTail,
  isCursorHandle,
  isDocumentHandle,
  isSkillHandle,
  MEMORY_TOOL_NAMES,
  WORLD_STATUS_TOOL_NAME,
  type BlueprintDesignJobRecord,
  type FacilityApronMaterialCell,
  type L3SpatialEnvironmentIdentity,
  type OfflineSinceResolver,
  type ResourceBinding,
  type SpatialBlueprintRecord,
  type ToolHandleStore,
} from "@ludensagent/core/extensions";
import {
  CONTEXT_STATE_TOOL_NAMES,
  DEFAULT_AGENDA_LIMITS,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  extractWorkspaceAnchorLocations,
  parseAssetCounts,
  parsePosition3D,
  resolveOpenProject,
  resolveParentProject,
  type ExtractedWorkspaceAnchorLocation,
  type WorkingContext,
  type WorkingContextStore,
  type WorkspacePromoteArchiveEvent,
} from "@ludensagent/core/context-state";
import { createHookManager, HOOK_EVENT_NAMES } from "@ludensagent/core/hooks";
import {
  createFocusAlignmentTracker,
  createSkillExecutionPort,
  createSkillExecutionTools,
  SKILL_EXECUTE_TOOL_NAME,
} from "@ludensagent/core/skill-execution";
import {
  errorMessage,
  type ReasoningRequest,
  type RunId,
  type SessionId,
  type ToolCallId,
  type TurnId,
} from "@ludensagent/core/protocol";
import {
  REFLEX_TOOL_NAMES,
  isStandingOrderActive,
  standingOrderRemainingMs,
  type ReflexObjectSchema,
} from "@ludensagent/composition/reflex";
import {
  formatReflexDesignJobsTail,
  type ReflexDesignJobRecord,
  type ReflexDesignSkillContract,
} from "@ludensagent/composition/reflex-design";
import { SCHEDULE_WAKEUP_TOOL_NAME } from "@ludensagent/composition/wakeups";
import { validateGameSignal, type GameSignal, type WakeupRateLimitOptions } from "@ludensagent/core/events";
import type {
  ActivationOutcome,
  PackageActivationInput,
  PackageErrorCode,
} from "@ludensagent/composition/packages/types";

/**
 * Minimal activation seam supplied by the package lifecycle (F2-T4). It
 * rechecks the enabled state, the operator allowlist and the catalog digests
 * immediately before a Session runtime is created.
 */
export interface PackageActivationPort {
  resolveActivation(input: PackageActivationInput): Promise<ActivationOutcome>;
}

function assertSubset(
  label: string,
  requested: readonly string[],
  allowed: readonly string[]
): void {
  const unsupported = requested.filter((value) => !allowed.includes(value));
  if (unsupported.length > 0) {
    throw new SessionPackageActivationError(
      "allowlist_denied",
      `${label} are not enabled: ${unsupported.join(", ")}`
    );
  }
}

export class SessionPackageActivationError extends Error {
  readonly code: PackageErrorCode;

  constructor(code: PackageErrorCode, reason: string) {
    super(`package activation denied: ${code}: ${reason}`);
    this.name = "SessionPackageActivationError";
    this.code = code;
  }
}

export interface SessionObserverEvent {
  readonly kind: string;
  readonly at: number;
  readonly payload: unknown;
  /**
   * Correlation already present on the core hook envelope. These labels are
   * copied unchanged so an external projection does not have to infer which
   * Run or model call an observation belongs to.
   */
  readonly eventId?: string;
  readonly runId?: string;
  readonly turnId?: string;
  readonly operationId?: string;
  /** Execution scope copied from the core hook envelope (`"main"` or `"subagent"`). */
  readonly scope?: "main" | "subagent";
  /**
   * Monotonic order assigned by the observer. A late subscriber can replay
   * `history()` and skip events it already projected.
   */
  readonly sequence?: number;
}

export interface SessionObserver {
  subscribe(listener: (event: SessionObserverEvent) => void): () => void;
  history(): readonly SessionObserverEvent[];
}

export interface StandingOrderExecutionRequest {
  readonly orderId: string;
  readonly triggerIndex: number;
  readonly skill?: SkillRef;
  readonly program?: SkillIrDocument;
  readonly eventInputSchema?: ReflexObjectSchema;
  readonly summarySkills?: readonly string[];
  readonly inputs: Readonly<Record<string, unknown>>;
  readonly interruptActive?: boolean;
}

export interface StandingOrderResultEvent {
  readonly executionId: string;
  readonly status: string;
  readonly summary: string;
  readonly occurredAt: number;
  readonly revision: number;
}

export interface StandingOrderExecutionResult {
  readonly ok: boolean;
  readonly executionId?: string;
  readonly status?: string;
  readonly code?: string;
  readonly reason?: string;
  readonly summary?: string;
}

type SkillInputValidator = (
  skill: SkillRef,
  inputs: Readonly<Record<string, unknown>>
) => Promise<
  { readonly ok: true } | { readonly ok: false; readonly message: string }
>;

export interface SessionRuntimeHandle {
  readonly runtime: MindRuntimeInst;
  readonly sessionId: SessionId;
  readonly observer: SessionObserver;
  /** Appends one read-only observation to the Session observer stream. */
  record(event: SessionObserverEvent): void;
  readonly restore?: MindRuntimeRestoreResult;
  readonly learningTriageTools?: {
    readonly skillAuthorTool: RegisteredTool;
    readonly capabilityListTool: RegisteredTool;
    readonly hasActiveAuthorJob: () => boolean;
    readonly onMainAgentSignal?: (signal: ContextSignal) => void;
  };
  /**
   * Executes one Agent-authored standing order through L4. It is not a P6
   * tool call: the order is recorded by the reflex log and reported to the
   * Agent with a factual notice.
   */
  standingOrderExecutor?: (
    request: StandingOrderExecutionRequest
  ) => Promise<StandingOrderExecutionResult>;
  /** Terminal L4 results for executions started by standing orders. */
  standingOrderResults?: {
    subscribe(listener: (event: StandingOrderResultEvent) => void): () => void;
  };
  /** Resolves a Session-scoped `sk_...` handle to its pinned SkillRef. */
  resolveSkillHandle?: (handle: string) => SkillRef | undefined;
  /** Authoritative active-release Skill contracts for the isolated `reflex__design` IR compiler. */
  listReflexSkillContracts?: () => Promise<readonly ReflexDesignSkillContract[]>;
  /** Refreshes the cached standing-reflex tail summary after out-of-band mutations. */
  refreshReflexCache?: () => Promise<void>;
  /** Snapshot of active spatial blueprint matched cells and latest completion timestamp. */
  readBlueprintProgressState?: () => {
    readonly matchedById: Readonly<Record<string, number>>;
    readonly lastCompletedAt: number;
  };
  /** Consumes a pending closed-stage boundary id so strategic planning can escalate once. */
  consumeClosedStageBoundary?: () => string | undefined;
  /** Returns true while a closed-stage boundary is awaiting next-stage strategic planning. */
  hasPendingClosedStageBoundary?: () => boolean;
  /** Arms a pending closed-stage boundary so the next non-emergency turn escalates to deliberate. */
  armClosedStageBoundary?: (workspaceId: string) => void;
  /** Checks static inputs against the readable pinned contract and optional base adapter. */
  readonly validateSkillInputs?: SkillInputValidator;
  /** Validates a SkillRef and inputs against its pinned contract without dispatching. */
  validateQueuedSkill?: SkillInputValidator;
  /** Dispatches one Agent-queued follow-up Skill through L4 immediately. */
  dispatchQueuedSkill?: (request: {
    readonly id: string;
    readonly skill: SkillRef;
    readonly inputs: Readonly<Record<string, unknown>>;
    readonly sourceRunId?: string;
    readonly sourceTurnId?: string;
  }) => Promise<StandingOrderExecutionResult>;
  /** Terminal L4 results for executions started by Agent-queued continuations. */
  queuedExecutionResults?: {
    subscribe(listener: (event: StandingOrderResultEvent) => void): () => void;
  };
  /** Flushes pending Skill evidence and operator-debug metrics writes for this Session. */
  flushSkillMetrics?: () => Promise<void>;
  /**
   * Re-subscribes the adapter observation feed so delta-caching adapters
   * re-emit a fresh post-pause/reconnect baseline snapshot.
   */
  resubscribeObservations?: () => void;
  close(options?: { readonly timeoutMs?: number }): Promise<void>;
}

export interface SessionRuntimeSessionInput {
  readonly worldSessionId: string;
  readonly adapterId?: string;
}

export interface SessionRuntimeRestoreInput {
  readonly sessionId: SessionId;
}

export interface ResumeBudget {
  readonly budgetRef: string;
  readonly maxClosureNodes: number;
  readonly maxDepth: number;
  readonly maxCalls: number;
  readonly maxLoopIterations: number;
}

export const DEFAULT_RESUME_BUDGET: ResumeBudget = Object.freeze({
  budgetRef: "composition-session",
  maxClosureNodes: 32,
  maxDepth: 32,
  maxCalls: 64,
  maxLoopIterations: 16,
});

export interface CreateSessionRuntimeInput {
  readonly module: GameAdapterModule;
  readonly manifest: GamePackageManifestIdentity;
  readonly host: GameAdapterHost;
  readonly leaseManager: AdapterLeaseManager;
  readonly stores: DeploymentStores;
  /** Control-plane Session key used for per-Session isolated stores (world, cognitive, skills). */
  readonly sessionKey?: string;
  /** Optional per-Session layered Skill Registry; defaults to `stores.registry`. */
  readonly skillRegistry?: SkillRegistry;
  readonly world: AdapterWorldIdentity;
  readonly environment: L3SpatialEnvironmentIdentity;
  /** Optional trusted values checked against the adapter-reported facts. */
  readonly expectedEnvironment?: {
    readonly gameVersion?: string;
    readonly environmentRevision?: string;
  };
  /**
   * Version scheme declared by the trusted package manifest. Combined with
   * the adapter-reported version, it lets Skill discovery match game-version
   * requirements instead of leaving every compatibility unknown. Omitted when
   * the package declaration is not an exact version scheme.
   */
  readonly gameVersionScheme?: string;
  readonly binding: ExecutionBindingRef;
  readonly baseImplementations: BaseImplementationCatalogInput;
  readonly contracts: readonly ContractDefinition[];
  readonly resourceScope: ResourceScope;
  readonly memoryScope: MemoryPartitionScope;
  readonly profileId: string;
  readonly partition: string;
  /**
   * Explicit scope. Optional when `packages` supplies the enabled set; a
   * provided value must be a subset of the enabled namespaces.
   */
  readonly allowedNamespaces?: readonly string[];
  /** Enabled-package activation recheck (F2-T4). */
  readonly packages?: PackageActivationPort;
  /** Read-only observer of normalized adapter signals (reflex/host). */
  readonly onSignal?: (signal: GameSignal) => void;
  /**
   * Trusted deployment-level knowledge domains (shared general knowledge).
   * They widen the domain universe but never the Skill namespace scope.
   */
  readonly deploymentKnowledgeDomains?: readonly string[];
  readonly grants: readonly SessionGrantConfig[];
  readonly primaryGrantRef: string;
  readonly knowledgeDomains?: readonly string[];
  readonly model: ModelProvider;
  /**
   * Optional separate ModelProvider for isolated subagent tools (such as
   * `blueprint__design`) so main-loop decorators like Action Thought never
   * observe subagent JSON/text outputs. Defaults to `model`.
   */
  readonly blueprintModel?: ModelProvider;
  /** Overrides the architect's default high reasoning effort or the deliberate profile's explicit disablement. */
  readonly blueprintReasoning?: ReasoningRequest;
  /** Receives a persisted terminal job and its blueprint on success. Shutdown suppresses delivery. */
  readonly onBlueprintDesignCompleted?: (record: BlueprintDesignJobRecord, blueprint?: SpatialBlueprintRecord) => void;
  /** Optional durable job store for the asynchronous `skill__author` subagent. */
  readonly skillAuthorStore?: SkillAuthorJobStore;
  /** Optional stable persistence scope key (e.g. sessionKey) for `skill__author`. */
  readonly skillAuthorScopeKey?: string;
  /** Optional live observer notified when a `skill__author` job changes state. */
  readonly onSkillAuthorUpdated?: (record: SkillAuthorJobRecord) => void;
  /** Optional hook notified when a `skill__author` job reaches a terminal state. */
  readonly onSkillAuthorCompleted?: (record: SkillAuthorJobRecord) => void;
  /** When false, disables derived-skill authoring, management tools, and derived-skill tail indexing. Defaults to true. */
  readonly skillDerivationEnabled?: boolean;
  /** Optional read-only snapshot of recent `reflex__design` jobs for the volatile context tail. */
  readonly readReflexDesignJobs?: (sessionId: string) => readonly ReflexDesignJobRecord[];
  /** True while this session is inside an action-paused `macro_retrospective` turn. */
  readonly isMacroRetrospectiveActive?: () => boolean;
  readonly prompts: ContextPromptSource;
  readonly profiles: ReasoningProfiles;
  readonly spatial?: CognitionSpatialOptions;
  readonly cognitiveStates?: ReadonlyMap<string, unknown>;
  /**
   * Start of the most recent offline interval for this Session, resolved per
   * world read. Facts observed before it are stale until re-observed.
   */
  readonly offlineSince?: OfflineSinceResolver;
  /**
   * Bounded wait for a short Skill execution's terminal state. Omitted keeps
   * the immediate P6 handoff.
   */
  readonly shortActionWaitMs?: number;
  /**
   * Consecutive idle `agent_wakeup` runs without mutating action before
   * escalating the next wakeup to `deliberate`. 0 disables consecutive-count
   * escalation; omitted preserves 2.
   */
  readonly idleWakeupEscalateConsecutive?: number;
  /**
   * Cumulative idle sleep seconds inside the rolling 15-minute window before
   * escalating the next `agent_wakeup` to `deliberate`. 0 disables rolling
   * window escalation; omitted preserves 180 s.
   */
  readonly idleWakeupEscalateWindowSeconds?: number;
  /**
   * Default `onError` policy for `skill__sequence` when the Agent omits
   * `onError`. Defaults to `"stop"`.
   */
  readonly defaultSequenceOnError?: SequenceErrorPolicy;
  /** Optional inspection/cancel hooks for an in-flight staged continuation or standing reflex. */
  readonly getActiveContinuation?: () => {
    readonly executionId: string;
    readonly skillLabel: string;
    readonly kind?: "continuation" | "standing_order";
  } | null;
  /**
   * Optional composition hook that keeps non-urgent event wakeups queued while
   * a scheduled strategic turn (such as a pending macro retrospective) is ready
   * to run. High and critical events never defer.
   */
  readonly shouldDeferNonUrgentWakeup?: () => boolean | Promise<boolean>;
  /** Optional read-only inspection of any currently running P6 execution. */
  readonly getActiveExecution?: () =>
    | Promise<{ readonly executionId: string; readonly label?: string } | null>
    | { readonly executionId: string; readonly label?: string }
    | null;
  readonly cancelActiveContinuation?: (
    executionId: string,
    reason: string
  ) => Promise<boolean>;
  readonly accessPolicy?: ToolAccessPolicy;
  /**
   * Composition-owned tools registered before the runtime starts (for
   * example the Agent's wakeup scheduler). They never bypass the access
   * policy and are disclosed like any other tool.
   */
  readonly additionalTools?: readonly RegisteredTool[];
  /** Extra resident tool names merged into the default progressive view. */
  readonly additionalResidentToolNames?: readonly string[];
  /** Extra on-demand tool packages merged into the default progressive view. */
  readonly additionalToolPackages?: readonly ToolPackageInput[];
  /** Extra package ids preloaded into the initial progressive view. */
  readonly additionalPreloadedPackageIds?: readonly string[];
  /** Extra composition-owned P5 sources appended to the adapter source. */
  readonly additionalSources?: (
    context: MindRuntimeSessionEventContext
  ) => readonly MindRuntimeSessionEventSource[];
  /**
   * Optional per-Model-Call external ambient signals provider. Must return
   * `kind: "external"` ContextSignals (deliver-once); never wakes a Run.
   */
  readonly readExternalSignals?: () => readonly ContextSignal[];
  /**
   * Drains composition-buffered one-shot Session signals (e.g. passive learning
   * opportunities, goal-progress facts, continuation outcomes) onto the first
   * Model Call of a P5 event-wakeup Run so event-driven gameplay receives the
   * same signals as Driver-scheduled Runs.
   */
  readonly drainWakeupSignals?: (
    reasoningMode?: ReasoningMode
  ) => readonly ContextSignal[];
  /**
   * Optional async hook run after a P5 wakeup Run finishes so passive learning
   * signals are flushed before the next event-driven wakeup Run begins.
   */
  readonly onWakeupRunCompleted?: (runId: string) => void | Promise<void>;
  /**
   * When true, exposes the optional `thought` parameter in `skill__execute`
   * and `skill__sequence` JSON schemas. Defaults to false for zero schema cost.
   */
  readonly includeThoughtArgument?: boolean;
  /** Optional character limit advertised in the `thought` tool schema; defaults to 50. */
  readonly thoughtMaxChars?: number;
  /**
   * Optional operator-debug Skill invocation and failure-rate metrics recorder.
   * Off unless `spec.debug.skillMetrics === true`; never alters prompts,
   * tool schemas, or execution outcomes.
   */
  readonly skillMetrics?: SkillMetricsRecorder;
  /** Optional per-Session wakeup rate limit; defaults to 30 wakeups per 60s. */
  readonly wakeupRateLimit?: WakeupRateLimitOptions;
  readonly toolPackages?: MindRuntimeToolPackageOptions;
  readonly readAffectState?: () => AffectCognitionState | undefined;
  readonly readObservedExpenditureBaseline?: () => ObservedExpenditureBaseline | undefined;
  /** Offline and paused intervals excluded from standing-order TTL calculations. */
  readonly readUnobservedIntervals?: () => readonly OfflineTimeInterval[] | undefined;
  /** Called with scheduled idle-wait delta in ms (positive on schedule, negative on early-replace clamp). */
  readonly onIdleWaitRecorded?: (deltaMs: number, at: number) => void;
  readonly onExecutionOutcome?: (outcome: {
    skillId: string;
    status: string;
    repetitionDetected: boolean;
    displacementM?: number;
    at: number;
  }) => void;
  /** Adapter-observed self spaces for this session's anchor catalog. */
  readonly onObservedSpace?: (space: string) => void;
  readonly readVisitedSpatialCells?: (spaceId?: string) => ReadonlyArray<readonly number[]>;
  readonly contextState?: MindRuntimeContextStateOptions;
  readonly reasoning?: MindRuntimeReasoningOptions;
  readonly lease?: MindRuntimeLeaseOptions;
  readonly resumeBudget?: ResumeBudget;
  readonly session:
    | SessionRuntimeSessionInput
    | SessionRuntimeRestoreInput;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
}

function createObserver(): {
  observer: SessionObserver;
  hooks: ReturnType<typeof createHookManager>;
  push(event: SessionObserverEvent): void;
  dispose(): Promise<void>;
} {
  const history: SessionObserverEvent[] = [];
  const listeners = new Set<(event: SessionObserverEvent) => void>();
  const hooks = createHookManager({
    maxQueuedEvents: 256,
    maxHandlers: 4,
  });
  let nextSequence = 0;
  const push = (event: SessionObserverEvent): void => {
    const sequenced =
      event.sequence === undefined
        ? { ...event, sequence: nextSequence + 1 }
        : event;
    nextSequence = Math.max(nextSequence, sequenced.sequence ?? nextSequence);
    history.push(sequenced);
    if (history.length > 512) {
      history.shift();
    }
    for (const listener of listeners) {
      listener(sequenced);
    }
  };
  hooks.register({
    id: "composition-observer",
    events: HOOK_EVENT_NAMES,
    timeoutMs: 1_000,
    handle: async (event) => {
      push({
        kind: event.event,
        at: event.occurredAt,
        payload: event.payload,
        eventId: event.eventId,
        scope: event.scope,
        ...(event.runId === undefined ? {} : { runId: event.runId }),
        ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
        ...(event.operationId === undefined
          ? {}
          : { operationId: event.operationId }),
      });
    },
  });
  return {
    hooks,
    push,
    observer: {
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      history() {
        return [...history];
      },
    },
    dispose: async () => {
      listeners.clear();
      await hooks.dispose();
    },
  };
}

const PURE_METACOGNITIVE_TOOL_NAMES = new Set<string>([
  CONTEXT_STATE_TOOL_NAMES.workspace,
  CONTEXT_STATE_TOOL_NAMES.agenda,
  CONTEXT_STATE_TOOL_NAMES.read,
  MEMORY_TOOL_NAMES.record,
  MEMORY_TOOL_NAMES.retire,
  "resource__query",
  "resource__read",
]);

const REPETITION_WINDOW_SIZE = 12;
const REPETITION_MIN_SAMPLES = 6;
const BOUNDED_BUDGET_STOP_REASONS = new Set([
  "edit_budget_exhausted",
  "budget_exhausted",
  "maxSegments",
  "maxActions",
  "maxWallTimeMs",
  "time_limit",
  "maxFrontierProbes",
  "maxSearchRuns",
  "maxSearchNodes",
  "maxSearchEdges",
  "maxSections",
  "maxVerifications",
]);
const AMBIGUOUS_SKILL_KEY = Symbol("ambiguous_skill_key");
const MAX_TRACKED_EXECUTIONS = 64;
const MAX_RECENT_SUBSTANTIVE_RUNS = 3;
const RUN_HANDOFF_NOTE_CHARS = 140;
const RUN_HANDOFF_SIGNAL_CHARS = 550;
// Keep terminal summary enrichment inside the execution tool (2000) and
// notice bridge (2000, minus headline and result hint) inline budgets.
const TERMINAL_SUMMARY_CHARS = 1_600;

function skillRefIdentityKey(ref: SkillRef): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`;
}

/**
 * Builds an O(1) lookup for unambiguous active installed Skills so readable
 * skill identifiers (e.g. `move.descend`, `namespace/move.descend`) continue
 * resolving after a runtime restart without pre-loading every skill into the
 * bounded `session.active-skill-handles` context signal. Opaque handles
 * (`sk_...`, `doc_...`, `cur_...`) remain strictly Session-local.
 */
export function buildInstalledSkillResolver(
  refs: readonly SkillRef[],
  versionedOnlyRefs: readonly SkillRef[] = [],
  historicalActiveRefs: readonly SkillRef[] = []
): (identifier: string) => SkillRef | undefined {
  const index = new Map<string, SkillRef | typeof AMBIGUOUS_SKILL_KEY>();
  const register = (key: string, ref: SkillRef): void => {
    if (key.length === 0) return;
    const existing = index.get(key);
    if (existing === undefined) {
      index.set(key, ref);
      return;
    }
    if (
      existing !== AMBIGUOUS_SKILL_KEY &&
      skillRefIdentityKey(existing) !== skillRefIdentityKey(ref)
    ) {
      index.set(key, AMBIGUOUS_SKILL_KEY);
    }
  };
  for (const ref of refs) {
    register(`${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`, ref);
    register(`${ref.namespace}/${ref.skillId}@${ref.version}`, ref);
    register(`${ref.skillId}@${ref.version}`, ref);
    register(`${ref.namespace}/${ref.skillId}`, ref);
    register(ref.skillId, ref);
  }
  for (const ref of versionedOnlyRefs) {
    register(`${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`, ref);
  }
  for (const ref of historicalActiveRefs) {
    register(`${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`, ref);
    register(`${ref.namespace}/${ref.skillId}@${ref.version}`, ref);
    register(`${ref.skillId}@${ref.version}`, ref);
  }
  return (identifier: string): SkillRef | undefined => {
    if (
      identifier.length === 0 ||
      isSkillHandle(identifier) ||
      isDocumentHandle(identifier) ||
      isCursorHandle(identifier)
    ) {
      return undefined;
    }
    const entry = index.get(identifier);
    return entry === undefined || entry === AMBIGUOUS_SKILL_KEY
      ? undefined
      : { ...entry };
  };
}

function formatGenericPoint(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.x === "number" &&
    Number.isFinite(record.x) &&
    typeof record.y === "number" &&
    Number.isFinite(record.y) &&
    typeof record.z === "number" &&
    Number.isFinite(record.z)
  ) {
    return `(${Math.floor(record.x)},${Math.floor(record.y)},${Math.floor(record.z)})`;
  }
  return undefined;
}

function extractGenericTargetKey(inputs: unknown): string | undefined {
  if (typeof inputs !== "object" || inputs === null) return undefined;
  const record = inputs as Record<string, unknown>;
  const direct =
    formatGenericPoint(record.position) ??
    formatGenericPoint(record.target) ??
    formatGenericPoint(record.destination);
  if (direct !== undefined) return direct;
  if (typeof record.target === "object" && record.target !== null) {
    const nested = formatGenericPoint(
      (record.target as Record<string, unknown>).position
    );
    if (nested !== undefined) return nested;
  }
  if (typeof record.target === "string" && record.target.length > 0) {
    return record.target.slice(0, 32);
  }
  if (typeof record.id === "string" && record.id.length > 0) {
    return record.id.slice(0, 32);
  }
  return undefined;
}

function extractFailureReasonCode(summary: string): string {
  const detail = summary.replace(/^Skill execution \S* failed:\s*/, "").trimStart();
  const prefix = /^([a-z][\w.-]{1,39}?)(?:\s*:|\.(?=\s|$)|$)/.exec(detail)?.[1];
  // L4 uses operation_failed when the adapter supplies only a diagnostic summary.
  if (prefix !== undefined && prefix !== "operation_failed") {
    return prefix;
  }
  const stop = /\bstop=([a-z][\w.-]{0,38}\w)\b/.exec(detail)?.[1];
  return stop ?? prefix ?? "failed";
}

const TRAILING_OBSERVATION_EPOCH_RE = /:\d{10,}$/;

/**
 * Strips trailing epoch-millisecond suffixes (`:<10+ digits>`) from adapter
 * run-observation IDs when the stripped base ID is unique within the current
 * batch, keeping `<runtime_context>` slot IDs stable across calls instead of
 * churning timestamped tombstones.
 */
export function normalizeRunObservationIds<T extends { readonly id: string }>(
  observations: readonly T[]
): readonly T[] {
  const slotCounts = new Map<string, number>();
  let hasStrippable = false;
  for (const observation of observations) {
    const baseId = observation.id.replace(TRAILING_OBSERVATION_EPOCH_RE, "");
    const targetId = baseId.length > 0 ? baseId : observation.id;
    if (targetId !== observation.id) {
      hasStrippable = true;
    }
    slotCounts.set(targetId, (slotCounts.get(targetId) ?? 0) + 1);
  }
  if (!hasStrippable) {
    return observations;
  }
  return observations.map((observation) => {
    const baseId = observation.id.replace(TRAILING_OBSERVATION_EPOCH_RE, "");
    return baseId !== observation.id &&
      baseId.length > 0 &&
      slotCounts.get(baseId) === 1
      ? { ...observation, id: baseId }
      : observation;
  });
}

function describeTriggerForHandoff(trigger: {
  readonly type: string;
  readonly reason?: unknown;
  readonly event?: unknown;
  readonly externalExecutionId?: unknown;
}): string {
  switch (trigger.type) {
    case "scheduled":
      return typeof trigger.reason === "string" && trigger.reason.length > 0
        ? `scheduled:${trigger.reason}`
        : "scheduled";
    case "game_event":
      return typeof trigger.event === "string" && trigger.event.length > 0
        ? `game_event:${trigger.event}`
        : "game_event";
    case "execution_completed":
    case "execution_failed":
      return typeof trigger.externalExecutionId === "string" &&
        trigger.externalExecutionId.length > 0
        ? `${trigger.type}:${trigger.externalExecutionId}`
        : trigger.type;
    default:
      return trigger.type;
  }
}

function truncateHandoffText(text: string, maxChars: number): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

function formatMaterialCell(cell: FacilityApronMaterialCell): string {
  return `${cell.material ? `${cell.material}@` : ""}(${cell.x},${cell.y},${cell.z})`;
}

function formatFacilityApronDetails(report: FacilityApronReport, compact = false): string {
  const { pitCount, pillarCount, floatingRemnantCount, priorityPatch } = report;
  const samples = compact ? 1 : 3;
  const sampleIntro = compact ? " " : " at e.g. ";
  const details: string[] = [];
  if (pitCount > 0) {
    if (priorityPatch === undefined) {
      details.push(`${pitCount} pit cols${sampleIntro}${report.pitSampleCoords.slice(0, samples).map(formatMaterialCell).join(", ")}`);
    } else {
      const { min, max } = priorityPatch.bounds;
      const patchColumns = compact ? "" : `${priorityPatch.pitColumns} cols / `;
      details.push(`${pitCount} pit cols (nearest patch siteBounds=${formatMaterialCell(min)}..${formatMaterialCell(max)}, ` +
        `rim y=${priorityPatch.rimY}, ${patchColumns}~${priorityPatch.fillCellsEstimate} backfill cells)`);
    }
  }
  if (pillarCount > 0) {
    details.push(`${pillarCount} 1x1 pillar col${pillarCount === 1 ? "" : "s"}${sampleIntro}` +
      report.pillarSampleCoords.slice(0, samples).map(formatMaterialCell).join(", "));
  }
  if (floatingRemnantCount > 0) {
    details.push(`${floatingRemnantCount} floating remnant${floatingRemnantCount === 1 ? "" : "s"}${sampleIntro}` +
      report.floatingSampleCoords.slice(0, samples).map(formatMaterialCell).join(", "));
  }
  return details.join(", ");
}

const BLUEPRINT_OBSERVATION_MAX_AGE_MS = 300_000;

function parseCarriedInventory(raw: unknown) {
  let inventory: Parameters<typeof parseAssetCounts>[0];
  if (typeof raw === "string" || Array.isArray(raw)) {
    inventory = raw;
  } else {
    if (raw === null || typeof raw !== "object") return undefined;
    const fields = raw as Readonly<Record<string, unknown>>;
    if (fields.stale === true || fields.fromPriorSession === true) return undefined;
    inventory = fields;
  }
  return parseAssetCounts(inventory, "complete") ?? parseAssetCounts(inventory);
}

function resolveCarriedPlantables(
  report: BlueprintCultivationReport,
  carried?: ReadonlyMap<string, number>,
): readonly { readonly item: string; readonly count: number }[] {
  if (report.bareCount === 0 || report.plantableItems.length === 0 || carried === undefined) return [];
  return report.plantableItems
    .map((item) => ({ item, count: carried.get(item) ?? 0 }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);
}

function formatBlueprintCultivationDetails(
  report: BlueprintCultivationReport,
  compact = false,
  carriedCounts?: ReadonlyMap<string, number>,
): string {
  const {
    observedSubstrateCount, substrateTotal, bareCount, bareSampleCoords, reachableBareCount,
    matureCount, matureByCrop, growingCount, unverifiedStageCount, minorMissingCount, minorMissingCells,
    minorObstructedCount, minorObstructedCells = [],
  } = report;
  const defects = [
    ...(minorMissingCount ? [`minor missing solid cells ${minorMissingCount} at ` +
      (compact ? minorMissingCells.slice(0, 1) : minorMissingCells).map((cell) => `${cell.expect}@${formatMaterialCell(cell)}`).join(", ")] : []),
    ...(minorObstructedCount ? [`minor blocked clearance cells ${minorObstructedCount} at ` +
      (compact ? minorObstructedCells.slice(0, 1) : minorObstructedCells).map((cell) => `${cell.actual}@${formatMaterialCell(cell)}`).join(", ")] : []),
  ].join(", ");
  if (substrateTotal === 0) return defects;
  const bareSamples = (compact ? bareSampleCoords.slice(0, 2) : bareSampleCoords).map(formatMaterialCell).join(", ");
  const reach = `${reachableBareCount} within reach${bareCount > 32 ? " among sampled cells" : ""}`;
  const substrateNote = report.bareSubstrateLabel === undefined ? "" : `${report.bareSubstrateLabel}; `;
  const bare = bareSamples.length === 0
    ? report.bareSubstrateLabel === undefined ? `bare ${bareCount}` : `bare ${bareCount} (${report.bareSubstrateLabel})`
    : `bare ${bareCount} (${substrateNote}${reach}; ${bareSamples})`;
  const crops = compact ? "" : Object.entries(matureByCrop).map(([crop, count]) => `${crop} x${count}`).join(", ");
  const mature = crops.length === 0 ? `mature ${matureCount}` : `mature ${matureCount} (${crops})`;
  const growing = bareCount > 0 && growingCount === 0 && unverifiedStageCount === 0
    ? "growing 0 (no crops regenerating)"
    : `growing ${growingCount}`;
  const plantables = resolveCarriedPlantables(report, carriedCounts);
  const stock = plantables.length === 0 ? "" :
    `, carried plantables: ${plantables.map(({ item, count }) => `${item} x${count}`).join(", ")}`;
  const defectClause = defects ? `, ${defects}` : "";
  return compact
    ? `${bare}${defectClause}, tilled ${observedSubstrateCount}/${substrateTotal}, ${mature}, ${growing}, unverified ${unverifiedStageCount}${stock}`
    : `tilled ${observedSubstrateCount}/${substrateTotal}, ${bare}, ${mature}, ${growing}, unverified ${unverifiedStageCount}${defectClause}${stock}`;
}

function normalizeHandoffNote(content: string | undefined): string | undefined {
  const note = content?.replace(/\s+/g, " ").trim();
  return note ? truncateHandoffText(note, RUN_HANDOFF_NOTE_CHARS) : undefined;
}

const isChatSendSkillId = (skillId: string): boolean =>
  /^(?:.*[./_-])?chat[._-]send(?:@.*)?$/i.test(skillId);

const PEER_CHAT_SECTION_MARKER = "Heard in public chat:\n";
const PEER_CHAT_HEADER_RE =
  /^\[In-game peer chat \| senders=\d+ \| messages=\d+\]/;
const PEER_CHAT_SENDER_RE = /^-\s+(?:\[[^\]]+\]\s+)?([^:]+):/;
const MAX_RUN_PEER_CHAT_LINES = 8;

function mergePeerChatSignal(
  previous: ContextSignal,
  incoming: ContextSignal
): ContextSignal {
  const prevMarkerIdx = previous.summary.indexOf(PEER_CHAT_SECTION_MARKER);
  const nextMarkerIdx = incoming.summary.indexOf(PEER_CHAT_SECTION_MARKER);
  if (prevMarkerIdx === -1 || nextMarkerIdx === -1) {
    return incoming;
  }
  const prevLines = previous.summary
    .slice(prevMarkerIdx + PEER_CHAT_SECTION_MARKER.length)
    .split("\n")
    .filter((line) => line.length > 0);
  const nextLines = incoming.summary
    .slice(nextMarkerIdx + PEER_CHAT_SECTION_MARKER.length)
    .split("\n")
    .filter((line) => line.length > 0);
  const combinedLines = [...prevLines, ...nextLines].slice(
    -MAX_RUN_PEER_CHAT_LINES
  );
  const senders = new Set(
    combinedLines
      .map((line) => PEER_CHAT_SENDER_RE.exec(line)?.[1]?.trim())
      .filter(
        (sender): sender is string =>
          typeof sender === "string" && sender.length > 0
      )
  );
  const headerAndGuidance = incoming.summary
    .slice(0, nextMarkerIdx + PEER_CHAT_SECTION_MARKER.length)
    .replace(
      PEER_CHAT_HEADER_RE,
      `[In-game peer chat | senders=${senders.size} | messages=${combinedLines.length}]`
    );
  return {
    ...incoming,
    summary: `${headerAndGuidance}${combinedLines.join("\n")}`,
  };
}

const PARTIAL_PROGRESS_DISPLACEMENT_M = 16;
const MAX_SEQUENCE_SIGNATURE_STEPS = 4;

/**
 * Derives a stable, argument-independent Skill identifier for repetition
 * tracking, affect streaks, and handoff summaries. For one-shot
 * `ludens.sequence` plans (whose `root.skillId` is a per-argument hash
 * `seq-<hex>`), summarizes the ordered step `skillId`s instead so repeated
 * invocations of the same step pattern collapse under one key.
 */
export function sequenceStepSignature(
  description: FixedExecutionDescription
): string {
  if (description.root.namespace !== "ludens.sequence") {
    return description.root.skillId;
  }
  const stepIds: string[] = [];
  const rootNode = description.nodes.find(
    (node) =>
      node.kind === "derived" &&
      node.ref.namespace === "ludens.sequence" &&
      node.ref.skillId === description.root.skillId
  );
  if (rootNode?.kind === "derived" && "ir" in rootNode.derived) {
    const collect = (irNode: typeof rootNode.derived.ir.root): void => {
      switch (irNode.type) {
        case "call":
          stepIds.push(irNode.target.skillId);
          return;
        case "sequence":
          for (const step of irNode.steps) collect(step);
          return;
        case "if":
          collect(irNode.then);
          if (irNode.else !== undefined) collect(irNode.else);
          if (irNode.unknown !== undefined) collect(irNode.unknown);
          return;
        case "foreach":
        case "repeat":
          collect(irNode.body);
          return;
      }
    };
    collect(rootNode.derived.ir.root);
  }
  if (stepIds.length === 0) {
    for (const node of description.nodes) {
      if (node.ref.namespace !== "ludens.sequence") {
        stepIds.push(node.ref.skillId);
      }
    }
  }
  if (stepIds.length === 0) {
    return description.root.skillId;
  }
  const head = stepIds.slice(0, MAX_SEQUENCE_SIGNATURE_STEPS).join("+");
  return stepIds.length > MAX_SEQUENCE_SIGNATURE_STEPS
    ? `seq(${head},+${stepIds.length - MAX_SEQUENCE_SIGNATURE_STEPS})`
    : `seq(${head})`;
}

export interface ExecutionRepetitionSample {
  readonly skillId: string;
  readonly targetKey?: string;
  readonly status: string;
  readonly reason?: string;
  readonly partialProgress?: boolean;
  readonly at: number;
}

function isHardFailureSample(entry: ExecutionRepetitionSample): boolean {
  if (entry.partialProgress === true) return false;
  if (entry.status !== "failed") return entry.status === "unknown";
  return entry.reason === undefined || !BOUNDED_BUDGET_STOP_REASONS.has(entry.reason);
}

export interface SpatialDwellSample extends ExecutionRepetitionSample {
  readonly spaceId?: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly readOnly: boolean;
  readonly status: "completed" | "failed" | "cancelled" | "unknown";
  readonly insideActiveBlueprint?: boolean;
}

const SPATIAL_DWELL_MAX_AGE_MS = 10 * 60_000;
const SPATIAL_DWELL_MIN_SAMPLES = 5;
const SPATIAL_DWELL_MAX_SPAN = 8;
const SPATIAL_DWELL_ANCHOR_RADIUS = 14;
const SPATIAL_DWELL_MAX_SITE_SPAN = 10;

/** Reports execution evidence in a local cluster. Caller supplies observations and time. */
export function createSpatialDwellTracker(
  windowSize = 12,
  options?: { readonly blueprintsEnabled?: boolean }
): {
  record(sample: SpatialDwellSample): void;
  evaluate(now: number, nearbyAnchors?: readonly ExtractedWorkspaceAnchorLocation[]):
    { readonly signal: ContextSignal; readonly localAccessFrictionFact: string } | undefined;
} {
  const blueprintsEnabled = options?.blueprintsEnabled !== false;
  const samples: SpatialDwellSample[] = [];
  return {
    record(sample) {
      samples.push(sample);
      if (samples.length > windowSize) samples.shift();
    },
    evaluate(now, nearbyAnchors = []) {
      const recent = samples.filter(sample => now - sample.at <= SPATIAL_DWELL_MAX_AGE_MS);
      const latest = recent.at(-1);
      if (!latest || (blueprintsEnabled && latest.insideActiveBlueprint)) return undefined;
      const { x, y, z } = latest.position;
      let minX = x, maxX = x, minY = y, maxY = y, minZ = z, maxZ = z;
      let start = recent.length - 1;
      while (start > 0) {
        const previous = recent[start - 1]!;
        if (previous.spaceId !== latest.spaceId || (blueprintsEnabled && previous.insideActiveBlueprint)) break;
        const point = previous.position;
        const lowX = Math.min(minX, point.x), highX = Math.max(maxX, point.x);
        const lowZ = Math.min(minZ, point.z), highZ = Math.max(maxZ, point.z);
        if (Math.max(highX - lowX, highZ - lowZ) > SPATIAL_DWELL_MAX_SPAN) break;
        minX = lowX;
        maxX = highX;
        minZ = lowZ;
        maxZ = highZ;
        minY = Math.min(minY, point.y);
        maxY = Math.max(maxY, point.y);
        start -= 1;
      }
      const cluster = recent.slice(start);
      if (cluster.length < SPATIAL_DWELL_MIN_SAMPLES) return undefined;
      const hardFailures = cluster.filter(isHardFailureSample).length;
      const readOnlyProbes = cluster.filter(sample => sample.readOnly).length;
      const mutatingCompleted = cluster.filter(sample => !sample.readOnly && sample.status === "completed").length;
      if (hardFailures < 2 && !(readOnlyProbes >= 3 && hardFailures >= 1) &&
          !(readOnlyProbes >= 4 && mutatingCompleted === 0)) return undefined;

      let anchor: ExtractedWorkspaceAnchorLocation | undefined;
      let anchorDistance = Infinity;
      for (const candidate of nearbyAnchors) {
        const distance = Math.hypot(candidate.coord[0] - x, candidate.coord[2] - z);
        if (distance <= SPATIAL_DWELL_ANCHOR_RADIUS && distance < anchorDistance) {
          anchor = candidate;
          anchorDistance = distance;
        }
      }
      const included = anchorDistance <= SPATIAL_DWELL_MAX_SPAN ? anchor?.coord : undefined;
      const siteAxis = (min: number, max: number, actor: number, target = actor) => {
        const low = Math.floor(Math.min(min, target));
        const high = Math.ceil(Math.max(max, target));
        const span = SPATIAL_DWELL_MAX_SITE_SPAN;
        if (high - low + 2 <= span) return [low - 1, high + 1] as const;
        // Keep the entire integer box when it fits, otherwise keep the actor and anchor.
        const first = high - low <= span ? low : Math.floor(Math.min(actor, target));
        const last = high - low <= span ? high : Math.ceil(Math.max(actor, target));
        const preferred = Math.floor((actor + target) / 2) - span / 2;
        const lower = Math.max(low - 1, last - span);
        const upper = Math.min(high + 1 - span, first);
        const clipped = Math.min(upper, Math.max(lower, preferred));
        return [clipped, clipped + span] as const;
      };
      const [siteMinX, siteMaxX] = siteAxis(minX, maxX, x, included?.[0]);
      const [siteMinZ, siteMaxZ] = siteAxis(minZ, maxZ, z, included?.[2]);
      const siteMinY = Math.floor(Math.min(minY, included?.[1] ?? minY)) - 2;
      const siteMaxY = Math.ceil(Math.max(maxY, included?.[1] ?? maxY)) + 3;
      const span = Math.ceil(Math.max(maxX - minX, maxZ - minZ));
      const evidence = `${cluster.length} samples, horizontal span ≤${span}m, y=${minY}..${maxY}, ${hardFailures} hard failure${hardFailures === 1 ? "" : "s"}, ${readOnlyProbes} read-only probe${readOnlyProbes === 1 ? "" : "s"}`;
      const siteBounds = `siteBounds=(${siteMinX},${siteMinY},${siteMinZ})..(${siteMaxX},${siteMaxY},${siteMaxZ})`;
      let nearby = "";
      if (anchor) {
        const dy = Math.round(anchor.coord[1] - y);
        const name = truncateHandoffText(`${anchor.id} ${anchor.label}`.replace(/\s+/g, " "), 60);
        nearby = `; nearby anchor [${name} @(${anchor.coord.join(",")}), Δy=${dy > 0 ? "+" : ""}${dy}]`;
      }
      const elevationNote =
        blueprintsEnabled &&
        (maxY - minY >= 2 || (anchor !== undefined && Math.abs(Math.round(anchor.coord[1] - y)) >= 2))
          ? " Single-column vertical stacking lifts one stance in place but leaves a pillar in the path. Reusable routes can use stepped 1-cell treads with clear overhead headroom."
          : "";
      const siteBoundsClause = blueprintsEnabled ? `; ${siteBounds}` : "";
      const blueprintOption = blueprintsEnabled
        ? "blueprint__design for access, "
        : "";
      return {
        signal: {
          id: "session:spatial-dwell",
          kind: "observation",
          source: "spatial_dwell",
          createdAt: latest.at,
          summary: `Local dwell: ${evidence}${nearby}${siteBoundsClause}. Optional if local terrain/access is the bottleneck: ${blueprintOption}setDetour, context__agenda, or another route/method.${elevationNote}`,
        },
        localAccessFrictionFact: truncateHandoffText(`Local access friction fact: ${evidence}${nearby}${siteBoundsClause}.`, 300),
      };
    },
  };
}

/**
 * Returns true when any persisted blueprint is still active (planned, in_progress,
 * paused, or legacy records without an explicit status, which default to planned)
 * or when a background blueprint design job is currently running.
 */
export function hasActiveSpatialBlueprintWork(
  blueprints: ReadonlyArray<{ readonly status?: string }>,
  designJobs: ReadonlyArray<{ readonly status: string }>
): boolean {
  return (
    blueprints.some((bp) => {
      const status = bp.status ?? "planned";
      return (
        status === "planned" ||
        status === "in_progress" ||
        status === "paused"
      );
    }) || designJobs.some((job) => job.status === "running")
  );
}

/**
 * Game-agnostic sliding-window tracker that surfaces factual repetition and
 * failure-burst counts into `<runtime_context>` when recent executions
 * oscillate or repeatedly fail. When adapter-declared placement geometry
 * failure reasons are injected and triggered with no active blueprint, it may
 * append an optional, non-binding blueprint capability note. Never chooses
 * goals, targets, or strategies.
 */
export function createExecutionRepetitionTracker(
  windowSize = REPETITION_WINDOW_SIZE,
  config?: {
    readonly placementGeometryFailureReasons?: ReadonlySet<string>;
  }
): {
  record(sample: ExecutionRepetitionSample): void;
  signal(
    now: number,
    options?: {
      readonly blueprintToolsAvailable?: boolean;
      readonly hasActiveBlueprint?: boolean;
    }
  ): ContextSignal | undefined;
} {
  const samples: ExecutionRepetitionSample[] = [];
  const placementReasons = config?.placementGeometryFailureReasons;
  return {
    record(sample) {
      samples.push(sample);
      if (samples.length > windowSize) {
        samples.shift();
      }
    },
    signal(now, options) {
      const recentFailures = samples.slice(-10).filter(isHardFailureSample);
      const placementGeometryFailures =
        placementReasons === undefined || placementReasons.size === 0
          ? 0
          : recentFailures.filter(
              (entry) =>
                entry.reason !== undefined && placementReasons.has(entry.reason)
            ).length;
      if (samples.length < REPETITION_MIN_SAMPLES && placementGeometryFailures < 3) {
        return undefined;
      }
      const failurePairs = new Map<string, number>();
      for (const entry of recentFailures) {
        const key = `${entry.skillId}:${entry.reason ?? entry.status}`;
        failurePairs.set(key, (failurePairs.get(key) ?? 0) + 1);
      }
      const targetCounts = new Map<string, number>();
      const skillCounts = new Map<string, number>();
      let totalFailures = 0;
      for (const entry of samples) {
        if (isHardFailureSample(entry)) {
          totalFailures += 1;
        }
        skillCounts.set(entry.skillId, (skillCounts.get(entry.skillId) ?? 0) + 1);
        if (entry.targetKey !== undefined) {
          const tk = `${entry.skillId}@${entry.targetKey}`;
          targetCounts.set(tk, (targetCounts.get(tk) ?? 0) + 1);
        }
      }
      const maxSameFailure = Math.max(0, ...failurePairs.values());
      const maxSameTarget = Math.max(0, ...targetCounts.values());
      const topTwoSkillCount = [...skillCounts.values()]
        .sort((a, b) => b - a)
        .slice(0, 2)
        .reduce((sum, n) => sum + n, 0);
      const lowDiversityLoop =
        samples.length >= windowSize &&
        topTwoSkillCount >= windowSize - 2 &&
        (totalFailures >= 5 || (totalFailures >= 3 && maxSameTarget >= 2));
      if (
        maxSameFailure < 3 &&
        recentFailures.length < 5 &&
        maxSameTarget < 3 &&
        !lowDiversityLoop &&
        placementGeometryFailures < 3
      ) {
        return undefined;
      }
      const topFailures = [...failurePairs.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([label, count]) => `${label} x${count}`);
      const topTargets = [...targetCounts.entries()]
        .filter(([, count]) => count >= 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([label, count]) => `${label} x${count}`);
      const topSkills = [...skillCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([label, count]) => `${label} x${count}`);
      const parts = [
        `Repetition facts (last ${samples.length} skill executions): ${totalFailures}/${samples.length} failed`,
      ];
      if (topFailures.length > 0) {
        parts[0] = `${parts[0]} (${topFailures.join(", ")})`;
      }
      if (topTargets.length > 0) {
        parts.push(`repeated targets: ${topTargets.join(", ")}`);
      }
      parts.push(`actions: ${topSkills.join(", ")}`);
      const blueprintNote =
        placementGeometryFailures >= 3 &&
        options?.blueprintToolsAvailable === true &&
        options?.hasActiveBlueprint === false
          ? ' Repeated placement geometry failures observed with no active spatial blueprint; for any multi-cell layout (structure, plot, enclosure, stair, or grading), lightweight blueprint__design (runs in background, reconciles existing cells in siteBounds) + blueprint__plan(operation:"next_batch") computes reachable steps, visible {support, face}, and vantages.'
          : "";
      return {
        id: "session.repetition-facts",
        kind: "observation",
        source: "runtime",
        summary: `${parts.join("; ")}. Factual execution telemetry only; verify preconditions or failure reasons if retrying identical inputs.${blueprintNote}`,
        createdAt: samples[samples.length - 1]?.at ?? now,
      };
    },
  };
}

export function assertAdapterEnvironment(
  facts: {
    readonly world: AdapterWorldIdentity;
    readonly adapterId: string;
    readonly gameId: string;
    readonly gameVersion: string;
    readonly environmentRevision: string;
  },
  trusted: {
    readonly world: AdapterWorldIdentity;
    readonly adapterId: string;
    readonly gameId: string;
    readonly gameVersion?: string;
    readonly environmentRevision?: string;
  }
): void {
  if (
    facts.world.worldKey !== trusted.world.worldKey ||
    facts.world.worldId !== trusted.world.worldId ||
    facts.world.generation !== trusted.world.generation ||
    facts.adapterId !== trusted.adapterId ||
    facts.gameId !== trusted.gameId ||
    (trusted.gameVersion !== undefined &&
      facts.gameVersion !== trusted.gameVersion) ||
    (trusted.environmentRevision !== undefined &&
      facts.environmentRevision !== trusted.environmentRevision)
  ) {
    throw new Error(
      "the adapter-reported environment does not match the trusted composition configuration"
    );
  }
}

function resolveBlueprintDesignerReasoning(
  explicit: ReasoningRequest | undefined,
  deliberate: ReasoningRequest | undefined
): ReasoningRequest {
  if (explicit !== undefined) return explicit;
  if (deliberate?.enabled === false) return { enabled: false };
  return { enabled: true, effort: "high" };
}

const MAX_COMPACT_ENUM_VALUES = 12;
const MAX_COMPACT_ENUM_TAG_CHARS = 180;
const MAX_COMPACT_OBJECT_FIELDS = 12;
const MAX_COMPACT_OBJECT_SUMMARY_CHARS = 260;
const MAX_COMPACT_ARRAY_ITEM_CHARS = 280;
const MAX_COMPACT_DEPTH = 3;
const COMPACT_SENTINEL_UPPER_BOUND = 1_000_000;
const OPTIONAL_BOOL_ALTERNATIVE_RE = /,\s*or\s+([A-Za-z_][A-Za-z0-9_]*)=true\s*$/;
const COMPACT_OMIT_OPTIONAL_RE =
  /\b(?:optional disambiguation|omit unless disambiguating)\b/i;

function isCompactOmittedOptionalField(
  field: ContractDefinition["input"],
): boolean {
  return (
    typeof field.description === "string" &&
    COMPACT_OMIT_OPTIONAL_RE.test(field.description)
  );
}

function compactEnumTag(
  schema: SkillScalarSchema,
  depth: number,
): string {
  const values = schema.enum;
  if (!Array.isArray(values) || values.length === 0) {
    return "";
  }
  if (depth === 0 && values.length <= 64) {
    const choices = values.map((value) => JSON.stringify(value));
    const full = `{${choices.join("|")}}`;
    if (full.length <= 640 && choices.every((item) => item.length + 2 <= MAX_COMPACT_ENUM_TAG_CHARS)) return full;
  }
  const kept: string[] = [];
  const cap = Math.min(values.length, MAX_COMPACT_ENUM_VALUES);
  for (let i = 0; i < cap; i += 1) {
    const serialized = JSON.stringify(values[i]);
    const remaining = values.length - (kept.length + 1);
    const suffix = remaining > 0 ? `|+${remaining}` : "";
    const candidate = `{${[...kept, serialized].join("|")}${suffix}}`;
    if (candidate.length > MAX_COMPACT_ENUM_TAG_CHARS) break;
    kept.push(serialized);
  }
  if (kept.length === 0) return "";
  const remaining = values.length - kept.length;
  return remaining > 0
    ? `{${kept.join("|")}|+${remaining}}`
    : `{${kept.join("|")}}`;
}

/**
 * Render one schema as a compact tag body without the leading `:`. Objects
 * and arrays are expanded until `MAX_COMPACT_DEPTH` so nested call shapes stay
 * readable in the base-skill catalog; deeper shapes resolve shared type
 * aliases when available or fall back to `obj`/`arr`.
 */
function compactSchemaBodyTag(
  schema: ContractDefinition["input"],
  depth: number,
  maxObjectChars = MAX_COMPACT_OBJECT_SUMMARY_CHARS,
  aliases?: ReadonlyMap<string, string>,
): string | undefined {
  switch (schema.type) {
    case "string":
      return `str${compactEnumTag(schema, depth)}`;
    case "number": {
      let tag = schema.integer === true ? "int" : "num";
      const { minimum, maximum } = schema;
      const hasMinimum = Number.isFinite(minimum);
      const hasMaximum = Number.isFinite(maximum) && (maximum as number) < COMPACT_SENTINEL_UPPER_BOUND;
      if (hasMinimum && hasMaximum) {
        tag += `[${minimum}..${maximum}]`;
      } else if (hasMinimum) {
        tag += `>=${minimum}`;
      } else if (hasMaximum) {
        tag += `<=${maximum}`;
      }
      return tag + compactEnumTag(schema, depth);
    }
    case "boolean":
      return `bool${compactEnumTag(schema, depth)}`;
    case "null":
      return "null";
    case "object": {
      if (depth >= MAX_COMPACT_DEPTH) {
        if (aliases !== undefined && aliases.size > 0) {
          const flat = compactObjectTag(schema, depth + 1, maxObjectChars, aliases);
          if (flat !== undefined && aliases.has(flat)) return aliases.get(flat)!;
        }
        return "obj";
      }
      const rendered = compactObjectTag(schema, depth + 1, maxObjectChars, aliases);
      if (rendered === undefined) return "obj";
      return aliases?.get(rendered) ?? rendered;
    }
    case "array": {
      const tag =
        typeof schema.maxItems === "number" && Number.isFinite(schema.maxItems)
          ? `arr<=${schema.maxItems}`
          : "arr";
      if (depth >= MAX_COMPACT_DEPTH) return tag;
      const itemTag = compactSchemaBodyTag(
        schema.items,
        depth + 1,
        MAX_COMPACT_ARRAY_ITEM_CHARS,
        aliases,
      );
      if (
        itemTag === undefined ||
        itemTag === "obj" ||
        itemTag.length > MAX_COMPACT_ARRAY_ITEM_CHARS
      ) {
        return tag;
      }
      return `${tag}[${itemTag}]`;
    }
    default:
      return undefined;
  }
}

function compactSchemaTypeTag(
  schema: ContractDefinition["input"],
  depth = 0,
  aliases?: ReadonlyMap<string, string>,
): string {
  const body = compactSchemaBodyTag(schema, depth, MAX_COMPACT_OBJECT_SUMMARY_CHARS, aliases);
  return body === undefined ? "" : `:${body}`;
}

function compactObjectFieldEntries(
  schema: Extract<ContractDefinition["input"], { type: "object" }>,
) {
  const optional = new Set(schema.optional);
  const fields = Object.entries(schema.fields);
  return [
    ...fields.filter(([name]) => !optional.has(name)),
    ...fields
      .filter(
        ([name, field]) =>
          optional.has(name) && !isCompactOmittedOptionalField(field),
      )
      .map(([name, field]) => [`${name}?`, field] as const),
  ];
}

/**
 * Render an object's fields in required-first order, keeping as many as fit
 * within the field and character caps instead of collapsing to `:obj`. The
 * `,...` marker reports that fields were omitted.
 */
function compactObjectTag(
  schema: Extract<ContractDefinition["input"], { type: "object" }>,
  fieldDepth: number,
  maxChars = MAX_COMPACT_OBJECT_SUMMARY_CHARS,
  aliases?: ReadonlyMap<string, string>,
): string | undefined {
  const entries = compactObjectFieldEntries(schema);
  if (entries.length === 0) return undefined;
  const parts: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const [name, field] = entries[index]!;
    if (parts.length >= MAX_COMPACT_OBJECT_FIELDS) break;
    const rendered = `${name}${compactSchemaTypeTag(field, fieldDepth, aliases)}`;
    const hasMore = index < entries.length - 1;
    const candidate = `{${[...parts, rendered].join(",")}${hasMore ? ",..." : ""}}`;
    if (candidate.length > maxChars) break;
    parts.push(rendered);
  }
  if (parts.length === 0) return undefined;
  const joined = parts.join(",");
  return parts.length < entries.length ? `{${joined},...}` : `{${joined}}`;
}

/**
 * Collect repeated leaf nested object shapes across a catalog of input schemas
 * and hoist them into short deterministic aliases (`Pos`, `Vec`, `T1`, ...).
 */
export function collectCompactTypeAliases(
  schemas: ReadonlyArray<ContractDefinition["input"] | undefined>,
): {
  readonly aliasByTag: ReadonlyMap<string, string>;
  readonly definitions: ReadonlyArray<readonly [string, string]>;
} {
  const counts = new Map<string, number>();
  const visit = (schema: ContractDefinition["input"] | undefined, depth: number): void => {
    if (schema === undefined) return;
    if (schema.type === "array") {
      visit(schema.items, depth + 1);
      return;
    }
    if (schema.type !== "object") return;
    const entries = compactObjectFieldEntries(schema);
    if (depth >= 1 && entries.length > 0 && entries.every(([, f]) => f.type !== "object" && f.type !== "array")) {
      const rendered = compactObjectTag(schema, depth + 1);
      if (rendered !== undefined && rendered.length >= 14 && !rendered.endsWith(",...}")) {
        counts.set(rendered, (counts.get(rendered) ?? 0) + 1);
      }
      return;
    }
    for (const [, field] of entries) {
      visit(field, depth + 1);
    }
  };
  for (const schema of schemas) {
    visit(schema, 0);
  }
  const ranked = [...counts.entries()]
    .filter(([, count]) => count >= 3)
    .sort(([tagA, countA], [tagB, countB]) => {
      const savedA = (countA - 1) * (tagA.length - 4);
      const savedB = (countB - 1) * (tagB.length - 4);
      return savedB - savedA || (tagA < tagB ? -1 : tagA > tagB ? 1 : 0);
    })
    .slice(0, 6);
  const aliasByTag = new Map<string, string>();
  const definitions: [string, string][] = [];
  let genericIndex = 1;
  for (const [tag] of ranked) {
    let name: string;
    if (tag === "{x:int,y:int,z:int}") {
      name = "Pos";
    } else if (tag === "{x:num,y:num,z:num}") {
      name = "Vec";
    } else {
      name = `T${genericIndex}`;
      genericIndex += 1;
    }
    aliasByTag.set(tag, name);
    definitions.push([name, tag]);
  }
  return { aliasByTag, definitions };
}

export function formatCompactInputParams(
  schema: ContractDefinition["input"] | undefined,
  maxFields = 18,
  aliases?: ReadonlyMap<string, string>,
): string | undefined {
  if (schema === undefined || schema.type !== "object") return undefined;
  const optional = new Set(schema.optional);
  const fields = Object.entries(schema.fields);
  const altFlagByField = new Map<string, string>();
  const pairedFlags = new Set<string>();
  for (const [name, field] of fields) {
    if (
      !optional.has(name) ||
      isCompactOmittedOptionalField(field) ||
      typeof field.description !== "string"
    ) {
      continue;
    }
    const flag = OPTIONAL_BOOL_ALTERNATIVE_RE.exec(field.description)?.[1];
    if (
      flag !== undefined &&
      flag !== name &&
      optional.has(flag) &&
      !pairedFlags.has(flag) &&
      schema.fields[flag]?.type === "boolean"
    ) {
      altFlagByField.set(name, flag);
      pairedFlags.add(flag);
    }
  }
  const anyOfGroups = (schema.requiredAnyOf ?? []).filter((group) => group.length > 0);
  const anyOfFields = new Set(anyOfGroups.flat());
  const formatField = (
    name: string,
    field: ContractDefinition["input"],
    suffix = "",
  ): string => `${name}${compactSchemaTypeTag(field, 0, aliases)}${suffix}`;
  const ordered = [
    ...fields
      .filter(([name]) => !optional.has(name))
      .map(([name, field]) => formatField(name, field)),
    ...fields
      .filter(([name]) => altFlagByField.has(name))
      .map(([name, field]) =>
        formatField(name, field, `|${altFlagByField.get(name)!}=true`),
      ),
    ...fields
      .filter(
        ([name, field]) =>
          optional.has(name) &&
          anyOfFields.has(name) &&
          !altFlagByField.has(name) &&
          !pairedFlags.has(name) &&
          !isCompactOmittedOptionalField(field),
      )
      .map(([name, field]) => formatField(`${name}?`, field)),
    ...fields
      .filter(
        ([name, field]) =>
          optional.has(name) &&
          !anyOfFields.has(name) &&
          !altFlagByField.has(name) &&
          !pairedFlags.has(name) &&
          !isCompactOmittedOptionalField(field),
      )
      .map(([name, field]) => formatField(`${name}?`, field)),
  ];
  const anyOfSuffix =
    anyOfGroups.length === 0
      ? ""
      : `; anyOf(${anyOfGroups.map((group) => group.join("|")).join(", ")})`;
  if (ordered.length === 0) {
    return anyOfSuffix.length > 0 ? anyOfSuffix.slice(2) : "";
  }
  if (ordered.length <= maxFields) {
    return `${ordered.join(", ")}${anyOfSuffix}`;
  }
  return `${ordered.slice(0, maxFields).join(", ")}, ...${anyOfSuffix}`;
}

/**
 * Collapse whitespace and keep the first sentence, falling back to a bounded
 * prefix with an ellipsis. Both base and derived skill indexes share this so a
 * description is never repeated in two slightly different truncations.
 */
function conciseSkillSentence(cleaned: string, maxChars = 96): string {
  const sentenceEnd = cleaned.search(/[.!?。！？](?:\s|$)/);
  if (sentenceEnd > 0 && sentenceEnd <= maxChars) {
    return cleaned.slice(0, sentenceEnd + 1);
  }
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
}

export function formatBaseSkillCatalog(
  entries: ReadonlyArray<{
    readonly skillId: string;
    readonly description: string;
    readonly params?: string;
    readonly readOnly?: boolean;
  }>,
  maxItems = 120,
  typeAliases?: ReadonlyArray<readonly [string, string]>,
): string {
  const byId = new Map<
    string,
    { readonly description: string; readonly params?: string; readonly readOnly?: boolean }
  >();
  for (const entry of entries) {
    const id = entry.skillId.trim();
    if (id.length === 0 || byId.has(id)) continue;
    const cleaned = entry.description.replace(/\s+/g, " ").trim();
    byId.set(id, {
      description: conciseSkillSentence(cleaned),
      ...(entry.params === undefined ? {} : { params: entry.params }),
      ...(entry.readOnly === true ? { readOnly: true } : {}),
    });
  }
  const sorted = [...byId.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, Math.max(0, maxItems));
  if (sorted.length === 0) return "";
  const lines = sorted.map(([id, info]) => {
    const badge = info.readOnly === true ? "[RO] " : "";
    const head = info.params === undefined ? `${badge}${id}` : `${badge}${id}(${info.params})`;
    return info.description.length > 0 ? `- ${head}: ${info.description}` : `- ${head}`;
  });
  const typesLine =
    typeAliases !== undefined && typeAliases.length > 0
      ? [`Types: ${typeAliases.map(([name, def]) => `${name}=${def}`).join("; ")}`]
      : [];
  return [
    "Base skills (call by skillId via skill__execute/skill__sequence/skill__queue_next — never pass direct tools like resource__query/context__workspace; [RO]=read-only; capability__list/resource__read for full schemas):",
    ...typesLine,
    ...lines,
  ].join("\n");
}

export interface DerivedSkillIndexEntry {
  readonly skillId: string;
  readonly description: string;
  readonly params?: string;
  readonly status: "active" | "candidate";
  /** Exact `namespace/skillId@version#contentHash` for unpromoted candidates. */
  readonly refString?: string;
}

const DERIVED_SKILL_SENTENCE_CHARS = 95;

/**
 * Render the Agent-visible index of learned (derived) Skills for the dynamic
 * `<runtime_context>` tail. It is deliberately separate from
 * `formatBaseSkillCatalog` so the cached system prompt stays byte-stable while
 * learned Skills appear and change. Returns `undefined` when no derived Skill
 * exists, so a session with none pays zero context tokens.
 */
export function formatDerivedSkillIndex(
  entries: readonly DerivedSkillIndexEntry[],
  options?: { readonly maxActive?: number; readonly maxCandidates?: number },
): string | undefined {
  const maxActive = Math.max(0, options?.maxActive ?? 12);
  const maxCandidates = Math.max(0, options?.maxCandidates ?? 3);
  const activeById = new Map<
    string,
    { readonly description: string; readonly params?: string }
  >();
  const candidateById = new Map<
    string,
    {
      readonly description: string;
      readonly params?: string;
      readonly refString: string;
    }
  >();
  for (const entry of entries) {
    const id = entry.skillId.trim();
    if (id.length === 0) continue;
    const description = conciseSkillSentence(
      entry.description.replace(/\s+/g, " ").trim(),
      DERIVED_SKILL_SENTENCE_CHARS,
    );
    const params = entry.params === undefined ? {} : { params: entry.params };
    if (entry.status === "active") {
      if (!activeById.has(id)) {
        activeById.set(id, { description, ...params });
      }
    } else if (entry.refString !== undefined && !candidateById.has(id)) {
      candidateById.set(id, { description, refString: entry.refString, ...params });
    }
  }
  // A promoted skill must never also appear as a pending candidate.
  for (const id of activeById.keys()) candidateById.delete(id);

  const compareIds = (a: string, b: string): number =>
    a < b ? -1 : a > b ? 1 : 0;
  const active = [...activeById.entries()]
    .sort((a, b) => compareIds(a[0], b[0]))
    .slice(0, maxActive);
  const candidates = [...candidateById.entries()]
    .sort((a, b) => compareIds(a[0], b[0]))
    .slice(0, maxCandidates);

  const lines: string[] = [];
  if (active.length > 0) {
    lines.push(
      "Learned skills (active derived; call via skill__execute by skillId or reference via reflex__design):",
    );
    for (const [id, info] of active) {
      const head = info.params === undefined ? id : `${id}(${info.params})`;
      lines.push(
        info.description.length > 0
          ? `- ${head}: ${info.description}`
          : `- ${head}`,
      );
    }
    if (activeById.size > active.length) {
      lines.push(
        `(+${activeById.size - active.length} more active derived skills; use capability__list to inspect all)`,
      );
    }
  }
  if (candidates.length > 0) {
    lines.push(
      "Pending derived candidates (trial via skill__execute with exact ref, then skill__manage promote_after_trial):",
    );
    for (const [id, info] of candidates) {
      const head = info.params === undefined ? id : `${id}(${info.params})`;
      const reference = `${head} [ref=${info.refString}]`;
      lines.push(
        info.description.length > 0
          ? `- ${reference}: ${info.description}`
          : `- ${reference}`,
      );
    }
    if (candidateById.size > candidates.length) {
      lines.push(
        `(+${candidateById.size - candidates.length} more candidates)`,
      );
    }
  }
  return lines.length === 0 ? undefined : lines.join("\n");
}

function stableSkillCatalogPrompts(
  prompts: ContextPromptSource,
  catalogBlock: string,
): ContextPromptSource {
  if (catalogBlock.length === 0) return prompts;
  return {
    systemPrompt: (ctx) => {
      const base = prompts.systemPrompt(ctx);
      return base.length === 0 ? catalogBlock : `${base}\n\n${catalogBlock}`;
    },
    runtimeInstructions: (ctx) => prompts.runtimeInstructions(ctx),
  };
}

export async function createSessionRuntime(
  input: CreateSessionRuntimeInput
): Promise<SessionRuntimeHandle> {
  const clock = input.clock ?? Date.now;
  const lease = input.leaseManager.acquire(input.binding);
  const validation = createAdapterModuleValidator().validate({
    module: input.module,
    manifest: input.manifest,
    host: input.host,
    lease,
    binding: input.binding,
  });
  if (!validation.valid) {
    await lease.gameAdapterPort.shutdown?.();
    throw new Error(
      `adapter module validation failed: ${validation.code}: ${validation.reason}`
    );
  }
  const blueprintsEnabled = resolveAdapterBlueprintSupport(input.module);
  let environmentBindingId = "";
  let environmentFacts: AdapterEnvironmentFacts;
  // The adapter-owned spatial space is resolved from the dimension the host
  // observed. Both explicit generations and the implicit "default" generation
  // bind when the adapter exposes spatialFacts and spatialFor.
  const hasAdapterSpatialHooks =
    input.host.spatialFacts !== undefined &&
    input.module.spatialFor !== undefined;
  const wantsSpatialBinding =
    input.spatial === undefined && hasAdapterSpatialHooks;
  try {
    if (
      input.environment.adapterId !== input.module.descriptor.adapterId ||
      input.environment.gameId !== input.module.descriptor.gameId ||
      input.environment.packageId !== input.manifest.packageId
    ) {
      throw new Error(
        "the trusted environment identity does not match the adapter package"
      );
    }
    if (
      input.environment.worldKey !== input.world.worldKey ||
      input.environment.worldId !== input.world.worldId ||
      input.environment.generation !== input.world.generation
    ) {
      throw new Error(
        "the trusted environment identity does not match the trusted world"
      );
    }
    environmentBindingId = deriveEnvironmentBindingId({
      packageId: input.environment.packageId,
      adapterId: input.environment.adapterId,
      gameId: input.environment.gameId,
      world: input.world,
    });
    if (environmentBindingId !== input.environment.environmentBindingId) {
      throw new Error(
        "the trusted environment binding id does not match its inputs"
      );
    }
    if (wantsSpatialBinding) {
      // Spatially capable adapters report their space only after the explicit
      // initialize; the lease makes a later runtime initialize idempotent.
      await lease.gameAdapterPort.initialize?.();
    }
    const facts = await input.host.readEnvironmentIdentity();
    environmentFacts = facts;
    assertAdapterEnvironment(facts, {
      world: input.world,
      adapterId: input.module.descriptor.adapterId,
      gameId: input.module.descriptor.gameId,
      ...(input.expectedEnvironment?.gameVersion === undefined
        ? {}
        : { gameVersion: input.expectedEnvironment.gameVersion }),
      ...(input.expectedEnvironment?.environmentRevision === undefined
        ? {}
        : {
            environmentRevision:
              input.expectedEnvironment.environmentRevision,
          }),
    });
  } catch (error) {
    await lease.gameAdapterPort.shutdown?.();
    throw error;
  }

  // The adapter's spatial store fences reads with its own epoch, which may
  // differ from the event-source epoch. Use it only for the trusted spatial
  // scope; event identity keeps the environment fact.
  const spatialEnvironment: L3SpatialEnvironmentIdentity = {
    ...input.environment,
    sourceEpoch:
      environmentFacts.spatialSourceEpoch ?? environmentFacts.sourceEpoch,
  };
  let lastDimension = environmentFacts.dimension;
  let spatialDwellTracker = createSpatialDwellTracker(undefined, { blueprintsEnabled });
  let lastActorPosition: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly observedAt: number;
    readonly spaceId?: string;
  } | undefined;
  let carriedInventory: {
    readonly counts: ReadonlyMap<string, number>;
    readonly observedAt: number;
    readonly observationId: string;
  } | undefined;
  let verifiedCarriedInventory: typeof carriedInventory;
  let lastInventoryObservedAt = -Infinity;
  // Both context readers are synchronous. Verify the latest reading on ingestion and again before a run.
  const verifyCarriedInventory = async () => {
    const reading = carriedInventory;
    if (reading === undefined || input.offlineSince === undefined) return;
    try {
      const boundary = await input.offlineSince();
      if (reading !== carriedInventory) return;
      if (boundary !== undefined && reading.observedAt <= boundary) carriedInventory = undefined;
      verifiedCarriedInventory = carriedInventory;
    } catch {
      if (reading === carriedInventory) verifiedCarriedInventory = undefined;
    }
  };
  const readFreshCarriedCounts = () => carriedInventory !== undefined &&
    (input.offlineSince === undefined || carriedInventory === verifiedCarriedInventory) &&
    clock() - carriedInventory.observedAt <= BLUEPRINT_OBSERVATION_MAX_AGE_MS ? carriedInventory.counts : undefined;
  const observeSpaceId = (raw: string | undefined) => {
    const nextSpace = raw?.trim();
    if (!nextSpace || nextSpace.toLowerCase() === "unknown") return;
    if (lastDimension !== nextSpace) spatialDwellTracker = createSpatialDwellTracker(undefined, { blueprintsEnabled });
    if (lastDimension !== undefined && lastDimension !== "unknown" && lastDimension !== nextSpace) {
      lastActorPosition = undefined;
    }
    lastDimension = nextSpace;
    input.onObservedSpace?.(nextSpace);
  };
  let lastSpatialEpoch = spatialEnvironment.sourceEpoch;
  const resolveSpaceId = async () => {
    try {
      const live = await input.host.readEnvironmentIdentity();
      observeSpaceId(live.dimension);
      lastSpatialEpoch = live.spatialSourceEpoch ?? live.sourceEpoch;
    } catch {
      // The host can lose observation during reconnect. Retain its last spatial identity.
    }
    return lastDimension;
  };
  const resolveDynamicSpatialOptions = (
    dimension = lastDimension,
    sourceEpoch = lastSpatialEpoch
  ) =>
    resolveAdapterSpatialOptions({
      module: input.module,
      host: input.host,
      environment: { ...spatialEnvironment, sourceEpoch },
      world: input.world,
      ...(dimension === undefined ? {} : { dimension }),
    });
  const spatial =
    input.spatial ??
    (wantsSpatialBinding ? resolveDynamicSpatialOptions() : undefined);
  const cognitionEnvironment = {
    ...(spatial === undefined ? input.environment : spatialEnvironment),
    ...(environmentFacts.dimension === undefined ? {} : { dimension: environmentFacts.dimension }),
  };
  // Echo the adapter-owned spatial scope when it exposes one; this carries
  // the adapter's session token and numeric epoch, which composition cannot
  // derive from package data. Falling back to the L3 scope is the existing
  // behavior for adapters that do not expose it.
  // One read keeps the adapter-owned scope and the binding it validates
  // together, so an epoch/session rotation cannot pair mismatched halves.
  const spatialIdentity =
    spatial === undefined
      ? undefined
      : input.host.readSpatialIdentity?.(spatial.space.spaceId);

  const actualGameVersion: GameVersion | undefined =
    input.gameVersionScheme === undefined
      ? undefined
      : {
          scheme: input.gameVersionScheme,
          value: environmentFacts.gameVersion,
        };
  const executionBindings = await Promise.all(
    input.baseImplementations.entries.map(async (entry) => {
      let readOnly = entry.readOnly === true;
      if (!readOnly) {
        try {
          const liveImpl = await lease.skillAdapterPort.getBaseImplementation(
            entry.identity
          );
          if (liveImpl?.readOnly === true) {
            readOnly = true;
          }
        } catch {
          // Unavailable implementations stay non-readOnly here and fail loudly on resolve.
        }
      }
      return {
        ...entry.identity,
        ...(readOnly ? { readOnly: true as const } : {}),
      };
    })
  );

  const grant = input.grants.find(
    (config) => config.grantRef === input.primaryGrantRef
  );
  if (grant === undefined) {
    await lease.gameAdapterPort.shutdown?.();
    throw new Error(
      `primary grant ${input.primaryGrantRef} is not configured`
    );
  }

  const observerState = createObserver();
  // The active main Run and how many of its model calls have completed. The
  // prior-Run handoff is useful on Step 1 only; Steps 2+ already saw it in the
  // Run's cached history, so re-sending it in the volatile tail is pure cost.
  let activeRunId: string | undefined;
  let activeRunModelCalls = 0;
  let cachedAdapterRunObservations: readonly ContextSignal[] | undefined;
  let cachedAdapterProgression: { readonly signal: ContextSignal | undefined } | undefined;
  let canReuseAdapterRunObservations = false;
  let pureBatchOperationId: string | undefined;
  const invalidateAdapterRunObservations = () => {
    cachedAdapterRunObservations = undefined;
    cachedAdapterProgression = undefined;
    canReuseAdapterRunObservations = false;
    pureBatchOperationId = undefined;
  };
  observerState.hooks.register({
    id: "composition-active-run",
    events: ["model:after", "tool:batch_before", "tool:batch_after", "event:decision"],
    timeoutMs: 1_000,
    handle: async (event) => {
      if (event.scope !== "main" || activeRunId === undefined) return;
      if (event.event === "event:decision") {
        invalidateAdapterRunObservations();
        return;
      }
      if (event.runId !== activeRunId) return;
      if (event.event === "model:after") {
        activeRunModelCalls += 1;
        canReuseAdapterRunObservations = false;
      } else if (event.event === "tool:batch_before") {
        // Only the before hook carries names. Invalidation also drops the pending operation.
        const { toolNames } = event.payload;
        if (
          Array.isArray(toolNames) &&
          toolNames.length > 0 &&
          toolNames.every((name) => PURE_METACOGNITIVE_TOOL_NAMES.has(name))
        ) {
          pureBatchOperationId = event.operationId;
        } else {
          invalidateAdapterRunObservations();
        }
      } else if (event.operationId === pureBatchOperationId) {
        pureBatchOperationId = undefined;
        canReuseAdapterRunObservations = cachedAdapterRunObservations !== undefined;
      } else {
        invalidateAdapterRunObservations();
      }
    },
  });
  let stopObservations: (() => void) | undefined;
  let stopExecution: (() => void) | undefined;
  let disposeSkillAuthor: (() => Promise<void>) | undefined;
  const acceptedSubgradeMaterials = (() => {
    const designSpec = input.module.blueprintDesign;
    if (designSpec?.subgradeMaterialGroup === undefined) return undefined;
    const transforms = compileBlueprintInPlaceTransformations(designSpec.inPlaceTransformations);
    const { equivalentPlaceWithByTarget } = compileBlueprintEquivalentMaterialRules(
      designSpec.equivalentMaterialGroups,
      transforms,
    );
    return compileBlueprintSubgradeMaterialRules(
      designSpec.subgradeMaterialGroup,
      transforms,
      equivalentPlaceWithByTarget,
    )?.acceptedPlaceableMaterials;
  })();
  let disposeBlueprintDesigner: (() => Promise<void>) | undefined;
  const blueprintDesignListeners = new Set<(signal: GameSignal) => void>();
  let runtime: MindRuntimeInst | undefined;
  interface ActiveExecutionMeta {
    readonly skillId: string;
    readonly receiptSummary?: string;
    readonly targetKey?: string;
    readonly includesChatSend?: boolean;
    readonly readOnlyOnly?: boolean;
    readonly originRunId?: string;
    readonly standingOrder?: true;
    readonly startPosition?: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly spaceId?: string;
      readonly observedAt: number;
    };
  }
  const activeExecMeta = new Map<string, ActiveExecutionMeta>();
  // Shared by event wakeups and the consecutive operational failure counter.
  const readOnlyExecutionIds = new Set<string>();
  // The L4 observer consumes repetition metadata independently of P6 completion delivery.
  const trialRoots = new Map<string, SkillRef>();
  let runningSkill: { executionId: string; skillLabel: string } | undefined;
  const recordedMetricExecutions = new Map<string, "terminal" | "unknown">();
  const queuedExecSource = new Map<
    string,
    { readonly runId?: string; readonly turnId?: string }
  >();
  const pendingMetricReads = new Map<string, Promise<void>>();
  const recordedEvidenceExecutions = new Set<string>();
  const markMetricExecutionRecorded = (
    executionId: string,
    phase: "terminal" | "unknown" = "terminal"
  ): boolean => {
    const existing = recordedMetricExecutions.get(executionId);
    if (existing === "terminal") {
      return false;
    }
    if (existing === "unknown" && phase === "unknown") {
      return false;
    }
    if (!recordedMetricExecutions.has(executionId) && recordedMetricExecutions.size >= 512) {
      const oldest = recordedMetricExecutions.keys().next().value;
      if (oldest !== undefined) {
        recordedMetricExecutions.delete(oldest);
      }
    }
    recordedMetricExecutions.set(executionId, phase);
    return true;
  };
  let activeGrantAuthority: SkillGrantAuthority | undefined;
  const grantAuthority: SkillGrantAuthority = {
    async check(request, signal) {
      if (activeGrantAuthority === undefined) {
        return {
          allowed: false,
          code: "session_not_ready",
          reason: "the Session is not ready",
        };
      }
      return activeGrantAuthority.check(request, signal);
    },
  };
  try {
  let allowedNamespaces = input.allowedNamespaces;
  let knowledgeDomains = input.knowledgeDomains;
  if (input.packages !== undefined) {
    const activation = await input.packages.resolveActivation({
      packageId: input.manifest.packageId,
      packageVersion: input.manifest.packageVersion,
      adapterId: input.manifest.adapter.adapterId,
      runtimeVersion: input.manifest.adapter.runtimeVersion,
    });
    if (!activation.ok) {
      throw new SessionPackageActivationError(
        activation.code,
        activation.reason
      );
    }
    const enabled = activation.activation;
    if (allowedNamespaces !== undefined) {
      assertSubset(
        "namespaces",
        allowedNamespaces,
        enabled.allowedNamespaces
      );
    }
    const domainUniverse = [
      ...new Set([
        ...enabled.knowledgeDomains,
        ...(input.deploymentKnowledgeDomains ?? []),
      ]),
    ];
    if (knowledgeDomains !== undefined) {
      assertSubset("knowledge domains", knowledgeDomains, domainUniverse);
    }
    // An explicit value is a least-privilege narrowing; only fill in the
    // enabled set when the caller did not ask for a subset.
    allowedNamespaces = allowedNamespaces ?? enabled.allowedNamespaces;
    knowledgeDomains = knowledgeDomains ?? domainUniverse;
  } else if (input.deploymentKnowledgeDomains !== undefined) {
    const deploymentDomains = [
      ...new Set(input.deploymentKnowledgeDomains),
    ];
    if (knowledgeDomains !== undefined) {
      assertSubset("knowledge domains", knowledgeDomains, deploymentDomains);
    } else {
      knowledgeDomains = deploymentDomains;
    }
  }
  if (allowedNamespaces === undefined || allowedNamespaces.length === 0) {
    throw new SessionPackageActivationError(
      "invalid_state",
      "an explicit enabled namespace scope is required"
    );
  }
  const primaryActiveRefByKey = new Map<string, SkillRef>();
  const historicalActiveRefsByIdentity = new Map<string, SkillRef>();
  const openCandidateHeadByKey = new Map<string, SkillRef>();
  const shadowedCandidateHeadByKey = new Map<string, SkillRef>();
  // Learned-skill tail cache. Populated at startup and refreshed after a Skill
  // mutation, so the per-turn context reader never performs discovery I/O.
  let cachedDerivedSkillIndex: string | undefined;
  let cachedDerivedSkillIndexUpdatedAt = 0;
  let onSkillIndexMutated: (() => void) | undefined;
  let resolveInstalledSkillImpl = buildInstalledSkillResolver([]);
  const rebuildInstalledSkillResolver = (): void => {
    resolveInstalledSkillImpl = buildInstalledSkillResolver(
      [
        ...primaryActiveRefByKey.values(),
        ...openCandidateHeadByKey.values(),
      ],
      [...shadowedCandidateHeadByKey.values()],
      [...historicalActiveRefsByIdentity.values()]
    );
  };
  let projectPublishedSkill:
    | ((
        ref: SkillRef,
        signature?: string,
        options?: { readonly markUsed?: boolean }
      ) => string)
    | undefined;
  const pendingPublishedSkills: Array<{
    readonly ref: SkillRef;
    readonly signature?: string;
  }> = [];
  const indexLiveSkillRef = (
    ref: SkillRef,
    kind: "candidate" | "release" = "candidate",
    details?: { readonly inputSignature?: string }
  ): void => {
    const key = `${ref.namespace}/${ref.skillId}`;
    if (kind === "release") {
      openCandidateHeadByKey.delete(key);
      shadowedCandidateHeadByKey.delete(key);
      const previous = primaryActiveRefByKey.get(key);
      const identity = skillRefIdentityKey(ref);
      if (previous !== undefined && skillRefIdentityKey(previous) !== identity) {
        historicalActiveRefsByIdentity.set(skillRefIdentityKey(previous), previous);
      }
      historicalActiveRefsByIdentity.delete(identity);
      primaryActiveRefByKey.set(key, ref);
      const formattedSig =
        details?.inputSignature === undefined
          ? undefined
          : `${ref.skillId}${details.inputSignature.startsWith("(") ? details.inputSignature : `(${details.inputSignature})`}`;
      if (projectPublishedSkill !== undefined) {
        projectPublishedSkill(ref, formattedSig, { markUsed: true });
      } else {
        pendingPublishedSkills.push({
          ref,
          ...(formattedSig === undefined ? {} : { signature: formattedSig }),
        });
      }
    } else if (!primaryActiveRefByKey.has(key)) {
      // L6.1 keeps at most one open candidate head per (namespace, skillId);
      // revising supersedes prior revisions, so replace instead of appending
      // to avoid self-poisoning the bare skill name as ambiguous.
      openCandidateHeadByKey.set(key, ref);
    } else {
      // Revised candidates alongside an active release resolve by exact
      // versioned/hash refs without shadowing the active release's bare name.
      shadowedCandidateHeadByKey.set(key, ref);
    }
    rebuildInstalledSkillResolver();
    onSkillIndexMutated?.();
  };
  const resolveInstalledSkill = (handle: string): SkillRef | undefined =>
    resolveInstalledSkillImpl(handle);
  const skillDerivationEnabled = input.skillDerivationEnabled !== false;
  const sessionBudget = input.resumeBudget ?? DEFAULT_RESUME_BUDGET;
  const sessionRegistry = input.skillRegistry ?? input.stores.registry;
  const skills = createSkillLayer({
    registry: sessionRegistry,
    namespaces: allowedNamespaces,
    contracts: input.contracts,
    materialStore: input.stores.materialStore,
    ...(actualGameVersion === undefined
      ? {}
      : { gameVersion: actualGameVersion }),
    executionBindings,
    budget: sessionBudget,
    managementEnabled: skillDerivationEnabled,
    onSkillRefMutated: indexLiveSkillRef,
    ...(skillDerivationEnabled
      ? {
          authoringSubagent: {
            model: input.blueprintModel ?? input.model,
            modelName: input.profiles.deliberate.model,
            // Empirical benchmark with strict tail thinkingGuidance: high effort achieves
            // 100% validation pass rate with lower total latency and higher JS quality than low/disabled.
            reasoning: {
              enabled: true,
              effort: "high",
            },
            principalKey: input.profileId,
            ...(input.skillAuthorStore === undefined
              ? {}
              : { store: input.skillAuthorStore }),
            ...(input.skillAuthorScopeKey === undefined
              ? {}
              : { storeScopeKey: input.skillAuthorScopeKey }),
            ...(input.onSkillAuthorUpdated === undefined
              ? {}
              : { onJobUpdated: input.onSkillAuthorUpdated }),
            // Author completion can publish a candidate without going through the
            // management tool, so refresh the learned-skill tail here as well.
            onJobCompleted: (record) => {
              invalidateAdapterRunObservations();
              try {
                input.onSkillAuthorCompleted?.(record);
              } finally {
                onSkillIndexMutated?.();
              }
            },
          },
        }
      : {}),
    clock,
  });
  disposeSkillAuthor = async () => {
    await skills.skillAuthor?.dispose();
  };
  // Index unambiguous active Skills (and open candidate heads that do not
  // shadow an active release) once at runtime startup so readable names stay
  // resolvable across restarts without pre-populating the bounded
  // active-handles signal.
  const contractsByRef = new Map<string, ContractDefinition>();
  for (const contract of input.contracts) {
    contractsByRef.set(`${contract.ref.id}@${contract.ref.version}`, contract);
  }
  const activeBaseCatalogEntries: {
    readonly skillId: string;
    readonly description: string;
    readonly params?: string;
    readonly readOnly?: boolean;
  }[] = [];
  let baseCatalogTypeAliases: ReadonlyArray<readonly [string, string]> = [];
  type DiscoveryItem = Awaited<ReturnType<typeof skills.discovery.list>>["items"][number];
  const rankActive = (item: DiscoveryItem) => {
    const registration = item.owner.registration;
    const bound = executionBindings.length > 0 && (item.kind === "base"
      ? registration?.status === "registered" && executionBindings.some(binding =>
          binding.bindingKey === registration.implementation.bindingKey &&
          binding.implementationId === registration.implementation.implementationId &&
          binding.implementationVersion === registration.implementation.implementationVersion &&
          (binding.registrationId === undefined || binding.registrationId === registration.registrationId) &&
          (binding.providerRegistrationRevision === undefined || binding.providerRegistrationRevision === registration.providerRegistrationRevision))
      : item.requiredImplementations !== undefined && item.requiredImplementations.every(required =>
          executionBindings.some(binding =>
            binding.bindingKey === required.bindingKey &&
            binding.implementationId === required.implementationId &&
            binding.implementationVersion === required.implementationVersion)));
    const release = item.release?.status === "active" ? item.release : undefined;
    return {
      item,
      bound: Number(bound),
      compatible: Number(item.compatibility.status === "compatible"),
      isDefault: Number(release?.isDefault === true),
      revision: release?.releaseRevision ?? -1,
      version: /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(item.ref.version),
      identity: skillRefIdentityKey(item.ref),
    };
  };
  const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const compareActive = (a: ReturnType<typeof rankActive>, b: ReturnType<typeof rankActive>) => {
    const rank = a.bound - b.bound || a.compatible - b.compatible ||
      a.isDefault - b.isDefault || a.revision - b.revision;
    if (rank !== 0) return rank;
    if (a.version === null || b.version === null) {
      return compareText(a.item.ref.version, b.item.ref.version) || compareText(a.identity, b.identity);
    }
    for (const index of [1, 2, 3]) {
      const difference = BigInt(a.version[index]!) - BigInt(b.version[index]!);
      if (difference !== 0n) return difference > 0n ? 1 : -1;
    }
    const aPrerelease = a.version[4];
    const bPrerelease = b.version[4];
    if (aPrerelease === undefined || bPrerelease === undefined) {
      return Number(aPrerelease === undefined) - Number(bPrerelease === undefined) ||
        compareText(a.identity, b.identity);
    }
    const aParts = aPrerelease.split(".");
    const bParts = bPrerelease.split(".");
    for (let index = 0; index < Math.min(aParts.length, bParts.length); index += 1) {
      const left = aParts[index]!;
      const right = bParts[index]!;
      const leftNumeric = /^\d+$/.test(left);
      const rightNumeric = /^\d+$/.test(right);
      if (leftNumeric && rightNumeric) {
        const difference = BigInt(left) - BigInt(right);
        if (difference !== 0n) return difference > 0n ? 1 : -1;
      } else {
        const difference = Number(rightNumeric) - Number(leftNumeric) || compareText(left, right);
        if (difference !== 0) return difference;
      }
    }
    return aParts.length - bParts.length || compareText(a.identity, b.identity);
  };
  /**
   * One bounded discovery pass. Startup and post-mutation refreshes share it so
   * ranking, candidate-head selection and page bounds never diverge.
   */
  const scanSkillDiscovery = async () => {
    const primaryActive = new Map<string, ReturnType<typeof rankActive>>();
    const primaryBase = new Map<string, ReturnType<typeof rankActive>>();
    const openCandidates: {
      readonly ref: SkillRef;
      readonly revision: number;
    }[] = [];
    const itemByIdentity = new Map<string, DiscoveryItem>();
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const page = await skills.discovery.list({
        includeCandidates: true,
        compatibility: "compatible_or_unknown",
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const item of page.items) {
        itemByIdentity.set(skillRefIdentityKey(item.ref), item);
        const isActiveBase =
          item.kind === "base" &&
          item.owner.registration?.status === "registered";
        const isActiveRelease =
          item.release !== null && item.release.status === "active";
        if (isActiveBase || isActiveRelease) {
          const key = `${item.ref.namespace}/${item.ref.skillId}`;
          const ranked = rankActive(item);
          const previous = primaryActive.get(key);
          if (previous === undefined || compareActive(ranked, previous) > 0) {
            if (previous !== undefined && previous.identity !== ranked.identity) {
              historicalActiveRefsByIdentity.set(previous.identity, previous.item.ref);
            }
            historicalActiveRefsByIdentity.delete(ranked.identity);
            primaryActive.set(key, ranked);
          } else if (previous.identity !== ranked.identity) {
            historicalActiveRefsByIdentity.set(ranked.identity, item.ref);
          }
          const previousBase = primaryBase.get(key);
          if (isActiveBase && (previousBase === undefined || compareActive(ranked, previousBase) > 0)) {
            primaryBase.set(key, ranked);
          }
        } else if (item.candidate !== null) {
          openCandidates.push({
            ref: item.ref,
            revision: item.candidate.candidateRevision,
          });
        }
      }
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    return { primaryActive, primaryBase, openCandidates, itemByIdentity };
  };
  type SkillDiscoveryScan = Awaited<ReturnType<typeof scanSkillDiscovery>>;

  const derivedSkillIndexEntry = (
    item: DiscoveryItem,
    status: DerivedSkillIndexEntry["status"],
  ): DerivedSkillIndexEntry => {
    const schema = item.inlineInputSchema ??
      (item.inputContract === undefined
        ? undefined
        : contractsByRef.get(
            `${item.inputContract.id}@${item.inputContract.version}`,
          )?.input);
    const params = formatCompactInputParams(schema);
    return {
      skillId: item.ref.skillId,
      description: item.description,
      ...(params === undefined ? {} : { params }),
      status,
      ...(status === "candidate"
        ? {
            refString: `${item.ref.namespace}/${item.ref.skillId}@${item.ref.version}#${item.ref.contentHash}`,
          }
        : {}),
    };
  };
  /**
   * Rebuild only the learned-skill tail from one scan. Active derived releases
   * are listed first; open candidate heads are listed separately unless an
   * active release already owns the same readable name.
   */
  const updateDerivedSkillIndex = (scan: SkillDiscoveryScan): void => {
    const entries: DerivedSkillIndexEntry[] = [];
    for (const { item } of scan.primaryActive.values()) {
      if (item.kind === "derived") {
        entries.push(derivedSkillIndexEntry(item, "active"));
      }
    }
    const activeKeys = new Set(scan.primaryActive.keys());
    const candidateHeads = new Map<
      string,
      { readonly ref: SkillRef; readonly revision: number }
    >();
    for (const entry of scan.openCandidates) {
      const key = `${entry.ref.namespace}/${entry.ref.skillId}`;
      if (activeKeys.has(key)) continue;
      const previous = candidateHeads.get(key);
      if (previous === undefined || entry.revision >= previous.revision) {
        candidateHeads.set(key, entry);
      }
    }
    for (const entry of candidateHeads.values()) {
      const item = scan.itemByIdentity.get(skillRefIdentityKey(entry.ref));
      if (item !== undefined) {
        entries.push(derivedSkillIndexEntry(item, "candidate"));
      }
    }
    cachedDerivedSkillIndex = formatDerivedSkillIndex(entries);
    cachedDerivedSkillIndexUpdatedAt = clock();
  };

  {
    const scan = await scanSkillDiscovery();
    for (const [key, { item }] of scan.primaryActive) {
      primaryActiveRefByKey.set(key, item.ref);
    }
    const primaryBaseItems = [...scan.primaryBase.values()].map(({ item }) => {
      const contract = item.inputContract === undefined
        ? undefined
        : contractsByRef.get(`${item.inputContract.id}@${item.inputContract.version}`);
      return { item, inputSchema: contract?.input };
    });
    const collectedAliases = collectCompactTypeAliases(
      primaryBaseItems.map(({ inputSchema }) => inputSchema),
    );
    baseCatalogTypeAliases = collectedAliases.definitions;
    for (const { item, inputSchema } of primaryBaseItems) {
      const registration = item.owner.registration;
      const readOnly = registration?.status === "registered" && executionBindings.some(binding =>
        binding.readOnly === true &&
        binding.bindingKey === registration.implementation.bindingKey &&
        binding.implementationId === registration.implementation.implementationId &&
        binding.implementationVersion === registration.implementation.implementationVersion &&
        (binding.registrationId === undefined || binding.registrationId === registration.registrationId) &&
        (binding.providerRegistrationRevision === undefined || binding.providerRegistrationRevision === registration.providerRegistrationRevision));
      const params = formatCompactInputParams(inputSchema, undefined, collectedAliases.aliasByTag);
      activeBaseCatalogEntries.push({
        skillId: item.ref.skillId,
        description: item.description,
        ...(params === undefined ? {} : { params }),
        ...(readOnly ? { readOnly: true } : {}),
      });
    }
    const highestOpenCandidateRevision = new Map<string, number>();
    for (const entry of scan.openCandidates) {
      const key = `${entry.ref.namespace}/${entry.ref.skillId}`;
      const previousRevision = highestOpenCandidateRevision.get(key) ?? -1;
      if (entry.revision >= previousRevision) {
        highestOpenCandidateRevision.set(key, entry.revision);
        if (primaryActiveRefByKey.has(key)) {
          shadowedCandidateHeadByKey.set(key, entry.ref);
        } else {
          openCandidateHeadByKey.set(key, entry.ref);
        }
      }
    }
    rebuildInstalledSkillResolver();
    updateDerivedSkillIndex(scan);
  }
  // Mutations are rare, so re-scanning after one is cheap; a generation token
  // keeps an older in-flight scan from overwriting a newer one. The per-turn
  // context reader itself never performs discovery I/O.
  let derivedSkillIndexRefreshGeneration = 0;
  const refreshDerivedSkillIndex = async (): Promise<void> => {
    const generation = ++derivedSkillIndexRefreshGeneration;
    const scan = await scanSkillDiscovery();
    if (generation !== derivedSkillIndexRefreshGeneration) return;
    updateDerivedSkillIndex(scan);
  };
  onSkillIndexMutated = () => {
    void refreshDerivedSkillIndex().catch(() => undefined);
  };
  let activeSessionIdForTail: SessionId | undefined;
  let blueprintDesignSequence = 0;
  const blueprintDesignEvents = {
    source: {
      id: "composition:blueprint_design",
      capabilities: { sourceEpoch: "1", supportsReplay: false },
      async subscribe(listener) {
        blueprintDesignListeners.add(listener);
        return () => { blueprintDesignListeners.delete(listener); };
      },
    },
    normalizer: { normalize: validateGameSignal },
  } satisfies MindRuntimeSessionEventSource;
  const workspaceOptions = input.contextState?.workspace;
  const workspaceStore =
    input.contextState?.enabled === false
      ? undefined
      : workspaceOptions?.store ?? createWorkingContextStore({
          persistence: createInMemoryWorkingContextPersistence(),
          limits: workspaceOptions?.limits,
          clock,
          generateId: input.generateId,
          worldBindingKey: input.contextState?.worldBindingKey ?? input.world.worldKey,
        });
  let activeDocumentHandles: Pick<ToolHandleStore, "projectDocumentRef" | "resolveDocumentRef"> | undefined;
  const cognition = await createCognitionLayer({
    ...(input.readAffectState && { readAffectState: input.readAffectState }),
    readObservedExpenditureBaseline: input.readObservedExpenditureBaseline,
    dataDir: input.stores.dataDir,
    ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
    profileId: input.profileId,
    partition: input.partition,
    stores: input.stores,
    host: input.host,
    scope: input.resourceScope,
    memoryScope: input.memoryScope,
    world: input.world,
    environment: cognitionEnvironment,
    ...(hasAdapterSpatialHooks || input.host.observeSpatialRegion === undefined ? {} : { resolveSpaceId }),
    resolveActorPose: () => {
      if (
        input.host.readHealth().state !== "ready" ||
        lastActorPosition === undefined ||
        clock() - lastActorPosition.observedAt > BLUEPRINT_OBSERVATION_MAX_AGE_MS ||
        (lastActorPosition.spaceId !== undefined && lastDimension !== undefined &&
          lastDimension !== "unknown" && lastActorPosition.spaceId !== lastDimension)
      ) {
        return undefined;
      }
      const { x, y, z } = lastActorPosition;
      return {
        actorPosition: { x, y, z },
        actorEyePosition: { x, y: y + 1.62, z },
      };
    },
    ...(knowledgeDomains === undefined ? {} : { knowledgeDomains }),
    ...(spatial === undefined
      ? {}
      : {
          spatial: {
            ...spatial,
            ...(input.readVisitedSpatialCells === undefined ? {} : { readVisitedCells: input.readVisitedSpatialCells }),
            ...(hasAdapterSpatialHooks
              ? {
                  resolveSpaceId,
                  readSourceEpoch: () => lastSpatialEpoch,
                  resolveTarget: (_spaceId, sourceEpoch) =>
                    resolveDynamicSpatialOptions(lastDimension, sourceEpoch)?.target ?? spatial.target,
                }
              : {}),
            ...(spatialIdentity === undefined
              ? {}
              : {
                  scope: spatialIdentity.scope,
                  binding: spatialIdentity.binding,
                }),
          },
        }),
    ...(input.cognitiveStates === undefined
      ? {}
      : { cognitiveStates: input.cognitiveStates }),
    ...(workspaceStore === undefined
      ? {}
      : {
          resolveActiveStageId: async () => {
            if (activeSessionIdForTail === undefined) {
              return undefined;
            }
            const active = await workspaceStore.getActive(activeSessionIdForTail);
            return active?.horizon === "stage" && active.lifecycle === "open"
              ? active.workspaceId
              : undefined;
          },
          readActiveWorkspaceNeeds: async () => {
            if (activeSessionIdForTail === undefined) {
              return undefined;
            }
            const active = await workspaceStore.getActive(
              activeSessionIdForTail
            );
            const project = active ? await resolveParentProject(workspaceStore, activeSessionIdForTail, active)
              : await resolveOpenProject(workspaceStore, activeSessionIdForTail);
            const seen = new Set<string>();
            const needs = [...(active?.needs ?? []), ...(project?.lifecycle === "open" ? project.needs ?? [] : [])].filter(need => {
              const key = normalizeResourceKey(need.resource);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            }).slice(0, 16);
            return needs.length ? needs : undefined;
          },
        }),
    ...(input.offlineSince === undefined
      ? {}
      : { offlineSince: input.offlineSince }),
    ...(environmentFacts.stateSnapshot?.selfSubject === undefined
      ? {}
      : { selfSubject: environmentFacts.stateSnapshot.selfSubject }),
    blueprintsEnabled,
    ...(blueprintsEnabled
      ? {
          blueprintDesigner: {
            model: input.blueprintModel ?? input.model,
            modelName: input.profiles.deliberate.model,
            reasoning: resolveBlueprintDesignerReasoning(input.blueprintReasoning, input.profiles.deliberate.reasoning),
            ...(input.module.blueprintDesign === undefined
              ? {}
              : { domainSpec: input.module.blueprintDesign }),
            onJobCompleted(job, blueprint) {
              invalidateAdapterRunObservations();
              try {
                void Promise.resolve(input.onBlueprintDesignCompleted?.(job, blueprint)).catch(() => undefined);
              } catch {
                // An external observer cannot suppress the session's terminal notification.
              }
              const completed = job.status === "completed";
              if (activeSessionIdForTail === undefined || (!completed && job.status !== "failed" && job.status !== "disconnected")) {
                return;
              }
              const blueprintRevision = blueprint?.revision ?? job.blueprintRevision ?? (completed ? 1 : null);
              const totalCells = blueprint?.cells.length ?? 0;
              const phaseCount = blueprint?.route?.phases.length ?? 0;
              const currentPhaseId = blueprint?.progress?.currentPhaseId ?? blueprint?.route?.phases[0]?.phaseId ?? "none";
              const errorCode = job.errorCode ?? (completed ? null : "unknown");
              const errorMessage = job.errorMessage?.slice(0, 240) ?? null;
              const identity = `job=${job.jobId} blueprint=${job.blueprintId}`;
              const subgradeCount = completed && blueprint !== undefined && acceptedSubgradeMaterials !== undefined &&
                acceptedSubgradeMaterials.length > 0
                ? blueprint.cells.filter(({ role }) => role === "subgrade").length
                : 0;
              const subgradeDetail = subgradeCount > 0
                ? ` subgrade=${subgradeCount} (${acceptedSubgradeMaterials!.slice(0, 4).join("/")})`
                : "";
              const details = completed
                ? `${identity} rev=${blueprintRevision} cells=${totalCells} phases=${phaseCount} nextPhase=${currentPhaseId}${subgradeDetail}`
                : `${identity} status=${job.status} stage=${job.stage} errorCode=${errorCode}${errorMessage ? ` ${errorMessage}` : ""}`;
              const hint = completed
                ? 'Blueprint saved; call blueprint__plan({ operation: "next_batch", blueprintId }) to inspect/execute reachable phase steps.'
                : errorCode === "design_timeout"
                  ? 'Generation timed out (model latency or dense/sloped site volume); inspect via blueprint__design({ operation: "status", jobId }) before retrying or simplifying siteBounds/intent.'
                  : 'Inspect via blueprint__design({ operation: "status", jobId }) before retrying with adjusted siteBounds/constraints.';
              const seq = ++blueprintDesignSequence;
              const signal: GameSignal = {
                id: `blueprint_design:${job.jobId}:${seq}`,
                sessionId: activeSessionIdForTail,
                gameId: environmentFacts.gameId,
                source: blueprintDesignEvents.source.id,
                category: "cognition",
                type: completed ? "ludens.blueprint_design.completed" : "ludens.blueprint_design.failed",
                urgency: "normal",
                handlingHint: "fast_wakeup",
                timestamp: clock(),
                sourceEpoch: blueprintDesignEvents.source.capabilities.sourceEpoch,
                sourceEventId: String(seq),
                sequence: seq,
                summary: `${details.slice(0, 498 - hint.length)}. ${hint}`,
                payload: {
                  jobId: job.jobId, blueprintId: job.blueprintId, status: job.status, stage: job.stage,
                  blueprintRevision, totalCells, phaseCount, currentPhaseId, errorCode, errorMessage,
                  warnings: (job.warnings ?? []).slice(0, 8).map(warning => warning.slice(0, 160)),
                },
              };
              for (const listener of blueprintDesignListeners) listener(signal);
            },
          },
        }
      : {}),
    handles: {
      projectDocumentRef: (ref) =>
        activeDocumentHandles?.projectDocumentRef(ref),
      resolveDocumentRef: (handle) =>
        activeDocumentHandles?.resolveDocumentRef(handle),
    },
    clock,
  });
  disposeBlueprintDesigner = cognition.disposeBlueprintDesigner;
  const hasBlueprintDesignTool = cognition.tools.some(
    (tool) => tool.name === BLUEPRINT_TOOL_NAMES.design
  );

  const rawExecutionPort = createSkillExecutionPort({
    runtime: input.stores.l4,
    materialStore: input.stores.materialStore,
    adapter: lease.skillAdapterPort,
    grantAuthority,
    clock,
  });
  const declaredPlacementReasons =
    input.module.blueprintDesign?.placementGeometryFailureReasons;
  const repetitionTracker = createExecutionRepetitionTracker(
    REPETITION_WINDOW_SIZE,
    declaredPlacementReasons === undefined
      ? undefined
      : { placementGeometryFailureReasons: new Set(declaredPlacementReasons) }
  );
  const focusAlignmentTracker = createFocusAlignmentTracker();
  const PLAN_CHURN_ESCALATION_COOLDOWN_MS = 180_000;
  const PLAN_CHURN_REVISIONS_THRESHOLD = 3;
  const PLAN_CHURN_FAILURE_WINDOW_MS = 60_000;
  const FOCUS_DRIFT_TTL_MS = 300_000;
  const READ_ONLY_PROBE_SKILL_PATTERN =
    /(?:^|[._-])(?:status|observe|inspect(?:[._-][a-z0-9_]+)?|query|list|read|find(?:[._-][a-z0-9_]+)?|facts|look)$/i;
  const isReadOnlyProbeSkillId = (skillId: string): boolean =>
    READ_ONLY_PROBE_SKILL_PATTERN.test(skillId);
  const IDLE_WAKEUP_WINDOW_MS = 15 * 60_000;
  const idleWakeupEscalateConsecutive =
    input.idleWakeupEscalateConsecutive ?? 2;
  const idleWakeupEscalateWindowSeconds =
    input.idleWakeupEscalateWindowSeconds ?? 180;
  const IDLE_WAKEUP_ESCALATE_WINDOW_COUNT = 4;
  const IDLE_WAKEUP_ESCALATE_WINDOW_COUNT_MIN_SECONDS = 90;
  let consecutiveIdleWakeups = 0;
  let idleWaitScheduledSeconds = 0;
  const idleWakeupHistory: Array<{
    readonly id?: string;
    readonly at: number;
    readonly dueAt: number;
    seconds: number;
    inStreak: boolean;
    fired: boolean;
  }> = [];
  const readWindowIdleWait = (
    now: number
  ): { readonly seconds: number; readonly count: number } => {
    const cutoff = now - IDLE_WAKEUP_WINDOW_MS;
    while (idleWakeupHistory.length > 0 && idleWakeupHistory[0]!.at < cutoff) {
      const expired = idleWakeupHistory.shift()!;
      if (expired.inStreak) {
        consecutiveIdleWakeups = Math.max(0, consecutiveIdleWakeups - 1);
        idleWaitScheduledSeconds = Math.max(
          0,
          idleWaitScheduledSeconds - expired.seconds
        );
      }
    }
    let seconds = 0;
    let count = 0;
    for (const entry of idleWakeupHistory) {
      if (entry.seconds <= 0) continue;
      seconds += entry.seconds;
      count += 1;
    }
    return { seconds, count };
  };
  const hasRollingIdleWaitThreshold = (
    windowSeconds: number,
    windowCount: number
  ): boolean => {
    if (idleWakeupEscalateWindowSeconds <= 0) {
      return false;
    }
    const rollingMinCount =
      idleWakeupEscalateConsecutive > 0 ? idleWakeupEscalateConsecutive : 2;
    const rollingCountThreshold = Math.max(
      IDLE_WAKEUP_ESCALATE_WINDOW_COUNT,
      rollingMinCount
    );
    const rollingCountMinSeconds = Math.min(
      idleWakeupEscalateWindowSeconds,
      Math.max(
        IDLE_WAKEUP_ESCALATE_WINDOW_COUNT_MIN_SECONDS,
        Math.floor(idleWakeupEscalateWindowSeconds / 2)
      )
    );
    return (
      (windowCount >= rollingMinCount &&
        windowSeconds >= idleWakeupEscalateWindowSeconds) ||
      (windowCount >= rollingCountThreshold &&
        windowSeconds >= rollingCountMinSeconds)
    );
  };
  const shouldEscalateIdleWakeup = (
    windowSeconds: number,
    windowCount: number
  ): boolean =>
    (idleWakeupEscalateConsecutive > 0 &&
      consecutiveIdleWakeups >= idleWakeupEscalateConsecutive) ||
    hasRollingIdleWaitThreshold(windowSeconds, windowCount);
  const resetIdleWaitStreak = (): void => {
    consecutiveIdleWakeups = 0;
    idleWaitScheduledSeconds = 0;
    for (const entry of idleWakeupHistory) {
      entry.inStreak = false;
    }
  };
  const clearIdleWaitHistory = (): void => {
    resetIdleWaitStreak();
    idleWakeupHistory.length = 0;
  };
  let cachedActiveWorkspaceId: string | undefined;
  let cachedActiveChecklistItemId: string | undefined;
  let cachedCompletedChecklistCount = 0;
  let cachedActiveDetour = false;
  let cachedUnfinishedRevisions = 0;
  const cachedBlockedChecklistItems = new Map<string, string>();
  let pendingFocusDrift:
    | {
        readonly targetItemId: string;
        readonly blockedNote: string;
        readonly activeItemId?: string;
        readonly at: number;
      }
    | undefined;
  let recentExecutionFailureAt: number | undefined;
  let lastPlanChurnEscalationAt: number | undefined;
  const syncActiveChecklistItem = (
    workspace: WorkingContext | null,
    forceReplace: boolean
  ): void => {
    if (workspace === null) {
      if (forceReplace) {
        if (cachedActiveWorkspaceId !== undefined) {
          clearIdleWaitHistory();
        }
        cachedActiveWorkspaceId = undefined;
        cachedActiveChecklistItemId = undefined;
        cachedCompletedChecklistCount = 0;
        cachedActiveDetour = false;
        cachedUnfinishedRevisions = 0;
        cachedBlockedChecklistItems.clear();
        pendingFocusDrift = undefined;
      }
      return;
    }
    if (!forceReplace && cachedActiveWorkspaceId !== workspace.workspaceId) {
      return;
    }
    if (workspace.lifecycle !== "open") {
      if (cachedActiveWorkspaceId !== undefined) {
        clearIdleWaitHistory();
      }
      cachedActiveWorkspaceId = undefined;
      cachedActiveChecklistItemId = undefined;
      cachedCompletedChecklistCount = 0;
      cachedActiveDetour = false;
      cachedUnfinishedRevisions = 0;
      cachedBlockedChecklistItems.clear();
      pendingFocusDrift = undefined;
      return;
    }
    const previousWorkspaceId = cachedActiveWorkspaceId;
    const previousCompletedCount = cachedCompletedChecklistCount;
    const workspaceChanged = previousWorkspaceId !== workspace.workspaceId;
    const nextCompletedCount = (workspace.checklist ?? []).filter(
      (item) => item.status === "done"
    ).length;
    if (
      previousWorkspaceId !== undefined &&
      (workspaceChanged || nextCompletedCount > previousCompletedCount)
    ) {
      clearIdleWaitHistory();
    }
    cachedActiveWorkspaceId = workspace.workspaceId;
    cachedCompletedChecklistCount = nextCompletedCount;
    cachedActiveChecklistItemId = workspace.checklist?.find(
      (item) => item.status === "active"
    )?.id;
    cachedActiveDetour = workspace.detour !== undefined;
    cachedUnfinishedRevisions = workspace.unfinishedRevisions ?? 0;
    cachedBlockedChecklistItems.clear();
    for (const item of workspace.checklist ?? []) {
      if (item.status === "blocked") {
        cachedBlockedChecklistItems.set(
          item.id,
          item.note?.trim() || item.text
        );
      }
    }
    if (
      pendingFocusDrift !== undefined &&
      (workspaceChanged ||
        !cachedBlockedChecklistItems.has(pendingFocusDrift.targetItemId))
    ) {
      pendingFocusDrift = undefined;
    }
  };
  const agenda = input.contextState?.enabled === false ? undefined : input.contextState?.agenda?.store;
  const workspaceSnapshots = new Map<SessionId, { active?: WorkingContext; project?: WorkingContext }>();
  const observeOpenWorkspaces = async (store: WorkingContextStore, sid: SessionId) => {
    // Each refresh owns its snapshot, so a slower read cannot replace a newer refresh.
    const snapshot = { ...workspaceSnapshots.get(sid) };
    workspaceSnapshots.set(sid, snapshot);
    const active = await store.getActive(sid);
    syncActiveChecklistItem(active, true);
    const project = await (active === null ? resolveOpenProject(store, sid) : resolveParentProject(store, sid, active))
      .catch(() => undefined);
    snapshot.active = active?.lifecycle === "open" ? active : undefined;
    snapshot.project = project?.lifecycle === "open" ? project : undefined;
    return active;
  };
  const readSpatialDwell = (sid: SessionId) => {
    if (input.host.readHealth().state !== "ready") return undefined;
    const snapshot = workspaceSnapshots.get(sid);
    const anchors = snapshot === undefined ? undefined : extractWorkspaceAnchorLocations(
      [snapshot.active, snapshot.project], { currentSpace: lastActorPosition?.spaceId },
    );
    return spatialDwellTracker.evaluate(clock(), anchors);
  };
  const readNearbyPatrolAnchors = (sid: SessionId) => {
    const position = lastActorPosition;
    if (position === undefined || clock() - position.observedAt > 300_000) return [];
    const snapshot = workspaceSnapshots.get(sid);
    if (snapshot === undefined) return [];
    return extractWorkspaceAnchorLocations([snapshot.active, snapshot.project], { currentSpace: position.spaceId })
      .map((anchor) => ({ ...anchor, distance: Math.hypot(anchor.coord[0] - position.x, anchor.coord[2] - position.z) }))
      .filter(({ distance }) => distance <= 24)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 4)
      .map(({ id, label, coord: [x, y, z], space }) => ({
        anchorId: id,
        label,
        coord: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) },
        ...(space === undefined ? {} : { spaceId: space }),
      }));
  };
  const refreshInvalidatedBlueprintPatrol = async (
    sid: SessionId,
    signal?: AbortSignal
  ) => {
    if (
      input.host.readHealth().state !== "ready" ||
      !cognition.needsBlueprintPatrolRefresh()
    ) {
      return;
    }
    await cognition.patrolCompletedBlueprints({
      force: true,
      anchors: readNearbyPatrolAnchors(sid),
      ...(signal === undefined ? {} : { signal }),
    }).catch(() => undefined);
  };
  const refreshObservationsBeforeRun = async (sid: SessionId) => {
    invalidateAdapterRunObservations();
    await verifyCarriedInventory();
    if (workspaceStore !== undefined) {
      await observeOpenWorkspaces(workspaceStore, sid).catch(() => undefined);
    }
    await refreshInvalidatedBlueprintPatrol(sid);
  };
  async function syncWorkspaceAgenda(updated: WorkingContext, previous: WorkingContext | null = null) {
    if (!agenda || updated.horizon === "project") return;
    const { agendaItemId, workspaceId } = updated;
    if (updated.lifecycle === "open") {
      if (previous?.agendaItemId && previous.agendaItemId !== agendaItemId) {
        await agenda.releaseWorkspace(workspaceId);
      }
      if (agendaItemId && (previous?.lifecycle !== "open" || previous.agendaItemId !== agendaItemId)) {
        await agenda.activateForWorkspace(agendaItemId, workspaceId);
      }
      return;
    }
    if (updated.lifecycle === "closed" && agendaItemId) {
      const nonDropped = (updated.checklist ?? []).filter(item => item.status !== "dropped");
      if (nonDropped.length > 0 && nonDropped.every(item => item.status === "done")) {
        const linked = await agenda.get(agendaItemId);
        if (linked?.status === "active" && linked.workspaceId === workspaceId) {
          const maxNoteChars = input.contextState?.agenda?.limits?.maxNoteChars ?? DEFAULT_AGENDA_LIMITS.maxNoteChars;
          const note = updated.summary.trim().slice(0, maxNoteChars);
          await agenda.setStatus(agendaItemId, "done", note ? { note } : undefined);
        }
      }
    }
    await agenda.releaseWorkspace(workspaceId);
  }
  async function retireClosedStageMemories(workspaceId: string): Promise<void> {
    if (cognition.memoryProvider.retire === undefined) return;
    await cognition.memoryProvider
      .retire(
        {
          relatedGoalId: workspaceId,
          onlyExpiring: true,
          reason: "stage closed",
        },
        {
          scope: input.resourceScope,
          actorId: input.profileId,
        },
      )
      .catch(() => undefined);
  }
  let pendingClosedStageBoundaryId: string | undefined;
  const observedWorkspaceStore: WorkingContextStore | undefined =
    workspaceStore === undefined
      ? undefined
      : {
          ...workspaceStore,
          async create(createInput) {
            const previous = agenda && createInput.select !== false
              ? await workspaceStore.getActive(createInput.sessionId)
              : null;
            const created = await workspaceStore.create(createInput);
            if (created.horizon !== "project" && created.lifecycle === "open") {
              pendingClosedStageBoundaryId = undefined;
            }
            if (previous && previous.horizon !== "project") {
              await agenda?.releaseWorkspace(previous.workspaceId).catch(() => undefined);
            }
            if (created.horizon !== "project" && created.agendaItemId) {
              await agenda?.activateForWorkspace(created.agendaItemId, created.workspaceId).catch(() => undefined);
            }
            if (createInput.select !== false) {
              syncActiveChecklistItem(created, true);
            }
            await observeOpenWorkspaces(workspaceStore, createInput.sessionId).catch(() => undefined);
            return created;
          },
          async update(updateInput) {
            const syncAgenda = agenda !== undefined &&
              (updateInput.lifecycle !== undefined || updateInput.agendaItemId !== undefined);
            const needPrevious = syncAgenda || updateInput.lifecycle === "closed";
            const previous = needPrevious ? await workspaceStore.get(updateInput.sessionId, updateInput.workspaceId) : null;
            const updated = await workspaceStore.update(updateInput);
            if (syncAgenda) await syncWorkspaceAgenda(updated, previous).catch(() => undefined);
            if (
              previous?.lifecycle !== "closed" &&
              updated.horizon === "stage" &&
              updated.lifecycle === "closed"
            ) {
              pendingClosedStageBoundaryId = updated.workspaceId;
              await retireClosedStageMemories(updated.workspaceId);
            }
            syncActiveChecklistItem(updated, false);
            await observeOpenWorkspaces(workspaceStore, updateInput.sessionId).catch(() => undefined);
            return updated;
          },
          async setLifecycle(lifecycleInput) {
            const previous = lifecycleInput.lifecycle === "closed"
              ? await workspaceStore.get(lifecycleInput.sessionId, lifecycleInput.workspaceId)
              : null;
            const updated = await workspaceStore.setLifecycle(lifecycleInput);
            await syncWorkspaceAgenda(updated).catch(() => undefined);
            if (
              previous?.lifecycle !== "closed" &&
              updated.horizon === "stage" &&
              updated.lifecycle === "closed"
            ) {
              pendingClosedStageBoundaryId = updated.workspaceId;
              await retireClosedStageMemories(updated.workspaceId);
            }
            syncActiveChecklistItem(updated, false);
            await observeOpenWorkspaces(workspaceStore, lifecycleInput.sessionId).catch(() => undefined);
            return updated;
          },
          async select(sid, wid, options) {
            const previous = agenda && await workspaceStore.getActive(sid);
            const selected = await workspaceStore.select(sid, wid, options);
            if (selected.horizon !== "project" && selected.lifecycle === "open") {
              pendingClosedStageBoundaryId = undefined;
            }
            if (previous && previous.workspaceId !== wid && previous.horizon !== "project") {
              await agenda?.releaseWorkspace(previous.workspaceId).catch(() => undefined);
            }
            if (selected.horizon !== "project" && selected.lifecycle === "open" &&
                selected.agendaItemId && previous?.workspaceId !== wid) {
              await agenda?.activateForWorkspace(selected.agendaItemId, wid).catch(() => undefined);
            }
            syncActiveChecklistItem(selected, true);
            await observeOpenWorkspaces(workspaceStore, sid).catch(() => undefined);
            return selected;
          },
          async getActive(sid) {
            const active = await observeOpenWorkspaces(workspaceStore, sid);
            syncActiveChecklistItem(active, true);
            return active;
          },
          async publishCandidate(sid, wid, operationId, receipt) {
            const updated = await workspaceStore.publishCandidate(
              sid,
              wid,
              operationId,
              receipt
            );
            syncActiveChecklistItem(updated, false);
            await observeOpenWorkspaces(workspaceStore, sid).catch(() => undefined);
            return updated;
          },
        };
  interface RunActionSample {
    readonly executionId: string;
    readonly skillId: string;
    readonly targetKey?: string;
    status: string;
    reason?: string;
  }
  interface RunHandoff {
    readonly trigger: string;
    readonly status: string;
    readonly actions: readonly RunActionSample[];
    readonly endedAt: number;
    readonly agentNote?: string;
  }
  let activeRunTrace:
    | {
        readonly runId: string;
        readonly trigger: string;
        readonly actions: RunActionSample[];
        readonly externalSignals: ContextSignal[];
        lastSkillThought?: string;
      }
    | undefined;
  const retirePeerChatForActiveRun = (runId?: string): void => {
    if (
      activeRunTrace === undefined ||
      (runId !== undefined && activeRunTrace.runId !== runId)
    ) {
      return;
    }
    for (
      let index = activeRunTrace.externalSignals.length - 1;
      index >= 0;
      index -= 1
    ) {
      if (activeRunTrace.externalSignals[index]?.source === "peer_chat") {
        activeRunTrace.externalSignals.splice(index, 1);
      }
    }
  };
  let lastRunHandoff: RunHandoff | undefined;
  const recentSubstantiveRuns: RunHandoff[] = [];
  const formatRunHandoff = (run: RunHandoff, maxChars = Infinity): string => {
    const trigger = truncateHandoffText(run.trigger, Math.floor(maxChars / 4));
    const head = `trigger=${trigger}; outcome=${run.status}; skillActions=`;
    const available = maxChars - head.length;
    const groups: { sample: RunActionSample; count: number }[] = [];
    for (const sample of run.actions) {
      const last = groups.at(-1);
      if (
        last?.sample.skillId === sample.skillId &&
        last.sample.targetKey === sample.targetKey &&
        last.sample.status === sample.status &&
        last.sample.reason === sample.reason
      ) {
        last.count += 1;
      } else {
        groups.push({ sample, count: 1 });
      }
    }
    const rendered = groups.map(({ sample, count }) => {
      const skill = sample.skillId.replace(/^(seq-[a-f0-9]{8})[a-f0-9]{24}$/, "$1");
      return {
        label: sample.targetKey === undefined ? skill : `${skill}@${sample.targetKey}`,
        result: `->${sample.status}${sample.reason === undefined ? "" : `:${sample.reason}`}${count > 1 ? ` x${count}` : ""}`,
      };
    });
    let actions = "none";
    const latest = rendered.at(-1);
    if (latest !== undefined) {
      // Keep the latest action label and result within budget even under long failure reasons.
      const omitted = "…, ";
      const latestBudget = Math.max(
        0,
        available - (rendered.length > 1 ? omitted.length : 0)
      );
      if (latest.label.length + latest.result.length <= latestBudget) {
        actions = latest.label + latest.result;
      } else if (latestBudget === 0) {
        actions = "";
      } else {
        const minLabel = Math.min(
          latest.label.length,
          Math.max(8, Math.floor(latestBudget / 2))
        );
        const labelBudget = Math.max(minLabel, latestBudget - latest.result.length);
        const label = truncateHandoffText(latest.label, Math.min(labelBudget, latestBudget));
        const resultBudget = Math.max(0, latestBudget - label.length);
        actions = label + (resultBudget > 0 ? truncateHandoffText(latest.result, resultBudget) : "");
      }
      let first = rendered.length - 1;
      while (first > 0) {
        const earlier = rendered[first - 1]!;
        const combined = `${earlier.label}${earlier.result}, ${actions}`;
        if (combined.length + (first > 1 ? omitted.length : 0) > available) break;
        actions = combined;
        first -= 1;
      }
      if (first > 0) actions = omitted + actions;
    }
    const noteBudget = available - actions.length - '; note=""'.length;
    const raw =
      run.agentNote === undefined || noteBudget <= 0
        ? head + actions
        : `${head}${actions}; note="${truncateHandoffText(JSON.stringify(run.agentNote).slice(1, -1), noteBudget)}"`;
    return maxChars === undefined ? raw : truncateHandoffText(raw, maxChars);
  };
  const captureSkillThought = (tool: RegisteredTool): RegisteredTool => {
    if (!ACTION_THOUGHT_TOOL_NAMES.has(tool.name)) return tool;
    return {
      ...tool,
      handler(args, context) {
        if (activeRunTrace?.runId === context.runId && typeof args.thought === "string") {
          const thought = normalizeHandoffNote(args.thought);
          if (thought !== undefined) activeRunTrace.lastSkillThought = thought;
        }
        if (
          tool.name === "skill__queue_next" &&
          (args.operation === undefined || args.operation === "set")
        ) {
          const rawSkill = args.skill;
          const queuedSkillId =
            typeof rawSkill === "string"
              ? (activeHandles?.resolveSkillRef(rawSkill, false)?.skillId ??
                rawSkill)
              : typeof rawSkill === "object" &&
                  rawSkill !== null &&
                  typeof (rawSkill as { readonly skillId?: unknown }).skillId ===
                    "string"
                ? (rawSkill as { readonly skillId: string }).skillId
                : undefined;
          if (queuedSkillId !== undefined && isChatSendSkillId(queuedSkillId)) {
            return Promise.resolve(tool.handler(args, context)).then((res) => {
              if (
                res.status !== "failed" &&
                res.status !== "cancelled" &&
                (res as { isError?: unknown })?.isError !== true
              ) {
                retirePeerChatForActiveRun(context.runId);
              }
              return res;
            });
          }
        }
        return tool.handler(args, context);
      },
    };
  };
  const beginRunHandoffTrace = (
    runId: string,
    trigger: {
      readonly type: string;
      readonly reason?: unknown;
      readonly event?: unknown;
      readonly externalExecutionId?: unknown;
    }
  ): void => {
    invalidateAdapterRunObservations();
    activeRunId = runId;
    activeRunModelCalls = 0;
    activeRunTrace = {
      runId,
      trigger: describeTriggerForHandoff(trigger),
      actions: [],
      externalSignals: [],
    };
  };
  const discardRunActionSample = (executionId: string): void => {
    if (activeRunTrace === undefined) return;
    const idx = activeRunTrace.actions.findIndex(
      (item) => item.executionId === executionId
    );
    if (idx >= 0) {
      activeRunTrace.actions.splice(idx, 1);
    }
  };
  const finishRunHandoffTrace = (
    runId: string,
    status: string,
    endedAt: number,
    fallbackTrigger: {
      readonly type: string;
      readonly reason?: unknown;
      readonly event?: unknown;
      readonly externalExecutionId?: unknown;
    },
    content?: string
  ): void => {
    const matched = activeRunTrace?.runId === runId ? activeRunTrace : undefined;
    const agentNote = normalizeHandoffNote(content) ?? matched?.lastSkillThought;
    const handoff = {
      trigger: matched?.trigger ?? describeTriggerForHandoff(fallbackTrigger),
      status,
      actions: (matched?.actions ?? []).slice(-3).map((item) => ({ ...item })),
      endedAt,
      ...(agentNote === undefined ? {} : { agentNote }),
    };
    lastRunHandoff = handoff;
    if (handoff.actions.length > 0 || handoff.agentNote !== undefined) {
      // Keep the same handoff in both views so late outcomes update the originating run.
      recentSubstantiveRuns.unshift(handoff);
      if (recentSubstantiveRuns.length > MAX_RECENT_SUBSTANTIVE_RUNS) {
        recentSubstantiveRuns.pop();
      }
    }
    if (matched !== undefined) {
      activeRunTrace = undefined;
    }
    if (activeRunId === runId) {
      invalidateAdapterRunObservations();
      activeRunId = undefined;
      activeRunModelCalls = 0;
    }
  };
  const hasReadOnlyBindings = (description: FixedExecutionDescription) => {
    const baseNodes = description.nodes.filter(node => node.kind === "base");
    return baseNodes.length > 0 && baseNodes.every(node => executionBindings.some(binding =>
      binding.bindingKey === node.base.implementation.bindingKey && binding.readOnly === true
    ));
  };
  const registerActiveExecMeta = (
    executionId: string,
    meta: ActiveExecutionMeta
  ): void => {
    if (activeExecMeta.size >= MAX_TRACKED_EXECUTIONS) {
      const oldest = activeExecMeta.keys().next().value;
      if (oldest !== undefined) activeExecMeta.delete(oldest);
    }
    const startPosition =
      meta.startPosition ??
      (lastActorPosition !== undefined && clock() - lastActorPosition.observedAt <= 120_000
        ? { ...lastActorPosition }
        : undefined);
    activeExecMeta.set(
      executionId,
      startPosition === undefined ? meta : { ...meta, startPosition }
    );
    if (meta.readOnlyOnly === true || isReadOnlyProbeSkillId(meta.skillId)) {
      if (readOnlyExecutionIds.size >= MAX_TRACKED_EXECUTIONS) {
        const oldest = readOnlyExecutionIds.values().next().value;
        if (oldest !== undefined) readOnlyExecutionIds.delete(oldest);
      }
      readOnlyExecutionIds.add(executionId);
    }
    if (!meta.standingOrder && activeRunTrace !== undefined) {
      if (activeRunTrace.actions.length >= 8) {
        activeRunTrace.actions.shift();
      }
      activeRunTrace.actions.push({
        executionId,
        skillId: meta.skillId,
        ...(meta.targetKey === undefined ? {} : { targetKey: meta.targetKey }),
        status: "running",
      });
    }
  };
  const consumeTerminalExecMeta = (
    executionId: string,
    status: string,
    summary: string,
    at: number
  ): void => {
    if (
      status !== "completed" &&
      status !== "failed" &&
      status !== "cancelled" &&
      status !== "unknown"
    ) {
      return;
    }
    const failureReason =
      status === "failed" ? extractFailureReasonCode(summary) : undefined;
    if (status === "failed") {
      recentExecutionFailureAt = at;
    }
    if (runningSkill?.executionId === executionId) {
      runningSkill = undefined;
    }
    const updateActionList = (
      items: readonly RunActionSample[] | undefined
    ): void => {
      if (items === undefined) return;
      for (const item of items) {
        if (item.executionId === executionId) {
          item.status = status;
          if (failureReason !== undefined) {
            item.reason = failureReason;
          }
        }
      }
    };
    updateActionList(activeRunTrace?.actions);
    updateActionList(lastRunHandoff?.actions);
    for (const run of recentSubstantiveRuns) {
      if (run !== lastRunHandoff) updateActionList(run.actions);
    }
    const meta = activeExecMeta.get(executionId);
    if (meta === undefined) return;
    activeExecMeta.delete(executionId);
    const { includesChatSend, readOnlyOnly, originRunId, standingOrder, startPosition, ...sampleMeta } = meta;
    const position = lastActorPosition;
    const displacementM =
      startPosition !== undefined &&
      position !== undefined &&
      position.observedAt >= startPosition.observedAt &&
      clock() - position.observedAt <= 120_000 &&
      position.spaceId === startPosition.spaceId
        ? Math.hypot(position.x - startPosition.x, position.z - startPosition.z)
        : undefined;
    const partialProgress =
      status === "failed" &&
      isMovementAction(meta.skillId) &&
      displacementM !== undefined &&
      displacementM >= PARTIAL_PROGRESS_DISPLACEMENT_M;
    const sample: ExecutionRepetitionSample = {
      ...sampleMeta,
      status,
      ...(failureReason === undefined ? {} : { reason: failureReason }),
      ...(partialProgress ? { partialProgress: true } : {}),
      at,
    };
    if (position !== undefined && input.host.readHealth().state === "ready" &&
        clock() - position.observedAt <= 120_000) {
      const insideActiveBlueprint = cognition.readActiveBlueprints().some(({ status, spaceId, bounds }) => {
        if (status !== "in_progress" ||
            (spaceId !== undefined && position.spaceId !== undefined && spaceId !== position.spaceId)) return false;
        return position.x >= bounds.min.x - 4 && position.x <= bounds.max.x + 4 &&
          position.y >= bounds.min.y - 4 && position.y <= bounds.max.y + 4 &&
          position.z >= bounds.min.z - 4 && position.z <= bounds.max.z + 4;
      });
      spatialDwellTracker.record({
        ...sample, status, position, spaceId: position.spaceId, insideActiveBlueprint,
        readOnly: readOnlyOnly === true || isReadOnlyProbeSkillId(meta.skillId),
      });
    }
    if (
      (status === "completed" || status === "unknown") &&
      meta.readOnlyOnly !== true &&
      !isReadOnlyProbeSkillId(meta.skillId)
    ) {
      cognition.invalidateBlueprintPatrol();
    }
    if (standingOrder) return;
    if (
      status === "completed" &&
      meta.readOnlyOnly !== true &&
      !isReadOnlyProbeSkillId(meta.skillId)
    ) {
      resetIdleWaitStreak();
    }
    if (status === "completed" && (isChatSendSkillId(meta.skillId) || includesChatSend === true)) {
      retirePeerChatForActiveRun(originRunId);
    }
    repetitionTracker.record(sample);
    const outcomeStatus = partialProgress
      ? "partial_progress"
      : status === "failed" && !isHardFailureSample(sample)
        ? "budget_stopped"
        : status;
    input.onExecutionOutcome?.({
      skillId: meta.skillId,
      status: outcomeStatus,
      at,
      repetitionDetected: repetitionTracker.signal(at) !== undefined,
      ...(displacementM === undefined ? {} : { displacementM }),
    });
  };
  const trialHintsFor = async (executionId: string, ref: SkillRef, reportedNotOk: boolean) => {
    const evidence = recordTerminalExecution(executionId);
    // Publication or revision may have changed the exact candidate during the trial.
    const view = await sessionRegistry.getExact(ref, skills.readerContext).catch(() => null);
    if (!view || view.releases.length > 0 ||
      view.lifecycle.filter(entry => entry.objectType === "candidate").at(-1)?.toStatus !== "open") return [];
    await evidence;
    if (reportedNotOk) return [
      `Candidate ${ref.skillId}@${ref.version} returned ok=false; inspect output/stopReason before promoting or revise via skill__author.`,
      "Candidate returned ok=false; inspect output/stopReason before promoting or revise via skill__author.",
    ];
    const id = JSON.stringify(executionId);
    const call = `skill__manage({ op: "promote_after_trial", payload: { executionId: ${id} } })`;
    return [
      `Candidate trial completed for ${ref.skillId}@${ref.version}. To promote it to an active release, call ${call}.`,
      `To promote this completed candidate, call ${call}.`,
      `Call skill__manage with op "promote_after_trial" and executionId ${id}.`,
      'Call skill__manage with op "promote_after_trial" and the executionId from this result.',
    ];
  };
  const withTerminalFacts = async <T extends { executionId: string; summary: string; snapshot?: { summary: string } }>(
    terminal: T, trial?: SkillRef,
  ): Promise<T> => {
    const material = await input.stores.materialStore.findByExecutionId(terminal.executionId).catch(() => null);
    const { startedAt, endedAt, output } = material?.report ?? {};
    const reading = typeof output === "object" && output !== null && !Array.isArray(output) ? output as Record<string, unknown> : undefined;
    const distance = reading?.travelledDistance;
    const hints = trial ? await trialHintsFor(terminal.executionId, trial, reading?.ok === false) : [];
    const summarize = (summary: string) => {
      let detail = hints.reduce((text, prior) => text.replaceAll(prior, ""), summary).trimEnd();
      const parts: string[] = [];
      if (typeof startedAt === "number" && typeof endedAt === "number" && endedAt - startedAt >= 1_000 && !/\belapsed\s*=/i.test(detail)) {
        parts.push(`elapsed=${Math.round((endedAt - startedAt) / 1_000)}s`);
      }
      if (typeof distance === "number" && Number.isFinite(distance) && distance >= 0.5 && !/\btravelled(?:Distance)?\s*=/i.test(detail)) {
        parts.push(`travelled=${Math.round(distance)}m`);
      }
      if (!parts.length && !hints.length && summary.length <= TERMINAL_SUMMARY_CHARS) return summary;
      // Keep a bracketed measurement suffix intact when replay adds a trial hint.
      const prior = /\s*\[((?:elapsed|travelled(?:Distance)?)\s*=[^\]\r\n]+)\]$/i.exec(detail);
      if (prior && [prior[1], ...parts].join(", ").length + 3 + (hints.at(-1)?.length ?? 0) <= TERMINAL_SUMMARY_CHARS) {
        parts.unshift(prior[1]);
        detail = detail.slice(0, prior.index);
      }
      const existing = [/\belapsed\s*=\s*[^\s,\];)]+/i, /\btravelled(?:Distance)?\s*=\s*[^\s,\];)]+/i]
        .flatMap(pattern => {
          const match = pattern.exec(detail);
          return match ? [{ start: match.index, token: match[0].replace(/[\],.;)]+$/, "") }] : [];
        });
      const terminalSuffix = () => {
        const telemetry = parts.length ? `[${parts.join(", ")}]` : "";
        const hint = hints.find(text => text.length + (telemetry ? telemetry.length + 1 : 0) <= TERMINAL_SUMMARY_CHARS);
        return [telemetry, hint].filter(Boolean).join(" ");
      };
      let suffix = terminalSuffix();
      let available = TERMINAL_SUMMARY_CHARS - suffix.length - Number(Boolean(suffix));
      if (detail.length <= available) return [detail, suffix].filter(Boolean).join(" ");

      // Reserve clipped tokens from right to left as each one shortens the detail budget.
      for (const { start, token } of existing.sort((a, b) => b.start - a.start)) {
        if (start + token.length <= available - 1) break;
        const telemetryLength = [token, ...parts].join(", ").length + 2;
        if (telemetryLength + (hints.length ? hints.at(-1)!.length + 1 : 0) > TERMINAL_SUMMARY_CHARS) continue;
        parts.unshift(token);
        detail = detail.slice(0, start);
        suffix = terminalSuffix();
        available = TERMINAL_SUMMARY_CHARS - suffix.length - 1;
      }
      const prefix = available > 0 ? `${detail.slice(0, available - 1).trimEnd()}…` : "";
      return [prefix, suffix].filter(Boolean).join(" ");
    };
    return { ...terminal, summary: summarize(terminal.summary),
      ...(terminal.snapshot && { snapshot: { ...terminal.snapshot, summary: summarize(terminal.snapshot.summary) } }) };
  };
  const executionPort: typeof rawExecutionPort = {
    binding: rawExecutionPort.binding,
    async start(request, signal) {
      const materialRef = deriveMaterialRef({
        sessionId: request.sessionId,
        idempotencyKey: request.idempotencyKey,
      });
      const material = await input.stores.materialStore.get(materialRef);
      const derivedRoot = request.capability === SKILL_EXECUTE_TOOL_NAME
        ? material?.description.nodes.find((node) =>
            node.kind === "derived" && skillRefIdentityKey(node.ref) === skillRefIdentityKey(material.description.root)
          )?.ref
        : undefined;
      if (derivedRoot !== undefined) {
        if (trialRoots.size >= MAX_TRACKED_EXECUTIONS) {
          const oldest = trialRoots.keys().next().value;
          if (oldest !== undefined) trialRoots.delete(oldest);
        }
        trialRoots.set(request.executionId, derivedRoot);
      }
      const targetKey =
        material === null
          ? undefined
          : extractGenericTargetKey(material.description.inputs);
      const includesChatSend =
        material?.description.nodes.some((node) =>
          isChatSendSkillId(node.ref.skillId)
        ) === true;
      const effectiveNodes =
        material === null
          ? []
          : material.description.nodes.filter(
              (node) => node.ref.namespace !== "ludens.sequence"
            );
      const readOnlyOnly =
        effectiveNodes.length > 0 &&
        effectiveNodes.every((node) =>
          isReadOnlyProbeSkillId(node.ref.skillId)
        );
      const originRunId = material?.origin?.runId;
      const meta =
        material === null
          ? undefined
          : {
              skillId: sequenceStepSignature(material.description),
              ...(targetKey === undefined ? {} : { targetKey }),
              ...(includesChatSend ? { includesChatSend: true } : {}),
              ...(readOnlyOnly || hasReadOnlyBindings(material.description) ? { readOnlyOnly: true } : {}),
              ...(originRunId !== undefined && originRunId.length > 0
                ? { originRunId }
                : {}),
            };
      if (meta !== undefined) {
        registerActiveExecMeta(request.executionId, meta);
      }
      let reply;
      try {
        reply = await rawExecutionPort.start(request, signal);
      } catch (error) {
        activeExecMeta.delete(request.executionId);
        readOnlyExecutionIds.delete(request.executionId);
        trialRoots.delete(request.executionId);
        discardRunActionSample(request.executionId);
        throw error;
      }
      if (reply.kind === "rejected") {
        activeExecMeta.delete(request.executionId);
        readOnlyExecutionIds.delete(request.executionId);
        trialRoots.delete(request.executionId);
        discardRunActionSample(request.executionId);
        if (
          input.skillMetrics !== undefined &&
          material !== null &&
          markMetricExecutionRecorded(request.executionId)
        ) {
          input.skillMetrics.recordMaterial(material, {
            executionId: request.executionId,
            coreSessionId: request.sessionId,
            rejected: { code: reply.code, reason: reply.reason },
          });
        }
        return reply;
      }
      if (
        (reply.snapshot.status === "running" || reply.snapshot.status === "queued") &&
        meta !== undefined &&
        activeExecMeta.has(request.executionId)
      ) {
        runningSkill = { executionId: request.executionId, skillLabel: meta.skillId };
      }
      consumeTerminalExecMeta(
        request.executionId,
        reply.snapshot.status,
        reply.snapshot.summary,
        clock()
      );
      if (
        reply.snapshot.status === "completed" ||
        reply.snapshot.status === "failed" ||
        reply.snapshot.status === "cancelled" ||
        reply.snapshot.status === "unknown"
      ) {
        recordTerminalExecution(request.executionId);
        await refreshInvalidatedBlueprintPatrol(request.sessionId, signal).catch(() => undefined);
        if (reply.snapshot.status !== "unknown") {
          reply = { ...reply, snapshot: await withTerminalFacts(reply.snapshot, reply.snapshot.status === "completed" ? derivedRoot : undefined) };
        }
        trialRoots.delete(request.executionId);
      }
      return reply;
    },
    async getStatus(executionId, signal) {
      const root = trialRoots.get(executionId);
      let reply = await rawExecutionPort.getStatus(executionId, signal);
      if (reply.kind === "known" && (reply.snapshot.status === "running" || reply.snapshot.status === "queued")) {
        return reply;
      }
      if (runningSkill?.executionId === executionId) runningSkill = undefined;
      if (reply.kind === "known") {
        consumeTerminalExecMeta(executionId, reply.snapshot.status, reply.snapshot.summary, clock());
        recordTerminalExecution(executionId);
        if (activeSessionIdForTail !== undefined) {
          await refreshInvalidatedBlueprintPatrol(activeSessionIdForTail, signal).catch(() => undefined);
        }
        if (reply.snapshot.status === "completed" || reply.snapshot.status === "failed" || reply.snapshot.status === "cancelled") {
          reply = { ...reply, snapshot: await withTerminalFacts(reply.snapshot, reply.snapshot.status === "completed" ? root : undefined) };
        }
        trialRoots.delete(executionId);
      }
      return reply;
    },
    cancel: (executionId, request, signal) =>
      rawExecutionPort.cancel(executionId, request, signal),
    subscribe: (listener) => rawExecutionPort.subscribe((event) => {
      invalidateAdapterRunObservations();
      const root = trialRoots.get(event.executionId);
      const status = event.snapshot?.status ?? event.type;
      if (status === "completed" || status === "failed" || status === "cancelled") {
        void withTerminalFacts(event, status === "completed" ? root : undefined).then((terminal) => {
          invalidateAdapterRunObservations();
          listener(terminal);
          trialRoots.delete(event.executionId);
        });
      } else {
        listener(event);
      }
    }),
  };

  const bindingReadOnlyCache = new Map<string, boolean>();
  const inspectBindingEntry = async (
    identity: BaseImplementationCatalogInput["entries"][number]["identity"],
    cacheBindings: boolean,
  ): Promise<{ readonly available: boolean; readonly readOnly?: boolean }> => {
    const key = `${identity.registrationId}\u0000${identity.bindingKey}`;
    const cached = bindingReadOnlyCache.get(key);
    if (cached !== undefined) {
      return { available: true, readOnly: cached };
    }
    try {
      const impl = await lease.skillAdapterPort.getBaseImplementation(identity);
      if (impl === null) {
        return { available: false };
      }
      const readOnly = impl.readOnly === true;
      if (cacheBindings) {
        bindingReadOnlyCache.set(key, readOnly);
      }
      return { available: true, readOnly };
    } catch {
      return { available: false };
    }
  };

  const envFor = async (cacheBindings = true): Promise<TrustedResolveEnvironment> => {
    const snapshot = await lease.skillAdapterPort.getEnvironment();
    const bindings = await Promise.all(
      input.baseImplementations.entries.map(async (entry) => {
        const state = await inspectBindingEntry(entry.identity, cacheBindings);
        return {
          implementationId: entry.identity.implementationId,
          implementationVersion: entry.identity.implementationVersion,
          bindingKey: entry.identity.bindingKey,
          available: state.available,
          ...(state.readOnly === undefined ? {} : { readOnly: state.readOnly }),
        };
      }),
    );
    return {
      actualGameVersion: snapshot.gameVersion,
      environmentRevision: snapshot.environmentRevision,
      allowedNamespaces: [...allowedNamespaces],
      bindings,
      authorization: {
        grantRef: input.primaryGrantRef,
        allowedNamespaces: [...allowedNamespaces],
      },
      budget: sessionBudget,
    };
  };

  const observer = observerState;
  const worldProvider = cognition.worldProvider;
  const snapshotDeclaration = environmentFacts.stateSnapshot;
  const snapshotCache = worldProvider !== undefined && snapshotDeclaration?.fields !== undefined
    ? createStateSnapshotCache(snapshotDeclaration, {
        freshnessPolicy: DEFAULT_WORLD_FRESHNESS_POLICY,
        offlineSince: input.offlineSince,
      })
    : undefined;
  let observationsClosed = false;
  const attachObservationFeed = (): (() => void) | undefined => {
    const subscribe = input.host.subscribeObservations?.bind(input.host);
    if (worldProvider === undefined || subscribe === undefined) return undefined;
    return startObservationFeed({
      host: {
        ...input.host,
        // Invalidate on receipt, before asynchronous world ingestion can lag a model call.
        subscribeObservations: (listener) => subscribe((batch) => {
          if (batch.observations.length > 0) invalidateAdapterRunObservations();
          listener(batch);
        }),
      },
      provider: worldProvider,
      scope: input.resourceScope,
      expectedAdapterId: input.module.descriptor.adapterId,
      world: {
        worldId: input.world.worldId,
        generation: input.world.generation,
      },
      onIngested: (result: WorldIngestionResult, batch: WorldObservationBatch) => {
        snapshotCache?.ingest(batch, result, worldProvider.identity.providerId);
        const self = snapshotDeclaration?.selfSubject;
        const dimension = snapshotDeclaration?.fields?.dimension;
        const posField = snapshotDeclaration?.fields?.position;
        const inventoryField = snapshotDeclaration?.fields?.inventory;
        const previousInventory = carriedInventory;
        batch.observations.forEach((observation, index) => {
          const { subject, property, origin } = observation;
          if (result.results[index]?.status !== "accepted" ||
            (origin !== "observed" && origin !== "reported")) return;
          const subjectId = subject.kind === "object" ? subject.objectId : subject.entityId;
          const onSelf = self !== undefined && subject.kind === self.kind && subjectId === self.id;
          const qualifiedName = `${property.namespace}:${property.name}`;
          const isInventory = onSelf && (inventoryField === qualifiedName || inventoryField === property.name);
          if (observation.kind === "retraction") {
            if (isInventory && observation.targetObservationId === carriedInventory?.observationId) carriedInventory = undefined;
            return;
          }
          const isSpace = dimension !== undefined
            ? property.name === dimension || qualifiedName === dimension
            : onSelf && (property.name === "dimension" || property.name === "space");
          const { value } = observation;
          if (isInventory) {
            const observedAt = observation.observedAt ?? observation.assertedAt ?? observation.recordedAt;
            if (observedAt >= lastInventoryObservedAt) {
              lastInventoryObservedAt = observedAt;
              const counts = value.type === "string" || value.type === "json" ? parseCarriedInventory(value.value) : undefined;
              carriedInventory = counts === undefined ? undefined : { counts, observedAt, observationId: observation.observationId };
            }
          }
          if (isSpace && "value" in value && typeof value.value === "string") observeSpaceId(value.value);
          const isPosition = posField !== undefined
            ? (self === undefined || onSelf) && (property.name === posField || qualifiedName === posField)
            : onSelf && property.name === "position";
          if (!isPosition) return;
          const coords = value.type === "string" ? parsePosition3D(value.value)
            : value.type === "json" && value.value !== null && typeof value.value === "object"
              ? parsePosition3D(JSON.stringify(value.value))
              : undefined;
          if (coords === undefined) return;
          const [x, y, z] = coords;
          lastActorPosition = {
            x, y, z,
            observedAt: observation.observedAt ?? observation.recordedAt,
            ...(lastDimension === undefined || lastDimension === "unknown" ? {} : { spaceId: lastDimension }),
          };
        });
        if (previousInventory !== carriedInventory) void verifyCarriedInventory();
        observer.push({
          kind: "observation_ingested",
          at: clock(),
          payload: { result, batch },
        });
      },
      onError: (error: unknown, batch: WorldObservationBatch) =>
        observer.push({
          kind: "observation_ingest_failed",
          at: clock(),
          payload: { error: String(error), cursor: batch.cursor },
        }),
      onRejected: (reason: string, batch: WorldObservationBatch) =>
        observer.push({
          kind: "observation_rejected",
          at: clock(),
          payload: { reason, cursor: batch.cursor },
        }),
    });
  };
  stopObservations = attachObservationFeed();
  let lastExplosionAt = -Infinity;
  let lastBlueprintCompletedAt = -Infinity;
  const isExplosionEventName = (event: unknown): boolean =>
    typeof event === "string" && event.toLowerCase().includes("explosion");
  stopExecution = input.stores.l4.subscribe((event) => {
    invalidateAdapterRunObservations();
    // Material progress contains direct step receipts. Operation pulses can
    // describe nested calls and must not overwrite this session's receipts.
    if (event.type === "progress" && event.status === "running" && event.progress === undefined) {
      const meta = activeExecMeta.get(event.executionId);
      if (meta) {
        const receiptSummary = trimRedundantExecutionPrefix(event.executionId, event.status, event.summary);
        if (receiptSummary) activeExecMeta.set(event.executionId, { ...meta, receiptSummary });
      }
    }
    if (
      event.type === "completed" ||
      event.type === "failed" ||
      event.type === "cancelled" ||
      event.status === "unknown"
    ) {
      if (event.status !== "completed") trialRoots.delete(event.executionId);
      consumeTerminalExecMeta(
        event.executionId,
        event.status,
        event.summary,
        event.occurredAt
      );
      recordTerminalExecution(event.executionId);
    }
    observer.push({
      kind: `execution:${event.type}`,
      at: event.occurredAt,
      payload: event,
    });
  });

  const readNearbyBlueprintFilter = () => {
    if (input.host.readHealth().state !== "ready" || lastActorPosition === undefined ||
      clock() - lastActorPosition.observedAt > BLUEPRINT_OBSERVATION_MAX_AGE_MS ||
      (lastActorPosition.spaceId !== undefined && lastDimension !== undefined && lastDimension !== "unknown" &&
        lastActorPosition.spaceId !== lastDimension)
    ) return undefined;
    return {
      ...(lastDimension === undefined ? {} : { spaceId: lastDimension }),
      actorPosition: lastActorPosition,
    };
  };
  const readNearbyApronReports = (): readonly FacilityApronReport[] => {
    const filter = readNearbyBlueprintFilter();
    return filter === undefined ? [] : cognition.readFacilityApronReports(filter);
  };
  const readNearbyCultivationReports = (): readonly BlueprintCultivationReport[] => {
    const filter = readNearbyBlueprintFilter();
    return filter === undefined ? [] : cognition.readBlueprintCultivationReports(filter);
  };
  const hasPositionField = snapshotDeclaration?.fields?.position !== undefined;
  const readNearbyIntegrityAlerts = (): readonly BlueprintIntegrityAlert[] => {
    if (!hasPositionField) {
      return input.host.readHealth().state !== "ready"
        ? []
        : cognition.readBlueprintIntegrityAlerts(
            lastDimension === undefined ? undefined : { spaceId: lastDimension }
          );
    }
    const filter = readNearbyBlueprintFilter();
    return filter === undefined ? [] : cognition.readBlueprintIntegrityAlerts(filter);
  };
  const DORMANT_BLUEPRINT_WINDOW_MS = 30 * 60_000;
  const stageReferencesBlueprint = (
    stage: WorkingContext | undefined,
    blueprintId: string
  ): boolean => {
    if (stage === undefined || stage.lifecycle !== "open") return false;
    if (stage.goalKind === "construction") return true;
    if (stage.goal?.includes(blueprintId) || stage.summary.includes(blueprintId)) return true;
    return (stage.checklist ?? []).some(
      (item) => item.status !== "dropped" && (item.text.includes(blueprintId) || item.note?.includes(blueprintId))
    );
  };
  const readNearbyActiveBlueprints = (
    sid?: SessionId,
    alertIds?: ReadonlySet<string>
  ): readonly SpatialBlueprintRecord[] => {
    let records: readonly SpatialBlueprintRecord[];
    if (!hasPositionField) {
      records =
        input.host.readHealth().state !== "ready"
          ? []
          : cognition.readActiveBlueprints(
              lastDimension === undefined ? undefined : { spaceId: lastDimension }
            );
    } else {
      const filter = readNearbyBlueprintFilter();
      records = filter === undefined ? [] : cognition.readActiveBlueprints(filter);
    }
    if (records.length === 0) return records;
    const now = clock();
    const activeStage = sid === undefined ? undefined : workspaceSnapshots.get(sid)?.active;
    return records.filter(
      (record) =>
        alertIds?.has(record.blueprintId) === true ||
        now - record.updatedAt <= DORMANT_BLUEPRINT_WINDOW_MS ||
        stageReferencesBlueprint(activeStage, record.blueprintId)
    );
  };

  const resourceBinding: ResourceBinding = {
    adapterId: input.module.descriptor.adapterId,
    worldKey: input.world.worldKey,
    executionBindingKey: deriveExecutionBindingKey(input.binding),
  };
  const workspacePlanningPackage = {
    manifest: {
      id: "workspace-planning",
      version: "1.0.0",
      title: "Workspace planning",
      description:
        "Maintain active goal, incremental checklist, reusable anchors, resource needs, and temporary detours via context__workspace.",
      tags: ["context", "workspace", "planning"],
      toolNames: ["context__workspace"],
      quickGuide:
        `context__workspace links a stage to its project via parentWorkspaceId. ${STAGE_LEDGER_GUIDE} Updates take workspaceId and expectedRevision. milestoneOps (add, activate, mark_done, defer, drop) and checklistOps support incremental changes, including activate for the current item [>] or deferring a blocked milestone and adding an intermediate prerequisite milestone when capabilities or reserves prove insufficient. workspace.needs compares budgets with carried, verified stored, and remembered (unverified) quantities. You can size a resupply trip using round-trip distance and time, the Gathering burn-rate fact, stack headroom, and tool wear. Anchors can mark route junctions, portals, bridges, tunnels, shafts, and frontiers. On close, promoteToParent preserves reusable routes. You may follow one to its frontier and weigh the Exploration drain fact and revisited sectors before extending it. setDetour accepts resumeAnchorId and clearDetour ends the detour.${blueprintsEnabled ? " The spatial-blueprint package provides blueprint__design and blueprint__plan for multi-cell layouts." : ""}`,
      documents: [],
    },
    documents: [],
  };
  const spatialBlueprintPackage = {
    manifest: {
      id: "spatial-blueprint",
      version: "1.0.0",
      title: "Spatial blueprint planning",
      description:
        "Design 3D terraces, enclosures, frames, access stairs, ramps, bridges, and portal/anchor landing pads. blueprint__design runs in the background. blueprint__plan slices reachable steps and reconciles construction and repairs.",
      tags: [
        "blueprint",
        "design",
        "architect",
        "build",
        "construction",
        "structure",
        "frame",
        "layout",
        "plot",
        "leveling",
        "maintenance",
        "planning",
        "spatial",
      ],
      toolNames: ["blueprint__design", "blueprint__plan"],
      quickGuide:
        "blueprint__design covers shelters, enclosures, irrigated plots, access stairs, ramps, bridges, portal/anchor landing pads, grading. " +
        "Also fits compact temporary shelters, multi-layer walls/roofs, and half-built sites (observed already-placed cells reconcile as matched) when manual placement faces body-overlap, support-face visibility, or roof-vantage limits. " +
        "Runs in the background without blocking ongoing actions and notifies automatically on completion. Uses observed site terrain and game rules to check multi-material 3D blueprints (≤16,384 cells, optional properties, resumable route.phases). " +
        "Use a 1–2 cell margin and observed pit depth in siteBounds at foundations/doorways. " +
        "Observed open, low-relief ground reduces clearing and backfill volume on larger footprints. " +
        "Stepped stairs/ramps reserve 2-cell overhead clearance per 1-cell tread. Temporary 1x1 columns obstruct paths until cleared. " +
        "Model existing portal/frame/support blocks in siteBounds so observed matches reconcile as matched. Include structure and subgrade for future damage patrol. " +
        "Cultivated plots can declare irrigated substrate and empty overhead clearance without locking crop counts to current seeds. " +
        "Upkeep patrol tracks bare substrate, mature crops, and structural damage without restricting crop choice. " +
        "status/list_jobs show interrupted jobs. " +
        'blueprint__plan next_batch (default 8, max 16) gives reachable steps, visible {support, face}, needsVantageSample, materialProgress via actorEyePosition. ' +
        'Remove temporary step-up supports or pillars in final cleanup. Re-observe and verify via blueprint__plan(operation:"reconcile") (counts.misplaced = 0, saved misplacedCells: 0). ' +
        "Inspect with get_phase, pause/resume work, abandon/delete plans. " +
        'If reconcile or next_batch reports canComplete: true, operation:"complete" allows isolated sealed or minor unreachable cells; optional apron_batch plans read-only perimeter fill/clear steps.',
      documents: [],
    },
    documents: [],
  };
  const memoryProviderId = cognition.memoryProvider.identity.providerId;
  const memoryAccessPackage = {
    manifest: {
      id: "memory-access",
      version: "1.0.0",
      title: "Long-term memory recording",
      description:
        "Persist durable cross-session observations, lessons, storage notes, and economic/route cost-yield facts via memory__record and memory__retire.",
      tags: ["memory", "record", "storage", "lessons"],
      toolNames: ["memory__record", "memory__retire"],
      quickGuide:
        `memory__record saves cross-session observations and lessons with kind (experience|semantic|procedural), claim (fact|interpretation|summary|hypothesis), optional volatility ('durable' vs 'volatile' for depletable/transient snapshots), and optional supersedes (doc_... handle from Refs: on recalled [memory] entries or resource__query). Verify mechanics via resource__query(source:'knowledge') before claim:'fact'; scope cost/ROI as hypothesis. Use memory__retire(target: 'doc_...', reason) to soft-retire a disproven or stale memory without writing a placeholder. Recall memories with resource__query (provider ${memoryProviderId}; returns short ref and relative age). ${STAGE_LEDGER_GUIDE} For explicit stock-gap or candidate trade-off analysis, load cognitive-learning (cognitive__analyze) on demand.`,
      documents: [],
    },
    documents: [],
  };
  const preloadedPackageIds = [
    ...new Set([
      "skill-access",
      "resource-access",
      "workspace-planning",
      "memory-access",
      ...(blueprintsEnabled ? ["spatial-blueprint"] : []),
      ...(input.additionalPreloadedPackageIds ?? []),
    ]),
  ];
  const toolPackages =
    input.toolPackages ?? {
      mode: "progressive" as const,
      packages: [
        ...createReferenceToolPackages(),
        ...createCognitiveLearningToolPackages(),
        createSkillToolPackage({ skillDerivationEnabled }),
        workspacePlanningPackage,
        memoryAccessPackage,
        ...(blueprintsEnabled ? [spatialBlueprintPackage] : []),
        ...(input.additionalToolPackages ?? []),
      ],
      // Preload baseline skill/resource/workspace/memory/spatial packages plus
      // lightweight caller-supplied packages for prompt-cache stability.
      // Raise active-package and schema/guidance limits so on-demand
      // system_tools__load of context-management, cognitive-learning, or
      // reflex succeeds without hitting default disclosure caps.
      preloadedPackageIds,
      limits: {
        maxVisibleTools: 48,
        maxActivePackages: 12,
        maxGuidanceTokens: 4_000,
        maxQuickGuideChars: 10_000,
        maxSchemaTokens: 48_000,
      },
      residentToolNames: [
        "skill__execute",
        "skill__sequence",
        "skill__status",
        "skill__cancel",
        "skill__result",
        "capability__list",
        "resource__query",
        "resource__read",
        WORLD_STATUS_TOOL_NAME,
        "reasoning__request_mode",
        ...(input.additionalResidentToolNames ?? []),
      ],
    };
  // Memory/knowledge views serve explicit resource queries; automatic
  // retrieval keeps using the caller's P3 ports.
  const resourceOnlyProviders = cognition.providers.filter(
    (provider) => provider.kind === "memory" || provider.kind === "knowledge"
  );
  const generalProviders = cognition.providers.filter(
    (provider) => provider.kind !== "memory" && provider.kind !== "knowledge"
  );
  const readRunObservations =
    input.host.readRunObservations?.bind(input.host);
  const readProgressionSignal = (): ContextSignal | undefined => {
    const progression = input.host.readProgression?.();
    if (
      progression !== undefined &&
      (progression.status === "available" ||
        progression.status === "partial") &&
      (progression.presentation === "counts" ? progression.tracks.length > 0 : progression.total > 0)
    ) {
      const trackParts = progression.tracks
        .slice(0, 6)
        .map((track) => progression.presentation === "counts"
          ? `${track.label} ${track.reached}`
          : `${track.label} ${track.reached}/${track.total}`)
        .join("; ");
      const recent =
        progression.recentUnlocks !== undefined &&
        progression.recentUnlocks.length > 0
          ? ` | recent: ${progression.recentUnlocks.slice(-3).join(", ")}`
          : "";
      const partialTag =
        progression.status === "partial" ? ", partial" : "";
      return {
        id: "adapter:progression",
        kind: "observation",
        anchorScope: "run",
        summary: progression.presentation === "counts"
          ? `Observed counts${partialTag}: ${trackParts}${recent}`
          : `Game progression (observed milestones${partialTag}, reference facts only — not mandatory goals): ${progression.reached}/${progression.total} reached${trackParts.length > 0 ? ` | ${trackParts}` : ""}${recent}`,
        source: "game_progression",
        createdAt: progression.observedAt,
      };
    }
    return undefined;
  };
  const hasQueueNext = input.additionalTools?.some((tool) => tool.name === "skill__queue_next");
  interface CachedStandingReflex {
    readonly id: string;
    readonly eventType: string;
    readonly skillId: string;
    readonly note?: string;
    readonly createdAt?: number;
    readonly expiresAt: number;
    readonly maxTriggers: number;
    readonly triggerCount: number;
    readonly preemptedCount: number;
    readonly lastTriggeredAt?: number;
    readonly expiryNotifiedAt?: number;
  }
  const RECENTLY_EXPIRED_REFLEX_WINDOW_MS = 30 * 60_000;
  const MAX_RECENTLY_EXPIRED_REFLEXES = 3;
  const parseReflexOrders = (content: string | undefined): readonly CachedStandingReflex[] | undefined => {
    if (typeof content !== "string" || content.length === 0) return undefined;
    try {
      const parsed: unknown = JSON.parse(content);
      if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { orders?: unknown }).orders)) {
        return undefined;
      }
      const orders: CachedStandingReflex[] = [];
      for (const entry of (parsed as { orders: unknown[] }).orders) {
        if (typeof entry !== "object" || entry === null) continue;
        const record = entry as Record<string, unknown>;
        const skill = record.skill;
        const summarySkills = Array.isArray(record.summarySkills)
          ? record.summarySkills.filter((item): item is string => typeof item === "string" && item.length > 0)
          : [];
        const skillId =
          typeof record.skillLabel === "string" && record.skillLabel.length > 0
            ? record.skillLabel
            : summarySkills.length > 0
              ? summarySkills.join("+")
              : typeof skill === "object" && skill !== null && typeof (skill as Record<string, unknown>).skillId === "string"
                ? ((skill as Record<string, unknown>).skillId as string)
                : undefined;
        const note =
          typeof record.note === "string" && record.note.trim().length > 0
            ? record.note.trim()
            : undefined;
        if (
          typeof record.id === "string" &&
          typeof record.eventType === "string" &&
          skillId !== undefined &&
          typeof record.expiresAt === "number" &&
          typeof record.maxTriggers === "number" &&
          typeof record.triggerCount === "number"
        ) {
          orders.push({
            id: record.id,
            eventType: record.eventType,
            skillId,
            ...(note === undefined ? {} : { note }),
            ...(typeof record.createdAt === "number" ? { createdAt: record.createdAt } : {}),
            expiresAt: record.expiresAt,
            maxTriggers: record.maxTriggers,
            triggerCount: record.triggerCount,
            preemptedCount: typeof record.preemptedCount === "number" ? record.preemptedCount : 0,
            ...(typeof record.lastTriggeredAt === "number"
              ? { lastTriggeredAt: record.lastTriggeredAt }
              : {}),
            ...(typeof record.expiryNotifiedAt === "number"
              ? { expiryNotifiedAt: record.expiryNotifiedAt }
              : {}),
          });
        }
      }
      return orders;
    } catch {
      return undefined;
    }
  };
  const reflexListTool = input.additionalTools?.find(
    (tool) => tool.name === REFLEX_TOOL_NAMES.list
  );
  let cachedReflexOrders: readonly CachedStandingReflex[] | undefined;
  const refreshReflexCache = async (): Promise<void> => {
    if (reflexListTool === undefined || activeSessionIdForTail === undefined) return;
    try {
      const res = await reflexListTool.handler(
        { includeExpired: true },
        {
          sessionId: activeSessionIdForTail,
          runId: "reflex-cache" as RunId,
          turnId: "reflex-cache" as TurnId,
          toolCallId: "reflex-cache" as ToolCallId,
          signal: new AbortController().signal,
        }
      );
      const parsed = parseReflexOrders(res.content);
      if (parsed !== undefined) {
        cachedReflexOrders = parsed;
      }
    } catch {
      // Cache refresh is best-effort and must never disrupt runtime execution.
    }
  };
  const hasScheduleWakeupTool =
    input.additionalTools?.some((tool) => tool.name === SCHEDULE_WAKEUP_TOOL_NAME) === true;
  const wrappedAdditionalTools: readonly RegisteredTool[] =
    input.additionalTools === undefined
      ? []
      : input.additionalTools.map((tool) => {
          if (tool.name === REFLEX_TOOL_NAMES.list) {
            return {
              ...tool,
              async handler(args, context) {
                const res = await tool.handler(args, context);
                const parsed = parseReflexOrders(res.content);
                if (parsed !== undefined) {
                  const includeExpired =
                    typeof args === "object" &&
                    args !== null &&
                    (args as { includeExpired?: unknown }).includeExpired === true;
                  if (includeExpired || cachedReflexOrders === undefined) {
                    cachedReflexOrders = parsed;
                  } else {
                    const seenIds = new Set(parsed.map((order) => order.id));
                    const now = clock();
                    const unobserved = input.readUnobservedIntervals?.();
                    const retainedExpired = cachedReflexOrders.filter(
                      (order) =>
                        !seenIds.has(order.id) &&
                        !isStandingOrderActive(order, now, unobserved)
                    );
                    cachedReflexOrders = [...parsed, ...retainedExpired];
                  }
                }
                return res;
              },
            };
          }
          if (tool.name === REFLEX_TOOL_NAMES.clear) {
            return {
              ...tool,
              async handler(args, context) {
                const res = await tool.handler(args, context);
                if (res.status === "completed") {
                  await refreshReflexCache();
                }
                return res;
              },
            };
          }
          if (tool.name === SCHEDULE_WAKEUP_TOOL_NAME) {
            return {
              ...tool,
              async handler(args, context) {
                const res = await tool.handler(args, context);
                const rawAfter =
                  typeof args === "object" && args !== null && !Array.isArray(args)
                    ? (args as Record<string, unknown>).afterSeconds
                    : undefined;
                if (res.status === "completed") {
                  const now = clock();
                  const replacedId =
                    typeof res.metadata?.replacedId === "string"
                      ? res.metadata.replacedId
                      : undefined;
                  if (replacedId !== undefined) {
                    const replacedEntry = idleWakeupHistory.find(
                      (entry) => entry.id === replacedId
                    );
                    if (
                      replacedEntry !== undefined &&
                      !replacedEntry.fired &&
                      now > replacedEntry.at &&
                      now < replacedEntry.dueAt
                    ) {
                      const actualSeconds = Math.min(
                        replacedEntry.seconds,
                        Math.max(0, Math.round((now - replacedEntry.at) / 1_000))
                      );
                      const reduced = replacedEntry.seconds - actualSeconds;
                      replacedEntry.seconds = actualSeconds;
                      if (reduced > 0) {
                        if (replacedEntry.inStreak) {
                          idleWaitScheduledSeconds = Math.max(
                            0,
                            idleWaitScheduledSeconds - reduced
                          );
                        }
                        input.onIdleWaitRecorded?.(-reduced * 1_000, now);
                      }
                    }
                  }
                  if (
                    typeof rawAfter === "number" &&
                    Number.isFinite(rawAfter) &&
                    rawAfter > 0
                  ) {
                    const rounded = Math.round(rawAfter);
                    const wakeupId =
                      typeof res.metadata?.wakeupId === "string"
                        ? res.metadata.wakeupId
                        : undefined;
                    const dueAt =
                      typeof res.metadata?.at === "number" &&
                      Number.isFinite(res.metadata.at)
                        ? res.metadata.at
                        : now + rounded * 1_000;
                    consecutiveIdleWakeups += 1;
                    idleWaitScheduledSeconds += rounded;
                    input.onIdleWaitRecorded?.(rounded * 1_000, now);
                    idleWakeupHistory.push({
                      ...(wakeupId === undefined ? {} : { id: wakeupId }),
                      at: now,
                      dueAt,
                      seconds: rounded,
                      inStreak: true,
                      fired: false,
                    });
                    const { seconds: windowSeconds, count: windowCount } =
                      readWindowIdleWait(now);
                    if (
                      windowCount >= 2 &&
                      typeof res.content === "string" &&
                      res.content.startsWith("{")
                    ) {
                      try {
                        const parsed: unknown = JSON.parse(res.content);
                        if (
                          typeof parsed === "object" &&
                          parsed !== null &&
                          !Array.isArray(parsed)
                        ) {
                          return {
                            ...res,
                            content: JSON.stringify({
                              ...(parsed as Record<string, unknown>),
                              recentIdleWait: {
                                windowMinutes: Math.round(
                                  IDLE_WAKEUP_WINDOW_MS / 60_000
                                ),
                                wakeups: windowCount,
                                totalScheduledSeconds: windowSeconds,
                                consecutiveWakeups: consecutiveIdleWakeups,
                              },
                            }),
                          };
                        }
                      } catch {
                        // Preserve original wakeup tool response if non-JSON.
                      }
                    }
                  }
                }
                return res;
              },
            };
          }
          return captureSkillThought(tool);
        });
  let activeHandles: Pick<ToolHandleStore, "resolveSkillRef"> | undefined;
  const candidateReminders: ContextSignal[] = [];
  const resolveMetricSkill = (id: string) => activeHandles?.resolveSkillRef(id, false);
  let activeWakeupSignals:
    | {
        readonly runId: string;
        drained?: readonly ContextSignal[];
      }
    | undefined;
  const recordIncrementalExecution = (executionId: string): void => {
    const metrics = input.skillMetrics;
    const sessionId = activeSessionIdForTail;
    if (metrics === undefined || sessionId === undefined) return;
    if (recordedMetricExecutions.get(executionId) === "terminal") return;

    const pending = pendingMetricReads.get(executionId);
    const task = (pending ?? Promise.resolve())
      .then(async () => {
        if (recordedMetricExecutions.get(executionId) === "terminal") return;
        const material = await input.stores.materialStore.findByExecutionId(executionId);
        if (
          material === null ||
          material.sessionId !== sessionId ||
          material.report.status !== "running" ||
          material.report.calls.length === 0
        ) {
          return;
        }
        const queuedOrigin = queuedExecSource.get(executionId);
        metrics.recordMaterial(material, {
          executionId,
          coreSessionId: material.sessionId,
          incremental: true,
          ...(queuedOrigin?.runId === undefined
            ? {}
            : { runId: queuedOrigin.runId }),
          ...(queuedOrigin?.turnId === undefined
            ? {}
            : { turnId: queuedOrigin.turnId }),
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (pendingMetricReads.get(executionId) === task) pendingMetricReads.delete(executionId);
      });
    pendingMetricReads.set(executionId, task);
  };
  const recordTerminalExecution = (executionId: string): Promise<void> | undefined => {
    invalidateAdapterRunObservations();
    const metrics = input.skillMetrics;
    const sessionId = activeSessionIdForTail;
    if (sessionId === undefined) return;

    const pending = pendingMetricReads.get(executionId);
    const task = (pending ?? Promise.resolve())
      .then(async () => {
        if (
          recordedEvidenceExecutions.has(executionId) &&
          (metrics === undefined || recordedMetricExecutions.get(executionId) === "terminal")
        ) return;
        const material = await input.stores.materialStore.findByExecutionId(executionId);
        if (material === null || material.sessionId !== sessionId) {
          return;
        }
        const materialEffectiveNodes = material.description.nodes.filter(
          (node) => node.ref.namespace !== "ludens.sequence"
        );
        const materialReadOnlyOnly =
          materialEffectiveNodes.length > 0 &&
          materialEffectiveNodes.every((node) =>
            isReadOnlyProbeSkillId(node.ref.skillId)
          );
        const completedMutatingSkill =
          material.report.status === "completed" &&
          !materialReadOnlyOnly &&
          !isReadOnlyProbeSkillId(material.report.root.skillId);
        if (completedMutatingSkill) {
          resetIdleWaitStreak();
          cognition.invalidateBlueprintPatrol();
        }
        const { status } = material.report;
        if (
          (status === "completed" || status === "failed" || status === "cancelled") &&
          !recordedEvidenceExecutions.has(executionId)
        ) {
          await skills.recordExecutionEvidence(executionId, sessionId).then(() => {
            if (recordedEvidenceExecutions.size >= 512) {
              const oldest = recordedEvidenceExecutions.values().next().value!;
              recordedEvidenceExecutions.delete(oldest);
            }
            recordedEvidenceExecutions.add(executionId);
          }, () => undefined);
        }
        const phase =
          status === "unknown" ? "unknown" : "terminal";
        if (metrics === undefined || !markMetricExecutionRecorded(executionId, phase)) {
          return;
        }
        const queuedOrigin = queuedExecSource.get(executionId);
        if (phase === "terminal") {
          queuedExecSource.delete(executionId);
        }
        metrics.recordMaterial(material, {
          executionId,
          coreSessionId: material.sessionId,
          ...(queuedOrigin?.runId === undefined
            ? {}
            : { runId: queuedOrigin.runId }),
          ...(queuedOrigin?.turnId === undefined
            ? {}
            : { turnId: queuedOrigin.turnId }),
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (pendingMetricReads.get(executionId) === task) pendingMetricReads.delete(executionId);
      });
    pendingMetricReads.set(executionId, task);
    return task;
  };
  const runtimeOptions = {
    model: input.model,
    maxLengthRetries: 2,
    storage: input.stores.sessionStorage,
    prompts: stableSkillCatalogPrompts(
      input.prompts,
      formatBaseSkillCatalog(activeBaseCatalogEntries, undefined, baseCatalogTypeAliases),
    ),
    profiles: input.profiles,
    // Repetition and spatial dwell observations are available in the runtime context tail.
    runObservations: {
      read: ({ sessionId, reasoningMode }): readonly ContextSignal[] => {
        const ready = input.host.readHealth().state === "ready";
        if (ready && blueprintsEnabled) {
          void cognition.patrolCompletedBlueprints({ anchors: readNearbyPatrolAnchors(sessionId) }).catch(() => undefined);
        }
        let adapterObservations = cachedAdapterRunObservations;
        let progressionSignal = cachedAdapterProgression?.signal;
        if (
          !ready ||
          activeRunModelCalls === 0 ||
          !canReuseAdapterRunObservations ||
          adapterObservations === undefined
        ) {
          invalidateAdapterRunObservations();
          adapterObservations = normalizeRunObservationIds(readRunObservations?.() ?? []).map(
            (observation) => ({
              id: observation.id,
              kind: "observation",
              anchorScope: "run",
              summary: observation.summary,
              source: observation.source ?? input.module.descriptor.adapterId,
              createdAt: observation.observedAt,
            })
          );
          progressionSignal = readProgressionSignal();
          if (ready && activeRunId !== undefined) {
            cachedAdapterRunObservations = adapterObservations;
            cachedAdapterProgression = { signal: progressionSignal };
          }
        }
        // Only adapter facts survive a pure batch. Rebuild the rest of the tail every call.
        const out = [...adapterObservations];
        const activeContinuation = input.getActiveContinuation?.() ?? undefined;
        const inFlight = activeContinuation ??
          (input.getActiveExecution === undefined ? undefined : runningSkill);
        if (inFlight !== undefined) {
          const receipts = activeExecMeta.get(inFlight.executionId)?.receiptSummary;
          const isStandingOrder = activeContinuation?.kind === "standing_order";
          const prefix = isStandingOrder ? "Standing reflex execution" : "Execution";
          const replaceHint = isStandingOrder
            ? " Pass replaceActive: true to cancel and replace it immediately if needed."
            : "";
          out.push({
            id: "session.in-flight-execution",
            kind: "observation",
            source: "execution",
            summary: `${prefix} ${inFlight.executionId} (${inFlight.skillLabel}) is running.${receipts ? ` ${receipts}` : ""} Mutating skill__execute and skill__sequence calls are busy until completion. Read-only Skills remain available. You can end the turn for automatic notification.${replaceHint}${hasQueueNext ? " skill__queue_next can stage a follow-up." : ""}`,
            createdAt: clock(),
          });
        }
        // Emit the prior-Run handoff on Step 1 only: after the first model call
        // of the active Run, those facts already live in its cached history and
        // re-sending them in the volatile tail would cost uncached input tokens
        // on every later step for no new information.
        if (lastRunHandoff !== undefined && activeRunModelCalls === 0) {
          const previous = recentSubstantiveRuns
            .filter((run) => run !== lastRunHandoff)
            .slice(0, MAX_RECENT_SUBSTANTIVE_RUNS - 1);
          const heading = "Recent runs (factual continuity, not mandatory):";
          const bullet = "\n- ";
          const runs = [lastRunHandoff, ...previous].map((run) => ({
            run,
            full: formatRunHandoff(run),
          }));
          const total = RUN_HANDOFF_SIGNAL_CHARS - heading.length - runs.length * bullet.length;
          const share = Math.floor(total / runs.length);
          // Reserve space for each run and give spare space to the newest runs first.
          const reserved = runs.map(({ full }) => Math.min(full.length, share));
          let extra = total - reserved.reduce((sum, chars) => sum + chars, 0);
          const lines = runs.map(({ run, full }, index) => {
            const budget = reserved[index]! + extra;
            const line = full.length <= budget ? full : formatRunHandoff(run, budget);
            extra = Math.max(0, budget - line.length);
            return bullet + line;
          });
          out.push({
            id: "session.last-run-handoff",
            kind: "observation" as const,
            summary: heading + lines.join(""),
            source: "runtime",
            createdAt: lastRunHandoff.endedAt,
          });
        }
        if (progressionSignal !== undefined) out.push(progressionSignal);
        const allActiveBlueprints = blueprintsEnabled ? cognition.readActiveBlueprints() : [];
        const designJobs = blueprintsEnabled ? cognition.readBlueprintDesignJobs() : [];
        if (blueprintsEnabled) {
          const integrityAlerts = readNearbyIntegrityAlerts();
          const integrityAlertIds =
            integrityAlerts.length === 0
              ? undefined
              : new Set(integrityAlerts.map(({ blueprintId }) => blueprintId));
          const activeBlueprints = readNearbyActiveBlueprints(sessionId, integrityAlertIds);
          const blueprintTail = formatActiveBlueprintsTail(
            activeBlueprints,
            integrityAlertIds,
            acceptedSubgradeMaterials,
          );
          if (blueprintTail !== undefined) {
            const latestUpdatedAt = activeBlueprints.reduce(
              (max, entry) => (entry.updatedAt > max ? entry.updatedAt : max),
              0
            );
            out.push({
              id: "blueprint:active",
              kind: "observation" as const,
              summary: blueprintTail,
              source: "spatial_blueprint",
              createdAt: latestUpdatedAt || clock(),
            });
          }
          if (integrityAlerts.length > 0) {
            const hasClearanceDamage = integrityAlerts.some((alert) => alert.obstructedEmptyCount);
            const header = !hasClearanceDamage ? "Observed structural damage."
              : integrityAlerts.some((alert) => alert.breachedSolidCount) ? "Observed structural damage and clearance obstruction." : "Observed clearance obstruction.";
            const lines = integrityAlerts.slice(0, 3).map((alert) => {
              const missing = Object.entries(alert.missingByMaterial).slice(0, 3)
                .map(([material, count]) => `${material} x${count}`).join(", ");
              const sample = alert.sampleCoords.slice(0, 3).map(({ x, y, z }) => `(${x},${y},${z})`).join(", ");
              const reopened = `${alert.blueprintId} ${JSON.stringify(alert.title)} reopened. `;
              const structural = `${alert.breachedSolidCount}/${alert.baselineSolidCount} solid cells breached (${(alert.integrityRatio * 100).toFixed(1)}% intact). Missing ${missing}`;
              if (!alert.obstructedEmptyCount) return `${reopened}${structural} at e.g. ${sample}.`;
              const blockedMaterials = Object.entries(alert.obstructedByMaterial ?? {}).slice(0, 3)
                .map(([material, count]) => `${material} x${count}`).join(", ");
              const clearance = `${alert.obstructedEmptyCount} required empty cell(s) blocked (${blockedMaterials})`;
              return alert.breachedSolidCount ? `${reopened}${structural}. ${clearance}. Example affected cells: ${sample}.`
                : `${reopened}${clearance} at e.g. ${sample}.`;
            });
            if (integrityAlerts.length > lines.length) lines.push(`${integrityAlerts.length - lines.length} more affected blueprints.`);
            out.push({
              id: "blueprint:integrity",
              kind: "observation",
              summary: `${header} ${lines.join("\n")} You can repair with next_batch or retire with abandon.`,
              source: "spatial_blueprint_integrity",
              createdAt: Math.max(...integrityAlerts.map(({ detectedAt }) => detectedAt)),
            });
          }
          const apronReports = readNearbyApronReports();
          if (apronReports.length > 0) {
            const displayedAprons = apronReports.slice(0, 3);
            const hasFacilityApron = displayedAprons.some(({ blueprintId }) => !blueprintId.startsWith("anchor:"));
            const lines = displayedAprons.map((report) =>
              `${report.blueprintId} ${JSON.stringify(report.title)}: ${formatFacilityApronDetails(report)}`);
            const more = apronReports.length > lines.length ? ` (+${apronReports.length - lines.length} more locations)` : "";
            const apronBatchOption = hasFacilityApron
              ? 'blueprint__plan(operation:"apron_batch") for reachable fill/clear steps, '
              : "";
            out.push({
              id: "blueprint:apron_terrain",
              kind: "observation",
              source: "spatial_blueprint_apron",
              summary: "Observed rough perimeter terrain (1..6 cells outside completed facility or route anchor bounds): " +
                `${lines.join(" | ")}${more}. Optional if you choose to address it: blueprint__design on a bounded patch siteBounds, ` +
                `${apronBatchOption}direct block placement/removal, setDetour, or context__agenda.`,
              createdAt: Math.max(...apronReports.map(({ detectedAt }) => detectedAt)),
            });
          }
          const cultivationReports = readNearbyCultivationReports();
          if (cultivationReports.length > 0) {
            const hasUncompletedPlot = cultivationReports.some(({ blueprintId }) =>
              allActiveBlueprints.some((bp) => bp.blueprintId === blueprintId && bp.status !== "completed"));
            const carriedCounts = readFreshCarriedCounts();
            const lines = cultivationReports.slice(0, 3).map((report) =>
              `${report.blueprintId} ${JSON.stringify(report.title)}: ${formatBlueprintCultivationDetails(report, false, carriedCounts)}`);
            const more = cultivationReports.length > lines.length ? ` (+${cultivationReports.length - lines.length} more locations)` : "";
            out.push({
              id: "blueprint:cultivation",
              kind: "observation",
              source: "spatial_blueprint_cultivation",
              summary: cultivationReports.some(({ substrateTotal }) => substrateTotal > 0)
                ? `Observed ${hasUncompletedPlot ? "" : "completed "}blueprint plot state: ${lines.join(" | ")}${more}. ` +
                  "Factual facility state only; replanting bare substrate cells, harvesting mature crops, restoring minor missing cells, setDetour, or context__agenda is optional."
                : `Observed completed blueprint maintenance state: ${lines.join(" | ")}${more}. ` +
                  "Factual facility state only; restoring minor missing or blocked cells, setDetour, or context__agenda is optional.",
              createdAt: Math.max(...cultivationReports.map(({ detectedAt }) => detectedAt)),
            });
          }
          const designJobsTail = formatBlueprintDesignJobsTail(designJobs, clock());
          if (designJobsTail !== undefined) {
            const latestJobUpdatedAt = designJobs.reduce(
              (max, entry) => (entry.updatedAt > max ? entry.updatedAt : max),
              0
            );
            out.push({
              id: "blueprint:design_jobs",
              kind: "observation" as const,
              summary: designJobsTail,
              source: "spatial_blueprint_design",
              createdAt: latestJobUpdatedAt || clock(),
            });
          }
        }
        if (
          skills.skillAuthor !== undefined &&
          activeSessionIdForTail !== undefined
        ) {
          const authorJobs = skills.skillAuthor.readJobs(activeSessionIdForTail);
          const authorTail = formatSkillAuthorJobsTail(authorJobs, clock());
          if (authorTail !== undefined) {
            const latestAuthorAt = authorJobs.reduce(
              (max, entry) => (entry.updatedAt > max ? entry.updatedAt : max),
              0
            );
            out.push({
              id: "skill:author_jobs",
              kind: "observation" as const,
              summary: authorTail,
              source: "skill_author_subagent",
              createdAt: latestAuthorAt || clock(),
            });
          }
        }
        // Learned (derived) Skills change during a session, so they live in the
        // volatile tail instead of the cached system prompt. The cache is
        // refreshed on mutation, never per turn, and is absent when the
        // session has no derived Skills (zero token overhead).
        if (
          skillDerivationEnabled &&
          cachedDerivedSkillIndex !== undefined &&
          cachedDerivedSkillIndex.length > 0
        ) {
          out.push({
            id: "skill:learned_index",
            kind: "observation" as const,
            source: "skill_catalog",
            summary: cachedDerivedSkillIndex,
            createdAt: cachedDerivedSkillIndexUpdatedAt,
          });
        }
        const repetitionSignal = repetitionTracker.signal(clock(), {
          blueprintToolsAvailable: hasBlueprintDesignTool,
          hasActiveBlueprint: hasActiveSpatialBlueprintWork(
            allActiveBlueprints,
            designJobs
          ),
        });
        if (repetitionSignal !== undefined) {
          out.push(repetitionSignal);
        }
        const dwell = readSpatialDwell(sessionId);
        if (dwell !== undefined) out.push(dwell.signal);
        if (reflexListTool !== undefined && cachedReflexOrders !== undefined) {
          const now = clock();
          const unobserved = input.readUnobservedIntervals?.();
          const activeOrders = cachedReflexOrders.filter((order) =>
            isStandingOrderActive(order, now, unobserved)
          );
          let summary: string;
          if (activeOrders.length === 0) {
            const recentlyExpired = cachedReflexOrders
              .flatMap((order) => {
                if (isStandingOrderActive(order, now, unobserved)) return [];
                const triggerExpired = order.triggerCount >= order.maxTriggers;
                const expiredAt = triggerExpired
                  ? Math.max(
                      order.expiryNotifiedAt ?? 0,
                      order.lastTriggeredAt ?? 0,
                      order.createdAt ?? 0
                    )
                  : Math.max(order.expiryNotifiedAt ?? 0, order.expiresAt);
                const elapsedOnlineMs =
                  unobserved && unobserved.length > 0
                    ? computeOnlineElapsedMs(expiredAt, now, unobserved)
                    : now - expiredAt;
                if (
                  elapsedOnlineMs < 0 ||
                  elapsedOnlineMs > RECENTLY_EXPIRED_REFLEX_WINDOW_MS
                ) {
                  return [];
                }
                return [{ order, expiredAt, reason: triggerExpired ? "maxTriggers" : "expiresAt" }];
              })
              .sort((left, right) => right.expiredAt - left.expiredAt)
              .slice(0, MAX_RECENTLY_EXPIRED_REFLEXES);
            const baseNone =
              "Standing reflexes: none active (use reflex__design to describe event-triggered reactive routines when needed).";
            summary =
              recentlyExpired.length === 0
                ? baseNone
                : `${baseNone} Recently expired: ${recentlyExpired
                    .map(({ order, reason }) => {
                      const noteTag =
                        order.note === undefined ? "" : ` [${order.note.slice(0, 60)}]`;
                      return `${order.id} (${order.eventType}->${order.skillId}${noteTag}, reason=${reason})`;
                    })
                    .join("; ")}.`;
          } else {
            summary = `Standing reflexes (${activeOrders.length} active): ${activeOrders
              .slice(0, 4)
              .map((order) => {
                const remainingSec = Math.ceil(
                  standingOrderRemainingMs(order, now, unobserved) / 1_000
                );
                const mins = Math.round(remainingSec / 60);
                const ttl =
                  remainingSec < 60
                    ? `${remainingSec}s`
                    : mins < 60
                      ? `${mins}m`
                      : mins % 60 === 0
                        ? `${mins / 60}h`
                        : `${Math.floor(mins / 60)}h${mins % 60}m`;
                const noteTag = order.note === undefined ? "" : ` [${order.note.slice(0, 60)}]`;
                return `${order.id}: ${order.eventType}->${order.skillId}${noteTag} (remaining=${order.maxTriggers - order.triggerCount}/${order.maxTriggers}, ttl=${ttl}${order.preemptedCount > 0 ? `, preempted=${order.preemptedCount}` : ""})`;
              })
              .join("; ")}${
              activeOrders.length > 4
                ? ` (+${activeOrders.length - 4} more)`
                : ""
            }`;
          }
          out.push({
            id: "session:reflexes",
            kind: "observation",
            source: "reflex",
            summary,
            createdAt: activeOrders.length === 0 ? 0 : now,
          });
        }
        if (input.readReflexDesignJobs !== undefined) {
          const reflexDesignJobs = input.readReflexDesignJobs(sessionId);
          const designTail = formatReflexDesignJobsTail(reflexDesignJobs, clock());
          if (designTail !== undefined) {
            const latestReflexAt = reflexDesignJobs.reduce(
              (max, job) => Math.max(max, job.updatedAt),
              0
            );
            out.push({
              id: "reflex:design_jobs",
              kind: "observation",
              source: "reflex_design_subagent",
              summary: designTail,
              createdAt: latestReflexAt || clock(),
            });
          }
        }
        if (input.isMacroRetrospectiveActive?.() === true) {
          const snap = workspaceSnapshots.get(sessionId);
          const project =
            snap?.project ??
            (snap?.active?.horizon === "project" ? snap.active : undefined);
          const projectRef =
            project === undefined
              ? 'no open horizon:"project" workspace'
              : `parent project workspaceId=${project.workspaceId} (revision=${project.revision}${project.approach?.id ? `, approachId=${project.approach.id}` : ""})`;
          out.push({
            id: "session.macro-retrospective-gate",
            kind: "observation" as const,
            source: "macro_retrospective",
            summary:
              `Macro retrospective gate active for this turn only: external action dispatch (skill__execute, skill__sequence, skill__queue_next) is PAUSED and will reject calls. ` +
              `Current project target: ${projectRef}. ` +
              `Complete read-only queries and workspace/agenda/memory updates (pass the project workspaceId for approach/milestone/reaffirmApproach edits), then stop calling tools and reply with a brief text summary so actions resume next turn.`,
            createdAt: clock(),
          });
        }
        if (hasScheduleWakeupTool) {
          const now = clock();
          const { seconds: windowSeconds, count: windowCount } =
            readWindowIdleWait(now);
          if (consecutiveIdleWakeups >= 1 && idleWaitScheduledSeconds >= 60) {
            const minutes = Math.round(idleWaitScheduledSeconds / 60);
            const durationText =
              minutes >= 1 ? `~${minutes}m` : `${idleWaitScheduledSeconds}s`;
            const wakeupNoun =
              consecutiveIdleWakeups === 1 ? "wakeup" : "wakeups";
            const windowNote =
              windowSeconds > idleWaitScheduledSeconds ||
              windowCount > consecutiveIdleWakeups
                ? ` (~${Math.max(1, Math.round(windowSeconds / 60))}m in last 15m across ${windowCount} wakeups)`
                : "";
            out.push({
              id: "session:idle-wait",
              kind: "observation",
              source: "runtime",
              summary: `Idle wait fact: ${consecutiveIdleWakeups} consecutive scheduled ${wakeupNoun} (${durationText} scheduled)${windowNote}, 0 mutating actions in between. World timers also advance while you act; use context__agenda(checkAfterSeconds) for non-blocking reminders.`,
              createdAt: now,
            });
          } else if (hasRollingIdleWaitThreshold(windowSeconds, windowCount)) {
            const windowMinutes = Math.max(1, Math.round(windowSeconds / 60));
            out.push({
              id: "session:idle-wait",
              kind: "observation",
              source: "runtime",
              summary: `Idle wait fact: ~${windowMinutes}m total scheduled wait across ${windowCount} wakeups in the last 15m (interleaved actions did not clear rolling wait). World timers also advance while you act; use context__agenda(checkAfterSeconds) for non-blocking reminders.`,
              createdAt: now,
            });
          }
        }
        if (pendingFocusDrift !== undefined) {
          const now = clock();
          if (now - pendingFocusDrift.at > FOCUS_DRIFT_TTL_MS) {
            pendingFocusDrift = undefined;
          } else {
            const activeNote =
              pendingFocusDrift.activeItemId !== undefined
                ? ` while active item ${pendingFocusDrift.activeItemId} remains open`
                : "";
            const reasonSnippet =
              pendingFocusDrift.blockedNote.length > 90
                ? `${pendingFocusDrift.blockedNote.slice(0, 90)}...`
                : pendingFocusDrift.blockedNote;
            out.push({
              id: "session:focus-drift",
              kind: "observation",
              source: "runtime",
              summary: `Focus drift fact: a recent action targeted blocked checklist item ${pendingFocusDrift.targetItemId} (${reasonSnippet})${activeNote} without updating the workspace plan. Confirm whether new evidence or a different method/capability resolves the prior blocker before committing more travel or rework.`,
              createdAt: pendingFocusDrift.at,
            });
          }
        }
        if (activeSessionIdForTail !== undefined) {
          const focusAlignmentSignal = focusAlignmentTracker.signal(
            activeSessionIdForTail,
            cachedActiveChecklistItemId,
            clock(),
            cachedActiveDetour ? { detourActive: true } : undefined
          );
          if (focusAlignmentSignal !== undefined) {
            out.push(focusAlignmentSignal);
          }
        }
        if (inFlight === undefined && input.readExternalSignals !== undefined) {
          const fresh = input.readExternalSignals();
          if (activeRunTrace === undefined) {
            out.push(...fresh);
          } else {
            for (const signal of fresh) {
              const existingIndex = activeRunTrace.externalSignals.findIndex(
                (item) => item.source === signal.source
              );
              if (existingIndex === -1) {
                activeRunTrace.externalSignals.push(signal);
              } else if (signal.source === "peer_chat") {
                activeRunTrace.externalSignals[existingIndex] =
                  mergePeerChatSignal(
                    activeRunTrace.externalSignals[existingIndex]!,
                    signal
                  );
              } else {
                activeRunTrace.externalSignals[existingIndex] = signal;
              }
            }
            out.push(...activeRunTrace.externalSignals);
          }
        }
        if (activeWakeupSignals !== undefined) {
          activeWakeupSignals.drained ??=
            input.drainWakeupSignals?.(reasoningMode) ?? [];
          for (const signal of activeWakeupSignals.drained) {
            out.push(signal);
          }
        }
        out.push(...(inFlight === undefined ? candidateReminders.splice(0) : candidateReminders));
        return out;
      },
    },
    stateSnapshot: {
      ...(snapshotDeclaration === undefined
        ? {}
        : { declaration: snapshotCache?.declaration ?? snapshotDeclaration }),
      // Ready is observing; connecting is unknown; every other state is
      // offline. This is adapter availability, not a gameplay judgement.
      online: () => {
        const state = input.host.readHealth().state;
        return state === "ready"
          ? true
          : state === "connecting"
            ? undefined
            : false;
      },
    },
    adapter: {
      adapter: lease.gameAdapterPort,
      binding: resourceBinding,
      principalKey: input.profileId,
      generalProviders: [
        skills.capabilityProvider,
        ...generalProviders,
      ],
      resourceOnlyProviders,
    },
    events: {
      wakeupRateLimit: input.wakeupRateLimit ?? {
        windowMs: 60_000,
        maxWakeups: 30,
      },
      sourcesForSession: (context: MindRuntimeSessionEventContext) => [
        ...stampedSourcesForSession({
          ...(input.host.eventSource === undefined
            ? {}
            : { eventSource: input.host.eventSource }),
          environmentBindingId,
          onBindingViolation: (signal) =>
            observer.push({
              kind: "event_binding_violation",
              at: clock(),
              payload: { eventId: signal.id, source: signal.source },
            }),
          onSignal: (signal) => {
            invalidateAdapterRunObservations();
            if (isExplosionEventName(signal.type)) lastExplosionAt = clock();
            input.onSignal?.(signal);
          },
        })(context),
        ...(blueprintsEnabled ? [blueprintDesignEvents] : []),
        ...(input.additionalSources?.(context) ?? []),
      ],
      wakeupDelivery: input.stores.wakeupDelivery,
      getRunningExecutionIds: () => {
        const ids: string[] = [];
        const cont = input.getActiveContinuation?.();
        if (cont !== null && cont !== undefined) {
          ids.push(cont.executionId);
        }
        if (runningSkill !== undefined) {
          ids.push(runningSkill.executionId);
        }
        return ids;
      },
      shouldDeferNonUrgentWakeup: (_sessionId, mutatingIds) =>
        mutatingIds.length > 0 || (input.shouldDeferNonUrgentWakeup?.() ?? false),
      onWakeupRunAccepted: async (observation) => {
        activeWakeupSignals = { runId: observation.runId };
        const { trigger } = observation;
        if (trigger.type === "scheduled" && trigger.reason === "agent_wakeup") {
          for (let index = idleWakeupHistory.length - 1; index >= 0; index -= 1) {
            const entry = idleWakeupHistory[index]!;
            if (!entry.fired) {
              entry.fired = true;
              break;
            }
          }
        }
        const force = trigger.type === "game_event" && isExplosionEventName(trigger.event);
        if (force) {
          lastExplosionAt = clock();
          if (blueprintsEnabled) cognition.invalidateBlueprintPatrol();
        }
        const patrol = blueprintsEnabled && !cognition.needsBlueprintPatrolRefresh()
          ? cognition.patrolCompletedBlueprints({
              force: false, anchors: readNearbyPatrolAnchors(observation.sessionId),
            }).catch(() => undefined)
          : undefined;
        beginRunHandoffTrace(observation.runId, observation.trigger);
        observer.push({
          kind: "wakeup_run_accepted",
          at: clock(),
          payload: observation,
        });
        if (patrol !== undefined) void patrol;
        await refreshObservationsBeforeRun(observation.sessionId);
      },
      onWakeupRunFinished: async (observation) => {
        if (activeWakeupSignals?.runId === observation.runId) {
          activeWakeupSignals = undefined;
        }
        finishRunHandoffTrace(
          observation.runId,
          observation.result?.status ??
            (observation.error !== undefined ? "failed" : "completed"),
          clock(),
          observation.trigger,
          observation.result?.finalMessage?.content
        );
        await input.onWakeupRunCompleted?.(observation.runId);
        observer.push({
          kind: "wakeup_run_finished",
          at: clock(),
          payload: observation,
        });
      },
      onEventDiagnostic: (diagnostic) =>
        observer.push({
          kind: "event_diagnostic",
          at: clock(),
          payload: diagnostic,
        }),
    },
    execution: {
      journal: input.stores.journal,
      port: executionPort,
      tools: (executionRuntime: ExecutionRuntime, { handles, hasPendingUrgentEvent }) => {
        activeDocumentHandles = handles;
        projectPublishedSkill = handles.projectSkillRef;
        for (const pending of pendingPublishedSkills.splice(0)) {
          handles.projectSkillRef(pending.ref, pending.signature, {
            markUsed: true,
          });
        }
        activeHandles = {
          resolveSkillRef: (handle, refreshRecency) =>
            handles.resolveSkillRef(handle, refreshRecency) ?? resolveInstalledSkill(handle),
        };
        const rawTools = createSkillExecutionTools({
          execution: executionRuntime,
          runtime: input.stores.l4,
          materialStore: input.stores.materialStore,
          adapter: lease.skillAdapterPort,
          resolve: {
            resolve: (ref, inputs, env) =>
              skills.resolver.resolve(ref, inputs, env),
            resolveSequence: (plan, env) =>
              skills.resolver.resolveSequence(plan, env),
          },
          environmentFor: () => envFor(),
          ...(input.shortActionWaitMs === undefined
            ? {}
            : { terminalWaitMs: input.shortActionWaitMs }),
          ...(input.defaultSequenceOnError === undefined
            ? {}
            : { defaultSequenceOnError: input.defaultSequenceOnError }),
          ...(hasPendingUrgentEvent === undefined
            ? {}
            : { shouldYieldWait: hasPendingUrgentEvent }),
          cancelSettleWaitMs: 800,
          ...(hasQueueNext
            ? { queueNextToolName: "skill__queue_next" }
            : {}),
          ...(input.getActiveContinuation === undefined
            ? {}
            : { getActiveContinuation: input.getActiveContinuation }),
          ...(input.getActiveExecution === undefined
            ? {}
            : { getActiveExecution: input.getActiveExecution }),
          ...(input.cancelActiveContinuation === undefined
            ? {}
            : { cancelActiveContinuation: input.cancelActiveContinuation }),
          ...(input.includeThoughtArgument === true
            ? {
                includeThoughtArgument: true,
                ...(input.thoughtMaxChars === undefined
                  ? {}
                  : { thoughtMaxChars: input.thoughtMaxChars }),
              }
            : {}),
          includeFocusRefArgument: true,
          onFocusRefObserved: (observation) => {
            if (observation.toolName === "skill__execute") {
              const slash = observation.skillLabel.indexOf("/");
              const at = observation.skillLabel.lastIndexOf("@");
              const skillId =
                slash >= 0 && at > slash
                  ? observation.skillLabel.slice(slash + 1, at)
                  : observation.skillLabel;
              if (isReadOnlyProbeSkillId(skillId)) {
                return;
              }
            }
            focusAlignmentTracker.record(observation.sessionId, {
              ...(observation.focusRef === undefined
                ? {}
                : { focusRef: observation.focusRef }),
              skillLabel: observation.skillLabel,
              at: observation.at,
            });
            if (observation.focusRef !== undefined) {
              const blockedNote = cachedBlockedChecklistItems.get(
                observation.focusRef
              );
              if (blockedNote !== undefined) {
                pendingFocusDrift = {
                  targetItemId: observation.focusRef,
                  blockedNote,
                  ...(cachedActiveChecklistItemId === undefined
                    ? {}
                    : { activeItemId: cachedActiveChecklistItemId }),
                  at: observation.at,
                };
              } else if (observation.focusRef === cachedActiveChecklistItemId) {
                pendingFocusDrift = undefined;
              }
            }
          },
          handles: { ...activeHandles, projectSkillRef: handles.projectSkillRef },
          clock,
        }).map(captureSkillThought);
        return input.skillMetrics === undefined
          ? rawTools
          : input.skillMetrics.wrapTools(rawTools, resolveMetricSkill);
      },
    },
    tools: {
      initial: [
        ...skills.managementTools,
        ...cognition.tools.map((tool): RegisteredTool => {
          if (tool.name !== BLUEPRINT_TOOL_NAMES.plan) return tool;
          return {
            ...tool,
            async handler(args, context) {
              const res = await tool.handler(args, context);
              const operation = typeof args === "object" && args !== null && !Array.isArray(args) ? args.operation : undefined;
              if (res.status === "completed" && (operation === "complete" || operation === "apron_batch")) {
                if (operation === "complete") lastBlueprintCompletedAt = clock();
                if (input.host.readHealth().state === "ready") {
                  await cognition.patrolCompletedBlueprints({
                    force: true, anchors: readNearbyPatrolAnchors(context.sessionId), signal: context.signal,
                  }).catch(() => undefined);
                }
              }
              return res;
            },
          };
        }),
        ...(wrappedAdditionalTools.length === 0
          ? []
          : input.skillMetrics === undefined
            ? wrappedAdditionalTools
            : input.skillMetrics.wrapTools(wrappedAdditionalTools, resolveMetricSkill)),
      ],
      accessPolicy:
        input.accessPolicy ??
        createToolAccessPolicy({
          allowedTools: resolveDefaultAllowedTools({ blueprintsEnabled }),
        }),
      ...(input.skillMetrics?.recordInvalidArguments === undefined ? {} : {
        onInvalidArguments: (call, context, message) =>
          input.skillMetrics?.recordInvalidArguments?.(call, context, message, resolveMetricSkill),
      }),
    },
    toolPackages,
    context: { ports: cognition.contextPorts },
    contextState: (() => {
      const baseReadRuntimeFacts = input.contextState?.workspace?.readRuntimeFacts;
      const readRuntimeFacts = (sid: string) => {
        const baseFacts = baseReadRuntimeFacts?.(sid);
        const accessFact = baseFacts?.localAccessFrictionFact ?? readSpatialDwell(sid)?.localAccessFrictionFact;
        const horizontalBearingLabels =
          baseFacts?.horizontalBearingLabels ?? environmentFacts.horizontalBearingLabels;
        if (!blueprintsEnabled) {
          if (accessFact === undefined && horizontalBearingLabels === undefined) {
            return baseFacts;
          }
          return {
            ...baseFacts,
            ...(horizontalBearingLabels === undefined ? {} : { horizontalBearingLabels }),
            ...(accessFact === undefined ? {} : { localAccessFrictionFact: accessFact }),
          };
        }
        const placed = aggregatePlacedBlueprintMaterials(
          cognition.readActiveBlueprints()
        );
        const apronReports = readNearbyApronReports();
        let facilityPerimeterFact: string | undefined;
        if (apronReports.length > 0 && baseFacts?.facilityPerimeterFact === undefined) {
          const displayedAprons = apronReports.slice(0, 2);
          const hasFacilityApron = displayedAprons.some(({ blueprintId }) => !blueprintId.startsWith("anchor:"));
          const prefix = "Facility perimeter terrain fact: ";
          const suffix = hasFacilityApron
            ? "; blueprint__plan apron_batch, blueprint__design, or context__agenda remain optional."
            : "; blueprint__design or context__agenda remain optional.";
          const budget = 380 - prefix.length - suffix.length;
          const lines = displayedAprons.map((report) =>
            `${report.blueprintId}: ${formatFacilityApronDetails(report, true)}`.replace(/\s+/g, " "));
          const combined = lines.join(" | ");
          const detail = combined.length <= budget ? combined : truncateHandoffText(lines[0]!, budget);
          facilityPerimeterFact = `${prefix}${detail}${suffix}`;
        }
        const cultivationReports = readNearbyCultivationReports();
        const allSpaceCultivation = cognition
          .readBlueprintCultivationReports(lastDimension === undefined ? undefined : { spaceId: lastDimension })
          .filter((report) => report.substrateTotal > 0);
        const totalSpaceSubstrate = allSpaceCultivation.reduce((sum, report) => sum + report.substrateTotal, 0);
        const pos = lastActorPosition;
        const isClose = ({ bounds: { min, max } }: BlueprintCultivationReport) => pos !== undefined && Math.hypot(
          Math.max(min.x - pos.x, 0, pos.x - max.x), Math.max(min.z - pos.z, 0, pos.z - max.z),
        ) <= 12;
        const closeMaintenancePlot = cultivationReports.find((report) => report.substrateTotal > 0 && report.bareCount > 0 && isClose(report)) ??
          cultivationReports.find((report) => (report.bareCount > 0 || report.minorMissingCount > 0 || Boolean(report.minorObstructedCount)) && isClose(report));
        const plot = closeMaintenancePlot ?? cultivationReports[0];
        const carriedCounts = baseFacts?.assetCounts ?? baseFacts?.reportedAssetCounts ?? baseFacts?.partialAssetCounts ??
          readFreshCarriedCounts();
        const spaceCapacitySuffix =
          allSpaceCultivation.length > 1
            ? ` (space total: ${totalSpaceSubstrate} substrate cells across ${allSpaceCultivation.length} plots)`
            : "";
        const cultivatedPlotFact = baseFacts?.cultivatedPlotFact ?? (
          plot !== undefined
            ? `${plot.substrateTotal === 0 ? "Facility maintenance fact" : "Cultivated plot fact"}: ${plot.blueprintId}: ${formatBlueprintCultivationDetails(plot, true, carriedCounts)}${plot.substrateTotal > 0 ? spaceCapacitySuffix : ""}.`
            : allSpaceCultivation.length > 0
              ? `Cultivated plot fact: space total ${totalSpaceSubstrate} substrate cells across ${allSpaceCultivation.length} ${allSpaceCultivation.length === 1 ? "plot" : "plots"} (${allSpaceCultivation.slice(0, 3).map((r) => `${r.blueprintId}:${r.substrateTotal}`).join(", ")}).`
              : undefined
        );
        if (
          placed.size === 0 &&
          facilityPerimeterFact === undefined &&
          accessFact === undefined &&
          cultivatedPlotFact === undefined &&
          horizontalBearingLabels === undefined
        ) {
          return baseFacts;
        }
        return {
          ...baseFacts,
          ...(horizontalBearingLabels === undefined ? {} : { horizontalBearingLabels }),
          ...(accessFact === undefined ? {} : { localAccessFrictionFact: accessFact }),
          ...(placed.size === 0 ? {} : { placedAssetCounts: baseFacts?.placedAssetCounts ?? placed }),
          ...(facilityPerimeterFact === undefined ? {} : {
            facilityPerimeterFact,
            showFacilityPerimeterInActiveStage:
              workspaceSnapshots.get(sid)?.active?.goalKind === "construction" ||
              clock() - lastExplosionAt <= 180_000 ||
              clock() - lastBlueprintCompletedAt <= 180_000,
          }),
          ...(cultivatedPlotFact === undefined ? {} : {
            cultivatedPlotFact,
            showCultivatedPlotInActiveStage: closeMaintenancePlot !== undefined || baseFacts?.showCultivatedPlotInActiveStage === true,
          }),
        };
      };
      const baseOnPromoteToParent = workspaceOptions?.onPromoteToParent;
      const onPromoteToParent = async (event: WorkspacePromoteArchiveEvent): Promise<void> => {
        if (baseOnPromoteToParent !== undefined) {
          await baseOnPromoteToParent(event);
        }
        if (cognition.memoryProvider.store === undefined) {
          return;
        }
        const now = clock();
        const relatedGoalIds =
          event.stageWorkspaceId === event.parentWorkspaceId
            ? [event.parentWorkspaceId]
            : [event.parentWorkspaceId, event.stageWorkspaceId];
        const storeOptions = {
          scope: input.resourceScope,
          actorId: input.profileId,
        };
        const writes: Promise<unknown>[] = [];
        for (const anchor of event.anchors) {
          const spaceTag = anchor.space === undefined ? "" : ` [${anchor.space}]`;
          const noteTag = anchor.note === undefined ? "" : ` - ${anchor.note}`;
          const anchorKey = `${anchor.label.trim().toLowerCase()}:${anchor.location.trim().toLowerCase()}`.slice(0, 120);
          writes.push(
            cognition.memoryProvider.store(
              {
                kind: "semantic",
                claim: "summary",
                category: "landmark",
                content: `Promoted landmark "${anchor.label}" at ${anchor.location}${spaceTag}${noteTag}`,
                scope: input.resourceScope,
                provenance: {
                  kind: "agent_experience",
                  recordedAt: now,
                  actorId: input.profileId,
                  method: "context__workspace.promoteToParent",
                },
                occurredAt: now,
                relatedGoalIds,
                idempotencyKey: `ws_anchor:${event.parentWorkspaceId}:${anchorKey}`,
              },
              storeOptions
            )
          );
        }
        for (const finding of event.findings) {
          const isExtracted = finding.kind === "extracted";
          const findingKey = `${finding.kind}:${finding.statement.trim().toLowerCase()}`.slice(0, 120);
          writes.push(
            cognition.memoryProvider.store(
              {
                kind: "semantic",
                claim: isExtracted ? "fact" : "interpretation",
                category: "project_finding",
                content: finding.statement,
                scope: input.resourceScope,
                provenance: {
                  kind: isExtracted ? "agent_experience" : "model_inference",
                  recordedAt: now,
                  actorId: input.profileId,
                  method: "context__workspace.promoteToParent",
                },
                occurredAt: now,
                relatedGoalIds,
                idempotencyKey: `ws_finding:${event.parentWorkspaceId}:${findingKey}`,
              },
              storeOptions
            )
          );
        }
        if (writes.length > 0) {
          await Promise.allSettled(writes);
        }
      };
      if (input.contextState === undefined) {
        return {
          enabled: true,
          workspace: { store: observedWorkspaceStore, readRuntimeFacts, onPromoteToParent },
          projection: { minProjectedChars: 100 },
        };
      }
      if (input.contextState.enabled === false) {
        return input.contextState;
      }
      return {
        ...input.contextState,
        workspace: {
          // The default store already owns the configured storage limits.
          ...(workspaceOptions?.store === undefined ? {} : workspaceOptions),
          ...(workspaceOptions?.resourceMetrics === undefined
            ? {}
            : { resourceMetrics: workspaceOptions.resourceMetrics }),
          ...(workspaceOptions?.deferSameRunStageCreate === undefined
            ? {}
            : { deferSameRunStageCreate: workspaceOptions.deferSameRunStageCreate }),
          ...(workspaceOptions?.hasPendingStageBoundary === undefined
            ? {}
            : { hasPendingStageBoundary: workspaceOptions.hasPendingStageBoundary }),
          ...(workspaceOptions?.deferFastUnfinishedStageClose === undefined
            ? {}
            : { deferFastUnfinishedStageClose: workspaceOptions.deferFastUnfinishedStageClose }),
          ...(workspaceOptions?.onFastStageBoundaryDeferred === undefined
            ? {}
            : { onFastStageBoundaryDeferred: workspaceOptions.onFastStageBoundaryDeferred }),
          store: observedWorkspaceStore,
          readRuntimeFacts,
          onPromoteToParent,
        },
      };
    })(),
    reasoning: {
      ...(input.reasoning ?? {}),
      isReadOnlyExecution: (executionId: string): boolean =>
        readOnlyExecutionIds.has(executionId) ||
        input.reasoning?.isReadOnlyExecution?.(executionId) === true,
      ...(input.reasoning?.modeDefaults === undefined
        ? {}
        : {
            modeDefaults: (trigger) => {
              const baseDefault = input.reasoning!.modeDefaults!(trigger);
              const idleWindow = readWindowIdleWait(clock());
              if (
                hasScheduleWakeupTool &&
                trigger.type === "scheduled" &&
                trigger.reason === "agent_wakeup" &&
                baseDefault?.mode === "fast" &&
                shouldEscalateIdleWakeup(idleWindow.seconds, idleWindow.count)
              ) {
                return {
                  mode: "deliberate",
                  reason: "runtime escalation: repeated idle wakeup review",
                  source: "runtime",
                };
              }
              if (
                (trigger.type === "execution_completed" ||
                  trigger.type === "execution_failed" ||
                  trigger.type === "game_event") &&
                baseDefault?.mode === "fast"
              ) {
                const now = clock();
                const cooldownClear =
                  lastPlanChurnEscalationAt === undefined ||
                  now - lastPlanChurnEscalationAt >= PLAN_CHURN_ESCALATION_COOLDOWN_MS;
                const activeDrift =
                  pendingFocusDrift !== undefined &&
                  now - pendingFocusDrift.at <= FOCUS_DRIFT_TTL_MS;
                const churnAfterFailure =
                  cachedUnfinishedRevisions >= PLAN_CHURN_REVISIONS_THRESHOLD &&
                  recentExecutionFailureAt !== undefined &&
                  now - recentExecutionFailureAt <= PLAN_CHURN_FAILURE_WINDOW_MS;
                if (cooldownClear && (activeDrift || churnAfterFailure)) {
                  lastPlanChurnEscalationAt = now;
                  return {
                    mode: "deliberate",
                    reason: activeDrift
                      ? "runtime escalation: action targeted blocked checklist item"
                      : "runtime escalation: high plan churn after failure",
                    source: "runtime",
                  };
                }
              }
              return baseDefault;
            },
          }),
    },
    ...(input.lease === undefined ? {} : { lease: input.lease }),
    observability: { hooks: observer.hooks },
    clock,
    ...(input.generateId === undefined
      ? {}
      : { generateId: input.generateId }),
  } satisfies MindRuntimeInstOptions;

  const runtimeInstance = createMindRuntimeInst(runtimeOptions);
  runtime = runtimeInstance;
    const restored =
      "sessionId" in input.session
        ? await runtime.restoreSession(input.session.sessionId)
        : undefined;
    const sessionId =
      "sessionId" in input.session
        ? input.session.sessionId
        : (
            await runtime.createSession({
              worldSessionId: input.session.worldSessionId,
              adapterId:
                input.session.adapterId ??
                input.module.descriptor.adapterId,
            })
          ).id;
    activeSessionIdForTail = sessionId;
    await refreshReflexCache();
    await skills.skillAuthor?.reconcileDisconnected(sessionId);
    activeGrantAuthority = createSessionGrantAuthority(
      input.grants,
      sessionId
    );
    const standingOrderExecutor = async (
      request: StandingOrderExecutionRequest
    ): Promise<StandingOrderExecutionResult> => {
      const metricNamespace = request.skill?.namespace ?? "ludens.sequence";
      const metricSkillId =
        request.skill?.skillId ??
        (request.summarySkills !== undefined && request.summarySkills.length > 0
          ? request.summarySkills.join("+")
          : "reflex.ir");
      const metricVersion = request.skill?.version ?? "1.0.0";
      const environment = await envFor();
      const resolved =
        request.program !== undefined && request.eventInputSchema !== undefined
          ? await skills.resolver.resolveIrProgram(
              {
                planId: `reflex-${request.orderId}-${request.triggerIndex}`,
                document: request.program,
                inputSchema: request.eventInputSchema,
                inputs: request.inputs,
              },
              environment
            )
          : request.skill !== undefined
            ? await skills.resolver.resolve(
                request.skill,
                request.inputs,
                environment
              )
            : undefined;
      if (resolved === undefined) {
        const reason = "standing order request has neither program nor skill";
        input.skillMetrics?.record({
          id: `standing_pre:${sessionId}:${request.orderId}:${request.triggerIndex}`,
          atMs: clock(),
          coreSessionId: sessionId,
          namespace: metricNamespace,
          skillId: metricSkillId,
          version: metricVersion,
          kind: "unknown",
          source: "standing_order",
          status: "rejected",
          errorCode: "skill_unavailable",
          errorMessage: reason,
          summary: reason,
        });
        return {
          ok: false,
          code: "skill_unavailable",
          reason,
        };
      }
      if (resolved.status !== "resolved") {
        const issue = resolved.diagnostics[0];
        const reason = issue ? `${resolved.code} at ${issue.path}: ${issue.message}` : resolved.code;
        input.skillMetrics?.record({
          id: `standing_pre:${sessionId}:${request.orderId}:${request.triggerIndex}`,
          atMs: clock(),
          coreSessionId: sessionId,
          namespace: metricNamespace,
          skillId: metricSkillId,
          version: metricVersion,
          kind: "unknown",
          source: "standing_order",
          status: "rejected",
          errorCode: "skill_unavailable",
          errorMessage: reason,
          summary: reason,
        });
        return {
          ok: false,
          code: "skill_unavailable",
          reason,
        };
      }
      const snapshot = await lease.skillAdapterPort.getEnvironment();
      const idempotencyKey = `standing:${request.orderId}:${request.triggerIndex}`;
      const materialRef = deriveMaterialRef({ sessionId, idempotencyKey });
      const material = createExecutionMaterial({
        materialRef,
        sessionId,
        origin: {
          sessionId,
          turnId: `agent_standing_order:${request.orderId}`,
          runId: `agent_standing_order:${request.orderId}:${request.triggerIndex}`,
          toolCallId: idempotencyKey,
        },
        description: resolved.description,
        binding: lease.skillAdapterPort.binding,
        environment: snapshot,
        clock,
      });
      let created;
      try {
        created = await input.stores.materialStore.create(material);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        input.skillMetrics?.record({
          id: `standing_mat:${sessionId}:${request.orderId}:${request.triggerIndex}`,
          atMs: clock(),
          coreSessionId: sessionId,
          namespace: metricNamespace,
          skillId: metricSkillId,
          version: metricVersion,
          kind: "unknown",
          source: "standing_order",
          status: "rejected",
          errorCode: "material_failed",
          errorMessage: reason,
          summary: reason,
        });
        return {
          ok: false,
          code: "material_failed",
          reason,
        };
      }
      if (created.kind === "conflict") {
        const reason = "the standing-order execution already exists";
        input.skillMetrics?.record({
          id: `standing_dup:${sessionId}:${request.orderId}:${request.triggerIndex}`,
          atMs: clock(),
          coreSessionId: sessionId,
          namespace: metricNamespace,
          skillId: metricSkillId,
          version: metricVersion,
          kind: "unknown",
          source: "standing_order",
          status: "rejected",
          errorCode: "duplicate_execution",
          errorMessage: reason,
          summary: reason,
        });
        return {
          ok: false,
          code: "duplicate_execution",
          reason,
        };
      }
      const executionId = `standing_${sessionId}_${request.orderId}_${request.triggerIndex}`;
      registerActiveExecMeta(executionId, {
        skillId: metricSkillId, standingOrder: true, readOnlyOnly: hasReadOnlyBindings(material.description),
      });
      const outcome = await input.stores.l4.start({
        executionId,
        materialRef,
        adapter: lease.skillAdapterPort,
        grantAuthority,
      }).catch(error => {
        activeExecMeta.delete(executionId);
        readOnlyExecutionIds.delete(executionId);
        throw error;
      });
      if (outcome.kind === "rejected") {
        activeExecMeta.delete(executionId);
        readOnlyExecutionIds.delete(executionId);
        if (
          input.skillMetrics !== undefined &&
          markMetricExecutionRecorded(executionId)
        ) {
          input.skillMetrics.recordMaterial(material, {
            executionId,
            coreSessionId: sessionId,
            source: "standing_order",
            rejected: { code: outcome.code, reason: outcome.reason },
          });
        }
        return {
          ok: false,
          executionId,
          code: outcome.code,
          reason: outcome.reason,
        };
      }
      consumeTerminalExecMeta(executionId, outcome.status, outcome.summary, clock());
      if (
        outcome.status === "completed" ||
        outcome.status === "failed" ||
        outcome.status === "cancelled" ||
        outcome.status === "unknown"
      ) {
        recordTerminalExecution(executionId);
      }
      return {
        ok: true,
        executionId,
        status: outcome.status,
        summary: outcome.summary,
      };
    };
    const standingOrderListeners = new Set<
      (event: StandingOrderResultEvent) => void
    >();
    const queuedResultListeners = new Set<
      (event: StandingOrderResultEvent) => void
    >();
    const validateSkillInputs = async (
      skill: SkillRef,
      inputs: Readonly<Record<string, unknown>>,
      purpose: "reflex" | "queue"
    ): ReturnType<SkillInputValidator> => {
      const environment = await envFor(purpose === "queue");
      const resolved = await skills.resolver.resolve(skill, inputs, environment);
      const sigHint = resolved.inputSignature
        ? `; expected inputContract: ${resolved.inputSignature}`
        : "";
      let base: Pick<
        FixedBaseExecution, "registrationId" | "providerRegistrationRevision" | "implementation"
      > | undefined;
      if (resolved.status === "resolved") {
        const root = resolved.description.root;
        const rootNode = resolved.description.nodes.find(
          (node) =>
            node.ref.namespace === root.namespace &&
            node.ref.skillId === root.skillId &&
            node.ref.version === root.version &&
            node.ref.contentHash === root.contentHash
        );
        if (rootNode?.kind === "base") {
          base = rootNode.base;
        }
      } else {
        const inputIssue = resolved.diagnostics.find(
          (d) => d.path === "inputs" || d.path.startsWith("inputs.")
        );
        if (purpose === "queue" || inputIssue !== undefined || resolved.code === "invalid_skill_ref") {
          const first = inputIssue ?? resolved.diagnostics[0];
          const detail = first === undefined ? "" : ` at ${first.path}: ${first.message}`;
          return {
            ok: false,
            message: `skill resolution ${resolved.status}${detail} (skill: ${skill.namespace}/${skill.skillId}@${skill.version})${sigHint}`,
          };
        }
        // Execution readiness can fail before the resolver checks the pinned input contract.
        const definition = await skills.validator.validate(skill);
        if (definition.status !== "valid") {
          return { ok: true };
        }
        validateDataValue(definition.analysis.inputContract.input, inputs, "inputs");
        base = definition.analysis.view.baseRegistration ?? undefined;
      }
      if (base === undefined || lease.skillAdapterPort.validateInputs === undefined) {
        return { ok: true };
      }
      const check = await lease.skillAdapterPort.validateInputs({
        implementation: {
          registrationId: base.registrationId,
          providerRegistrationRevision: base.providerRegistrationRevision,
          ...base.implementation,
        },
        inputs,
      });
      if (check.valid) {
        return { ok: true };
      }
      const issue = check.issues[0];
      return {
        ok: false,
        message: issue === undefined
          ? `adapter rejected inputs for ${skill.namespace}/${skill.skillId}@${skill.version}${sigHint}`
          : `adapter rejected inputs at ${issue.path}: ${issue.message}${sigHint}`,
      };
    };
    const dispatchQueuedSkill = async (request: {
      readonly id: string;
      readonly skill: SkillRef;
      readonly inputs: Readonly<Record<string, unknown>>;
      readonly sourceRunId?: string;
      readonly sourceTurnId?: string;
    }): Promise<StandingOrderExecutionResult> => {
      const environment = await envFor();
      const resolved = await skills.resolver.resolve(
        request.skill,
        request.inputs,
        environment
      );
      if (resolved.status !== "resolved") {
        input.skillMetrics?.record({
          id: `queued_pre:${sessionId}:${request.id}`,
          atMs: clock(),
          coreSessionId: sessionId,
          ...(request.sourceRunId === undefined
            ? {}
            : { runId: request.sourceRunId }),
          ...(request.sourceTurnId === undefined
            ? {}
            : { turnId: request.sourceTurnId }),
          namespace: request.skill.namespace,
          skillId: request.skill.skillId,
          version: request.skill.version,
          kind: "unknown",
          source: "queued",
          status: "rejected",
          errorCode: "skill_unavailable",
          errorMessage: resolved.status,
          summary: resolved.status,
        });
        return {
          ok: false,
          code: "skill_unavailable",
          reason: resolved.status,
        };
      }
      const snapshot = await lease.skillAdapterPort.getEnvironment();
      const idempotencyKey = `queued:${request.id}`;
      const materialRef = deriveMaterialRef({ sessionId, idempotencyKey });
      const material = createExecutionMaterial({
        materialRef,
        sessionId,
        origin: {
          sessionId,
          turnId: `agent_queued_next:${request.id}`,
          runId: `agent_queued_next:${request.id}`,
          toolCallId: idempotencyKey,
        },
        description: resolved.description,
        binding: lease.skillAdapterPort.binding,
        environment: snapshot,
        clock,
      });
      let created;
      try {
        created = await input.stores.materialStore.create(material);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        input.skillMetrics?.record({
          id: `queued_mat:${sessionId}:${request.id}`,
          atMs: clock(),
          coreSessionId: sessionId,
          ...(request.sourceRunId === undefined
            ? {}
            : { runId: request.sourceRunId }),
          ...(request.sourceTurnId === undefined
            ? {}
            : { turnId: request.sourceTurnId }),
          namespace: request.skill.namespace,
          skillId: request.skill.skillId,
          version: request.skill.version,
          kind: "unknown",
          source: "queued",
          status: "rejected",
          errorCode: "material_failed",
          errorMessage: reason,
          summary: reason,
        });
        return {
          ok: false,
          code: "material_failed",
          reason,
        };
      }
      if (created.kind === "conflict") {
        const reason = "the queued execution already exists";
        input.skillMetrics?.record({
          id: `queued_dup:${sessionId}:${request.id}`,
          atMs: clock(),
          coreSessionId: sessionId,
          ...(request.sourceRunId === undefined
            ? {}
            : { runId: request.sourceRunId }),
          ...(request.sourceTurnId === undefined
            ? {}
            : { turnId: request.sourceTurnId }),
          namespace: request.skill.namespace,
          skillId: request.skill.skillId,
          version: request.skill.version,
          kind: "unknown",
          source: "queued",
          status: "rejected",
          errorCode: "duplicate_execution",
          errorMessage: reason,
          summary: reason,
        });
        return {
          ok: false,
          code: "duplicate_execution",
          reason,
        };
      }
      const executionId = `queued_${sessionId}_${request.id}`;
      const queuedTargetKey = extractGenericTargetKey(request.inputs);
      registerActiveExecMeta(executionId, {
        skillId: request.skill.skillId,
        readOnlyOnly: hasReadOnlyBindings(material.description),
        ...(queuedTargetKey === undefined ? {} : { targetKey: queuedTargetKey }),
        ...(isChatSendSkillId(request.skill.skillId)
          ? { includesChatSend: true }
          : {}),
        ...(request.sourceRunId === undefined
          ? {}
          : { originRunId: request.sourceRunId }),
      });
      if (
        input.skillMetrics !== undefined &&
        (request.sourceRunId !== undefined ||
          request.sourceTurnId !== undefined)
      ) {
        if (queuedExecSource.size >= 128) {
          const oldest = queuedExecSource.keys().next().value;
          if (oldest !== undefined) {
            queuedExecSource.delete(oldest);
          }
        }
        queuedExecSource.set(executionId, {
          ...(request.sourceRunId === undefined
            ? {}
            : { runId: request.sourceRunId }),
          ...(request.sourceTurnId === undefined
            ? {}
            : { turnId: request.sourceTurnId }),
        });
      }
      let outcome;
      try {
        outcome = await input.stores.l4.start({
          executionId,
          materialRef,
          adapter: lease.skillAdapterPort,
          grantAuthority,
        });
      } catch (error) {
        activeExecMeta.delete(executionId);
        readOnlyExecutionIds.delete(executionId);
        discardRunActionSample(executionId);
        queuedExecSource.delete(executionId);
        throw error;
      }
      if (outcome.kind === "rejected") {
        activeExecMeta.delete(executionId);
        readOnlyExecutionIds.delete(executionId);
        discardRunActionSample(executionId);
        queuedExecSource.delete(executionId);
        if (
          input.skillMetrics !== undefined &&
          markMetricExecutionRecorded(executionId)
        ) {
          input.skillMetrics.recordMaterial(material, {
            executionId,
            coreSessionId: sessionId,
            ...(request.sourceRunId === undefined
              ? {}
              : { runId: request.sourceRunId }),
            ...(request.sourceTurnId === undefined
              ? {}
              : { turnId: request.sourceTurnId }),
            source: "queued",
            rejected: { code: outcome.code, reason: outcome.reason },
          });
        }
        return {
          ok: false,
          executionId,
          code: outcome.code,
          reason: outcome.reason,
        };
      }
      consumeTerminalExecMeta(
        executionId,
        outcome.status,
        outcome.summary,
        clock()
      );
      if (
        outcome.status === "completed" ||
        outcome.status === "failed" ||
        outcome.status === "cancelled" ||
        outcome.status === "unknown"
      ) {
        recordTerminalExecution(executionId);
      }
      return {
        ok: true,
        executionId,
        status: outcome.status,
        summary: outcome.summary,
      };
    };
    const stopStandingOrderResults = input.stores.l4.subscribe((event) => {
      if (
        event.type === "progress" &&
        event.status === "running" &&
        event.progress === undefined &&
        input.skillMetrics !== undefined
      ) {
        recordIncrementalExecution(event.executionId);
        return;
      }
      const settledUnknown =
        event.type === "important_event" && event.status === "unknown";
      if (
        event.type !== "completed" &&
        event.type !== "failed" &&
        event.type !== "cancelled" &&
        !settledUnknown
      ) {
        return;
      }
      if (event.executionId.startsWith(`standing_${sessionId}_`)) {
        void refreshReflexCache();
        for (const listener of standingOrderListeners) {
          listener({
            executionId: event.executionId,
            status: event.status,
            summary: event.summary,
            occurredAt: event.occurredAt,
            revision: event.revision,
          });
        }
        return;
      }
      if (event.executionId.startsWith(`queued_${sessionId}_`)) {
        for (const listener of queuedResultListeners) {
          listener({
            executionId: event.executionId,
            status: event.status,
            summary: event.summary,
            occurredAt: event.occurredAt,
            revision: event.revision,
          });
        }
      }
    });
    const runtimeFacade: typeof runtimeInstance = {
      ...runtimeInstance,
      async run(runInput) {
        let acceptedRunId: string | undefined;
        const callerOnAccepted = runInput.onAccepted;
        try {
          const result = await runtimeInstance.run({
            ...runInput,
            onAccepted: async (accepted) => {
              acceptedRunId = accepted.runId;
              beginRunHandoffTrace(accepted.runId, runInput.trigger);
              if (runInput.trigger.type === "game_event" && isExplosionEventName(runInput.trigger.event)) {
                lastExplosionAt = clock();
                cognition.invalidateBlueprintPatrol();
              }
              await callerOnAccepted?.(accepted);
              await refreshObservationsBeforeRun(sessionId);
            },
          });
          finishRunHandoffTrace(
            result.runId,
            result.status,
            clock(),
            runInput.trigger,
            result.finalMessage?.content
          );
          return result;
        } catch (error) {
          if (acceptedRunId !== undefined) {
            finishRunHandoffTrace(
              acceptedRunId,
              "failed",
              clock(),
              runInput.trigger
            );
          }
          throw error;
        }
      },
    };
    const skillAuthor = skills.skillAuthor;
    // Use the same listing tool with an isolated view of authorized skills.
    const capabilityListTool = skillAuthor === undefined
      ? undefined
      : createResourceTools({
          service: createResourceService({
            access: { sessionId, principalKey: input.profileId, binding: resourceBinding },
            view: () => ({
              generation: 0,
              providers: [skills.capabilityProvider],
              info: {
                generation: 0,
                sessionId,
                providerIds: [skills.capabilityProvider.id],
                toolNames: ["capability__list"],
                catalogRevision: "0",
              },
            }),
            clock,
          }),
        }).find((tool) => tool.name === "capability__list");
    return {
      runtime: runtimeFacade,
      sessionId,
      observer: observer.observer,
      record: (event) => observer.push(event),
      ...(skillAuthor === undefined || capabilityListTool === undefined
        ? {}
        : {
            learningTriageTools: {
              skillAuthorTool: skillAuthor.tool,
              capabilityListTool,
              onMainAgentSignal: (signal: ContextSignal) => {
                invalidateAdapterRunObservations();
                const previous = candidateReminders.findIndex((entry) => entry.id === signal.id);
                if (previous !== -1) candidateReminders.splice(previous, 1);
                if (candidateReminders.length >= 8) candidateReminders.shift();
                candidateReminders.push(signal);
              },
              hasActiveAuthorJob: () =>
                skillAuthor.readJobs(sessionId).some((job) => job.status === "running"),
            },
          }),
      standingOrderExecutor,
      standingOrderResults: {
        subscribe(listener) {
          standingOrderListeners.add(listener);
          return () => {
            standingOrderListeners.delete(listener);
          };
        },
      },
      resolveSkillHandle: (handle) => activeHandles?.resolveSkillRef(handle),
      listReflexSkillContracts: () => skills.listReflexSkillContracts(),
      refreshReflexCache,
      ...(blueprintsEnabled
        ? {
            readBlueprintProgressState: () => {
              const matchedById: Record<string, number> = {};
              for (const record of cognition.readActiveBlueprints()) {
                if (record.progress !== undefined) {
                  matchedById[record.blueprintId] = record.progress.matchedCells;
                }
              }
              return { matchedById, lastCompletedAt: lastBlueprintCompletedAt };
            },
          }
        : {}),
      consumeClosedStageBoundary: () => {
        const id = pendingClosedStageBoundaryId;
        pendingClosedStageBoundaryId = undefined;
        return id;
      },
      hasPendingClosedStageBoundary: () =>
        pendingClosedStageBoundaryId !== undefined,
      armClosedStageBoundary: (workspaceId: string) => {
        pendingClosedStageBoundaryId = workspaceId;
      },
      validateSkillInputs: (skill, inputs) =>
        validateSkillInputs(skill, inputs, "reflex").catch((error: unknown) => ({
          ok: false,
          message: error instanceof SkillValidationFailure
            ? `${error.path}: ${error.message}`
            : `input validation failed: ${errorMessage(error)}`,
        })),
      validateQueuedSkill: (skill, inputs) => validateSkillInputs(skill, inputs, "queue"),
      dispatchQueuedSkill,
      queuedExecutionResults: {
        subscribe(listener) {
          queuedResultListeners.add(listener);
          return () => {
            queuedResultListeners.delete(listener);
          };
        },
      },
      flushSkillMetrics: async () => {
        if (pendingMetricReads.size > 0) {
          await Promise.allSettled([...pendingMetricReads.values()]);
        }
        await input.skillMetrics?.flush().catch(() => undefined);
      },
      ...(worldProvider === undefined
        ? {}
        : {
            resubscribeObservations() {
              if (observationsClosed) return;
              invalidateAdapterRunObservations();
              stopObservations?.();
              stopObservations = attachObservationFeed();
            },
          }),
      ...(restored === undefined ? {} : { restore: restored }),
      async close(closeOptions?: { readonly timeoutMs?: number }) {
        observationsClosed = true;
        invalidateAdapterRunObservations();
        blueprintDesignListeners.clear();
        await cognition.disposeBlueprintDesigner();
        await skills.skillAuthor?.dispose();
        stopObservations?.();
        try {
          await runtimeInstance.shutdown(
            closeOptions?.timeoutMs === undefined
              ? undefined
              : { timeoutMs: closeOptions.timeoutMs }
          );
        } finally {
          stopExecution?.();
          stopStandingOrderResults();
          standingOrderListeners.clear();
          queuedResultListeners.clear();
          activeExecMeta.clear();
          readOnlyExecutionIds.clear();
          trialRoots.clear();
          if (pendingMetricReads.size > 0) {
            await Promise.allSettled([...pendingMetricReads.values()]);
          }
          await input.skillMetrics?.flush().catch(() => undefined);
          recordedMetricExecutions.clear();
          recordedEvidenceExecutions.clear();
          candidateReminders.length = 0;
          queuedExecSource.clear();
          await observer.dispose();
        }
      },
    };
  } catch (error) {
    invalidateAdapterRunObservations();
    blueprintDesignListeners.clear();
    await disposeBlueprintDesigner?.();
    await disposeSkillAuthor?.();
    stopObservations?.();
    stopExecution?.();
    activeExecMeta.clear();
    readOnlyExecutionIds.clear();
    trialRoots.clear();
    if (runtime !== undefined) {
      await runtime.shutdown().catch(() => undefined);
    }
    await observerState.dispose();
    await lease.gameAdapterPort.shutdown?.();
    throw error;
  }
}


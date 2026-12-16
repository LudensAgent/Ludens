import type { AgendaLimits, AgendaStore } from "@ludensagent/core/context-state/agenda-types.ts";
import type { AgentRunResult } from "@ludensagent/core/agent/types.ts";
import type {
  ContextFocus,
  ContextPorts,
  ContextPromptSource,
  ContextSignal,
  StateSnapshotDeclaration,
} from "@ludensagent/core/context/types.ts";
import type { ContextArtifactAccess } from "@ludensagent/core/context-state/types.ts";
import type {
  WorkingContextLimits,
  WorkingContextStore,
} from "@ludensagent/core/context-state/workspace-types.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type {
  ExecutionOriginValidator,
  ExecutionPort,
  ExecutionRecoveryReport,
  ExecutionRuntime,
  ExecutionVersionGuard,
  ExternalExecutionRequest,
} from "@ludensagent/core/execution/types.ts";
import type { WakeupRateLimitOptions } from "@ludensagent/core/events/event-manager.ts";
import type {
  EventProcessResult,
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
  MindEvent,
} from "@ludensagent/core/events/types.ts";
import type {
  SessionEventDiagnostic,
} from "@ludensagent/core/events/source-binding.ts";
import type { WakeupDeliveryStore } from "@ludensagent/core/events/wakeup.ts";
import type {
  AdapterInitialContext,
  GameAdapterPort,
} from "@ludensagent/core/extensions/adapter-registry.ts";
import type { ExtensionViewInfo } from "@ludensagent/core/extensions/resources.ts";
import type { ToolHandleStore } from "@ludensagent/core/extensions/tool-projection.ts";
import type {
  ResourceBinding,
  ResourceProvider,
} from "@ludensagent/core/extensions/types.ts";
import type { HookManagerOptions } from "@ludensagent/core/hooks/manager.ts";
import type { HookManager } from "@ludensagent/core/hooks/types.ts";
import type {
  MetricsCollector,
  MetricsCollectorOptions,
} from "@ludensagent/core/metrics/types.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import type { ModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import type { ModeRequestRateLimit } from "@ludensagent/core/reasoning/mode-manager.ts";
import type {
  ModeChangeRecord,
  ReasoningProfile,
  ReasoningProfiles,
  ReasoningRequestStore,
} from "@ludensagent/core/reasoning/types.ts";
import type { SessionLeaseStore } from "@ludensagent/core/session/lease.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import type {
  MindSession,
  MindTrigger,
  ReasoningMode,
  RestoreReport,
  RestoreResult,
  RunId,
  SessionId,
  SessionStatus,
  TurnId,
} from "@ludensagent/core/session/types.ts";
import type { ResearchArtifactStore } from "@ludensagent/core/subagents/artifact-store.ts";
import type { ResearchWorkSpec } from "@ludensagent/core/subagents/execution-port.ts";
import type {
  IsolatedResearchRunner,
  SharedAdmissionWindow,
} from "@ludensagent/core/subagents/types.ts";
import type { ToolAccessPolicy, ToolDispatcherDeps } from "@ludensagent/core/tools/dispatcher.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import type {
  ToolDisclosureLimits,
  ToolPackageInput,
} from "@ludensagent/core/tool-packages/types.ts";

export interface MindRuntimeToolOptions extends Pick<ToolDispatcherDeps, "onInvalidArguments"> {
  /**
   * Tools registered before the Session or Adapter contributes more. They are
   * copied into each Session's runtime-owned registry.
   */
  initial?: readonly RegisteredTool[];

  /**
   * Composition-owned authorization. Without it the Dispatcher fails closed
   * for tools that declare side effects or permissions.
   */
  accessPolicy?: ToolAccessPolicy;

  /** Used when a tool does not declare its own timeout. */
  defaultTimeoutMs?: number;
}

export type ToolDisclosureMode = "all" | "progressive";

export interface MindRuntimeToolPackageOptions {
  /** Defaults to `all`, preserving the full registered tool view. */
  mode?: ToolDisclosureMode;

  /** Trusted packages. Only valid with `mode: "progressive"`. */
  packages?: readonly ToolPackageInput[];

  /** Tools always visible in progressive mode, in addition to management. */
  residentToolNames?: readonly string[];

  /** Packages activated when each Run begins. */
  preloadedPackageIds?: readonly string[];

  limits?: Partial<ToolDisclosureLimits>;
}

export interface MindRuntimeContextOptions {
  /**
   * Caller-supplied Context ports. They are borrowed and never mutated.
   * Adapter-provided ports take precedence for a source they define.
   */
  ports?: ContextPorts;
}

/**
 * Explicit opt-in for the F5 context information lifecycle. When disabled,
 * the runtime registers no artifact reader and admits no tool results.
 */
export interface MindRuntimeContextStateOptions {
  /** Must be `true`; configuring other fields without it is rejected. */
  enabled: boolean;

  /** Results below this many UTF-16 code units are not indexed. */
  minArtifactChars?: number;

  /** Bounded Reader limits for the transcript-backed default access. */
  reader?: {
    maxPageChars?: number;
    maxResponseChars?: number;
    maxResponseTokens?: number;
  };

  /**
   * Borrowed artifact access. When absent, the runtime creates a
   * transcript-backed access that is owned by this runtime instance. A
   * borrowed access owns its limits and binding; combining it with the
   * default-access options is rejected. It must honor the admission signal
   * and bound every read.
   */
  access?: ContextArtifactAccess;

  /** Trusted world binding recorded on artifact descriptors. */
  worldBindingKey?: string;

  /**
   * Task workspaces. Present means enabled. A borrowed store owns its limits;
   * otherwise the runtime owns an in-memory store.
   */
  workspace?: MindRuntimeContextStateWorkspaceOptions;

  /** Borrowed agenda for this logical session/world. Its owner selects its persistence scope. */
  agenda?: { store?: AgendaStore; limits?: Partial<AgendaLimits> };

  /**
   * Bounded request projection. Present means enabled. Large completed tool
   * results are replaced by a deterministic reference view and, when a
   * workspace has committed conclusions for the source, a distilled view.
   * The original transcript is never rewritten.
   */
  projection?: MindRuntimeContextStateProjectionOptions;
}

export interface MindRuntimeContextStateProjectionOptions {
  /** Results below this many UTF-16 code units keep their original body. */
  minProjectedChars?: number;

  /**
   * Optional lower threshold applied only at history-window shift boundaries
   * (or cold restore when the window is already past sequence 1). Older tool
   * results in `[boundaryMinProjectedChars, minProjectedChars)` stay inline
   * while inside the active cache epoch so mid-window prefix caches are never
   * invalidated, then fold into artifact references when the window slides.
   */
  boundaryMinProjectedChars?: number;

  /**
   * Number of newest transcript sequences kept inline even across a window
   * boundary when `boundaryMinProjectedChars` is configured; defaults to 8.
   */
  boundaryKeepRecentMessages?: number;

  /** Maximum projected results per Model Call; defaults to 64. */
  maxEntries?: number;
}

export interface MindRuntimeContextStateWorkspaceOptions {
  /**
   * Borrowed workspace store. Combining it with `limits` is rejected because
   * the borrowed store owns its bounds. Writes must be fenced by the runtime.
   */
  store?: WorkingContextStore;

  /** Limits for the runtime-owned in-memory store and overview rendering. */
  limits?: Partial<WorkingContextLimits>;

  /**
   * Optional read-only runtime facts (such as online-adjusted progress or
   * detour age) merged into the rendered workspace overview. Must not perform
   * I/O, choose goals, or mutate state.
   */
  readRuntimeFacts?: (
    sessionId: SessionId
  ) => Partial<
    import("@ludensagent/core/context-state/workspace-overview.ts").WorkspaceRuntimeFacts
  > | undefined;

  /**
   * Optional best-effort hook invoked when durable anchors or findings are
   * promoted to a project workspace, allowing composition layers to archive
   * them into searchable long-term memory.
   */
  onPromoteToParent?: import("@ludensagent/core/context-state/workspace-tools.ts").WorkspaceToolsOptions["onPromoteToParent"];

  /**
   * Optional adapter-declared aggregate resource metrics exposed in the
   * `context__workspace` `needs` tool schema so the Agent sees canonical keys
   * and units.
   */
  resourceMetrics?: import("@ludensagent/core/context-state/workspace-tools.ts").WorkspaceToolsOptions["resourceMetrics"];

  /**
   * Optional composition predicate returning true when closing a stage inside a
   * `fast` Run should defer next-stage creation to the next Run so
   * strategic-boundary escalation to `deliberate` is not bypassed in-turn.
   */
  deferSameRunStageCreate?: import("@ludensagent/core/context-state/workspace-tools.ts").WorkspaceToolsOptions["deferSameRunStageCreate"];
  hasPendingStageBoundary?: import("@ludensagent/core/context-state/workspace-tools.ts").WorkspaceToolsOptions["hasPendingStageBoundary"];
  deferFastUnfinishedStageClose?: import("@ludensagent/core/context-state/workspace-tools.ts").WorkspaceToolsOptions["deferFastUnfinishedStageClose"];
  onFastStageBoundaryDeferred?: import("@ludensagent/core/context-state/workspace-tools.ts").WorkspaceToolsOptions["onFastStageBoundaryDeferred"];
}

/**
 * Optional trusted source of dynamic per-Run observations.
 *
 * The runtime reads it synchronously once at Run admission, from
 * already-completed in-memory facts. It must not trigger observation work,
 * await I/O, choose goals, or mutate runtime state. Signals returned here are
 * merged into the same bounded dynamic context as caller signals; a failure
 * is reported and never blocks the Run.
 */
export interface MindRuntimeRunObservationSource {
  /**
   * Returns candidate signals. The runtime re-validates every value with the
   * public ContextSignal parser at the Run boundary, so a malformed producer
   * cannot inject untyped context or fail the Run.
   */
  read(context: {
    readonly sessionId: SessionId;
    readonly reasoningMode?: ReasoningMode;
  }): readonly unknown[];
}

export interface MindRuntimeAdapterOptions {
  /**
   * Borrowed game adapter. The runtime owns registration/activation and
   * calls the adapter's shutdown hook; the adapter must not close a
   * caller-owned game connection unless its own lifecycle requires it.
   */
  adapter: GameAdapterPort;

  /** Bound world/execution identity; never derived from model arguments. */
  binding: ResourceBinding;

  /** Trusted memory/resource owner authorized by the composition layer. */
  principalKey: string;

  /** General-scope providers committed with the adapter view. */
  generalProviders?: readonly ResourceProvider[];

  /**
   * Providers committed to the explicit resource view but excluded from
   * adapter-derived automatic-retrieval ContextPorts. Use for read-only views
   * over caller-supplied ports so P3 keeps using those ports.
   */
  resourceOnlyProviders?: readonly ResourceProvider[];

  adapterInitializeTimeoutMs?: number;
}

export interface MindRuntimeReasoningOptions {
  /** Borrowed mode policy. Defaults to the P4 default policy. */
  policy?: ModePolicy;

  /**
   * Advisory Pending Mode Request store. A supplied store is borrowed; without
   * one, a runtime-owned in-memory store is used. Pending requests are
   * advisory and the default store is not restored across process restarts;
   * inject a persistent store if they must survive.
   */
  pendingStore?: ReasoningRequestStore;

  requestRateLimit?: ModeRequestRateLimit;

  /**
   * Fact-derived default mode for a Run, evaluated after an Agent request and
   * before an event suggestion. It must not choose goals or strategies; it
   * only maps trigger facts to the default reasoning profile. An explicit
   * operator override suppresses it for the next Run.
   */
  modeDefaults?: (trigger: MindTrigger) => {
    readonly mode: ReasoningMode;
    readonly reason?: string;
    /**
     * How the default participates in policy: `runtime` always applies,
     * `event`/`agent` let ModePolicy honor or refuse the suggestion.
     */
    readonly source?: "runtime" | "event" | "agent";
    /**
     * When true, skips automatic failure-streak escalation (`fast -> deliberate`)
     * for this trigger while still honoring explicit Agent mode requests and
     * manual operator overrides.
     */
    readonly suppressFailureEscalation?: boolean;
  } | undefined;

  /**
   * Optional per-Run override of the resolved ReasoningProfile (for example,
   * applying a session's `retrospectiveTemplate` on `macro_retrospective`
   * runs without adding a third ReasoningMode or mutating shared state).
   */
  resolveRunProfile?: (input: {
    readonly trigger: MindTrigger;
    readonly mode: ReasoningMode;
    readonly profile: ReasoningProfile;
  }) => ReasoningProfile | undefined;

  /** Observes committed mode changes (audit and test seam). */
  onModeChange?: (record: ModeChangeRecord) => void;

  /**
   * Optional classifier identifying completed read-only observation executions
   * that should not reset the consecutive operational failure streak.
   */
  isReadOnlyExecution?: (executionId: string) => boolean;
}

export interface MindRuntimeEventSourceOptions {
  source: GameEventSource;
  normalizer: GameEventNormalizer;
}

export interface MindRuntimeSessionEventContext {
  readonly sessionId: SessionId;
  /** Trusted adapter binding when an adapter is active. */
  readonly binding?: ResourceBinding;
}

export interface MindRuntimeSessionEventSource {
  readonly source: GameEventSource;
  readonly normalizer: GameEventNormalizer;
  readonly environmentBindingId?: string;
}

export interface WakeupRunObservation {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  trigger: MindTrigger;
}

export interface WakeupRunFinishObservation extends WakeupRunObservation {
  result?: MindRuntimeRunResult;
  /** Present when the Run failed before producing a result. */
  error?: unknown;
}

export interface MindRuntimeEventOptions {
  /** Reports stale/duplicate/gap/queue diagnostics from bound sources. */
  onEventDiagnostic?: (diagnostic: SessionEventDiagnostic) => void;

  /**
   * Observes a Run accepted by the Wakeup Port, after Core accepted it and
   * before the Agent Loop executes. Observers cannot change the Run outcome.
   */
  onWakeupRunAccepted?: (
    observation: WakeupRunObservation
  ) => void | Promise<void>;

  /**
   * Observes the terminal outcome of a wakeup Run. A rejected observer is
   * reported through `onError` and never changes the Run result.
   */
  onWakeupRunFinished?: (
    observation: WakeupRunFinishObservation
  ) => void | Promise<void>;

  /**
   * Optional composition hook returning additional in-flight game execution ids
   * (such as staged continuations) so superseded execution or skill-author
   * notices persist as passive observations instead of waking a busy Session.
   */
  getRunningExecutionIds?: (
    sessionId: SessionId
  ) => readonly string[] | Promise<readonly string[]>;

  /**
   * Optional composition hook returning true when a scheduled strategic turn
   * (such as a pending macro retrospective) is ready to run while idle.
   * While true, non-urgent (low/normal) event wakeups defer in the P5 queue
   * instead of preempting the scheduled turn; high/critical events still wake.
   */
  shouldDeferNonUrgentWakeup?: (
    sessionId: SessionId
  ) => boolean | Promise<boolean>;
  /**
   * Borrowed explicit ingresses in addition to the active adapter's source.
   * The caller owns their Session routing and isolation contract; the runtime
   * subscribes them without a per-Session binding. Use `sourcesForSession` or
   * the adapter source when Core must own the binding identity.
   */
  sources?: readonly MindRuntimeEventSourceOptions[];

  /**
   * Trusted per-Session source factory. The runtime owns the resulting
   * subscription binding; the source remains borrowed.
   */
  sourcesForSession?: (
    context: MindRuntimeSessionEventContext
  ) =>
    | readonly MindRuntimeSessionEventSource[]
    | Promise<readonly MindRuntimeSessionEventSource[]>;

  /**
   * Borrowed Wakeup delivery store. Without it the runtime owns an in-memory
   * store. A persistent store must provide `list` for restart reconciliation;
   * cross-process deployment additionally needs atomic create/CAS semantics
   * that `createFileWakeupDeliveryStore` does not provide.
   */
  wakeupDelivery?: WakeupDeliveryStore;

  wakeupRateLimit?: WakeupRateLimitOptions;
  maxEventsPerProcess?: number;

  /** Reports normalization, publish, and unsubscribe failures. */
  onError?: (error: unknown, raw: unknown) => void;
}

export interface ExecutionToolsContext {
  /** Session-scoped handle store shared with resource and capability tools. */
  readonly handles: ToolHandleStore;
  /**
   * Returns true when a high or critical event arrived for `sessionId` at or
   * after `sinceMs`, allowing long-running execution waits (`skill__execute`
   * and `skill__sequence`) to yield early to the Mind.
   */
  readonly hasPendingUrgentEvent?: (
    sessionId: SessionId,
    sinceMs: number
  ) => Promise<boolean>;
}

export interface MindRuntimeExecutionOptions {
  /** Explicit Journal. Required whenever P6 composition is enabled. */
  journal: ExecutionJournal;

  /** Falls back to the activated Adapter's execution port. */
  port?: ExecutionPort;

  /** Composition-owned origin validation; a transcript-based default is used. */
  originValidator?: ExecutionOriginValidator;
  versionGuard?: ExecutionVersionGuard;

  /** Tools that need the P6 runtime itself (for example long actions). */
  tools?: (
    runtime: ExecutionRuntime,
    context: ExecutionToolsContext,
  ) => readonly RegisteredTool[];
}

export interface MindRuntimeSubagentOptions {
  runner: IsolatedResearchRunner;

  /** Trusted composition: builds profile, budget, grant, and resources. */
  resolveWork: (
    request: ExternalExecutionRequest
  ) => ResearchWorkSpec | Promise<ResearchWorkSpec>;

  /**
   * Borrowed artifact store. An owned in-memory store is used when absent;
   * that default supports single-process recovery only. Inject a persistent
   * store for cross-process recovery.
   */
  artifacts?: ResearchArtifactStore;

  /**
   * Borrowed Journal. An owned in-memory Journal is used when absent; that
   * default supports single-process recovery only. Inject a persistent
   * Journal for cross-process recovery.
   */
  journal?: ExecutionJournal;
  maxResultBytes?: number;
  admission?: SharedAdmissionWindow;
}

export interface MindRuntimeLeaseOptions {
  /**
   * Borrowed lease store. Without it the runtime owns an in-memory store.
   *
   * Mode A (one process, one Runtime) needs no sharing. Mode B (one process,
   * several Runtimes) must share one explicit store. Mode C (multi-process)
   * needs an atomic shared store that F3 does not provide.
   *
   * A borrowed store must use the same clock as the runtime and implement
   * `withFence` atomically: the ownership check and the Session write must be
   * serialized against acquire/release, or a takeover can interleave between
   * them. A store without `withFence` is rejected at construction.
   */
  store?: SessionLeaseStore;

  /**
   * Lease TTL. Defaults to 60 seconds. Renewal runs at max(1 second, TTL/3),
   * so choose a TTL comfortably above 3 seconds for reliable idle renewal.
   */
  ttlMs?: number;

  /**
   * Owner identity. Defaults to a generated `runtime_<uuid>`. It must be
   * unique per live Runtime instance. Re-acquiring with the same owner rotates
   * the fencing token and invalidates the older lease handle.
   */
  ownerId?: string;
}

export interface MindRuntimeObservabilityOptions {
  /** Caller-owned Hook manager. It is not disposed by the runtime. */
  hooks?: HookManager;
  /** Caller-owned Metrics collector. It is not reset by the runtime. */
  metrics?: MetricsCollector;

  /** Owned Hook manager configuration, used when `hooks` is absent. */
  hookOptions?: HookManagerOptions;
  /** Owned Metrics collector configuration, used when `metrics` is absent. */
  metricsOptions?: MetricsCollectorOptions;
}

/**
 * Composition dependencies. Ownership:
 *
 * - Borrowed: `model`, `storage`, `prompts`, `adapter.adapter`,
 *   `adapter.generalProviders`, `events.sources`, `execution.port`,
 *   `execution.journal`, `subagents.runner`, `subagents.artifacts`,
 *   `subagents.journal`, `observability.hooks`, `observability.metrics`,
 *   `context.ports`, `reasoning.policy`, `reasoning.pendingStore`, and
 *   caller-supplied clocks/ID generators.
 * - Owned: the SessionManager, the single AgentLoop, per-Session
 *   ToolRegistry/Dispatcher, ContextEngine, GameExtensionRegistry,
 *   EventManager/ingresses, a runtime-owned in-memory WakeupDeliveryStore
 *   when `events.wakeupDelivery` is absent, ExecutionRuntime,
 *   ReasoningModeManager, an owned Hook/Metrics backend created from
 *   `hookOptions`/`metricsOptions`, and the in-memory Subagent
 *   artifact/Journal defaults created when those options are absent.
 *
 * The runtime never closes borrowed storage, providers, ports, or sinks.
 */
export interface MindRuntimeStateSnapshotOptions {
  readonly declaration?: StateSnapshotDeclaration;
  /**
   * Whether the adapter is currently observing: true online, false offline,
   * undefined unknown (for example while connecting).
   */
  readonly online?: () => boolean | undefined | Promise<boolean | undefined>;
}

export interface MindRuntimeInstOptions {
  /** Borrowed model provider used by the single AgentLoop. */
  model: ModelProvider;

  /** Output-token-limit retries per main Run, within its model call budget. Defaults to zero. */
  maxLengthRetries?: number;

  /**
   * Caller-owned Session storage. It must be initialized before use and is
   * closed by its owner, not by runtime shutdown.
   */
  storage: SessionStorage;

  /** Optional game adapter and its trusted resource binding. */
  adapter?: MindRuntimeAdapterOptions;

  /**
   * Optional trusted bridge for dynamic observations. Read before each Model
   * Call in manual, Driver, and wakeup Runs so mid-Run state changes refresh
   * and expired observations stop replaying. Its signals share the existing
   * dynamic-context budget and never replace caller signals.
   */
  runObservations?: MindRuntimeRunObservationSource;

  /**
   * P2: bounded, facts-only state snapshot for each Model Call. The adapter's
   * declaration maps the supported fields; absent fields are omitted. The
   * runtime reads already-committed world facts and execution status only.
   */
  stateSnapshot?: MindRuntimeStateSnapshotOptions;

  /** Event sources, wakeup policy and ingress diagnostics. */
  events?: MindRuntimeEventOptions;

  /**
   * P6 execution runtime, Journal and tools that need it. The execution port
   * falls back to the activated Adapter's port.
   */
  execution?: MindRuntimeExecutionOptions;

  /** Optional isolated research subagent composition. */
  subagents?: MindRuntimeSubagentOptions;

  /** Borrowed, stable prompt source. */
  prompts: ContextPromptSource;

  /** Reasoning profiles. Validated and treated as immutable. */
  profiles: ReasoningProfiles;

  /** Tool registry/dispatcher configuration for owned per-Session state. */
  tools?: MindRuntimeToolOptions;

  /**
   * Optional system tool package disclosure. Defaults to `all`; progressive
   * mode must be explicit and only affects the model-visible tool projection.
   */
  toolPackages?: MindRuntimeToolPackageOptions;

  /** Borrowed Context ports supplied by the composition layer. */
  context?: MindRuntimeContextOptions;

  /**
   * F5 context information lifecycle. Defaults to disabled; enabling it adds a
   * resident bounded Reader and admits persisted tool results.
   */
  contextState?: MindRuntimeContextStateOptions;

  reasoning?: MindRuntimeReasoningOptions;
  observability?: MindRuntimeObservabilityOptions;

  /**
   * Session ownership lease. The default is an owned in-memory store, which
   * supports Mode A and, when shared explicitly, Mode B. Cross-process fencing
   * is an accepted F3 limitation.
   */
  lease?: MindRuntimeLeaseOptions;

  /** Borrowed wall clock. Defaults to Date.now. */
  clock?: () => number;

  /** Borrowed ID source. Defaults to `<prefix>_<uuid>`. */
  generateId?: (prefix: string) => string;
}

export interface CreateMindSessionInput {
  worldSessionId: string;
  adapterId?: string;
}

export type WakeupDeliveryRecoveryIssueCode =
  | "list_unsupported"
  | "list_failed"
  | "session_mismatch"
  | "missing_turn"
  | "missing_run"
  | "missing_run_id"
  | "missing_turn_id"
  | "run_still_active"
  | "turn_ended_without_run"
  | "awaiting_redelivery"
  | "previous_failure"
  | "inspection_failed";

export type RecoveryStageName =
  | "lease"
  | "session"
  | "adapter"
  | "execution"
  | "subagent"
  | "wakeup"
  | "notice"
  | "reasoning";

export type RecoveryStageStatus =
  | "completed"
  | "partial"
  | "blocked"
  | "skipped";

export interface MindRuntimeRecoveryStage {
  name: RecoveryStageName;
  /** Authority that owns the facts reconciled by this stage. */
  source: string;
  /**
   * `completed` may still carry advisory issues (repairs, documented
   * limitations). `partial` means an authority reported unresolved or unknown
   * facts; both `partial` and `blocked` make `ready` false. `skipped` means
   * the stage does not apply to this composition.
   */
  status: RecoveryStageStatus;
  issues: string[];
}

/**
 * Ordered restore reconciliation evidence. The order is lease, Session,
 * adapter/provider view, execution, subagent, wakeup delivery, notice
 * delivery, reasoning: ownership precedes Session facts; Session and adapter
 * facts precede external reconciliation; execution and subagent journals are
 * reconciled before their notices/wakeups can be delivered; reasoning pending
 * is advisory and last. Subagent precedes wakeup/notice because research
 * notices are delivered through the same event path.
 */
export interface MindRuntimeRecoveryReport {
  stages: MindRuntimeRecoveryStage[];
}

export interface WakeupDeliveryRecoveryIssue {
  deliveryKey: string;
  code: WakeupDeliveryRecoveryIssueCode;
  message: string;
  /** A blocking issue makes the Session not ready. */
  blocking: boolean;
}

export interface WakeupDeliveryRecoveryReport {
  checked: number;
  delivered: number;
  pending: number;
  failed: number;
  /** Records transitioned to a later stage during reconciliation. */
  updated: number;
  issues: WakeupDeliveryRecoveryIssue[];
}

/**
 * Runtime-level restore evidence. The P1 RestoreResult is preserved; runtime
 * facts are added separately so a partial setup is never presented as a fully
 * ready Session.
 *
 * `ready` is true only when every stage in `recovery` is `completed` or
 * `skipped`. A `partial` stage (unresolved or unknown authority facts) or a
 * `blocked` stage makes it false. `completed` may still carry advisory issues,
 * and `issues` preserves the cross-stage diagnostics.
 */
export interface MindRuntimeRestoreResult extends RestoreResult {
  adapter: ExtensionViewInfo | null;
  executionRecovery: ExecutionRecoveryReport | null;
  wakeupRecovery: WakeupDeliveryRecoveryReport | null;
  recovery: MindRuntimeRecoveryReport;
  /** Notices observed (not necessarily settled) by this restore pass. */
  observedNotices: number;
  ready: boolean;
  issues: string[];
}

export interface MindRuntimeRunInput {
  /** Defaults to the runtime's active Session. */
  sessionId?: SessionId;

  /**
   * Caller-selected trigger. For `user_input`, the runtime records the
   * trigger content as the Turn's user message; callers must not append it
   * separately.
   */
  trigger: MindTrigger;

  /** Agent-selected context focus, never inferred by the runtime. */
  focus?: ContextFocus;
  signals?: readonly ContextSignal[];

  /** Caller cancellation. */
  signal?: AbortSignal;

  /**
   * Optional hook invoked once this specific Run has been accepted and
   * installed as the Session's active Run, before the Agent Loop executes.
   */
  onAccepted?: (accepted: {
    readonly turnId: TurnId;
    readonly runId: RunId;
  }) => void | Promise<void>;
}

export interface MindRuntimeRunResult extends AgentRunResult {
  turnId: TurnId;
}

export type PublishMindEventInput =
  | { readonly event: MindEvent }
  | { readonly signal: GameSignal };

export type CleanupStatus =
  | "completed"
  | "completed_with_errors"
  | "timed_out";

export const CLEANUP_STEP_NAMES = {
  admission: "admission",
  admissionDrain: "admission_drain",
  runDrain: "run_drain",
  deliveryDrain: "delivery_drain",
  executionState: "execution_state",
  noticeState: "notice_state",
  reasoningState: "reasoning_state",
  eventSessionState: "event_session_state",
  eventManager: "event_manager",
  hooks: "hooks",
  lease: "lease",
  composition: "composition",
  executionRuntime: "execution_runtime",
  subagentRuntime: "subagent_runtime",
  adapter: "adapter",
} as const;

export type CleanupStepName =
  | (typeof CLEANUP_STEP_NAMES)[keyof typeof CLEANUP_STEP_NAMES]
  | `event_ingress:${number}:stop`
  | `event_ingress:${number}:dispose`;

export interface CleanupItem {
  name: string;
  detail?: string;
}

export interface CleanupFailure {
  name: string;
  error: { code?: string; message: string };
}

export interface ShutdownOptions {
  /** Absolute runtime clock deadline. */
  deadlineAt?: number;
  /**
   * Relative deadline; ignored when `deadlineAt` is supplied. Defaults to
   * 30 seconds.
   */
  timeoutMs?: number;
  /** Defaults to "abort". */
  runPolicy?: "wait" | "abort";
}

/**
 * A P6 progress ingress that did not fully drain within its bound. The
 * execution runtime step must stay pending until `whenSettled` resolves if the
 * journal is about to be released.
 */
export interface CleanupProgressIngressPending {
  step: string;
  undrainedEvents: number;
  activeWriters: number;
  whenSettled: Promise<void>;
}

/**
 * Structured shutdown evidence. A timed-out or failed resource is reported and
 * left for a later shutdown; it is never presented as completed.
 */
export interface CleanupReport {
  status: CleanupStatus;
  startedAt: number;
  completedAt?: number;
  deadlineAt?: number;
  completed: CleanupItem[];
  failed: CleanupFailure[];
  pending: CleanupItem[];
  activeRuns: RunId[];
  activeExecutions: string[];
  pendingNotices: string[];
  retryable: boolean;
  /**
   * Present when an execution runtime's progress ingress was incomplete.
   * `whenSettled` is a live promise, so this report is for in-process use and
   * is not JSON-serializable.
   */
  progressIngress?: CleanupProgressIngressPending;
}

export interface MindRuntimeSessionStatus {
  sessionId: SessionId;
  worldSessionId: string;
  adapterId?: string;
  sessionStatus: SessionStatus;

  /**
   * `not_loaded` means the Session is active in storage but this runtime
   * instance is not composing it. A suspended or closed Session reports that
   * stored status whether or not this instance still holds composed state.
   */
  runtimeState: SessionStatus | "not_loaded";

  currentReasoningMode?: ReasoningMode;
  activeRun?: { turnId: TurnId; runId: RunId };
  openExecutionIds: readonly string[];
  /**
   * Subset of `openExecutionIds` that are still actively running (excludes
   * executions whose journal knowledge is `unknown` and will not emit a normal
   * completion event).
   */
  runningExecutionIds?: readonly string[];

  /** Committed adapter/tool/provider view, or null when not composed. */
  adapterView: ExtensionViewInfo | null;
  adapterInitialContext?: AdapterInitialContext;
}

export interface MindRuntimeInst {
  createSession(input: CreateMindSessionInput): Promise<MindSession>;
  restoreSession(sessionId: SessionId): Promise<MindRuntimeRestoreResult>;
  run(input: MindRuntimeRunInput): Promise<MindRuntimeRunResult>;
  publishEvent(input: PublishMindEventInput): Promise<EventProcessResult>;

  /**
   * Processes events retained by P5 after a Run deferred them. It uses the
   * same policy and Wakeup Port as a publish; it never creates a Run directly.
   */
  processPendingEvents(sessionId: SessionId): Promise<EventProcessResult>;

  /** Non-destructive count of events retained in the P5 queue. */
  getPendingEventCount(sessionId: SessionId): Promise<number>;

  /**
   * Non-destructive check for queued high or critical urgency events in P5.
   * Returns false when the queue is empty or holds only low/normal events.
   */
  hasUrgentPendingEvents?(sessionId: SessionId): Promise<boolean>;

  /**
   * Synchronously returns the trigger of the currently executing Run (scoped to
   * `sessionId` when supplied), or `null` when no Run is active. Lock-free so
   * per-Run access policies and observation sources never race queued callers.
   */
  getActiveRunTrigger?(sessionId?: SessionId): MindTrigger | null;

  /**
   * Applies an operator's manual mode choice to the Session. The current Run
   * keeps its fixed mode; the next Run uses this one. A pending Agent/Event
   * request is acknowledged so an explicit operator choice takes precedence.
   */
  setNextRunMode(
    sessionId: SessionId,
    mode: ReasoningMode,
    reason?: string
  ): Promise<void>;

  /**
   * Aborts one active Run through the same P1 interrupt port used by the
   * event policy. Terminal runs interrupt their own AbortController instead.
   */
  interruptRun(
    sessionId: SessionId,
    runId: RunId,
    reason: string
  ): Promise<void>;

  /**
   * Delivers pending external-execution notices through P5. Callers trigger
   * this after a Run or while idle; wakeup is still decided by P5 and routed
   * through the same Run entry. Returns the number of notices observed.
   */
  deliverPendingNotices(sessionId: SessionId): Promise<number>;
  getSessionStatus(sessionId: SessionId): Promise<MindRuntimeSessionStatus>;
  suspendSession(sessionId: SessionId): Promise<void>;
  closeSession(sessionId: SessionId): Promise<void>;

  /**
   * Stops admission, drains or aborts the active Run, drains delivery, and
   * releases owned resources within the deadline. Repeated calls retry
   * unfinished items; a fully completed shutdown is idempotent.
   */
  shutdown(options?: ShutdownOptions): Promise<CleanupReport>;
}

// Re-exported so callers do not need to import Session internals to type the
// report they receive from `restoreSession`.
export type { RestoreReport };

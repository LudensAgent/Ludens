import type { AgentRunResult } from "@ludens/core/agent/types.ts";
import type {
  ContextFocus,
  ContextPorts,
  ContextPromptSource,
  ContextSignal,
} from "@ludens/core/context/types.ts";
import type { ExecutionJournal } from "@ludens/core/execution/journal.ts";
import type {
  ExecutionOriginValidator,
  ExecutionPort,
  ExecutionRecoveryReport,
  ExecutionRuntime,
  ExecutionVersionGuard,
  ExternalExecutionRequest,
} from "@ludens/core/execution/types.ts";
import type { WakeupRateLimitOptions } from "@ludens/core/events/event-manager.ts";
import type {
  EventProcessResult,
  GameEventNormalizer,
  GameEventSource,
  GameSignal,
  MindEvent,
} from "@ludens/core/events/types.ts";
import type {
  AdapterInitialContext,
  GameAdapterPort,
} from "@ludens/core/extensions/adapter-registry.ts";
import type { ExtensionViewInfo } from "@ludens/core/extensions/resources.ts";
import type {
  ResourceBinding,
  ResourceProvider,
} from "@ludens/core/extensions/types.ts";
import type { HookManagerOptions } from "@ludens/core/hooks/manager.ts";
import type { HookManager } from "@ludens/core/hooks/types.ts";
import type {
  MetricsCollector,
  MetricsCollectorOptions,
} from "@ludens/core/metrics/types.ts";
import type { ModelProvider } from "@ludens/core/providers/model-provider.ts";
import type { ModePolicy } from "@ludens/core/reasoning/policy.ts";
import type { ModeRequestRateLimit } from "@ludens/core/reasoning/mode-manager.ts";
import type {
  ReasoningProfiles,
  ReasoningRequestStore,
} from "@ludens/core/reasoning/types.ts";
import type { SessionStorage } from "@ludens/core/session/storage.ts";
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
} from "@ludens/core/session/types.ts";
import type { ResearchArtifactStore } from "@ludens/core/subagents/artifact-store.ts";
import type { ResearchWorkSpec } from "@ludens/core/subagents/execution-port.ts";
import type {
  IsolatedResearchRunner,
  SharedAdmissionWindow,
} from "@ludens/core/subagents/types.ts";
import type { ToolAccessPolicy } from "@ludens/core/tools/dispatcher.ts";
import type { RegisteredTool } from "@ludens/core/tools/types.ts";

export interface MindRuntimeToolOptions {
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

export interface MindRuntimeContextOptions {
  /**
   * Caller-supplied Context ports. They are borrowed and never mutated.
   * Adapter-provided ports take precedence for a source they define.
   */
  ports?: ContextPorts;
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

  adapterInitializeTimeoutMs?: number;
}

export interface MindRuntimeReasoningOptions {
  /** Borrowed mode policy. Defaults to the P4 default policy. */
  policy?: ModePolicy;

  /**
   * Advisory Pending Mode Request store. A supplied store is borrowed; without
   * one, a runtime-owned in-memory store is used.
   */
  pendingStore?: ReasoningRequestStore;

  requestRateLimit?: ModeRequestRateLimit;
}

export interface MindRuntimeEventSourceOptions {
  source: GameEventSource;
  normalizer: GameEventNormalizer;
}

export interface MindRuntimeEventOptions {
  /** Borrowed explicit sources in addition to the active adapter's source. */
  sources?: readonly MindRuntimeEventSourceOptions[];

  wakeupRateLimit?: WakeupRateLimitOptions;
  maxEventsPerProcess?: number;

  /** Reports normalization, publish, and unsubscribe failures. */
  onError?: (error: unknown, raw: unknown) => void;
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
  tools?: (runtime: ExecutionRuntime) => readonly RegisteredTool[];
}

export interface MindRuntimeSubagentOptions {
  runner: IsolatedResearchRunner;

  /** Trusted composition: builds profile, budget, grant, and resources. */
  resolveWork: (
    request: ExternalExecutionRequest
  ) => ResearchWorkSpec | Promise<ResearchWorkSpec>;

  /** Borrowed artifact store; an owned in-memory store is used when absent. */
  artifacts?: ResearchArtifactStore;

  /** Borrowed Journal; an owned in-memory Journal is used when absent. */
  journal?: ExecutionJournal;
  maxResultBytes?: number;
  admission?: SharedAdmissionWindow;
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
 *   EventManager/ingresses/WakeupDeliveryStore, ExecutionRuntime,
 *   ReasoningModeManager, an owned Hook/Metrics backend created from
 *   `hookOptions`/`metricsOptions`, and the in-memory Subagent
 *   artifact/Journal defaults created when those options are absent.
 *
 * The runtime never closes borrowed storage, providers, ports, or sinks.
 */
export interface MindRuntimeInstOptions {
  /** Borrowed model provider used by the single AgentLoop. */
  model: ModelProvider;

  /**
   * Caller-owned Session storage. It must be initialized before use and is
   * closed by its owner, not by runtime shutdown.
   */
  storage: SessionStorage;

  /** Optional game adapter and its trusted resource binding. */
  adapter?: MindRuntimeAdapterOptions;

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

  /** Borrowed Context ports supplied by the composition layer. */
  context?: MindRuntimeContextOptions;

  reasoning?: MindRuntimeReasoningOptions;
  observability?: MindRuntimeObservabilityOptions;

  /** Borrowed wall clock. Defaults to Date.now. */
  clock?: () => number;

  /** Borrowed ID source. Defaults to `<prefix>_<uuid>`. */
  generateId?: (prefix: string) => string;
}

export interface CreateMindSessionInput {
  worldSessionId: string;
  adapterId?: string;
}

/**
 * Runtime-level restore evidence. The P1 RestoreResult is preserved; runtime
 * facts are added separately so a partial setup is never presented as a fully
 * ready Session.
 *
 * In F2.1, `ready` means the P1 Session and local tool/context/reasoning
 * composition are ready. A Session bound to a `gameAdapterId` is reported as
 * not ready until the Adapter composition package binds and activates it;
 * that limitation is listed in `issues`.
 */
export interface MindRuntimeRestoreResult extends RestoreResult {
  adapter: ExtensionViewInfo | null;
  executionRecovery: ExecutionRecoveryReport | null;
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
}

export interface MindRuntimeRunResult extends AgentRunResult {
  turnId: TurnId;
}

export type PublishMindEventInput =
  | { readonly event: MindEvent }
  | { readonly signal: GameSignal };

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
   * Delivers pending external-execution notices through P5. Callers trigger
   * this after a Run or while idle; wakeup is still decided by P5 and routed
   * through the same Run entry. Returns the number of notices observed.
   */
  deliverPendingNotices(sessionId: SessionId): Promise<number>;
  getSessionStatus(sessionId: SessionId): Promise<MindRuntimeSessionStatus>;
  suspendSession(sessionId: SessionId): Promise<void>;
  closeSession(sessionId: SessionId): Promise<void>;
  shutdown(): Promise<void>;
}

// Re-exported so callers do not need to import Session internals to type the
// report they receive from `restoreSession`.
export type { RestoreReport };

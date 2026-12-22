import { randomUUID } from "node:crypto";

import { AgentLoopError } from "@ludensagent/core/agent/errors.ts";
import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import { createContextAgentRequestBuilder } from "@ludensagent/core/agent/context-request-builder.ts";
import type {
  AgentRequestBuilder,
  AgentRunResult,
  ToolResultPersistenceInput,
} from "@ludensagent/core/agent/types.ts";
import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import {
  createTokenCalibrator,
  type TokenCalibrator,
} from "@ludensagent/core/context/token-calibration.ts";
import type {
  ToolCall,
  ToolResult,
} from "@ludensagent/core/protocol/message.ts";
import { MAX_PROJECTION_ENTRIES } from "@ludensagent/core/context/projection.ts";
import { createProjectionDecisionStore } from "@ludensagent/core/context/projection-decisions.ts";
import {
  STATE_SNAPSHOT_FIELDS,
  type ContextEngine,
  type ContextFocus,
  type ContextPorts,
  type ContextProjectionDecisionStore,
  type ContextPromptSource,
  type ContextRetrievalPlan,
  type ContextSignal,
} from "@ludensagent/core/context/types.ts";
import {
  createContextArtifactAccess,
  validateContextArtifactLimits,
} from "@ludensagent/core/context-state/artifact-access.ts";
import { createAgendaTools } from "@ludensagent/core/context-state/agenda-tools.ts";
import { resolveAgendaLimits } from "@ludensagent/core/context-state/agenda-store.ts";
import type { AgendaLimits, AgendaStore } from "@ludensagent/core/context-state/agenda-types.ts";
import { createContextStateTools } from "@ludensagent/core/context-state/tools.ts";
import {
  CONTEXT_STATE_TOOL_NAMES,
  DEFAULT_CONTEXT_ARTIFACT_LIMITS,
  type ContextArtifactAccess,
  type ContextArtifactLimits,
} from "@ludensagent/core/context-state/types.ts";
import { createDistillationTool } from "@ludensagent/core/context-state/distillation-tool.ts";
import { createProjectionVerifier } from "@ludensagent/core/context-state/projection-verifier.ts";
import { parseDistillationReceipt } from "@ludensagent/core/context-state/distillation-receipt.ts";
import {
  buildProjectionPlan,
  createProjectionBoundaryTracker,
  type ProjectionBoundaryTracker,
} from "@ludensagent/core/runtime/projection-plan.ts";
import {
  mergeNoActiveWorkspaceFocus,
  mergeWorkingContextFocus,
  resolveOpenProject,
  resolveParentProject,
  resolveSuspendedStages,
  type WorkspaceRuntimeFacts,
} from "@ludensagent/core/context-state/workspace-overview.ts";
import {
  createFencedWorkingContextStore,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  validateWorkingContextLimits,
} from "@ludensagent/core/context-state/workspace-store.ts";
import {
  createContextManagementPackage,
  createWorkspaceTools,
  type WorkspaceToolsOptions,
} from "@ludensagent/core/context-state/workspace-tools.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContextLimits,
  type WorkingContextStore,
} from "@ludensagent/core/context-state/workspace-types.ts";
import {
  parseContextSignal,
  validateContextFocus,
} from "@ludensagent/core/context/validation.ts";
import { createExecutionCloseGuard } from "@ludensagent/core/execution/close-guard.ts";
import type { ExecutionCloseGuard } from "@ludensagent/core/execution/close-guard.ts";
import {
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import {
  createExecutionNoticeBridge,
  settleClosingWakeups,
} from "@ludensagent/core/execution/notice-bridge.ts";
import { SKILL_RESULT_TOOL_NAME } from "@ludensagent/core/skill-execution/types.ts";
import { createExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import {
  isExecutionClosed,
  type ExecutionNotice,
  type ExecutionNoticeSink,
  type ExecutionOriginValidator,
  type ExecutionProgressIngressShutdownResult,
  type ExecutionRecoveryReport,
  type ExecutionRuntime,
  type ExternalExecutionRequest,
} from "@ludensagent/core/execution/types.ts";
import { createEventManager } from "@ludensagent/core/events/event-manager.ts";
import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import { createEventIngress } from "@ludensagent/core/events/ingress.ts";
import type { EventIngress } from "@ludensagent/core/events/ingress.ts";
import {
  createSessionEventBinding,
} from "@ludensagent/core/events/source-binding.ts";
import type {
  SessionEventDiagnostic,
} from "@ludensagent/core/events/source-binding.ts";
import type {
  EventProcessResult,
  GameSignal,
  MindEvent,
  MindEventContext,
} from "@ludensagent/core/events/types.ts";
import {
  createInMemoryWakeupDeliveryStore,
  createSessionWakeupPort,
  createWakeupDeliveryKey,
  turnEndedBeforeRunMessage,
} from "@ludensagent/core/events/wakeup.ts";
import type {
  RunInterruptPort,
  SessionWakeupStartInput,
  SessionWakeupStartResult,
  WakeupAcceptance,
  WakeupDeliveryRecord,
  WakeupDeliveryStore,
  WakeupPort,
} from "@ludensagent/core/events/wakeup.ts";
import {
  createGameExtensionRegistry,
  type AdapterInitialContext,
  type ExtensionChange,
  type ExtensionChangeBlocker,
  type ExtensionLifecycleGuard,
  type GameExtensionRegistry,
} from "@ludensagent/core/extensions/adapter-registry.ts";
import { isExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  createResourceTools,
  createWorldStatusTool,
  WORLD_STATUS_TOOL_NAME,
} from "@ludensagent/core/extensions/resource-tools.ts";
import {
  createToolHandleStore,
  type ToolHandleStore,
} from "@ludensagent/core/extensions/tool-projection.ts";
import {
  activeSkillHandlesSignal,
  createSkillUsageLedger,
  type SkillUsageLedger,
} from "@ludensagent/core/extensions/skill-usage.ts";
import { readStateSnapshotWithFacts } from "@ludensagent/core/extensions/state-snapshot.ts";
import { deriveExecutionBindingKey } from "@ludensagent/core/extensions/validation.ts";
import { createHookManager } from "@ludensagent/core/hooks/manager.ts";
import type { HookManager } from "@ludensagent/core/hooks/types.ts";
import {
  observeSessionReady,
  wrapContextEngine,
  wrapEventManager,
  wrapModelProvider,
  wrapToolDispatcher,
} from "@ludensagent/core/hooks/wrappers.ts";
import { createMetricsCollector } from "@ludensagent/core/metrics/collector.ts";
import type { MetricsCollector } from "@ludensagent/core/metrics/types.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isAbortSignal,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type {
  ModelRequest,
  TokenUsage,
} from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { createReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import type { ReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import {
  toAgentRunBudget,
  validateReasoningProfile,
  validateReasoningProfiles,
} from "@ludensagent/core/reasoning/profiles.ts";
import { createReasoningModeRequestTool } from "@ludensagent/core/reasoning/request-tool.ts";
import type { ReasoningProfiles } from "@ludensagent/core/reasoning/types.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type { SessionErrorCode } from "@ludensagent/core/session/errors.ts";
import {
  createInMemorySessionLeaseStore,
  createSessionLeaseOwnerId,
  DEFAULT_SESSION_LEASE_TTL_MS,
  SessionLeaseError,
  type SessionLease,
} from "@ludensagent/core/session/lease.ts";
import type { IdPrefix, SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import { validateMindTrigger } from "@ludensagent/core/session/session-validation.ts";
import { isTerminalStatus } from "@ludensagent/core/session/storage.ts";
import type {
  MindRun,
  MindSession,
  MindTrigger,
  TranscriptEntry,
  MindTurn,
  ReasoningMode,
  RunId,
  SessionId,
  TurnId,
} from "@ludensagent/core/session/types.ts";
import {
  createInMemoryResearchArtifactStore,
  type ResearchArtifactStore,
} from "@ludensagent/core/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_RESEARCH_CAPABILITY,
  type ResearchWorkSpec,
} from "@ludensagent/core/subagents/execution-port.ts";
import { createResearchTools } from "@ludensagent/core/subagents/tools.ts";
import {
  SubagentError,
  type IsolatedResearchRunner,
  type SharedAdmissionWindow,
} from "@ludensagent/core/subagents/types.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type {
  ToolAccessPolicy,
  ToolDispatcher,
  ToolDispatcherDeps,
} from "@ludensagent/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { createToolPackageCatalog } from "@ludensagent/core/tool-packages/catalog.ts";
import {
  ToolPackageError,
  isToolPackageError,
} from "@ludensagent/core/tool-packages/errors.ts";
import { createToolDisclosureController } from "@ludensagent/core/tool-packages/controller.ts";
import { validateToolDisclosureLimits } from "@ludensagent/core/tool-packages/exposure.ts";
import type { ToolDisclosureController } from "@ludensagent/core/tool-packages/controller.ts";
import { createToolPackageAccessPolicy } from "@ludensagent/core/tool-packages/policy.ts";
import { createToolPackageTools } from "@ludensagent/core/tool-packages/tools.ts";
import {
  TOOL_PACKAGE_LIMITS,
  TOOL_PACKAGE_TOOL_NAMES,
  type ToolDisclosureLimits,
  type ToolDisclosureRunLimits,
  type ToolPackageCatalog,
} from "@ludensagent/core/tool-packages/types.ts";
import {
  isMindRuntimeError,
  MindRuntimeError,
} from "@ludensagent/core/runtime/errors.ts";
import type { MindRuntimeErrorCode } from "@ludensagent/core/runtime/errors.ts";
import { CLEANUP_STEP_NAMES } from "@ludensagent/core/runtime/types.ts";
import type {
  ResourceBinding,
  ResourceProvider,
} from "@ludensagent/core/extensions/types.ts";
import type {
  CreateMindSessionInput,
  MindRuntimeAdapterOptions,
  MindRuntimeEventSourceOptions,
  MindRuntimeSessionEventContext,
  MindRuntimeSessionEventSource,
  MindRuntimeExecutionOptions,
  MindRuntimeInst,
  MindRuntimeInstOptions,
  MindRuntimeRestoreResult,
  MindRuntimeRunInput,
  MindRuntimeRunResult,
  MindRuntimeSessionStatus,
  MindRuntimeSubagentOptions,
  MindRuntimeToolPackageOptions,
  PublishMindEventInput,
  CleanupFailure,
  CleanupItem,
  CleanupProgressIngressPending,
  CleanupReport,
  CleanupStatus,
  CleanupStepName,
  MindRuntimeRecoveryReport,
  RecoveryStageStatus,
  ShutdownOptions,
  WakeupDeliveryRecoveryIssueCode,
  WakeupDeliveryRecoveryReport,
  WakeupRunFinishObservation,
  WakeupRunObservation,
} from "@ludensagent/core/runtime/types.ts";

interface ResolvedSubagentOptions {
  runner: IsolatedResearchRunner;
  resolveWork: MindRuntimeSubagentOptions["resolveWork"];
  artifacts: ResearchArtifactStore;
  journal: ExecutionJournal;
  maxResultBytes?: number;
  admission?: SharedAdmissionWindow;
}

interface ResolvedToolPackages {
  catalog: ToolPackageCatalog;
  residentToolNames: readonly string[];
  preloadedPackageIds: readonly string[];
  limits?: Partial<ToolDisclosureLimits>;
}

interface NoticeSource {
  bridge: ExecutionNoticeSink;
  journal: ExecutionJournal;
}

interface NoticeDeliveryPass {
  /** Notices observed in this pass, including wakeup-pending results. */
  observed: number;
  /** At least one notice delivery is not settled. */
  pending: boolean;
  /** Earliest persisted retry time for a still-pending delivery. */
  retryAt?: number;
}

interface SessionComposition {
  session: MindSession;
  /** K4: exact Skill contracts this Session already read. */
  skillUsage: SkillUsageLedger;
  /** Session-scoped short handle table shared across resource and Skill tools. */
  toolHandles: ToolHandleStore;
  tools: ToolRegistry;
  dispatcher: ToolDispatcher;
  engine: ContextEngine;
  extensions: GameExtensionRegistry | null;
  ingresses: EventIngress[];
  execution: ExecutionRuntime | null;
  subagentExecution: ExecutionRuntime | null;
  noticeSources: readonly NoticeSource[];
  closeGuards: readonly ExecutionCloseGuard[];
  adapterInitialContext?: AdapterInitialContext;
  adapterInitialContextAt?: number;

  /** Present only in progressive disclosure mode. */
  disclosure?: ToolDisclosureController;

  /** Present only when task workspaces are enabled for this composition. */
  workspace?: WorkspaceRuntimeConfig;
  artifacts?: ArtifactRuntimeConfig;
  projection?: ProjectionRuntimeConfig;

  /** First-seen projection decisions, kept for the composition lifetime. */
  projectionDecisions?: ContextProjectionDecisionStore;

  /** Monotonic history-window boundary tracker for cache-safe deferred projection. */
  projectionBoundaries?: ProjectionBoundaryTracker;

  /** Set only for the Run that currently owns this composition. */
  requestBuilder: AgentRequestBuilder | null;

  /** Per-ingress stop evidence for the shutdown report. */
  stopIngressSteps(
    skip: ReadonlySet<string>,
    wait: CleanupWait
  ): Promise<CleanupStepReport>;

  /** Per-resource disposal evidence. Idempotent per step. */
  cleanupSteps(
    skip: ReadonlySet<string>,
    wait: CleanupWait
  ): Promise<CleanupStepReport>;

  dispose(): Promise<void>;
}

type CleanupWaitResult =
  | { status: "completed" }
  | { status: "failed"; error: unknown }
  | { status: "timed_out" };

type CleanupWait = (
  promise: Promise<unknown>
) => Promise<CleanupWaitResult>;

interface CleanupStepFailure extends CleanupFailure {
  cause?: unknown;
}

interface CleanupStepReport {
  completed: CleanupStepName[];
  failed: CleanupStepFailure[];
  pending: CleanupItem[];
  progressIngress?: CleanupProgressIngressPending;
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

const BLOCKING_SESSION_REPAIRS = new Set(["orphan_run"]);
const PARTIAL_SESSION_REPAIRS = new Set([
  "execution_ref_missing_evidence",
  "execution_ref_missing_correlation",
  "execution_ref_missing_capability",
  "execution_ref_invalid_correlation",
  "execution_ref_conflict",
  "active_context_corrupt",
]);

function cleanupError(error: unknown): CleanupFailure["error"] {
  const code =
    isRecord(error) && typeof error.code === "string"
      ? error.code
      : undefined;
  return {
    ...(code === undefined ? {} : { code }),
    message: errorMessage(error),
  };
}

interface WorkspaceLimitsConfig {
  limits: WorkingContextLimits;
}

interface ResolvedWorkspaceState extends WorkspaceLimitsConfig {
  store?: WorkingContextStore;
  readRuntimeFacts?: (
    sessionId: SessionId
  ) => Partial<WorkspaceRuntimeFacts> | undefined;
  onPromoteToParent?: WorkspaceToolsOptions["onPromoteToParent"];
  resourceMetrics?: WorkspaceToolsOptions["resourceMetrics"];
  deferSameRunStageCreate?: WorkspaceToolsOptions["deferSameRunStageCreate"];
  hasPendingStageBoundary?: WorkspaceToolsOptions["hasPendingStageBoundary"];
  deferFastUnfinishedStageClose?: WorkspaceToolsOptions["deferFastUnfinishedStageClose"];
  onFastStageBoundaryDeferred?: WorkspaceToolsOptions["onFastStageBoundaryDeferred"];
}

interface ProjectionRuntimeConfig {
  minProjectedChars: number;
  boundaryMinProjectedChars?: number;
  boundaryKeepRecentMessages?: number;
  maxEntries: number;
}

interface ResolvedContextState {
  limits: ContextArtifactLimits;
  access?: ContextArtifactAccess;
  worldBindingKey?: string;
  workspace?: ResolvedWorkspaceState;
  agenda?: { store: AgendaStore; limits: AgendaLimits };
  projection?: ProjectionRuntimeConfig;
}

interface ArtifactRuntimeConfig {
  access: ContextArtifactAccess;
  limits: ContextArtifactLimits;
  worldBindingKey?: string;
}

interface WorkspaceRuntimeConfig extends WorkspaceLimitsConfig {
  store: WorkingContextStore;
  currentFacts?: WorkspaceToolsOptions["currentFacts"];
  readRuntimeFacts?: (
    sessionId: SessionId
  ) => Partial<WorkspaceRuntimeFacts> | undefined;
  onPromoteToParent?: WorkspaceToolsOptions["onPromoteToParent"];
  resourceMetrics?: WorkspaceToolsOptions["resourceMetrics"];
  deferSameRunStageCreate?: WorkspaceToolsOptions["deferSameRunStageCreate"];
  hasPendingStageBoundary?: WorkspaceToolsOptions["hasPendingStageBoundary"];
  deferFastUnfinishedStageClose?: WorkspaceToolsOptions["deferFastUnfinishedStageClose"];
  onFastStageBoundaryDeferred?: WorkspaceToolsOptions["onFastStageBoundaryDeferred"];
}

interface CompositionContext {
  sessions: SessionManager;
  prompts: ContextPromptSource;
  systemTools: readonly RegisteredTool[];
  pinnedTools: readonly RegisteredTool[];
  adapter?: MindRuntimeAdapterOptions;
  execution?: MindRuntimeExecutionOptions;
  subagents?: ResolvedSubagentOptions;
  extensionGuard: ExtensionLifecycleGuard;
  ingressPublisher: Pick<EventManager, "publishSignal">;
  events: EventManager;
  eventContext: (
    sessionId: SessionId,
    now?: number
  ) => Promise<MindEventContext>;
  /** Schedules one delivery pass after a terminal notice is persisted. */
  onExecutionNotice: (sessionId: SessionId) => void;
  eventSources: readonly MindRuntimeEventSourceOptions[];
  sourcesForSession?: (
    context: MindRuntimeSessionEventContext
  ) => Promise<readonly MindRuntimeSessionEventSource[]>;
  onEventDiagnostic?: (
    diagnostic: SessionEventDiagnostic
  ) => void;
  onEventError?: (error: unknown, raw: unknown) => void;
  clock: () => number;
  generateId: (prefix: string) => string;
  hooks?: HookManager;
  metrics?: MetricsCollector;
  accessPolicy?: ToolAccessPolicy;
  onInvalidArguments?: ToolDispatcherDeps["onInvalidArguments"];
  defaultTimeoutMs?: number;
  ports?: ContextPorts;
  toolPackages?: ResolvedToolPackages;
  artifacts?: ArtifactRuntimeConfig;
  agenda?: ResolvedContextState["agenda"];
  workspace?: WorkspaceRuntimeConfig;
  projection?: ProjectionRuntimeConfig;

  /** Shared per-Session estimator correction learned from provider usage. */
  tokenCalibrator: TokenCalibrator;
  workspaceFence?: <T>(
    sessionId: SessionId,
    task: () => Promise<T>
  ) => Promise<T>;
}

const HIGH_RUN_FRESH_URGENT_YIELD_MS = 5_000;

interface ActiveRun {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  trigger: MindTrigger;
  startedAt: number;
  controller: AbortController;
  preemptController: AbortController;
  triggerUrgent: boolean;
  triggerGameUrgency: "high" | "critical" | undefined;
  triggerGameEventType: string | undefined;
}

function gameEventTriggerUrgency(
  trigger: MindTrigger
): "high" | "critical" | undefined {
  if (trigger.type === "game_event" && isRecord(trigger.payload)) {
    const urgency = trigger.payload.urgency;
    if (urgency === "high" || urgency === "critical") {
      return urgency;
    }
  }
  return undefined;
}

function isUrgentRunTrigger(trigger: MindTrigger): boolean {
  return (
    trigger.type === "user_input" ||
    gameEventTriggerUrgency(trigger) !== undefined
  );
}

interface WakeupRunInput {
  /** A Turn already created by the event wakeup port. */
  existingTurn: MindTurn;
  retrievalPlan?: ContextRetrievalPlan;
  suggestedMode?: ReasoningMode;
  suggestionReason?: string;
}

interface StartRunInput {
  sessionId: SessionId;
  trigger: MindTrigger;
  focus: ContextFocus;
  signals: readonly ContextSignal[];
  wakeup?: WakeupRunInput;
  signal?: AbortSignal;

  /**
   * Called after the Turn and Run were accepted, before the AgentLoop runs.
   * A rejection marks the Run failed and prevents execution.
   */
  onRunAccepted?: (accepted: WakeupAcceptance) => Promise<void>;
}

interface ValidatedRunInput {
  sessionId?: SessionId;
  trigger: MindTrigger;
  focus: ContextFocus;
  signals: ContextSignal[];
  signal?: AbortSignal;
  onAccepted?: (accepted: WakeupAcceptance) => void | Promise<void>;
}

/**
 * Event plan query wins; the pinned profile keeps authority over its limit
 * and required sources. Wakeup always supplies a query and never a limit.
 */
function mergeRetrievalPlans(
  profilePlan: ContextRetrievalPlan | undefined,
  eventPlan: ContextRetrievalPlan | undefined
): ContextRetrievalPlan | undefined {
  if (profilePlan === undefined) {
    return eventPlan;
  }
  if (eventPlan === undefined) {
    return profilePlan;
  }
  return {
    sources: [
      ...new Set([...profilePlan.sources, ...eventPlan.sources]),
    ],
    ...(eventPlan.query === undefined ? {} : { query: eventPlan.query }),
    ...(profilePlan.limit === undefined
      ? {}
      : { limit: profilePlan.limit }),
    ...(profilePlan.requiredSources === undefined
      ? {}
      : { requiredSources: profilePlan.requiredSources }),
  };
}

function mapTurnStatus(
  result: AgentRunResult
): "completed" | "interrupted" | "failed" {
  switch (result.status) {
    case "completed":
    case "budget_exhausted":
      // P2 maps budget exhaustion to a completed Run. The Turn mirrors that
      // state; AgentRunResult.endReason keeps the budget evidence.
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
  }
}

function validateRunInput(input: unknown): ValidatedRunInput {
  if (!isRecord(input)) {
    throw invalidRuntimeInput("run input must be an object");
  }
  if (
    input.sessionId !== undefined &&
    !isNonEmptyString(input.sessionId)
  ) {
    throw invalidRuntimeInput("sessionId must be a non-empty string");
  }

  let trigger: MindTrigger;
  try {
    trigger = validateMindTrigger(input.trigger);
  } catch (error) {
    throw invalidRuntimeInput(errorMessage(error));
  }

  let focus: ContextFocus = {};
  if (input.focus !== undefined) {
    const candidate = input.focus;
    try {
      validateContextFocus(candidate);
    } catch (error) {
      throw invalidRuntimeInput(errorMessage(error));
    }
    focus = candidate;
  }

  let signals: ContextSignal[] = [];
  if (input.signals !== undefined) {
    if (!Array.isArray(input.signals)) {
      throw invalidRuntimeInput("signals must be an array");
    }
    try {
      signals = input.signals.map((signal, index) =>
        parseContextSignal(signal, `signals[${index}]`)
      );
    } catch (error) {
      throw invalidRuntimeInput(errorMessage(error));
    }
  }

  let signal: AbortSignal | undefined;
  if (input.signal !== undefined) {
    if (!isAbortSignal(input.signal)) {
      throw invalidRuntimeInput("signal must be an AbortSignal");
    }
    signal = input.signal;
  }

  let onAccepted: ValidatedRunInput["onAccepted"];
  if (input.onAccepted !== undefined) {
    if (typeof input.onAccepted !== "function") {
      throw invalidRuntimeInput("onAccepted must be a function");
    }
    onAccepted = input.onAccepted as ValidatedRunInput["onAccepted"];
  }

  return {
    ...(input.sessionId === undefined
      ? {}
      : { sessionId: input.sessionId }),
    trigger,
    focus,
    signals,
    ...(signal === undefined ? {} : { signal }),
    ...(onAccepted === undefined ? {} : { onAccepted }),
  };
}

type ContextPortRequirements = {
  readonly [K in keyof ContextPorts]-?: readonly (
    keyof NonNullable<ContextPorts[K]>
  )[];
};

const CONTEXT_PORT_SOURCES = [
  "memory",
  "knowledge",
  "worldState",
  "spatial",
  "cognitive",
  "capability",
] as const satisfies readonly (keyof ContextPorts)[];

const CONTEXT_PORT_METHODS = {
  memory: ["search"],
  knowledge: ["search"],
  worldState: ["getCurrentState"],
  spatial: ["overview"],
  cognitive: ["query"],
  capability: ["search"],
} as const satisfies ContextPortRequirements;

const CONTEXT_PORT_OPTIONAL_METHODS = {
  memory: [],
  knowledge: ["read"],
  worldState: [],
  spatial: [],
  cognitive: [],
  capability: ["read"],
} as const satisfies ContextPortRequirements;

const SESSION_ERROR_CODE_MAP: Record<
  SessionErrorCode,
  MindRuntimeErrorCode
> = {
  session_not_found: "session_not_found",
  session_already_exists: "session_conflict",
  session_closed: "session_closed",
  session_not_loaded: "session_not_active",
  session_busy: "session_busy",
  session_corrupt: "session_corrupt",
  invalid_transition: "invalid_input",
  invalid_message: "invalid_input",
  duplicate_message: "invalid_input",
  invalid_input: "invalid_input",
  tool_pairing: "invalid_input",
  version_conflict: "invalid_input",
  checkpoint_not_found: "invalid_input",
  checkpoint_invalid: "invalid_input",
  transcript_corrupt: "session_corrupt",
  storage_unavailable: "storage_unavailable",
};

function invalidConfiguration(
  message: string,
  cause?: unknown
): MindRuntimeError {
  return new MindRuntimeError("invalid_configuration", message, {
    ...(cause === undefined ? {} : { cause }),
  });
}

function invalidRuntimeInput(message: string): MindRuntimeError {
  return new MindRuntimeError("invalid_input", message);
}

/** Includes bounded cause messages so cleanup failures keep their origin. */
function errorMessageWithCause(error: unknown, depth = 0): string {
  const message = errorMessage(error);
  const cause = isRecord(error) ? error.cause : undefined;
  if (cause === undefined || depth >= 3) {
    return message;
  }
  return `${message}: ${errorMessageWithCause(cause, depth + 1)}`;
}

function resolveToolPackages(
  value: unknown,
  includeWorkspace: boolean,
  includeAgenda: boolean
): ResolvedToolPackages | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw invalidConfiguration("toolPackages must be an object");
  }
  const mode = value.mode === undefined ? "all" : value.mode;
  if (mode !== "all" && mode !== "progressive") {
    throw invalidConfiguration(
      "toolPackages.mode must be all or progressive"
    );
  }
  const configured =
    value.packages !== undefined ||
    value.residentToolNames !== undefined ||
    value.preloadedPackageIds !== undefined ||
    value.limits !== undefined;
  if (mode === "all") {
    if (configured) {
      throw invalidConfiguration(
        "toolPackages configuration requires mode progressive"
      );
    }
    return undefined;
  }
  const residentToolNames =
    value.residentToolNames === undefined ? [] : value.residentToolNames;
  if (!isStringArray(residentToolNames)) {
    throw invalidConfiguration(
      "toolPackages.residentToolNames must be a string array"
    );
  }
  const preloadedPackageIds =
    value.preloadedPackageIds === undefined
      ? []
      : value.preloadedPackageIds;
  if (!isStringArray(preloadedPackageIds)) {
    throw invalidConfiguration(
      "toolPackages.preloadedPackageIds must be a string array"
    );
  }
  for (const packageId of preloadedPackageIds) {
    if (
      packageId.length === 0 ||
      packageId.length > TOOL_PACKAGE_LIMITS.maxIdChars
    ) {
      throw invalidConfiguration(
        "toolPackages.preloadedPackageIds must contain bounded non-empty ids"
      );
    }
  }
  const packages =
    value.packages === undefined ? [] : value.packages;
  if (!Array.isArray(packages)) {
    throw invalidConfiguration("toolPackages.packages must be an array");
  }
  const composedPackages = [
    ...packages,
    ...(includeWorkspace || includeAgenda
      ? [createContextManagementPackage({ workspace: includeWorkspace, agenda: includeAgenda })]
      : []),
  ];
  let limits: ToolDisclosureLimits | undefined;
  if (value.limits !== undefined) {
    try {
      limits = validateToolDisclosureLimits(value.limits);
    } catch (error) {
      throw invalidConfiguration(
        "toolPackages.limits is invalid",
        error
      );
    }
  }
  let catalog: ToolPackageCatalog;
  try {
    catalog = createToolPackageCatalog(composedPackages);
  } catch (error) {
    throw invalidConfiguration(
      "toolPackages configuration is invalid",
      error
    );
  }
  return {
    catalog,
    residentToolNames: [...residentToolNames],
    preloadedPackageIds: [...preloadedPackageIds],
    ...(limits === undefined ? {} : { limits }),
  };
}

function resolveContextState(
  value: unknown
): ResolvedContextState | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw invalidConfiguration("contextState must be an object");
  }
  if (typeof value.enabled !== "boolean") {
    throw invalidConfiguration("contextState.enabled must be a boolean");
  }
  if (value.enabled === false) {
    if (
      value.minArtifactChars !== undefined ||
      value.reader !== undefined ||
      value.access !== undefined ||
      value.worldBindingKey !== undefined ||
      value.agenda !== undefined ||
      value.workspace !== undefined ||
      value.projection !== undefined
    ) {
      throw invalidConfiguration(
        "contextState configuration requires enabled true"
      );
    }
    return undefined;
  }
  if (value.reader !== undefined && !isRecord(value.reader)) {
    throw invalidConfiguration("contextState.reader must be an object");
  }
  const reader = isRecord(value.reader) ? value.reader : {};
  const mergedLimits = {
    ...DEFAULT_CONTEXT_ARTIFACT_LIMITS,
    ...(value.minArtifactChars === undefined
      ? {}
      : { minArtifactChars: value.minArtifactChars }),
    ...(reader.maxPageChars === undefined
      ? {}
      : { maxPageChars: reader.maxPageChars }),
    ...(reader.maxResponseChars === undefined
      ? {}
      : { maxResponseChars: reader.maxResponseChars }),
    ...(reader.maxResponseTokens === undefined
      ? {}
      : { maxResponseTokens: reader.maxResponseTokens }),
  };
  let limits: ContextArtifactLimits;
  try {
    limits = validateContextArtifactLimits(
      mergedLimits as ContextArtifactLimits
    );
  } catch (error) {
    throw invalidConfiguration("contextState limits are invalid", error);
  }
  if (value.access !== undefined) {
    assertMethods(value.access, "contextState.access", [
      "admit",
      "describe",
      "read",
    ]);
    if (
      value.minArtifactChars !== undefined ||
      value.reader !== undefined ||
      value.worldBindingKey !== undefined
    ) {
      throw invalidConfiguration(
        "contextState.reader, minArtifactChars, and worldBindingKey apply only to the default access"
      );
    }
  }
  if (
    value.worldBindingKey !== undefined &&
    !isNonEmptyString(value.worldBindingKey)
  ) {
    throw invalidConfiguration(
      "contextState.worldBindingKey must be a non-empty string"
    );
  }
  let projection: ProjectionRuntimeConfig | undefined;
  if (value.projection !== undefined) {
    if (!isRecord(value.projection)) {
      throw invalidConfiguration("contextState.projection must be an object");
    }
    const minProjectedChars = value.projection.minProjectedChars ?? 1024;
    const maxEntries = value.projection.maxEntries ?? 64;
    if (
      typeof minProjectedChars !== "number" ||
      !Number.isInteger(minProjectedChars) ||
      minProjectedChars < 1
    ) {
      throw invalidConfiguration(
        "contextState.projection.minProjectedChars must be a positive integer"
      );
    }
    if (
      typeof maxEntries !== "number" ||
      !Number.isInteger(maxEntries) ||
      maxEntries < 1 ||
      maxEntries > MAX_PROJECTION_ENTRIES
    ) {
      throw invalidConfiguration(
        `contextState.projection.maxEntries must be between 1 and ${MAX_PROJECTION_ENTRIES}`
      );
    }
    const boundaryMinProjectedChars = value.projection.boundaryMinProjectedChars;
    if (boundaryMinProjectedChars !== undefined) {
      if (
        typeof boundaryMinProjectedChars !== "number" ||
        !Number.isInteger(boundaryMinProjectedChars) ||
        boundaryMinProjectedChars < 1 ||
        boundaryMinProjectedChars > minProjectedChars
      ) {
        throw invalidConfiguration(
          "contextState.projection.boundaryMinProjectedChars must be a positive integer <= minProjectedChars"
        );
      }
    }
    const boundaryKeepRecentMessages =
      value.projection.boundaryKeepRecentMessages;
    if (boundaryKeepRecentMessages !== undefined) {
      if (
        typeof boundaryKeepRecentMessages !== "number" ||
        !Number.isInteger(boundaryKeepRecentMessages) ||
        boundaryKeepRecentMessages < 0
      ) {
        throw invalidConfiguration(
          "contextState.projection.boundaryKeepRecentMessages must be a non-negative integer"
        );
      }
    }
    projection = {
      minProjectedChars,
      ...(boundaryMinProjectedChars === undefined
        ? {}
        : { boundaryMinProjectedChars }),
      ...(boundaryKeepRecentMessages === undefined
        ? {}
        : { boundaryKeepRecentMessages }),
      maxEntries,
    };
  }
  let agenda: ResolvedContextState["agenda"];
  if (value.agenda !== undefined) {
    if (!isRecord(value.agenda) || (value.agenda.limits !== undefined && !isRecord(value.agenda.limits))) {
      throw invalidConfiguration("contextState.agenda and its limits must be objects");
    }
    let limits: AgendaLimits;
    try {
      limits = resolveAgendaLimits(value.agenda.limits);
    } catch (error) {
      throw invalidConfiguration("contextState.agenda.limits is invalid", error);
    }
    if (value.agenda.store !== undefined) {
      assertMethods(value.agenda.store, "contextState.agenda.store", [
        "add", "update", "setStatus", "activateForWorkspace", "releaseWorkspace", "list", "listOpen", "get",
      ]);
      agenda = { store: value.agenda.store as unknown as AgendaStore, limits };
    }
  }
  let workspace: ResolvedWorkspaceState | undefined;
  if (value.workspace !== undefined) {
    if (!isRecord(value.workspace)) {
      throw invalidConfiguration("contextState.workspace must be an object");
    }
    const readRuntimeFacts = value.workspace.readRuntimeFacts;
    if (
      readRuntimeFacts !== undefined &&
      typeof readRuntimeFacts !== "function"
    ) {
      throw invalidConfiguration(
        "contextState.workspace.readRuntimeFacts must be a function"
      );
    }
    const onPromoteToParent = value.workspace.onPromoteToParent;
    if (
      onPromoteToParent !== undefined &&
      typeof onPromoteToParent !== "function"
    ) {
      throw invalidConfiguration(
        "contextState.workspace.onPromoteToParent must be a function"
      );
    }
    const resourceMetrics = value.workspace.resourceMetrics;
    if (resourceMetrics !== undefined && !isRecord(resourceMetrics)) {
      throw invalidConfiguration(
        "contextState.workspace.resourceMetrics must be an object"
      );
    }
    const deferSameRunStageCreate = value.workspace.deferSameRunStageCreate;
    if (
      deferSameRunStageCreate !== undefined &&
      typeof deferSameRunStageCreate !== "function"
    ) {
      throw invalidConfiguration(
        "contextState.workspace.deferSameRunStageCreate must be a function"
      );
    }
    const hasPendingStageBoundary = value.workspace.hasPendingStageBoundary;
    if (
      hasPendingStageBoundary !== undefined &&
      typeof hasPendingStageBoundary !== "function"
    ) {
      throw invalidConfiguration(
        "contextState.workspace.hasPendingStageBoundary must be a function"
      );
    }
    const deferFastUnfinishedStageClose = value.workspace.deferFastUnfinishedStageClose;
    if (
      deferFastUnfinishedStageClose !== undefined &&
      typeof deferFastUnfinishedStageClose !== "function"
    ) {
      throw invalidConfiguration(
        "contextState.workspace.deferFastUnfinishedStageClose must be a function"
      );
    }
    const onFastStageBoundaryDeferred = value.workspace.onFastStageBoundaryDeferred;
    if (
      onFastStageBoundaryDeferred !== undefined &&
      typeof onFastStageBoundaryDeferred !== "function"
    ) {
      throw invalidConfiguration(
        "contextState.workspace.onFastStageBoundaryDeferred must be a function"
      );
    }
    const runtimeFactsProp = {
      ...(readRuntimeFacts === undefined
        ? {}
        : {
            readRuntimeFacts:
              readRuntimeFacts as NonNullable<
                ResolvedWorkspaceState["readRuntimeFacts"]
              >,
          }),
      ...(onPromoteToParent === undefined
        ? {}
        : {
            onPromoteToParent:
              onPromoteToParent as NonNullable<
                ResolvedWorkspaceState["onPromoteToParent"]
              >,
          }),
      ...(resourceMetrics === undefined
        ? {}
        : {
            resourceMetrics:
              resourceMetrics as NonNullable<
                ResolvedWorkspaceState["resourceMetrics"]
              >,
          }),
      ...(deferSameRunStageCreate === undefined
        ? {}
        : {
            deferSameRunStageCreate:
              deferSameRunStageCreate as NonNullable<
                ResolvedWorkspaceState["deferSameRunStageCreate"]
              >,
          }),
      ...(hasPendingStageBoundary === undefined
        ? {}
        : {
            hasPendingStageBoundary:
              hasPendingStageBoundary as NonNullable<
                ResolvedWorkspaceState["hasPendingStageBoundary"]
              >,
          }),
      ...(deferFastUnfinishedStageClose === undefined
        ? {}
        : {
            deferFastUnfinishedStageClose:
              deferFastUnfinishedStageClose as NonNullable<
                ResolvedWorkspaceState["deferFastUnfinishedStageClose"]
              >,
          }),
      ...(onFastStageBoundaryDeferred === undefined
        ? {}
        : {
            onFastStageBoundaryDeferred:
              onFastStageBoundaryDeferred as NonNullable<
                ResolvedWorkspaceState["onFastStageBoundaryDeferred"]
              >,
          }),
    };
    if (value.workspace.store !== undefined) {
      assertMethods(value.workspace.store, "contextState.workspace.store", [
        "create",
        "get",
        "list",
        "update",
        "setLifecycle",
        "select",
        "getActive",
      ]);
      if (value.workspace.limits !== undefined) {
        throw invalidConfiguration(
          "contextState.workspace.limits applies only to the default store"
        );
      }
      workspace = {
        store: value.workspace.store as unknown as WorkingContextStore,
        limits: DEFAULT_WORKING_CONTEXT_LIMITS,
        ...runtimeFactsProp,
      };
    } else {
      if (
        value.workspace.limits !== undefined &&
        !isRecord(value.workspace.limits)
      ) {
        throw invalidConfiguration(
          "contextState.workspace.limits must be an object"
        );
      }
      let workspaceLimits: WorkingContextLimits;
      try {
        workspaceLimits = validateWorkingContextLimits({
          ...DEFAULT_WORKING_CONTEXT_LIMITS,
          ...(value.workspace.limits ?? {}),
        } as WorkingContextLimits);
      } catch (error) {
        throw invalidConfiguration(
          "contextState.workspace.limits is invalid",
          error
        );
      }
      workspace = { limits: workspaceLimits, ...runtimeFactsProp };
    }
  }
  return {
    limits,
    ...(value.access === undefined
      ? {}
      : { access: value.access as unknown as ContextArtifactAccess }),
    ...(value.worldBindingKey === undefined
      ? {}
      : { worldBindingKey: value.worldBindingKey }),
    ...(agenda === undefined ? {} : { agenda }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(projection === undefined ? {} : { projection }),
  };
}

function contextStateCounts(
  calls: readonly ToolCall[],
  results: readonly ToolResult[]
): Record<string, number> {
  const counts: Record<string, number> = {
    contextReads: 0,
    contextReadCompleted: 0,
    contextReadFailed: 0,
    contextReadChars: 0,
    contextReadCacheHits: 0,
    contextReadCacheMisses: 0,
    contextReadTruncated: 0,
    contextWorkspaceCalls: 0,
    contextCommits: 0,
    contextCommitCompleted: 0,
    contextCommitFailed: 0,
  };
  for (const [index, result] of results.entries()) {
    const call = calls[index];
    if (call === undefined) {
      continue;
    }
    if (call.name === CONTEXT_STATE_TOOL_NAMES.read) {
      counts.contextReads += 1;
      if (result.status === "completed") {
        counts.contextReadCompleted += 1;
      } else if (result.status === "failed") {
        counts.contextReadFailed += 1;
      }
      const metadata = result.metadata as
        | Record<string, unknown>
        | undefined;
      if (typeof metadata?.responseChars === "number") {
        counts.contextReadChars += metadata.responseChars;
      }
      if (metadata?.cacheHit === true) {
        counts.contextReadCacheHits += 1;
      } else if (metadata?.cacheHit === false) {
        counts.contextReadCacheMisses += 1;
      }
      if (metadata?.truncated === true) {
        counts.contextReadTruncated += 1;
      }
    } else if (call.name === CONTEXT_STATE_TOOL_NAMES.workspace) {
      counts.contextWorkspaceCalls += 1;
    } else if (call.name === CONTEXT_STATE_TOOL_NAMES.commit) {
      counts.contextCommits += 1;
      if (result.status === "completed") {
        counts.contextCommitCompleted += 1;
      } else if (result.status === "failed") {
        counts.contextCommitFailed += 1;
      }
    }
  }
  return counts;
}

function recordContextStateFact(
  metrics: MetricsCollector | undefined,
  input: ToolResultPersistenceInput,
  admission: { accepted: number; skipped: number; issues: number },
  published: number,
  outcome: "success" | "error"
): void {
  if (metrics === undefined) {
    return;
  }
  try {
    metrics.record({
      operationId: `context_state:${input.sessionId}:${input.runId}:${input.firstSequence}`,
      attemptId: "attempt_1",
      kind: "context_state",
      scope: "main",
      ownerSessionId: input.sessionId,
      sessionId: input.sessionId,
      runId: input.runId,
      outcome,
      counts: {
        ...contextStateCounts(input.calls, input.results),
        admitted: admission.accepted,
        admissionSkipped: admission.skipped,
        admissionIssues: admission.issues,
        published,
      },
    });
  } catch {
    // Telemetry must never change the Run outcome.
  }
}

function toRuntimeSessionError(error: SessionError): MindRuntimeError {
  return new MindRuntimeError(
    SESSION_ERROR_CODE_MAP[error.code],
    error.message,
    { cause: error }
  );
}

async function withSessionErrors<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (error instanceof SessionError) {
      throw toRuntimeSessionError(error);
    }
    throw error;
  }
}

function assertFunction(
  value: unknown,
  label: string
): asserts value is (...args: never[]) => unknown {
  if (typeof value !== "function") {
    throw invalidConfiguration(`${label} must be a function`);
  }
}

function assertMethods(
  value: unknown,
  label: string,
  methods: readonly string[]
): asserts value is Record<string, (...args: never[]) => unknown> {
  if (!isRecord(value)) {
    throw invalidConfiguration(`${label} must be an object`);
  }
  for (const method of methods) {
    if (typeof value[method] !== "function") {
      throw invalidConfiguration(`${label}.${method} must be a function`);
    }
  }
}

const JOURNAL_METHODS = [
  "reserve",
  "get",
  "findByKey",
  "compareAndSet",
  "listPending",
] as const;

function assertJournal(value: unknown, label: string): void {
  assertMethods(value, label, JOURNAL_METHODS);
}

const STATE_SNAPSHOT_FIELD_SET = new Set<string>(STATE_SNAPSHOT_FIELDS);

function validateStateSnapshotOptions(value: unknown): void {
  if (!isRecord(value)) {
    throw invalidConfiguration("stateSnapshot must be an object");
  }
  if (value.online !== undefined && typeof value.online !== "function") {
    throw invalidConfiguration("stateSnapshot.online must be a function");
  }
  const declaration = value.declaration;
  if (declaration === undefined) {
    return;
  }
  if (!isRecord(declaration)) {
    throw invalidConfiguration("stateSnapshot.declaration must be an object");
  }
  for (const key of Object.keys(declaration)) {
    if (key !== "selfSubject" && key !== "fields") {
      throw invalidConfiguration(
        `stateSnapshot.declaration.${key} is not supported`
      );
    }
  }
  const self = declaration.selfSubject;
  if (self !== undefined) {
    if (
      !isRecord(self) ||
      (self.kind !== "entity" && self.kind !== "object") ||
      !isNonEmptyString(self.id)
    ) {
      throw invalidConfiguration(
        "stateSnapshot.declaration.selfSubject must be an entity or object id"
      );
    }
  }
  const fields = declaration.fields;
  if (fields !== undefined) {
    if (!isRecord(fields)) {
      throw invalidConfiguration(
        "stateSnapshot.declaration.fields must be an object"
      );
    }
    for (const [slot, property] of Object.entries(fields)) {
      if (!STATE_SNAPSHOT_FIELD_SET.has(slot)) {
        throw invalidConfiguration(
          `stateSnapshot.declaration.fields.${slot} is not a known slot`
        );
      }
      if (!isNonEmptyString(property)) {
        throw invalidConfiguration(
          `stateSnapshot.declaration.fields.${slot} must be a property name`
        );
      }
    }
  }
}

function validateOptions(input: unknown): MindRuntimeInstOptions {
  if (!isRecord(input)) {
    throw invalidConfiguration("runtime options must be an object");
  }

  assertMethods(input.model, "model provider", ["generate"]);
  if (!isNonEmptyString((input.model as Record<string, unknown>).id)) {
    throw invalidConfiguration("model provider.id must be a non-empty string");
  }

  assertMethods(input.storage, "storage", [
    "init",
    "close",
    "read",
    "writeGlobal",
    "transaction",
    "inspect",
  ]);
  assertMethods(input.prompts, "prompts", [
    "systemPrompt",
    "runtimeInstructions",
  ]);
  if (input.profiles === undefined) {
    throw invalidConfiguration("profiles are required");
  }

  const tools = input.tools;
  if (tools !== undefined) {
    if (!isRecord(tools)) {
      throw invalidConfiguration("tools must be an object");
    }
    if (tools.initial !== undefined) {
      if (!Array.isArray(tools.initial)) {
        throw invalidConfiguration("tools.initial must be an array");
      }
      const scratch = createToolRegistry();
      try {
        for (const tool of tools.initial) {
          scratch.register(tool);
        }
      } catch (error) {
        throw invalidConfiguration(
          "tools.initial contains an invalid or duplicate tool",
          error
        );
      }
    }
    if (tools.accessPolicy !== undefined) {
      assertMethods(tools.accessPolicy, "tools.accessPolicy", ["check"]);
    }
    if (
      tools.defaultTimeoutMs !== undefined &&
      !isPositiveInteger(tools.defaultTimeoutMs)
    ) {
      throw invalidConfiguration(
        "tools.defaultTimeoutMs must be a positive integer"
      );
    }
  }

  if (input.stateSnapshot !== undefined) {
    validateStateSnapshotOptions(input.stateSnapshot);
  }

  const context = input.context;
  if (context !== undefined) {
    if (!isRecord(context)) {
      throw invalidConfiguration("context must be an object");
    }
    const ports = context.ports;
    if (ports !== undefined) {
      if (!isRecord(ports)) {
        throw invalidConfiguration("context.ports must be an object");
      }
      for (const source of CONTEXT_PORT_SOURCES) {
        const port = ports[source];
        if (port === undefined) {
          continue;
        }
        assertMethods(
          port,
          `context.ports.${source}`,
          CONTEXT_PORT_METHODS[source]
        );
        for (const method of CONTEXT_PORT_OPTIONAL_METHODS[source]) {
          const value = (port as Record<string, unknown>)[method];
          if (value !== undefined && typeof value !== "function") {
            throw invalidConfiguration(
              `context.ports.${source}.${method} must be a function`
            );
          }
        }
      }
    }
  }

  const adapter = input.adapter;
  if (adapter !== undefined) {
    if (!isRecord(adapter)) {
      throw invalidConfiguration("adapter must be an object");
    }
    if (!isRecord(adapter.adapter)) {
      throw invalidConfiguration("adapter.adapter must be an object");
    }
    const manifest = adapter.adapter.manifest;
    if (!isRecord(manifest) || !isNonEmptyString(manifest.adapterId)) {
      throw invalidConfiguration(
        "adapter manifest.adapterId must be a non-empty string"
      );
    }
    if (!isRecord(adapter.binding)) {
      throw invalidConfiguration("adapter.binding must be an object");
    }
    for (const field of [
      "adapterId",
      "worldKey",
      "executionBindingKey",
    ] as const) {
      if (!isNonEmptyString(adapter.binding[field])) {
        throw invalidConfiguration(
          `adapter.binding.${field} must be a non-empty string`
        );
      }
    }
    if (manifest.adapterId !== adapter.binding.adapterId) {
      throw invalidConfiguration(
        "adapter manifest.adapterId must match adapter.binding.adapterId"
      );
    }
    if (!isNonEmptyString(adapter.principalKey)) {
      throw invalidConfiguration(
        "adapter.principalKey must be a non-empty string"
      );
    }
    if (
      adapter.generalProviders !== undefined &&
      !Array.isArray(adapter.generalProviders)
    ) {
      throw invalidConfiguration(
        "adapter.generalProviders must be an array"
      );
    }
    if (
      adapter.resourceOnlyProviders !== undefined &&
      !Array.isArray(adapter.resourceOnlyProviders)
    ) {
      throw invalidConfiguration(
        "adapter.resourceOnlyProviders must be an array"
      );
    }
    if (adapter.resourceOnlyProviders !== undefined) {
      // Provider shape is validated when each provider is registered; only
      // compare usable ids here so malformed entries do not throw a TypeError.
      const providerIds = (
        providers: readonly ResourceProvider[] | undefined
      ): string[] =>
        (providers ?? []).flatMap((provider) =>
          typeof provider?.id === "string" ? [provider.id] : []
        );
      const generalIds = new Set(providerIds(adapter.generalProviders));
      if (
        providerIds(adapter.resourceOnlyProviders).some((id) =>
          generalIds.has(id)
        )
      ) {
        throw invalidConfiguration(
          "adapter.resourceOnlyProviders must not repeat a general provider"
        );
      }
    }
    if (
      adapter.adapterInitializeTimeoutMs !== undefined &&
      !isPositiveInteger(adapter.adapterInitializeTimeoutMs)
    ) {
      throw invalidConfiguration(
        "adapter.adapterInitializeTimeoutMs must be a positive integer"
      );
    }
  }

  const events = input.events;
  if (events !== undefined) {
    if (!isRecord(events)) {
      throw invalidConfiguration("events must be an object");
    }
    if (events.sources !== undefined) {
      if (!Array.isArray(events.sources)) {
        throw invalidConfiguration("events.sources must be an array");
      }
      for (const [index, entry] of events.sources.entries()) {
        if (!isRecord(entry)) {
          throw invalidConfiguration(
            `events.sources[${index}] must be an object`
          );
        }
        assertMethods(
          entry.source,
          `events.sources[${index}].source`,
          ["subscribe"]
        );
        assertMethods(
          entry.normalizer,
          `events.sources[${index}].normalizer`,
          ["normalize"]
        );
      }
    }
    if (events.wakeupDelivery !== undefined) {
      assertMethods(events.wakeupDelivery, "events.wakeupDelivery", [
        "find",
        "save",
      ]);
      for (const method of ["list", "clearSession"] as const) {
        const value = (events.wakeupDelivery as Record<string, unknown>)[
          method
        ];
        if (value !== undefined && typeof value !== "function") {
          throw invalidConfiguration(
            `events.wakeupDelivery.${method} must be a function`
          );
        }
      }
    }
    for (const callback of [
      "onWakeupRunAccepted",
      "onWakeupRunFinished",
      "getRunningExecutionIds",
      "shouldDeferNonUrgentWakeup",
    ] as const) {
      const value = events[callback];
      if (value !== undefined && typeof value !== "function") {
        throw invalidConfiguration(
          `events.${callback} must be a function`
        );
      }
    }
    if (
      events.maxEventsPerProcess !== undefined &&
      !isPositiveInteger(events.maxEventsPerProcess)
    ) {
      throw invalidConfiguration(
        "events.maxEventsPerProcess must be a positive integer"
      );
    }
    if (events.wakeupRateLimit !== undefined) {
      if (!isRecord(events.wakeupRateLimit)) {
        throw invalidConfiguration(
          "events.wakeupRateLimit must be an object"
        );
      }
      if (!isPositiveInteger(events.wakeupRateLimit.windowMs)) {
        throw invalidConfiguration(
          "events.wakeupRateLimit.windowMs must be a positive integer"
        );
      }
      if (
        !isNonNegativeInteger(
          events.wakeupRateLimit.maxWakeups
        )
      ) {
        throw invalidConfiguration(
          "events.wakeupRateLimit.maxWakeups must be a non-negative integer"
        );
      }
    }
    if (events.onError !== undefined) {
      assertFunction(events.onError, "events.onError");
    }
  }

  const execution = input.execution;
  if (execution !== undefined) {
    if (!isRecord(execution)) {
      throw invalidConfiguration("execution must be an object");
    }
    if (execution.journal === undefined) {
      throw invalidConfiguration("execution.journal is required");
    }
    assertJournal(execution.journal, "execution.journal");
    if (execution.port !== undefined) {
      assertMethods(execution.port, "execution.port", [
        "start",
        "getStatus",
        "cancel",
        "subscribe",
      ]);
      if (
        !isRecord(execution.port.binding) ||
        !isNonEmptyString(execution.port.binding.portId) ||
        !isNonEmptyString(execution.port.binding.scopeId)
      ) {
        throw invalidConfiguration(
          "execution.port.binding must contain non-empty portId and scopeId"
        );
      }
    }
    if (execution.originValidator !== undefined) {
      assertMethods(
        execution.originValidator,
        "execution.originValidator",
        ["validate"]
      );
    }
    if (execution.versionGuard !== undefined) {
      assertMethods(execution.versionGuard, "execution.versionGuard", [
        "validate",
      ]);
    }
    if (execution.tools !== undefined) {
      assertFunction(execution.tools, "execution.tools");
    }
  }

  const subagents = input.subagents;
  if (subagents !== undefined) {
    if (!isRecord(subagents)) {
      throw invalidConfiguration("subagents must be an object");
    }
    assertMethods(subagents.runner, "subagents.runner", ["run"]);
    assertFunction(subagents.resolveWork, "subagents.resolveWork");
    if (subagents.artifacts !== undefined) {
      assertMethods(subagents.artifacts, "subagents.artifacts", [
        "get",
        "put",
      ]);
    }
    if (subagents.journal !== undefined) {
      assertJournal(subagents.journal, "subagents.journal");
    }
    if (
      subagents.maxResultBytes !== undefined &&
      (!isPositiveInteger(subagents.maxResultBytes) ||
        subagents.maxResultBytes < 512)
    ) {
      throw invalidConfiguration(
        "subagents.maxResultBytes must be an integer of at least 512"
      );
    }
    if (subagents.admission !== undefined) {
      assertMethods(subagents.admission, "subagents.admission", [
        "acquireReadLease",
        "releaseReadLease",
        "submitStructuralChange",
        "snapshot",
      ]);
    }
  }
  if (
    execution !== undefined &&
    subagents !== undefined &&
    subagents.journal !== undefined &&
    execution.journal === subagents.journal
  ) {
    throw invalidConfiguration(
      "execution.journal and subagents.journal must be distinct for binding isolation"
    );
  }

  const reasoning = input.reasoning;
  if (reasoning !== undefined) {
    if (!isRecord(reasoning)) {
      throw invalidConfiguration("reasoning must be an object");
    }
    if (reasoning.policy !== undefined) {
      assertMethods(reasoning.policy, "reasoning.policy", ["evaluate"]);
    }
    if (reasoning.pendingStore !== undefined) {
      assertMethods(reasoning.pendingStore, "reasoning.pendingStore", [
        "put",
        "peek",
        "acknowledge",
      ]);
    }
    if (reasoning.requestRateLimit !== undefined) {
      if (!isRecord(reasoning.requestRateLimit)) {
        throw invalidConfiguration(
          "reasoning.requestRateLimit must be an object"
        );
      }
    }
    if (reasoning.modeDefaults !== undefined) {
      assertFunction(reasoning.modeDefaults, "reasoning.modeDefaults");
    }
    if (reasoning.resolveRunProfile !== undefined) {
      assertFunction(
        reasoning.resolveRunProfile,
        "reasoning.resolveRunProfile"
      );
    }
    if (reasoning.onModeChange !== undefined) {
      assertFunction(reasoning.onModeChange, "reasoning.onModeChange");
    }
    if (reasoning.isReadOnlyExecution !== undefined) {
      assertFunction(
        reasoning.isReadOnlyExecution,
        "reasoning.isReadOnlyExecution"
      );
    }
  }

  const observability = input.observability;
  if (observability !== undefined) {
    if (!isRecord(observability)) {
      throw invalidConfiguration("observability must be an object");
    }
    if (observability.hooks !== undefined) {
      assertMethods(observability.hooks, "observability.hooks", [
        "register",
        "emit",
        "flush",
        "stats",
        "dispose",
      ]);
    }
    if (observability.metrics !== undefined) {
      assertMethods(observability.metrics, "observability.metrics", [
        "record",
        "snapshot",
        "reset",
      ]);
    }
    if (
      observability.hooks !== undefined &&
      observability.hookOptions !== undefined
    ) {
      throw invalidConfiguration(
        "observability.hooks and observability.hookOptions are mutually exclusive"
      );
    }
    if (
      observability.metrics !== undefined &&
      observability.metricsOptions !== undefined
    ) {
      throw invalidConfiguration(
        "observability.metrics and observability.metricsOptions are mutually exclusive"
      );
    }
  }

  if (input.clock !== undefined) {
    assertFunction(input.clock, "clock");
  }
  if (input.generateId !== undefined) {
    assertFunction(input.generateId, "generateId");
  }

  const lease = input.lease;
  if (lease !== undefined) {
    if (!isRecord(lease)) {
      throw invalidConfiguration("lease must be an object");
    }
    if (lease.store !== undefined) {
      assertMethods(lease.store, "lease.store", [
        "acquire",
        "withFence",
        "renew",
        "release",
        "inspect",
      ]);
    }
    if (
      lease.ttlMs !== undefined &&
      !isPositiveInteger(lease.ttlMs)
    ) {
      throw invalidConfiguration(
        "lease.ttlMs must be a positive integer"
      );
    }
    if (
      lease.ownerId !== undefined &&
      !isNonEmptyString(lease.ownerId)
    ) {
      throw invalidConfiguration(
        "lease.ownerId must be a non-empty string"
      );
    }
  }

  return input as unknown as MindRuntimeInstOptions;
}

function validateProfiles(input: unknown): ReasoningProfiles {
  try {
    return validateReasoningProfiles(input);
  } catch (error) {
    throw invalidConfiguration("profiles are invalid", error);
  }
}

function registerComposedTools(
  registry: ToolRegistry,
  systemTools: readonly RegisteredTool[],
  pinnedTools: readonly RegisteredTool[]
): void {
  for (const tool of systemTools) {
    registry.register(tool);
  }
  for (const tool of pinnedTools) {
    registry.register(tool);
  }
}

/**
 * Adapter ports take precedence for a source they define; caller-supplied
 * ports fill the remaining sources.
 */
function mergeContextPorts(
  caller: ContextPorts | undefined,
  adapter: ContextPorts | undefined
): ContextPorts | undefined {
  if (caller === undefined) {
    return adapter;
  }
  if (adapter === undefined) {
    return caller;
  }
  const memory = adapter.memory ?? caller.memory;
  const knowledge = adapter.knowledge ?? caller.knowledge;
  const worldState = adapter.worldState ?? caller.worldState;
  const spatial = adapter.spatial ?? caller.spatial;
  const cognitive = adapter.cognitive ?? caller.cognitive;
  const capability = adapter.capability ?? caller.capability;
  return {
    ...(memory === undefined ? {} : { memory }),
    ...(knowledge === undefined ? {} : { knowledge }),
    ...(worldState === undefined ? {} : { worldState }),
    ...(spatial === undefined ? {} : { spatial }),
    ...(cognitive === undefined ? {} : { cognitive }),
    ...(capability === undefined ? {} : { capability }),
  };
}

const MAX_INITIAL_CONTEXT_CHARS = 1_000;

/**
 * P6 must confirm that a start refers to a real Agent tool call. The
 * transcript is read-only evidence; the model cannot supply origin fields
 * because the runtime copies them from the trusted ToolCallContext.
 */
function createTranscriptOriginValidator(
  sessions: Pick<SessionManager, "getTranscript">
): ExecutionOriginValidator {
  return {
    async validate(origin) {
      const transcript = await sessions.getTranscript(origin.sessionId);
      const owner = transcript.find(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some(
            (call) => call.id === origin.toolCallId
          ) === true
      );
      if (owner === undefined) {
        return {
          valid: false,
          reason: `tool call ${origin.toolCallId} has no assistant message`,
        };
      }
      if (
        owner.metadata?.runId !== origin.runId ||
        owner.metadata?.turnId !== origin.turnId
      ) {
        return {
          valid: false,
          reason: `tool call ${origin.toolCallId} belongs to another run or turn`,
        };
      }
      return { valid: true };
    },
  };
}

/**
 * P1 does not record the execution binding on an open Ref. The composition
 * separates research refs from game refs by capability so each ExecutionPort
 * is never asked about an execution that belongs to another binding.
 */
function isResearchCapability(capability: string): boolean {
  return capability === SUBAGENT_RESEARCH_CAPABILITY;
}

function executionSessionsForBinding(
  sessions: SessionManager,
  owner: "game" | "subagent"
): Pick<
  SessionManager,
  "recordExecutionRef" | "listOpenExecutionRefs"
> {
  return {
    recordExecutionRef: (ref) => sessions.recordExecutionRef(ref),
    async listOpenExecutionRefs(sessionId) {
      const refs = await sessions.listOpenExecutionRefs(sessionId);
      return refs.filter((ref) =>
        owner === "subagent"
          ? isResearchCapability(ref.capability)
          : !isResearchCapability(ref.capability)
      );
    },
  };
}

function mergeRecoveryReports(
  left: ExecutionRecoveryReport,
  right: ExecutionRecoveryReport
): ExecutionRecoveryReport {
  return {
    checked: left.checked + right.checked,
    reconciled: left.reconciled + right.reconciled,
    unknown: left.unknown + right.unknown,
    pendingRefSync: left.pendingRefSync + right.pendingRefSync,
    pendingDelivery: left.pendingDelivery + right.pendingDelivery,
    issues: [...left.issues, ...right.issues],
    ...(right.nextCursor === undefined
      ? {}
      : { nextCursor: right.nextCursor }),
  };
}

function formatInitialContext(value: AdapterInitialContext): string {
  const parts = [value.summary];
  if (value.gameVersion !== undefined) {
    parts.push(`game version: ${value.gameVersion}`);
  }
  if (
    value.capabilities !== undefined &&
    value.capabilities.length > 0
  ) {
    parts.push(`capabilities: ${value.capabilities.join(", ")}`);
  }
  const text = parts.join(" | ");
  return text.length <= MAX_INITIAL_CONTEXT_CHARS
    ? text
    : `${text.slice(0, MAX_INITIAL_CONTEXT_CHARS - 3)}...`;
}

async function createSessionComposition(
  context: CompositionContext,
  session: MindSession
): Promise<SessionComposition> {
  const {
    sessions,
    prompts,
    systemTools,
    pinnedTools,
    adapter,
    extensionGuard,
    clock,
    generateId,
    hooks,
    metrics,
    accessPolicy,
    defaultTimeoutMs,
    ports,
    toolPackages,
  } = context;
  const tools = createToolRegistry();
  registerComposedTools(tools, systemTools, pinnedTools);
  if (context.artifacts !== undefined) {
    try {
      for (const tool of createContextStateTools({
        access: context.artifacts.access,
        maxRefChars: context.artifacts.limits.maxRefChars,
        maxPageChars: context.artifacts.limits.maxPageChars,
        ...(context.artifacts.worldBindingKey === undefined
          ? {}
          : { worldBindingKey: context.artifacts.worldBindingKey }),
      })) {
        tools.register(tool);
      }
    } catch (error) {
      throw invalidConfiguration(
        "context state reader could not be registered",
        error
      );
    }
  }
  if (context.agenda !== undefined) {
    const fence = context.workspaceFence;
    if (!fence) throw invalidConfiguration("agenda requires a session ownership fence");
    for (const tool of createAgendaTools({ ...context.agenda, clock })) {
      tools.register({ ...tool, handler: (args, call) =>
        args.operation === "list" ? tool.handler(args, call) : fence(session.id, () => tool.handler(args, call)) });
    }
  }
  let workspace: WorkspaceRuntimeConfig | undefined;
  if (context.workspace !== undefined) {
    const fence = context.workspaceFence;
    if (fence === undefined) {
      throw invalidConfiguration(
        "context workspace requires a session ownership fence"
      );
    }
    try {
      const store = createFencedWorkingContextStore(
        context.workspace.store,
        session.id,
        (task) => fence(session.id, task)
      );
      workspace = {
        store,
        limits: context.workspace.limits,
        ...(context.workspace.readRuntimeFacts === undefined
          ? {}
          : { readRuntimeFacts: context.workspace.readRuntimeFacts }),
      };
      for (const tool of createWorkspaceTools({
        store,
        limits: context.workspace.limits,
        currentFacts: (call) => workspace?.currentFacts?.(call),
        ...(context.workspace.onPromoteToParent === undefined
          ? {}
          : { onPromoteToParent: context.workspace.onPromoteToParent }),
        ...(context.workspace.resourceMetrics === undefined
          ? {}
          : { resourceMetrics: context.workspace.resourceMetrics }),
        ...(context.workspace.deferSameRunStageCreate === undefined
          ? {}
          : { deferSameRunStageCreate: context.workspace.deferSameRunStageCreate }),
        ...(context.workspace.hasPendingStageBoundary === undefined
          ? {}
          : { hasPendingStageBoundary: context.workspace.hasPendingStageBoundary }),
        ...(context.workspace.deferFastUnfinishedStageClose === undefined
          ? {}
          : { deferFastUnfinishedStageClose: context.workspace.deferFastUnfinishedStageClose }),
        ...(context.workspace.onFastStageBoundaryDeferred === undefined
          ? {}
          : { onFastStageBoundaryDeferred: context.workspace.onFastStageBoundaryDeferred }),
      })) {
        tools.register(tool);
      }
      if (context.artifacts === undefined) {
        throw invalidConfiguration(
          "context workspace commits require artifact access"
        );
      }
      for (const tool of createDistillationTool({
        store,
        access: context.artifacts.access,
        sessions,
        limits: context.workspace.limits,
        ...(context.artifacts.worldBindingKey === undefined
          ? {}
          : { worldBindingKey: context.artifacts.worldBindingKey }),
      })) {
        tools.register(tool);
      }
    } catch (error) {
      throw invalidConfiguration(
        "context workspace could not be registered",
        error
      );
    }
  }
  const telemetry = {
    ...(hooks === undefined ? {} : { hooks }),
    ...(metrics === undefined ? {} : { metrics }),
    clock,
  };
  const sessionAccessPolicy =
    toolPackages !== undefined && accessPolicy === undefined
      ? createToolPackageAccessPolicy({ sessionId: session.id })
      : accessPolicy;
  const dispatcher = wrapToolDispatcher(
    createToolDispatcher({
      registry: tools,
      onInvalidArguments: context.onInvalidArguments,
      ...(sessionAccessPolicy === undefined
        ? {}
        : { accessPolicy: sessionAccessPolicy }),
      ...(defaultTimeoutMs === undefined
        ? {}
        : { defaultTimeoutMs }),
    }),
    telemetry
  );

  // K4: one Session-scoped record of exact Skill contracts the Agent read.
  const skillUsage = createSkillUsageLedger();
  // Scope handles to this composition instance so restored Sessions never
  // silently collide with short handles printed before a process restart.
  const toolHandles = createToolHandleStore({
    scopeTag: randomUUID().slice(0, 4),
  });
  let extensions: GameExtensionRegistry | null = null;
  let adapterInitialContext: AdapterInitialContext | undefined;
  let adapterInitialContextAt: number | undefined;
  let adapterPorts: ContextPorts | undefined;
  try {
    if (adapter !== undefined) {
      const {
        adapter: gameAdapter,
        binding,
        principalKey,
        generalProviders,
        resourceOnlyProviders,
        adapterInitializeTimeoutMs,
      } = adapter;
      const ownedExtensions = createGameExtensionRegistry({
        sessionId: session.id,
        access: {
          sessionId: session.id,
          principalKey,
          binding,
        },
        tools,
        lifecycleGuard: extensionGuard,
        clock,
        generateRequestId: () => generateId("res"),
        ...(adapterInitializeTimeoutMs === undefined
          ? {}
          : { adapterInitializeTimeoutMs }),
        ...(resourceOnlyProviders === undefined
          ? {}
          : {
              contextPortExcludedProviderIds: resourceOnlyProviders.flatMap(
                (provider) =>
                  typeof provider?.id === "string" ? [provider.id] : []
              ),
            }),
      });
      extensions = ownedExtensions;
      for (const provider of generalProviders ?? []) {
        await ownedExtensions.registerProvider(provider);
      }
      for (const provider of resourceOnlyProviders ?? []) {
        await ownedExtensions.registerProvider(provider);
      }
      for (const tool of createResourceTools({
        service: ownedExtensions,
        worldStateAvailable: false,
        skillUsage,
        handles: toolHandles,
        clock,
      })) {
        if (tool.name !== WORLD_STATUS_TOOL_NAME) {
          tools.register(tool);
        }
      }
      await ownedExtensions.registerAdapter(gameAdapter);
      await ownedExtensions.activate(gameAdapter.manifest.adapterId);
      // The world-status tool is registered after activation so its
      // availability reflects the committed provider view.
      tools.register(
        createWorldStatusTool({
          service: ownedExtensions,
          worldStateAvailable: ownedExtensions.hasProvider("worldState"),
          handles: toolHandles,
        }),
      );
      adapterInitialContext =
        await gameAdapter.getInitialContext?.();
      if (adapterInitialContext !== undefined) {
        adapterInitialContextAt = clock();
      }
      adapterPorts = ownedExtensions.getContextPorts();
    }
  } catch (error) {
    let cleanupFailure: string | undefined;
    if (extensions !== null) {
      try {
        await extensions.shutdown();
      } catch (cleanupError) {
        cleanupFailure = errorMessage(cleanupError);
      }
    }
    if (isMindRuntimeError(error)) {
      throw error;
    }
    const message =
      errorMessage(error) +
      (cleanupFailure === undefined
        ? ""
        : `; adapter cleanup failed: ${cleanupFailure}`);
    if (isExtensionError(error)) {
      throw new MindRuntimeError(
        error.code === "binding_mismatch"
          ? "binding_mismatch"
          : error.code === "invalid_input"
            ? "invalid_configuration"
            : "adapter_unavailable",
        message,
        { cause: error }
      );
    }
    throw new MindRuntimeError("adapter_unavailable", message, {
      cause: error,
    });
  }

  let execution: ExecutionRuntime | null = null;
  let subagentExecution: ExecutionRuntime | null = null;
  const noticeSources: NoticeSource[] = [];
  const closeGuards: ExecutionCloseGuard[] = [];
  const originValidator =
    context.execution?.originValidator ??
    createTranscriptOriginValidator(sessions);
  const registerComposedTool = (tool: RegisteredTool): void => {
    try {
      tools.register(tool);
    } catch (error) {
      throw invalidConfiguration(
        `composed tool ${tool.name} could not be registered`,
        error
      );
    }
  };
  const addNoticeSource = (
    journal: ExecutionJournal,
    eventForNotice?: (
      notice: ExecutionNotice
    ) => MindEvent | Promise<MindEvent>,
    resultToolName?: string
  ): void => {
    noticeSources.push({
      bridge: createExecutionNoticeBridge({
        journal,
        barrier: createExecutionReceiptBarrier({ sessions }),
        events: context.events,
        context: context.eventContext,
        clock,
        ...(eventForNotice === undefined ? {} : { eventForNotice }),
        ...(resultToolName === undefined ? {} : { resultToolName }),
      }),
      journal,
    });
    closeGuards.push(createExecutionCloseGuard({ journal }));
  };

  try {
    const adapterExecutionPort =
      extensions?.getExecutionPort() ?? null;
    const executionPort =
      context.execution?.port ?? adapterExecutionPort;
    if (executionPort !== null) {
      if (context.execution === undefined) {
        throw invalidConfiguration(
          "the adapter exposes an execution port but execution.journal is not configured"
        );
      }
      const journal = context.execution.journal;
      if (
        adapter !== undefined &&
        deriveExecutionBindingKey(executionPort.binding) !==
          adapter.binding.executionBindingKey
      ) {
        throw new MindRuntimeError(
          "binding_mismatch",
          "execution port binding does not match the configured adapter binding"
        );
      }
      execution = createExecutionRuntime({
        port: executionPort,
        journal,
        originValidator,
        sessions: executionSessionsForBinding(sessions, "game"),
        clock,
        generateExecutionId: () => generateId("exec"),
        onNotice: () => context.onExecutionNotice(session.id),
        ...(context.execution.versionGuard === undefined
          ? {}
          : { versionGuard: context.execution.versionGuard }),
      });
      const executionTools =
        context.execution.tools?.(execution, {
          handles: toolHandles,
          hasPendingUrgentEvent: async (targetSessionId, sinceMs) => {
            try {
              const pending = await context.events.peekPending(
                targetSessionId,
                8
              );
              return pending.some(
                (event) =>
                  (event.urgency === "high" || event.urgency === "critical") &&
                  event.createdAt >= sinceMs
              );
            } catch {
              return false;
            }
          },
        }) ?? [];
      for (const tool of executionTools) {
        registerComposedTool(tool);
      }
      const resultToolName = executionTools.some(
        (tool) => tool.name === SKILL_RESULT_TOOL_NAME
      )
        ? SKILL_RESULT_TOOL_NAME
        : undefined;
      addNoticeSource(journal, undefined, resultToolName);
    } else if (context.execution !== undefined) {
      throw invalidConfiguration(
        "execution.port is required when the adapter has no execution port"
      );
    }

    const subagents = context.subagents;
    if (subagents !== undefined) {
      const admission = subagents.admission;
      const resolveWork = async (
        request: ExternalExecutionRequest
      ): Promise<ResearchWorkSpec> => {
        const spec = await subagents.resolveWork(request);
        const releaseWithEvidence = async (): Promise<string> => {
          try {
            await spec.resources.release();
            return "";
          } catch (error) {
            return `; resource release failed: ${errorMessage(error)}`;
          }
        };
        if (spec.grant.ownerSessionId !== request.sessionId) {
          throw new SubagentError(
            "invalid_grant",
            "research grant owner does not match the parent Session" +
              (await releaseWithEvidence())
          );
        }
        if (spec.resources.childSessionId === request.sessionId) {
          throw new SubagentError(
            "delegation_denied",
            "research must run in a child Session, not the parent Session" +
              (await releaseWithEvidence())
          );
        }
        if (admission === undefined) {
          return spec;
        }
        const acquired = admission.acquireReadLease({
          ownerSessionId: request.sessionId,
          kind: "subagent",
        });
        if (acquired.kind === "blocked") {
          throw new SubagentError(
            "admission_busy",
            `shared admission blocked research: ${acquired.blockers
              .map((blocker) => blocker.reason)
              .join("; ")}` +
              (await releaseWithEvidence())
          );
        }
        let released = false;
        return {
          ...spec,
          resources: {
            ...spec.resources,
            async release() {
              if (released) {
                return;
              }
              released = true;
              try {
                await spec.resources.release();
              } finally {
                admission.releaseReadLease(acquired.lease);
              }
            },
          },
        };
      };
      const port = createSubagentExecutionPort({
        runner: subagents.runner,
        artifacts: subagents.artifacts,
        resolveWork,
        clock,
        generateId: (prefix) => generateId(prefix),
      });
      subagentExecution = createExecutionRuntime({
        port,
        journal: subagents.journal,
        originValidator,
        sessions: executionSessionsForBinding(sessions, "subagent"),
        clock,
        generateExecutionId: () => generateId("exec_research"),
        onNotice: () => context.onExecutionNotice(session.id),
      });
      const researchEventForNotice = async (
        notice: ExecutionNotice
      ): Promise<MindEvent> => {
        const record = await subagents.artifacts.get(
          notice.executionId
        );
        const stored = record?.artifact;
        const report = stored?.report;
        const status = record?.status ?? "unknown";
        const conclusion =
          report?.summary ?? record?.summary ?? notice.summary;
        const truncate = (value: string, max: number): string =>
          value.length <= max
            ? value
            : `${value.slice(0, max - 3)}...`;
        const limitations = (report?.limitations ?? [])
          .slice(0, 5)
          .map((item) => truncate(item, 300));
        const evidenceIds =
          stored?.evidence.map((item) => item.id) ?? [];
        // P5 renders only the summary. Reserve space for every required P8
        // §9.5 fact and keep the conclusion last so the final cap can only
        // shorten it, never the execution id, evidence, limitations or report
        // reference.
        const evidenceText =
          truncate(
            evidenceIds
              .slice(0, 5)
              .map((id) => truncate(id, 80))
              .join(","),
            240
          ) || "none";
        const limitationText =
          truncate(limitations.join(" / "), 360) || "none";
        const reportText =
          truncate(notice.resultRefs.join(","), 160) || "none";
        return {
          id: notice.id,
          sessionId: notice.origin.sessionId,
          source: "research",
          category: "research",
          type: `research_${notice.type}`,
          urgency: "normal",
          summary: truncate(
            `Research ${status} ${notice.executionId} | report=${reportText} | completeness=${
              stored?.completeness ?? "unknown"
            } | evidence=${evidenceText} | limitations=${
              limitations.length
            }: ${limitationText} | conclusion: ${truncate(
              conclusion,
              300
            )}`,
            1_100
          ),
          payload: {
            executionId: notice.executionId,
            status,
            conclusion: truncate(conclusion, 500),
            ...(stored?.completeness === undefined
              ? {}
              : { completeness: stored.completeness }),
            limitations,
            evidenceIds,
            resultRefs: [...notice.resultRefs],
          },
          createdAt: notice.occurredAt,
          evidence: { source: "direct_observation" },
          handlingHint: "fast_wakeup",
        };
      };
      addNoticeSource(subagents.journal, researchEventForNotice);
      for (const tool of createResearchTools({
        runtime: subagentExecution,
        artifacts: subagents.artifacts,
        ...(subagents.maxResultBytes === undefined
          ? {}
          : { maxResultBytes: subagents.maxResultBytes }),
      })) {
        registerComposedTool(tool);
      }
    }
  } catch (error) {
    let cleanupFailure: string | undefined;
    for (const runtime of [execution, subagentExecution]) {
      try {
        await runtime?.shutdown();
      } catch (cleanupError) {
        cleanupFailure ??= errorMessage(cleanupError);
      }
    }
    if (extensions !== null) {
      try {
        await extensions.shutdown();
      } catch (cleanupError) {
        cleanupFailure ??= errorMessage(cleanupError);
      }
    }
    if (isMindRuntimeError(error)) {
      throw error;
    }
    throw invalidConfiguration(
      `execution composition failed: ${errorMessage(error)}${
        cleanupFailure === undefined
          ? ""
          : `; cleanup failed: ${cleanupFailure}`
      }`,
      error
    );
  }

  const ingressEntries: MindRuntimeEventSourceOptions[] = [
    ...context.eventSources,
  ];

  let ingresses: EventIngress[] = [];
  let disclosure: ToolDisclosureController | undefined;
  let engine: ContextEngine;
  try {
    for (const entry of ingressEntries) {
      ingresses.push(
        createEventIngress({
          source: entry.source,
          normalizer: entry.normalizer,
          publisher: context.ingressPublisher,
          ...(context.onEventError === undefined
            ? {}
            : { onError: context.onEventError }),
        })
      );
    }

    if (extensions !== null) {
      const source = extensions.getEventSource();
      const normalizer = extensions.getEventNormalizer();
      if (source !== null && normalizer !== null) {
        const binding = createSessionEventBinding({
          sessionId: session.id,
          source,
          normalizer,
          publisher: context.ingressPublisher,
          ...(context.onEventDiagnostic === undefined
            ? {}
            : { onDiagnostic: context.onEventDiagnostic }),
          ...(context.onEventError === undefined
            ? {}
            : { onError: context.onEventError }),
        });
        ingresses.push({
          start: () => binding.start(),
          stop: () => binding.stop(),
          reconnect: () => binding.reconnect(),
          dispose: () => binding.dispose(),
          isRunning: () => binding.isRunning(),
        });
      }
    }

    if (context.sourcesForSession !== undefined) {
      const sessionSources = await context.sourcesForSession({
        sessionId: session.id,
        ...(context.adapter === undefined
          ? {}
          : { binding: context.adapter.binding }),
      });
      for (const entry of sessionSources) {
        const binding = createSessionEventBinding({
          sessionId: session.id,
          source: entry.source,
          normalizer: entry.normalizer,
          publisher: context.ingressPublisher,
          ...(entry.environmentBindingId === undefined
            ? {}
            : {
                environmentBindingId: entry.environmentBindingId,
              }),
          ...(context.onEventDiagnostic === undefined
            ? {}
            : { onDiagnostic: context.onEventDiagnostic }),
          ...(context.onEventError === undefined
            ? {}
            : { onError: context.onEventError }),
        });
        ingresses.push({
          start: () => binding.start(),
          stop: () => binding.stop(),
          reconnect: () => binding.reconnect(),
          dispose: () => binding.dispose(),
          isRunning: () => binding.isRunning(),
        });
      }
    }

    if (toolPackages !== undefined) {
      try {
        const residentToolNames = [
          ...new Set([
            ...Object.values(TOOL_PACKAGE_TOOL_NAMES),
            ...(context.artifacts === undefined
              ? []
              : [CONTEXT_STATE_TOOL_NAMES.read]),
            ...toolPackages.residentToolNames,
          ]),
        ];
        const controller = createToolDisclosureController({
          registry: tools,
          catalog: toolPackages.catalog,
          residentToolNames,
          preloadedPackageIds: toolPackages.preloadedPackageIds,
          ...(toolPackages.limits === undefined
            ? {}
            : { limits: toolPackages.limits }),
        });
        for (const tool of createToolPackageTools({
          controller,
        })) {
          registerComposedTool(tool);
        }
        disclosure = controller;
      } catch (error) {
        if (isToolPackageError(error)) {
          throw error;
        }
        throw new ToolPackageError(
          "invalid_configuration",
          errorMessage(error),
          { cause: error }
        );
      }
    }

    const mergedPorts = mergeContextPorts(ports, adapterPorts);
    const projectionVerifier =
      context.artifacts === undefined
        ? undefined
        : createProjectionVerifier({
            access: context.artifacts.access,
            ...(workspace === undefined
              ? {}
              : { workspace: { store: workspace.store } }),
            ...(context.artifacts.worldBindingKey === undefined
              ? {}
              : { worldBindingKey: context.artifacts.worldBindingKey }),
          });
    engine = wrapContextEngine(
      createContextEngine({
        sessions,
        prompts,
        ...(mergedPorts === undefined ? {} : { ports: mergedPorts }),
        validateModelRequest,
        clock,
        generateMessageId: (prefix) => generateId(prefix),
        tokenCalibration: context.tokenCalibrator,
        ...(projectionVerifier === undefined
          ? {}
          : { projectionVerifier }),
        resolveExecutionStatus: async (executionId) => {
          for (const source of noticeSources) {
            const record = await source.journal.get(executionId);
            if (record !== null) {
              return record.knowledge === "unknown" &&
                !isExecutionClosed(record)
                ? "unknown"
                : undefined;
            }
          }
          return undefined;
        },
      }),
      telemetry
    );
  } catch (error) {
    let cleanupFailure: string | undefined;
    for (const ingress of ingresses) {
      try {
        await ingress.dispose();
      } catch (cleanupError) {
        cleanupFailure ??= errorMessageWithCause(cleanupError);
      }
    }
    for (const runtime of [execution, subagentExecution]) {
      if (runtime === null) {
        continue;
      }
      try {
        await runtime.shutdown();
      } catch (cleanupError) {
        cleanupFailure ??= errorMessageWithCause(cleanupError);
      }
    }
    if (extensions !== null) {
      try {
        await extensions.retryCleanup();
      } catch (cleanupError) {
        cleanupFailure ??= errorMessageWithCause(cleanupError);
      }
      try {
        await extensions.shutdown();
      } catch (cleanupError) {
        cleanupFailure ??= errorMessageWithCause(cleanupError);
      }
    }
    const suffix =
      cleanupFailure === undefined
        ? ""
        : `; composition cleanup failed: ${cleanupFailure}`;
    if (isToolPackageError(error)) {
      throw invalidConfiguration(
        `tool disclosure configuration is invalid: ${error.message}${suffix}`,
        error
      );
    }
    if (isMindRuntimeError(error)) {
      throw new MindRuntimeError(error.code, error.message + suffix, {
        cause: error,
      });
    }
    throw invalidConfiguration(
      `session composition failed: ${errorMessage(error)}${suffix}`,
      error
    );
  }
  const ownedExtensions = extensions;

  /**
   * Cleanup steps are long-lived across shutdown retries. A timed-out wait
   * does not fail the underlying operation: the same promise is reused by the
   * next attempt. A completed step is never started again; an explicitly
   * failed step may be retried.
   */
  const settledCleanup = new Set<CleanupStepName>();
  const inFlightCleanup = new Map<
    CleanupStepName,
    Promise<void>
  >();
  const startCleanupStep = (
    name: CleanupStepName,
    task: () => Promise<unknown>
  ): Promise<void> => {
    if (settledCleanup.has(name)) {
      return Promise.resolve();
    }
    const existing = inFlightCleanup.get(name);
    if (existing !== undefined) {
      return existing;
    }
    const promise = (async () => {
      try {
        await task();
        settledCleanup.add(name);
      } finally {
        inFlightCleanup.delete(name);
      }
    })();
    inFlightCleanup.set(name, promise);
    return promise;
  };

  const cleanupResources = async (
    skip: ReadonlySet<string>,
    wait: CleanupWait
  ): Promise<CleanupStepReport> => {
    const completed: CleanupStepName[] = [];
    const failed: CleanupStepFailure[] = [];
    const pending: CleanupItem[] = [];
    const ingressOutcomes: Array<{
      name: CleanupStepName;
      result: ExecutionProgressIngressShutdownResult;
    }> = [];
    const record = async (
      name: CleanupStepName,
      task: () => Promise<unknown>
    ): Promise<void> => {
      const outcome = await wait(startCleanupStep(name, task));
      if (outcome.status === "completed") {
        completed.push(name);
      } else if (outcome.status === "timed_out") {
        pending.push({ name });
      } else {
        failed.push({
          name,
          error: cleanupError(outcome.error),
          cause: outcome.error,
        });
      }
    };
    for (const [index, ingress] of ingresses.entries()) {
      const name = `event_ingress:${index}:dispose` as const;
      if (!skip.has(name)) {
        await record(name, () => ingress.dispose());
      }
    }
    for (const [index, runtime] of [
      execution,
      subagentExecution,
    ].entries()) {
      if (runtime === null) {
        continue;
      }
      const name =
        index === 0
          ? CLEANUP_STEP_NAMES.executionRuntime
          : CLEANUP_STEP_NAMES.subagentRuntime;
      if (!skip.has(name)) {
        await record(name, async () => {
          await runtime.shutdown();
        });
      }
      // Read the result even when the step was already settled so a retry
      // can observe `settled` after the caller awaited `whenSettled`.
      const result = runtime.getProgressIngressShutdown();
      if (
        result !== null &&
        !ingressOutcomes.some((entry) => entry.name === name)
      ) {
        ingressOutcomes.push({ name, result });
      }
    }
    if (extensions !== null && !skip.has(CLEANUP_STEP_NAMES.adapter)) {
      // A prior shutdown may have closed the registry with pending adapter
      // cleanup; retry that before the normal shutdown pass.
      await record(CLEANUP_STEP_NAMES.adapter, async () => {
        await extensions.retryCleanup();
        await extensions.shutdown();
      });
    }
    const incompleteIngress = ingressOutcomes.filter(
      (entry) => entry.result.status === "incomplete"
    );
    const unsettledIngress: typeof incompleteIngress = [];
    for (const { name, result } of incompleteIngress) {
      if (result.settled) {
        // A retry after whenSettled: the bounded shutdown finished with known
        // drops, so the step may complete; the drops stay in the report from
        // the first attempt (and in the ingress metrics).
        const pendingIndex = pending.findIndex((item) => item.name === name);
        if (pendingIndex !== -1) pending.splice(pendingIndex, 1);
        if (!completed.includes(name)) completed.push(name);
        continue;
      }
      unsettledIngress.push({ name, result });
      const index = completed.indexOf(name);
      if (index !== -1) completed.splice(index, 1);
      if (!pending.some((item) => item.name === name)) {
        pending.push({
          name,
          detail: `progress ingress incomplete: ${result.undrainedEvents} undrained, ${result.activeWriters} active writer(s); await whenSettled before releasing the journal`,
        });
      }
    }
    const firstIncomplete = unsettledIngress[0];
    return {
      completed,
      failed,
      pending,
      ...(firstIncomplete === undefined
        ? {}
        : {
            progressIngress: {
              step: firstIncomplete.name,
              undrainedEvents: firstIncomplete.result.undrainedEvents,
              activeWriters: firstIncomplete.result.activeWriters,
              whenSettled: firstIncomplete.result.whenSettled,
            },
          }),
    };
  };

  return {
    session,
    tools,
    dispatcher,
    engine,
    ...(disclosure === undefined ? {} : { disclosure }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(context.artifacts === undefined
      ? {}
      : { artifacts: context.artifacts }),
    ...(context.projection === undefined
      ? {}
      : {
          projection: context.projection,
          projectionDecisions: createProjectionDecisionStore(),
          ...(context.projection.boundaryMinProjectedChars === undefined
            ? {}
            : { projectionBoundaries: createProjectionBoundaryTracker() }),
        }),
    extensions,
    ingresses,
    execution,
    subagentExecution,
    noticeSources,
    closeGuards,
    ...(adapterInitialContext === undefined
      ? {}
      : {
          adapterInitialContext,
          ...(adapterInitialContextAt === undefined
            ? {}
            : { adapterInitialContextAt }),
        }),
    skillUsage,
    toolHandles,
    requestBuilder: null,
    async stopIngressSteps(skip, wait) {
      const completed: CleanupStepName[] = [];
      const failed: CleanupStepFailure[] = [];
      const pending: CleanupItem[] = [];
      for (const [index, ingress] of ingresses.entries()) {
        const name = `event_ingress:${index}:stop` as const;
        if (skip.has(name)) {
          continue;
        }
        const outcome = await wait(
          startCleanupStep(name, () => ingress.stop())
        );
        if (outcome.status === "completed") {
          completed.push(name);
        } else if (outcome.status === "timed_out") {
          pending.push({ name });
        } else {
          failed.push({
            name,
            error: cleanupError(outcome.error),
            cause: outcome.error,
          });
        }
      }
      return { completed, failed, pending };
    },
    cleanupSteps: cleanupResources,
    async dispose() {
      const result = await cleanupResources(
        new Set(),
        async (promise) => {
          try {
            await promise;
            return { status: "completed" };
          } catch (error) {
            return { status: "failed", error };
          }
        }
      );
      if (result.failed.length > 0) {
        throw new MindRuntimeError(
          "cleanup_failed",
          result.failed[0].error.message,
          { cause: result.failed[0].cause }
        );
      }
    },
  };
}

export function createMindRuntimeInst(
  rawOptions: MindRuntimeInstOptions
): MindRuntimeInst {
  const options = validateOptions(rawOptions);
  const clock = options.clock ?? (() => Date.now());
  const generateId =
    options.generateId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  const tokenCalibrator = createTokenCalibrator();

  const resolvedSubagents: ResolvedSubagentOptions | undefined =
    options.subagents === undefined
      ? undefined
      : {
          runner: options.subagents.runner,
          resolveWork: options.subagents.resolveWork,
          artifacts:
            options.subagents.artifacts ??
            createInMemoryResearchArtifactStore(),
          journal:
            options.subagents.journal ??
            createInMemoryExecutionJournal(),
          ...(options.subagents.maxResultBytes === undefined
            ? {}
            : { maxResultBytes: options.subagents.maxResultBytes }),
          ...(options.subagents.admission === undefined
            ? {}
            : { admission: options.subagents.admission }),
        };

  const resolvedContextState = resolveContextState(options.contextState);

  const profiles = validateProfiles(options.profiles);
  const pendingStoreOwned =
    options.reasoning?.pendingStore === undefined;
  const subagentArtifactsOwned =
    options.subagents !== undefined &&
    options.subagents.artifacts === undefined;
  const subagentJournalOwned =
    options.subagents !== undefined &&
    options.subagents.journal === undefined;

  const leaseStore =
    options.lease?.store ??
    createInMemorySessionLeaseStore({ clock });
  const leaseTtlMs =
    options.lease?.ttlMs ?? DEFAULT_SESSION_LEASE_TTL_MS;
  const leaseOwnerId =
    options.lease?.ownerId ?? createSessionLeaseOwnerId();
  let heldLease: SessionLease | null = null;
  let creationLeaseHeld = false;
  let leaseLost = false;
  let leaseGeneration = 0;
  let leaseRenewTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRun: ActiveRun | null = null;

  const stopLeaseRenewal = (): void => {
    if (leaseRenewTimer !== null) {
      clearTimeout(leaseRenewTimer);
      leaseRenewTimer = null;
    }
  };

  const markLeaseLost = (reason: string): MindRuntimeError => {
    leaseLost = true;
    leaseGeneration += 1;
    stopLeaseRenewal();
    activeRun?.controller.abort(reason);
    return new MindRuntimeError("lease_lost", reason);
  };

  /**
   * Renews only the lease generation that scheduled the attempt. A release or
   * new acquisition during the store call invalidates the result instead of
   * resurrecting a stale lease.
   */
  const renewLease = async (
    lease: SessionLease,
    generation: number
  ): Promise<void> => {
    let result;
    try {
      result = await leaseStore.renew({
        sessionId: lease.sessionId,
        ownerId: leaseOwnerId,
        fencingToken: lease.fencingToken,
        ttlMs: leaseTtlMs,
      });
    } catch (error) {
      if (generation !== leaseGeneration) {
        return;
      }
      throw markLeaseLost(
        `session ${lease.sessionId} lease renewal failed: ${errorMessage(error)}`
      );
    }
    if (
      generation !== leaseGeneration ||
      heldLease === null ||
      heldLease.sessionId !== lease.sessionId ||
      heldLease.fencingToken !== lease.fencingToken
    ) {
      return;
    }
    if (!result.renewed || result.lease === undefined) {
      throw markLeaseLost(
        `session ${lease.sessionId} lease is no longer owned: ${
          result.reason ?? "unknown"
        }`
      );
    }
    heldLease = result.lease;
  };

  const scheduleLeaseRenewal = (): void => {
    stopLeaseRenewal();
    if (heldLease === null || leaseLost) {
      return;
    }
    const delay = Math.min(
      MAX_TIMER_DELAY_MS,
      Math.max(1_000, Math.floor(leaseTtlMs / 3))
    );
    const generation = leaseGeneration;
    const timer = setTimeout(() => {
      leaseRenewTimer = null;
      const lease = heldLease;
      if (
        lease === null ||
        leaseLost ||
        generation !== leaseGeneration
      ) {
        return;
      }
      void renewLease(lease, generation).then(
        () => {
          if (
            heldLease !== null &&
            !leaseLost &&
            generation === leaseGeneration
          ) {
            scheduleLeaseRenewal();
          }
        },
        () => undefined
      );
    }, delay);
    timer.unref();
    leaseRenewTimer = timer;
  };

  const acquireLease = async (
    sessionId: SessionId
  ): Promise<SessionLease> => {
    if (heldLease !== null && heldLease.sessionId !== sessionId) {
      throw new MindRuntimeError(
        "session_busy",
        `runtime already holds a lease for session ${heldLease.sessionId}`
      );
    }
    let result;
    try {
      result = await leaseStore.acquire({
        sessionId,
        ownerId: leaseOwnerId,
        ttlMs: leaseTtlMs,
      });
    } catch (error) {
      throw new MindRuntimeError(
        "storage_unavailable",
        `session ${sessionId} lease acquire failed: ${errorMessage(error)}`,
        { cause: error }
      );
    }
    if (!result.acquired) {
      throw new MindRuntimeError(
        "session_busy",
        `session ${sessionId} is owned by another runtime (${result.lease.ownerId})`
      );
    }
    leaseGeneration += 1;
    heldLease = result.lease;
    leaseLost = false;
    scheduleLeaseRenewal();
    return result.lease;
  };

  const releaseLease = async (sessionId: SessionId): Promise<void> => {
    const lease = heldLease;
    if (lease === null || lease.sessionId !== sessionId) {
      return;
    }
    leaseGeneration += 1;
    stopLeaseRenewal();
    heldLease = null;
    creationLeaseHeld = false;
    const wasLost = leaseLost;
    leaseLost = false;
    let result;
    try {
      result = await leaseStore.release({
        sessionId,
        ownerId: leaseOwnerId,
        fencingToken: lease.fencingToken,
      });
    } catch (error) {
      heldLease = lease;
      leaseLost = wasLost;
      scheduleLeaseRenewal();
      throw new MindRuntimeError(
        "storage_unavailable",
        `session ${sessionId} lease release failed: ${errorMessage(error)}`,
        { cause: error }
      );
    }
    if (!result.released && !wasLost) {
      heldLease = lease;
      leaseLost = wasLost;
      scheduleLeaseRenewal();
      throw new MindRuntimeError(
        "lease_lost",
        `session ${sessionId} lease could not be released: ${
          result.reason ?? "another runtime owns it"
        }`
      );
    }
  };

  /**
   * Runs one Session write under the lease store's per-Session fence. The
   * ownership check and the write commit are serialized against acquire /
   * release, so a takeover cannot interleave after a successful check.
   */
  const withLeaseWrite = async <T>(
    sessionId: SessionId,
    task: () => Promise<T>
  ): Promise<T> => {
    const lease = heldLease;
    if (lease === null || lease.sessionId !== sessionId) {
      throw new MindRuntimeError(
        "lease_lost",
        `runtime does not hold a lease for session ${sessionId}`
      );
    }
    if (leaseLost) {
      throw new MindRuntimeError(
        "lease_lost",
        `session ${sessionId} lease was lost`
      );
    }
    try {
      return await leaseStore.withFence(
        {
          sessionId,
          ownerId: leaseOwnerId,
          fencingToken: lease.fencingToken,
          ttlMs: leaseTtlMs,
        },
        task
      );
    } catch (error) {
      if (error instanceof SessionLeaseError) {
        if (error.code === "lease_store_unavailable") {
          throw new MindRuntimeError(
            "storage_unavailable",
            error.message,
            { cause: error }
          );
        }
        throw markLeaseLost(error.message);
      }
      throw error;
    }
  };

  let preparedSessionId: string | undefined;
  const rawSessions = createSessionManager({
    storage: options.storage,
    clock,
    generateId: (prefix: IdPrefix) => {
      if (prefix === "ses" && preparedSessionId !== undefined) {
        const id = preparedSessionId;
        preparedSessionId = undefined;
        return id;
      }
      return generateId(prefix);
    },
  });
  // Every Session-mutating method runs under the lease fence. Reads stay
  // direct. The fence and the write are serialized against acquire/release,
  // so a takeover cannot interleave after a successful ownership check.
  const sessions: SessionManager = {
    ...rawSessions,
    async create(worldSessionId, adapterId) {
      if (!creationLeaseHeld || heldLease === null) {
        throw new MindRuntimeError(
          "lease_lost",
          "runtime does not hold a creation lease"
        );
      }
      const sessionId = heldLease.sessionId;
      return withLeaseWrite(sessionId, () =>
        rawSessions.create(worldSessionId, adapterId)
      );
    },
    restore: (sessionId) =>
      withLeaseWrite(sessionId, () => rawSessions.restore(sessionId)),
    suspend: (sessionId) =>
      withLeaseWrite(sessionId, () => rawSessions.suspend(sessionId)),
    close: (sessionId) =>
      withLeaseWrite(sessionId, () => rawSessions.close(sessionId)),
    appendMessages: (sessionId, messages) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.appendMessages(sessionId, messages)
      ),
    saveActiveContext: (sessionId, snapshot, expectedVersion) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.saveActiveContext(
          sessionId,
          snapshot,
          expectedVersion
        )
      ),
    saveCheckpoint: (sessionId, draft, expectedVersion) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.saveCheckpoint(sessionId, draft, expectedVersion)
      ),
    createTurn: (sessionId, trigger) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.createTurn(sessionId, trigger)
      ),
    updateTurnStatus: (sessionId, turnId, status, failure) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.updateTurnStatus(
          sessionId,
          turnId,
          status,
          failure
        )
      ),
    listRuns: (sessionId) => rawSessions.listRuns(sessionId),
    createRun: (sessionId, turnId, mode, modeDecisionSource) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.createRun(sessionId, turnId, mode, modeDecisionSource)
      ),
    setReasoningMode: (sessionId, mode) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.setReasoningMode(sessionId, mode)
      ),
    updateRunStatus: (sessionId, runId, status, failure) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.updateRunStatus(
          sessionId,
          runId,
          status,
          failure
        )
      ),
    incrementRunCounters: (sessionId, runId, delta) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.incrementRunCounters(sessionId, runId, delta)
      ),
    recordExecutionRef: (ref) =>
      withLeaseWrite(ref.sessionId, () =>
        rawSessions.recordExecutionRef(ref)
      ),
    closeUnresolvedToolCalls: (sessionId, runId, reason) =>
      withLeaseWrite(sessionId, () =>
        rawSessions.closeUnresolvedToolCalls(
          sessionId,
          runId,
          reason
        )
      ),
  };

  let modes: ReasoningModeManager;
  try {
    modes = createReasoningModeManager({
      sessions,
      profiles,
      ...(options.reasoning?.onModeChange === undefined
        ? {}
        : { onModeChange: options.reasoning.onModeChange }),
      ...(options.reasoning?.policy === undefined
        ? {}
        : { policy: options.reasoning.policy }),
      ...(options.reasoning?.pendingStore === undefined
        ? {}
        : { pendingStore: options.reasoning.pendingStore }),
      ...(options.reasoning?.requestRateLimit === undefined
        ? {}
        : { requestRateLimit: options.reasoning.requestRateLimit }),
      clock,
      generateRequestId: () => generateId("mreq"),
    });
  } catch (error) {
    throw invalidConfiguration("reasoning configuration is invalid", error);
  }

  let ownedHooks: HookManager | undefined;
  let hooks: HookManager | undefined;
  let metrics: MetricsCollector | undefined;
  try {
    // Metrics has no disposal. Hooks are constructed after it so a Metrics
    // configuration failure cannot abandon an owned Hook manager.
    metrics =
      options.observability?.metrics ??
      (options.observability?.metricsOptions === undefined
        ? undefined
        : createMetricsCollector(options.observability.metricsOptions));
    ownedHooks =
      options.observability?.hooks === undefined &&
      options.observability?.hookOptions !== undefined
        ? createHookManager(options.observability.hookOptions)
        : undefined;
    hooks = options.observability?.hooks ?? ownedHooks;
  } catch (error) {
    throw invalidConfiguration(
      "observability configuration is invalid",
      error
    );
  }

  const pinnedTools: readonly RegisteredTool[] = (
    options.tools?.initial ?? []
  ).map((tool) => ({
    ...tool,
    permissions: [...tool.permissions],
  }));
  const systemTools: readonly RegisteredTool[] = [
    createReasoningModeRequestTool({ manager: modes }),
  ];
  try {
    registerComposedTools(
      createToolRegistry(),
      systemTools,
      pinnedTools
    );
  } catch (error) {
    throw invalidConfiguration(
      "tool configuration conflicts with a runtime system tool",
      error
    );
  }

  const promptSource = options.prompts;
  const pinnedPrompts: ContextPromptSource = {
    systemPrompt: promptSource.systemPrompt.bind(promptSource),
    runtimeInstructions:
      promptSource.runtimeInstructions.bind(promptSource),
  };
  const sourcePolicy = options.tools?.accessPolicy;
  const pinnedAccessPolicy: ToolAccessPolicy | undefined =
    sourcePolicy === undefined
      ? undefined
      : { check: sourcePolicy.check.bind(sourcePolicy) };
  const sourcePorts = options.context?.ports;
  const memory = sourcePorts?.memory;
  const knowledge = sourcePorts?.knowledge;
  const worldState = sourcePorts?.worldState;
  const spatial = sourcePorts?.spatial;
  const cognitive = sourcePorts?.cognitive;
  const capability = sourcePorts?.capability;
  const pinnedPorts: ContextPorts | undefined =
    sourcePorts === undefined
      ? undefined
      : {
          ...(memory === undefined
            ? {}
            : { memory: { search: memory.search.bind(memory) } }),
          ...(knowledge === undefined
            ? {}
            : {
                knowledge: {
                  search: knowledge.search.bind(knowledge),
                  ...(knowledge.read === undefined
                    ? {}
                    : { read: knowledge.read.bind(knowledge) }),
                },
              }),
          ...(worldState === undefined
            ? {}
            : {
                worldState: {
                  getCurrentState:
                    worldState.getCurrentState.bind(worldState),
                },
              }),
          ...(spatial === undefined
            ? {}
            : {
                spatial: {
                  overview: spatial.overview.bind(spatial),
                },
              }),
          ...(cognitive === undefined
            ? {}
            : { cognitive: { query: cognitive.query.bind(cognitive) } }),
          ...(capability === undefined
            ? {}
            : {
                capability: {
                  search: capability.search.bind(capability),
                  ...(capability.read === undefined
                    ? {}
                    : { read: capability.read.bind(capability) }),
                },
              }),
        };

  let active: SessionComposition | null = null;
  let shuttingDown = false;
  let shutdownCompleted = false;
  let shutdownReport: CleanupReport | null = null;
  let shutdownInFlight: Promise<CleanupReport> | null = null;
  const shutdownCompletedItems = new Set<string>();
  const shutdownFailedItems = new Map<string, CleanupFailure>();
  const shutdownInFlightSteps = new Map<string, Promise<void>>();
  let queueTail: Promise<unknown> = Promise.resolve();
  let deliveryTail: Promise<void> = Promise.resolve();
  const deliveryTimers = new Map<
    SessionId,
    ReturnType<typeof setTimeout>
  >();
  let lifecycleLock = false;
  /** Explicit operator mode choices consumed by the next Run only. */
  const manualModeOverrides = new Set<SessionId>();
  let runInProgress = false;
  let runCompletion: Promise<void> | null = null;
  let resolveRunCompletion: (() => void) | null = null;

  let startRunRef:
    | ((input: StartRunInput) => Promise<MindRuntimeRunResult>)
    | null = null;
  let scheduleExecutionNotice: (sessionId: SessionId) => void = () =>
    undefined;

  const wakeupDeliveryStore: WakeupDeliveryStore =
    options.events?.wakeupDelivery ??
    createInMemoryWakeupDeliveryStore();
  const wakeupPorts = new Map<SessionId, WakeupPort>();
  const wakeupKey = createWakeupDeliveryKey;
  const scopedDelivery = (
    sessionId: SessionId
  ): Pick<WakeupDeliveryStore, "find" | "save"> => ({
    find(deliveryKey) {
      return wakeupDeliveryStore.find(
        wakeupKey(sessionId, deliveryKey)
      );
    },
    save(deliveryKey, record) {
      const scopedKey = wakeupKey(sessionId, deliveryKey);
      return wakeupDeliveryStore.save(scopedKey, {
        ...record,
        deliveryKey: scopedKey,
      });
    },
  });

  const notifyWakeupObserver = async (
    callback:
      | ((
          observation: WakeupRunFinishObservation
        ) => void | Promise<void>)
      | undefined,
    observation: WakeupRunObservation | WakeupRunFinishObservation
  ): Promise<void> => {
    if (callback === undefined) {
      return;
    }
    try {
      await callback(observation);
    } catch (error) {
      try {
        options.events?.onError?.(error, {
          kind: "wakeup_observer",
          sessionId: observation.sessionId,
        });
      } catch {
        // Observers cannot change the Run outcome.
      }
    }
  };

  const wakeupStartTurn = async (
    input: SessionWakeupStartInput
  ): Promise<SessionWakeupStartResult> => {
    // Sessions cannot be created before the factory returns, so a wakeup can
    // only arrive after startRun is installed.
    const startRun = startRunRef!;
    let acceptedRunId: RunId | undefined;
    let acceptedTurnId: TurnId | undefined;
    let settled = false;
    let resolveAccepted: () => void = () => undefined;
    let rejectAccepted: (error: unknown) => void = () => undefined;
    const accepted = new Promise<void>((resolve, reject) => {
      resolveAccepted = resolve;
      rejectAccepted = reject;
    });
    const completion = startRun({
      sessionId: input.sessionId,
      trigger: input.turn.trigger,
      focus: {},
      signals: [],
      wakeup: {
        existingTurn: input.turn,
        ...(input.contextRetrievalPlan === undefined
          ? {}
          : { retrievalPlan: input.contextRetrievalPlan }),
        ...(input.decision.suggestedMode === undefined
          ? {}
          : {
              suggestedMode: input.decision.suggestedMode,
              suggestionReason: input.decision.reason,
            }),
      },
      async onRunAccepted(acceptedInfo) {
        // Set before the callback: createRun already succeeded, so a store
        // failure must not be reported as "no Run started".
        acceptedRunId = acceptedInfo.runId;
        acceptedTurnId = acceptedInfo.turnId;
        try {
          await input.onAccepted?.(acceptedInfo);
        } catch (error) {
          if (!settled) {
            settled = true;
            rejectAccepted(error);
          }
          throw error;
        }
        if (!settled) {
          settled = true;
          // Deliberately not awaited: EventManager.process holds the Session
          // lock across this acceptance. An observer that calls back into the
          // same Session must wait for that lock, not deadlock the wakeup.
          void notifyWakeupObserver(
            options.events?.onWakeupRunAccepted,
            {
              sessionId: input.sessionId,
              turnId: acceptedInfo.turnId,
              runId: acceptedInfo.runId,
              trigger: input.turn.trigger,
            }
          );
          resolveAccepted();
        }
      },
      ...(input.signal === undefined
        ? {}
        : { signal: input.signal }),
    });
    // The Run continues in the background. Its later failure is persisted by
    // startRun and reported through onError, never as an unhandled rejection.
    void completion.then(
      async (result) => {
        if (acceptedRunId !== undefined && acceptedTurnId !== undefined) {
          await notifyWakeupObserver(
            options.events?.onWakeupRunFinished,
            {
              sessionId: input.sessionId,
              turnId: acceptedTurnId,
              runId: acceptedRunId,
              trigger: input.turn.trigger,
              result,
            }
          );
        }
        // Contract guard: startRun signals acceptance before executing the
        // loop. If that changes, fail the wakeup instead of hanging it.
        if (!settled) {
          settled = true;
          rejectAccepted(
            new Error("Run ended before acceptance was reported")
          );
        }
      },
      async (error) => {
        if (acceptedRunId !== undefined && acceptedTurnId !== undefined) {
          await notifyWakeupObserver(
            options.events?.onWakeupRunFinished,
            {
              sessionId: input.sessionId,
              turnId: acceptedTurnId,
              runId: acceptedRunId,
              trigger: input.turn.trigger,
              error,
            }
          );
        }
        if (!settled) {
          settled = true;
          rejectAccepted(error);
          return;
        }
        try {
          options.events?.onError?.(error, {
            kind: "wakeup_run",
            sessionId: input.sessionId,
          });
        } catch {
          // An error observer must not break the event path.
        }
      }
    );
    try {
      await accepted;
      return acceptedRunId === undefined
        ? { started: false, reason: "Run acceptance was not reported" }
        : { started: true, runId: acceptedRunId };
    } catch (error) {
      // Let startRun finish persisting the failed Turn/Run before reporting.
      await completion.catch(() => undefined);
      return acceptedRunId === undefined
        ? { started: false, reason: errorMessage(error) }
        : {
            started: true,
            runId: acceptedRunId,
            reason: errorMessage(error),
          };
    }
  };

  const wakeupPort: WakeupPort = {
    async wake(request) {
      let port = wakeupPorts.get(request.sessionId);
      if (port === undefined) {
        port = createSessionWakeupPort({
          sessions,
          delivery: scopedDelivery(request.sessionId),
          clock,
          startTurn: wakeupStartTurn,
        });
        wakeupPorts.set(request.sessionId, port);
      }
      return port.wake(request);
    },
  };

  const clearWakeupDeliveries = async (
    sessionId: SessionId
  ): Promise<void> => {
    wakeupPorts.delete(sessionId);
    await wakeupDeliveryStore.clearSession?.(sessionId);
  };

  /**
   * Verifies persisted delivery records against SessionManager Turn/Run facts.
   * It never starts a Run: an accepted Run is reconciled, an unresolved Turn
   * is left pending for re-delivery, and an unknown record blocks readiness.
   */
  const reconcileWakeupDeliveries = async (
    sessionId: SessionId
  ): Promise<WakeupDeliveryRecoveryReport | null> => {
    const storeWideIssue = "*";
    const list = wakeupDeliveryStore.list;
    if (list === undefined) {
      return {
        checked: 0,
        delivered: 0,
        pending: 0,
        failed: 0,
        updated: 0,
        issues: [
          {
            deliveryKey: storeWideIssue,
            code: "list_unsupported",
            message:
              "wakeup delivery store cannot list records; restart reconciliation is unavailable",
            blocking: true,
          },
        ],
      };
    }
    const report: WakeupDeliveryRecoveryReport = {
      checked: 0,
      delivered: 0,
      pending: 0,
      failed: 0,
      updated: 0,
      issues: [],
    };
    let records: WakeupDeliveryRecord[];
    try {
      records = await list(sessionId);
    } catch (error) {
      report.issues.push({
        deliveryKey: storeWideIssue,
        code: "list_failed",
        message: errorMessage(error),
        blocking: true,
      });
      return report;
    }
    report.checked = records.length;
    if (records.length === 0) {
      return report;
    }
    const [turns, runs] = await Promise.allSettled([
      sessions.listTurns(sessionId),
      sessions.listRuns(sessionId),
    ]);
    const turnsById = new Map<TurnId, MindTurn>(
      turns.status === "fulfilled"
        ? turns.value.map((turn) => [turn.id, turn])
        : []
    );
    const runsById = new Map<RunId, MindRun>();
    const runByTurnId = new Map<TurnId, MindRun>();
    if (runs.status === "fulfilled") {
      for (const run of runs.value) {
        runsById.set(run.id, run);
        if (!runByTurnId.has(run.turnId)) {
          runByTurnId.set(run.turnId, run);
        }
      }
    }
    // Keep a read failure tied to the records that need the affected index.
    const lookupFact = <T>(
      result: PromiseSettledResult<unknown>,
      index: ReadonlyMap<string, T>,
      id: string,
      field: "turnId" | "runId"
    ): T | null => {
      if (!isNonEmptyString(id)) {
        throw new SessionError(
          "invalid_input",
          `${field} must be a non-empty string`
        );
      }
      if (result.status === "rejected") {
        throw result.reason;
      }
      return index.get(id) ?? null;
    };
    const issue = (
      deliveryKey: string,
      code: WakeupDeliveryRecoveryIssueCode,
      message: string,
      blocking: boolean
    ): void => {
      report.issues.push({ deliveryKey, code, message, blocking });
    };
    const markDelivered = async (
      deliveryKey: string,
      record: WakeupDeliveryRecord,
      runId?: RunId
    ): Promise<void> => {
      await wakeupDeliveryStore.save(deliveryKey, {
        ...record,
        stage: "delivered",
        ...(runId === undefined ? {} : { runId }),
        updatedAt: clock(),
        lastError: undefined,
        failureKind: undefined,
        nextAttemptAt: undefined,
      });
      report.updated += 1;
      report.delivered += 1;
    };
    const settleRun = async (
      deliveryKey: string,
      record: WakeupDeliveryRecord,
      run: MindRun
    ): Promise<void> => {
      if (isTerminalStatus(run.status)) {
        await markDelivered(deliveryKey, record, run.id);
      } else {
        report.pending += 1;
        issue(
          deliveryKey,
          "run_still_active",
          `Run ${run.id} is ${run.status}; it was not restarted`,
          false
        );
      }
    };

    for (const record of records) {
      const deliveryKey = record.deliveryKey;
      try {
        if (record.sessionId !== sessionId) {
          issue(
            deliveryKey,
            "session_mismatch",
            `record belongs to ${record.sessionId}`,
            true
          );
          continue;
        }
        switch (record.stage) {
          case "delivered": {
            if (
              record.turnId !== undefined &&
              lookupFact(turns, turnsById, record.turnId, "turnId") === null
            ) {
              issue(
                deliveryKey,
                "missing_turn",
                `record references missing Turn ${record.turnId}`,
                true
              );
              continue;
            }
            const run =
              record.runId === undefined
                ? null
                : lookupFact(runs, runsById, record.runId, "runId");
            if (record.runId !== undefined && run === null) {
              issue(
                deliveryKey,
                "missing_run",
                `record references missing Run ${record.runId}`,
                true
              );
              continue;
            }
            if (run !== null && !isTerminalStatus(run.status)) {
              // A crash mid-Run can leave a delivered record while P1 has not
              // yet settled the Run. Never claim the delivery is clean.
              report.pending += 1;
              issue(
                deliveryKey,
                "run_still_active",
                `Run ${run.id} is ${run.status}; delivered record was not reconciled`,
                false
              );
            } else {
              report.delivered += 1;
            }
            break;
          }
          case "run_accepted": {
            if (record.runId === undefined) {
              issue(
                deliveryKey,
                "missing_run_id",
                "run_accepted record has no runId",
                true
              );
              continue;
            }
            const run = lookupFact(runs, runsById, record.runId, "runId");
            if (run === null) {
              issue(
                deliveryKey,
                "missing_run",
                `record references missing Run ${record.runId}`,
                true
              );
              continue;
            }
            await settleRun(deliveryKey, record, run);
            break;
          }
          case "turn_created": {
            if (record.turnId === undefined) {
              issue(
                deliveryKey,
                "missing_turn_id",
                "turn_created record has no turnId",
                true
              );
              continue;
            }
            const turn = lookupFact(turns, turnsById, record.turnId, "turnId");
            if (turn === null) {
              issue(
                deliveryKey,
                "missing_turn",
                `record references missing Turn ${record.turnId}`,
                true
              );
              continue;
            }
            if (runs.status === "rejected") {
              throw runs.reason;
            }
            const run = runByTurnId.get(record.turnId);
            if (run !== undefined) {
              await settleRun(deliveryKey, record, run);
            } else if (isTerminalStatus(turn.status)) {
              const reason = turnEndedBeforeRunMessage(turn);
              await wakeupDeliveryStore.save(deliveryKey, {
                ...record,
                stage: "failed",
                updatedAt: clock(),
                lastError: reason,
                failureKind: "permanent",
              });
              report.updated += 1;
              report.failed += 1;
              issue(
                deliveryKey,
                "turn_ended_without_run",
                reason,
                false
              );
            } else {
              report.pending += 1;
              issue(
                deliveryKey,
                "awaiting_redelivery",
                `Turn ${turn.id} has no Run; re-delivery can resume it`,
                false
              );
            }
            break;
          }
          case "received":
          case "observation_persisted": {
            report.pending += 1;
            issue(
              deliveryKey,
              "awaiting_redelivery",
              record.stage === "observation_persisted"
                ? "Observation was persisted but no Turn was recorded"
                : "event was received but no Turn was recorded",
              false
            );
            break;
          }
          case "failed": {
            report.failed += 1;
            const kind =
              record.failureKind === undefined
                ? "unclassified"
                : record.failureKind;
            const retry =
              record.nextAttemptAt === undefined
                ? ""
                : `; next attempt at ${record.nextAttemptAt}`;
            issue(
              deliveryKey,
              "previous_failure",
              `${record.lastError ?? "delivery previously failed"} (${kind}${retry})`,
              false
            );
            break;
          }
        }
      } catch (error) {
        issue(
          deliveryKey,
          "inspection_failed",
          errorMessage(error),
          true
        );
      }
    }
    return report;
  };

  const interruptPort: RunInterruptPort = {
    async interrupt(sessionId, runId, reason) {
      if (
        activeRun !== null &&
        activeRun.sessionId === sessionId &&
        activeRun.runId === runId
      ) {
        activeRun.controller.abort(reason);
        const completion = runCompletion;
        if (completion !== null) {
          await completion;
        }
        return;
      }
      // A repeated interrupt that arrives after the Run finished is a no-op.
      // A different non-terminal Run means the request targets a stale Run.
      const run = await sessions.getRun(sessionId, runId);
      if (run !== null && isTerminalStatus(run.status)) {
        return;
      }
      throw new MindRuntimeError(
        "session_busy",
        `run ${runId} is not the active run for session ${sessionId}`
      );
    },
  };

  const telemetry = {
    ...(hooks === undefined ? {} : { hooks }),
    ...(metrics === undefined ? {} : { metrics }),
    clock,
    onUsage: ({
      request,
      usage,
    }: {
      request: ModelRequest;
      usage: TokenUsage;
    }) => {
      const sessionId = request.metadata?.sessionId;
      const estimatedInputTokens = request.metadata?.estimatedInputTokens;
      if (
        typeof sessionId === "string" &&
        typeof estimatedInputTokens === "number"
      ) {
        tokenCalibrator.observe({
          sessionId: sessionId as SessionId,
          estimatedInputTokens,
          reportedInputTokens: usage.inputTokens,
        });
      }
    },
  };
  const events = wrapEventManager(
    createEventManager({
      sessions,
      wakeup: wakeupPort,
      interrupt: interruptPort,
      clock,
      generateMessageId: () => generateId("msg"),
      generateObservationId: (event) => `msg_obs_${event.id}`,
      ...(options.events?.wakeupRateLimit === undefined
        ? {}
        : { wakeupRateLimit: options.events.wakeupRateLimit }),
      ...(options.events?.maxEventsPerProcess === undefined
        ? {}
        : { maxEventsPerProcess: options.events.maxEventsPerProcess }),
    }),
    telemetry
  );

  const eventContext = async (
    sessionId: SessionId,
    now = clock()
  ): Promise<MindEventContext> => {
    const session = await sessions.get(sessionId);
    if (session === null) {
      throw sessionNotFound(sessionId);
    }
    const mode = await modes.getMode(sessionId);
    const openRefs = await sessions.listOpenExecutionRefs(sessionId);
    const composition = active?.session.id === sessionId ? active : null;
    const runningSet = new Set<string>();
    for (const ref of openRefs) {
      if (isResearchCapability(ref.capability)) {
        continue;
      }
      let isRunning = true;
      if (composition !== null) {
        for (const source of composition.noticeSources) {
          const rec = await source.journal
            .get(ref.externalExecutionId)
            .catch(() => null);
          if (rec !== null) {
            isRunning = rec.knowledge !== "unknown" && !isExecutionClosed(rec);
            break;
          }
        }
      }
      if (isRunning) {
        runningSet.add(ref.externalExecutionId);
      }
    }
    const extraRunning = await options.events?.getRunningExecutionIds?.(
      sessionId
    );
    for (const id of extraRunning ?? []) {
      if (isNonEmptyString(id)) {
        runningSet.add(id);
      }
    }
    // Only an idle Session can hand the next thinking opportunity to a
    // scheduled strategic turn. While a Run or execution is in flight the
    // usual active-run / in-flight execution rules keep deciding.
    const deferNonUrgentWakeup =
      activeRun === null &&
      runningSet.size === 0 &&
      options.events?.shouldDeferNonUrgentWakeup !== undefined
        ? (await options.events.shouldDeferNonUrgentWakeup(sessionId)) === true
        : false;
    return {
      sessionId,
      now,
      sessionStatus: session.status,
      ...(activeRun === null
        ? {}
        : {
            activeTurnId: activeRun.turnId,
            activeRunId: activeRun.runId,
            activeRunStatus: "running",
          }),
      ...(runningSet.size === 0
        ? {}
        : { runningExecutionIds: [...runningSet] }),
      ...(deferNonUrgentWakeup ? { deferNonUrgentWakeup: true } : {}),
      currentMode: mode,
    };
  };

  const processSessionEvents = async (
    sessionId: SessionId
  ): Promise<EventProcessResult> => {
    if (lifecycleLock) {
      throw sessionChanging(sessionId);
    }
    // The snapshot is for observability; the factory resolves fresh Run facts
    // after P5 acquires the per-Session lock, so an interrupt cannot target a
    // Run that is no longer active.
    const snapshot = await eventContext(sessionId);
    return events.process(
      sessionId,
      snapshot,
      undefined,
      () => eventContext(sessionId)
    );
  };

  const maybePreemptNonUrgentRun = (
    sessionId: SessionId,
    urgency: GameSignal["urgency"]
  ): void => {
    if (urgency !== "high" && urgency !== "critical") {
      return;
    }
    if (
      activeRun !== null &&
      activeRun.sessionId === sessionId &&
      !activeRun.triggerUrgent &&
      !activeRun.preemptController.signal.aborted
    ) {
      activeRun.preemptController.abort("urgent_event_preempt");
    }
  };

  const ingressPublisher = {
    async publishSignal(signal: GameSignal) {
      // Sources are bound to the active Session; a foreign signal must not
      // enter the queue or create a Turn.
      requireComposition(signal.sessionId);
      const published = await events.publishSignal(signal);
      if (published.accepted) {
        maybePreemptNonUrgentRun(signal.sessionId, signal.urgency);
      }
      if (published.accepted || published.duplicate) {
        await processSessionEvents(signal.sessionId);
      }
      return published;
    },
  };

  const sessionSourceFactory = options.events?.sourcesForSession;

  const extensionGuard: ExtensionLifecycleGuard = {
    async tryExclusive(change: ExtensionChange, commit) {
      const blockers: ExtensionChangeBlocker[] = [];
      if (runInProgress) {
        blockers.push({
          kind: "active_run",
          reference: change.sessionId,
          reason: "a Run is active",
        });
      }
      if (blockers.length > 0) {
        return { status: "blocked", blockers };
      }
      return { status: "applied", value: await commit() };
    },
  };

  const resolvedToolPackages = resolveToolPackages(
    options.toolPackages,
    resolvedContextState?.workspace !== undefined,
    resolvedContextState?.agenda !== undefined
  );
  const artifactWorldBindingKey =
    resolvedContextState?.worldBindingKey ??
    options.adapter?.binding.worldKey;
  const artifacts: ArtifactRuntimeConfig | undefined =
    resolvedContextState === undefined
      ? undefined
      : {
          access:
            resolvedContextState.access ??
            createContextArtifactAccess({
              sessions,
              clock,
              limits: resolvedContextState.limits,
              ...(artifactWorldBindingKey === undefined
                ? {}
                : { worldBindingKey: artifactWorldBindingKey }),
            }),
          limits: resolvedContextState.limits,
          ...(artifactWorldBindingKey === undefined
            ? {}
            : { worldBindingKey: artifactWorldBindingKey }),
        };
  const workspaceConfig: WorkspaceRuntimeConfig | undefined =
    resolvedContextState?.workspace === undefined
      ? undefined
      : {
          store:
            resolvedContextState.workspace.store ??
            createWorkingContextStore({
              persistence: createInMemoryWorkingContextPersistence(),
              limits: resolvedContextState.workspace.limits,
              clock,
              generateId: (prefix) => generateId(prefix),
              ...(artifactWorldBindingKey === undefined
                ? {}
                : { worldBindingKey: artifactWorldBindingKey }),
            }),
          limits: resolvedContextState.workspace.limits,
          ...(resolvedContextState.workspace.readRuntimeFacts === undefined
            ? {}
            : {
                readRuntimeFacts:
                  resolvedContextState.workspace.readRuntimeFacts,
              }),
          ...(resolvedContextState.workspace.onPromoteToParent === undefined
            ? {}
            : {
                onPromoteToParent:
                  resolvedContextState.workspace.onPromoteToParent,
              }),
          ...(resolvedContextState.workspace.resourceMetrics === undefined
            ? {}
            : {
                resourceMetrics:
                  resolvedContextState.workspace.resourceMetrics,
              }),
          ...(resolvedContextState.workspace.deferSameRunStageCreate === undefined
            ? {}
            : {
                deferSameRunStageCreate:
                  resolvedContextState.workspace.deferSameRunStageCreate,
              }),
          ...(resolvedContextState.workspace.hasPendingStageBoundary === undefined
            ? {}
            : {
                hasPendingStageBoundary:
                  resolvedContextState.workspace.hasPendingStageBoundary,
              }),
          ...(resolvedContextState.workspace.deferFastUnfinishedStageClose === undefined
            ? {}
            : {
                deferFastUnfinishedStageClose:
                  resolvedContextState.workspace.deferFastUnfinishedStageClose,
              }),
          ...(resolvedContextState.workspace.onFastStageBoundaryDeferred === undefined
            ? {}
            : {
                onFastStageBoundaryDeferred:
                  resolvedContextState.workspace.onFastStageBoundaryDeferred,
              }),
        };

  const compositionContext: CompositionContext = {
    sessions,
    prompts: pinnedPrompts,
    systemTools,
    pinnedTools,
    tokenCalibrator,
    ...(resolvedToolPackages === undefined
      ? {}
      : { toolPackages: resolvedToolPackages }),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(resolvedContextState?.agenda === undefined ? {} : { agenda: resolvedContextState.agenda }),
    ...(workspaceConfig === undefined
      ? {}
      : { workspace: workspaceConfig }),
    ...(resolvedContextState?.projection === undefined
      ? {}
      : { projection: resolvedContextState.projection }),
    ...(workspaceConfig === undefined && resolvedContextState?.agenda === undefined
      ? {}
      : {
          workspaceFence: <T,>(
            sessionId: SessionId,
            task: () => Promise<T>
          ): Promise<T> => withLeaseWrite(sessionId, task),
        }),
    ...(options.adapter === undefined
      ? {}
      : { adapter: options.adapter }),
    ...(options.execution === undefined
      ? {}
      : { execution: options.execution }),
    ...(resolvedSubagents === undefined
      ? {}
      : { subagents: resolvedSubagents }),
    extensionGuard,
    ingressPublisher,
    events,
    eventContext,
    onExecutionNotice: (sessionId) =>
      scheduleExecutionNotice(sessionId),
    eventSources: options.events?.sources ?? [],
    ...(sessionSourceFactory === undefined
      ? {}
      : {
          sourcesForSession: async (
            context: MindRuntimeSessionEventContext
          ) => sessionSourceFactory(context),
        }),
    ...(options.events?.onEventDiagnostic === undefined
      ? {}
      : { onEventDiagnostic: options.events.onEventDiagnostic }),
    ...(options.events?.onError === undefined
      ? {}
      : { onEventError: options.events.onError }),
    clock,
    generateId,
    ...(hooks === undefined ? {} : { hooks }),
    ...(metrics === undefined ? {} : { metrics }),
    ...(pinnedAccessPolicy === undefined
      ? {}
      : { accessPolicy: pinnedAccessPolicy }),
    ...(options.tools?.defaultTimeoutMs === undefined
      ? {}
      : { defaultTimeoutMs: options.tools.defaultTimeoutMs }),
    onInvalidArguments: options.tools?.onInvalidArguments,
    ...(pinnedPorts === undefined ? {} : { ports: pinnedPorts }),
  };

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const pending = queueTail.then(task);
    queueTail = pending.then(
      () => undefined,
      () => undefined
    );
    return pending;
  };

  const assertNotShutdown = (): void => {
    if (shuttingDown) {
      throw new MindRuntimeError(
        "runtime_shutdown",
        "mind runtime has been shut down"
      );
    }
  };

  const assertSessionId = (sessionId: unknown): SessionId => {
    if (!isNonEmptyString(sessionId)) {
      throw invalidRuntimeInput("sessionId must be a non-empty string");
    }
    return sessionId;
  };

  const sessionNotFound = (sessionId: SessionId): MindRuntimeError =>
    new MindRuntimeError(
      "session_not_found",
      `session ${sessionId} does not exist`
    );

  const sessionBusy = (sessionId: SessionId): MindRuntimeError =>
    new MindRuntimeError(
      "session_busy",
      `session ${sessionId} is already active in this runtime`
    );

  const sessionNotActive = (sessionId: SessionId): MindRuntimeError =>
    new MindRuntimeError(
      "session_not_active",
      `session ${sessionId} is not active in this runtime`
    );

  const assertAdapterIdentity = (
    configuredAdapterId: string | undefined,
    sessionAdapterId: string | undefined,
    label: string
  ): void => {
    if (configuredAdapterId === undefined) {
      if (sessionAdapterId !== undefined) {
        throw new MindRuntimeError(
          "adapter_unavailable",
          `session ${label} requires adapter ${sessionAdapterId}, but no adapter is configured`
        );
      }
      return;
    }
    if (sessionAdapterId !== configuredAdapterId) {
      throw new MindRuntimeError(
        "binding_mismatch",
        `session ${label} is bound to ${sessionAdapterId ?? "no adapter"}, not ${configuredAdapterId}`
      );
    }
  };

  const runBusy = (sessionId: SessionId): MindRuntimeError =>
    new MindRuntimeError(
      "session_busy",
      `session ${sessionId} already has an active run`
    );

  const sessionChanging = (sessionId: SessionId): MindRuntimeError =>
    new MindRuntimeError(
      "session_busy",
      `session ${sessionId} is changing lifecycle state`
    );

  const failureFromError = (
    error: unknown
  ): { code: string; message: string } => {
    if (isMindRuntimeError(error)) {
      return { code: error.code, message: error.message };
    }
    if (error instanceof SessionError) {
      return {
        code: SESSION_ERROR_CODE_MAP[error.code],
        message: error.message,
      };
    }
    if (error instanceof AgentLoopError) {
      return { code: error.code, message: error.message };
    }
    return { code: "internal_error", message: errorMessage(error) };
  };

  const withLifecycleLock = async <T>(
    task: () => Promise<T>
  ): Promise<T> => {
    lifecycleLock = true;
    try {
      return await task();
    } finally {
      lifecycleLock = false;
    }
  };

  const persistFailure = async (
    sessionId: SessionId,
    failure: { code: string; message: string },
    run?: MindRun,
    turn?: MindTurn
  ): Promise<void> => {
    if (run !== undefined) {
      await sessions
        .updateRunStatus(sessionId, run.id, "failed", failure)
        .catch(() => undefined);
    }
    if (turn !== undefined) {
      await sessions
        .updateTurnStatus(sessionId, turn.id, "failed", failure)
        .catch(() => undefined);
    }
  };

  const reconcilePendingCommits = async (
    composition: SessionComposition,
    sessionId: SessionId
  ): Promise<void> => {
    const store = composition.workspace?.store;
    if (store === undefined) {
      return;
    }
    let entries: TranscriptEntry[];
    try {
      entries = await sessions.getTranscriptEntries(sessionId);
    } catch (error) {
      try {
        options.events?.onError?.(error, {
          kind: "candidate_reconciliation",
          sessionId,
        });
      } catch {
        // Observers cannot block the Run.
      }
      return;
    }
    const seen = new Set<string>();
    const commitCalls = new Set<string>();
    for (const entry of entries) {
      if (entry.message.role !== "assistant") {
        continue;
      }
      for (const call of entry.message.toolCalls ?? []) {
        if (call.name === CONTEXT_STATE_TOOL_NAMES.commit) {
          commitCalls.add(call.id);
        }
      }
    }
    for (const entry of entries) {
      const message = entry.message;
      if (message.role !== "tool") {
        continue;
      }
      const metadata = message.metadata as
        | Record<string, unknown>
        | undefined;
      if (
        metadata?.toolName !== CONTEXT_STATE_TOOL_NAMES.commit ||
        metadata.toolResultStatus !== "completed"
      ) {
        continue;
      }
      const receipt = parseDistillationReceipt(metadata);
      const toolCallId = message.toolCallId;
      if (
        receipt === null ||
        receipt.status !== "accepted_pending_commit" ||
        typeof toolCallId !== "string" ||
        !commitCalls.has(toolCallId)
      ) {
        continue;
      }
      const key = JSON.stringify([receipt.workspaceId, toolCallId]);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      try {
        await store.publishCandidate(
          sessionId,
          receipt.workspaceId!,
          toolCallId,
          receipt
        );
      } catch (error) {
        try {
          options.events?.onError?.(error, {
            kind: "candidate_reconciliation",
            sessionId,
            workspaceId: receipt.workspaceId,
            toolCallId,
          });
        } catch {
          // Observers cannot block the Run.
        }
      }
    }
  };

  const requireComposition = (
    sessionId: SessionId
  ): SessionComposition => {
    if (active !== null && active.session.id === sessionId) {
      return active;
    }
    throw sessionNotActive(sessionId);
  };

  /**
   * One bounded delivery pass over persisted notices. Each notice's stage and
   * retry budget live in the Journal, so a later call resumes rather than
   * repeating an observation or wakeup.
   */
  const deliverCompositionNotices = async (
    composition: SessionComposition,
    sessionId: SessionId
  ): Promise<NoticeDeliveryPass> => {
    let observed = 0;
    let pending = false;
    let retryAt: number | undefined;
    const noteRetry = (value: number | undefined): void => {
      // Contended journal writes cannot persist nextAttemptAt; retry on a
      // bounded fallback instead of waiting for another external trigger.
      const at = value ?? clock() + 1_000;
      retryAt =
        retryAt === undefined ? at : Math.min(retryAt, at);
    };
    for (const source of composition.noticeSources) {
      let cursor: string | undefined;
      do {
        const page = await source.journal.listPending({
          sessionId,
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const record of page.records) {
          let needsRetry = false;
          for (const delivery of record.notifications) {
            if (delivery.stage === "settled") {
              continue;
            }
            const result = await source.bridge.deliver(
              delivery.notice
            );
            if (result.stage === "observed") {
              observed += 1;
              if (result.wakeup.state === "pending") {
                pending = true;
                needsRetry = true;
              }
            } else {
              // A non-retryable pending result is still unresolved evidence;
              // it must not be reported as a completed notice stage.
              pending = true;
              if (result.retryable) {
                needsRetry = true;
              }
            }
          }
          if (needsRetry) {
            const latest = await source.journal.get(
              record.executionId
            );
            if (latest !== null) {
              for (const entry of latest.notifications) {
                if (entry.stage !== "settled") {
                  noteRetry(entry.nextAttemptAt);
                }
              }
            }
          }
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined);
    }
    return {
      observed,
      pending,
      ...(retryAt === undefined ? {} : { retryAt }),
    };
  };

  const clearDeliveryTimer = (sessionId: SessionId): void => {
    const timer = deliveryTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      deliveryTimers.delete(sessionId);
    }
  };

  /**
   * Retry is bounded by the bridge's persisted attempt budget. The persisted
   * time uses the runtime clock; a one-second real floor avoids spinning with
   * a fixed/fake clock while still honoring longer backoff values.
   */
  const scheduleDeliveryRetry = (
    sessionId: SessionId,
    retryAt: number
  ): void => {
    clearDeliveryTimer(sessionId);
    const delay = Math.max(
      1_000,
      Math.min(retryAt - clock(), 60_000)
    );
    const timer = setTimeout(() => {
      deliveryTimers.delete(sessionId);
      scheduleNoticeDeliveryForSession(sessionId);
    }, delay);
    timer.unref();
    deliveryTimers.set(sessionId, timer);
  };

  const scheduleNoticeDeliveryForSession = (
    sessionId: SessionId
  ): void => {
    const composition = active;
    if (
      composition === null ||
      composition.session.id !== sessionId
    ) {
      return;
    }
    scheduleNoticeDelivery(composition, sessionId);
  };

  const runDeliveryPass = async (
    composition: SessionComposition,
    sessionId: SessionId
  ): Promise<NoticeDeliveryPass> => {
    const pass = await deliverCompositionNotices(
      composition,
      sessionId
    );
    if (pass.retryAt === undefined) {
      clearDeliveryTimer(sessionId);
    } else {
      scheduleDeliveryRetry(sessionId, pass.retryAt);
    }
    return pass;
  };

  /**
   * P6 asks the composition to trigger delivery on a new terminal snapshot,
   * after a Run, after restore, and on bounded retries. Every trigger is
   * chained so wakeup Runs and delivery passes cannot overlap.
   */
  const scheduleNoticeDelivery = (
    composition: SessionComposition,
    sessionId: SessionId
  ): void => {
    deliveryTail = deliveryTail
      .then(async () => {
        await runDeliveryPass(composition, sessionId);
        if (shuttingDown) {
          clearDeliveryTimer(sessionId);
        }
      })
      .then(
        () => undefined,
        (error) => {
          clearDeliveryTimer(sessionId);
          options.events?.onError?.(error, {
            kind: "notice_delivery",
            sessionId,
          });
        }
      );
  };

  scheduleExecutionNotice = scheduleNoticeDeliveryForSession;

  const awaitDeliveryTail = async (): Promise<void> => {
    while (true) {
      const current = deliveryTail;
      await current;
      if (current === deliveryTail) {
        return;
      }
    }
  };

  const emptySnapshot = createToolRegistry().snapshot();
  const activeToolView = (): ToolRegistry | undefined => {
    if (active === null) {
      return undefined;
    }
    if (active.disclosure !== undefined) {
      return active.disclosure.currentSnapshot();
    }
    return active.tools;
  };

  const routedRegistry: ToolRegistry = {
    register() {
      throw invalidRuntimeInput(
        "tool registration must use the Session composition, not the routed view"
      );
    },
    unregister() {
      throw invalidRuntimeInput(
        "tool removal must use the Session composition, not the routed view"
      );
    },
    get(name) {
      return activeToolView()?.get(name);
    },
    list() {
      return activeToolView()?.list() ?? [];
    },
    definitions(options) {
      return activeToolView()?.definitions(options) ?? [];
    },
    snapshot() {
      if (active === null) {
        return emptySnapshot;
      }
      if (active.disclosure !== undefined) {
        return active.disclosure.currentSnapshot() ?? emptySnapshot;
      }
      return active.tools.snapshot();
    },
  };

  const routedDispatcher: ToolDispatcher = {
    dispatch(calls, context, tools) {
      return requireComposition(context.sessionId).dispatcher.dispatch(
        calls,
        context,
        tools
      );
    },
  };

  const routedBuilder: AgentRequestBuilder = {
    build(input, signal) {
      // startRun installs this builder before invoking the loop and clears it
      // only after the loop returns.
      const builder = requireComposition(input.sessionId).requestBuilder!;
      return builder.build(input, signal);
    },
  };

  // Installed once: the single AgentLoop sees the wrapped provider, and the
  // wrappers never wrap another wrapper inside this runtime instance.
  const modelProvider = wrapModelProvider(options.model, telemetry);
  const noProgressGuardErrorCodes = new Set([
    "redundant_status_poll",
    "redundant_result_poll",
    "no_active_execution",
    "duplicate_wakeup_in_turn",
    "execution_in_progress",
    "resource_busy",
    "design_already_running",
  ]);
  let redundantPollRunId: string | null = null;
  let consecutiveRedundantPollBatches = 0;
  let duplicateWakeupRunId: string | null = null;
  let duplicateWakeupCountInRun = 0;
  let failedBatchRunId: string | null = null;
  let consecutiveFailedBatches = 0;
  const loop = createAgentLoop({
    sessions,
    tools: routedRegistry,
    dispatcher: routedDispatcher,
    provider: modelProvider,
    requestBuilder: routedBuilder,
    maxLengthRetries: options.maxLengthRetries,
    onToolBatchCommitted: (input) => {
      if (active?.session.id === input.sessionId) {
        active.disclosure?.commitBatch({
          sessionId: input.sessionId,
          runId: input.runId,
          calls: input.calls,
          results: input.results,
        });
      }
    },
    afterToolBatchCommitted: async ({ sessionId, runId, calls, results }) => {
      // Track consecutive all-failed tool batches within a single Run so a
      // spinning retry loop yields cleanly after two retries (on the 3rd
      // consecutive failed batch) while letting partial progress reset the
      // streak.
      const allFailedBatch =
        results.length > 0 &&
        results.every((result) => result.status === "failed");
      if (allFailedBatch) {
        if (failedBatchRunId !== runId) {
          failedBatchRunId = runId;
          consecutiveFailedBatches = 1;
        } else {
          consecutiveFailedBatches += 1;
        }
      } else if (failedBatchRunId === runId) {
        consecutiveFailedBatches = 0;
      }

      // A sleep or staged continuation can finish the Run alongside write
      // receipts. A duplicate delayed wakeup (`duplicate_wakeup_in_turn` with
      // `yieldTurn: true`) also honors the Agent's explicit request to yield
      // when nothing else in the batch requires observation or recovery.
      if (
        results.some((result) => result.metadata?.yieldTurn === true) &&
        results.every((result, index) => {
          if (result.metadata?.yieldTurn === true) {
            return (
              result.status === "completed" ||
              result.metadata?.errorCode === "duplicate_wakeup_in_turn"
            );
          }
          if (result.status !== "completed") return false;
          const call = calls[index];
          const operation = call.arguments.operation;
          if (typeof operation !== "string") return false;
          switch (call.name) {
            case CONTEXT_STATE_TOOL_NAMES.workspace:
              return ["create", "select", "update", "suspend", "close"].includes(operation);
            case CONTEXT_STATE_TOOL_NAMES.agenda:
              return ["add", "update", "done", "drop"].includes(operation);
            case "skill__queue_next":
              return operation === "clear";
            default:
              return false;
          }
        })
      ) {
        consecutiveRedundantPollBatches = 0;
        consecutiveFailedBatches = 0;
        return { endRun: true };
      }

      // Track duplicate_wakeup_in_turn across the whole Run without resetting
      // on interleaved read/housekeeping batches, so a Run cannot spin by
      // alternating duplicate wakeup errors with read-only probes.
      const hasDuplicateWakeup = results.some(
        (result) =>
          result.status === "failed" &&
          result.metadata?.errorCode === "duplicate_wakeup_in_turn"
      );
      if (hasDuplicateWakeup) {
        if (duplicateWakeupRunId !== runId) {
          duplicateWakeupRunId = runId;
          duplicateWakeupCountInRun = 1;
        } else {
          duplicateWakeupCountInRun += 1;
        }
      }

      // If the Agent ignores a no-progress guard error (redundant
      // skill__status/skill__result/subagent status poll, repeated
      // skill__queue_next no_active_execution, repeated
      // session__schedule_wakeup duplicate_wakeup_in_turn/execution_in_progress,
      // repeated design_already_running, or repeated mutating
      // skill__execute/skill__sequence resource_busy) and loops exclusively
      // on those errors a second consecutive time in the same Run, yield the
      // turn cleanly so it stops spinning instead of burning tool calls.
      const pureNoProgressGuard =
        allFailedBatch &&
        results.every(
          (result) =>
            typeof result.metadata?.errorCode === "string" &&
            noProgressGuardErrorCodes.has(result.metadata.errorCode)
        );
      if (pureNoProgressGuard) {
        if (hasDuplicateWakeup && duplicateWakeupCountInRun >= 2) {
          consecutiveRedundantPollBatches = 0;
          consecutiveFailedBatches = 0;
          return { endRun: true };
        }
        if (redundantPollRunId !== runId) {
          redundantPollRunId = runId;
          consecutiveRedundantPollBatches = 1;
        } else {
          consecutiveRedundantPollBatches += 1;
          if (consecutiveRedundantPollBatches >= 2) {
            consecutiveRedundantPollBatches = 0;
            consecutiveFailedBatches = 0;
            return { endRun: true };
          }
        }
      } else if (redundantPollRunId === runId) {
        consecutiveRedundantPollBatches = 0;
      }

      if (allFailedBatch && consecutiveFailedBatches >= 3) {
        consecutiveFailedBatches = 0;
        consecutiveRedundantPollBatches = 0;
        return { endRun: true };
      }
      if (pureNoProgressGuard) {
        return undefined;
      }
      // Yield a multi-step Run between tool batches when a higher-priority
      // urgent event or (for non-urgent Runs) a terminal execution notice is
      // waiting in the priority queue so Run finalization drains and delivers
      // it immediately instead of delaying it until Run end or trapping it
      // behind a newly launched execution. For a Run already responding to a
      // high-urgency game event, keep brief same-type retries intact (< 5s),
      // but yield when a different high-urgency event type arrives (e.g.
      // damage during an approach check) or when a fresh high-urgency event
      // arrives after 5s so a long Run never goes blind to new threats.
      const currentActiveRun =
        activeRun?.runId === runId ? activeRun : undefined;
      const activeGameUrgency = currentActiveRun?.triggerGameUrgency;
      if (
        activeGameUrgency !== "critical" &&
        !results.some((result) => result.status === "running")
      ) {
        try {
          const pending = await events.peekPending(sessionId, 8);
          const now = clock();
          const shouldYield =
            activeGameUrgency === "high"
              ? pending.some(
                  (event) =>
                    event.urgency === "critical" ||
                    (event.urgency === "high" &&
                      currentActiveRun !== undefined &&
                      event.createdAt >= currentActiveRun.startedAt &&
                      (event.type !== currentActiveRun.triggerGameEventType ||
                        now - currentActiveRun.startedAt >=
                          HIGH_RUN_FRESH_URGENT_YIELD_MS))
                )
              : pending.some(
                  (event) =>
                    event.urgency === "high" ||
                    event.urgency === "critical" ||
                    (event.source === "execution" &&
                      event.category === "execution" &&
                      (event.type === "execution_completed" ||
                        event.type === "execution_failed" ||
                        event.type === "execution_cancelled"))
                );
          if (shouldYield) {
            return { endRun: true };
          }
        } catch {
          // Fail open: do not break the Run if event peeking is unavailable.
        }
      }
      return undefined;
    },
    ...(artifacts === undefined
      ? {}
      : {
          acceptToolResults: async (input) => {
            if (input.signal.aborted) {
              return;
            }
            let admission = { accepted: 0, skipped: 0, issues: 0 };
            let published = 0;
            try {
              const result = await artifacts.access.admit(input);
              admission = {
                accepted: result.accepted,
                skipped: result.skipped,
                issues: result.issues.length,
              };
              for (const issue of result.issues) {
                try {
                  options.events?.onError?.(new Error(issue.message), {
                    kind: "tool_result_acceptance",
                    sessionId: input.sessionId,
                    runId: input.runId,
                    code: issue.code,
                    ...(issue.messageId === undefined
                      ? {}
                      : { messageId: issue.messageId }),
                    ...(issue.toolCallId === undefined
                      ? {}
                      : { toolCallId: issue.toolCallId }),
                  });
                } catch {
                  // Error observers must not change the Run outcome.
                }
              }
              const workspaceStore =
                active?.session.id === input.sessionId
                  ? active.workspace?.store
                  : undefined;
              if (workspaceStore !== undefined) {
                for (const call of input.calls) {
                  if (
                    call.name !== CONTEXT_STATE_TOOL_NAMES.commit
                  ) {
                    continue;
                  }
                  const toolResult = input.results.find(
                    (candidate) => candidate.callId === call.id
                  );
                  if (toolResult?.status !== "completed") {
                    continue;
                  }
                  const receipt = parseDistillationReceipt(
                    toolResult.metadata
                  );
                  if (
                    receipt === null ||
                    receipt.status !== "accepted_pending_commit"
                  ) {
                    continue;
                  }
                  await workspaceStore.publishCandidate(
                    input.sessionId,
                    receipt.workspaceId!,
                    call.id,
                    receipt
                  );
                  published += 1;
                }
              }
              recordContextStateFact(
                metrics,
                input,
                admission,
                published,
                "success"
              );
            } catch (error) {
              // Record the failed admission/publication attempt before the
              // AgentLoop observer sees it; never let metrics mask the error.
              recordContextStateFact(
                metrics,
                input,
                admission,
                published,
                "error"
              );
              throw error;
            }
          },
          onToolResultAcceptanceError: (error, input) => {
            try {
              options.events?.onError?.(error, {
                kind: "tool_result_acceptance",
                sessionId: input.sessionId,
                runId: input.runId,
              });
            } catch {
              // Error observers must not change the Run outcome.
            }
          },
        }),
    clock,
    generateMessageId: () => generateId("msg"),
  });

  const emitSessionReady = (
    session: MindSession,
    restored: boolean
  ): void => {
    observeSessionReady(
      {
        session: {
          id: session.id,
          worldSessionId: session.worldSessionId,
          ...(session.gameAdapterId === undefined
            ? {}
            : { gameAdapterId: session.gameAdapterId }),
        },
        restored,
      },
      {
        ...(hooks === undefined ? {} : { hooks }),
        clock,
      }
    );
  };

  const clearClosedActive = async (): Promise<void> => {
    if (active === null) {
      return;
    }
    const current = await sessions.get(active.session.id);
    if (current === null || current.status === "closed") {
      const stale = active;
      const staleId = stale.session.id;
      active = null;
      let cleanupError: unknown;
      try {
        await releaseComposition(stale, staleId, true);
      } catch (error) {
        cleanupError = error;
      }
      try {
        await releaseLease(staleId);
      } catch (error) {
        cleanupError ??= error;
      }
      if (cleanupError !== undefined) {
        try {
          options.events?.onError?.(cleanupError, {
            kind: "stale_session_cleanup",
            sessionId: staleId,
          });
        } catch {
          // An error observer must not block the next Session.
        }
      }
    }
  };

  const startIngresses = async (
    composition: SessionComposition
  ): Promise<void> => {
    const started: EventIngress[] = [];
    try {
      for (const ingress of composition.ingresses) {
        await ingress.start();
        started.push(ingress);
      }
    } catch (error) {
      for (const ingress of started) {
        try {
          await ingress.stop();
        } catch {
          // Best-effort rollback; the original start failure is primary.
        }
      }
      throw error;
    }
  };

  const stopIngresses = async (
    composition: SessionComposition
  ): Promise<void> => {
    for (const ingress of composition.ingresses) {
      await ingress.stop();
    }
  };

  const disposeComposition = async (
    composition: SessionComposition,
    sessionId: SessionId
  ): Promise<void> => {
    clearDeliveryTimer(sessionId);
    let firstError: unknown;
    try {
      await events.clearSessionState(sessionId);
    } catch (error) {
      firstError = error;
    }
    try {
      await composition.dispose();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  };

  /**
   * Releases all Session-scoped runtime state owned by this instance. Each
   * step is attempted independently so a failure does not skip the rest; the
   * first error is rethrown after cleanup completes.
   */
  const releaseComposition = async (
    composition: SessionComposition,
    sessionId: SessionId,
    clearDelivery = false
  ): Promise<void> => {
    let firstError: unknown;
    if (clearDelivery) {
      try {
        await clearWakeupDeliveries(sessionId);
      } catch (error) {
        firstError = error;
      }
    }
    try {
      await modes.clearRateLimitState(sessionId);
    } catch (error) {
      firstError ??= error;
    }
    try {
      await disposeComposition(composition, sessionId);
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  };

  const createSession = (
    input: CreateMindSessionInput
  ): Promise<MindSession> =>
    withSessionErrors(() =>
      serialize(async () => {
        assertNotShutdown();
        await awaitDeliveryTail();
        if (!isRecord(input) || !isNonEmptyString(input.worldSessionId)) {
          throw invalidRuntimeInput(
            "worldSessionId must be a non-empty string"
          );
        }
        if (
          input.adapterId !== undefined &&
          !isNonEmptyString(input.adapterId)
        ) {
          throw invalidRuntimeInput(
            "adapterId must be a non-empty string"
          );
        }

        if (runInProgress) {
          throw new MindRuntimeError(
            "session_busy",
            "a Run is active in this runtime"
          );
        }

        await clearClosedActive();
        if (active !== null) {
          throw sessionBusy(active.session.id);
        }

        const configuredAdapterId =
          options.adapter?.adapter.manifest.adapterId;
        const adapterId = input.adapterId ?? configuredAdapterId;
        assertAdapterIdentity(
          configuredAdapterId,
          adapterId,
          input.worldSessionId
        );

        const existing = await sessions.getByWorldSession(
          input.worldSessionId
        );
        if (existing !== null) {
          throw new MindRuntimeError(
            "session_conflict",
            `world session ${input.worldSessionId} already has a mind session`
          );
        }

        const provisionalId = generateId("ses");
        if (!isNonEmptyString(provisionalId)) {
          throw invalidRuntimeInput(
            "generated session id must be a non-empty string"
          );
        }
        const now = clock();
        const provisional: MindSession = {
          id: provisionalId,
          worldSessionId: input.worldSessionId,
          status: "active",
          transcriptVersion: 0,
          activeContextVersion: 0,
          createdAt: now,
          updatedAt: now,
          ...(adapterId === undefined
            ? {}
            : { gameAdapterId: adapterId }),
        };

        // Compose before persisting so a failed adapter setup cannot leave an
        // active, uncomposed Session that permanently blocks its world id.
        const composition = await createSessionComposition(
          compositionContext,
          provisional
        );
        const releaseCreationLease = async (): Promise<
          string | undefined
        > => {
          creationLeaseHeld = false;
          try {
            await releaseLease(provisionalId);
            return undefined;
          } catch (error) {
            return errorMessage(error);
          }
        };
        try {
          await acquireLease(provisionalId);
          creationLeaseHeld = true;
        } catch (error) {
          let cleanupFailure: string | undefined;
          try {
            await composition.dispose();
          } catch (cleanupError) {
            cleanupFailure = errorMessage(cleanupError);
          }
          throw new MindRuntimeError(
            isMindRuntimeError(error) ? error.code : "cleanup_failed",
            `${errorMessage(error)}${
              cleanupFailure === undefined
                ? ""
                : `; cleanup failed: ${cleanupFailure}`
            }`,
            { cause: error }
          );
        }
        try {
          await startIngresses(composition);
        } catch (error) {
          let cleanupFailure: string | undefined;
          try {
            await composition.dispose();
          } catch (cleanupError) {
            cleanupFailure = errorMessage(cleanupError);
          }
          const leaseFailure = await releaseCreationLease();
          throw new MindRuntimeError(
            "event_ingress_failed",
            `event ingress failed: ${errorMessage(error)}${
              cleanupFailure === undefined
                ? ""
                : `; cleanup failed: ${cleanupFailure}`
            }${
              leaseFailure === undefined
                ? ""
                : `; lease release failed: ${leaseFailure}`
            }`,
            { cause: error }
          );
        }

        let session: MindSession;
        try {
          preparedSessionId = provisionalId;
          session = await sessions.create(
            input.worldSessionId,
            adapterId
          );
        } catch (error) {
          let cleanupFailure: string | undefined;
          try {
            await composition.dispose();
          } catch (cleanupError) {
            cleanupFailure = errorMessage(cleanupError);
          }
          const leaseFailure = await releaseCreationLease();
          if (
            cleanupFailure !== undefined ||
            leaseFailure !== undefined
          ) {
            throw new MindRuntimeError(
              error instanceof SessionError
                ? SESSION_ERROR_CODE_MAP[error.code]
                : "cleanup_failed",
              `${errorMessage(error)}${
                cleanupFailure === undefined
                  ? ""
                  : `; cleanup failed: ${cleanupFailure}`
              }${
                leaseFailure === undefined
                  ? ""
                  : `; lease release failed: ${leaseFailure}`
              }`,
              { cause: error }
            );
          }
          throw error;
        } finally {
          preparedSessionId = undefined;
        }
        creationLeaseHeld = false;
        composition.session = session;
        active = composition;
        emitSessionReady(session, false);
        return session;
      })
    );

  const restoreSession = (
    rawSessionId: SessionId
  ): Promise<MindRuntimeRestoreResult> =>
    withSessionErrors(() =>
      serialize(() =>
        withLifecycleLock(async () => {
        assertNotShutdown();
        await awaitDeliveryTail();
        const sessionId = assertSessionId(rawSessionId);

        if (runInProgress) {
          throw runBusy(sessionId);
        }

        await clearClosedActive();
        if (active !== null && active.session.id !== sessionId) {
          throw sessionBusy(active.session.id);
        }

        const before = await sessions.get(sessionId);
        if (before === null) {
          throw sessionNotFound(sessionId);
        }
        if (before.status === "closed") {
          throw new MindRuntimeError(
            "session_closed",
            `session ${sessionId} is closed`
          );
        }

        const configuredAdapterId =
          options.adapter?.adapter.manifest.adapterId;
        assertAdapterIdentity(
          configuredAdapterId,
          before.gameAdapterId,
          sessionId
        );

        const wasComposed = active !== null;
        if (!wasComposed) {
          await acquireLease(sessionId);
        }
        let result;
        try {
          result = await sessions.restore(sessionId);
        } catch (error) {
          if (!wasComposed) {
            try {
              await releaseLease(sessionId);
            } catch (cleanupError) {
              throw new MindRuntimeError(
                "cleanup_failed",
                `${errorMessage(error)}; lease release failed: ${errorMessage(cleanupError)}`,
                { cause: error }
              );
            }
          }
          throw error;
        }
        if (active === null) {
          try {
            active = await createSessionComposition(
              compositionContext,
              result.session
            );
          } catch (error) {
            try {
              await releaseLease(sessionId);
            } catch (cleanupError) {
              throw new MindRuntimeError(
                "cleanup_failed",
                `${errorMessage(error)}; lease release failed: ${errorMessage(cleanupError)}`,
                { cause: error }
              );
            }
            throw error;
          }
        } else {
          active.session = result.session;
        }
        await reconcilePendingCommits(active, sessionId);
        let ingressFailure: string | undefined;
        try {
          await startIngresses(active);
        } catch (error) {
          ingressFailure = `event ingress failed: ${errorMessage(error)}`;
        }
        const issues: string[] =
          ingressFailure === undefined ? [] : [ingressFailure];
        const sessionIssues: string[] = [];
        const executionIssues: string[] = [];
        const subagentIssues: string[] = [];
        const wakeupIssues: string[] = [];
        let gameRecoveryFailed = false;
        let subagentRecoveryFailed = false;
        let noticeFailure: string | undefined;

        for (const note of result.report.repairs) {
          const message = `session repair ${note.code}: ${note.message}`;
          issues.push(message);
          sessionIssues.push(message);
        }
        if (result.report.interruptedRunIds.length > 0) {
          const message = `P1 repaired interrupted runs: ${result.report.interruptedRunIds.join(", ")}`;
          issues.push(message);
          sessionIssues.push(message);
          // A crash can leave an assistant Tool Call without its Tool Result.
          // Close it with the existing synthetic unknown representation so the
          // transcript remains pairable and the outcome is not fabricated.
          for (const runId of result.report.interruptedRunIds) {
            try {
              const closed = await sessions.closeUnresolvedToolCalls(
                sessionId,
                runId,
                "the runtime restarted before a Tool Result was recorded"
              );
              if (closed.length > 0) {
                const closedMessage = `P1 closed ${closed.length} unresolved tool call(s) for run ${runId}`;
                issues.push(closedMessage);
                sessionIssues.push(closedMessage);
              }
            } catch (error) {
              const failedMessage = `P1 could not close unresolved tool calls for run ${runId}: ${errorMessage(error)}`;
              issues.push(failedMessage);
              sessionIssues.push(failedMessage);
            }
          }
        }
        // Recovery only reconciles known executions and notices; it never
        // re-runs accepted external work.
        const hasGameExecutionRuntime = active.execution !== null;
        let gameRecovery: ExecutionRecoveryReport | null = null;
        let subagentRecovery: ExecutionRecoveryReport | null = null;
        for (const entry of [
          { isGame: true, runtime: active.execution },
          { isGame: false, runtime: active.subagentExecution },
        ] as const) {
          const { isGame, runtime } = entry;
          if (runtime === null) {
            continue;
          }
          const label = isGame ? "execution" : "subagent execution";
          try {
            let cursor: string | undefined;
            let aggregate: ExecutionRecoveryReport | null = null;
            do {
              const report = await runtime.recover({
                sessionId,
                ...(cursor === undefined ? {} : { cursor }),
              });
              aggregate =
                aggregate === null
                  ? report
                  : mergeRecoveryReports(aggregate, report);
              if (isGame) {
                gameRecovery = aggregate;
              } else {
                subagentRecovery = aggregate;
              }
              for (const issue of report.issues) {
                const message = `${label} recovery${
                  issue.executionId === undefined
                    ? ""
                    : ` ${issue.executionId}`
                }: ${issue.code}: ${issue.message}`;
                issues.push(message);
                if (isGame) {
                  executionIssues.push(message);
                } else {
                  subagentIssues.push(message);
                }
              }
              cursor = report.nextCursor;
            } while (cursor !== undefined);
          } catch (error) {
            const message = `${label} recovery failed: ${errorMessage(error)}`;
            issues.push(message);
            if (isGame) {
              executionIssues.push(message);
              gameRecoveryFailed = true;
            } else {
              subagentIssues.push(message);
              subagentRecoveryFailed = true;
            }
          }
        }
        // Prefer the game report; fall back to the subagent report when the
        // game runtime is absent or its recovery failed before producing one.
        const executionRecovery =
          gameRecovery ?? subagentRecovery;

        const openRefs = await sessions.listOpenExecutionRefs(
          sessionId
        );
        const hasSubagentRuntime =
          active.subagentExecution !== null;
        const unreconciledResearch = openRefs.filter(
          (ref) =>
            isResearchCapability(ref.capability) &&
            !hasSubagentRuntime
        );
        const unreconciledGame = openRefs.filter(
          (ref) =>
            !isResearchCapability(ref.capability) &&
            !hasGameExecutionRuntime
        );
        const unreconciled = [
          ...unreconciledGame,
          ...unreconciledResearch,
        ];
        if (unreconciled.length > 0) {
          issues.push(
            `${unreconciled.length} open external execution(s) have no P6 runtime for their binding: ${unreconciled
              .map((ref) => ref.externalExecutionId)
              .join(", ")}`
          );
        }

        let wakeupRecovery: WakeupDeliveryRecoveryReport | null = null;
        try {
          wakeupRecovery = await reconcileWakeupDeliveries(sessionId);
          for (const issue of wakeupRecovery?.issues ?? []) {
            const message = `wakeup delivery ${issue.deliveryKey}: ${issue.code}: ${issue.message}`;
            issues.push(message);
            wakeupIssues.push(message);
          }
        } catch (error) {
          const message = `wakeup delivery reconciliation failed: ${errorMessage(error)}`;
          issues.push(message);
          wakeupIssues.push(message);
        }

        let observedNotices = 0;
        let noticePending = false;
        const noticeIssues: string[] = [];
        if (active.noticeSources.length > 0) {
          try {
            const pass = await runDeliveryPass(active, sessionId);
            observedNotices = pass.observed;
            noticePending = pass.pending;
            if (noticePending) {
              const message =
                pass.retryAt === undefined
                  ? "notice delivery is pending; no automatic retry was scheduled"
                  : "notice delivery is pending; a bounded retry was scheduled";
              issues.push(message);
              noticeIssues.push(message);
            }
          } catch (error) {
            const message = `notice delivery failed: ${errorMessage(error)}`;
            issues.push(message);
            noticeIssues.push(message);
            noticeFailure = message;
          }
        }

        const recoveryStatus = (
          hasRuntime: boolean,
          failed: boolean,
          report: ExecutionRecoveryReport | null,
          unreconciled: number
        ): RecoveryStageStatus => {
          if (!hasRuntime) {
            return unreconciled > 0 ? "blocked" : "skipped";
          }
          if (failed) {
            return "blocked";
          }
          if (report === null) {
            return "partial";
          }
          return report.issues.length > 0 ||
            report.unknown > 0 ||
            report.pendingRefSync > 0 ||
            report.pendingDelivery > 0
            ? "partial"
            : "completed";
        };
        const executionStatus = recoveryStatus(
          hasGameExecutionRuntime,
          gameRecoveryFailed,
          gameRecovery,
          unreconciledGame.length
        );
        const subagentStatus = recoveryStatus(
          hasSubagentRuntime,
          subagentRecoveryFailed,
          subagentRecovery,
          unreconciledResearch.length
        );
        const wakeupStatus: RecoveryStageStatus =
          wakeupRecovery === null ||
          wakeupRecovery.issues.some((issue) => issue.blocking)
            ? "blocked"
            : wakeupRecovery.pending > 0 ||
                wakeupRecovery.failed > 0 ||
                wakeupRecovery.issues.length > 0
              ? "partial"
              : "completed";
        const repairCodes = result.report.repairs.map(
          (repair) => repair.code
        );
        const sessionStatus: RecoveryStageStatus =
          repairCodes.some((code) =>
            BLOCKING_SESSION_REPAIRS.has(code)
          )
            ? "blocked"
            : repairCodes.some((code) =>
                  PARTIAL_SESSION_REPAIRS.has(code)
                )
              ? "partial"
              : "completed";
        if (unreconciledGame.length > 0) {
          executionIssues.push(
            `${unreconciledGame.length} open external execution(s) have no P6 runtime`
          );
        }
        if (unreconciledResearch.length > 0) {
          subagentIssues.push(
            `${unreconciledResearch.length} research execution(s) have no P6 runtime`
          );
        }
        if (subagentArtifactsOwned) {
          subagentIssues.push(
            "runtime-owned in-memory artifact store: cross-process recovery is unavailable"
          );
        }
        if (subagentJournalOwned) {
          subagentIssues.push(
            "runtime-owned in-memory Journal: cross-process recovery is unavailable"
          );
        }
        const reasoningIssues = pendingStoreOwned
          ? [
              "pending mode requests are advisory; the runtime-owned in-memory store is not restored across process restarts",
            ]
          : [];
        const stages: MindRuntimeRecoveryReport["stages"] = [
          {
            name: "lease",
            source: "SessionLeaseStore",
            status: "completed",
            issues: [],
          },
          {
            name: "session",
            source: "SessionManager",
            status: sessionStatus,
            issues: sessionIssues,
          },
          {
            name: "adapter",
            source: "GameExtensionRegistry",
            status:
              ingressFailure === undefined ? "completed" : "blocked",
            issues:
              ingressFailure === undefined ? [] : [ingressFailure],
          },
          {
            name: "execution",
            source: "P6 Execution Journal",
            status: executionStatus,
            issues: executionIssues,
          },
          {
            name: "subagent",
            source: "P8 Subagent Artifact/Journal",
            status: subagentStatus,
            issues: subagentIssues,
          },
          {
            name: "wakeup",
            source: "WakeupDeliveryStore",
            status: wakeupStatus,
            issues: wakeupIssues,
          },
          {
            name: "notice",
            source: "P6 Execution Journal / Notice Bridge",
            status: noticeFailure
              ? "blocked"
              : noticePending
                ? "partial"
                : "completed",
            issues: noticeIssues,
          },
          {
            name: "reasoning",
            source: "ReasoningRequestStore",
            status: "completed",
            issues: reasoningIssues,
          },
        ];
        const ready = stages.every(
          (stage) =>
            stage.status === "completed" ||
            stage.status === "skipped"
        );
        if (ready && (!wasComposed || before.status !== "active")) {
          emitSessionReady(result.session, true);
        }

        return {
          ...result,
          adapter: active.extensions?.getActive() ?? null,
          executionRecovery,
          wakeupRecovery,
          recovery: { stages },
          observedNotices,
          ready,
          issues,
        };
        })
      )
    );

  const startRun = (
    input: StartRunInput
  ): Promise<MindRuntimeRunResult> =>
    withSessionErrors(async () => {
      assertNotShutdown();
      if (runInProgress) {
        throw runBusy(input.sessionId);
      }
      if (lifecycleLock) {
        throw sessionChanging(input.sessionId);
      }
      // A turn-scoped reasoning request is restored when this Run ends. It is
      // declared outside the setup block so the Run cleanup can see it.
      let turnScopedModeRestore: ReasoningMode | undefined;
      const composition = requireComposition(input.sessionId);
      runInProgress = true;
      const completion = new Promise<void>((resolve) => {
        resolveRunCompletion = resolve;
      });
      runCompletion = completion;

      let turn: MindTurn | undefined;
      let run: MindRun | undefined;
      let controller: AbortController | undefined;
      const onAbort = (): void => {
        controller?.abort(input.signal?.reason);
      };

      try {
        const session = await sessions.get(input.sessionId);
        if (session === null) {
          throw sessionNotFound(input.sessionId);
        }
        if (session.status !== "active") {
          throw sessionNotActive(input.sessionId);
        }

        await reconcilePendingCommits(composition, input.sessionId);
        const runs = await sessions.listRuns(input.sessionId);
        let consecutiveRunFailures = 0;
        for (let index = runs.length - 1; index >= 0; index -= 1) {
          const candidate = runs[index];
          if (
            candidate.status !== "failed" ||
            candidate.reasoningMode === "deliberate"
          ) {
            break;
          }
          consecutiveRunFailures += 1;
        }
        let consecutiveDeliberateFailures = 0;
        for (let index = runs.length - 1; index >= 0; index -= 1) {
          const candidate = runs[index];
          if (
            candidate.reasoningMode !== "deliberate" ||
            candidate.status !== "failed"
          ) {
            break;
          }
          consecutiveDeliberateFailures += 1;
        }
        const latestRun = runs[runs.length - 1];
        const phaseCompleted =
          latestRun !== undefined &&
          latestRun.reasoningMode === "deliberate" &&
          latestRun.status === "completed";

        // Count consecutive failed skill executions since the last settled
        // deliberate Run (completed or failed) or successful skill execution so
        // DefaultModePolicy can escalate fast -> deliberate on repeated
        // operational failures without re-escalating on pre-deliberate failures
        // after a deliberate Run completes or de-escalates on failure.
        let lastDeliberateRun:
          | { readonly id: string; readonly finishedAt: number | undefined }
          | undefined;
        for (let index = runs.length - 1; index >= 0; index -= 1) {
          const candidate = runs[index];
          if (
            candidate.reasoningMode === "deliberate" &&
            (candidate.status === "completed" || candidate.status === "failed")
          ) {
            lastDeliberateRun = {
              id: candidate.id,
              finishedAt: candidate.finishedAt,
            };
            break;
          }
        }
        const transcript = await sessions.getTranscript(input.sessionId);
        const seenFailedExecIds = new Set<string>();
        let consecutiveExecutionFailures = 0;
        const scanStart = Math.max(0, transcript.length - 60);
        for (let index = transcript.length - 1; index >= scanStart; index -= 1) {
          const message = transcript[index];
          if (lastDeliberateRun !== undefined) {
            if (message.metadata?.runId === lastDeliberateRun.id) {
              break;
            }
            if (
              lastDeliberateRun.finishedAt !== undefined &&
              message.createdAt <= lastDeliberateRun.finishedAt
            ) {
              break;
            }
          }
          if (message.role === "tool") {
            const toolName = message.metadata?.toolName;
            if (
              toolName !== "skill__execute" &&
              toolName !== "skill__sequence"
            ) {
              continue;
            }
            const rawMeta = message.metadata as Record<string, unknown> | undefined;
            const execStatus =
              typeof rawMeta?.executionStatus === "string"
                ? rawMeta.executionStatus
                : undefined;
            const toolStatus = message.metadata?.toolResultStatus;
            const execId = message.metadata?.externalExecutionId;
            if (
              execStatus === "completed" ||
              (execStatus === undefined && toolStatus === "completed")
            ) {
              if (
                typeof execId === "string" &&
                execId.length > 0 &&
                options.reasoning?.isReadOnlyExecution?.(execId) === true
              ) {
                continue;
              }
              break;
            }
            if (
              (execStatus === "failed" || toolStatus === "failed") &&
              typeof execId === "string" &&
              execId.length > 0 &&
              !seenFailedExecIds.has(execId)
            ) {
              seenFailedExecIds.add(execId);
              consecutiveExecutionFailures += 1;
            }
            continue;
          }
          if (
            message.role === "user" &&
            message.metadata?.kind === "runtime_notice" &&
            typeof message.content === "string"
          ) {
            if (/\btype:\s*execution_completed\b/.test(message.content)) {
              const execMatch = /Execution\s+(\S+)/.exec(message.content);
              const execId = execMatch?.[1];
              if (
                execId !== undefined &&
                options.reasoning?.isReadOnlyExecution?.(execId) === true
              ) {
                continue;
              }
              break;
            }
            if (/\btype:\s*execution_failed\b/.test(message.content)) {
              const execMatch = /Execution\s+(\S+)/.exec(message.content);
              const execId = execMatch?.[1];
              if (execId !== undefined) {
                if (seenFailedExecIds.has(execId)) continue;
                seenFailedExecIds.add(execId);
              }
              consecutiveExecutionFailures += 1;
            }
          }
        }
        if (
          input.trigger.type === "execution_failed" &&
          !seenFailedExecIds.has(input.trigger.externalExecutionId)
        ) {
          consecutiveExecutionFailures += 1;
        }
        const recentFailures = Math.max(
          consecutiveRunFailures,
          consecutiveExecutionFailures
        );

        const existingTurn = input.wakeup?.existingTurn;
        const suggestedMode = input.wakeup?.suggestedMode;
        const suggestionReason = input.wakeup?.suggestionReason;
        const eventRetrievalPlan = input.wakeup?.retrievalPlan;

        let mode = await modes.getMode(input.sessionId);
        const pending = await modes.peekPendingRequest(input.sessionId);
        const manualOverride = manualModeOverrides.delete(input.sessionId);
        const allowAutomaticMode = pending === null && !manualOverride;
        let modeDecisionSource: MindRun["modeDecisionSource"] =
          manualOverride ? "manual" : undefined;
        if (pending !== null) {
          const decision = await modes.evaluate({
            currentMode: mode,
            trigger: input.trigger,
            recentFailures,
            suggestedMode: pending.mode,
            suggestionSource: pending.source,
            suggestionReason: pending.reason,
          });
          if (decision.changed) {
            const previousMode = mode;
            await modes.switchMode(
              input.sessionId,
              decision.mode,
              decision.reason,
              {
                source: decision.source,
                requestId: pending.id,
              }
            );
            if (pending.scope !== "session") {
              turnScopedModeRestore = previousMode;
            }
            mode = decision.mode;
            modeDecisionSource = decision.source;
          } else if (
            pending.scope === "session" &&
            decision.mode === pending.mode &&
            (decision.source === "agent_request" ||
              decision.source === "runtime")
          ) {
            // A session request can explicitly retain an automatically selected mode.
            modeDecisionSource = decision.source;
          }
          // Only the successfully consumed request id is acknowledged. A
          // newer overwriting request stays pending for a future Run.
          await modes.acknowledgePendingRequest(
            input.sessionId,
            pending.id
          );
        }

        const defaultMode = options.reasoning?.modeDefaults?.(input.trigger);
        if (
          defaultMode !== undefined &&
          allowAutomaticMode &&
          suggestedMode === undefined
        ) {
          const defaultSource = defaultMode.source ?? "runtime";
          const decision = await modes.evaluate({
            currentMode: mode,
            trigger: input.trigger,
            recentFailures,
            ...(phaseCompleted ? { progressStatus: "completed" as const } : {}),
            suggestedMode: defaultMode.mode,
            suggestionSource: defaultSource,
            ...(defaultMode.reason === undefined
              ? {}
              : { suggestionReason: defaultMode.reason }),
          });
          if (decision.changed) {
            await modes.switchMode(
              input.sessionId,
              decision.mode,
              decision.reason,
              { source: decision.source }
            );
            mode = decision.mode;
            modeDecisionSource = decision.source;
          }
        }

        if (suggestedMode !== undefined && allowAutomaticMode) {
          const decision = await modes.evaluate({
            currentMode: mode,
            trigger: input.trigger,
            recentFailures,
            ...(phaseCompleted ? { progressStatus: "completed" as const } : {}),
            suggestedMode,
            suggestionSource: "event",
            ...(suggestionReason === undefined
              ? {}
              : { suggestionReason }),
          });
          if (decision.changed) {
            await modes.switchMode(
              input.sessionId,
              decision.mode,
              decision.reason,
              { source: decision.source }
            );
            mode = decision.mode;
            modeDecisionSource = decision.source;
          }
        }

        let deescalatedFromFailedDeliberate = false;
        if (
          mode === "deliberate" &&
          consecutiveDeliberateFailures > 0 &&
          allowAutomaticMode &&
          defaultMode?.mode !== "deliberate"
        ) {
          // A failed deliberate Run (e.g. timeout or output truncation) must
          // not trap the session in deliberate mode forever; return to fast
          // unless an explicit pending or manual mode override requested it.
          const decision = await modes.evaluate({
            currentMode: mode,
            trigger: input.trigger,
            suggestedMode: "fast",
            suggestionSource: "runtime",
            suggestionReason:
              "deliberate run failed; de-escalating to fast mode",
          });
          if (decision.changed) {
            await modes.switchMode(
              input.sessionId,
              decision.mode,
              decision.reason,
              { source: decision.source }
            );
            mode = decision.mode;
            modeDecisionSource = decision.source;
            deescalatedFromFailedDeliberate = true;
          }
        }

        const considerFailureEscalation =
          allowAutomaticMode &&
          mode === "fast" &&
          recentFailures > 0 &&
          !deescalatedFromFailedDeliberate &&
          defaultMode?.suppressFailureEscalation !== true &&
          defaultMode?.source !== "agent";
        let completedAutomaticPhase = false;
        if (
          allowAutomaticMode &&
          mode === "deliberate" &&
          phaseCompleted &&
          defaultMode === undefined &&
          suggestedMode === undefined
        ) {
          // Runs that continued the same mode may omit its decision source.
          for (let index = runs.length - 1; index >= 0; index -= 1) {
            const previous = runs[index];
            if (previous.reasoningMode !== "deliberate") break;
            if (previous.modeDecisionSource !== undefined) {
              completedAutomaticPhase =
                previous.modeDecisionSource === "policy" ||
                previous.modeDecisionSource === "event_suggestion";
              break;
            }
          }
        }
        if (considerFailureEscalation || completedAutomaticPhase) {
          const policyDecision = await modes.evaluate({
            currentMode: mode,
            trigger: input.trigger,
            recentFailures,
            ...(completedAutomaticPhase
              ? { progressStatus: "completed" as const }
              : {}),
          });
          if (policyDecision.changed) {
            await modes.switchMode(
              input.sessionId,
              policyDecision.mode,
              policyDecision.reason,
              { source: policyDecision.source }
            );
            mode = policyDecision.mode;
            modeDecisionSource = policyDecision.source;
          }
        }

        const baseProfile = modes.getProfileFor(mode);
        const runProfileOverride = options.reasoning?.resolveRunProfile?.({
          trigger: input.trigger,
          mode,
          profile: baseProfile,
        });
        const profile =
          runProfileOverride === undefined
            ? baseProfile
            : validateReasoningProfile(runProfileOverride, mode);
        const budget = toAgentRunBudget(profile);
        const retrievalPlan = mergeRetrievalPlans(
          profile.retrievalPlan,
          eventRetrievalPlan
        );
        // Align package admission with P3's fixed-token budget for this Run.
        let disclosureRunLimits:
          | ToolDisclosureRunLimits
          | undefined;
        if (composition.disclosure !== undefined) {
          const focus = input.focus ?? {};
          disclosureRunLimits = {
            ...(profile.context.maxToolDefinitions === undefined
              ? {}
              : { maxVisibleTools: profile.context.maxToolDefinitions }),
            fixedTokens: {
              maxInputTokens: profile.context.budget.maxInputTokens,
              systemPrompt: pinnedPrompts.systemPrompt({
                profile: profile.context,
                focus,
              }),
              baseRuntimeInstructions:
                pinnedPrompts.runtimeInstructions({
                  profile: profile.context,
                  focus,
                }),
            },
          };
        }
        // P3 has no separate static-fact signal kind; adapter-declared context
        // is delivered as a bounded observation sourced from the adapter.
        const initialSignal: ContextSignal | undefined =
          composition.adapterInitialContext === undefined
            ? undefined
            : {
                id: `adapter:${
                  composition.session.gameAdapterId ?? "configured"
                }:initial_context`,
                kind: "observation",
                summary: formatInitialContext(
                  composition.adapterInitialContext
                ),
                source:
                  composition.session.gameAdapterId ?? "adapter",
                createdAt:
                  composition.adapterInitialContextAt ??
                  composition.session.createdAt,
              };
        // Dynamic observations are read from already-completed in-memory
        // facts before each Model Call within manual, Driver, and P5 wakeup
        // Runs so mid-Run actions (such as turning or moving) reflect fresh
        // observations and expired clues stop replaying. A failing source is
        // reported and skipped; it never blocks the Run.
        const reportObservationError = (
          error: unknown,
          sessionId: string
        ): void => {
          try {
            options.events?.onError?.(error, {
              kind: "run_observations",
              sessionId,
            });
          } catch {
            // Diagnostics must not change the Run outcome.
          }
        };
        const observationSource = options.runObservations;
        const baseSignals: ContextSignal[] = [
          ...(initialSignal === undefined ? [] : [initialSignal]),
          ...input.signals,
        ];
        const readObservedSignals = (
          sessionId: string
        ): readonly ContextSignal[] => {
          if (observationSource === undefined) {
            return [];
          }
          try {
            return observationSource
              .read({ sessionId, reasoningMode: mode })
              .flatMap((value, index) => {
                try {
                  return [
                    parseContextSignal(value, `runObservations[${index}]`),
                  ];
                } catch (error) {
                  reportObservationError(error, sessionId);
                  return [];
                }
              });
          } catch (error) {
            reportObservationError(error, sessionId);
            return [];
          }
        };
        let latestWorkspaceRuntimeFacts: WorkspaceRuntimeFacts | undefined;
        if (composition.workspace !== undefined) {
          composition.workspace.currentFacts = (call) =>
            call.sessionId === input.sessionId && call.runId === run?.id ? latestWorkspaceRuntimeFacts : undefined;
        }
        const requestBuilder = createContextAgentRequestBuilder({
          engine: composition.engine,
          model: profile.model,
          profile: profile.context,
          trigger: input.trigger,
          focus: async () => {
            const base = input.focus ?? {};
            if (composition.workspace === undefined) {
              return base;
            }
            const active = await composition.workspace.store.getActive(
              input.sessionId
            );
            const parentProject = active === null
              ? await resolveOpenProject(composition.workspace.store, input.sessionId)
              : await resolveParentProject(composition.workspace.store, input.sessionId, active);
            const suspendedStages = await resolveSuspendedStages(
              composition.workspace.store,
              input.sessionId,
              active?.workspaceId
            );
            let extraFacts: Partial<WorkspaceRuntimeFacts> | undefined;
            if (composition.workspace.readRuntimeFacts !== undefined) {
              try {
                extraFacts = composition.workspace.readRuntimeFacts(
                  input.sessionId
                );
              } catch (error) {
                reportObservationError(error, input.sessionId);
              }
            }
            const agenda = resolvedContextState?.agenda;
            if (agenda) {
              extraFacts = { maxOpenAgendas: agenda.limits.maxOpenItems, ...extraFacts };
            }
            if (agenda && extraFacts?.openAgendas === undefined) {
              try {
                const openAgendas = await agenda.store.listOpen(6);
                extraFacts = {
                  ...extraFacts, openAgendas,
                  ...(openAgendas.length === 6 ? { openAgendaCount: (await agenda.store.list({ status: "open" })).length } : {}),
                };
              } catch (error) {
                reportObservationError(error, input.sessionId);
              }
            }
            const mergedRuntimeFacts: WorkspaceRuntimeFacts | undefined =
              latestWorkspaceRuntimeFacts === undefined &&
              parentProject === undefined &&
              suspendedStages.length === 0 &&
              extraFacts === undefined
                ? { reasoningMode: mode, now: clock() }
                : {
                    reasoningMode: mode,
                    now: clock(),
                    ...extraFacts,
                    ...latestWorkspaceRuntimeFacts,
                    ...(parentProject === undefined ? {} : { parentProject }),
                    ...(suspendedStages.length === 0
                      ? {}
                      : {
                          suspendedStages,
                          ...(composition.workspace.limits.maxSuspendedStages === undefined
                            ? {}
                            : {
                                maxSuspendedStages:
                                  composition.workspace.limits.maxSuspendedStages,
                              }),
                        }),
                  };
            latestWorkspaceRuntimeFacts = mergedRuntimeFacts;
            if (active === null) {
              return mergeNoActiveWorkspaceFocus(base, composition.workspace.limits, mergedRuntimeFacts);
            }
            return mergeWorkingContextFocus(
              base,
              active,
              composition.workspace.limits,
              mergedRuntimeFacts
            );
          },
          signals: async (resolution) => {
            latestWorkspaceRuntimeFacts = undefined;
            const mergedSignals: ContextSignal[] = [...baseSignals];
            const presentSignalIds = new Set(
              mergedSignals.map((signal) => signal.id)
            );
            for (const signal of readObservedSignals(resolution.sessionId)) {
              // One piece of evidence must not appear twice in the same request.
              if (presentSignalIds.has(signal.id)) continue;
              presentSignalIds.add(signal.id);
              mergedSignals.push(signal);
            }
            const now = clock();
            // Peeking keeps urgent events available for delivery after the Run.
            try {
              const pendingUrgent = await events.peekPending(
                resolution.sessionId,
                8
              );
              for (const event of pendingUrgent) {
                if (event.urgency !== "high" && event.urgency !== "critical") {
                  continue;
                }
                const signalId = `pending_event:${event.id}`;
                if (presentSignalIds.has(signalId)) continue;
                presentSignalIds.add(signalId);
                const countSuffix =
                  event.coalesceCount !== undefined && event.coalesceCount > 1
                    ? ` (${event.coalesceCount}x)`
                    : "";
                const ageSeconds = Math.floor((now - event.createdAt) / 1000);
                const age = ageSeconds >= 5 ? ` (${ageSeconds}s ago)` : "";
                const label = ageSeconds >= 15
                  ? `deferred ${event.urgency} event${age}`
                  : `live ${event.urgency} event during active run${age}`;
                mergedSignals.push({
                  id: signalId,
                  kind: "event",
                  source: event.source,
                  summary: `[${label}] ${event.type}: ${event.summary}${countSuffix}`,
                  createdAt: event.createdAt,
                });
              }
            } catch (error) {
              reportObservationError(error, resolution.sessionId);
            }
            const usage = composition.skillUsage.signal(
              resolution.sessionId,
              now,
              composition.toolHandles
            );
            const activeHandles = activeSkillHandlesSignal(
              composition.toolHandles,
              now,
              composition.skillUsage
                .snapshot(resolution.sessionId)
                .map((entry) => entry.ref)
            );
            const snapshotOptions = options.stateSnapshot;
            const snapshotResult = await readStateSnapshotWithFacts({
              service: composition.extensions ?? undefined,
              executions: async () => {
                const refs = await options.storage.read(async (stores) =>
                  stores.sessions.listExecutions(resolution.sessionId)
                );
                if (
                  composition.noticeSources.length === 0 ||
                  !refs.some((ref) => ref.status === "running")
                ) {
                  return refs;
                }
                return Promise.all(
                  refs.map(async (ref) => {
                    if (ref.status !== "running") {
                      return ref;
                    }
                    for (const source of composition.noticeSources) {
                      const record = await source.journal.get(
                        ref.externalExecutionId
                      );
                      if (record !== null) {
                        return record.knowledge === "unknown" &&
                          !isExecutionClosed(record)
                          ? {
                              ...ref,
                              status: "unknown" as const,
                              updatedAt: Math.max(
                                ref.updatedAt,
                                record.updatedAt
                              ),
                            }
                          : ref;
                      }
                    }
                    return ref;
                  })
                );
              },
              now,
              ...(snapshotOptions?.declaration === undefined
                ? {}
                : { declaration: snapshotOptions.declaration }),
              ...(snapshotOptions?.online === undefined
                ? {}
                : { online: snapshotOptions.online }),
              ...(resolution.signal === undefined
                ? {}
                : { signal: resolution.signal }),
            });
            latestWorkspaceRuntimeFacts = snapshotResult.runtimeFacts;
            const { signal: snapshot, inventorySignal } = snapshotResult;
            return [
              ...mergedSignals,
              ...(usage === undefined ? [] : [usage]),
              ...(activeHandles === undefined ? [] : [activeHandles]),
              ...(inventorySignal === undefined ? [] : [inventorySignal]),
              ...(snapshot === undefined ? [] : [snapshot]),
            ];
          },
          ...(profile.reasoning === undefined
            ? {}
            : { reasoning: profile.reasoning }),
          ...(profile.thinkingGuidance === undefined
            ? {}
            : { thinkingGuidance: profile.thinkingGuidance }),
          ...(retrievalPlan === undefined
            ? {}
            : { retrievalPlan }),
          ...(composition.projection === undefined ||
          composition.artifacts === undefined
            ? {}
            : {
                projection: ({ turnId }) =>
                  buildProjectionPlan(
                    {
                      sessions,
                      artifactAccess: composition.artifacts!.access,
                      ...(composition.workspace === undefined
                        ? {}
                        : { workspace: composition.workspace.store }),
                      options: {
                        minProjectedChars:
                          composition.projection!.minProjectedChars,
                        maxEntries: composition.projection!.maxEntries,
                        ...(composition.projectionDecisions === undefined
                          ? {}
                          : {
                              decisions: composition.projectionDecisions,
                            }),
                        ...(composition.projection!.boundaryMinProjectedChars ===
                          undefined ||
                        composition.projectionBoundaries === undefined
                          ? {}
                          : {
                              boundary: {
                                minProjectedChars:
                                  composition.projection!
                                    .boundaryMinProjectedChars,
                                ...(composition.projection!
                                  .boundaryKeepRecentMessages === undefined
                                  ? {}
                                  : {
                                      keepRecentMessages:
                                        composition.projection!
                                          .boundaryKeepRecentMessages,
                                    }),
                                tracker: composition.projectionBoundaries,
                              },
                            }),
                      },
                      window: {
                        maxHistoryMessages:
                          profile.context.maxHistoryMessages,
                        ...(profile.context.historyRetainMessages === undefined
                          ? {}
                          : {
                              historyRetainMessages:
                                profile.context.historyRetainMessages,
                            }),
                        requireUserMessage:
                          input.trigger.type === "user_input",
                        currentTurnId: turnId,
                      },
                    },
                    input.sessionId
                  ),
              }),
          generateModelCallId: () => generateId("mcall"),
        });

        if (shuttingDown) {
          throw new MindRuntimeError(
            "runtime_shutdown",
            "mind runtime was shut down before the Run started"
          );
        }

        try {
          turn =
            existingTurn ??
            (await sessions.createTurn(
              input.sessionId,
              input.trigger
            ));
          // A resumed delivery may reference a Turn left "running" by a crash
          // between the status update and Run creation.
          if (turn.status !== "running") {
            await sessions.updateTurnStatus(
              input.sessionId,
              turn.id,
              "running"
            );
          }
          run = await sessions.createRun(
            input.sessionId,
            turn.id,
            mode,
            modeDecisionSource
          );
          if (input.trigger.type === "user_input") {
            await sessions.appendMessages(input.sessionId, [
              {
                id: generateId("msg"),
                role: "user",
                content: input.trigger.content,
                createdAt: clock(),
                metadata: {
                  sessionId: input.sessionId,
                  turnId: turn.id,
                  runId: run.id,
                  source: "user",
                },
              },
            ]);
          }
          composition.disclosure?.beginRun({
            sessionId: input.sessionId,
            runId: run.id,
            ...(disclosureRunLimits === undefined
              ? {}
              : { limits: disclosureRunLimits }),
          });
        } catch (error) {
          await persistFailure(
            input.sessionId,
            failureFromError(error),
            run,
            turn
          );
          throw error;
        }

        // The setup catch rethrows, so both records are assigned here.
        const activeTurn = turn!;
        const activeRunRecord = run!;

        composition.requestBuilder = requestBuilder;
        controller = new AbortController();
        if (input.signal?.aborted === true) {
          controller.abort(input.signal.reason);
        } else {
          input.signal?.addEventListener("abort", onAbort, {
            once: true,
          });
        }
        const preemptController = new AbortController();
        activeRun = {
          sessionId: input.sessionId,
          turnId: activeTurn.id,
          runId: activeRunRecord.id,
          trigger: activeTurn.trigger,
          startedAt: clock(),
          controller,
          preemptController,
          triggerUrgent: isUrgentRunTrigger(activeTurn.trigger),
          triggerGameUrgency: gameEventTriggerUrgency(activeTurn.trigger),
          triggerGameEventType:
            activeTurn.trigger.type === "game_event"
              ? activeTurn.trigger.event
              : undefined,
        };
        if (shuttingDown) {
          controller.abort("runtime shutdown");
        }

        let result: AgentRunResult;
        try {
          // Acceptance is signalled only after activeRun is installed, so an
          // interrupt that follows the wakeup result can resolve the handle.
          await input.onRunAccepted?.({
            turnId: activeTurn.id,
            runId: activeRunRecord.id,
          });
          result = await loop.run(
            {
              sessionId: input.sessionId,
              turnId: activeTurn.id,
              runId: activeRunRecord.id,
              reasoningMode: mode,
              budget,
              preemptSignal: preemptController.signal,
            },
            controller.signal
          );
        } catch (error) {
          await persistFailure(
            input.sessionId,
            failureFromError(error),
            activeRunRecord,
            activeTurn
          );
          throw error;
        }

        const turnStatus = mapTurnStatus(result);
        await sessions.updateTurnStatus(
          input.sessionId,
          activeTurn.id,
          turnStatus,
          turnStatus === "failed"
            ? result.failure ?? {
                code: result.endReason,
                message: result.endReason,
              }
            : undefined
        );
        return { ...result, turnId: activeTurn.id };
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
        activeRun = null;
        if (
          turnScopedModeRestore !== undefined &&
          active?.session.id === input.sessionId
        ) {
          try {
            await modes.switchMode(
              input.sessionId,
              turnScopedModeRestore,
              "turn-scoped reasoning mode expired",
              { source: "runtime" }
            );
          } catch (error) {
            options.events?.onError?.(error, {
              kind: "reasoning_mode_restore",
              sessionId: input.sessionId,
            });
          }
        }
        if (run !== undefined) {
          composition.disclosure?.endRun(run.id);
        }
        composition.requestBuilder = null;
        if (composition.workspace !== undefined) delete composition.workspace.currentFacts;
        runInProgress = false;
        resolveRunCompletion?.();
        resolveRunCompletion = null;
        runCompletion = null;
        if (
          !shuttingDown &&
          !lifecycleLock &&
          active?.session.id === input.sessionId
        ) {
          scheduleNoticeDelivery(composition, input.sessionId);
        }
      }
    });

  startRunRef = startRun;

  const run = async (
    input: MindRuntimeRunInput
  ): Promise<MindRuntimeRunResult> => {
    assertNotShutdown();
    await awaitDeliveryTail();
    const validated = validateRunInput(input);
    const sessionId = validated.sessionId ?? active?.session.id;
    if (sessionId === undefined) {
      throw new MindRuntimeError(
        "session_not_active",
        "no Session is active in this runtime"
      );
    }
    return startRun({
      sessionId,
      trigger: validated.trigger,
      focus: validated.focus,
      signals: validated.signals,
      ...(validated.signal === undefined
        ? {}
        : { signal: validated.signal }),
      ...(validated.onAccepted === undefined
        ? {}
        : {
            onRunAccepted: async (accepted) => {
              await validated.onAccepted?.(accepted);
            },
          }),
    });
  };

  const publishEvent = async (
    input: PublishMindEventInput
  ): Promise<EventProcessResult> => {
    assertNotShutdown();
    if (!isRecord(input)) {
      throw invalidRuntimeInput(
        "event input must be an object"
      );
    }
    const event = "event" in input ? input.event : undefined;
    const signal = "signal" in input ? input.signal : undefined;
    if ((event === undefined) === (signal === undefined)) {
      throw invalidRuntimeInput(
        "event input must contain exactly one of event or signal"
      );
    }
    const sessionId = event?.sessionId ?? signal?.sessionId;
    if (sessionId === undefined) {
      throw invalidRuntimeInput(
        "event input must identify a Session"
      );
    }
    requireComposition(sessionId);
    if (event !== undefined) {
      const published = await events.publish(event);
      if (published.accepted) {
        maybePreemptNonUrgentRun(sessionId, event.urgency);
      }
    } else if (signal !== undefined) {
      const published = await events.publishSignal(signal);
      if (published.accepted) {
        maybePreemptNonUrgentRun(sessionId, signal.urgency);
      }
    }
    return processSessionEvents(sessionId);
  };

  const processPendingEvents = (
    rawSessionId: SessionId
  ): Promise<EventProcessResult> =>
    withSessionErrors(() =>
      serialize(async () => {
        assertNotShutdown();
        await awaitDeliveryTail();
        const sessionId = assertSessionId(rawSessionId);
        if (runInProgress) {
          throw runBusy(sessionId);
        }
        if (lifecycleLock) {
          throw sessionChanging(sessionId);
        }
        requireComposition(sessionId);
        return processSessionEvents(sessionId);
      })
    );

  const getPendingEventCount = (
    rawSessionId: SessionId
  ): Promise<number> =>
    withSessionErrors(async () => {
      const sessionId = assertSessionId(rawSessionId);
      const session = await sessions.get(sessionId);
      if (session === null) {
        throw sessionNotFound(sessionId);
      }
      return events.pendingCount(sessionId);
    });

  const hasUrgentPendingEvents = (
    rawSessionId: SessionId
  ): Promise<boolean> =>
    withSessionErrors(async () => {
      const sessionId = assertSessionId(rawSessionId);
      const session = await sessions.get(sessionId);
      if (session === null) {
        throw sessionNotFound(sessionId);
      }
      const count = await events.pendingCount(sessionId);
      if (count <= 0) {
        return false;
      }
      const pending = await events.peekPending(sessionId, count);
      return pending.some(
        (event) => event.urgency === "high" || event.urgency === "critical"
      );
    });

  const interruptRun = (
    rawSessionId: SessionId,
    rawRunId: RunId,
    reason: string
  ): Promise<void> =>
    withSessionErrors(async () => {
      assertNotShutdown();
      const sessionId = assertSessionId(rawSessionId);
      if (!isNonEmptyString(rawRunId)) {
        throw invalidRuntimeInput("runId must be a non-empty string");
      }
      if (!isNonEmptyString(reason)) {
        throw invalidRuntimeInput(
          "interrupt reason must be a non-empty string"
        );
      }
      await interruptPort.interrupt(sessionId, rawRunId, reason);
    });

  const setNextRunMode = (
    rawSessionId: SessionId,
    mode: ReasoningMode,
    reason = "operator selected the next run mode"
  ): Promise<void> =>
    withSessionErrors(async () => {
      assertNotShutdown();
      const sessionId = assertSessionId(rawSessionId);
      if (mode !== "fast" && mode !== "deliberate") {
        throw invalidRuntimeInput("mode must be fast or deliberate");
      }
      if (!isNonEmptyString(reason)) {
        throw invalidRuntimeInput(
          "mode reason must be a non-empty string"
        );
      }
      const session = await sessions.get(sessionId);
      if (session === null) {
        throw sessionNotFound(sessionId);
      }
      // An operator choice is explicit. Switch first, then consume any pending
      // advisory request so it cannot override the next Run.
      await modes.switchMode(sessionId, mode, reason, {
        source: "manual",
        clearPendingRequest: true,
      });
      manualModeOverrides.add(sessionId);
    });

  const deliverPendingNotices = (
    rawSessionId: SessionId
  ): Promise<number> =>
    withSessionErrors(() =>
      serialize(async () => {
        assertNotShutdown();
        await awaitDeliveryTail();
        const sessionId = assertSessionId(rawSessionId);
        if (runInProgress) {
          throw runBusy(sessionId);
        }
        if (lifecycleLock) {
          throw sessionChanging(sessionId);
        }
        const composition = requireComposition(sessionId);
        const pass = await runDeliveryPass(
          composition,
          sessionId
        );
        return pass.observed;
      })
    );

  const getSessionStatus = (
    rawSessionId: SessionId
  ): Promise<MindRuntimeSessionStatus> =>
    withSessionErrors(async () => {
      // Read-only inspection remains available after shutdown so an owner can
      // still observe preserved Session state.
      const sessionId = assertSessionId(rawSessionId);
      const session = await sessions.get(sessionId);
      if (session === null) {
        throw sessionNotFound(sessionId);
      }
      const openRefs = await sessions.listOpenExecutionRefs(sessionId);
      const composed = active?.session.id === sessionId;
      const composition = composed ? active : null;
      const openExecutionIds = openRefs.map((ref) => ref.externalExecutionId);
      const runningExecutionIds: string[] = [];
      for (const id of openExecutionIds) {
        let isUnknown = false;
        if (composition !== null) {
          for (const source of composition.noticeSources) {
            const rec = await source.journal.get(id).catch(() => null);
            if (rec !== null) {
              isUnknown = rec.knowledge === "unknown";
              break;
            }
          }
        }
        if (!isUnknown) {
          runningExecutionIds.push(id);
        }
      }
      return {
        sessionId,
        worldSessionId: session.worldSessionId,
        ...(session.gameAdapterId === undefined
          ? {}
          : { adapterId: session.gameAdapterId }),
        sessionStatus: session.status,
        runtimeState: composed
          ? session.status
          : session.status === "active"
            ? "not_loaded"
            : session.status,
        ...(session.currentReasoningMode === undefined
          ? {}
          : { currentReasoningMode: session.currentReasoningMode }),
        ...(composed && activeRun !== null
          ? {
              activeRun: {
                turnId: activeRun.turnId,
                runId: activeRun.runId,
              },
            }
          : {}),
        openExecutionIds,
        runningExecutionIds,
        adapterView: composition?.extensions?.getActive() ?? null,
        ...(composition?.adapterInitialContext === undefined
          ? {}
          : {
              adapterInitialContext:
                composition.adapterInitialContext,
            }),
      };
    });

  const suspendSession = (rawSessionId: SessionId): Promise<void> =>
    withSessionErrors(() =>
      serialize(() =>
        withLifecycleLock(async () => {
        assertNotShutdown();
        await awaitDeliveryTail();
        const sessionId = assertSessionId(rawSessionId);

        const session = await sessions.get(sessionId);
        if (session === null) {
          throw sessionNotFound(sessionId);
        }
        if (session.status !== "active") {
          return;
        }
        const composition = active;
        if (
          composition === null ||
          composition.session.id !== sessionId
        ) {
          throw sessionNotActive(sessionId);
        }
        if (runInProgress) {
          throw runBusy(sessionId);
        }
        await sessions.suspend(sessionId);
        const updated = await sessions.get(sessionId);
        if (updated !== null) {
          composition.session = updated;
        }
        clearDeliveryTimer(sessionId);
        await stopIngresses(composition);
        })
      )
    );

  const closeSession = (rawSessionId: SessionId): Promise<void> =>
    withSessionErrors(() =>
      serialize(() =>
        withLifecycleLock(async () => {
        assertNotShutdown();
        await awaitDeliveryTail();
        const sessionId = assertSessionId(rawSessionId);
        manualModeOverrides.delete(sessionId);

        const session = await sessions.get(sessionId);
        if (session === null) {
          throw sessionNotFound(sessionId);
        }
        if (session.status === "closed") {
          if (active?.session.id === sessionId) {
            const stale = active;
            active = null;
            let releaseError: unknown;
            try {
              await releaseComposition(stale, sessionId, true);
            } catch (error) {
              releaseError = error;
            }
            try {
              await releaseLease(sessionId);
            } catch (error) {
              releaseError ??= error;
            }
            if (releaseError !== undefined) {
              throw releaseError;
            }
          } else {
            await releaseLease(sessionId);
          }
          return;
        }
        if (active?.session.id !== sessionId) {
          throw sessionNotActive(sessionId);
        }
        if (runInProgress) {
          throw runBusy(sessionId);
        }
        const composition = requireComposition(sessionId);
        const assertCloseGuards = async (
          ignoreClosingWakeups: boolean
        ): Promise<void> => {
          for (const guard of composition.closeGuards) {
            const inspection = await guard.inspect(
              sessionId,
              ignoreClosingWakeups ? { ignoreClosingWakeups: true } : undefined
            );
            if (!inspection.canClose) {
              const details = [
                ...inspection.activeExecutionIds.map(
                  (id) => `execution ${id}`
                ),
                ...inspection.issues,
              ].join(", ");
              throw new MindRuntimeError(
                "session_busy",
                `session ${sessionId} has unresolved external execution state${
                  details.length === 0 ? "" : `: ${details}`
                }`
              );
            }
          }
        };
        // Read-only preflight: verify no active/unconfirmed execution, pending
        // Ref sync, pending_observation notice, or open execution ref will
        // block close BEFORE settling terminal pending_wakeup notices.
        await assertCloseGuards(true);
        const openRefs = await sessions.listOpenExecutionRefs(
          sessionId
        );
        if (openRefs.length > 0) {
          throw new MindRuntimeError(
            "session_busy",
            `session ${sessionId} still has open external execution refs: ${openRefs
              .map((ref) => ref.externalExecutionId)
              .join(", ")}`
          );
        }
        // Only now that closing is permitted, settle terminal notices whose
        // observations are already persisted and only awaited a wakeup that
        // cannot fire once the Session closes, then verify strictly.
        for (const source of composition.noticeSources) {
          await settleClosingWakeups(
            { journal: source.journal, clock },
            sessionId
          );
        }
        await assertCloseGuards(false);
        await sessions.close(sessionId);
        active = null;
        let releaseError: unknown;
        try {
          await releaseComposition(composition, sessionId, true);
        } catch (error) {
          releaseError = error;
        }
        try {
          await releaseLease(sessionId);
        } catch (error) {
          releaseError ??= error;
        }
        if (releaseError !== undefined) {
          throw releaseError;
        }
        })
      )
    );

  const validateShutdownOptions = (
    options: ShutdownOptions | undefined
  ): ShutdownOptions => {
    if (options === undefined) {
      return {};
    }
    if (!isRecord(options)) {
      throw invalidRuntimeInput("shutdown options must be an object");
    }
    if (
      options.deadlineAt !== undefined &&
      (typeof options.deadlineAt !== "number" ||
        !Number.isFinite(options.deadlineAt))
    ) {
      throw invalidRuntimeInput(
        "shutdown.deadlineAt must be a finite number"
      );
    }
    if (
      options.timeoutMs !== undefined &&
      !isPositiveInteger(options.timeoutMs)
    ) {
      throw invalidRuntimeInput(
        "shutdown.timeoutMs must be a positive integer"
      );
    }
    if (
      options.runPolicy !== undefined &&
      options.runPolicy !== "wait" &&
      options.runPolicy !== "abort"
    ) {
      throw invalidRuntimeInput(
        "shutdown.runPolicy must be wait or abort"
      );
    }
    return options;
  };

  const doShutdown = async (
    options: ShutdownOptions
  ): Promise<CleanupReport> => {
    const startedAt = clock();
    const deadlineAt =
      options.deadlineAt ??
      startedAt + (options.timeoutMs ?? 30_000);
    const pending: CleanupItem[] = [];
    const activeRuns: RunId[] = [];
    let activeExecutions: string[] = [];
    let pendingNotices: string[] = [];
    let timedOut = false;

    const remaining = (): number => deadlineAt - clock();
    const waitUntil = async (
      promise: Promise<unknown>
    ): Promise<CleanupWaitResult> => {
      if (remaining() <= 0) {
        return { status: "timed_out" };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<CleanupWaitResult>((resolve) => {
        timer = setTimeout(
          () => resolve({ status: "timed_out" }),
          Math.min(
            MAX_TIMER_DELAY_MS,
            Math.max(1, remaining())
          )
        );
        timer.unref();
      });
      const outcome = await Promise.race<CleanupWaitResult>([
        promise.then(
          () => ({ status: "completed" }),
          (error) => ({ status: "failed", error })
        ),
        timeout,
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      return outcome;
    };
    const waitForValue = async <T>(
      promise: Promise<T>
    ): Promise<
      | { status: "completed"; value: T }
      | { status: "failed"; error: unknown }
      | { status: "timed_out" }
    > => {
      if (remaining() <= 0) {
        return { status: "timed_out" };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ status: "timed_out" }>(
        (resolve) => {
          timer = setTimeout(
            () => resolve({ status: "timed_out" }),
            Math.min(
              MAX_TIMER_DELAY_MS,
              Math.max(1, remaining())
            )
          );
          timer.unref();
        }
      );
      const outcome = await Promise.race([
        promise.then(
          (value) => ({ status: "completed" as const, value }),
          (error) => ({ status: "failed" as const, error })
        ),
        timeout,
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      return outcome;
    };
    const clearPending = (name: string): void => {
      for (let index = pending.length - 1; index >= 0; index -= 1) {
        if (pending[index].name === name) {
          pending.splice(index, 1);
        }
      }
    };
    const addPending = (name: string, detail?: string): void => {
      clearPending(name);
      shutdownCompletedItems.delete(name);
      shutdownFailedItems.delete(name);
      pending.push({
        name,
        ...(detail === undefined ? {} : { detail }),
      });
    };
    const markCompleted = (name: string): void => {
      shutdownCompletedItems.add(name);
      shutdownFailedItems.delete(name);
      clearPending(name);
    };
    const markFailed = (name: string, error: unknown): void => {
      shutdownFailedItems.set(name, {
        name,
        error: cleanupError(error),
      });
      shutdownCompletedItems.delete(name);
      clearPending(name);
    };
    const markFailedStep = (
      failure: CleanupStepFailure
    ): void => {
      shutdownFailedItems.set(failure.name, failure);
      shutdownCompletedItems.delete(failure.name);
      clearPending(failure.name);
    };
    let compositionPending = false;
    let progressIngressPending:
      | CleanupReport["progressIngress"]
      | undefined;
    const mergeSteps = (steps: CleanupStepReport): void => {
      for (const name of steps.completed) {
        markCompleted(name);
      }
      for (const failure of steps.failed) {
        markFailedStep(failure);
      }
      for (const item of steps.pending) {
        addPending(item.name, item.detail);
        compositionPending = true;
        timedOut = true;
      }
      if (steps.progressIngress !== undefined) {
        progressIngressPending = steps.progressIngress;
        compositionPending = true;
        timedOut = true;
      }
    };
    const finish = (): CleanupReport => {
      const status: CleanupStatus = timedOut
        ? "timed_out"
        : shutdownFailedItems.size > 0
          ? "completed_with_errors"
          : "completed";
      const report: CleanupReport = {
        status,
        startedAt,
        completedAt: clock(),
        deadlineAt,
        completed: [...shutdownCompletedItems].map((name) => ({
          name,
        })),
        failed: [...shutdownFailedItems.values()].map(
          ({ name, error }) => ({ name, error })
        ),
        pending,
        activeRuns,
        activeExecutions,
        pendingNotices,
        retryable: status !== "completed",
        ...(progressIngressPending === undefined
          ? {}
          : { progressIngress: progressIngressPending }),
      };
      shutdownReport = report;
      shutdownCompleted = status === "completed";
      return report;
    };

    const retainLeaseOwnership = (): void => {
      // Invalidate an in-flight renewal before stopping the timer; otherwise
      // its completion could reschedule after the shutdown gave up on it.
      leaseGeneration += 1;
      stopLeaseRenewal();
    };
    const retainPendingResources = (): void => {
      if (active !== null) {
        addPending(CLEANUP_STEP_NAMES.composition);
      }
      if (heldLease !== null) {
        addPending(CLEANUP_STEP_NAMES.lease);
        // A stuck shutdown must not renew ownership forever.
        retainLeaseOwnership();
      }
    };
    const startShutdownStep = (
      name: string,
      task: () => Promise<unknown>
    ): Promise<void> => {
      if (shutdownCompletedItems.has(name)) {
        return Promise.resolve();
      }
      const existing = shutdownInFlightSteps.get(name);
      if (existing !== undefined) {
        return existing;
      }
      const promise = (async () => {
        try {
          await task();
          shutdownCompletedItems.add(name);
          shutdownFailedItems.delete(name);
        } finally {
          shutdownInFlightSteps.delete(name);
        }
      })();
      shutdownInFlightSteps.set(name, promise);
      return promise;
    };
    const runCleanupStep = async (
      name: CleanupStepName,
      task: () => Promise<unknown>
    ): Promise<void> => {
      // A timed-out wait does not fail the task; a retry reuses the in-flight
      // promise. Only an explicitly failed task starts a new attempt.
      const outcome = await waitUntil(startShutdownStep(name, task));
      if (outcome.status === "completed") {
        markCompleted(name);
      } else if (outcome.status === "timed_out") {
        addPending(name);
        timedOut = true;
      } else {
        markFailed(name, outcome.error);
      }
    };

    shuttingDown = true;
    markCompleted(CLEANUP_STEP_NAMES.admission);

    // Wait for an admitted mutation to finish before releasing composed state.
    const queueOutcome = await waitUntil(queueTail);
    if (queueOutcome.status !== "completed") {
      if (queueOutcome.status === "failed") {
        markFailed(
          CLEANUP_STEP_NAMES.admissionDrain,
          queueOutcome.error
        );
      } else {
        addPending(CLEANUP_STEP_NAMES.admissionDrain);
        timedOut = true;
      }
      retainPendingResources();
      return finish();
    }

    const composition = active;
    const sessionId = composition?.session.id;

    if (composition !== null) {
      mergeSteps(
        await composition.stopIngressSteps(
          shutdownCompletedItems,
          waitUntil
        )
      );
    }

    const drainRun = async (): Promise<boolean> => {
      const running = activeRun;
      if (running === null) {
        markCompleted(CLEANUP_STEP_NAMES.runDrain);
        return true;
      }
      activeRuns.push(running.runId);
      if (options.runPolicy !== "wait") {
        running.controller.abort("runtime shutdown");
      }
      const completion = runCompletion;
      const outcome =
        completion === null
          ? { status: "completed" as const }
          : await waitUntil(completion);
      if (outcome.status === "timed_out") {
        addPending(CLEANUP_STEP_NAMES.runDrain, running.runId);
        timedOut = true;
        retainPendingResources();
        return false;
      }
      activeRuns.length = 0;
      markCompleted(CLEANUP_STEP_NAMES.runDrain);
      return true;
    };

    if (!(await drainRun())) {
      return finish();
    }
    if (sessionId !== undefined) {
      clearDeliveryTimer(sessionId);
    }
    // A delivery pass may start another wakeup Run; drain both within a
    // bounded number of passes so the shutdown cannot loop forever.
    for (let pass = 0; pass < 3; pass += 1) {
      const deliveryOutcome = await waitUntil(awaitDeliveryTail());
      if (deliveryOutcome.status === "timed_out") {
        addPending(CLEANUP_STEP_NAMES.deliveryDrain);
        timedOut = true;
        retainPendingResources();
        return finish();
      }
      markCompleted(CLEANUP_STEP_NAMES.deliveryDrain);
      if (activeRun === null) {
        break;
      }
      if (!(await drainRun())) {
        return finish();
      }
    }
    if (activeRun !== null) {
      addPending(
        CLEANUP_STEP_NAMES.runDrain,
        activeRun.runId
      );
      timedOut = true;
      retainPendingResources();
      return finish();
    }

    if (composition !== null && sessionId !== undefined) {
      const collector = composition;
      const refsOutcome = await waitForValue(
        sessions.listOpenExecutionRefs(sessionId)
      );
      if (refsOutcome.status === "completed") {
        activeExecutions = refsOutcome.value.map(
          (ref) => ref.externalExecutionId
        );
        markCompleted(CLEANUP_STEP_NAMES.executionState);
      } else if (refsOutcome.status === "timed_out") {
        addPending(CLEANUP_STEP_NAMES.executionState);
        timedOut = true;
      } else {
        markFailed(
          CLEANUP_STEP_NAMES.executionState,
          refsOutcome.error
        );
      }

      const noticeOutcome = await waitUntil(
        (async () => {
          const seen = new Set<string>();
          for (const source of collector.noticeSources) {
            let cursor: string | undefined;
            do {
              const page = await source.journal.listPending({
                sessionId,
                limit: 100,
                ...(cursor === undefined ? {} : { cursor }),
              });
              for (const record of page.records) {
                for (const delivery of record.notifications) {
                  if (delivery.stage !== "settled") {
                    seen.add(delivery.notice.id);
                  }
                }
              }
              cursor = page.nextCursor;
            } while (cursor !== undefined);
          }
          pendingNotices = [...seen];
        })()
      );
      if (noticeOutcome.status === "completed") {
        markCompleted(CLEANUP_STEP_NAMES.noticeState);
      } else if (noticeOutcome.status === "timed_out") {
        addPending(CLEANUP_STEP_NAMES.noticeState);
        timedOut = true;
      } else {
        markFailed(
          CLEANUP_STEP_NAMES.noticeState,
          noticeOutcome.error
        );
      }
    } else {
      markCompleted(CLEANUP_STEP_NAMES.executionState);
      markCompleted(CLEANUP_STEP_NAMES.noticeState);
    }

    if (composition !== null) {
      mergeSteps(
        await composition.cleanupSteps(
          shutdownCompletedItems,
          waitUntil
        )
      );
    }

    if (sessionId !== undefined) {
      if (
        !shutdownCompletedItems.has(
          CLEANUP_STEP_NAMES.reasoningState
        )
      ) {
        await runCleanupStep(
          CLEANUP_STEP_NAMES.reasoningState,
          () => modes.clearRateLimitState(sessionId)
        );
      }
      if (
        !shutdownCompletedItems.has(
          CLEANUP_STEP_NAMES.eventSessionState
        )
      ) {
        await runCleanupStep(
          CLEANUP_STEP_NAMES.eventSessionState,
          () => events.clearSessionState(sessionId)
        );
      }
      clearDeliveryTimer(sessionId);
      wakeupPorts.delete(sessionId);
    } else {
      markCompleted(CLEANUP_STEP_NAMES.reasoningState);
      markCompleted(CLEANUP_STEP_NAMES.eventSessionState);
    }

    if (
      !shutdownCompletedItems.has(CLEANUP_STEP_NAMES.eventManager)
    ) {
      await runCleanupStep(
        CLEANUP_STEP_NAMES.eventManager,
        () => events.dispose()
      );
    }
    if (!shutdownCompletedItems.has(CLEANUP_STEP_NAMES.hooks)) {
      await runCleanupStep(
        CLEANUP_STEP_NAMES.hooks,
        async () => {
          await ownedHooks?.dispose();
        }
      );
    }

    const compositionFailed = [
      ...shutdownFailedItems.keys(),
    ].some(
      (name) =>
        name.startsWith("event_ingress:") ||
        name === CLEANUP_STEP_NAMES.executionRuntime ||
        name === CLEANUP_STEP_NAMES.subagentRuntime ||
        name === CLEANUP_STEP_NAMES.adapter
    );
    const hasNonLeaseFailure = [
      ...shutdownFailedItems.keys(),
    ].some((name) => name !== CLEANUP_STEP_NAMES.lease);
    const retainLease =
      timedOut || compositionPending || hasNonLeaseFailure;
    const leaseSessionId = heldLease?.sessionId ?? sessionId;
    if (leaseSessionId !== undefined) {
      if (retainLease) {
        // The composition still owns resources. Keep the lease for a retry,
        // but stop renewing so a permanently stuck shutdown eventually
        // releases ownership through TTL expiry.
        retainLeaseOwnership();
        addPending(CLEANUP_STEP_NAMES.lease);
        if (active !== null) {
          addPending(CLEANUP_STEP_NAMES.composition);
        }
      } else {
        await runCleanupStep(CLEANUP_STEP_NAMES.lease, () =>
          releaseLease(leaseSessionId)
        );
      }
    } else {
      leaseGeneration += 1;
      stopLeaseRenewal();
      heldLease = null;
      leaseLost = false;
      markCompleted(CLEANUP_STEP_NAMES.lease);
    }

    if (
      shutdownFailedItems.size === 0 &&
      !timedOut &&
      !compositionPending &&
      !compositionFailed
    ) {
      active = null;
    }
    // Delivery records are deliberately retained across shutdown so a
    // restarted runtime can reconcile accepted Runs instead of duplicating
    // them. Session close clears its own records.
    return finish();
  };

  const shutdown = async (
    options?: ShutdownOptions
  ): Promise<CleanupReport> => {
    const validated = validateShutdownOptions(options);
    if (shutdownCompleted && shutdownReport !== null) {
      return shutdownReport;
    }
    if (shutdownInFlight !== null) {
      return shutdownInFlight;
    }
    const run = doShutdown(validated);
    shutdownInFlight = run.finally(() => {
      shutdownInFlight = null;
    });
    return shutdownInFlight;
  };

  const getActiveRunTrigger = (sessionId?: SessionId): MindTrigger | null => {
    if (activeRun === null) {
      return null;
    }
    if (sessionId !== undefined && activeRun.sessionId !== sessionId) {
      return null;
    }
    return activeRun.trigger;
  };

  return {
    createSession,
    restoreSession,
    run,
    publishEvent,
    processPendingEvents,
    getPendingEventCount,
    hasUrgentPendingEvents,
    getActiveRunTrigger,
    interruptRun,
    setNextRunMode,
    deliverPendingNotices,
    getSessionStatus,
    suspendSession,
    closeSession,
    shutdown,
  };
}

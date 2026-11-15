import { randomUUID } from "node:crypto";

import { AgentLoopError } from "@ludens/core/agent/errors.ts";
import { createAgentLoop } from "@ludens/core/agent/agent-loop.ts";
import { createContextAgentRequestBuilder } from "@ludens/core/agent/context-request-builder.ts";
import type {
  AgentRequestBuilder,
  AgentRunResult,
} from "@ludens/core/agent/types.ts";
import { createContextEngine } from "@ludens/core/context/context-engine.ts";
import type {
  ContextEngine,
  ContextFocus,
  ContextPorts,
  ContextPromptSource,
  ContextRetrievalPlan,
  ContextSignal,
} from "@ludens/core/context/types.ts";
import {
  parseContextSignal,
  validateContextFocus,
} from "@ludens/core/context/validation.ts";
import { createExecutionCloseGuard } from "@ludens/core/execution/close-guard.ts";
import type { ExecutionCloseGuard } from "@ludens/core/execution/close-guard.ts";
import {
  createInMemoryExecutionJournal,
  type ExecutionJournal,
} from "@ludens/core/execution/journal.ts";
import { createExecutionNoticeBridge } from "@ludens/core/execution/notice-bridge.ts";
import { createExecutionReceiptBarrier } from "@ludens/core/execution/receipt-barrier.ts";
import { createExecutionRuntime } from "@ludens/core/execution/runtime.ts";
import type {
  ExecutionNotice,
  ExecutionNoticeSink,
  ExecutionOriginValidator,
  ExecutionRecoveryReport,
  ExecutionRuntime,
  ExternalExecutionRequest,
} from "@ludens/core/execution/types.ts";
import { createEventManager } from "@ludens/core/events/event-manager.ts";
import type { EventManager } from "@ludens/core/events/event-manager.ts";
import { createEventIngress } from "@ludens/core/events/ingress.ts";
import type { EventIngress } from "@ludens/core/events/ingress.ts";
import type {
  EventProcessResult,
  GameSignal,
  MindEvent,
  MindEventContext,
} from "@ludens/core/events/types.ts";
import { createSessionWakeupPort } from "@ludens/core/events/wakeup.ts";
import type {
  RunInterruptPort,
  SessionWakeupStartInput,
  SessionWakeupStartResult,
  WakeupDeliveryRecord,
  WakeupPort,
} from "@ludens/core/events/wakeup.ts";
import {
  createGameExtensionRegistry,
  type AdapterInitialContext,
  type ExtensionChange,
  type ExtensionChangeBlocker,
  type ExtensionLifecycleGuard,
  type GameExtensionRegistry,
} from "@ludens/core/extensions/adapter-registry.ts";
import { isExtensionError } from "@ludens/core/extensions/errors.ts";
import { createResourceTools } from "@ludens/core/extensions/resource-tools.ts";
import { deriveExecutionBindingKey } from "@ludens/core/extensions/validation.ts";
import { createHookManager } from "@ludens/core/hooks/manager.ts";
import type { HookManager } from "@ludens/core/hooks/types.ts";
import {
  observeSessionReady,
  wrapContextEngine,
  wrapEventManager,
  wrapModelProvider,
  wrapToolDispatcher,
} from "@ludens/core/hooks/wrappers.ts";
import { createMetricsCollector } from "@ludens/core/metrics/collector.ts";
import type { MetricsCollector } from "@ludens/core/metrics/types.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import {
  isAbortSignal,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import { validateModelRequest } from "@ludens/core/protocol/validation.ts";
import { createReasoningModeManager } from "@ludens/core/reasoning/mode-manager.ts";
import type { ReasoningModeManager } from "@ludens/core/reasoning/mode-manager.ts";
import {
  toAgentRunBudget,
  validateReasoningProfiles,
} from "@ludens/core/reasoning/profiles.ts";
import { createReasoningModeRequestTool } from "@ludens/core/reasoning/request-tool.ts";
import type { ReasoningProfiles } from "@ludens/core/reasoning/types.ts";
import { SessionError } from "@ludens/core/session/errors.ts";
import type { SessionErrorCode } from "@ludens/core/session/errors.ts";
import type { IdPrefix, SessionManager } from "@ludens/core/session/session-manager.ts";
import { createSessionManager } from "@ludens/core/session/session-manager.ts";
import { validateMindTrigger } from "@ludens/core/session/session-validation.ts";
import type {
  MindRun,
  MindSession,
  MindTrigger,
  MindTurn,
  ReasoningMode,
  RunId,
  SessionId,
  TurnId,
} from "@ludens/core/session/types.ts";
import {
  createInMemoryResearchArtifactStore,
  type ResearchArtifactStore,
} from "@ludens/core/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_RESEARCH_CAPABILITY,
  type ResearchWorkSpec,
} from "@ludens/core/subagents/execution-port.ts";
import { createResearchTools } from "@ludens/core/subagents/tools.ts";
import {
  SubagentError,
  type IsolatedResearchRunner,
  type SharedAdmissionWindow,
} from "@ludens/core/subagents/types.ts";
import { createToolDispatcher } from "@ludens/core/tools/dispatcher.ts";
import type {
  ToolAccessPolicy,
  ToolDispatcher,
} from "@ludens/core/tools/dispatcher.ts";
import { createToolRegistry } from "@ludens/core/tools/registry.ts";
import type { ToolRegistry } from "@ludens/core/tools/registry.ts";
import type { RegisteredTool } from "@ludens/core/tools/types.ts";
import {
  isMindRuntimeError,
  MindRuntimeError,
} from "@ludens/core/runtime/errors.ts";
import type { MindRuntimeErrorCode } from "@ludens/core/runtime/errors.ts";
import type {
  CreateMindSessionInput,
  MindRuntimeAdapterOptions,
  MindRuntimeEventSourceOptions,
  MindRuntimeExecutionOptions,
  MindRuntimeInst,
  MindRuntimeInstOptions,
  MindRuntimeRestoreResult,
  MindRuntimeRunInput,
  MindRuntimeRunResult,
  MindRuntimeSessionStatus,
  MindRuntimeSubagentOptions,
  PublishMindEventInput,
} from "@ludens/core/runtime/types.ts";

interface ResolvedSubagentOptions {
  runner: IsolatedResearchRunner;
  resolveWork: MindRuntimeSubagentOptions["resolveWork"];
  artifacts: ResearchArtifactStore;
  journal: ExecutionJournal;
  maxResultBytes?: number;
  admission?: SharedAdmissionWindow;
}

interface NoticeSource {
  bridge: ExecutionNoticeSink;
  journal: ExecutionJournal;
}

interface NoticeDeliveryPass {
  /** Notices observed in this pass, including wakeup-pending results. */
  observed: number;
  /** Earliest persisted retry time for a still-pending delivery. */
  retryAt?: number;
}

interface SessionComposition {
  session: MindSession;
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

  /** Set only for the Run that currently owns this composition. */
  requestBuilder: AgentRequestBuilder | null;

  dispose(): Promise<void>;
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
  onEventError?: (error: unknown, raw: unknown) => void;
  clock: () => number;
  generateId: (prefix: string) => string;
  hooks?: HookManager;
  metrics?: MetricsCollector;
  accessPolicy?: ToolAccessPolicy;
  defaultTimeoutMs?: number;
  ports?: ContextPorts;
}

interface ActiveRun {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
  controller: AbortController;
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
}

interface ValidatedRunInput {
  sessionId?: SessionId;
  trigger: MindTrigger;
  focus: ContextFocus;
  signals: ContextSignal[];
  signal?: AbortSignal;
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

  return {
    ...(input.sessionId === undefined
      ? {}
      : { sessionId: input.sessionId }),
    trigger,
    focus,
    signals,
    ...(signal === undefined ? {} : { signal }),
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
  "cognitive",
  "capability",
] as const satisfies readonly (keyof ContextPorts)[];

const CONTEXT_PORT_METHODS = {
  memory: ["search"],
  knowledge: ["search"],
  worldState: ["getCurrentState"],
  cognitive: ["query"],
  capability: ["search"],
} as const satisfies ContextPortRequirements;

const CONTEXT_PORT_OPTIONAL_METHODS = {
  memory: [],
  knowledge: ["read"],
  worldState: [],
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
  const cognitive = adapter.cognitive ?? caller.cognitive;
  const capability = adapter.capability ?? caller.capability;
  return {
    ...(memory === undefined ? {} : { memory }),
    ...(knowledge === undefined ? {} : { knowledge }),
    ...(worldState === undefined ? {} : { worldState }),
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
  } = context;
  const tools = createToolRegistry();
  registerComposedTools(tools, systemTools, pinnedTools);
  const telemetry = {
    ...(hooks === undefined ? {} : { hooks }),
    ...(metrics === undefined ? {} : { metrics }),
    clock,
  };
  const dispatcher = wrapToolDispatcher(
    createToolDispatcher({
      registry: tools,
      ...(accessPolicy === undefined ? {} : { accessPolicy }),
      ...(defaultTimeoutMs === undefined
        ? {}
        : { defaultTimeoutMs }),
    }),
    telemetry
  );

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
      });
      extensions = ownedExtensions;
      for (const provider of generalProviders ?? []) {
        await ownedExtensions.registerProvider(provider);
      }
      for (const tool of createResourceTools({
        service: ownedExtensions,
      })) {
        tools.register(tool);
      }
      await ownedExtensions.registerAdapter(gameAdapter);
      await ownedExtensions.activate(gameAdapter.manifest.adapterId);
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
    ) => MindEvent | Promise<MindEvent>
  ): void => {
    noticeSources.push({
      bridge: createExecutionNoticeBridge({
        journal,
        barrier: createExecutionReceiptBarrier({ sessions }),
        events: context.events,
        context: context.eventContext,
        clock,
        ...(eventForNotice === undefined ? {} : { eventForNotice }),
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
      addNoticeSource(journal);
      for (const tool of context.execution.tools?.(execution) ?? []) {
        registerComposedTool(tool);
      }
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
  if (extensions !== null) {
    const source = extensions.getEventSource();
    const normalizer = extensions.getEventNormalizer();
    if (source !== null && normalizer !== null) {
      ingressEntries.push({ source, normalizer });
    }
  }
  const ingresses = ingressEntries.map((entry) =>
    createEventIngress({
      source: entry.source,
      normalizer: entry.normalizer,
      publisher: context.ingressPublisher,
      ...(context.onEventError === undefined
        ? {}
        : { onError: context.onEventError }),
    })
  );

  const mergedPorts = mergeContextPorts(ports, adapterPorts);
  const ownedExtensions = extensions;
  const engine = wrapContextEngine(
    createContextEngine({
      sessions,
      prompts,
      ...(mergedPorts === undefined ? {} : { ports: mergedPorts }),
      validateModelRequest,
      clock,
      generateMessageId: (prefix) => generateId(prefix),
    }),
    telemetry
  );

  return {
    session,
    tools,
    dispatcher,
    engine,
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
    requestBuilder: null,
    async dispose() {
      let firstError: unknown;
      for (const ingress of ingresses) {
        try {
          await ingress.dispose();
        } catch (error) {
          firstError ??= error;
        }
      }
      for (const runtime of [execution, subagentExecution]) {
        try {
          await runtime?.shutdown();
        } catch (error) {
          firstError ??= error;
        }
      }
      try {
        await ownedExtensions?.shutdown();
      } catch (error) {
        firstError ??= isExtensionError(error)
          ? new MindRuntimeError(
              "cleanup_failed",
              error.message,
              { cause: error }
            )
          : error;
      }
      if (firstError !== undefined) {
        throw firstError;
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

  const profiles = validateProfiles(options.profiles);
  let preparedSessionId: string | undefined;
  const sessions = createSessionManager({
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

  let modes: ReasoningModeManager;
  try {
    modes = createReasoningModeManager({
      sessions,
      profiles,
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
  let shutdownPromise: Promise<void> | null = null;
  let queueTail: Promise<unknown> = Promise.resolve();
  let deliveryTail: Promise<void> = Promise.resolve();
  const deliveryTimers = new Map<
    SessionId,
    ReturnType<typeof setTimeout>
  >();
  let lifecycleLock = false;
  let runInProgress = false;
  let runCompletion: Promise<void> | null = null;
  let resolveRunCompletion: (() => void) | null = null;
  let activeRun: ActiveRun | null = null;

  let startRunRef:
    | ((input: StartRunInput) => Promise<MindRuntimeRunResult>)
    | null = null;
  let scheduleExecutionNotice: (sessionId: SessionId) => void = () =>
    undefined;

  const wakeupDeliveries = new Map<
    SessionId,
    Map<string, WakeupDeliveryRecord>
  >();
  const wakeupPorts = new Map<SessionId, WakeupPort>();

  const wakeupStartTurn = async (
    input: SessionWakeupStartInput
  ): Promise<SessionWakeupStartResult> => {
    // Sessions cannot be created before the factory returns, so a wakeup can
    // only arrive after startRun is installed.
    const startRun = startRunRef!;
    try {
      const result = await startRun({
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
        ...(input.signal === undefined
          ? {}
          : { signal: input.signal }),
      });
      return { started: true, runId: result.runId };
    } catch (error) {
      return { started: false, reason: errorMessage(error) };
    }
  };

  const wakeupPort: WakeupPort = {
    async wake(request) {
      let port = wakeupPorts.get(request.sessionId);
      if (port === undefined) {
        const deliveries = new Map<string, WakeupDeliveryRecord>();
        wakeupDeliveries.set(request.sessionId, deliveries);
        port = createSessionWakeupPort({
          sessions,
          delivery: {
            async find(deliveryKey) {
              return deliveries.get(deliveryKey) ?? null;
            },
            async save(deliveryKey, record) {
              deliveries.set(deliveryKey, record);
            },
          },
          startTurn: wakeupStartTurn,
        });
        wakeupPorts.set(request.sessionId, port);
      }
      return port.wake(request);
    },
  };

  const clearWakeupDeliveries = (sessionId: SessionId): void => {
    wakeupPorts.delete(sessionId);
    wakeupDeliveries.delete(sessionId);
  };

  const interruptPort: RunInterruptPort = {
    async interrupt(sessionId, runId, reason) {
      if (
        activeRun === null ||
        activeRun.sessionId !== sessionId ||
        activeRun.runId !== runId
      ) {
        throw new MindRuntimeError(
          "session_busy",
          `run ${runId} is not the active run for session ${sessionId}`
        );
      }
      activeRun.controller.abort(reason);
      const completion = runCompletion;
      if (completion !== null) {
        await completion;
      }
    },
  };

  const telemetry = {
    ...(hooks === undefined ? {} : { hooks }),
    ...(metrics === undefined ? {} : { metrics }),
    clock,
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
      currentMode: mode,
    };
  };

  const processSessionEvents = async (
    sessionId: SessionId
  ): Promise<EventProcessResult> => {
    if (lifecycleLock) {
      throw sessionChanging(sessionId);
    }
    return events.process(sessionId, await eventContext(sessionId));
  };

  const ingressPublisher = {
    async publishSignal(signal: GameSignal) {
      // Sources are bound to the active Session; a foreign signal must not
      // enter the queue or create a Turn.
      requireComposition(signal.sessionId);
      const published = await events.publishSignal(signal);
      if (published.accepted || published.duplicate) {
        await processSessionEvents(signal.sessionId);
      }
      return published;
    },
  };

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

  const compositionContext: CompositionContext = {
    sessions,
    prompts: pinnedPrompts,
    systemTools,
    pinnedTools,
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
                needsRetry = true;
              }
            } else if (result.retryable) {
              needsRetry = true;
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
  ): Promise<number> => {
    const pass = await deliverCompositionNotices(
      composition,
      sessionId
    );
    if (pass.retryAt === undefined) {
      clearDeliveryTimer(sessionId);
    } else {
      scheduleDeliveryRetry(sessionId, pass.retryAt);
    }
    return pass.observed;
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
      return active?.tools.get(name);
    },
    list() {
      return active?.tools.list() ?? [];
    },
    definitions() {
      return active?.tools.definitions() ?? [];
    },
    snapshot() {
      return active === null ? emptySnapshot : active.tools.snapshot();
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
  const loop = createAgentLoop({
    sessions,
    tools: routedRegistry,
    dispatcher: routedDispatcher,
    provider: modelProvider,
    requestBuilder: routedBuilder,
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
      await releaseComposition(stale, staleId);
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
    clearWakeupDeliveries(sessionId);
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
    sessionId: SessionId
  ): Promise<void> => {
    let firstError: unknown;
    try {
      await modes.clearRateLimitState(sessionId);
    } catch (error) {
      firstError = error;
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
        try {
          await startIngresses(composition);
        } catch (error) {
          let cleanupFailure: string | undefined;
          try {
            await composition.dispose();
          } catch (cleanupError) {
            cleanupFailure = errorMessage(cleanupError);
          }
          throw new MindRuntimeError(
            "event_ingress_failed",
            `event ingress failed: ${errorMessage(error)}${
              cleanupFailure === undefined
                ? ""
                : `; cleanup failed: ${cleanupFailure}`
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
          if (cleanupFailure !== undefined) {
            throw new MindRuntimeError(
              error instanceof SessionError
                ? SESSION_ERROR_CODE_MAP[error.code]
                : "cleanup_failed",
              `${errorMessage(error)}; cleanup failed: ${cleanupFailure}`,
              { cause: error }
            );
          }
          throw error;
        } finally {
          preparedSessionId = undefined;
        }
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
        const result = await sessions.restore(sessionId);
        if (active === null) {
          active = await createSessionComposition(
            compositionContext,
            result.session
          );
        } else {
          active.session = result.session;
        }
        let ingressFailure: string | undefined;
        try {
          await startIngresses(active);
        } catch (error) {
          ingressFailure = `event ingress failed: ${errorMessage(error)}`;
        }
        const issues: string[] =
          ingressFailure === undefined ? [] : [ingressFailure];
        let blocking = ingressFailure !== undefined;

        for (const note of result.report.repairs) {
          issues.push(`session repair ${note.code}: ${note.message}`);
        }
        if (result.report.interruptedRunIds.length > 0) {
          issues.push(
            `P1 repaired interrupted runs: ${result.report.interruptedRunIds.join(", ")}`
          );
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
                issues.push(
                  `${label} recovery${
                    issue.executionId === undefined
                      ? ""
                      : ` ${issue.executionId}`
                  }: ${issue.code}: ${issue.message}`
                );
              }
              cursor = report.nextCursor;
            } while (cursor !== undefined);
          } catch (error) {
            issues.push(
              `${label} recovery failed: ${errorMessage(error)}`
            );
            blocking = true;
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
        const unreconciled = openRefs.filter((ref) =>
          isResearchCapability(ref.capability)
            ? !hasSubagentRuntime
            : !hasGameExecutionRuntime
        );
        if (unreconciled.length > 0) {
          issues.push(
            `${unreconciled.length} open external execution(s) have no P6 runtime for their binding: ${unreconciled
              .map((ref) => ref.externalExecutionId)
              .join(", ")}`
          );
          blocking = true;
        }

        let observedNotices = 0;
        if (active.noticeSources.length > 0) {
          try {
            observedNotices = await runDeliveryPass(
              active,
              sessionId
            );
          } catch (error) {
            issues.push(
              `notice delivery failed: ${errorMessage(error)}`
            );
            blocking = true;
          }
        }

        const ready = !blocking;
        if (ready && (!wasComposed || before.status !== "active")) {
          emitSessionReady(result.session, true);
        }

        return {
          ...result,
          adapter: active.extensions?.getActive() ?? null,
          executionRecovery,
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

        const existingTurn = input.wakeup?.existingTurn;
        const suggestedMode = input.wakeup?.suggestedMode;
        const suggestionReason = input.wakeup?.suggestionReason;
        const eventRetrievalPlan = input.wakeup?.retrievalPlan;

        let mode = await modes.getMode(input.sessionId);
        const pending = await modes.peekPendingRequest(input.sessionId);
        if (pending !== null) {
          const decision = await modes.evaluate({
            currentMode: mode,
            trigger: input.trigger,
            suggestedMode: pending.mode,
            suggestionSource: pending.source,
            suggestionReason: pending.reason,
          });
          if (decision.changed) {
            await modes.switchMode(
              input.sessionId,
              decision.mode,
              decision.reason,
              {
                source: decision.source,
                requestId: pending.id,
              }
            );
            mode = decision.mode;
          }
          // Only the successfully consumed request id is acknowledged. A
          // newer overwriting request stays pending for a future Run.
          await modes.acknowledgePendingRequest(
            input.sessionId,
            pending.id
          );
        }

        if (suggestedMode !== undefined) {
          const decision = await modes.evaluate({
            currentMode: mode,
            trigger: input.trigger,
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
          }
        }

        const profile = modes.getProfileFor(mode);
        const budget = toAgentRunBudget(profile);
        const retrievalPlan = mergeRetrievalPlans(
          profile.retrievalPlan,
          eventRetrievalPlan
        );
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
        const signals =
          initialSignal === undefined
            ? [...input.signals]
            : [initialSignal, ...input.signals];
        const requestBuilder = createContextAgentRequestBuilder({
          engine: composition.engine,
          model: profile.model,
          profile: profile.context,
          trigger: input.trigger,
          focus: input.focus,
          ...(signals.length === 0 ? {} : { signals }),
          ...(profile.reasoning === undefined
            ? {}
            : { reasoning: profile.reasoning }),
          ...(retrievalPlan === undefined
            ? {}
            : { retrievalPlan }),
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
          await sessions.updateTurnStatus(
            input.sessionId,
            turn.id,
            "running"
          );
          run = await sessions.createRun(
            input.sessionId,
            turn.id,
            mode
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
        activeRun = {
          sessionId: input.sessionId,
          turnId: activeTurn.id,
          runId: activeRunRecord.id,
          controller,
        };
        if (shuttingDown) {
          controller.abort("runtime shutdown");
        }

        let result: AgentRunResult;
        try {
          result = await loop.run(
            {
              sessionId: input.sessionId,
              turnId: activeTurn.id,
              runId: activeRunRecord.id,
              reasoningMode: mode,
              budget,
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
            ? {
                code: result.endReason,
                message: result.endReason,
              }
            : undefined
        );
        return { ...result, turnId: activeTurn.id };
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
        activeRun = null;
        composition.requestBuilder = null;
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
      await events.publish(event);
    } else if (signal !== undefined) {
      await events.publishSignal(signal);
    }
    return processSessionEvents(sessionId);
  };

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
        return runDeliveryPass(composition, sessionId);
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
        openExecutionIds: openRefs.map(
          (ref) => ref.externalExecutionId
        ),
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

        const session = await sessions.get(sessionId);
        if (session === null) {
          throw sessionNotFound(sessionId);
        }
        if (session.status === "closed") {
          if (active?.session.id === sessionId) {
            const stale = active;
            active = null;
            await releaseComposition(stale, sessionId);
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
        for (const guard of composition.closeGuards) {
          const inspection = await guard.inspect(sessionId);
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
        await sessions.close(sessionId);
        active = null;
        await releaseComposition(composition, sessionId);
        })
      )
    );

  const doShutdown = async (): Promise<void> => {
    shuttingDown = true;
    // Wait for an admitted mutation to finish before releasing composed state;
    // a mutation queued after this point sees the shutdown flag and rejects.
    await queueTail;
    const completion = runCompletion;
    const running = activeRun;
    if (running !== null) {
      running.controller.abort("runtime shutdown");
    }
    // A Run that was admitted before shutdown is stopped and drained before
    // composed state is released. Hard shutdown deadlines and a structured
    // cleanup report remain F3 hardening.
    if (completion !== null) {
      await completion;
    }
    await awaitDeliveryTail();
    const composition = active;
    active = null;
    let firstError: unknown;
    if (composition !== null) {
      try {
        await releaseComposition(
          composition,
          composition.session.id
        );
      } catch (error) {
        firstError = error;
      }
    }
    wakeupPorts.clear();
    wakeupDeliveries.clear();
    // The active composition's dispose() clears its delivery timer; this
    // runtime admits only one active Session, so no timer remains here.
    try {
      await events.dispose();
    } catch (error) {
      firstError ??= error;
    }
    try {
      await ownedHooks?.dispose();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise === null) {
      shutdownPromise = doShutdown();
    }
    return shutdownPromise;
  };

  return {
    createSession,
    restoreSession,
    run,
    publishEvent,
    deliverPendingNotices,
    getSessionStatus,
    suspendSession,
    closeSession,
    shutdown,
  };
}

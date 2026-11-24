/**
 * One Session runtime assembled from the composition-owned stores, adapter
 * lease, skill layer, cognition, and trusted authorization.
 *
 * This is the only place that calls `createMindRuntimeInst`. The returned
 * handle exposes the runtime plus a read-only observer stream for F4.
 */

import type {
  AdapterEnvironmentFacts,
  AdapterWorldIdentity,
  GameAdapterHost,
  GameAdapterModule,
  GamePackageManifestIdentity,
} from "@ludens/composition/adapter-module";
import {
  createAdapterModuleValidator,
  resolveAdapterSpatialOptions,
} from "@ludens/composition/adapter-module";
import type { AdapterLeaseManager } from "@ludens/composition/lease";
import type {
  DeploymentStores,
  MemoryPartitionScope,
} from "@ludens/composition/stores";
import type { SessionGrantConfig } from "@ludens/composition/grants";
import { createSessionGrantAuthority } from "@ludens/composition/grants";
import { createToolAccessPolicy } from "@ludens/composition/access-policy";
import type { CognitionSpatialOptions } from "@ludens/composition/cognition";
import { createCognitionLayer } from "@ludens/composition/cognition";
import {
  deriveEnvironmentBindingId,
  stampedSourcesForSession,
} from "@ludens/composition/events";
import { startObservationFeed } from "@ludens/composition/observations";
import {
  createSkillLayer,
  createSkillToolPackage,
} from "@ludens/composition/skills";
import {
  createCognitiveLearningToolPackages,
  createReferenceToolPackages,
} from "@ludens/core/tool-packages";
import type { ContractDefinition } from "@ludens/capabilities/validation/contracts";
import type { GameVersion, SkillRef } from "@ludens/capabilities/contracts";
import type {
  BaseImplementationCatalogInput,
} from "@ludens/composition/adapter-module";
import type {
  ExecutionBindingRef,
  SkillGrantAuthority,
} from "@ludens/execution";
import type { ExecutionRuntime } from "@ludens/core/execution";
import {
  createExecutionMaterial,
  deriveMaterialRef,
} from "@ludens/execution";
import type {
  WorldIngestionResult,
  WorldObservationBatch,
} from "@ludens/cognitive-resources/world";
import type { TrustedResolveEnvironment } from "@ludens/capabilities/resolution";
import type { ResourceScope } from "@ludens/cognitive-resources/contracts";
import type {
  ContextPromptSource,
  ContextSignal,
} from "@ludens/core/context";
import type {
  ToolPackageInput,
} from "@ludens/core/tool-packages";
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
} from "@ludens/core/runtime";
import { createMindRuntimeInst } from "@ludens/core/runtime";
import type { ModelProvider } from "@ludens/core/providers";
import type { ReasoningProfiles } from "@ludens/core/reasoning";
import type {
  RegisteredTool,
  ToolAccessPolicy,
} from "@ludens/core/tools";
import {
  deriveExecutionBindingKey,
  formatActiveBlueprintsTail,
  formatBlueprintDesignJobsTail,
  WORLD_STATUS_TOOL_NAME,
  type L3SpatialEnvironmentIdentity,
  type OfflineSinceResolver,
  type ResourceBinding,
} from "@ludens/core/extensions";
import { createHookManager, HOOK_EVENT_NAMES } from "@ludens/core/hooks";
import { createSkillExecutionPort } from "@ludens/core/skill-execution";
import { createSkillExecutionTools } from "@ludens/core/skill-execution";
import type { SessionId } from "@ludens/core/protocol";
import type { GameSignal, WakeupRateLimitOptions } from "@ludens/core/events";
import type {
  ActivationOutcome,
  PackageActivationInput,
  PackageErrorCode,
} from "@ludens/composition/packages/types";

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
  readonly skill: SkillRef;
  readonly inputs: Readonly<Record<string, unknown>>;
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

export interface SessionRuntimeHandle {
  readonly runtime: MindRuntimeInst;
  readonly sessionId: SessionId;
  readonly observer: SessionObserver;
  /** Appends one read-only observation to the Session observer stream. */
  record(event: SessionObserverEvent): void;
  readonly restore?: MindRuntimeRestoreResult;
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
  /** Validates a SkillRef and inputs against its pinned contract without dispatching. */
  validateQueuedSkill?: (
    skill: SkillRef,
    inputs: Readonly<Record<string, unknown>>
  ) => Promise<
    { readonly ok: true } | { readonly ok: false; readonly message: string }
  >;
  /** Dispatches one Agent-queued follow-up Skill through L4 immediately. */
  dispatchQueuedSkill?: (request: {
    readonly id: string;
    readonly skill: SkillRef;
    readonly inputs: Readonly<Record<string, unknown>>;
  }) => Promise<StandingOrderExecutionResult>;
  /** Terminal L4 results for executions started by Agent-queued continuations. */
  queuedExecutionResults?: {
    subscribe(listener: (event: StandingOrderResultEvent) => void): () => void;
  };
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
  maxDepth: 8,
  maxCalls: 32,
  maxLoopIterations: 16,
});

export interface CreateSessionRuntimeInput {
  readonly module: GameAdapterModule;
  readonly manifest: GamePackageManifestIdentity;
  readonly host: GameAdapterHost;
  readonly leaseManager: AdapterLeaseManager;
  readonly stores: DeploymentStores;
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
  /** Optional inspection/cancel hooks for an in-flight staged continuation. */
  readonly getActiveContinuation?: () => {
    readonly executionId: string;
    readonly skillLabel: string;
  } | null;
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
   * When true, exposes the optional `thought` parameter in `skill__execute`
   * and `skill__sequence` JSON schemas. Defaults to false for zero schema cost.
   */
  readonly includeThoughtArgument?: boolean;
  /** Optional character limit advertised in the `thought` tool schema; defaults to 50. */
  readonly thoughtMaxChars?: number;
  /** Optional per-Session wakeup rate limit; defaults to 30 wakeups per 60s. */
  readonly wakeupRateLimit?: WakeupRateLimitOptions;
  readonly toolPackages?: MindRuntimeToolPackageOptions;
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
  const resolveDynamicSpatialOptions = () =>
    resolveAdapterSpatialOptions({
      module: input.module,
      host: input.host,
      environment: spatialEnvironment,
      world: input.world,
      ...(environmentFacts.dimension === undefined
        ? {}
        : { dimension: environmentFacts.dimension }),
    });
  const spatial =
    input.spatial ??
    (wantsSpatialBinding ? resolveDynamicSpatialOptions() : undefined);
  const cognitionEnvironment =
    spatial === undefined ? input.environment : spatialEnvironment;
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
  const executionBindings = input.baseImplementations.entries.map(
    (entry) => entry.identity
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
  let stopObservations: (() => void) | undefined;
  let stopExecution: (() => void) | undefined;
  let runtime: MindRuntimeInst | undefined;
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
  const skills = createSkillLayer({
    registry: input.stores.registry,
    namespaces: allowedNamespaces,
    contracts: input.contracts,
    materialStore: input.stores.materialStore,
    ...(actualGameVersion === undefined
      ? {}
      : { gameVersion: actualGameVersion }),
    executionBindings,
    clock,
  });
  const cognition = await createCognitionLayer({
    dataDir: input.stores.dataDir,
    profileId: input.profileId,
    partition: input.partition,
    stores: input.stores,
    host: input.host,
    scope: input.resourceScope,
    memoryScope: input.memoryScope,
    world: input.world,
    environment: cognitionEnvironment,
    ...(knowledgeDomains === undefined ? {} : { knowledgeDomains }),
    ...(spatial === undefined
      ? {}
      : {
          spatial: {
            ...spatial,
            ...(wantsSpatialBinding
              ? {
                  resolveTarget: () =>
                    resolveDynamicSpatialOptions()?.target ?? spatial.target,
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
    ...(input.offlineSince === undefined
      ? {}
      : { offlineSince: input.offlineSince }),
    ...(environmentFacts.stateSnapshot?.selfSubject === undefined
      ? {}
      : { selfSubject: environmentFacts.stateSnapshot.selfSubject }),
    blueprintDesigner: {
      model: input.blueprintModel ?? input.model,
      modelName: input.profiles.deliberate.model,
      ...(input.module.blueprintDesign === undefined
        ? {}
        : { domainSpec: input.module.blueprintDesign }),
    },
    clock,
  });

  const executionPort = createSkillExecutionPort({
    runtime: input.stores.l4,
    materialStore: input.stores.materialStore,
    adapter: lease.skillAdapterPort,
    grantAuthority,
    clock,
  });

  const envFor = async (): Promise<TrustedResolveEnvironment> => {
    const snapshot = await lease.skillAdapterPort.getEnvironment();
    return {
      actualGameVersion: snapshot.gameVersion,
      environmentRevision: snapshot.environmentRevision,
      allowedNamespaces: [...allowedNamespaces],
      bindings: input.baseImplementations.entries.map((entry) => ({
        implementationId: entry.identity.implementationId,
        implementationVersion: entry.identity.implementationVersion,
        bindingKey: entry.identity.bindingKey,
        available: true,
      })),
      authorization: {
        grantRef: input.primaryGrantRef,
        allowedNamespaces: [...allowedNamespaces],
      },
      budget: input.resumeBudget ?? DEFAULT_RESUME_BUDGET,
    };
  };

  const observer = observerState;
  if (cognition.worldProvider !== undefined) {
    stopObservations = startObservationFeed({
      host: input.host,
      provider: cognition.worldProvider,
      scope: input.resourceScope,
      expectedAdapterId: input.module.descriptor.adapterId,
      world: {
        worldId: input.world.worldId,
        generation: input.world.generation,
      },
    onIngested: (result: WorldIngestionResult, batch: WorldObservationBatch) =>
      observer.push({
        kind: "observation_ingested",
        at: clock(),
        payload: { result, batch },
      }),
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
  }
  stopExecution = input.stores.l4.subscribe((event) => {
    observer.push({
      kind: `execution:${event.type}`,
      at: event.occurredAt,
      payload: event,
    });
  });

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
        "context__workspace keeps your active goal, checklist (3-6 short near-term steps), currentMethod, reusable anchors ([{label, location, note?}]), declared needs ([{resource, quantity, note?}]), and temporary detours visible in the runtime context tail without breaking prompt cache. Scope each workspace to ONE focused current-stage objective or project (never a multi-stage or whole-run roadmap copied from long-term identity): call operation:\"create\" for the current stage, update incrementally via operation:\"update\" (workspaceId + expectedRevision) with checklistOps (add, mark_done with evidence, mark_blocked, reopen, drop) and anchors/needs, and call operation:\"close\" when that stage finishes before creating a fresh workspace for the next stage. Keep summary brief—do not copy live state-snapshot coordinates or inventory into it; write ops return compact receipts (use operation:\"read\" for the full document). For side-trips, record your frontier in anchors and call setDetour (with resumeAnchorId) instead of overwriting your goal; call clearDetour when resuming. For multi-cell layouts, leveling pads, plots, enclosures, or 3D structures, load \"spatial-blueprint\" via system_tools__load for blueprint__design and blueprint__plan.",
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
        "Design, build, resume, and maintain multi-cell 3D spatial layouts (level pads/platforms, terraced or irrigated plots, enclosures, paths, structures, and frames): invoke blueprint__design to generate a validated 3D blueprint and ordered construction route via an isolated architect subagent, and use blueprint__plan to define, auto-reconcile against observed spatial memory, pause/resume across interruptions, or abandon.",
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
        "For any multi-cell layout, irrigated plot, terrain leveling pad, enclosure, or large 3D building (up to 16,384 cells, e.g. 16x16x16): call blueprint__design({ blueprintId, intent, siteBounds, availableMaterials?, constraints?, actorPosition? }) to have the isolated architect subagent inspect observed site terrain and game rules and persist a validated blueprint directory (geometry + route.phases + progress) on disk — or author small layouts directly with blueprint__plan(operation:\"define\"). To inspect a running, failed, or disconnected design subagent without submitting duplicate requests, call blueprint__design(operation:\"status\", jobId|blueprintId) or operation:\"list_jobs\". During construction, prefer blueprint__plan(operation:\"next_batch\", blueprintId, actorPosition?, maxCells?) to fetch small reachable work slices (default 8, max 16 cells) and auto-save per-phase progress without bloating context, or call operation:\"get_phase\" / \"reconcile\" to inspect phase details. For smooth continuous construction, discover any available batch-editing skill via capability__list(query:\"batch build\") and execute an entire reachable next_batch slice in ONE single batch call instead of placing one cell per turn. If interrupted (night/danger/resupply), call operation:\"pause\" and later operation:\"resume\" to recompute remaining work from live ground truth, or call operation:\"abandon\" / \"delete\" whenever you choose to drop the project.",
      documents: [],
    },
    documents: [],
  };
  const preloadedPackageIds = [
    ...new Set([
      "skill-access",
      "resource-access",
      "workspace-planning",
      ...(input.additionalPreloadedPackageIds ?? []),
    ]),
  ];
  const toolPackages =
    input.toolPackages ?? {
      mode: "progressive" as const,
      packages: [
        ...createReferenceToolPackages(),
        ...createCognitiveLearningToolPackages(),
        createSkillToolPackage(),
        workspacePlanningPackage,
        spatialBlueprintPackage,
        ...(input.additionalToolPackages ?? []),
      ],
      // Preload baseline skill/resource packages plus lightweight caller-supplied
      // packages while keeping fast (16k) and deliberate (64k) tool exposures
      // identical for prompt-cache stability. Raise schema/guidance limits so
      // on-demand system_tools__load of context-management, cognitive-learning,
      // or reflex succeeds without hitting the 8k default cap.
      preloadedPackageIds,
      limits: {
        maxGuidanceTokens: 2_800,
        maxQuickGuideChars: 6_000,
        maxSchemaTokens: 32_000,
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
  const readProgression = input.host.readProgression?.bind(input.host);
  const hasEphemeralObservations =
    readRunObservations !== undefined ||
    readProgression !== undefined ||
    cognition.readActiveBlueprints !== undefined ||
    input.readExternalSignals !== undefined;
  let activeHandles:
    | { resolveSkillRef(handle: string): SkillRef | undefined }
    | undefined;
  const runtimeOptions = {
    model: input.model,
    storage: input.stores.sessionStorage,
    prompts: input.prompts,
    profiles: input.profiles,
    ...(!hasEphemeralObservations
      ? {}
      : {
          // The host owns freshness and scope; composition maps neutral
          // observation, progression, and active blueprint facts into the
          // ephemeral per-call runtime context tail so system/tools/history
          // prefix caches stay intact.
          runObservations: {
            read: (): readonly ContextSignal[] => {
              const out: ContextSignal[] =
                readRunObservations === undefined
                  ? []
                  : readRunObservations().map((observation) => ({
                      id: observation.id,
                      kind: "observation" as const,
                      summary: observation.summary,
                      source:
                        observation.source ?? input.module.descriptor.adapterId,
                      createdAt: observation.observedAt,
                    }));
              const progression = readProgression?.();
              if (
                progression !== undefined &&
                (progression.status === "available" ||
                  progression.status === "partial") &&
                progression.total > 0
              ) {
                const trackParts = progression.tracks
                  .slice(0, 6)
                  .map((track) => `${track.label} ${track.reached}/${track.total}`)
                  .join("; ");
                const recent =
                  progression.recentUnlocks !== undefined &&
                  progression.recentUnlocks.length > 0
                    ? ` | recent: ${progression.recentUnlocks.slice(-3).join(", ")}`
                    : "";
                const partialTag =
                  progression.status === "partial" ? ", partial" : "";
                out.push({
                  id: "adapter:progression",
                  kind: "observation" as const,
                  summary: `Game progression (observed milestones${partialTag}, reference facts only — not mandatory goals): ${progression.reached}/${progression.total} reached${trackParts.length > 0 ? ` | ${trackParts}` : ""}${recent}`,
                  source: "game_progression",
                  createdAt: progression.observedAt,
                });
              }
              const activeBlueprints = cognition.readActiveBlueprints();
              const blueprintTail = formatActiveBlueprintsTail(activeBlueprints);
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
              const designJobs = cognition.readBlueprintDesignJobs();
              const designJobsTail = formatBlueprintDesignJobsTail(designJobs);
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
              if (input.readExternalSignals !== undefined) {
                for (const signal of input.readExternalSignals()) {
                  out.push(signal);
                }
              }
              return out;
            },
          },
        }),
    stateSnapshot: {
      ...(environmentFacts.stateSnapshot === undefined
        ? {}
        : { declaration: environmentFacts.stateSnapshot }),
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
          ...(input.onSignal === undefined
            ? {}
            : { onSignal: input.onSignal }),
        })(context),
        ...(input.additionalSources?.(context) ?? []),
      ],
      wakeupDelivery: input.stores.wakeupDelivery,
      onWakeupRunAccepted: (observation) =>
        observer.push({
          kind: "wakeup_run_accepted",
          at: clock(),
          payload: observation,
        }),
      onWakeupRunFinished: (observation) =>
        observer.push({
          kind: "wakeup_run_finished",
          at: clock(),
          payload: observation,
        }),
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
      tools: (executionRuntime: ExecutionRuntime, { handles }) => {
        activeHandles = handles;
        return createSkillExecutionTools({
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
          environmentFor: envFor,
          ...(input.shortActionWaitMs === undefined
            ? {}
            : { terminalWaitMs: input.shortActionWaitMs }),
          ...(input.additionalTools?.some(
            (tool) => tool.name === "skill__queue_next"
          )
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
          handles,
          clock,
        });
      },
    },
    tools: {
      initial: [
        ...skills.managementTools,
        ...cognition.tools,
        ...(input.additionalTools ?? []),
      ],
      accessPolicy:
        input.accessPolicy ?? createToolAccessPolicy(),
    },
    toolPackages,
    context: { ports: cognition.contextPorts },
    contextState:
      input.contextState ?? {
        enabled: true,
        workspace: {},
        projection: { minProjectedChars: 100 },
      },
    ...(input.reasoning === undefined
      ? {}
      : { reasoning: input.reasoning }),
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
    activeGrantAuthority = createSessionGrantAuthority(
      input.grants,
      sessionId
    );
    const standingOrderExecutor = async (
      request: StandingOrderExecutionRequest
    ): Promise<StandingOrderExecutionResult> => {
      const environment = await envFor();
      const resolved = await skills.resolver.resolve(
        request.skill,
        request.inputs,
        environment
      );
      if (resolved.status !== "resolved") {
        return {
          ok: false,
          code: "skill_unavailable",
          reason: resolved.status,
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
        return {
          ok: false,
          code: "material_failed",
          reason:
            error instanceof Error ? error.message : String(error),
        };
      }
      if (created.kind === "conflict") {
        return {
          ok: false,
          code: "duplicate_execution",
          reason: "the standing-order execution already exists",
        };
      }
      const executionId = `standing_${sessionId}_${request.orderId}_${request.triggerIndex}`;
      const outcome = await input.stores.l4.start({
        executionId,
        materialRef,
        adapter: lease.skillAdapterPort,
        grantAuthority,
      });
      return outcome.kind === "rejected"
        ? {
            ok: false,
            executionId,
            code: outcome.code,
            reason: outcome.reason,
          }
        : {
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
    const validateQueuedSkill = async (
      skill: SkillRef,
      inputs: Readonly<Record<string, unknown>>
    ): Promise<
      { readonly ok: true } | { readonly ok: false; readonly message: string }
    > => {
      const environment = await envFor();
      const resolved = await skills.resolver.resolve(skill, inputs, environment);
      if (resolved.status !== "resolved") {
        const first =
          resolved.diagnostics.find(
            (d) => d.path === "inputs" || d.path.startsWith("inputs.")
          ) ?? resolved.diagnostics[0];
        const detail =
          first === undefined ? "" : ` at ${first.path}: ${first.message}`;
        return {
          ok: false,
          message: `skill resolution ${resolved.status}${detail} (skill: ${skill.namespace}/${skill.skillId}@${skill.version})`,
        };
      }
      if (lease.skillAdapterPort.validateInputs !== undefined) {
        const root = resolved.description.root;
        const rootNode = resolved.description.nodes.find(
          (node) =>
            node.ref.namespace === root.namespace &&
            node.ref.skillId === root.skillId &&
            node.ref.version === root.version &&
            node.ref.contentHash === root.contentHash
        );
        if (rootNode?.kind === "base") {
          const check = await lease.skillAdapterPort.validateInputs({
            implementation: {
              registrationId: rootNode.base.registrationId,
              providerRegistrationRevision:
                rootNode.base.providerRegistrationRevision,
              bindingKey: rootNode.base.implementation.bindingKey,
              implementationId: rootNode.base.implementation.implementationId,
              implementationVersion:
                rootNode.base.implementation.implementationVersion,
            },
            inputs,
          });
          if (!check.valid) {
            const issue = check.issues[0];
            return {
              ok: false,
              message:
                issue === undefined
                  ? `adapter rejected inputs for ${skill.namespace}/${skill.skillId}@${skill.version}`
                  : `adapter rejected inputs at ${issue.path}: ${issue.message}`,
            };
          }
        }
      }
      return { ok: true };
    };
    const dispatchQueuedSkill = async (request: {
      readonly id: string;
      readonly skill: SkillRef;
      readonly inputs: Readonly<Record<string, unknown>>;
    }): Promise<StandingOrderExecutionResult> => {
      const environment = await envFor();
      const resolved = await skills.resolver.resolve(
        request.skill,
        request.inputs,
        environment
      );
      if (resolved.status !== "resolved") {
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
        return {
          ok: false,
          code: "material_failed",
          reason:
            error instanceof Error ? error.message : String(error),
        };
      }
      if (created.kind === "conflict") {
        return {
          ok: false,
          code: "duplicate_execution",
          reason: "the queued execution already exists",
        };
      }
      const executionId = `queued_${sessionId}_${request.id}`;
      const outcome = await input.stores.l4.start({
        executionId,
        materialRef,
        adapter: lease.skillAdapterPort,
        grantAuthority,
      });
      return outcome.kind === "rejected"
        ? {
            ok: false,
            executionId,
            code: outcome.code,
            reason: outcome.reason,
          }
        : {
            ok: true,
            executionId,
            status: outcome.status,
            summary: outcome.summary,
          };
    };
    const stopStandingOrderResults = input.stores.l4.subscribe((event) => {
      if (
        event.type !== "completed" &&
        event.type !== "failed" &&
        event.type !== "cancelled"
      ) {
        return;
      }
      if (event.executionId.startsWith(`standing_${sessionId}_`)) {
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
    return {
      runtime: runtimeInstance,
      sessionId,
      observer: observer.observer,
      record: (event) => observer.push(event),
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
      validateQueuedSkill,
      dispatchQueuedSkill,
      queuedExecutionResults: {
        subscribe(listener) {
          queuedResultListeners.add(listener);
          return () => {
            queuedResultListeners.delete(listener);
          };
        },
      },
      ...(restored === undefined ? {} : { restore: restored }),
      async close(closeOptions?: { readonly timeoutMs?: number }) {
        stopObservations?.();
        stopExecution?.();
        stopStandingOrderResults();
        standingOrderListeners.clear();
        queuedResultListeners.clear();
        try {
          await runtimeInstance.shutdown(
            closeOptions?.timeoutMs === undefined
              ? undefined
              : { timeoutMs: closeOptions.timeoutMs }
          );
        } finally {
          await observer.dispose();
        }
      },
    };
  } catch (error) {
    stopObservations?.();
    stopExecution?.();
    if (runtime !== undefined) {
      await runtime.shutdown().catch(() => undefined);
    }
    await observerState.dispose();
    await lease.gameAdapterPort.shutdown?.();
    throw error;
  }
}


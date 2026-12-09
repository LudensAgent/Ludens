import type {
  ContextPorts,
} from "@ludensagent/core/context/types.ts";
import type {
  ExecutionPort,
} from "@ludensagent/core/execution/types.ts";
import type {
  GameEventNormalizer,
  GameEventSource,
} from "@ludensagent/core/events/types.ts";
import { createCapabilityResolver } from "@ludensagent/core/extensions/capabilities.ts";
import { createContextPorts } from "@ludensagent/core/extensions/context-router.ts";
import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
import {
  createResourceService,
  type ExtensionViewInfo,
  type ResourceService,
  type ResourceView,
} from "@ludensagent/core/extensions/resources.ts";
import type {
  CapabilityDescriptor,
  CapabilityListInput,
  CapabilityPage,
  ResourceAccessContext,
  ResourceKind,
  ResourceBinding,
  ResourceProvider,
  ResourceQueryInput,
  ResourceQueryLimits,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
} from "@ludensagent/core/extensions/types.ts";
import {
  deriveExecutionBindingKey,
  invalidExtensionInput,
  parseResourceProvider,
  providerMatchesAccess,
  resolveResourceQueryLimits,
} from "@ludensagent/core/extensions/validation.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  RegisteredTool,
  ToolProviderPort,
} from "@ludensagent/core/tools/types.ts";

export interface GameAdapterManifest {
  adapterId: string;
  gameId: string;
  gameVersion?: string;
  extensionVersion: string;
  capabilities: string[];
  eventTypes: string[];
}

/**
 * Bounded, source-labelled initial context. It does not write prompts,
 * transcripts, or Active Context by itself.
 */
export interface AdapterInitialContext {
  summary: string;
  capabilities?: string[];
  gameVersion?: string;
}

export interface GameAdapterPort {
  readonly manifest: GameAdapterManifest;

  getToolProviders?(): ToolProviderPort[];
  getResourceProviders?(): ResourceProvider[];
  /**
   * Adapter-owned event source. The runtime creates a per-Session binding
   * around it; normalized signals must carry this Session and use the source
   * id as `GameSignal.source`.
   */
  getEventSource?(): GameEventSource;
  getEventNormalizer?(): GameEventNormalizer;
  getExecutionPort?(): ExecutionPort;
  getInitialContext?(): Promise<AdapterInitialContext>;

  /** Called once by the composition layer; nested providers are not re-initialized. */
  initialize?(): Promise<void>;
  shutdown?(): Promise<void>;
}

export type ExtensionChangeBlockerKind =
  | "active_run"
  | "inflight_query"
  | "inflight_tool"
  | "unresolved_execution"
  | "pending_delivery"
  | "pending_ref_sync"
  | "inspection_incomplete";

export interface ExtensionChangeBlocker {
  kind: ExtensionChangeBlockerKind;
  reference?: string;
  reason: string;
}

export interface ExtensionChange {
  sessionId: SessionId;
  adapterId?: string;
  releasesAdapter: boolean;
}

/**
 * Composition-owned admission seam. `commit` may only run inside a window
 * shared with Run/query/tool admission. P7 cannot invent that window itself.
 */
export interface ExtensionLifecycleGuard {
  tryExclusive<T>(
    change: ExtensionChange,
    commit: () => Promise<T>
  ): Promise<
    | { status: "applied"; value: T }
    | { status: "blocked"; blockers: ExtensionChangeBlocker[] }
  >;
}

export interface GameExtensionRegistryOptions {
  sessionId: SessionId;
  access: ResourceAccessContext;
  tools: ToolRegistry;
  limits?: Partial<ResourceQueryLimits>;

  /** Required for structural changes once a view has been committed. */
  lifecycleGuard?: ExtensionLifecycleGuard;

  clock?: () => number;
  generateRequestId?: () => string;
  adapterInitializeTimeoutMs?: number;

  /**
   * Provider ids that stay in the explicit resource view but are excluded
   * from automatic-retrieval ContextPorts. The composition uses this for
   * read-only views over caller-supplied P3 ports.
   */
  contextPortExcludedProviderIds?: readonly string[];

  resolveCapability?: (
    descriptor: CapabilityDescriptor
  ) => CapabilityDescriptor;
  onCleanupFailure?: (failure: {
    adapterId: string;
    error: unknown;
  }) => void;
}

export interface GameExtensionRegistry extends ResourceService {
  registerProvider(provider: ResourceProvider): Promise<void>;
  unregisterProvider(providerId: string): Promise<void>;

  registerAdapter(adapter: GameAdapterPort): Promise<void>;
  unregisterAdapter(adapterId: string): Promise<void>;
  retryCleanup(): Promise<void>;

  activate(adapterId: string): Promise<ExtensionViewInfo>;
  deactivate(): Promise<void>;
  /**
   * Committed view info, or null before the first commit. `adapterId` is
   * absent when only general-scope providers are committed.
   */
  getActive(): ExtensionViewInfo | null;

  /** Whether the committed view contains a provider of this kind. */
  hasProvider(kind: ResourceKind): boolean;

  getContextPorts(): ContextPorts;

  getEventSource(): GameEventSource | null;
  getEventNormalizer(): GameEventNormalizer | null;
  getExecutionPort(): ExecutionPort | null;

  shutdown(): Promise<void>;
}

interface OwnedTool {
  name: string;
  handler: RegisteredTool["handler"];
}

interface ActiveAdapter {
  adapter: GameAdapterPort;
  manifest: GameAdapterManifest;
  providers: ResourceProvider[];
  tools: OwnedTool[];
  eventSource?: GameEventSource;
  eventNormalizer?: GameEventNormalizer;
  executionPort?: ExecutionPort;
}

interface PendingCleanup {
  adapterId: string;
  adapter: GameAdapterPort;
  tools: OwnedTool[];
}

const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const MAX_TOOLS = 128;

function blockedError(blockers: ExtensionChangeBlocker[]): ExtensionError {
  return new ExtensionError(
    "activation_blocked",
    blockers.map((item) => item.reason).join("; ") ||
      "extension change is blocked",
    { details: { blockers } }
  );
}

function parseManifest(value: unknown): GameAdapterManifest {
  if (!isRecord(value)) {
    throw invalidExtensionInput("adapter manifest must be an object");
  }
  for (const field of [
    "adapterId",
    "gameId",
    "extensionVersion",
  ] as const) {
    if (!isNonEmptyString(value[field])) {
      throw invalidExtensionInput(
        `adapter manifest.${field} must be a non-empty string`
      );
    }
  }
  if (value.gameVersion !== undefined && typeof value.gameVersion !== "string") {
    throw invalidExtensionInput(
      "adapter manifest.gameVersion must be a string"
    );
  }
  if (!isStringArray(value.capabilities) || !isStringArray(value.eventTypes)) {
    throw invalidExtensionInput(
      "adapter manifest.capabilities and eventTypes must be string arrays"
    );
  }
  return {
    adapterId: value.adapterId as string,
    gameId: value.gameId as string,
    extensionVersion: value.extensionVersion as string,
    ...(value.gameVersion === undefined
      ? {}
      : { gameVersion: value.gameVersion }),
    capabilities: [...value.capabilities],
    eventTypes: [...value.eventTypes],
  };
}

function hasMethods(value: unknown, methods: readonly string[]): boolean {
  return (
    isRecord(value) &&
    methods.every((method) => typeof value[method] === "function")
  );
}

async function withTimeout(
  run: Promise<void> | undefined,
  timeoutMs: number,
  label: string
): Promise<void> {
  if (run === undefined) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new ExtensionError(
          "activation_failed",
          `${label} timed out after ${timeoutMs}ms`
        )
      );
    }, timeoutMs);
  });
  try {
    await Promise.race([run, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function toolNameConflict(name: string): ExtensionError {
  return new ExtensionError(
    "tool_name_conflict",
    `tool ${name} is already registered or duplicated in this adapter`
  );
}

/**
 * Per-binding extension registry. It owns resource visibility, tool
 * registration ownership, and the staged adapter lifecycle. It never writes a
 * Session, starts an execution, subscribes to an event source, or chooses a
 * goal. Structural changes require a composition-owned admission guard.
 */
export function createGameExtensionRegistry(
  options: GameExtensionRegistryOptions
): GameExtensionRegistry {
  if (!isRecord(options)) {
    throw invalidExtensionInput(
      "extension registry options must be an object"
    );
  }
  if (!isNonEmptyString(options.sessionId)) {
    throw invalidExtensionInput(
      "extension registry sessionId must be a non-empty string"
    );
  }
  if (!isNonEmptyString(options.access.principalKey)) {
    throw invalidExtensionInput(
      "extension registry access.principalKey is required"
    );
  }
  if (
    options.tools === undefined ||
    typeof options.tools.get !== "function" ||
    typeof options.tools.register !== "function"
  ) {
    throw invalidExtensionInput(
      "extension registry tools must provide a ToolRegistry"
    );
  }
  if (options.access.sessionId !== options.sessionId) {
    throw invalidExtensionInput(
      "extension registry access.sessionId must match sessionId"
    );
  }
  const initializeTimeoutMs =
    options.adapterInitializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  if (!isPositiveInteger(initializeTimeoutMs)) {
    throw invalidExtensionInput(
      "adapterInitializeTimeoutMs must be a positive integer"
    );
  }
  if (
    options.contextPortExcludedProviderIds !== undefined &&
    (!Array.isArray(options.contextPortExcludedProviderIds) ||
      !options.contextPortExcludedProviderIds.every(isNonEmptyString))
  ) {
    throw invalidExtensionInput(
      "contextPortExcludedProviderIds must be an array of non-empty strings"
    );
  }

  const access = options.access;
  const tools = options.tools;
  const limits = resolveResourceQueryLimits(options.limits);
  const clock = options.clock ?? (() => Date.now());
  const generateRequestId =
    options.generateRequestId ?? (() => `res_${clock()}_${Math.random()}`);
  const resolveCapability =
    options.resolveCapability ?? createCapabilityResolver(tools);

  const generalProviders = new Map<string, ResourceProvider>();
  const adapters = new Map<string, GameAdapterPort>();
  const pendingCleanup: PendingCleanup[] = [];
  const shutDownAdapters = new Set<string>();
  let active: ActiveAdapter | null = null;
  let generation = 0;
  let committed = false;
  let closed = false;
  let inflight = 0;

  const visibleProviders = (): ResourceProvider[] =>
    active === null
      ? [...generalProviders.values()]
      : [...generalProviders.values(), ...active.providers];

  const generalChange = (): ExtensionChange => ({
    sessionId: options.sessionId,
    ...(access.binding === undefined
      ? {}
      : { adapterId: access.binding.adapterId }),
    releasesAdapter: false,
  });

  const viewInfo = (): ExtensionViewInfo => ({
    generation,
    sessionId: options.sessionId,
    ...(active === null ? {} : { adapterId: active.manifest.adapterId }),
    ...(access.binding === undefined
      ? {}
      : { worldKey: access.binding.worldKey }),
    providerIds: visibleProviders().map((provider) => provider.id),
    toolNames: tools.list().map((tool) => tool.name),
    catalogRevision: String(generation),
  });

  let view: ResourceView = {
    generation: 0,
    providers: [],
    info: viewInfo(),
  };

  const service = createResourceService({
    access,
    view: () => view,
    limits,
    clock,
    generateRequestId,
    resolveCapability,
  });

  const commitView = (): void => {
    generation += 1;
    view = {
      generation,
      providers: visibleProviders(),
      info: viewInfo(),
    };
    committed = true;
  };

  const ensureOpen = (): void => {
    if (closed) {
      throw new ExtensionError(
        "activation_blocked",
        "extension registry is shut down"
      );
    }
  };

  const runChange = async <T>(
    change: ExtensionChange,
    commit: () => T,
    allowWithoutGuard: boolean
  ): Promise<T> => {
    ensureOpen();
    if (inflight > 0) {
      throw blockedError([
        {
          kind: "inflight_query",
          reason: "a resource query is still in flight",
        },
      ]);
    }
    const guard = options.lifecycleGuard;
    if (guard === undefined) {
      if (!allowWithoutGuard) {
        throw blockedError([
          {
            kind: "inspection_incomplete",
            reason:
              "no lifecycle guard is available; refusing a structural change",
          },
        ]);
      }
      return commit();
    }
    const result = await guard.tryExclusive(change, async () => commit());
    if (result.status === "blocked") {
      throw blockedError([...result.blockers]);
    }
    return result.value;
  };

  const removeOwnedTools = (owned: readonly OwnedTool[]): string[] => {
    const failures: string[] = [];
    for (const item of [...owned].reverse()) {
      const current = tools.get(item.name);
      if (current === undefined) {
        continue;
      }
      if (current.handler !== item.handler) {
        failures.push(
          `tool ${item.name} is no longer owned by this registration`
        );
        continue;
      }
      if (!tools.unregister(item.name)) {
        failures.push(`tool ${item.name} could not be unregistered`);
      }
    }
    return failures;
  };

  const shutdownAdapter = async (
    adapterId: string,
    adapter: GameAdapterPort
  ): Promise<unknown | undefined> => {
    if (adapter.shutdown === undefined) {
      return undefined;
    }
    try {
      await adapter.shutdown();
      return undefined;
    } catch (error) {
      options.onCleanupFailure?.({
        adapterId,
        error,
      });
      return error;
    }
  };

  const recordCleanup = (
    adapterId: string,
    adapter: GameAdapterPort,
    owned: readonly OwnedTool[]
  ): void => {
    // Callers route through retryCleanup when an entry already exists, so an
    // adapter never gets two pending entries.
    pendingCleanup.push({
      adapterId,
      adapter,
      tools: [...owned],
    });
  };

  const preflightAdapter = (
    adapter: GameAdapterPort,
    manifest: GameAdapterManifest,
    binding: ResourceBinding
  ): {
    providers: ResourceProvider[];
    tools: RegisteredTool[];
    eventSource?: GameEventSource;
    eventNormalizer?: GameEventNormalizer;
    executionPort?: ExecutionPort;
  } => {
    const resourceProviders = adapter.getResourceProviders?.() ?? [];
    if (!Array.isArray(resourceProviders)) {
      throw new ExtensionError(
        "activation_failed",
        "getResourceProviders must return an array"
      );
    }
    const seenProviders = new Set<string>();
    const providers = resourceProviders.map((provider) => {
      const parsed = parseResourceProvider(provider);
      if (parsed.scope === "adapter" && parsed.adapterId !== manifest.adapterId) {
        throw new ExtensionError(
          "binding_mismatch",
          `provider ${parsed.id} belongs to another adapter`
        );
      }
      if (
        seenProviders.has(parsed.id) ||
        generalProviders.has(parsed.id)
      ) {
        throw invalidExtensionInput(
          `duplicate provider id ${parsed.id}`
        );
      }
      seenProviders.add(parsed.id);
      return parsed;
    });

    const scratch = createToolRegistry();
    const toolProviders = adapter.getToolProviders?.() ?? [];
    if (!Array.isArray(toolProviders)) {
      throw new ExtensionError(
        "activation_failed",
        "getToolProviders must return an array"
      );
    }
    for (const toolProvider of toolProviders) {
      if (
        !isRecord(toolProvider) ||
        typeof toolProvider.getTools !== "function"
      ) {
        throw new ExtensionError(
          "activation_failed",
          "tool provider must provide getTools"
        );
      }
      const provided = toolProvider.getTools();
      if (!Array.isArray(provided)) {
        throw new ExtensionError(
          "activation_failed",
          "getTools must return an array"
        );
      }
      for (const tool of provided) {
        if (tools.get(tool.name) !== undefined) {
          throw toolNameConflict(tool.name);
        }
        try {
          scratch.register(tool);
        } catch {
          throw toolNameConflict(tool.name);
        }
      }
      if (scratch.list().length > MAX_TOOLS) {
        throw new ExtensionError(
          "activation_failed",
          `adapter registers more than ${MAX_TOOLS} tools`
        );
      }
    }
    const adapterTools = scratch.list();
    const hasLongRunning = adapterTools.some(
      (tool) => tool.executionMode === "long_running"
    );

    const eventSource = adapter.getEventSource?.();
    const eventNormalizer = adapter.getEventNormalizer?.();
    if ((eventSource === undefined) !== (eventNormalizer === undefined)) {
      throw new ExtensionError(
        "activation_failed",
        "event source and normalizer must be provided together"
      );
    }
    if (
      eventSource !== undefined &&
      !hasMethods(eventSource, ["subscribe"])
    ) {
      throw new ExtensionError(
        "activation_failed",
        "event source must provide subscribe"
      );
    }
    if (
      eventNormalizer !== undefined &&
      typeof eventNormalizer.normalize !== "function"
    ) {
      throw new ExtensionError(
        "activation_failed",
        "event normalizer must provide normalize"
      );
    }

    const executionPort = adapter.getExecutionPort?.();
    if (
      executionPort !== undefined &&
      !hasMethods(executionPort, [
        "start",
        "getStatus",
        "cancel",
        "subscribe",
      ])
    ) {
      throw new ExtensionError(
        "activation_failed",
        "execution port must provide start, getStatus, cancel, and subscribe"
      );
    }
    if (hasLongRunning && executionPort === undefined) {
      throw new ExtensionError(
        "activation_failed",
        "adapter declares long-running tools without an execution port"
      );
    }
    if (executionPort !== undefined) {
      if (
        deriveExecutionBindingKey(executionPort.binding) !==
        binding.executionBindingKey
      ) {
        throw new ExtensionError(
          "binding_mismatch",
          "execution port binding does not match the bound execution identity"
        );
      }
    }

    return {
      providers,
      tools: adapterTools,
      ...(eventSource === undefined ? {} : { eventSource }),
      ...(eventNormalizer === undefined ? {} : { eventNormalizer }),
      ...(executionPort === undefined ? {} : { executionPort }),
    };
  };

  const registerProvider = async (provider: ResourceProvider): Promise<void> => {
    ensureOpen();
    const parsed = parseResourceProvider(provider);
    if (
      parsed.scope === "adapter" &&
      parsed.adapterId !== access.binding?.adapterId
    ) {
      throw new ExtensionError(
        "binding_mismatch",
        `adapter-scoped provider ${parsed.id} does not match the bound adapter`
      );
    }
    if (
      generalProviders.has(parsed.id) ||
      active?.providers.some((item) => item.id === parsed.id) === true
    ) {
      throw invalidExtensionInput(`duplicate provider id ${parsed.id}`);
    }
    await runChange(
      generalChange(),
      () => {
        generalProviders.set(parsed.id, parsed);
        commitView();
      },
      !committed
    );
  };

  const unregisterProvider = async (providerId: string): Promise<void> => {
    ensureOpen();
    if (!generalProviders.has(providerId)) {
      return;
    }
    await runChange(
      generalChange(),
      () => {
        generalProviders.delete(providerId);
        commitView();
      },
      false
    );
  };

  const registerAdapter = async (adapter: GameAdapterPort): Promise<void> => {
    ensureOpen();
    if (!isRecord(adapter)) {
      throw invalidExtensionInput("adapter must be an object");
    }
    const manifest = parseManifest(adapter.manifest);
    if (adapters.has(manifest.adapterId)) {
      throw invalidExtensionInput(
        `adapter ${manifest.adapterId} is already registered`
      );
    }
    if (pendingCleanup.some((item) => item.adapterId === manifest.adapterId)) {
      throw new ExtensionError(
        "activation_failed",
        `adapter ${manifest.adapterId} still has pending cleanup`
      );
    }
    shutDownAdapters.delete(manifest.adapterId);
    adapters.set(manifest.adapterId, adapter);
  };

  const activate = async (
    adapterId: string
  ): Promise<ExtensionViewInfo> => {
    ensureOpen();
    const adapter = adapters.get(adapterId);
    if (adapter === undefined) {
      throw new ExtensionError(
        "adapter_not_found",
        `adapter ${adapterId} is not registered`
      );
    }
    if (active !== null) {
      throw blockedError([
        {
          kind: "inspection_incomplete",
          reason:
            "another adapter is active; deactivate it before activating a replacement",
        },
      ]);
    }
    if (pendingCleanup.some((item) => item.adapterId === adapterId)) {
      throw new ExtensionError(
        "activation_failed",
        `adapter ${adapterId} still has pending cleanup`
      );
    }
    if (access.binding === undefined) {
      throw new ExtensionError(
        "binding_mismatch",
        "adapter activation requires a bound world/execution identity"
      );
    }
    if (access.binding.adapterId !== adapterId) {
      throw new ExtensionError(
        "binding_mismatch",
        `adapter ${adapterId} does not match the bound adapter`
      );
    }
    const manifest = parseManifest(adapter.manifest);
    if (manifest.adapterId !== adapterId) {
      throw new ExtensionError(
        "binding_mismatch",
        `adapter ${adapterId} declared manifest identity ${manifest.adapterId}`
      );
    }
    let candidate: ReturnType<typeof preflightAdapter>;
    try {
      candidate = preflightAdapter(adapter, manifest, access.binding);
    } catch (error) {
      if (isExtensionError(error)) {
        throw error;
      }
      throw new ExtensionError(
        "activation_failed",
        `adapter preflight failed: ${errorMessage(error)}`,
        { cause: error }
      );
    }

    try {
      await withTimeout(
        adapter.initialize?.(),
        initializeTimeoutMs,
        "adapter initialize"
      );
    } catch (error) {
      const cleanup = await shutdownAdapter(adapterId, adapter);
      if (cleanup === undefined) {
        shutDownAdapters.add(adapterId);
      } else {
        recordCleanup(adapterId, adapter, []);
      }
      throw new ExtensionError("activation_failed", errorMessage(error), {
        cause: error,
        ...(cleanup === undefined
          ? {}
          : { details: { cleanupError: errorMessage(cleanup) } }),
      });
    }

    try {
      return await runChange(
        {
          sessionId: options.sessionId,
          adapterId,
          releasesAdapter: true,
        },
        () => {
          const owned: OwnedTool[] = [];
          try {
            for (const tool of candidate.tools) {
              tools.register(tool);
              owned.push({ name: tool.name, handler: tool.handler });
            }
          } catch (error) {
            const failures = removeOwnedTools(owned);
            if (failures.length > 0) {
              closed = true;
              throw new ExtensionError(
                "rollback_failed",
                `tool registration failed and rollback was incomplete: ${failures.join("; ")}`,
                { cause: error, details: { failures } }
              );
            }
            throw new ExtensionError(
              "activation_failed",
              `tool registration failed: ${errorMessage(error)}`,
              { cause: error }
            );
          }
          shutDownAdapters.delete(adapterId);
          active = {
            adapter,
            manifest,
            providers: candidate.providers,
            tools: owned,
            ...(candidate.eventSource === undefined
              ? {}
              : { eventSource: candidate.eventSource }),
            ...(candidate.eventNormalizer === undefined
              ? {}
              : { eventNormalizer: candidate.eventNormalizer }),
            ...(candidate.executionPort === undefined
              ? {}
              : { executionPort: candidate.executionPort }),
          };
          commitView();
          return view.info;
        },
        false
      );
    } catch (error) {
      const cleanup = await shutdownAdapter(adapterId, adapter);
      if (cleanup === undefined) {
        shutDownAdapters.add(adapterId);
      } else {
        recordCleanup(adapterId, adapter, []);
      }
      throw error;
    }
  };

  const deactivate = async (): Promise<void> => {
    ensureOpen();
    if (active === null) {
      return;
    }
    const current = active;
    let toolFailures: string[] = [];
    await runChange(
      {
        sessionId: options.sessionId,
        adapterId: current.manifest.adapterId,
        releasesAdapter: true,
      },
      () => {
        toolFailures = removeOwnedTools(current.tools);
        active = null;
        commitView();
      },
      false
    );
    const cleanup = await shutdownAdapter(
      current.manifest.adapterId,
      current.adapter
    );
    if (cleanup === undefined) {
      shutDownAdapters.add(current.manifest.adapterId);
    }
    if (toolFailures.length > 0 || cleanup !== undefined) {
      recordCleanup(
        current.manifest.adapterId,
        current.adapter,
        current.tools
      );
      throw new ExtensionError(
        "cleanup_failed",
        "adapter deactivated but cleanup was incomplete",
        {
          ...(cleanup === undefined
            ? {}
            : { cause: cleanup }),
          details: {
            toolFailures,
            ...(cleanup === undefined
              ? {}
              : { cleanupError: errorMessage(cleanup) }),
          },
        }
      );
    }
  };

  const unregisterAdapter = async (adapterId: string): Promise<void> => {
    ensureOpen();
    if (active?.manifest.adapterId === adapterId) {
      throw blockedError([
        {
          kind: "inspection_incomplete",
          reason: `adapter ${adapterId} is active; deactivate it first`,
        },
      ]);
    }
    const adapter = adapters.get(adapterId);
    if (adapter === undefined) {
      return;
    }
    adapters.delete(adapterId);
    if (pendingCleanup.some((item) => item.adapterId === adapterId)) {
      await retryCleanup();
      return;
    }
    if (shutDownAdapters.delete(adapterId)) {
      return;
    }
    const cleanup = await shutdownAdapter(adapterId, adapter);
    if (cleanup !== undefined) {
      recordCleanup(adapterId, adapter, []);
      throw new ExtensionError(
        "cleanup_failed",
        `adapter ${adapterId} was unregistered but shutdown failed`,
        { cause: cleanup }
      );
    }
  };

  const retryCleanup = async (): Promise<void> => {
    const remaining: PendingCleanup[] = [];
    let lastError: unknown;
    for (const item of pendingCleanup) {
      const failures = removeOwnedTools(item.tools);
      const cleanup = shutDownAdapters.has(item.adapterId)
        ? undefined
        : await shutdownAdapter(item.adapterId, item.adapter);
      if (failures.length > 0 || cleanup !== undefined) {
        remaining.push(item);
        lastError = cleanup ?? new Error(failures.join("; "));
      } else {
        shutDownAdapters.add(item.adapterId);
      }
    }
    pendingCleanup.splice(0, pendingCleanup.length, ...remaining);
    if (remaining.length > 0) {
      throw new ExtensionError(
        "cleanup_failed",
        "pending adapter cleanup is still incomplete",
        {
          ...(lastError === undefined ? {} : { cause: lastError }),
          details: {
            adapterIds: remaining.map((item) => item.adapterId),
          },
        }
      );
    }
  };

  const gatedService: ResourceService = {
    access,

    createCallContext: (signal) => service.createCallContext(signal),

    async query(input, call) {
      ensureOpen();
      inflight += 1;
      try {
        return await service.query(input, call);
      } finally {
        inflight -= 1;
      }
    },

    async read(request, call) {
      ensureOpen();
      inflight += 1;
      try {
        return await service.read(request, call);
      } finally {
        inflight -= 1;
      }
    },

    async listCapabilities(input, call) {
      ensureOpen();
      inflight += 1;
      try {
        return await service.listCapabilities(input, call);
      } finally {
        inflight -= 1;
      }
    },
  };

  let contextPortsCache:
    | { generation: number; ports: ContextPorts }
    | null = null;
  const getContextPorts = (): ContextPorts => {
    if (
      contextPortsCache === null ||
      contextPortsCache.generation !== generation
    ) {
      const excluded = new Set(
        options.contextPortExcludedProviderIds ?? []
      );
      const portProviders = view.providers.filter(
        (provider) => !excluded.has(provider.id)
      );
      contextPortsCache = {
        generation,
        ports: createContextPorts({
          service: gatedService,
          isAvailable: (source: ResourceKind): boolean =>
            portProviders.some(
              (provider) =>
                provider.kind === source &&
                providerMatchesAccess(access, provider)
            ),
          ...(excluded.size === 0
            ? {}
            : {
                providerIds: (source: ResourceKind): readonly string[] =>
                  portProviders
                    .filter(
                      (provider) =>
                        provider.kind === source &&
                        providerMatchesAccess(access, provider)
                    )
                    .map((provider) => provider.id),
              }),
        }),
      };
    }
    return contextPortsCache.ports;
  };

  const shutdown = async (): Promise<void> => {
    if (closed) {
      return;
    }
    let firstError: unknown;
    if (active !== null) {
      try {
        await deactivate();
      } catch (error) {
        // An admission refusal leaves the active adapter and its tools in
        // place. Keep the registry open so shutdown can be retried.
        if (!(isExtensionError(error) && error.code === "cleanup_failed")) {
          throw error;
        }
        firstError = error;
      }
    }
    const pendingIds = new Set(
      pendingCleanup.map((item) => item.adapterId)
    );
    for (const [adapterId, adapter] of adapters) {
      if (pendingIds.has(adapterId)) {
        continue;
      }
      if (shutDownAdapters.delete(adapterId)) {
        continue;
      }
      const cleanup = await shutdownAdapter(adapterId, adapter);
      if (cleanup !== undefined) {
        recordCleanup(adapterId, adapter, []);
        firstError ??= cleanup;
      }
    }
    closed = true;
    if (pendingCleanup.length > 0) {
      throw new ExtensionError(
        "cleanup_failed",
        "extension registry shutdown left pending adapter cleanup",
        {
          ...(firstError === undefined ? {} : { cause: firstError }),
          details: {
            adapterIds: pendingCleanup.map((item) => item.adapterId),
          },
        }
      );
    }
  };

  return {
    access,
    createCallContext: gatedService.createCallContext,
    query: gatedService.query,
    read: gatedService.read,
    listCapabilities: gatedService.listCapabilities,

    registerProvider,
    unregisterProvider,
    registerAdapter,
    unregisterAdapter,
    retryCleanup,

    async activate(adapterId) {
      return activate(adapterId);
    },
    async deactivate() {
      return deactivate();
    },
    getActive() {
      return committed ? view.info : null;
    },

    hasProvider(kind) {
      return view.providers.some((provider) => provider.kind === kind);
    },

    getContextPorts() {
      return getContextPorts();
    },

    getEventSource() {
      return active?.eventSource ?? null;
    },
    getEventNormalizer() {
      return active?.eventNormalizer ?? null;
    },
    getExecutionPort() {
      return active?.executionPort ?? null;
    },

    async shutdown() {
      return shutdown();
    },
  };
}

export type {
  CapabilityListInput,
  CapabilityPage,
  ResourceQueryInput,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
};

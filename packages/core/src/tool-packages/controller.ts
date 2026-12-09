import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import type { ToolCall, ToolResult } from "@ludensagent/core/protocol/message.ts";
import type { ToolExposureSnapshot, ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";
import { ToolPackageError } from "@ludensagent/core/tool-packages/errors.ts";
import {
  createToolExposureSnapshot,
  validateToolDisclosureLimits,
  type ToolExposureResult,
} from "@ludensagent/core/tool-packages/exposure.ts";
import {
  TOOL_PACKAGE_LIMITS,
  type ToolDisclosureLimits,
  type ToolDisclosureRunLimits,
  type ToolPackageCatalog,
  type ToolPackageDiscoveryRequest,
  type ToolPackageDiscoveryResult,
  type ToolPackageReadRequest,
  type ToolPackageReadResult,
  type ToolPackage,
} from "@ludensagent/core/tool-packages/types.ts";

export interface ToolDisclosureControllerOptions {
  /** Session-owned registration view. The controller never registers tools. */
  readonly registry: ToolRegistry;
  readonly catalog: ToolPackageCatalog;

  /** Always-visible tools; must include the management tools when enabled. */
  readonly residentToolNames?: readonly string[];

  /** Packages activated when a Run begins, before any model call. */
  readonly preloadedPackageIds?: readonly string[];

  readonly limits?: Partial<ToolDisclosureLimits>;
}

export interface ToolDisclosureBeginRunInput {
  readonly sessionId: SessionId;
  readonly runId: string;

  /** Effective ContextProfile constraints for this Run. */
  readonly limits?: ToolDisclosureRunLimits;
}

export interface ToolDisclosureBatch {
  readonly sessionId: SessionId;
  readonly runId: string;
  readonly calls: readonly ToolCall[];
  readonly results: readonly ToolResult[];
}

export interface ToolPackageLoadDecision {
  readonly status: "accepted_pending_commit" | "already_active";
  readonly packageId: string;
  readonly resolvedVersion: string;
  readonly addedToolNames: readonly string[];
  readonly effectiveAt: "next_model_call";
}

export interface ToolPackageUnloadDecision {
  readonly status: "accepted_pending_commit";
  readonly packageId: string;
  readonly removedToolNames: readonly string[];
  readonly effectiveAt: "next_model_call";
}

export interface ToolDisclosureController {
  beginRun(input: ToolDisclosureBeginRunInput): void;
  endRun(runId: string): void;

  /** Committed view for the currently active Run, if any. */
  currentSnapshot(): ToolExposureSnapshot | undefined;
  currentRunId(): string | undefined;

  /** Applies accepted changes only after their results are persisted. */
  commitBatch(batch: ToolDisclosureBatch): void;

  activePackageIds(runId: string): readonly string[] | undefined;

  discover(
    context: ToolCallContext,
    request: ToolPackageDiscoveryRequest
  ): ToolPackageDiscoveryResult;
  read(
    context: ToolCallContext,
    request: ToolPackageReadRequest
  ): ToolPackageReadResult;

  prepareLoad(
    context: ToolCallContext,
    packageId: string,
    version?: string
  ): ToolPackageLoadDecision;
  prepareUnload(
    context: ToolCallContext,
    packageId: string
  ): ToolPackageUnloadDecision;
}

interface PendingChange {
  readonly kind: "load" | "unload";
  readonly packageId: string;
  readonly version?: string;
  readonly toolCallId: string;
}

interface RunDisclosureState {
  readonly sessionId: SessionId;
  readonly runId: string;
  readonly active: Map<string, string>;
  readonly pending: PendingChange[];
  revision: number;
  readonly diagnostics: string[];
  readonly runLimits?: ToolDisclosureRunLimits;
}

function invalidConfiguration(message: string): never {
  throw new ToolPackageError("invalid_configuration", message);
}

function invalidScope(message: string): never {
  throw new ToolPackageError("invalid_scope", message);
}

function requireContext(context: unknown): ToolCallContext {
  if (
    !isRecord(context) ||
    !isNonEmptyString(context.sessionId) ||
    !isNonEmptyString(context.runId) ||
    !isNonEmptyString(context.toolCallId)
  ) {
    invalidScope("tool disclosure requires a bound ToolCallContext");
  }
  return context as unknown as ToolCallContext;
}

function requirePackageId(value: unknown): string {
  if (
    !isNonEmptyString(value) ||
    value.length > TOOL_PACKAGE_LIMITS.maxIdChars
  ) {
    throw new ToolPackageError(
      "invalid_scope",
      "packageId must be a bounded non-empty string"
    );
  }
  return value;
}

function requireVersion(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !isNonEmptyString(value) ||
    value.length > TOOL_PACKAGE_LIMITS.maxVersionChars
  ) {
    throw new ToolPackageError(
      "invalid_scope",
      "version must be a bounded non-empty string"
    );
  }
  return value;
}

function parseRunLimits(
  value: unknown
): ToolDisclosureRunLimits | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    invalidConfiguration("beginRun limits must be an object");
  }
  if (
    value.maxVisibleTools !== undefined &&
    !isPositiveInteger(value.maxVisibleTools)
  ) {
    invalidConfiguration(
      "beginRun limits.maxVisibleTools must be a positive integer"
    );
  }
  if (
    value.fixedTokens !== undefined &&
    (!isRecord(value.fixedTokens) ||
      !isPositiveInteger(value.fixedTokens.maxInputTokens) ||
      typeof value.fixedTokens.systemPrompt !== "string" ||
      typeof value.fixedTokens.baseRuntimeInstructions !== "string")
  ) {
    invalidConfiguration("beginRun limits.fixedTokens is invalid");
  }
  return {
    ...(value.maxVisibleTools === undefined
      ? {}
      : { maxVisibleTools: value.maxVisibleTools }),
    ...(value.fixedTokens === undefined
      ? {}
      : {
          fixedTokens: {
            maxInputTokens: value.fixedTokens.maxInputTokens as number,
            systemPrompt: value.fixedTokens.systemPrompt as string,
            baseRuntimeInstructions:
              value.fixedTokens.baseRuntimeInstructions as string,
          },
        }),
  };
}

function visibleNames(snapshot: ToolExposureSnapshot): Set<string> {
  return new Set(snapshot.definitions().map((tool) => tool.name));
}

function unavailableTools(
  pkg: ToolPackage,
  registry: ToolRegistry
): string[] {
  return pkg.manifest.toolNames.filter((name) => {
    const tool = registry.get(name);
    return (
      tool === undefined ||
      (tool.availability !== "available" && tool.availability !== "limited")
    );
  });
}

/**
 * Owns Run-scoped package activation. It prepares candidates during tool
 * execution and commits them only at the AgentLoop batch boundary.
 */
export function createToolDisclosureController(
  options: ToolDisclosureControllerOptions
): ToolDisclosureController {
  if (
    !isRecord(options) ||
    !isRecord(options.registry) ||
    !isRecord(options.catalog) ||
    typeof options.registry.snapshot !== "function" ||
    typeof options.registry.get !== "function" ||
    typeof options.catalog.get !== "function"
  ) {
    invalidConfiguration(
      "tool disclosure requires a registry and catalog"
    );
  }
  const residentToolNames = options.residentToolNames ?? [];
  if (!isStringArray(residentToolNames)) {
    invalidConfiguration("residentToolNames must be a string array");
  }
  const preloadedPackageIds = options.preloadedPackageIds ?? [];
  if (!isStringArray(preloadedPackageIds)) {
    invalidConfiguration("preloadedPackageIds must be a string array");
  }
  for (const packageId of preloadedPackageIds) {
    if (
      packageId.length === 0 ||
      packageId.length > TOOL_PACKAGE_LIMITS.maxIdChars
    ) {
      invalidConfiguration(
        "preloaded package ids must be bounded non-empty strings"
      );
    }
  }
  const limits = validateToolDisclosureLimits(options.limits);
  const registry = options.registry;
  const catalog = options.catalog;
  const states = new Map<string, RunDisclosureState>();
  let currentRunId: string | undefined;

  const buildExposure = (
    state: RunDisclosureState,
    active: ReadonlyMap<string, string>
  ): ToolExposureResult =>
    createToolExposureSnapshot({
      registry,
      catalog,
      residentToolNames,
      activePackageIds: [...active.keys()],
      revision: state.revision,
      diagnostics: state.diagnostics,
      ...(state.runLimits === undefined
        ? {}
        : { runLimits: state.runLimits }),
      limits,
    });

  /**
   * Package activation is monotonic for the controller's Session-composition
   * lifetime. A Run begins with what earlier Runs loaded, so a package the
   * Agent already disclosed does not disappear (and reorder the tool list) at
   * the next Run start. Only an explicit unload retires a package; preloads do
   * not resurrect it. This state is in memory: a restored Session creates a
   * new composition and starts from its preloads again.
   */
  const sessionActive = new Map<string, string>();
  const sessionRetired = new Set<string>();

  const activateSession = (packageId: string, version: string): void => {
    sessionActive.set(packageId, version);
    sessionRetired.delete(packageId);
  };

  const retireSession = (packageId: string): void => {
    sessionActive.delete(packageId);
    sessionRetired.add(packageId);
  };

  type PackageInspection =
    | { ok: true; pkg: ToolPackage }
    | { ok: false; reason: string };

  const inspectPackage = (
    packageId: string,
    expectedVersion?: string
  ): PackageInspection => {
    const pkg = catalog.get(packageId);
    if (pkg === undefined) {
      return { ok: false, reason: "no longer registered" };
    }
    if (
      expectedVersion !== undefined &&
      pkg.manifest.version !== expectedVersion
    ) {
      return {
        ok: false,
        reason: `version changed from ${expectedVersion} to ${pkg.manifest.version}`,
      };
    }
    const missing = unavailableTools(pkg, registry);
    if (missing.length > 0) {
      return {
        ok: false,
        reason: `tools unavailable: ${missing.join(", ")}`,
      };
    }
    return { ok: true, pkg };
  };

  /**
   * Adds a package to the Run view only when the Run's limits admit it.
   * Budget exhaustion is a diagnosed skip; any other configuration error is a
   * real failure and is rethrown.
   */
  const tryActivatePackage = (
    state: RunDisclosureState,
    pkg: ToolPackage,
    source: "session" | "preloaded"
  ): boolean => {
    const candidate = new Map(state.active);
    candidate.set(pkg.manifest.id, pkg.manifest.version);
    try {
      buildExposure(state, candidate);
    } catch (error) {
      if (
        error instanceof ToolPackageError &&
        error.code !== "budget_exceeded"
      ) {
        throw error;
      }
      const reason =
        error instanceof ToolPackageError
          ? `${error.code}: ${error.message}`
          : errorMessage(error);
      state.diagnostics.push(
        `${source} package ${pkg.manifest.id} skipped: ${reason}`
      );
      return false;
    }
    state.active.set(pkg.manifest.id, pkg.manifest.version);
    return true;
  };

  const seedFromSession = (state: RunDisclosureState): void => {
    for (const [packageId, version] of [...sessionActive]) {
      const inspection = inspectPackage(packageId, version);
      if (!inspection.ok) {
        sessionActive.delete(packageId);
        state.diagnostics.push(
          `session package ${packageId} skipped: ${inspection.reason}`
        );
        continue;
      }
      // A budget skip keeps the package in sessionActive so a later Run with
      // a larger budget can activate it without an explicit load.
      tryActivatePackage(state, inspection.pkg, "session");
    }
  };

  const appliedActive = (
    state: RunDisclosureState
  ): Map<string, string> => {
    const active = new Map(state.active);
    for (const change of state.pending) {
      if (change.kind === "load" && change.version !== undefined) {
        active.set(change.packageId, change.version);
      } else if (change.kind === "unload") {
        active.delete(change.packageId);
      }
    }
    return active;
  };

  const requireState = (
    context: ToolCallContext
  ): RunDisclosureState => {
    const state = states.get(context.runId);
    if (state === undefined || state.sessionId !== context.sessionId) {
      invalidScope(
        `run ${context.runId} has no active disclosure state in this Session`
      );
    }
    return state;
  };

  const beginRun = (input: ToolDisclosureBeginRunInput): void => {
    if (
      !isRecord(input) ||
      !isNonEmptyString(input.sessionId) ||
      !isNonEmptyString(input.runId)
    ) {
      invalidConfiguration("beginRun requires sessionId and runId");
    }
    if (states.has(input.runId)) {
      invalidConfiguration(`run ${input.runId} already has disclosure state`);
    }
    if (currentRunId !== undefined) {
      invalidConfiguration(
        `run ${currentRunId} is still active in this controller`
      );
    }
    const runLimits = parseRunLimits(input.limits);
    const state: RunDisclosureState = {
      sessionId: input.sessionId,
      runId: input.runId,
      active: new Map<string, string>(),
      pending: [],
      revision: 0,
      diagnostics: [],
      ...(runLimits === undefined ? {} : { runLimits }),
    };
    seedFromSession(state);
    for (const packageId of preloadedPackageIds) {
      // Preload is a Run-start default, not a load: it applies on every Run
      // until the package is active or explicitly retired.
      if (state.active.has(packageId) || sessionRetired.has(packageId)) {
        continue;
      }
      const inspection = inspectPackage(packageId);
      if (!inspection.ok) {
        state.diagnostics.push(
          `preloaded package ${packageId} skipped: ${inspection.reason}`
        );
        continue;
      }
      if (!tryActivatePackage(state, inspection.pkg, "preloaded")) {
        continue;
      }
      activateSession(
        inspection.pkg.manifest.id,
        inspection.pkg.manifest.version
      );
      state.revision += 1;
    }
    states.set(state.runId, state);
    currentRunId = state.runId;
  };

  const endRun = (runId: string): void => {
    states.delete(runId);
    if (currentRunId === runId) {
      currentRunId = undefined;
    }
  };

  return {
    beginRun,
    endRun,

    currentRunId() {
      return currentRunId;
    },

    currentSnapshot() {
      const state =
        currentRunId === undefined ? undefined : states.get(currentRunId);
      return state === undefined
        ? undefined
        : buildExposure(state, state.active).snapshot;
    },

    activePackageIds(runId) {
      const state = states.get(runId);
      return state === undefined ? undefined : [...state.active.keys()];
    },

    commitBatch(batch) {
      if (
        !isRecord(batch) ||
        !isNonEmptyString(batch.sessionId) ||
        !isNonEmptyString(batch.runId)
      ) {
        return;
      }
      const state = states.get(batch.runId);
      if (
        state === undefined ||
        state.sessionId !== batch.sessionId ||
        state.pending.length === 0
      ) {
        return;
      }
      const resultByCallId = new Map(
        batch.results.map((result) => [result.callId, result])
      );
      for (const call of batch.calls) {
        const index = state.pending.findIndex(
          (change) => change.toolCallId === call.id
        );
        if (index < 0) {
          continue;
        }
        const change = state.pending[index]!;
        const result = resultByCallId.get(call.id);
        if (result === undefined || result.status !== "completed") {
          continue;
        }
        if (change.kind === "load" && change.version !== undefined) {
          state.active.set(change.packageId, change.version);
          activateSession(change.packageId, change.version);
        } else if (change.kind === "unload") {
          state.active.delete(change.packageId);
          retireSession(change.packageId);
        }
        state.revision += 1;
      }
      state.pending.length = 0;
    },

    discover(context, request) {
      const call = requireContext(context);
      const state = requireState(call);
      return catalog.discover(request, {
        registry,
        activePackageIds: [...state.active.keys()],
      });
    },

    read(context, request) {
      const call = requireContext(context);
      const state = requireState(call);
      return catalog.read(request, {
        registry,
        activePackageIds: [...state.active.keys()],
      });
    },

    prepareLoad(context, packageId, version) {
      const call = requireContext(context);
      const state = requireState(call);
      const id = requirePackageId(packageId);
      const requestedVersion = requireVersion(version);
      const pkg = catalog.get(id);
      if (pkg === undefined) {
        throw new ToolPackageError(
          "not_found",
          `tool package was not found: ${id}`
        );
      }
      if (
        requestedVersion !== undefined &&
        requestedVersion !== pkg.manifest.version
      ) {
        throw new ToolPackageError(
          "version_mismatch",
          `tool package ${id} version ${requestedVersion} is not available`
        );
      }
      const pendingUnload = state.pending.some(
        (change) => change.kind === "unload" && change.packageId === id
      );
      if (
        state.active.get(id) === pkg.manifest.version &&
        !pendingUnload
      ) {
        return {
          status: "already_active",
          packageId: id,
          resolvedVersion: pkg.manifest.version,
          addedToolNames: [],
          effectiveAt: "next_model_call",
        };
      }
      const currentActive = appliedActive(state);
      if (currentActive.get(id) === pkg.manifest.version) {
        return {
          status: "accepted_pending_commit",
          packageId: id,
          resolvedVersion: pkg.manifest.version,
          addedToolNames: [],
          effectiveAt: "next_model_call",
        };
      }
      const missing = unavailableTools(pkg, registry);
      if (missing.length > 0) {
        throw new ToolPackageError(
          "unavailable",
          `tool package ${id} references unavailable tools: ${missing.join(", ")}`
        );
      }
      const candidate = new Map(currentActive);
      candidate.set(id, pkg.manifest.version);
      const currentView = buildExposure(state, currentActive);
      let candidateView: ToolExposureResult;
      try {
        candidateView = buildExposure(state, candidate);
      } catch (error) {
        if (
          error instanceof ToolPackageError &&
          error.code === "budget_exceeded"
        ) {
          const currentVisible =
            currentView.snapshot.definitions().length;
          const details = error.details ?? {};
          const compared: Array<[unknown, unknown]> = [
            [details.visibleTools, details.maxVisibleTools],
            [details.activePackages, details.maxActivePackages],
            [details.schemaTokens, details.maxSchemaTokens],
            [details.guidanceTokens, details.maxGuidanceTokens],
            [details.guidanceChars, details.maxQuickGuideChars],
            [details.fixedTokens, details.maxInputTokens],
          ];
          const exceeded = compared.find(
            ([attempted, limit]) =>
              typeof attempted === "number" && typeof limit === "number"
          );
          const requiredIncrement =
            exceeded === undefined
              ? undefined
              : (exceeded[0] as number) - (exceeded[1] as number);
          const activeIds = [...currentActive.keys()].sort();
          throw new ToolPackageError(
            "budget_exceeded",
            `${error.message}; currently ${currentVisible} visible tools; ` +
              `unload one of: ${activeIds.length === 0 ? "none" : activeIds.join(", ")}`,
            {
              details: {
                ...details,
                currentVisibleTools: currentVisible,
                ...(requiredIncrement === undefined
                  ? {}
                  : { requiredIncrement }),
                unloadablePackageIds: activeIds,
              },
            }
          );
        }
        throw error;
      }
      const currentNames = visibleNames(currentView.snapshot);
      const addedToolNames = candidateView.snapshot
        .definitions()
        .map((tool) => tool.name)
        .filter((name) => !currentNames.has(name));
      state.pending.push({
        kind: "load",
        packageId: id,
        version: pkg.manifest.version,
        toolCallId: call.toolCallId,
      });
      return {
        status: "accepted_pending_commit",
        packageId: id,
        resolvedVersion: pkg.manifest.version,
        addedToolNames,
        effectiveAt: "next_model_call",
      };
    },

    prepareUnload(context, packageId) {
      const call = requireContext(context);
      const state = requireState(call);
      const id = requirePackageId(packageId);
      if (catalog.get(id) === undefined) {
        throw new ToolPackageError(
          "not_found",
          `tool package was not found: ${id}`
        );
      }
      const pendingLoadIndex = state.pending.findIndex(
        (change) => change.kind === "load" && change.packageId === id
      );
      if (pendingLoadIndex >= 0) {
        state.pending.splice(pendingLoadIndex, 1);
        return {
          status: "accepted_pending_commit",
          packageId: id,
          removedToolNames: [],
          effectiveAt: "next_model_call",
        };
      }
      if (
        state.pending.some(
          (change) => change.kind === "unload" && change.packageId === id
        )
      ) {
        return {
          status: "accepted_pending_commit",
          packageId: id,
          removedToolNames: [],
          effectiveAt: "next_model_call",
        };
      }
      const currentActive = appliedActive(state);
      if (!currentActive.has(id)) {
        throw new ToolPackageError(
          "not_active",
          `tool package ${id} is not active in this Run`
        );
      }
      const candidate = new Map(currentActive);
      candidate.delete(id);
      const currentView = buildExposure(state, currentActive);
      const candidateView = buildExposure(state, candidate);
      const candidateNames = visibleNames(candidateView.snapshot);
      const removedToolNames = currentView.snapshot
        .definitions()
        .map((tool) => tool.name)
        .filter((name) => !candidateNames.has(name));
      state.pending.push({
        kind: "unload",
        packageId: id,
        toolCallId: call.toolCallId,
      });
      return {
        status: "accepted_pending_commit",
        packageId: id,
        removedToolNames,
        effectiveAt: "next_model_call",
      };
    },
  };
}

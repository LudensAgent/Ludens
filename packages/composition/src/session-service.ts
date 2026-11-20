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

import { join } from "node:path";

import type {
  AdapterHealth,
  AdapterHostInput,
  AdapterWorldIdentity,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludens/composition/adapter-module";
import type {
  AdapterCatalog,
  CatalogAdapterPackage,
  PackageLifecycle,
} from "@ludens/composition/packages";
import type { PackageRecord } from "@ludens/composition/packages/types";
import type {
  AgentProfile,
  PersistedSessionSpec,
  ProfileStore,
  SessionSpec,
  SessionSpecStore,
} from "@ludens/composition/profiles";
import { resolveMemoryPartition } from "@ludens/composition/profiles";
import { createPackageBaseImplementations } from "@ludens/composition/base-implementations";
import { validateConnection } from "@ludens/composition/connection-schema";
import { deriveEnvironmentBindingId } from "@ludens/composition/events";
import { createLeaseManager } from "@ludens/composition/lease";
import { createCompositionPrompts } from "@ludens/composition/prompts";
import {
  createSessionRuntime,
  type SessionObserver,
  type SessionRuntimeHandle,
} from "@ludens/composition/session-runtime";
import {
  createSessionStateStore,
  type SessionPhase,
  type SessionStateRecord,
  type SessionStateStore,
  type TimeInterval,
} from "@ludens/composition/session-state";
import type { DeploymentStores } from "@ludens/composition/stores";
import {
  SCHEDULE_WAKEUP_TOOL_NAME,
  createScheduleWakeupTool,
  createWakeupStore,
  type WakeupStore,
} from "@ludens/composition/wakeups";
import type { ContextSignal } from "@ludens/core/context";
import type { MindRuntimeRunInput } from "@ludens/core/runtime";
import {
  createFileWorkingContextPersistence,
  createWorkingContextStore,
  type WorkingContextStore,
} from "@ludens/core/context-state";
import type { ModelProvider } from "@ludens/core/providers";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
  type ReasoningProfileTemplate,
} from "@ludens/core/reasoning";
import type { ExecutionBindingRef } from "@ludens/execution";
import type { L3SpatialEnvironmentIdentity } from "@ludens/core/extensions";
import type { SessionId } from "@ludens/core/protocol";

export class SessionServiceError extends Error {
  readonly code:
    | "profile_not_found"
    | "profile_revision_mismatch"
    | "package_not_found"
    | "package_not_enabled"
    | "activation_failed"
    | "connection_invalid"
    | "invalid_configuration"
    | "invalid_phase"
    | "not_found"
    | "session_not_live"
    | "run_active"
    | "restore_failed";

  constructor(code: SessionServiceError["code"], message: string) {
    super(message);
    this.name = "SessionServiceError";
    this.code = code;
  }
}

export interface SessionServiceOptions {
  readonly dataDir: string;
  readonly stores: DeploymentStores;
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
  /** Injectable Workspace store; tests can force seeding failures. */
  readonly workspaceStoreFor?: (input: {
    readonly dataDir: string;
    readonly sessionKey: string;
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
}

export interface PauseOptions {
  /** Interrupt an active Run instead of waiting for it to finish. */
  readonly interrupt?: boolean;
}

export interface SessionDriverPort {
  readonly sessionId: SessionId;
  readonly runtime: SessionRuntimeHandle["runtime"];
  readonly observer: SessionObserver;
  drainSignals(): readonly ContextSignal[];
}

export interface SessionService {
  createSession(spec: SessionSpec): Promise<SessionStateRecord>;
  start(sessionKey: string): Promise<SessionStateRecord>;
  pause(sessionKey: string, options?: PauseOptions): Promise<SessionStateRecord>;
  resume(sessionKey: string): Promise<SessionStateRecord>;
  stop(sessionKey: string): Promise<SessionStateRecord>;
  /** Re-creates runtime state after a process restart. */
  restore(sessionKey: string): Promise<SessionStateRecord>;
  /** Facts collected while paused/offline; the next Run consumes them. */
  drainSignals(sessionKey: string): readonly ContextSignal[];
  /**
   * First-Run input for the Driver. Returns null once the operator brief was
   * delivered, including after a process restart.
   */
  openingRunInput(sessionKey: string): Promise<MindRuntimeRunInput | null>;
  /** Marks the operator brief as delivered; never re-injected afterwards. */
  markOpeningDelivered(sessionKey: string): Promise<void>;
  /** Records that a Driver-observed Run ended at the current clock. */
  recordRunFinished(sessionKey: string): Promise<void>;
  /** Re-reads adapter health and applies degraded/recovery transitions. */
  checkHealth(sessionKey: string): Promise<SessionStateRecord>;
  /** Current adapter connection facts for the Driver's heartbeat signal. */
  adapterHealth(sessionKey: string): AdapterHealth | null;
  get(sessionKey: string): Promise<SessionStateRecord | null>;
  list(): Promise<readonly SessionStateRecord[]>;
  /** Operator read view with adapter-declared secret fields redacted. */
  spec(sessionKey: string): Promise<PersistedSessionSpec | null>;
  /** Controlled seam for the Driver; the Session phase still gates Runs. */
  driverPort(sessionKey: string): Promise<SessionDriverPort | null>;
  close(): Promise<void>;
}

interface LiveSession {
  readonly handle: SessionRuntimeHandle;
  readonly host: GameAdapterHost;
  readonly spec: PersistedSessionSpec;
  readonly profile: AgentProfile;
  readonly module: CatalogAdapterPackage;
  readonly signals: ContextSignal[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function phaseError(sessionKey: string, phase: SessionPhase): SessionServiceError {
  return new SessionServiceError(
    "invalid_phase",
    `session ${sessionKey} is ${phase}`
  );
}

function mergeTemplate(
  base: ReasoningProfileTemplate,
  overrides?: Partial<ReasoningProfileTemplate>
): ReasoningProfileTemplate {
  return overrides === undefined ? base : { ...base, ...overrides };
}

function intervalEnd(
  intervals: readonly TimeInterval[],
  at: number
): readonly TimeInterval[] {
  return intervals.map((interval, index) =>
    index === intervals.length - 1 && interval.to === undefined
      ? { ...interval, to: at }
      : interval
  );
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
  const live = new Map<string, LiveSession>();
  const pauseTimeoutMs = options.pauseTimeoutMs ?? 30_000;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const wakeups =
    options.wakeups ?? createWakeupStore({ dataDir: options.dataDir });
  const workspaceStoreFor =
    options.workspaceStoreFor ??
    ((input: { readonly dataDir: string; readonly sessionKey: string }) =>
      createWorkingContextStore({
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

  const save = (
    record: SessionStateRecord,
    patch: Partial<SessionStateRecord> = {}
  ): Promise<SessionStateRecord> =>
    states.save(recordedAt(record, patch, clock()));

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

  const packageRecord = async (
    packageId: string
  ): Promise<PackageRecord> => {
    const detail = await options.lifecycle.inspect(packageId);
    if (detail.record === null) {
      throw new SessionServiceError(
        "package_not_found",
        `package ${packageId} is not installed`
      );
    }
    return detail.record;
  };

  const assertEnabled = async (packageId: string): Promise<void> => {
    const catalog = await options.lifecycle.listCatalog();
    const entry = catalog.find((item) => item.packageId === packageId);
    if (entry === undefined) {
      throw new SessionServiceError(
        "package_not_found",
        `package ${packageId} is not linked in the adapter catalog`
      );
    }
    if (entry.state !== "enabled") {
      throw new SessionServiceError(
        "package_not_enabled",
        `package ${packageId} is ${entry.state}`
      );
    }
  };

  const buildModels = (
    profile: AgentProfile
  ): ReturnType<typeof buildReasoningProfiles> =>
    buildReasoningProfiles({
      provider: profile.models.provider.providerId,
      models: {
        fast: profile.models.fast,
        deliberate: profile.models.deliberate,
      },
      fast: mergeTemplate(
        DEFAULT_FAST_REASONING_TEMPLATE,
        profile.models.fastTemplate
      ),
      deliberate: mergeTemplate(
        DEFAULT_DELIBERATE_REASONING_TEMPLATE,
        profile.models.deliberateTemplate
      ),
    });

  const assembleRuntime = async (
    record: SessionStateRecord,
    spec: PersistedSessionSpec
  ): Promise<LiveSession> => {
    if (
      record.profileId !== spec.profileId ||
      record.profileRevision !== spec.profileRevision ||
      record.packageId !== spec.packageId ||
      record.worldKey !== spec.worldKey ||
      record.memoryPartition.kind !== spec.memoryPartition.kind ||
      record.memoryPartition.profileId !== spec.memoryPartition.profileId ||
      (record.memoryPartition.kind === "world" &&
        spec.memoryPartition.kind === "world" &&
        record.memoryPartition.worldKey !== spec.memoryPartition.worldKey)
    ) {
      throw new SessionServiceError(
        "invalid_configuration",
        `session ${record.sessionKey} state does not match its persisted spec`
      );
    }
    const profile = await currentProfile(record);
    await assertEnabled(record.packageId);
    const moduleEntry = options.catalog.get(record.packageId);
    if (moduleEntry === undefined) {
      throw new SessionServiceError(
        "package_not_found",
        `package ${record.packageId} is not linked in the adapter catalog`
      );
    }
    validateConnection(moduleEntry.module.connectionSchema, spec.connection);
    const plan = await options.lifecycle.plan(record.packageId);
    if (!plan.ok) {
      throw new SessionServiceError(
        "activation_failed",
        `package ${record.packageId} cannot be activated: ${plan.code}`
      );
    }
    const recordState = await packageRecord(record.packageId);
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
      record.coreSessionId !== undefined || spec.brief?.goal === undefined
        ? undefined
        : [
            `[operator_suggested] ${spec.brief.goal!.description}`,
            ...(spec.brief.goal!.constraints ?? []).map(
              (constraint) => `[operator_constraint] ${constraint}`
            ),
          ].join("\n");
    let handle: SessionRuntimeHandle | undefined;
    try {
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
      const secret = (await options.profiles.getSecret(record.profileId)) ?? {};
      const model = await options.modelFor(profile, secret.apiKey);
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
      const workspaceStore: WorkingContextStore = workspaceStoreFor({
        dataDir: options.dataDir,
        sessionKey: record.sessionKey,
      });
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
        host,
        leaseManager: createLeaseManager(host),
        stores: options.stores,
        world: record.world,
        environment,
        binding,
        baseImplementations,
        contracts: plan.plan.contracts.map((entry) => entry.definition),
        resourceScope: { type: "agent", agentId: record.sessionKey },
        memoryScope: record.memoryPartition,
        profileId: profile.profileId,
        partition:
          record.memoryPartition.kind === "world"
            ? record.memoryPartition.worldKey
            : "shared",
        ...(spec.grants.allowedNamespaces.length === 0
          ? {}
          : { allowedNamespaces: spec.grants.allowedNamespaces }),
        contextState: {
          enabled: true,
          workspace: { store: workspaceStore },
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
            ...(options.generateId === undefined
              ? {}
              : { generateId: options.generateId }),
          }),
        ],
        additionalResidentToolNames: [SCHEDULE_WAKEUP_TOOL_NAME],
        model,
        prompts: createCompositionPrompts(profile.persona),
        profiles: buildModels(profile),
        session:
          record.coreSessionId === undefined
            ? { worldSessionId: record.sessionKey }
            : { sessionId: record.coreSessionId as SessionId },
        clock,
        ...(options.generateId === undefined
          ? {}
          : { generateId: options.generateId }),
      });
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
      return {
        handle,
        host,
        spec,
        profile,
        module: moduleEntry,
        signals: [],
      };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await host.shutdown().catch(() => undefined);
      throw error;
    }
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
    interrupt: boolean
  ): Promise<void> => {
    const sessionId = session.handle.sessionId;
    const deadline = clock() + pauseTimeoutMs;
    for (;;) {
      const status = await runtimeOf(session).getSessionStatus(sessionId);
      if (status.activeRun === undefined) {
        return;
      }
      if (interrupt) {
        await runtimeOf(session).interruptRun(
          sessionId,
          status.activeRun.runId,
          "operator_pause"
        );
      } else if (clock() >= deadline) {
        throw new SessionServiceError(
          "run_active",
          `session ${session.handle.sessionId} still has an active Run`
        );
      }
      await sleep(10);
    }
  };

  const closeRuntime = async (session: LiveSession): Promise<void> => {
    try {
      await session.handle.close();
    } finally {
      await session.host.shutdown().catch(() => undefined);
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
      await assertEnabled(rawSpec.packageId);
      const entry = options.catalog.get(rawSpec.packageId);
      if (entry === undefined) {
        throw new SessionServiceError(
          "package_not_found",
          `package ${rawSpec.packageId} is not linked in the adapter catalog`
        );
      }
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
      const partition = resolveMemoryPartition(profile, rawSpec.worldKey);
      const persisted = await specStore.create(rawSpec, {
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

    async start(sessionKey) {
      const record = await recordFor(sessionKey);
      if (record.phase !== "created") {
        throw phaseError(sessionKey, record.phase);
      }
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const starting = await save(record, { phase: "starting" });
      let session: LiveSession;
      try {
        session = await assembleRuntime(starting, persisted);
      } catch (error) {
        await recordFailure(starting, error);
        throw error;
      }
      live.set(sessionKey, session);
      return save(starting, {
        phase: "running",
        coreSessionId: session.handle.sessionId,
      });
    },

    async pause(sessionKey, pauseOptions = {}) {
      const record = await recordFor(sessionKey);
      if (record.phase !== "running" && record.phase !== "degraded") {
        throw phaseError(sessionKey, record.phase);
      }
      const session = requireLive(sessionKey);
      await waitForRunToFinish(session, pauseOptions.interrupt === true);
      await suspendRuntime(session);
      const now = clock();
      return save(record, {
        phase: "paused",
        pausedIntervals: [...record.pausedIntervals, { from: now }],
      });
    },

    async resume(sessionKey) {
      let record = await recordFor(sessionKey);
      if (record.phase !== "paused") {
        throw phaseError(sessionKey, record.phase);
      }
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const now = clock();
      const offline: TimeInterval = {
        from: record.lastObservedAt ?? record.updatedAt,
        to: now,
      };
      let session = live.get(sessionKey);
      if (session === undefined) {
        record = await save(record, { phase: "recovering" });
        try {
          session = await assembleRuntime(record, persisted);
        } catch (error) {
          await recordFailure(record, error);
          throw error;
        }
        live.set(sessionKey, session);
      } else {
        await restoreRuntime(session);
      }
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
      return save(record, {
        phase: "running",
        pausedIntervals,
        offlineIntervals: [...record.offlineIntervals, offline],
        coreSessionId: session.handle.sessionId,
      });
    },

    async stop(sessionKey) {
      const record = await recordFor(sessionKey);
      if (record.phase === "stopped") {
        return record;
      }
      const stopping = await save(record, { phase: "stopping" });
      const session = live.get(sessionKey);
      if (session !== undefined) {
        await runtimeOf(session).closeSession(session.handle.sessionId);
        await closeRuntime(session);
        live.delete(sessionKey);
      }
      return save(stopping, { phase: "stopped" });
    },

    async restore(sessionKey) {
      const record = await recordFor(sessionKey);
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
      const persisted = await options.specs.get(sessionKey);
      if (persisted === null) {
        throw new SessionServiceError(
          "not_found",
          `session ${sessionKey} has no spec`
        );
      }
      const recovering = await save(record, { phase: "recovering" });
      let session: LiveSession;
      try {
        session = await assembleRuntime(recovering, persisted);
      } catch (error) {
        const failed = await recordFailure(recovering, error);
        throw new SessionServiceError(
          "restore_failed",
          failed.lastError ?? "restore failed"
        );
      }
      live.set(sessionKey, session);
      const now = clock();
      const offline: TimeInterval = {
        from: record.lastObservedAt ?? record.updatedAt,
        to: now,
      };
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
        await suspendRuntime(session);
      }
      return save(recovering, {
        phase,
        coreSessionId: session.handle.sessionId,
        offlineIntervals: [...record.offlineIntervals, offline],
      });
    },

    drainSignals(sessionKey) {
      const session = live.get(sessionKey);
      if (session === undefined) {
        return [];
      }
      const signals = [...session.signals];
      session.signals.length = 0;
      return signals;
    },

    async checkHealth(sessionKey) {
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
        return save(record, {
          phase: "degraded",
          // The connection is still down; close this interval on recovery.
          offlineIntervals: [
            ...record.offlineIntervals,
            { from: record.lastObservedAt ?? record.updatedAt },
          ],
        });
      }
      if (record.phase === "degraded" && health.state === "ready") {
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
          offlineIntervals: intervalEnd(record.offlineIntervals, now),
        });
      }
      if (record.phase === "running" && health.state === "ready") {
        // A successful observation refreshes the point where a later
        // disconnection starts, instead of reusing the previous save time.
        return save(record);
      }
      return record;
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
      const entry = options.catalog.get(persisted.packageId);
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
        drainSignals: () => service.drainSignals(sessionKey),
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
        trigger: { type: "user_input", content: lines.join("\n") },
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

    async recordRunFinished(sessionKey) {
      const record = await recordFor(sessionKey);
      await states.save({
        ...record,
        lastRunEndedAt: clock(),
        updatedAt: clock(),
      });
    },

    async markOpeningDelivered(sessionKey) {
      const record = await recordFor(sessionKey);
      if (!record.briefDelivered) {
        await states.save({
          ...record,
          briefDelivered: true,
          updatedAt: clock(),
        });
      }
    },

    async close() {
      if (closing !== undefined) {
        return closing;
      }
      closing = (async () => {
        for (const [sessionKey, session] of [...live.entries()]) {
          await closeRuntime(session);
          live.delete(sessionKey);
          const record = await states.get(sessionKey);
          if (record !== null && record.phase !== "stopped") {
            await save(record);
          }
        }
      })();
      try {
        await closing;
      } finally {
        closing = undefined;
      }
    },
  };

  return service;
}

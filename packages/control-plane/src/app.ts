/**
 * Composition root for the control plane.
 *
 * It builds the deployment stores, adapter catalog, package lifecycle, F3
 * Profile/Session stores, provider store and operation registry, then exposes
 * their routes. Session runtime assembly remains F3's responsibility and is
 * wired in F4-T3.
 */

import { join } from "node:path";

import type {
  AdapterWorldIdentity,
  GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import { createSessionDriver, type SessionDriver } from "@ludensagent/composition/driver";
import {
  createAdapterCatalog,
  createAdmissionGate,
  createPackageLifecycle,
  createPackageStateStore,
  type AdapterCatalog,
  type AdmissionGate,
  type PackageLifecycle,
} from "@ludensagent/composition/packages";
import {
  createProfileStore,
  createSessionSpecStore,
  type AgentProfile,
  type ProfileStore,
  type SessionSpecStore,
} from "@ludensagent/composition/profiles";
import {
  createSessionBackupManager,
  type SessionBackupManager,
} from "@ludensagent/composition/session-backup";
import {
  createSessionService,
  type SessionService,
  type SessionServiceOptions,
} from "@ludensagent/composition/session-service";
import {
  createSessionStateStore,
  type SessionStateStore,
} from "@ludensagent/composition/session-state";
import {
  createSessionSupervisor,
  type SessionSupervisor,
  type SupervisorTimer,
} from "@ludensagent/composition/session-supervisor";
import {
  createDeploymentStores,
  type DeploymentStores,
  type HindsightStoresConfig,
} from "@ludensagent/composition/stores";
import { readSupervisionHealthSummary } from "@ludensagent/control-plane/daemon";
import { createDeploymentLockedClosureValidator } from "@ludensagent/composition/skills";
import { createWakeupStore } from "@ludensagent/composition/wakeups";
import {
  createExternalSignalChannelRegistry,
  type ExternalSignalChannelRegistry,
} from "@ludensagent/composition/external-signals";
import type { ModelProvider } from "@ludensagent/core/providers";
import { createOpenAiCompatibleProvider } from "@ludensagent/core/providers";
import {
  ControlPlaneConfigError,
  type ControlPlaneConfig,
} from "@ludensagent/control-plane/config";
import {
  CONTROL_PLANE_VERSION,
} from "@ludensagent/control-plane/api-types";
import { releaseVoxelMapReader } from "@ludensagent/control-plane/voxel-map-reader";
import type { AuditLog } from "@ludensagent/control-plane/audit";
import { createEventHub, type EventHub } from "@ludensagent/control-plane/event-hub";
import { createAdapterRoutes } from "@ludensagent/control-plane/adapters-routes";
import { createAuditRoutes } from "@ludensagent/control-plane/audit-routes";
import type { ControlRoute } from "@ludensagent/control-plane/http";
import {
  createOperationRegistry,
  type OperationRecord,
  type OperationRegistry,
} from "@ludensagent/control-plane/operations";
import { createProfileRoutes } from "@ludensagent/control-plane/profile-routes";
import { createProviderRoutes } from "@ludensagent/control-plane/provider-routes";
import {
  createProviderStore,
  isOfficialOpenAiBaseUrl,
  ProviderStoreError,
  type ProviderStore,
} from "@ludensagent/control-plane/providers";
import { createSessionEventProjector } from "@ludensagent/control-plane/session-events";
import {
  createSessionEvaluationManager,
  type SessionEvaluationManager,
} from "@ludensagent/control-plane/session-evaluation";
import { createSessionRoutes } from "@ludensagent/control-plane/session-routes";
import type { PluginInstallerSeams } from "@ludensagent/control-plane/plugin-installer";
import { createSetupRoutes } from "@ludensagent/control-plane/setup-routes";
import { createSessionStehStore } from "@ludensagent/control-plane/steh-telemetry";
import {
  createTokenUsageStore,
  type TokenUsageStore,
} from "@ludensagent/control-plane/token-usage";
import { createTokenUsageRoutes } from "@ludensagent/control-plane/token-usage-routes";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import { createRunEventProjector } from "@ludensagent/control-plane/run-events";
import { createStreamRoutes } from "@ludensagent/control-plane/stream-routes";
import {
  createStreamTicketStore,
  type StreamTicketStore,
} from "@ludensagent/control-plane/stream-tickets";

const CLOSED_PHASES: ReadonlySet<string> = new Set(["stopped", "failed"]);
const SHUTDOWN_RUN_TIMEOUT_MS = 30_000;
const SHUTDOWN_OPERATION_TIMEOUT_MS = 10_000;

export interface CreateControlPlaneAppOptions {
  readonly config: ControlPlaneConfig;
  readonly modules: readonly GameAdapterModule[];
  /** Trusted L6 provider identity for a package's knowledge. */
  readonly providerIdFor?: (packageId: string) => string;
  /** Injected for provider checks; defaults to global fetch. */
  readonly providerFetch?: typeof fetch;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
  /** Receives settled operation records for auditing/observability. */
  readonly onOperationFinished?: (record: OperationRecord) => Promise<void>;
  /** Test/composition seam for the per-Session Workspace store. */
  readonly workspaceStoreFor?: SessionServiceOptions["workspaceStoreFor"];
  /** SSE ring size per scope; defaults to 2000. */
  readonly eventBufferSize?: number;
  /** SSE keepalive interval; defaults to 15000 ms. */
  readonly streamHeartbeatMs?: number;
  /** Run-status projection poll interval; defaults to 500 ms. */
  readonly runPollMs?: number;
  /** Developer evaluation background poll interval; defaults to 30000 ms. */
  readonly evaluationPollMs?: number;
  /** Developer evaluation live-memory refresh interval; defaults to 60000 ms. */
  readonly evaluationLiveIntervalMs?: number;
  /** Shared operator audit log; operation completions are appended here. */
  readonly audit?: AuditLog;
  /** Test seam for observing Session state transitions during recovery. */
  readonly states?: SessionStateStore;
  /** Admission-gate drain timeout; defaults to the gate's own default. */
  readonly gateTimeoutMs?: number;
  /** Optional custom registry of external ambient signal channels. */
  readonly externalSignalChannels?: ExternalSignalChannelRegistry;
  /** Test seam for deterministic Session supervision timers. */
  readonly supervisorTimer?: SupervisorTimer;
  /** Mount `/api/v1/setup/*` routes (defaults to true). */
  readonly enableSetup?: boolean;
  /** Dynamic listen URL resolver reported by `/api/v1/setup/status`. */
  readonly listenUrl?: () => string;
  /** Test seam for setup plugin installation without live npm/network access. */
  readonly pluginSeams?: PluginInstallerSeams;
}

export interface ControlPlaneApp {
  readonly routes: readonly ControlRoute[];
  readonly stores: DeploymentStores;
  readonly catalog: AdapterCatalog;
  readonly lifecycle: PackageLifecycle;
  readonly gate: AdmissionGate;
  readonly profiles: ProfileStore;
  readonly specs: SessionSpecStore;
  readonly states: SessionStateStore;
  readonly providers: ProviderStore;
  readonly operations: OperationRegistry;
  readonly sessions: SessionService;
  readonly backups: SessionBackupManager;
  readonly driver: SessionDriver;
  readonly supervisor: SessionSupervisor;
  readonly events: EventHub;
  readonly streamTickets: StreamTicketStore;
  readonly externalSignalChannels: ExternalSignalChannelRegistry;
  readonly tokenUsage: TokenUsageStore;
  readonly evaluation: SessionEvaluationManager;
  /**
   * Reconciles Sessions whose last persisted phase was live (`running`,
   * `paused`, `degraded`, `recovering`, `starting`, `stopping`).
   * When `autoResume` is `false` (CLI `--no-recover`), stale live phases are
   * truthfully reconciled to `stopped` without starting any runtime or driver.
   */
  recoverSessions(options?: { readonly autoResume?: boolean }): Promise<
    readonly {
      readonly sessionKey: string;
      readonly phase?: string;
      readonly error?: string;
    }[]
  >;
  health(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function createControlPlaneApp(
  options: CreateControlPlaneAppOptions
): Promise<ControlPlaneApp> {
  const clock = options.clock ?? Date.now;
  const generateId = options.generateId;
  const catalog = await createAdapterCatalog(options.modules);
  let storesRef: DeploymentStores | undefined;
  // Resolve contracts and namespaces dynamically from the live catalog so
  // adapters registered via `/api/v1/setup/plugins/install` work immediately.
  const lockedClosureValidator = {
    validate(input: Parameters<ReturnType<typeof createDeploymentLockedClosureValidator>["validate"]>[0]) {
      return createDeploymentLockedClosureValidator({
        registry: () => {
          if (storesRef === undefined) {
            throw new Error("deployment registry is not initialized yet");
          }
          return storesRef.registry;
        },
        contracts: catalog.list().flatMap((entry) => entry.contracts),
        namespaces: catalog.list().map((entry) => entry.manifest.skillNamespace),
      }).validate(input);
    },
  };
  const sessionLockedClosureValidator = (sessionRegistry: DeploymentStores["registry"]) => ({
    validate(input: Parameters<ReturnType<typeof createDeploymentLockedClosureValidator>["validate"]>[0]) {
      return createDeploymentLockedClosureValidator({
        registry: () => sessionRegistry,
        contracts: catalog.list().flatMap((entry) => entry.contracts),
        namespaces: catalog.list().map((entry) => entry.manifest.skillNamespace),
      }).validate(input);
    },
  });
  const hindsightUrl = options.config.hindsightUrl?.trim();
  if (
    options.config.memoryBackend === "hindsight" &&
    (hindsightUrl === undefined || hindsightUrl.length === 0)
  ) {
    throw new ControlPlaneConfigError(
      'hindsightUrl is required when memoryBackend is "hindsight"'
    );
  }
  let activeHindsightConfig: HindsightStoresConfig | undefined =
    options.config.memoryBackend === "hindsight" && hindsightUrl !== undefined
      ? {
          baseUrl: hindsightUrl,
          budget: options.config.hindsightBudget,
          timeoutMs: options.config.hindsightTimeoutMs,
          cacheTtlMs: options.config.hindsightCacheTtlMs,
        }
      : undefined;
  const stores = await createDeploymentStores({
    dataDir: options.config.dataDir,
    clock,
    lockedClosureValidator,
    sessionLockedClosureValidator,
    hindsight: () => activeHindsightConfig,
  });
  storesRef = stores;
  let tokenUsageRef: TokenUsageStore | undefined;
  try {
    const stateStore = createPackageStateStore({
      path: join(options.config.dataDir, "deployment", "packages.json"),
    });
    await stateStore.open();
    const gate = createAdmissionGate(
      options.gateTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.gateTimeoutMs }
    );
    const profiles = createProfileStore({
      dataDir: options.config.dataDir,
      clock,
    });
    const specs = createSessionSpecStore({
      dataDir: options.config.dataDir,
      clock,
    });
    const states =
      options.states ??
      createSessionStateStore({ dataDir: options.config.dataDir });
    const providers = createProviderStore({
      dataDir: options.config.dataDir,
      ...(generateId === undefined ? {} : { generateId }),
    });
    await providers.open();
    const operations = createOperationRegistry({
      clock,
      ...(generateId === undefined ? {} : { generateId }),
    });
    if (options.onOperationFinished !== undefined) {
      const notify = options.onOperationFinished;
      operations.subscribe((record) => {
        if (record.status === "running") {
          return;
        }
        void notify(record).catch(() => undefined);
      });
    }

    const matchesVersion = (
      packageId: string,
      boundVersion: string | undefined,
      targetVersion: string | undefined
    ): boolean => {
      if (targetVersion === undefined) {
        return true;
      }
      if (boundVersion !== undefined) {
        return boundVersion === targetVersion;
      }
      // Legacy unpinned records belong to the oldest installed version slot of this package.
      const oldest = catalog.listVersions(packageId)[0];
      return oldest === undefined || oldest.packageVersion === targetVersion;
    };

    const isPackageInUse = async (
      packageId: string,
      packageVersion?: string,
      inUseOptions?: { readonly includeStopped?: boolean }
    ): Promise<boolean> => {
      const includeStopped = inUseOptions?.includeStopped === true;
      const records = await states.list();
      if (
        records.some(
          (record) =>
            record.packageId === packageId &&
            matchesVersion(packageId, record.adapterVersion, packageVersion) &&
            (includeStopped || !CLOSED_PHASES.has(record.phase))
        )
      ) {
        return true;
      }
      const persisted = await specs.list();
      return persisted.some(
        (spec) =>
          spec.packageId === packageId &&
          matchesVersion(packageId, spec.adapterVersion, packageVersion) &&
          (includeStopped ||
            !records.some((record) => record.sessionKey === spec.sessionKey))
      );
    };

    const lifecycle = createPackageLifecycle({
      catalog,
      stateStore,
      stores,
      providerIdFor:
        options.providerIdFor ?? ((packageId) => `${packageId}:knowledge`),
      gate,
      isPackageInUse,
      clock,
    });

    const wakeups = createWakeupStore({ dataDir: options.config.dataDir });
    const externalSignalChannels =
      options.externalSignalChannels ?? createExternalSignalChannelRegistry();
    const events = createEventHub({
      bufferSize: options.eventBufferSize ?? 2_000,
      clock,
    });
    const streamTickets = createStreamTicketStore({ clock });
    const modelFor = async (
      profile: AgentProfile,
      apiKey?: string
    ): Promise<ModelProvider> => {
      const providerId = profile.models.provider.providerId;
      const configured = providers.get(providerId);
      if (configured === null) {
        throw new ProviderStoreError(
          "not_found",
          `provider ${providerId} is not configured`
        );
      }
      // The Profile secret overrides the deployment-level Provider credential.
      const key = apiKey ?? (await providers.secret(providerId))?.apiKey;
      if (configured.kind === "deepseek" && key === undefined) {
        throw new ProviderStoreError(
          "invalid_input",
          "deepseek providers require an apiKey"
        );
      }
      const effectiveBaseUrl =
        profile.models.provider.baseUrl ?? configured.baseUrl;
      const officialOpenAi =
        configured.kind !== "deepseek" &&
        isOfficialOpenAiBaseUrl(effectiveBaseUrl);
      const provider = createOpenAiCompatibleProvider({
        id: providerId,
        baseUrl: effectiveBaseUrl,
        ...(key === undefined ? {} : { apiKey: key }),
        ...(configured.extraHeaders === undefined
          ? {}
          : { extraHeaders: { ...configured.extraHeaders } }),
        reasoningDialect:
          configured.kind === "deepseek" ? "deepseek" : "openai",
        defaultReasoning: { enabled: false },
        ...(officialOpenAi
          ? {
              apiMode: "responses" as const,
              promptCache: { key: true },
              serviceTier: "default" as const,
            }
          : {}),
        ...(options.providerFetch === undefined
          ? {}
          : { fetch: options.providerFetch }),
      });
      // The deliberate template enables reasoning without an effort; an
      // OpenAI-compatible wire call requires one. Default to "low" (DeepSeek
      // maps "medium" to "high", which causes excessive thinking latency);
      // operators can still override this via the Provider configuration.
      return {
        id: provider.id,
        ...(provider.capabilities === undefined
          ? {}
          : { capabilities: provider.capabilities }),
        async generate(request, signal) {
          const reasoning =
            request.reasoning?.enabled === true &&
            request.reasoning.effort === undefined
              ? {
                  ...request.reasoning,
                  effort: configured.reasoningEffort ?? "low",
                }
              : request.reasoning;
          return provider.generate(
            reasoning === request.reasoning
              ? request
              : { ...request, reasoning },
            signal
          );
        },
      };
    };
    const worldIdentityFor = (input: {
      readonly worldKey: string;
    }): AdapterWorldIdentity => ({
      worldKey: input.worldKey,
      worldId: input.worldKey,
      // Operator-declared, not inferred. The implicit value never binds a
      // production spatial space.
      generation: options.config.worldGeneration,
    });
    const sessions = createSessionService({
      dataDir: options.config.dataDir,
      stores,
      profiles,
      specs,
      states,
      catalog,
      lifecycle,
      modelFor,
      worldIdentityFor,
      wakeups,
      externalSignalChannels,
      clock,
      ...(generateId === undefined ? {} : { generateId }),
      ...(options.workspaceStoreFor === undefined
        ? {}
        : { workspaceStoreFor: options.workspaceStoreFor }),
    });
    await sessions.backfillLegacyAdapterVersions?.();
    const driver = createSessionDriver({
      service: sessions,
      wakeups,
      clock,
    });
    const steh = createSessionStehStore({ dataDir: options.config.dataDir });
    const sessionProviderIds = new Map<string, string>();
    const tokenUsage = createTokenUsageStore({
      dataDir: options.config.dataDir,
      resolveProviderId: (sessionKey) => sessionProviderIds.get(sessionKey),
      ...(options.config.tokenUsage === undefined
        ? {}
        : {
            enabled: options.config.tokenUsage.enabled,
            bucketMinutes: options.config.tokenUsage.bucketMinutes,
          }),
    });
    tokenUsageRef = tokenUsage;
    const projector = createSessionEventProjector({
      hub: events,
      steh,
      tokenUsage,
      adapterHealth: (sessionKey) => sessions.adapterHealth(sessionKey),
    });
    const attachSession = async (sessionKey: string): Promise<void> => {
      const port = await sessions.driverPort(sessionKey);
      if (port === null) {
        // A live Session without an observer cannot project its facts. Fail
        // the lifecycle action instead of reporting a successful start that a
        // console can never observe.
        throw new Error(`session ${sessionKey} has no runtime observer`);
      }
      const spec = await sessions.spec(sessionKey);
      if (spec !== null) {
        const profile = await profiles.get(spec.profileId);
        if (profile !== null) {
          sessionProviderIds.set(sessionKey, profile.models.provider.providerId);
        }
      }
      projector.observe(sessionKey, port.observer, {
        coreSessionId: port.sessionId,
      });
      evaluation.startWatching(sessionKey);
    };
    const evaluation = createSessionEvaluationManager({
      dataDir: options.config.dataDir,
      service: sessions,
      stores,
      catalog,
      events,
      clock,
      ...(options.evaluationPollMs === undefined
        ? {}
        : { pollIntervalMs: options.evaluationPollMs }),
      ...(options.evaluationLiveIntervalMs === undefined
        ? {}
        : { liveIntervalMs: options.evaluationLiveIntervalMs }),
    });
    const detachSession = (sessionKey: string): void => {
      evaluation.stopWatching(sessionKey);
      projector.detach(sessionKey);
      sessionProviderIds.delete(sessionKey);
    };
    const runEvents = createRunEventProjector({
      hub: events,
      states,
      stores,
      clock,
      ...(options.runPollMs === undefined ? {} : { pollMs: options.runPollMs }),
      adapterHealth: (sessionKey) => sessions.adapterHealth(sessionKey),
    });
    runEvents.start();
    const sessionLifecycleLocks = new Map<string, Promise<unknown>>();
    const serializeSession = <T>(
      sessionKey: string,
      action: () => Promise<T>
    ): Promise<T> => {
      const previous =
        sessionLifecycleLocks.get(sessionKey) ?? Promise.resolve();
      const run = previous.then(action, action);
      const settled = run.then(
        () => undefined,
        () => undefined
      );
      sessionLifecycleLocks.set(sessionKey, settled);
      void settled.finally(() => {
        if (sessionLifecycleLocks.get(sessionKey) === settled) {
          sessionLifecycleLocks.delete(sessionKey);
        }
      });
      return run;
    };
    const supervisor = createSessionSupervisor({
      service: sessions,
      driver,
      serialize: serializeSession,
      onSessionLive: attachSession,
      onSessionStopped: detachSession,
      onSessionState: (state, change) =>
        runEvents.observeState(state, change),
      clock,
      ...(options.supervisorTimer === undefined
        ? {}
        : { timer: options.supervisorTimer }),
      onEvent: (event) => {
        const sanitizedStatus = {
          ...event.status,
          lastFailure:
            event.status.lastFailure === null
              ? null
              : sanitizeOperatorError(event.status.lastFailure) ?? null,
        };
        const sanitizedDetail =
          event.detail === undefined
            ? null
            : sanitizeOperatorError(event.detail) ?? null;
        events.publish(
          "session.supervision",
          {
            sessionKey: event.sessionKey,
            event: event.event,
            status: sanitizedStatus,
            detail: sanitizedDetail,
          },
          { sessionKey: event.sessionKey }
        );
        if (
          options.audit !== undefined &&
          (event.event === "reconnected" ||
            event.event === "restarted" ||
            event.event === "recovery_failed" ||
            event.event === "exhausted" ||
            event.event === "non_retryable")
        ) {
          void options.audit
            .append({
              at: new Date(clock()).toISOString(),
              actor: "system:supervisor",
              action: `supervisor ${event.event}`,
              target: event.sessionKey,
              params: {
                attempt: sanitizedStatus.attempt,
                maxAttempts: sanitizedStatus.maxAttempts,
                totalRecoveries: sanitizedStatus.totalRecoveries,
                ...(sanitizedDetail === null ? {} : { detail: sanitizedDetail }),
              },
              result: {
                ok:
                  event.event === "reconnected" || event.event === "restarted",
                ...(event.event === "reconnected" || event.event === "restarted"
                  ? {}
                  : { code: event.event }),
              },
            })
            .catch(() => undefined);
        }
      },
    });
    operations.subscribe((record) => {
      const result =
        typeof record.result === "object" && record.result !== null
          ? (record.result as Record<string, unknown>)
          : null;
      if (options.audit !== undefined && record.status !== "running") {
        void options.audit
          .append({
            at: new Date(record.finishedAt ?? clock()).toISOString(),
            actor: record.actor,
            action: `operation ${record.kind}`,
            target: record.packageId,
            params: { operationId: record.operationId },
            result: {
              ok:
                record.status === "completed" &&
                (result === null || result["ok"] !== false),
              ...(record.status === "failed"
                ? { code: "operation_failed" }
                : result !== null && result["ok"] === false
                  ? { code: String(result["code"] ?? "operation_failed") }
                  : {}),
            },
          })
          .catch(() => undefined);
      }
      events.publish("package.lifecycle", {
        operationId: record.operationId,
        kind: record.kind,
        packageId: record.packageId,
        actor: record.actor,
        status: record.status,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt ?? null,
        error: sanitizeOperatorError(record.error) ?? null,
        result:
          result === null
            ? null
            : {
                ok: result["ok"] ?? null,
                code: result["ok"] === false ? result["code"] ?? null : null,
                step: result["step"] ?? null,
              },
      });
      events.publish("gate.state", {
        state: gate.state(),
        activeRuns: gate.activeRuns(),
      });
    });

    const backups = createSessionBackupManager({
      dataDir: options.config.dataDir,
      ludensVersion: CONTROL_PLANE_VERSION,
      memoryBackend: () =>
        activeHindsightConfig === undefined ? "sqlite" : "hindsight",
      stores,
      specs,
      states,
      catalog,
      lifecycle,
      clock,
      ...(generateId === undefined ? {} : { generateId }),
      suspendSupervision: (sessionKey) => supervisor.disarm(sessionKey),
      resumeSupervision: (sessionKey) => supervisor.arm(sessionKey),
      beforeReplaceSqlite: () => releaseVoxelMapReader(),
      stopSession: (sessionKey) =>
        serializeSession(sessionKey, async () => {
          supervisor.disarm(sessionKey);
          await driver.stop(sessionKey).catch(() => undefined);
          const stopped = await sessions.stop(sessionKey);
          detachSession(sessionKey);
          runEvents.observeState(stopped, "stop");
        }),
      startSession: (sessionKey) =>
        serializeSession(sessionKey, async () => {
          const started = await sessions.start(sessionKey);
          await attachSession(sessionKey);
          await driver.start(sessionKey, {
            waitForFirstRun: false,
            triggerInitialRun: true,
          });
          await supervisor.arm(sessionKey);
          runEvents.observeState(started, "start");
        }),
      rebindAdapterVersion: async (sessionKey, adapterVersion) => {
        if (sessions.rebindAdapterVersion === undefined) {
          throw new Error("session service does not support adapter version rebinding");
        }
        return sessions.rebindAdapterVersion(sessionKey, adapterVersion);
      },
    });

    const routes: ControlRoute[] = [
      ...(options.audit === undefined
        ? []
        : createAuditRoutes({ audit: options.audit })),
      ...createAdapterRoutes({
        lifecycle,
        catalog,
        operations,
        dataDir: options.config.dataDir,
        states,
        backups,
      }),
      ...createProviderRoutes({
        providers,
        profiles,
        ...(options.providerFetch === undefined
          ? {}
          : { fetch: options.providerFetch }),
      }),
      ...createProfileRoutes({ profiles, specs, states }),
      ...createSessionRoutes({
        service: sessions,
        driver,
        supervisor,
        backups,
        steh,
        evaluation,
        serialize: serializeSession,
        stores: { ...stores, profiles },
        catalog,
        dataDir: options.config.dataDir,
        clock,
        onSessionLive: attachSession,
        onSessionStopped: detachSession,
        onSessionState: (state, change) =>
          runEvents.observeState(state, change),
      }),
      ...createStreamRoutes({
        hub: events,
        tickets: streamTickets,
        sessions,
        ...(options.streamHeartbeatMs === undefined
          ? {}
          : { heartbeatMs: options.streamHeartbeatMs }),
      }),
      ...createTokenUsageRoutes({
        dataDir: options.config.dataDir,
        tokenUsage,
      }),
      ...(options.enableSetup === false
        ? []
        : createSetupRoutes({
            config: options.config,
            catalog,
            lifecycle,
            providers,
            profiles,
            specs,
            ...(options.listenUrl === undefined
              ? {}
              : { listenUrl: options.listenUrl }),
            ...(options.providerFetch === undefined
              ? {}
              : { fetch: options.providerFetch }),
            ...(options.pluginSeams === undefined
              ? {}
              : { pluginSeams: options.pluginSeams }),
            clock,
            onMemoryConfigChanged(next) {
              activeHindsightConfig =
                next.backend === "hindsight" ? next.hindsight : undefined;
            },
          })),
    ];

    let closed = false;
    return {
      routes,
      stores,
      catalog,
      lifecycle,
      gate,
      profiles,
      specs,
      states,
      providers,
      operations,
      sessions,
      backups,
      driver,
      supervisor,
      events,
      streamTickets,
      externalSignalChannels,
      tokenUsage,
      evaluation,
      async recoverSessions(recoverOptions?: { readonly autoResume?: boolean }) {
        const autoResume = recoverOptions?.autoResume !== false;
        const report: Array<{
          sessionKey: string;
          phase?: string;
          error?: string;
        }> = [];
        for (const record of await states.list()) {
          // A stop interrupted by process exit left a persisted `stopping`
          // phase with no live runtime. Completing it is the only truthful
          // recovery: the runtime is gone and the Session is not running.
          const isStaleLivePhase =
            record.phase === "running" ||
            record.phase === "paused" ||
            record.phase === "degraded" ||
            record.phase === "recovering" ||
            record.phase === "starting";
          if (record.phase === "stopping" || (!autoResume && isStaleLivePhase)) {
            try {
              const state = await sessions.stop(record.sessionKey);
              runEvents.observeState(state, "recover");
              report.push({
                sessionKey: record.sessionKey,
                phase: state.phase,
              });
            } catch (error) {
              report.push({
                sessionKey: record.sessionKey,
                error:
                  error instanceof Error ? error.message : String(error),
              });
            }
            continue;
          }
          if (!isStaleLivePhase) {
            continue;
          }
          try {
            const state = await sessions.restore(record.sessionKey);
            runEvents.observeState(state, "recover");
            if (state.phase === "running") {
              await attachSession(record.sessionKey);
              await driver.start(record.sessionKey, { waitForFirstRun: false });
              await supervisor.arm(record.sessionKey);
            }
            report.push({
              sessionKey: record.sessionKey,
              phase: state.phase,
            });
          } catch (error) {
            await supervisor
              .notifyError(record.sessionKey, error)
              .catch(() => undefined);
            report.push({
              sessionKey: record.sessionKey,
              error:
                error instanceof Error ? error.message : String(error),
            });
          }
        }
        return report;
      },
      async health() {
        const records = await states.list();
        const supervision = await readSupervisionHealthSummary(
          options.config.dataDir
        );
        return {
          packages: catalog.list().length,
          sessionCount: records.length,
          sessions: records.map((record) => ({
            sessionKey: record.sessionKey,
            phase: record.phase,
            packageId: record.packageId,
          })),
          gate: gate.state(),
          activeRuns: gate.activeRuns(),
          ...(supervision === null ? {} : { supervision }),
        };
      },
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        evaluation.close();
        await supervisor.close().catch(() => undefined);
        runEvents.close();
        projector.close();
        let closeTask: Promise<void> | undefined;
        const closeOnce = async (): Promise<void> => {
          if (closeTask === undefined) {
            closeTask = (async () => {
              try {
                const records = await states.list();
                await Promise.all(
                  records.map(async (record) => {
                    await Promise.race([
                      driver.stop(record.sessionKey),
                      new Promise<void>((resolve) => {
                        setTimeout(
                          resolve,
                          SHUTDOWN_RUN_TIMEOUT_MS
                        ).unref?.();
                      }),
                    ]).catch(() => undefined);
                  })
                );
                const idle = await operations.waitForIdle(
                  SHUTDOWN_OPERATION_TIMEOUT_MS
                );
                if (idle) {
                  operations.close();
                }
              } finally {
                try {
                  await sessions.close();
                } finally {
                  await stores.close();
                }
              }
            })();
          }
          try {
            await closeTask;
          } catch (error) {
            // Allow a retry when the first attempt stopped part-way.
            closeTask = undefined;
            throw error;
          }
        };
        try {
          // Closing the gate first stops new Runs while active Runs drain.
          await gate.runExclusive(closeOnce);
        } catch {
          // A gate timeout must not leave stores open during shutdown.
          await closeOnce();
        } finally {
          operations.close();
          await tokenUsage.close().catch(() => undefined);
        }
      },
    };
  } catch (error) {
    await tokenUsageRef?.close().catch(() => undefined);
    await stores.close().catch(() => undefined);
    throw error;
  }
}

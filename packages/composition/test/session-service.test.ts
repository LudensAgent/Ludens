import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Worker } from "node:worker_threads";

import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
  type AdapterCatalog,
  type OperatorRef,
  type PackageLifecycle,
} from "@ludensagent/composition/packages";
import type { AdapterEventSource, AdapterHostInput, GameAdapterHost, GameAdapterModule } from "@ludensagent/composition/adapter-module";
import type { MemoryPartitionScope } from "@ludensagent/composition/stores";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { createFileLearningOpportunityStore } from "@ludensagent/composition/learning-signals";
import { createWakeupStore } from "@ludensagent/composition/wakeups";
import { createGoalProgressTracker } from "@ludensagent/composition/goal-progress";
import { createReflexStore } from "@ludensagent/composition/reflex";
import {
  createProfileStore,
  createSessionSpecStore,
  type ProfileStore,
  type SessionSpec,
  type SessionSpecStore,
} from "@ludensagent/composition/profiles";
import {
  buildSessionReasoningProfiles,
  buildSessionRetrospectiveProfile,
  createLearningAwareModePolicy,
  createSessionHazardTracker,
  createSessionService,
  DEFAULT_RETROSPECTIVE_MAX_MODEL_CALLS,
  extractDisposalObservation,
  createSessionWorldLedger,
  DEFAULT_WORLD_LEDGER_WORKER_IDLE_MS,
  readSessionWorldLedgerSnapshot,
  DEFAULT_SESSION_FAILURE_ESCALATION_THRESHOLD,
  SessionServiceError,
  type SessionService,
  type SessionServiceOptions,
} from "@ludensagent/composition/session-service";
import {
  createSessionStateStore,
  type SessionStateRecord,
  type SessionStateStore,
} from "@ludensagent/composition/session-state";
import type { SessionObserver, StandingOrderExecutionResult } from "@ludensagent/composition/session-runtime";
import { CONTRACT_VERSION } from "@ludensagent/cognitive-resources/contracts";
import { createWorldModelProvider, type WorldAssertionObservation, type WorldIngestionResult, type WorldObservationBatch } from "@ludensagent/cognitive-resources/world";
import { createInMemoryWorldStore } from "@ludensagent/cognitive-resources/world/in-memory";
import {
  createFileWorkingContextPersistence,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  resolveSuspendedStages,
} from "@ludensagent/core/context-state";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol";
import type { TranscriptEntry } from "@ludensagent/core/session";
import { REFERENCE } from "./packages-fixtures.ts";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import type { RegistryContext } from "@ludensagent/capabilities/registry";
import { createDeploymentLockedClosureValidator } from "@ludensagent/composition/skills";
import {
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";

const PACKAGE_ID = "ludens.gridworld";
const OPERATOR: OperatorRef = { actorId: "operator", source: "test" };

function stopResponse(): ModelResponse {
  return {
    finishReason: "stop",
    content: "done",
    metadata: { providerId: "fake", model: "fast-model" },
  };
}

async function waitForActiveRun(
  fx: Fixture,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    const status = await port.runtime.getSessionStatus(port.sessionId);
    if (status.activeRun !== undefined) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for an active Run");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function stopModel(): ModelProvider {
  return {
    id: "fake",
    async generate(): Promise<ModelResponse> {
      return stopResponse();
    },
  };
}

function observableModule(
  hosts: GameAdapterHost[],
  options: {
    readonly eventSource?: AdapterEventSource;
    readonly stripEventSource?: boolean;
    readonly corruptEnvironmentFacts?: boolean;
    readonly secretFields?: readonly string[];
    readonly onBaseInvoke?: () => void;
    readonly resourceMetrics?: import("@ludensagent/core/context-state").ResourceMetricCatalog;
    readonly moduleOverrides?: Partial<GameAdapterModule>;
    readonly bindRetrospectiveHook?: GameAdapterHost["bindRetrospectiveHook"];
    readonly spatialFacts?: GameAdapterHost["spatialFacts"];
    readonly omitInitialDimension?: boolean;
  } = {}
): GameAdapterModule {
  return {
    ...REFERENCE,
    ...(options.moduleOverrides ?? {}),
    ...(options.secretFields === undefined
      ? {}
      : { secretFields: options.secretFields }),
    async createHost(input) {
      const host = await REFERENCE.createHost(input);
      hosts.push(host);
      return new Proxy(host, {
        get(target, property, receiver) {
          if (
            property === "bindRetrospectiveHook" &&
            options.bindRetrospectiveHook !== undefined
          ) {
            return options.bindRetrospectiveHook;
          }
          if (
            property === "spatialFacts" &&
            options.spatialFacts !== undefined
          ) {
            return options.spatialFacts;
          }
          if (property === "eventSource" && options.eventSource) return options.eventSource;
          if (property === "eventSource" && options.stripEventSource === true) {
            return undefined;
          }
          if (
            property === "readEnvironmentIdentity" &&
            (options.corruptEnvironmentFacts === true ||
              options.resourceMetrics !== undefined ||
              options.omitInitialDimension === true)
          ) {
            return async () => {
              const base = await target.readEnvironmentIdentity();
              const next = {
                ...base,
                ...(options.corruptEnvironmentFacts === true ? { gameId: "other-game" } : {}),
                ...(options.resourceMetrics === undefined ? {} : { resourceMetrics: options.resourceMetrics }),
              };
              if (options.omitInitialDimension === true) {
                const { dimension: _dropped, ...withoutDimension } = next;
                return withoutDimension;
              }
              return next;
            };
          }
          if (property === "openLease") {
            return (binding: Parameters<GameAdapterHost["openLease"]>[0]) => {
              const lease = target.openLease(binding);
              if (options.onBaseInvoke === undefined) {
                return lease;
              }
              const port = lease.skillAdapterPort;
              return {
                ...lease,
                skillAdapterPort: {
                  ...port,
                  async getBaseImplementation(identity: never) {
                    const implementation = await port.getBaseImplementation(
                      identity
                    );
                    if (implementation === null) {
                      return null;
                    }
                    return {
                      ...implementation,
                      async invoke(request: never) {
                        options.onBaseInvoke?.();
                        return implementation.invoke(request);
                      },
                    };
                  },
                },
              };
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}

interface Fixture {
  readonly dir: string;
  readonly dataDir: string;
  readonly stores: Awaited<ReturnType<typeof createDeploymentStores>>;
  readonly lifecycle: PackageLifecycle;
  readonly catalog: AdapterCatalog;
  readonly profiles: ProfileStore;
  readonly specs: SessionSpecStore;
  readonly states: SessionStateStore;
  readonly hosts: GameAdapterHost[];
  readonly now: { value: number };
  readonly skillCalls: { count: number };
  setModel(factory: () => ModelProvider | Promise<ModelProvider>): void;
  service: SessionService;
  cleanup(): Promise<void>;
  newService(): SessionService;
}

async function fixture(
  options: {
    readonly eventSource?: AdapterEventSource;
    readonly enable?: boolean;
    readonly memoryProvider?: (
      scope: MemoryPartitionScope
    ) => import("@ludensagent/cognitive-resources/memory").MemoryProvider;
    readonly modelFor?: () => ModelProvider | Promise<ModelProvider>;
    readonly onReflexTriggered?: (sessionKey: string) => void;
    readonly onReflexError?: (sessionKey: string, error: unknown) => void;
    readonly bindingFor?: (input: {
      readonly adapterId: string;
      readonly worldKey: string;
      readonly sessionKey: string;
    }) => { readonly portId: string; readonly scopeId: string };
    readonly worldIdentityFor?: (input: {
      readonly worldKey: string;
      readonly connection: unknown;
      readonly profileId: string;
    }) => { readonly worldKey: string; readonly worldId: string; readonly generation: string };
    readonly generateId?: (prefix: string) => string;
    readonly stripEventSource?: boolean;
    readonly corruptEnvironmentFacts?: boolean;
    readonly secretFields?: readonly string[];
    readonly observeSkillCalls?: boolean;
    readonly worldLedgerFileFor?: (worldKey: string) => string | undefined;
    readonly workspaceStoreFor?: SessionServiceOptions["workspaceStoreFor"];
    readonly hostFactory?: (input: {
      readonly module: GameAdapterModule;
      readonly host: unknown;
    }) => Promise<GameAdapterHost>;
    readonly hostDataDirFor?: (input: {
      readonly adapterId: string;
      readonly worldKey: string;
      readonly sessionKey: string;
    }) => string;
    readonly lifecycle?: (real: PackageLifecycle) => PackageLifecycle;
    readonly lockedClosureValidator?: boolean;
    readonly wrapL4?: (
      l4: Awaited<ReturnType<typeof createDeploymentStores>>["l4"]
    ) => Awaited<ReturnType<typeof createDeploymentStores>>["l4"];
    readonly resourceMetrics?: import("@ludensagent/core/context-state").ResourceMetricCatalog;
    readonly moduleOverrides?: Partial<GameAdapterModule>;
    readonly bindRetrospectiveHook?: GameAdapterHost["bindRetrospectiveHook"];
    readonly spatialFacts?: GameAdapterHost["spatialFacts"];
    readonly omitInitialDimension?: boolean;
  } = {}
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-service-"));
  const dataDir = join(dir, "data");
  const validatorHolder: {
    validator?: ReturnType<typeof createDeploymentLockedClosureValidator>;
  } = {};
  const rawStores = await createDeploymentStores({
    dataDir,
    ...(options.memoryProvider === undefined
      ? {}
      : { memoryProvider: options.memoryProvider }),
    ...(options.lockedClosureValidator === true
      ? {
          lockedClosureValidator: {
            validate: (input) =>
              validatorHolder.validator === undefined
                ? Promise.resolve({ status: "unavailable", reason: "not ready" })
                : validatorHolder.validator.validate(input),
          },
        }
      : {}),
  });
  const stores =
    options.wrapL4 === undefined
      ? rawStores
      : { ...rawStores, l4: options.wrapL4(rawStores.l4) };
  if (options.lockedClosureValidator === true) {
    validatorHolder.validator = createDeploymentLockedClosureValidator({
      registry: () => stores.registry,
      contracts: GRIDWORLD_CONTRACTS,
      namespaces: ["gridworld"],
    });
  }
  const hosts: GameAdapterHost[] = [];
  const skillCalls = { count: 0 };
  const catalog = await createAdapterCatalog([
    observableModule(hosts, {
      eventSource: options.eventSource,
      ...(options.stripEventSource === undefined
        ? {}
        : { stripEventSource: options.stripEventSource }),
      ...(options.secretFields === undefined
        ? {}
        : { secretFields: options.secretFields }),
      ...(options.corruptEnvironmentFacts === undefined
        ? {}
        : { corruptEnvironmentFacts: options.corruptEnvironmentFacts }),
      ...(options.observeSkillCalls === true
        ? { onBaseInvoke: () => (skillCalls.count += 1) }
        : {}),
      ...(options.resourceMetrics === undefined
        ? {}
        : { resourceMetrics: options.resourceMetrics }),
      ...(options.moduleOverrides === undefined
        ? {}
        : { moduleOverrides: options.moduleOverrides }),
      ...(options.bindRetrospectiveHook === undefined
        ? {}
        : { bindRetrospectiveHook: options.bindRetrospectiveHook }),
      ...(options.spatialFacts === undefined
        ? {}
        : { spatialFacts: options.spatialFacts }),
      ...(options.omitInitialDimension === undefined
        ? {}
        : { omitInitialDimension: options.omitInitialDimension }),
    }),
  ]);
  const stateStore = createPackageStateStore({
    path: join(dataDir, "deployment", "packages.json"),
  });
  await stateStore.open();
  const realLifecycle = createPackageLifecycle({
    catalog,
    stateStore,
    stores: { registry: stores.registry, knowledge: stores.knowledge },
    providerIdFor: () => PACKAGE_ID,
  });
  const lifecycle =
    options.lifecycle === undefined
      ? realLifecycle
      : options.lifecycle(realLifecycle);
  const installed = await lifecycle.install(PACKAGE_ID, OPERATOR);
  assert.equal(installed.ok, true);
  if (options.enable !== false) {
    const enabled = await realLifecycle.enable(PACKAGE_ID, OPERATOR);
    assert.equal(enabled.ok, true);
  }
  const profiles = createProfileStore({ dataDir });
  const specs = createSessionSpecStore({ dataDir });
  const states = createSessionStateStore({ dataDir });
  const now = { value: 1_000 };
  let modelFactory = options.modelFor ?? (() => stopModel());
  const makeService = (): SessionService =>
    createSessionService({
      dataDir,
      stores,
      profiles,
      specs,
      states,
      catalog,
      lifecycle,
      modelFor: () => modelFactory(),
      worldLedgerFileFor: options.worldLedgerFileFor,
      workspaceStoreFor: options.workspaceStoreFor,
      worldIdentityFor:
        options.worldIdentityFor ??
        (({ worldKey }) => ({
          worldKey,
          worldId: worldKey,
          generation: "gen-1",
        })),
      clock: () => now.value,
      pauseTimeoutMs: 500,
      ...(options.bindingFor === undefined
        ? {}
        : { bindingFor: options.bindingFor }),
      ...(options.onReflexTriggered === undefined
        ? {}
        : { onReflexTriggered: options.onReflexTriggered }),
      ...(options.onReflexError === undefined
        ? {}
        : { onReflexError: options.onReflexError }),
      ...(options.generateId === undefined
        ? {}
        : { generateId: options.generateId }),
      ...(options.hostFactory === undefined
        ? {}
        : {
            hostFactory: (input: {
              module: GameAdapterModule;
              host: import("@ludensagent/composition/adapter-module").AdapterHostInput;
            }) => options.hostFactory!(input),
          }),
      ...(options.hostDataDirFor === undefined
        ? {}
        : { hostDataDirFor: options.hostDataDirFor }),
    });
  const result: Fixture = {
    dir,
    dataDir,
    stores,
    lifecycle,
    catalog,
    profiles,
    specs,
    states,
    hosts,
    now,
    skillCalls,
    setModel(factory) {
      modelFactory = factory;
    },
    service: makeService(),
    newService: makeService,
    async cleanup() {
      await result.service.close();
      await stores.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
  return result;
}

async function seedProfile(fx: Fixture, memoryScope: "per_world" | "shared_across_worlds" = "per_world"): Promise<void> {
  await fx.profiles.create({
    profileId: "alpha",
    displayName: "Alpha",
    persona: "I am careful.",
    models: {
      provider: { providerId: "fake" },
      fast: "fast-model",
      deliberate: "deliberate-model",
    },
    memoryScope,
  });
}

function spec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    sessionKey: "session-1",
    profileId: "alpha",
    profileRevision: 1,
    packageId: PACKAGE_ID,
    connection: { seed: 0, tokenCount: 2 },
    worldKey: "world-1",
    limits: {},
    grants: { allowedNamespaces: ["gridworld"] },
    driver: {},
    ...overrides,
  };
}

async function expectServiceCode(
  run: () => Promise<unknown>,
  code: SessionServiceError["code"],
  label?: string
): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof SessionServiceError, String(error));
    assert.equal(error.code, code);
    return true;
  }, label);
}

async function createAndStart(fx: Fixture): Promise<SessionStateRecord> {
  await seedProfile(fx);
  await fx.service.createSession(spec());
  return fx.service.start("session-1");
}

function ingestAndWait(observer: SessionObserver, publish: (batch: WorldObservationBatch) => void, batch: WorldObservationBatch) {
  return new Promise<WorldIngestionResult>((resolve, reject) => {
    const stop = observer.subscribe(event => {
      if (event.kind === "observation_ingested") {
        const ingestion = event.payload as { batch: WorldObservationBatch; result: WorldIngestionResult };
        if (ingestion.batch.observations[0]?.observationId !== batch.observations[0]?.observationId) return;
        stop();
        resolve(ingestion.result);
      } else if (event.kind === "observation_ingest_failed" || event.kind === "observation_rejected") {
        stop();
        reject(new Error(JSON.stringify(event.payload)));
      }
    });
    publish(batch);
  });
}

function alternatingWorldStatusModel(state: { calls: number }): ModelProvider {
  return {
    id: "world-status",
    async generate(): Promise<ModelResponse> {
      state.calls += 1;
      if (state.calls % 2 === 0) {
        return stopResponse();
      }
      return {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: `world-status-${state.calls}`,
            name: "world__status",
            arguments: {},
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      };
    },
  };
}

async function ingestOfflineProbe(
  fx: Fixture,
  observedAt: number
): Promise<void> {
  const world = {
    worldId: "world-1",
    generation: "gen-1",
    adapterId: "gridworld",
    gameId: "gridworld",
  };
  const provider = fx.stores.openWorldProvider("world-1", {
    sessionKey: "session-1",
    trustedSourceIds: ["gridworld"],
  });
  const result = await provider.ingest(
    {
      world,
      observations: [
        {
          kind: "assertion",
          observationId: "obs-offline-probe",
          world,
          subject: {
            kind: "entity",
            worldId: "world-1",
            generation: "gen-1",
            entityId: "offline-probe",
          },
          property: { namespace: "fixture", name: "offline_probe" },
          origin: "observed",
          observedAt,
          recordedAt: observedAt,
          source: {
            kind: "direct_observation",
            recordedAt: observedAt,
            sourceId: "gridworld",
          },
          evidenceRefs: [],
          value: { type: "number", value: 20, unit: "hp" },
          confidence: { kind: "numeric", value: 0.9 },
        },
      ],
    },
    { scope: { type: "agent", agentId: "session-1" } }
  );
  assert.equal(result.results[0]?.status, "accepted");
}

async function worldStatusFacts(
  fx: Fixture
): Promise<Array<Array<Record<string, unknown>>>> {
  const record = await fx.service.get("session-1");
  assert.ok(record?.coreSessionId);
  const entries = await fx.stores.sessionStorage.read((stores) =>
    stores.transcript.read(record!.coreSessionId!)
  );
  return entries
    .filter(
      (entry) =>
        entry.message.role === "tool" &&
        (entry.message.metadata as { toolName?: unknown } | undefined)
          ?.toolName === "world__status"
    )
    .map(
      (entry) =>
        (
          JSON.parse(entry.message.content as string) as {
            facts: Array<Record<string, unknown>>;
          }
        ).facts
    );
}

function offlineProbeFact(
  facts: readonly Record<string, unknown>[]
): Record<string, unknown> | undefined {
  return facts.find((item) =>
    String(item.property ?? "").includes("fixture:offline_probe")
  );
}

describe("SessionService", () => {
  it("projects observed online expenditure and severe setbacks into the live economics tool", async (t) => {
    const key = "session-1";
    let emit: Parameters<AdapterEventSource["source"]["subscribe"]>[0] | undefined;
    let analyze = false;
    let analysisCalls = 0;
    const fx = await fixture({
      eventSource: {
        source: { id: "observer", async subscribe(listener) { emit = listener; return () => { emit = undefined; }; } },
        createNormalizer: sessionId => ({ normalize: raw => ({
          id: String(raw), type: String(raw), sessionId, gameId: "gridworld", category: "world", source: "observer",
          timestamp: 1_000, summary: String(raw), urgency: "high", handlingHint: "passive", payload: {},
        }) }),
      },
      modelFor: () => ({ id: "probe", async generate(request) {
        if (!analyze) return stopResponse();
        if (!(request.tools ?? []).some((tool) => tool.name === "cognitive__analyze")) {
          return { ...stopResponse(), finishReason: "tool_calls", toolCalls: [{
            id: "load-cognitive-" + (analysisCalls + 1), name: "system_tools__load", arguments: { packageId: "cognitive-learning" },
          }] };
        }
        analyze = false;
        return { ...stopResponse(), finishReason: "tool_calls", toolCalls: [{
          id: "economics-" + ++analysisCalls, name: "cognitive__analyze", arguments: {
            operation: "evaluate", moduleIds: ["economics"], inputRefs: [], subject: { kind: "project", projectId: "survey" },
          },
        }] };
      } }),
    });
    t.after(() => fx.cleanup());
    const { coreSessionId: sessionId } = await createAndStart(fx);
    assert.ok(sessionId);
    const store = createWorkingContextStore({ clock: () => fx.now.value, persistence: createFileWorkingContextPersistence({
      dataDir: join(fx.dataDir, "sessions", key, "workspace"),
    }) });
    const project = await store.create({ sessionId, horizon: "project", goal: "Survey", milestones: ["Verify"],
      approach: { summary: "Measure samples", targetMilestoneId: "ms_1", expectedStages: 2 } });
    const stage = await store.create({ sessionId, parentWorkspaceId: project.workspaceId,
      horizon: "stage", goalKind: "gathering", summary: "Collect a sample" });
    await fx.service.recordRunFinished(key);
    assert.ok(emit);
    for (const event of ["world.defeated", "world.injured", "world.fatal"]) await emit(event);
    fx.now.value += 1_000;
    await fx.service.pause(key);
    fx.now.value += 6_000;
    await fx.service.resume(key);
    fx.now.value += 2_000;
    const port = await fx.service.driverPort(key);
    assert.ok(port);
    for (const [lifecycle, closedStagesWithoutMilestone] of [["open", 0], ["closed", 1]] as const) {
      if (lifecycle === "closed") {
        await store.setLifecycle({ sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
          lifecycle, operationId: "finish-sample" });
        await fx.service.recordRunFinished(key);
      }
      analyze = true;
      await port.runtime.run({ trigger: { type: "user_input", content: "Inspect observed expenditure." } });
      const transcript: TranscriptEntry[] = await fx.stores.sessionStorage.read(stores => stores.transcript.read(sessionId));
      const reply = transcript.find(({ message }) => message.role === "tool" && message.toolCallId === "economics-" + analysisCalls)?.message;
      assert.ok(reply?.content, lifecycle);
      const result = JSON.parse(reply.content).result.domainResults?.[0]?.result.value;
      assert.deepEqual(result?.observedExpenditureBaseline, {
        projectWorkspaceId: project.workspaceId, targetMilestoneId: "ms_1", approachId: "app_1", expectedStages: 2,
        closedStagesWithoutMilestone, totalOnlineMs: 3_000, reworkAndUpkeepOnlineMs: 3_000,
        totalMovementOnlineMs: 0, totalKnownCommuteM: 0, detourCount: 0, setbackCount: 2, topLosses: [],
      }, lifecycle);
    }
  });

  for (const reflexEnabled of [false, true]) {
    it(`releases the retrospective gate after a rejected turn with reflexEnabled=${reflexEnabled}`, async (t) => {
      const key = "session-1";
      const move = { skill: "grid.move_step", inputs: { target: "east" } };
      const calls: ModelResponse["toolCalls"] = [
        { id: "review-execute", name: "skill__execute", arguments: move },
        { id: "review-sequence", name: "skill__sequence", arguments: { steps: [{ id: "move", ...move }] } },
        { id: "review-next", name: "skill__queue_next", arguments: move },
      ];
      const responses = [calls, undefined, [{ id: "next-execute", name: "skill__execute", arguments: move }]];
      const fx = await fixture({ observeSkillCalls: true, stripEventSource: true, modelFor: () => ({
        id: "probe", async generate() {
          const toolCalls = responses.shift();
          return toolCalls ? { ...stopResponse(), finishReason: "tool_calls", toolCalls } : stopResponse();
        },
      }) });
      t.after(() => fx.cleanup());
      await seedProfile(fx);
      await fx.service.createSession(spec({ driver: { reflexEnabled, shortActionWaitMs: 2_000 } }));
      await fx.service.start(key);
      const port = await fx.service.driverPort(key);
      assert.ok(port);
      await assert.rejects(fx.service.withMacroRetrospectiveGate(key, async () => {
        await port.runtime.run({ trigger: { type: "scheduled", reason: "macro_retrospective" } });
        throw new Error("review interrupted");
      }), /review interrupted/);
      const transcript = await fx.stores.sessionStorage.read(stores => stores.transcript.read(port.sessionId));
      for (const call of calls) {
        const reply = transcript.find(({ message }) => message.role === "tool" && message.toolCallId === call.id)?.message;
        assert.match(reply?.content ?? "", /macro_retrospective turn: external action dispatch/, call.name);
      }
      assert.equal(fx.skillCalls.count, 0);
      await port.runtime.run({ trigger: { type: "user_input", content: "Move east." } });
      assert.equal(fx.skillCalls.count, 1, "the next turn dispatches through the adapter");
    });
  }

  it("does not leak withMacroRetrospectiveGate onto a concurrent non-retrospective Run awaiting delivery", async (t) => {
    const key = "session-1";
    const move = { skill: "grid.move_step", inputs: { target: "east" } };
    let deliveryEntered!: () => void;
    const onDeliveryEntered = new Promise<void>((resolve) => {
      deliveryEntered = resolve;
    });
    let releaseDelivery!: () => void;
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    const observedGateByCall: boolean[] = [];
    let callIndex = 0;
    const fx = await fixture({
      observeSkillCalls: true,
      stripEventSource: true,
      modelFor: () => ({
        id: "probe",
        async generate(request) {
          const index = callIndex++;
          const promptText = request.messages.map((m) => m.content ?? "").join("\n");
          observedGateByCall.push(promptText.includes("session.macro-retrospective-gate"));
          if (index === 0) {
            deliveryEntered();
            await deliveryGate;
            return {
              ...stopResponse(),
              finishReason: "tool_calls",
              toolCalls: [{ id: "delivery-execute", name: "skill__execute", arguments: move }],
            };
          }
          if (index === 1) {
            return stopResponse();
          }
          if (index === 2) {
            return {
              ...stopResponse(),
              finishReason: "tool_calls",
              toolCalls: [{ id: "retro-execute", name: "skill__execute", arguments: move }],
            };
          }
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    await fx.service.createSession(spec({ driver: { shortActionWaitMs: 2_000 } }));
    await fx.service.start(key);
    const port = await fx.service.driverPort(key);
    assert.ok(port);

    // Start a non-retrospective event Run and hold it mid-flight before entering the retrospective gate.
    const deliveryRun = port.runtime.run({
      trigger: {
        type: "game_event",
        event: "execution_failed",
        payload: { executionId: "exec_concurrent_1", urgency: "normal" },
      },
    });
    await onDeliveryEntered;

    // Enter withMacroRetrospectiveGate while the non-retrospective delivery Run is still executing
    // (mirroring runtime.run() waiting inside awaitDeliveryTail() for an active delivery Run).
    const retroRun = fx.service.withMacroRetrospectiveGate(key, async () => {
      await deliveryRun;
      return port.runtime.run({ trigger: { type: "scheduled", reason: "macro_retrospective" } });
    });
    releaseDelivery();

    await retroRun;

    const transcript = await fx.stores.sessionStorage.read((stores) =>
      stores.transcript.read(port.sessionId)
    );
    const deliveryReply = transcript.find(
      ({ message }) => message.role === "tool" && message.toolCallId === "delivery-execute"
    )?.message;
    const retroReply = transcript.find(
      ({ message }) => message.role === "tool" && message.toolCallId === "retro-execute"
    )?.message;

    assert.equal(
      observedGateByCall[0],
      false,
      "first model call of the concurrent delivery Run must not see the retrospective gate signal"
    );
    assert.equal(
      observedGateByCall[1],
      false,
      "second model call of the concurrent delivery Run must remain ungated after withMacroRetrospectiveGate is entered"
    );
    assert.doesNotMatch(
      deliveryReply?.content ?? "",
      /macro_retrospective turn:/,
      "concurrent delivery Run must not have skill__execute blocked by the queued retrospective gate"
    );
    assert.equal(fx.skillCalls.count, 1, "only the delivery Run dispatches skill__execute");
    assert.equal(
      observedGateByCall[2],
      true,
      "the actual macro_retrospective Run must receive the retrospective gate signal"
    );
    assert.match(
      retroReply?.content ?? "",
      /macro_retrospective turn: external action dispatch/,
      "the actual macro_retrospective Run must still block skill__execute"
    );
  });

  it("keeps one-shot baseline facts fresh across offline recovery", async (t) => {
    const cases = [
      { method: "start", baselineAt: 4_100, offlineTo: 4_000 },
      { method: "start", baselineAt: 3_900, offlineTo: 3_900 },
      { method: "restore", baselineAt: 3_900, offlineTo: 3_900 },
      { method: "restore", baselineAt: 3_900, offlineTo: 3_900, implicitGap: true },
      { method: "restartFromError", baselineAt: 3_900, offlineTo: 3_900 },
      { method: "reconnect", baselineAt: 3_900, offlineTo: 3_900 },
      { method: "checkHealth", baselineAt: 4_100, offlineTo: 4_100 },
    ] as const;
    for (const testCase of cases) {
      const { method, baselineAt, offlineTo } = testCase;
      const implicitGap = "implicitGap" in testCase;
      await t.test(`${method} with baseline at ${baselineAt}${implicitGap ? " after a process restart" : ""}`, async (t) => {
        const rebuild = method === "start" || method === "restore" || method === "restartFromError";
        const world = { worldId: "world-1", generation: "gen-1", adapterId: "gridworld" };
        const subject = { kind: "object", objectId: "observer", worldId: world.worldId } as const;
        let health: "ready" | "disconnected" = "ready";
        let listener: ((batch: WorldObservationBatch) => void) | undefined;
        let reconnected: Promise<void> | undefined;
        const requests: string[] = [];
        const model = alternatingWorldStatusModel({ calls: 0 });
        const fx = await fixture({
          modelFor: () => ({ ...model, generate(request) {
            requests.push(request.messages.flatMap(message =>
              message.content?.split("\n").filter(line => /^- (dimension|position):/.test(line)) ?? []
            ).join("\n"));
            return model.generate(request);
          } }),
          async hostFactory({ module, host }) {
            const adapter = await module.createHost(host as AdapterHostInput);
            const read = adapter.readEnvironmentIdentity.bind(adapter);
            t.mock.method(adapter, "readEnvironmentIdentity", async () => ({
              ...await read(),
              stateSnapshot: { selfSubject: { kind: "object", id: subject.objectId },
                fields: { dimension: "environment.dimension", position: "position" } },
            }));
            adapter.readHealth = () => ({ state: health, since: fx.now.value });
            adapter.subscribeObservations = emit => {
              listener = emit;
              if (rebuild && fx.now.value === 4_000) {
                emitBaseline(emit);
                fx.now.value = 4_500;
              }
              return () => { listener = undefined; };
            };
            adapter.reconnect = async () => {
              assert.ok(listener);
              emitBaseline(listener);
              await reconnected;
              health = "ready";
              fx.now.value = 4_500;
            };
            return adapter;
          },
        });
        t.after(() => fx.cleanup());

        function emitBaseline(emit: (batch: WorldObservationBatch) => void) {
          const observed = { kind: "assertion", world, subject, origin: "observed", evidenceRefs: [],
            source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 4_100 }, recordedAt: 4_100 } as const;
          const observations: WorldAssertionObservation[] = [
            { ...observed,
              observationId: "recovery-dimension", property: { namespace: "fixture", name: "environment.dimension" },
              observedAt: baselineAt, value: { type: "string", value: "baseline-space" } },
            { kind: "assertion", world, subject, origin: "reported", evidenceRefs: [],
              observationId: "recovery-position", property: { namespace: "fixture", name: "position" },
              source: { kind: "adapter_report", sourceId: "gridworld", recordedAt: 4_150 },
              assertedAt: 4_150, recordedAt: 4_150, value: { type: "string", value: "(12,34,56)" } },
            { ...observed,
              observationId: "resynced-history", property: { namespace: "fixture", name: "historical" },
              observedAt: 1_200, value: { type: "string", value: "an earlier observation" } },
            { ...observed,
              observationId: "resynced-prior-session", property: { namespace: "fixture", name: "prior-session" },
              observedAt: 3_500, value: { type: "json", schemaId: "fixture", value: { fromPriorSession: true } } },
            { ...observed,
              observationId: "resynced-stale", property: { namespace: "fixture", name: "old-reading" },
              observedAt: 3_600, value: { type: "json", schemaId: "fixture", value: { stale: true } } },
          ];
          emit({ world, observations });
        }

        function nextIngestion(observer: SessionObserver) {
          return new Promise<void>((resolve) => {
            const stop = observer.subscribe(event => {
              if (event.kind === "observation_ingested") {
                stop();
                resolve();
              }
            });
          });
        }

        await createAndStart(fx);
        await ingestOfflineProbe(fx, 1_500);
        fx.now.value = 2_000;
        await fx.service.checkHealth("session-1");
        if (!implicitGap) {
          fx.now.value = 3_000;
          health = "disconnected";
          const degraded = await fx.service.checkHealth("session-1");
          assert.deepEqual(degraded.offlineIntervals, [{ from: 2_000 }]);
        }
        if (method === "start") await fx.service.stop("session-1");
        if (method === "restore") {
          await fx.service.close();
          fx.service = fx.newService();
        }
        fx.now.value = 4_000;
        if (method !== "reconnect") health = "ready";
        if (!rebuild) {
          const port = await fx.service.driverPort("session-1");
          assert.ok(port);
          reconnected = nextIngestion(port.observer);
          if (method === "checkHealth") {
            assert.ok(listener);
            emitBaseline(listener);
            await reconnected;
            fx.now.value = 4_500;
          }
        }

        const running = await fx.service[method]("session-1");
        assert.equal(running.phase, "running");
        assert.equal(running.updatedAt, 4_500);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        await port.runtime.run({ trigger: { type: "user_input", content: "read recovery facts" } });
        assert.match(requests[0] ?? "", /dimension: baseline-space/);
        assert.match(requests[0] ?? "", /position: \(12, ?34, ?56\)/);
        const [facts] = await worldStatusFacts(fx);
        assert.equal(offlineProbeFact(facts ?? [])?.status, "stale");
        assert.deepEqual(running.offlineIntervals, [{ from: 2_000, to: offlineTo }]);
        if (method === "checkHealth") {
          health = "disconnected";
          fx.now.value = 5_000;
          await fx.service.checkHealth("session-1");
          health = "ready";
          fx.now.value = 5_250;
          const resynced = nextIngestion(port.observer);
          assert.ok(listener);
          listener({ world, observations: [
            { kind: "assertion", world, subject, origin: "observed", evidenceRefs: [],
              observationId: "remembered-only", property: { namespace: "fixture", name: "remembered-only" },
              source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 5_250 },
              observedAt: 3_500, recordedAt: 5_250,
              value: { type: "json", schemaId: "fixture", value: { fromPriorSession: true } } },
          ] });
          await resynced;
          fx.now.value = 5_500;
          const next = await fx.service.checkHealth("session-1");
          assert.deepEqual(next.offlineIntervals, [
            { from: 2_000, to: 4_100 },
            { from: 4_500, to: 5_500 },
          ]);
        }
      });
    }
  });

  it("preserves offline intervals when recovery fails during subscription", async (t) => {
    for (const method of ["restore", "restartFromError"] as const) {
      await t.test(method, async (t) => {
        let failSubscription = false;
        const fx = await fixture({
          async hostFactory({ module, host }) {
            const adapter = await module.createHost(host as AdapterHostInput);
            if (failSubscription) {
              adapter.subscribeObservations = () => {
                fx.now.value = 4_500;
                throw new Error("recovery subscription failed");
              };
            }
            return adapter;
          },
        });
        t.after(() => fx.cleanup());
        await createAndStart(fx);
        const host = fx.hosts[0]!;
        fx.now.value = 2_000;
        await fx.service.checkHealth("session-1");
        await host.shutdown();
        fx.now.value = 3_000;
        const degraded = await fx.service.checkHealth("session-1");
        assert.deepEqual(degraded.offlineIntervals, [{ from: 2_000 }]);
        if (method === "restore") {
          await fx.service.close();
          fx.service = fx.newService();
        }

        failSubscription = true;
        fx.now.value = 4_000;
        await assert.rejects(() => fx.service[method]("session-1"), /recovery subscription failed/);
        const failed = await fx.service.get("session-1");
        assert.equal(failed?.phase, "failed");
        assert.match(failed.lastError ?? "", /recovery subscription failed/);
        assert.deepEqual(failed.offlineIntervals, [{ from: 2_000 }]);
        if (method === "restartFromError") {
          assert.equal(failed.lastObservedAt, degraded.lastObservedAt);
        }
        assert.equal(await fx.service.driverPort("session-1"), null);
        assert.deepEqual(fx.service.drainSignals("session-1"), []);
      });
    }
  });

  it("reads a bounded world ledger beyond entity noise with fresh, remembered, and carried provenance", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const world = { worldId: "projection", generation: "one", adapterId: "sensor" };
    const session = { sessionKey: "sampler", world: { ...world, worldKey: "projection" } };
    const environment = { adapterId: world.adapterId, stateSnapshot: { selfSubject: { kind: "object", id: "self" },
      fields: { inventory: "pack", position: "pose", dimension: "region" } } } as const;
    const provider = fx.stores.openWorldProvider(session.world.worldKey, { sessionKey: session.sessionKey, clock: () => 9_000, trustedSourceIds: ["sensor"],
      freshnessPolicy: { rules: [{ property: { namespace: "fixture", name: "old.stock" }, maxAgeMs: 500 }] } });
    const context = { scope: { type: "agent", agentId: session.sessionKey } } as const;
    const observation = { kind: "assertion", world, origin: "observed", observedAt: 8_000, recordedAt: 8_000,
      source: { kind: "direct_observation", sourceId: "sensor", recordedAt: 8_000 }, evidenceRefs: [] } as const;
    const located = { kind: "object", worldId: world.worldId, locationRef: { providerId: "fixture", resourceType: "location", resourceId: "depot" } } as const;
    const json = (value: unknown) => ({ type: "json" as const, schemaId: "sample", value });
    for (const [observationId, property, payload, expected] of [
      ["summary", "inventory.summary", { stock: { count: 4 } }, undefined],
      ["state", "state", { stock: { count: 4, quality: 1 } }, undefined],
      ["plain", "container.contents", { stock: { count: 4 }, wire: { count: 2 } }, new Map([["stock", 4], ["wire", 2]])],
      ["worn", "container.contents", { stock: { count: 4, quality: "worn" }, wire: { count: 2 } }, new Map([["stock", 4], ["wire", 2]])],
      ["numeric-quality", "container.contents", { stock: { count: 4, quality: 1 }, wire: { count: 2 } }, new Map([["stock", 4], ["wire", 2]])],
    ] as const) {
      const sampleSession = observationId === "plain" ? session : { ...session, sessionKey: observationId };
      const sampleProvider = fx.stores.openWorldProvider(sampleSession.world.worldKey, {
        sessionKey: sampleSession.sessionKey,
        clock: () => 9_000,
        trustedSourceIds: ["sensor"],
        freshnessPolicy: { rules: [{ property: { namespace: "fixture", name: "old.stock" }, maxAgeMs: 500 }] },
      });
      const result = await sampleProvider.ingest({ world, observations: [{ ...observation, observationId,
        subject: { ...located, objectId: "box" }, property: { namespace: "fixture", name: property }, value: json(payload) }] }, { scope: { ...context.scope, agentId: sampleSession.sessionKey } });
      assert.equal(result.results[0]?.status, "accepted", observationId);
      const { worldLedger } = await readSessionWorldLedgerSnapshot(fx.stores, sampleSession, environment);
      assert.deepEqual(worldLedger.verifiedStorageCounts, expected, observationId);
      if (expected) assert.deepEqual(worldLedger.verifiedContainers?.get("box\u0000container.contents")?.counts, expected);
      else assert.equal(worldLedger.verifiedContainers, undefined);
    }
    const observations: WorldAssertionObservation[] = Array.from({ length: 400 }, (_, i) => ({
      ...observation, observationId: `noise-${i}`, property: { namespace: "fixture", name: "label" },
      subject: i < 260 ? { kind: "entity", worldId: world.worldId, entityId: `actor-${i}` }
        : { ...located, objectId: `marker-${i}` }, value: { type: "string", value: "marker" },
    }));
    for (const [id, objectId, prop, value] of [
      ["fresh", "bin", "contents", json({ holdings: { part: 3, gauge: { quantity: 1, durability: 9, maxDurability: 20 } } })],
      ["single", "stand", "contents", json({ assets: [{ resourceId: "gauge", count: 2, durability: 5, maxDurability: 20 }, { id: "gauge", count: 1 }] })],
      ["stale", "bin2", "old.stock", json([{ id: "part", count: 4 }])],
      ["prior", "bin3", "reading", json({ fromPriorSession: true, stock: { part: 5 } })],
      ["before-gap", "bin4", "counts", json({ part: 6 })],
      ["req", "bin", "requirements", json([{ id: "part", count: 4 }])],
      ["drop", "bin", "drops", json([{ id: "ore", count: 3 }])],
      ["inventory-req", "bin", "inventory.requirements", json({ part: 8 })],
      ["loot", "bin", "loot.drops.items", json({ items: [{ id: "ore", count: 7 }] })],
      ["metadata", "bin", "inventory.summary", json([{ id: "part", count: 99 }])],
      ["slots", "bin", "storage_slots", json([])],
      ["empty", "empty-bin", "contents", json([])],
      ["scalar", "marker", "reading", json({ x: 1, counts: 0 })],
      ["mixed", "marker2", "stock", json({ part: 99, note: "measurement" })],
      ["pack", "self", "pack", json([{ id: "gauge", count: 2, durabilityUsed: 3, maxDurability: 10 }, { id: "gauge", count: 1 }])],
      ["pose", "self", "pose", json({ x: -2, y: 3, z: 40 })],
      ["region", "self", "region", { type: "string", value: "  hollow  " }],
    ] as const) observations.push({
      ...observation, observationId: id, subject: { ...located, objectId }, property: { namespace: "fixture", name: prop }, value,
      ...(id === "fresh" && { origin: "reported", source: { ...observation.source, kind: "adapter_report" } }),
      ...(id === "before-gap" && { observedAt: 5_000, recordedAt: 5_000, source: { ...observation.source, recordedAt: 5_000 } }),
    });
    for (let i = 0; i < observations.length; i += 100) {
      const result = await provider.ingest({ world, observations: observations.slice(i, i + 100) }, context);
      assert.ok(result.results.every(row => row.status === "accepted"), JSON.stringify(result.results.filter(row => row.status !== "accepted")));
    }
    const query = t.mock.method(provider, "getCurrent");
    const ledger = createSessionWorldLedger(fx.stores, session, { ...environment, dimension: "surface" }, "upper", () => 9_000);
    const snapshot = await ledger.refresh(6_000);
    assert.deepEqual(snapshot.currentPosition, [-2, 3, 40]);
    assert.equal(snapshot.currentSpace, "hollow");
    const { verifiedContainers, rememberedContainerKeys, ...balances } = snapshot.worldLedger;
    assert.deepEqual(verifiedContainers?.get("empty-bin\u0000contents")?.counts, new Map());
    assert.deepEqual(new Set(verifiedContainers?.keys()), new Set(["box\u0000container.contents", "empty-bin\u0000contents", "bin\u0000contents", "stand\u0000contents", "bin\u0000storage_slots"]));
    const stand = verifiedContainers?.get("stand\u0000contents");
    assert.deepEqual(stand?.counts, new Map([["gauge", 3]]));
    assert.deepEqual(stand?.durabilityCoveredCounts, new Map([["gauge", 2]]), "two measured copies and one count-only copy");
    assert.deepEqual(stand?.durability, new Map([["gauge", { remaining: 10, maximum: 40, stacks: 1 }]]));
    assert.deepEqual(rememberedContainerKeys, new Set(["bin2\u0000old.stock", "bin3\u0000reading", "bin4\u0000counts"]));
    assert.deepEqual(balances, {
      carriedOrigin: "observed",
      carriedDurabilityCoveredCounts: new Map([["gauge", 2]]),
      carriedCounts: new Map([["gauge", 3]]), carriedDurability: new Map([["gauge", { remaining: 14, maximum: 20, stacks: 1 }]]),
      verifiedStorageCounts: new Map([["part", 3], ["gauge", 4], ["stock", 4], ["wire", 2]]),
      verifiedStorageDurability: new Map([["gauge", { remaining: 19, maximum: 60, stacks: 2 }]]),
      rememberedStorageCounts: new Map([["part", 15]]), storageComplete: true,
    });
    const calls = query.mock.calls.map(call => call.arguments[0]);
    assert.ok(calls.some(call => call.subjectKind === "object" && call.cursor !== undefined && call.limit === 128));
    assert.ok(calls.some(call => call.subjects?.[0]?.kind === "object" && call.limit === 64));
    assert.ok(calls.every(call => call.subjectKind === "object" || call.subjects?.length === 1));
    const objectCallsBeforeRepeat = calls.filter(call => call.subjectKind === "object").length;
    const repeated = await ledger.refresh(6_000);
    assert.deepEqual(repeated.worldLedger.verifiedStorageCounts, balances.verifiedStorageCounts);
    assert.deepEqual(repeated.worldLedger.carriedCounts, balances.carriedCounts);
    assert.equal(query.mock.calls.length, calls.length, "steady-state refresh reads the published ledger without querying SQLite");
    // Concurrent refreshes for the same offline boundary reuse one in-flight scan instead of double-scanning.
    const concurrentLedger = createSessionWorldLedger(fx.stores, session, { ...environment, dimension: "surface" }, "upper", () => 9_000);
    const callsBeforeConcurrent = query.mock.calls.length;
    const [firstConcurrent, secondConcurrent] = await Promise.all([
      concurrentLedger.refresh(6_000),
      concurrentLedger.refresh(6_000),
    ]);
    assert.equal(firstConcurrent, secondConcurrent, "concurrent refresh must reuse the identical in-flight scan");
    const concurrentObjectCalls = query.mock.calls
      .slice(callsBeforeConcurrent)
      .map(call => call.arguments[0])
      .filter(call => call.subjectKind === "object").length;
    assert.equal(concurrentObjectCalls, objectCallsBeforeRepeat, "concurrent refresh must not double-scan object rows");
    assert.deepEqual(ledger.runtimeFacts(6_000), {
      assetCounts: new Map([["gauge", 3]]), carriedDurability: new Map([["gauge", { remaining: 14, maximum: 20, stacks: 1 }]]),
      currentPosition: [-2, 3, 40], currentSpace: "hollow",
      knownSpaces: ["surface", "upper", "hollow"], verifiedStorageAssetCounts: new Map([["part", 3], ["gauge", 4], ["stock", 4], ["wire", 2]]),
      storageAssetCounts: new Map([["part", 15]]),
    });
    const noSpace = createSessionWorldLedger(fx.stores, session, { adapterId: "sensor" }, undefined, () => 9_000);
    await noSpace.refresh();
    assert.equal(Object.hasOwn(noSpace.runtimeFacts(), "knownSpaces"), false);
    for (const space of ["", "unknown", ...Array.from({ length: 36 }, (_, i) => `room-${i}`), "room-35"]) noSpace.observeSpace(space);
    const catalog = noSpace.runtimeFacts().knownSpaces;
    assert.equal(catalog?.length, 32);
    assert.equal(catalog?.[0], "room-4");
    assert.equal(catalog?.at(-1), "room-35");
    query.mock.restore();

    const read = provider.getCurrent.bind(provider);
    for (const status of ["current", "recent"] as const) {
      const undated = t.mock.method(provider, "getCurrent", async (...args: Parameters<typeof read>) => {
        const page = await read(...args);
        return { ...page, items: page.items.map(row => row.state.status === "known"
          ? { ...row, state: { ...row.state, origin: "reported" as const, freshness: { status } } } : row) };
      });
      await ledger.refresh();
      assert.deepEqual(ledger.runtimeFacts().reportedAssetCounts, new Map([["gauge", 3]]), status);
      assert.equal(ledger.runtimeFacts().assetCounts, undefined, status);
      const afterGap = await ledger.refresh(6_000);
      assert.equal(afterGap.currentPosition, undefined, status);
      assert.equal(afterGap.currentSpace, undefined, status);
      assert.equal(afterGap.worldLedger.carriedCounts, undefined, status);
      assert.equal(afterGap.worldLedger.carriedDurability, undefined, status);
      assert.equal(afterGap.worldLedger.verifiedStorageCounts, undefined, status);
      assert.deepEqual(afterGap.worldLedger.rememberedStorageCounts, new Map([["part", 18], ["gauge", 4], ["stock", 4], ["wire", 2]]), status);
      undated.mock.restore();
    }
    for (const [label, cursor, truncated] of [["page cap", "next", true], ["incomplete last page", undefined, true]] as const) {
      const first = await read({ world, subjectKind: "object", limit: 128 }, context);
      const partial = t.mock.method(provider, "getCurrent", (...args: Parameters<typeof read>) => args[0].subjectKind === "object"
        ? Promise.resolve({ ...first, nextCursor: cursor, diagnostics: { ...first.diagnostics, completeness: "complete" as const, truncated, nextCursor: cursor } })
        : read(...args));
      const sampled = await readSessionWorldLedgerSnapshot(fx.stores, session, environment);
      assert.equal(sampled.worldLedger.storageComplete, false, label);
      assert.equal(sampled.worldLedger.verifiedStorageCounts, undefined, label);
      assert.equal(sampled.worldLedger.verifiedStorageDurability, undefined, label);
      assert.equal(sampled.worldLedger.rememberedStorageCounts, undefined, label);
      assert.equal(sampled.worldLedger.carriedDurability?.get("gauge")?.remaining, 14, label);
      partial.mock.restore();
    }
    const worldSubject = { kind: "object" as const, worldId: world.worldId, objectId: "world:global" };
    const entityZone = { kind: "entity" as const, worldId: world.worldId, entityId: "zone-1" };
    await provider.ingest({ world, observations: [
      { ...observation, observationId: "world-region", subject: worldSubject,
        property: { namespace: "fixture", name: "region" }, value: { type: "string", value: "outer-world" } },
      { ...observation, observationId: "entity-dim", subject: entityZone,
        property: { namespace: "fixture", name: "environment.dimension" }, value: { type: "string", value: "entity-space" } },
      { ...observation, observationId: "non-self-space", subject: worldSubject,
        property: { namespace: "fixture", name: "space" }, value: { type: "string", value: "spoofed" } },
    ] }, context);
    assert.equal((await readSessionWorldLedgerSnapshot(fx.stores, session, environment)).currentSpace, "hollow",
      "self dimension takes precedence over world dimension");
    const entityEnv = { adapterId: world.adapterId, stateSnapshot: {
      selfSubject: { kind: "object" as const, id: "self" }, fields: { dimension: "fixture:environment.dimension" },
    } };
    assert.equal((await readSessionWorldLedgerSnapshot(fx.stores, session, entityEnv)).currentSpace, "entity-space");
    const dimSpy = t.mock.method(provider, "getCurrent");
    const fastDimSnapshot = await readSessionWorldLedgerSnapshot(fx.stores, session, entityEnv, undefined, { includeStorage: false });
    assert.equal(fastDimSnapshot.currentSpace, "entity-space");
    const fastDimQueries = dimSpy.mock.calls.map(call => call.arguments[0]);
    assert.ok(fastDimQueries.some(q => q.propertyName === "environment.dimension"), "includeStorage:false must use indexed propertyName lookup");
    assert.equal(fastDimQueries.filter(q => q.subjectKind === "object").length, 0, "includeStorage:false must not scan object rows");
    dimSpy.mock.restore();
    assert.equal((await readSessionWorldLedgerSnapshot(fx.stores, session, entityEnv, 8_001)).currentSpace, undefined,
      "world-scoped dimension before disconnect boundary is withheld");
    const undeclaredEnv = { adapterId: world.adapterId, stateSnapshot: { selfSubject: { kind: "object" as const, id: "self" } } };
    assert.equal((await readSessionWorldLedgerSnapshot(fx.stores, session, undeclaredEnv)).currentSpace, undefined,
      "undeclared dimension never reads non-self space properties");
  });

  it("publishes partial world ledger inventory with provenance until it is replaced or stale", async (t) => {
    const memory = createInMemoryWorldStore({ providerId: "world:partial" });
    t.after(() => memory.close?.());
    const world = { worldId: "ledger", generation: "one", adapterId: "sensor" };
    const session = { sessionKey: "sampler", world: { ...world, worldKey: "ledger" } };
    const scope = { type: "agent", agentId: session.sessionKey } as const;
    const provider = createWorldModelProvider({ store: memory, trustedSourceIds: ["sensor"], clock: () => 5_000 });
    const stores = { openWorldProvider: () => provider };
    const environment = { adapterId: world.adapterId, stateSnapshot: { selfSubject: { kind: "object", id: "self" } } } as const;
    const ledger = createSessionWorldLedger(stores, session, environment, undefined, () => 5_000);
    t.after(() => ledger.close());
    const publish = async (at: number, value: string, origin: "observed" | "reported") => {
      const batch = { world, observations: [{
        kind: "assertion", world, observationId: `inventory-${at}`, origin, observedAt: at, recordedAt: at,
        source: { kind: origin === "observed" ? "direct_observation" : "adapter_report", sourceId: "sensor", recordedAt: at },
        subject: { kind: "object", objectId: "self", worldId: world.worldId },
        property: { namespace: "sensor", name: "inventory" }, value: { type: "string", value }, evidenceRefs: [],
      }] } as const;
      const result = await provider.ingest(batch, { scope });
      assert.equal(result.results[0]?.status, "accepted", value);
      return { batch, result };
    };
    const counts = new Map([["pick", 1], ["ingot", 3]]);
    const wear = new Map([["pick", { remaining: 12, maximum: 250, stacks: 1 }]]);
    const assertPartial = (snapshot: Awaited<ReturnType<typeof ledger.refresh>>, origin: string) => {
      assert.deepEqual(snapshot.worldLedger.partialCarriedCounts, counts, origin);
      assert.deepEqual(snapshot.worldLedger.partialCarriedDurability, wear, origin);
      assert.equal(snapshot.worldLedger.carriedCounts, undefined, origin);
      assert.equal(snapshot.worldLedger.carriedDurability, undefined, origin);
    };
    await ledger.refresh();
    for (const [at, suffix, origin] of [[1_000, ", +2 more (2 empty)", "observed"], [2_000, "…", "reported"]] as const) {
      const { batch, result } = await publish(at, `pick x1 (12/250), ingot x3${suffix}`, origin);
      await ledger.observe(batch, result);
      assertPartial(await ledger.refresh(), origin);
      assertPartial(await readSessionWorldLedgerSnapshot(stores, session, environment), origin);
      assert.deepEqual(ledger.runtimeFacts(), { partialAssetCounts: counts, partialCarriedDurability: wear, carriedOrigin: origin });
    }
    const countOnly = await publish(2_500, "ingot x3, +2 more", "observed");
    await ledger.observe(countOnly.batch, countOnly.result);
    assert.deepEqual(ledger.runtimeFacts(), { partialAssetCounts: new Map([["ingot", 3]]), carriedOrigin: "observed" });
    assert.equal(Object.hasOwn((await ledger.refresh()).worldLedger, "partialCarriedDurability"), false);
    const wearOnly = JSON.stringify([{ id: "pick", durability: 12, maxDurability: 250 }]);
    for (const [at, value, expected] of [
      [2_600, wearOnly, { carriedDurability: wear, carriedOrigin: "observed" }],
      [2_700, `${wearOnly}…`, { partialCarriedDurability: wear, carriedOrigin: "observed" }],
      [2_800, "…", {}],
    ] as const) {
      const reading = await publish(at, value, "observed");
      await ledger.observe(reading.batch, reading.result);
      assert.deepEqual(ledger.runtimeFacts(), expected, value);
    }
    const beforeReplacement = await publish(2_900, "pick x1 (12/250), ingot x3…", "observed");
    await ledger.observe(beforeReplacement.batch, beforeReplacement.result);
    await publish(3_000, "ingot x3", "observed");
    await ledger.sampleExternalSelf();
    assert.deepEqual(ledger.runtimeFacts(), { assetCounts: new Map([["ingot", 3]]) });
    const replaced = await ledger.refresh();
    assert.equal(Object.hasOwn(replaced.worldLedger, "partialCarriedCounts"), false);
    assert.equal(Object.hasOwn(replaced.worldLedger, "partialCarriedDurability"), false);
    const { batch, result } = await publish(4_000, "pick x1 (12/250), ingot x3…", "observed");
    await ledger.observe(batch, result);
    assertPartial(await ledger.refresh(), "before offline boundary");
    await ledger.observe(batch, result, 4_500);
    for (const snapshot of [await ledger.refresh(4_500), await readSessionWorldLedgerSnapshot(stores, session, environment, 4_500)]) {
      assert.equal(Object.hasOwn(snapshot.worldLedger, "partialCarriedCounts"), false);
      assert.equal(Object.hasOwn(snapshot.worldLedger, "partialCarriedDurability"), false);
    }
    assert.deepEqual(ledger.runtimeFacts(4_500), {});
  });

  it("publishes incremental world ledger facts and ignores unrelated object writes", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-ledger-memory-"));
    const memory = createInMemoryWorldStore({ providerId: "world:memory" });
    t.after(async () => {
      await memory.close?.();
      await rm(dir, { recursive: true, force: true });
    });
    const world = { worldId: "ledger", generation: "one", adapterId: "sensor" };
    const session = { sessionKey: "sampler", world: { ...world, worldKey: "ledger" } };
    const scope = { type: "agent", agentId: session.sessionKey } as const;
    const provider = createWorldModelProvider({ store: memory, trustedSourceIds: ["sensor"] });
    const self = { kind: "object", objectId: "self", worldId: world.worldId } as const;
    const depot = { ...self, objectId: "depot",
      locationRef: { providerId: "sensor", resourceType: "location", resourceId: "site" } };
    const reading = { kind: "assertion", world, origin: "observed", recordedAt: 1000,
      source: { kind: "direct_observation", sourceId: "sensor", recordedAt: 1000 }, evidenceRefs: [] } as const;
    const ledger = createSessionWorldLedger({ openWorldProvider: () => provider }, session, { adapterId: world.adapterId,
      stateSnapshot: { selfSubject: { kind: "object", id: "self" } } }, undefined, () => 1000, join(dir, "missing.sqlite"));
    t.after(() => ledger.close());
    assert.equal((await ledger.refresh()).worldLedger.storageComplete, true);
    const read = t.mock.method(provider, "getCurrent");
    for (const [subject, name, value, expected] of [
      [self, "inventory", { type: "json", schemaId: "stock", value: { coil: 3 } }, { assetCounts: new Map([["coil", 3]]) }],
      [self, "position", { type: "string", value: "(1,2,3)" }, { currentPosition: [1, 2, 3] }],
      [self, "dimension", { type: "string", value: "upper" }, { currentSpace: "upper" }],
      [depot, "contents", { type: "json", schemaId: "stock", value: { coil: 7 } }, { verifiedStorageAssetCounts: new Map([["coil", 7]]) }],
      [depot, "contents", { type: "json", schemaId: "stock", value: { coil: 2 } }, { verifiedStorageAssetCounts: new Map([["coil", 2]]) }],
      [depot, "contents", { type: "json", schemaId: "stock", value: { stale: true, items: { coil: 4 } } }, { storageAssetCounts: new Map([["coil", 4]]) }],
      [depot, "block.name", { type: "string", value: "marker" }, {}],
      [self, "view.target_block", { type: "json", schemaId: "view", value: { x: 4, y: 5, z: 6 } }, {}],
      [depot, "world.support_block", { type: "json", schemaId: "block", value: { x: 4, y: 5, z: 6 } }, {}],
    ] as const) {
      const batch = { world, observations: [{ ...reading, subject, property: { namespace: "sensor", name }, value,
        observationId: `reading-${read.mock.calls.length}-${name}`, observedAt: 1000 + read.mock.calls.length }] };
      const result = await provider.ingest(batch, { scope });
      assert.equal(result.results[0]?.status, "accepted", name);
      const before = read.mock.calls.length;
      await ledger.observe(batch, result);
      await ledger.refresh();
      const facts = ledger.runtimeFacts();
      for (const [key, expectedValue] of Object.entries(expected)) assert.deepEqual(facts[key as keyof typeof facts], expectedValue, name);
      assert.equal(read.mock.calls.length - before, Object.keys(expected).length, name);
    }
    assert.equal(ledger.runtimeFacts().verifiedStorageAssetCounts, undefined);
    assert.equal(read.mock.calls.filter(call => call.arguments[0].subjectKind === "object").length, 0);
  });

  it("suppresses stale and same-timestamp carryover positions across space transitions while accepting genuine destination poses", async (t) => {
    const cases = [
      {
        label: "same-timestamp carryover at identical coordinates is suppressed until a newer observation",
        transitionPos: "(-131,72,111)",
        transitionPosAt: 2000,
        transitionSpaceAt: 2000,
        expectedAtTransition: undefined,
        followUpPos: "(-131,72,111)",
        followUpPosAt: 2500,
        expectedAfterFollowUp: [-131, 72, 111] as const,
      },
      {
        label: "older-timestamp carryover position is suppressed until a newer destination pose arrives",
        transitionPos: undefined,
        transitionPosAt: undefined,
        transitionSpaceAt: 2000,
        expectedAtTransition: undefined,
        followUpPos: "(-11,34,28)",
        followUpPosAt: 2100,
        expectedAfterFollowUp: [-11, 34, 28] as const,
      },
      {
        label: "same-timestamp transition with distinct destination coordinates is accepted immediately",
        transitionPos: "(-11,34,28)",
        transitionPosAt: 2000,
        transitionSpaceAt: 2000,
        expectedAtTransition: [-11, 34, 28] as const,
        followUpPos: "(-10,34,28)",
        followUpPosAt: 2500,
        expectedAfterFollowUp: [-10, 34, 28] as const,
      },
    ] as const;

    for (const row of cases) {
      await t.test(row.label, async () => {
        const memory = createInMemoryWorldStore({ providerId: "world:memory" });
        const world = { worldId: "cross-space", generation: "one", adapterId: "sensor" };
        const session = { sessionKey: "cross-space-session", world: { ...world, worldKey: "cross-space" } };
        const scope = { type: "agent", agentId: session.sessionKey } as const;
        const provider = createWorldModelProvider({ store: memory, trustedSourceIds: ["sensor"] });
        const self = { kind: "object", objectId: "self", worldId: world.worldId } as const;
        const baseObs = {
          kind: "assertion", world, origin: "observed", recordedAt: 1000,
          source: { kind: "direct_observation", sourceId: "sensor", recordedAt: 1000 }, evidenceRefs: [],
        } as const;
        const ledger = createSessionWorldLedger(
          { openWorldProvider: () => provider },
          session,
          { adapterId: world.adapterId, stateSnapshot: { selfSubject: { kind: "object", id: "self" } } },
          undefined,
          () => 2000,
        );
        try {
          const initialBatch = {
            world,
            observations: [
              { ...baseObs, observationId: "init-space", subject: self, property: { namespace: "sensor", name: "dimension" },
                value: { type: "string" as const, value: "space_a" }, observedAt: 1000 },
              { ...baseObs, observationId: "init-pos", subject: self, property: { namespace: "sensor", name: "position" },
                value: { type: "string" as const, value: "(-131,72,111)" }, observedAt: 1000 },
            ],
          };
          const initRes = await provider.ingest(initialBatch, { scope });
          await ledger.observe(initialBatch, initRes);
          await ledger.refresh();
          assert.equal(ledger.runtimeFacts().currentSpace, "space_a", row.label);
          assert.deepEqual(ledger.runtimeFacts().currentPosition, [-131, 72, 111], row.label);

          const transitionBatch = {
            world,
            observations: [
              { ...baseObs, observationId: "next-space", subject: self, property: { namespace: "sensor", name: "dimension" },
                value: { type: "string" as const, value: "space_b" }, observedAt: row.transitionSpaceAt, recordedAt: row.transitionSpaceAt },
              ...(row.transitionPos === undefined ? [] : [{
                ...baseObs, observationId: "next-pos", subject: self, property: { namespace: "sensor", name: "position" },
                value: { type: "string" as const, value: row.transitionPos }, observedAt: row.transitionPosAt!, recordedAt: row.transitionPosAt!,
              }]),
            ],
          };
          const transRes = await provider.ingest(transitionBatch, { scope });
          await ledger.observe(transitionBatch, transRes);
          await ledger.refresh();
          assert.equal(ledger.runtimeFacts().currentSpace, "space_b", row.label);
          assert.deepEqual(ledger.runtimeFacts().currentPosition, row.expectedAtTransition, row.label);

          const followUpBatch = {
            world,
            observations: [{
              ...baseObs, observationId: "follow-pos", subject: self, property: { namespace: "sensor", name: "position" },
              value: { type: "string" as const, value: row.followUpPos }, observedAt: row.followUpPosAt, recordedAt: row.followUpPosAt,
            }],
          };
          const followRes = await provider.ingest(followUpBatch, { scope });
          await ledger.observe(followUpBatch, followRes);
          await ledger.refresh();
          assert.deepEqual(ledger.runtimeFacts().currentPosition, row.expectedAfterFollowUp, row.label);
        } finally {
          await ledger.close();
          await memory.close?.();
        }
      });
    }
  });

  it("reuses the ledger worker with fresh WAL snapshots and retires it on idle, failure and close", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const world = { worldId: "pool", generation: "one", adapterId: "sensor" };
    const session = { sessionKey: "sampler", world: { ...world, worldKey: "pool" } };
    const provider = fx.stores.openWorldProvider("pool", { sessionKey: session.sessionKey, trustedSourceIds: ["sensor"] });
    assert.equal((await provider.health()).status, "healthy");
    const ledger = createSessionWorldLedger(fx.stores, session, {
      adapterId: "sensor", stateSnapshot: { selfSubject: { kind: "object", id: "self" } },
    }, undefined, () => 1000, join(fx.dataDir, "sessions", session.sessionKey, "world.sqlite"));
    t.after(() => ledger.close());
    const threads: Worker[] = [];
    const started = (worker: Worker) => { threads.push(worker); };
    process.on("worker", started);
    t.after(() => process.off("worker", started));
    t.mock.timers.enable({ apis: ["setTimeout"] });

    assert.equal((await ledger.refresh()).worldLedger.storageComplete, true);
    assert.equal(threads.length, 1);
    const result = await provider.ingest({ world, observations: [{
      kind: "assertion", world, observationId: "new-position", origin: "observed", recordedAt: 1000, observedAt: 1000,
      source: { kind: "direct_observation", sourceId: "sensor", recordedAt: 1000 }, evidenceRefs: [],
      subject: { kind: "object", objectId: "self", worldId: "pool" }, property: { namespace: "sensor", name: "position" },
      value: { type: "string", value: "(4,5,6)" },
    }] }, { scope: { type: "agent", agentId: "sampler" } });
    assert.equal(result.results[0]?.status, "accepted");
    assert.deepEqual((await ledger.refresh(1)).currentPosition, [4, 5, 6]);
    assert.equal(threads.length, 1, "both projections use the same worker");

    // Short idle pauses (e.g., 30s between turns) must keep the worker warm to avoid cold restarts.
    t.mock.timers.tick(30_000);
    assert.notEqual(threads[0].threadId, -1, "worker must stay warm across short idle pauses");

    const idleExit = once(threads[0], "exit");
    t.mock.timers.tick(DEFAULT_WORLD_LEDGER_WORKER_IDLE_MS);
    await idleExit;
    process.once("worker", (worker: Worker) => worker.once("online", () => { void worker.terminate(); }));
    assert.equal((await ledger.refresh(2)).worldLedger.storageComplete, false, "an interrupted scan is incomplete");
    assert.equal(threads.length, 2, "idle retirement permits a new read");
    assert.deepEqual((await ledger.refresh(3)).currentPosition, [4, 5, 6]);
    assert.equal(threads.length, 3, "an unexpected exit permits a new read");
    await ledger.close();
    assert.equal(threads[2].threadId, -1, "close waits for the active worker to exit");
  });

  it("shares one ledger worker across live Sessions and waits for its exit on service close", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    const sessions = ["first", "second"];
    for (const key of sessions) {
      await fx.service.createSession(spec({ sessionKey: key, worldKey: key }));
      assert.equal((await fx.stores.openWorldProvider(key, { sessionKey: key }).health()).status, "healthy");
      await fx.stores.getMemoryProvider({ kind: "session", sessionKey: key });
    }
    const threads: Worker[] = [];
    const started = (worker: Worker) => { threads.push(worker); };
    process.on("worker", started);
    t.after(() => process.off("worker", started));
    for (const key of sessions) await fx.service.start(key);
    await Promise.all(sessions.map(key => fx.service.recordRunFinished(key, "sample")));
    assert.equal(threads.length, 1);
    await fx.service.close();
    assert.equal(threads[0].threadId, -1);
  });

  it("debounces observation persistence and flushes recent learning transitions on close", async (t) => {
    let emit: ((batch: WorldObservationBatch) => void) | undefined;
    const fx = await fixture({
      async hostFactory({ module, host }) {
        const adapter = await module.createHost(host as AdapterHostInput);
        adapter.subscribeObservations = listener => {
          emit = listener;
          return () => { emit = undefined; };
        };
        return adapter;
      },
    });
    t.after(() => fx.cleanup());
    const session = "session-1";
    await seedProfile(fx);
    await fx.service.createSession(spec({ driver: { skillDerivationEnabled: true } }));
    await fx.service.start(session);
    const port = await fx.service.driverPort(session);
    assert.ok(port && emit);
    const observer = port.observer;
    const publish = emit;
    const world = { worldId: "world-1", generation: "gen-1", adapterId: "gridworld" };
    const ingest = async (properties: string[], value: number) => {
      const at = ++fx.now.value;
      const result = await ingestAndWait(observer, publish, { world, observations: properties.map(name => ({
        kind: "assertion", observationId: `${name}-${at}`, world, origin: "observed", observedAt: at, recordedAt: at,
        subject: { kind: "entity", entityId: "probe", worldId: world.worldId }, property: { namespace: "probe", name },
        source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: at }, evidenceRefs: [],
        value: { type: "number", value },
      })) });
      assert.ok(result.results.every(entry => entry.status === "accepted"), `observation batch at ${at}`);
    };
    await ingest(["retained", "evicted", "neighbor"], 0);
    for (let start = 0; start < 4_093; start += 256) {
      await ingest(Array.from({ length: Math.min(256, 4_093 - start) }, (_, offset) => `filler-${start + offset}`), 0);
    }
    await ingest(["retained"], 0);
    await ingest(["overflow"], 0);
    const store = createFileLearningOpportunityStore({ dataDir: fx.dataDir });
    const before = await store.load(session);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await ingest(["retained", "neighbor", "evicted"], 1);
    await ingest(["retained", "neighbor", "evicted"], 2);
    t.mock.timers.tick(2_499);
    // A subsequent hub observation completes after the preceding world changes.
    await fx.service.recordRunFinished(session, "barrier");
    assert.deepEqual(await store.load(session), before, "detector-only changes wait for the debounce deadline");
    await fx.service.close();
    const snapshot = await store.load(session);
    const detector = snapshot?.detectors["effect-reverted"] as {
      entries: { key: string; values: { value: { value: number } }[] }[];
    };
    const valuesFor = (name: string) => detector.entries.find(entry => entry.key.includes(`"name":"${name}"`))
      ?.values.map(sample => sample.value.value);
    assert.deepEqual(valuesFor("retained"), [0, 1, 2]);
    assert.deepEqual(valuesFor("neighbor"), [0, 1, 2]);
    assert.deepEqual(valuesFor("evicted"), [1, 2], "an evicted key starts a new baseline");
  });

  it("persists a learning fact from a Run that was finishing when the Session closed", async (t) => {
    const workspace = createWorkingContextStore({ persistence: createInMemoryWorkingContextPersistence() });
    const fx = await fixture({ workspaceStoreFor: () => workspace });
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    await fx.service.createSession(spec({ driver: { skillDerivationEnabled: true } }));
    await fx.service.start("session-1");
    let release!: () => void;
    let start!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { start = resolve; });
    const read = workspace.getActive.bind(workspace);
    t.mock.method(workspace, "getActive", async (sessionId: string) => {
      start();
      await gate;
      return read(sessionId);
    });
    const finished = fx.service.recordRunFinished("session-1", "finishing");
    await started;
    try {
      await fx.service.close();
    } finally {
      release();
    }
    await finished;
    const snapshot = await createFileLearningOpportunityStore({ dataDir: fx.dataDir }).load("session-1");
    assert.equal((snapshot?.detectors["untried-candidate"] as { runs: number } | undefined)?.runs, 1);
  });

  it("backfills file-backed world ledgers in a worker and disposes pending reconciliation", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const world = { worldId: "ledger", generation: "one", adapterId: "sensor" };
    const session = { sessionKey: "sampler", world: { ...world, worldKey: "ledger" } };
    const scope = { type: "agent", agentId: session.sessionKey } as const;
    const provider = fx.stores.openWorldProvider(session.world.worldKey, { sessionKey: session.sessionKey, trustedSourceIds: ["sensor"] });
    const environment = { adapterId: world.adapterId, stateSnapshot: { selfSubject: { kind: "object", id: "self" } } } as const;
    const path = join(fx.dataDir, "sessions", session.sessionKey, "world.sqlite");
    const ledger = createSessionWorldLedger(fx.stores, session, environment, undefined, () => 1000, path);
    t.after(() => ledger.close());
    const reading = { kind: "assertion", world, origin: "observed", observedAt: 1000, recordedAt: 1000,
      source: { kind: "direct_observation", sourceId: "sensor", recordedAt: 1000 }, evidenceRefs: [] } as const;
    const subject = { kind: "object", objectId: "stockroom", worldId: world.worldId,
      locationRef: { providerId: "sensor", resourceType: "location", resourceId: "site" } } as const;
    const seed = await provider.ingest({ world, observations: [
      ...Array.from({ length: 140 }, (_, index) => ({ ...reading, observationId: `noise-${index}`,
        subject: { ...subject, objectId: `marker-${index}` }, property: { namespace: "sensor", name: "block.name" },
        value: { type: "string" as const, value: "marker" } })),
      { ...reading, observationId: "stock", subject, property: { namespace: "sensor", name: "contents" },
        value: { type: "json", schemaId: "stock", value: { items: { coil: 7 } } } },
    ] }, { scope });
    assert.ok(seed.results.every(entry => entry.status === "accepted"));
    const read = t.mock.method(provider, "getCurrent");
    const initial = ledger.refresh();
    assert.equal(ledger.runtimeFacts().verifiedStorageAssetCounts, undefined);
    const sample = await initial;
    assert.equal(sample.worldLedger.storageComplete, true);
    assert.deepEqual(sample.worldLedger.verifiedStorageCounts, new Map([["coil", 7]]));
    assert.equal([...ledger.readObjectSnapshot().items].length, 1);
    assert.equal(read.mock.calls.length, 0, "the worker must read SQLite without paging the main-thread provider");

    const oldPath = join(fx.dir, "older-ledger.sqlite");
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      database.prepare("VACUUM INTO ?").run(oldPath);
    } finally {
      database.close();
    }
    const raced = createSessionWorldLedger(fx.stores, session, environment, undefined, () => 1000, oldPath);
    t.after(() => raced.close());
    const health = provider.health.bind(provider);
    let release!: () => void;
    let start!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { start = resolve; });
    const delay = t.mock.method(provider, "health", async () => {
      start();
      await gate;
      return health();
    });
    const starting = raced.refresh();
    await started;
    try {
      const batch = { world, observations: [{ ...reading, observationId: "motion",
        subject: { ...subject, objectId: "self" }, property: { namespace: "sensor", name: "position" },
        value: { type: "string" as const, value: "(4,5,6)" } }] };
      const result = await provider.ingest(batch, { scope });
      assert.equal(result.results[0]?.status, "accepted");
      await raced.observe(batch, result);
      assert.deepEqual(raced.runtimeFacts().currentPosition, [4, 5, 6]);
    } finally {
      release();
      delay.mock.restore();
    }
    const guarded = await starting;
    assert.deepEqual(guarded.currentPosition, [4, 5, 6]);
    assert.deepEqual(guarded.worldLedger.verifiedStorageCounts, new Map([["coil", 7]]), "backfill still contributes older storage");

    await t.test("reconciles a new offline boundary while the previous scan is pending", async (t) => {
      const aging = createSessionWorldLedger(fx.stores, session, environment, undefined, () => 1001, path);
      t.after(() => aging.close());
      let startScan!: () => void;
      let releaseScan!: () => void;
      const scanStarted = new Promise<void>(resolve => { startScan = resolve; });
      const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
      t.mock.method(provider, "health", async () => {
        startScan();
        await scanGate;
        return health();
      });

      const beforeOffline = aging.refresh();
      await scanStarted;
      const afterOffline = aging.refresh(1001);
      releaseScan();

      const [superseded, reconciled] = await Promise.all([beforeOffline, afterOffline]);
      assert.equal(superseded.worldLedger.storageComplete, false);
      assert.equal(reconciled.worldLedger.storageComplete, true);
      assert.equal(reconciled.worldLedger.verifiedStorageCounts, undefined);
      assert.deepEqual(reconciled.worldLedger.rememberedStorageCounts, new Map([["coil", 7]]));
    });

    const retiring = raced.refresh(1001);
    await raced.close();
    assert.equal((await retiring).worldLedger.storageComplete, false);
    assert.equal(read.mock.calls.filter(call => call.arguments[0].subjectKind === "object").length, 0);
  });

  it("prefilters noisy SQLite object rows without losing storage, dimension, or deduplicating dual container views", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const world = { worldId: "noisy-ledger", generation: "one", adapterId: "sensor" };
    const session = { sessionKey: "sampler", world: { ...world, worldKey: "noisy-ledger" } };
    const scope = { type: "agent", agentId: session.sessionKey } as const;
    const provider = fx.stores.openWorldProvider(session.world.worldKey, { sessionKey: session.sessionKey, trustedSourceIds: ["sensor"] });
    const environment = {
      adapterId: world.adapterId,
      stateSnapshot: {
        selfSubject: { kind: "object", id: "self" },
        fields: { dimension: "environment.dimension" },
      },
    } as const;
    const path = join(fx.dataDir, "sessions", session.sessionKey, "world.sqlite");
    const ledger = createSessionWorldLedger(fx.stores, session, environment, undefined, () => 2000, path);
    t.after(() => ledger.close());
    const reading = {
      kind: "assertion", world, origin: "observed", observedAt: 2000, recordedAt: 2000,
      source: { kind: "direct_observation", sourceId: "sensor", recordedAt: 2000 }, evidenceRefs: [],
    } as const;
    const located = (objectId: string) => ({
      kind: "object" as const, objectId, worldId: world.worldId,
      locationRef: { providerId: "sensor", resourceType: "location", resourceId: objectId },
    });
    const batch: WorldAssertionObservation[] = [
      ...Array.from({ length: 600 }, (_, i) => ({
        ...reading,
        observationId: `terrain-${i}`,
        subject: located(`cell-${i}`),
        property: { namespace: "sensor", name: i % 2 === 0 ? "terrain.support" : "terrain.label" },
        value: i % 2 === 0
          ? { type: "json" as const, schemaId: "terrain.cell.v1", value: { kind: "stone", x: i, y: 0, z: 0 } }
          : { type: "string" as const, value: "stone" },
      })),
      {
        ...reading,
        observationId: "world-dim",
        subject: { kind: "object", objectId: "world:global", worldId: world.worldId },
        property: { namespace: "sensor", name: "environment.dimension" },
        value: { type: "string", value: "surface" },
      },
      {
        ...reading,
        observationId: "dual-container",
        subject: located("crate-dual"),
        property: { namespace: "sensor", name: "container.contents" },
        value: {
          type: "json",
          schemaId: "container.v1",
          value: {
            items: { crystal: 3, pick: 1 },
            slots: [
              { slot: 0, name: "crystal", count: 3 },
              { slot: 1, name: "pick", count: 1, durabilityUsed: 5, maxDurability: 20 },
            ],
          },
        },
      },
      {
        ...reading,
        observationId: "summary-only-container",
        subject: located("crate-summary"),
        property: { namespace: "sensor", name: "container.contents" },
        value: {
          type: "json",
          schemaId: "container.v1",
          value: { items: { shard: 4 }, slots: [] },
        },
      },
      {
        ...reading,
        observationId: "empty-dual-container",
        subject: located("crate-empty"),
        property: { namespace: "sensor", name: "container.contents" },
        value: {
          type: "json",
          schemaId: "container.v1",
          value: { items: {}, slots: [] },
        },
      },
      {
        ...reading,
        observationId: "remembered-dual-container",
        subject: located("crate-old"),
        property: { namespace: "sensor", name: "container.contents" },
        value: {
          type: "json",
          schemaId: "container.v1",
          value: {
            stale: true,
            items: { relic: 3 },
            slots: [{ slot: 0, name: "relic", count: 3 }],
          },
        },
      },
    ];
    for (let i = 0; i < batch.length; i += 100) {
      const res = await provider.ingest({ world, observations: batch.slice(i, i + 100) }, { scope });
      assert.ok(res.results.every(entry => entry.status === "accepted"));
    }
    const sample = await ledger.refresh();
    assert.equal(sample.worldLedger.storageComplete, true);
    assert.equal(sample.currentSpace, "surface");
    assert.deepEqual(sample.worldLedger.verifiedStorageCounts, new Map([["crystal", 3], ["pick", 1], ["shard", 4]]));
    assert.deepEqual(sample.worldLedger.verifiedStorageDurability, new Map([["pick", { remaining: 15, maximum: 20, stacks: 1 }]]));
    assert.deepEqual(sample.worldLedger.rememberedStorageCounts, new Map([["relic", 3]]));
    assert.deepEqual(sample.worldLedger.verifiedContainers?.get("crate-empty\u0000container.contents")?.counts, new Map());
    assert.equal([...ledger.readObjectSnapshot().items].length, 4);
  });


  it("feeds terminal movement and world-ledger readings into the next gathering context", async (t) => {
    const tails: string[] = [];
    let movement = 0;
    let emitBatch: ((batch: WorldObservationBatch) => void) | undefined;
    const fx = await fixture({
      async hostFactory({ module, host }) {
        const adapter = await module.createHost(host as AdapterHostInput);
        adapter.subscribeObservations = listener => {
          emitBatch = listener;
          return () => { emitBatch = undefined; };
        };
        const read = adapter.readEnvironmentIdentity.bind(adapter);
        t.mock.method(adapter, "readEnvironmentIdentity", async () => ({ ...await read(), dimension: "upper", stateSnapshot: {
          selfSubject: { kind: "entity", id: "sampler" }, fields: { inventory: "pack", position: "pose", dimension: "region" },
        } }));
        return adapter;
      },
      modelFor: () => ({ id: "fixture", async generate(request) {
        tails.push(request.messages.filter(m => m.role === "user").at(-1)?.content ?? "");
        if (!movement) return stopResponse();
        const id = movement;
        movement = 0;
        return { finishReason: "tool_calls", toolCalls: [{ id: `walk-${id}`, name: "skill__execute",
          arguments: { skill: "grid.move_step", inputs: { target: "east" } } }], metadata: { providerId: "fake", model: request.model } };
      } }),
    });
    t.after(() => fx.cleanup());
    const world = { worldId: "world-1", generation: "gen-1", adapterId: "gridworld" };
    const provider = fx.stores.openWorldProvider("world-1", { sessionKey: "session-1", trustedSourceIds: ["gridworld"], clock: () => fx.now.value });
    await seedProfile(fx);
    await fx.service.createSession(spec({ driver: { shortActionWaitMs: 1_500 } }));
    await fx.service.start("session-1");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    const store = createWorkingContextStore({ persistence: createFileWorkingContextPersistence({
      dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
    }) });
    const stage = await store.create({ sessionId: port.sessionId, horizon: "stage", goalKind: "gathering",
      needs: [{ resource: "charge", quantity: 20 }], anchors: [
        { label: "Portal", location: "upper (0,0,0)" }, { label: "Station", location: "bench (0,0,0)" },
        { label: "Passage", location: "corridor (0,0,0)" },
      ] });
    assert.ok(emitBatch);
    const ingested = new Promise<void>((resolve, reject) => {
      const stop = port.observer.subscribe(event => {
        if (!event.kind.startsWith("observation_")) return;
        stop();
        if (event.kind === "observation_ingested") resolve();
        else reject(new Error(JSON.stringify(event.payload)));
      });
    });
    emitBatch({ world, observations: [{ kind: "assertion", observationId: "passing-through", world,
      subject: { kind: "entity", entityId: "sampler", worldId: world.worldId }, property: { namespace: "fixture", name: "region" },
      origin: "reported", assertedAt: 900, recordedAt: 900, source: { kind: "adapter_report", sourceId: "gridworld", recordedAt: 900 },
      evidenceRefs: [], value: { type: "string", value: "corridor" },
    }] });
    await ingested;
    const sample = async (count: number) => {
      const at = fx.now.value;
      const reading = { kind: "assertion", world, subject: { kind: "entity", entityId: "sampler", worldId: world.worldId },
        origin: "observed", observedAt: at, recordedAt: at, source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: at },
        evidenceRefs: [] } as const;
      const result = await provider.ingest({ world, observations: [
        { ...reading, observationId: `inventory-${at}`, property: { namespace: "fixture", name: "pack" },
          value: { type: "json", schemaId: "stock", value: { charge: count } } },
        { ...reading, observationId: `position-${at}`, property: { namespace: "fixture", name: "pose" },
          value: { type: "string", value: `(${(12 - count) * 16},0,0)` } },
        { ...reading, observationId: `space-${at}`, property: { namespace: "fixture", name: "region" },
          value: { type: "string", value: "lower" } },
      ] }, { scope: { type: "agent", agentId: "session-1" } });
      assert.ok(result.results.every(entry => entry.status === "accepted"));
      await fx.service.recordRunFinished("session-1");
    };
    await sample(12);
    for (const id of [1, 2, 3]) {
      movement = id;
      fx.now.value += 1_000;
      await port.runtime.run({ trigger: { type: "user_input", content: `Take step ${id}.` } });
      await sample(12 - id);
    }
    await port.runtime.run({ trigger: { type: "user_input", content: "Read the measurements." } });
    assert.match(tails.at(-1) ?? "", /3 movement executions/);
    assert.match(tails.at(-1) ?? "", /Gathering burn-rate fact \(session-wide\): charge -3 over ~3sec online.*9 carried/);
    assert.match(tails.at(-1) ?? "", /upper \(0,0,0\) \[space: upper\]/);
    assert.match(tails.at(-1) ?? "", /bench \(0,0,0\) \[~48m -X, dx=-48, dy=0, dz=0\]/);
    assert.match(tails.at(-1) ?? "", /corridor \(0,0,0\) \[space: corridor\]/);
    await store.update({ sessionId: port.sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
      goalKind: "exploration", operationId: "survey-route" });
    await port.runtime.run({ trigger: { type: "user_input", content: "Read the route." } });
    assert.match(tails.at(-1) ?? "", /Exploration route fact: ~48m net new-territory span @\(48,0,0\) \(~48m in unvisited area, ~48m net from stage start\)\./);
    assert.match(tails.at(-1) ?? "", /Carried supplies & gear fact \(observed\): stacks charge x9\./);
  });
  it("resolves world-scoped dimension fields across portal transitions and persists visited sectors across restarts", async (t) => {
    const tails: string[] = [];
    let emitBatch: ((batch: WorldObservationBatch) => void) | undefined;
    let multiTurnSteps = 0;
    let onMultiTurnStep: (() => Promise<void>) | undefined;
    const fx = await fixture({
      async hostFactory({ module, host }) {
        const adapter = await module.createHost(host as AdapterHostInput);
        adapter.subscribeObservations = listener => {
          emitBatch = listener;
          return () => { emitBatch = undefined; };
        };
        const read = adapter.readEnvironmentIdentity.bind(adapter);
        t.mock.method(adapter, "readEnvironmentIdentity", async () => ({ ...await read(), dimension: "overworld", stateSnapshot: {
          selfSubject: { kind: "object", id: "world:player" },
          fields: { inventory: "self.pack", position: "self.position", dimension: "environment.dimension" },
        } }));
        return adapter;
      },
      modelFor: () => ({ id: "fixture", async generate(request) {
        tails.push(request.messages.filter(m => m.role === "user").at(-1)?.content ?? "");
        if (multiTurnSteps > 0) {
          const stepId = multiTurnSteps--;
          await onMultiTurnStep?.();
          return { finishReason: "tool_calls", toolCalls: [{ id: `step-${stepId}`, name: "skill__execute",
            arguments: { skill: "grid.move_step", inputs: { target: "east" } } }], metadata: { providerId: "fake", model: request.model } };
        }
        return stopResponse();
      } }),
    });
    t.after(() => fx.cleanup());
    const world = { worldId: "world-1", generation: "gen-1", adapterId: "gridworld" };
    await seedProfile(fx);
    await fx.service.createSession(spec({ driver: { shortActionWaitMs: 1_500 } }));
    await fx.service.start("session-1");
    let port = await fx.service.driverPort("session-1");
    assert.ok(port);
    assert.ok(emitBatch);
    const store = createWorkingContextStore({ persistence: createFileWorkingContextPersistence({
      dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
    }) });
    const firstStage = await store.create({
      sessionId: port.sessionId, horizon: "stage", goalKind: "exploration",
      anchors: [{ label: "Base", location: "overworld (100,70,-268)" }, { label: "Landing", location: "the_nether (15,64,-32)" }],
    });
    const ingestStep = async (space: string, x: number, y: number, z: number, finishRun = true) => {
      fx.now.value += 1_000;
      const at = fx.now.value;
      const currentPort = await fx.service.driverPort("session-1");
      assert.ok(currentPort);
      const ingested = new Promise<void>((resolve, reject) => {
        const stop = currentPort.observer.subscribe(event => {
          if (!event.kind.startsWith("observation_")) return;
          stop();
          if (event.kind === "observation_ingested") resolve();
          else reject(new Error(JSON.stringify(event.payload)));
        });
      });
      emitBatch!({ world, observations: [
        { kind: "assertion", observationId: `dim-${at}`, world,
          subject: { kind: "object", objectId: "world:global", worldId: world.worldId },
          property: { namespace: "fixture", name: "environment.dimension" },
          origin: "observed", observedAt: at, recordedAt: at,
          source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: at },
          evidenceRefs: [], value: { type: "string", value: space } },
        { kind: "assertion", observationId: `pos-${at}`, world,
          subject: { kind: "object", objectId: "world:player", worldId: world.worldId },
          property: { namespace: "fixture", name: "self.position" },
          origin: "observed", observedAt: at, recordedAt: at,
          source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: at },
          evidenceRefs: [], value: { type: "json", schemaId: "vec3", value: { x, y, z } } },
      ] });
      await ingested;
      if (finishRun) await fx.service.recordRunFinished("session-1");
    };
    await ingestStep("overworld", 100, 70, -268);
    await ingestStep("the_nether", 15, 64, -32);
    let netherZ = -32;
    multiTurnSteps = 2;
    onMultiTurnStep = async () => {
      netherZ -= 16;
      await ingestStep("the_nether", 15, 64, netherZ, false);
    };
    // Prove intra-run execution facts update the exploration ledger before recordRunFinished!
    await port.runtime.run({ trigger: { type: "user_input", content: "Advance two steps in one run." } });
    assert.match(tails.at(-1) ?? "", /overworld \(100,70,-268\) \[space: overworld\]/);
    assert.match(tails.at(-1) ?? "", /the_nether \(15,64,-32\) \[~32m \+Z, dx=0, dy=0, dz=\+32\]/);
    assert.match(tails.at(-1) ?? "",
      /Exploration route fact: ~32m net new-territory span @\(15,64,-64\) \(~32m in 3 new 16m sectors, ~32m net from stage start\)\./);
    await fx.service.recordRunFinished("session-1");
    // Restart while firstStage is STILL OPEN to prove activeStage route + stage duration survive daemon restarts!
    await fx.service.stop("session-1");
    await fx.service.start("session-1");
    port = await fx.service.driverPort("session-1");
    assert.ok(port);
    await ingestStep("the_nether", 15, 64, -64);
    await port.runtime.run({ trigger: { type: "user_input", content: "Resume open stage after restart." } });
    assert.match(tails.at(-1) ?? "",
      /Exploration route fact: ~32m net new-territory span @\(15,64,-64\) \(~32m in 3 new 16m sectors, ~32m net from stage start\)\./);
    await fx.service.recordRunFinished("session-1");
    await store.setLifecycle({ sessionId: port.sessionId, workspaceId: firstStage.workspaceId, expectedRevision: firstStage.revision,
      operationId: "close-first", lifecycle: "closed" });
    // Restart again and open a new stage to prove visited-sectors.json marks prior sectors as known!
    await fx.service.stop("session-1");
    await fx.service.start("session-1");
    port = await fx.service.driverPort("session-1");
    assert.ok(port);
    await store.create({ sessionId: port.sessionId, horizon: "stage", goalKind: "exploration" });
    await ingestStep("the_nether", 15, 64, -32);
    await ingestStep("the_nether", 15, 64, -48);
    await ingestStep("the_nether", 15, 64, -64);
    await port.runtime.run({ trigger: { type: "user_input", content: "Repeat Nether route after restart." } });
    assert.match(tails.at(-1) ?? "",
      /Exploration route fact: 0m in unvisited area \(~32m travelled across 3 previously visited 16m sectors, ~32m net from stage start, furthest @\(15,64,-64\)\)\./);
    await ingestStep("the_nether", 15, 64, -80);
    await port.runtime.run({ trigger: { type: "user_input", content: "Extend beyond known corridor." } });
    assert.match(tails.at(-1) ?? "",
      /Exploration route fact: ~16m net new-territory span @\(15,64,-80\) \(~16m in 1 new 16m sector, ~32m in known\/revisited area \(3 prior sectors\); ~48m net from stage start\)\./);
  });
  it("includes older projects beyond the Agent's 32-entry workspace list in the operator view", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const key = "session-1";
    assert.deepEqual(await fx.service.workspaces(key), []);
    await seedProfile(fx);
    await fx.service.createSession(spec());
    assert.deepEqual(await fx.service.workspaces(key), []);
    const { coreSessionId: sessionId } = await fx.service.start(key);
    assert.ok(sessionId);
    const store = createWorkingContextStore({ persistence: createFileWorkingContextPersistence({
      dataDir: join(fx.dataDir, "sessions", key, "workspace"),
    }) });
    const project = await store.create({ sessionId, horizon: "project", goal: "Keep surveying" });
    for (let index = 0; index < 32; index++) {
      const stage = await store.create({ sessionId, horizon: "stage", goal: `Survey ${index}`, select: false });
      await store.setLifecycle({
        sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision, operationId: "archive", lifecycle: "closed",
      });
    }
    const records = await fx.service.workspaces(key);
    assert.equal(records.length, 33);
    assert.equal(records[0]?.workspaceId, project.workspaceId);
  });

  for (const enabled of [undefined, false, true]) {
    it(`isolates affect in the live session when enabled is ${enabled}`, async (t) => {
      const fx = await fixture();
      t.after(() => fx.cleanup());
      await seedProfile(fx);
      const key = "session-1";
      let next: "add" | "evaluate" | undefined;
      const requests: ModelRequest[] = [];
      fx.setModel(() => ({
        id: "probe", async generate(request) {
          requests.push(request);
          const operation = next;
          if (!operation) return stopResponse();
          if (operation === "evaluate" && !(request.tools ?? []).some((tool) => tool.name === "cognitive__analyze")) {
            return {
              finishReason: "tool_calls",
              toolCalls: [{
                id: "load-cognitive-affect", name: "system_tools__load", arguments: { packageId: "cognitive-learning" },
              }],
              metadata: { providerId: "fake", model: request.model },
            };
          }
          next = undefined;
          return {
            finishReason: "tool_calls",
            toolCalls: [operation === "add" ? {
              id: "agenda-add", name: "context__agenda", arguments: { operation, text: "Inspect the map later" },
            } : {
              id: "evaluate", name: "cognitive__analyze", arguments: {
                operation, moduleIds: ["affect"], inputRefs: [], subject: { kind: "project", projectId: "stage" },
              },
            }],
            metadata: { providerId: "fake", model: request.model },
          };
        },
      }));
      await fx.service.createSession(spec({
        brief: { goal: { description: "Observe the current area" } },
        actionThought: { enabled: true }, ...(enabled !== undefined && { affect: { enabled, stallRuns: 2, boredomReviewThreshold: 0.1 } }),
      }));
      await fx.service.start(key);
      const port = await fx.service.driverPort(key);
      assert.ok(port);
      for (const op of ["add", "evaluate"] as const) {
        next = op;
        await port.runtime.run({ trigger: { type: "user_input", content: "Observe" } });
        await fx.service.recordRunFinished(key);
        fx.now.value += 1;
      }
      const messages = requests.flatMap(request => request.messages);
      const system = messages.filter(message => message.role === "system").map(message => message.content).join("\n");
      const tail = messages.filter(message => message.role === "user").map(message => message.content).join("\n");
      assert.equal(system.includes("stage_review"), enabled === true);
      assert.equal(tail.includes("Affect:"), enabled === true);
      const evaluations = messages.filter(message => message.role === "tool").map(message => message.content).join("\n");
      assert.match(evaluations, enabled ? /"kind"\s*:\s*"affect"/ : /no selected module is configured/);
      const thoughts = port.observer.history().filter(event => event.kind === "action:thought");
      assert.ok(thoughts.length);
      for (const thought of thoughts) assert.equal(Object.hasOwn(thought.payload as object, "affect"), enabled === true);
      assert.equal(existsSync(join(fx.dataDir, "sessions", key, "affect-state.json")), enabled === true);
      assert.equal((await fx.service.affectStatus?.(key))?.enabled ?? false, enabled === true);
      const review = fx.service.drainSignals(key).find(signal => signal.source === "stage_review");
      assert.equal(Boolean(review), enabled === true);
      if (review) assert.equal(JSON.parse(review.summary).candidateAgendas[0].text, "Inspect the map later");
      assert.equal(fx.service.consumeGoalStagnationEscalation?.(key), enabled === true);
      assert.equal(fx.service.consumeGoalStagnationEscalation?.(key), false);
      await fx.service.stop(key);
      assert.equal((await fx.service.affectStatus?.(key))?.enabled ?? false, enabled === true);
      assert.equal((await fx.service.agenda(key))[0]?.text, "Inspect the map later");
    });
  }

  for (const enabled of [false, true]) {
    it(`records a final checklist and its parent project after stage closure with affect enabled=${enabled}`, async (t) => {
      const fx = await fixture();
      t.after(() => fx.cleanup());
      await seedProfile(fx);
      const key = "session-1";
      await fx.service.createSession(spec({ affect: { enabled } }));
      const { coreSessionId: sessionId } = await fx.service.start(key);
      assert.ok(sessionId);
      const store = createWorkingContextStore({ persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", key, "workspace"),
      }) });
      const parent = await store.create({ sessionId, horizon: "project", summary: "Survey", milestones: ["Verify measurements"] });
      for (const index of [1, 2, 3]) {
        const stage = await store.create({ sessionId, horizon: "stage", parentWorkspaceId: parent.workspaceId,
          summary: `Measurement ${index}`, checklist: ["Record"] });
        await fx.service.recordRunFinished(key);
        if (enabled) await fx.service.updateAffect(key, { satisfaction: 0.25 });
        await store.update({ sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
          lifecycle: "closed", checklistOps: [{ op: "mark_done", id: stage.checklist![0]!.id }], operationId: `close-${index}` });
        assert.equal(await fx.service.workspace(key), null);
        await fx.service.recordRunFinished(key);
        if (enabled) assert.equal((await fx.service.affectStatus(key))?.vector.satisfaction, index < 3 ? 0.47 : 0.25);
        const fact = fx.service.drainSignals(key).filter(item => item.source === "goal_progress_facts")
          .map(item => JSON.parse(item.summary)).find(item => item.fact === "project_milestone_stagnation");
        assert.equal(fact?.stagesCompletedSinceMilestoneProgress, index === 3 ? 3 : undefined);
      }
      assert.deepEqual((await store.get(sessionId, parent.workspaceId))?.milestones, parent.milestones);
    });
  }

  it("refreshes the project rework fact between stages against the open project's milestones", async (t) => {
    const tails: string[] = [];
    const fx = await fixture({ modelFor: () => ({ id: "fixture", async generate(request) {
      tails.push(request.messages.filter(message => message.role === "user").at(-1)?.content ?? "");
      return stopResponse();
    } }) });
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    const key = "session-1";
    await fx.service.createSession(spec());
    await fx.service.start(key);
    const port = await fx.service.driverPort(key);
    assert.ok(port);
    const sessionId = port.sessionId;
    const store = createWorkingContextStore({ persistence: createFileWorkingContextPersistence({
      dataDir: join(fx.dataDir, "sessions", key, "workspace"),
    }) });
    const parent = await store.create({ sessionId, horizon: "project", summary: "Measurements", milestones: ["Verify"] });
    for (const goalKind of ["gathering", "production"] as const) {
      const stage = await store.create({ sessionId, horizon: "stage", goalKind, summary: goalKind, checklist: ["Record"],
        ...(goalKind === "gathering" && { parentWorkspaceId: parent.workspaceId }) });
      await fx.service.recordRunFinished(key);
      for (let elapsed = 0; elapsed < 60_000; elapsed += 20_000) {
        fx.now.value += 20_000;
        await port.runtime.run({ trigger: { type: "user_input", content: "Read the current stage." } });
      }
      await store.update({ sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision, lifecycle: "closed",
        checklistOps: [{ op: "mark_done", id: stage.checklist![0].id }], operationId: goalKind });
      await fx.service.recordRunFinished(key);
    }
    await port.runtime.run({ trigger: { type: "user_input", content: "Read the stage history." } });
    assert.match(tails.at(-1) ?? "", /Project rework fact: 2 recent gathering\/production stages \(~2min online\) completed with 0 parent project milestones advanced\./);
    await store.update({ sessionId, workspaceId: parent.workspaceId, expectedRevision: parent.revision,
      milestoneOps: [{ op: "mark_done", id: parent.milestones![0].id }], operationId: "advance" });
    await port.runtime.run({ trigger: { type: "user_input", content: "Read the current facts." } });
    assert.doesNotMatch(tails.at(-1) ?? "", /Project rework fact:/, "the freshly read project supersedes the previous run's baseline");
  });

  for (const closeProject of [false, true]) {
    it(`converges a milestone-stalled affect review only with a live ledger (project closed=${closeProject})`, async (t) => {
      const fx = await fixture({ modelFor: () => alternatingWorldStatusModel({ calls: 0 }) });
      t.after(() => fx.cleanup());
      const key = "session-1";
      await seedProfile(fx);
      await fx.service.createSession(spec({ affect: { enabled: true, reviewCooldownRuns: 1 } }));
      const { coreSessionId: sessionId } = await fx.service.start(key);
      assert.ok(sessionId);
      const port = await fx.service.driverPort(key);
      assert.ok(port);
      const store = createWorkingContextStore({ clock: () => fx.now.value, persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", key, "workspace"),
      }) });
      const parent = await store.create({ sessionId, horizon: "project", summary: "Survey", milestones: ["Verify"] });
      for (let index = 1; index <= 6; index++) {
        const stage = await store.create({ sessionId, horizon: "stage", parentWorkspaceId: parent.workspaceId,
          summary: `Measure ${index}`, checklist: ["Record"] });
        if (index === 1) await port.runtime.run({ trigger: { type: "user_input", content: "Observe." } });
        await fx.service.recordRunFinished(key);
        if (index === 6 && closeProject) {
          const current = await store.get(sessionId, parent.workspaceId);
          assert.ok(current);
          await store.setLifecycle({ sessionId, workspaceId: parent.workspaceId, expectedRevision: current.revision,
            lifecycle: "closed", operationId: "close-project" });
        }
        await store.update({ sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
          lifecycle: "closed", checklistOps: [{ op: "mark_done", id: stage.checklist![0].id }], operationId: `close-${index}` });
        await fx.service.recordRunFinished(key);
      }
      const stageReviews = fx.service.drainSignals(key).filter(s => s.source === "stage_review")
        .map(s => JSON.parse(s.summary).triggers);
      assert.deepEqual(stageReviews, closeProject ? [["milestone_stalled"]] : []);
      const review = fx.service.peekMacroRetrospective?.(key);
      assert.deepEqual(review?.triggerReasons, closeProject ? undefined : ["milestone_stalled"]);
      if (!closeProject) {
        const file = join(fx.dataDir, "sessions", key, "visited-sectors.json");
        const saved = async () => JSON.parse(await readFile(file, "utf8")).approachLedger;
        assert.deepEqual((await saved()).pendingMacroRetrospectiveReasons, ["milestone_stalled"]);
        const receipt = fx.service.consumeMacroRetrospective?.(key);
        assert.ok(receipt);
        assert.equal(fx.service.peekMacroRetrospective?.(key), undefined);
        await fx.service.recordRunFinished(key);
        assert.partialDeepStrictEqual(await saved(), { pendingMacroRetrospectiveReasons: [], lastRetrospectiveAtStageCount: 6 });
        receipt.restore();
        assert.deepEqual(fx.service.peekMacroRetrospective?.(key), review);
        await fx.service.recordRunFinished(key);
        assert.partialDeepStrictEqual(await saved(), { pendingMacroRetrospectiveReasons: ["milestone_stalled"], lastRetrospectiveAtStageCount: 0 });
      }
    });
  }

  it("archives suspended stages on run finish after 90 online minutes", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    const key = "session-1";
    await fx.service.createSession(spec({ affect: { enabled: true } }));
    const record = await fx.service.start(key);
    const sessionId = record.coreSessionId;
    assert.ok(sessionId);
    const store = createWorkingContextStore({
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", key, "workspace"),
      }),
      clock: () => fx.now.value,
    });
    const stage = await store.create({ sessionId, horizon: "stage", summary: "Survey the area" });
    const suspended = await store.setLifecycle({
      sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
      operationId: "suspend-survey", lifecycle: "suspended",
    });
    const from = suspended.updatedAt;
    const minute = 60_000;
    await fx.states.save({
      ...record,
      offlineIntervals: [{ from: from + 10 * minute, to: from + 310 * minute }],
      pausedIntervals: [{ from: from + 320 * minute, to: from + 620 * minute }],
    });
    fx.now.value = from + 689 * minute;
    await fx.service.recordRunFinished(key);
    assert.deepEqual((await resolveSuspendedStages(store, sessionId)).map(ws => ws.workspaceId), [stage.workspaceId]);

    fx.now.value += minute;
    await fx.service.recordRunFinished(key);
    assert.deepEqual(await resolveSuspendedStages(store, sessionId), []);
    assert.equal((await store.get(sessionId, stage.workspaceId))?.lifecycle, "closed");
  });

  it("only counts a future wakeup as waiting during a tool-free run without active execution", async (t) => {
    const fx = await fixture({ modelFor: () => alternatingWorldStatusModel({ calls: 0 }) });
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    const key = "session-1";
    await fx.service.createSession(spec({ affect: { enabled: true } }));
    await fx.service.start(key);
    const port = await fx.service.driverPort(key);
    assert.ok(port);
    const wakeups = createWakeupStore({ dataDir: fx.dataDir });
    await wakeups.schedule(key, { id: "later", at: fx.now.value + 600_000, scheduledAt: fx.now.value });
    const status = await port.runtime.getSessionStatus(port.sessionId);
    for (const [label, running, open, expected] of [
      ["idle with scheduled wakeup", [], [], 0.501],
      ["still running", ["exec"], [], 0.499],
      ["still open", [], ["exec"], 0.499],
      ["used tools", [], [], 0.5],
    ] as const) {
      port.runtime.getSessionStatus = async () => ({ ...status, runningExecutionIds: running, openExecutionIds: open });
      await fx.service.updateAffect(key, { boredom: 0.5 });
      fx.now.value += 1_200;
      if (label === "used tools") await port.runtime.run({ trigger: { type: "user_input", content: "Observe" } });
      await fx.service.recordRunFinished(key);
      const affect = await fx.service.affectStatus(key);
      assert.ok(affect && Math.abs(affect.vector.boredom - expected) < 1e-9, `${label}: ${affect?.vector.boredom}`);
    }
  });

  async function startAgendaSession(fx: Fixture) {
    let nextCall: NonNullable<ModelResponse["toolCalls"]>[number] | undefined;
    let response: ModelRequest | undefined;
    fx.setModel(() => ({
      id: "agenda-probe", async generate(request) {
        response = request;
        const call = nextCall;
        nextCall = undefined;
        return call ? { finishReason: "tool_calls", toolCalls: [call], metadata: { providerId: "fake", model: "fast" } } : stopResponse();
      },
    }));
    await seedProfile(fx);
    await fx.service.createSession(spec({ actionThought: { enabled: true } }));
    await fx.service.start("session-1");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    let seq = 0;
    const call = async (name: string, args: Record<string, unknown>) => {
      const id = "op-" + ++seq;
      nextCall = { id, name, arguments: args };
      await port.runtime.run({ trigger: { type: "user_input", content: "Update the plan" } });
      const receipt = response?.messages.find(message => message.toolCallId === id);
      assert.equal(receipt?.metadata?.toolResultStatus, "completed", receipt?.content ?? id);
    };
    return { call, port };
  }

  it("links and releases agenda items through stage create, suspend, select, and close", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const { call, port } = await startAgendaSession(fx);
    await call("context__agenda", { operation: "add", text: "Study history" });
    const [item] = await fx.service.agenda("session-1");
    assert.ok(item);
    await call("context__workspace", { operation: "create", horizon: "project", goal: "Research" });
    const project = await fx.service.workspace("session-1");
    assert.ok(project);
    await call("context__workspace", { operation: "create", horizon: "stage", goal: "Study history",
      parentWorkspaceId: project.workspaceId, agendaItemId: item.id, checklist: ["Read records"] });
    const stage = await fx.service.workspace("session-1");
    assert.ok(stage && stage.horizon === "stage");
    const thought = port.observer.history().filter(event => event.kind === "action:thought").at(-1);
    assert.equal((thought?.payload as { projectGoal?: string })?.projectGoal, "Research");
    assert.equal((await fx.service.agenda("session-1", { status: "active" }))[0]?.workspaceId, stage.workspaceId);
    await call("context__workspace", { operation: "suspend", workspaceId: stage.workspaceId,
      expectedRevision: stage.revision, switchKind: "reprioritize", switchReason: "Agent decision" });
    assert.equal((await fx.service.agenda("session-1"))[0]?.status, "open");
    await call("context__workspace", { operation: "select", workspaceId: stage.workspaceId, reopen: true });
    const resumed = await fx.service.workspace("session-1");
    assert.equal(resumed?.workspaceId, stage.workspaceId);
    assert.equal((await fx.service.agenda("session-1"))[0]?.attempts, 2);
    await call("context__workspace", { operation: "close", workspaceId: stage.workspaceId, expectedRevision: resumed!.revision });
    assert.equal((await fx.service.agenda("session-1"))[0]?.status, "open");
  });

  it("keeps the completed agenda item done when the next stage starts", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const { call } = await startAgendaSession(fx);
    await call("context__agenda", { operation: "add", items: [{ text: "Read records" }, { text: "Visit archive" }] });
    const items = await fx.service.agenda("session-1");
    const first = items.find(item => item.text === "Read records");
    const next = items.find(item => item.text === "Visit archive");
    assert.ok(first && next);
    await call("context__workspace", { operation: "create", horizon: "stage", goal: first.text,
      agendaItemId: first.id, checklist: ["Read records", "Read duplicate"] });
    const stage = await fx.service.workspace("session-1");
    assert.ok(stage?.checklist);
    await call("context__workspace", { operation: "close", workspaceId: stage.workspaceId,
      expectedRevision: stage.revision, summary: "x".repeat(100) + " extra", revisionReason: "Duplicate record",
      checklistOps: [{ op: "mark_done", id: stage.checklist[0].id }, { op: "drop", id: stage.checklist[1].id }] });
    const completed = (await fx.service.agenda("session-1")).find(item => item.id === first.id);
    assert.equal(completed?.status, "done");
    assert.equal(completed.note, "x".repeat(100));
    await call("context__workspace", { operation: "create", horizon: "stage", goal: next.text, agendaItemId: next.id });
    const after = await fx.service.agenda("session-1");
    assert.equal(after.find(item => item.id === first.id)?.status, "done");
    assert.equal(after.find(item => item.id === next.id)?.status, "active");
  });

  const done = { op: "mark_done", id: "chk_1" };
  for (const example of [
    { label: "already finished before a lifecycle-only close", checklist: ["Read"], beforeClose: [done], close: {}, status: "done" },
    { label: "finished with an empty summary", checklist: ["Read"], close: { summary: "", checklistOps: [done] }, status: "done" },
    { label: "finished with a blank summary", checklist: ["Read"], close: { summary: "  ", checklistOps: [done] }, status: "done" },
    { label: "no checklist", checklist: [], close: { summary: "Abandoned" }, status: "open" },
    { label: "every item dropped", checklist: ["Read"], close: { revisionReason: "Duplicate",
      checklistOps: [{ op: "drop", id: "chk_1" }] }, status: "open" },
    { label: "one item still blocked", checklist: ["Read", "Compare"],
      close: { checklistOps: [done, { op: "mark_blocked", id: "chk_2" }] }, status: "open" },
  ]) {
    it("reconciles the agenda on stage close with " + example.label, async (t) => {
      const fx = await fixture();
      t.after(() => fx.cleanup());
      const { call } = await startAgendaSession(fx);
      await call("context__agenda", { operation: "add", text: "Review records", note: "Original note" });
      const [item] = await fx.service.agenda("session-1");
      await call("context__workspace", { operation: "create", horizon: "stage", goal: item.text,
        agendaItemId: item.id, checklist: example.checklist });
      const stage = await fx.service.workspace("session-1");
      assert.ok(stage);
      assert.equal((await fx.service.agenda("session-1"))[0].workspaceId, stage.workspaceId);
      if (example.beforeClose) {
        await call("context__workspace", { operation: "update", workspaceId: stage.workspaceId,
          expectedRevision: stage.revision, checklistOps: example.beforeClose });
      }
      const current = await fx.service.workspace("session-1");
      assert.ok(current);
      await call("context__workspace", { operation: "close", workspaceId: current.workspaceId,
        expectedRevision: current.revision, ...example.close });
      const [closed] = await fx.service.agenda("session-1");
      assert.equal(closed.status, example.status);
      assert.equal(closed.workspaceId, undefined);
      assert.equal(closed.note, "Original note");
    });
  }

  it("rebinds, releases and reactivates the linked agenda through workspace updates", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const { call } = await startAgendaSession(fx);
    await call("context__agenda", { operation: "add", items: [{ text: "Read" }, { text: "Compare" }] });
    const items = await fx.service.agenda("session-1");
    const first = items.find(item => item.text === "Read");
    const second = items.find(item => item.text === "Compare");
    assert.ok(first && second);
    await call("context__workspace", { operation: "create", horizon: "stage", goal: "Study records", agendaItemId: first.id });
    const stage = await fx.service.workspace("session-1");
    assert.ok(stage);
    let revision = stage.revision;
    const update = (fields: Record<string, unknown>) => call("context__workspace", {
      operation: "update", workspaceId: stage.workspaceId, expectedRevision: revision++, ...fields,
    });
    await update({ agendaItemId: second.id });
    const rebound = await fx.service.agenda("session-1");
    assert.equal(rebound.find(item => item.id === first.id)?.status, "open");
    assert.equal(rebound.find(item => item.id === second.id)?.workspaceId, stage.workspaceId);
    await update({ agendaItemId: second.id });
    assert.equal((await fx.service.agenda("session-1", { status: "active" }))[0]?.attempts, 1);
    await update({ lifecycle: "suspended", switchReason: "Waiting for records" });
    assert.equal((await fx.service.agenda("session-1")).find(item => item.id === second.id)?.status, "open");
    await update({ lifecycle: "open" });
    const [resumed] = await fx.service.agenda("session-1", { status: "active" });
    assert.equal(resumed.id, second.id);
    assert.equal(resumed.workspaceId, stage.workspaceId);
    assert.equal(resumed.attempts, 2);
  });

  it("preserves reassigned or explicitly dropped agenda items when linked stages close", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    const { call } = await startAgendaSession(fx);
    await call("context__agenda", { operation: "add", text: "Review records" });
    const [item] = await fx.service.agenda("session-1");
    const stageInput = { operation: "create", horizon: "stage", agendaItemId: item.id, checklist: ["Read"] };
    await call("context__workspace", { ...stageInput, goal: "Review original" });
    const original = await fx.service.workspace("session-1");
    assert.ok(original);
    await call("context__workspace", { operation: "update", workspaceId: original.workspaceId,
      expectedRevision: original.revision, checklistOps: [done] });
    await call("context__workspace", { ...stageInput, goal: "Review correction" });
    const correction = await fx.service.workspace("session-1");
    assert.ok(correction);
    await call("context__workspace", { operation: "close", workspaceId: original.workspaceId,
      expectedRevision: original.revision + 1 });
    const [active] = await fx.service.agenda("session-1", { status: "active" });
    assert.equal(active?.workspaceId, correction.workspaceId);
    await call("context__agenda", { operation: "drop", id: item.id });
    await call("context__workspace", { operation: "close", workspaceId: correction.workspaceId,
      expectedRevision: correction.revision, checklistOps: [done] });
    assert.equal((await fx.service.agenda("session-1"))[0].status, "dropped");
  });

  it("creates a Session with the resolved partition and world", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        const created = await fx.service.createSession(spec());
        assert.equal(created.phase, "created");
        assert.deepEqual(created.memoryPartition, {
          kind: "session",
          sessionKey: "session-1",
        });
        assert.deepEqual(created.world, {
          worldKey: "world-1",
          worldId: "world-1",
          generation: "gen-1",
        });
        const persisted = await fx.specs.get("session-1");
        assert.deepEqual(persisted?.memoryPartition, created.memoryPartition);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects unknown profiles, revision mismatches, disabled packages and invalid connections", async () => {
    await fixture({ enable: false }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await expectServiceCode(
          () => fx.service.createSession(spec()),
          "package_not_enabled"
        );
        await expectServiceCode(
          () =>
            fx.service.createSession(
              spec({ profileId: "missing", profileRevision: 1 })
            ),
          "profile_not_found"
        );
        await expectServiceCode(
          () =>
            fx.service.createSession(
              spec({ profileRevision: 2 })
            ),
          "profile_revision_mismatch"
        );
        await expectServiceCode(
          () =>
            fx.service.createSession(
              spec({ connection: { seed: "x" } })
            ),
          "package_not_enabled"
        );
      } finally {
        await fx.cleanup();
      }
    });
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await expectServiceCode(
          () => fx.service.createSession(spec({ connection: { seed: "x" } })),
          "connection_invalid"
        );
        await expectServiceCode(
          () => fx.service.createSession(spec({ connection: { extra: 1 } })),
          "connection_invalid"
        );
        await expectServiceCode(
          () =>
            fx.service.createSession(
              spec({ profileId: "missing", profileRevision: 1 })
            ),
          "profile_not_found"
        );
        await expectServiceCode(
          () => fx.service.createSession(spec({ profileRevision: 2 })),
          "profile_revision_mismatch"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("starts the runtime and refuses a second start", async () => {
    await fixture().then(async (fx) => {
      try {
        const running = await createAndStart(fx);
        assert.equal(running.phase, "running");
        assert.equal(typeof running.coreSessionId, "string");
        assert.notEqual(await fx.service.driverPort("session-1"), null);
        assert.notEqual(
          (await fx.service.driverPort("session-1"))?.observer,
          null
        );
        assert.equal((await fx.service.spec("session-1"))?.sessionKey, "session-1");
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "invalid_phase"
        );
        await expectServiceCode(
          () => fx.service.start("missing"),
          "not_found"
        );
        await expectServiceCode(
          () => fx.service.pause("missing"),
          "not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("passes the persisted partition to the injected Memory factory", async () => {
    const scopes: MemoryPartitionScope[] = [];
    await fixture({
      memoryProvider: (scope) => {
        scopes.push(scope);
        return {
          identity: {
            domain: "memory",
            providerId: "spy",
            contractVersion: CONTRACT_VERSION,
          },
          async store() {
            throw new Error("not used");
          },
          async health() {
            return { status: "ok" };
          },
        } as never;
      },
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        assert.deepEqual(scopes, [
          { kind: "world", profileId: "alpha", worldKey: "world-1" },
        ]);
        const persisted = await fx.service.get("session-1");
        assert.deepEqual(persisted?.memoryPartition, scopes[0]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("pauses and resumes with time facts", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        fx.now.value = 2_000;
        const paused = await fx.service.pause("session-1");
        assert.equal(paused.phase, "paused");
        assert.deepEqual(paused.pausedIntervals, [{ from: 2_000 }]);

        fx.now.value = 3_000;
        const resumed = await fx.service.resume("session-1");
        assert.equal(resumed.phase, "running");
        assert.deepEqual(resumed.pausedIntervals, [
          { from: 2_000, to: 3_000 },
        ]);
        const signals = fx.service.drainSignals("session-1");
        assert.equal(signals.length, 2);
        const pausedSignal = signals.find(
          (signal) => signal.source === "session_paused"
        );
        assert.ok(pausedSignal);
        const facts = JSON.parse(pausedSignal.summary) as Record<string, unknown>;
        assert.equal(facts.fact, "session_was_paused");
        assert.equal(facts.gameStateChange, "unknown");
        assert.equal(fx.service.drainSignals("session-1").length, 0);
        assert.equal(fx.service.drainSignals("missing").length, 0);
        await expectServiceCode(
          () => fx.service.resume("session-1"),
          "invalid_phase"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("stops the Session and releases the runtime", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        const stopped = await fx.service.stop("session-1");
        assert.equal(stopped.phase, "stopped");
        assert.equal(await fx.service.driverPort("session-1"), null);
        assert.equal(await fx.service.driverPort("session-1"), null);
        assert.equal((await fx.service.stop("session-1")).phase, "stopped");
        assert.equal(
          (await fx.service.restore("session-1")).phase,
          "stopped"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("restarts a stopped Session with the same spec", async () => {
    await fixture().then(async (fx) => {
      try {
        const first = await createAndStart(fx);
        const stopped = await fx.service.stop("session-1");
        assert.equal(stopped.phase, "stopped");
        const restarted = await fx.service.start("session-1");
        assert.equal(restarted.phase, "running");
        assert.notEqual(restarted.coreSessionId, first.coreSessionId);
        assert.equal(restarted.lastError, undefined);
        assert.notEqual(await fx.service.driverPort("session-1"), null);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("skips automatic memory recall on fast Runs while retaining it on deliberate Runs", async () => {
    let retrieveCalls = 0;
    const countingMemory = {
      identity: {
        providerId: "memory:counting",
        domain: "memory" as const,
        contractVersion: CONTRACT_VERSION,
        implementationVersion: "1",
      },
      async health() {
        return { status: "healthy" as const };
      },
      async store() {
        throw new Error("unused");
      },
      async read() {
        return null;
      },
      async retrieve() {
        retrieveCalls += 1;
        return {
          items: [],
          diagnostics: {
            completeness: "complete" as const,
            failedProviderIds: [],
            notQueriedProviderIds: [],
            truncated: false,
            issues: [],
          },
        };
      },
    };
    await fixture({
      memoryProvider: () => countingMemory,
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port !== null);
        // Fast trigger (idle_heartbeat) must NOT invoke automatic memory recall.
        await port.runtime.run({
          trigger: { type: "scheduled", reason: "idle_heartbeat" },
        });
        assert.equal(retrieveCalls, 0);
        // Deliberate trigger (user_input) retains automatic memory recall.
        await port.runtime.run({
          trigger: { type: "user_input", content: "plan next stage" },
        });
        assert.equal(retrieveCalls, 1);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("carries over open project and stage workspaces across a stopped Session restart", async () => {
    await fixture().then(async (fx) => {
      try {
        const first = await createAndStart(fx);
        assert.ok(first.coreSessionId);
        const store = createWorkingContextStore({
          persistence: createFileWorkingContextPersistence({
            dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
          }),
        });
        const project = await store.create({
          sessionId: first.coreSessionId,
          horizon: "project",
          summary: "Build coastal harbor",
          milestones: [
            { title: "Survey shoreline" },
            { title: "Gather timber" },
          ],
        });
        const stage = await store.create({
          sessionId: first.coreSessionId,
          horizon: "stage",
          parentWorkspaceId: project.workspaceId,
          summary: "Stage 2: gather 16 timber",
          checklist: ["Harvest nearby trees"],
          anchors: [{ label: "Shoreline camp", location: "x=10,z=-4" }],
          needs: [{ resource: "timber", quantity: 16 }],
          select: true,
        });
        const closed = await store.create({
          sessionId: first.coreSessionId,
          summary: "Finished prologue",
          select: false,
        });
        await store.setLifecycle({
          sessionId: first.coreSessionId,
          workspaceId: closed.workspaceId,
          expectedRevision: closed.revision,
          operationId: "op_close_prologue",
          lifecycle: "closed",
        });

        await fx.service.stop("session-1");
        const restarted = await fx.service.start("session-1");
        assert.equal(restarted.phase, "running");
        assert.ok(restarted.coreSessionId);
        assert.notEqual(restarted.coreSessionId, first.coreSessionId);

        const active = await fx.service.workspace("session-1");
        assert.equal(active?.workspaceId, stage.workspaceId);
        assert.equal(active?.parentWorkspaceId, project.workspaceId);
        assert.equal(active?.summary, "Stage 2: gather 16 timber");
        assert.equal(active?.anchors?.length, 1);
        assert.equal(active?.anchors?.[0]?.label, "Shoreline camp");
        assert.equal(active?.anchors?.[0]?.location, "x=10,z=-4");
        assert.deepEqual(active?.needs, [{ resource: "timber", quantity: 16 }]);

        const verifyStore = createWorkingContextStore({
          persistence: createFileWorkingContextPersistence({
            dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
          }),
        });
        const carried = await verifyStore.list(restarted.coreSessionId);
        assert.deepEqual(
          carried.map((w) => w.workspaceId).sort(),
          [project.workspaceId, stage.workspaceId].sort()
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("preserves workspace carry-over source across a failed restart attempt and clears it once running", async () => {
    let failModel = false;
    await fixture({
      modelFor: () => {
        if (failModel) {
          throw new Error("transient startup outage");
        }
        return stopModel();
      },
    }).then(async (fx) => {
      try {
        const first = await createAndStart(fx);
        assert.ok(first.coreSessionId);
        const store = createWorkingContextStore({
          persistence: createFileWorkingContextPersistence({
            dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
          }),
        });
        const ws = await store.create({
          sessionId: first.coreSessionId,
          horizon: "project",
          summary: "Survive failed restart",
          select: true,
        });

        await fx.service.stop("session-1");
        failModel = true;
        await assert.rejects(
          () => fx.service.start("session-1"),
          /transient startup outage/
        );
        const failed = await fx.service.get("session-1");
        assert.equal(failed?.phase, "failed");
        assert.equal(failed?.carryOverFromCoreSessionId, first.coreSessionId);

        failModel = false;
        const recovered = await fx.service.start("session-1");
        assert.equal(recovered.phase, "running");
        assert.equal(recovered.carryOverFromCoreSessionId, undefined);
        const active = await fx.service.workspace("session-1");
        assert.equal(active?.workspaceId, ws.workspaceId);
        assert.equal(active?.summary, "Survive failed restart");

        // Fresh-core restartFromError also carries over workspaces to the new core session.
        const rotated = await fx.service.restartFromError("session-1", {
          preserveCoreSession: false,
        });
        assert.equal(rotated.phase, "running");
        assert.notEqual(rotated.coreSessionId, recovered.coreSessionId);
        assert.equal(rotated.carryOverFromCoreSessionId, undefined);
        const afterRotate = await fx.service.workspace("session-1");
        assert.equal(afterRotate?.workspaceId, ws.workspaceId);
        assert.equal(afterRotate?.summary, "Survive failed restart");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("retries a failed start and clears the previous error", async () => {
    let fail = true;
    await fixture({
      modelFor: () => {
        if (fail) {
          throw new Error("model factory failed");
        }
        return stopModel();
      },
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await assert.rejects(
          () => fx.service.start("session-1"),
          /model factory failed/
        );
        const failed = await fx.service.get("session-1");
        assert.equal(failed?.phase, "failed");
        assert.match(failed?.lastError ?? "", /model factory failed/);

        fail = false;
        const restarted = await fx.service.start("session-1");
        assert.equal(restarted.phase, "running");
        assert.equal(restarted.lastError, undefined);
        assert.notEqual(await fx.service.driverPort("session-1"), null);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("restores after a process restart and reports offline facts", async () => {
    await fixture().then(async (fx) => {
      try {
        const running = await createAndStart(fx);
        fx.now.value = 5_000;
        await fx.service.close();
        fx.now.value = 9_000;
        const next = fx.newService();
        fx.service = next;
        const restored = await next.restore("session-1");
        assert.equal(restored.phase, "running");
        assert.equal(restored.coreSessionId, running.coreSessionId);
        assert.deepEqual(restored.offlineIntervals, [
          { from: 5_000, to: 9_000 },
        ]);
        const signals = next.drainSignals("session-1");
        assert.equal(signals.length, 1);
        assert.equal(signals[0].source, "session_offline");
        assert.match(signals[0].summary, /gameStateChange/);
        assert.equal(signals[0].summary.includes("wait"), false);
        assert.deepEqual(restored.memoryPartition, running.memoryPartition);
        assert.equal((await next.restore("session-1")).phase, "running");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("keeps a restored paused Session paused until resumed", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        fx.now.value = 2_000;
        await fx.service.pause("session-1");
        await fx.service.close();
        fx.now.value = 4_000;
        const next = fx.newService();
        fx.service = next;
        const restored = await next.restore("session-1");
        assert.equal(restored.phase, "paused");
        const resumed = await next.resume("session-1");
        assert.equal(resumed.phase, "running");
        assert.deepEqual(resumed.pausedIntervals, [
          { from: 2_000, to: 4_000 },
        ]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("enters degraded on adapter disconnection and recovers", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        const host = fx.hosts[0] as GameAdapterHost & {
          shutdown(): Promise<void>;
          reconnect(): void;
        };
        await host.shutdown();
        fx.now.value = 2_500;
        const degraded = await fx.service.checkHealth("session-1");
        assert.equal(degraded.phase, "degraded");
        assert.notEqual(await fx.service.driverPort("session-1"), null);
        assert.equal(degraded.offlineIntervals.length, 1);
        host.reconnect();
        const recovered = await fx.service.checkHealth("session-1");
        assert.equal(recovered.phase, "running");
        const signals = fx.service.drainSignals("session-1");
        assert.equal(signals[0].source, "adapter_health");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("fails closed when runtime construction fails and releases the host", async () => {
    await fixture({
      modelFor: () => {
        throw new Error("model factory failed");
      },
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await assert.rejects(
          () => fx.service.start("session-1"),
          /model factory failed/
        );
        const failed = await fx.service.get("session-1");
        assert.equal(failed?.phase, "failed");
        assert.match(failed?.lastError ?? "", /model factory failed/);
        assert.equal(await fx.service.driverPort("session-1"), null);
        assert.equal(fx.hosts[0].readHealth().state, "disconnected");
        await expectServiceCode(
          () => fx.service.pause("session-1"),
          "invalid_phase"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects invalid service options and uses a custom binding", async () => {
    assert.throws(
      () => createSessionService(null as never),
      SessionServiceError
    );
    assert.throws(
      () => createSessionService({ dataDir: "" } as never),
      SessionServiceError
    );
    await fixture({
      bindingFor: ({ worldKey }) => ({
        portId: "custom-port",
        scopeId: worldKey,
      }),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({
            grants: {
              allowedNamespaces: ["gridworld"],
              effectLimits: { moves: 2 },
            },
          })
        );
        const started = await fx.service.start("session-1");
        assert.equal(started.phase, "running");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("fails closed when the pinned Profile or spec disappears", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec({ profileId: "ghost" }), {
          profileId: "ghost",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "created",
          profileId: "ghost",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "ghost",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "profile_not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.states.create({
          sessionKey: "session-1",
          phase: "created",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "not_found"
        );
        const current = await fx.service.get("session-1");
        assert.ok(current);
        await fx.states.save({
          ...current,
          phase: "running",
          coreSessionId: "core-x",
        });
        await expectServiceCode(
          () => fx.service.restore("session-1"),
          "not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("refuses to pause a Session whose runtime is not live", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.close();
        const next = fx.newService();
        fx.service = next;
        await expectServiceCode(
          () => next.pause("session-1"),
          "session_not_live"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("interrupts an active Run on request", async () => {
    await fixture({
      modelFor: () => ({
        id: "hanging",
        generate: () => new Promise<ModelResponse>(() => undefined),
      }),
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const runtime = (await fx.service.driverPort("session-1"))?.runtime;
        assert.ok(runtime);
        const run = runtime.run({
          trigger: { type: "user_input", content: "work" },
        });
        await waitForActiveRun(fx);
        const paused = await fx.service.pause("session-1", {
          interrupt: true,
        });
        assert.equal(paused.phase, "paused");
        const result = await run;
        assert.notEqual(result.status, "completed");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("reports run_active when an active Run outlives the pause deadline", async () => {
    await fixture({
      modelFor: () => ({
        id: "slow",
        generate: () =>
          new Promise<ModelResponse>((resolve) =>
            setTimeout(() => resolve(stopResponse()), 100)
          ),
      }),
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const runtime = (await fx.service.driverPort("session-1"))?.runtime;
        assert.ok(runtime);
        const run = runtime
          .run({ trigger: { type: "user_input", content: "work" } })
          .catch(() => undefined);
        await waitForActiveRun(fx);
        const pause = fx.service.pause("session-1");
        setTimeout(() => {
          fx.now.value += 1_000;
        }, 20);
        await expectServiceCode(() => pause, "run_active");
        await run;
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("records a restore failure when the runtime cannot be re-created", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.close();
        fx.setModel(() => {
          throw new Error("restore model failed");
        });
        const next = fx.newService();
        fx.service = next;
        await expectServiceCode(
          () => next.restore("session-1"),
          "restore_failed"
        );
        assert.equal((await next.get("session-1"))?.phase, "failed");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("records a resume failure when the runtime cannot be re-created", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        fx.now.value = 2_000;
        await fx.service.pause("session-1");
        await fx.service.close();
        fx.setModel(() => {
          throw new Error("resume model failed");
        });
        const next = fx.newService();
        fx.service = next;
        await assert.rejects(
          () => next.resume("session-1"),
          /resume model failed/
        );
        assert.equal((await next.get("session-1"))?.phase, "failed");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("returns unchanged state from health checks that do not apply", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        const created = await fx.service.createSession(spec());
        assert.equal(
          (await fx.service.checkHealth("session-1")).phase,
          created.phase
        );
        await fx.service.start("session-1");
        assert.equal(
          (await fx.service.checkHealth("session-1")).phase,
          "running"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects packages outside the catalog and mismatched world identities", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await expectServiceCode(
          () => fx.service.createSession(spec({ packageId: "ludens.other" })),
          "package_not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
    await fixture({
      worldIdentityFor: ({ worldKey }) => ({
        worldKey: `${worldKey}-other`,
        worldId: worldKey,
        generation: "gen-1",
      }),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await expectServiceCode(
          () => fx.service.createSession(spec()),
          "connection_invalid"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("adopts the latest Profile revision on start after an operator edit", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.profiles.update("alpha", 1, {
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Changed.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
          },
          memoryScope: "per_world",
        });
        const started = await fx.service.start("session-1");
        assert.equal(started.phase, "running");
        assert.equal(started.profileRevision, 2);
        assert.equal((await fx.service.spec("session-1"))?.profileRevision, 2);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("updates a non-live Session's namespaces, connection and limits", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        const updated = await fx.service.updateSession(
          "session-1",
          spec({
            grants: { allowedNamespaces: ["gridworld", "other"] },
            connection: { seed: 7, tokenCount: 1 },
            limits: { maxRunsPerHour: 99 },
            driver: { idleHeartbeatSeconds: 60, reflexEnabled: false },
          })
        );
        assert.equal(updated.phase, "created");
        assert.equal(updated.profileRevision, 1);
        const persisted = await fx.service.spec("session-1");
        assert.equal(persisted?.revision, 2);
        assert.deepEqual(persisted?.grants.allowedNamespaces, [
          "gridworld",
          "other",
        ]);
        assert.deepEqual(persisted?.connection, { seed: 7, tokenCount: 1 });
        assert.equal(persisted?.limits.maxRunsPerHour, 99);
        assert.equal(persisted?.driver.idleHeartbeatSeconds, 60);
        assert.equal(persisted?.driver.reflexEnabled, false);

        await expectServiceCode(
          () =>
            fx.service.updateSession(
              "session-1",
              spec({ profileId: "beta" })
            ),
          "invalid_configuration"
        );
        await expectServiceCode(
          () =>
            fx.service.updateSession(
              "session-1",
              spec({ worldKey: "world-2" })
            ),
          "invalid_configuration"
        );

        // Omitting the connection keeps the persisted one, so a client that
        // only edits namespaces never writes back a redacted mask.
        const kept = await fx.service.updateSession("session-1", {
          grants: { allowedNamespaces: ["gridworld"] },
        });
        assert.equal(kept.phase, "created");
        assert.deepEqual((await fx.service.spec("session-1"))?.connection, {
          seed: 7,
          tokenCount: 1,
        });

        await expectServiceCode(
          () =>
            fx.service.updateSession("session-1", {
              connection: { seed: "invalid" },
            }),
          "connection_invalid"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects null mutable fields and keeps a failed Session's error", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        const created = await fx.service.createSession(spec());
        const service = fx.service;
        const invalidPatches = [
          { connection: null },
          { brief: null },
          { limits: null },
          { grants: null },
          { driver: null },
          { packageId: "other-package" },
        ];
        for (const patch of invalidPatches) {
          await expectServiceCode(
            () =>
              service.updateSession(
                "session-1",
                patch as unknown as Parameters<typeof service.updateSession>[1]
              ),
            "invalid_configuration",
            JSON.stringify(patch)
          );
        }
        await fx.states.save({
          ...created,
          phase: "failed",
          lastError: "model_unavailable",
        });
        const updated = await fx.service.updateSession("session-1", {
          limits: { maxRunsPerHour: 9 },
        });
        assert.equal(updated.lastError, "model_unavailable");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("adopts a newer Profile revision while editing settings", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.profiles.update("alpha", 1, {
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Changed.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
          },
          memoryScope: "per_world",
        });
        const updated = await fx.service.updateSession("session-1", {
          limits: { maxRunsPerHour: 6 },
        });
        assert.equal(updated.profileRevision, 2);
        assert.equal((await fx.service.spec("session-1"))?.profileRevision, 2);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("updates a stopped Session after the runtime is closed", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.stop("session-1");
        const updated = await fx.service.updateSession("session-1", {
          limits: { maxRunsPerHour: 7 },
        });
        assert.equal(updated.phase, "stopped");
        assert.equal(
          (await fx.service.spec("session-1"))?.limits.maxRunsPerHour,
          7
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects editing a Session whose Profile is gone", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.profiles.remove("alpha");
        await expectServiceCode(
          () => fx.service.updateSession("session-1", { limits: {} }),
          "profile_not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects editing a Session whose spec is missing", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.specs.remove("session-1");
        await expectServiceCode(
          () => fx.service.updateSession("session-1", { limits: {} }),
          "not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("refuses to resume when the Profile changed memory scope", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.pause("session-1");
        await fx.profiles.update("alpha", 1, {
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Changed.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
          },
          memoryScope: "shared_across_worlds",
        });
        await expectServiceCode(
          () => fx.service.resume("session-1"),
          "invalid_configuration"
        );
        assert.equal((await fx.service.get("session-1"))?.phase, "paused");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects a connection edit that resolves to a different trusted world", async () => {
    await fixture({
      worldIdentityFor: ({ worldKey, connection }) => ({
        worldKey,
        worldId:
          (connection as { seed?: number } | undefined)?.seed === 0
            ? worldKey
            : `${worldKey}-other`,
        generation: "gen-1",
      }),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await expectServiceCode(
          () =>
            fx.service.updateSession("session-1", {
              connection: { seed: 7, tokenCount: 1 },
            }),
          "connection_invalid"
        );
        assert.deepEqual((await fx.service.spec("session-1"))?.connection, {
          seed: 0,
          tokenCount: 2,
        });
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("refuses a Profile edit that changes the pinned memory scope", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.profiles.update("alpha", 1, {
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Changed.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
          },
          memoryScope: "shared_across_worlds",
        });
        await expectServiceCode(
          () =>
            fx.service.updateSession("session-1", {
              grants: { allowedNamespaces: ["gridworld"] },
            }),
          "invalid_configuration"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rebuilds a paused runtime when it adopts a newer Profile", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        const before = await fx.service.get("session-1");
        const hostsBefore = fx.hosts.length;
        fx.now.value = 2_000;
        await fx.service.pause("session-1");
        await fx.profiles.update("alpha", 1, {
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Changed.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
          },
          memoryScope: "per_world",
        });
        fx.now.value = 3_000;
        const resumed = await fx.service.resume("session-1");
        assert.equal(resumed.phase, "running");
        assert.equal(resumed.profileRevision, 2);
        // The Session keeps its identity, but the runtime is re-assembled so
        // the new Profile (persona, models) is actually in effect. Deferring
        // the revision write must not fabricate a new observation timestamp.
        assert.equal(fx.hosts.length, hostsBefore + 1);
        assert.equal(resumed.coreSessionId, before?.coreSessionId);
        assert.deepEqual(resumed.offlineIntervals, [{ from: 2_000, to: 3_000 }]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("restores after a Profile upgrade with the real offline interval", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.close();
        await fx.profiles.update("alpha", 1, {
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Changed.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
          },
          memoryScope: "per_world",
        });
        fx.now.value = 3_000;
        const next = fx.newService();
        fx.service = next;
        const restored = await next.restore("session-1");
        assert.equal(restored.profileRevision, 2);
        assert.deepEqual(restored.offlineIntervals, [
          { from: 1_000, to: 3_000 },
        ]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("deletes the injected adapter data directory", async () => {
    const hostRoot = await mkdtemp(join(tmpdir(), "ludens-host-"));
    await fixture({
      hostDataDirFor: ({ sessionKey }) => join(hostRoot, sessionKey),
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.stop("session-1");
        const adapterDir = join(hostRoot, "session-1");
        await mkdir(adapterDir, { recursive: true });
        await fx.service.deleteSession("session-1");
        assert.equal(existsSync(adapterDir), false);
      } finally {
        await fx.cleanup();
        await rm(hostRoot, { recursive: true, force: true });
      }
    });
  });

  it("rejects editing or deleting a Session with a live runtime", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await expectServiceCode(
          () => fx.service.updateSession("session-1", spec()),
          "invalid_phase"
        );
        await expectServiceCode(
          () => fx.service.deleteSession("session-1"),
          "invalid_phase"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("deletes a stopped Session and its private files", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.stop("session-1");
        const adapterId = fx.catalog.list()[0]?.adapterId;
        assert.ok(adapterId);
        const adapterDir = join(
          fx.dataDir,
          "adapters",
          adapterId,
          "session-1"
        );
        await mkdir(adapterDir, { recursive: true });
        await fx.service.deleteSession("session-1");
        assert.equal(await fx.service.get("session-1"), null);
        assert.equal(await fx.service.spec("session-1"), null);
        assert.equal(
          (await fx.service.list()).some(
            (entry) => entry.sessionKey === "session-1"
          ),
          false
        );
        assert.equal(
          existsSync(join(fx.dataDir, "sessions", "session-1")),
          false
        );
        assert.equal(existsSync(adapterDir), false);
        assert.equal(await fx.states.remove("session-1"), false);
        assert.equal(await fx.specs.remove("session-1"), false);
        await expectServiceCode(
          () => fx.service.deleteSession("session-1"),
          "not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("resumes a paused Session without an in-process runtime", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        fx.now.value = 2_000;
        await fx.service.pause("session-1");
        await fx.service.close();
        fx.now.value = 3_000;
        const next = fx.newService();
        fx.service = next;
        const resumed = await next.resume("session-1");
        assert.equal(resumed.phase, "running");
        assert.deepEqual(resumed.pausedIntervals, [
          { from: 2_000, to: 3_000 },
        ]);
        assert.equal(resumed.offlineIntervals.length, 1);
        const opening = await next.openingRunInput("session-1");
        assert.equal(opening?.signals?.length, 2);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("allows concurrent close calls", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await Promise.all([fx.service.close(), fx.service.close()]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("uses profile templates, a shared partition and a custom id source", async () => {
    await fixture({
      generateId: (prefix) => `${prefix}-fixed`,
      stripEventSource: true,
    }).then(async (fx) => {
      try {
        await fx.profiles.create({
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Shared.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
            fastTemplate: {
              maxModelCalls: 3,
              context: {
                mode: "fast",
                budget: { maxInputTokens: 24_000, maxOutputTokens: 2_048 },
                maxHistoryMessages: 100,
                maxDynamicEntries: 16,
                retrieval: "minimal",
              },
            },
            deliberateTemplate: { maxModelCalls: 4 },
          },
          memoryScope: "shared_across_worlds",
        });
        await fx.service.createSession(spec());
        const started = await fx.service.start("session-1");
        assert.equal(started.phase, "running");
        assert.deepEqual(started.memoryPartition, {
          kind: "session",
          sessionKey: "session-1",
        });
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("fails closed through defensive lifecycle seams", async () => {
    await fixture({
      lifecycle: (real) => ({
        ...real,
        async inspect(packageId: string) {
          const detail = await real.inspect(packageId);
          return { ...detail, record: null };
        },
      }),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "package_not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });

    await fixture({
      lifecycle: (real) => ({
        ...real,
        async listCatalog() {
          const entries = await real.listCatalog();
          return entries.map((entry) => ({
            ...entry,
            packageId: "ludens.ghost",
          }));
        },
      }),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await expectServiceCode(
          () => fx.service.createSession(spec({ packageId: "ludens.ghost" })),
          "package_not_found"
        );
        await fx.specs.create(spec({ packageId: "ludens.ghost" }), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "created",
          profileId: "alpha",
          profileRevision: 1,
          packageId: "ludens.ghost",
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "package_not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });

    await fixture({
      lifecycle: (real) => ({
        ...real,
        async plan() {
          return {
            ok: false as const,
            code: "digest_mismatch" as const,
            step: "precheck" as const,
            reason: "changed",
          };
        },
      }),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "activation_failed"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("restores without a previous observation timestamp", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec(), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "running",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 2,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        fx.now.value = 3_000;
        const restored = await fx.service.restore("session-1");
        assert.deepEqual(restored.offlineIntervals, [
          { from: 2, to: 3_000 },
        ]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("degrades without a previous observation timestamp", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        const current = await fx.service.get("session-1");
        assert.ok(current);
        const { lastObservedAt, ...withoutObservation } = current;
        void lastObservedAt;
        await fx.states.save(withoutObservation);
        const host = fx.hosts[0] as GameAdapterHost & {
          shutdown(): Promise<void>;
        };
        await host.shutdown();
        const degraded = await fx.service.checkHealth("session-1");
        assert.equal(degraded.phase, "degraded");
        assert.equal(degraded.offlineIntervals[0].from, current.updatedAt);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects resume when the spec is missing", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.states.create({
          sessionKey: "session-1",
          phase: "paused",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [{ from: 1 }],
          offlineIntervals: [],
          briefDelivered: false,
        });
        await expectServiceCode(
          () => fx.service.resume("session-1"),
          "not_found"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("uses the default clock, state store and pause timeout", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        const defaults = createSessionService({
          dataDir: fx.dataDir,
          stores: fx.stores,
          profiles: fx.profiles,
          specs: fx.specs,
          catalog: fx.catalog,
          lifecycle: fx.lifecycle,
          modelFor: () => stopModel(),
          worldIdentityFor: ({ worldKey }) => ({
            worldKey,
            worldId: worldKey,
            generation: "gen-1",
          }),
        });
        fx.service = defaults;
        await defaults.createSession(spec());
        assert.equal((await defaults.start("session-1")).phase, "running");
        const paused = await defaults.pause("session-1");
        assert.equal(paused.phase, "paused");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("records non-Error start failures as text", async () => {
    await fixture({
      modelFor: () => {
        throw "string model failure";
      },
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await assert.rejects(
          () => fx.service.start("session-1"),
          (error: unknown) => error === "string model failure"
        );
        assert.equal(
          (await fx.service.get("session-1"))?.lastError,
          "string model failure"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("records non-Error restore and resume failures as text", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.close();
        fx.setModel(() => {
          throw "string restore failure";
        });
        const next = fx.newService();
        fx.service = next;
        await assert.rejects(
          () => next.restore("session-1"),
          (error: unknown) =>
            error instanceof SessionServiceError &&
            error.code === "restore_failed" &&
            error.message === "string restore failure"
        );
      } finally {
        await fx.cleanup();
      }
    });
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        await fx.service.pause("session-1");
        await fx.service.close();
        fx.setModel(() => {
          throw "string resume failure";
        });
        const next = fx.newService();
        fx.service = next;
        await assert.rejects(
          () => next.resume("session-1"),
          (error: unknown) => error === "string resume failure"
        );
        assert.equal(
          (await next.get("session-1"))?.lastError,
          "string resume failure"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("builds the operator brief once and never re-injects it", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({
            brief: {
              note: "Operator context.",
              goal: {
                description: "Explore north.",
                constraints: ["stay in bounds"],
              },
            },
          })
        );
        const opening = await fx.service.openingRunInput("session-1");
        assert.ok(opening);
        assert.equal(opening.trigger.type, "user_input");
        if (opening.trigger.type === "user_input") {
          assert.match(opening.trigger.content, /\[operator_brief\]/);
          assert.match(
            opening.trigger.content,
            /\[operator_suggested_goal\] Explore north\./
          );
          assert.match(
            opening.trigger.content,
            /\[operator_constraint\] stay in bounds/
          );
        }
        assert.equal(opening.focus?.goal?.status, "suggested");
        await fx.service.markOpeningDelivered("session-1");
        await fx.service.markOpeningDelivered("session-1");
        assert.equal(await fx.service.openingRunInput("session-1"), null);
        await fx.service.close();
        const next = fx.newService();
        fx.service = next;
        assert.equal(await next.openingRunInput("session-1"), null);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("opens without a brief using a factual scheduled trigger", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        const opening = await fx.service.openingRunInput("session-1");
        assert.ok(opening);
        assert.deepEqual(opening.trigger, {
          type: "scheduled",
          reason: "session_start",
        });
        const noteOnly = await fx.service.openingRunInput("session-1");
        assert.deepEqual(noteOnly?.trigger, opening.trigger);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("redacts adapter-declared secret connection fields in the read view", async () => {
    await fixture({ secretFields: ["seed"] }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ connection: { seed: 7 } }));
        const view = await fx.service.spec("session-1");
        assert.deepEqual(view?.connection, { seed: "***" });
        const stored = await fx.specs.get("session-1");
        assert.deepEqual(stored?.connection, { seed: 7 });
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("never creates a Run or invokes a skill while managing a Session", async () => {
    await fixture({ observeSkillCalls: true }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const status = await port.runtime.getSessionStatus(port.sessionId);
        assert.equal(status.activeRun, undefined);
        assert.equal(fx.skillCalls.count, 0);
        await fx.service.pause("session-1");
        assert.equal(fx.skillCalls.count, 0);
        await fx.service.resume("session-1");
        assert.equal(fx.skillCalls.count, 0);
        await fx.service.close();
        assert.equal(fx.skillCalls.count, 0);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("waits for an active Run to finish before pausing", async () => {
    await fixture({
      modelFor: () => ({
        id: "short",
        generate: () =>
          new Promise<ModelResponse>((resolve) =>
            setTimeout(() => resolve(stopResponse()), 20)
          ),
      }),
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const run = port.runtime.run({
          trigger: { type: "user_input", content: "work" },
        });
        await waitForActiveRun(fx);
        const paused = await fx.service.pause("session-1");
        assert.equal(paused.phase, "paused");
        const result = await run;
        assert.equal(result.status, "completed");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("refreshes the observation point on a healthy check", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        fx.now.value = 2_000;
        const healthy = await fx.service.checkHealth("session-1");
        assert.equal(healthy.lastObservedAt, 2_000);
        const host = fx.hosts[0] as GameAdapterHost & {
          shutdown(): Promise<void>;
        };
        await host.shutdown();
        fx.now.value = 3_000;
        const degraded = await fx.service.checkHealth("session-1");
        assert.deepEqual(degraded.offlineIntervals, [{ from: 2_000 }]);
        const reconnectable = fx.hosts[0] as GameAdapterHost & {
          reconnect(): void;
        };
        reconnectable.reconnect();
        fx.now.value = 4_000;
        const recovered = await fx.service.checkHealth("session-1");
        assert.deepEqual(recovered.offlineIntervals, [
          { from: 2_000, to: 4_000 },
        ]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("starts a failed Session on request and does not restore it", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec(), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "failed",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 2,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        assert.equal(
          (await fx.service.restore("session-1")).phase,
          "failed"
        );
        const restarted = await fx.service.start("session-1");
        assert.equal(restarted.phase, "running");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("uses injected host construction and data directory seams", async () => {
    let hostModule: GameAdapterModule | undefined;
    let hostDir: string | undefined;
    await fixture({
      hostDataDirFor: ({ adapterId, sessionKey }) => {
        hostDir = join(adapterId, sessionKey);
        return hostDir;
      },
      hostFactory: async ({ module, host }) => {
        hostModule = module;
        return REFERENCE.createHost(
          host as import("@ludensagent/composition/adapter-module").AdapterHostInput
        );
      },
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        assert.equal(hostModule?.descriptor.moduleId, REFERENCE.descriptor.moduleId);
        assert.equal(hostDir, join("gridworld", "session-1"));
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("returns unchanged state from repeated health checks once degraded", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        const host = fx.hosts[0] as GameAdapterHost & {
          shutdown(): Promise<void>;
        };
        await host.shutdown();
        assert.equal(
          (await fx.service.checkHealth("session-1")).phase,
          "degraded"
        );
        assert.equal(
          (await fx.service.checkHealth("session-1")).phase,
          "degraded"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects a start whose state contradicts its persisted spec", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec(), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "created",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-2",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-2",
          },
          world: {
            worldKey: "world-2",
            worldId: "world-2",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "invalid_configuration"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("returns no opening input without a spec or with an empty brief", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.states.create({
          sessionKey: "session-1",
          phase: "created",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        assert.equal(await fx.service.openingRunInput("session-1"), null);
        await fx.specs.create(spec({ brief: {} }), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        const opening = await fx.service.openingRunInput("session-1");
        assert.deepEqual(opening?.trigger, {
          type: "scheduled",
          reason: "session_start",
        });
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("opens with a note only or a goal without constraints", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({ brief: { note: "Just context." } })
        );
        const noteOnly = await fx.service.openingRunInput("session-1");
        assert.equal(noteOnly?.focus, undefined);
        if (noteOnly?.trigger.type !== "user_input") {
          assert.fail("expected a user_input trigger");
        }
        assert.match(noteOnly.trigger.content, /\[operator_brief\] Just context\./);
        assert.equal(
          noteOnly.trigger.content.includes("operator_suggested_goal"),
          false
        );
      } finally {
        await fx.cleanup();
      }
    });
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({
            brief: { goal: { description: "Explore east." } },
          })
        );
        const opening = await fx.service.openingRunInput("session-1");
        assert.deepEqual(opening?.focus?.goal, {
          id: "operator-brief:session-1",
          description: "Explore east.",
          status: "suggested",
        });
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("resumes using the last save time when no observation was recorded", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec(), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "paused",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 2,
          pausedIntervals: [{ from: 1, to: 2 }],
          offlineIntervals: [],
          briefDelivered: false,
        });
        fx.now.value = 5_000;
        const resumed = await fx.service.resume("session-1");
        assert.equal(resumed.phase, "running");
        assert.deepEqual(resumed.offlineIntervals, [
          { from: 2, to: 5_000 },
        ]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("seeds the Workspace with the operator-suggested goal", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({
            brief: {
              goal: {
                description: "Explore north.",
                constraints: ["stay in bounds"],
              },
            },
          })
        );
        const started = await fx.service.start("session-1");
        assert.ok(started.coreSessionId);
        const store = createWorkingContextStore({
          persistence: createFileWorkingContextPersistence({
            dataDir: join(
              fx.dataDir,
              "sessions",
              "session-1",
              "workspace"
            ),
          }),
          clock: () => fx.now.value,
        });
        const active = await store.getActive(
          started.coreSessionId as never
        );
        assert.ok(active);
        assert.match(active.summary, /\[operator_suggested\] Explore north\./);
        assert.match(active.summary, /\[operator_constraint\] stay in bounds/);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("rejects a state partition that diverges from the persisted spec", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec(), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "created",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: { kind: "shared", profileId: "alpha" },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 1,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        await expectServiceCode(
          () => fx.service.start("session-1"),
          "invalid_configuration"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("passes a shared partition to the injected Memory factory", async () => {
    const scopes: MemoryPartitionScope[] = [];
    await fixture({
      memoryProvider: (scope) => {
        scopes.push(scope);
        return {
          identity: {
            domain: "memory",
            providerId: "spy",
            contractVersion: CONTRACT_VERSION,
          },
          async store() {
            throw new Error("not used");
          },
          async health() {
            return { status: "ok" };
          },
        } as never;
      },
    }).then(async (fx) => {
      try {
        await fx.profiles.create({
          profileId: "alpha",
          displayName: "Alpha",
          persona: "Shared.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
          },
          memoryScope: "shared_across_worlds",
        });
        await fx.service.createSession(spec());
        await fx.service.start("session-1");
        assert.deepEqual(scopes, [{ kind: "shared", profileId: "alpha" }]);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("fails closed when the adapter module is missing from the catalog", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ connection: { seed: 7 } }));
        await fx.service.close();
        const hidden = { ...fx.catalog, get: () => undefined };
        const next = createSessionService({
          dataDir: fx.dataDir,
          stores: fx.stores,
          profiles: fx.profiles,
          specs: fx.specs,
          catalog: hidden,
          lifecycle: fx.lifecycle,
          modelFor: () => stopModel(),
          worldIdentityFor: ({ worldKey }) => ({
            worldKey,
            worldId: worldKey,
            generation: "gen-1",
          }),
          clock: () => fx.now.value,
        });
        fx.service = next;
        const view = await next.spec("session-1");
        assert.deepEqual(view?.connection, { redacted: true });
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("runs two Sessions that share one world key", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.service.createSession(spec({ sessionKey: "session-2" }));
        const first = await fx.service.start("session-1");
        const second = await fx.service.start("session-2");
        assert.equal(first.phase, "running");
        assert.equal(second.phase, "running");
        assert.notEqual(first.coreSessionId, second.coreSessionId);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("does not restore a Session that was stopping", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec(), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        await fx.states.create({
          sessionKey: "session-1",
          phase: "stopping",
          coreSessionId: "core-x",
          profileId: "alpha",
          profileRevision: 1,
          packageId: PACKAGE_ID,
          worldKey: "world-1",
          memoryPartition: {
            kind: "world",
            profileId: "alpha",
            worldKey: "world-1",
          },
          world: {
            worldKey: "world-1",
            worldId: "world-1",
            generation: "gen-1",
          },
          createdAt: 1,
          updatedAt: 2,
          pausedIntervals: [],
          offlineIntervals: [],
          briefDelivered: false,
        });
        assert.equal(
          (await fx.service.restore("session-1")).phase,
          "stopping"
        );
        assert.equal(await fx.service.driverPort("session-1"), null);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("redacts a non-object connection read view", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.specs.create(spec({ connection: "raw-secret" }), {
          profileId: "alpha",
          memoryScope: "per_world",
          revision: 1,
        });
        const view = await fx.service.spec("session-1");
        assert.deepEqual(view?.connection, { redacted: true });
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("gates the Driver port on the Session phase", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        assert.notEqual(await fx.service.driverPort("session-1"), null);
        await fx.service.pause("session-1");
        assert.equal(await fx.service.driverPort("session-1"), null);
        await fx.service.resume("session-1");
        assert.notEqual(await fx.service.driverPort("session-1"), null);
        await fx.service.stop("session-1");
        assert.equal(await fx.service.driverPort("session-1"), null);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("does not re-seed the Workspace brief after a restart", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({ brief: { goal: { description: "Explore north." } } })
        );
        const started = await fx.service.start("session-1");
        await fx.service.markOpeningDelivered("session-1");
        await fx.service.close();
        const next = fx.newService();
        fx.service = next;
        await next.restore("session-1");
        const store = createWorkingContextStore({
          persistence: createFileWorkingContextPersistence({
            dataDir: join(
              fx.dataDir,
              "sessions",
              "session-1",
              "workspace"
            ),
          }),
          clock: () => fx.now.value,
        });
        const list = await store.list(started.coreSessionId as never);
        assert.equal(list.length, 1);
        const active = await store.getActive(started.coreSessionId as never);
        assert.match(active?.summary ?? "", /\[operator_suggested\] Explore north\./);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("closes the runtime when Workspace seeding fails", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({ brief: { goal: { description: "Explore." } } })
        );
        const failing = createSessionService({
          dataDir: fx.dataDir,
          stores: fx.stores,
          profiles: fx.profiles,
          specs: fx.specs,
          catalog: fx.catalog,
          lifecycle: fx.lifecycle,
          modelFor: () => stopModel(),
          worldIdentityFor: ({ worldKey }) => ({
            worldKey,
            worldId: worldKey,
            generation: "gen-1",
          }),
          clock: () => fx.now.value,
          workspaceStoreFor: () => {
            const real = createWorkingContextStore({
              persistence: createInMemoryWorkingContextPersistence(),
              clock: () => fx.now.value,
            });
            return {
              ...real,
              async create() {
                throw new Error("workspace seed failed");
              },
            };
          },
        });
        fx.service = failing;
        await assert.rejects(
          () => failing.start("session-1"),
          /workspace seed failed/
        );
        assert.equal((await failing.get("session-1"))?.phase, "failed");
        assert.equal(await failing.driverPort("session-1"), null);
        assert.equal(fx.hosts[0].readHealth().state, "disconnected");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("does not advance the observation point when marking the brief delivered", async () => {
    await fixture().then(async (fx) => {
      try {
        await createAndStart(fx);
        fx.now.value = 2_000;
        await fx.service.markOpeningDelivered("session-1");
        assert.equal(
          (await fx.service.get("session-1"))?.lastObservedAt,
          1_000
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("keeps an existing active Workspace instead of re-seeding", async () => {
    let created = 0;
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({ brief: { goal: { description: "Explore." } } })
        );
        const withStore = createSessionService({
          dataDir: fx.dataDir,
          stores: fx.stores,
          profiles: fx.profiles,
          specs: fx.specs,
          catalog: fx.catalog,
          lifecycle: fx.lifecycle,
          modelFor: () => stopModel(),
          worldIdentityFor: ({ worldKey }) => ({
            worldKey,
            worldId: worldKey,
            generation: "gen-1",
          }),
          clock: () => fx.now.value,
          workspaceStoreFor: () => {
            const real = createWorkingContextStore({
              persistence: createInMemoryWorkingContextPersistence(),
              clock: () => fx.now.value,
            });
            return {
              ...real,
              async getActive() {
                return { summary: "agent-owned" } as never;
              },
              async create(input: never) {
                created += 1;
                return real.create(input);
              },
            };
          },
        });
        fx.service = withStore;
        await withStore.start("session-1");
        assert.equal(created, 0);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("releases the lease when activation fails after acquisition", async () => {
    await fixture({ corruptEnvironmentFacts: true }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await assert.rejects(() => fx.service.start("session-1"));
        assert.equal((await fx.service.get("session-1"))?.phase, "failed");
        assert.equal(await fx.service.driverPort("session-1"), null);
        assert.equal(fx.hosts[0].readHealth().state, "disconnected");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("executes standing orders through L4 and bounds pending terminal notices", async () => {
    const notices = new EventEmitter();
    await fixture({ onReflexTriggered: (key) => notices.emit(key) }).then(async (fx) => {
      try {
        await seedProfile(fx);
        const skill = GRIDWORLD_BASE_SKILLS.find(
          (entry) => entry.skillId === "grid.move_step"
        );
        assert.ok(skill);
        const definition = withContentHash(
          gridworldBaseDefinitionFor(skill.skillId)
        );
        const skillRef = {
          namespace: definition.namespace,
          skillId: definition.skillId,
          version: definition.version,
          contentHash: definition.contentHash,
        };
        const reflexStore = (
          await import("@ludensagent/composition/reflex")
        ).createReflexStore({ dataDir: fx.dataDir });
        const order = {
          eventType: "never_matches",
          conditions: [],
          skill: skillRef,
          inputs: { target: "east" },
          createdAt: 1_000,
          expiresAt: 100_000,
          maxTriggers: 5,
          cooldownSeconds: 0,
          triggerCount: 0,
        };
        await reflexStore.create(
          "session-1",
          { id: "order-1", ...order },
          "agent_tool"
        );
        await reflexStore.create(
          "session-1",
          {
            id: "order-2",
            ...order,
            skill: {
              namespace: "missing",
              skillId: "missing",
              version: "1.0.0",
              contentHash: "sha256:x",
            },
            inputs: {},
          },
          "agent_tool"
        );
        await fx.service.createSession(
          spec({ driver: { reflexEnabled: true } })
        );
        await fx.service.start("session-1");
        const executor = fx.service.standingOrderExecutor("session-1");
        assert.ok(executor);
        const result = await executor({
          orderId: "order-1",
          triggerIndex: 1,
          skill: skillRef,
          inputs: { target: "east" },
        });
        assert.equal(result.ok, true);
        let status = await fx.stores.l4.getStatus(result.executionId!);
        const deadline = Date.now() + 2_000;
        while (
          status !== null &&
          (status.status === "running" || status.status === "queued") &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          status = await fx.stores.l4.getStatus(result.executionId!);
        }
        assert.equal(status?.status, "completed");
        const duplicate = await executor({
          orderId: "order-1",
          triggerIndex: 1,
          skill: skillRef,
          inputs: { target: "east" },
        });
        assert.equal(duplicate.ok, false);
        assert.equal(duplicate.code, "duplicate_execution");
        const unavailable = await executor({
          orderId: "order-2",
          triggerIndex: 1,
          skill: {
            namespace: "missing",
            skillId: "missing",
            version: "1.0.0",
            contentHash: "sha256:x",
          },
          inputs: {},
        });
        assert.equal(unavailable.ok, false);
        assert.equal(unavailable.code, "skill_unavailable");
        const unauthorized = await executor({
          orderId: "missing-order",
          triggerIndex: 1,
          skill: skillRef,
          inputs: { target: "east" },
        });
        assert.equal(unauthorized.ok, false);
        assert.equal(unauthorized.code, "not_authorized");
        const budgetOrders = [
          { id: "order-expired", expiresAt: 500, triggerCount: 0, maxTriggers: 5, cooldownSeconds: 0 },
          { id: "order-cold", expiresAt: 100_000, triggerCount: 0, lastTriggeredAt: 1_000, maxTriggers: 5, cooldownSeconds: 60 },
          { id: "order-max", expiresAt: 100_000, triggerCount: 1, maxTriggers: 1, cooldownSeconds: 0 },
          { id: "order-stale", expiresAt: 100_000, triggerCount: 0, maxTriggers: 5, cooldownSeconds: 0 },
        ];
        for (const entry of budgetOrders) {
          await reflexStore.create(
            "session-1",
            { ...order, ...entry },
            "agent_tool"
          );
        }
        for (const entry of budgetOrders) {
          assert.equal(
            (await executor({
              orderId: entry.id,
              triggerIndex: entry.id === "order-stale" ? 2 : 1,
              skill: skillRef,
              inputs: { target: "east" },
            })).code,
            "not_authorized",
            entry.id
          );
        }
        assert.equal(fx.service.standingOrderExecutor("missing"), null);

        fx.service.drainSignals("session-1");
        for (const [burst, expectedCount] of [[1, 1], [2, 2], [4, 2]] as const) {
          const executionIds: string[] = [];
          for (let index = 0; index < burst; index++) {
            const orderId = `burst-${burst}-${index}`;
            await reflexStore.create("session-1", { ...order, id: orderId }, "agent_tool");
            const finished = once(notices, "session-1", { signal: AbortSignal.timeout(5_000) });
            const [execution]: [StandingOrderExecutionResult, unknown] = await Promise.all([
              executor({ orderId, triggerIndex: 1, skill: skillRef, inputs: order.inputs }),
              finished,
            ]);
            assert.ok(execution.ok && execution.executionId, orderId);
            executionIds.push(execution.executionId);
            if (index === 0) {
              await fx.service.pause("session-1");
              fx.now.value += 1;
              await fx.service.resume("session-1");
            }
          }
          const pending = fx.service.drainSignals("session-1");
          const terminal = pending.filter(({ id }) => id.startsWith("reflex:terminal:"));
          assert.deepEqual(
            terminal.map(({ id }) => id.split(":")[2]),
            executionIds.slice(-expectedCount),
            `terminal notices after ${burst} completions`
          );
          assert.deepEqual(
            pending.filter(({ source }) => source === "session_paused" || source === "session_offline")
              .map(({ source }) => source),
            ["session_paused", "session_offline"],
            `session notices after ${burst} completions`
          );
        }
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("routes a flagged learning opportunity to background triage during flush", { timeout: 5_000 }, async () => {
    const triageRequests: ModelRequest[] = [];
    let reportListResult!: () => void;
    const listReturned = new Promise<void>((resolve) => { reportListResult = resolve; });
    let reportSecondTriage!: () => void;
    const secondTriage = new Promise<void>((resolve) => { reportSecondTriage = resolve; });
    const responses: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "load-learning",
            name: "system_tools__load",
            arguments: { packageId: "learning" },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "flag-learning",
            name: "learning__flag",
            arguments: {
              note: "target_unreachable repeated",
              evidenceRefs: [{ type: "event", eventId: "event-1" }],
            },
          },
          {
            id: "flag-learning-2",
            name: "learning__flag",
            arguments: {
              note: "second batch item",
              evidenceRefs: [{ type: "event", eventId: "event-2" }],
            },
          },
          {
            id: "flag-learning-3",
            name: "learning__flag",
            arguments: {
              note: "third batch item",
              evidenceRefs: [{ type: "event", eventId: "event-3" }],
            },
          },
          {
            id: "flag-learning-4",
            name: "learning__flag",
            arguments: {
              note: "fourth batch item",
              evidenceRefs: [{ type: "event", eventId: "event-4" }],
            },
          },
          {
            id: "flag-during-cooldown",
            name: "learning__flag",
            arguments: {
              note: "cooldown opportunity preserved",
              evidenceRefs: [{ type: "event", eventId: "event-5" }],
            },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    await fixture({
      modelFor: () =>
        ({
          id: "fake",
          async generate(request: ModelRequest): Promise<ModelResponse> {
            if (request.metadata?.subagent === "learning_triage") {
              triageRequests.push(request);
              if (triageRequests.length === 1) {
                return {
                  finishReason: "tool_calls",
                  toolCalls: [{ id: "list-skills", name: "capability__list", arguments: {} }],
                  metadata: { providerId: "fake", model: request.model },
                };
              }
              if (triageRequests.length === 2) {
                reportListResult();
              } else if (triageRequests.length === 3) {
                reportSecondTriage();
              }
              return {
                finishReason: "stop",
                content: "triage done",
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return responses.shift() ?? {
              finishReason: "stop",
              content: "done",
              metadata: { providerId: "fake", model: "fast-model" },
            };
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ driver: { skillDerivationEnabled: true } }));
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const opening = await fx.service.openingRunInput("session-1");
        assert.ok(opening !== null);
        await port.runtime.run(opening);
        fx.now.value += 181_000;
        await fx.service.flushLearning!("session-1");
        const signals = fx.service.drainSignals("session-1");
        assert.ok(!signals.some((signal) => signal.source === "learning_opportunity"));
        await listReturned;
        assert.deepEqual(triageRequests[0]!.tools.map((tool) => tool.name), [
          "learning__opportunities", "capability__list", "skill__author",
        ]);
        const firstBatch = JSON.parse(triageRequests[0]!.messages[1]!.content ?? "{}") as {
          opportunities?: Array<{ facts?: { note?: string } }>;
        };
        assert.equal(firstBatch.opportunities?.length, 4);
        const listResult = triageRequests[1]!.messages.find((message) => message.toolCallId === "list-skills");
        assert.equal(listResult?.metadata?.toolResultStatus, "completed");
        assert.match(listResult?.content ?? "", /move_step/);

        // Wait one tick so the first triage run finishes and enters its 10-minute cooldown.
        await new Promise((resolve) => setTimeout(resolve, 10));
        // Still within the 10-minute cooldown: flushLearning must NOT drain the 5th opportunity.
        fx.now.value += 181_000;
        await fx.service.flushLearning!("session-1");
        assert.equal(triageRequests.length, 2);
        const persisted = JSON.parse(
          await readFile(
            join(fx.dataDir, "sessions", "session-1", "learning-opportunities.json"),
            "utf8"
          )
        ) as {
          opportunities?: Array<{
            facts?: { note?: string };
            status?: string;
            deliveryCount?: number;
          }>;
        };
        const remaining = persisted.opportunities?.filter((entry) => entry.status === "open") ?? [];
        assert.equal(remaining.length, 1);
        assert.equal(remaining[0]?.deliveryCount, 0);
        const remainingNote = remaining[0]?.facts?.note;
        assert.ok(remainingNote);

        // Once the cooldown elapses, flushLearning drains and dispatches the remaining opportunity to triage.
        fx.now.value += 10 * 60_000;
        await fx.service.flushLearning!("session-1");
        await secondTriage;
        assert.equal(triageRequests.length, 3);
        assert.ok((triageRequests[2]!.messages[1]!.content ?? "").includes(remainingNote));
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("delivers a gridworld trap setback as a deliberate wakeup and derives a candidate", async () => {
    const move = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(move);
    const base = withContentHash(gridworldBaseDefinitionFor(move.skillId));
    const moveRef = {
      namespace: base.namespace,
      skillId: base.skillId,
      version: base.version,
      contentHash: base.contentHash,
    };
    const ir = {
      format: "ludens.skill-ir",
      schemaVersion: 1,
      root: {
        type: "sequence",
        steps: [
          {
            type: "call",
            callId: "first",
            target: moveRef,
            inputs: { target: { type: "literal", value: "east" } },
          },
          {
            type: "call",
            callId: "second",
            target: moveRef,
            inputs: { target: { type: "literal", value: "east" } },
          },
        ],
      },
      outputs: {
        result: {
          type: "ref",
          source: "call",
          callId: "second",
          path: ["result"],
        },
      },
    };
    const derived = {
      kind: "derived",
      namespace: "gridworld",
      skillId: "trap_survey",
      version: "1.0.0",
      gameVersionRequirement: {
        type: "exact",
        scheme: "gridworld.semver",
        value: "1.0.0",
      },
      description: "Move east twice.",
      inputContract: {
        id: "ludens.gridworld.contract.target.input",
        version: "1",
      },
      outputContract: {
        id: "ludens.gridworld.contract.move.output",
        version: "1",
      },
      execution: {
        type: "derived",
        artifact: {
          id: "trap-survey",
          version: "1",
          content: JSON.stringify(ir),
        },
      },
      dependencyRefs: [moveRef],
      lineage: { relation: "derived-from", sources: [moveRef] },
    };
    const responses: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "move-into-trap",
            name: "skill__execute",
            arguments: { skill: moveRef, inputs: { target: "east" } },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "load-skill-access",
            name: "system_tools__load",
            arguments: { packageId: "skill-access" },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "derive-trap-survey",
            name: "skill__manage",
            arguments: {
              op: "derive",
              payload: {
                definition: derived,
                changeSummary: "two east moves",
                mutationId: "derive-trap",
                expectedRevision: 0,
              },
            },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    await fixture({
      modelFor: () =>
        ({
          id: "fake",
          async generate(): Promise<ModelResponse> {
            return responses.shift() ?? {
              finishReason: "stop",
              content: "done",
              metadata: { providerId: "fake", model: "fast-model" },
            };
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({
            connection: {
              seed: 0,
              tokenCount: 0,
              traps: [{ x: 2, y: 1 }],
            },
            driver: { skillDerivationEnabled: true },
          })
        );
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const opening = await fx.service.openingRunInput("session-1");
        assert.ok(opening !== null);
        await port.runtime.run(opening);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await fx.service.flushLearning!("session-1");
        const deadline = Date.now() + 8_000;
        let observed = false;
        let candidate = false;
        const agent: RegistryContext = {
          actorId: "agent",
          source: "test",
          permissions: ["registry.read", "registry.candidate.read"],
          readableNamespaces: ["gridworld"],
        };
        while (Date.now() < deadline) {
          await fx.service.flushLearning!("session-1");
          await port.runtime
            .processPendingEvents(port.sessionId)
            .catch(() => undefined);
          const transcript = await fx.stores.sessionStorage.read((stores) =>
            stores.transcript.read(port.sessionId)
          );
          observed ||= transcript.some((entry) => {
            const content = entry.message.content ?? "";
            return (
              content.includes("ludens.learning.opportunity") &&
              content.includes('"kind":"setback"') &&
              content.includes('"severity":"severe"')
            );
          });
          const summaries = await fx.stores.registry.listAuthorized(
            { namespaces: ["gridworld"], includeCandidates: true },
            agent
          );
          candidate = summaries.some(
            (entry) => entry.skillId === "trap_survey"
          );
          if (observed && candidate) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(observed, true);
        assert.equal(candidate, true);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("executes an IR standing order on a game event with reflexEnabled defaulting to true", async () => {
    const triggered: string[] = [];
    const skill = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(skill);
    const definition = withContentHash(
      gridworldBaseDefinitionFor(skill.skillId)
    );
    const skillRef = {
      namespace: definition.namespace,
      skillId: definition.skillId,
      version: definition.version,
      contentHash: definition.contentHash,
    };
    const responses: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "move-once",
            name: "skill__execute",
            arguments: { skill: skillRef, inputs: { target: "east" } },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    await fixture({
      onReflexTriggered: (key) => triggered.push(key),
      modelFor: () =>
        ({
          id: "fake",
          async generate(): Promise<ModelResponse> {
            return responses.shift() ?? {
              finishReason: "stop",
              content: "done",
              metadata: { providerId: "fake", model: "fast-model" },
            };
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        // Omit driver.reflexEnabled to verify it defaults to true.
        await fx.service.createSession(spec({ driver: {} }));
        await fx.service.start("session-1");
        const reflexStore = (
          await import("@ludensagent/composition/reflex")
        ).createReflexStore({ dataDir: fx.dataDir });
        await reflexStore.create(
          "session-1",
          {
            id: "order-ir-e2e",
            eventType: "entity_entered",
            conditions: [],
            program: {
              format: "ludens.skill-ir",
              schemaVersion: 1,
              root: {
                type: "call",
                callId: "step_east",
                target: skillRef,
                inputs: {
                  target: { type: "literal", value: "east" },
                },
              },
              outputs: {
                ok: { type: "literal", value: true },
              },
            },
            eventInputSchema: {
              type: "object",
              fields: {
                type: { type: "string" },
                source: { type: "string" },
                category: { type: "string" },
                urgency: { type: "string" },
                summary: { type: "string" },
                timestamp: { type: "number" },
                payload: { type: "object", fields: {}, optional: [], additional: true },
              },
              optional: ["source", "category", "urgency", "summary", "timestamp", "payload"],
            },
            summarySkills: ["grid.move_step"],
            createdAt: Date.now(),
            expiresAt: Date.now() + 3_600_000,
            maxTriggers: 1,
            triggerCount: 0,
            cooldownSeconds: 0,
          },
          "agent_tool"
        );
        assert.equal(
          typeof fx.service.subscribeReflexTriggers("missing", () => {}),
          "function"
        );
        const unsubscribeReflex = fx.service.subscribeReflexTriggers(
          "session-1",
          (key) => triggered.push(`listener:${key}`)
        );
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const run = await port.runtime.run({
          trigger: { type: "user_input", content: "move and trigger ir reflex" },
        });
        assert.equal(run.status, "completed");
        const deadline = Date.now() + 3_000;
        let orders = await reflexStore.list("session-1");
        while (orders[0]?.triggerCount !== 1 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          orders = await reflexStore.list("session-1");
        }
        assert.equal(orders.length, 1);
        assert.equal(orders[0].triggerCount, 1);
        assert.equal(triggered.includes("session-1"), true);
        let notices = fx.service.drainSignals("session-1");
        const hasBoth = (): boolean =>
          notices.some((signal) =>
            String(signal.summary).includes("standing_order_started")
          ) &&
          notices.some((signal) =>
            String(signal.summary).includes("standing_order_finished")
          );
        const noticeDeadline = Date.now() + 3_000;
        while (!hasBoth() && Date.now() < noticeDeadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          notices = [
            ...notices,
            ...fx.service.drainSignals("session-1"),
          ];
        }
        assert.equal(hasBoth(), true);
        assert.equal(
          notices.every((signal) => signal.source === "reflex_result"),
          true
        );
        assert.equal(triggered.includes("listener:session-1"), true);
        unsubscribeReflex();
        const executor = fx.service.standingOrderExecutor("session-1");
        assert.ok(executor);
        const unauthorized = await executor({
          orderId: "missing-order",
          triggerIndex: 1,
          skill: skillRef,
          inputs: { target: "east" },
        });
        assert.equal(unauthorized.ok, false);
        assert.equal(unauthorized.code, "not_authorized");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("does not lock standingInFlight when L4 returns an already-terminal status on start", async () => {
    const skill = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(skill);
    const definition = withContentHash(gridworldBaseDefinitionFor(skill.skillId));
    const skillRef = {
      namespace: definition.namespace,
      skillId: definition.skillId,
      version: definition.version,
      contentHash: definition.contentHash,
    };
    let emit: Parameters<AdapterEventSource["source"]["subscribe"]>[0] | undefined;
    let l4StartCalls = 0;
    await fixture({
      eventSource: {
        source: {
          id: "reflex-test-source",
          async subscribe(listener) {
            emit = listener;
            return () => {
              emit = undefined;
            };
          },
        },
        createNormalizer: (sessionId) => ({
          normalize: (raw) => {
            const event = raw as { id: string; type: string; summary: string };
            return {
              id: event.id,
              type: event.type,
              sessionId,
              gameId: "gridworld",
              category: "world",
              source: "reflex-test-source",
              timestamp: 1_000,
              summary: event.summary,
              urgency: "high",
              handlingHint: "fast_wakeup",
              payload: {},
            };
          },
        }),
      },
      wrapL4: (realL4) => ({
        ...realL4,
        async start(startInput, signal) {
          l4StartCalls += 1;
          if (l4StartCalls <= 2) {
            return {
              kind: "accepted",
              executionId: startInput.executionId,
              status: l4StartCalls === 1 ? "unknown" : "completed",
              summary: "already terminal at start",
            };
          }
          return realL4.start(startInput, signal);
        },
      }),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ driver: { reflexEnabled: true } }));
        await fx.service.start("session-1");
        const reflexStore = (
          await import("@ludensagent/composition/reflex")
        ).createReflexStore({ dataDir: fx.dataDir });
        await reflexStore.create(
          "session-1",
          {
            id: "order-terminal-start",
            eventType: "entity_entered",
            conditions: [],
            skill: skillRef,
            inputs: { target: "east" },
            createdAt: 0,
            expiresAt: 100_000,
            maxTriggers: 5,
            triggerCount: 0,
            cooldownSeconds: 0,
          },
          "agent_tool"
        );

        // 1) Direct standingOrderExecutor returning status="unknown" must not stick standingInFlight.
        const directExecutor = fx.service.standingOrderExecutor("session-1");
        assert.ok(directExecutor);
        const directRes = await directExecutor({
          orderId: "order-terminal-start",
          triggerIndex: 1,
          skill: skillRef,
          inputs: { target: "east" },
        });
        assert.equal(directRes.ok, true);
        assert.equal(directRes.status, "unknown");

        // 2) Event-driven trigger returning status="completed" must execute immediately (not blocked by #1)
        //    and also must not stick standingInFlight for the subsequent event.
        assert.ok(emit);
        await emit({ id: "evt-term-1", type: "entity_entered", summary: "e1" });
        const deadline1 = Date.now() + 2_000;
        while (l4StartCalls < 2 && Date.now() < deadline1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(l4StartCalls, 2, "direct terminal start must not block event-driven reflex");

        // 3) Next event-driven trigger executes immediately through real L4 (status="running").
        await emit({ id: "evt-term-2", type: "entity_entered", summary: "e2" });
        const deadline2 = Date.now() + 2_000;
        while (l4StartCalls < 3 && Date.now() < deadline2) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(l4StartCalls, 3, "event-driven terminal start must not block subsequent reflex");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("preloads reflex__design, reflex__list, reflex__clear without reflex__set and blocks unauthorized interruptActive escalation", async () => {
    let seenTools: readonly string[] = [];
    const responses: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "list-reflex-direct",
            name: "reflex__list",
            arguments: {},
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "listed directly",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    await fixture({
      modelFor: () =>
        ({
          id: "fake",
          async generate(request): Promise<ModelResponse> {
            seenTools = request.tools.map((tool) => tool.name);
            return (
              responses.shift() ?? {
                finishReason: "stop",
                content: "done",
                metadata: { providerId: "fake", model: "fast-model" },
              }
            );
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ driver: {} }));
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const run = await port.runtime.run({
          trigger: { type: "user_input", content: "list reflexes directly" },
        });
        assert.equal(run.status, "completed");
        assert.equal(seenTools.includes("reflex__design"), true);
        assert.equal(seenTools.includes("reflex__list"), true);
        assert.equal(seenTools.includes("reflex__clear"), true);
        assert.equal(seenTools.includes("reflex__set"), false);

        const skill = GRIDWORLD_BASE_SKILLS.find(
          (entry) => entry.skillId === "grid.move_step"
        );
        assert.ok(skill);
        const definition = withContentHash(
          gridworldBaseDefinitionFor(skill.skillId)
        );
        const skillRef = {
          namespace: definition.namespace,
          skillId: definition.skillId,
          version: definition.version,
          contentHash: definition.contentHash,
        };
        const reflexStore = (
          await import("@ludensagent/composition/reflex")
        ).createReflexStore({ dataDir: fx.dataDir });
        await reflexStore.create(
          "session-1",
          {
            id: "order-no-preempt",
            eventType: "entity_entered",
            conditions: [],
            skill: skillRef,
            inputs: { target: "east" },
            createdAt: Date.now(),
            expiresAt: Date.now() + 3_600_000,
            maxTriggers: 1,
            triggerCount: 0,
            cooldownSeconds: 0,
          },
          "agent_tool"
        );
        const orders = await reflexStore.list("session-1");
        assert.equal(orders.length, 1);
        const executor = fx.service.standingOrderExecutor("session-1");
        assert.ok(executor);
        const escalated = await executor({
          orderId: orders[0].id,
          triggerIndex: 1,
          skill: skillRef,
          inputs: { target: "east" },
          interruptActive: true,
        });
        assert.equal(escalated.ok, false);
        assert.equal(escalated.code, "not_authorized");

        const persistedJobsPath = join(
          fx.dataDir,
          "sessions",
          "session-1",
          "reflex-design-jobs.json"
        );
        await writeFile(
          persistedJobsPath,
          JSON.stringify([
            {
              jobId: "rflxdes_test1",
              sessionId: "ses_1",
              intent: "Retreat east on entity entry",
              status: "completed",
              attempts: 1,
              createdAt: 100,
              updatedAt: 200,
              completedAt: 200,
              mountedOrderIds: [orders[0].id],
            },
          ]),
          "utf8"
        );
        const jobs = await fx.service.reflexDesignJobs?.("session-1");
        assert.equal(jobs?.length, 1);
        assert.equal(jobs?.[0]?.jobId, "rflxdes_test1");
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("delivers reflex__design terminal results via durable P5 event observation instead of transient reflex_result wakeups", async () => {
    const reflexTriggered: string[] = [];
    const responses: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "start-reflex-design",
            name: "reflex__design",
            arguments: { intent: "guard when hostile approaches" },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "started background reflex design",
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "acknowledged reflex design result",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    await fixture({
      onReflexTriggered: (key) => reflexTriggered.push(key),
      modelFor: () =>
        ({
          id: "fake",
          async generate(): Promise<ModelResponse> {
            return (
              responses.shift() ?? {
                finishReason: "stop",
                content: "done",
                metadata: { providerId: "fake", model: "fast-model" },
              }
            );
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ driver: {} }));
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);

        const run = await port.runtime.run({
          trigger: { type: "user_input", content: "design a standing reflex" },
        });
        assert.equal(run.status, "completed");

        // Wait briefly for the async reflex__design worker to settle and emit its P5 event.
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          const jobs = await fx.service.reflexDesignJobs?.("session-1");
          if (jobs !== undefined && jobs.some((job) => job.status !== "running")) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        // Must NOT use transient onReflexTriggered / ephemeral signals queue.
        assert.deepEqual(reflexTriggered, []);
        const drained = fx.service.drainSignals("session-1");
        assert.equal(
          drained.some((signal) => signal.id.startsWith("reflex:design:")),
          false,
          "reflex__design completion must not enqueue ephemeral reflex:design signals",
        );

        // Flush P5 queue if event arrived while the first run was still closing.
        await port.runtime.processPendingEvents(port.sessionId);

        const transcript = await fx.stores.sessionStorage.read((stores) =>
          stores.transcript.read(port.sessionId),
        );
        const reflexObs = transcript.find(
          ({ message }) =>
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.includes("type: ludens.reflex_design.cannot_fulfill"),
        )?.message;
        assert.ok(
          reflexObs !== undefined,
          "expected durable [Event observation] for ludens.reflex_design.cannot_fulfill in transcript",
        );
        assert.match(reflexObs.content ?? "", /source: composition:reflex_design/);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("counts accepted standing-order preemptions and publishes their evidence to the learning hub", async () => {
    const skill = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(skill);
    const definition = withContentHash(
      gridworldBaseDefinitionFor(skill.skillId)
    );
    const skillRef = {
      namespace: definition.namespace,
      skillId: definition.skillId,
      version: definition.version,
      contentHash: definition.contentHash,
    };
    const moveResponse = (id: string): ModelResponse => ({
      finishReason: "tool_calls",
      toolCalls: [
        {
          id,
          name: "skill__execute",
          arguments: { skill: skillRef, inputs: { target: "east" } },
        },
      ],
      metadata: { providerId: "fake", model: "fast-model" },
    });
    const responses: ModelResponse[] = [
      moveResponse("move-1"),
      stopResponse(),
      moveResponse("move-2"),
      stopResponse(),
    ];
    let modelContext = "";
    await fixture({
      modelFor: () =>
        ({
          id: "fake",
          async generate(request): Promise<ModelResponse> {
            modelContext = request.messages.filter(m => m.role === "user").map(m => m.content).join("\n");
            return responses.shift() ?? stopResponse();
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({ driver: { reflexEnabled: true, skillDerivationEnabled: true } })
        );
        const reflexStore = (
          await import("@ludensagent/composition/reflex")
        ).createReflexStore({ dataDir: fx.dataDir });
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);

        await reflexStore.create(
          "session-1",
          {
            id: "order-preempt",
            eventType: "entity_entered",
            conditions: [],
            skill: skillRef,
            inputs: { target: "west" },
            interruptActive: true,
            createdAt: fx.now.value,
            expiresAt: fx.now.value + 60_000,
            maxTriggers: 5,
            cooldownSeconds: 0,
            triggerCount: 0,
          },
          "agent_tool"
        );

        const cancelCalls: { executionId: string; reason: string }[] = [];
        const origCancel = fx.stores.l4.cancel.bind(fx.stores.l4);
        fx.stores.l4.cancel = async (executionId, req) => {
          cancelCalls.push({ executionId, reason: req.reason });
          return origCancel(executionId, req);
        };

        let nextPreemptTarget: string | null = "exec-non-reflex-1";
        let activePreemptTarget: string | null = null;
        let rejectStanding = false;
        const origStart = fx.stores.l4.start.bind(fx.stores.l4);
        fx.stores.l4.start = async (req) => {
          if (rejectStanding && req.executionId.startsWith(`standing_${port.sessionId}_`)) {
            return { kind: "rejected", executionId: req.executionId, code: "unavailable", reason: "fixture unavailable" };
          }
          if (
            !req.executionId.startsWith(`standing_${port.sessionId}_`) &&
            nextPreemptTarget !== null
          ) {
            activePreemptTarget = nextPreemptTarget;
          }
          return origStart(req);
        };

        const origStatus = port.runtime.getSessionStatus.bind(port.runtime);
        port.runtime.getSessionStatus = async (sessionId) => {
          const base = await origStatus(sessionId);
          if (activePreemptTarget === null) {
            return base;
          }
          return {
            ...base,
            runningExecutionIds: [activePreemptTarget],
          };
        };

        const triggeredEvents = new Set<string>();
        fx.service.subscribeSignals("session-1", signal => {
          if (signal.type === "entity_entered") triggeredEvents.add(signal.id);
        });
        const waitForNotice = async (expected: number) => {
          const deadline = Date.now() + 3_000;
          let notices: ReturnType<typeof fx.service.drainSignals> = [];
          while (Date.now() < deadline) {
            notices = [...notices, ...fx.service.drainSignals("session-1")];
            const notice = notices.find(s => s.id === `reflex:order-preempt:${expected}`);
            if (notice && (notice.summary.includes("standing_order_not_started") || notices.some(s => s.summary.includes("standing_order_finished"))))
              return JSON.parse(notice.summary);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.fail(`Missing standing-order notices for trigger ${expected}: ${JSON.stringify(notices)}`);
        };

        // 1. Active non-reflex execution must be cancelled before starting the standing order.
        await port.runtime.run({
          trigger: { type: "user_input", content: "trigger move 1" },
        });
        assert.equal((await waitForNotice(1)).preempted, true);
        assert.deepEqual(cancelCalls, [
          {
            executionId: "exec-non-reflex-1",
            reason: "preempted_by_agent_standing_order",
          },
        ]);

        // 2. Active standing execution must never be cancelled by another standing order.
        activePreemptTarget = null;
        nextPreemptTarget = `standing_${port.sessionId}_other_1`;
        await port.runtime.run({
          trigger: { type: "user_input", content: "trigger move 2" },
        });
        assert.equal((await waitForNotice(2)).preempted, undefined);
        assert.equal(cancelCalls.length, 1);
        const learningStore = createFileLearningOpportunityStore({ dataDir: fx.dataDir });
        for (const trigger of [3, 4]) {
          activePreemptTarget = null;
          nextPreemptTarget = `exec-non-reflex-${trigger}`;
          responses.push(moveResponse(`move-${trigger}`), stopResponse());
          await port.runtime.run({ trigger: { type: "user_input", content: `trigger move ${trigger}` } });
          const notice = await waitForNotice(trigger);
          assert.equal(notice.preemptedCount, trigger - 1);
          const snapshot = await learningStore.load("session-1");
          const opportunity = snapshot?.opportunities.find(item => item.kind === "repeated_preemption");
          if (trigger === 3) {
            assert.equal(opportunity, undefined, "two accepted preemptions");
          } else {
            assert.deepEqual(opportunity?.facts, { eventType: "entity_entered", reflexSkillId: skill.skillId,
              preemptions: 3, cancelledExecutions: 3, lastOrderId: "order-preempt" });
            assert.deepEqual(opportunity.relatedSkills, [skillRef]);
            assert.ok(opportunity.evidenceRefs.some(ref => ref.type === "event" && triggeredEvents.has(ref.eventId)));
            assert.ok(opportunity.evidenceRefs.some(ref => ref.type === "execution" && ref.executionId === "exec-non-reflex-4"));
          }
        }
        assert.equal((await reflexStore.list("session-1"))[0]?.preemptedCount, 3);
        await port.runtime.run({ trigger: { type: "user_input", content: "Check standing orders" } });
        assert.match(modelContext, /\[signal:session:reflexes\][\s\S]*entity_entered->grid\.move_step \(remaining=1\/5, ttl=1m, preempted=3\)/);

        activePreemptTarget = null;
        nextPreemptTarget = "exec-non-reflex-5";
        rejectStanding = true;
        responses.push(moveResponse("move-5"), stopResponse());
        await port.runtime.run({ trigger: { type: "user_input", content: "trigger move 5" } });
        const rejected = await waitForNotice(5);
        assert.equal(rejected.fact, "standing_order_not_started");
        assert.equal(rejected.preempted, undefined);
        assert.equal(cancelCalls.at(-1)?.executionId, "exec-non-reflex-5");
        assert.equal((await reflexStore.list("session-1"))[0]?.preemptedCount, 3);
        const snapshot = await learningStore.load("session-1");
        assert.equal(snapshot?.opportunities.find(item => item.kind === "repeated_preemption")?.facts.preemptions, 3);
      } finally {
        await fx.cleanup();
      }
    });
  });

  const move = { skill: "grid.move_step", inputs: { target: "east" } };

  it("settles the staged follow-up against direct step receipts at queue time", async (t) => {
    for (const [label, policy, outcomes, expected, times] of [
      ["prior failure, clean tail", "continue", ["failed", "completed"], "dispatched"],
      ["prior rejection, clean tail", "continue", ["rejected", "completed"], "dispatched"],
      ["failure at staging", "continue", ["failed", "completed"], "cleared", [2_000, 3_000]],
      ["completion at staging", "continue", ["failed", "completed"], "dispatched", [1_000, 2_000]],
      ["no post-staging step", "continue", ["failed", "completed"], "cleared", [1_000, 1_500]],
      ["undated failure", "continue", ["failed", "completed"], "cleared", [Number.NaN, 3_000]],
      ["late failure", "continue", ["completed", "failed"], "cleared"],
      ["both failures", "continue", ["failed", "failed"], "cleared"],
      ["late failure before clean tail", "continue", ["failed", "failed", "completed"], "cleared"],
      ["stop on failure", "stop", ["completed", "failed"], "cleared"],
      ["single failure", "single", ["failed"], "cleared"],
      ["cancelled", "continue", ["failed", "cancelled"], "cleared"],
      ["unknown", "continue", ["completed", "unknown"], "cleared"],
    ] as const) await t.test(label, async (t) => {
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const operations = new EventEmitter();
      const entered = once(operations, "held", { signal: AbortSignal.timeout(10_000) });
      const actions: string[] = [];
      const primary = policy === "single"
        ? { id: "one", name: "skill__execute", arguments: move }
        : { id: "seq", name: "skill__sequence", arguments: {
            onError: policy, steps: outcomes.map((_, index) => ({ id: `step${index}`, ...move })),
          } };
      const pending = [primary, {
        id: "next", name: "skill__queue_next", arguments: { skill: move.skill, inputs: { target: "west" } },
      }];
      const fx = await fixture({
        stripEventSource: true,
        modelFor: () => ({
          id: "probe",
          async generate() {
            const call = pending.shift();
            return call ? { ...stopResponse(), finishReason: "tool_calls", toolCalls: [call] } : stopResponse();
          },
        }),
        wrapL4: runtime => ({
          ...runtime,
          start(request, signal) {
            const { adapter } = request;
            return runtime.start({ ...request, adapter: {
              ...adapter,
              async getBaseImplementation(ref) {
                const implementation = await adapter.getBaseImplementation(ref);
                if (!implementation) return null;
                return { ...implementation, async invoke(op) {
                  const index = actions.push(String(op.inputs.target)) - 1;
                  if (index === (policy === "single" ? 0 : 1)) {
                    operations.emit("held");
                    await hold;
                  }
                  const status = outcomes[index] ?? "completed";
                  return {
                    operationId: op.operationId, status, observedAt: times?.[index] ?? fx.now.value,
                    evidence: [], consumedEffects: [], effectsKnown: status !== "unknown",
                    summary: `receipt ${index} ${status}`,
                    ...(status === "completed" ? {} : { error: { code: "blocked", message: `blocked ${index}` } }),
                  };
                } };
              },
            } }, signal);
          },
        }),
      });
      t.after(() => fx.cleanup());
      await seedProfile(fx);
      await fx.service.createSession(spec({ driver: { shortActionWaitMs: 50 } }));
      await fx.service.start("session-1");
      const port = await fx.service.driverPort("session-1");
      assert.ok(port);
      try {
        await port.runtime.run({ trigger: { type: "user_input", content: "begin" } });
        await entered;
        fx.now.value = 2_000;
        await port.runtime.run({ trigger: { type: "user_input", content: "stage next" } });
        assert.equal(fx.service.continuationState?.("session-1")?.queued?.queuedAt, 2_000);
        fx.now.value = 3_000;
      } finally {
        release();
      }
      let notice: string | undefined;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (!notice || (notice.includes("queued_continuation_dispatched") && !actions.includes("west")))) {
        notice ??= fx.service.drainSignals("session-1").find(signal =>
          /queued_continuation_(dispatched|cleared|dispatch_failed)/.test(signal.summary))?.summary;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(notice, `missing continuation result for ${label}`);
      const result = JSON.parse(notice);
      assert.equal(result.fact, `queued_continuation_${expected}`, notice);
      assert.equal(fx.service.continuationState?.("session-1")?.queued, null);
      assert.deepEqual(actions.filter(target => target === "west"), expected === "dispatched" ? ["west"] : []);
      if (expected === "dispatched") {
        assert.match(result.priorSummary, /failed.*final step completed/i);
        assert.match(result.priorSummary, /blocked/);
      } else {
        assert.equal(result.reason, `prior_execution_${["cancelled", "unknown"].includes(outcomes.at(-1)!) ? outcomes.at(-1) : "failed"}`);
      }
    });
  });

  it("reports a rejected step in the current run context before the sequence settles", async (t) => {
    const calls: ModelResponse["toolCalls"] = [
      { id: "seq", name: "skill__sequence", arguments: {
        onError: "continue", steps: [{ id: "try", ...move }, { id: "hold", ...move }],
      } },
      { id: "next", name: "skill__queue_next", arguments: { skill: move.skill, inputs: { target: "west" } } },
    ];
    const contexts: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let invoked = 0;
    const fx = await fixture({
      stripEventSource: true,
      modelFor: () => ({
        id: "probe",
        async generate(request: ModelRequest) {
          contexts.push(request.messages.filter((message) => message.role === "user")
            .map((message) => message.content).join("\n"));
          return contexts.length === 1
            ? { ...stopResponse(), finishReason: "tool_calls", toolCalls: calls }
            : stopResponse();
        },
      }),
      wrapL4: (runtime) => ({
        ...runtime,
        start(request, signal) {
          const { adapter } = request;
          return runtime.start({ ...request, adapter: {
            ...adapter,
            async getBaseImplementation(ref) {
              const implementation = await adapter.getBaseImplementation(ref);
              if (!implementation) return null;
              return { ...implementation, async invoke(op) {
                if (++invoked === 1) return {
                  operationId: op.operationId, status: "rejected", summary: "not admitted",
                  observedAt: 1_000, evidence: [], consumedEffects: [], effectsKnown: true,
                  error: { code: "blocked", message: "destination occupied" },
                };
                await hold;
                return implementation.invoke(op);
              } };
            },
          } }, signal);
        },
      }),
    });
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    await fx.service.createSession(spec({ driver: { shortActionWaitMs: 500 } }));
    await fx.service.start("session-1");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    try {
      await port.runtime.run({ trigger: { type: "user_input", content: "start moving" } });
      assert.equal(invoked, 2);
      await port.runtime.run({ trigger: { type: "user_input", content: "check the progress" } });
      const live = contexts.at(-1)?.split("\n").find((line) => line.includes("Mutating skill__execute"));
      assert.match(live ?? "", /try.*rejected.*blocked.*destination occupied/);
    } finally {
      release();
    }
    // The terminal event starts its own notification run.
    const beforeNotification = contexts.length;
    let notice: string | undefined;
    const deadline = Date.now() + 5_000;
    while ((!notice || contexts.length === beforeNotification) && Date.now() < deadline) {
      notice ??= fx.service.drainSignals("session-1").find((signal) =>
        signal.summary.includes("queued_continuation_cleared"))?.summary;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(notice, "the dependent action should be cleared after a failed sequence");
    const cleared = JSON.parse(notice);
    assert.equal(cleared.reason, "prior_execution_failed");
    assert.match(cleared.priorSummary, /blocked.*destination occupied/);
    assert.match(cleared.note, /not dispatched.*"target":"west"/i);
    assert.equal(invoked, 2, "the cleared request must not run");
    assert.ok(contexts.length > beforeNotification, "missing terminal notification");
    assert.doesNotMatch(contexts.at(-1) ?? "", /is running\..*destination occupied.*Mutating skill__execute/);
  });

  it("coordinates active standing orders with skill__execute, skill__queue_next, replaceActive, and settles preempted L4 executions before launch", async () => {
    const skill = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(skill);
    const definition = withContentHash(gridworldBaseDefinitionFor(skill.skillId));
    const skillRef = {
      namespace: definition.namespace,
      skillId: definition.skillId,
      version: definition.version,
      contentHash: definition.contentHash,
    };

    const toolResults: Array<{ readonly toolCallId: string; readonly content: string }> = [];
    const seenUserContexts: string[] = [];
    const responses: ModelResponse[] = [
      // Run 1: try skill__execute without replaceActive + skill__queue_next while standing order is running
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "exec-busy",
            name: "skill__execute",
            arguments: { skill: skillRef, inputs: { target: "north" } },
          },
          {
            id: "queue-while-standing",
            name: "skill__queue_next",
            arguments: { skill: skillRef, inputs: { target: "south" } },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      stopResponse(),
      // Run 2: replace active standing order atomically with replaceActive: true -> cancels + runs
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "exec-replace-standing",
            name: "skill__execute",
            arguments: { skill: skillRef, inputs: { target: "east" }, replaceActive: true },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      stopResponse(),
    ];

    await fixture({
      modelFor: () =>
        ({
          id: "fake",
          async generate(request: ModelRequest): Promise<ModelResponse> {
            seenUserContexts.push(
              request.messages
                .filter((msg) => msg.role === "user")
                .map((msg) => (typeof msg.content === "string" ? msg.content : ""))
                .join("\n"),
            );
            for (const msg of request.messages) {
              if (msg.role === "tool" && typeof msg.toolCallId === "string") {
                if (!toolResults.some((entry) => entry.toolCallId === msg.toolCallId)) {
                  toolResults.push({
                    toolCallId: msg.toolCallId,
                    content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
                  });
                }
              }
            }
            return responses.shift() ?? stopResponse();
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ driver: { reflexEnabled: true, shortActionWaitMs: 1_500 } }));
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);

        const reflexStore = (
          await import("@ludensagent/composition/reflex")
        ).createReflexStore({ dataDir: fx.dataDir });
        await reflexStore.create(
          "session-1",
          {
            id: "ord-hold",
            eventType: "never_matches",
            conditions: [],
            skill: skillRef,
            inputs: { target: "east" },
            createdAt: fx.now.value,
            expiresAt: fx.now.value + 60_000,
            maxTriggers: 5,
            cooldownSeconds: 0,
            triggerCount: 0,
          },
          "agent_tool"
        );

        let activeAdapterCalls = 0;
        let maxConcurrentAdapterCalls = 0;
        let standingCancelledViaAdapter = false;
        let standingStartedResolve!: () => void;
        const standingStarted = new Promise<void>((resolve) => {
          standingStartedResolve = resolve;
        });

        const origStart = fx.stores.l4.start.bind(fx.stores.l4);
        fx.stores.l4.start = async (req) => {
          const isHeldStanding = req.executionId === `standing_${port.sessionId}_ord-hold_1`;
          const wrappedAdapter: typeof req.adapter = {
            ...req.adapter,
            async getBaseImplementation(identity) {
              const impl = await req.adapter.getBaseImplementation(identity);
              if (impl === null) return null;
              return {
                ...impl,
                async invoke(opReq) {
                  activeAdapterCalls += 1;
                  maxConcurrentAdapterCalls = Math.max(maxConcurrentAdapterCalls, activeAdapterCalls);
                  try {
                    if (isHeldStanding) {
                      standingStartedResolve();
                      return await new Promise((resolve) => {
                        const onAbort = () => {
                          standingCancelledViaAdapter = true;
                          // Simulate brief adapter teardown before returning cancelled.
                          setTimeout(() => {
                            resolve({
                              operationId: opReq.operationId,
                              status: "cancelled",
                              summary: "standing order cancelled",
                              observedAt: fx.now.value,
                              evidence: [],
                              consumedEffects: [],
                              effectsKnown: true,
                            });
                          }, 25);
                        };
                        if (opReq.signal?.aborted) {
                          onAbort();
                        } else {
                          opReq.signal?.addEventListener("abort", onAbort, { once: true });
                        }
                      });
                    }
                    return await impl.invoke(opReq);
                  } finally {
                    activeAdapterCalls -= 1;
                  }
                },
              };
            },
          };
          return origStart({ ...req, adapter: wrappedAdapter });
        };

        const executor = fx.service.standingOrderExecutor("session-1");
        assert.ok(executor);
        const startRes = await executor({
          orderId: "ord-hold",
          triggerIndex: 1,
          skill: skillRef,
          inputs: { target: "east" },
        });
        assert.equal(startRes.ok, true);
        assert.equal(startRes.status, "running");
        await standingStarted;

        // Run 1 while standing order holds the single-actor slot: observe in-flight signal, busy guard, and queue_next staging.
        const run1 = await port.runtime.run({
          trigger: { type: "user_input", content: "try busy and queue while standing reflex runs" },
        });
        assert.equal(run1.status, "completed");
        assert.match(
          seenUserContexts[0] ?? "",
          /Standing reflex execution standing_.*replaceActive: true/i,
          "runtime observation must surface the running standing reflex",
        );

        // Run 2 replaces the standing order atomically with replaceActive: true.
        const run2 = await port.runtime.run({
          trigger: { type: "user_input", content: "replace running standing reflex" },
        });
        assert.equal(run2.status, "completed");

        const busyResult = toolResults.find((entry) => entry.toolCallId === "exec-busy");
        assert.ok(busyResult, "expected exec-busy tool result");
        assert.match(busyResult.content, /standing reflex standing_/i);
        assert.match(busyResult.content, /replaceActive: true/);

        const queueResult = toolResults.find((entry) => entry.toolCallId === "queue-while-standing");
        assert.ok(queueResult, "expected queue-while-standing tool result");
        assert.match(queueResult.content, /staged|queued/i);

        const replaceResult = toolResults.find((entry) => entry.toolCallId === "exec-replace-standing");
        assert.ok(replaceResult, "expected exec-replace-standing tool result");
        assert.equal(standingCancelledViaAdapter, true, "replaceActive must cancel the running standing order");
        assert.match(replaceResult.content, /Replaced prior execution standing_.*\(cancelled\)/);
        assert.match(replaceResult.content, /completed|running/i);
        assert.equal(
          maxConcurrentAdapterCalls,
          1,
          "replacement must never overlap the standing order on the adapter",
        );

        // Part 2: standing_order with interruptActive: true waits for cancelled L4 execution to settle before launching.
        const orderTimeline: string[] = [];
        await reflexStore.create(
          "session-1",
          {
            id: "ord-preempt-settle",
            eventType: "entity_entered",
            conditions: [],
            skill: skillRef,
            inputs: { target: "north" },
            interruptActive: true,
            createdAt: fx.now.value,
            expiresAt: fx.now.value + 60_000,
            maxTriggers: 5,
            cooldownSeconds: 0,
            triggerCount: 0,
          },
          "agent_tool"
        );

        const origCancel = fx.stores.l4.cancel.bind(fx.stores.l4);
        const origGetStatus = fx.stores.l4.getStatus.bind(fx.stores.l4);
        const origSubscribe = fx.stores.l4.subscribe.bind(fx.stores.l4);
        const subscribers = new Set<(event: { executionId: string; status: string }) => void>();
        fx.stores.l4.subscribe = (listener) => {
          subscribers.add(listener as (event: { executionId: string; status: string }) => void);
          const unsub = origSubscribe(listener);
          return () => {
            subscribers.delete(listener as (event: { executionId: string; status: string }) => void);
            unsub();
          };
        };

        let syntheticRunning = true;
        fx.stores.l4.getStatus = async (executionId) => {
          if (executionId === "exec-slow-p6") {
            return {
              executionId,
              status: syntheticRunning ? "running" : "cancelled",
              summary: "slow p6",
              updatedAt: fx.now.value,
              resultRefs: [],
              completeness: "complete",
            };
          }
          return origGetStatus(executionId);
        };
        fx.stores.l4.cancel = async (executionId, req) => {
          if (executionId === "exec-slow-p6") {
            orderTimeline.push("cancel_requested");
            setTimeout(() => {
              syntheticRunning = false;
              orderTimeline.push("p6_settled_cancelled");
              for (const listener of subscribers) {
                listener({ executionId, status: "cancelled" });
              }
            }, 40);
            return { kind: "requested", executionId };
          }
          return origCancel(executionId, req);
        };
        const prevStart = fx.stores.l4.start.bind(fx.stores.l4);
        fx.stores.l4.start = async (req) => {
          if (req.executionId.includes("ord-preempt-settle")) {
            orderTimeline.push("standing_started");
          }
          return prevStart(req);
        };
        const origSessionStatus = port.runtime.getSessionStatus.bind(port.runtime);
        port.runtime.getSessionStatus = async (sessionId) => {
          const base = await origSessionStatus(sessionId);
          return syntheticRunning
            ? { ...base, runningExecutionIds: ["exec-slow-p6"] }
            : base;
        };

        // Trigger entity_entered via a move_step tool call (gridworld emits entity_entered when moving east).
        responses.push(
          {
            finishReason: "tool_calls",
            toolCalls: [
              {
                id: "trigger-preempt-settle",
                name: "skill__execute",
                arguments: { skill: skillRef, inputs: { target: "east" }, replaceActive: true },
              },
            ],
            metadata: { providerId: "fake", model: "fast-model" },
          },
          stopResponse(),
        );
        // Temporarily clear syntheticRunning for the P6 trigger move, then arm it once the trigger fires.
        syntheticRunning = false;
        const origPublish = port.runtime.run.bind(port.runtime);
        // Trigger directly by letting gridworld's entity_entered fire during the move while arming syntheticRunning on move start.
        const prevStart2 = fx.stores.l4.start.bind(fx.stores.l4);
        fx.stores.l4.start = async (req) => {
          if (!req.executionId.includes("ord-preempt-settle")) {
            syntheticRunning = true;
          }
          return prevStart2(req);
        };
        await origPublish({ trigger: { type: "user_input", content: "trigger preempt settle" } });

        const deadline = Date.now() + 3_000;
        while (!orderTimeline.includes("standing_started") && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.deepEqual(
          orderTimeline,
          ["cancel_requested", "p6_settled_cancelled", "standing_started"],
          "standing order must wait for cancelled L4 execution to settle before launching",
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("reports invalid phases for restore and close is idempotent", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        assert.equal((await fx.service.restore("session-1")).phase, "created");
        await fx.service.close();
        await fx.service.close();
        assert.equal((await fx.service.get("session-1"))?.phase, "created");
        assert.deepEqual(
          (await fx.service.list()).map((entry) => entry.sessionKey),
          ["session-1"]
        );
        assert.equal(await fx.service.get("missing"), null);
        assert.equal(await fx.service.spec("missing"), null);
        assert.equal(await fx.service.driverPort("missing"), null);
        assert.equal(await fx.service.driverPort("missing"), null);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("records LLM traces only when the debug switch is enabled", async () => {
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ debug: { llmTrace: true } }));
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const run = await port.runtime.run({
          trigger: { type: "user_input", content: "Inspect the surroundings." },
        });
        assert.equal(run.status, "completed");
        const traceRoot = join(
          fx.dataDir,
          "sessions",
          "session-1",
          "llm-traces"
        );
        const calls = await readdir(traceRoot);
        assert.ok(calls.length > 0);
        const files = await readdir(join(traceRoot, calls[0]!));
        assert.deepEqual(files.sort(), [
          "input.json",
          "meta.json",
          "output.json",
        ]);
      } finally {
        await fx.cleanup();
      }
    });
    await fixture().then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        await port.runtime.run({
          trigger: { type: "user_input", content: "Inspect the surroundings." },
        });
        assert.equal(
          existsSync(
            join(fx.dataDir, "sessions", "session-1", "llm-traces")
          ),
          false
        );
      } finally {
        await fx.cleanup();
      }
    });
  });
  it("reconciles a workspace budget with scoped container observations and keeps snapshots available during storage failures", async (t) => {
    const needs: string[] = [];
    const systemPrompts = new Set<string>();
    const fx = await fixture({
      worldLedgerFileFor: () => undefined,
      async hostFactory({ module, host }) {
        const adapter = await module.createHost(host as AdapterHostInput);
        const read = adapter.readEnvironmentIdentity.bind(adapter);
        t.mock.method(adapter, "readEnvironmentIdentity", async () => ({
          ...await read(),
          stateSnapshot: { selfSubject: { kind: "object", id: "avatar" }, fields: { inventory: "pack" } },
        }));
        return adapter;
      },
      modelFor: () => ({
        id: "fake",
        async generate(request) {
          systemPrompts.add(JSON.stringify(request.messages.filter((m) => m.role === "system").map((m) => m.content)));
          const tail = request.messages.filter((m) => m.role === "user").at(-1)?.content;
          needs.push(typeof tail === "string" ? tail.split("\n").find((line) => line.includes("Declared needs (")) ?? "" : "");
          return stopResponse();
        },
      }),
    });
    try {
      const provider = fx.stores.openWorldProvider("world-1", {
        sessionKey: "session-1",
        trustedSourceIds: ["gridworld"],
        clock: () => fx.now.value,
        freshnessPolicy: { rules: [{ property: { namespace: "fixture", name: "contents" }, maxAgeMs: 3_000 }] },
      });
      await createAndStart(fx);
      const port = await fx.service.driverPort("session-1");
      assert.ok(port);
      const store = createWorkingContextStore({ persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
      }) });
      const ws = await store.create({ sessionId: port.sessionId, needs: [{ resource: "coil", quantity: 11 }] });
      const world = { worldId: "world-1", generation: "gen-1", adapterId: "gridworld" };
      const locationRef = { providerId: "gridworld", resourceType: "location", resourceId: "depot" };
      const subject = { kind: "object", worldId: world.worldId, objectId: "depot", locationRef } as const;
      const base = {
        kind: "assertion", world, subject, property: { namespace: "fixture", name: "contents" },
        origin: "observed", observedAt: fx.now.value, recordedAt: fx.now.value,
        source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: fx.now.value }, evidenceRefs: [],
      } satisfies Omit<WorldAssertionObservation, "observationId" | "value">;
      const entries = [
        { id: "map", subject, value: { items: { coil: 2 } } },
        { id: "list", subject: { ...subject, objectId: "second" }, value: { holdings: [{ item: "coil", amount: 1 }] } },
        { id: "raw-list", subject: { ...subject, objectId: "third" }, value: [{ id: "coil", quantity: 3 }] },
        { id: "invalid", subject: { ...subject, objectId: "fourth" }, value: { items: [{ name: "coil", count: -1 }] } },
        { id: "invalid-list", subject: { ...subject, objectId: "unknown" }, value: [{ id: "coil" }] },
        { id: "no-location", subject: { kind: "object", worldId: world.worldId, objectId: "unlocated" }, value: { items: { coil: 100 } } },
        { id: "entity", subject: { kind: "entity", worldId: world.worldId, entityId: "other", locationRef }, value: { items: { coil: 100 } } },
        { id: "avatar", subject: { ...subject, objectId: "avatar" }, value: { items: { coil: 100 } } },
        { id: "bare-contents", subject: { ...subject, objectId: "crate" }, value: { coil: 1 } },
      ] as const;
      const result = await provider.ingest({ world, observations: [
        ...entries.map(({ id, subject, value }) => ({
          ...base, subject, observationId: id, value: { type: "json" as const, schemaId: "collection", value },
        })),
        { ...base, observationId: "unrecognized", subject: { ...subject, objectId: "marker" },
          property: { namespace: "fixture", name: "measurement" }, value: { type: "json", schemaId: "totals", value: { coil: 100 } } },
        { ...base, observationId: "bare-map", subject: { ...subject, objectId: "fifth" },
          property: { namespace: "fixture", name: "stock" }, value: { type: "json", schemaId: "totals", value: { coil: 1 } } },
        { ...base, observationId: "temperature", property: { namespace: "fixture", name: "temperature" },
          value: { type: "number", value: 40 } },
        { ...base, observationId: "carried", subject: { ...subject, objectId: "avatar" },
          property: { namespace: "fixture", name: "pack" }, value: { type: "string", value: "coil x3 [s1]" } },
      ] }, { scope: { type: "agent", agentId: "session-1" } });
      assert.ok(result.results.every((row) => row.status === "accepted"));
      const run = () => port.runtime.run({ trigger: { type: "user_input", content: "Read the current budget." } });
      await fx.service.recordRunFinished("session-1");
      await run();
      await run();
      assert.match(needs.at(-1) ?? "", /coil 3 carried \+ 8 stored \/ 11 \[covered with storage\]/);
      fx.now.value += 6_000;
      await fx.service.recordRunFinished("session-1");
      await run();
      assert.match(needs.at(-1) ?? "", /1 stored \+ 7 remembered \(unverified\)/, "only aged holdings become estimates");

      const read = provider.getCurrent.bind(provider);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let timedOut!: () => void;
      const deadline = new Promise<void>(resolve => { timedOut = resolve; });
      const failing = t.mock.method(provider, "getCurrent", async (...args: Parameters<typeof read>) => {
        if (args[0].subjectKind !== "object") return read(...args);
        args[1].signal?.addEventListener("abort", timedOut, { once: true });
        await gate;
        throw new Error("storage unavailable");
      });
      fx.now.value += 10_000;
      try {
        await run();
        assert.match(needs.at(-1) ?? "", /1 stored \+ 7 remembered \(unverified\)/, "a pending refresh permits the model call to finish");
        await deadline;
        await run();
        assert.match(needs.at(-1) ?? "", /coil 3\/11 \[short 8\]/, "an expired read cannot contribute quantities");
      } finally {
        release();
      }
      await run();
      assert.match(needs.at(-1) ?? "", /coil 3\/11 \[short 8\]/);
      failing.mock.restore();
      fx.now.value += 10_000;
      await fx.service.recordRunFinished("session-1");
      await run();
      assert.match(needs.at(-1) ?? "", /1 stored \+ 7 remembered \(unverified\)/, "both provenances recover after the timeout");
      for (const nextCursor of [undefined, "more"]) {
        const partial = t.mock.method(provider, "getCurrent", async (...args: Parameters<typeof read>) => {
          if (args[0].subjectKind !== "object") return read(...args);
          const page = await read({ ...args[0], cursor: undefined }, args[1]);
          return { ...page, diagnostics: { ...page.diagnostics, completeness: "partial", truncated: true, nextCursor } };
        });
        fx.now.value += 6_000;
        await fx.service.recordRunFinished("session-1");
        await run();
        assert.match(needs.at(-1) ?? "", /coil 3\/11 \[short 8\]/, `partial storage totals, cursor ${nextCursor}`);
        partial.mock.restore();
      }
      t.mock.method(provider, "getCurrent", async (...args: Parameters<typeof read>) => {
        if (args[0].subjectKind !== "object") return read(...args);
        const page = await read({ ...args[0], cursor: undefined }, args[1]);
        const isDepot = (item: typeof page.items[number]) => item.subject.kind === "object" && item.subject.objectId === "depot";
        return args[0].cursor === "rest"
          ? { ...page, items: page.items.filter((item) => !isDepot(item)) }
          : { ...page, items: page.items.filter(isDepot), nextCursor: "rest",
              diagnostics: { ...page.diagnostics, completeness: "partial", truncated: true } };
      });
      fx.now.value += 6_000;
      await fx.service.recordRunFinished("session-1");
      await run();
      assert.match(needs.at(-1) ?? "", /1 stored \+ 7 remembered \(unverified\)/, "complete pages contribute each container once");
      assert.equal(systemPrompts.size, 1, "changing holdings only affects the runtime context");
      assert.equal((await store.getActive(port.sessionId))?.revision, ws.revision, "reading holdings leaves the workspace intact");
    } finally {
      await fx.cleanup();
    }
  });

  it("marks world facts observed before a pause as stale after resume", async () => {
    const modelState = { calls: 0 };
    await fixture({
      modelFor: () => alternatingWorldStatusModel(modelState),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.service.start("session-1");
        const observedAt = fx.now.value;
        await ingestOfflineProbe(fx, observedAt);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        await port.runtime.run({
          trigger: { type: "user_input", content: "observe" },
        });
        // A one-millisecond pause still starts the offline interval after the
        // observation, which is what the freshness check uses. Keep the clock
        // close so the core Session lease TTL is not exceeded.
        fx.now.value += 1;
        await fx.service.pause("session-1");
        fx.now.value += 1;
        await fx.service.resume("session-1");
        const resumed = await fx.service.driverPort("session-1");
        assert.ok(resumed);
        await resumed.runtime.run({
          trigger: { type: "user_input", content: "observe again" },
        });

        const facts = await worldStatusFacts(fx);
        assert.equal(facts.length, 2, "world__status ran before and after");
        const beforeGap = offlineProbeFact(facts[0] ?? []);
        const afterGap = offlineProbeFact(facts[1] ?? []);
        assert.ok(beforeGap, "the ingested fact is projected");
        assert.equal(beforeGap!.status, "known");
        assert.notEqual(beforeGap!.freshness, "unknown");
        assert.ok(afterGap, "the ingested fact survives the gap");
        assert.equal(afterGap!.status, "stale");
        assert.equal(afterGap!.freshness, "unknown");
        assert.equal(afterGap!.observedAt, observedAt);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("ignores an open offline interval when projecting world facts", async () => {
    const modelState = { calls: 0 };
    await fixture({
      modelFor: () => alternatingWorldStatusModel(modelState),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.service.start("session-1");
        const observedAt = fx.now.value;
        await ingestOfflineProbe(fx, observedAt);
        const record = await fx.service.get("session-1");
        assert.ok(record);
        await fx.states.save({
          ...record,
          offlineIntervals: [{ from: observedAt + 1 }],
        });
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        await port.runtime.run({
          trigger: { type: "user_input", content: "observe" },
        });
        const [facts] = await worldStatusFacts(fx);
        const fact = offlineProbeFact(facts ?? []);
        assert.ok(fact);
        assert.equal(
          fact!.status,
          "known",
          "an open interval is the present, not a completed gap"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("marks facts observed before a process restart as stale after restore", async () => {
    const modelState = { calls: 0 };
    await fixture({
      modelFor: () => alternatingWorldStatusModel(modelState),
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec());
        await fx.service.start("session-1");
        const observedAt = fx.now.value;
        await ingestOfflineProbe(fx, observedAt);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        await port.runtime.run({
          trigger: { type: "user_input", content: "observe" },
        });
        // The Driver records the end of a Run as an observation point. A
        // restart gap that starts there must be later than the fact observed
        // during the Run.
        fx.now.value += 1;
        await fx.service.recordRunFinished("session-1");
        assert.equal(
          (await fx.service.get("session-1"))?.lastObservedAt,
          fx.now.value
        );
        fx.now.value += 1;
        await fx.service.close();
        const restored = fx.newService();
        fx.service = restored;
        await restored.restore("session-1");
        const nextPort = await restored.driverPort("session-1");
        assert.ok(nextPort);
        await nextPort.runtime.run({
          trigger: { type: "user_input", content: "observe again" },
        });

        const facts = await worldStatusFacts(fx);
        assert.equal(facts.length, 2);
        const before = offlineProbeFact(facts[0] ?? []);
        const after = offlineProbeFact(facts[1] ?? []);
        assert.ok(before);
        assert.ok(after);
        assert.equal(before!.status, "known");
        assert.equal(after!.status, "stale");
        assert.equal(after!.freshness, "unknown");
      } finally {
        await fx.service.close();
        await fx.cleanup();
      }
    });
  });

  it("returns a short execution terminal state inside the driver window", async () => {
    const skill = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(skill);
    const definition = withContentHash(
      gridworldBaseDefinitionFor(skill.skillId)
    );
    const skillRef = {
      namespace: definition.namespace,
      skillId: definition.skillId,
      version: definition.version,
      contentHash: definition.contentHash,
    };
    const responses: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "move-short",
            name: "skill__execute",
            arguments: { skill: skillRef, inputs: { target: "east" } },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    await fixture({
      modelFor: () =>
        ({
          id: "scripted",
          async generate(): Promise<ModelResponse> {
            return (
              responses.shift() ?? {
                finishReason: "stop",
                content: "done",
                metadata: { providerId: "fake", model: "fast-model" },
              }
            );
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({ driver: { shortActionWaitMs: 1_500 } })
        );
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        await port.runtime.run({
          trigger: { type: "user_input", content: "move east" },
        });
        const record = await fx.service.get("session-1");
        assert.ok(record?.coreSessionId);
        const entries = await fx.stores.sessionStorage.read((stores) =>
          stores.transcript.read(record.coreSessionId!)
        );
        const toolMessage = entries.find(
          (entry) =>
            entry.message.role === "tool" &&
            entry.message.toolCallId === "move-short"
        );
        assert.ok(toolMessage);
        const metadata = toolMessage.message.metadata as
          | Record<string, unknown>
          | undefined;
        assert.equal(
          metadata?.toolResultStatus,
          "completed",
          "the short execution completed inside the window"
        );
        assert.equal(
          typeof metadata?.externalExecutionId,
          "string"
        );
        const executionId = metadata?.externalExecutionId as string;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const journal = await fx.stores.journal.get(executionId);
          if (journal?.notifications[0]?.stage === "settled") {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        const journal = await fx.stores.journal.get(executionId);
        assert.equal(journal?.lastKnown?.status, "completed");
        assert.equal(
          journal?.notifications[0]?.stage,
          "settled",
          "the returned terminal fact is not delivered twice"
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("interrupts an active Run when stopping so the Session reaches stopped", async () => {
    let modelStarted: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    let aborted = false;
    await fixture({
      modelFor: () =>
        ({
          id: "blocking-abortable",
          generate(_request: unknown, signal?: AbortSignal): Promise<ModelResponse> {
            modelStarted();
            return new Promise<ModelResponse>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(signal.reason ?? new Error("aborted"));
                },
                { once: true }
              );
            });
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const runPromise = port.runtime.run({
          trigger: { type: "user_input", content: "think until interrupted" },
        });
        await startedPromise;
        const stopped = await fx.service.stop("session-1");
        assert.equal(stopped.phase, "stopped");
        assert.equal(aborted, true);
        assert.equal(await fx.service.driverPort("session-1"), null);
        await runPromise.catch(() => undefined);
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("stops cleanly when an unconfirmed execution blocks closeSession", async () => {
    const skill = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(skill);
    const definition = withContentHash(
      gridworldBaseDefinitionFor(skill.skillId)
    );
    const skillRef = {
      namespace: definition.namespace,
      skillId: definition.skillId,
      version: definition.version,
      contentHash: definition.contentHash,
    };
    const responses: ModelResponse[] = [
      {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "move-unknown",
            name: "skill__execute",
            arguments: { skill: skillRef, inputs: { target: "east" } },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      },
      {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      },
    ];
    await fixture({
      hostFactory: async ({ module, host }) => {
        const inner = await module.createHost(
          host as import("@ludensagent/composition/adapter-module").AdapterHostInput
        );
        const origOpenLease = inner.openLease.bind(inner);
        const wrapOpenLease = (
          binding: Parameters<typeof inner.openLease>[0]
        ): ReturnType<typeof inner.openLease> => {
          const lease = origOpenLease(binding);
          return {
            ...lease,
            skillAdapterPort: {
              ...lease.skillAdapterPort,
              async getBaseImplementation(identity) {
                const impl =
                  await lease.skillAdapterPort.getBaseImplementation(identity);
                if (impl === null) {
                  return null;
                }
                return {
                  ...impl,
                  async invoke(request) {
                    return {
                      operationId: request.operationId,
                      status: "unknown",
                      summary: "post-state unconfirmed",
                      observedAt: 1_500,
                      evidence: [],
                      consumedEffects: [],
                      effectsKnown: false,
                    };
                  },
                };
              },
            },
          };
        };
        return new Proxy(inner, {
          get(target, prop, receiver) {
            if (prop === "openLease") {
              return wrapOpenLease;
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
      modelFor: () =>
        ({
          id: "unknown-skill-then-stop",
          async generate(): Promise<ModelResponse> {
            return (
              responses.shift() ?? {
                finishReason: "stop",
                content: "done",
                metadata: { providerId: "fake", model: "fast-model" },
              }
            );
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        await port.runtime.run({
          trigger: { type: "user_input", content: "attempt move" },
        });
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const record = await fx.service.get("session-1");
          const openRefs =
            record?.coreSessionId === undefined
              ? []
              : await fx.stores.sessionStorage.read((stores) =>
                  stores.sessions.listExecutions(record.coreSessionId!)
                );
          if (openRefs.length > 0) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const stopped = await fx.service.stop("session-1");
        assert.equal(stopped.phase, "stopped");
        assert.match(stopped.lastError ?? "", /unresolved external execution/);
        assert.equal(await fx.service.driverPort("session-1"), null);
      } finally {
        await fx.cleanup();
      }
    });

    await fixture({
      hostFactory: async ({ module, host }) => {
        const inner = await module.createHost(
          host as import("@ludensagent/composition/adapter-module").AdapterHostInput
        );
        return new Proxy(inner, {
          get(target, prop, receiver) {
            if (prop === "shutdown") {
              return async () => {
                await inner.shutdown();
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
      modelFor: () =>
        ({
          id: "slow-uninterruptible-clock",
          generate: () =>
            new Promise<ModelResponse>((resolve) =>
              setTimeout(() => resolve(stopResponse()), 120)
            ),
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await createAndStart(fx);
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        let releaseInterrupt: () => void = () => undefined;
        const hungInterrupt = new Promise<void>((resolve) => {
          releaseInterrupt = resolve;
        });
        const origInterrupt = port.runtime.interruptRun.bind(port.runtime);
        port.runtime.interruptRun = async (sessionId, runId, reason) => {
          fx.now.value += 1_000;
          await hungInterrupt;
          return origInterrupt(sessionId, runId, reason);
        };
        const run = port.runtime
          .run({ trigger: { type: "user_input", content: "hang cleanup" } })
          .catch(() => undefined);
        await waitForActiveRun(fx);
        await expectServiceCode(
          () => fx.service.stop("session-1"),
          "run_active"
        );
        const failed = await fx.service.get("session-1");
        assert.equal(failed?.phase, "failed");
        assert.equal(await fx.service.driverPort("session-1"), null);
        releaseInterrupt();
        await run;
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("deduplicates unchanged world assertions including -0 and attributes reversals to recent skill completions", async () => {
    let emitBatch:
      | ((batch: Parameters<NonNullable<GameAdapterHost["subscribeObservations"]>>[0] extends (b: infer B) => void ? B : never) => void)
      | undefined;
    type Batch = Parameters<NonNullable<GameAdapterHost["subscribeObservations"]>>[0] extends (b: infer B) => void ? B : never;
    let firstBatch: Batch | undefined;

    const { namespace, skillId, version, contentHash } = withContentHash(
      gridworldBaseDefinitionFor("grid.move_step")
    );
    const skill = { namespace, skillId, version, contentHash };
    const responses: ModelResponse[] = [{
      finishReason: "tool_calls",
      toolCalls: [{ id: "probe-move", name: "skill__execute", arguments: { skill, inputs: { target: "east" } } }],
      metadata: { providerId: "fake", model: "fast-model" },
    }];
    await fixture({
      modelFor: () => ({ id: "scripted", async generate() { return responses.shift() ?? stopResponse(); } }) as ModelProvider,
      hostFactory: async ({ module, host }) => {
        const inner = await module.createHost(
          host as import("@ludensagent/composition/adapter-module").AdapterHostInput
        );
        return new Proxy(inner, {
          get(target, prop, receiver) {
            if (prop === "subscribeObservations" && typeof inner.subscribeObservations === "function") {
              return (listener: (batch: Batch) => void) => {
                emitBatch = listener;
                return inner.subscribeObservations!((batch: Batch) => {
                  if (firstBatch === undefined && batch.observations.some((o) => o.kind === "assertion")) {
                    firstBatch = structuredClone(batch);
                  }
                  listener(batch);
                });
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(spec({ driver: { shortActionWaitMs: 1_500, skillDerivationEnabled: true } }));
        await fx.service.start("session-1");
        assert.ok(emitBatch !== undefined, "expected subscribeObservations listener");
        assert.ok(firstBatch !== undefined, "expected initial gridworld observation batch");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        const baseAssertion = firstBatch.observations.find(
          (o): o is Extract<Batch["observations"][number], { kind: "assertion" }> =>
            o.kind === "assertion"
        );
        assert.ok(baseAssertion !== undefined);
        const loPath = join(fx.dataDir, "sessions", "session-1", "learning-opportunities.json");
        const baseSeq =
          typeof baseAssertion.sourceSequence === "number"
            ? baseAssertion.sourceSequence
            : 100;
        const makeAssertion = (
          seqOffset: number,
          property: { readonly namespace: string; readonly name: string },
          value:
            | { readonly type: "json"; readonly schemaId: string; readonly value: unknown }
            | { readonly type: "number"; readonly value: number }
        ) => {
          const id = `obs-dedupe-${seqOffset}`;
          return {
            ...baseAssertion,
            observationId: id,
            idempotencyKey: id,
            sourceSequence: baseSeq + seqOffset,
            observedAt: fx.now.value + seqOffset * 10,
            subject: keySubject,
            property,
            value,
          };
        };

        // 1) Initial custom assertion with structurally fresh object + a -0 assertion.
        const keySubject = {
          kind: "entity" as const,
          entityId: "dedupe-probe",
          worldId: firstBatch.world.worldId,
        };
        const keyProp = { namespace: "probe", name: "pos" };
        const negZeroProp = { namespace: "probe", name: "negzero" };
        await ingestAndWait(port.observer, emitBatch, {
          ...firstBatch,
          observations: [
            makeAssertion(1, keyProp, {
              type: "json",
              schemaId: "probe.pos",
              value: { x: 1, y: 2 },
            }),
            makeAssertion(2, negZeroProp, { type: "number", value: -0 }),
          ],
        });

        // 2) Repeat with structurally identical fresh object (reversed key order) and same -0:
        // must NOT throw on -0 and must NOT record a world_ingest transition in effect-reverted.
        await ingestAndWait(port.observer, emitBatch, {
          ...firstBatch,
          observations: [
            makeAssertion(3, keyProp, {
              type: "json",
              schemaId: "probe.pos",
              value: { y: 2, x: 1 },
            }),
            makeAssertion(4, negZeroProp, { type: "number", value: -0 }),
          ],
        });
        await fx.service.flushLearning!("session-1");

        const beforeChange = existsSync(loPath)
          ? (JSON.parse(await readFile(loPath, "utf8")) as {
              detectors?: {
                "effect-reverted"?: {
                  entries?: readonly { readonly key: string; readonly values: readonly { readonly value: unknown }[] }[];
                };
              };
            })
          : null;
        const probeBefore = (
          beforeChange?.detectors?.["effect-reverted"]?.entries ?? []
        ).filter((entry) => entry.key.includes("dedupe-probe"));
        assert.deepEqual(
          probeBefore,
          [],
          "unchanged structurally equal assertions must not emit world_ingest facts"
        );

        // 3) Emit an actually changed value: MUST emit world_ingest with previousValue -> value.
        await ingestAndWait(port.observer, emitBatch, {
          ...firstBatch,
          observations: [
            makeAssertion(5, keyProp, {
              type: "json",
              schemaId: "probe.pos",
              value: { x: 3, y: 4 },
            }),
          ],
        });
        await fx.service.flushLearning!("session-1");

        const afterChange = JSON.parse(await readFile(loPath, "utf8")) as {
          detectors?: {
            "effect-reverted"?: {
              entries?: readonly { readonly key: string; readonly values: readonly { readonly value: unknown }[] }[];
            };
          };
        };
        const entries = afterChange.detectors?.["effect-reverted"]?.entries ?? [];
        const probeEntry = entries.find(
          (entry) => entry.key.includes("dedupe-probe") && entry.key.includes("pos")
        );
        assert.ok(probeEntry !== undefined, "changed assertion must record world_ingest transition");
        assert.deepEqual(
          probeEntry.values.map((v) => v.value),
          [
            { type: "json", schemaId: "probe.pos", value: { x: 1, y: 2 } },
            { type: "json", schemaId: "probe.pos", value: { x: 3, y: 4 } },
          ]
        );
        await port.runtime.run({ trigger: { type: "user_input", content: "move east" } });
        const completion = port.observer.history().find(event => event.kind === "execution:completed");
        assert.ok(completion);
        const { executionId } = completion.payload as { executionId: string };
        const attributable = ["state", "inventory.count", "alive", "self.alive", "target_position", "inventory.hot_slot.9"];
        const ambient = [
          "summary", "nearby.summary", "status_summary", "entities.count", "nearby.entities.count",
          "time_of_day", "world.time_of_day",
          ...[
            "velocity", "position", "eye_position", "yaw", "pitch", "on_ground", "held_item",
            "in_water", "underwater", "in_lava", "on_fire", "is_sneaking", "is_sprinting", "air", "oxygen",
          ].flatMap(name => [name, `self.${name}`]),
          "empty_slots", "inventory.empty_slots", "slot.9", "inventory.slot.9", "inventory.slot.40",
        ];
        const completedAt = fx.now.value;
        let sequence = 5;
        // Each of the first three changes has execution evidence, including the one at 15 s.
        // The change at 15,001 ms cannot supply evidence for the final return.
        for (const [elapsed, amount] of [[0, 0], [1, 1], [2, 0], [15_000, 1], [15_001, 0], [15_002, 1]] as const) {
          fx.now.value = completedAt + elapsed;
          await ingestAndWait(port.observer, emitBatch, {
            ...firstBatch,
            observations: [
              ...[...attributable, ...ambient].map(name =>
                makeAssertion(++sequence, { namespace: "probe", name }, { type: "number", value: amount })
              ),
              {
                ...makeAssertion(++sequence, { namespace: "probe", name: "weather" }, { type: "number", value: amount }),
                subject: { ...keySubject, entityId: "probe:world" },
              },
            ],
          });
        }
        await fx.service.flushLearning!("session-1");
        const snapshot: import("@ludensagent/composition/learning-signals").LearningHubSnapshot =
          JSON.parse(await readFile(loPath, "utf8"));
        const reverts = new Map(snapshot.opportunities
          .filter(entry => entry.kind === "effect_reverted")
          .map(entry => [entry.facts.property, entry]));
        for (const name of attributable) {
          const reverted = reverts.get(JSON.stringify({ name, namespace: "probe" }));
          assert.ok(reverted, name);
          assert.equal(reverted.facts.reverts, 3, name);
          assert.deepEqual(reverted.relatedSkills, [skill], name);
          assert.ok(reverted.evidenceRefs.some(ref => ref.type === "execution" && ref.executionId === executionId), name);
          assert.ok(reverted.evidenceRefs.some(ref => ref.type === "world_revision"), name);
        }
        for (const name of [...ambient, "weather"]) {
          assert.equal(reverts.has(JSON.stringify({ name, namespace: "probe" })), false, name);
        }
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("immediately flushes a severe setback wakeup and upgrades the reflection run to deliberate mode", async () => {
    const move = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(move);
    const base = withContentHash(gridworldBaseDefinitionFor(move.skillId));
    const moveRef = {
      namespace: base.namespace,
      skillId: base.skillId,
      version: base.version,
      contentHash: base.contentHash,
    };
    const seenModels: { readonly model: string; readonly hasLearningOpp: boolean }[] = [];
    let callIndex = 0;
    await fixture({
      modelFor: () =>
        ({
          id: "fake",
          async generate(request): Promise<ModelResponse> {
            callIndex += 1;
            const serialized = JSON.stringify(request.messages);
            seenModels.push({
              model: request.model,
              hasLearningOpp: serialized.includes("ludens.learning.opportunity"),
            });
            if (callIndex === 1) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "move-into-trap-immediate",
                    name: "skill__execute",
                    arguments: { skill: moveRef, inputs: { target: "east" } },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return {
              finishReason: "stop",
              content: "reflected on trap setback",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await seedProfile(fx);
        await fx.service.createSession(
          spec({
            connection: {
              seed: 0,
              tokenCount: 0,
              traps: [{ x: 2, y: 1 }],
            },
            driver: { skillDerivationEnabled: true },
          })
        );
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        // Opening run moves east into the trap. Never call flushLearning() manually.
        const opening = await fx.service.openingRunInput("session-1");
        assert.ok(opening !== null);
        await port.runtime.run(opening);

        const deadline = Date.now() + 8_000;
        let sawDeliberateLearning = false;
        while (Date.now() < deadline) {
          await port.runtime
            .processPendingEvents(port.sessionId)
            .catch(() => undefined);
          if (
            seenModels.some(
              (entry) => entry.hasLearningOpp && entry.model === "deliberate-model"
            )
          ) {
            sawDeliberateLearning = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.equal(
          sawDeliberateLearning,
          true,
          `expected severe setback to flush immediately and run in deliberate-model; observed: ${JSON.stringify(seenModels)}`
        );
      } finally {
        await fx.cleanup();
      }
    });
  });

  it("createLearningAwareModePolicy enforces learning provenance, budgetPressure, and ticket consumption", () => {
    const cases = [
      {
        name: "matching learning eventId upgrades fast to deliberate and consumes ticket",
        initialPrefixes: ["learning:opp_1:"],
        input: {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          suggestionReason: "deliberate wakeup suggested by event",
          trigger: {
            type: "game_event" as const,
            event: "ludens.learning.opportunity",
            payload: { eventIds: ["learning:opp_1:1"] },
          },
        },
        expectedMode: "deliberate" as const,
        expectedChanged: true,
        expectedRemaining: 0,
      },
      {
        name: "non-learning eventId does not upgrade and preserves pending learning ticket",
        initialPrefixes: ["learning:opp_1:"],
        input: {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          trigger: {
            type: "game_event" as const,
            event: "player.hurt",
            payload: { eventIds: ["evt_hurt_1"] },
          },
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedRemaining: 1,
      },
      {
        name: "empty prefix set does not upgrade event suggestion without general evidence",
        initialPrefixes: [] as string[],
        input: {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          trigger: {
            type: "game_event" as const,
            event: "ludens.learning.opportunity",
            payload: { eventIds: ["learning:opp_1:2"] },
          },
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedRemaining: 0,
      },
      {
        name: "budgetPressure suppresses upgrade and consumes ticket without leaking credit",
        initialPrefixes: ["learning:opp_2:"],
        input: {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          budgetPressure: true,
          trigger: {
            type: "game_event" as const,
            event: "ludens.learning.opportunity",
            payload: { eventIds: ["learning:opp_2:1"] },
          },
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedRemaining: 0,
      },
      {
        name: "already-deliberate mode consumes matching ticket and preserves base policy decision",
        initialPrefixes: ["learning:opp_3:"],
        input: {
          currentMode: "deliberate" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          trigger: {
            type: "game_event" as const,
            event: "ludens.learning.opportunity",
            payload: { eventIds: ["learning:opp_3:1"] },
          },
        },
        expectedMode: "deliberate" as const,
        expectedChanged: false,
        expectedRemaining: 0,
      },
    ];

    for (const c of cases) {
      const prefixes = new Set(c.initialPrefixes);
      const policy = createLearningAwareModePolicy(prefixes);
      const decision = policy.evaluate(c.input);
      assert.equal(decision.mode, c.expectedMode, c.name);
      assert.equal(decision.changed, c.expectedChanged, c.name);
      assert.equal(prefixes.size, c.expectedRemaining, c.name);
    }
  });

  it("createLearningAwareModePolicy uses session failure escalation threshold of 6 and preserves overrides and escalation triggers", () => {
    assert.equal(DEFAULT_SESSION_FAILURE_ESCALATION_THRESHOLD, 6);

    const cases = [
      {
        name: "3 recent failures in fast mode stays fast under session default threshold",
        initialPrefixes: [] as string[],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          recentFailures: 3,
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "4 recent failures in fast mode stays fast under session default threshold",
        initialPrefixes: [] as string[],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          recentFailures: 4,
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "5 recent failures in fast mode stays fast under session default threshold",
        initialPrefixes: [] as string[],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          recentFailures: 5,
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "6 recent failures in fast mode escalates to deliberate",
        initialPrefixes: [] as string[],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          recentFailures: 6,
        },
        expectedMode: "deliberate" as const,
        expectedChanged: true,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "6 recent failures with budgetPressure stays fast",
        initialPrefixes: [] as string[],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          recentFailures: 6,
          budgetPressure: true,
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "explicit policyOptions.failureThreshold of 3 escalates at 3 recent failures",
        initialPrefixes: [] as string[],
        policyOptions: { failureThreshold: 3 },
        input: {
          currentMode: "fast" as const,
          recentFailures: 3,
        },
        expectedMode: "deliberate" as const,
        expectedChanged: true,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "policyOptions without failureThreshold keeps session default threshold (stays fast at 5)",
        initialPrefixes: [] as string[],
        policyOptions: { honorAgentRequest: true },
        input: {
          currentMode: "fast" as const,
          recentFailures: 5,
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "policyOptions without failureThreshold keeps session default threshold (escalates at 6)",
        initialPrefixes: [] as string[],
        policyOptions: { honorAgentRequest: true },
        input: {
          currentMode: "fast" as const,
          recentFailures: 6,
        },
        expectedMode: "deliberate" as const,
        expectedChanged: true,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "stalled progress still escalates to deliberate cleanly",
        initialPrefixes: [] as string[],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          progressStatus: "stalled" as const,
        },
        expectedMode: "deliberate" as const,
        expectedChanged: true,
        expectedSource: "policy" as const,
        expectedRemaining: 0,
      },
      {
        name: "explicit agent request still escalates to deliberate cleanly",
        initialPrefixes: [] as string[],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "agent" as const,
          suggestionReason: "agent requested deeper planning",
        },
        expectedMode: "deliberate" as const,
        expectedChanged: true,
        expectedSource: "agent_request" as const,
        expectedRemaining: 0,
      },
      {
        name: "severe learning wakeup ticket still escalates to deliberate and consumes ticket",
        initialPrefixes: ["learning:opp_severe:"],
        policyOptions: undefined,
        input: {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          suggestionReason: "severe setback learning wakeup",
          trigger: {
            type: "game_event" as const,
            event: "ludens.learning.opportunity",
            payload: { eventIds: ["learning:opp_severe:1"] },
          },
        },
        expectedMode: "deliberate" as const,
        expectedChanged: true,
        expectedSource: "event_suggestion" as const,
        expectedRemaining: 0,
      },
      {
        name: "honorEventSuggestion: false suppresses severe learning wakeup upgrade and consumes ticket",
        initialPrefixes: ["learning:opp_severe:"],
        policyOptions: { honorEventSuggestion: false },
        input: {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          suggestionReason: "severe setback learning wakeup",
          trigger: {
            type: "game_event" as const,
            event: "ludens.learning.opportunity",
            payload: { eventIds: ["learning:opp_severe:1"] },
          },
        },
        expectedMode: "fast" as const,
        expectedChanged: false,
        expectedSource: "event_suggestion" as const,
        expectedRemaining: 0,
      },
    ];

    for (const c of cases) {
      const prefixes = new Set(c.initialPrefixes);
      const policy = createLearningAwareModePolicy(prefixes, c.policyOptions);
      const decision = policy.evaluate(c.input);
      assert.equal(decision.mode, c.expectedMode, c.name);
      assert.equal(decision.changed, c.expectedChanged, c.name);
      assert.equal(decision.source, c.expectedSource, c.name);
      assert.equal(prefixes.size, c.expectedRemaining, c.name);
    }

    assert.throws(
      () => createLearningAwareModePolicy(new Set(), { failureThreshold: 0 }),
      /failureThreshold must be a positive integer/,
      "invalid failureThreshold 0 must throw rather than falling back to 6"
    );
    assert.throws(
      () =>
        createLearningAwareModePolicy(new Set(), {
          failureThreshold: null as unknown as number,
        }),
      /failureThreshold must be a positive integer/,
      "null failureThreshold must throw rather than coalescing to 6"
    );
  });

  it("createLearningAwareModePolicy consumes runtime escalations only on non-urgent completion triggers", () => {
    const cases = [
      {
        name: "game_event execution_completed escalates and consumes once",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "execution_completed",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "execution_completed trigger escalates and consumes once",
        currentMode: "fast" as const,
        trigger: {
          type: "execution_completed" as const,
          externalExecutionId: "exec_1",
          result: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "scheduled continuation_result without an agent mode escalates and consumes once",
        currentMode: "fast" as const,
        trigger: { type: "scheduled" as const, reason: "continuation_result" },
        suggestedMode: "fast" as const,
        suggestionSource: "runtime" as const,
        consumeResult: true,
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "scheduled continuation_result with an agent mode does not consume",
        currentMode: "fast" as const,
        trigger: {
          type: "scheduled" as const,
          reason: "continuation_result",
          mode: "fast" as const,
        },
        suggestedMode: "fast" as const,
        suggestionSource: "runtime" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "urgent player.hurt event does not consume",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "player.hurt",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "entity.approached event does not consume",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "entity.approached",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "entity.fuse event does not consume",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "entity.fuse",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "world.explosion event does not consume",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "world.explosion",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "game_event execution_failed consumes pending escalation when not in emergency",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "execution_failed",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "execution_failed trigger consumes pending escalation when not in emergency",
        currentMode: "fast" as const,
        trigger: {
          type: "execution_failed" as const,
          externalExecutionId: "exec_2",
          error: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "game_event execution_failed does not consume during acute emergency",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "execution_failed",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        emergencyActive: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "execution_failed trigger does not consume during acute emergency",
        currentMode: "fast" as const,
        trigger: {
          type: "execution_failed" as const,
          externalExecutionId: "exec_2_emg",
          error: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        emergencyActive: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "scheduled pre_plan does not consume",
        currentMode: "fast" as const,
        trigger: { type: "scheduled" as const, reason: "pre_plan" },
        suggestedMode: "fast" as const,
        suggestionSource: "runtime" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "scheduled reflex_result does not consume",
        currentMode: "fast" as const,
        trigger: { type: "scheduled" as const, reason: "reflex_result" },
        suggestedMode: "fast" as const,
        suggestionSource: "runtime" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "scheduled peer_chat does not consume",
        currentMode: "fast" as const,
        trigger: { type: "scheduled" as const, reason: "peer_chat" },
        suggestedMode: "fast" as const,
        suggestionSource: "runtime" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "scheduled agent_wakeup does not consume",
        currentMode: "fast" as const,
        trigger: { type: "scheduled" as const, reason: "agent_wakeup" },
        suggestedMode: "fast" as const,
        suggestionSource: "runtime" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "scheduled idle_heartbeat does not consume",
        currentMode: "fast" as const,
        trigger: { type: "scheduled" as const, reason: "idle_heartbeat" },
        suggestedMode: "fast" as const,
        suggestionSource: "runtime" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "user_input does not consume",
        currentMode: "fast" as const,
        trigger: { type: "user_input" as const, content: "hi" },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "missing trigger does not consume",
        currentMode: "fast" as const,
        trigger: undefined,
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "second-pass evaluation without a suggestion does not consume",
        currentMode: "fast" as const,
        trigger: {
          type: "execution_completed" as const,
          externalExecutionId: "exec_3",
          result: {},
        },
        suggestedMode: undefined,
        suggestionSource: undefined,
        consumeResult: true,
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "already-deliberate decision does not consume",
        currentMode: "deliberate" as const,
        trigger: {
          type: "game_event" as const,
          event: "execution_completed",
          payload: {},
        },
        suggestedMode: "deliberate" as const,
        suggestionSource: "event" as const,
        consumeResult: true,
        expectedMode: "deliberate" as const,
        expectedConsumed: 0,
      },
      {
        name: "eligible completion without a pending escalation stays fast and consumes once",
        currentMode: "fast" as const,
        trigger: {
          type: "game_event" as const,
          event: "execution_completed",
          payload: {},
        },
        suggestedMode: "fast" as const,
        suggestionSource: "event" as const,
        consumeResult: false,
        expectedMode: "fast" as const,
        expectedConsumed: 1,
      },
    ];

    for (const c of cases) {
      let consumed = 0;
      const emergencyActive = "emergencyActive" in c ? c.emergencyActive : undefined;
      const policy = createLearningAwareModePolicy(new Set(), {
        ...(emergencyActive === undefined
          ? {}
          : { isEmergencyActive: () => emergencyActive }),
        consumeEscalation: () => {
          consumed += 1;
          return c.consumeResult;
        },
      });
      const decision = policy.evaluate({
        currentMode: c.currentMode,
        trigger: c.trigger,
        suggestedMode: c.suggestedMode,
        suggestionSource: c.suggestionSource,
      });
      assert.equal(decision.mode, c.expectedMode, c.name);
      assert.equal(consumed, c.expectedConsumed, `${c.name} (consume calls)`);
    }
  });

  it("buildSessionReasoningProfiles applies 0.30 history retain defaults and honors explicit or zero watermarks", () => {
    const baseModels = {
      provider: { providerId: "fake" },
      fast: "fast-model",
      deliberate: "deliberate-model",
    } as const;

    const defaults = buildSessionReasoningProfiles(baseModels);
    assert.equal(defaults.fast.context.budget.maxInputTokens, 40_000);
    assert.equal(defaults.fast.context.maxHistoryMessages, 32);
    assert.equal(defaults.fast.context.historyRetainMessages, 10);
    assert.equal(defaults.fast.context.maxDynamicEntries, 14);
    assert.deepEqual(defaults.fast.retrievalPlan?.sources, []);
    assert.equal(defaults.deliberate.context.maxHistoryMessages, 80);
    assert.equal(defaults.deliberate.context.historyRetainMessages, 24);
    assert.ok((defaults.deliberate.retrievalPlan?.sources.length ?? 0) > 0);

    const sharedModels = {
      ...baseModels,
      fast: "shared-model",
      deliberate: "shared-model",
    };
    const sameModelDefaults = buildSessionReasoningProfiles(sharedModels);
    for (const mode of ["fast", "deliberate"] as const) {
      assert.equal(sameModelDefaults[mode].context.maxHistoryMessages, 48);
      assert.equal(sameModelDefaults[mode].context.historyRetainMessages, 16);
    }
    assert.equal(sameModelDefaults.fast.context.maxDynamicEntries, 14);
    assert.deepEqual(sameModelDefaults.fast.retrievalPlan?.sources, []);

    const derived = buildSessionReasoningProfiles({
      ...sharedModels,
      fastTemplate: {
        context: {
          mode: "fast",
          budget: { maxInputTokens: 24_000, maxOutputTokens: 2_048 },
          maxHistoryMessages: 100,
          maxDynamicEntries: 16,
          retrieval: "minimal",
        },
      },
      deliberateTemplate: {
        context: {
          mode: "deliberate",
          budget: { maxInputTokens: 64_000, maxOutputTokens: 4_000 },
          maxHistoryMessages: 160,
          historyRetainMessages: 60,
          maxDynamicEntries: 24,
          retrieval: "full",
        },
      },
    });
    assert.equal(derived.fast.context.historyRetainMessages, 30);
    assert.equal(derived.fast.context.maxHistoryMessages, 100);
    assert.equal(derived.deliberate.context.historyRetainMessages, 60);
    assert.equal(derived.deliberate.context.maxHistoryMessages, 160);

    const contextOverrides = [
      {
        label: "fast context only",
        fastTemplate: { context: derived.fast.context },
        maxHistoryMessages: 100,
        historyRetainMessages: 30,
      },
      {
        label: "deliberate context only",
        deliberateTemplate: { context: derived.deliberate.context },
        maxHistoryMessages: 160,
        historyRetainMessages: 60,
      },
    ];
    for (const {
      label,
      maxHistoryMessages,
      historyRetainMessages,
      fastTemplate,
      deliberateTemplate,
    } of contextOverrides) {
      const aligned = buildSessionReasoningProfiles({
        ...sharedModels,
        fastTemplate,
        deliberateTemplate,
      });
      for (const mode of ["fast", "deliberate"] as const) {
        assert.equal(
          aligned[mode].context.maxHistoryMessages,
          maxHistoryMessages,
          label
        );
        assert.equal(
          aligned[mode].context.historyRetainMessages,
          historyRetainMessages,
          label
        );
      }
      assert.deepEqual(
        aligned.fast.context.budget,
        fastTemplate?.context.budget ?? defaults.fast.context.budget,
        label
      );
      assert.deepEqual(
        aligned.deliberate.context.budget,
        deliberateTemplate?.context.budget ?? defaults.deliberate.context.budget,
        label
      );
    }

    const zeroHistory = buildSessionReasoningProfiles({
      ...baseModels,
      fastTemplate: {
        context: {
          mode: "fast",
          budget: { maxInputTokens: 24_000, maxOutputTokens: 2_048 },
          maxHistoryMessages: 0,
          maxDynamicEntries: 8,
          retrieval: "minimal",
        },
      },
    });
    assert.equal(zeroHistory.fast.context.maxHistoryMessages, 0);
    assert.equal(zeroHistory.fast.context.historyRetainMessages, undefined);
  });

  it("keeps passive learning in triage and indexes published skill signatures on event-wakeup Runs", async () => {
    const move = GRIDWORLD_BASE_SKILLS.find(
      (entry) => entry.skillId === "grid.move_step"
    );
    assert.ok(move);
    const base = withContentHash(gridworldBaseDefinitionFor(move.skillId));
    const moveRef = {
      namespace: base.namespace,
      skillId: base.skillId,
      version: base.version,
      contentHash: base.contentHash,
    };
    const seenCalls: {
      readonly tools: readonly string[];
      readonly serialized: string;
    }[] = [];
    const pendingGates: Array<() => void> = [];
    const triageInputs: string[] = [];
    let listedOpportunities = "";
    let callIndex = 0;
    let trialExecutionId = "";

    await fixture({
      lockedClosureValidator: true,
      hostFactory: async ({ module, host: hostInput }) => {
        const rawHost = await module.createHost(
          hostInput as import("@ludensagent/composition/adapter-module").AdapterHostInput
        );
        return new Proxy(rawHost, {
          get(target, property, receiver) {
            if (property === "openLease") {
              return (binding: Parameters<GameAdapterHost["openLease"]>[0]) => {
                const lease = target.openLease(binding);
                const port = lease.skillAdapterPort;
                return {
                  ...lease,
                  skillAdapterPort: {
                    ...port,
                    async getBaseImplementation(
                      identity: Parameters<typeof port.getBaseImplementation>[0]
                    ) {
                      const impl = await port.getBaseImplementation(identity);
                      if (impl === null) {
                        return null;
                      }
                      return {
                        ...impl,
                        async invoke(req: Parameters<typeof impl.invoke>[0]) {
                          await new Promise<void>((resolve) => {
                            pendingGates.push(resolve);
                          });
                          return impl.invoke(req);
                        },
                      };
                    },
                  },
                };
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
      modelFor: () =>
        ({
          id: "fake",
          async generate(request): Promise<ModelResponse> {
            if (request.metadata?.subagent === "learning_triage") {
              triageInputs.push(request.messages[1]?.content ?? "");
              return stopResponse();
            }
            callIndex += 1;
            for (const msg of request.messages) {
              if (msg.toolCallId === "list-opps") {
                listedOpportunities = msg.content ?? "";
              }
              if (
                msg.role === "user" &&
                typeof msg.content === "string" &&
                msg.content.includes("[Event observation]")
              ) {
                for (const match of msg.content.matchAll(/Execution (exec_[^\s]+) completed/g)) {
                  if (match[1]) {
                    trialExecutionId = match[1];
                  }
                }
              }
            }
            seenCalls.push({
              tools: (request.tools ?? []).map((t) => t.name),
              serialized: JSON.stringify(request.messages),
            });
            // Run 1 (opening): Call 1 loads learning package; Call 2 flags 4
            // passive items + starts async move_step (which immediately hands off Run 1).
            if (callIndex === 1) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "load-learning-pkg",
                    name: "system_tools__load",
                    arguments: { packageId: "learning" },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            if (callIndex === 2) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "flag-passive-1",
                    name: "learning__flag",
                    arguments: {
                      note: "Repeated eastward steps could be packaged",
                      evidenceRefs: [{ type: "world_revision", revision: "1" }],
                    },
                  },
                  {
                    id: "flag-passive-2",
                    name: "learning__flag",
                    arguments: {
                      note: "Westward return step shares same pattern",
                      evidenceRefs: [{ type: "world_revision", revision: "2" }],
                    },
                  },
                  {
                    id: "flag-passive-3",
                    name: "learning__flag",
                    arguments: {
                      note: "Direction input avoids duplicate skills",
                      evidenceRefs: [{ type: "world_revision", revision: "3" }],
                    },
                  },
                  {
                    id: "flag-passive-4",
                    name: "learning__flag",
                    arguments: {
                      note: "Fourth item fills batchMax=4 for immediate passive drain",
                      evidenceRefs: [{ type: "world_revision", revision: "4" }],
                    },
                  },
                  {
                    id: "start-async-move",
                    name: "skill__execute",
                    arguments: { skill: moveRef, inputs: { target: "east" } },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            // Run 2 (P5 execution_completed wakeup Run, NO driver.runOnce!):
            // Call 3 inspects opportunities and derives an IR candidate;
            // Call 4 validates it; Call 5 starts trial (hands off Run 2).
            if (callIndex === 3) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "list-opps",
                    name: "learning__opportunities",
                    arguments: { op: "list" },
                  },
                  {
                    id: "derive-step",
                    name: "skill__manage",
                    arguments: {
                      op: "derive",
                      payload: {
                        mutationId: "m-derive-east",
                        expectedRevision: 0,
                        changeSummary: "Derive parameterized step skill",
                        definition: {
                          kind: "derived",
                          namespace: "gridworld",
                          skillId: "grid.step_dir",
                          version: "1.0.0",
                          description: "Step once in a chosen direction.",
                          execution: {
                            type: "derived",
                            artifact: {
                              id: "grid.step_dir",
                              version: "1.0.0",
                              content: {
                                format: "ludens.skill-ir",
                                schemaVersion: 1,
                                inputSchema: {
                                  type: "object",
                                  fields: {
                                    direction: { type: "string" },
                                  },
                                },
                                root: {
                                  type: "sequence",
                                  steps: [
                                    {
                                      type: "call",
                                      callId: "s1",
                                      target: moveRef,
                                      inputs: {
                                        target: {
                                          type: "ref",
                                          source: "input",
                                          path: ["direction"],
                                        },
                                      },
                                    },
                                  ],
                                },
                                outputs: {
                                  skill: { type: "literal", value: "grid.step_dir" },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            if (callIndex === 4) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "validate-derived",
                    name: "skill__manage",
                    arguments: {
                      op: "validate",
                      payload: {
                        ref: "gridworld/grid.step_dir@1.0.0",
                        mutationId: "m-val-step-dir",
                        expectedRevision: 1,
                      },
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            if (callIndex === 5) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "trial-derived",
                    name: "skill__execute",
                    arguments: {
                      skill: "gridworld/grid.step_dir@1.0.0",
                      inputs: { direction: "west" },
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            // Run 3 (P5 trial execution_completed wakeup Run): Call 6 promotes after trial;
            // Call 7 observes active-skill-handles signature and stops.
            if (callIndex === 6) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "promote-derived",
                    name: "skill__manage",
                    arguments: {
                      op: "promote_after_trial",
                      payload: {
                        ref: "gridworld/grid.step_dir@1.0.0",
                        executionId: trialExecutionId,
                        mutationId: "m-promote-trial",
                      },
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return {
              finishReason: "stop",
              content: "promoted derived skill",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        }) as ModelProvider,
    }).then(async (fx) => {
      try {
        await fx.profiles.create({
          profileId: "alpha",
          displayName: "Alpha",
          persona: "I am careful.",
          models: {
            provider: { providerId: "fake" },
            fast: "fast-model",
            deliberate: "deliberate-model",
            fastTemplate: {
              maxModelCalls: 8,
              maxToolCalls: 16,
            } as never,
          },
          memoryScope: "per_world",
        });
        await fx.service.createSession(spec({ driver: { shortActionWaitMs: 0, skillDerivationEnabled: true } }));
        await fx.service.start("session-1");
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);

        const opening = await fx.service.openingRunInput("session-1");
        assert.ok(opening !== null);
        const run1 = await port.runtime.run(opening);
        assert.equal(run1.status, "completed");
        await fx.service.recordRunFinished("session-1", run1.runId);
        await fx.service.flushLearning!("session-1");

        const waitForGateAndRelease = async (label: string) => {
          const gateDeadline = Date.now() + 5_000;
          while (pendingGates.length === 0 && Date.now() < gateDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.ok(
            pendingGates.length > 0,
            `expected pending execution gate for ${label}; calls=${seenCalls.length}; call4=${seenCalls[3]?.serialized.slice(-1200) ?? ""}; last=${seenCalls.at(-1)?.serialized.slice(-1200) ?? ""}`
          );
          pendingGates.shift()!();
        };

        await waitForGateAndRelease("start-async-move");

        const wakeup1Deadline = Date.now() + 5_000;
        while (
          port.observer.history().filter((e) => e.kind === "wakeup_run_finished").length < 1 &&
          Date.now() < wakeup1Deadline
        ) {
          await port.runtime.processPendingEvents(port.sessionId).catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        await waitForGateAndRelease("trial-derived");

        const wakeup2Deadline = Date.now() + 5_000;
        while (
          (seenCalls.length < 7 ||
            port.observer.history().filter((e) => e.kind === "wakeup_run_finished").length < 2) &&
          Date.now() < wakeup2Deadline
        ) {
          await port.runtime.processPendingEvents(port.sessionId).catch(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        assert.equal(seenCalls.length, 7, `expected 7 calls across opening + 2 wakeup Runs; got ${seenCalls.length}`);
        assert.ok(
          seenCalls[0]!.tools.includes("learning__opportunities"),
          "learning__opportunities must be resident from Call 1"
        );
        assert.equal(
          seenCalls[0]!.tools.includes("blueprint__design"),
          false,
          "non-blueprint gridworld adapter must not expose blueprint__design"
        );
        assert.equal(
          seenCalls[0]!.tools.includes("blueprint__plan"),
          false,
          "non-blueprint gridworld adapter must not expose blueprint__plan"
        );
        assert.equal(triageInputs.length, 1);
        assert.match(triageInputs[0]!, /Repeated eastward steps could be packaged/);
        for (const gameplayCall of seenCalls.slice(2)) {
          assert.doesNotMatch(gameplayCall.serialized, /\[signal:learning:/);
        }
        assert.match(
          listedOpportunities,
          /Repeated eastward steps could be packaged/,
          "explicit learning__opportunities list must still return passive facts"
        );
        assert.match(
          seenCalls[6]!.serialized,
          /grid\.step_dir[^\n]*inputs\(direction: string\)/,
          `promote_after_trial must immediately surface the published skill signature in active-skill-handles; tail=${seenCalls[6]!.serialized.slice(-2000)}`
        );
      } finally {
        while (pendingGates.length > 0) {
          pendingGates.shift()!();
        }
        await fx.cleanup();
      }
    });
  });

  it("closes open offline and paused intervals across restart, stop, resume, and restore transitions", async (t) => {
    const cases: readonly {
      readonly name: string;
      readonly run: () => Promise<void>;
    }[] = [
      {
        name: "degraded -> stop -> start closes open offline interval and emits offline fact",
        run: async () => {
          const fx = await fixture();
          try {
            await createAndStart(fx);
            fx.now.value = 2_000;
            await fx.service.checkHealth("session-1");
            const host = fx.hosts[0] as GameAdapterHost & {
              shutdown(): Promise<void>;
            };
            await host.shutdown();
            fx.now.value = 3_000;
            const degraded = await fx.service.checkHealth("session-1");
            assert.deepEqual(degraded.offlineIntervals, [{ from: 2_000 }]);

            fx.now.value = 3_500;
            const stopped = await fx.service.stop("session-1");
            assert.equal(stopped.phase, "stopped");
            assert.deepEqual(stopped.offlineIntervals, [{ from: 2_000 }]);

            fx.now.value = 5_000;
            const restarted = await fx.service.start("session-1");
            assert.equal(restarted.phase, "running");
            assert.deepEqual(restarted.offlineIntervals, [
              { from: 2_000, to: 5_000 },
            ]);
            const signals = fx.service.drainSignals("session-1");
            assert.equal(signals.length, 1);
            assert.equal(signals[0]?.source, "session_offline");
            assert.match(signals[0]?.summary ?? "", /"fact":"session_not_observing"/);
          } finally {
            await fx.cleanup();
          }
        },
      },
      {
        name: "failed with open offline interval -> start closes it without leaving trailing open entry",
        run: async () => {
          const fx = await fixture();
          try {
            await seedProfile(fx);
            await fx.specs.create(spec(), {
              profileId: "alpha",
              memoryScope: "per_world",
              revision: 1,
            });
            await fx.states.create({
              sessionKey: "session-1",
              phase: "failed",
              profileId: "alpha",
              profileRevision: 1,
              packageId: PACKAGE_ID,
              worldKey: "world-1",
              memoryPartition: {
                kind: "world",
                profileId: "alpha",
                worldKey: "world-1",
              },
              world: {
                worldKey: "world-1",
                worldId: "world-1",
                generation: "gen-1",
              },
              createdAt: 1_000,
              updatedAt: 2_000,
              lastObservedAt: 1_800,
              pausedIntervals: [],
              offlineIntervals: [{ from: 1_800 }],
              briefDelivered: true,
            });
            fx.now.value = 4_000;
            const running = await fx.service.start("session-1");
            assert.equal(running.phase, "running");
            assert.deepEqual(running.offlineIntervals, [
              { from: 1_800, to: 4_000 },
            ]);
          } finally {
            await fx.cleanup();
          }
        },
      },
      {
        name: "paused -> stop -> start closes paused interval and leaves no open intervals",
        run: async () => {
          const fx = await fixture();
          try {
            await createAndStart(fx);
            fx.now.value = 2_000;
            const paused = await fx.service.pause("session-1");
            assert.deepEqual(paused.pausedIntervals, [{ from: 2_000 }]);

            fx.now.value = 3_500;
            const stopped = await fx.service.stop("session-1");
            assert.equal(stopped.phase, "stopped");
            assert.deepEqual(stopped.pausedIntervals, [
              { from: 2_000, to: 3_500 },
            ]);

            fx.now.value = 5_000;
            const restarted = await fx.service.start("session-1");
            assert.equal(restarted.phase, "running");
            assert.deepEqual(restarted.pausedIntervals, [
              { from: 2_000, to: 3_500 },
            ]);
            assert.equal(
              restarted.offlineIntervals.some((iv) => iv.to === undefined),
              false
            );
          } finally {
            await fx.cleanup();
          }
        },
      },
      {
        name: "degraded -> pause -> resume closes existing open offline interval instead of appending behind it",
        run: async () => {
          const fx = await fixture();
          try {
            await createAndStart(fx);
            fx.now.value = 2_000;
            await fx.service.checkHealth("session-1");
            const host = fx.hosts[0] as GameAdapterHost & {
              shutdown(): Promise<void>;
              reconnect(): void;
            };
            await host.shutdown();
            fx.now.value = 3_000;
            const degraded = await fx.service.checkHealth("session-1");
            assert.deepEqual(degraded.offlineIntervals, [{ from: 2_000 }]);

            fx.now.value = 3_500;
            await fx.service.pause("session-1");
            host.reconnect();
            fx.now.value = 5_000;
            const resumed = await fx.service.resume("session-1");
            assert.equal(resumed.phase, "running");
            assert.deepEqual(resumed.offlineIntervals, [
              { from: 2_000, to: 5_000 },
            ]);
            assert.deepEqual(resumed.pausedIntervals, [
              { from: 3_500, to: 5_000 },
            ]);
          } finally {
            await fx.cleanup();
          }
        },
      },
      {
        name: "degraded -> close -> restore closes existing open offline interval instead of appending behind it",
        run: async () => {
          const fx = await fixture();
          try {
            await createAndStart(fx);
            fx.now.value = 2_000;
            await fx.service.checkHealth("session-1");
            const host = fx.hosts[0] as GameAdapterHost & {
              shutdown(): Promise<void>;
            };
            await host.shutdown();
            fx.now.value = 3_000;
            const degraded = await fx.service.checkHealth("session-1");
            assert.deepEqual(degraded.offlineIntervals, [{ from: 2_000 }]);

            await fx.service.close();
            fx.now.value = 6_000;
            const next = fx.newService();
            fx.service = next;
            const restored = await next.restore("session-1");
            assert.equal(restored.phase, "running");
            assert.deepEqual(restored.offlineIntervals, [
              { from: 2_000, to: 6_000 },
            ]);
          } finally {
            await fx.cleanup();
          }
        },
      },
      {
        name: "non-trailing legacy open offline interval and non-monotonic clock are closed safely with to >= from",
        run: async () => {
          const fx = await fixture();
          try {
            await seedProfile(fx);
            await fx.specs.create(spec(), {
              profileId: "alpha",
              memoryScope: "per_world",
              revision: 1,
            });
            await fx.states.create({
              sessionKey: "session-1",
              phase: "stopped",
              profileId: "alpha",
              profileRevision: 1,
              packageId: PACKAGE_ID,
              worldKey: "world-1",
              memoryPartition: {
                kind: "world",
                profileId: "alpha",
                worldKey: "world-1",
              },
              world: {
                worldKey: "world-1",
                worldId: "world-1",
                generation: "gen-1",
              },
              createdAt: 1_000,
              updatedAt: 5_000,
              lastObservedAt: 5_000,
              pausedIntervals: [{ from: 6_000 }],
              offlineIntervals: [
                { from: 1_500 },
                { from: 2_000, to: 2_500 },
                { from: 6_000 },
              ],
              briefDelivered: true,
            });
            fx.now.value = 5_500;
            const running = await fx.service.start("session-1");
            assert.equal(running.phase, "running");
            assert.deepEqual(running.offlineIntervals, [
              { from: 1_500, to: 5_500 },
              { from: 2_000, to: 2_500 },
              { from: 6_000, to: 6_000 },
            ]);
            assert.deepEqual(running.pausedIntervals, [
              { from: 6_000, to: 6_000 },
            ]);
          } finally {
            await fx.cleanup();
          }
        },
      },
    ];

    for (const testCase of cases) {
      await t.test(testCase.name, testCase.run);
    }
  });

});

describe("Disposal observation", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly namespace?: string;
    readonly inputs: unknown;
    readonly actions: readonly string[];
    readonly status?: "completed" | "failed" | "cancelled";
    readonly expected: ReturnType<typeof extractDisposalObservation>;
  }> = [
    {
      name: "single item and count",
      inputs: { item: "stone", count: 3 },
      actions: ["gridworld.move.drop"],
      expected: { disposedCounts: new Map([["stone", 3]]) },
    },
    {
      name: "items array with counts",
      inputs: { items: [{ item: "stone", count: 2 }, { resource: "fiber", amount: 1 }] },
      actions: ["toss"],
      expected: { disposedCounts: new Map([["stone", 2], ["fiber", 1]]) },
    },
    {
      name: "drop-all without count",
      inputs: { item: "stone" },
      actions: ["drop_all"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "empty items array",
      inputs: { items: [] },
      actions: ["drop"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "items entry without a valid count",
      inputs: { items: [{ item: "stone" }, { item: "fiber", count: 1 }] },
      actions: ["drop"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "items entry without an item key",
      inputs: { items: [{ count: 1 }] },
      actions: ["drop"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "items entry that is not a record",
      inputs: { items: ["stone"] },
      actions: ["drop"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "count without an item key",
      inputs: { count: 2 },
      actions: ["drop"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "zero count",
      inputs: { item: "stone", count: 0 },
      actions: ["drop"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "pure-disposal sequence",
      namespace: "ludens.sequence",
      inputs: { items: [{ item: "stone", count: 1 }] },
      actions: ["drop"],
      expected: { suppressCountLosses: true },
    },
    {
      name: "mixed sequence",
      inputs: { item: "stone", count: 1 },
      actions: ["drop", "gridworld.move.step"],
      expected: {},
    },
    {
      name: "non-disposal action",
      inputs: { item: "stone", count: 1 },
      actions: ["gridworld.move.step"],
      expected: {},
    },
    {
      name: "failed disposal",
      inputs: { item: "stone", count: 1 },
      actions: ["drop"],
      status: "failed",
      expected: {},
    },
    {
      name: "cancelled disposal",
      inputs: { item: "stone", count: 1 },
      actions: ["drop"],
      status: "cancelled",
      expected: {},
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      const observation = extractDisposalObservation(
        {
          root: { namespace: testCase.namespace ?? "gridworld.move" },
          inputs: testCase.inputs,
        },
        testCase.actions,
        testCase.status ?? "completed"
      );
      assert.deepEqual(observation, testCase.expected, testCase.name);
    });
  }
});

describe("Retrospective run profile", () => {
  function requestText(request: ModelRequest): string {
    return request.messages.map((message) => message.content ?? "").join("\n");
  }

  async function startRecordingSession(
    t: { after: (fn: () => Promise<void>) => void },
    models: Parameters<ProfileStore["create"]>[0]["models"],
    requests: ModelRequest[]
  ): Promise<Fixture> {
    const fx = await fixture({
      modelFor: () => ({
        id: "probe",
        async generate(request: ModelRequest) {
          requests.push(request);
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await fx.profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "I am careful.",
      models,
      memoryScope: "per_world",
    });
    await fx.service.createSession(spec());
    await fx.service.start("session-1");
    return fx;
  }

  it("applies retrospectiveTemplate only to macro_retrospective runs", async (t) => {
    const requests: ModelRequest[] = [];
    const fx = await startRecordingSession(
      t,
      {
        provider: { providerId: "fake" },
        fast: "same-model",
        deliberate: "same-model",
        deliberateTemplate: {
          reasoning: { enabled: true, effort: "low" },
          thinkingGuidance: "DELIBERATE_GUIDANCE",
        },
        retrospectiveTemplate: {
          reasoning: { enabled: true, effort: "high" },
          thinkingGuidance: "RETRO_ONLY_GUIDANCE",
        },
      },
      requests
    );
    assert.equal(requests.length, 0, "starting does not run a turn");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);

    await port.runtime.run({
      trigger: { type: "scheduled", reason: "macro_retrospective" },
    });
    await port.runtime.run({
      trigger: { type: "user_input", content: "Continue." },
    });

    assert.equal(requests.length, 2);
    const [macro, normal] = requests;
    assert.deepEqual(macro.reasoning, { enabled: true, effort: "high" });
    assert.match(requestText(macro), /RETRO_ONLY_GUIDANCE/);
    assert.doesNotMatch(requestText(macro), /DELIBERATE_GUIDANCE/);
    assert.deepEqual(normal.reasoning, { enabled: true, effort: "low" });
    assert.match(requestText(normal), /DELIBERATE_GUIDANCE/);
    assert.doesNotMatch(requestText(normal), /RETRO_ONLY_GUIDANCE/);
  });

  it("falls back to the deliberate profile when retrospectiveTemplate is omitted", async (t) => {
    const requests: ModelRequest[] = [];
    const models = {
      provider: { providerId: "fake" },
      fast: "same-model",
      deliberate: "same-model",
      deliberateTemplate: {
        reasoning: { enabled: true, effort: "low" as const },
        thinkingGuidance: "DELIBERATE_GUIDANCE",
      },
    };
    const fx = await startRecordingSession(t, models, requests);
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);

    await port.runtime.run({
      trigger: { type: "scheduled", reason: "macro_retrospective" },
    });
    await port.runtime.run({
      trigger: { type: "user_input", content: "Continue." },
    });

    assert.equal(requests.length, 2);
    const deliberate = buildSessionReasoningProfiles(models).deliberate;
    const deliberateSystemPrompt = requests[0].messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    for (const [index, request] of requests.entries()) {
      const systemPrompt = request.messages
        .filter((message) => message.role === "system")
        .map((message) => message.content)
        .join("\n");
      assert.equal(systemPrompt, deliberateSystemPrompt, `request ${index} system prompt`);
      assert.deepEqual(request.reasoning, deliberate.reasoning, `request ${index} reasoning`);
      assert.match(requestText(request), /DELIBERATE_GUIDANCE/);
    }
    assert.deepEqual(deliberate.reasoning, { enabled: true, effort: "low" });
  });

  it("caps retrospective maxModelCalls by default unless explicitly overridden", () => {
    const models = {
      provider: { providerId: "fake" },
      fast: "same-model",
      deliberate: "same-model",
      deliberateTemplate: { maxModelCalls: 12 },
      retrospectiveTemplate: { reasoning: { enabled: true, effort: "max" as const } },
    };
    const defaultCapped = buildSessionRetrospectiveProfile(models);
    assert.equal(DEFAULT_RETROSPECTIVE_MAX_MODEL_CALLS, 8);
    assert.equal(defaultCapped?.maxModelCalls, DEFAULT_RETROSPECTIVE_MAX_MODEL_CALLS);

    const explicit = buildSessionRetrospectiveProfile({
      ...models,
      retrospectiveTemplate: {
        reasoning: { enabled: true, effort: "max" as const },
        maxModelCalls: 6,
      },
    });
    assert.equal(explicit?.maxModelCalls, 6);
  });

  it("tracks acute hazard and recovery windows and keeps emergency game events in fast mode", () => {
    const tracker = createSessionHazardTracker({
      hazardQuietMs: 20_000,
      recoverySettleMs: 5_000,
      recoveryFallbackMs: 120_000,
    });
    const baseSignal = {
      id: "sig-1",
      sessionId: "ses-1",
      gameId: "test-game",
      source: "adapter",
      category: "player" as const,
      summary: "event",
      timestamp: 1_000,
      payload: {},
    };
    assert.equal(tracker.isSafeForReview(1_000), true);

    // Minor setback triggers quiet window.
    tracker.observeSignal({ ...baseSignal, type: "player.hurt", urgency: "high" }, 1_000);
    assert.equal(tracker.isSafeForReview(10_000), false);
    assert.equal(tracker.isSafeForReview(21_000), true);

    // Severe setback blocks until recovery + settle window (or fallback ceiling).
    tracker.observeSignal({ ...baseSignal, type: "player.death", urgency: "high" }, 30_000);
    assert.equal(tracker.isSafeForReview(60_000), false, "still awaiting recovery past quiet window");
    tracker.observeSignal({ ...baseSignal, type: "player.respawned", urgency: "normal" }, 65_000);
    assert.equal(tracker.isSafeForReview(69_999), false, "within recovery settle window");
    assert.equal(tracker.isSafeForReview(70_000), true, "safe after recovery settle window");

    // Non-game learning critical signal must not trigger hazard deferral.
    tracker.observeSignal(
      { ...baseSignal, category: "learning", type: "ludens.learning.opportunity", urgency: "critical" },
      80_000
    );
    assert.equal(tracker.isSafeForReview(80_001), true);

    // Mode policy keeps acute game_event in fast mode while preserving explicit agent/runtime escalations.
    let emergency = true;
    const policy = createLearningAwareModePolicy(new Set(["learning:opp_1:"]), {
      isEmergencyActive: () => emergency,
    });
    for (const [label, input, expectedMode] of [
      [
        "emergency game_event with failure streak stays fast",
        {
          currentMode: "fast" as const,
          recentFailures: 10,
          trigger: { type: "game_event" as const, event: "player.hurt", payload: {} },
        },
        "fast",
      ],
      [
        "emergency game_event with learning deliberate ticket stays fast",
        {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "event" as const,
          trigger: {
            type: "game_event" as const,
            event: "player.death",
            payload: { eventIds: ["learning:opp_1:1"] },
          },
        },
        "fast",
      ],
      [
        "explicit agent request still escalates during emergency",
        {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "agent" as const,
          trigger: { type: "game_event" as const, event: "player.hurt", payload: {} },
        },
        "deliberate",
      ],
      [
        "scheduled macro_retrospective still escalates",
        {
          currentMode: "fast" as const,
          suggestedMode: "deliberate" as const,
          suggestionSource: "runtime" as const,
          trigger: { type: "scheduled" as const, reason: "macro_retrospective" },
        },
        "deliberate",
      ],
    ] as const) {
      assert.equal(policy.evaluate(input).mode, expectedMode, label);
    }

    // Once emergency clears, failure streak escalates normally.
    emergency = false;
    assert.equal(
      policy.evaluate({
        currentMode: "fast",
        recentFailures: 10,
        trigger: { type: "game_event", event: "execution_failed", payload: {} },
      }).mode,
      "deliberate"
    );

    // Post-setback escalation keeps acute death game_event in fast mode,
    // then escalates the next non-urgent recovery execution_completed turn once to deliberate.
    const progress = createGoalProgressTracker({ sessionKey: "setback-policy-test" });
    let acuteEmergency = true;
    const setbackPolicy = createLearningAwareModePolicy(new Set(), {
      isEmergencyActive: () => acuteEmergency,
      consumeEscalation: () => progress.consumeEscalation(),
    });
    progress.recordSetback({ space: "overworld", summary: "player died in dark cave" });
    for (const [label, input, expectedMode] of [
      [
        "acute death event stays fast without consuming setback escalation",
        {
          currentMode: "fast" as const,
          suggestedMode: "fast" as const,
          trigger: { type: "game_event" as const, event: "player.death", payload: {} },
        },
        "fast",
      ],
      [
        "post-respawn execution_completed escalates once to deliberate",
        {
          currentMode: "fast" as const,
          suggestedMode: "fast" as const,
          trigger: {
            type: "execution_completed" as const,
            externalExecutionId: "exec_respawn",
            result: {},
          },
        },
        "deliberate",
      ],
      [
        "subsequent execution_completed returns to fast after one-shot consumption",
        {
          currentMode: "fast" as const,
          suggestedMode: "fast" as const,
          trigger: {
            type: "execution_completed" as const,
            externalExecutionId: "exec_next",
            result: {},
          },
        },
        "fast",
      ],
    ] as const) {
      if (label.startsWith("post-respawn")) acuteEmergency = false;
      assert.equal(setbackPolicy.evaluate(input).mode, expectedMode, label);
    }
  });
});

describe("Stage-boundary planning escalation", () => {
  function requestText(request: ModelRequest): string {
    return request.messages.map((message) => message.content ?? "").join("\n");
  }

  it("escalates execution_completed and continuation_result once while other triggers stay fast", async (t) => {
    const requests: ModelRequest[] = [];
    const fx = await fixture({
      modelFor: () => ({
        id: "probe",
        async generate(request: ModelRequest) {
          requests.push(request);
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await fx.profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "I am careful.",
      models: {
        provider: { providerId: "fake" },
        fast: "same-model",
        deliberate: "same-model",
        fastTemplate: {
          reasoning: { enabled: true, effort: "low" },
          thinkingGuidance: "FAST_GUIDANCE",
        },
        deliberateTemplate: {
          reasoning: { enabled: true, effort: "high" },
          thinkingGuidance: "DELIBERATE_GUIDANCE",
        },
      },
      memoryScope: "per_world",
    });
    await fx.service.createSession(spec());
    const { coreSessionId: sessionId } = await fx.service.start("session-1");
    assert.ok(sessionId);
    const store = createWorkingContextStore({
      clock: () => fx.now.value,
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
      }),
    });
    const armPlanningEscalation = async (name: string): Promise<void> => {
      fx.now.value += 1_000;
      const stage = await store.create({
        sessionId,
        horizon: "stage",
        goal: `Plan ${name}`,
      });
      fx.now.value += 1_000;
      await fx.service.recordRunFinished("session-1");
      fx.now.value += 1_000;
      await store.setLifecycle({
        sessionId,
        workspaceId: stage.workspaceId,
        expectedRevision: stage.revision,
        lifecycle: "closed",
        operationId: `close-${name}`,
      });
      fx.now.value += 1_000;
      await fx.service.recordRunFinished("session-1");
    };
    await armPlanningEscalation("first");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);

    const run = async (
      trigger: Parameters<typeof port.runtime.run>[0]["trigger"],
      expectedEffort: "low" | "high",
      label: string
    ): Promise<void> => {
      requests.length = 0;
      fx.now.value += 1_000;
      await port.runtime.run({ trigger });
      assert.equal(requests.length, 1, label);
      assert.deepEqual(requests[0].reasoning, {
        enabled: true,
        effort: expectedEffort,
      }, label);
      if (expectedEffort === "high") {
        assert.match(requestText(requests[0]), /DELIBERATE_GUIDANCE/, label);
        assert.doesNotMatch(requestText(requests[0]), /FAST_GUIDANCE/, label);
      } else {
        assert.match(requestText(requests[0]), /FAST_GUIDANCE/, label);
        assert.doesNotMatch(requestText(requests[0]), /DELIBERATE_GUIDANCE/, label);
      }
    };

    await run({ type: "scheduled", reason: "pre_plan" }, "low", "pre_plan");
    await run({ type: "scheduled", reason: "reflex_result" }, "low", "reflex_result");
    await run({ type: "scheduled", reason: "peer_chat" }, "low", "peer_chat");
    await run(
      { type: "execution_completed", externalExecutionId: "exec-1", result: {} },
      "high",
      "execution_completed escalates once"
    );
    await run(
      { type: "execution_completed", externalExecutionId: "exec-2", result: {} },
      "low",
      "second execution_completed stays fast"
    );

    await armPlanningEscalation("second");
    await run(
      { type: "scheduled", reason: "continuation_result" },
      "high",
      "continuation_result escalates once"
    );
    await run(
      { type: "scheduled", reason: "continuation_result" },
      "low",
      "second continuation_result stays fast"
    );
  });
});

describe("Unified non-urgent completion escalation", () => {
  function requestText(request: ModelRequest): string {
    return request.messages.map((message) => message.content ?? "").join("\n");
  }

  it("escalates a game_event:execution_completed wakeup once, then stays fast", async (t) => {
    const requests: ModelRequest[] = [];
    const fx = await fixture({
      modelFor: () => ({
        id: "probe",
        async generate(request: ModelRequest) {
          requests.push(request);
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await fx.profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "I am careful.",
      models: {
        provider: { providerId: "fake" },
        fast: "same-model",
        deliberate: "same-model",
        fastTemplate: {
          reasoning: { enabled: true, effort: "low" },
          thinkingGuidance: "FAST_GUIDANCE",
        },
        deliberateTemplate: {
          reasoning: { enabled: true, effort: "high" },
          thinkingGuidance: "DELIBERATE_GUIDANCE",
        },
      },
      memoryScope: "per_world",
    });
    await fx.service.createSession(spec());
    const { coreSessionId: sessionId } = await fx.service.start("session-1");
    assert.ok(sessionId);
    const store = createWorkingContextStore({
      clock: () => fx.now.value,
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
      }),
    });
    // Arm exactly one pending stage-boundary planning escalation.
    fx.now.value += 1_000;
    const stage = await store.create({
      sessionId,
      horizon: "stage",
      goal: "Plan the next stage",
    });
    fx.now.value += 1_000;
    await fx.service.recordRunFinished("session-1");
    fx.now.value += 1_000;
    await store.setLifecycle({
      sessionId,
      workspaceId: stage.workspaceId,
      expectedRevision: stage.revision,
      lifecycle: "closed",
      operationId: "close-stage",
    });
    fx.now.value += 1_000;
    await fx.service.recordRunFinished("session-1");

    const port = await fx.service.driverPort("session-1");
    assert.ok(port);

    const waitForWakeupRun = (): Promise<void> =>
      new Promise((resolve, reject) => {
        let unsubscribe: () => void = () => undefined;
        const timer = setTimeout(() => {
          unsubscribe();
          reject(new Error("timed out waiting for the wakeup run to finish"));
        }, 5_000);
        unsubscribe = port.observer.subscribe((event) => {
          if (event.kind !== "wakeup_run_finished") return;
          clearTimeout(timer);
          unsubscribe();
          resolve();
        });
      });

    let signalSequence = 0;
    const wake = async (
      expectedEffort: "low" | "high",
      label: string
    ): Promise<void> => {
      requests.length = 0;
      const finished = waitForWakeupRun();
      fx.now.value += 1_000;
      signalSequence += 1;
      const published = await port.runtime.publishEvent({
        signal: {
          id: `execution-completed:${signalSequence}`,
          sessionId: port.sessionId,
          gameId: "gridworld",
          source: "gridworld-events",
          category: "world",
          type: "execution_completed",
          urgency: "high",
          handlingHint: "fast_wakeup",
          summary: "An execution completed.",
          timestamp: fx.now.value,
          payload: {},
          evidence: { source: "game_event" },
        },
      });
      assert.equal(published.wakeup?.started, true, label);
      await finished;
      const first = requests[0];
      assert.ok(first, label);
      assert.deepEqual(
        first.reasoning,
        { enabled: true, effort: expectedEffort },
        label
      );
      if (expectedEffort === "high") {
        assert.match(requestText(first), /DELIBERATE_GUIDANCE/, label);
        assert.doesNotMatch(requestText(first), /FAST_GUIDANCE/, label);
      } else {
        assert.match(requestText(first), /FAST_GUIDANCE/, label);
        assert.doesNotMatch(requestText(first), /DELIBERATE_GUIDANCE/, label);
      }
    };

    await wake("high", "game_event execution_completed escalates once");
    await wake("low", "second game_event execution_completed stays fast");
  });

  it("clears carried-over position when space changes without a co-located position update", async (t) => {
    const world = { worldId: "world-1", generation: "gen-1", adapterId: "gridworld" } as const;
    const subject = { kind: "object", objectId: "observer", worldId: world.worldId } as const;
    let listener: ((batch: WorldObservationBatch) => void) | undefined;
    const fx = await fixture({
      modelFor: () => alternatingWorldStatusModel({ calls: 0 }),
      async hostFactory({ module, host }) {
        const adapter = await module.createHost(host as AdapterHostInput);
        const read = adapter.readEnvironmentIdentity.bind(adapter);
        t.mock.method(adapter, "readEnvironmentIdentity", async () => ({
          ...await read(),
          stateSnapshot: {
            selfSubject: { kind: "object", id: subject.objectId },
            fields: { dimension: "environment.dimension", position: "position" },
          },
        }));
        adapter.subscribeObservations = emit => {
          listener = emit;
          return () => { listener = undefined; };
        };
        return adapter;
      },
    });
    t.after(() => fx.cleanup());

    await createAndStart(fx);
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    assert.ok(listener);

    const waitIngested = () => new Promise<void>((resolve) => {
      const stop = port.observer.subscribe(event => {
        if (event.kind === "observation_ingested") {
          stop();
          resolve();
        }
      });
    });

    const emitBatch = async (observations: WorldAssertionObservation[]) => {
      const done = waitIngested();
      listener!({ world, observations });
      await done;
    };

    const obsBase = (at: number) => ({
      kind: "assertion",
      world,
      subject,
      origin: "observed",
      evidenceRefs: [],
      source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: at },
      observedAt: at,
      recordedAt: at,
    }) as const;

    // 1. Overworld position (136, -20, 200).
    fx.now.value = 1_500;
    await emitBatch([
      { ...obsBase(1_500), observationId: "dim-ow", property: { namespace: "fixture", name: "environment.dimension" }, value: { type: "string", value: "overworld" } },
      { ...obsBase(1_500), observationId: "pos-ow", property: { namespace: "fixture", name: "position" }, value: { type: "string", value: "(136,-20,200)" } },
    ]);
    await port.runtime.run({ trigger: { type: "user_input", content: "record overworld" } });
    await fx.service.recordRunFinished("session-1");

    // 2. Portal transition emits new dimension "the_nether" WITHOUT a new position in the same batch.
    fx.now.value = 2_000;
    await emitBatch([
      { ...obsBase(2_000), observationId: "dim-nether", property: { namespace: "fixture", name: "environment.dimension" }, value: { type: "string", value: "the_nether" } },
    ]);
    await port.runtime.run({ trigger: { type: "user_input", content: "portal transition" } });
    await fx.service.recordRunFinished("session-1");

    // 3. Subsequent Nether position arrives cleanly.
    fx.now.value = 2_500;
    await emitBatch([
      { ...obsBase(2_500), observationId: "pos-nether", property: { namespace: "fixture", name: "position" }, value: { type: "string", value: "(14,41,11)" } },
    ]);
    await port.runtime.run({ trigger: { type: "user_input", content: "record nether" } });
    await fx.service.recordRunFinished("session-1");
    await fx.service.stop("session-1");

    const visitedPath = join(fx.dataDir, "sessions", "session-1", "visited-sectors.json");
    const ledger = JSON.parse(await readFile(visitedPath, "utf8")) as {
      visitedPositions?: Record<string, Array<[number, number, number]>>;
    };
    const netherPositions = ledger.visitedPositions?.the_nether ?? [];
    assert.ok(
      netherPositions.some(([x, y, z]) => x === 14 && y === 41 && z === 11),
      `expected Nether position (14,41,11) recorded, got ${JSON.stringify(netherPositions)}`
    );
    assert.ok(
      !netherPositions.some(([x, y, z]) => x === 136 && y === -20 && z === 200),
      `stale Overworld position (136,-20,200) must never leak into the_nether, got ${JSON.stringify(netherPositions)}`
    );
  });

  it("resubscribes observations on live resume so steady facts like dimension refresh past the offline boundary", async (t) => {
    const world = { worldId: "world-1", generation: "gen-1", adapterId: "gridworld" } as const;
    const subject = { kind: "object", objectId: "observer", worldId: world.worldId } as const;
    let subscribeCalls = 0;
    let unsubscribeCalls = 0;
    let observationSeq = 0;
    const fx = await fixture({
      modelFor: () => alternatingWorldStatusModel({ calls: 0 }),
      async hostFactory({ module, host }) {
        const adapter = await module.createHost(host as AdapterHostInput);
        const read = adapter.readEnvironmentIdentity.bind(adapter);
        t.mock.method(adapter, "readEnvironmentIdentity", async () => ({
          ...await read(),
          stateSnapshot: {
            selfSubject: { kind: "object", id: subject.objectId },
            fields: { dimension: "environment.dimension", position: "position" },
          },
        }));
        adapter.subscribeObservations = emit => {
          subscribeCalls += 1;
          const at = fx.now.value;
          const seq = ++observationSeq;
          // Mimic a delta-caching adapter: emit baseline steady facts immediately on each subscribe.
          emit({
            world,
            observations: [
              {
                kind: "assertion",
                observationId: `dim-${seq}`,
                world,
                subject,
                property: { namespace: "fixture", name: "environment.dimension" },
                value: { type: "string", value: "overworld" },
                origin: "reported",
                evidenceRefs: [],
                source: { kind: "adapter_report", sourceId: "gridworld", recordedAt: at },
                observedAt: at,
                recordedAt: at,
              },
              {
                kind: "assertion",
                observationId: `pos-${seq}`,
                world,
                subject,
                property: { namespace: "fixture", name: "position" },
                value: { type: "string", value: "(10,64,20)" },
                origin: "observed",
                evidenceRefs: [],
                source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: at },
                observedAt: at,
                recordedAt: at,
              },
            ],
          });
          return () => {
            unsubscribeCalls += 1;
          };
        };
        return adapter;
      },
    });
    t.after(() => fx.cleanup());

    fx.now.value = 1_000;
    await createAndStart(fx);
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    assert.equal(subscribeCalls, 1);

    fx.now.value = 2_000;
    await fx.service.pause("session-1");

    const postResumeIngested = new Promise<void>((resolve) => {
      const stop = port.observer.subscribe((event) => {
        if (event.kind === "observation_ingested") {
          stop();
          resolve();
        }
      });
    });

    fx.now.value = 5_000;
    await fx.service.resume("session-1");
    await postResumeIngested;
    assert.equal(unsubscribeCalls, 1, "previous observation subscription must be released before re-subscribing");
    assert.equal(subscribeCalls, 2, "live resume must re-subscribe to re-emit post-resume steady facts");

    // Verify the post-resume dimension is fresh (observedAt=5_000 >= offlineBoundary=5_000) so space stays resolved.
    await port.runtime.run({ trigger: { type: "user_input", content: "check space after resume" } });
    await fx.service.recordRunFinished("session-1");
    await fx.service.stop("session-1");

    const visitedPath = join(fx.dataDir, "sessions", "session-1", "visited-sectors.json");
    const ledger = JSON.parse(await readFile(visitedPath, "utf8")) as {
      visitedPositions?: Record<string, Array<[number, number, number]>>;
    };
    const overworldPositions = ledger.visitedPositions?.overworld ?? [];
    assert.ok(
      overworldPositions.some(([x, y, z]) => x === 10 && y === 64 && z === 20),
      `expected fresh overworld position (10,64,20) recorded after resume, got ${JSON.stringify(ledger.visitedPositions)}`
    );
  });

  it("createLearningAwareModePolicy escalates strategic boundaries on non-emergency planning triggers only", () => {
    const cases = [
      {
        name: "idle_heartbeat escalates to deliberate when strategic boundary is pending",
        trigger: { type: "scheduled" as const, reason: "idle_heartbeat" },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "execution_completed escalates to deliberate for pending stage_review",
        trigger: { type: "execution_completed" as const, externalExecutionId: "e1", result: {} },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: pending stage review",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "execution_failed escalates to deliberate when strategic boundary is pending",
        trigger: { type: "execution_failed" as const, externalExecutionId: "e2", error: { message: "blocked" } },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "game_event execution_completed escalates when not emergency",
        trigger: { type: "game_event" as const, event: "execution_completed", payload: {} },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "game_event execution_failed escalates when not emergency",
        trigger: { type: "game_event" as const, event: "execution_failed", payload: {} },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "game_event execution_important_event escalates when not emergency",
        trigger: { type: "game_event" as const, event: "execution_important_event", payload: {} },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "game_event ludens.learning.opportunity escalates when not emergency",
        trigger: { type: "game_event" as const, event: "ludens.learning.opportunity", payload: {} },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "scheduled agent_wakeup escalates when not emergency",
        trigger: { type: "scheduled" as const, reason: "agent_wakeup" },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "deliberate" as const,
        expectedConsumed: 1,
      },
      {
        name: "pre_plan does not consume strategic boundary escalation",
        trigger: { type: "scheduled" as const, reason: "pre_plan" },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "urgent game_event does not consume strategic boundary escalation",
        trigger: { type: "game_event" as const, event: "entity.approached", payload: {} },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "emergency window suppresses strategic boundary escalation without consuming",
        trigger: { type: "scheduled" as const, reason: "idle_heartbeat" },
        suggestedMode: "fast" as const,
        emergency: true,
        budgetPressure: false,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
      {
        name: "budgetPressure suppresses strategic boundary escalation without consuming",
        trigger: { type: "scheduled" as const, reason: "idle_heartbeat" },
        suggestedMode: "fast" as const,
        emergency: false,
        budgetPressure: true,
        boundaryReason: "runtime escalation: stage boundary planning",
        expectedMode: "fast" as const,
        expectedConsumed: 0,
      },
    ] as const;

    for (const c of cases) {
      let consumed = 0;
      const policy = createLearningAwareModePolicy(new Set(), {
        isEmergencyActive: () => c.emergency,
        consumeStrategicBoundaryEscalation: () => {
          consumed += 1;
          return c.boundaryReason;
        },
      });
      const decision = policy.evaluate({
        currentMode: "fast",
        trigger: c.trigger,
        recentFailures: 0,
        suggestedMode: c.suggestedMode,
        suggestionSource: "runtime",
        budgetPressure: c.budgetPressure,
      });
      assert.equal(decision.mode, c.expectedMode, c.name);
      assert.equal(consumed, c.expectedConsumed, `${c.name}: consumed count`);
    }
  });

  it("closing a stage with promoteToParent archives anchors/findings to searchable memory and escalates the next planning turn once", async (t) => {
    const modelsSeen: string[] = [];
    let toolPlan: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    const fx = await fixture({
      modelFor: () => ({
        id: "boundary-model",
        async generate(request: ModelRequest) {
          modelsSeen.push(request.model);
          const next = toolPlan.shift();
          if (next !== undefined) {
            return {
              finishReason: "tool_calls" as const,
              toolCalls: [next],
              metadata: { providerId: "fake", model: request.model },
            };
          }
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await fx.profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "I am careful.",
      models: {
        provider: { providerId: "fake" },
        fast: "fast-model",
        deliberate: "deliberate-model",
        fastTemplate: {
          context: {
            mode: "fast",
            budget: { maxInputTokens: 64_000, maxOutputTokens: 2_048 },
            maxHistoryMessages: 20,
            historyRetainMessages: 10,
            maxDynamicEntries: 14,
            retrieval: "minimal",
          },
        },
        deliberateTemplate: {
          context: {
            mode: "deliberate",
            budget: { maxInputTokens: 64_000, maxOutputTokens: 4_000 },
            maxHistoryMessages: 80,
            historyRetainMessages: 40,
            maxDynamicEntries: 24,
            retrieval: "full",
          },
        },
      },
      memoryScope: "per_world",
    });
    await fx.service.createSession(
      spec({
        driver: {
          idleHeartbeatSeconds: 10,
          modeDefaults: { first_run: "fast", idle_heartbeat: "fast" },
        },
      }),
    );
    await fx.service.start("session-1");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);

    const store = createWorkingContextStore({
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
      }),
    });
    const project = await store.create({
      sessionId: port.sessionId,
      horizon: "project",
      goal: "Build permanent base",
      select: false,
    });
    const stage = await store.create({
      sessionId: port.sessionId,
      horizon: "stage",
      parentWorkspaceId: project.workspaceId,
      goalKind: "exploration",
      summary: "Survey east river",
      checklist: ["Map east river crossing"],
    });

    // Close the stage via context__workspace with promoteToParent: true (omitting expectedRevision).
    toolPlan = [
      {
        id: "close-stage",
        name: "context__workspace",
        arguments: {
          operation: "close",
          workspaceId: stage.workspaceId,
          promoteToParent: true,
          checklistOps: [{ op: "mark_done", id: stage.checklist![0]!.id }],
          addAnchors: [{ label: "East River Ford", location: "(120,64,40)", space: "overworld", note: "Shallow crossing" }],
          addFindings: [
            { kind: "extracted", statement: "East river bank has flat clay flats suitable for farming" },
            { kind: "inferred", statement: "Village likely lies further southeast along the river" },
          ],
        },
      },
    ];
    const closeRun = await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
    assert.equal(closeRun.status, "completed", `close run failed: ${closeRun.endReason}`);
    assert.equal((await store.get(port.sessionId, stage.workspaceId))?.lifecycle, "closed", "stage must be closed");

    // Promoted anchors and findings must be searchable in memory with truthful provenance.
    const memory = await fx.stores.getMemoryProvider({ kind: "session", sessionKey: "session-1" });
    const scope = { type: "agent" as const, agentId: "session-1" };
    const anchorHits = await memory.retrieve({ query: "East River Ford", scope, limit: 5 }, { scope });
    assert.equal(anchorHits.items.length, 1, "promoted anchor archived in memory");
    assert.equal(anchorHits.items[0]!.category, "landmark");
    assert.equal(anchorHits.items[0]!.claim, "summary");
    assert.equal(anchorHits.items[0]!.provenance.kind, "agent_experience");

    const extractedHits = await memory.retrieve({ query: "flat clay flats", scope, limit: 5 }, { scope });
    assert.equal(extractedHits.items.length, 1, "promoted extracted finding archived as fact");
    assert.equal(extractedHits.items[0]!.claim, "fact");
    assert.equal(extractedHits.items[0]!.provenance.kind, "agent_experience");

    const inferredHits = await memory.retrieve({ query: "Village likely lies", scope, limit: 5 }, { scope });
    assert.equal(inferredHits.items.length, 1, "promoted inferred finding archived as interpretation");
    assert.equal(inferredHits.items[0]!.claim, "interpretation");
    assert.equal(inferredHits.items[0]!.provenance.kind, "model_inference");

    // Next idle_heartbeat after stage close must escalate once to deliberate, then return to fast.
    modelsSeen.length = 0;
    await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
    await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
    assert.deepEqual(modelsSeen, ["deliberate-model", "fast-model"]);
  });

  it("defers same-Run stage create after fast close until the deliberate turn and exposes adapter resourceMetrics in workspace schema", async (t) => {
    const modelsSeen: string[] = [];
    let workspaceToolSchema: unknown;
    let toolBatches: Array<Array<{ id: string; name: string; arguments: Record<string, unknown> }>> = [];
    const fx = await fixture({
      resourceMetrics: {
        energy: { unit: "energyPts", perUnit: { ration: 5 } },
      },
      modelFor: () => ({
        id: "boundary-same-run-model",
        async generate(request: ModelRequest) {
          modelsSeen.push(request.model);
          const wsTool = request.tools?.find((tool) => tool.name === "context__workspace");
          if (wsTool !== undefined) {
            workspaceToolSchema = wsTool.parameters;
          }
          const nextBatch = toolBatches.shift();
          if (nextBatch !== undefined && nextBatch.length > 0) {
            return {
              finishReason: "tool_calls" as const,
              toolCalls: nextBatch,
              metadata: { providerId: "fake", model: request.model },
            };
          }
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await fx.profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "I plan carefully.",
      models: {
        provider: { providerId: "fake" },
        fast: "fast-model",
        deliberate: "deliberate-model",
        fastTemplate: {
          context: {
            mode: "fast",
            budget: { maxInputTokens: 64_000, maxOutputTokens: 2_048 },
            maxHistoryMessages: 20,
            historyRetainMessages: 10,
            maxDynamicEntries: 14,
            retrieval: "minimal",
          },
        },
        deliberateTemplate: {
          context: {
            mode: "deliberate",
            budget: { maxInputTokens: 64_000, maxOutputTokens: 4_000 },
            maxHistoryMessages: 80,
            historyRetainMessages: 40,
            maxDynamicEntries: 24,
            retrieval: "full",
          },
        },
      },
      memoryScope: "per_world",
    });
    await fx.service.createSession(
      spec({
        driver: {
          idleHeartbeatSeconds: 30,
          modeDefaults: { first_run: "fast", idle_heartbeat: "fast" },
        },
      }),
    );
    await fx.service.start("session-1");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);

    const store = createWorkingContextStore({
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
      }),
    });
    const project = await store.create({
      sessionId: port.sessionId,
      horizon: "project",
      goal: "Build durable outpost",
      select: false,
    });
    const stage1 = await store.create({
      sessionId: port.sessionId,
      horizon: "stage",
      parentWorkspaceId: project.workspaceId,
      goal: "Scout ridge",
      checklist: ["Map ridge"],
    });

    // In a fast Run, close + immediate create in the same batch must reject create
    // while keeping the pending closed-stage boundary alive for the next Run.
    toolBatches = [
      [
        {
          id: "close-1",
          name: "context__workspace",
          arguments: {
            operation: "close",
            workspaceId: stage1.workspaceId,
            checklistOps: [{ op: "mark_done", id: stage1.checklist![0]!.id }],
            summary: "Ridge mapped",
          },
        },
        {
          id: "create-same-fast-run",
          name: "context__workspace",
          arguments: {
            operation: "create",
            horizon: "stage",
            parentWorkspaceId: project.workspaceId,
            goal: "Rushed next stage",
          },
        },
      ],
    ];
    const fastRun = await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
    assert.equal(fastRun.status, "completed");
    assert.deepEqual(modelsSeen, ["fast-model", "fast-model"]);
    assert.equal((await store.get(port.sessionId, stage1.workspaceId))?.lifecycle, "closed");
    assert.equal((await store.list(port.sessionId)).length, 2, "same-Run fast create must not create a new stage");
    assert.equal(
      fx.service.hasPendingClosedStageBoundary?.("session-1"),
      true,
      "closed-stage boundary must remain pending after rejected same-Run create"
    );

    // Verify adapter resourceMetrics are exposed in the context__workspace needs schema.
    const resourceDesc = (
      workspaceToolSchema as {
        properties?: { needs?: { items?: { properties?: { resource?: { description?: string } } } } };
      } | undefined
    )?.properties?.needs?.items?.properties?.resource?.description;
    assert.equal(
      resourceDesc,
      "Exact item ID, or one of the aggregate resource metric keys: energy (unit: energyPts)."
    );

    // Next Run escalates to deliberate-model, where creating a new stage AND even
    // closing + creating in the same deliberate Run succeed without deferral.
    modelsSeen.length = 0;
    toolBatches = [
      [
        {
          id: "create-in-deliberate",
          name: "context__workspace",
          arguments: {
            operation: "create",
            horizon: "stage",
            parentWorkspaceId: project.workspaceId,
            goal: "Planned stage in deliberate",
            needs: [{ resource: "energy", quantity: 20 }],
          },
        },
      ],
    ];
    const deliberateRun = await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
    assert.equal(deliberateRun.status, "completed");
    assert.deepEqual(modelsSeen, ["deliberate-model", "deliberate-model"]);
    assert.equal(fx.service.hasPendingClosedStageBoundary?.("session-1"), false);
    const allWorkspaces = await store.list(port.sessionId);
    assert.equal(allWorkspaces.length, 3, "deliberate Run must create the planned stage");
    const activeStage = await store.getActive(port.sessionId);
    assert.equal(activeStage?.goal, "Planned stage in deliberate");
  });

  it("retrospectiveContext exposes bounded durableDepletions (up to 4 individual items plus 1 prefix-family rollup)", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    await fx.profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "I am careful.",
      models: {
        provider: { providerId: "fake" },
        fast: "fast-model",
        deliberate: "deliberate-model",
      },
      memoryScope: "per_world",
    });
    await fx.service.createSession(spec());
    const sessionDir = join(fx.dataDir, "sessions", "session-1");
    await mkdir(sessionDir, { recursive: true });
    const HOUR = 3_600_000;
    fx.now.value = 10 * HOUR;
    const now = fx.now.value;
    const makeChanges = (depletions: number, unitMaxDurability?: number) => {
      const changes: Array<{ from: number; at: number; delta: number; unitMaxDurability?: number }> = [];
      for (let i = 0; i < depletions; i++) {
        const from = now - (depletions - i) * 600_000;
        const at = from + 300_000;
        changes.push({ from, at, delta: -1, ...(unitMaxDurability !== undefined && { unitMaxDurability }) });
        changes.push({ from: at, at: at + 60_000, delta: 1 });
      }
      return changes;
    };
    await writeFile(
      join(sessionDir, "visited-sectors.json"),
      JSON.stringify({
        formatVersion: 1,
        updatedAt: now,
        spaces: {},
        durableDepletions: [
          { resource: "tier1_alpha", changes: makeChanges(5, 250) },
          { resource: "tier1_beta", changes: makeChanges(4, 240) },
          { resource: "tier1_gamma", changes: makeChanges(3, 180) },
          { resource: "tier1_delta", changes: makeChanges(2, 160) },
          { resource: "tier1_epsilon", changes: makeChanges(2, 120) },
        ],
      }),
      "utf8",
    );

    fx.now.value = now + HOUR;
    await fx.service.start("session-1");
    const ctx = await fx.service.retrospectiveContext?.("session-1", fx.now.value);
    assert.ok(ctx?.durableDepletions, "retrospectiveContext must include durableDepletions");
    assert.equal(ctx.durableDepletions.length, 5, "4 individual entries + 1 family rollup");
    const individuals = ctx.durableDepletions.filter((entry) => entry.itemCount === undefined);
    const families = ctx.durableDepletions.filter((entry) => entry.itemCount !== undefined);
    assert.deepEqual(
      individuals.map((entry) => [entry.resource, entry.depletedCount, entry.replacedCount, entry.unitMaxDurability]),
      [
        ["tier1_alpha", 5, 5, 250],
        ["tier1_beta", 4, 4, 240],
        ["tier1_gamma", 3, 3, 180],
        ["tier1_delta", 2, 2, 160],
      ],
      "caps individual durable depletions at top 4"
    );
    assert.deepEqual(
      families.map((entry) => [entry.resource, entry.depletedCount, entry.replacedCount, entry.itemCount]),
      [["tier1_*", 16, 16, 5]],
      "includes prefix-family rollup across all 5 tracked family items"
    );
    assert.ok(ctx.durableDepletions.every((entry) => entry.onlineMinutes > 0));
  });

  it("defers fast unfinished stage abandonment and fast no-stage creation to deliberate across game_event triggers", async (t) => {
    const modelsSeen: string[] = [];
    let toolBatches: Array<Array<{ id: string; name: string; arguments: Record<string, unknown> }>> = [];
    const fx = await fixture({
      modelFor: () => ({
        id: "strategic-isolation-model",
        async generate(request: ModelRequest) {
          modelsSeen.push(request.model);
          const nextBatch = toolBatches.shift();
          if (nextBatch !== undefined && nextBatch.length > 0) {
            return {
              finishReason: "tool_calls" as const,
              toolCalls: nextBatch,
              metadata: { providerId: "fake", model: request.model },
            };
          }
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await fx.profiles.create({
      profileId: "alpha",
      displayName: "Alpha",
      persona: "I am careful.",
      models: {
        provider: { providerId: "fake" },
        fast: "fast-model",
        deliberate: "deliberate-model",
      },
      memoryScope: "per_world",
    });
    await fx.service.createSession(
      spec({
        driver: {
          idleHeartbeatSeconds: 10,
          modeDefaults: { first_run: "fast", idle_heartbeat: "fast" },
        },
      }),
    );
    await fx.service.start("session-1");
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);

    const store = createWorkingContextStore({
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
      }),
    });
    const project = await store.create({
      sessionId: port.sessionId,
      horizon: "project",
      goal: "Complete expedition",
      select: false,
    });
    const stage = await store.create({
      sessionId: port.sessionId,
      horizon: "stage",
      parentWorkspaceId: project.workspaceId,
      goal: "Survey frontier",
      checklist: ["Map north sector", "Verify target biome"],
    });

    // 1. Attempting to close an unfinished stage in fast mode is deferred and arms deliberate review.
    toolBatches = [
      [
        {
          id: "fast-abandon",
          name: "context__workspace",
          arguments: {
            operation: "close",
            workspaceId: stage.workspaceId,
            summary: "Giving up early",
          },
        },
      ],
    ];
    await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
    assert.deepEqual(modelsSeen, ["fast-model", "fast-model"]);
    assert.equal((await store.get(port.sessionId, stage.workspaceId))?.lifecycle, "open", "unfinished stage must stay open after fast close attempt");

    // 2. Next turn triggered by game_event: execution_failed escalates to deliberate and allows closing.
    modelsSeen.length = 0;
    toolBatches = [
      [
        {
          id: "delib-close",
          name: "context__workspace",
          arguments: {
            operation: "close",
            workspaceId: stage.workspaceId,
            summary: "Closed after deliberate audit",
          },
        },
      ],
    ];
    await port.runtime.run({ trigger: { type: "game_event", event: "execution_failed", payload: {} } });
    assert.deepEqual(modelsSeen, ["deliberate-model", "deliberate-model"]);
    assert.equal((await store.get(port.sessionId, stage.workspaceId))?.lifecycle, "closed");

    // 3. Deliberate turn runs without creating a stage (consumes closed-stage boundary), leaving no active stage.
    modelsSeen.length = 0;
    toolBatches = [];
    await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
    assert.deepEqual(modelsSeen, ["deliberate-model"]);

    // 4. Later fast turn attempting to create a stage under the open project defers once and re-arms deliberate.
    modelsSeen.length = 0;
    toolBatches = [
      [
        {
          id: "fast-stale-create",
          name: "context__workspace",
          arguments: {
            operation: "create",
            horizon: "stage",
            parentWorkspaceId: project.workspaceId,
            goal: "Stale agenda stage",
          },
        },
      ],
    ];
    await port.runtime.run({ trigger: { type: "game_event", event: "execution_completed", payload: {} } });
    assert.deepEqual(modelsSeen, ["fast-model", "fast-model"]);
    assert.equal(await store.getActive(port.sessionId), null, "fast no-stage create must be deferred");

    // 5. Next game_event: execution_failed turn escalates to deliberate and creates the next stage cleanly.
    modelsSeen.length = 0;
    toolBatches = [
      [
        {
          id: "delib-create",
          name: "context__workspace",
          arguments: {
            operation: "create",
            horizon: "stage",
            parentWorkspaceId: project.workspaceId,
            goal: "Deliberately verified stage",
          },
        },
      ],
    ];
    await port.runtime.run({ trigger: { type: "game_event", event: "execution_failed", payload: {} } });
    assert.deepEqual(modelsSeen, ["deliberate-model", "deliberate-model"]);
    assert.equal((await store.getActive(port.sessionId))?.goal, "Deliberately verified stage");
  });

  it("drainSignals withholds stage_review on fast mode and recordRunFinished preserves escalation until deliberate delivery", async (t) => {
    const modelsSeen: string[] = [];
    const tailsSeen: string[] = [];
    let toolCallsToEmit: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    const fx = await fixture({
      modelFor: () => ({
        id: "fake",
        async generate(request) {
          modelsSeen.push(request.model);
          tailsSeen.push(
            request.messages
              .filter((message) => message.role === "user")
              .map((message) => message.content)
              .join("\n")
          );
          if (toolCallsToEmit.length > 0) {
            const batch = toolCallsToEmit;
            toolCallsToEmit = [];
            return {
              finishReason: "tool_calls" as const,
              toolCalls: batch,
              metadata: { providerId: "fake", model: request.model },
            };
          }
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    const key = "session-stage-review-fast-hold";
    await fx.service.createSession(
      spec({
        sessionKey: key,
        affect: { enabled: true, stallRuns: 2, boredomReviewThreshold: 0.1, reviewCooldownRuns: 1 },
      })
    );
    const { coreSessionId: sessionId } = await fx.service.start(key);
    assert.ok(sessionId);
    const port = await fx.service.driverPort(key);
    assert.ok(port);

    // Open a stage and run two stalled tool-using runs so recordRunFinished emits stage_review.
    const store = createWorkingContextStore({
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", key, "workspace"),
      }),
    });
    await store.create({
      sessionId,
      horizon: "stage",
      summary: "Harvest wheat",
      checklist: ["Harvest mature crop"],
    });
    for (let i = 0; i < 2; i += 1) {
      toolCallsToEmit = [
        {
          id: `agenda-add-${i}`,
          name: "context__agenda",
          arguments: { operation: "add", text: `Observe wheat ${i}` },
        },
      ];
      await port.runtime.run({ trigger: { type: "user_input", content: `Observe ${i}` } });
      await fx.service.recordRunFinished(key);
      fx.now.value += 1;
    }

    // 1. A fast-mode drain (e.g., peer_chat / fast agent_wakeup / fast P6 turn) must withhold stage_review.
    const fastDrained = fx.service.drainSignals(key, { reasoningMode: "fast" });
    assert.equal(
      fastDrained.some((signal) => signal.source === "stage_review"),
      false,
      "fast drain must withhold stage_review"
    );

    // 2. Finishing that fast run must keep stage_review queued (deduplicated) and preserve stageReviewEscalation.pending.
    await fx.service.recordRunFinished(key);
    const afterSecondFinish = fx.service.drainSignals(key, { reasoningMode: "fast" });
    assert.equal(
      afterSecondFinish.some((signal) => signal.source === "stage_review"),
      false,
      "second fast drain still withholds stage_review"
    );

    // 3. A fast-only non-strategic trigger (e.g. peer_chat) stays fast and does not see stage_review.
    modelsSeen.length = 0;
    tailsSeen.length = 0;
    await port.runtime.run({
      trigger: { type: "scheduled", reason: "peer_chat" },
      signals: [...port.drainSignals({ reasoningMode: "fast" })],
    });
    assert.deepEqual(modelsSeen, ["fast-model"]);
    assert.doesNotMatch(tailsSeen[0] ?? "", /stage_review/);
    await fx.service.recordRunFinished(key);

    // 4. The next P5 execution_failed wakeup must escalate to deliberate AND receive the withheld stage_review once.
    modelsSeen.length = 0;
    tailsSeen.length = 0;
    const wakeupDone = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for wakeup_run_finished")), 5_000);
      const stop = port.observer.subscribe((event) => {
        if (event.kind === "wakeup_run_finished") {
          clearTimeout(timer);
          stop();
          resolve();
        }
      });
    });
    const published = await port.runtime.publishEvent({
      signal: {
        id: "evt-stage-review-exec-failed",
        sessionId: port.sessionId,
        gameId: "gridworld",
        source: "execution",
        category: "execution",
        type: "execution_failed",
        urgency: "high",
        handlingHint: "fast_wakeup",
        summary: "Execution exec_wheat_1 failed: immature crop.",
        timestamp: fx.now.value,
        payload: { executionId: "exec_wheat_1" },
      },
    });
    assert.equal(published.wakeup?.started, true);
    await wakeupDone;
    assert.deepEqual(modelsSeen, ["deliberate-model"], "preserved escalation promotes P5 execution_failed wakeup to deliberate");
    const reviewMatches = (tailsSeen[0] ?? "").match(/stage_review/g) ?? [];
    assert.ok(reviewMatches.length >= 1, "deliberate turn receives withheld stage_review");
    assert.equal(
      (tailsSeen[0] ?? "").match(/\[signal:session:[^:\]]+:stage-review:/g)?.length ?? 0,
      1,
      "deduplicated stage_review appears exactly once"
    );

    // 5. After deliberate delivery, stage_review is consumed and no longer queued.
    assert.deepEqual(
      fx.service.drainSignals(key).filter((signal) => signal.source === "stage_review"),
      []
    );
  });

  it("disables skill derivation and learning triage by default while keeping base skills and reflexes active", async (t) => {
    const seenRequests: ModelRequest[] = [];
    const fx = await fixture({
      modelFor: () => ({
        id: "fake",
        async generate(request: ModelRequest): Promise<ModelResponse> {
          seenRequests.push(request);
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    await fx.service.createSession(spec());
    await fx.service.start("session-1");

    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    const opening = await fx.service.openingRunInput("session-1");
    assert.ok(opening !== null);
    const run = await port.runtime.run(opening);
    assert.equal(run.status, "completed");

    await fx.service.recordRunFinished("session-1", run.runId);
    fx.now.value += 181_000;
    await fx.service.flushLearning!("session-1");

    assert.equal(seenRequests.length, 1, "no background learning_triage calls should run when skillDerivationEnabled defaults to false");
    const toolNames = seenRequests[0]!.tools.map((tool) => tool.name);
    for (const disabledTool of [
      "skill__author",
      "skill__manage",
      "learning__opportunities",
      "learning__flag",
    ]) {
      assert.ok(!toolNames.includes(disabledTool), `${disabledTool} must be hidden when skillDerivationEnabled is false`);
    }
    assert.ok(toolNames.includes("skill__execute"), "base skill execution must remain active");
    assert.ok(toolNames.includes("reflex__design"), "reflex tooling must remain active");

    const systemText = seenRequests[0]!.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    assert.doesNotMatch(systemText, /skill__author|skill__manage/);

    const retro = await fx.service.retrospectiveContext?.("session-1");
    assert.equal(retro?.skillDerivationEnabled, false);
    assert.equal(retro?.openLearningOpportunities, undefined);

    const oppStore = createFileLearningOpportunityStore({ dataDir: fx.dataDir });
    assert.equal(await oppStore.load("session-1"), null, "learning-opportunities.json must not be created while disabled");

    // Opt-in restores derived-skill and learning-opportunity disclosure.
    await fx.service.createSession(
      spec({ sessionKey: "session-2", driver: { skillDerivationEnabled: true } })
    );
    await fx.service.start("session-2");
    const port2 = await fx.service.driverPort("session-2");
    assert.ok(port2);
    const opening2 = await fx.service.openingRunInput("session-2");
    assert.ok(opening2 !== null);
    await port2.runtime.run(opening2);
    assert.equal(seenRequests.length, 2);
    const optInTools = seenRequests[1]!.tools.map((tool) => tool.name);
    assert.ok(optInTools.includes("skill__author"));
    assert.ok(optInTools.includes("skill__manage"));
    assert.ok(optInTools.includes("learning__opportunities"));
    const retro2 = await fx.service.retrospectiveContext?.("session-2");
    assert.equal(retro2?.skillDerivationEnabled, true);
  });

  it("wires idle-wait recording into approach expenditure and surfaces due agenda reminders in live runs and retrospectiveContext", async (t) => {
    const key = "session-1";
    const seenUserMessages: string[] = [];
    let action: "schedule_and_agenda" | "observe" = "schedule_and_agenda";
    const fx = await fixture({
      modelFor: () => ({
        id: "probe",
        async generate(request) {
          seenUserMessages.push(
            request.messages
              .filter((message) => message.role === "user")
              .map((message) => message.content ?? "")
              .join("\n")
          );
          if (action === "schedule_and_agenda") {
            action = "observe";
            return {
              ...stopResponse(),
              finishReason: "tool_calls",
              toolCalls: [
                {
                  id: "ag-due",
                  name: "context__agenda",
                  arguments: {
                    operation: "add",
                    text: "Check north wheat field",
                    checkAfterSeconds: 5,
                  },
                },
                {
                  id: "ag-later",
                  name: "context__agenda",
                  arguments: {
                    operation: "add",
                    text: "Inspect deep shaft",
                    checkAfterSeconds: 3_600,
                  },
                },
                {
                  id: "wk-1",
                  name: "session__schedule_wakeup",
                  arguments: { afterSeconds: 120, note: "wait for growth" },
                },
              ],
            };
          }
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    const { coreSessionId: sessionId } = await createAndStart(fx);
    assert.ok(sessionId);
    const store = createWorkingContextStore({
      clock: () => fx.now.value,
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", key, "workspace"),
      }),
    });
    const project = await store.create({
      sessionId,
      horizon: "project",
      goal: "Build farm reserve",
      milestones: ["Harvest first crop"],
      approach: { summary: "Grow wheat", targetMilestoneId: "ms_1", expectedStages: 2 },
    });
    await store.create({
      sessionId,
      parentWorkspaceId: project.workspaceId,
      horizon: "stage",
      goalKind: "gathering",
      summary: "Tend starter crop",
    });
    await fx.service.recordRunFinished(key);
    const port = await fx.service.driverPort(key);
    assert.ok(port);

    await port.runtime.run({ trigger: { type: "user_input", content: "Set reminder and wait." } });
    const transcript = await fx.stores.sessionStorage.read(stores => stores.transcript.read(sessionId));
    const wkReply = transcript.find(({ message }) => message.role === "tool" && message.toolCallId === "wk-1")?.message;
    assert.match(wkReply?.content ?? "", /"scheduled"\s*:\s*\{/, `wk-1 reply=${wkReply?.content}`);
    await fx.service.recordRunFinished(key);

    const beforeDue = await fx.service.retrospectiveContext?.(key, fx.now.value);
    assert.equal(beforeDue?.openAgendaItems?.length, 2);
    assert.equal(
      beforeDue?.openAgendaItems?.some((item) => item.due === true),
      false,
      "no agenda item should be marked due before checkAfterAt"
    );

    fx.now.value += 5_000;
    const afterDue = await fx.service.retrospectiveContext?.(key, fx.now.value);
    const dueItem = afterDue?.openAgendaItems?.find((item) => item.text === "Check north wheat field");
    const laterItem = afterDue?.openAgendaItems?.find((item) => item.text === "Inspect deep shaft");
    assert.equal(dueItem?.due, true, "due agenda item must surface due: true in retrospectiveContext");
    assert.equal(laterItem?.due, undefined, "future agenda item must omit due");

    await port.runtime.run({ trigger: { type: "scheduled", reason: "macro_retrospective" } });
    const latestUserPrompt = seenUserMessages.at(-1) ?? "";
    assert.match(latestUserPrompt, /~2min idle wait/, "scheduled idle wait should flow into Approach ledger");
    assert.match(latestUserPrompt, /Due agenda: ag_1 \[DUE\] Check north wheat field/, "due agenda reminder should surface in volatile focus");
    assert.match(latestUserPrompt, /Idle wait fact: 1 consecutive scheduled wakeup.*context__agenda\(checkAfterSeconds\)/, "slimmed idle-wait fact should point to agenda reminders");
  });

  it("reports expected enabled state when starting a session whose package is not enabled", async (t) => {
    const fx = await fixture();
    t.after(() => fx.cleanup());
    await seedProfile(fx);
    await fx.service.createSession(spec());
    await fx.lifecycle.disable(PACKAGE_ID, { actorId: "operator", source: "cli" });
    await assert.rejects(
      () => fx.service.start("session-1"),
      (error: unknown) => {
        assert.ok(error instanceof SessionServiceError);
        assert.equal(error.code, "package_not_enabled");
        assert.match(error.message, /is installed \(expected enabled\)/);
        return true;
      }
    );
  });

  it("records offline intervals across clean stop/start, heals legacy stopped sessions, preserves standing reflexes over offline gaps, and syncs archived suspended stages", async (t) => {
    const HOUR = 3_600_000;
    const ONLINE_STEP_MS = 5_000;
    const REFLEX_TTL_MS = 20_000;
    const tails: string[] = [];
    const fx = await fixture({
      modelFor: () => ({
        id: "probe",
        async generate(request) {
          tails.push(
            request.messages
              .filter((message) => message.role === "user")
              .map((message) => message.content ?? "")
              .join("\n")
          );
          return stopResponse();
        },
      }),
    });
    t.after(() => fx.cleanup());
    const key = "session-1";
    const started = await createAndStart(fx);
    const sessionId1 = started.coreSessionId!;
    const workspaceStore = createWorkingContextStore({
      clock: () => fx.now.value,
      persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", key, "workspace"),
      }),
    });

    // 1. Open a project + stage, mount a 60m standing reflex, run for 20m online, then cleanly stop.
    const project = await workspaceStore.create({
      sessionId: sessionId1,
      horizon: "project",
      goal: "Build reserve",
      milestones: ["M1"],
      approach: { summary: "A1", targetMilestoneId: "ms_1", expectedStages: 2 },
    });
    const stage1 = await workspaceStore.create({
      sessionId: sessionId1,
      parentWorkspaceId: project.workspaceId,
      horizon: "stage",
      goalKind: "exploration",
      summary: "Scout ridge",
    });
    await fx.service.recordRunFinished(key);

    const reflexStore = createReflexStore({ dataDir: fx.dataDir, clock: () => fx.now.value });
    const skillRef = {
      namespace: "gridworld",
      skillId: "grid.move_step",
      version: "1.0.0",
      contentHash: "sha256:abc",
    };
    const standingOrder = {
      id: "ord_overnight",
      eventType: "entity_entered",
      conditions: [{ field: "urgency" as const, op: "eq" as const, value: "high" }],
      skill: skillRef,
      inputs: { direction: "north" },
      createdAt: fx.now.value,
      expiresAt: fx.now.value + REFLEX_TTL_MS,
      maxTriggers: 4,
      cooldownSeconds: 0,
      triggerCount: 0,
      note: "Survive overnight stop",
    };
    await reflexStore.create(key, standingOrder, "agent_tool");

    fx.now.value += ONLINE_STEP_MS;
    // Close stage1 right before stop() without calling recordRunFinished to verify stop() flushes closure!
    await workspaceStore.setLifecycle({
      sessionId: sessionId1,
      workspaceId: stage1.workspaceId,
      expectedRevision: stage1.revision,
      operationId: "close-before-stop",
      lifecycle: "closed",
    });
    const stopAt = fx.now.value;
    const stopped = await fx.service.stop(key);
    assert.equal(stopped.phase, "stopped");
    assert.deepEqual(stopped.offlineIntervals, [{ from: stopAt }], "clean stop must open an offline interval");

    const visitedPath = join(fx.dataDir, "sessions", key, "visited-sectors.json");
    const ledgerAfterStop = JSON.parse(await readFile(visitedPath, "utf8")) as {
      approachLedger?: { stages: Array<{ workspaceId: string; closed: boolean; onlineMs: number }> };
    };
    const closedStage1 = ledgerAfterStop.approachLedger?.stages.find((s) => s.workspaceId === stage1.workspaceId);
    assert.equal(closedStage1?.closed, true, "stop() must sync and flush a stage closed before shutdown");
    assert.equal(closedStage1?.onlineMs, ONLINE_STEP_MS, "stage1 onlineMs must reflect only online time before stop");

    // 2. Advance wall clock by 10 hours (far past wall-clock expiresAt) and restart.
    fx.now.value += 10 * HOUR;
    const restartAt = fx.now.value;
    const restarted = await fx.service.start(key);
    assert.equal(restarted.phase, "running");
    assert.deepEqual(restarted.offlineIntervals, [{ from: stopAt, to: restartAt }]);
    const offlineSignal = fx.service.drainSignals(key).find((sig) => sig.source === "session_offline");
    assert.ok(offlineSignal, "restart after clean stop must emit session_not_observing signal");

    // 3. Standing reflex must remain active in retrospectiveContext, prompt tail, and standingOrderExecutor!
    const retro = await fx.service.retrospectiveContext?.(key, fx.now.value);
    assert.equal(retro?.activeReflexCount, 1, "retrospectiveContext must count overnight reflex as active");
    const port = await fx.service.driverPort(key);
    assert.ok(port);
    tails.length = 0;
    await port.runtime.run({ trigger: { type: "user_input", content: "Check reflex tail." } });
    assert.match(tails.at(-1) ?? "", /Standing reflexes \(1 active\): ord_overnight:.*ttl=15s/);
    const execOrder = fx.service.standingOrderExecutor(key);
    assert.ok(execOrder);
    const execRes = await execOrder({
      orderId: standingOrder.id,
      triggerIndex: 1,
      skill: skillRef,
      inputs: { direction: "north" },
    });
    assert.notEqual(execRes.code, "not_authorized", `overnight reflex must stay authorized, got: ${JSON.stringify(execRes)}`);

    // 4. Open 3 stages leaving the first suspended -> post-run archiveStaleSuspendedStages must sync closed=true!
    const sessionId2 = restarted.coreSessionId!;
    const susp = await workspaceStore.create({
      sessionId: sessionId2,
      parentWorkspaceId: project.workspaceId,
      horizon: "stage",
      goalKind: "exploration",
      summary: "Will be auto-archived",
    });
    await fx.service.recordRunFinished(key);
    fx.now.value += 1_000;
    await workspaceStore.setLifecycle({
      sessionId: sessionId2,
      workspaceId: susp.workspaceId,
      expectedRevision: susp.revision,
      operationId: "suspend-1",
      lifecycle: "suspended",
    });
    await workspaceStore.create({
      sessionId: sessionId2,
      parentWorkspaceId: project.workspaceId,
      horizon: "stage",
      goalKind: "exploration",
      summary: "Newer stage A",
    });
    await fx.service.recordRunFinished(key);
    fx.now.value += 1_000;
    await workspaceStore.create({
      sessionId: sessionId2,
      parentWorkspaceId: project.workspaceId,
      horizon: "stage",
      goalKind: "exploration",
      summary: "Newer stage B",
    });
    await fx.service.recordRunFinished(key);

    const archivedWs = await workspaceStore.get(sessionId2, susp.workspaceId);
    assert.equal(archivedWs?.lifecycle, "closed", "stale suspended stage should be auto-archived");
    const ledgerAfterArchive = JSON.parse(await readFile(visitedPath, "utf8")) as {
      approachLedger?: { stages: Array<{ workspaceId: string; closed: boolean }> };
    };
    assert.equal(
      ledgerAfterArchive.approachLedger?.stages.find((s) => s.workspaceId === susp.workspaceId)?.closed,
      true,
      "auto-archived suspended stage must immediately be marked closed in approachLedger"
    );

    // 5. Legacy stopped session on disk with empty offlineIntervals still closes its offline gap on start(),
    // and startup self-heals any already-closed workspace still marked closed=false in visited-sectors.json.
    await fx.service.stop(key);
    const staleLedger = JSON.parse(await readFile(visitedPath, "utf8")) as {
      approachLedger?: { stages: Array<{ workspaceId: string; closed: boolean }> };
    };
    for (const entry of staleLedger.approachLedger?.stages ?? []) {
      if (entry.workspaceId === susp.workspaceId) entry.closed = false;
    }
    await writeFile(visitedPath, JSON.stringify(staleLedger), "utf8");
    const savedState = await fx.states.get(key);
    assert.ok(savedState);
    const legacyStopAt = fx.now.value;
    await fx.states.save({
      ...savedState,
      offlineIntervals: [],
      lastObservedAt: legacyStopAt,
      updatedAt: legacyStopAt,
    });
    fx.now.value += 3 * HOUR;
    const legacyRestartAt = fx.now.value;
    const legacyStarted = await fx.service.start(key);
    assert.deepEqual(
      legacyStarted.offlineIntervals,
      [{ from: legacyStopAt, to: legacyRestartAt }],
      "legacy stopped session without open offline interval must still record offline gap on start"
    );
    const healedLedger = JSON.parse(await readFile(visitedPath, "utf8")) as {
      approachLedger?: { stages: Array<{ workspaceId: string; closed: boolean }> };
    };
    assert.equal(
      healedLedger.approachLedger?.stages.find((s) => s.workspaceId === susp.workspaceId)?.closed,
      true,
      "startup must self-heal already-closed workspaces that still had closed=false in visited-sectors.json"
    );
  });

  it("keeps spec.json sparse while resolving 3-layer effectiveDriver, binds/unbinds adapter retrospective hook, honors zero hazard quiet, and preserves retrospective on update", async (t) => {
    const adapterDriver = {
      idleHeartbeatSeconds: 30,
      maxIdleHeartbeatSeconds: 180,
      activeWorkspaceFollowupSeconds: 0,
      activeWorkspaceMaxIdleSeconds: 120,
      maxScheduleWakeupSeconds: 300,
      shortActionWaitMs: 6_000,
      prePlanDelayMs: 0,
      reflexEnabled: false,
      reflexCooldownSeconds: 5,
      idleWakeupEscalateConsecutive: 0,
      idleWakeupEscalateWindowSeconds: 0,
      emergencyFastRouting: false,
      hazardQuietMs: 0,
      hazardRecoveryFallbackMs: 0,
      sequenceDefaultOnError: "continue" as const,
      modeDefaults: { agent_wakeup: "deliberate" as const },
    };
    let boundHandle: import("@ludensagent/composition/retrospective").RetrospectiveTriggerHandle | undefined;
    let unbindCalls = 0;
    const fx = await fixture({
      moduleOverrides: {
        defaultDriver: adapterDriver,
        retrospectiveItems: [
          {
            id: "adapter.deficit",
            label: "Deficit",
            description: "Negative net balance.",
            defaultEnabled: true,
          },
        ],
        defaultRetrospective: {
          enabled: true,
          items: { "builtin.stage_stalled": false },
        },
      },
      bindRetrospectiveHook: (_binding, handle) => {
        boundHandle = handle;
        return () => {
          unbindCalls += 1;
        };
      },
    });
    t.after(() => fx.cleanup());
    await seedProfile(fx);

    const key = "session-3layer";
    await fx.service.createSession(
      spec({
        sessionKey: key,
        driver: { idleHeartbeatSeconds: 45 },
        retrospective: { minIntervalMs: 5_000 },
      })
    );

    // Persisted spec.json remains sparse — adapter defaults are NOT baked into spec.json!
    const persisted = await fx.service.spec(key);
    assert.deepEqual(persisted?.driver, { idleHeartbeatSeconds: 45 });
    assert.deepEqual(persisted?.retrospective, { minIntervalMs: 5_000 });

    // effectiveDriver resolves all 3 layers (Core <- Adapter <- Session).
    const resolved = await fx.service.effectiveDriver?.(key);
    assert.equal(resolved?.idleHeartbeatSeconds, 45);
    assert.equal(resolved?.maxIdleHeartbeatSeconds, 180);
    assert.equal(resolved?.activeWorkspaceFollowupSeconds, 0);
    assert.equal(resolved?.maxScheduleWakeupSeconds, 300);
    assert.equal(resolved?.sequenceDefaultOnError, "continue");
    assert.equal(resolved?.reflexEnabled, false);
    assert.equal(resolved?.emergencyFastRouting, false);
    assert.equal(resolved?.modeDefaults.agent_wakeup, "deliberate");

    // updateSession preserves retrospective when omitted and updates when provided.
    await fx.service.updateSession(key, { driver: { idleHeartbeatSeconds: 50 } });
    assert.deepEqual((await fx.service.spec(key))?.retrospective, { minIntervalMs: 5_000 });
    await fx.service.updateSession(key, {
      retrospective: { minIntervalMs: 10_000, items: { "adapter.deficit": true } },
    });
    assert.deepEqual((await fx.service.spec(key))?.retrospective, {
      minIntervalMs: 10_000,
      items: { "adapter.deficit": true },
    });

    // Starting binds the adapter retrospective hook; proposals flow through peek/consume/restore,
    // notify subscribeRetrospectiveTriggers, and persist immediately to visited-sectors.json.
    await fx.service.start(key);
    assert.ok(boundHandle, "bindRetrospectiveHook must be called on start");
    assert.equal(
      typeof fx.service.subscribeRetrospectiveTriggers?.("missing", () => {}),
      "function"
    );
    const notifiedKeys: string[] = [];
    const unsubscribeRetro = fx.service.subscribeRetrospectiveTriggers?.(
      key,
      (notified) => {
        notifiedKeys.push(notified);
      }
    );
    assert.equal(
      boundHandle.trigger({
        itemId: "adapter.deficit",
        reason: "deficit",
        preferredMode: "deliberate",
      }),
      true
    );
    assert.deepEqual(notifiedKeys, [key]);
    unsubscribeRetro?.();
    const visitedPath = join(fx.dataDir, "sessions", key, "visited-sectors.json");
    const persistDeadline = Date.now() + 2_000;
    let persistedRetro: { pendingProposals?: ReadonlyArray<{ itemId?: string; reason?: string }> } | undefined;
    while (Date.now() < persistDeadline) {
      try {
        const raw = JSON.parse(await readFile(visitedPath, "utf8")) as {
          retrospectiveState?: { pendingProposals?: ReadonlyArray<{ itemId?: string; reason?: string }> };
        };
        if ((raw.retrospectiveState?.pendingProposals?.length ?? 0) > 0) {
          persistedRetro = raw.retrospectiveState;
          break;
        }
      } catch {
        // File write still in progress.
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(persistedRetro?.pendingProposals?.[0]?.itemId, "adapter.deficit");
    assert.equal(persistedRetro?.pendingProposals?.[0]?.reason, "deficit");
    const peeked = fx.service.peekMacroRetrospective?.(key);
    assert.deepEqual(peeked?.triggerReasons, ["deficit"]);
    assert.equal(peeked?.preferredMode, "deliberate");
    const consumed = fx.service.consumeMacroRetrospective?.(key);
    assert.ok(consumed);
    consumed.restore();
    assert.deepEqual(fx.service.peekMacroRetrospective?.(key)?.triggerReasons, ["deficit"]);

    // Re-entrant withMacroRetrospectiveGate preserves outer gate when nested call finishes.
    await fx.service.withMacroRetrospectiveGate(
      key,
      async () => {
        await fx.service.withMacroRetrospectiveGate(
          key,
          async () => {
            assert.equal(fx.service.isRetrospectiveSafeToRun?.(key), true);
          },
          "deliberate"
        );
      },
      "retrospective"
    );

    // Stopping unbinds the adapter retrospective hook cleanly.
    await fx.service.stop(key);
    assert.equal(unbindCalls, 1);

    // Zero hazardQuietMs and recoveryFallbackMs never block review even after severe setback.
    const zeroHazard = createSessionHazardTracker({
      hazardQuietMs: 0,
      recoveryFallbackMs: 0,
    });
    zeroHazard.observeSignal(
      {
        id: "sig-1",
        sessionId: "ses-1",
        gameId: "gridworld",
        source: "adapter",
        type: "player.died",
        category: "status",
        urgency: "critical",
        timestamp: 1_000,
        summary: "death",
        payload: {},
      },
      1_000
    );
    assert.equal(zeroHazard.isSafeForReview(1_000), true);

    // Invalid adapter defaultDriver is rejected at session creation with invalid_configuration.
    const badFx = await fixture({
      moduleOverrides: {
        defaultDriver: { idleHeartbeatSeconds: 10 } as never,
      },
    });
    t.after(() => badFx.cleanup());
    await seedProfile(badFx);
    await assert.rejects(
      () => badFx.service.createSession(spec({ sessionKey: "session-bad-adapter" })),
      (error: unknown) =>
        error instanceof SessionServiceError &&
        error.code === "invalid_configuration"
    );
  });

  it("passes spatialEnabled=true to evaluateRetrospectiveCheckpoint for lazy-binding spatial hosts with initially unknown dimension, and preserves affect stage_review when builtin.milestone_stalled is disabled", async (t) => {
    const stubSpatialFacts: NonNullable<GameAdapterHost["spatialFacts"]> = {
      describe: async () => ({ status: "unavailable", reason: "stub" } as never),
      readWindow: async () => ({ status: "unavailable", reason: "stub" } as never),
      validateRefs: async () => ({ status: "unavailable", reason: "stub" } as never),
    };
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly withLazySpatial: boolean;
      readonly expectedSpatialEnabled: boolean;
    }> = [
      {
        label: "lazy-binding spatial host (dimension omitted before connect, spatialFacts + spatialFor present)",
        withLazySpatial: true,
        expectedSpatialEnabled: true,
      },
      {
        label: "non-spatial host (no spatialFacts, no spatialFor)",
        withLazySpatial: false,
        expectedSpatialEnabled: false,
      },
    ];

    for (const tc of cases) {
      const observedSpatialEnabled: Array<boolean | undefined> = [];
      const fx = await fixture({
        omitInitialDimension: true,
        ...(tc.withLazySpatial ? { spatialFacts: stubSpatialFacts } : {}),
        moduleOverrides: {
          retrospectiveItems: [
            {
              id: "adapter.high_commute_ratio",
              label: "High commute ratio",
              description: "Spatial commute check.",
              defaultEnabled: true,
            },
          ],
          ...(tc.withLazySpatial
            ? {
                spatialFor: ({ dimension }) => {
                  // Mirrors Minecraft's lazy binding: undefined before spawn!
                  if (dimension === undefined) return undefined;
                  const frameRef = {
                    providerId: "test",
                    resourceType: "spatial-frame",
                    resourceId: "frame",
                    revision: "1.0.0",
                  };
                  return {
                    space: {
                      spaceId: dimension,
                      representation: "voxel-3d",
                      frameRef,
                    },
                    target: {
                      kind: "metric-window",
                      bounds: {
                        kind: "bounds-3d" as const,
                        frameRef,
                        min: [-16, 0, -16] as [number, number, number],
                        max: [16, 64, 16] as [number, number, number],
                      },
                    },
                    sourceProviderId: "test",
                  };
                },
              }
            : {}),
          evaluateRetrospectiveCheckpoint: (ctx) => {
            observedSpatialEnabled.push(ctx.spatialEnabled);
            return ctx.spatialEnabled === false
              ? []
              : [
                  {
                    itemId: "adapter.high_commute_ratio",
                    reason: "high_commute_ratio",
                  },
                ];
          },
        },
      });
      t.after(() => fx.cleanup());
      await seedProfile(fx);

      const key = tc.withLazySpatial ? "session-lazy-spatial" : "session-non-spatial";
      await fx.service.createSession(spec({ sessionKey: key }));
      const { coreSessionId: sessionId } = await fx.service.start(key);
      assert.ok(sessionId);
      const store = createWorkingContextStore({
        clock: () => fx.now.value,
        persistence: createFileWorkingContextPersistence({
          dataDir: join(fx.dataDir, "sessions", key, "workspace"),
        }),
      });
      const parent = await store.create({
        sessionId,
        horizon: "project",
        summary: "Explore",
        milestones: ["Reach target"],
      });
      const stage = await store.create({
        sessionId,
        horizon: "stage",
        parentWorkspaceId: parent.workspaceId,
        goalKind: "gathering",
        summary: "Long stage",
        checklist: ["Work"],
      });
      await fx.service.recordRunFinished(key);
      fx.now.value += 45 * 60_000;
      await fx.service.recordRunFinished(key);
      assert.ok(observedSpatialEnabled.length >= 1, tc.label);
      assert.equal(observedSpatialEnabled.at(-1), tc.expectedSpatialEnabled, tc.label);
      assert.deepEqual(
        fx.service.peekMacroRetrospective?.(key)?.triggerReasons,
        tc.expectedSpatialEnabled ? ["high_commute_ratio"] : undefined,
        tc.label
      );
      await store.update({
        sessionId,
        workspaceId: stage.workspaceId,
        expectedRevision: stage.revision,
        lifecycle: "closed",
        checklistOps: [{ op: "mark_done", id: stage.checklist![0]!.id }],
        operationId: "close-stage",
      });
    }

    // Disabling builtin.milestone_stalled must not swallow affect's stage_review escalation.
    const disabledFx = await fixture({
      modelFor: () => alternatingWorldStatusModel({ calls: 0 }),
    });
    t.after(() => disabledFx.cleanup());
    await seedProfile(disabledFx);
    const key = "session-affect-disabled-retro";
    await disabledFx.service.createSession(
      spec({
        sessionKey: key,
        affect: { enabled: true, reviewCooldownRuns: 1 },
        retrospective: { items: { "builtin.milestone_stalled": false } },
      })
    );
    const { coreSessionId: sessionId } = await disabledFx.service.start(key);
    assert.ok(sessionId);
    const port = await disabledFx.service.driverPort(key);
    assert.ok(port);
    const store = createWorkingContextStore({
      clock: () => disabledFx.now.value,
      persistence: createFileWorkingContextPersistence({
        dataDir: join(disabledFx.dataDir, "sessions", key, "workspace"),
      }),
    });
    const parent = await store.create({
      sessionId,
      horizon: "project",
      summary: "Survey",
      milestones: ["Verify"],
    });
    for (let index = 1; index <= 6; index += 1) {
      const stage = await store.create({
        sessionId,
        horizon: "stage",
        parentWorkspaceId: parent.workspaceId,
        summary: `Measure ${index}`,
        checklist: ["Record"],
      });
      if (index === 1) {
        await port.runtime.run({ trigger: { type: "user_input", content: "Observe." } });
      }
      await disabledFx.service.recordRunFinished(key);
      await store.update({
        sessionId,
        workspaceId: stage.workspaceId,
        expectedRevision: stage.revision,
        lifecycle: "closed",
        checklistOps: [{ op: "mark_done", id: stage.checklist![0]!.id }],
        operationId: `close-${index}`,
      });
      await disabledFx.service.recordRunFinished(key);
    }
    const stageReviews = disabledFx.service
      .drainSignals(key)
      .filter((s) => s.source === "stage_review")
      .map((s) => JSON.parse(s.summary).triggers);
    assert.deepEqual(stageReviews, [["milestone_stalled"]]);
    assert.equal(disabledFx.service.peekMacroRetrospective?.(key), undefined);
  });

  it("gates blueprint tools, packages, and system prompt guidance strictly by adapter blueprintDesign", async (t) => {
    for (const [label, withBlueprint] of [
      ["non-blueprint adapter omits blueprints end-to-end", false],
      ["blueprintDesign-equipped adapter enables blueprints end-to-end", true],
    ] as const) {
      await t.test(label, async () => {
        let seenTools: string[] = [];
        let systemPrompt = "";
        let allMessagesText = "";
        const fx = await fixture({
          ...(withBlueprint
            ? {
                moduleOverrides: {
                  blueprintDesign: {
                    domainId: "gridworld.bp",
                    representation: "voxel-3d",
                    designPrompt: "Factual placement rules.",
                  },
                },
              }
            : {}),
          modelFor: () => ({
            id: "probe-bp",
            async generate(request) {
              seenTools = (request.tools ?? []).map((tool) => tool.name);
              systemPrompt =
                request.messages.find((m) => m.role === "system")?.content ?? "";
              allMessagesText = request.messages
                .map((m) => m.content ?? "")
                .join("\n");
              return {
                finishReason: "stop",
                content: "Done.",
                metadata: { providerId: "fake", model: request.model },
              };
            },
          }),
        });
        try {
          await seedProfile(fx);
          const sessionKey = withBlueprint ? "bp-on" : "bp-off";
          await fx.service.createSession(spec({ sessionKey }));
          await fx.service.start(sessionKey);
          const port = await fx.service.driverPort(sessionKey);
          assert.ok(port);
          await port.runtime.run({
            sessionId: port.sessionId,
            trigger: { type: "user_input", content: "Inspect capabilities." },
          });
          assert.equal(seenTools.includes("blueprint__design"), withBlueprint, label);
          assert.equal(seenTools.includes("blueprint__plan"), withBlueprint, label);
          assert.equal(systemPrompt.includes("blueprint__design"), withBlueprint, label);
          assert.equal(allMessagesText.includes("[spatial-blueprint@"), withBlueprint, label);
        } finally {
          await fx.cleanup();
        }
      });
    }
  });
});

import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
  AdapterEventSource,
  AdapterProgressionSummary,
  AdapterRunObservation,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { gridworldBaseDefinitionFor } from "@ludensagent/gridworld-adapter";
import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
  type OperatorRef,
} from "@ludensagent/composition/packages";
import {
  createProfileStore,
  createSessionSpecStore,
  type SessionSpec,
} from "@ludensagent/composition/profiles";
import {
  buildSessionReasoningProfiles,
  createSessionService,
} from "@ludensagent/composition/session-service";
import { createSessionStateStore } from "@ludensagent/composition/session-state";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import {
  createSessionDriver,
  type DriverServicePort,
  type DriverTimer,
} from "@ludensagent/composition/driver";
import { createWakeupStore, type WakeupStore } from "@ludensagent/composition/wakeups";
import type { ContextSignal } from "@ludensagent/core/context";
import { createFileWorkingContextPersistence, createWorkingContextStore } from "@ludensagent/core/context-state";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol";
import { DEFAULT_FAST_REASONING_TEMPLATE } from "@ludensagent/core/reasoning";
import type { MindRuntimeRunInput } from "@ludensagent/core/runtime";
import { REFERENCE } from "./packages-fixtures.ts";

const PACKAGE_ID = "ludens.gridworld";
const OPERATOR: OperatorRef = { actorId: "operator", source: "test" };

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>
): ModelResponse {
  return {
    finishReason: "tool_calls",
    toolCalls: [{ id, name, arguments: args }],
    metadata: { providerId: "fake", model: "fast-model" },
  };
}

function stopResponse(): ModelResponse {
  return {
    finishReason: "stop",
    content: "done",
    metadata: { providerId: "fake", model: "fast-model" },
  };
}

interface Fixture {
  readonly dataDir: string;
  readonly now: { value: number };
  readonly requests: ModelRequest[];
  readonly skillCalls: { count: number };
  readonly wakeups: ReturnType<typeof createWakeupStore>;
  service: ReturnType<typeof createSessionService>;
  readonly driver: ReturnType<typeof createSessionDriver>;
  newService(): ReturnType<typeof createSessionService>;
  readonly timers: Array<{
    readonly delayMs: number;
    readonly callback: () => void;
    cancelled: boolean;
  }>;
  cleanup(): Promise<void>;
}

function observableModule(
  hosts: GameAdapterHost[],
  skillCalls: { count: number },
  observations?: () => readonly AdapterRunObservation[],
  progression?: () => AdapterProgressionSummary | undefined,
  eventSource?: AdapterEventSource,
  beforeInvoke?: () => Promise<void>
): GameAdapterModule {
  return {
    ...REFERENCE,
    async createHost(input) {
      const host = await REFERENCE.createHost(input);
      hosts.push(host);
      return new Proxy(host, {
        get(target, property, receiver) {
          if (property === "eventSource" && eventSource !== undefined) {
            return eventSource;
          }
          if (property === "readRunObservations" && observations !== undefined) {
            return observations;
          }
          if (property === "readProgression" && progression !== undefined) {
            return progression;
          }
          if (property === "openLease") {
            return (binding: Parameters<GameAdapterHost["openLease"]>[0]) => {
              const lease = target.openLease(binding);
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
                        skillCalls.count += 1;
                        if (beforeInvoke !== undefined) await beforeInvoke();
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
    driver: { idleHeartbeatSeconds: 1 },
    ...overrides,
  };
}

async function fixture(
  options: {
    readonly model?: () => ModelProvider;
    readonly useDefaultTimer?: boolean;
    readonly observations?: () => readonly AdapterRunObservation[];
    readonly progression?: () => AdapterProgressionSummary | undefined;
    readonly eventSource?: AdapterEventSource;
    readonly beforeInvoke?: () => Promise<void>;
  } = {}
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-driver-"));
  const dataDir = join(dir, "data");
  const stores = await createDeploymentStores({ dataDir });
  const hosts: GameAdapterHost[] = [];
  const skillCalls = { count: 0 };
  const catalog = await createAdapterCatalog([
    observableModule(
      hosts, skillCalls, options.observations, options.progression, options.eventSource, options.beforeInvoke
    ),
  ]);
  const stateStore = createPackageStateStore({
    path: join(dataDir, "deployment", "packages.json"),
  });
  await stateStore.open();
  const lifecycle = createPackageLifecycle({
    catalog,
    stateStore,
    stores: { registry: stores.registry, knowledge: stores.knowledge },
    providerIdFor: () => PACKAGE_ID,
  });
  assert.equal((await lifecycle.install(PACKAGE_ID, OPERATOR)).ok, true);
  assert.equal((await lifecycle.enable(PACKAGE_ID, OPERATOR)).ok, true);
  const profiles = createProfileStore({ dataDir });
  await profiles.create({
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
  const specs = createSessionSpecStore({ dataDir });
  const states = createSessionStateStore({ dataDir });
  const now = { value: 1_000 };
  const requests: ModelRequest[] = [];
  const baseModel =
    options.model ??
    (() => ({
      id: "fake",
      async generate(): Promise<ModelResponse> {
        return stopResponse();
      },
    }));
  const model = () => {
    const provider = baseModel();
    return {
      ...provider,
      async generate(request: ModelRequest): Promise<ModelResponse> {
        requests.push(request);
        return provider.generate(request);
      },
    };
  };
  const wakeups = createWakeupStore({ dataDir });
  const makeService = () =>
    createSessionService({
      dataDir,
      stores,
      profiles,
      specs,
      states,
      catalog,
      lifecycle,
      wakeups,
      modelFor: model,
      worldIdentityFor: ({ worldKey }) => ({
        worldKey,
        worldId: worldKey,
        generation: "gen-1",
      }),
      clock: () => now.value,
    });
  const service = makeService();
  const timers: Fixture["timers"] = [];
  const timer: DriverTimer = {
    schedule(delayMs, callback) {
      const entry = { delayMs, callback, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  };
  const driver = createSessionDriver({
    service,
    wakeups,
    clock: () => now.value,
    ...(options.useDefaultTimer === true ? {} : { timer }),
  });
  return {
    dataDir,
    now,
    requests,
    skillCalls,
    wakeups,
    service,
    driver,
    timers,
    newService: makeService,
    async cleanup() {
      await driver.stop("session-1");
      await service.close();
      await stores.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

async function started(
  fx: Fixture,
  sessionSpec: SessionSpec = spec()
): Promise<void> {
  await fx.service.createSession(sessionSpec);
  await fx.service.start("session-1");
}

function requestText(fx: Fixture, index: number): string {
  return JSON.stringify(fx.requests[index]);
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function messageText(message: {
  readonly content: unknown;
}): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) =>
        typeof part === "object" &&
        part !== null &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : ""
      )
      .join("\n");
  }
  return "";
}

function heartbeatFacts(
  fx: Fixture,
  index: number
): Record<string, unknown> {
  for (const message of fx.requests[index].messages as never as readonly {
    content: unknown;
  }[]) {
    const text = messageText(message);
    const line = text.match(/^\[signal:[^\n]+\] from idle_heartbeat \(event, current, source\)\n([^\n]+)/m)?.[1];
    if (line !== undefined) {
      return JSON.parse(line) as Record<string, unknown>;
    }
  }
  throw new Error("heartbeat signal not found in the request");
}

function signalDriverFixture(firstRunError?: Error, overrides: Partial<DriverServicePort> = {}) {
  const session = spec();
  const { sessionKey, profileId, worldKey } = session;
  const memoryPartition = { kind: "world" as const, profileId, worldKey };
  const now = { value: 1_000 };
  const executionIds: string[] = [];
  const arrivals: ContextSignal[] = [];
  const runs: MindRuntimeRunInput[] = [];
  const unexpected = () => assert.fail("Unexpected operation in driver signal test");
  const service: DriverServicePort = {
    get: async () => ({
      ...session,
      phase: "running",
      briefDelivered: true,
      createdAt: 1_000,
      updatedAt: 1_000,
      pausedIntervals: [],
      offlineIntervals: [],
      memoryPartition,
      world: { worldKey, worldId: worldKey, generation: "gen-1" },
    }),
    spec: async () => ({
      ...session,
      memoryPartition,
      createdAt: "1970-01-01T00:00:01.000Z",
      revision: 1,
    }),
    openingRunInput: unexpected,
    markOpeningDelivered: unexpected,
    recordRunFinished: async () => undefined,
    subscribeReflexTriggers: () => () => undefined,
    adapterHealth: () => null,
    continuationState: () => ({ inFlight: null, queued: null }),
    driverPort: async () => ({
      sessionId: sessionKey,
      observer: { subscribe: () => () => undefined, history: () => [] },
      drainSignals: () => arrivals.splice(0),
      runtime: {
        getSessionStatus: async () => ({
          sessionId: sessionKey,
          worldSessionId: worldKey,
          sessionStatus: "active",
          runtimeState: "active",
          openExecutionIds: executionIds,
          adapterView: null,
        }),
        getPendingEventCount: async () => 0,
        async run(input) {
          runs.push(input);
          if (runs.length === 1 && firstRunError !== undefined) {
            throw firstRunError;
          }
          return {
            runId: `run-${runs.length}`,
            turnId: `turn-${runs.length}`,
            status: "completed",
            endReason: "final_response",
            modelCallCount: 1,
            toolCallCount: 0,
          };
        },
        createSession: unexpected,
        restoreSession: unexpected,
        publishEvent: unexpected,
        processPendingEvents: unexpected,
        setNextRunMode: unexpected,
        interruptRun: unexpected,
        deliverPendingNotices: unexpected,
        suspendSession: unexpected,
        closeSession: unexpected,
        shutdown: unexpected,
      },
    }),
    ...overrides,
  };
  const wakeups: WakeupStore = {
    read: async () => null, schedule: unexpected, clear: unexpected, subscribe: () => () => undefined,
  };
  const delays: number[] = [];
  const driver = createSessionDriver({
    service, wakeups,
    clock: () => now.value,
    timer: { schedule(delay) { delays.push(delay); return () => undefined; } },
  });
  return { driver, now, executionIds, arrivals, runs, service, delays, wakeups };
}

function queueRetrospective(
  service: DriverServicePort,
  byGoalKind: Record<
    string,
    { stages: number; onlineMs: number; knownCommuteM?: number }
  > = {},
  extraLedger: {
    readonly projectWorkspaceId?: string;
    readonly expectedStages?: number;
    readonly closedStagesWithoutMilestone?: number;
    readonly reaffirmsWithoutMilestone?: number;
    readonly idleWaitMs?: number;
    readonly recentStages?: ReadonlyArray<{
      readonly workspaceId: string;
      readonly goalKind: "gathering" | "production" | "exploration" | "construction" | "combat" | "general";
      readonly goal?: string;
      readonly onlineMs: number;
      readonly closed: boolean;
    }>;
    readonly projectSinceLastMilestone?: {
      readonly onlineMs: number;
      readonly approachSwitches: number;
      readonly setbacks: number;
      readonly stagesInterruptedBySetback: number;
      readonly closedStages?: number;
      readonly reworkOnlineMs?: number;
      readonly idleWaitMs?: number;
    };
  } = {}
) {
  const state = { pending: true, restored: 0 };
  const review = {
    triggerReasons: ["high_rework_ratio"],
    approachLedger: { projectWorkspaceId: "survey", closedStagesWithoutMilestone: 3, stagesSinceLastRetrospective: 3,
      totalOnlineMs: 2_276_000, reworkAndUpkeepOnlineMs: 1_330_000, totalMovementOnlineMs: 0,
      totalKnownCommuteM: 1450.4, detourCount: 0, setbackCount: 0, byGoalKind: byGoalKind as never,
      ...extraLedger,
      topLosses: [{ kind: "count" as const, resource: "sample", totalConsumed: 9, meanPerStage: 3 }] },
  };
  service.peekMacroRetrospective = () => state.pending ? review : undefined;
  service.consumeMacroRetrospective = () => {
    if (!state.pending) return undefined;
    state.pending = false;
    return { ...review, restore() { state.pending = true; state.restored++; } };
  };
  return state;
}

describe("Session Driver", () => {
  for (const blocker of ["active Run", "running execution", "in-flight continuation", "retained events", "execution started by drain", "execution before dispatch"] as const) {
    it(`defers a macro retrospective during ${blocker}`, async (t) => {
      let blocked = true;
      const { driver, service, runs } = signalDriverFixture(undefined, {
        continuationState: () => ({ inFlight: blocked && blocker === "in-flight continuation" ? {
          executionId: "in-flight", skill: withContentHash(gridworldBaseDefinitionFor("grid.move_step")), startedAt: 1_000,
        } : null, queued: null }),
      });
      const key = "session-1";
      const pending = queueRetrospective(service);
      const port = await service.driverPort(key);
      assert.ok(port);
      service.driverPort = async () => port;
      const status = port.runtime.getSessionStatus;
      let running = blocker === "running execution";
      let statusReads = 0;
      let drains = 0;
      let events = Number(blocker === "retained events" || blocker === "execution started by drain");
      port.runtime.getSessionStatus = async id => {
        statusReads++;
        const started = blocked && blocker === "execution before dispatch" && statusReads > 1;
        return { ...await status(id), openExecutionIds: running || started ? ["execution"] : [],
          ...(blocked && blocker === "active Run" && { activeRun: { turnId: "turn", runId: "run" } }) };
      };
      port.runtime.getPendingEventCount = async () => events;
      port.runtime.processPendingEvents = async sessionId => {
        drains++;
        if (blocker === "execution started by drain") {
          events = 0;
          running = true;
        }
        return { sessionId, events: [], decision: null, observations: [], consumed: !events, deferred: !!events };
      };
      t.after(() => driver.stop(key));
      await driver.start(key);
      assert.equal(runs.length, 0, blocker);
      assert.equal(pending.pending, true);
      assert.equal(drains, Number(blocker === "retained events" || blocker === "execution started by drain"));
      blocked = false;
      running = false;
      events = 0;
      await driver.tick(key);
      assert.deepEqual(runs.map(run => run.trigger), [{ type: "scheduled", reason: "macro_retrospective" }]);
    });
  }

  it("runs a pending macro retrospective during an active sleep wakeup without clearing or superseding the wakeup", async (t) => {
    let deferralCheck: (() => boolean | Promise<boolean>) | undefined;
    let retroListener: ((sessionKey: string) => void) | undefined;
    const { driver, service, wakeups, runs, now, delays } = signalDriverFixture(undefined, {
      continuationState: () => ({ inFlight: null, queued: null }),
      registerMacroRetrospectiveDeferral: (_key, fn) => {
        deferralCheck = fn;
        return () => {
          deferralCheck = undefined;
        };
      },
      subscribeRetrospectiveTriggers: (_key, listener) => {
        retroListener = listener;
        return () => {
          retroListener = undefined;
        };
      },
    });
    const key = "session-1";
    const baseSpec = await service.spec(key);
    assert.ok(baseSpec);
    service.spec = async () => ({
      ...baseSpec,
      driver: { ...baseSpec.driver, idleHeartbeatSeconds: 60 },
    });
    const pending = queueRetrospective(service);
    pending.pending = false;
    let cleared = 0;
    const sleepWakeup = {
      id: "sleep-1",
      scheduledAt: now.value,
      at: now.value + 120_000,
      note: "Check starbase progress",
    };
    wakeups.read = async () => sleepWakeup;
    wakeups.clear = async () => {
      cleared += 1;
    };
    t.after(() => driver.stop(key));

    await driver.start(key);
    assert.equal(runs.length, 0, "future sleep wakeup suppresses idle_heartbeat");

    // Arm a retrospective while the future sleep wakeup is active: listener reschedules to reviewDelayMs.
    pending.pending = true;
    retroListener?.(key);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(
      delays.at(-1),
      3_000,
      "scheduleNext reschedules to reviewDelayMs even while a future sleep wakeup is active"
    );

    // Tick executes macro_retrospective and leaves the Agent's sleep wakeup intact.
    now.value += 3_000;
    await driver.tick(key);
    assert.deepEqual(
      runs.map((run) => run.trigger),
      [{ type: "scheduled", reason: "macro_retrospective" }]
    );
    assert.equal(pending.pending, false);
    assert.equal(cleared, 0, "macro_retrospective must not clear the Agent sleep wakeup");

    // Sleep wakeup must remain active (not superseded) so idle_heartbeat stays suppressed until due.
    now.value += 60_000;
    await driver.tick(key);
    assert.equal(
      runs.length,
      1,
      "idle_heartbeat stays suppressed after macro_retrospective because sleep wakeup was not superseded"
    );

    // Non-urgent deferral predicate also accepts a pending retrospective during a future sleep wakeup.
    pending.pending = true;
    assert.equal(
      await deferralCheck?.(),
      true,
      "pending retrospective can defer non-urgent events during a future sleep wakeup"
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(runs.length, 2, "deferral microtask promptly runs the pending macro_retrospective");
    assert.equal(cleared, 0, "deferred macro_retrospective still preserves the Agent sleep wakeup");

    // Once the sleep wakeup is due, agent_wakeup runs as scheduled and takes priority over deferral.
    pending.pending = true;
    now.value = sleepWakeup.at;
    assert.equal(
      await deferralCheck?.(),
      false,
      "due agent_wakeup still takes precedence over macro_retrospective deferral"
    );
    await driver.tick(key);
    assert.deepEqual(
      runs.map((run) => run.trigger),
      [
        { type: "scheduled", reason: "macro_retrospective" },
        { type: "scheduled", reason: "macro_retrospective" },
        { type: "scheduled", reason: "agent_wakeup" },
      ]
    );
    assert.equal(cleared, 1);
  });

  it("runs a macro retrospective before a retained non-urgent event and drains the event afterwards", async (t) => {
    const { driver, service, runs } = signalDriverFixture(undefined, {
      continuationState: () => ({ inFlight: null, queued: null }),
    });
    const key = "session-1";
    const pending = queueRetrospective(service);
    const port = await service.driverPort(key);
    assert.ok(port);
    service.driverPort = async () => port;
    let pendingEvents = 1;
    let drains = 0;
    port.runtime.getPendingEventCount = async () => pendingEvents;
    port.runtime.hasUrgentPendingEvents = async () => false;
    port.runtime.processPendingEvents = async (sessionId) => {
      drains += 1;
      if (drains >= 2) {
        pendingEvents = 0;
        return {
          sessionId, events: [], decision: null, observations: [],
          consumed: true, deferred: false,
          wakeup: { sessionId, started: true },
        };
      }
      return {
        sessionId, events: [], decision: null, observations: [],
        consumed: false, deferred: true,
      };
    };
    t.after(() => driver.stop(key));
    await driver.start(key);
    assert.deepEqual(runs.map((run) => run.trigger), [
      { type: "scheduled", reason: "macro_retrospective" },
    ], "the scheduled turn is not starved by a normal event");
    assert.equal(pending.pending, false, "the review ran");
    assert.equal(drains, 1, "the retained event was rechecked before the review");
    // A tick is queued while events remain; the second drain delivers the event.
    await driver.tick(key);
    assert.equal(drains, 2);
    assert.equal(pendingEvents, 0, "the deferred event was drained, not lost");
    assert.equal(runs.length, 1, "the drained event does not start a duplicate review");
  });

  for (const mode of ["drain wakes urgent", "urgent retained"] as const) {
    it(`delivers an urgent event before a pending macro retrospective (${mode})`, async (t) => {
      const { driver, service, runs } = signalDriverFixture(undefined, {
        continuationState: () => ({ inFlight: null, queued: null }),
      });
      const key = "session-1";
      const pending = queueRetrospective(service);
      const port = await service.driverPort(key);
      assert.ok(port);
      service.driverPort = async () => port;
      port.runtime.getPendingEventCount = async () => 1;
      port.runtime.hasUrgentPendingEvents = async () => mode === "urgent retained";
      port.runtime.processPendingEvents = async (sessionId) =>
        mode === "drain wakes urgent"
          ? {
              sessionId, events: [], decision: null, observations: [],
              consumed: true, deferred: false,
              wakeup: { sessionId, started: true },
            }
          : {
              sessionId, events: [], decision: null, observations: [],
              consumed: false, deferred: true,
            };
      t.after(() => driver.stop(key));
      await driver.start(key);
      assert.equal(runs.length, 0, "the urgent event keeps priority");
      assert.equal(pending.pending, true, "the review stays armed");
      assert.equal(driver.status(key)?.lastError, null);
    });
  }

  for (const priority of ["opening", "session_start", "peer_chat", "agent_wakeup", "reflex_result", "continuation_result"] as const) {
    it(`delivers ${priority} before a pending macro retrospective`, async (t) => {
      const key = "session-1";
      let notify: ((key: string) => void) | undefined;
      let opening = priority === "opening";
      let busy = true;
      let due = false;
      const subscribe = (_key: string, cb: (key: string) => void) => { notify = cb; return () => { notify = undefined; }; };
      const { driver, service, wakeups, runs, now } = signalDriverFixture(undefined, {
        ...(priority === "continuation_result" && { subscribeContinuationTriggers: subscribe }),
        ...(priority === "peer_chat" && { subscribePeerChatTriggers: subscribe, consumePeerChatWakeup: () => ({ eligible: true, restore() {} }) }),
        openingRunInput: async () => ({ trigger: { type: "user_input", content: "Opening brief", opening: true } }),
        markOpeningDelivered: async () => { opening = false; },
      });
      const pending = queueRetrospective(service);
      const port = await service.driverPort(key);
      const record = await service.get(key);
      assert.ok(port && record);
      service.get = async () => ({ ...record, briefDelivered: !opening });
      service.driverPort = async () => port;
      const status = port.runtime.getSessionStatus;
      port.runtime.getSessionStatus = async id => ({ ...await status(id), ...(busy && { activeRun: { turnId: "turn", runId: "run" } }) });
      wakeups.read = async () => due ? { id: "due", scheduledAt: now.value - 1, at: now.value } : null;
      wakeups.clear = async () => { due = false; };
      t.after(() => driver.stop(key));
      await driver.start(key, { triggerInitialRun: priority === "session_start" });
      if (priority === "reflex_result") await driver.notifyReflexResult(key);
      if (priority === "continuation_result" || priority === "peer_chat") {
        assert.ok(notify);
        notify(key);
        await driver.tick(key);
      }
      busy = false;
      due = priority === "agent_wakeup";
      await driver.tick(key);
      assert.equal(runs.length, 1);
      assert.deepEqual(runs[0].trigger, priority === "opening" ? { type: "user_input", content: "Opening brief", opening: true } :
        { type: "scheduled", reason: priority });
      assert.deepEqual(pending, { pending: true, restored: 0 });
      await driver.tick(key);
      assert.deepEqual(runs[1]?.trigger, { type: "scheduled", reason: "macro_retrospective" });
    });
  }

  for (const reason of ["active Run race", "hourly Run limit"] as const) {
    it(`restores a macro retrospective after an ${reason} and schedules its next eligible evaluation`, async (t) => {
      const race = reason === "active Run race";
      const { driver, service, now, runs, delays } = signalDriverFixture(
        race ? new Error("session already has an active run") : undefined, { continuationState: undefined });
      const key = "session-1";
      const pending = queueRetrospective(service);
      const spec = await service.spec(key);
      assert.ok(spec);
      service.spec = async () => ({ ...spec, limits: { maxRunsPerHour: 1 }, driver: { idleHeartbeatSeconds: 120 } });
      t.after(() => driver.stop(key));
      await driver.start(key, { triggerInitialRun: !race });
      if (race) {
        assert.equal(delays.at(-1), 3_000, "retry promptly after the racing Run");
        now.value += 3_000;
      } else {
        now.value += 120_000;
        await driver.tick(key);
        assert.equal(driver.status(key)?.limited, true);
        assert.equal(delays.at(-1), 3_480_000, "a due heartbeat cannot spin on a restored review while the quota is exhausted");
        now.value += 3_480_000;
      }
      assert.deepEqual(pending, { pending: true, restored: 1 });
      await driver.tick(key);
      assert.equal(runs.length, 2);
      const review = runs[1];
      assert.deepEqual(review.trigger, { type: "scheduled", reason: "macro_retrospective" });
      assert.equal(pending.pending, false);
      assert.equal(review.signals?.[0].createdAt, now.value);
      assert.deepEqual(JSON.parse(review.signals![0].summary).approachLedger, {
        projectWorkspaceId: "survey", closedStagesWithoutMilestone: 3, totalOnlineMinutes: 38,
        reworkAndUpkeepMinutes: 22, knownCommuteMeters: 1450,
        topLosses: [{ kind: "count", resource: "sample", totalConsumed: 9, meanPerStage: 3 }],
      });
    });
  }

  it("adds per-goal-kind expenditure and the prerequisite-milestone note to the macro retrospective signal", async (t) => {
    const { driver, service, runs } = signalDriverFixture(undefined, {
      continuationState: () => ({ inFlight: null, queued: null }),
    });
    const key = "session-1";
    queueRetrospective(
      service,
      {
        production: { stages: 2, onlineMs: 600_000, knownCommuteM: 300 },
        gathering: { stages: 3, onlineMs: 900_000 },
        exploration: { stages: 0, onlineMs: 0 },
      },
      {
        reaffirmsWithoutMilestone: 2,
        recentStages: [
          { workspaceId: "ws_1", goalKind: "gathering", goal: "Collect base stock", onlineMs: 1_800_000, closed: true },
          { workspaceId: "ws_2", goalKind: "exploration", onlineMs: 600_000, closed: false },
        ],
      }
    );
    t.after(() => driver.stop(key));
    await driver.start(key);
    await driver.tick(key);
    assert.equal(runs.length, 1);
    const summary = JSON.parse(runs[0].signals![0].summary) as {
      readonly approachLedger: {
        readonly byGoalKind: unknown;
        readonly reaffirmsWithoutMilestone?: number;
        readonly recentStages?: unknown;
      };
      readonly note: string;
    };
    assert.equal(summary.approachLedger.reaffirmsWithoutMilestone, 2);
    assert.deepEqual(summary.approachLedger.recentStages, [
      { goalKind: "gathering", goal: "Collect base stock", onlineMinutes: 30, closed: true },
      { goalKind: "exploration", onlineMinutes: 10, closed: false },
    ]);
    assert.deepEqual(summary.approachLedger.byGoalKind, {
      production: {
        stages: 2,
        avgOnlineMinutes: 5,
        avgKnownCommuteMeters: 150,
      },
      gathering: {
        stages: 3,
        avgOnlineMinutes: 5,
        avgKnownCommuteMeters: 0,
      },
    });
    assert.match(
      summary.note,
      /Review cumulative stage expenditure, recentStages, and reaffirmsWithoutMilestone vs milestone progress/
    );
    assert.match(
      summary.note,
      /you may make read-only queries \(resource__query for knowledge\/spatial, or load cognitive-learning for cognitive__analyze\)/
    );
    assert.match(
      summary.note,
      /you may also use skill__author to distill it into a reusable multi-step derived Skill or use reflex__design to mount an event-triggered standing response; creating a Skill or reflex is optional\./
    );
    assert.doesNotMatch(summary.note, /you must use skill__author/);
    assert.doesNotMatch(
      summary.note,
      /Explicit prerequisite milestones \(linked via parentMilestoneId\) count as milestone progress rather than rework\./
    );
    assert.match(
      summary.note,
      /Explicitly audit persisted state:.*removeConstraintIds.*removeAnchorIds.*removeFindingIds.*context__agenda drop\/done.*memory__retire/
    );
    assert.match(
      summary.note,
      /stop calling tools and reply with a brief text summary to end this review turn so action tools resume immediately on the next turn\.$/
    );
    assert.doesNotMatch(summary.note, /blueprint/i);
  });

  it("labels standalone-stage retrospectives with scope instead of a synthetic projectWorkspaceId", async (t) => {
    const { driver, service, runs } = signalDriverFixture(undefined, {
      continuationState: () => ({ inFlight: null, queued: null }),
    });
    const key = "session-1";
    queueRetrospective(
      service,
      { gathering: { stages: 1, onlineMs: 2_276_000 } },
      { projectWorkspaceId: "__standalone__" },
    );
    t.after(() => driver.stop(key));
    await driver.start(key);
    await driver.tick(key);
    assert.equal(runs.length, 1);
    const summary = JSON.parse(runs[0].signals![0].summary) as {
      readonly approachLedger: Record<string, unknown>;
      readonly note: string;
    };
    assert.equal(summary.approachLedger["scope"], "standalone_stages");
    assert.equal("projectWorkspaceId" in summary.approachLedger, false);
    assert.match(summary.note, /no parent horizon:"project" workspace is currently open/);
  });

  it("defers macro retrospective during acute hazard and surfaces project continuity, dropped alternatives, and learning opportunities once safe", async (t) => {
    let safe = false;
    const { driver, service, runs } = signalDriverFixture(undefined, {
      continuationState: () => ({ inFlight: null, queued: null }),
      isRetrospectiveSafeToRun: () => safe,
      retrospectiveContext: async () => ({
        droppedAgendaAlternatives: [
          { id: "ag_4", text: "Craft wool from spider string", note: "Fallback if no sheep" },
        ],
        openLearningOpportunities: [
          { key: "setback:player.death", kind: "setback", severity: "severe", occurrences: 43 },
        ],
        activeReflexCount: 0,
        exploredEnvelope: {
          space: "overworld",
          origin: [0, 64, 0] as const,
          totalHorizontalSectors: 14,
          maxRadiusM: 197,
          bearings: [{ octant: "-Z", maxRadiusM: 197, furthestPosition: [31, 68, -197] as const }],
        },
        stageCurrentMethod: {
          workspaceId: "ws_stage",
          currentMethod: "Search barren ridge for passive mobs",
          methodRevision: 6,
          workspaceRevision: 8,
          stale: true,
        },
        stageConstraints: {
          workspaceId: "ws_stage",
          constraints: [
            { id: "wc_stage_1", text: "Avoid narrow ridge", appliesWhen: "crossing ridge", revisitWhen: "ridge cleared", ageMinutes: 35 },
          ],
        },
        projectConstraints: {
          workspaceId: "ws_project",
          constraints: [
            { id: "wc_proj_1", text: "Carry protective gear", appliesWhen: "entering hazard zone", revisitWhen: "route verified safe", ageMinutes: 90 },
          ],
        },
        projectAnchors: {
          workspaceId: "ws_project",
          anchors: [
            { id: "anc_11", label: "Unverified obsidian", location: "(120,56,141)", space: "overworld", note: "Check if portal", ageMinutes: 40 },
          ],
        },
        projectFindings: {
          workspaceId: "ws_project",
          findings: [
            { id: "wf_2", kind: "inferred", statement: "Old gate at wrong coords", ageMinutes: 50 },
          ],
        },
        openAgendaItems: [
          { id: "ag_10", kind: "goal", horizon: "soon", text: "Return via old gate", note: "Wrong dim coords", due: true },
        ],
        durableDepletions: [
          { resource: "tier1_tool", depletedCount: 7, replacedCount: 7, unitMaxDurability: 250, onlineMinutes: 180 },
          { resource: "tier1_*", depletedCount: 16, replacedCount: 16, itemCount: 4, onlineMinutes: 180 },
        ],
      }),
    });
    const key = "session-1";
    queueRetrospective(service, undefined, {
      expectedStages: 3,
      closedStagesWithoutMilestone: 8,
      idleWaitMs: 720_000,
      projectSinceLastMilestone: {
        onlineMs: 3_600_000,
        approachSwitches: 3,
        setbacks: 12,
        stagesInterruptedBySetback: 4,
        closedStages: 15,
        reworkOnlineMs: 2_100_000,
        idleWaitMs: 1_080_000,
      },
    });
    t.after(() => driver.stop(key));
    await driver.start(key);
    await driver.tick(key);
    assert.equal(runs.length, 0, "must not launch action-paused retrospective while unsafe");
    assert.ok(service.peekMacroRetrospective?.(key), "pending retrospective stays intact while deferred");

    safe = true;
    await driver.tick(key);
    assert.equal(runs.length, 1);
    const parsed = JSON.parse(runs[0].signals![0].summary) as {
      readonly approachLedger: {
        readonly expectedStages?: number;
        readonly stageBudgetOverrunRatio?: number;
        readonly idleWaitMinutes?: number;
        readonly projectSinceLastMilestone?: unknown;
      };
      readonly exploredEnvelope?: unknown;
      readonly durableDepletions?: unknown;
      readonly droppedAgendaAlternatives?: unknown;
      readonly openLearningOpportunities?: unknown;
      readonly activeReflexCount?: number;
      readonly stageCurrentMethod?: unknown;
      readonly stageConstraints?: unknown;
      readonly projectConstraints?: unknown;
      readonly projectAnchors?: unknown;
      readonly projectFindings?: unknown;
      readonly openAgendaItems?: unknown;
      readonly note?: string;
    };
    assert.equal(parsed.approachLedger.expectedStages, 3);
    assert.equal(parsed.approachLedger.stageBudgetOverrunRatio, 2.7);
    assert.equal(parsed.approachLedger.idleWaitMinutes, 12);
    assert.deepEqual(parsed.exploredEnvelope, {
      space: "overworld",
      origin: [0, 64, 0],
      totalHorizontalSectors: 14,
      maxRadiusM: 197,
      bearings: [{ octant: "-Z", maxRadiusM: 197, furthestPosition: [31, 68, -197] }],
    });
    assert.deepEqual(parsed.durableDepletions, [
      { resource: "tier1_tool", depletedCount: 7, replacedCount: 7, unitMaxDurability: 250, onlineMinutes: 180 },
      { resource: "tier1_*", depletedCount: 16, replacedCount: 16, itemCount: 4, onlineMinutes: 180 },
    ]);
    assert.deepEqual(parsed.approachLedger.projectSinceLastMilestone, {
      onlineMinutes: 60,
      approachSwitches: 3,
      setbacks: 12,
      stagesInterruptedBySetback: 4,
      closedStages: 15,
      reworkMinutes: 35,
      idleWaitMinutes: 18,
    });
    assert.deepEqual(parsed.droppedAgendaAlternatives, [
      { id: "ag_4", text: "Craft wool from spider string", note: "Fallback if no sheep" },
    ]);
    assert.deepEqual(parsed.openLearningOpportunities, [
      { key: "setback:player.death", kind: "setback", severity: "severe", occurrences: 43 },
    ]);
    assert.equal(parsed.activeReflexCount, 0);
    assert.deepEqual(parsed.stageCurrentMethod, {
      workspaceId: "ws_stage",
      currentMethod: "Search barren ridge for passive mobs",
      methodRevision: 6,
      workspaceRevision: 8,
      stale: true,
    });
    assert.deepEqual(parsed.stageConstraints, {
      workspaceId: "ws_stage",
      constraints: [
        { id: "wc_stage_1", text: "Avoid narrow ridge", appliesWhen: "crossing ridge", revisitWhen: "ridge cleared", ageMinutes: 35 },
      ],
    });
    assert.deepEqual(parsed.projectConstraints, {
      workspaceId: "ws_project",
      constraints: [
        { id: "wc_proj_1", text: "Carry protective gear", appliesWhen: "entering hazard zone", revisitWhen: "route verified safe", ageMinutes: 90 },
      ],
    });
    assert.deepEqual(parsed.projectAnchors, {
      workspaceId: "ws_project",
      anchors: [
        { id: "anc_11", label: "Unverified obsidian", location: "(120,56,141)", space: "overworld", note: "Check if portal", ageMinutes: 40 },
      ],
    });
    assert.deepEqual(parsed.projectFindings, {
      workspaceId: "ws_project",
      findings: [
        { id: "wf_2", kind: "inferred", statement: "Old gate at wrong coords", ageMinutes: 50 },
      ],
    });
    assert.deepEqual(parsed.openAgendaItems, [
      { id: "ag_10", kind: "goal", horizon: "soon", text: "Return via old gate", note: "Wrong dim coords", due: true },
    ]);
    assert.match(parsed.note ?? "", /Explicitly audit persisted state:.*stageCurrentMethod.*removeConstraintIds.*removeAnchorIds.*removeFindingIds.*memory__retire/);
    assert.match(parsed.note ?? "", /empty or zero yield.*scoped negative finding/);
    assert.match(parsed.note ?? "", /dedicated bounded prerequisite stage/);
    assert.match(parsed.note ?? "", /durableDepletions.*upfront tier, capability, or infrastructure upgrade/);
    assert.match(parsed.note ?? "", /milestoneOps.*parentMilestoneId/);
    assert.match(parsed.note ?? "", /setbacksBySpace.*isolated recent tool friction/);
    assert.match(parsed.note ?? "", /skill__author/);
  });

  it("omits skill__author guidance from macro retrospective note when skillDerivationEnabled is false", async (t) => {
    const { driver, service, runs } = signalDriverFixture(undefined, {
      continuationState: () => ({ inFlight: null, queued: null }),
      retrospectiveContext: async () => ({
        skillDerivationEnabled: false,
        activeReflexCount: 0,
      }),
    });
    const key = "session-1";
    queueRetrospective(service, undefined, { expectedStages: 2, closedStagesWithoutMilestone: 2 });
    t.after(() => driver.stop(key));
    await driver.start(key);
    await driver.tick(key);
    assert.equal(runs.length, 1);
    const parsed = JSON.parse(runs[0].signals![0].summary) as { readonly note?: string };
    assert.doesNotMatch(parsed.note ?? "", /skill__author/);
    assert.match(parsed.note ?? "", /reflex__design/);
  });

  for (const failed of [false, true]) {
    it(`schedules a pending retrospective independently of idle heartbeats (failure limit reached=${failed})`, async (t) => {
      const { driver, service, now, delays, runs } = signalDriverFixture();
      const key = "session-1";
      const pending = queueRetrospective(service);
      const spec = await service.spec(key);
      const port = await service.driverPort(key);
      assert.ok(spec && port);
      service.spec = async () => ({ ...spec, limits: { maxConsecutiveFailedRuns: 1 }, driver: { idleHeartbeatSeconds: 0 } });
      const run = port.runtime.run;
      port.runtime.run = async input => {
        const result = await run(input);
        return failed ? { ...result, status: "failed", endReason: "provider_error" } : result;
      };
      service.driverPort = async () => port;
      service.recordRunFinished = async () => { if (runs.length === 1) pending.pending = true; };
      pending.pending = false;
      t.after(() => driver.stop(key));
      await driver.start(key, { triggerInitialRun: true });
      assert.equal(pending.pending, true);
      const delay = delays.at(-1)!;
      if (failed) assert.ok(delay >= 30_000, "a failure-limited review backs off");
      else assert.ok(delay > 0 && delay <= 3_000, "a new review receives a prompt tick");
      now.value += delay;
      await driver.tick(key);
      assert.equal(pending.pending, failed);
      assert.equal(driver.status(key)?.failureLimited, failed);
      if (!failed) {
        assert.deepEqual(runs[1]?.trigger, { type: "scheduled", reason: "macro_retrospective" });
        assert.equal(delays.at(-1), 30_000, "a completed review leaves idle heartbeats disabled");
      }
    });
  }

  for (const decision of ["plain text", "reaffirm approach"] as const) {
    it(`runs one deliberate macro retrospective with a stable provider prefix and honors ${decision}`, async (t) => {
      const key = "session-1";
      const replies: ModelResponse[] = [];
      const fx = await fixture({ model: () => ({ id: "probe", async generate() { return replies.shift() ?? stopResponse(); } }) });
      t.after(() => fx.cleanup());
      await started(fx, spec({ driver: { idleHeartbeatSeconds: 60, shortActionWaitMs: 2_000 } }));
      await fx.service.markOpeningDelivered(key);
      const port = await fx.service.driverPort(key);
      assert.ok(port);
      const sessionId = port.sessionId;
      const store = createWorkingContextStore({ clock: () => fx.now.value, persistence: createFileWorkingContextPersistence({
        dataDir: join(fx.dataDir, "sessions", key, "workspace"),
      }) });
      const project = await store.create({ sessionId, horizon: "project", goal: "Survey the area", milestones: ["Verify the survey"],
        approach: { summary: "Take measurements", targetMilestoneId: "ms_1", expectedStages: 1 } });
      const openStage = () => store.create({ sessionId, parentWorkspaceId: project.workspaceId,
        horizon: "stage", goalKind: "exploration", summary: "Measure one area", checklist: ["Record the measurement"] });
      const finishStage = async (stage: Awaited<ReturnType<typeof openStage>>) => {
        await fx.service.recordRunFinished(key);
        fx.now.value += 1_000;
        await store.update({ sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
          lifecycle: "closed", checklistOps: [{ op: "mark_done", id: stage.checklist![0].id }], operationId: "close-" + stage.workspaceId });
        await fx.service.recordRunFinished(key);
      };
      for (let n = 0; n < 3; n++) await finishStage(await openStage());
      const active = await openStage();
      await fx.service.recordRunFinished(key);
      const parent = await store.get(sessionId, project.workspaceId);
      assert.ok(parent);
      await port.runtime.run({ trigger: { type: "scheduled", reason: "idle_heartbeat" } });
      const normal = fx.requests.at(-1)!;
      const dispatch = ["skill__execute", "skill__sequence", "skill__queue_next"];
      const move = { skill: "grid.move_step", inputs: { target: "east" } };
      if (decision === "reaffirm approach") {
        replies.push({ ...stopResponse(), finishReason: "tool_calls", toolCalls: [
          ...dispatch.map(name => ({ id: name, name, arguments: name === "skill__sequence" ? { steps: [{ id: "move", ...move }] } : move })),
          { id: "reaffirm", name: "context__workspace", arguments: { operation: "update", workspaceId: parent.workspaceId,
            expectedRevision: parent.revision, reaffirmApproach: true } },
        ] });
      }
      const before = fx.requests.length;
      await fx.driver.start(key);
      const review = fx.requests[before];
      assert.equal(review?.model, "deliberate-model");
      const tail = review.messages.find(message => message.role === "user" && message.content?.includes("from macro_retrospective (event"))?.content;
      assert.ok(tail);
      assert.match(tail, /<runtime_context>/);
      const summary = tail.match(/from macro_retrospective \(event[^\n]*\n([^\n]+)/)?.[1];
      assert.ok(summary);
      const parsedSummary = JSON.parse(summary) as {
        readonly note?: string;
        readonly parentProject?: { readonly workspaceId: string; readonly revision: number; readonly approachId?: string };
      };
      assert.partialDeepStrictEqual(parsedSummary, {
        fact: "macro_retrospective", actionDispatchPausedForThisTurn: true, triggerReasons: ["expected_stages_exceeded"],
        parentProject: { workspaceId: parent.workspaceId, revision: parent.revision, approachId: "app_1" },
        approachLedger: { projectWorkspaceId: parent.workspaceId, approachId: "app_1", targetMilestoneId: "ms_1",
          closedStagesWithoutMilestone: 3, totalOnlineMinutes: 0, reworkAndUpkeepMinutes: 0, knownCommuteMeters: 0, topLosses: [] },
      });
      const lastReviewUserMsg = review.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
      assert.match(
        lastReviewUserMsg,
        new RegExp(`\\[signal:session\\.macro-retrospective-gate\\][\\s\\S]*workspaceId=${parent.workspaceId}[\\s\\S]*revision=${parent.revision}`),
        "volatile tail carries per-step macro retrospective gate with parent project target",
      );
      assert.match(
        parsedSummary.note ?? "",
        /Explicitly audit persisted state:.*removeConstraintIds.*removeAnchorIds.*removeFindingIds.*context__agenda drop\/done.*memory__retire.*promoteToParent:true/,
      );
      assert.doesNotMatch(parsedSummary.note ?? "", /blueprint/i);
      const system = (request: ModelRequest) => request.messages.filter(m => m.role === "system").map(m => m.content);
      assert.ok(system(normal)[0]);
      assert.equal(JSON.stringify(system(review)), JSON.stringify(system(normal)), "system prompt bytes");
      assert.equal(JSON.stringify(review.tools), JSON.stringify(normal.tools), "ordered tool schema bytes");
      assert.ok(dispatch.every(name => review.tools.some(tool => tool.name === name)));
      if (decision === "reaffirm approach") {
        const results = fx.requests.at(-1)!.messages.filter(message => message.role === "tool");
        for (const name of dispatch) assert.match(results.find(m => m.toolCallId === name)?.content ?? "", /macro_retrospective turn:/, name);
      } else {
        assert.equal(fx.requests.length, before + 1, "plain text ends the review after one model call");
      }
      const after = await store.get(sessionId, parent.workspaceId);
      assert.deepEqual(after?.milestones, parent.milestones);
      assert.equal(after?.goal, parent.goal);
      assert.equal(after?.approach?.id, parent.approach?.id);
      assert.equal(after?.approach?.reaffirmedAt !== undefined, decision === "reaffirm approach");
      assert.deepEqual(await fx.service.workspace(key), active);
      assert.equal(fx.skillCalls.count, 0);
      assert.equal(fx.timers.at(-1)?.delayMs, 3_000);
      replies.push(toolCall("followup", "skill__execute", move));
      fx.now.value += 3_000;
      await fx.driver.tick(key);
      assert.equal(fx.skillCalls.count, 1, "dispatch is available on the first follow-up");
      const followupUserText = fx.requests
        .at(-1)!
        .messages.filter((m) => m.role === "user")
        .map((m) => m.content ?? "")
        .join("\n");
      assert.doesNotMatch(
        followupUserText,
        /session\.macro-retrospective-gate/,
        "macro retrospective volatile gate disappears on normal follow-up turn",
      );
      for (const sinceReview of [1, 2]) {
        await finishStage(sinceReview === 1 ? active : await openStage());
        assert.equal(fx.service.peekMacroRetrospective?.(key), undefined, `cooldown after ${sinceReview} stages`);
      }
    });
  }

  it("allows the next Run to dispatch while the driver records the finished retrospective", async (t) => {
    const key = "session-1";
    const replies = [stopResponse(), toolCall("move", "skill__execute", { skill: "grid.move_step", inputs: { target: "east" } })];
    const fx = await fixture({ model: () => ({ id: "probe", async generate() { return replies.shift() ?? stopResponse(); } }) });
    t.after(() => fx.cleanup());
    await started(fx, spec({ driver: { idleHeartbeatSeconds: 60, shortActionWaitMs: 2_000 } }));
    await fx.service.markOpeningDelivered(key);
    const port = await fx.service.driverPort(key);
    assert.ok(port);
    const service = { ...fx.service, async recordRunFinished() {
      // The runtime accepts independent Runs as soon as the preceding Run releases its lock.
      await port.runtime.run({ trigger: { type: "user_input", content: "Move east." } });
    } };
    queueRetrospective(service);
    const driver = createSessionDriver({ service, wakeups: fx.wakeups, clock: () => fx.now.value,
      timer: { schedule: () => () => undefined } });
    t.after(() => driver.stop(key));
    await driver.start(key);
    assert.equal(fx.skillCalls.count, 1);
  });

  it("runs the macro retrospective before a deferred execution notice and delivers the notice afterwards", async (t) => {
    const key = "session-1";
    const fx = await fixture();
    t.after(() => fx.cleanup());
    await started(fx, spec({ driver: { idleHeartbeatSeconds: 60, shortActionWaitMs: 2_000 } }));
    await fx.service.markOpeningDelivered(key);
    const port = await fx.service.driverPort(key);
    assert.ok(port);
    const sessionId = port.sessionId;
    // The Driver is already active, so its deferral predicate is registered
    // before the scheduled turn becomes ready.
    await fx.driver.start(key);

    const store = createWorkingContextStore({ clock: () => fx.now.value, persistence: createFileWorkingContextPersistence({
      dataDir: join(fx.dataDir, "sessions", key, "workspace"),
    }) });
    const project = await store.create({ sessionId, horizon: "project", goal: "Survey the area", milestones: ["Verify the survey"],
      approach: { summary: "Take measurements", targetMilestoneId: "ms_1", expectedStages: 1 } });
    const openStage = () => store.create({ sessionId, parentWorkspaceId: project.workspaceId,
      horizon: "stage", goalKind: "exploration", summary: "Measure one area", checklist: ["Record the measurement"] });
    const finishStage = async (stage: Awaited<ReturnType<typeof openStage>>) => {
      await fx.service.recordRunFinished(key);
      fx.now.value += 1_000;
      await store.update({ sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
        lifecycle: "closed", checklistOps: [{ op: "mark_done", id: stage.checklist![0].id }], operationId: "close-" + stage.workspaceId });
      await fx.service.recordRunFinished(key);
    };
    for (let n = 0; n < 3; n++) await finishStage(await openStage());
    await openStage();
    await fx.service.recordRunFinished(key);
    assert.notEqual(fx.service.peekMacroRetrospective?.(key), undefined, "the retrospective is armed");

    const deferred = await port.runtime.publishEvent({
      signal: {
        id: "evt_execution_completed",
        sessionId,
        gameId: "game_1",
        source: "execution",
        category: "execution",
        type: "execution_completed",
        urgency: "normal",
        handlingHint: "fast_wakeup",
        summary: "Execution exec_1 completed.",
        timestamp: fx.now.value,
        payload: { executionId: "exec_1" },
        evidence: { source: "direct_observation" },
      },
    });
    assert.equal(deferred.decision?.deferred, true, "the non-urgent notice defers for the scheduled turn");
    assert.equal(deferred.wakeup, undefined);

    await waitFor(() => fx.requests.length >= 1, "macro retrospective request");
    assert.equal(fx.requests[0]?.model, "deliberate-model");
    assert.ok(
      fx.requests[0]?.messages.some(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.includes("from macro_retrospective (event")
      ),
      "the scheduled review runs before the deferred notice"
    );

    await waitFor(() => fx.requests.length >= 2, "deferred notice wakeup request");
    assert.ok(
      fx.requests.slice(1).some((request) =>
        JSON.stringify(request).includes("Execution exec_1 completed.")
      ),
      "the deferred notice is delivered after the review"
    );
    assert.equal(await port.runtime.getPendingEventCount(sessionId), 0);
  });

  for (const busy of [false, true]) {
    it(busy
      ? "defers peer chat during execution and skips a redundant wakeup after completion delivers it"
      : "wakes an idle Session on peer chat in fast mode before its heartbeat", async () => {
      const events = new EventEmitter();
      let receive: Parameters<AdapterEventSource["source"]["subscribe"]>[0] | undefined;
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      const move = withContentHash(gridworldBaseDefinitionFor("grid.move_step"));
      let modelCalls = 0;
      const fx = await fixture({
        eventSource: {
          source: {
            id: "test-chat",
            async subscribe(listener) {
              receive = listener;
              return () => { receive = undefined; };
            },
          },
          createNormalizer: (sessionId) => ({
            normalize: (payload) => ({
              id: "chat-1",
              sessionId,
              gameId: "gridworld",
              source: "test-chat",
              category: "chat",
              type: "chat.message",
              urgency: "low",
              summary: "A player spoke.",
              timestamp: 1_000,
              handlingHint: "passive",
              payload,
            }),
          }),
        },
        beforeInvoke: async () => { await held; },
        model: () => ({
          id: "fake",
          async generate() {
            modelCalls += 1;
            events.emit("model");
            if (busy && modelCalls === 1) {
              return toolCall("c1", "skill__execute", {
                skill: { namespace: move.namespace, skillId: move.skillId, version: move.version, contentHash: move.contentHash },
                inputs: { target: "east" },
              });
            }
            return stopResponse();
          },
        }),
      });
      try {
        await started(fx);
        await fx.driver.start("session-1", { triggerInitialRun: busy });
        const port = await fx.service.driverPort("session-1");
        assert.ok(port);
        assert.equal((await port.runtime.getSessionStatus(port.sessionId)).runningExecutionIds?.length, busy ? 1 : 0);
        assert.ok(receive, "the game event source is subscribed");
        const beforeChat = fx.requests.length;

        if (busy) {
          await receive({ username: "Ada", text: "A bridge is open." });
          await fx.driver.tick("session-1");
          assert.equal(fx.requests.length, beforeChat, "peer chat cannot wake during execution");

          const finished = once(events, "finished", { signal: AbortSignal.timeout(5_000) });
          const unsubscribe = port.observer.subscribe((event) => {
            if (event.kind === "wakeup_run_finished") events.emit("finished");
          });
          try {
            release();
            await finished;
            await fx.driver.tick("session-1");
          } finally {
            unsubscribe();
          }
          assert.match(requestText(fx, beforeChat), /execution_completed/);
          assert.match(requestText(fx, beforeChat), /Untrusted external & peer messages.*Ada: A bridge is open\./);
          assert.equal(fx.requests.length, beforeChat + 1);
        } else {
          fx.now.value += 1_000;
          const called = once(events, "model", { signal: AbortSignal.timeout(5_000) });
          await receive({ username: "Ada", text: "A bridge is open." });
          await called;
          await fx.driver.tick("session-1");
          assert.equal(fx.requests.length, beforeChat + 1, "peer chat resets the due idle heartbeat");
          assert.equal(fx.requests[beforeChat]?.model, "fast-model");
          assert.match(requestText(fx, beforeChat), /Scheduled trigger: peer_chat/);
          assert.match(requestText(fx, beforeChat), /Untrusted external & peer messages.*Ada: A bridge is open\./);
        }
      } finally {
        release();
        await fx.cleanup();
      }
    });
  }

  for (const reason of ["active Run race", "hourly Run limit"] as const) {
    it(`restores the peer chat wakeup after an ${reason}`, async (t) => {
      const race = reason === "active Run race";
      const { driver, now, runs, service } = signalDriverFixture(
        race ? new Error("session already has an active run") : undefined
      );
      const readSpec = service.spec;
      if (!race) {
        service.spec = async (sessionKey) => {
          const session = await readSpec(sessionKey);
          assert.ok(session);
          return { ...session, limits: { maxRunsPerHour: 1 } };
        };
      }
      let notify: ((sessionKey: string) => void) | undefined;
      let pending = true;
      let restored = 0;
      service.subscribePeerChatTriggers = (_sessionKey, listener) => {
        notify = listener;
        return () => { notify = undefined; };
      };
      service.consumePeerChatWakeup = () => {
        const eligible = pending;
        pending = false;
        return {
          eligible,
          restore() {
            pending = true;
            restored += 1;
          },
        };
      };

      const sessionKey = "session-1";
      t.after(() => driver.stop(sessionKey));
      await driver.start(sessionKey, { triggerInitialRun: !race });
      assert.ok(notify);
      notify(sessionKey);
      // Drain the notification tick and give a skipped Run a chance to retry.
      await driver.tick(sessionKey);
      if (!race) {
        assert.equal(runs.length, 1, "peer chat must respect the hourly limit");
        assert.ok(pending);
        now.value += 3_600_000;
        await driver.tick(sessionKey);
      }
      assert.ok(restored >= 1);
      assert.equal(runs.length, 2);
      assert.deepEqual(runs[1]?.trigger, { type: "scheduled", reason: "peer_chat" });
      assert.equal(pending, false);
      await driver.stop(sessionKey);
      assert.equal(notify, undefined);
    });
  }

  it("starts with the opening input exactly once", async () => {
    const fx = await fixture();
    try {
      await started(fx, spec({ brief: { goal: { description: "Explore." } } }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      assert.match(requestText(fx, 0), /operator_suggested_goal/);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      assert.notEqual(await fx.service.driverPort("session-1"), null);
    } finally {
      await fx.cleanup();
    }
  });

  it("injects host observations into opening and heartbeat Runs", async () => {
    const fx = await fixture({
      observations: () => [
        {
          id: "obs-seen",
          summary: "Seen entities: cow",
          observedAt: 1_000,
        },
        {
          id: "obs-heard",
          summary: "Heard protocol sounds: ghast",
          observedAt: 1_000,
        },
      ],
    });
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      const opening = requestText(fx, 0);
      assert.equal(occurrences(opening, "Seen entities: cow"), 1);
      assert.equal(occurrences(opening, "Heard protocol sounds: ghast"), 1);

      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      const heartbeat = requestText(fx, 1);
      assert.equal(occurrences(heartbeat, "Seen entities: cow"), 1);
      assert.equal(occurrences(heartbeat, "Heard protocol sounds: ghast"), 1);
    } finally {
      await fx.cleanup();
    }
  });

  it("runs an Agent wakeup with the note verbatim", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.wakeups.schedule("session-1", {
        id: "w1",
        at: 2_000,
        scheduledAt: 1_500,
        note: "check the token",
      });
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      assert.match(requestText(fx, 1), /Scheduled trigger: agent_wakeup/);
      assert.match(requestText(fx, 1), /check the token/);
      assert.equal(await fx.wakeups.read("session-1"), null);
      assert.equal(fx.skillCalls.count, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("emits only factual heartbeat signals and backs off", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      const facts = heartbeatFacts(fx, 1);
      assert.deepEqual(facts, {
        idleSeconds: 1,
        lastRunEndedAt: new Date(1_000).toISOString(),
        scheduledWakeup: null,
        adapterHealth: { state: "ready", since: 1_000 },
      });
      for (const forbidden of ["goal", "should", "try", "next"]) {
        assert.equal(JSON.stringify(facts).includes(forbidden), false, forbidden);
      }
      fx.now.value = 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      fx.now.value = 5_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 3);
      assert.equal(fx.skillCalls.count, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps heartbeat and pre-plan signal IDs stable across successive Runs", async (t) => {
    const { driver, now, executionIds, runs } = signalDriverFixture();
    t.after(() => driver.stop("session-1"));
    await driver.start("session-1");

    for (const at of [2_000, 4_000]) {
      now.value = at;
      await driver.tick("session-1");
    }
    for (const id of ["execution-1", "execution-2"]) {
      executionIds[0] = id;
      await driver.tick("session-1");
      now.value += 45_000;
      await driver.tick("session-1");
    }

    const ticks = runs.flatMap(({ signals }) => signals ?? []);
    assert.deepEqual(ticks.map(({ id, createdAt }) => [id, createdAt]), [
      ["session:session-1:idle_heartbeat", 2_000],
      ["session:session-1:idle_heartbeat", 4_000],
      ["session:session-1:pre_plan", 49_000],
      ["session:session-1:pre_plan", 94_000],
    ]);
  });

  it("delivers the newest signal per ID when retrying pending signals", async (t) => {
    const { driver, now, arrivals, runs } = signalDriverFixture(
      new Error("session already has an active run")
    );
    t.after(() => driver.stop("session-1"));
    await driver.start("session-1");
    const older = {
      id: "reading",
      kind: "observation" as const,
      summary: "old",
      createdAt: 1_000,
    };
    const latest = { ...older, summary: "latest", createdAt: 1_900 };
    const pendingTie = { ...older, id: "tied-reading", summary: "pending" };
    const serviceTie = { ...pendingTie, summary: "from service" };
    const other = { ...older, id: "another-reading" };
    const serviceHeartbeat = {
      id: "session:session-1:idle_heartbeat",
      kind: "event" as const,
      source: "service",
      summary: "service copy",
      createdAt: 4_000,
    };
    arrivals.push(older, latest, pendingTie, {
      ...serviceHeartbeat,
      summary: "pending heartbeat",
      createdAt: 1_000,
    });
    now.value = 2_000;
    await driver.tick("session-1");
    arrivals.push(
      { ...older, createdAt: 1_500 },
      serviceTie,
      serviceHeartbeat,
      other
    );
    now.value = 4_000;
    await driver.tick("session-1");

    assert.equal(runs.length, 2);
    const delivered = runs[1].signals ?? [];
    assert.deepEqual(
      delivered.filter(({ id }) => id !== serviceHeartbeat.id),
      [latest, serviceTie, other],
      "newest observation wins, with service ahead of pending on ties"
    );
    assert.deepEqual(
      delivered
        .filter(({ id }) => id === serviceHeartbeat.id)
        .map(({ source, createdAt }) => [source, createdAt]),
      [["idle_heartbeat", 4_000]],
      "current Run input wins its tie with the service"
    );
  });

  it("delivers a continuation result in place of its pending start and keeps other starts", async (t) => {
    const { driver, now, arrivals, runs } = signalDriverFixture(new Error("session already has an active run"));
    t.after(() => driver.stop("session-1"));
    await driver.start("session-1");
    const start = {
      id: "continuation:started:queued:1:1500", kind: "event" as const,
      source: "continuation", summary: "Dispatched", createdAt: 1_500,
    };
    arrivals.push(start);
    now.value = 2_000;
    await driver.tick("session-1");

    const terminal = {
      ...start, id: "continuation:terminal:queued:1:6",
      source: "continuation_result", summary: "Finished", createdAt: 3_000,
    };
    const active = { ...start, id: "continuation:started:queued:10:3000", createdAt: 3_000 };
    arrivals.push(terminal, active, { ...start, id: "continuation:started:queued:1:1501" });
    now.value = 4_000;
    await driver.tick("session-1");

    assert.deepEqual(runs[1]?.signals, [terminal, active]);
  });

  it("reports a missed wakeup without replaying it", async () => {
    const fx = await fixture();
    try {
      await fx.wakeups.schedule("session-1", {
        id: "w-missed",
        at: 500,
        scheduledAt: 100,
      });
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      assert.match(requestText(fx, 0), /missed_while_offline/);
      assert.equal(await fx.wakeups.read("session-1"), null);
      assert.equal(fx.driver.status("session-1")?.pendingMissedWakeups, 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("stops scheduling when the run limit is reached", async () => {
    const fx = await fixture();
    try {
      await started(fx, spec({ limits: { maxRunsPerHour: 1 } }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      fx.now.value = 10_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
      assert.equal(fx.driver.status("session-1")?.limited, true);
      await fx.service.pause("session-1");
      await fx.service.resume("session-1");
      fx.now.value = 5_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.service.drainSignals("session-1").length > 0, true);
    } finally {
      await fx.cleanup();
    }
  });

  it("ignores ticks, stops and status for unknown Sessions", async () => {
    const fx = await fixture();
    try {
      await fx.driver.tick("missing");
      await fx.driver.stop("missing");
      assert.equal(fx.driver.status("missing"), null);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not fire a due wakeup over the run limit", async () => {
    const fx = await fixture();
    try {
      await started(fx, spec({ limits: { maxRunsPerHour: 1 } }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.wakeups.schedule("session-1", {
        id: "w-limit",
        at: 2_000,
        scheduledAt: 1_500,
      });
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
      assert.equal(fx.driver.status("session-1")?.limited, true);
      assert.notEqual(await fx.wakeups.read("session-1"), null);
    } finally {
      await fx.cleanup();
    }
  });

  it("uses the default timer when none is injected", async () => {
    const fx = await fixture({ useDefaultTimer: true });
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.driver.stop("session-1");
    } finally {
      await fx.cleanup();
    }
  });

  it("re-arms through the timer callback and resets backoff after a tool call", async () => {
    const responses: ModelResponse[] = [
      toolCall("call-1", "capability__list", { query: "grid" }),
      stopResponse(),
      stopResponse(),
    ];
    let index = 0;
    const fx = await fixture({
      model: () => ({
        id: "scripted",
        async generate(): Promise<ModelResponse> {
          const response = responses[index] ?? stopResponse();
          index += 1;
          return response;
        },
      }),
    });
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 2);
      // Let any observer-driven tick settle, then invoke the live timer. A
      // cancelled timer can remain in the recorded list.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const scheduled = [...fx.timers]
        .reverse()
        .find((entry) => !entry.cancelled);
      assert.ok(scheduled);
      fx.now.value = 2_000;
      scheduled.callback();
      const deadline = Date.now() + 2_000;
      while (fx.requests.length < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fx.requests.length, 3);
      await fx.service.pause("session-1");
      await fx.driver.tick("session-1");
      const pausedTimers = fx.timers.filter(
        (entry) => entry.delayMs === 5_000 && !entry.cancelled
      );
      assert.equal(pausedTimers.length > 0, true);
      pausedTimers[pausedTimers.length - 1].callback();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await fx.service.resume("session-1");
      await fx.driver.tick("session-1");
      await fx.driver.stop("session-1");
    } finally {
      await fx.cleanup();
    }
  });

  it("runs a wakeup without a note and notifies only its own Session", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.wakeups.schedule("session-2", {
        id: "other",
        at: 2_000,
        scheduledAt: 1_500,
      });
      await fx.wakeups.schedule("session-1", {
        id: "w-note-less",
        at: 2_000,
        scheduledAt: 1_500,
      });
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      assert.match(requestText(fx, 1), /Scheduled trigger: agent_wakeup/);
    } finally {
      await fx.cleanup();
    }
  });

  it("disables the idle heartbeat when the interval is zero", async () => {
    const fx = await fixture();
    try {
      await started(fx, spec({ driver: { idleHeartbeatSeconds: 0 } }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      fx.now.value = 100_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it("starts without an opening run once the brief was delivered", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.service.markOpeningDelivered("session-1");
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 0);
      fx.now.value = 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it("uses the default clock and tolerates a deleted record", async () => {
    const fx = await fixture();
    try {
      const defaults = createSessionDriver({
        service: fx.service,
        wakeups: fx.wakeups,
      });
      assert.equal(defaults.status("missing"), null);
      await defaults.stop("missing");
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await unlink(
        join(fx.dataDir, "sessions", "session-1", "state.json")
      );
      await fx.driver.tick("session-1");
    } finally {
      await fx.cleanup();
    }
  });

  it("uses the default heartbeat interval and tolerates a missing spec", async () => {
    const fx = await fixture();
    try {
      await started(fx, spec({ driver: {} }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await unlink(join(fx.dataDir, "sessions", "session-1", "spec.json"));
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it("survives a failing tick and keeps the chain usable", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      await mkdir(join(fx.dataDir, "sessions", "session-1", "wakeup.json"), {
        recursive: true,
      });
      await assert.rejects(() => fx.driver.tick("session-1"));
      const pendingTimer = fx.timers[fx.timers.length - 1];
      assert.ok(pendingTimer);
      pendingTimer.callback();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.notEqual(fx.driver.status("session-1")?.lastError, null);
      await rm(join(fx.dataDir, "sessions", "session-1", "wakeup.json"), {
        recursive: true,
        force: true,
      });
      await writeFile(
        join(fx.dataDir, "sessions", "session-1", "wakeup.json"),
        "null",
        "utf8"
      );
      await fx.driver.tick("session-1");
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps a wakeup the Agent scheduled during its own wakeup Run", async () => {
    let index = 0;
    const fx = await fixture({
      model: () => ({
        id: "rescheduling",
        async generate(): Promise<ModelResponse> {
          index += 1;
          if (index === 2) {
            await fx.wakeups.schedule("session-1", {
              id: "w-new",
              at: 9_000,
              scheduledAt: 2_000,
            });
          }
          return stopResponse();
        },
      }),
    });
    try {
      await started(fx);
      await fx.driver.start("session-1");
      await fx.wakeups.schedule("session-1", {
        id: "w-old",
        at: 2_000,
        scheduledAt: 1_500,
      });
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal((await fx.wakeups.read("session-1"))?.id, "w-new");
    } finally {
      await fx.cleanup();
    }
  });

  it("does not mark the brief delivered when the opening Run fails", async () => {
    const fx = await fixture({
      model: () => ({
        id: "failing",
        async generate(): Promise<ModelResponse> {
          throw new Error("provider down");
        },
      }),
    });
    try {
      await started(fx, spec({ brief: { goal: { description: "Explore." } } }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      const opening = await fx.service.openingRunInput("session-1");
      assert.ok(opening);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not mark the brief delivered when the opening Run is interrupted", async () => {
    let modelStarted: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      modelStarted = resolve;
    });
    const fx = await fixture({
      model: () => ({
        id: "hanging-opening",
        generate: () => {
          modelStarted();
          return new Promise<ModelResponse>(() => undefined);
        },
      }),
    });
    try {
      await started(fx, spec({ brief: { goal: { description: "Explore." } } }));
      await fx.driver.start("session-1", { waitForFirstRun: false });
      await gate;
      await fx.service.pause("session-1", { interrupt: true });
      await fx.driver.stop("session-1", { timeoutMs: 1_000 });
      const state = await fx.service.get("session-1");
      assert.equal(state?.phase, "paused");
      assert.equal(state?.briefDelivered, false);
    } finally {
      await fx.cleanup();
    }
  });

  it("stops re-injecting the goal after the Agent closes the Workspace", async () => {
    const fx = await fixture();
    try {
      await started(
        fx,
        spec({ brief: { goal: { description: "Explore the north edge." } } })
      );
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      const store = (
        await import("@ludensagent/core/context-state")
      ).createWorkingContextStore({
        persistence: (
          await import("@ludensagent/core/context-state")
        ).createFileWorkingContextPersistence({
          dataDir: join(fx.dataDir, "sessions", "session-1", "workspace"),
        }),
        clock: () => fx.now.value,
      });
      const port = await fx.service.driverPort("session-1");
      assert.ok(port);
      const active = await store.getActive(port.sessionId);
      assert.ok(active);
      await store.setLifecycle({
        sessionId: port.sessionId,
        workspaceId: active.workspaceId,
        expectedRevision: active.revision,
        operationId: "agent-close",
        lifecycle: "closed",
      });
      fx.now.value = 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      assert.equal(await store.getActive(port.sessionId), null);
      await fx.service.close();
      fx.now.value = 3_000;
      const next = fx.newService();
      fx.service = next;
      await next.restore("session-1");
      const nextDriver = createSessionDriver({
        service: next,
        wakeups: fx.wakeups,
        clock: () => fx.now.value,
        timer: { schedule: () => () => undefined },
      });
      await nextDriver.start("session-1");
      assert.equal(await next.openingRunInput("session-1"), null);
      fx.now.value = 4_000;
      await nextDriver.tick("session-1");
      assert.equal(fx.requests.length, 3);
      assert.equal(
        requestText(fx, 2).includes("[operator_suggested] "),
        false
      );
      await nextDriver.stop("session-1");
    } finally {
      await fx.cleanup();
    }
  });

  it("resumes scheduling from the persisted last Run end", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.driver.stop("session-1");
      fx.now.value = 2_000;
      assert.equal(
        (await fx.service.get("session-1"))?.lastRunEndedAt,
        1_000
      );
      await fx.driver.start("session-1");
      await fx.driver.tick("session-1");
      await fx.service.pause("session-1");
      await fx.driver.tick("session-1");
      await mkdir(join(fx.dataDir, "sessions", "session-1", "wakeup.json"), {
        recursive: true,
      });
      const pausedTimer = fx.timers[fx.timers.length - 1];
      assert.ok(pausedTimer);
      pausedTimer.callback();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      await fx.cleanup();
    }
  });

  it("stops retrying after the consecutive failure limit", async () => {
    const fx = await fixture({
      model: () => ({
        id: "failing",
        async generate(): Promise<ModelResponse> {
          throw new Error("provider down");
        },
      }),
    });
    try {
      await started(
        fx,
        spec({ limits: { maxConsecutiveFailedRuns: 1 } })
      );
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      fx.now.value = 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
      assert.equal(fx.driver.status("session-1")?.limited, true);
      await fx.service.pause("session-1");
      await fx.service.resume("session-1");
      fx.now.value = 5_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.service.drainSignals("session-1").length > 0, true);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not start an opening Run while the Session is paused", async () => {
    const fx = await fixture();
    try {
      await started(fx, spec({ brief: { goal: { description: "Explore." } } }));
      await fx.service.pause("session-1");
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 0);
      await fx.service.resume("session-1");
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
    } finally {
      await fx.cleanup();
    }
  });

  it("flushes learning before scheduling a Run", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      let calls = 0;
      fx.service.flushLearning = async () => {
        calls += 1;
      };
      await fx.driver.start("session-1");
      assert.ok(calls > 0);
    } finally {
      await fx.cleanup();
    }
  });

  it("records a tool-observer tick failure without losing the run", async () => {
    const fx = await fixture({
      model: () => ({
        id: "tool-call",
        async generate(): Promise<ModelResponse> {
          await mkdir(join(fx.dataDir, "sessions", "session-1", "wakeup.json"), {
            recursive: true,
          });
          return toolCall("call-1", "capability__list", { query: "grid" });
        },
      }),
    });
    try {
      await started(fx);
      await fx.driver.start("session-1").catch(() => undefined);
      const deadline = Date.now() + 2_000;
      while (
        fx.driver.status("session-1")?.lastError == null &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.notEqual(fx.driver.status("session-1")?.lastError, null);
    } finally {
      await fx.cleanup();
    }
  });

  it("skips a heartbeat while another Run is active", async () => {
    let call = 0;
    const fx = await fixture({
      model: () => ({
        id: "mixed",
        async generate(): Promise<ModelResponse> {
          call += 1;
          if (call === 1) {
            return stopResponse();
          }
          return new Promise<ModelResponse>(() => undefined);
        },
      }),
    });
    try {
      await started(fx);
      await fx.driver.start("session-1");
      const port = await fx.service.driverPort("session-1");
      assert.ok(port);
      const hanging = port.runtime
        .run({ trigger: { type: "user_input", content: "work" } })
        .catch(() => undefined);
      const deadline = Date.now() + 2_000;
      while (fx.requests.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(fx.requests.length, 2);
      fx.now.value = 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      await fx.service.pause("session-1", { interrupt: true });
      await hanging;
    } finally {
      await fx.cleanup();
    }
  });

  it("requeues facts when a Run cannot be recorded", async () => {
    const fx = await fixture();
    try {
      await started(
        fx,
        spec({ brief: { goal: { description: "Explore." } } })
      );
      const failing = createSessionDriver({
        service: {
          ...fx.service,
          async recordRunFinished() {
            throw new Error("record failed");
          },
        },
        wakeups: fx.wakeups,
        clock: () => fx.now.value,
        timer: { schedule: () => () => undefined },
      });
      await assert.rejects(() => failing.start("session-1"), /record failed/);
      assert.equal(fx.requests.length, 1);

      await fx.service.markOpeningDelivered("session-1");
      const failingLater = createSessionDriver({
        service: {
          ...fx.service,
          async recordRunFinished() {
            throw new Error("record failed");
          },
        },
        wakeups: fx.wakeups,
        clock: () => fx.now.value,
        timer: { schedule: () => () => undefined },
      });
      fx.now.value = 3_000;
      await failingLater.start("session-1");
      fx.now.value = 4_000;
      await assert.rejects(
        () => failingLater.tick("session-1"),
        /record failed/
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("does not open a delivered brief over an active Run", async () => {
    const fx = await fixture({
      model: () => ({
        id: "hanging",
        async generate(): Promise<ModelResponse> {
          return new Promise<ModelResponse>(() => undefined);
        },
      }),
    });
    try {
      await started(
        fx,
        spec({ brief: { goal: { description: "Explore." } } })
      );
      const port = await fx.service.driverPort("session-1");
      assert.ok(port);
      const hanging = port.runtime
        .run({ trigger: { type: "user_input", content: "work" } })
        .catch(() => undefined);
      const deadline = Date.now() + 2_000;
      while (fx.requests.length < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      assert.equal(fx.driver.status("session-1")?.runsThisWindow, 0);
      await fx.service.pause("session-1", { interrupt: true });
      await hanging;
    } finally {
      await fx.cleanup();
    }
  });

  async function modeOf(fx: Fixture): Promise<string | undefined> {
    const port = await fx.service.driverPort("session-1");
    assert.ok(port);
    const status = await port.runtime.getSessionStatus(port.sessionId);
    return status.currentReasoningMode;
  }

  it("inherits a reasoning override only for two modes using the same model", () => {
    const disabled = { enabled: false };
    const enabled = { enabled: true };
    const high = { enabled: true, effort: "high" } as const;
    const cases = [
      {
        label: "shared model, only fast specifies reasoning",
        models: { fastTemplate: { reasoning: disabled } },
        expected: [disabled, disabled],
      },
      {
        label: "shared model, only deliberate specifies reasoning, fast has its own context",
        models: {
          fastTemplate: { context: DEFAULT_FAST_REASONING_TEMPLATE.context },
          deliberateTemplate: { reasoning: high },
        },
        expected: [high, high],
      },
      {
        label: "shared model, both specify reasoning",
        models: {
          fastTemplate: { reasoning: high },
          deliberateTemplate: { reasoning: disabled },
        },
        expected: [high, disabled],
      },
      {
        label: "shared model, neither specifies reasoning",
        models: {},
        expected: [disabled, enabled],
      },
      {
        label: "distinct models, only fast specifies reasoning",
        models: { deliberate: "other", fastTemplate: { reasoning: high } },
        expected: [high, enabled],
      },
      {
        label: "distinct models, only deliberate specifies reasoning",
        models: { deliberate: "other", deliberateTemplate: { reasoning: high } },
        expected: [disabled, high],
      },
    ];
    for (const { label, models, expected } of cases) {
      const { fast, deliberate } = buildSessionReasoningProfiles({
        provider: { providerId: "fake" },
        fast: "shared",
        deliberate: "shared",
        ...models,
      });
      assert.deepEqual([fast.reasoning, deliberate.reasoning], expected, label);
    }
  });

  it("uses the trigger defaults for the two minds", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(await modeOf(fx), "deliberate");
      assert.equal(
        fx.service.lastModeDecision("session-1")?.source,
        "runtime"
      );
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(await modeOf(fx), "fast");
      assert.equal(
        fx.service.lastModeDecision("session-1")?.source,
        "runtime"
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("honours per-Session mode defaults and Agent wakeup modes", async () => {
    const fx = await fixture();
    try {
      await started(
        fx,
        spec({
          driver: {
            idleHeartbeatSeconds: 1,
            modeDefaults: { idle_heartbeat: "deliberate" },
          },
        })
      );
      await fx.driver.start("session-1");
      await fx.wakeups.schedule("session-1", {
        id: "w-mode",
        at: 2_000,
        scheduledAt: 1_500,
        mode: "fast",
      });
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(await modeOf(fx), "fast");
      assert.equal(
        fx.service.lastModeDecision("session-1")?.source,
        "agent_request"
      );
      fx.now.value = 4_000;
      await fx.driver.tick("session-1");
      assert.equal(await modeOf(fx), "deliberate");
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps the system prefix and tools identical across the two minds", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);

      const systemOf = (index: number): string => {
        const system = fx.requests[index].messages.find(
          (message) => message.role === "system"
        );
        return JSON.stringify(system?.content ?? null);
      };
      const toolsOf = (index: number): string =>
        JSON.stringify(fx.requests[index].tools);
      assert.equal(systemOf(0), systemOf(1));
      assert.equal(toolsOf(0), toolsOf(1));
      assert.equal(
        (fx.requests[0].tools.length > 0),
        true
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("lets an operator override suppress the trigger default for one Run", async () => {
    const fx = await fixture();
    try {
      await started(
        fx,
        spec({
          driver: {
            idleHeartbeatSeconds: 1,
            modeDefaults: { idle_heartbeat: "deliberate" },
          },
        })
      );
      await fx.driver.start("session-1");
      const port = await fx.service.driverPort("session-1");
      assert.ok(port);
      await port.runtime.setNextRunMode(port.sessionId, "fast", "probe");
      assert.equal(
        fx.service.lastModeDecision("session-1")?.source,
        "manual"
      );
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(await modeOf(fx), "fast");
    } finally {
      await fx.cleanup();
    }
  });

  it("applies an Agent mode request to one Run by default", async () => {
    const responses: ModelResponse[] = [
      toolCall("mode-turn", "reasoning__request_mode", {
        mode: "fast",
        reason: "short feedback loop",
        scope: "turn",
      }),
      stopResponse(),
      stopResponse(),
    ];
    let index = 0;
    const fx = await fixture({
      model: () => ({
        id: "scripted",
        async generate(): Promise<ModelResponse> {
          const response = responses[index] ?? stopResponse();
          index += 1;
          return response;
        },
      }),
    });
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 2);
      // The opening Run uses the session_start default (deliberate).
      assert.equal(await modeOf(fx), "deliberate");
      await fx.wakeups.schedule("session-1", {
        id: "w-mode-turn",
        at: 2_000,
        scheduledAt: 1_500,
      });
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 3);
      assert.equal(fx.requests[2]?.model, "fast-model");
      // The turn scope expired with the Run.
      assert.equal(await modeOf(fx), "deliberate");
    } finally {
      await fx.cleanup();
    }
  });

  it("keeps a session-scoped Agent mode request across Runs", async () => {
    const responses: ModelResponse[] = [
      toolCall("mode-session", "reasoning__request_mode", {
        mode: "fast",
        reason: "stay fast",
        scope: "session",
      }),
      stopResponse(),
      stopResponse(),
      stopResponse(),
    ];
    let index = 0;
    const fx = await fixture({
      model: () => ({
        id: "scripted",
        async generate(): Promise<ModelResponse> {
          const response = responses[index] ?? stopResponse();
          index += 1;
          return response;
        },
      }),
    });
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 2);
      await fx.wakeups.schedule("session-1", {
        id: "w-mode-session",
        at: 2_000,
        scheduledAt: 1_500,
      });
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests[2]?.model, "fast-model");
      assert.equal(await modeOf(fx), "fast");
      fx.now.value = 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests[3]?.model, "fast-model");
      assert.equal(await modeOf(fx), "fast");
    } finally {
      await fx.cleanup();
    }
  });

  it("registers reflex tools and allows them when enabled", async () => {
    const responses: ModelResponse[] = [
      toolCall("load-reflex", "system_tools__load", { packageId: "reflex" }),
      toolCall("list-reflex", "reflex__list", {}),
      stopResponse(),
    ];
    let index = 0;
    const fx = await fixture({
      model: () => ({
        id: "reflex-agent",
        async generate(): Promise<ModelResponse> {
          const response = responses[index] ?? stopResponse();
          index += 1;
          return response;
        },
      }),
    });
    try {
      await started(fx, spec({ driver: { reflexEnabled: true } }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 3);
      assert.match(requestText(fx, 0), /session__schedule_wakeup/);
      assert.match(requestText(fx, 2), /reflex__list/);
      assert.match(requestText(fx, 2), /orders/);
      assert.equal(
        requestText(fx, 2).includes("permission_denied"),
        false
      );
    } finally {
      await fx.cleanup();
    }
  });

  it("wakes a fast Run for a standing-order result", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.driver.notifyReflexResult("session-1");
      assert.equal(fx.requests.length, 2);
      assert.match(requestText(fx, 1), /reflex_result/);
      assert.equal(await modeOf(fx), "fast");
      await fx.driver.notifyReflexResult("missing");
    } finally {
      await fx.cleanup();
    }
  });

  it("pauses scheduling while the Session is paused and resumes on tick", async () => {
    const fx = await fixture();
    try {
      await started(fx);
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.service.pause("session-1");
      fx.now.value = 10_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 1);
      await fx.service.resume("session-1");
      fx.now.value = 11_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      assert.match(requestText(fx, 1), /session_paused/);
      assert.match(requestText(fx, 1), /session_offline/);
      assert.equal(fx.driver.status("session-1")?.lastError, null);
    } finally {
      await fx.cleanup();
    }
  });

  it("can return before the opening Run finishes", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fx = await fixture({
      model: () => ({
        id: "fake",
        async generate(): Promise<ModelResponse> {
          await gate;
          return stopResponse();
        },
      }),
    });
    try {
      await fx.service.createSession(spec());
      await fx.service.start("session-1");
      await fx.driver.start("session-1", { waitForFirstRun: false });
      // The start receipt arrives while the opening Run is still blocked.
      assert.equal(fx.driver.status("session-1")?.lastRunEndedAt, null);
      release();
      const deadline = Date.now() + 5_000;
      while (
        fx.driver.status("session-1")?.lastRunEndedAt === null &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.notEqual(fx.driver.status("session-1")?.lastRunEndedAt, null);
      assert.equal(fx.driver.status("session-1")?.lastError, null);
    } finally {
      await fx.cleanup();
    }
  });

  it("does not turn a terminal execution observer event into a second Run", async () => {
    let listener: ((event: {
      kind: string;
      at: number;
      payload: unknown;
    }) => void) | undefined;
    const runInputs: unknown[] = [];
    const port = {
      sessionId: "ses_1",
      runtime: {
        async run(input: unknown) {
          runInputs.push(input);
          return { status: "completed" };
        },
        async getSessionStatus() {
          return { activeRun: undefined, openExecutionIds: [] };
        },
        async getPendingEventCount() {
          return 0;
        },
      },
      observer: {
        subscribe(next: typeof listener) {
          listener = next;
          return () => undefined;
        },
        history: () => [
          {
            kind: "execution:completed",
            at: 900,
            payload: {
              executionId: "exec-history",
              status: "completed",
              summary: "finished while paused",
            },
          },
        ],
      },
      drainSignals: () => [],
    };
    const service = {
      async get() {
        return {
          sessionKey: "s1",
          phase: "running",
          lastRunEndedAt: 1_000,
        };
      },
      async spec() {
        return {
          grants: { allowedNamespaces: [] },
          limits: {},
          driver: { idleHeartbeatSeconds: 0 },
        };
      },
      async driverPort() {
        return port;
      },
      async openingRunInput() {
        return null;
      },
      async markOpeningDelivered() {},
      async recordRunFinished() {},
      subscribeReflexTriggers() {
        return () => undefined;
      },
      adapterHealth() {
        return null;
      },
      async flushLearning() {},
    };
    const driver = createSessionDriver({
      service: service as never,
      wakeups: {
        async read() {
          return null;
        },
        async clear() {},
        subscribe() {
          return () => undefined;
        },
      } as never,
      clock: () => 1_000,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s1");
      assert.equal(runInputs.length, 0);
      // P6 owns terminal delivery. An observer event must not start another
      // thinking opportunity here, including facts retained in history.
      listener?.({
        kind: "execution:completed",
        at: 2_000,
        payload: {
          executionId: "exec-1",
          status: "completed",
          summary: "moved east",
        },
      });
      listener?.({
        kind: "execution:failed",
        at: 2_001,
        payload: {
          executionId: "exec-2",
          status: "failed",
          summary: "adapter rejected the move",
        },
      });
      await driver.tick("s1");
      assert.equal(runInputs.length, 0);
      assert.equal(driver.status("s1")?.lastError, null);
    } finally {
      await driver.stop("s1");
    }
  });

  it("keeps the base idle heartbeat interval when an idle_heartbeat run invokes tools", async () => {
    let call = 0;
    const fx = await fixture({
      model: () => ({
        id: "fake",
        async generate(): Promise<ModelResponse> {
          call += 1;
          if (call === 2) {
            // During the first idle_heartbeat run, invoke a tool then finish.
            return toolCall("c-tool", "capability__list", { query: "move" });
          }
          return stopResponse();
        },
      }),
    });
    try {
      await started(fx, spec({ driver: { idleHeartbeatSeconds: 10 } }));
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);

      // First idle heartbeat fires at +10s and runs a tool batch.
      fx.now.value += 10_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 3);

      // Because the heartbeat run had tool activity, the next heartbeat must
      // remain at +10s (not doubled to +20s).
      fx.now.value += 10_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 4);
    } finally {
      await fx.cleanup();
    }
  });

  it("injects adapter progression into the ephemeral runtime tail without breaking system or tool prefix cache", async () => {
    let reached = 2;
    const fx = await fixture({
      progression: () => ({
        status: "available",
        reached,
        total: 10,
        tracks: [
          {
            id: "starter",
            label: "starter",
            reached,
            total: 5,
            nextUnreached: ["furnace", "coal"],
          },
        ],
        recentUnlocks: reached === 2 ? ["Stone Age"] : ["Stone Age", "Getting an Upgrade"],
        observedAt: fx.now.value,
      }),
    });
    try {
      await started(
        fx,
        spec({
          driver: {
            idleHeartbeatSeconds: 1,
            modeDefaults: { first_run: "fast", idle_heartbeat: "fast" },
          },
        })
      );
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);

      reached = 3;
      fx.now.value = 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);

      const first = fx.requests[0]!;
      const second = fx.requests[1]!;
      // System prompts and tool definitions must stay bit-for-bit identical across progression updates.
      assert.equal(first.messages[0]?.content, second.messages[0]?.content);
      assert.equal(first.messages[1]?.content, second.messages[1]?.content);
      assert.deepEqual(first.tools, second.tools);
      assert.doesNotMatch(String(first.messages[0]?.content ?? ""), /Game progression/);
      // Observations and trigger facts may occupy separate ephemeral messages.
      const progressionTail = (request: ModelRequest) => {
        let start = request.messages.length;
        while (start > 0) {
          const message = request.messages[start - 1]!;
          if (message.role !== "user" || !message.content?.startsWith("<runtime_context>")) break;
          start--;
        }
        for (const message of request.messages.slice(0, start)) {
          assert.doesNotMatch(message.content ?? "", /Game progression/);
        }
        const tail = request.messages.slice(start).map(message => message.content).join("\n");
        assert.equal(tail.match(/Game progression/g)?.length, 1, "only the current observation belongs in the tail");
        return tail;
      };
      const firstTail = progressionTail(first);
      const secondTail = progressionTail(second);
      assert.match(firstTail, /Game progression \(observed milestones, reference facts only — not mandatory goals\): 2\/10 reached/);
      assert.match(secondTail, /Game progression \(observed milestones, reference facts only — not mandatory goals\): 3\/10 reached/);
      assert.match(secondTail, /Getting an Upgrade/);
      // Unreached milestone hints must not be injected every turn to avoid biasing away from user/Agent goals.
      assert.doesNotMatch(firstTail, /unreached:/);
      assert.doesNotMatch(secondTail, /unreached:/);
      assert.doesNotMatch(secondTail, /2\/10 reached/);
    } finally {
      await fx.cleanup();
    }
  });

  it("surfaces factual autonomous-session idle facts and escalates to deliberate mode on consecutive idle heartbeats with an open workspace", async () => {
    const fx = await fixture();
    try {
      await started(
        fx,
        spec({
          brief: { goal: { description: "Find resources." } },
          driver: {
            idleHeartbeatSeconds: 10,
            maxIdleHeartbeatSeconds: 300,
            modeDefaults: { first_run: "deliberate", idle_heartbeat: "fast" },
          },
        })
      );
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);

      // 1st idle heartbeat (fast follow-up at +3s): consecutiveIdleHeartbeats=0, fast mode.
      fx.now.value += 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);
      assert.equal(fx.requests[1]?.model, "fast-model");
      const firstFacts = heartbeatFacts(fx, 1);
      assert.equal("workspaceLifecycle" in firstFacts, false);

      // 2nd consecutive idle heartbeat (+3s): surfaces factual autonomous-session context (no directive words).
      fx.now.value += 3_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 3);
      assert.equal(fx.requests[2]?.model, "fast-model");
      const secondFacts = heartbeatFacts(fx, 2);
      assert.equal(secondFacts.workspaceLifecycle, "open");
      assert.equal(secondFacts.activeRunningExecutions, 0);
      assert.equal(secondFacts.operatorInputPending, false);
      assert.equal(secondFacts.consecutiveIdleHeartbeats, 1);
      for (const forbidden of ["goal", "should", "try", "next"]) {
        assert.equal(JSON.stringify(secondFacts).includes(forbidden), false, forbidden);
      }

      // 3rd consecutive idle heartbeat (+20s): escalates to deliberate mode to break passive stalls.
      fx.now.value += 20_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 4);
      assert.equal(fx.requests[3]?.model, "deliberate-model");
      assert.equal(await modeOf(fx), "deliberate");

      // Backoff is capped at 30s while workspace stays open (not 40s / 80s / 300s).
      fx.now.value += 30_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 5);
    } finally {
      await fx.cleanup();
    }
  });

  it("also surfaces factual autonomous-session context when a workspace is suspended", async () => {
    const fx = await fixture();
    try {
      await started(
        fx,
        spec({
          brief: { goal: { description: "Find resources." } },
          driver: {
            idleHeartbeatSeconds: 2,
            maxIdleHeartbeatSeconds: 300,
            modeDefaults: { first_run: "deliberate", idle_heartbeat: "fast" },
          },
        })
      );
      const originalWorkspace = fx.service.workspace?.bind(fx.service);
      assert.ok(originalWorkspace);
      fx.service.workspace = async (sessionKey) => {
        const ws = await originalWorkspace(sessionKey);
        return ws === null ? null : { ...ws, lifecycle: "suspended" };
      };
      await fx.driver.start("session-1");
      assert.equal(fx.requests.length, 1);

      // 1st idle heartbeat at +2s (suspended uses base interval, not fast 3s follow-up).
      fx.now.value += 2_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 2);

      // 2nd consecutive idle heartbeat (+4s): surfaces factual suspended-workspace context.
      fx.now.value += 4_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 3);
      const facts = heartbeatFacts(fx, 2);
      assert.equal(facts.workspaceLifecycle, "suspended");
      assert.equal(facts.operatorInputPending, false);
      for (const forbidden of ["goal", "should", "try", "next"]) {
        assert.equal(JSON.stringify(facts).includes(forbidden), false, forbidden);
      }

      // 3rd consecutive idle heartbeat (+8s): escalates to deliberate mode.
      fx.now.value += 8_000;
      await fx.driver.tick("session-1");
      assert.equal(fx.requests.length, 4);
      assert.equal(fx.requests[3]?.model, "deliberate-model");
    } finally {
      await fx.cleanup();
    }
  });

  it("sequences recordRunFinished -> flushLearning -> tick on wakeup_run_finished", async () => {
    const order: string[] = [];
    let listener: ((event: { kind: string; at: number; payload: unknown }) => void) | undefined;
    let pendingEvents = 0;
    const service = {
      async get() {
        return {
          sessionKey: "s-learn",
          phase: "running",
          briefDelivered: true,
          updatedAt: 1_000,
        };
      },
      async spec() {
        return {
          driver: { idleHeartbeatSeconds: 60, maxIdleHeartbeatSeconds: 300 },
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
        };
      },
      async driverPort() {
        return {
          sessionId: "ses-learn",
          drainSignals: () => [],
          observer: {
            subscribe(cb: (event: { kind: string; at: number; payload: unknown }) => void) {
              listener = cb;
              return () => undefined;
            },
          },
          runtime: {
            async getSessionStatus() {
              return { activeRun: undefined, openExecutionIds: [] };
            },
            async getPendingEventCount() {
              return pendingEvents;
            },
            async processPendingEvents() {
              order.push("processPendingEvents");
              pendingEvents = 0;
              return { wakeup: { started: true } };
            },
            async run() {
              return { status: "completed" };
            },
          },
        };
      },
      async openingRunInput() {
        return null;
      },
      async markOpeningDelivered() {},
      async recordRunFinished() {
        order.push("recordRunFinished");
      },
      subscribeReflexTriggers() {
        return () => undefined;
      },
      adapterHealth() {
        return null;
      },
      async flushLearning() {
        order.push("flushLearning");
        if (order.includes("recordRunFinished")) {
          pendingEvents = 1;
        }
      },
    };
    const driver = createSessionDriver({
      service: service as never,
      wakeups: {
        async read() {
          return null;
        },
        async clear() {},
        subscribe() {
          return () => undefined;
        },
      } as never,
      clock: () => 1_000,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-learn");
      order.length = 0;
      listener?.({
        kind: "wakeup_run_finished",
        at: 2_000,
        payload: {},
      });
      for (let i = 0; i < 40 && !order.includes("processPendingEvents"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(order.slice(0, 3), [
        "recordRunFinished",
        "flushLearning",
        "processPendingEvents",
      ]);

      // Even if recordRunFinished throws on wakeup_run_finished, tick still runs.
      order.length = 0;
      service.recordRunFinished = async () => {
        order.push("recordRunFinished:throw");
        throw new Error("transient finish persist failure");
      };
      pendingEvents = 1;
      listener?.({
        kind: "wakeup_run_finished",
        at: 3_000,
        payload: {},
      });
      for (let i = 0; i < 40 && !order.includes("processPendingEvents"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(order.slice(0, 3), [
        "recordRunFinished:throw",
        "flushLearning",
        "processPendingEvents",
      ]);
      assert.equal(driver.status("s-learn")?.lastError, "transient finish persist failure");
    } finally {
      await driver.stop("s-learn");
    }
  });

  it("runOnce flushes learning before pending-event wakeup and does not re-queue consumed signals when flushLearning throws", async () => {
    const order: string[] = [];
    const seenSignalIds: string[][] = [];
    let pendingEvents = 0;
    let queuedServiceSignals = [
      { id: "sig-once", kind: "event" as const, source: "test", summary: "hi", createdAt: 1_000 },
    ];
    let failFlushOnce = false;
    const service = {
      async get() {
        return {
          sessionKey: "s-runonce-learn",
          phase: "running",
          briefDelivered: true,
          updatedAt: 1_000,
        };
      },
      async spec() {
        return {
          driver: { idleHeartbeatSeconds: 60, maxIdleHeartbeatSeconds: 300 },
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
        };
      },
      async driverPort() {
        return {
          sessionId: "ses-runonce-learn",
          drainSignals: () => {
            const drained = queuedServiceSignals;
            queuedServiceSignals = [];
            return drained;
          },
          observer: { subscribe: () => () => undefined },
          runtime: {
            async getSessionStatus() {
              return { activeRun: undefined, openExecutionIds: [] };
            },
            async getPendingEventCount() {
              return pendingEvents;
            },
            async processPendingEvents() {
              order.push("processPendingEvents");
              pendingEvents = 0;
              return { wakeup: { started: true } };
            },
            async run(input: { signals?: Array<{ id: string }> }) {
              order.push("run");
              seenSignalIds.push((input.signals ?? []).map((s) => s.id));
              return { status: "completed" };
            },
          },
        };
      },
      async openingRunInput() {
        return null;
      },
      async markOpeningDelivered() {},
      async recordRunFinished() {
        order.push("recordRunFinished");
      },
      subscribeReflexTriggers() {
        return () => undefined;
      },
      adapterHealth() {
        return null;
      },
      async flushLearning() {
        order.push("flushLearning");
        if (failFlushOnce) {
          failFlushOnce = false;
          pendingEvents = 1;
          throw new Error("transient learning flush error");
        }
      },
    };
    const driver = createSessionDriver({
      service: service as never,
      wakeups: {
        async read() {
          return null;
        },
        async clear() {},
        subscribe() {
          return () => undefined;
        },
      } as never,
      clock: () => 1_000,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-runonce-learn");
      order.length = 0;
      failFlushOnce = true;
      await driver.notifyReflexResult("s-runonce-learn");
      for (let i = 0; i < 40 && !order.includes("processPendingEvents"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(order.includes("processPendingEvents"), true);
      const runIndex = order.indexOf("run");
      const finishIndex = order.indexOf("recordRunFinished", runIndex);
      const flushIndex = order.indexOf("flushLearning", finishIndex);
      const wakeupIndex = order.indexOf("processPendingEvents", flushIndex);
      assert.ok(runIndex >= 0 && finishIndex > runIndex && flushIndex > finishIndex && wakeupIndex > flushIndex);
      assert.equal(driver.status("s-runonce-learn")?.lastError, "transient learning flush error");
      // Trigger a second runOnce and confirm sig-once was NOT re-queued despite flushLearning throwing.
      await driver.notifyReflexResult("s-runonce-learn");
      assert.deepEqual(seenSignalIds[0], ["sig-once"]);
      assert.deepEqual(seenSignalIds[1], []);
    } finally {
      await driver.stop("s-runonce-learn");
    }
  });

  it("active-run race in runOnce does not poison lastError and preserves pending reflex wakeup", async () => {
    let activeRunCount = 0;
    let throwRaceOnce = true;
    let completedRuns = 0;
    const service = {
      async get() {
        return { phase: "running", briefDelivered: true };
      },
      async spec() {
        return null;
      },
      async driverPort() {
        return {
          sessionId: "core-race",
          runtime: {
            async getSessionStatus() {
              return { activeRun: activeRunCount > 0 ? "run-external" : undefined, openExecutionIds: [] };
            },
            async getPendingEventCount() {
              return 0;
            },
            async processPendingEvents() {
              return {};
            },
            async run() {
              if (throwRaceOnce) {
                throwRaceOnce = false;
                throw new Error("session core-race already has an active run");
              }
              completedRuns += 1;
              return { status: "completed" };
            },
          },
          observer: { subscribe: () => () => undefined },
          drainSignals: () => [],
        };
      },
      async openingRunInput() {
        return null;
      },
      async markOpeningDelivered() {},
      async recordRunFinished() {},
      subscribeReflexTriggers() {
        return () => undefined;
      },
      adapterHealth() {
        return null;
      },
    };
    const driver = createSessionDriver({
      service: service as never,
      wakeups: {
        async read() {
          return null;
        },
        async clear() {},
        subscribe() {
          return () => undefined;
        },
      } as never,
      clock: () => 1_000,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-race");
      await driver.notifyReflexResult("s-race");
      assert.equal(driver.status("s-race")?.lastError, null);
      assert.equal(completedRuns, 0);
      // Next tick retries the preserved pendingReflexWakeup cleanly.
      activeRunCount = 0;
      await driver.tick("s-race");
      assert.equal(driver.status("s-race")?.lastError, null);
      assert.equal(completedRuns, 1);
    } finally {
      await driver.stop("s-race");
    }
  });

  it("runs an immediate session_start Run on restart with triggerInitialRun without re-injecting the operator brief", async () => {
    const fx = await fixture();
    try {
      await started(
        fx,
        spec({
          brief: { goal: { description: "One-time brief goal." } },
          driver: { idleHeartbeatSeconds: 120 },
        })
      );
      await fx.driver.start("session-1", { triggerInitialRun: true });
      assert.equal(fx.requests.length, 1);
      assert.match(requestText(fx, 0), /operator_suggested_goal/);

      await fx.driver.stop("session-1");
      await fx.service.stop("session-1");

      // Restart only 5 seconds later — well inside the 120s idle heartbeat.
      fx.now.value += 5_000;
      await fx.service.start("session-1");
      await fx.driver.start("session-1", { triggerInitialRun: true });
      assert.equal(fx.requests.length, 2);
      assert.match(requestText(fx, 1), /Scheduled trigger: session_start/);
      assert.doesNotMatch(requestText(fx, 1), /operator_suggested_goal/);
    } finally {
      await fx.cleanup();
    }
  });

  it("schedules capped 3s follow-ups after budget_exhausted runs even without an open workspace", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly idleHeartbeatSeconds: number;
      readonly runStatuses: readonly ("budget_exhausted" | "completed")[];
      readonly emitWakeupFinishedAfterRun1?: boolean;
      readonly emitToolBatchDuringRuns?: boolean;
      readonly steps: readonly {
        readonly advanceMs: number;
        readonly expectedRuns: number;
        readonly expectedNextTimerDelayMs?: number;
      }[];
    }> = [
      {
        label: "budget_exhausted caps at 2 fast 3s follow-ups then backs off to idleHeartbeatSeconds",
        idleHeartbeatSeconds: 120,
        runStatuses: [
          "budget_exhausted",
          "budget_exhausted",
          "budget_exhausted",
          "completed",
        ],
        steps: [
          // After initial session_start hits budget_exhausted: +3s triggers follow-up #1.
          { advanceMs: 2_999, expectedRuns: 1, expectedNextTimerDelayMs: 3_000 },
          { advanceMs: 1, expectedRuns: 2, expectedNextTimerDelayMs: 3_000 },
          // Follow-up #1 hit budget_exhausted: +3s triggers follow-up #2.
          { advanceMs: 3_000, expectedRuns: 3 },
          // Follow-up #2 hit budget_exhausted (cap reached): +3s must NOT fire again.
          { advanceMs: 3_000, expectedRuns: 3 },
          // Backoff interval (300s cap after 2 no-tool heartbeats) eventually fires.
          { advanceMs: 300_000, expectedRuns: 4 },
        ],
      },
      {
        label: "budget_exhausted with tool activity still caps fast follow-ups at 2 then returns to 120s base interval",
        idleHeartbeatSeconds: 120,
        runStatuses: [
          "budget_exhausted",
          "budget_exhausted",
          "budget_exhausted",
          "completed",
        ],
        emitToolBatchDuringRuns: true,
        steps: [
          { advanceMs: 3_000, expectedRuns: 2, expectedNextTimerDelayMs: 3_000 },
          { advanceMs: 3_000, expectedRuns: 3, expectedNextTimerDelayMs: 120_000 },
          // Cap reached after 2 fast follow-ups: +3s must NOT fire again.
          { advanceMs: 3_000, expectedRuns: 3 },
          // Base 120s interval (not doubled because tools ran) fires at +117s.
          { advanceMs: 117_000, expectedRuns: 4 },
        ],
      },
      {
        label: "recovering to completed resets budget follow-up state and returns to 120s idle wait",
        idleHeartbeatSeconds: 120,
        runStatuses: ["budget_exhausted", "completed", "completed"],
        steps: [
          { advanceMs: 3_000, expectedRuns: 2 },
          // Run #2 completed cleanly: +3s must NOT fire another fast follow-up.
          { advanceMs: 3_000, expectedRuns: 2 },
          { advanceMs: 240_000, expectedRuns: 3 },
        ],
      },
      {
        label: "completed initial run without an open workspace still waits full idleHeartbeatSeconds",
        idleHeartbeatSeconds: 120,
        runStatuses: ["completed", "completed"],
        steps: [
          { advanceMs: 3_000, expectedRuns: 1, expectedNextTimerDelayMs: 120_000 },
          { advanceMs: 117_000, expectedRuns: 2 },
        ],
      },
      {
        label: "idleHeartbeatSeconds=0 keeps idle heartbeat disabled even after budget_exhausted",
        idleHeartbeatSeconds: 0,
        runStatuses: ["budget_exhausted", "completed"],
        steps: [{ advanceMs: 120_000, expectedRuns: 1 }],
      },
      {
        label: "wakeup_run_finished clears stale budget_exhausted follow-up state",
        idleHeartbeatSeconds: 120,
        runStatuses: ["budget_exhausted", "completed"],
        emitWakeupFinishedAfterRun1: true,
        steps: [
          { advanceMs: 3_000, expectedRuns: 1 },
          { advanceMs: 117_000, expectedRuns: 2 },
        ],
      },
    ];

    for (const tc of cases) {
      let now = 1_000;
      let runIndex = 0;
      const runReasons: string[] = [];
      const timerDelays: number[] = [];
      let observerListener:
        | ((event: { kind: string; at: number; payload: unknown }) => void)
        | undefined;
      const service = {
        async get() {
          return {
            sessionKey: "s-budget",
            phase: "running",
            briefDelivered: true,
            updatedAt: now,
          };
        },
        async spec() {
          return {
            driver: {
              idleHeartbeatSeconds: tc.idleHeartbeatSeconds,
              maxIdleHeartbeatSeconds: 300,
            },
            limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
          };
        },
        async workspace() {
          return null;
        },
        async driverPort() {
          return {
            sessionId: "ses-budget",
            drainSignals: () => [],
            observer: {
              subscribe(
                cb: (event: { kind: string; at: number; payload: unknown }) => void
              ) {
                observerListener = cb;
                return () => undefined;
              },
            },
            runtime: {
              async getSessionStatus() {
                return { activeRun: undefined, openExecutionIds: [] };
              },
              async getPendingEventCount() {
                return 0;
              },
              async processPendingEvents() {
                return {};
              },
              async run(input: { trigger: { reason?: string } }) {
                const status = tc.runStatuses[runIndex] ?? "completed";
                runIndex += 1;
                runReasons.push(input.trigger.reason ?? "unknown");
                if (tc.emitToolBatchDuringRuns) {
                  observerListener?.({
                    kind: "tool:batch_after",
                    at: now,
                    payload: {},
                  });
                }
                return { status };
              },
            },
          };
        },
        async openingRunInput() {
          return null;
        },
        async markOpeningDelivered() {},
        async recordRunFinished() {},
        subscribeReflexTriggers() {
          return () => undefined;
        },
        adapterHealth() {
          return { state: "ready", since: 1_000 };
        },
      };
      const driver = createSessionDriver({
        service: service as never,
        wakeups: {
          async read() {
            return null;
          },
          async clear() {},
          subscribe() {
            return () => undefined;
          },
        } as never,
        clock: () => now,
        timer: {
          schedule(delayMs) {
            timerDelays.push(delayMs);
            return () => undefined;
          },
        },
      });
      try {
        await driver.start("s-budget", { triggerInitialRun: true });
        assert.equal(runIndex, 1, `${tc.label}: initial run`);
        assert.equal(runReasons[0], "session_start", `${tc.label}: initial reason`);
        const initialTimerDelay = timerDelays[timerDelays.length - 1];
        if (tc.steps[0]?.expectedNextTimerDelayMs !== undefined) {
          assert.equal(
            initialTimerDelay,
            tc.steps[0].expectedNextTimerDelayMs,
            `${tc.label}: initial timer delay`
          );
        }
        if (tc.emitWakeupFinishedAfterRun1) {
          observerListener?.({
            kind: "wakeup_run_finished",
            at: now,
            payload: {},
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        for (let i = 0; i < tc.steps.length; i += 1) {
          const step = tc.steps[i]!;
          now += step.advanceMs;
          await driver.tick("s-budget");
          assert.equal(
            runIndex,
            step.expectedRuns,
            `${tc.label}: step ${i} (advance ${step.advanceMs}ms)`
          );
          if (i > 0 && step.expectedNextTimerDelayMs !== undefined) {
            assert.equal(
              timerDelays[timerDelays.length - 1],
              step.expectedNextTimerDelayMs,
              `${tc.label}: step ${i} timer delay`
            );
          }
        }
      } finally {
        await driver.stop("s-budget");
      }
    }
  });

  it("clears a future wakeup scheduled before an offline interval and reports cleared_after_offline", async () => {
    let now = 5_000;
    const signalsSeen: unknown[] = [];
    let storedWakeup: { id: string; at: number; scheduledAt: number; note?: string } | null = {
      id: "w-offline-stale",
      at: 3_605_000,
      scheduledAt: 1_000,
      note: "still offline, probe later",
    };
    const driver = createSessionDriver({
      service: {
        get: async () => ({
          sessionKey: "s-offline",
          phase: "running",
          briefDelivered: true,
          lastRunEndedAt: 4_000,
          offlineIntervals: [{ from: 2_000, to: 4_500 }],
        }),
        spec: async () => ({
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
          driver: { idleHeartbeatSeconds: 30 },
        }),
        driverPort: async () => ({
          sessionId: "core-offline",
          runtime: {
            getSessionStatus: async () => ({ openExecutionIds: [] }),
            run: async (input: { signals?: unknown[] }) => {
              signalsSeen.push(...(input.signals ?? []));
              return { status: "completed" };
            },
          },
          observer: { subscribe: () => () => undefined },
          drainSignals: () => [],
        }),
        openingRunInput: async () => null,
        markOpeningDelivered: async () => undefined,
        recordRunFinished: async () => undefined,
        adapterHealth: () => ({ state: "ready", since: 4_500 }),
        subscribeReflexTriggers: () => () => undefined,
      } as never,
      wakeups: {
        read: async () => storedWakeup,
        clear: async () => {
          storedWakeup = null;
        },
        schedule: async () => undefined,
        subscribe: () => () => undefined,
      } as never,
      clock: () => now,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-offline");
      assert.equal(storedWakeup, null, "stale pre-offline wakeup must be cleared");
      now += 30_000;
      await driver.tick("s-offline");
      assert.equal(signalsSeen.length >= 2, true, "heartbeat and cleared_after_offline signal delivered");
      const joined = JSON.stringify(signalsSeen);
      assert.match(joined, /cleared_after_offline/);
      assert.match(joined, /still offline, probe later/);
    } finally {
      await driver.stop("s-offline");
    }
  });

  it("resumes idle heartbeats after an interrupting event run supersedes an earlier sleep wakeup", async () => {
    let now = 10_000;
    let runCount = 0;
    let observerListener: ((event: { kind: string; at: number; payload: unknown }) => void) | undefined;
    let wakeupListener: ((sessionKey: string) => void) | undefined;
    let storedWakeup: { id: string; at: number; scheduledAt: number; note?: string } | null = null;
    const driver = createSessionDriver({
      service: {
        get: async () => ({
          sessionKey: "s-interrupt",
          phase: "running",
          briefDelivered: true,
          lastRunEndedAt: 9_000,
          offlineIntervals: [],
        }),
        spec: async () => ({
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
          driver: { idleHeartbeatSeconds: 30 },
        }),
        driverPort: async () => ({
          sessionId: "core-interrupt",
          runtime: {
            getSessionStatus: async () => ({ openExecutionIds: [] }),
            run: async () => {
              runCount += 1;
              return { status: "completed" };
            },
          },
          observer: {
            subscribe: (listener: (event: { kind: string; at: number; payload: unknown }) => void) => {
              observerListener = listener;
              return () => undefined;
            },
          },
          drainSignals: () => [],
        }),
        openingRunInput: async () => null,
        markOpeningDelivered: async () => undefined,
        recordRunFinished: async () => undefined,
        adapterHealth: () => ({ state: "ready", since: 9_000 }),
        subscribeReflexTriggers: () => () => undefined,
      } as never,
      wakeups: {
        read: async () => storedWakeup,
        clear: async () => {
          storedWakeup = null;
        },
        schedule: async () => undefined,
        subscribe: (listener: (sessionKey: string) => void) => {
          wakeupListener = listener;
          return () => undefined;
        },
      } as never,
      clock: () => now,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-interrupt");
      // Agent intentionally sleeps for 1 hour: idle heartbeat stays suppressed.
      storedWakeup = { id: "w-sleep", at: now + 3_600_000, scheduledAt: now };
      wakeupListener?.("s-interrupt");
      now += 60_000;
      await driver.tick("s-interrupt");
      assert.equal(runCount, 0, "fresh sleep wakeup suppresses idle_heartbeat");

      // An external event wakes the Agent and finishes without re-scheduling sleep.
      observerListener?.({ kind: "wakeup_run_accepted", at: now, payload: {} });
      observerListener?.({ kind: "wakeup_run_finished", at: now, payload: {} });
      await new Promise((resolve) => setTimeout(resolve, 20));
      now += 30_000;
      await driver.tick("s-interrupt");
      assert.equal(runCount, 1, "idle_heartbeat resumes after interrupting event run");
      assert.equal(storedWakeup?.id, "w-sleep", "scheduled reminder remains stored until due or replaced");

      // Conversely, a wakeup scheduled *during* an event run keeps suppressing idle_heartbeat.
      observerListener?.({ kind: "wakeup_run_accepted", at: now, payload: {} });
      storedWakeup = { id: "w-sleep-2", at: now + 3_600_000, scheduledAt: now };
      wakeupListener?.("s-interrupt");
      observerListener?.({ kind: "wakeup_run_finished", at: now, payload: {} });
      await new Promise((resolve) => setTimeout(resolve, 20));
      now += 60_000;
      await driver.tick("s-interrupt");
      assert.equal(runCount, 1, "wakeup scheduled during an event run stays active and suppresses idle_heartbeat");
    } finally {
      await driver.stop("s-interrupt");
    }
  });

  it("distinguishes productive wall-clock timeouts from consecutive failures and clears failure lock on non-failed wakeup_run_finished", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly runResult: {
        readonly status: "failed";
        readonly endReason: "timeout" | "provider_error" | "tool_protocol_error";
        readonly failure?: { readonly code: string; readonly message: string };
        readonly modelCallCount: number;
        readonly toolCallCount: number;
      };
      readonly expectedLimitedAfter2Runs: boolean;
      readonly expectedRunCountAfter3Ticks: number;
    }> = [
      {
        label: "productive wall-clock timeout with tool calls does not trip maxConsecutiveFailedRuns",
        runResult: {
          status: "failed",
          endReason: "timeout",
          modelCallCount: 10,
          toolCallCount: 10,
        },
        expectedLimitedAfter2Runs: false,
        expectedRunCountAfter3Ticks: 3,
      },
      {
        label: "productive wall-clock timeout with multi-turn model progress does not trip maxConsecutiveFailedRuns",
        runResult: {
          status: "failed",
          endReason: "timeout",
          modelCallCount: 2,
          toolCallCount: 0,
        },
        expectedLimitedAfter2Runs: false,
        expectedRunCountAfter3Ticks: 3,
      },
      {
        label: "productive output_truncated after tool calls does not trip maxConsecutiveFailedRuns",
        runResult: {
          status: "failed",
          endReason: "provider_error",
          failure: {
            code: "output_truncated",
            message: "model output was truncated by the token limit",
          },
          modelCallCount: 4,
          toolCallCount: 2,
        },
        expectedLimitedAfter2Runs: false,
        expectedRunCountAfter3Ticks: 3,
      },
      {
        label: "productive incomplete_tool_calls after tool calls does not trip maxConsecutiveFailedRuns",
        runResult: {
          status: "failed",
          endReason: "tool_protocol_error",
          failure: {
            code: "incomplete_tool_calls",
            message: "model output was truncated while emitting tool calls",
          },
          modelCallCount: 5,
          toolCallCount: 4,
        },
        expectedLimitedAfter2Runs: false,
        expectedRunCountAfter3Ticks: 3,
      },
      {
        label: "zero-progress first-call output_truncated still trips maxConsecutiveFailedRuns",
        runResult: {
          status: "failed",
          endReason: "provider_error",
          failure: {
            code: "output_truncated",
            message: "model output was truncated by the token limit",
          },
          modelCallCount: 1,
          toolCallCount: 0,
        },
        expectedLimitedAfter2Runs: true,
        expectedRunCountAfter3Ticks: 2,
      },
      {
        label: "zero-progress first-call timeout still trips maxConsecutiveFailedRuns",
        runResult: {
          status: "failed",
          endReason: "timeout",
          modelCallCount: 1,
          toolCallCount: 0,
        },
        expectedLimitedAfter2Runs: true,
        expectedRunCountAfter3Ticks: 2,
      },
      {
        label: "provider_error after tool calls still trips maxConsecutiveFailedRuns",
        runResult: {
          status: "failed",
          endReason: "provider_error",
          failure: {
            code: "protocol",
            message: "Provider returned invalid JSON",
          },
          modelCallCount: 5,
          toolCallCount: 4,
        },
        expectedLimitedAfter2Runs: true,
        expectedRunCountAfter3Ticks: 2,
      },
    ];

    for (const tc of cases) {
      let now = 10_000;
      let runCount = 0;
      let observerListener:
        | ((event: { kind: string; at: number; payload: unknown }) => void)
        | undefined;
      const driver = createSessionDriver({
        service: {
          get: async () => ({
            sessionKey: "s-timeout",
            phase: "running",
            briefDelivered: true,
            updatedAt: now,
          }),
          spec: async () => ({
            limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 2 },
            driver: { idleHeartbeatSeconds: 30, maxIdleHeartbeatSeconds: 300 },
          }),
          workspace: async () => null,
          driverPort: async () => ({
            sessionId: "ses-timeout",
            runtime: {
              getSessionStatus: async () => ({ openExecutionIds: [] }),
              run: async () => {
                runCount += 1;
                return tc.runResult;
              },
            },
            observer: {
              subscribe: (
                listener: (event: { kind: string; at: number; payload: unknown }) => void
              ) => {
                observerListener = listener;
                return () => undefined;
              },
            },
            drainSignals: () => [],
          }),
          openingRunInput: async () => null,
          markOpeningDelivered: async () => undefined,
          recordRunFinished: async () => undefined,
          adapterHealth: () => ({ state: "ready", since: 9_000 }),
          subscribeReflexTriggers: () => () => undefined,
        } as never,
        wakeups: {
          read: async () => null,
          clear: async () => undefined,
          schedule: async () => undefined,
          subscribe: () => () => undefined,
        } as never,
        clock: () => now,
        timer: { schedule: () => () => undefined },
      });
      try {
        await driver.start("s-timeout", { triggerInitialRun: true });
        assert.equal(runCount, 1, `${tc.label}: initial run`);
        // Advance past both 3s budget follow-up and 30s heartbeat so run #2 executes.
        now += 35_000;
        await driver.tick("s-timeout");
        assert.equal(runCount, 2, `${tc.label}: second run`);
        // Advance past backoff so tick #3 tests whether circuit breaker tripped.
        now += 120_000;
        await driver.tick("s-timeout");
        assert.equal(
          driver.status("s-timeout")?.limited,
          tc.expectedLimitedAfter2Runs,
          `${tc.label}: limited flag after 2 runs`
        );
        assert.equal(
          runCount,
          tc.expectedRunCountAfter3Ticks,
          `${tc.label}: run count after 3rd tick`
        );

        if (tc.expectedLimitedAfter2Runs) {
          // A failed wakeup_run_finished must NOT clear the failure lock.
          observerListener?.({
            kind: "wakeup_run_finished",
            at: now,
            payload: { error: new Error("provider still down") },
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(
            driver.status("s-timeout")?.limited,
            true,
            `${tc.label}: failed wakeup_run_finished keeps failure lock`
          );

          // A failed wakeup_run_finished with non-budget provider_error must NOT clear the lock.
          observerListener?.({
            kind: "wakeup_run_finished",
            at: now,
            payload: {
              result: {
                status: "failed",
                endReason: "provider_error",
                failure: { code: "protocol", message: "invalid JSON" },
                modelCallCount: 3,
                toolCallCount: 2,
              },
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(
            driver.status("s-timeout")?.limited,
            true,
            `${tc.label}: provider_error wakeup_run_finished keeps failure lock`
          );

          // A productive output_truncated wakeup_run_finished behaves like budget exhaustion and clears the lock.
          observerListener?.({
            kind: "wakeup_run_finished",
            at: now,
            payload: {
              result: {
                status: "failed",
                endReason: "provider_error",
                failure: {
                  code: "output_truncated",
                  message: "model output was truncated by the token limit",
                },
                modelCallCount: 3,
                toolCallCount: 2,
              },
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(
            driver.status("s-timeout")?.limited,
            false,
            `${tc.label}: productive output_truncated wakeup_run_finished clears failure lock`
          );

          // A completed wakeup_run_finished proves recovery and keeps lock cleared.
          observerListener?.({
            kind: "wakeup_run_finished",
            at: now,
            payload: {
              result: {
                status: "completed",
                endReason: "final_response",
                modelCallCount: 2,
                toolCallCount: 1,
              },
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          assert.equal(
            driver.status("s-timeout")?.limited,
            false,
            `${tc.label}: completed wakeup_run_finished clears failure lock`
          );
          now += 35_000;
          await driver.tick("s-timeout");
          assert.equal(
            runCount,
            3,
            `${tc.label}: driver resumes ticks after completed wakeup_run_finished`
          );
        }
      } finally {
        await driver.stop("s-timeout");
      }
    }
  });

  it("forwards real runId to recordRunFinished for both direct runs and wakeup_run_finished events", async () => {
    const recordedRunIds: Array<string | undefined> = [];
    let observerListener:
      | ((event: { readonly kind: string; readonly at: number; readonly payload: unknown }) => void)
      | undefined;
    let now = 1_000;
    const driver = createSessionDriver({
      service: {
        get: async () => ({
          sessionKey: "s-runid",
          phase: "running",
          briefDelivered: true,
          lastRunEndedAt: null,
        }),
        spec: async () => ({
          sessionKey: "s-runid",
          driver: { idleHeartbeatSeconds: 30 },
          limits: {},
        }),
        subscribeReflexTriggers: () => () => undefined,
        openingInput: async () => null,
        markOpeningDelivered: async () => undefined,
        recordRunFinished: async (_sessionKey: string, runId?: string) => {
          recordedRunIds.push(runId);
        },
        flushLearning: async () => undefined,
        adapterHealth: () => ({ state: "ready", since: 1_000 }),
        workspace: async () => null,
        continuationState: () => null,
        driverPort: async () => ({
          sessionId: "ses_runid",
          runtime: {
            getSessionStatus: async () => ({
              openExecutionIds: [],
              runningExecutionIds: [],
            }),
            run: async () => ({
              runId: "run_direct_1",
              status: "completed",
              endReason: "final_response",
              modelCallCount: 1,
              toolCallCount: 0,
            }),
          },
          observer: {
            subscribe: (
              fn: (event: { readonly kind: string; readonly at: number; readonly payload: unknown }) => void
            ) => {
              observerListener = fn;
              return () => undefined;
            },
          },
          drainSignals: () => [],
        }),
      } as never,
      wakeups: {
        read: async () => null,
        clear: async () => undefined,
        schedule: async () => undefined,
        subscribe: () => () => undefined,
      } as never,
      clock: () => now,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-runid", { triggerInitialRun: true });
      observerListener?.({
        kind: "wakeup_run_finished",
        at: now,
        payload: {
          result: {
            runId: "run_wakeup_nested_2",
            status: "completed",
            endReason: "final_response",
          },
        },
      });
      observerListener?.({
        kind: "wakeup_run_finished",
        at: now,
        payload: {
          runId: "run_wakeup_error_3",
          error: new Error("transient"),
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(recordedRunIds, [
        "run_direct_1",
        "run_wakeup_nested_2",
        "run_wakeup_error_3",
      ]);
    } finally {
      await driver.stop("s-runid");
    }
  });

  it("delivers the factual stage review on one deliberate heartbeat after two active runs", async (t) => {
    let calls = 0;
    const fx = await fixture({ model: () => ({
      id: "probe", async generate() {
        ++calls;
        return calls === 1 || calls === 3
          ? toolCall("agenda-" + calls, "context__agenda", { operation: "list" })
          : stopResponse();
      },
    }) });
    t.after(() => fx.cleanup());
    await started(fx, spec({
      brief: { goal: { description: "Observe the map" } },
      affect: { enabled: true, stallRuns: 2, boredomReviewThreshold: 0.1 },
      driver: { idleHeartbeatSeconds: 1, modeDefaults: { first_run: "fast", idle_heartbeat: "fast" } },
    }));
    await fx.driver.start("session-1");
    fx.now.value += 1000;
    await fx.driver.tick("session-1");
    assert.equal(fx.requests.at(-1)?.model, "fast-model");
    fx.now.value += 1000;
    await fx.driver.tick("session-1");
    const reviewed = fx.requests.at(-1);
    assert.equal(reviewed?.model, "deliberate-model");
    assert.match(reviewed.messages.map(message => message.content).join("\n"), /Factual stage review only/);
    assert.equal((await fx.service.workspace("session-1"))?.lifecycle, "open");
  });

  it("escalates idle_heartbeat to deliberate mode when goal stagnation escalation is pending", async () => {
    let now = 10_000;
    const triggers: unknown[] = [];
    let escalationPending = true;
    const driver = createSessionDriver({
      service: {
        get: async () => ({
          sessionKey: "s-stag",
          phase: "running",
          briefDelivered: true,
          lastRunEndedAt: now - 30_000,
          offlineIntervals: [],
        }),
        spec: async () => ({
          limits: { maxRunsPerHour: 100 },
          driver: {
            idleHeartbeatSeconds: 5,
            maxIdleHeartbeatSeconds: 60,
          },
        }),
        workspace: async () => ({
          workspaceId: "ws_1",
          lifecycle: "open",
        }),
        consumeGoalStagnationEscalation: () => {
          if (!escalationPending) return false;
          escalationPending = false;
          return true;
        },
        openingRunInput: async () => null,
        markOpeningDelivered: async () => undefined,
        recordRunFinished: async () => undefined,
        subscribeReflexTriggers: () => () => undefined,
        adapterHealth: () => ({ state: "ready", observedAt: now }),
        flushLearning: async () => undefined,
        driverPort: async () => ({
          sessionId: "ses_stag",
          observer: { subscribe: () => () => undefined, history: () => [] },
          runtime: {
            getSessionStatus: async () => ({
              openExecutionIds: [],
              runningExecutionIds: [],
            }),
            run: async (input: { readonly trigger: unknown }) => {
              triggers.push(input.trigger);
              return { runId: `run_${triggers.length}`, status: "completed", endReason: "final_response" };
            },
          },
          drainSignals: () => [],
        }),
      } as never,
      wakeups: {
        read: async () => null,
        clear: async () => undefined,
        schedule: async () => undefined,
        subscribe: () => () => undefined,
      } as never,
      clock: () => now,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-stag");
      now += 10_000;
      await driver.tick("s-stag");
      now += 10_000;
      await driver.tick("s-stag");
      assert.equal(triggers.length, 2);
      assert.deepEqual(triggers[0], {
        type: "scheduled",
        reason: "idle_heartbeat",
        mode: "deliberate",
      });
      assert.deepEqual(triggers[1], {
        type: "scheduled",
        reason: "idle_heartbeat",
      });
    } finally {
      await driver.stop("s-stag");
    }
  });

  it("escalates idle_heartbeat to deliberate mode when no active stage workspace is open and planning escalation is pending", async () => {
    let now = 10_000;
    const triggers: unknown[] = [];
    let pending = true;
    const driver = createSessionDriver({
      service: {
        get: async () => ({
          sessionKey: "s-empty-stage",
          phase: "running",
          briefDelivered: true,
          lastRunEndedAt: now - 30_000,
          offlineIntervals: [],
        }),
        spec: async () => ({
          limits: { maxRunsPerHour: 100 },
          driver: {
            idleHeartbeatSeconds: 5,
            maxIdleHeartbeatSeconds: 60,
          },
        }),
        workspace: async () => null,
        consumeGoalStagnationEscalation: () => {
          if (!pending) return false;
          pending = false;
          return true;
        },
        openingRunInput: async () => null,
        markOpeningDelivered: async () => undefined,
        recordRunFinished: async () => undefined,
        subscribeReflexTriggers: () => () => undefined,
        adapterHealth: () => ({ state: "ready", observedAt: now }),
        flushLearning: async () => undefined,
        driverPort: async () => ({
          sessionId: "ses_empty_stage",
          observer: { subscribe: () => () => undefined, history: () => [] },
          runtime: {
            getSessionStatus: async () => ({
              openExecutionIds: [],
              runningExecutionIds: [],
            }),
            run: async (input: { readonly trigger: unknown }) => {
              triggers.push(input.trigger);
              return {
                runId: `run_${triggers.length}`,
                status: "completed",
                endReason: "final_response",
              };
            },
          },
          drainSignals: () => [],
        }),
      } as never,
      wakeups: {
        read: async () => null,
        clear: async () => undefined,
        schedule: async () => undefined,
        subscribe: () => () => undefined,
      } as never,
      clock: () => now,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-empty-stage");
      now += 10_000;
      await driver.tick("s-empty-stage");
      now += 10_000;
      await driver.tick("s-empty-stage");
      assert.equal(triggers.length, 2);
      assert.deepEqual(triggers[0], {
        type: "scheduled",
        reason: "idle_heartbeat",
        mode: "deliberate",
      });
      assert.deepEqual(triggers[1], {
        type: "scheduled",
        reason: "idle_heartbeat",
      });
    } finally {
      await driver.stop("s-empty-stage");
    }
  });

  it("gates pre_plan on quiet time since lastRunEndedAt and suppresses it when an Agent sleep wakeup is active", async () => {
    const cases: readonly {
      readonly label: string;
      readonly execStartedAt: number;
      readonly lastRunEndedAt: number;
      readonly activeWakeupAt: number | null;
      readonly advanceToMs: number;
      readonly expectPrePlan: boolean;
    }[] = [
      {
        label: "fires after 45s of quiet runtime following lastRunEndedAt",
        execStartedAt: 10_000,
        lastRunEndedAt: 12_000,
        activeWakeupAt: null,
        advanceToMs: 57_000,
        expectPrePlan: true,
      },
      {
        label: "waits when execution started 50s ago but previous Run only ended 5s ago",
        execStartedAt: 10_000,
        lastRunEndedAt: 52_000,
        activeWakeupAt: null,
        advanceToMs: 57_000,
        expectPrePlan: false,
      },
      {
        label: "suppresses pre_plan when Agent already scheduled an active future wakeup",
        execStartedAt: 10_000,
        lastRunEndedAt: 11_000,
        activeWakeupAt: 100_000,
        advanceToMs: 60_000,
        expectPrePlan: false,
      },
    ];

    for (const tc of cases) {
      let now = tc.lastRunEndedAt;
      const triggers: unknown[] = [];
      const driver = createSessionDriver({
        service: {
          get: async () => ({
            sessionKey: "s-preplan",
            phase: "running",
            briefDelivered: true,
            lastRunEndedAt: tc.lastRunEndedAt,
            offlineIntervals: [],
          }),
          spec: async () => ({
            limits: { maxRunsPerHour: 100 },
            driver: { idleHeartbeatSeconds: 60, maxIdleHeartbeatSeconds: 120 },
          }),
          continuationState: () => ({
            inFlight: {
              executionId: "exec_long_1",
              skillId: "move.goto",
              startedAt: tc.execStartedAt,
            },
            queued: null,
          }),
          openingRunInput: async () => null,
          markOpeningDelivered: async () => undefined,
          recordRunFinished: async () => undefined,
          subscribeReflexTriggers: () => () => undefined,
          adapterHealth: () => ({ state: "ready", observedAt: now }),
          flushLearning: async () => undefined,
          driverPort: async () => ({
            sessionId: "ses_preplan",
            observer: { subscribe: () => () => undefined, history: () => [] },
            runtime: {
              getSessionStatus: async () => ({
                openExecutionIds: ["exec_long_1"],
                runningExecutionIds: ["exec_long_1"],
              }),
              run: async (input: { readonly trigger: unknown }) => {
                triggers.push(input.trigger);
                return {
                  runId: `run_${triggers.length}`,
                  status: "completed",
                  endReason: "final_response",
                };
              },
            },
            drainSignals: () => [],
          }),
        } as never,
        wakeups: {
          read: async () =>
            tc.activeWakeupAt === null
              ? null
              : {
                  id: "w-active",
                  at: tc.activeWakeupAt,
                  scheduledAt: tc.lastRunEndedAt,
                },
          clear: async () => undefined,
          schedule: async () => undefined,
          subscribe: () => () => undefined,
        } as never,
        clock: () => now,
        timer: { schedule: () => () => undefined },
      });
      try {
        await driver.start("s-preplan");
        now = tc.advanceToMs;
        await driver.tick("s-preplan");
        assert.equal(
          triggers.some(
            (t) =>
              typeof t === "object" &&
              t !== null &&
              (t as { reason?: string }).reason === "pre_plan"
          ),
          tc.expectPrePlan,
          tc.label
        );
      } finally {
        await driver.stop("s-preplan");
      }
    }
  });

  it("honors driver.prePlanDelayMs for pre_plan firing and timer scheduling", async () => {
    const baseline = 10_000;
    const cases: readonly {
      readonly label: string;
      readonly prePlanDelayMs?: number;
      readonly advanceMs: number;
      readonly expectPrePlan: boolean;
    }[] = [
      {
        label: "default 45000ms does not fire at 25000ms",
        advanceMs: 25_000,
        expectPrePlan: false,
      },
      {
        label: "default 45000ms fires at 45000ms",
        advanceMs: 45_000,
        expectPrePlan: true,
      },
      {
        label: "custom 15000ms does not fire at 14000ms",
        prePlanDelayMs: 15_000,
        advanceMs: 14_000,
        expectPrePlan: false,
      },
      {
        label: "custom 15000ms fires at 15000ms",
        prePlanDelayMs: 15_000,
        advanceMs: 15_000,
        expectPrePlan: true,
      },
      {
        label: "prePlanDelayMs 0 suppresses pre_plan after 120000ms",
        prePlanDelayMs: 0,
        advanceMs: 120_000,
        expectPrePlan: false,
      },
    ];

    for (const tc of cases) {
      let now = baseline;
      const triggers: unknown[] = [];
      const delays: number[] = [];
      const driver = createSessionDriver({
        service: {
          get: async () => ({
            sessionKey: "s-preplan-delay",
            phase: "running",
            briefDelivered: true,
            lastRunEndedAt: baseline,
            offlineIntervals: [],
          }),
          spec: async () => ({
            limits: { maxRunsPerHour: 100 },
            driver: {
              idleHeartbeatSeconds: 60,
              maxIdleHeartbeatSeconds: 120,
              ...(tc.prePlanDelayMs === undefined
                ? {}
                : { prePlanDelayMs: tc.prePlanDelayMs }),
            },
          }),
          continuationState: () => ({
            inFlight: {
              executionId: "exec_long_1",
              skillId: "move.goto",
              startedAt: baseline,
            },
            queued: null,
          }),
          openingRunInput: async () => null,
          markOpeningDelivered: async () => undefined,
          recordRunFinished: async () => undefined,
          subscribeReflexTriggers: () => () => undefined,
          adapterHealth: () => ({ state: "ready", observedAt: now }),
          flushLearning: async () => undefined,
          driverPort: async () => ({
            sessionId: "ses_preplan_delay",
            observer: { subscribe: () => () => undefined, history: () => [] },
            runtime: {
              getSessionStatus: async () => ({
                openExecutionIds: ["exec_long_1"],
                runningExecutionIds: ["exec_long_1"],
              }),
              run: async (input: { readonly trigger: unknown }) => {
                triggers.push(input.trigger);
                return {
                  runId: `run_${triggers.length}`,
                  status: "completed",
                  endReason: "final_response",
                };
              },
            },
            drainSignals: () => [],
          }),
        } as never,
        wakeups: {
          read: async () => null,
          clear: async () => undefined,
          schedule: async () => undefined,
          subscribe: () => () => undefined,
        } as never,
        clock: () => now,
        timer: {
          schedule(delayMs: number) {
            delays.push(delayMs);
            return () => undefined;
          },
        },
      });
      try {
        await driver.start("s-preplan-delay");
        delays.length = 0;
        now = baseline + tc.advanceMs;
        await driver.tick("s-preplan-delay");
        assert.equal(
          triggers.some(
            (t) =>
              typeof t === "object" &&
              t !== null &&
              (t as { reason?: string }).reason === "pre_plan"
          ),
          tc.expectPrePlan,
          tc.label
        );
        if (tc.prePlanDelayMs === 0) {
          assert.equal(
            delays.includes(200),
            false,
            `${tc.label}: a disabled pre_plan must not schedule an imminent timer`
          );
        }
      } finally {
        await driver.stop("s-preplan-delay");
      }
    }
  });

  it("defers continuation_result wakeups while an execution is in flight and clears stale continuation wakeups once signals are drained", async () => {
    const cases = [
      {
        label: "event wakeup draining continuation signals clears pendingContinuationWakeup so no phantom run fires",
        runningIdsAfter: ["exec_new_1"],
        flushStartsEventRun: true,
        expectContinuationRunWhileBusy: false,
        expectContinuationRunAfterIdle: false,
      },
      {
        label: "continuation signal arriving mid-run defers while new execution runs, then fires once idle if still undrained",
        runningIdsAfter: ["exec_new_2"],
        flushStartsEventRun: false,
        expectContinuationRunWhileBusy: false,
        expectContinuationRunAfterIdle: true,
      },
    ] as const;

    for (const tc of cases) {
      let now = 10_000;
      let runningIds: string[] = [];
      let pendingEvents = 0;
      let continuationListener: ((sessionKey: string) => void) | undefined;
      let observerListener: ((event: { kind: string; payload?: unknown }) => void) | undefined;
      const queuedSignals: Array<{ id: string; kind: "event"; source: string; summary: string; createdAt: number }> = [];
      const triggers: unknown[] = [];

      const driver = createSessionDriver({
        service: {
          get: async () => ({
            sessionKey: "s-cont",
            phase: "running",
            briefDelivered: true,
            lastRunEndedAt: now,
            offlineIntervals: [],
          }),
          spec: async () => ({
            limits: { maxRunsPerHour: 100 },
            driver: { idleHeartbeatSeconds: 60, maxIdleHeartbeatSeconds: 120 },
          }),
          continuationState: () => ({ inFlight: null, queued: null }),
          subscribeContinuationTriggers: (_sk: string, cb: (sessionKey: string) => void) => {
            continuationListener = cb;
            return () => {
              continuationListener = undefined;
            };
          },
          openingRunInput: async () => null,
          markOpeningDelivered: async () => undefined,
          recordRunFinished: async () => undefined,
          subscribeReflexTriggers: () => () => undefined,
          adapterHealth: () => ({ state: "ready", observedAt: now }),
          flushLearning: async () => undefined,
          driverPort: async () => ({
            sessionId: "ses_cont",
            observer: {
              subscribe: (cb: (event: { kind: string; payload?: unknown }) => void) => {
                observerListener = cb;
                return () => {
                  observerListener = undefined;
                };
              },
              history: () => [],
            },
            runtime: {
              getSessionStatus: async () => ({
                openExecutionIds: runningIds,
                runningExecutionIds: runningIds,
              }),
              getPendingEventCount: async () => pendingEvents,
              processPendingEvents: async () => {
                if (pendingEvents > 0) {
                  pendingEvents = 0;
                  queuedSignals.splice(0);
                  observerListener?.({ kind: "wakeup_run_accepted" });
                  triggers.push({ type: "event" });
                  runningIds = [...tc.runningIdsAfter];
                  observerListener?.({
                    kind: "wakeup_run_finished",
                    payload: { result: { runId: "run_ev", status: "completed", endReason: "final_response" } },
                  });
                  return { wakeup: { started: true } };
                }
                return { wakeup: { started: false } };
              },
              run: async (input: { readonly trigger: unknown }) => {
                triggers.push(input.trigger);
                return {
                  runId: `run_${triggers.length}`,
                  status: "completed",
                  endReason: "final_response",
                };
              },
            },
            drainSignals: () => queuedSignals.splice(0),
          }),
        } as never,
        wakeups: {
          read: async () => null,
          clear: async () => undefined,
          schedule: async () => undefined,
          subscribe: () => () => undefined,
        } as never,
        clock: () => now,
        timer: { schedule: () => () => undefined },
      });

      try {
        await driver.start("s-cont");
        triggers.length = 0;

        // Simulate continuation completing just before/during another run starting a new long execution.
        queuedSignals.push({
          id: "continuation:terminal:queued_1:6",
          kind: "event",
          source: "continuation_result",
          summary: "done",
          createdAt: now,
        });
        pendingEvents = tc.flushStartsEventRun ? 1 : 0;
        runningIds = tc.flushStartsEventRun ? [] : [...tc.runningIdsAfter];
        continuationListener?.("s-cont");
        await driver.tick("s-cont");
        await driver.tick("s-cont");

        const contRunsWhileBusy = triggers.filter(
          (t) =>
            typeof t === "object" &&
            t !== null &&
            (t as { reason?: string }).reason === "continuation_result"
        );
        assert.equal(
          contRunsWhileBusy.length > 0,
          tc.expectContinuationRunWhileBusy,
          `${tc.label} (while execution is in flight)`
        );

        // Once the active execution finishes without an event wakeup, check idle behavior.
        runningIds = [];
        now += 1_000;
        await driver.tick("s-cont");
        const contRunsAfterIdle = triggers.filter(
          (t) =>
            typeof t === "object" &&
            t !== null &&
            (t as { reason?: string }).reason === "continuation_result"
        );
        assert.equal(
          contRunsAfterIdle.length > 0,
          tc.expectContinuationRunAfterIdle,
          `${tc.label} (after execution becomes idle)`
        );
      } finally {
        await driver.stop("s-cont");
      }
    }

    // Also verify runOnce failure/race recovery:
    // 1) Consecutive runtime.run failures (1st with serviceSignals, 2nd with empty
    //    serviceSignals) preserve pendingContinuationWakeup from state.pendingSignals.
    // 2) recordRunFinished throwing after runtime.run already succeeded does NOT
    //    re-queue already-delivered continuation signals or re-arm pendingContinuationWakeup.
    let now = 20_000;
    let runThrowsRemaining = 2;
    let throwOnRecordFinished = false;
    let continuationListener: ((sessionKey: string) => void) | undefined;
    const queuedSignals: Array<{ id: string; kind: "event"; source: string; summary: string; createdAt: number }> = [];
    const deliveredSignalBatches: string[][] = [];

    const recoveryDriver = createSessionDriver({
      service: {
        get: async () => ({
          sessionKey: "s-cont-err",
          phase: "running",
          briefDelivered: true,
          lastRunEndedAt: now,
          offlineIntervals: [],
        }),
        spec: async () => ({
          limits: { maxRunsPerHour: 100 },
          driver: { idleHeartbeatSeconds: 60, maxIdleHeartbeatSeconds: 120 },
        }),
        continuationState: () => ({ inFlight: null, queued: null }),
        subscribeContinuationTriggers: (_sk: string, cb: (sessionKey: string) => void) => {
          continuationListener = cb;
          return () => {
            continuationListener = undefined;
          };
        },
        openingRunInput: async () => null,
        markOpeningDelivered: async () => undefined,
        recordRunFinished: async () => {
          if (throwOnRecordFinished) {
            throw new Error("recordRunFinished persist failure");
          }
        },
        subscribeReflexTriggers: () => () => undefined,
        adapterHealth: () => ({ state: "ready", observedAt: now }),
        flushLearning: async () => undefined,
        driverPort: async () => ({
          sessionId: "ses_cont_err",
          observer: { subscribe: () => () => undefined, history: () => [] },
          runtime: {
            getSessionStatus: async () => ({ openExecutionIds: [], runningExecutionIds: [] }),
            getPendingEventCount: async () => 0,
            processPendingEvents: async () => ({ wakeup: { started: false } }),
            run: async (input: { readonly signals?: readonly { readonly id: string }[] }) => {
              if (runThrowsRemaining > 0) {
                runThrowsRemaining -= 1;
                throw new Error("session ses_cont_err already has an active run");
              }
              deliveredSignalBatches.push((input.signals ?? []).map((s) => s.id));
              return { runId: "run_recovered", status: "completed", endReason: "final_response" };
            },
          },
          drainSignals: () => queuedSignals.splice(0),
        }),
      } as never,
      wakeups: {
        read: async () => null,
        clear: async () => undefined,
        schedule: async () => undefined,
        subscribe: () => () => undefined,
      } as never,
      clock: () => now,
      timer: { schedule: () => () => undefined },
    });

    try {
      await recoveryDriver.start("s-cont-err");
      deliveredSignalBatches.length = 0;

      queuedSignals.push({
        id: "continuation:terminal:queued_err:1",
        kind: "event",
        source: "continuation_result",
        summary: "done",
        createdAt: now,
      });
      continuationListener?.("s-cont-err");
      // Tick 1 (scheduled on tickChain by continuationListener): drainSignals returns signal, runtime.run races -> pushed to pendingSignals.
      // Tick 2 (chained below): drainSignals returns [], runtime.run races again -> pendingSignals still keeps pendingContinuationWakeup = true.
      await recoveryDriver.tick("s-cont-err");
      assert.equal(deliveredSignalBatches.length, 0);
      // Tick 3: runtime.run succeeds and receives the preserved continuation_result signal once.
      await recoveryDriver.tick("s-cont-err");
      assert.deepEqual(deliveredSignalBatches, [["continuation:terminal:queued_err:1"]]);

      // Now verify recordRunFinished throwing after runtime.run succeeds does NOT re-arm continuation wakeup.
      throwOnRecordFinished = true;
      queuedSignals.push({
        id: "continuation:terminal:queued_err:2",
        kind: "event",
        source: "continuation_result",
        summary: "done-2",
        createdAt: now + 100,
      });
      continuationListener?.("s-cont-err");
      await recoveryDriver.tick("s-cont-err");
      assert.equal(
        recoveryDriver.status("s-cont-err")?.lastError,
        "recordRunFinished persist failure"
      );
      assert.deepEqual(deliveredSignalBatches, [
        ["continuation:terminal:queued_err:1"],
        ["continuation:terminal:queued_err:2"],
      ]);
      throwOnRecordFinished = false;
      now += 1_000;
      await recoveryDriver.tick("s-cont-err");
      assert.equal(
        deliveredSignalBatches.length,
        2,
        "already-delivered continuation signal must not replay after recordRunFinished throws"
      );
    } finally {
      await recoveryDriver.stop("s-cont-err");
    }
  });

  it("schedules fast follow-up when a closed stage boundary awaits deliberate planning", async () => {
    let now = 1_000;
    let pendingBoundary = true;
    const scheduledDelays: number[] = [];
    const runTriggers: unknown[] = [];

    const boundaryDriver = createSessionDriver({
      service: {
        get: async () => ({ phase: "running" }),
        spec: async () => ({
          driver: { idleHeartbeatSeconds: 30, prePlanDelayMs: 0 },
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
        }),
        workspace: async () => ({ lifecycle: "closed" }),
        hasPendingClosedStageBoundary: () => pendingBoundary,
        openingRunInput: async () => null,
        markOpeningDelivered: async () => undefined,
        recordRunFinished: async () => undefined,
        subscribeReflexTriggers: () => () => undefined,
        adapterHealth: () => ({ status: "healthy" }),
        flushLearning: async () => undefined,
        driverPort: async () => ({
          sessionId: "ses_boundary",
          observer: { subscribe: () => () => undefined, history: () => [] },
          runtime: {
            getSessionStatus: async () => ({
              activeRun: undefined,
              openExecutionIds: [],
              runningExecutionIds: [],
            }),
            getPendingEventCount: async () => 0,
            processPendingEvents: async () => ({ wakeup: { started: false } }),
            run: async (input: { trigger: unknown }) => {
              runTriggers.push(input.trigger);
              pendingBoundary = false;
              return { runId: "run_boundary", status: "completed", endReason: "final_response" };
            },
          },
          drainSignals: () => [],
        }),
      } as never,
      wakeups: {
        read: async () => null,
        clear: async () => undefined,
        schedule: async () => undefined,
        subscribe: () => () => undefined,
      } as never,
      clock: () => now,
      timer: {
        schedule: (delayMs) => {
          scheduledDelays.push(delayMs);
          return () => undefined;
        },
      },
    });

    try {
      await boundaryDriver.start("s-boundary");
      // Opening tick found no openingRunInput and closed workspace, yet pendingBoundary=true
      // must schedule the 3s fast follow-up instead of sleeping 30s.
      assert.equal(runTriggers.length, 0);
      assert.equal(scheduledDelays.at(-1), 3_000, "pending closed-stage boundary uses fast 3s follow-up");

      now += 3_000;
      await boundaryDriver.tick("s-boundary");
      assert.equal(runTriggers.length, 1, "fast follow-up triggers idle_heartbeat planning turn at +3s");
      assert.deepEqual(runTriggers[0], { type: "scheduled", reason: "idle_heartbeat" });
      assert.equal(
        scheduledDelays.at(-1),
        60_000,
        "after boundary is consumed with no open stage or tool calls, driver exits fast follow-up and backs off to 60s"
      );
    } finally {
      await boundaryDriver.stop("s-boundary");
    }
  });

  it("driver passes reasoningMode='fast' to drainSignals for fast-locked wakeups and preserves stage_review until a non-fast turn", async () => {
    const drainCalls: Array<{ readonly reasoningMode?: string } | undefined> = [];
    const deliveredSources: string[][] = [];
    const queue = [
      { id: "sr-1", kind: "observation" as const, source: "stage_review", summary: "review", createdAt: 1_000 },
      { id: "other-1", kind: "event" as const, source: "reflex_result", summary: "reflex", createdAt: 1_001 },
    ];
    let now = 10_000;
    let wakeup: { id: string; at: number; reason: string; mode?: "fast" | "deliberate" } | null = null;
    const service = {
      async get() {
        return { sessionKey: "s-fast-drain", phase: "running", briefDelivered: true, updatedAt: now };
      },
      async spec() {
        return {
          driver: { idleHeartbeatSeconds: 60, maxIdleHeartbeatSeconds: 300 },
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
        };
      },
      async driverPort() {
        return {
          sessionId: "ses-fast-drain",
          observer: { subscribe: () => () => undefined },
          drainSignals: (opts?: { readonly reasoningMode?: string }) => {
            drainCalls.push(opts);
            if (opts?.reasoningMode === "fast") {
              const out = queue.filter((s) => s.source !== "stage_review");
              queue.splice(0, queue.length, ...queue.filter((s) => s.source === "stage_review"));
              return out;
            }
            return queue.splice(0);
          },
          runtime: {
            async getSessionStatus() {
              return { activeRun: undefined, openExecutionIds: [] };
            },
            async getPendingEventCount() {
              return 0;
            },
            async run(input: { signals?: ReadonlyArray<{ source?: string }> }) {
              deliveredSources.push((input.signals ?? []).map((s) => s.source ?? "unknown"));
              return { runId: "run-1", status: "completed", endReason: "final_response" };
            },
          },
        };
      },
      async openingRunInput() {
        return null;
      },
      async markOpeningDelivered() {},
      async recordRunFinished() {},
      subscribeReflexTriggers() {
        return () => undefined;
      },
      adapterHealth() {
        return null;
      },
    };
    const driver = createSessionDriver({
      service: service as never,
      wakeups: {
        async read() {
          return wakeup;
        },
        async clear() {
          wakeup = null;
        },
        subscribe() {
          return () => undefined;
        },
      } as never,
      clock: () => now,
      timer: { schedule: () => () => undefined },
    });
    try {
      await driver.start("s-fast-drain");
      // 1. Fast-locked reflex_result wakeup passes reasoningMode: "fast" and withholds stage_review.
      await driver.notifyReflexResult("s-fast-drain");
      assert.deepEqual(drainCalls.at(-1), { reasoningMode: "fast" });
      assert.deepEqual(deliveredSources.at(-1), ["reflex_result"]);

      // 2. Fast-locked agent_wakeup(mode: "fast") also withholds stage_review.
      wakeup = { id: "w-fast", at: now, reason: "quick check", mode: "fast" };
      await driver.tick("s-fast-drain");
      assert.deepEqual(drainCalls.at(-1), { reasoningMode: "fast" });
      assert.deepEqual(deliveredSources.at(-1), []);

      // 3. Standard agent_wakeup (mode: undefined) drains stage_review cleanly.
      wakeup = { id: "w-normal", at: now, reason: "plan next" };
      await driver.tick("s-fast-drain");
      assert.equal(drainCalls.at(-1), undefined);
      assert.deepEqual(deliveredSources.at(-1), ["stage_review"]);
    } finally {
      await driver.stop("s-fast-drain");
    }
  });

  it("releases withheld stage_review after repeated or prolonged blocking fast agent_wakeups while resetting on non-blocking or non-fast turns", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly steps: ReadonlyArray<{
        readonly waitMs: number;
        readonly mode?: "fast" | "deliberate";
        readonly interveningHeartbeat?: boolean;
        readonly expectReleased: boolean;
      }>;
    }> = [
      {
        label: "3rd consecutive blocking fast wakeup releases stage_review and resets counter",
        steps: [
          { waitMs: 60_000, mode: "fast", expectReleased: false },
          { waitMs: 60_000, mode: "fast", expectReleased: false },
          { waitMs: 60_000, mode: "fast", expectReleased: true },
          { waitMs: 60_000, mode: "fast", expectReleased: false },
        ],
      },
      {
        label: "cumulative blocking fast wait >= 5 min releases stage_review on 2nd wakeup",
        steps: [
          { waitMs: 180_000, mode: "fast", expectReleased: false },
          { waitMs: 120_000, mode: "fast", expectReleased: true },
        ],
      },
      {
        label: "non-blocking afterSeconds=0 fast wakeup resets streak and keeps stage_review withheld",
        steps: [
          { waitMs: 60_000, mode: "fast", expectReleased: false },
          { waitMs: 60_000, mode: "fast", expectReleased: false },
          { waitMs: 0, mode: "fast", expectReleased: false },
          { waitMs: 60_000, mode: "fast", expectReleased: false },
        ],
      },
      {
        label: "intervening non-fast heartbeat run resets blocking fast wakeup streak",
        steps: [
          { waitMs: 60_000, mode: "fast", expectReleased: false },
          { waitMs: 60_000, mode: "fast", expectReleased: false },
          { waitMs: 60_000, mode: "fast", interveningHeartbeat: true, expectReleased: false },
        ],
      },
    ];

    for (const tc of cases) {
      const drainCalls: Array<{ readonly reasoningMode?: string } | undefined> = [];
      const deliveredSources: string[][] = [];
      const triggerModes: Array<string | undefined> = [];
      const queue: Array<{
        readonly id: string;
        readonly kind: "observation";
        readonly source: string;
        readonly summary: string;
        readonly createdAt: number;
      }> = [];
      let now = 10_000;
      let wakeup: {
        id: string;
        scheduledAt: number;
        at: number;
        mode?: "fast" | "deliberate";
      } | null = null;
      const service = {
        async get() {
          return { sessionKey: "s-fast-streak", phase: "running", briefDelivered: true, updatedAt: now };
        },
        async spec() {
          return {
            driver: { idleHeartbeatSeconds: 60, maxIdleHeartbeatSeconds: 300 },
            limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
          };
        },
        async driverPort() {
          return {
            sessionId: "ses-fast-streak",
            observer: { subscribe: () => () => undefined },
            drainSignals: (opts?: { readonly reasoningMode?: string }) => {
              drainCalls.push(opts);
              if (opts?.reasoningMode === "fast") {
                const out = queue.filter((s) => s.source !== "stage_review");
                queue.splice(0, queue.length, ...queue.filter((s) => s.source === "stage_review"));
                return out;
              }
              return queue.splice(0);
            },
            runtime: {
              async getSessionStatus() {
                return { activeRun: undefined, openExecutionIds: [] };
              },
              async getPendingEventCount() {
                return 0;
              },
              async run(input: {
                trigger?: { mode?: string };
                signals?: ReadonlyArray<{ source?: string }>;
              }) {
                triggerModes.push(input.trigger?.mode);
                deliveredSources.push((input.signals ?? []).map((s) => s.source ?? "unknown"));
                return { runId: "run-1", status: "completed", endReason: "final_response" };
              },
            },
          };
        },
        async openingRunInput() {
          return null;
        },
        async markOpeningDelivered() {},
        async recordRunFinished() {},
        subscribeReflexTriggers() {
          return () => undefined;
        },
        adapterHealth() {
          return null;
        },
      };
      const driver = createSessionDriver({
        service: service as never,
        wakeups: {
          async read() {
            return wakeup;
          },
          async clear() {
            wakeup = null;
          },
          subscribe() {
            return () => undefined;
          },
        } as never,
        clock: () => now,
        timer: { schedule: () => () => undefined },
      });
      try {
        await driver.start("s-fast-streak");
        for (let i = 0; i < tc.steps.length; i += 1) {
          const step = tc.steps[i]!;
          if (step.interveningHeartbeat) {
            wakeup = null;
            now += 65_000;
            await driver.tick("s-fast-streak");
          }
          queue.length = 0;
          queue.push({
            id: `sr-${i}`,
            kind: "observation",
            source: "stage_review",
            summary: "review",
            createdAt: now,
          });
          const scheduledAt = now;
          now += step.waitMs;
          wakeup = {
            id: `w-${i}`,
            scheduledAt,
            at: now,
            ...(step.mode === undefined ? {} : { mode: step.mode }),
          };
          await driver.tick("s-fast-streak");
          assert.deepEqual(
            drainCalls.at(-1),
            step.expectReleased ? undefined : { reasoningMode: "fast" },
            `${tc.label} [step ${i + 1}]: drainSignals mode`
          );
          assert.equal(
            triggerModes.at(-1),
            step.expectReleased ? undefined : step.mode,
            `${tc.label} [step ${i + 1}]: trigger mode`
          );
          assert.deepEqual(
            deliveredSources.at(-1),
            step.expectReleased ? ["stage_review"] : [],
            `${tc.label} [step ${i + 1}]: delivered stage_review`
          );
        }
      } finally {
        await driver.stop("s-fast-streak");
      }
    }
  });

  it("honors effectiveDriver pacing (activeWorkspaceFollowupSeconds=0, activeWorkspaceMaxIdleSeconds) and conditional macro_retrospective note & preferredMode", async () => {
    const scheduledDelays: number[] = [];
    const seenGateModes: Array<string | undefined> = [];
    const deliveredSignals: unknown[] = [];
    let now = 10_000;
    let pendingRetro:
      | {
          readonly triggerReasons: readonly string[];
          readonly triggerProposals: ReadonlyArray<{
            readonly itemId: string;
            readonly reason: string;
            readonly facts?: Readonly<Record<string, unknown>>;
            readonly proposedAt: number;
          }>;
          readonly preferredMode?: "retrospective" | "deliberate";
        }
      | undefined;

    const service = {
      async get(sessionKey: string) {
        return {
          sessionKey,
          phase: "running",
          briefDelivered: true,
        };
      },
      async spec() {
        return {
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
          driver: {},
        };
      },
      async effectiveDriver() {
        return {
          idleHeartbeatSeconds: 30,
          maxIdleHeartbeatSeconds: 180,
          activeWorkspaceFollowupSeconds: 0,
          activeWorkspaceMaxIdleSeconds: 90,
          maxScheduleWakeupSeconds: 120,
          shortActionWaitMs: 6_000,
          prePlanDelayMs: 0,
          modeDefaults: {
            scheduled: "deliberate" as const,
            user_input: "deliberate" as const,
            game_event: "fast" as const,
            execution_completed: "fast" as const,
            execution_failed: "deliberate" as const,
          },
          reflexEnabled: false,
          reflexCooldownSeconds: 5,
          skillDerivationEnabled: false,
          idleWakeupEscalateConsecutive: 0,
          idleWakeupEscalateWindowSeconds: 0,
          emergencyFastRouting: false,
          hazardQuietMs: 0,
          hazardRecoveryFallbackMs: 0,
          sequenceDefaultOnError: "continue" as const,
        };
      },
      async driverPort() {
        return {
          sessionId: "ses-custom-driver",
          observer: { subscribe: () => () => undefined },
          drainSignals: () => [],
          hasOpenWorkspace: async () => true,
          runtime: {
            async getSessionStatus() {
              return { activeRun: undefined, openExecutionIds: [] };
            },
            async getPendingEventCount() {
              return 0;
            },
            async run(input: { signals?: readonly unknown[] }) {
              deliveredSignals.push(...(input.signals ?? []));
              return { runId: "run-custom", status: "completed", endReason: "final_response" };
            },
          },
        };
      },
      async openingRunInput() {
        return null;
      },
      async markOpeningDelivered() {},
      async recordRunFinished() {},
      subscribeReflexTriggers() {
        return () => undefined;
      },
      adapterHealth() {
        return null;
      },
      peekMacroRetrospective() {
        return pendingRetro;
      },
      consumeMacroRetrospective() {
        if (!pendingRetro) return undefined;
        const current = pendingRetro;
        pendingRetro = undefined;
        return {
          ...current,
          restore() {
            pendingRetro = current;
          },
        };
      },
      async withMacroRetrospectiveGate<T>(
        _key: string,
        fn: () => Promise<T>,
        preferredMode?: "retrospective" | "deliberate"
      ) {
        seenGateModes.push(preferredMode);
        return fn();
      },
    };
    const driver = createSessionDriver({
      service: service as never,
      wakeups: {
        async read() {
          return null;
        },
        async clear() {},
        subscribe() {
          return () => undefined;
        },
      } as never,
      clock: () => now,
      timer: {
        schedule: (delayMs) => {
          scheduledDelays.push(delayMs);
          return () => undefined;
        },
      },
    });
    try {
      await driver.start("s-custom-driver");
      // With activeWorkspaceFollowupSeconds=0 and idleHeartbeatSeconds=30, open workspace
      // must NOT schedule a 3s fast follow-up — it must wait for the 30s heartbeat.
      assert.equal(scheduledDelays.at(-1), 30_000);

      // Queue an adapter-only retrospective proposal (no approachLedger, preferredMode: "deliberate").
      pendingRetro = {
        triggerReasons: ["economic_deficit"],
        triggerProposals: [
          {
            itemId: "adapter.economic_deficit",
            reason: "economic_deficit",
            facts: { balance: -15 },
            proposedAt: now,
          },
        ],
        preferredMode: "deliberate",
      };
      await driver.tick("s-custom-driver");
      assert.deepEqual(seenGateModes, ["deliberate"]);
      const retroSignal = deliveredSignals.find(
        (s) => (s as { source?: string }).source === "macro_retrospective"
      ) as { summary?: string } | undefined;
      assert.ok(retroSignal?.summary, "macro_retrospective signal delivered");
      const parsed = JSON.parse(retroSignal.summary) as {
        triggerReasons: string[];
        triggerProposals?: unknown[];
        approachLedger?: unknown;
        note: string;
      };
      assert.deepEqual(parsed.triggerReasons, ["economic_deficit"]);
      assert.equal(parsed.approachLedger, undefined);
      assert.equal(parsed.triggerProposals?.length, 1);
      // Conditional note must omit Minecraft-specific durable/rework/spatial guidance when facts are absent.
      assert.doesNotMatch(parsed.note, /durableDepletions|reworkAndUpkeepOnlineMs|exploredEnvelope/);
    } finally {
      await driver.stop("s-custom-driver");
    }
  });

  it("reschedules an idle/backed-off Driver immediately when subscribeRetrospectiveTriggers fires and unsubscribes on stop", async () => {
    const scheduled: Array<{
      readonly delayMs: number;
      readonly fire: () => void;
      cancelled: boolean;
    }> = [];
    const deliveredSignals: unknown[] = [];
    let retroListener: ((sessionKey: string) => void) | undefined;
    let unsubscribedCount = 0;
    let now = 10_000;
    let pendingRetro:
      | {
          readonly triggerReasons: readonly string[];
          readonly triggerProposals: ReadonlyArray<{
            readonly itemId: string;
            readonly reason: string;
            readonly proposedAt: number;
          }>;
          readonly preferredMode?: "retrospective" | "deliberate";
        }
      | undefined;

    const service = {
      async get(sessionKey: string) {
        return { sessionKey, phase: "running", briefDelivered: true };
      },
      async spec() {
        return {
          limits: { maxRunsPerHour: 100, maxConsecutiveFailedRuns: 5 },
          driver: {},
        };
      },
      async effectiveDriver() {
        return {
          idleHeartbeatSeconds: 60,
          maxIdleHeartbeatSeconds: 300,
          activeWorkspaceFollowupSeconds: 0,
          activeWorkspaceMaxIdleSeconds: 90,
          maxScheduleWakeupSeconds: 120,
          shortActionWaitMs: 6_000,
          prePlanDelayMs: 0,
          modeDefaults: {
            scheduled: "deliberate" as const,
            user_input: "deliberate" as const,
            game_event: "fast" as const,
            execution_completed: "fast" as const,
            execution_failed: "deliberate" as const,
          },
          reflexEnabled: false,
          reflexCooldownSeconds: 5,
          skillDerivationEnabled: false,
          idleWakeupEscalateConsecutive: 0,
          idleWakeupEscalateWindowSeconds: 0,
          emergencyFastRouting: false,
          hazardQuietMs: 0,
          hazardRecoveryFallbackMs: 0,
          sequenceDefaultOnError: "continue" as const,
        };
      },
      async driverPort() {
        return {
          sessionId: "ses-async-retro",
          observer: { subscribe: () => () => undefined },
          drainSignals: () => [],
          hasOpenWorkspace: async () => true,
          runtime: {
            async getSessionStatus() {
              return { activeRun: undefined, openExecutionIds: [] };
            },
            async getPendingEventCount() {
              return 0;
            },
            async run(input: { signals?: readonly unknown[] }) {
              deliveredSignals.push(...(input.signals ?? []));
              return { runId: "run-async-retro", status: "completed", endReason: "final_response" };
            },
          },
        };
      },
      async openingRunInput() {
        return null;
      },
      async markOpeningDelivered() {},
      async recordRunFinished() {},
      subscribeReflexTriggers() {
        return () => undefined;
      },
      subscribeRetrospectiveTriggers(
        _sessionKey: string,
        listener: (sessionKey: string) => void
      ) {
        retroListener = listener;
        return () => {
          unsubscribedCount += 1;
          retroListener = undefined;
        };
      },
      adapterHealth() {
        return null;
      },
      peekMacroRetrospective() {
        return pendingRetro;
      },
      consumeMacroRetrospective() {
        if (!pendingRetro) return undefined;
        const current = pendingRetro;
        pendingRetro = undefined;
        return {
          ...current,
          restore() {
            pendingRetro = current;
          },
        };
      },
      async withMacroRetrospectiveGate<T>(_key: string, fn: () => Promise<T>) {
        return fn();
      },
    };

    const driver = createSessionDriver({
      service: service as never,
      wakeups: {
        async read() {
          return null;
        },
        async clear() {},
        subscribe() {
          return () => undefined;
        },
      } as never,
      clock: () => now,
      timer: {
        schedule: (delayMs, callback) => {
          const entry = { delayMs, fire: callback, cancelled: false };
          scheduled.push(entry);
          return () => {
            entry.cancelled = true;
          };
        },
      },
    });
    try {
      await driver.start("s-async-retro");
      assert.ok(retroListener, "Driver must subscribe to retrospective triggers on start");
      // Idle heartbeat timer is initially set to 60s.
      const initialTimer = scheduled.at(-1)!;
      assert.equal(initialTimer.delayMs, 60_000);
      assert.equal(initialTimer.cancelled, false);

      // Enqueue an async adapter retrospective proposal while Driver is idle.
      pendingRetro = {
        triggerReasons: ["economic_deficit"],
        triggerProposals: [
          {
            itemId: "adapter.economic_deficit",
            reason: "economic_deficit",
            proposedAt: now,
          },
        ],
        preferredMode: "deliberate",
      };
      retroListener("s-async-retro");

      // Wait for serialized reschedule on tickChain to complete.
      const deadline = Date.now() + 2_000;
      while (scheduled.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(initialTimer.cancelled, true, "long idle backoff timer must be cancelled");
      const reviewTimer = scheduled.at(-1)!;
      assert.equal(reviewTimer.delayMs, 3_000, "pending async proposal must reschedule to reviewDelayMs (3s)");

      // Fire the rescheduled timer and confirm the retrospective runs.
      now += 3_000;
      reviewTimer.fire();
      const runDeadline = Date.now() + 2_000;
      while (deliveredSignals.length === 0 && Date.now() < runDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(
        deliveredSignals.some((s) => (s as { source?: string }).source === "macro_retrospective"),
        true
      );
    } finally {
      await driver.stop("s-async-retro");
    }
    assert.equal(unsubscribedCount, 1, "stop() must unsubscribe retrospective trigger listener");
    assert.equal(retroListener, undefined);
  });
});

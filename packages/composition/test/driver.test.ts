import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
  AdapterRunObservation,
  GameAdapterHost,
  GameAdapterModule,
} from "@ludens/composition/adapter-module";
import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
  type OperatorRef,
} from "@ludens/composition/packages";
import {
  createProfileStore,
  createSessionSpecStore,
  type SessionSpec,
} from "@ludens/composition/profiles";
import { createSessionService } from "@ludens/composition/session-service";
import { createSessionStateStore } from "@ludens/composition/session-state";
import { createDeploymentStores } from "@ludens/composition/stores";
import {
  createSessionDriver,
  type DriverTimer,
} from "@ludens/composition/driver";
import { createWakeupStore } from "@ludens/composition/wakeups";
import type { ModelProvider } from "@ludens/core/providers";
import type { ModelRequest, ModelResponse } from "@ludens/core/protocol";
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
  observations?: () => readonly AdapterRunObservation[]
): GameAdapterModule {
  return {
    ...REFERENCE,
    async createHost(input) {
      const host = await REFERENCE.createHost(input);
      hosts.push(host);
      return new Proxy(host, {
        get(target, property, receiver) {
          if (property === "readRunObservations" && observations !== undefined) {
            return observations;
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
  } = {}
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-driver-"));
  const dataDir = join(dir, "data");
  const stores = await createDeploymentStores({ dataDir });
  const hosts: GameAdapterHost[] = [];
  const skillCalls = { count: 0 };
  const catalog = await createAdapterCatalog([
    observableModule(hosts, skillCalls, options.observations),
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
  const marker = "Signal [event, idle_heartbeat]: ";
  for (const message of fx.requests[index].messages as never as readonly {
    content: unknown;
  }[]) {
    const text = messageText(message);
    const at = text.indexOf(marker);
    if (at >= 0) {
      const line = text.slice(at + marker.length).split("\n")[0];
      return JSON.parse(line) as Record<string, unknown>;
    }
  }
  throw new Error("heartbeat signal not found in the request");
}

describe("Session Driver", () => {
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
        pendingExecutions: 0,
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
        await import("@ludens/core/context-state")
      ).createWorkingContextStore({
        persistence: (
          await import("@ludens/core/context-state")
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

  it("triggers one thinking Run per terminal execution fact", async () => {
    let listener: ((event: {
      kind: string;
      at: number;
      payload: unknown;
    }) => void) | undefined;
    const runInputs: unknown[] = [];
    let openingDelivered = false;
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
        history: () => [],
      },
      drainSignals: () => [],
    };
    const service = {
      async get() {
        return { sessionKey: "s1", phase: "running" };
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
        return openingDelivered
          ? null
          : { trigger: { type: "scheduled", reason: "session_start" } };
      },
      async markOpeningDelivered() {
        openingDelivered = true;
      },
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
      assert.equal(runInputs.length, 1);
      listener?.({
        kind: "execution:completed",
        at: 2_000,
        payload: {
          executionId: "exec-1",
          status: "completed",
          summary: "moved east",
        },
      });
      await driver.tick("s1");
      assert.equal(runInputs.length, 2);
      assert.deepEqual(
        (runInputs[1] as { trigger: unknown }).trigger,
        {
          type: "execution_completed",
          externalExecutionId: "exec-1",
          result: {
            executionId: "exec-1",
            status: "completed",
            summary: "moved east",
          },
        }
      );
      assert.equal(
        (runInputs[1] as { signals: readonly { summary: string }[] }).signals[0]
          ?.summary,
        "exec-1 completed: moved east"
      );
      // The same execution fact is not a second thinking opportunity.
      listener?.({
        kind: "execution:completed",
        at: 2_001,
        payload: {
          executionId: "exec-1",
          status: "completed",
          summary: "moved east",
        },
      });
      await driver.tick("s1");
      assert.equal(runInputs.length, 2);

      // A cancellation is a fact-driven Run, not a fabricated failure.
      listener?.({
        kind: "execution:cancelled",
        at: 2_002,
        payload: {
          executionId: "exec-2",
          status: "cancelled",
          summary: "cancelled by operator",
        },
      });
      await driver.tick("s1");
      assert.equal(runInputs.length, 3);
      assert.deepEqual(
        (runInputs[2] as { trigger: unknown }).trigger,
        { type: "scheduled", reason: "execution_cancelled" }
      );

      listener?.({
        kind: "execution:failed",
        at: 2_003,
        payload: {
          executionId: "exec-3",
          status: "failed",
          summary: "adapter rejected the move",
        },
      });
      await driver.tick("s1");
      assert.equal(runInputs.length, 4);
      assert.deepEqual(
        (runInputs[3] as { trigger: unknown }).trigger,
        {
          type: "execution_failed",
          externalExecutionId: "exec-3",
          error: {
            executionId: "exec-3",
            status: "failed",
            summary: "adapter rejected the move",
          },
        }
      );
    } finally {
      await driver.stop("s1");
    }
  });

  it("re-queues an execution fact when its Run throws", async () => {
    let listener: ((event: {
      kind: string;
      at: number;
      payload: unknown;
    }) => void) | undefined;
    const runInputs: unknown[] = [];
    let openingDelivered = false;
    let executionAttempts = 0;
    const port = {
      sessionId: "ses_1",
      runtime: {
        async run(input: { trigger: { type: string } }) {
          runInputs.push(input);
          if (input.trigger.type !== "scheduled") {
            executionAttempts += 1;
            if (executionAttempts === 1) {
              throw new Error("runtime busy");
            }
          }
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
        history: () => [],
      },
      drainSignals: () => [],
    };
    const service = {
      async get() {
        return { sessionKey: "s1", phase: "running" };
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
        return openingDelivered
          ? null
          : { trigger: { type: "scheduled", reason: "session_start" } };
      },
      async markOpeningDelivered() {
        openingDelivered = true;
      },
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
      assert.equal(runInputs.length, 1);
      listener?.({
        kind: "execution:completed",
        at: 2_000,
        payload: { executionId: "exec-1", status: "completed" },
      });
      await driver.tick("s1");
      // The failed attempt is recorded, then the queued fact is retried.
      assert.notEqual(driver.status("s1")?.lastError, null);
      assert.equal(runInputs.length, 3);
      assert.deepEqual(
        (runInputs[2] as { trigger: unknown }).trigger,
        {
          type: "execution_completed",
          externalExecutionId: "exec-1",
          result: {
            executionId: "exec-1",
            status: "completed",
            summary: "exec-1 completed",
          },
        }
      );
    } finally {
      await driver.stop("s1");
    }
  });

  it("replays terminal executions from observer history on attach", async () => {
    const runInputs: unknown[] = [];
    let openingDelivered = false;
    const history = [
      {
        kind: "execution:completed",
        at: 900,
        payload: {
          executionId: "exec-history",
          status: "completed",
          summary: "finished while paused",
        },
      },
    ];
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
        subscribe() {
          return () => undefined;
        },
        history: () => history,
      },
      drainSignals: () => [],
    };
    const service = {
      async get() {
        return { sessionKey: "s1", phase: "running" };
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
        return openingDelivered
          ? null
          : { trigger: { type: "scheduled", reason: "session_start" } };
      },
      async markOpeningDelivered() {
        openingDelivered = true;
      },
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
      await driver.tick("s1");
      assert.equal(runInputs.length, 2);
      assert.deepEqual(
        (runInputs[1] as { trigger: unknown }).trigger,
        {
          type: "execution_completed",
          externalExecutionId: "exec-history",
          result: {
            executionId: "exec-history",
            status: "completed",
            summary: "finished while paused",
          },
        }
      );
    } finally {
      await driver.stop("s1");
    }
  });
});

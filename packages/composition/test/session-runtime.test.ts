import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createAdapterModuleValidator,
  type GameAdapterHost,
} from "@ludens/composition/adapter-module";
import { createLeaseManager } from "@ludens/composition/lease";
import { createCompositionPrompts } from "@ludens/composition/prompts";
import {
  createSessionRuntime,
  type CreateSessionRuntimeInput,
} from "@ludens/composition/session-runtime";
import { createDeploymentStores } from "@ludens/composition/stores";
import { deriveEnvironmentBindingId } from "@ludens/composition/events";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_MANIFEST,
  GRIDWORLD_SPATIAL_FRAME,
  GRIDWORLD_SPATIAL_SPACE,
} from "@ludens/gridworld-adapter";
import type { BaseImplementationIdentity } from "@ludens/execution";
import type { ModelProvider } from "@ludens/core/providers";
import type {
  ModelRequest,
  ModelResponse,
} from "@ludens/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludens/core/reasoning";
import type { L3SpatialEnvironmentIdentity } from "@ludens/core/extensions";

const IDENTITIES = new Map<string, BaseImplementationIdentity>(
  GRIDWORLD_BASE_SKILLS.map((skill, index) => [
    skill.bindingKey,
    {
      registrationId: `registration:${index + 1}`,
      providerRegistrationRevision: "r1",
      bindingKey: skill.bindingKey,
      implementationId: skill.implementationId,
      implementationVersion: skill.implementationVersion,
    },
  ])
);

const BINDING = { portId: "gridworld-port", scopeId: "world-1" };
const WORLD = { worldKey: "world-1", worldId: "world-1", generation: "gen-1" };

function environment(
  world: typeof WORLD = WORLD
): L3SpatialEnvironmentIdentity {
  return {
    packageId: "ludens.gridworld",
    adapterId: "gridworld",
    gameId: "gridworld",
    worldKey: world.worldKey,
    worldId: world.worldId,
    generation: world.generation,
    environmentBindingId: deriveEnvironmentBindingId({
      packageId: "ludens.gridworld",
      adapterId: "gridworld",
      gameId: "gridworld",
      world,
    }),
    sourceId: "gridworld-events",
    sourceEpoch: "epoch-gridworld-1",
  };
}

function modelProvider(): ModelProvider {
  let calls = 0;
  return {
    id: "fake",
    async generate(): Promise<ModelResponse> {
      calls += 1;
      if (calls === 1) {
        return {
          finishReason: "tool_calls",
          toolCalls: [
            {
              id: "call-1",
              name: "skill__execute",
              arguments: {
                skill: {
                  namespace: "gridworld",
                  skillId: "grid.move_step",
                  version: "1.0.0",
                  contentHash: "hash",
                },
                inputs: { target: "east" },
                grantRef: "model-supplied",
              },
            },
          ],
          metadata: { providerId: "fake", model: "fast-model" },
        };
      }
      return {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      };
    },
  };
}

async function withRuntime(
  run: (input: CreateSessionRuntimeInput) => Promise<void>,
  world: typeof WORLD = WORLD
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-session-"));
  const stores = await createDeploymentStores({ dataDir });
  const module = createGridworldAdapterModule();
  const host = await module.createHost({
    connection: { seed: 0, tokenCount: 2 },
    dataDir: join(dataDir, "adapter"),
    worldIdentity: world,
    baseImplementations: {
      entries: createGridworldImplementations((bindingKey) => {
        const identity = IDENTITIES.get(bindingKey);
        assert.ok(identity !== undefined);
        return identity;
      }),
    },
  });
  const leaseManager = createLeaseManager(host);
  try {
    await run({
      module,
      manifest: {
        packageId: GRIDWORLD_MANIFEST.packageId,
        packageVersion: GRIDWORLD_MANIFEST.packageVersion,
        adapter: {
          adapterId: "gridworld",
          runtimeVersion: GRIDWORLD_MANIFEST.adapter.runtimeVersion,
          runtime: GRIDWORLD_MANIFEST.adapter.runtime,
        },
        game: { gameId: "gridworld" },
      },
      host,
      leaseManager,
      stores,
      world,
      environment: environment(world),
      binding: BINDING,
      baseImplementations: {
        entries: createGridworldImplementations((bindingKey) => {
          const identity = IDENTITIES.get(bindingKey);
          assert.ok(identity !== undefined);
          return identity;
        }),
      },
      contracts: GRIDWORLD_CONTRACTS,
      resourceScope: { type: "agent", agentId: "agent-1" },
      memoryScope: { kind: "shared", profileId: "profile-1" },
      profileId: "profile-1",
      partition: "shared",
      allowedNamespaces: ["gridworld"],
      grants: [
        {
          sessionId: "session-1",
          grantRef: "grant-1",
          allowedNamespaces: ["gridworld"],
        },
      ],
      primaryGrantRef: "grant-1",
      model: modelProvider(),
      prompts: createCompositionPrompts(),
      profiles: buildReasoningProfiles({
        provider: "fake",
        models: { fast: "fast-model", deliberate: "deliberate-model" },
        fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 2 },
        deliberate: {
          ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
          maxModelCalls: 2,
        },
      }),
      session: { worldSessionId: "world-1" },
      clock: () => 1_000,
    });
  } finally {
    await stores.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

describe("createSessionRuntime", () => {
  it("subscribes composition-owned additional event sources", async () => {
    await withRuntime(async (input) => {
      let subscribed = false;
      const handle = await createSessionRuntime({
        ...input,
        additionalSources: () => [
          {
            source: {
              id: "test-learning-source",
              async subscribe() {
                subscribed = true;
                return () => undefined;
              },
            },
            normalizer: { normalize: () => null },
          },
        ],
      });
      try {
        await handle.runtime.run({
          trigger: { type: "user_input", content: "observe" },
        });
        assert.equal(subscribed, true);
      } finally {
        await handle.close();
      }
    });
  });

  it("assembles the runtime and rejects model-supplied grant fields", async () => {
    await withRuntime(async (input) => {
      const handle = await createSessionRuntime(input);
      const seen: string[] = [];
      const unsubscribe = handle.observer.subscribe((event) =>
        seen.push(event.kind)
      );
      const run = await handle.runtime.run({
        trigger: { type: "user_input", content: "try the tool" },
      });
      assert.notEqual(run.status, "unknown", JSON.stringify(run));
      const transcript = await input.stores.sessionStorage.read((stores) =>
        stores.transcript.read(handle.sessionId)
      );
      const tool = transcript.find((entry) => entry.message.role === "tool");
      assert.ok(
        tool !== undefined,
        JSON.stringify({
          run,
          history: handle.observer.history(),
          transcript: transcript.map((entry) => ({
            role: entry.message.role,
            name: entry.message.metadata?.toolName,
            status: entry.message.metadata?.toolResultStatus,
          })),
        })
      );
      assert.equal(
        (tool.message.metadata as Record<string, unknown>)
          .toolResultStatus,
        "failed"
      );
      assert.match(tool.message.content ?? "", /grantRef/);
      assert.ok(
        handle.observer.history().some((event) => event.kind === "model:before")
      );
      assert.ok(seen.includes("model:before"));
      unsubscribe();
      await handle.close();
      assert.ok(
        createAdapterModuleValidator().validate({
          module: input.module,
          manifest: input.manifest,
          host: input.host,
          lease: input.host.openLease(BINDING),
          binding: BINDING,
        }).valid
      );
    });
  });

  it("closes the lease when module validation or the grant is missing", async () => {
    await withRuntime(async (input) => {
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            manifest: {
              ...input.manifest,
              adapter: {
                ...input.manifest.adapter,
                adapterId: "other-adapter",
              },
            },
          }),
        /validation failed/
      );
      assert.equal(input.leaseManager.activeCount(), 0);
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            primaryGrantRef: "missing-grant",
          }),
        /not configured/
      );
      assert.equal(input.leaseManager.activeCount(), 0);
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            allowedNamespaces: [],
          }),
        /namespace scope/
      );
      assert.equal(input.leaseManager.activeCount(), 0);
    });
  });

  it("restores the stored Session on a new runtime", async () => {
    await withRuntime(async (input) => {
      const first = await createSessionRuntime(input);
      const sessionId = first.sessionId;
      await first.close();
      const second = await createSessionRuntime({
        ...input,
        session: { sessionId },
      });
      assert.equal(second.sessionId, sessionId);
      assert.ok(second.restore !== undefined);
      await second.close();
    });
  });

  it("resolves spatialFor for both default and declared generations when adapter exposes spatial hooks", async () => {
    for (const [label, generation, explicitSpatial, expectedCalls] of [
      ["adapter hooks on default", "default", false, 1],
      ["explicit spatial on default", "default", true, 0],
      ["adapter hooks on declared", "gen-declared", false, 1],
    ] as const) {
      await withRuntime(
        async (input) => {
          let spatialForCalls = 0;
          const host: GameAdapterHost = Object.create(input.host);
          if (!explicitSpatial) {
            Object.defineProperty(host, "spatialFacts", {
              value: {
                async describe() {
                  throw new Error("not used");
                },
                async readWindow() {
                  throw new Error("not used");
                },
                async validateRefs() {
                  throw new Error("not used");
                },
              },
            });
          }
          const handle = await createSessionRuntime({
            ...input,
            host,
            leaseManager: createLeaseManager(host),
            ...(explicitSpatial
              ? {
                  spatial: {
                    sourceProviderId: "test-spatial",
                    space: {
                      spaceId: "overworld",
                      representation: "voxel-3d" as const,
                      frameRef: {
                        providerId: "test-spatial",
                        resourceType: "spatial-frame",
                        resourceId: "overworld",
                      },
                    },
                    target: {
                      kind: "metric-window" as const,
                      bounds: {
                        kind: "bounds-3d" as const,
                        frameRef: {
                          providerId: "test-spatial",
                          resourceType: "spatial-frame",
                          resourceId: "overworld",
                        },
                        min: [0, 0, 0] as const,
                        max: [1, 1, 1] as const,
                      },
                    },
                  },
                }
              : {}),
            module: {
              ...input.module,
              spatialFor: () => {
                spatialForCalls += 1;
                return undefined;
              },
            },
          });
          try {
            assert.equal(spatialForCalls, expectedCalls, label);
          } finally {
            await handle.close();
          }
        },
        { ...WORLD, generation }
      );
    }
  });

  it("resolves spatialFor from the reported dimension after initialize", async () => {
    await withRuntime(
      async (input) => {
        const order: string[] = [];
        // Inherit the host's prototype methods; only the environment identity,
        // the spatial facts and the lease initialize hook are replaced. The
        // test injects a dimension so the composition order is observable; it
        // does not prove that a live adapter observed one.
        const host: GameAdapterHost = Object.create(input.host);
        host.readEnvironmentIdentity = async () => {
          order.push("identity");
          const facts = await input.host.readEnvironmentIdentity();
          return { ...facts, dimension: "overworld" };
        };
        const openLease = input.host.openLease.bind(input.host);
        host.openLease = (binding) => {
          const raw = openLease(binding);
          return {
            ...raw,
            gameAdapterPort: {
              ...raw.gameAdapterPort,
              async initialize() {
                order.push("initialize");
              },
            },
          };
        };
        // The test only needs spatial support to exist; these methods are
        // never called during assembly.
        Object.defineProperty(host, "spatialFacts", {
          value: {
            async describe() {
              throw new Error("not used");
            },
            async readWindow() {
              throw new Error("not used");
            },
            async validateRefs() {
              throw new Error("not used");
            },
          },
        });
        const handle = await createSessionRuntime({
          ...input,
          host,
          leaseManager: createLeaseManager(host),
          module: {
            ...input.module,
            spatialFor: ({ dimension }) => {
              order.push(`spatialFor:${dimension ?? "none"}`);
              return undefined;
            },
          },
        });
        try {
          // The lease is initialized, then the environment identity is read,
          // before spatial options are resolved; the production adapter
          // records its pose anchor when it observes the world.
          assert.deepEqual(order, [
            "initialize",
            "identity",
            "spatialFor:overworld",
          ]);
        } finally {
          await handle.close();
        }
      },
      { ...WORLD, generation: "gen-1" }
    );
  });

  it("passes the adapter state snapshot declaration into the runtime context", async () => {
    await withRuntime(
      async (input) => {
        const requests: ModelRequest[] = [];
        const host: GameAdapterHost = Object.create(input.host);
        host.readEnvironmentIdentity = async () => ({
          ...(await input.host.readEnvironmentIdentity()),
          dimension: "overworld",
          stateSnapshot: {
            selfSubject: { kind: "object", id: "gridworld:agent" },
            fields: { position: "self.position" },
          },
        });
        const openLease = input.host.openLease.bind(input.host);
        host.openLease = (binding) => {
          const raw = openLease(binding);
          return {
            ...raw,
            gameAdapterPort: {
              ...raw.gameAdapterPort,
              getResourceProviders: () => [
                {
                  id: "gridworld-state",
                  kind: "worldState" as const,
                  scope: "general" as const,
                  async getCurrentState() {
                    return {
                      entries: [
                        {
                          id: "self-position",
                          type: "state" as const,
                          source: "world" as const,
                          title:
                            "object gridworld:agent · self.position",
                          content:
                            "object gridworld:agent · self.position: {x: 2, y: 1}",
                          createdAt: 1_000,
                          provenance: "source" as const,
                          freshness: "recent" as const,
                          metadata: {
                            subject: {
                              kind: "object",
                              objectId: "gridworld:agent",
                            },
                            property: {
                              namespace: "gridworld",
                              name: "self.position",
                            },
                            freshness: { verifiedAt: 1_000 },
                          },
                        },
                      ],
                      references: [],
                      completeness: "complete" as const,
                      issues: [],
                      truncated: false,
                    };
                  },
                },
              ],
            },
          };
        };
        const handle = await createSessionRuntime({
          ...input,
          host,
          leaseManager: createLeaseManager(host),
          model: {
            id: "recording",
            async generate(request) {
              requests.push(request);
              return {
                finishReason: "stop",
                content: "done",
                metadata: { providerId: "recording", model: "fast-model" },
              };
            },
          },
        });
        try {
          await handle.runtime.run({
            trigger: { type: "user_input", content: "observe the state" },
          });
          const context = (requests[0]?.messages ?? [])
            .filter((message) =>
              (message.content ?? "").includes("<runtime_context>")
            )
            .map((message) => message.content ?? "")
            .join("\n");
          assert.match(
            context,
            /Runtime state snapshot \(facts only; online: online\)\./
          );
          assert.match(
            context,
            /- position: \{x: 2, y: 1\} \(observedAt 1000\)/
          );
          const fullPrompt = (requests[0]?.messages ?? [])
            .map((message) => message.content ?? "")
            .join("\n");
          assert.match(
            fullPrompt,
            /\[resource-access@[\s\S]*source "spatial"/
          );
        } finally {
          await handle.close();
        }
      },
      { ...WORLD, generation: "gen-1" }
    );
  });

  it("fails closed when the adapter environment is not trusted", async () => {
    await withRuntime(async (input) => {
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            world: { ...input.world, worldKey: "other-world" },
          }),
        /does not match/
      );
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            environment: {
              ...input.environment,
              adapterId: "other-adapter",
            },
          }),
        /does not match/
      );
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            expectedEnvironment: { gameVersion: "9.9.9" },
          }),
        /does not match/
      );
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            expectedEnvironment: { environmentRevision: "other-revision" },
          }),
        /does not match/
      );
      await assert.rejects(
        () =>
          createSessionRuntime({
            ...input,
            environment: {
              ...input.environment,
              environmentBindingId: "envbind:sha256:wrong",
            },
          }),
        /binding id does not match/
      );
    });
  });

  it("applies default (30/60s) and explicit wakeupRateLimit overrides", async () => {
    for (const [label, wakeupRateLimit, expectedRuns] of [
      ["default allows >4 wakeups per minute", undefined, 5],
      ["explicit override caps wakeups", { windowMs: 60_000, maxWakeups: 2 }, 2],
    ] as const) {
      await withRuntime(async (input) => {
        let emitRaw: ((raw: unknown) => void) | undefined;
        let modelCalls = 0;
        let now = 1_000;
        const handle = await createSessionRuntime({
          ...input,
          clock: () => now,
          ...(wakeupRateLimit === undefined ? {} : { wakeupRateLimit }),
          model: {
            id: "fake",
            async generate() {
              modelCalls += 1;
              return {
                finishReason: "stop",
                content: `run-${modelCalls}`,
                metadata: { providerId: "fake", model: "fast-model" },
              };
            },
          },
          additionalSources: (context) => [
            {
              source: {
                id: "test-wakeup-source",
                async subscribe(listener) {
                  emitRaw = listener;
                  return () => {
                    emitRaw = undefined;
                  };
                },
              },
              normalizer: {
                normalize(raw) {
                  const seq = Number(raw);
                  return {
                    id: `sig-${seq}`,
                    sessionId: context.sessionId,
                    gameId: "gridworld",
                    source: "test-wakeup-source",
                    category: "test",
                    type: `ping_${seq}`,
                    urgency: "high",
                    handlingHint: "fast_wakeup",
                    summary: `ping ${seq}`,
                    timestamp: now,
                    payload: {},
                    evidence: { source: "game_event" },
                  };
                },
              },
            },
          ],
        });
        try {
          let finishedWakeups = 0;
          const stopObs = handle.observer.subscribe((event) => {
            if (event.kind === "wakeup_run_finished") {
              finishedWakeups += 1;
            }
          });
          await handle.runtime.run({
            trigger: { type: "user_input", content: "start" },
          });
          modelCalls = 0;
          assert.ok(emitRaw !== undefined, `${label}: additional source subscribed`);
          for (let i = 1; i <= 5; i += 1) {
            now += 500;
            const beforeFinished = finishedWakeups;
            emitRaw!(i);
            const deadline = Date.now() + 250;
            while (finishedWakeups === beforeFinished && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          stopObs();
          assert.equal(modelCalls, expectedRuns, label);
        } finally {
          await handle.close();
        }
      });
    }
  });

  it("re-evaluates module.spatialFor dynamically on each spatial query", async () => {
    await withRuntime(
      async (input) => {
        let step = 0;
        const readMins: number[][] = [];
        const baseFacts = input.host.spatialFacts!;
        const host: GameAdapterHost = Object.create(input.host);
        Object.defineProperty(host, "spatialFacts", {
          value: {
            describe: baseFacts.describe.bind(baseFacts),
            validateRefs: baseFacts.validateRefs.bind(baseFacts),
            async readWindow(
              request: Parameters<typeof baseFacts.readWindow>[0],
              context: Parameters<typeof baseFacts.readWindow>[1],
            ) {
              if (request.target.kind === "metric-window") {
                readMins.push([...request.target.bounds.min]);
              }
              return baseFacts.readWindow(request, context);
            },
          },
        });
        let turn = 0;
        const handle = await createSessionRuntime({
          ...input,
          host,
          leaseManager: createLeaseManager(host),
          module: {
            ...input.module,
            spatialFor: () => ({
              sourceProviderId: "gridworld.spatial",
              space: GRIDWORLD_SPATIAL_SPACE,
              target: {
                kind: "metric-window" as const,
                bounds: {
                  kind: "bounds-3d" as const,
                  frameRef: GRIDWORLD_SPATIAL_FRAME,
                  min: [step, 0, 0] as const,
                  max: [step + 2, 0, 2] as const,
                },
              },
            }),
          },
          profiles: buildReasoningProfiles({
            provider: "fake",
            models: { fast: "fast-model", deliberate: "deliberate-model" },
            fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 4 },
            deliberate: {
              ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
              maxModelCalls: 4,
            },
          }),
          model: {
            id: "fake",
            async generate() {
              turn += 1;
              if (turn <= 2) {
                step = turn;
                return {
                  finishReason: "tool_calls",
                  toolCalls: [
                    {
                      id: `spatial-q-${turn}`,
                      name: "resource__query",
                      arguments: { source: "spatial", query: "scan" },
                    },
                  ],
                  metadata: { providerId: "fake", model: "fast-model" },
                };
              }
              return {
                finishReason: "stop",
                content: "scanned twice",
                metadata: { providerId: "fake", model: "fast-model" },
              };
            },
          },
        });
        try {
          await handle.runtime.run({
            trigger: { type: "user_input", content: "scan twice" },
          });
          assert.ok(
            readMins.some((min) => min[0] === 1),
            `expected first dynamic window min[0]=1, got ${JSON.stringify(readMins)}`
          );
          assert.ok(
            readMins.some((min) => min[0] === 2),
            `expected second dynamic window min[0]=2, got ${JSON.stringify(readMins)}`
          );
        } finally {
          await handle.close();
        }
      },
      { ...WORLD, generation: "default" }
    );
  });

  it("allows synthetic SEQUENCE_NAMESPACE in session grants while still denying ungranted step namespaces", async () => {
    const { createSessionGrantAuthority } = await import("@ludens/composition/grants");
    const { SEQUENCE_NAMESPACE } = await import("@ludens/capabilities/resolution");
    const authority = createSessionGrantAuthority(
      [{ grantRef: "grant-seq", allowedNamespaces: ["gridworld"] }],
      "ses-seq"
    );
    const allowed = await authority.check({
      grantRef: "grant-seq",
      sessionId: "ses-seq",
      root: {
        namespace: SEQUENCE_NAMESPACE,
        skillId: "seq-1",
        version: "1",
        contentHash: "sha256:abc",
      },
      requiredNamespaces: ["gridworld"],
    });
    assert.equal(allowed.allowed, true);

    const denied = await authority.check({
      grantRef: "grant-seq",
      sessionId: "ses-seq",
      root: {
        namespace: SEQUENCE_NAMESPACE,
        skillId: "seq-2",
        version: "1",
        contentHash: "sha256:def",
      },
      requiredNamespaces: ["gridworld", "forbidden.ns"],
    });
    assert.equal(denied.allowed, false);
  });

  it("preloads additionalPreloadedPackageIds on turn 1 and admits on-demand context/cognitive loads above 8k schema tokens", async () => {
    await withRuntime(async (input) => {
      const seenByCall: string[][] = [];
      const contextStateMod = await import("@ludens/core/context-state");
      const workspaceStore = contextStateMod.createWorkingContextStore({
        persistence: contextStateMod.createInMemoryWorkingContextPersistence(),
      });
      const extraTool = {
        name: "extra__note",
        description: "Record a test note",
        parameters: { type: "object", properties: {} },
        category: "information" as const,
        executionMode: "immediate" as const,
        sideEffect: "none" as const,
        availability: "available" as const,
        version: "1.0.0",
        permissions: [],
        async handler() {
          return { status: "completed" as const, content: "ok" };
        },
      };
      const extraPackage = {
        manifest: {
          id: "extra-notes",
          version: "1.0.0",
          title: "Extra notes",
          description: "Test extra package",
          tags: ["test"],
          toolNames: ["extra__note"],
          quickGuide: "Use extra__note for test notes.",
          documents: [],
        },
        documents: [],
      };
      const handle = await createSessionRuntime({
        ...input,
        profiles: buildReasoningProfiles({
          provider: "fake",
          models: { fast: "fast-model", deliberate: "deliberate-model" },
          fast: {
            ...DEFAULT_FAST_REASONING_TEMPLATE,
            maxModelCalls: 3,
            context: {
              ...DEFAULT_FAST_REASONING_TEMPLATE.context,
              budget: {
                ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget,
                maxInputTokens: 32_000,
              },
            },
          },
          deliberate: {
            ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
            maxModelCalls: 3,
          },
        }),
        additionalTools: [extraTool],
        additionalToolPackages: [extraPackage],
        additionalPreloadedPackageIds: ["extra-notes"],
        contextState: {
          enabled: true,
          workspace: { store: workspaceStore },
        },
        model: {
          id: "fake",
          async generate(request) {
            seenByCall.push((request.tools ?? []).map((tool) => tool.name));
            if (seenByCall.length === 1) {
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "load-ws",
                    name: "system_tools__load",
                    arguments: { packageId: "context-management" },
                  },
                  {
                    id: "load-cog",
                    name: "system_tools__load",
                    arguments: { packageId: "cognitive-learning" },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return {
              finishReason: "stop",
              content: "ok",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        await handle.runtime.run({
          trigger: { type: "user_input", content: "check progressive packages" },
        });
        assert.equal(seenByCall.length, 2);
        assert.ok(
          seenByCall[0]?.includes("extra__note"),
          `call 1 missing preloaded extra__note in ${seenByCall[0]?.join(",")}`
        );
        for (const toolName of [
          "context__workspace",
          "context__commit",
          "cognitive__analyze",
          "learning__propose",
        ]) {
          assert.ok(
            seenByCall[1]?.includes(toolName),
            `call 2 missing on-demand ${toolName} in ${seenByCall[1]?.join(",")}`
          );
        }
      } finally {
        await handle.close();
      }
    });
  });
});
